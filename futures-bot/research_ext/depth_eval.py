"""Walk-forward OOS of the pre-registered depth/OI filters versus plain v3.

Uses frozen v3 parameters (no grid re-selection), the same OOS windows and
costs as the v3 study, and the same adoption thresholds. The 2025-07 holdout
is not read.
"""
from __future__ import annotations

import json
import os

from tfbot import data, research as R
from tfbot.backtest import run_backtest
from tfbot.orderflow import compute_flow_series, load_kline_flow
from tfbot.strategy import StrategyParams

from .adoption import chain, passes, windows
from .depth_archive import ensure_archives, load_depth_events, load_metric_events
from .depth_features import build_bar_features
from .depth_filter import DepthOIFilter, plain_v3_strategy
from .prereg import depth_spec


def _month_end_before(date: str) -> str:
    """YYYY-MM of the month containing the day before ``date`` (YYYY-MM-DD)."""
    y, m, d = map(int, date.split("-"))
    if d == 1:
        m -= 1
        if m == 0:
            y, m = y - 1, 12
    return f"{y:04d}-{m:02d}"


def prepare(cache_dir: str, spec: dict | None = None) -> dict:
    spec = spec or depth_spec()
    uni = spec["universe"]
    wf = spec["walk_forward"]
    symbol, interval = uni["symbol"], uni["interval"]
    kline_end = _month_end_before(wf["oos_end"])
    data.download(symbol, interval, "2020-01", kline_end, cache_dir)
    # One extra day of history so the 24h OI change exists on the first OOS bar.
    depth_start = "2022-12-01"
    depth_end = "2025-06-30"
    archives = ensure_archives(symbol, depth_start, depth_end, depth_start, depth_end, cache_dir)
    print(f"archives cached book={archives['bookDepth']['cached']} metrics={archives['metrics']['cached']}", flush=True)
    bars = data.load_bars(symbol, interval, "2020-01", kline_end, cache_dir)
    funding = data.load_funding(symbol, "2020-01", kline_end, cache_dir)
    flow = compute_flow_series(bars, load_kline_flow(symbol, interval, "2020-01", kline_end, cache_dir))
    rules = spec["feature_rules"]
    depth = load_depth_events(symbol, depth_start, depth_end, cache_dir, band_pct=int(rules["depth_band_pct"]))
    oi, taker = load_metric_events(symbol, depth_start, depth_end, cache_dir)
    print(f"bars={len(bars)} depth_events={len(depth)} oi_events={len(oi)}", flush=True)
    features = build_bar_features(
        [b.close_time for b in bars], depth, oi, taker,
        bar_ms=int(uni["bar_ms"]), oi_lookback_ms=int(rules["oi_lookback_ms"]),
        max_age_bars=int(rules["max_age_bars"]),
    )
    return {"bars": bars, "funding": funding, "flow": flow, "features": features,
            "archives": archives, "gaps": len(data.check_gaps(bars, int(uni["bar_ms"])))}


def _run_one(bundle, spec, variant: str | None, costs):
    v3 = spec["v3"]
    params = StrategyParams(v3["entry_len"], v3["stop_atr_mult"], v3["atr_len"])
    wf = spec["walk_forward"]
    results = []
    for a, b in windows(wf["oos_start"], wf["oos_end"], int(wf["step_months"])):
        inner = plain_v3_strategy(bundle["bars"], bundle["funding"], bundle["flow"], params,
                                  int(v3["trend_ema_hours"]), dict(v3["orderflow_cfg"]))
        strat = inner if variant is None else DepthOIFilter(inner, bundle["features"], variant)
        results.append(run_backtest(
            bundle["bars"], bundle["funding"], params, costs, R.RESEARCH_LIMITS, R.RESEARCH_FILTERS,
            R.ms(a), R.ms(b), R.START_EQUITY, strategy=strat,
        ))
    return chain(results)


def evaluate(cache_dir: str, spec: dict | None = None) -> dict:
    spec = spec or depth_spec()
    bundle = prepare(cache_dir, spec)
    rule = spec["adoption_vs_plain_v3"]
    base = _run_one(bundle, spec, None, R.COSTS)
    base2 = _run_one(bundle, spec, None, R.COSTS.scaled(2.0))
    results = {"plain_v3": {"wf_oos": base, "wf_oos_2x_cost": base2, "pass": None}}
    for variant in spec["variants"]:
        vid = variant["id"]
        m = _run_one(bundle, spec, vid, R.COSTS)
        m2 = _run_one(bundle, spec, vid, R.COSTS.scaled(2.0))
        ok = passes(m, m2, base, base2,
                    min_pf_improvement=float(rule["min_pf_improvement"]),
                    min_trades=int(rule["min_trades"]),
                    max_drawdown_pct=float(rule["max_drawdown_pct"]))
        results[vid] = {"rule": variant["rule"], "wf_oos": m, "wf_oos_2x_cost": m2, "pass": ok}
    covered = sum(1 for f in bundle["features"] if f.depth_imbalance is not None)
    return {
        "spec_id": spec["id"],
        "bars": len(bundle["bars"]),
        "gaps": bundle["gaps"],
        "depth_bars_aligned": covered,
        "archives": bundle["archives"],
        "results": results,
        "passing": [k for k, v in results.items() if v.get("pass")],
    }


def write_report(report: dict, path: str) -> None:
    os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2)
