"""TimesFM 2.5 shadow on historical v3 trades. Never places orders.

Compares stop-out rate when the forecast range exceeds the stop distance with
the rate otherwise, and scores the pre-registered skip-wide-range filter with
the same adoption thresholds as v3. Refuses TimesFM 3.0 weights. If the model
cannot be downloaded, exits 2.

    pip install -r requirements-research.txt
    python research_ext/run_timesfm_shadow.py --cache data_cache
"""
from __future__ import annotations

import argparse
import bisect
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from tfbot import research as R
from tfbot.backtest import run_backtest

from research_ext.adoption import passes
from research_ext.kronos_shadow import ModelUnavailable
from research_ext.prereg import timesfm_spec
from research_ext.timesfm_shadow import TimesFMFilterStrategy, load_timesfm_backend
from research_ext.v3_data import load_bundle, params_of, plain_factory, run_oos


def stopout_split(trades, bars, backend) -> dict:
    opens = [b.open_time for b in bars]
    wide = {"n": 0, "stops": 0}
    narrow = {"n": 0, "stops": 0}
    unknown = 0
    for tr in trades:
        j = bisect.bisect_left(opens, tr.entry_time)
        signal_i = j - 1
        if signal_i < 0:
            unknown += 1
            continue
        closes = [b.close for b in bars[:signal_i + 1]]
        try:
            rng = backend.forecast_range(closes)
        except ModelUnavailable:
            rng = None
        if rng is None:
            unknown += 1
            continue
        dist = abs(tr.entry_price - tr.stop)
        bucket = wide if rng > dist else narrow
        bucket["n"] += 1
        if tr.exit_reason == "stop":
            bucket["stops"] += 1

    def rate(b):
        return (b["stops"] / b["n"]) if b["n"] else None

    return {"wide": {**wide, "stop_rate": rate(wide)}, "narrow": {**narrow, "stop_rate": rate(narrow)},
            "unknown": unknown}


def _plain_trades(bundle, spec):
    """One OOS backtest per window; concatenate trades (same windows as adoption)."""
    from research_ext.adoption import windows
    p = params_of(spec)
    wf = spec["walk_forward"]
    trades = []
    for a, b in windows(wf["oos_start"], wf["oos_end"], int(wf["step_months"])):
        strat = plain_factory(bundle, spec)()
        res = run_backtest(
            bundle["bars"], bundle["funding"], p, R.COSTS, R.RESEARCH_LIMITS, R.RESEARCH_FILTERS,
            R.ms(a), R.ms(b), R.START_EQUITY, strategy=strat,
        )
        trades.extend(res.trades)
    return trades


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="TimesFM 2.5 range shadow vs plain v3")
    ap.add_argument("--cache", default="data_cache")
    ap.add_argument("--out", default=os.path.join("data_cache", "timesfm_shadow_report.json"))
    args = ap.parse_args(argv)
    spec = timesfm_spec()
    try:
        backend = load_timesfm_backend()
    except ModelUnavailable as exc:
        print("TIMESFM NOT RUN:", exc, flush=True)
        print("flag TFB_TIMESFM_FILTER stays off", flush=True)
        return 2
    if os.path.abspath(args.out).startswith(os.path.abspath("artifacts") + os.sep):
        print("refusing to write measured results into artifacts/", flush=True)
        return 2
    bundle = load_bundle(args.cache, spec)
    base = run_oos(bundle, spec, plain_factory(bundle, spec), R.COSTS)
    base2 = run_oos(bundle, spec, plain_factory(bundle, spec), R.COSTS.scaled(2.0))

    def filtered():
        return TimesFMFilterStrategy(plain_factory(bundle, spec)(), backend)

    m = run_oos(bundle, spec, filtered, R.COSTS)
    m2 = run_oos(bundle, spec, filtered, R.COSTS.scaled(2.0))
    rule = spec["adoption_vs_plain_v3"]
    ok = passes(m, m2, base, base2, float(rule["min_pf_improvement"]), int(rule["min_trades"]),
                float(rule["max_drawdown_pct"]))
    split = stopout_split(_plain_trades(bundle, spec), bundle["bars"], backend)
    report = {
        "spec_id": spec["id"],
        "model_id": spec["model_id"],
        "plain_v3": base,
        "filtered": m,
        "filtered_2x": m2,
        "pass": ok,
        "stopout": split,
    }
    os.makedirs(os.path.dirname(args.out) or ".", exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2)
    print(
        f"plain trades={base['trades']} pf={base['profit_factor']} net={base['net_return_pct']} dd={base['max_drawdown_pct']}"
    )
    print(
        f"timesfm trades={m['trades']} pf={m['profit_factor']} net={m['net_return_pct']} "
        f"dd={m['max_drawdown_pct']} pass={ok}"
    )
    print(
        f"stopout wide={split['wide']['stop_rate']} n={split['wide']['n']} "
        f"narrow={split['narrow']['stop_rate']} n={split['narrow']['n']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
