"""Shadow log for the depth/OI filters on live v3 signals. Never places orders.

Mirrors the run_v3_live.py sleeve constants (ETHUSDT, SOLUSDT, 4h) but only
reads public klines, depth, and metrics. It does not load .env and does not
send API keys.

    python research_ext/run_v3_of_shadow.py --once
    python research_ext/run_v3_of_shadow.py --log data_cache/of_shadow.jsonl
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from tfbot.exchange import LIVE_URL, PublicMarketData
from tfbot.strategy import StrategyParams

from research_ext.live_hook import fetch_public_features
from research_ext.shadow import shadow_record

# Kept in lockstep with run_v3_live.py. This process never imports that launcher.
SYMBOLS = ("ETHUSDT", "SOLUSDT")
INTERVAL = "4h"
PARAMS = StrategyParams(entry_len=24, stop_atr_mult=2.0, atr_len=14)
TREND_EMA = 100
ORDERFLOW_CFG = {"min_bar_delta_ratio": 0.05}


def _append(path: str, record: dict) -> None:
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(record, separators=(",", ":")) + "\n")


def cycle(pub: PublicMarketData, log_path: str, symbols=SYMBOLS) -> list[dict]:
    server = pub.server_time()
    out = []
    for sym in symbols:
        raw = pub.klines(sym, INTERVAL, 1500)
        closed = [k for k in raw if int(k[6]) < server]
        if len(closed) < PARAMS.warmup:
            continue
        feat = fetch_public_features(sym, INTERVAL, closed)
        rec = shadow_record(
            closed, feat, params=PARAMS, trend_ema=TREND_EMA, orderflow_cfg=ORDERFLOW_CFG,
            symbol=sym, interval=INTERVAL,
        )
        rec["orders"] = False
        _append(log_path, rec)
        out.append(rec)
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="shadow-log v3 signals and depth/OI filters")
    ap.add_argument("--once", action="store_true")
    ap.add_argument("--log", default=os.path.join("data_cache", "of_shadow.jsonl"))
    ap.add_argument("--poll", type=float, default=30.0)
    ap.add_argument("--base-url", default=os.environ.get("TFB_MARKET_DATA_URL", LIVE_URL))
    args = ap.parse_args(argv)
    pub = PublicMarketData(args.base_url)
    while True:
        rows = cycle(pub, args.log)
        for rec in rows:
            print(json.dumps({k: rec[k] for k in ("symbol", "v3_action", "v3_side", "filters")}, default=str), flush=True)
        if args.once:
            return 0
        time.sleep(args.poll)


if __name__ == "__main__":
    raise SystemExit(main())
