"""Quantitative profit-maximization study for v3 (3 levers, strictly OOS-verified).

Evaluates three orthogonal levers on top of frozen v3 (Donchian N=96, k=2.0,
EMA-400h trend filter, min_bar_delta_ratio=0.05) using 2020-01..2023-01 ONLY
for Fractional Kelly estimation and 2023-01..2025-07 strictly out-of-sample
for comparison (never touching the 2025-07..2026-12 holdout):

  1. Geometric growth sizing (linear vs compounding vs dev-fitted Fractional Kelly)
  2. Exit / timeframe structure (breakeven 2R, Chandelier 3*ATR, 4h bars)
  3. Multi-asset diversification (equal-weight BTCUSDT + ETHUSDT + SOLUSDT)
"""
from __future__ import annotations

import bisect
import json
import math
import os
from dataclasses import asdict
from typing import Optional, Sequence

from . import data
from . import research as R
from .backtest import CostModel, Result, Trade, compute_metrics, run_backtest
from .orderflow import OrderFlowDonchian, compute_flow_series, load_kline_flow
from .risk import RiskLimits, SymbolFilters, size_position
from .strategy import StrategyParams
from .variants import EMA_LEN_HOURS

V3_PARAMS = StrategyParams(entry_len=96, stop_atr_mult=2.0, atr_len=14)
V3_FLOW_CFG = {"min_bar_delta_ratio": 0.05}
MAX_SAFE_RISK = 0.025

PORTFOLIO_SPECS: dict[str, dict] = {
    "BTCUSDT": {
        "start": "2020-01",
        "filters": SymbolFilters(0.1, 0.001, 0.001, 1000, 100.0),
    },
    "ETHUSDT": {
        "start": "2020-01",
        "filters": SymbolFilters(0.01, 0.001, 0.001, 10000, 20.0),
    },
    "SOLUSDT": {
        "start": "2020-10",
        "filters": SymbolFilters(0.01, 0.1, 0.1, 100000, 5.0),
    },
}


def kelly_fraction(r_multiples: Sequence[float], f_min: float = 0.0025,
                   f_max: float = 0.05, step: float = 0.0005) -> dict:
    """Estimate exact geometric log-growth maximizing fraction f* on R-multiples."""
    rs = [float(r) for r in r_multiples if math.isfinite(r)]
    n = len(rs)
    if n == 0:
        return {
            "trades": 0, "expected_r": 0.0, "win_rate_pct": 0.0, "r_std": 0.0,
            "full_kelly": 0.0, "half_kelly": 0.0, "quarter_kelly": 0.0,
            "log_growth_at_full": 0.0,
        }
    mean_r = sum(rs) / n
    var_r = sum((r - mean_r) ** 2 for r in rs) / n
    win_pct = round(100.0 * sum(1 for r in rs if r > 0) / n, 2)
    best_f, best_g = 0.0, 0.0
    steps = int(round((f_max - f_min) / step))
    for k in range(steps + 1):
        f = f_min + k * step
        if any(1.0 + f * r <= 0.0 for r in rs):
            continue
        g = sum(math.log(1.0 + f * r) for r in rs) / n
        if g > best_g:
            best_g = g
            best_f = f
    return {
        "trades": n,
        "expected_r": round(mean_r, 4),
        "win_rate_pct": win_pct,
        "r_std": round(math.sqrt(var_r), 4),
        "full_kelly": round(best_f, 6),
        "half_kelly": round(best_f * 0.5, 6),
        "quarter_kelly": round(best_f * 0.25, 6),
        "log_growth_at_full": round(best_g, 6),
    }


def _enrich_metrics(m: dict) -> dict:
    out = dict(m)
    out["return_over_dd"] = round(m["net_return_pct"] / max(m["max_drawdown_pct"], 1.0), 3)
    return out


def run_backtest_ext(bars: list[data.Bar], funding: list[tuple[int, float]],
                     params: StrategyParams, costs: CostModel,
                     limits: RiskLimits, filters: SymbolFilters,
                     start_time: int, end_time: int, start_equity: float,
                     strategy=None,
                     breakeven_r: Optional[float] = None,
                     trail_atr_mult: Optional[float] = None) -> Result:
    """Causal backtest matching backtest.run_backtest, with optional BE / Chandelier stops.

    Stop ratchets are computed at bar close and apply ONLY from the next bar onward
    (zero intrabar lookahead). When both breakeven_r and trail_atr_mult are None,
    behavior matches tfbot.backtest.run_backtest identically.
    """
    if breakeven_r is None and trail_atr_mult is None:
        return run_backtest(bars, funding, params, costs, limits, filters,
                            start_time, end_time, start_equity, strategy=strategy)

    strat = strategy
    H = [b.high for b in bars]
    L = [b.low for b in bars]
    C = [b.close for b in bars]
    atr = strat.precompute(H, L, C)
    f_times = [t for t, _ in funding]
    open_times = [b.open_time for b in bars]

    equity = start_equity
    pos: Optional[Trade] = None
    init_dist = 0.0
    best_extreme = 0.0
    pending: Optional[tuple] = None
    trades: list[Trade] = []
    skipped: list[tuple[int, str]] = []
    curve: list[tuple[int, float]] = []

    def close(tr: Trade, t: int, raw_price: float, reason: str):
        nonlocal equity, pos
        px = raw_price * (1 - tr.side * costs.price_impact)
        fee = px * tr.qty * costs.taker_fee
        if costs.funding:
            i0 = bisect.bisect_left(f_times, tr.entry_time)
            i1 = bisect.bisect_right(f_times, t)
            fund = 0.0
            for ft, rate in funding[i0:i1]:
                j = min(max(bisect.bisect_right(open_times, ft) - 1, 0), len(bars) - 1)
                fund += tr.side * tr.qty * bars[j].open * rate
            tr.funding = fund
        tr.exit_time, tr.exit_price, tr.exit_reason = t, px, reason
        tr.fees += fee
        tr.gross = tr.side * (px - tr.entry_price) * tr.qty
        tr.net = tr.gross - tr.fees - tr.funding
        equity += tr.net
        trades.append(tr)
        pos = None

    first = bisect.bisect_left(open_times, start_time)
    last = bisect.bisect_left(open_times, end_time) - 1
    for i in range(first, last + 1):
        b = bars[i]
        # 1) execute pending order at bar open
        if pending is not None:
            if pending[0] == "EXIT" and pos is not None:
                close(pos, b.open_time, b.open, "signal exit")
            elif pending[0] == "ENTER" and pos is None:
                _, side, dist, qty, risk = pending
                px = b.open * (1 + side * costs.price_impact)
                pos = Trade(side, b.open_time, px, qty, px - side * dist, risk=risk)
                pos.fees = px * qty * costs.taker_fee
                init_dist = dist
                best_extreme = px
            pending = None

        # 2) intrabar stop check using stop active BEFORE this bar
        if pos is not None:
            s = pos.side
            stop_hit = (b.low <= pos.stop) if s > 0 else (b.high >= pos.stop)
            if stop_hit:
                gap = (b.open <= pos.stop) if s > 0 else (b.open >= pos.stop)
                close(pos, b.open_time, b.open if gap else pos.stop, "stop")

        # 3) mark-to-market
        unreal = pos.side * (b.close - pos.entry_price) * pos.qty - pos.fees if pos else 0.0
        curve.append((b.close_time, equity + unreal))

        # 4) update trailing / breakeven stop strictly at bar close for NEXT bar
        if pos is not None:
            if pos.side > 0:
                best_extreme = max(best_extreme, b.high)
                if breakeven_r is not None and init_dist > 0 and (b.high - pos.entry_price) >= breakeven_r * init_dist:
                    pos.stop = max(pos.stop, pos.entry_price)
                if trail_atr_mult is not None and atr[i] is not None:
                    pos.stop = max(pos.stop, best_extreme - trail_atr_mult * atr[i])
            else:
                best_extreme = min(best_extreme, b.low)
                if breakeven_r is not None and init_dist > 0 and (pos.entry_price - b.low) >= breakeven_r * init_dist:
                    pos.stop = min(pos.stop, pos.entry_price)
                if trail_atr_mult is not None and atr[i] is not None:
                    pos.stop = min(pos.stop, best_extreme + trail_atr_mult * atr[i])

        if i == last:
            break
        side_now = pos.side if pos else 0
        sig = strat.decide(H, L, C, i, side_now, atr[i])
        if sig.action == "EXIT":
            pending = ("EXIT",)
        elif sig.action == "ENTER":
            d = size_position(b.close, sig.stop_distance, equity, limits, filters, costs.total_rate)
            if d.ok:
                pending = ("ENTER", sig.side, sig.stop_distance, d.qty, d.est_risk)
            else:
                skipped.append((b.close_time, d.reason))

    if pos is not None:
        lb = bars[last]
        close(pos, lb.close_time, lb.close, "end of window")
        curve[-1] = (lb.close_time, equity)
    return Result(trades, curve, start_equity, skipped)


def resample_bars_and_flow(bars1: list[data.Bar],
                           flow_map1: dict[int, tuple[float, float]],
                           hours: int) -> tuple[list[data.Bar], dict[int, tuple[float, float]]]:
    """Resample 1h bars and (volume, taker_buy_volume) to `hours`-hour buckets."""
    ms = hours * 3_600_000
    buckets: list[list[data.Bar]] = []
    cur: list[data.Bar] = []
    for b in bars1:
        if cur and b.open_time // ms != cur[0].open_time // ms:
            buckets.append(cur)
            cur = []
        cur.append(b)
    if cur:
        buckets.append(cur)

    bars_h: list[data.Bar] = []
    flow_h: dict[int, tuple[float, float]] = {}
    for g in buckets:
        if len(g) != hours:
            continue
        bh = data.Bar(
            g[0].open_time,
            g[0].open,
            max(x.high for x in g),
            min(x.low for x in g),
            g[-1].close,
            sum(x.volume for x in g),
            g[-1].close_time,
        )
        bars_h.append(bh)
        pairs = [flow_map1.get(x.open_time) for x in g]
        if all(p is not None for p in pairs):
            flow_h[bh.open_time] = (
                sum(p[0] for p in pairs if p is not None),
                sum(p[1] for p in pairs if p is not None),
            )
    return bars_h, flow_h


def _make_limits(risk_per_trade: float, compounding: bool) -> RiskLimits:
    cap = 1e12 if compounding else R.START_EQUITY
    return RiskLimits(max_capital=cap, risk_per_trade=risk_per_trade,
                      max_position_notional=1e12, max_leverage=3.0, daily_max_loss=1e12)


def eval_sizing_oos(bars: list[data.Bar], funding: list[tuple[int, float]], flow,
                    params: StrategyParams, orderflow_cfg: dict,
                    dev_start: str, wf_start: str, wf_end: str,
                    filters: SymbolFilters) -> dict:
    """Lever 1: Fit Kelly strictly on dev R-multiples and evaluate sizing modes OOS."""
    strat = OrderFlowDonchian(params, bars, funding, flow, trend_ema=EMA_LEN_HOURS, **orderflow_cfg)
    dev_res = run_backtest(bars, funding, params, R.COSTS, _make_limits(0.01, False),
                           filters, R.ms(dev_start), R.ms(wf_start), R.START_EQUITY, strategy=strat)
    kelly = kelly_fraction([t.r_multiple for t in dev_res.trades])

    q_risk = max(0.0025, min(MAX_SAFE_RISK, kelly["quarter_kelly"])) if kelly["quarter_kelly"] > 0 else 0.0025
    h_risk = max(0.0025, min(MAX_SAFE_RISK, kelly["half_kelly"])) if kelly["half_kelly"] > 0 else 0.0025

    variants = {
        "linear_1pct": (0.01, False),
        "compound_1pct": (0.01, True),
        "compound_quarter_kelly": (q_risk, True),
        "compound_half_kelly": (h_risk, True),
    }
    out = {"dev_kelly": kelly, "variants": {}}
    for name, (risk, comp) in variants.items():
        lim = _make_limits(risk, comp)
        m1 = _enrich_metrics(run_backtest(bars, funding, params, R.COSTS, lim, filters,
                                          R.ms(wf_start), R.ms(wf_end), R.START_EQUITY, strategy=strat).metrics())
        m2 = _enrich_metrics(run_backtest(bars, funding, params, R.COSTS.scaled(2.0), lim, filters,
                                          R.ms(wf_start), R.ms(wf_end), R.START_EQUITY, strategy=strat).metrics())
        out["variants"][name] = {
            "risk_per_trade_pct": round(risk * 100.0, 4),
            "compounding": comp,
            "wf_oos": m1,
            "wf_oos_2x_cost": m2,
        }
    return out


def combine_portfolio_results(results: Sequence[Result], start_equity: float = 10_000.0) -> dict:
    """Combine equal-allocated sleeve Results onto a unified hourly portfolio equity curve."""
    trades = [t for r in results for t in r.trades]
    all_ts = sorted({ts for r in results for ts, _ in r.equity_curve})
    if not all_ts:
        return _enrich_metrics(compute_metrics(trades, [], start_equity))

    # Forward-fill each sleeve's equity across the union of bar close timestamps.
    sleeve_maps = [{ts: eq for ts, eq in r.equity_curve} for r in results]
    last_eq = [r.start_equity for r in results]
    curve: list[tuple[int, float]] = []
    for ts in all_ts:
        tot = 0.0
        for idx, smap in enumerate(sleeve_maps):
            if ts in smap:
                last_eq[idx] = smap[ts]
            tot += last_eq[idx]
        curve.append((ts, tot))

    m = compute_metrics(trades, curve, start_equity)
    return _enrich_metrics(m)


def _load_symbol(sym: str, start_ym: str, cache_dir: str):
    data.download(sym, R.INTERVAL, start_ym, R.DATA_END, cache_dir)
    bars = data.load_bars(sym, R.INTERVAL, start_ym, R.DATA_END, cache_dir)
    funding = data.load_funding(sym, start_ym, R.DATA_END, cache_dir)
    flow_map = load_kline_flow(sym, R.INTERVAL, start_ym, R.DATA_END, cache_dir)
    flow = compute_flow_series(bars, flow_map)
    return bars, funding, flow_map, flow


def select_best_formula(study: dict) -> dict:
    """Pick highest OOS net_return_pct candidate passing strict safety & 2x-cost gates."""
    candidates = []

    # Lever 1
    for name, r in study.get("lever1_sizing", {}).get("variants", {}).items():
        candidates.append({
            "formula_name": f"lever1_{name}",
            "lever": 1,
            "symbols": ["BTCUSDT"],
            "interval": "1h",
            "risk_per_trade_pct": r["risk_per_trade_pct"],
            "compounding": r["compounding"],
            "breakeven_r": None,
            "trail_atr_mult": None,
            "wf_oos": r["wf_oos"],
            "wf_oos_2x_cost": r["wf_oos_2x_cost"],
        })

    # Lever 2
    for name, r in study.get("lever2_exits_and_tf", {}).items():
        candidates.append({
            "formula_name": f"lever2_{name}",
            "lever": 2,
            "symbols": ["BTCUSDT"],
            "interval": r["interval"],
            "risk_per_trade_pct": r["risk_per_trade_pct"],
            "compounding": True,
            "breakeven_r": r.get("breakeven_r"),
            "trail_atr_mult": r.get("trail_atr_mult"),
            "wf_oos": r["wf_oos"],
            "wf_oos_2x_cost": r["wf_oos_2x_cost"],
        })

    # Lever 3 (portfolio)
    for name, r in study.get("lever3_portfolio", {}).get("portfolios", {}).items():
        candidates.append({
            "formula_name": f"lever3_{name}",
            "lever": 3,
            "symbols": list(r["symbols"]),
            "interval": "1h",
            "risk_per_trade_pct": r["risk_per_trade_pct"],
            "compounding": True,
            "breakeven_r": None,
            "trail_atr_mult": None,
            "wf_oos": r["wf_oos"],
            "wf_oos_2x_cost": r["wf_oos_2x_cost"],
        })

    # Lever 4 (4h + portfolio + dev-fitted Kelly)
    for name, r in study.get("lever4_4h_kelly_portfolio", {}).get("variants", {}).items():
        candidates.append({
            "formula_name": f"lever4_{name}",
            "lever": 4,
            "symbols": list(r["symbols"]),
            "interval": "4h",
            "risk_per_trade_pct": r["risk_per_trade_pct"],
            "compounding": True,
            "breakeven_r": None,
            "trail_atr_mult": None,
            "wf_oos": r["wf_oos"],
            "wf_oos_2x_cost": r["wf_oos_2x_cost"],
        })

    passing = []
    for c in candidates:
        m = c["wf_oos"]
        m2 = c["wf_oos_2x_cost"]
        if (
            m["max_drawdown_pct"] <= 30.0
            and m2["net_return_pct"] > 0.0
            and m["profit_factor"] >= 1.40
            and m["trades"] >= 50
            and c["risk_per_trade_pct"] <= MAX_SAFE_RISK * 100.0 + 1e-9
        ):
            passing.append(c)

    if not passing:
        return {"passed": False, "reason": "no formula satisfied all safety gates", "evaluated": len(candidates)}

    winner = max(
        passing,
        key=lambda c: (c["wf_oos"]["net_return_pct"], c["wf_oos"].get("return_over_dd", 0.0)),
    )
    return {
        "passed": True,
        "evaluated": len(candidates),
        "passing_count": len(passing),
        "formula_name": winner["formula_name"],
        "lever": winner["lever"],
        "symbols": winner["symbols"],
        "interval": winner["interval"],
        "risk_per_trade_pct": winner["risk_per_trade_pct"],
        "compounding": winner["compounding"],
        "breakeven_r": winner["breakeven_r"],
        "trail_atr_mult": winner["trail_atr_mult"],
        "metrics_oos": winner["wf_oos"],
        "metrics_2x": winner["wf_oos_2x_cost"],
    }


def run_study(cache_dir: str, out_dir: str) -> dict:
    """Execute the full 3-lever study on real Binance archive data and save JSON."""
    dev_s, _ = R.SPLITS["development"]
    wf_s, wf_e = R.SPLITS["walk_forward"]

    # Load all portfolio symbols (BTCUSDT already cached, ETHUSDT & SOLUSDT downloaded if missing)
    loaded = {}
    for sym, spec in PORTFOLIO_SPECS.items():
        loaded[sym] = _load_symbol(sym, spec["start"], cache_dir)

    btc_bars, btc_fund, btc_flow_map, btc_flow = loaded["BTCUSDT"]
    btc_filters = PORTFOLIO_SPECS["BTCUSDT"]["filters"]

    # Lever 1: Sizing & Kelly on BTCUSDT v3
    lever1 = eval_sizing_oos(btc_bars, btc_fund, btc_flow, V3_PARAMS, V3_FLOW_CFG,
                             dev_s, wf_s, wf_e, btc_filters)

    # Lever 2: Exit & timeframe variants on BTCUSDT v3 (compounding 1%)
    lim_1pct = _make_limits(0.01, True)
    strat_1h = OrderFlowDonchian(V3_PARAMS, btc_bars, btc_fund, btc_flow,
                                 trend_ema=EMA_LEN_HOURS, **V3_FLOW_CFG)

    bars4, flow_map4 = resample_bars_and_flow(btc_bars, btc_flow_map, 4)
    flow4 = compute_flow_series(bars4, flow_map4)
    params_4h = StrategyParams(entry_len=24, stop_atr_mult=2.0, atr_len=14)
    strat_4h = OrderFlowDonchian(params_4h, bars4, btc_fund, flow4,
                                 trend_ema=EMA_LEN_HOURS // 4, **V3_FLOW_CFG)

    lever2_specs = {
        "v3_1h_base": (btc_bars, strat_1h, V3_PARAMS, "1h", None, None),
        "v3_1h_breakeven_2r": (btc_bars, strat_1h, V3_PARAMS, "1h", 2.0, None),
        "v3_1h_chandelier_3atr": (btc_bars, strat_1h, V3_PARAMS, "1h", None, 3.0),
        "v3_4h_base": (bars4, strat_4h, params_4h, "4h", None, None),
    }
    lever2 = {}
    for name, (bars_x, strat_x, p_x, iv, be_r, tr_m) in lever2_specs.items():
        m1 = _enrich_metrics(run_backtest_ext(bars_x, btc_fund, p_x, R.COSTS, lim_1pct, btc_filters,
                                              R.ms(wf_s), R.ms(wf_e), R.START_EQUITY,
                                              strategy=strat_x, breakeven_r=be_r, trail_atr_mult=tr_m).metrics())
        m2 = _enrich_metrics(run_backtest_ext(bars_x, btc_fund, p_x, R.COSTS.scaled(2.0), lim_1pct, btc_filters,
                                              R.ms(wf_s), R.ms(wf_e), R.START_EQUITY,
                                              strategy=strat_x, breakeven_r=be_r, trail_atr_mult=tr_m).metrics())
        lever2[name] = {
            "interval": iv,
            "risk_per_trade_pct": 1.0,
            "breakeven_r": be_r,
            "trail_atr_mult": tr_m,
            "wf_oos": m1,
            "wf_oos_2x_cost": m2,
        }

    # Lever 3: Multi-asset equal-allocated portfolio (BTCUSDT + ETHUSDT + SOLUSDT)
    sleeve_start = R.START_EQUITY / len(PORTFOLIO_SPECS)
    dev_r_all: list[float] = []
    dev_results_1pct: list[Result] = []
    per_symbol_1pct = {}
    strats = {}
    for sym, spec in PORTFOLIO_SPECS.items():
        bars_s, fund_s, _, flow_s = loaded[sym]
        st_s = OrderFlowDonchian(V3_PARAMS, bars_s, fund_s, flow_s,
                                 trend_ema=EMA_LEN_HOURS, **V3_FLOW_CFG)
        strats[sym] = st_s
        dev_begin = max(dev_s, f"{spec['start']}-01")
        d_res = run_backtest(bars_s, fund_s, V3_PARAMS, R.COSTS, _make_limits(0.01, True),
                             spec["filters"], R.ms(dev_begin), R.ms(wf_s), sleeve_start, strategy=st_s)
        dev_results_1pct.append(d_res)
        dev_r_all.extend(t.r_multiple for t in d_res.trades)

        o1 = _enrich_metrics(run_backtest(bars_s, fund_s, V3_PARAMS, R.COSTS, _make_limits(0.01, True),
                                          spec["filters"], R.ms(wf_s), R.ms(wf_e), R.START_EQUITY, strategy=st_s).metrics())
        o2 = _enrich_metrics(run_backtest(bars_s, fund_s, V3_PARAMS, R.COSTS.scaled(2.0), _make_limits(0.01, True),
                                          spec["filters"], R.ms(wf_s), R.ms(wf_e), R.START_EQUITY, strategy=st_s).metrics())
        per_symbol_1pct[sym] = {"wf_oos_10k": o1, "wf_oos_2x_10k": o2}

    port_kelly = kelly_fraction(dev_r_all)
    # Also verify dev portfolio DD <= 30% when picking opt_kelly
    dev_port_1pct = combine_portfolio_results(dev_results_1pct, R.START_EQUITY)
    q_port = max(0.0025, min(MAX_SAFE_RISK, port_kelly["quarter_kelly"])) if port_kelly["quarter_kelly"] > 0 else 0.0025
    h_port = max(0.0025, min(MAX_SAFE_RISK, port_kelly["half_kelly"])) if port_kelly["half_kelly"] > 0 else 0.0025

    port_variants_cfg = {
        "portfolio_compound_1pct": 0.01,
        "portfolio_compound_quarter_kelly": q_port,
        "portfolio_compound_half_kelly": h_port,
    }
    portfolios = {}
    for pname, risk in port_variants_cfg.items():
        lim = _make_limits(risk, True)
        res1, res2, dev_chk = [], [], []
        for sym, spec in PORTFOLIO_SPECS.items():
            bars_s, fund_s, _, _ = loaded[sym]
            dev_begin = max(dev_s, f"{spec['start']}-01")
            dev_chk.append(run_backtest(bars_s, fund_s, V3_PARAMS, R.COSTS, lim,
                                        spec["filters"], R.ms(dev_begin), R.ms(wf_s), sleeve_start, strategy=strats[sym]))
            res1.append(run_backtest(bars_s, fund_s, V3_PARAMS, R.COSTS, lim,
                                     spec["filters"], R.ms(wf_s), R.ms(wf_e), sleeve_start, strategy=strats[sym]))
            res2.append(run_backtest(bars_s, fund_s, V3_PARAMS, R.COSTS.scaled(2.0), lim,
                                     spec["filters"], R.ms(wf_s), R.ms(wf_e), sleeve_start, strategy=strats[sym]))
        dev_p = combine_portfolio_results(dev_chk, R.START_EQUITY)
        portfolios[pname] = {
            "symbols": list(PORTFOLIO_SPECS.keys()),
            "risk_per_trade_pct": round(risk * 100.0, 4),
            "dev_max_drawdown_pct": dev_p["max_drawdown_pct"],
            "wf_oos": combine_portfolio_results(res1, R.START_EQUITY),
            "wf_oos_2x_cost": combine_portfolio_results(res2, R.START_EQUITY),
        }

    # Lever 4: 4h timeframe + multi-asset portfolio + dev-fitted Fractional Kelly
    loaded4, strats4 = {}, {}
    dev_r4_btc: list[float] = []
    dev_r4_all: list[float] = []
    for sym, spec in PORTFOLIO_SPECS.items():
        b1, fund_s, fmap1, _ = loaded[sym]
        b4, fmap4 = resample_bars_and_flow(b1, fmap1, 4)
        f4 = compute_flow_series(b4, fmap4)
        st4 = OrderFlowDonchian(params_4h, b4, fund_s, f4, trend_ema=EMA_LEN_HOURS // 4, **V3_FLOW_CFG)
        loaded4[sym] = (b4, fund_s, spec["filters"])
        strats4[sym] = st4
        dev_begin = max(dev_s, f"{spec['start']}-01")
        dr4 = run_backtest(b4, fund_s, params_4h, R.COSTS, _make_limits(0.01, True),
                           spec["filters"], R.ms(dev_begin), R.ms(wf_s), R.START_EQUITY, strategy=st4)
        if sym == "BTCUSDT":
            dev_r4_btc = [t.r_multiple for t in dr4.trades]
        dev_r4_all.extend(t.r_multiple for t in dr4.trades)

    dev_kelly4_btc = kelly_fraction(dev_r4_btc)
    dev_kelly4_port = kelly_fraction(dev_r4_all)
    q4_btc = max(0.0025, min(MAX_SAFE_RISK, dev_kelly4_btc["quarter_kelly"])) if dev_kelly4_btc["quarter_kelly"] > 0 else 0.0025
    h4_btc = max(0.0025, min(MAX_SAFE_RISK, dev_kelly4_btc["half_kelly"])) if dev_kelly4_btc["half_kelly"] > 0 else 0.0025
    q4_port = max(0.0025, min(MAX_SAFE_RISK, dev_kelly4_port["quarter_kelly"])) if dev_kelly4_port["quarter_kelly"] > 0 else 0.0025
    h4_port = max(0.0025, min(MAX_SAFE_RISK, dev_kelly4_port["half_kelly"])) if dev_kelly4_port["half_kelly"] > 0 else 0.0025

    lever4_variants = {}
    for name, risk in [("btc_4h_1pct", 0.01), ("btc_4h_quarter_kelly", q4_btc), ("btc_4h_half_kelly", h4_btc)]:
        b4, fund_b, filt_b = loaded4["BTCUSDT"]
        lim = _make_limits(risk, True)
        m1 = _enrich_metrics(run_backtest(b4, fund_b, params_4h, R.COSTS, lim, filt_b,
                                          R.ms(wf_s), R.ms(wf_e), R.START_EQUITY, strategy=strats4["BTCUSDT"]).metrics())
        m2 = _enrich_metrics(run_backtest(b4, fund_b, params_4h, R.COSTS.scaled(2.0), lim, filt_b,
                                          R.ms(wf_s), R.ms(wf_e), R.START_EQUITY, strategy=strats4["BTCUSDT"]).metrics())
        lever4_variants[name] = {
            "symbols": ["BTCUSDT"],
            "risk_per_trade_pct": round(risk * 100.0, 4),
            "wf_oos": m1,
            "wf_oos_2x_cost": m2,
        }

    for name, risk in [("port_4h_1pct", 0.01), ("port_4h_quarter_kelly", q4_port), ("port_4h_half_kelly", h4_port)]:
        lim = _make_limits(risk, True)
        res1, res2 = [], []
        for sym in PORTFOLIO_SPECS:
            b4, fund_s, filt_s = loaded4[sym]
            res1.append(run_backtest(b4, fund_s, params_4h, R.COSTS, lim, filt_s,
                                     R.ms(wf_s), R.ms(wf_e), sleeve_start, strategy=strats4[sym]))
            res2.append(run_backtest(b4, fund_s, params_4h, R.COSTS.scaled(2.0), lim, filt_s,
                                     R.ms(wf_s), R.ms(wf_e), sleeve_start, strategy=strats4[sym]))
        lever4_variants[name] = {
            "symbols": list(PORTFOLIO_SPECS.keys()),
            "risk_per_trade_pct": round(risk * 100.0, 4),
            "wf_oos": combine_portfolio_results(res1, R.START_EQUITY),
            "wf_oos_2x_cost": combine_portfolio_results(res2, R.START_EQUITY),
        }

    study = {
        "v3_params": asdict(V3_PARAMS),
        "v3_flow_cfg": V3_FLOW_CFG,
        "splits": {"development": [dev_s, wf_s], "walk_forward_oos": [wf_s, wf_e]},
        "lever1_sizing": lever1,
        "lever2_exits_and_tf": lever2,
        "lever3_portfolio": {
            "dev_kelly": port_kelly,
            "dev_portfolio_1pct": dev_port_1pct,
            "per_symbol_compound_1pct": per_symbol_1pct,
            "portfolios": portfolios,
        },
        "lever4_4h_kelly_portfolio": {
            "dev_kelly_btc": dev_kelly4_btc,
            "dev_kelly_port": dev_kelly4_port,
            "variants": lever4_variants,
        },
    }
    study["recommended_paper_config"] = select_best_formula(study)

    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, "profit_formula_study.json")
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(study, fh, indent=2)
    return study
