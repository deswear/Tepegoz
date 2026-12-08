"""Load the frozen v3 research bundle (klines, funding, taker-flow). No account calls."""
from __future__ import annotations

from tfbot import data, research as R
from tfbot.backtest import run_backtest
from tfbot.orderflow import compute_flow_series, load_kline_flow
from tfbot.strategy import StrategyParams

from .adoption import chain, windows
from .depth_eval import _month_end_before
from .depth_filter import plain_v3_strategy


def load_bundle(cache_dir: str, spec: dict):
    uni = spec["universe"]
    wf = spec["walk_forward"]
    symbol, interval = uni["symbol"], uni["interval"]
    kline_end = _month_end_before(wf["oos_end"])
    data.download(symbol, interval, "2020-01", kline_end, cache_dir)
    bars = data.load_bars(symbol, interval, "2020-01", kline_end, cache_dir)
    funding = data.load_funding(symbol, "2020-01", kline_end, cache_dir)
    flow = compute_flow_series(bars, load_kline_flow(symbol, interval, "2020-01", kline_end, cache_dir))
    return {"bars": bars, "funding": funding, "flow": flow,
            "gaps": len(data.check_gaps(bars, int(uni["bar_ms"])))}


def params_of(spec: dict) -> StrategyParams:
    v3 = spec["v3"]
    return StrategyParams(v3["entry_len"], v3["stop_atr_mult"], v3["atr_len"])


def run_oos(bundle, spec: dict, build_strategy, costs) -> dict:
    """``build_strategy()`` returns a fresh strategy (called once per OOS window)."""
    p = params_of(spec)
    wf = spec["walk_forward"]
    results = []
    for a, b in windows(wf["oos_start"], wf["oos_end"], int(wf["step_months"])):
        results.append(run_backtest(
            bundle["bars"], bundle["funding"], p, costs, R.RESEARCH_LIMITS, R.RESEARCH_FILTERS,
            R.ms(a), R.ms(b), R.START_EQUITY, strategy=build_strategy(),
        ))
    return chain(results)


def plain_factory(bundle, spec: dict):
    p = params_of(spec)
    v3 = spec["v3"]

    def build():
        return plain_v3_strategy(bundle["bars"], bundle["funding"], bundle["flow"], p,
                                 int(v3["trend_ema_hours"]), dict(v3["orderflow_cfg"]))
    return build
