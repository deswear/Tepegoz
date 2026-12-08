"""Walk-forward the pre-registered depth/OI filters against plain v3.

Public archives only (data.binance.vision). Writes the report under the cache
directory, not under artifacts/, so measured returns are not committed.

    python research_ext/run_depth_oi_wf.py --cache data_cache
"""
from __future__ import annotations

import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from research_ext.depth_eval import evaluate, write_report


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="depth/OI walk-forward vs plain v3")
    ap.add_argument("--cache", default="data_cache")
    ap.add_argument("--out", default=os.path.join("data_cache", "depth_oi_wf_report.json"))
    args = ap.parse_args(argv)
    if os.path.abspath(args.out).startswith(os.path.abspath("artifacts") + os.sep):
        print("refusing to write measured results into artifacts/", flush=True)
        return 2
    report = evaluate(args.cache)
    write_report(report, args.out)
    print(f"bars={report['bars']} depth_aligned={report['depth_bars_aligned']} gaps={report['gaps']}")
    print(f"report={args.out}")
    for name, row in report["results"].items():
        m = row["wf_oos"]
        m2 = row["wf_oos_2x_cost"]
        print(
            f"{name}: trades={m['trades']} net={m['net_return_pct']} pf={m['profit_factor']} "
            f"dd={m['max_drawdown_pct']} net_2x={m2['net_return_pct']} pass={row['pass']}"
        )
    print("passing:", ", ".join(report["passing"]) or "(none)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
