import contextlib
import importlib.util
import io
import pathlib
import time
import unittest
from unittest import mock

SCRIPT_PATH = pathlib.Path(__file__).resolve().parents[2] / "scripts" / "argus_kar_widget.py"
spec = importlib.util.spec_from_file_location("argus_kar_widget", SCRIPT_PATH)
widget = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(widget)


class TestTepegözKarWidget(unittest.TestCase):
    def test_format_widget_view_matches_snapshot(self):
        payload = widget.build_demo_payload()
        view = widget.format_widget_view(payload)
        self.assertEqual(view["title"], "TEPEGÖZ Kâr")
        self.assertEqual(view["equity_line"], "Kasa $103.99")
        self.assertEqual(view["peak_line"], "Zirve $105.55 • Düşüş %1.48")
        self.assertEqual(view["today_line"], "Bugün: +$0.288")
        self.assertEqual(view["today_tone"], "green")
        self.assertEqual(view["breakdown_line"], "Gerçekleşen -$0.193 • Açık +$0.480")
        self.assertEqual(view["counts_line"], "Kapanan 5 • kazanan 0")
        self.assertEqual(view["vault_locked"], 0.0)
        self.assertEqual(view["vault_line"], "")
        self.assertFalse(view["risk_halt_active"])
        self.assertEqual(view["risk_badge"], "")
        self.assertEqual(len(view["rows"]), 3)
        self.assertEqual(view["rows"][0]["symbol"], "SUIUSDT")
        self.assertEqual(view["rows"][0]["badge"], "S2x")
        self.assertEqual(view["rows"][0]["pnl_text"], "-$0.19")
        self.assertEqual(view["rows"][2]["badge"], "S8x")
        self.assertEqual(view["rows"][2]["pnl_text"], "+$0.79")
        self.assertEqual(view["rows"][2]["pct_text"], "+2.11%")

    def test_format_widget_view_profit_vault_telemetry(self):
        base = widget.build_demo_payload()

        # lockedProfitUsd + sweepCount > 0
        payload_usd = dict(base, profitVault={"lockedProfitUsd": 14.5, "sweepCount": 3})
        view_usd = widget.format_widget_view(payload_usd)
        self.assertEqual(view_usd["vault_locked"], 14.5)
        self.assertEqual(view_usd["vault_sweep_count"], 3)
        self.assertEqual(view_usd["vault_line"], "Kilitli Kâr: +$14.50 • 3 kilit")

        # vaultBalance alias without sweeps
        payload_bal = dict(base, profitVault={"vaultBalance": 9.25, "sweepCount": 0})
        view_bal = widget.format_widget_view(payload_bal)
        self.assertEqual(view_bal["vault_locked"], 9.25)
        self.assertEqual(view_bal["vault_line"], "Kilitli Kâr: +$9.25")

        # Legacy lockedProfitTry + totalRealizedCount with TRY symbol
        payload_try = dict(
            base,
            currencySymbol="₺",
            profitVault={"lockedProfitTry": 120.5, "totalRealizedCount": 2},
        )
        view_try = widget.format_widget_view(payload_try)
        self.assertEqual(view_try["vault_line"], "Kilitli Kâr: +₺120.50 • 2 kilit")

        # Zero / negative / missing defaults cleanly to hidden line
        for bad_vault in (None, {}, {"lockedProfitUsd": 0}, {"lockedProfitUsd": -5}):
            view_zero = widget.format_widget_view(dict(base, profitVault=bad_vault))
            self.assertEqual(view_zero["vault_locked"], 0.0)
            self.assertEqual(view_zero["vault_line"], "")

    def test_format_widget_view_risk_halt_badge(self):
        base = widget.build_demo_payload()
        future_ms = int((time.time() + 3600) * 1000)
        past_ms = int((time.time() - 3600) * 1000)

        active_view = widget.format_widget_view(
            dict(base, riskHaltActive=True, riskHaltUntil=future_ms)
        )
        self.assertTrue(active_view["risk_halt_active"])
        self.assertEqual(active_view["risk_halt_until"], future_ms)
        self.assertEqual(active_view["risk_badge"], "RİSK KİLİDİ AKTİF")

        inactive_view = widget.format_widget_view(
            dict(base, riskHaltActive=False, riskHaltUntil=future_ms)
        )
        self.assertFalse(inactive_view["risk_halt_active"])
        self.assertEqual(inactive_view["risk_badge"], "")

        # Fallback from riskHaltUntil when riskHaltActive is omitted
        inferred_active_payload = dict(base, riskHaltUntil=future_ms)
        inferred_active_payload.pop("riskHaltActive", None)
        inferred_active = widget.format_widget_view(inferred_active_payload)
        self.assertTrue(inferred_active["risk_halt_active"])
        self.assertEqual(inferred_active["risk_badge"], "RİSK KİLİDİ AKTİF")

        inferred_expired_payload = dict(base, riskHaltUntil=past_ms)
        inferred_expired_payload.pop("riskHaltActive", None)
        inferred_expired = widget.format_widget_view(inferred_expired_payload)
        self.assertFalse(inferred_expired["risk_halt_active"])
        self.assertEqual(inferred_expired["risk_badge"], "")

    def test_cli_once_renders_vault_and_risk_halt_conditionally(self):
        # Default demo omits vault and risk badge
        buf_demo = io.StringIO()
        with contextlib.redirect_stdout(buf_demo):
            rc_demo = widget.main(["--demo", "--once"])
        self.assertEqual(rc_demo, 0)
        demo_out = buf_demo.getvalue()
        self.assertIn("Kasa $103.99", demo_out)
        self.assertNotIn("RİSK KİLİDİ AKTİF", demo_out)
        self.assertNotIn("Kilitli Kâr:", demo_out)

        # Active risk halt + vault > 0 prints both lines cleanly
        live_payload = dict(
            widget.build_demo_payload(),
            profitVault={"lockedProfitUsd": 21.4, "sweepCount": 4},
            riskHaltActive=True,
            riskHaltUntil=int((time.time() + 1800) * 1000),
        )
        buf_live = io.StringIO()
        with mock.patch.object(widget, "fetch_widget_payload", return_value=live_payload):
            with contextlib.redirect_stdout(buf_live):
                rc_live = widget.main(["--once"])
        self.assertEqual(rc_live, 0)
        live_out = buf_live.getvalue()
        self.assertIn("[!] RİSK KİLİDİ AKTİF", live_out)
        self.assertIn("Kilitli Kâr: +$21.40 • 4 kilit", live_out)

    def test_compute_drawdown_pct(self):
        self.assertEqual(widget.compute_drawdown_pct(103.99, 105.55), 1.48)
        self.assertEqual(widget.compute_drawdown_pct(120.0, 100.0), 0.0)
        self.assertEqual(widget.compute_drawdown_pct(0.0, 0.0), 0.0)

    def test_validate_widget_url_rejects_bad_schemes_and_credentials(self):
        self.assertEqual(
            widget.validate_widget_url("http://127.0.0.1:4545/api/trader/widget"),
            "http://127.0.0.1:4545/api/trader/widget",
        )
        with self.assertRaises(ValueError):
            widget.validate_widget_url("file:///etc/passwd")
        with self.assertRaises(ValueError):
            widget.validate_widget_url("http://user:pass@127.0.0.1:4545/api/trader/widget")


if __name__ == "__main__":
    unittest.main()
