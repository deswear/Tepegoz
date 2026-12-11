"""Seeded Kronos walk-forward on the pre-registered BTC 1h book and the live book.

The live book is ETHUSDT + SOLUSDT at 4h with the run_v3_live.py strategy
constants. Rules come from artifacts/candidate_kronos_seeds.json.
"""
from __future__ import annotations

import os

from tfbot import data, research as R
from tfbot.backtest import Result, run_backtest
from tfbot.orderflow import compute_flow_series, load_kline_flow
from tfbot.profit_formula import combine_portfolio_results, resample_bars_and_flow
from tfbot.risk import RiskLimits, SymbolFilters
from tfbot.strategy import StrategyParams

from .adoption import passes, windows
from .depth_eval import _month_end_before
from .depth_filter import plain_v3_strategy
from .kronos_shadow import KronosFilterStrategy
from .v3_data import load_bundle, plain_factory, run_oos


def _limits(book: dict) -> RiskLimits:
    raw = book["limits"]
    return RiskLimits(
        max_capital=float(raw["max_capital"]),
        risk_per_trade=float(raw["risk_per_trade"]),
        max_position_notional=float(raw["max_position_notional"]),
        max_leverage=float(raw["max_leverage"]),
        daily_max_loss=float(raw["daily_max_loss"]),
    )


def _filters(raw: dict) -> SymbolFilters:
    return SymbolFilters(
        tick_size=float(raw["tick_size"]),
        step_size=float(raw["step_size"]),
        min_qty=float(raw["min_qty"]),
        max_qty=float(raw["max_qty"]),
        min_notional=float(raw["min_notional"]),
    )


def _chain_result(results, start_equity: float) -> Result:
    trades = [t for r in results for t in r.trades]
    eq = start_equity
    curve = []
    for r in results:
        base = eq
        curve += [(t, base * e / r.start_equity) for t, e in r.equity_curve]
        if curve:
            eq = curve[-1][1]
    return Result(trades, curve, start_equity)


def load_live_sleeve(symbol: str, book: dict, cache_dir: str) -> dict:
    start = book["data_start"][symbol]
    end = _month_end_before(book["walk_forward"]["oos_end"])
    data.download(symbol, "1h", start, end, cache_dir)
    bars = data.load_bars(symbol, "1h", start, end, cache_dir)
    funding = data.load_funding(symbol, start, end, cache_dir)
    flow_map = load_kline_flow(symbol, "1h", start, end, cache_dir)
    bars4, flow4 = resample_bars_and_flow(bars, flow_map, 4)
    flow = compute_flow_series(bars4, flow4)
    return {"symbol": symbol, "bars": bars4, "funding": funding, "flow": flow,
            "filters": _filters(book["filters"][symbol])}


def _sleeve_oos(bundle: dict, book: dict, costs, backend=None) -> Result:
    v3 = book["v3"]
    params = StrategyParams(v3["entry_len"], v3["stop_atr_mult"], v3["atr_len"])
    wf = book["walk_forward"]
    start_eq = float(book["sleeve_start_equity"])
    limits = _limits(book)
    results = []
    for a, b in windows(wf["oos_start"], wf["oos_end"], int(wf["step_months"])):
        inner = plain_v3_strategy(
            bundle["bars"], bundle["funding"], bundle["flow"], params,
            int(v3["trend_ema"]), dict(v3["orderflow_cfg"]),
        )
        strat = inner if backend is None else KronosFilterStrategy(inner, backend, bundle["bars"])
        results.append(run_backtest(
            bundle["bars"], bundle["funding"], params, costs, limits, bundle["filters"],
            R.ms(a), R.ms(b), start_eq, strategy=strat,
        ))
    return _chain_result(results, start_eq)


def live_book_metrics(sleeves: list[dict], book: dict, costs, backend=None) -> dict:
    parts = [_sleeve_oos(s, book, costs, backend) for s in sleeves]
    return combine_portfolio_results(parts, float(book["combined_start_equity"]))


def score_seed(filtered: dict, filtered_2x: dict, baseline: dict, baseline_2x: dict, rule: dict) -> dict:
    ok = passes(
        filtered, filtered_2x, baseline, baseline_2x,
        float(rule["min_pf_improvement"]), int(rule["min_trades"]), float(rule["max_drawdown_pct"]),
    )
    return {"wf_oos": filtered, "wf_oos_2x_cost": filtered_2x, "pass": ok}


def _pick(rows: list[dict]) -> dict:
    ordered = sorted(rows, key=lambda r: r["wf_oos"]["net_return_pct"])
    mid = ordered[len(ordered) // 2]
    return {
        "every_seed_passes": all(r["pass"] for r in rows),
        "worst_seed": ordered[0],
        "median_seed": mid,
        "seeds": rows,
    }


def run_btc_seeds(cache_dir: str, spec: dict, load_backend) -> dict:
    book = spec["books"]["btc_1h"]
    bundle_spec = {
        "universe": {"symbol": book["symbol"], "interval": book["interval"], "bar_ms": book["bar_ms"]},
        "v3": {
            "entry_len": book["v3"]["entry_len"],
            "stop_atr_mult": book["v3"]["stop_atr_mult"],
            "atr_len": book["v3"]["atr_len"],
            "trend_ema_hours": book["v3"]["trend_ema_hours"],
            "orderflow_cfg": book["v3"]["orderflow_cfg"],
        },
        "walk_forward": book["walk_forward"],
    }
    bundle = load_bundle(cache_dir, bundle_spec)
    base = run_oos(bundle, bundle_spec, plain_factory(bundle, bundle_spec), R.COSTS)
    base2 = run_oos(bundle, bundle_spec, plain_factory(bundle, bundle_spec), R.COSTS.scaled(2.0))
    print(f"btc plain trades={base['trades']} pf={base['profit_factor']} net={base['net_return_pct']} dd={base['max_drawdown_pct']}", flush=True)
    rows = []
    for seed in spec["seeds"]:
        print(f"btc seed {seed}", flush=True)
        backend = load_backend(seed)
        def filtered(backend=backend):
            return KronosFilterStrategy(plain_factory(bundle, bundle_spec)(), backend, bundle["bars"])
        m = run_oos(bundle, bundle_spec, filtered, R.COSTS)
        m2 = run_oos(bundle, bundle_spec, filtered, R.COSTS.scaled(2.0))
        row = score_seed(m, m2, base, base2, spec["adoption_vs_plain_v3"])
        row["seed"] = seed
        rows.append(row)
        print(f"  trades={m['trades']} pf={m['profit_factor']} net={m['net_return_pct']} dd={m['max_drawdown_pct']} pass={row['pass']}", flush=True)
    out = _pick(rows)
    out["plain_v3"] = base
    out["plain_v3_2x"] = base2
    return out


def run_live_seeds(cache_dir: str, spec: dict, load_backend) -> dict:
    book = spec["books"]["live_eth_sol_4h"]
    sleeves = [load_live_sleeve(sym, book, cache_dir) for sym in book["symbols"]]
    for s in sleeves:
        print(f"{s['symbol']} 4h bars={len(s['bars'])}", flush=True)
    base = live_book_metrics(sleeves, book, R.COSTS, None)
    base2 = live_book_metrics(sleeves, book, R.COSTS.scaled(2.0), None)
    print(f"live plain trades={base['trades']} pf={base['profit_factor']} net={base['net_return_pct']} dd={base['max_drawdown_pct']}", flush=True)
    rows = []
    for seed in spec["seeds"]:
        print(f"live seed {seed}", flush=True)
        backend = load_backend(seed)
        m = live_book_metrics(sleeves, book, R.COSTS, backend)
        m2 = live_book_metrics(sleeves, book, R.COSTS.scaled(2.0), backend)
        row = score_seed(m, m2, base, base2, spec["adoption_vs_plain_v3"])
        row["seed"] = seed
        rows.append(row)
        print(f"  trades={m['trades']} pf={m['profit_factor']} net={m['net_return_pct']} dd={m['max_drawdown_pct']} pass={row['pass']}", flush=True)
    out = _pick(rows)
    out["plain_v3"] = base
    out["plain_v3_2x"] = base2
    return out


def refuse_artifacts(path: str) -> None:
    art = os.path.abspath("artifacts")
    if os.path.abspath(path).startswith(art + os.sep):
        raise SystemExit("refusing to write measured results into artifacts/")
