"""Seeded Kronos agree-filter walk-forward. Public klines only. No orders.

Rules are artifacts/candidate_kronos_seeds.json, committed before this run.
Measured numbers go under data_cache/, not artifacts/.

    PYTHONPATH=/path/to/Kronos python research_ext/run_kronos_seeds.py --cache data_cache
"""
from __future__ import annotations

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from research_ext.kronos_livebook import refuse_artifacts, run_btc_seeds, run_live_seeds
from research_ext.kronos_shadow import load_kronos_backend
from research_ext.prereg import load_spec


def _slim(m: dict) -> dict:
    keys = ("trades", "net_return_pct", "profit_factor", "max_drawdown_pct")
    return {k: m.get(k) for k in keys}


def _book_out(block: dict) -> dict:
    seeds = []
    for row in block["seeds"]:
        seeds.append({
            "seed": row["seed"],
            "pass": row["pass"],
            "wf_oos": _slim(row["wf_oos"]),
            "wf_oos_2x_cost": _slim(row["wf_oos_2x_cost"]),
        })
    return {
        "plain_v3": _slim(block["plain_v3"]),
        "plain_v3_2x": _slim(block["plain_v3_2x"]),
        "every_seed_passes": block["every_seed_passes"],
        "median_seed": {"seed": block["median_seed"]["seed"], **{"wf_oos": _slim(block["median_seed"]["wf_oos"]),
                        "wf_oos_2x_cost": _slim(block["median_seed"]["wf_oos_2x_cost"]),
                        "pass": block["median_seed"]["pass"]}},
        "worst_seed": {"seed": block["worst_seed"]["seed"], **{"wf_oos": _slim(block["worst_seed"]["wf_oos"]),
                       "wf_oos_2x_cost": _slim(block["worst_seed"]["wf_oos_2x_cost"]),
                       "pass": block["worst_seed"]["pass"]}},
        "seeds": seeds,
    }


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="Kronos seeds on BTC 1h and the live ETH/SOL 4h book")
    ap.add_argument("--cache", default="data_cache")
    ap.add_argument("--out", default=os.path.join("data_cache", "kronos_seeds_report.json"))
    ap.add_argument("--book", choices=("btc_1h", "live_eth_sol_4h", "both"), default="both")
    args = ap.parse_args(argv)
    refuse_artifacts(args.out)
    spec = load_spec("candidate_kronos_seeds.json")
    report = {"spec_id": spec["id"], "seeds": spec["seeds"]}
    if args.book in ("btc_1h", "both"):
        report["btc_1h"] = _book_out(run_btc_seeds(args.cache, spec, load_kronos_backend))
    if args.book in ("live_eth_sol_4h", "both"):
        report["live_eth_sol_4h"] = _book_out(run_live_seeds(args.cache, spec, load_kronos_backend))
    os.makedirs(os.path.dirname(args.out) or ".", exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(report, fh, indent=2)
    print(f"report={args.out}", flush=True)
    for name in ("btc_1h", "live_eth_sol_4h"):
        if name not in report:
            continue
        block = report[name]
        print(
            f"{name} every_seed_passes={block['every_seed_passes']} "
            f"median_seed={block['median_seed']['seed']} net={block['median_seed']['wf_oos']['net_return_pct']} "
            f"worst_seed={block['worst_seed']['seed']} net={block['worst_seed']['wf_oos']['net_return_pct']}",
            flush=True,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
