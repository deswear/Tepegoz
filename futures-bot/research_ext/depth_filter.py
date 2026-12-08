"""Layer a pre-registered depth/OI rule on top of an existing strategy.

Exits and non-entries pass through. A blocked entry becomes NONE.
"""
from __future__ import annotations

from typing import Optional, Sequence

from tfbot.strategy import Signal

from .depth_features import BarFeatures, entry_allowed


class DepthOIFilter:
    def __init__(self, inner, features: Sequence[BarFeatures], variant: str):
        self.inner = inner
        self.features = list(features)
        self.variant = variant
        self.p = inner.p

    def precompute(self, highs, lows, closes):
        return self.inner.precompute(highs, lows, closes)

    def decide(self, highs, lows, closes, t, position_side, atr) -> Signal:
        sig = self.inner.decide(highs, lows, closes, t, position_side, atr)
        if sig.action != "ENTER":
            return sig
        feat = self.features[t] if 0 <= t < len(self.features) else BarFeatures(None, None, None)
        ok, why = entry_allowed(self.variant, sig.side, feat)
        if ok:
            return sig
        return Signal("NONE", reason=f"filtered: {self.variant}: {why}")


def plain_v3_strategy(bars, funding, flow, params, trend_ema: int, orderflow_cfg: dict):
    from tfbot.orderflow import OrderFlowDonchian
    return OrderFlowDonchian(params, bars, funding, flow, trend_ema=trend_ema, **orderflow_cfg)
