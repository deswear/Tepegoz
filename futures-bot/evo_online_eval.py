"""Online Paper Telemetry & Live-Market Evaluator for Argus futures-bot (tfbot).

Reads `state_v3` paper state/journal files (read-only), fetches public Binance
USD-M Futures klines (keyless), checks candidate_v3 & live_gate integrity,
optionally runs pytest regression gate, and atomically persists `artifacts/evo_online_report.json`.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from typing import Any, Callable, Dict, List, Optional
from urllib.parse import urlparse

import certifi
import requests

from tfbot import orderflow_research as ofr
from tfbot import research as R
from tfbot import variants as V
from tfbot.exchange import MAX_RESPONSE_BYTES, TLS12HttpAdapter
from tfbot.hardening import assert_dns_global, validate_exchange_url

BASE_DIR = Path(__file__).resolve().parent
DEFAULT_STATE_DIR = BASE_DIR / "state_v3"
DEFAULT_ARTIFACTS_DIR = BASE_DIR / "artifacts"
DEFAULT_OUT_PATH = DEFAULT_ARTIFACTS_DIR / "evo_online_report.json"
FAPI_KLINES_URL = "https://fapi.binance.com/fapi/v1/klines"

INTERVAL_MS = {
    "15m": 900_000,
    "1h": 3_600_000,
    "4h": 14_400_000,
    "1d": 86_400_000,
}


def _ms_to_iso(ms: Optional[int]) -> Optional[str]:
    if ms is None or not isinstance(ms, (int, float)) or ms <= 0:
        return None
    return dt.datetime.fromtimestamp(float(ms) / 1000.0, tz=dt.timezone.utc).isoformat(timespec="seconds")


def read_paper_telemetry(state_dir: Path = DEFAULT_STATE_DIR) -> Dict[str, Any]:
    """Read `paper_*_state.json` and `paper_*_journal.jsonl` files without modifying them."""
    sdir = Path(state_dir)
    symbols: Dict[str, Dict[str, Any]] = {}
    if not sdir.exists():
        return {"state_dir": str(sdir), "exists": False, "symbols": symbols}

    for path in sorted(sdir.glob("paper_*_state.json")):
        m = re.match(r"^paper_([A-Za-z0-9]+)_state\.json$", path.name)
        if not m:
            continue
        sym = m.group(1).upper()
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except Exception as exc:
            symbols[sym] = {"error": str(exc)}
            continue

        jpath = sdir / f"paper_{sym}_journal.jsonl"
        journal_lines = 0
        last_journal_event: Optional[Dict[str, Any]] = None
        if jpath.exists():
            try:
                lines = [ln for ln in jpath.read_text(encoding="utf-8", errors="replace").splitlines() if ln.strip()]
                journal_lines = len(lines)
                if lines:
                    try:
                        last_journal_event = json.loads(lines[-1])
                    except Exception:
                        last_journal_event = {"raw": lines[-1][:160]}
            except Exception:
                journal_lines = -1

        last_bar = raw.get("last_bar")
        pos = raw.get("position")
        symbols[sym] = {
            "day": raw.get("day"),
            "last_bar_ms": last_bar,
            "last_bar_utc": _ms_to_iso(last_bar),
            "daily_pnl": raw.get("daily_pnl", 0.0),
            "entries_halted": bool(raw.get("entries_halted", False)),
            "halt_reason": raw.get("halt_reason", ""),
            "has_position": pos is not None,
            "position": pos,
            "owned_orders_count": len(raw.get("owned_orders") or []),
            "owned_algos_count": len(raw.get("owned_algos") or []),
            "journal_lines": journal_lines,
            "last_journal_event": last_journal_event,
        }

    return {"state_dir": str(sdir), "exists": True, "symbols": symbols}


def _default_http_get_json(url: str, timeout: float = 10.0) -> Any:
    validate_exchange_url(url, check_host=True)
    assert_dns_global(urlparse(url).hostname or "")
    sess = requests.Session()
    sess.trust_env = False
    sess.verify = certifi.where()
    sess.max_redirects = 0
    sess.mount("https://", TLS12HttpAdapter())
    try:
        resp = sess.get(url, headers={"User-Agent": "tfbot-evo-online-eval/1.0"}, timeout=timeout)
        cl = resp.headers.get("Content-Length", "")
        if isinstance(cl, str) and cl.isdigit() and int(cl) > MAX_RESPONSE_BYTES:
            raise RuntimeError(f"response Content-Length {cl} exceeded MAX_RESPONSE_BYTES")
        if len(resp.content) > MAX_RESPONSE_BYTES:
            raise RuntimeError(f"response size {len(resp.content)} exceeded MAX_RESPONSE_BYTES")
        resp.raise_for_status()
        return resp.json()
    finally:
        sess.close()


def fetch_live_binance_snapshot(
    symbols: List[str],
    interval: str = "4h",
    limit: int = 24,
    paper_symbols: Optional[Dict[str, Dict[str, Any]]] = None,
    fetcher: Optional[Callable[[str, float], Any]] = None,
    timeout: float = 10.0,
) -> Dict[str, Any]:
    """Fetch public keyless Binance Futures klines and compute volatility + staleness vs paper state."""
    get_json = fetcher or _default_http_get_json
    bar_ms = INTERVAL_MS.get(interval, 3_600_000)
    lim = max(2, min(int(limit), 500))
    now_ms = int(dt.datetime.now(dt.timezone.utc).timestamp() * 1000)
    results: Dict[str, Dict[str, Any]] = {}

    for raw_sym in symbols:
        sym = raw_sym.strip().upper()
        if not sym:
            continue
        url = f"{FAPI_KLINES_URL}?symbol={sym}&interval={interval}&limit={lim}"
        try:
            rows = get_json(url, timeout)
            if not isinstance(rows, list) or len(rows) < 2:
                results[sym] = {"ok": False, "error": "empty or insufficient klines"}
                continue

            # Exclude still-open candle if close_time >= now_ms
            closed = [r for r in rows if int(r[6]) < now_ms]
            if len(closed) < 2:
                closed = rows[:-1] if len(rows) >= 3 else rows

            first_close = float(closed[0][4])
            last_row = closed[-1]
            last_open_ms = int(last_row[0])
            last_close = float(last_row[4])
            highs = [float(r[2]) for r in closed]
            lows = [float(r[3]) for r in closed]
            hi = max(highs)
            lo = min(lows)
            ret_pct = ((last_close / first_close) - 1.0) * 100.0 if first_close > 0 else 0.0
            range_vol_pct = ((hi - lo) / lo) * 100.0 if lo > 0 else 0.0

            paper_info = (paper_symbols or {}).get(sym) or {}
            paper_bar_ms = paper_info.get("last_bar_ms")
            lag_bars: Optional[float] = None
            lag_hours: Optional[float] = None
            stale: Optional[bool] = None
            if isinstance(paper_bar_ms, (int, float)) and paper_bar_ms > 0:
                diff_ms = max(0, last_open_ms - int(paper_bar_ms))
                lag_bars = round(diff_ms / float(bar_ms), 2)
                lag_hours = round(diff_ms / 3_600_000.0, 2)
                stale = lag_bars > 2.0

            results[sym] = {
                "ok": True,
                "interval": interval,
                "closed_bars_used": len(closed),
                "latest_closed_bar_ms": last_open_ms,
                "latest_closed_bar_utc": _ms_to_iso(last_open_ms),
                "last_close": last_close,
                "window_return_pct": round(ret_pct, 3),
                "window_range_vol_pct": round(range_vol_pct, 3),
                "paper_last_bar_ms": paper_bar_ms,
                "lag_bars": lag_bars,
                "lag_hours": lag_hours,
                "stale": stale,
            }
        except Exception as exc:
            results[sym] = {"ok": False, "error": str(exc)}

    return results


def audit_candidate_integrity(artifacts_dir: Path = DEFAULT_ARTIFACTS_DIR) -> Dict[str, Any]:
    """Read-only integrity audit of candidate_v3.json, live_gate, and candidate_v3_gate."""
    adir = Path(artifacts_dir)
    c3_path = adir / "candidate_v3.json"
    c3_info: Dict[str, Any] = {"present": c3_path.exists()}
    sym = R.SYMBOL
    interval = R.INTERVAL

    if c3_path.exists():
        try:
            c3 = json.loads(c3_path.read_text(encoding="utf-8"))
            sym = c3.get("symbol", sym)
            interval = c3.get("interval", interval)
            expected_v3_hash = ofr.v3_hash()
            c3_info.update(
                {
                    "idea": c3.get("idea"),
                    "symbol": sym,
                    "interval": interval,
                    "frozen_at_utc": c3.get("frozen_at_utc"),
                    "forward_start": c3.get("forward_start"),
                    "forward_min_months": c3.get("forward_min_months"),
                    "code_sha256_match": c3.get("code_sha256") == expected_v3_hash,
                    "variants_cand_hash": V.cand_hash(),
                }
            )
        except Exception as exc:
            c3_info["error"] = str(exc)

    lg_ok, lg_reasons, _ = R.live_gate(str(adir), sym, interval)
    v3_ok, v3_reasons, _ = ofr.candidate_v3_gate(str(adir), sym, interval)

    return {
        "candidate_v3": c3_info,
        "live_gate": {"passed": lg_ok, "reasons": lg_reasons},
        "candidate_v3_gate": {"passed": v3_ok, "reasons": v3_reasons},
    }


def run_regression_gate(base_dir: Path = BASE_DIR) -> Dict[str, Any]:
    """Optionally run pytest -q as an immutable regression gate."""
    proc = subprocess.run(
        [sys.executable, "-m", "pytest", "-q", str(Path(base_dir) / "tests")],
        cwd=str(base_dir),
        capture_output=True,
        text=True,
        timeout=120,
    )
    tail = "\n".join((proc.stdout + "\n" + proc.stderr).strip().splitlines()[-10:])
    return {"passed": proc.returncode == 0, "returncode": proc.returncode, "output_tail": tail}


def write_report_atomic(path: Path, payload: Dict[str, Any]) -> None:
    """Write JSON report atomically using temp file + fsync + os.replace."""
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_suffix(".json.tmp")
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, indent=2, ensure_ascii=False)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp, out)


def main() -> None:
    parser = argparse.ArgumentParser(description="Argus futures-bot Online Paper & Market Evaluator")
    parser.add_argument("--state-dir", default=str(DEFAULT_STATE_DIR), help="Paper state directory (default: state_v3)")
    parser.add_argument("--artifacts-dir", default=str(DEFAULT_ARTIFACTS_DIR), help="Artifacts directory")
    parser.add_argument("--interval", default="4h", help="Binance Futures interval (default: 4h)")
    parser.add_argument("--limit", type=int, default=24, help="Lookback bars for live market snapshot")
    parser.add_argument("--symbols", default="", help="Comma-separated symbols (default: inferred from state_v3 + BTCUSDT)")
    parser.add_argument("--run-tests", action="store_true", help="Run pytest regression gate")
    parser.add_argument("--out", default=str(DEFAULT_OUT_PATH), help="Output JSON report path")
    args = parser.parse_args()

    telemetry = read_paper_telemetry(Path(args.state_dir))
    if args.symbols.strip():
        syms = [s.strip().upper() for s in args.symbols.split(",") if s.strip()]
    else:
        syms = sorted(set(telemetry["symbols"].keys()) | {"BTCUSDT"})

    market = fetch_live_binance_snapshot(
        syms,
        interval=args.interval,
        limit=args.limit,
        paper_symbols=telemetry["symbols"],
    )
    integrity = audit_candidate_integrity(Path(args.artifacts_dir))
    regression = run_regression_gate(BASE_DIR) if args.run_tests else None

    report: Dict[str, Any] = {
        "ok": all(v.get("ok", False) for v in market.values()) if market else False,
        "mode": "online_keyless_market_plus_read_only_paper_audit",
        "generated_at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"),
        "paper_telemetry": telemetry,
        "live_market_snapshot": market,
        "integrity_audit": integrity,
        "regression_gate": regression,
    }

    out_path = Path(args.out)
    write_report_atomic(out_path, report)

    summary = {
        "ok": report["ok"],
        "out": str(out_path),
        "paper_symbols": sorted(telemetry["symbols"].keys()),
        "market_symbols": {
            s: {
                "ok": v.get("ok"),
                "last_close": v.get("last_close"),
                "window_return_pct": v.get("window_return_pct"),
                "lag_bars": v.get("lag_bars"),
                "stale": v.get("stale"),
            }
            for s, v in market.items()
        },
        "live_gate_passed": integrity["live_gate"]["passed"],
        "candidate_v3_hash_match": integrity["candidate_v3"].get("code_sha256_match"),
    }
    print(json.dumps(summary, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
