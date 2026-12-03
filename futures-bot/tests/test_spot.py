import json
import os

import pytest

from tfbot import spot
from tfbot.exchange import NotFound, UnknownStatus

DAY = spot.DAY_MS


class FakeSpot:
    """Serves daily klines up to `upto`; price = last close; fills at that price with the spot fee."""

    def __init__(self, closes, budget=100.0):
        self.closes = closes
        self.upto = len(closes)
        self.bal = {"USDT": budget, "BTC": 0.0}
        self.orders = []
        self.fail = None

    def klines(self, symbol, interval="1d", limit=1000):
        out = []
        for i, c in enumerate(self.closes[:self.upto][-limit:]):
            t = (i + self.upto - min(self.upto, limit)) * DAY
            out.append([t, c, c, c, c, 1, t + DAY - 1])
        return out

    def price(self, symbol):
        return self.closes[self.upto - 1]

    def filters(self, symbol):
        return {"step": 0.00001, "min_qty": 0.00001, "min_notional": 5.0}

    def balances(self):
        return dict(self.bal)

    def market_order(self, symbol, side, cid, quote=None, qty=None):
        if self.fail:
            raise self.fail
        px = self.price(symbol)
        self.orders.append((side, quote, qty))
        if side == "BUY":
            q = quote / px
            self.bal["USDT"] -= quote
            self.bal["BTC"] += q * (1 - spot.FEE)
            return {"status": "FILLED", "executedQty": str(q), "cummulativeQuoteQty": str(quote),
                    "fills": [{"commission": str(q * spot.FEE), "commissionAsset": "BTC"}]}
        self.bal["BTC"] -= qty
        self.bal["USDT"] += qty * px * (1 - spot.FEE)
        return {"status": "FILLED", "executedQty": str(qty), "cummulativeQuoteQty": str(qty * px),
                "fills": [{"commission": str(qty * px * spot.FEE), "commissionAsset": "USDT"}]}

    def query_order(self, symbol, cid):
        raise NotFound("no such order")


def bot_for(tmp_path, ex, budget=100.0, loss=10.0):
    return spot.SpotBot(ex, str(tmp_path / "spot_paper.json"), budget, loss,
                        now=lambda: ex.upto * DAY + 1000)


def test_targets_trend_and_dip():
    up = [100 + i for i in range(220)]
    assert spot.targets(up) == (True, False)
    dip = up + [300, 299, 298, 297]
    assert spot.targets(dip)[1] is True
    assert spot.targets(dip + [298])[1] is False


def test_buys_half_in_uptrend_and_never_spends_more_than_budget(tmp_path):
    ex = FakeSpot([100 + i for i in range(220)], budget=1000.0)
    b = bot_for(tmp_path, ex, budget=100.0)
    r = b.step()
    assert r["target"] == 0.5
    assert ex.orders == [("BUY", 50.0, None)]
    assert b.st["cash"] == pytest.approx(50.0)
    assert b.st["btc"] == pytest.approx(50.0 / ex.price("") * (1 - spot.FEE))
    assert b.step() is None                         # same bar: no second decision


def test_sells_all_when_both_sleeves_off(tmp_path):
    closes = [100 + i for i in range(220)]
    ex = FakeSpot(closes, budget=1000.0)
    b = bot_for(tmp_path, ex)
    b.step()
    ex.closes = closes + [100.0]                    # crash below SMA200, one lower close only
    ex.upto += 1
    b.now = lambda: ex.upto * DAY + 1000
    b.step()
    assert ex.orders[-1][0] == "SELL" and b.st["btc"] < 1e-5


def test_monthly_loss_limit_sells_and_halts(tmp_path):
    closes = [100 + i for i in range(220)]
    ex = FakeSpot(closes, budget=1000.0)
    b = bot_for(tmp_path, ex, loss=10.0)
    b.step()
    ex.closes = closes[:-1] + [closes[-1] * 0.5]    # intraday crash before the next close
    b.step()
    assert b.st["halted"] == "monthly" and ex.orders[-1][0] == "SELL"
    assert b.step() == {"halted": True, "equity": pytest.approx(b.st["cash"] + b.st["btc"] * ex.price(""))}


def test_unknown_order_outcome_halts_instead_of_retrying(tmp_path):
    ex = FakeSpot([100 + i for i in range(220)], budget=1000.0)
    ex.fail = UnknownStatus("timeout")
    b = bot_for(tmp_path, ex)
    b.step()
    assert b.st["halted"] and b.st["pending"] is None and ex.orders == []
    saved = json.load(open(tmp_path / "spot_paper.json"))
    assert saved["halted"] == "stop"


def test_live_spot_refused_without_explicit_gates(monkeypatch, tmp_path, capsys):
    from tfbot.cli import main
    for k in list(os.environ):
        if k.startswith(("BINANCE_", "LIVE_", "TFB_", "SPOT_")):
            monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("TFB_STATE_DIR", str(tmp_path))
    monkeypatch.setenv("SPOT_BUDGET_USDT", "100")
    assert main(["spot", "--mode", "live", "--env-file", "none"]) == 2
    out = capsys.readouterr().out
    assert "LIVE_TRADING_ENABLED" in out and "TFB_ACCEPT_UNVERIFIED" in out and "API_KEY" in out


def test_monthly_pause_lifts_next_month_but_hard_stop_does_not(tmp_path):
    ex = FakeSpot([100 + i for i in range(220)], budget=1000.0)
    b = bot_for(tmp_path, ex)
    b.st.update(halted="monthly", month="1970-01")
    b.now = lambda: 40 * DAY * 31
    b.step()
    assert b.st["halted"] is False
    b.st.update(halted="stop", month="1970-01")
    b.step()
    assert b.st["halted"] == "stop"
