"""Download and cache Binance public futures archives (no account data).

bookDepth:  data.binance.vision futures/um/daily/bookDepth  (from about 2023-01)
metrics:    data.binance.vision futures/um/daily/metrics    (BTC from 2020-09)
"""
from __future__ import annotations

import datetime as dt
import os
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Iterable

from tfbot import data
from tfbot.orderflow import _parse_ts_ms, parse_book_depth_csv

BASE = "https://data.binance.vision/data/futures/um/daily"


def days(start: str, end: str) -> list[str]:
    """Inclusive YYYY-MM-DD list."""
    a = dt.date.fromisoformat(start)
    b = dt.date.fromisoformat(end)
    if b < a:
        raise ValueError("end before start")
    out = []
    while a <= b:
        out.append(a.isoformat())
        a += dt.timedelta(days=1)
    return out


def _zip_path(cache_dir: str, kind: str, symbol: str, day: str) -> str:
    name = f"{symbol}-{kind}-{day}.zip"
    return os.path.join(cache_dir, kind, symbol, name)


def _url(kind: str, symbol: str, day: str) -> str:
    name = f"{symbol}-{kind}-{day}.zip"
    return f"{BASE}/{kind}/{symbol}/{name}"


def download_days(symbol: str, kind: str, start: str, end: str, cache_dir: str,
                  workers: int = 8) -> dict:
    """Cache daily zips. 404 days are skipped. Requests carry no API key."""
    if kind not in ("bookDepth", "metrics"):
        raise ValueError(kind)
    jobs = []
    for day in days(start, end):
        path = _zip_path(cache_dir, kind, symbol, day)
        jobs.append((day, _url(kind, symbol, day), path))
    found, missing = [], []

    def one(job):
        day, url, path = job
        ok = data._fetch_zip(url, path)
        return day, ok

    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        futs = [pool.submit(one, j) for j in jobs]
        for fut in as_completed(futs):
            day, ok = fut.result()
            (found if ok else missing).append(day)
    return {"symbol": symbol, "kind": kind, "cached": len(found), "missing": len(missing),
            "first_cached": min(found) if found else None, "last_cached": max(found) if found else None}


def load_depth_events(symbol: str, start: str, end: str, cache_dir: str,
                      band_pct: int = 1) -> list[tuple[int, float]]:
    """(timestamp_ms, +/-band notional imbalance), sorted, from cached zips only."""
    events: list[tuple[int, float]] = []
    for day in days(start, end):
        path = _zip_path(cache_dir, "bookDepth", symbol, day)
        if not os.path.exists(path):
            continue
        events.extend(parse_book_depth_csv(data._rows_from_zip(path), band_pct=band_pct))
    events.sort()
    return events


def iter_oi_and_taker(rows: Iterable[list[str]]):
    """OI value and taker ratio. Blank top-trader columns are ignored; blank OI or taker drops the row."""
    for row in rows:
        if not row or not row[0][:1].isdigit() or len(row) < 8:
            continue
        if not row[3].strip() or not row[7].strip():
            continue
        yield _parse_ts_ms(row[0]), float(row[3]), float(row[7])


def load_metric_events(symbol: str, start: str, end: str, cache_dir: str) -> tuple[list[tuple[int, float]], list[tuple[int, float]]]:
    """(open-interest value events, taker long/short ratio events)."""
    oi: list[tuple[int, float]] = []
    taker: list[tuple[int, float]] = []
    for day in days(start, end):
        path = _zip_path(cache_dir, "metrics", symbol, day)
        if not os.path.exists(path):
            continue
        for ts, oi_val, taker_ratio in iter_oi_and_taker(data._rows_from_zip(path)):
            oi.append((ts, oi_val))
            taker.append((ts, taker_ratio))
    oi.sort()
    taker.sort()
    return oi, taker


def ensure_archives(symbol: str, depth_start: str, depth_end: str, metrics_start: str,
                    metrics_end: str, cache_dir: str, workers: int = 8) -> dict:
    depth = download_days(symbol, "bookDepth", depth_start, depth_end, cache_dir, workers=workers)
    metrics = download_days(symbol, "metrics", metrics_start, metrics_end, cache_dir, workers=workers)
    return {"bookDepth": depth, "metrics": metrics}


def rows_from_cached(path: str) -> Iterable[list[str]]:
    if not os.path.exists(path):
        return []
    return data._rows_from_zip(path)
