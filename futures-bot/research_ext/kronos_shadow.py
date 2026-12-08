"""Kronos (MIT, NeoQuasar/Kronos-mini) direction forecast.

The heavy libraries are imported only by ``load_kronos_backend``. A missing
install raises ModelUnavailable; callers fail closed instead of trading.
"""
from __future__ import annotations

import datetime as dt
from dataclasses import dataclass

from .prereg import kronos_spec


class ModelUnavailable(RuntimeError):
    pass


def bar_seed(seed: int, open_time_ms: int) -> int:
    """Deterministic torch seed for one bar. Independent of call order."""
    if int(seed) <= 0:
        raise ValueError("seed must be positive")
    return (int(seed) * 1_000_003 + int(open_time_ms) // 1000) % (2**31 - 1)


@dataclass(frozen=True)
class DirectionForecast:
    direction: int
    predicted_close: float
    last_close: float
    model_id: str


class KronosBackend:
    """Protocol stand-in. Tests pass any object with ``direction_from_klines``."""

    def direction_from_klines(self, closed_klines) -> int:
        raise NotImplementedError

    def forecast_at(self, bars, index: int) -> DirectionForecast:
        raise NotImplementedError


def _direction(pred_close: float, last_close: float) -> int:
    if pred_close > last_close:
        return 1
    if pred_close < last_close:
        return -1
    return 0


class CallableBackend:
    """Wraps a function (bars_through_now) -> DirectionForecast.

    The strategy passes only bars[:t+1], so the function cannot see the future
    unless it closes over a longer series itself.
    """

    def __init__(self, fn):
        self.fn = fn
        self.seen_lengths: list[int] = []

    def forecast_prefix(self, bars_through_now) -> DirectionForecast:
        self.seen_lengths.append(len(bars_through_now))
        return self.fn(bars_through_now)

    def direction_from_klines(self, closed_klines) -> int:
        return self.forecast_prefix(_bars_from_raw(closed_klines)).direction


class KronosFilterStrategy:
    """Calls the backend only when the inner strategy wants to ENTER."""

    def __init__(self, inner, backend, bars):
        self.inner = inner
        self.backend = backend
        self.bars = bars
        self.p = inner.p
        self.forecasts: dict[int, DirectionForecast] = {}

    def precompute(self, highs, lows, closes):
        return self.inner.precompute(highs, lows, closes)

    def decide(self, highs, lows, closes, t, position_side, atr):
        from tfbot.strategy import Signal
        sig = self.inner.decide(highs, lows, closes, t, position_side, atr)
        if sig.action != "ENTER":
            return sig
        try:
            fc = self.backend.forecast_prefix(self.bars[:t + 1])
        except ModelUnavailable:
            return Signal("NONE", reason="filtered: kronos unavailable")
        self.forecasts[t] = fc
        if fc.direction * sig.side <= 0:
            return Signal("NONE", reason=f"filtered: kronos direction {fc.direction:+d}")
        return sig


def hit(direction: int, last_close: float, next_close: float) -> bool:
    if direction == 0 or next_close == last_close:
        return False
    actual = 1 if next_close > last_close else -1
    return actual == direction


def _bars_from_raw(closed_klines):
    class _B:
        def __init__(self, k):
            self.open_time = int(k[0])
            self.open = float(k[1])
            self.high = float(k[2])
            self.low = float(k[3])
            self.close = float(k[4])
            self.volume = float(k[5])
            self.close_time = int(k[6])
    return [_B(k) for k in closed_klines]


class HuggingFaceKronos:
    """Real mini model. ``predict`` averages ``sample_count`` paths (library behavior)."""

    def __init__(self, predictor, spec: dict, seed: int | None = None):
        self.predictor = predictor
        self.spec = spec
        self.model_id = spec["model_id"]
        self.seed = seed
        self.cache: dict[int, DirectionForecast] = {}

    def forecast_prefix(self, bars_through_now) -> DirectionForecast:
        import pandas as pd
        lookback = int(self.spec["lookback"])
        pred_len = int(self.spec["pred_len"])
        window = list(bars_through_now)[-lookback:]
        if len(window) < 8:
            raise ModelUnavailable("not enough bars for Kronos")
        # Bar identity, not timestamp: ETH and SOL share open times on 4h bars.
        key = id(window[-1])
        if key in self.cache:
            return self.cache[key]
        if self.seed is not None:
            import torch
            torch.manual_seed(bar_seed(self.seed, int(window[-1].open_time)))
        rows = []
        stamps = []
        for b in window:
            rows.append({
                "open": b.open, "high": b.high, "low": b.low, "close": b.close,
                "volume": b.volume, "amount": b.volume * b.close,
            })
            stamps.append(dt.datetime.fromtimestamp(b.open_time / 1000, tz=dt.timezone.utc))
        x_df = pd.DataFrame(rows)
        x_ts = pd.Series(stamps)
        step_ms = window[-1].open_time - window[-2].open_time if len(window) > 1 else 3_600_000
        y_stamps = [
            stamps[-1] + dt.timedelta(milliseconds=step_ms * (i + 1)) for i in range(pred_len)
        ]
        y_ts = pd.Series(y_stamps)
        pred = self.predictor.predict(
            df=x_df, x_timestamp=x_ts, y_timestamp=y_ts, pred_len=pred_len,
            T=float(self.spec["temperature"]), top_p=float(self.spec["top_p"]),
            sample_count=int(self.spec["sample_count"]), verbose=False,
        )
        last = float(window[-1].close)
        predicted = float(pred["close"].iloc[-1])
        fc = DirectionForecast(_direction(predicted, last), predicted, last, self.model_id)
        self.cache[key] = fc
        return fc

    def direction_from_klines(self, closed_klines) -> int:
        return self.forecast_prefix(_bars_from_raw(closed_klines)).direction


def load_kronos_backend(seed: int | None = None) -> HuggingFaceKronos:
    spec = kronos_spec()
    if spec["model_id"] != "NeoQuasar/Kronos-mini":
        raise ModelUnavailable("pre-registered model is Kronos-mini only")
    try:
        import torch
        from model import Kronos, KronosPredictor, KronosTokenizer
    except ImportError as exc:
        raise ModelUnavailable(
            "Kronos is not importable. Install futures-bot/requirements-research.txt and put "
            "https://github.com/shiyu-coder/Kronos (MIT) on PYTHONPATH "
            "(the repo's `model` package). Live scripts do not import this module."
        ) from exc
    device = "cpu"
    if torch.cuda.is_available():
        device = "cuda:0"
    tokenizer = KronosTokenizer.from_pretrained(spec["tokenizer_id"])
    model = Kronos.from_pretrained(spec["model_id"])
    predictor = KronosPredictor(model, tokenizer, device=device, max_context=int(spec["max_context"]))
    return HuggingFaceKronos(predictor, spec, seed=seed)
