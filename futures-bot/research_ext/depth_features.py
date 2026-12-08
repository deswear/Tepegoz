"""Causal bookDepth / metrics features aligned to closed bars.

A snapshot is usable at bar t only when its timestamp is <= the bar close and
not older than ``max_age_ms``. Later snapshots cannot change earlier bars.
"""
from __future__ import annotations

import bisect
from dataclasses import dataclass
from typing import Optional, Sequence


@dataclass(frozen=True)
class BarFeatures:
    depth_imbalance: Optional[float]
    oi_change_pct: Optional[float]
    taker_ls_ratio: Optional[float]


def align_last(query_ms: Sequence[int], event_ts: Sequence[int], event_vals: Sequence[float],
               max_age_ms: int) -> list[Optional[float]]:
    """Last event at or before each query, or None if missing or older than max_age_ms."""
    if max_age_ms < 0:
        raise ValueError("max_age_ms must be >= 0")
    out: list[Optional[float]] = []
    for q in query_ms:
        i = bisect.bisect_right(event_ts, q) - 1
        if i < 0 or q - event_ts[i] > max_age_ms:
            out.append(None)
        else:
            out.append(event_vals[i])
    return out


def oi_change_pct(query_ms: Sequence[int], event_ts: Sequence[int], event_vals: Sequence[float],
                  lookback_ms: int, max_age_ms: int) -> list[Optional[float]]:
    """(oi_now - oi_then) / abs(oi_then). ``then`` is the last print at or before query-lookback."""
    if lookback_ms <= 0:
        raise ValueError("lookback_ms must be positive")
    now = align_last(query_ms, event_ts, event_vals, max_age_ms)
    prev = align_last([q - lookback_ms for q in query_ms], event_ts, event_vals, max_age_ms)
    out: list[Optional[float]] = []
    for a, b in zip(now, prev):
        if a is None or b is None or b == 0.0:
            out.append(None)
        else:
            out.append((a - b) / abs(b))
    return out


def build_bar_features(close_times_ms: Sequence[int],
                       depth_events: Sequence[tuple[int, float]],
                       oi_events: Sequence[tuple[int, float]],
                       taker_events: Sequence[tuple[int, float]],
                       *, bar_ms: int, oi_lookback_ms: int, max_age_bars: int) -> list[BarFeatures]:
    if bar_ms <= 0 or max_age_bars <= 0:
        raise ValueError("bar_ms and max_age_bars must be positive")
    max_age = bar_ms * max_age_bars
    depth_events = sorted(depth_events)
    oi_events = sorted(oi_events)
    taker_events = sorted(taker_events)
    imb = align_last(close_times_ms, [t for t, _ in depth_events], [v for _, v in depth_events], max_age)
    oi = oi_change_pct(close_times_ms, [t for t, _ in oi_events], [v for _, v in oi_events],
                       oi_lookback_ms, max_age)
    taker = align_last(close_times_ms, [t for t, _ in taker_events], [v for _, v in taker_events], max_age)
    return [BarFeatures(imb[i], oi[i], taker[i]) for i in range(len(close_times_ms))]


def entry_allowed(variant: str, side: int, feat: BarFeatures) -> tuple[bool, str]:
    """Pre-registered rules. Unknown variant or missing data fails closed."""
    if side not in (1, -1):
        return False, "side missing"
    if variant == "depth_imb_010":
        return _depth(feat, side, 0.10)
    if variant == "depth_imb_020":
        return _depth(feat, side, 0.20)
    if variant == "oi_up_24h":
        if feat.oi_change_pct is None:
            return False, "oi unknown"
        if feat.oi_change_pct > 0.0:
            return True, "oi up"
        return False, f"oi change {feat.oi_change_pct:+.4f}"
    if variant == "taker_ls_agree":
        if feat.taker_ls_ratio is None:
            return False, "taker ratio unknown"
        if (feat.taker_ls_ratio - 1.0) * side > 0.0:
            return True, "taker ratio agrees"
        return False, f"taker ratio {feat.taker_ls_ratio:.3f}"
    return False, f"unknown variant {variant}"


def _depth(feat: BarFeatures, side: int, threshold: float) -> tuple[bool, str]:
    if feat.depth_imbalance is None:
        return False, "depth unknown"
    score = feat.depth_imbalance * side
    if score > threshold:
        return True, f"depth {feat.depth_imbalance:+.3f}"
    return False, f"depth {feat.depth_imbalance:+.3f} vs {threshold}"
