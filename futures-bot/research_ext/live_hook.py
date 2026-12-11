"""Entry-only hook used by the v3 engine when a research flag is on.

Public market-data GETs only. No API key is read or sent. Kronos and TimesFM
are imported inside the branches that need them.
"""
from __future__ import annotations

import os
import time
from typing import Optional

import requests

from tfbot.exchange import LIVE_URL
from tfbot.orderflow import depth_imbalance_from_book
from tfbot.strategy import Signal

from .depth_features import BarFeatures, entry_allowed
from .prereg import flag_on, flag_value

_OFF_REASON = "research filter blocked"


def filter_entry(sig: Signal, *, symbol: str, interval: str, closed_klines, atr: float,
                 feature_source=None, kronos_backend=None, timesfm_backend=None) -> Signal:
    if sig.action != "ENTER":
        return sig
    if flag_on("TFB_DEPTH_OI_FILTER"):
        variant = flag_value("TFB_DEPTH_OI_FILTER")
        source = feature_source or fetch_public_features
        try:
            feat = source(symbol, interval, closed_klines)
        except Exception:
            return Signal("NONE", reason=f"{_OFF_REASON}: depth data unavailable")
        ok, why = entry_allowed(variant, sig.side, feat)
        if not ok:
            return Signal("NONE", reason=f"{_OFF_REASON}: {variant}: {why}")
    if flag_on("TFB_KRONOS_FILTER"):
        if kronos_backend is None:
            from .kronos_shadow import load_kronos_backend
            kronos_backend = load_kronos_backend()
        direction = kronos_backend.direction_from_klines(closed_klines)
        if direction * sig.side <= 0:
            return Signal("NONE", reason=f"{_OFF_REASON}: kronos direction {direction:+d}")
    if flag_on("TFB_TIMESFM_FILTER"):
        if timesfm_backend is None:
            from .timesfm_shadow import load_timesfm_backend
            timesfm_backend = load_timesfm_backend()
        closes = [float(k[4]) for k in closed_klines]
        rng = timesfm_backend.forecast_range(closes)
        if rng is None or rng > sig.stop_distance:
            shown = "unknown" if rng is None else f"{rng:.4f}"
            return Signal("NONE", reason=f"{_OFF_REASON}: timesfm range {shown} > stop {sig.stop_distance:.4f}")
    return sig


def fetch_public_features(symbol: str, interval: str, closed_klines) -> BarFeatures:
    """Latest public depth, OI change and taker ratio. No signed endpoints."""
    base = os.environ.get("TFB_MARKET_DATA_URL", LIVE_URL).rstrip("/")
    now_ms = int(time.time() * 1000)
    depth = _get(base, "/fapi/v1/depth", {"symbol": symbol, "limit": 50})
    book = dict(depth)
    book.setdefault("E", now_ms)
    snap = depth_imbalance_from_book(book, now_ms, band_pct=1.0, max_stale_ms=60_000)
    imb = None if snap is None else snap.imbalance

    oi_rows = _get(base, "/futures/data/openInterestHist",
                   {"symbol": symbol, "period": "5m", "limit": 300})
    oi_change = _oi_change(oi_rows, now_ms)
    taker_rows = _get(base, "/futures/data/takerlongshortRatio",
                      {"symbol": symbol, "period": "5m", "limit": 1})
    taker = _latest_ratio(taker_rows, now_ms)
    return BarFeatures(imb, oi_change, taker)


def _get(base: str, path: str, params: dict):
    r = requests.get(base + path, params=params, timeout=10)
    r.raise_for_status()
    return r.json()


def _oi_change(rows, now_ms: int, lookback_ms: int = 86_400_000, max_age_ms: int = 3_600_000) -> Optional[float]:
    pts = []
    for row in rows or []:
        ts = int(row.get("timestamp"))
        if ts <= now_ms:
            pts.append((ts, float(row.get("sumOpenInterestValue"))))
    if not pts:
        return None
    pts.sort()
    from .depth_features import oi_change_pct
    return oi_change_pct([now_ms], [t for t, _ in pts], [v for _, v in pts], lookback_ms, max_age_ms)[0]


def _latest_ratio(rows, now_ms: int, max_age_ms: int = 3_600_000) -> Optional[float]:
    best = None
    for row in rows or []:
        ts = int(row.get("timestamp"))
        if ts <= now_ms and now_ms - ts <= max_age_ms:
            if best is None or ts >= best[0]:
                best = (ts, float(row.get("buySellRatio")))
    return None if best is None else best[1]
