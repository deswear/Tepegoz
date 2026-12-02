"""Historical data from Binance's public dump (data.binance.vision).

Kline row: (open_time_ms, open, high, low, close, volume, close_time_ms)
Funding row: (funding_time_ms, rate)
"""
from __future__ import annotations

import csv
import io
import os
import zipfile
from dataclasses import dataclass
from typing import Iterable

import requests

BASE = "https://data.binance.vision/data/futures/um/monthly"


@dataclass(frozen=True)
class Bar:
    open_time: int
    open: float
    high: float
    low: float
    close: float
    volume: float
    close_time: int


def months(start: str, end: str) -> list[str]:
    """Inclusive list of YYYY-MM strings."""
    y, m = map(int, start.split("-"))
    ey, em = map(int, end.split("-"))
    out = []
    while (y, m) <= (ey, em):
        out.append(f"{y:04d}-{m:02d}")
        m += 1
        if m == 13:
            y, m = y + 1, 1
    return out


def _fetch_zip(url: str, path: str) -> bool:
    if os.path.exists(path):
        return True
    r = requests.get(url, timeout=60)
    if r.status_code == 404:
        return False
    r.raise_for_status()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".part"
    with open(tmp, "wb") as fh:
        fh.write(r.content)
    os.replace(tmp, path)
    return True


def _rows_from_zip(path: str) -> Iterable[list[str]]:
    with zipfile.ZipFile(path) as z:
        name = z.namelist()[0]
        with z.open(name) as fh:
            for row in csv.reader(io.TextIOWrapper(fh, "utf-8")):
                if row and row[0][:1].isdigit():
                    yield row


def download(symbol: str, interval: str, start: str, end: str, cache_dir: str) -> None:
    for mo in months(start, end):
        k = f"{BASE}/klines/{symbol}/{interval}/{symbol}-{interval}-{mo}.zip"
        _fetch_zip(k, os.path.join(cache_dir, "klines", os.path.basename(k)))
        f = f"{BASE}/fundingRate/{symbol}/{symbol}-fundingRate-{mo}.zip"
        _fetch_zip(f, os.path.join(cache_dir, "funding", os.path.basename(f)))


def load_bars(symbol: str, interval: str, start: str, end: str, cache_dir: str) -> list[Bar]:
    bars: dict[int, Bar] = {}
    for mo in months(start, end):
        p = os.path.join(cache_dir, "klines", f"{symbol}-{interval}-{mo}.zip")
        if not os.path.exists(p):
            raise FileNotFoundError(p)
        for r in _rows_from_zip(p):
            ot = int(r[0])
            if ot > 10**14:  # some newer dumps use microseconds
                ot //= 1000
            ct = int(r[6])
            if ct > 10**14:
                ct //= 1000
            bars[ot] = Bar(ot, float(r[1]), float(r[2]), float(r[3]), float(r[4]), float(r[5]), ct)
    return [bars[k] for k in sorted(bars)]


def load_funding(symbol: str, start: str, end: str, cache_dir: str) -> list[tuple[int, float]]:
    out: dict[int, float] = {}
    for mo in months(start, end):
        p = os.path.join(cache_dir, "funding", f"{symbol}-fundingRate-{mo}.zip")
        if not os.path.exists(p):
            continue
        for r in _rows_from_zip(p):
            t = int(r[0])
            if t > 10**14:
                t //= 1000
            out[t] = float(r[2])
    return sorted(out.items())


def check_gaps(bars: list[Bar], interval_ms: int) -> list[tuple[int, int]]:
    """Return (prev_open_time, next_open_time) pairs where bars are missing."""
    return [(a.open_time, b.open_time) for a, b in zip(bars, bars[1:])
            if b.open_time - a.open_time != interval_ms]
