"""Kronos-mini shadow on historical v3 entries. Never places orders.

Records the probabilistic (sample-averaged) direction, the next-bar hit rate,
and the walk-forward PF change if that direction is used as an entry filter.
If the model cannot be downloaded, exits 2 and does not invent a pass.

    pip install -r requirements-research.txt
    git clone --depth 1 https://github.com/shiyu-coder/Kronos.git
    PYTHONPATH="$PWD/Kronos" python research_ext/run_kronos_shadow.py --cache data_cache
"""
from __future__ import annotations

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from tfbot import research as R

from research_ext.adoption import passes, windows
from research_ext.kronos_shadow import KronosFilterStrategy, ModelUnavailable, hit, load_kronos_backend
from research_ext.prereg import kronos_spec
from research_ext.v3_data import load_bundle, params_of, plain_factory, run_oos


class _Cache:
    def __init__(self, inner):
        self.inner = inner
        self.cache = {}

    def forecast_prefix(self, bars):
        key = bars[-1].open_time
        if key not in self.cache:
            self.cache[key] = self.inner.forecast_prefix(bars)
        return self.cache[key]

    def direction_from_klines(self, raw):
        return self.inner.direction_from_klines(raw)


def _plain_entry_hits(bundle, spec, backend) -> dict:
    """Hit rate of Kronos at plain v3 ENTER signals. Label is the next close."""
    from tfbot.backtest import run_backtest
    p = params_of(spec)
    wf = spec["walk_forward"]
    hits = n = 0
    for a, b in windows(wf["oos_start"], wf["oos_end"], int(wf["step_months"])):
        inner = plain_factory(bundle, spec)()
        seen = []

        class _Rec:
            def __init__(self):
                self.p = inner.p

            def precompute(self, H, L, C):
                return inner.precompute(H, L, C)

            def decide(self, H, L, C, t, position_side, atr):
                sig = inner.decide(H, L, C, t, position_side, atr)
                if sig.action == "ENTER":
                    seen.append(t)
                return sig

        run_backtest(bundle["bars"], bundle["funding"], p, R.COSTS, R.RESEARCH_LIMITS, R.RESEARCH_FILTERS,
                     R.ms(a), R.ms(b), R.START_EQUITY, strategy=_Rec())
        for t in seen:
            if t + 1 >= len(bundle["bars"]):
                continue
            fc = backend.forecast_prefix(bundle["bars"][:t + 1])
            n += 1
            if hit(fc.direction, bundle["bars"][t].close, bundle["bars"][t + 1].close):
                hits += 1
    return {"hits": hits, "samples": n, "hit_rate": (hits / n) if n else None}


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Kronos-mini shadow vs plain v3")
    ap.add_argument("--cache", default="data_cache")
    ap.add_argument("--out", default=os.path.join("data_cache", "kronos_shadow_report.json"))
    args = ap.parse_args(argv)
    spec = kronos_spec()
    try:
        backend = load_kronos_backend()
    except ModelUnavailable as exc:
        print("KRONOS NOT RUN:", exc, flush=True)
        print("flag TFB_KRONOS_FILTER stays off", flush=True)
        return 2
    if os.path.abspath(args.out).startswith(os.path.abspath("artifacts") + os.sep):
        print("refusing to write measured results into artifacts/", flush=True)
        return 2
    bundle = load_bundle(args.cache, spec)
    cached = _Cache(backend)
    base = run_oos(bundle, spec, plain_factory(bundle, spec), R.COSTS)
    base2 = run_oos(bundle, spec, plain_factory(bundle, spec), R.COSTS.scaled(2.0))
    hits = _plain_entry_hits(bundle, spec, cached)

    def filtered():
        return KronosFilterStrategy(plain_factory(bundle, spec)(), cached, bundle["bars"])

    m = run_oos(bundle, spec, filtered, R.COSTS)
    m2 = run_oos(bundle, spec, filtered, R.COSTS.scaled(2.0))
    rule = spec["adoption_vs_plain_v3"]
    ok = passes(m, m2, base, base2, float(rule["min_pf_improvement"]), int(rule["min_trades"]),
                float(rule["max_drawdown_pct"]))
    report = {
        "spec_id": spec["id"],
        "model_id": spec["model_id"],
        "plain_v3": base,
        "filtered": m,
        "filtered_2x": m2,
        "pass": ok,
        "hit_rate": hits["hit_rate"],
        "hit_samples": hits["samples"],
    }
    os.makedirs(os.path.dirname(args.out) or ".", exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2)
    print(
        f"plain trades={base['trades']} pf={base['profit_factor']} net={base['net_return_pct']} "
        f"dd={base['max_drawdown_pct']}"
    )
    print(
        f"kronos trades={m['trades']} pf={m['profit_factor']} net={m['net_return_pct']} "
        f"dd={m['max_drawdown_pct']} net_2x={m2['net_return_pct']} pass={ok} "
        f"hit_rate={report['hit_rate']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
