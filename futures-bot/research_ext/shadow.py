"""Pure shadow decision: what plain v3 would do, and what each depth filter would do.

No orders, no account endpoints.
"""
from __future__ import annotations

from tfbot.data import Bar
from tfbot.orderflow import OrderFlowDonchian, compute_flow_from_raw_klines
from tfbot.strategy import StrategyParams

from .depth_features import BarFeatures, entry_allowed
from .prereg import depth_spec


def bars_from_klines(raw) -> list[Bar]:
    return [Bar(int(k[0]), float(k[1]), float(k[2]), float(k[3]), float(k[4]), float(k[5]), int(k[6]))
            for k in raw]


def v3_last_signal(raw_klines, params: StrategyParams, trend_ema: int, orderflow_cfg: dict):
    bars = bars_from_klines(raw_klines)
    flow = compute_flow_from_raw_klines(raw_klines)
    strat = OrderFlowDonchian(params, bars, [], flow, trend_ema=trend_ema, **orderflow_cfg)
    H = [b.high for b in bars]
    L = [b.low for b in bars]
    C = [b.close for b in bars]
    atr = strat.precompute(H, L, C)
    t = len(bars) - 1
    return strat.decide(H, L, C, t, 0, atr[t]), bars[t]


def shadow_record(raw_klines, features: BarFeatures, *, params: StrategyParams, trend_ema: int,
                  orderflow_cfg: dict, symbol: str, interval: str) -> dict:
    """Log the plain v3 signal and every pre-registered filter. Does not change the signal."""
    sig, bar = v3_last_signal(raw_klines, params, trend_ema, orderflow_cfg)
    spec = depth_spec()
    filters = None
    if sig.action == "ENTER":
        filters = {}
        for variant in spec["variants"]:
            ok, why = entry_allowed(variant["id"], sig.side, features)
            filters[variant["id"]] = {"allow": ok, "reason": why}
    return {
        "symbol": symbol,
        "interval": interval,
        "bar_open": bar.open_time,
        "bar_close_time": bar.close_time,
        "close": bar.close,
        "v3_action": sig.action,
        "v3_side": sig.side,
        "v3_reason": sig.reason,
        "stop_distance": sig.stop_distance,
        "filters": filters,
        "orders": False,
    }
