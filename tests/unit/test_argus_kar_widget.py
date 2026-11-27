import importlib.util
import pathlib
import unittest

SCRIPT_PATH = pathlib.Path(__file__).resolve().parents[2] / "scripts" / "argus_kar_widget.py"
spec = importlib.util.spec_from_file_location("argus_kar_widget", SCRIPT_PATH)
widget = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(widget)


class TestArgusKarWidget(unittest.TestCase):
    def test_format_widget_view_matches_snapshot(self):
        payload = widget.build_demo_payload()
        view = widget.format_widget_view(payload)
        self.assertEqual(view["title"], "ARGUS Kâr")
        self.assertEqual(view["equity_line"], "Kasa $103.99")
        self.assertEqual(view["peak_line"], "Zirve $105.55 • Düşüş %1.48")
        self.assertEqual(view["today_line"], "Bugün: +$0.288")
        self.assertEqual(view["today_tone"], "green")
        self.assertEqual(view["breakdown_line"], "Gerçekleşen -$0.193 • Açık +$0.480")
        self.assertEqual(view["counts_line"], "Kapanan 5 • kazanan 0")
        self.assertEqual(len(view["rows"]), 3)
        self.assertEqual(view["rows"][0]["symbol"], "SUIUSDT")
        self.assertEqual(view["rows"][0]["badge"], "S2x")
        self.assertEqual(view["rows"][0]["pnl_text"], "-$0.19")
        self.assertEqual(view["rows"][2]["badge"], "S8x")
        self.assertEqual(view["rows"][2]["pnl_text"], "+$0.79")
        self.assertEqual(view["rows"][2]["pct_text"], "+2.11%")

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
