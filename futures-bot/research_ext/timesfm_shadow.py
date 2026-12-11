"""TimesFM 2.5 (Apache-2.0) range forecast. TimesFM 3.0 weights are refused.

Imported only when TFB_TIMESFM_FILTER is on or the shadow script calls the loader.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Optional, Sequence

from .kronos_shadow import ModelUnavailable
from .prereg import timesfm_spec

ALLOWED_MODEL = "google/timesfm-2.5-200m-pytorch"


@dataclass(frozen=True)
class RangeForecast:
    range_width: float
    model_id: str


def _rows(quantiles):
    """(horizon, quantiles) rows from a nested list or a 2d/3d array."""
    data = quantiles.tolist() if hasattr(quantiles, "tolist") else quantiles
    if not data:
        raise ModelUnavailable("TimesFM quantile head did not return q10/q90")
    first = data[0]
    if not hasattr(first, "__len__"):
        raise ModelUnavailable("TimesFM quantile head did not return q10/q90")
    inner = first[0]
    if hasattr(inner, "__len__") and not isinstance(inner, (str, bytes)):
        data = first
    return data


def range_from_quantiles(quantiles, q10_index: int = 1, q90_index: int = 9) -> float:
    """max(q90) - min(q10) over the horizon. Shape (horizon, 10) or (1, horizon, 10)."""
    rows = _rows(quantiles)
    need = max(q10_index, q90_index)
    q10s, q90s = [], []
    for row in rows:
        seq = list(row)
        if len(seq) <= need:
            raise ModelUnavailable("TimesFM quantile head did not return q10/q90")
        q10s.append(float(seq[q10_index]))
        q90s.append(float(seq[q90_index]))
    if not q10s:
        raise ModelUnavailable("TimesFM quantile head did not return q10/q90")
    width = max(q90s) - min(q10s)
    if width < 0:
        raise ModelUnavailable("quantile crossing left a negative range")
    return width


class TimesFMFilterStrategy:
    def __init__(self, inner, backend):
        self.inner = inner
        self.backend = backend
        self.p = inner.p
        self.ranges: dict[int, float] = {}

    def precompute(self, highs, lows, closes):
        return self.inner.precompute(highs, lows, closes)

    def decide(self, highs, lows, closes, t, position_side, atr):
        from tfbot.strategy import Signal
        sig = self.inner.decide(highs, lows, closes, t, position_side, atr)
        if sig.action != "ENTER":
            return sig
        try:
            rng = self.backend.forecast_range(list(closes[:t + 1]))
        except ModelUnavailable:
            rng = None
        self.ranges[t] = rng
        if rng is None or rng > sig.stop_distance:
            shown = "unknown" if rng is None else f"{rng:.4f}"
            return Signal("NONE", reason=f"filtered: timesfm range {shown}")
        return sig


class HuggingFaceTimesFM:
    def __init__(self, model, spec: dict):
        self.model = model
        self.spec = spec

    def forecast_range(self, closes: Sequence[float]) -> float:
        import numpy as np
        ctx = int(self.spec["context"])
        horizon = int(self.spec["horizon_bars"])
        series = np.asarray(list(closes)[-ctx:], dtype=np.float32)
        if series.size < 16:
            raise ModelUnavailable("not enough closes for TimesFM")
        _point, quantiles = self.model.forecast(horizon=horizon, inputs=[series])
        return range_from_quantiles(quantiles, int(self.spec["q10_index"]), int(self.spec["q90_index"]))


def assert_allowed_model(model_id: str) -> None:
    mid = model_id.strip().lower()
    if model_id != ALLOWED_MODEL or "3.0" in mid or "timesfm-3" in mid:
        raise ModelUnavailable(
            f"refusing TimesFM checkpoint {model_id!r}; only {ALLOWED_MODEL} (Apache-2.0) is allowed"
        )


def load_timesfm_backend() -> HuggingFaceTimesFM:
    spec = timesfm_spec()
    assert_allowed_model(spec["model_id"])
    try:
        import timesfm
    except ImportError as exc:
        raise ModelUnavailable(
            "timesfm is not installed. pip install -r futures-bot/requirements-research.txt "
            "(TimesFM 2.5 only; do not download 3.0 weights)."
        ) from exc
    cls = getattr(timesfm, "TimesFM_2p5_200M_torch", None)
    if cls is None:
        raise ModelUnavailable("installed timesfm has no TimesFM 2.5 class; refusing other checkpoints")
    try:
        model = cls.from_pretrained(spec["model_id"], torch_compile=False)
    except TypeError:
        model = cls.from_pretrained(spec["model_id"])
    model.compile(timesfm.ForecastConfig(
        max_context=int(spec["max_context"]),
        max_horizon=int(spec["max_horizon"]),
        normalize_inputs=True,
        use_continuous_quantile_head=True,
        force_flip_invariance=True,
        infer_is_positive=True,
        fix_quantile_crossing=True,
        per_core_batch_size=1,
    ))
    return HuggingFaceTimesFM(model, spec)
