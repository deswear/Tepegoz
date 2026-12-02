"""Chronological research protocol: development -> walk-forward -> frozen -> final test.

The parameter grid, selection rule, cost model, data split and pass/fail criteria
below were written BEFORE any backtest was run, and `freeze` writes them (plus the
chosen parameters and a hash of the strategy code) to artifacts/frozen.json before
the final-test window is ever evaluated. `final` refuses to run without that file
and refuses to run twice.
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
from dataclasses import asdict

from . import data
from .backtest import CostModel, buy_and_hold, run_backtest, trades_to_dicts
from .risk import RiskLimits, SymbolFilters
from .strategy import StrategyParams

SYMBOL = "BTCUSDT"
INTERVAL = "1h"
DATA_START, DATA_END = "2020-01", "2026-11"

SPLITS = {
    "development": ("2020-01-01", "2023-01-01"),
    "walk_forward": ("2023-01-01", "2025-07-01"),
    "final_test": ("2025-07-01", "2026-12-01"),
}
WF_STEP_MONTHS = 6
GRID = [StrategyParams(n, k) for n in (24, 48, 96) for k in (2.0, 3.0)]
MIN_TRAIN_TRADES = 30

# Research sizing assumptions (NOT live settings; live limits come from the user's .env)
START_EQUITY = 10_000.0
RESEARCH_LIMITS = RiskLimits(max_capital=START_EQUITY, risk_per_trade=0.01,
                             max_position_notional=1e12, max_leverage=3.0, daily_max_loss=1e12)
# Live BTCUSDT values at the time of writing were tick 0.10 / step 0.001 / min notional 100;
# the running bot always re-reads the real filters from exchangeInfo.
RESEARCH_FILTERS = SymbolFilters(tick_size=0.1, step_size=0.001, min_qty=0.001, max_qty=1000,
                                 min_notional=100.0)
COSTS = CostModel()

CRITERIA = {
    "wf_min_trades": 50,
    "wf_min_profit_factor": 1.10,
    "wf_min_net_return_pct": 0.0,
    "final_min_trades": 30,
    "final_min_profit_factor": 1.10,
    "final_min_net_return_pct": 0.0,
    "final_min_expectancy": 0.0,
    "final_max_drawdown_pct": 30.0,
    "final_2x_cost_min_net_return_pct": 0.0,
}

CODE_FILES = ("strategy.py", "risk.py", "backtest.py", "research.py")


def ms(date: str) -> int:
    return int(dt.datetime.fromisoformat(date).replace(tzinfo=dt.timezone.utc).timestamp() * 1000)


def code_hash() -> str:
    h = hashlib.sha256()
    here = os.path.dirname(__file__)
    for f in CODE_FILES:
        with open(os.path.join(here, f), "rb") as fh:
            h.update(fh.read().replace(b"\r\n", b"\n"))
    return h.hexdigest()


def add_months(date: str, n: int) -> str:
    y, m, _ = map(int, date.split("-"))
    m += n
    y += (m - 1) // 12
    m = (m - 1) % 12 + 1
    return f"{y:04d}-{m:02d}-01"


def score(metrics: dict) -> float:
    """Selection rule: return / drawdown, requires a minimum number of trades."""
    if metrics["trades"] < MIN_TRAIN_TRADES:
        return float("-inf")
    return metrics["net_return_pct"] / max(metrics["max_drawdown_pct"], 1.0)


def bt(bars, funding, params, start, end, costs=COSTS):
    return run_backtest(bars, funding, params, costs, RESEARCH_LIMITS, RESEARCH_FILTERS,
                        ms(start), ms(end), START_EQUITY)


def select(bars, funding, start, end):
    table = []
    for p in GRID:
        m = bt(bars, funding, p, start, end).metrics()
        table.append({"entry_len": p.entry_len, "stop_atr_mult": p.stop_atr_mult, **m, "score": score(m)})
    best = max(table, key=lambda r: r["score"])
    return StrategyParams(best["entry_len"], best["stop_atr_mult"]), table


def load(cache_dir):
    data.download(SYMBOL, INTERVAL, DATA_START, DATA_END, cache_dir)
    bars = data.load_bars(SYMBOL, INTERVAL, DATA_START, DATA_END, cache_dir)
    funding = data.load_funding(SYMBOL, DATA_START, DATA_END, cache_dir)
    gaps = data.check_gaps(bars, 3_600_000)
    return bars, funding, gaps


def _combine(results):
    from .backtest import compute_metrics
    trades = [t for r in results for t in r.trades]
    eq, curve = START_EQUITY, []
    for r in results:  # chain OOS windows: rescale each window's curve to running equity
        base = eq
        for t, e in r.equity_curve:
            curve.append((t, base * e / r.start_equity))
        eq = curve[-1][1]
    m = compute_metrics(trades, curve, START_EQUITY)
    # trade PnL is in each window's own 10k scale; return/DD use the chained curve
    return m


def freeze(cache_dir: str, out_dir: str) -> dict:
    bars, funding, gaps = load(cache_dir)
    dev_s, dev_e = SPLITS["development"]
    dev_best, dev_table = select(bars, funding, dev_s, dev_e)

    wf_s, wf_e = SPLITS["walk_forward"]
    windows, oos_results = [], []
    cur = wf_s
    while cur < wf_e:
        nxt = min(add_months(cur, WF_STEP_MONTHS), wf_e)
        p, _ = select(bars, funding, dev_s, cur)           # anchored: all data before the window
        r = bt(bars, funding, p, cur, nxt)
        oos_results.append(r)
        windows.append({"train": [dev_s, cur], "test": [cur, nxt], "params": asdict(p), "oos": r.metrics()})
        cur = nxt
    wf_metrics = _combine(oos_results)
    final_params, full_table = select(bars, funding, dev_s, wf_e)

    frozen = {
        "frozen_at_utc": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "symbol": SYMBOL, "interval": INTERVAL,
        "data_range": [DATA_START, DATA_END], "bars": len(bars), "funding_rows": len(funding),
        "data_gaps": len(gaps), "splits": SPLITS, "grid": [asdict(p) for p in GRID],
        "selection_rule": "max net_return_pct / max(max_drawdown_pct,1) with >= %d trades" % MIN_TRAIN_TRADES,
        "costs": asdict(COSTS), "research_limits": asdict(RESEARCH_LIMITS),
        "research_filters": asdict(RESEARCH_FILTERS), "criteria": CRITERIA,
        "params": asdict(final_params), "code_sha256": code_hash(),
        "development": {"selected": asdict(dev_best), "table": dev_table},
        "walk_forward": {"windows": windows, "combined_oos": wf_metrics},
        "pre_final_selection_table": full_table,
    }
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, "frozen.json")
    if os.path.exists(path):
        raise SystemExit(f"{path} already exists; delete it deliberately to re-freeze (this resets the protocol).")
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(frozen, fh, indent=2)
    return frozen


def final(cache_dir: str, out_dir: str) -> dict:
    fpath = os.path.join(out_dir, "frozen.json")
    rpath = os.path.join(out_dir, "final_report.json")
    if not os.path.exists(fpath):
        raise SystemExit("frozen.json missing: run `research freeze` first.")
    if os.path.exists(rpath):
        raise SystemExit("final_report.json already exists: the final test is single-use.")
    frozen = json.load(open(fpath, encoding="utf-8"))
    if frozen["code_sha256"] != code_hash():
        raise SystemExit("strategy/backtest code changed after freezing; final test refused.")
    bars, funding, _ = load(cache_dir)
    p = StrategyParams(**frozen["params"])
    fs, fe = SPLITS["final_test"]
    res = bt(bars, funding, p, fs, fe)
    m = res.metrics()
    cost_sens = {f"{x}x": bt(bars, funding, p, fs, fe, COSTS.scaled(x)).metrics() for x in (0.0, 1.0, 1.5, 2.0, 3.0)}
    param_sens = []
    for dn in (-12, 0, 12):
        for dk in (-0.5, 0.0, 0.5):
            q = StrategyParams(p.entry_len + dn, p.stop_atr_mult + dk)
            mm = bt(bars, funding, q, fs, fe).metrics()
            param_sens.append({"entry_len": q.entry_len, "stop_atr_mult": q.stop_atr_mult, **mm})
    bh = buy_and_hold(bars, funding, COSTS, ms(fs), ms(fe), START_EQUITY)
    wf = frozen["walk_forward"]["combined_oos"]
    c = frozen["criteria"]
    checks = {
        "wf_trades": (wf["trades"], wf["trades"] >= c["wf_min_trades"]),
        "wf_profit_factor": (wf["profit_factor"], wf["profit_factor"] >= c["wf_min_profit_factor"]),
        "wf_net_return_pct": (wf["net_return_pct"], wf["net_return_pct"] > c["wf_min_net_return_pct"]),
        "final_trades": (m["trades"], m["trades"] >= c["final_min_trades"]),
        "final_profit_factor": (m["profit_factor"], m["profit_factor"] >= c["final_min_profit_factor"]),
        "final_net_return_pct": (m["net_return_pct"], m["net_return_pct"] > c["final_min_net_return_pct"]),
        "final_expectancy": (m["expectancy_per_trade"], m["expectancy_per_trade"] > c["final_min_expectancy"]),
        "final_max_drawdown_pct": (m["max_drawdown_pct"], m["max_drawdown_pct"] <= c["final_max_drawdown_pct"]),
        "final_2x_cost_net_return_pct": (cost_sens["2.0x"]["net_return_pct"],
                                         cost_sens["2.0x"]["net_return_pct"] > c["final_2x_cost_min_net_return_pct"]),
    }
    passed = all(ok for _, ok in checks.values())
    report = {
        "generated_at_utc": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "frozen_code_sha256": frozen["code_sha256"], "params": frozen["params"],
        "symbol": frozen["symbol"], "interval": frozen["interval"], "final_window": [fs, fe],
        "final_metrics": m, "buy_and_hold": bh, "cost_sensitivity": cost_sens,
        "param_sensitivity": param_sens,
        "checks": {k: {"value": v, "pass": ok} for k, (v, ok) in checks.items()},
        "passed": passed,
        "failed_checks": [k for k, (_, ok) in checks.items() if not ok],
        "trades": trades_to_dicts(res.trades),
    }
    with open(rpath, "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2)
    return report


def live_gate(out_dir: str, symbol: str, interval: str) -> tuple[bool, list[str], dict | None]:
    """Live trading is allowed only if the frozen final test passed for this exact code/symbol/interval."""
    reasons = []
    try:
        frozen = json.load(open(os.path.join(out_dir, "frozen.json"), encoding="utf-8"))
        rep = json.load(open(os.path.join(out_dir, "final_report.json"), encoding="utf-8"))
    except FileNotFoundError as e:
        return False, [f"research artifact missing: {os.path.basename(e.filename)}"], None
    if frozen["code_sha256"] != code_hash() or rep["frozen_code_sha256"] != frozen["code_sha256"]:
        reasons.append("strategy code differs from the frozen/tested version")
    if (frozen["symbol"], frozen["interval"]) != (symbol, interval):
        reasons.append(f"tested on {frozen['symbol']} {frozen['interval']}, configured {symbol} {interval}")
    if not rep.get("passed"):
        reasons.append("final test failed: " + ", ".join(rep.get("failed_checks", [])))
    return not reasons, reasons, frozen
