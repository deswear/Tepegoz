"""Strictly causal order-flow indicators and Donchian entry filter (v3).

Computes bar delta, delta ratio, and rolling 24h CVD exclusively from closed
bars <= t (zero lookahead). Missing, warmup, or stale order-flow values return
None and fail-closed on ENTER signals without ever blocking EXIT or stops.
"""
from __future__ import annotations

import datetime as dt
import math
import os
from dataclasses import dataclass
from typing import Iterable, Optional, Sequence

from . import data
from .strategy import Signal
from .variants import EMA_LEN_HOURS, FilteredDonchian


@dataclass(frozen=True)
class OrderFlowSeries:
    bar_delta: list[Optional[float]]
    delta_ratio: list[Optional[float]]
    cvd_24h: list[Optional[float]]
    cvd_24h_ratio: list[Optional[float]]


@dataclass(frozen=True)
class DepthSnapshot:
    exchange_time: int
    received_at: int
    mid_price: float
    band_pct: float
    bid_notional: float
    ask_notional: float
    imbalance: float


def load_kline_flow(symbol: str, interval: str, start: str, end: str,
                    cache_dir: str) -> dict[int, tuple[float, float]]:
    """Load (volume, taker_buy_volume) keyed by open_time_ms from cached kline zips."""
    flow: dict[int, tuple[float, float]] = {}
    for mo in data.months(start, end):
        p = os.path.join(cache_dir, "klines", f"{symbol}-{interval}-{mo}.zip")
        if not os.path.exists(p):
            raise FileNotFoundError(p)
        for r in data._rows_from_zip(p):
            if len(r) < 10:
                continue
            ot = int(r[0])
            if ot > 10**14:
                ot //= 1000
            flow[ot] = (float(r[5]), float(r[9]))
    return flow


def _build_series(pairs: Sequence[Optional[tuple[float, float]]],
                  cvd_window: int = 24) -> OrderFlowSeries:
    if cvd_window <= 0:
        raise ValueError("cvd_window must be positive")
    n = len(pairs)
    bar_delta: list[Optional[float]] = [None] * n
    delta_ratio: list[Optional[float]] = [None] * n
    cvd_24h: list[Optional[float]] = [None] * n
    cvd_24h_ratio: list[Optional[float]] = [None] * n

    pref_d = [0.0] * (n + 1)
    pref_v = [0.0] * (n + 1)
    pref_miss = [0] * (n + 1)

    for i, item in enumerate(pairs):
        invalid = item is None
        if not invalid:
            vol, taker_buy = item
            invalid = (
                not math.isfinite(vol)
                or not math.isfinite(taker_buy)
                or vol < 0.0
                or taker_buy < 0.0
                or taker_buy > vol * 1.0001
            )
        if invalid:
            pref_d[i + 1] = pref_d[i]
            pref_v[i + 1] = pref_v[i]
            pref_miss[i + 1] = pref_miss[i] + 1
            continue
        d = 2.0 * taker_buy - vol
        bar_delta[i] = d
        delta_ratio[i] = (d / vol) if vol > 0.0 else 0.0
        pref_d[i + 1] = pref_d[i] + d
        pref_v[i + 1] = pref_v[i] + vol
        pref_miss[i + 1] = pref_miss[i]

        if i + 1 >= cvd_window:
            start = i + 1 - cvd_window
            if pref_miss[i + 1] - pref_miss[start] == 0:
                c = pref_d[i + 1] - pref_d[start]
                v_sum = pref_v[i + 1] - pref_v[start]
                cvd_24h[i] = c
                cvd_24h_ratio[i] = (c / v_sum) if v_sum > 0.0 else 0.0

    return OrderFlowSeries(bar_delta=bar_delta, delta_ratio=delta_ratio,
                           cvd_24h=cvd_24h, cvd_24h_ratio=cvd_24h_ratio)


def compute_flow_series(bars: Sequence[data.Bar],
                        flow_map: dict[int, tuple[float, float]],
                        cvd_window: int = 24) -> OrderFlowSeries:
    """Compute causal order-flow metrics aligned 1:1 with Bar objects."""
    pairs = [flow_map.get(b.open_time) for b in bars]
    return _build_series(pairs, cvd_window=cvd_window)


def compute_flow_from_raw_klines(closed_klines: Sequence[Sequence],
                                 cvd_window: int = 24) -> OrderFlowSeries:
    """Compute causal order-flow metrics from raw Binance kline arrays."""
    pairs: list[Optional[tuple[float, float]]] = []
    for k in closed_klines:
        if len(k) < 10:
            pairs.append(None)
        else:
            pairs.append((float(k[5]), float(k[9])))
    return _build_series(pairs, cvd_window=cvd_window)


class OrderFlowDonchian(FilteredDonchian):
    """EMA-filtered Donchian with fail-closed order-flow entry confirmation."""

    def __init__(self, params, bars, funding, flow: OrderFlowSeries,
                 trend_ema: Optional[int] = EMA_LEN_HOURS,
                 long_only: bool = False,
                 funding_block: Optional[float] = None,
                 min_bar_delta_ratio: Optional[float] = None,
                 require_cvd_24h: bool = False):
        super().__init__(params, bars, funding, trend_ema=trend_ema,
                         long_only=long_only, funding_block=funding_block)
        self.flow = flow
        self.min_bar_delta_ratio = min_bar_delta_ratio
        self.require_cvd_24h = require_cvd_24h

    def decide(self, highs, lows, closes, t, position_side, atr) -> Signal:
        sig = super().decide(highs, lows, closes, t, position_side, atr)
        if sig.action != "ENTER":
            return sig
        if self.min_bar_delta_ratio is not None:
            dr = self.flow.delta_ratio[t] if 0 <= t < len(self.flow.delta_ratio) else None
            if dr is None:
                return Signal("NONE", reason="filtered: orderflow unknown (bar delta)")
            if dr * sig.side <= self.min_bar_delta_ratio:
                return Signal("NONE", reason=f"filtered: bar delta ratio {dr:+.3f} vs side {sig.side:+d}")
        if self.require_cvd_24h:
            c24 = self.flow.cvd_24h[t] if 0 <= t < len(self.flow.cvd_24h) else None
            if c24 is None:
                return Signal("NONE", reason="filtered: orderflow unknown (cvd24)")
            if c24 * sig.side <= 0.0:
                return Signal("NONE", reason=f"filtered: cvd24 {c24:+.2f} against side {sig.side:+d}")
        return sig


def depth_imbalance_from_book(book: dict, received_at_ms: int, band_pct: float = 1.0,
                              max_stale_ms: int = 60_000) -> Optional[DepthSnapshot]:
    """Compute ±band_pct L2 notional imbalance; returns None if stale or empty."""
    if band_pct <= 0.0 or not isinstance(book, dict):
        return None
    ex_time = book.get("E") if book.get("E") is not None else book.get("T")
    if ex_time is None:
        return None
    ex_time_ms = int(ex_time)
    if received_at_ms - ex_time_ms > max_stale_ms:
        return None
    bids = book.get("bids") or []
    asks = book.get("asks") or []
    if not bids or not asks:
        return None
    try:
        parsed_bids = [(float(p), float(q)) for p, q in bids]
        parsed_asks = [(float(p), float(q)) for p, q in asks]
    except (TypeError, ValueError):
        return None
    if any(not (math.isfinite(p) and math.isfinite(q)) or p <= 0.0 or q < 0.0 for p, q in parsed_bids + parsed_asks):
        return None
    best_bid = max(p for p, _ in parsed_bids)
    best_ask = min(p for p, _ in parsed_asks)
    mid = 0.5 * (best_bid + best_ask)
    if mid <= 0.0:
        return None
    low_cut = mid * (1.0 - band_pct / 100.0)
    high_cut = mid * (1.0 + band_pct / 100.0)
    bid_notional = sum(p * q for p, q in parsed_bids if p >= low_cut)
    ask_notional = sum(p * q for p, q in parsed_asks if p <= high_cut)
    total = bid_notional + ask_notional
    imb = (bid_notional - ask_notional) / total if total > 0.0 else 0.0
    return DepthSnapshot(exchange_time=ex_time_ms, received_at=received_at_ms,
                         mid_price=mid, band_pct=band_pct,
                         bid_notional=bid_notional, ask_notional=ask_notional,
                         imbalance=imb)


def _parse_ts_ms(raw: str) -> int:
    s = raw.strip()
    if s.isdigit():
        v = int(s)
        return v // 1000 if v > 10**14 else v
    parsed = dt.datetime.fromisoformat(s)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
    return int(parsed.timestamp() * 1000)


def parse_book_depth_csv(rows: Iterable[list[str]], band_pct: int = 1) -> list[tuple[int, float]]:
    """Parse Binance bookDepth CSV rows into sorted (ts_ms, imbalance) for ±band_pct."""
    by_ts: dict[int, dict[int, float]] = {}
    for row in rows:
        if not row or not row[0][:1].isdigit() or len(row) < 4:
            continue
        ts_ms = _parse_ts_ms(row[0])
        pct = int(float(row[1]))
        if pct not in (-band_pct, band_pct):
            continue
        by_ts.setdefault(ts_ms, {})[pct] = float(row[3])
    out: list[tuple[int, float]] = []
    for ts_ms in sorted(by_ts):
        bands = by_ts[ts_ms]
        if -band_pct not in bands or band_pct not in bands:
            continue
        bid_n = bands[-band_pct]
        ask_n = bands[band_pct]
        tot = bid_n + ask_n
        out.append((ts_ms, (bid_n - ask_n) / tot if tot > 0.0 else 0.0))
    return out


def parse_metrics_csv(rows: Iterable[list[str]]) -> list[dict]:
    """Parse Binance USD-M futures daily metrics CSV rows."""
    out: list[dict] = []
    for row in rows:
        if not row or not row[0][:1].isdigit() or len(row) < 8:
            continue
        out.append({
            "timestamp_ms": _parse_ts_ms(row[0]),
            "symbol": row[1].strip(),
            "open_interest": float(row[2]),
            "open_interest_value": float(row[3]),
            "toptrader_long_short_count_ratio": float(row[4]),
            "toptrader_long_short_vol_ratio": float(row[5]),
            "long_short_count_ratio": float(row[6]),
            "taker_long_short_vol_ratio": float(row[7]),
        })
    return out
