"""Tests for futures-bot/evo_online_eval.py (network-free via mocks)."""

from __future__ import annotations

import datetime as dt
import json
from pathlib import Path
import tempfile

import evo_online_eval as evo


def test_read_paper_telemetry_and_staleness_detection() -> None:
    now_ms = int(dt.datetime.now(dt.timezone.utc).timestamp() * 1000)
    stale_bar_ms = now_ms - 5 * 3_600_000  # 5 hours behind

    with tempfile.TemporaryDirectory() as tmp:
        sdir = Path(tmp)
        (sdir / "paper_BTCUSDT_state.json").write_text(
            json.dumps(
                {
                    "day": "2026-12-07",
                    "last_bar": stale_bar_ms,
                    "daily_pnl": -1.25,
                    "entries_halted": False,
                    "halt_reason": "",
                    "owned_algos": [],
                    "owned_orders": [],
                    "position": None,
                }
            ),
            encoding="utf-8",
        )
        (sdir / "paper_BTCUSDT_journal.jsonl").write_text(
            '{"event":"bar","bar":1}\n{"event":"hold","reason":"no_signal"}\n',
            encoding="utf-8",
        )

        tel = evo.read_paper_telemetry(sdir)
        assert tel["exists"] is True
        btc = tel["symbols"]["BTCUSDT"]
        assert btc["journal_lines"] == 2
        assert btc["daily_pnl"] == -1.25
        assert btc["has_position"] is False

        # Mocked closed klines ending 1h ago
        fake_klines = [
            [now_ms - 3 * 3_600_000, "100", "105", "99", "102", "10", now_ms - 2 * 3_600_000 - 1],
            [now_ms - 2 * 3_600_000, "102", "106", "101", "104", "12", now_ms - 1 * 3_600_000 - 1],
        ]

        snap = evo.fetch_live_binance_snapshot(
            ["BTCUSDT"],
            interval="1h",
            limit=24,
            paper_symbols=tel["symbols"],
            fetcher=lambda _url, _t: fake_klines,
        )
        assert snap["BTCUSDT"]["ok"] is True
        assert snap["BTCUSDT"]["last_close"] == 104.0
        assert snap["BTCUSDT"]["lag_bars"] >= 2.5
        assert snap["BTCUSDT"]["stale"] is True


def test_write_report_atomic_and_integrity_audit() -> None:
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "artifacts" / "evo_online_report.json"
        evo.write_report_atomic(out, {"ok": True, "count": 3})
        assert out.exists()
        assert not out.with_suffix(".json.tmp").exists()
        assert json.loads(out.read_text(encoding="utf-8")) == {"ok": True, "count": 3}

    audit = evo.audit_candidate_integrity(evo.DEFAULT_ARTIFACTS_DIR)
    assert "live_gate" in audit
    assert "candidate_v3" in audit


def test_4h_snapshot_fresh_and_stale() -> None:
    now_ms = int(dt.datetime.now(dt.timezone.utc).timestamp() * 1000)
    bar_4h_ms = 4 * 3_600_000
    latest_closed_open_ms = now_ms - 2 * bar_4h_ms
    fake_klines = [
        [latest_closed_open_ms - bar_4h_ms, "100", "105", "99", "102", "10", latest_closed_open_ms - 1],
        [latest_closed_open_ms, "102", "106", "101", "104", "12", latest_closed_open_ms + bar_4h_ms - 1],
    ]

    fresh_paper = {"BTCUSDT": {"last_bar_ms": latest_closed_open_ms}}
    snap_fresh = evo.fetch_live_binance_snapshot(
        ["BTCUSDT"],
        interval="4h",
        paper_symbols=fresh_paper,
        fetcher=lambda _url, _t: fake_klines,
    )
    assert snap_fresh["BTCUSDT"]["lag_bars"] == 0.0
    assert snap_fresh["BTCUSDT"]["stale"] is False

    stale_paper = {"BTCUSDT": {"last_bar_ms": latest_closed_open_ms - 3 * bar_4h_ms}}
    snap_stale = evo.fetch_live_binance_snapshot(
        ["BTCUSDT"],
        interval="4h",
        paper_symbols=stale_paper,
        fetcher=lambda _url, _t: fake_klines,
    )
    assert snap_stale["BTCUSDT"]["lag_bars"] == 3.0
    assert snap_stale["BTCUSDT"]["stale"] is True
