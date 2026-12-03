"""Donchian channel trend-following strategy (shared by every mode).

Definitions at the close of bar t (only closed bars are ever used):
  ATR_t        = Wilder ATR(atr_len) of bars [.. t]
  HH_N(t)      = max(high[t-N .. t-1])         LL_N(t) = min(low[t-N .. t-1])
  M            = max(2, N // 2)                (exit channel)

  Flat:
    LONG  entry if close_t > HH_N(t)
    SHORT entry if close_t < LL_N(t)
  Long position:  EXIT if close_t < LL_M(t)
  Short position: EXIT if close_t > HH_M(t)

  Protective stop (sent to the exchange): fill_price - side * k * ATR_t
  At most one action per bar; no pyramiding; no reversal on the same bar.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Optional, Sequence


@dataclass(frozen=True)
class StrategyParams:
    entry_len: int = 48
    stop_atr_mult: float = 2.0
    atr_len: int = 14

    @property
    def exit_len(self) -> int:
        return max(2, self.entry_len // 2)

    @property
    def warmup(self) -> int:
        return max(self.entry_len, self.atr_len) + 2


@dataclass(frozen=True)
class Signal:
    action: str            # "ENTER", "EXIT", "NONE"
    side: int = 0          # +1 long, -1 short (for ENTER) / position side (for EXIT)
    atr: float = 0.0
    stop_distance: float = 0.0
    reason: str = ""


def wilder_atr(highs: Sequence[float], lows: Sequence[float], closes: Sequence[float], n: int) -> list[Optional[float]]:
    out: list[Optional[float]] = [None] * len(closes)
    trs = []
    atr = None
    for i in range(len(closes)):
        if i == 0:
            tr = highs[0] - lows[0]
        else:
            pc = closes[i - 1]
            tr = max(highs[i] - lows[i], abs(highs[i] - pc), abs(lows[i] - pc))
        trs.append(tr)
        if i == n - 1:
            atr = sum(trs) / n
        elif i >= n:
            atr = (atr * (n - 1) + tr) / n
        out[i] = atr
    return out


class DonchianStrategy:
    def __init__(self, params: StrategyParams):
        self.p = params

    def precompute(self, highs, lows, closes):
        return wilder_atr(highs, lows, closes, self.p.atr_len)

    def decide(self, highs: Sequence[float], lows: Sequence[float], closes: Sequence[float],
               t: int, position_side: int, atr: Optional[float]) -> Signal:
        """Decision at the close of bar t using only bars <= t."""
        p = self.p
        if t < p.warmup or atr is None or atr <= 0:
            return Signal("NONE", reason="warmup")
        c = closes[t]
        if position_side > 0:
            ll = min(lows[t - p.exit_len:t])
            if c < ll:
                return Signal("EXIT", 1, atr, reason=f"close {c:.2f} < {p.exit_len}-bar low {ll:.2f}")
            return Signal("NONE", reason="hold long")
        if position_side < 0:
            hh = max(highs[t - p.exit_len:t])
            if c > hh:
                return Signal("EXIT", -1, atr, reason=f"close {c:.2f} > {p.exit_len}-bar high {hh:.2f}")
            return Signal("NONE", reason="hold short")
        hh = max(highs[t - p.entry_len:t])
        ll = min(lows[t - p.entry_len:t])
        dist = p.stop_atr_mult * atr
        if c > hh:
            return Signal("ENTER", 1, atr, dist, f"close {c:.2f} > {p.entry_len}-bar high {hh:.2f}; ATR {atr:.2f}")
        if c < ll:
            return Signal("ENTER", -1, atr, dist, f"close {c:.2f} < {p.entry_len}-bar low {ll:.2f}; ATR {atr:.2f}")
        return Signal("NONE", reason="no breakout")


class ThreeDownStrategy(DonchianStrategy):
    """v3, long only: buy after 3 lower closes in a row, exit at the first higher close.
    Protective stop as in v1 (stop_atr_mult * ATR)."""

    def decide(self, highs, lows, closes, t, position_side, atr):
        if t < 4 or atr is None or atr <= 0:
            return Signal("NONE", reason="warmup")
        c = closes
        if position_side > 0:
            if c[t] > c[t - 1]:
                return Signal("EXIT", 1, atr, reason=f"close {c[t]:.2f} > previous {c[t - 1]:.2f}")
            return Signal("NONE", reason="hold long")
        if position_side < 0:
            return Signal("EXIT", -1, atr, reason="v3 is long only")
        if c[t] < c[t - 1] < c[t - 2] < c[t - 3]:
            return Signal("ENTER", 1, atr, self.p.stop_atr_mult * atr, f"3 lower closes; ATR {atr:.2f}")
        return Signal("NONE", reason="no 3-down pattern")
