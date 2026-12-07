"""Spot BTCUSDT bot: two equal sleeves, long or flat, no leverage.

Decided once per closed daily bar (UTC):
  trend sleeve : hold BTC while close > SMA(200) of daily closes
  dip sleeve   : buy after 3 lower closes in a row, sell at the first higher close
Target BTC share of the bot's budget = 0.5 * trend + 0.5 * dip.
The bot only uses SPOT_BUDGET_USDT and the BTC it bought itself; it never touches other holdings.
If the bot's equity falls SPOT_MONTHLY_MAX_LOSS_PCT below its value at the start of the month,
it sells its BTC and pauses until the next month. An unclear order outcome stops it until `spot-resume`.
"""
from __future__ import annotations

import datetime as dt
import json
import logging
import math
import os
import secrets
import shutil
import time
from typing import Optional

from .exchange import BinanceFutures, NotFound, Rejected, Unavailable, UnknownStatus
from .hardening import append_chained_journal

SYMBOL = "BTCUSDT"
SMA_LEN = 200
DAY_MS = 86_400_000
FEE = 0.001           # Binance spot taker fee (VIP0, no BNB discount)
PAPER_SLIPPAGE = 0.0002
REBALANCE_DRIFT = 0.05
LIVE_URL = "https://api.binance.com"
PUBLIC_URL = "https://data-api.binance.vision"   # market data only


def targets(closes: list[float]) -> tuple[bool, bool]:
    """(trend, dip) sleeve states after the last close. Dip state is replayed from the start."""
    trend = len(closes) >= SMA_LEN and closes[-1] > sum(closes[-SMA_LEN:]) / SMA_LEN
    dip = False
    for t in range(3, len(closes)):
        c = closes
        if not dip and c[t] < c[t - 1] < c[t - 2] < c[t - 3]:
            dip = True
        elif dip and c[t] > c[t - 1]:
            dip = False
    return trend, dip


def month_of(ms: int) -> str:
    return dt.datetime.fromtimestamp(ms / 1000, dt.timezone.utc).strftime("%Y-%m")


class SpotAPI(BinanceFutures):
    """Binance spot REST, reusing the signed transport of the futures client."""

    def __repr__(self):
        return f"SpotAPI({self.base})"

    def server_time(self) -> int:
        return int(self._request("GET", "/api/v3/time")["serverTime"])

    def klines(self, symbol, interval="1d", limit=1000):
        return self._request("GET", "/api/v3/klines", {"symbol": symbol, "interval": interval, "limit": limit})

    def price(self, symbol) -> float:
        return float(self._request("GET", "/api/v3/ticker/price", {"symbol": symbol})["price"])

    def filters(self, symbol) -> dict:
        info = self._request("GET", "/api/v3/exchangeInfo", {"symbol": symbol})["symbols"][0]
        f = {x["filterType"]: x for x in info["filters"]}
        notional = f.get("NOTIONAL") or f.get("MIN_NOTIONAL") or {}
        return {"step": float(f["LOT_SIZE"]["stepSize"]), "min_qty": float(f["LOT_SIZE"]["minQty"]),
                "min_notional": float(notional.get("minNotional", 5.0))}

    def balances(self) -> dict:
        acct = self._request("GET", "/api/v3/account", {"omitZeroBalances": "true"}, signed=True)
        return {b["asset"]: float(b["free"]) for b in acct["balances"]}

    def market_order(self, symbol, side, cid, quote: Optional[float] = None, qty: Optional[float] = None) -> dict:
        p = {"symbol": symbol, "side": side, "type": "MARKET", "newClientOrderId": cid, "newOrderRespType": "FULL"}
        if quote is not None:
            p["quoteOrderQty"] = f"{quote:.2f}"
        else:
            p["quantity"] = f"{qty:.8f}".rstrip("0").rstrip(".")
        return self._request("POST", "/api/v3/order", p, signed=True)

    def query_order(self, symbol, cid) -> dict:
        return self._request("GET", "/api/v3/order", {"symbol": symbol, "origClientOrderId": cid}, signed=True)


class PaperSpot:
    """Simulated fills at the public price; never sends orders."""

    def __init__(self, public: SpotAPI, budget: float):
        self.public = public
        self.bal = {"USDT": budget, "BTC": 0.0}

    def klines(self, symbol, interval="1d", limit=1000):
        return self.public.klines(symbol, interval, limit)

    def price(self, symbol):
        return self.public.price(symbol)

    def filters(self, symbol):
        return self.public.filters(symbol)

    def server_time(self):
        return self.public.server_time()

    def balances(self):
        return dict(self.bal)

    def market_order(self, symbol, side, cid, quote=None, qty=None):
        px = self.price(symbol) * (1 + PAPER_SLIPPAGE if side == "BUY" else 1 - PAPER_SLIPPAGE)
        if side == "BUY":
            q = quote / px
            self.bal["USDT"] -= quote
            self.bal["BTC"] += q * (1 - FEE)
            return {"status": "FILLED", "executedQty": str(q), "cummulativeQuoteQty": str(quote),
                    "fills": [{"commission": str(q * FEE), "commissionAsset": "BTC"}]}
        self.bal["BTC"] -= qty
        got = qty * px
        self.bal["USDT"] += got * (1 - FEE)
        return {"status": "FILLED", "executedQty": str(qty), "cummulativeQuoteQty": str(got),
                "fills": [{"commission": str(got * FEE), "commissionAsset": "USDT"}]}


class SpotBot:
    def __init__(self, ex, state_path: str, budget: float, monthly_max_loss_pct: float = 10.0, now=None):
        self.ex = ex
        self.path = state_path
        self.budget = budget
        self.max_loss = monthly_max_loss_pct / 100
        self.now = now or (lambda: int(time.time() * 1000))
        self.st = self._load()
        self._filters = None

    # -- state ---------------------------------------------------------------
    def _load(self) -> dict:
        if os.path.exists(self.path):
            try:
                with open(self.path, encoding="utf-8") as fh:
                    st = json.load(fh)
            except json.JSONDecodeError as exc:
                raise RuntimeError(f"corrupt spot state file {self.path}; refusing to reset live state") from exc
            for k in ("cash", "btc", "target"):
                v = st.get(k)
                if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v):
                    raise RuntimeError(f"invalid spot state field {k}={v!r}; refusing to run")
            if st["cash"] < 0.0 or st["btc"] < 0.0 or not (0.0 <= st["target"] <= 1.0):
                raise RuntimeError("out-of-range spot state values; refusing to run")
            return st
        return {"cash": self.budget, "btc": 0.0, "last_bar": None, "month": None, "month_start_equity": None,
                "target": 0.0, "halted": False, "pending": None}

    def save(self):
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(self.st, fh, indent=1)
            fh.flush()
            os.fsync(fh.fileno())
        if os.path.exists(self.path):
            try:
                shutil.copyfile(self.path, self.path + ".bak")
            except OSError:
                pass
        os.replace(tmp, self.path)

    def journal(self, event: str, **kw):
        rec = {"ts": self.now(), "event": event, **kw}
        append_chained_journal(self.path.replace(".json", ".journal.jsonl"), rec)
        logging.info("%s %s", event, json.dumps(kw))

    # -- orders --------------------------------------------------------------
    def _apply_fill(self, side: str, o: dict):
        qty = float(o.get("executedQty", 0))
        quote = float(o.get("cummulativeQuoteQty", 0))
        fee_btc = sum(float(f["commission"]) for f in o.get("fills", []) if f.get("commissionAsset") == "BTC")
        fee_usdt = sum(float(f["commission"]) for f in o.get("fills", []) if f.get("commissionAsset") == "USDT")
        if side == "BUY":
            self.st["cash"] -= quote
            self.st["btc"] += qty - fee_btc
        else:
            self.st["btc"] -= qty
            self.st["cash"] += quote - fee_usdt
        self.st["btc"] = max(0.0, self.st["btc"])
        self.journal("FILL", side=side, qty=qty, quote=quote, fee_btc=fee_btc, fee_usdt=fee_usdt)

    def _order(self, side: str, quote=None, qty=None) -> bool:
        if quote is not None and (not math.isfinite(quote) or quote <= 0.0 or quote > self.budget * 1.05):
            self.journal("ORDER_BLOCKED", side=side, reason="fat-finger quote exceeds budget guardrail")
            return False
        if qty is not None and (not math.isfinite(qty) or qty <= 0.0):
            self.journal("ORDER_BLOCKED", side=side, reason="fat-finger non-positive qty")
            return False
        cid = "spot2s-" + secrets.token_hex(10)
        self.st["pending"] = {"cid": cid, "side": side}
        self.save()
        try:
            o = self.ex.market_order(SYMBOL, side, cid, quote=quote, qty=qty)
        except (Rejected, Unavailable) as exc:
            self.st["pending"] = None
            self.save()
            self.journal("ORDER_FAILED", side=side, reason=str(exc))
            return False
        except UnknownStatus:
            try:
                o = self.ex.query_order(SYMBOL, cid)
            except NotFound:
                self.st["pending"] = None
                self.halt("order outcome unknown and not found; check Binance before resuming")
                return False
        if o.get("status") not in ("FILLED", "PARTIALLY_FILLED", "EXPIRED"):
            self.st["pending"] = None
            self.halt(f"order not filled: {o.get('status')}")
            return False
        self._apply_fill(side, o)
        self.st["pending"] = None
        self.save()
        return True

    def halt(self, reason: str, kind="stop"):
        self.st["halted"] = kind
        self.save()
        self.journal("HALT", reason=reason)
        logging.warning("SPOT BOT HALTED: %s", reason)

    def sell_all(self, reason: str, f: dict):
        qty = math.floor(self.st["btc"] / f["step"]) * f["step"]
        if qty >= f["min_qty"] and qty * self.ex.price(SYMBOL) >= f["min_notional"]:
            self._order("SELL", qty=qty)
        self.journal("SELL_ALL", reason=reason)

    # -- one decision ----------------------------------------------------------
    def step(self) -> Optional[dict]:
        if self.st.get("pending"):
            self.halt("an order from a previous run has no recorded outcome; check Binance, then spot-resume")
            return None
        kl = self.ex.klines(SYMBOL, "1d", 1000)
        now = self.now()
        srv = self.ex.server_time() if hasattr(self.ex, "server_time") else now   # trust the exchange clock
        closed = [k for k in kl if int(k[6]) < srv]
        if len(closed) < SMA_LEN + 5:
            return None
        if hasattr(self.ex, "server_time") and srv - int(closed[-1][6]) > 36 * 3_600_000:
            logging.warning("spot bar stale (age=%ds); skipping decision", (srv - int(closed[-1][6])) // 1000)
            return None
        last = int(closed[-1][0])
        px = self.ex.price(SYMBOL)
        equity = self.st["cash"] + self.st["btc"] * px
        month = month_of(now)
        new_month = month != self.st["month"]
        if new_month:
            self.st["month"], self.st["month_start_equity"] = month, equity
            if self.st.get("halted") == "monthly":
                self.st["halted"] = False
                self.journal("RESUME", reason="new month after monthly loss limit")
        if self._filters is None:
            self._filters = self.ex.filters(SYMBOL)
        f = self._filters
        if self.st["halted"]:
            self.save()
            return {"halted": True, "equity": equity}
        if equity < self.st["month_start_equity"] * (1 - self.max_loss):
            self.sell_all("monthly loss limit", f)
            self.halt(f"monthly loss limit {self.max_loss:.0%} reached; pauses until next month", kind="monthly")
            return {"halted": True, "equity": equity}
        if last == self.st["last_bar"] and not new_month:
            return None
        trend, dip = targets([float(k[4]) for k in closed])
        target = 0.5 * trend + 0.5 * dip
        cur = self.st["btc"] * px / equity if equity > 0 else 0.0
        changed = target != self.st["target"]
        drift = new_month and abs(cur - target) > REBALANCE_DRIFT
        self.st["last_bar"], self.st["target"] = last, target
        self.journal("DECISION", bar=last, close=float(closed[-1][4]), trend=trend, dip=dip,
                     target=target, current=round(cur, 4), equity=round(equity, 2))
        if changed or drift:
            diff = target * equity - self.st["btc"] * px
            if diff > f["min_notional"] * 1.2:
                bal = self.ex.balances()
                quote = math.floor(min(diff, self.st["cash"], bal.get("USDT", 0.0)) * 100) / 100
                if quote >= f["min_notional"] * 1.2:
                    self._order("BUY", quote=quote)
            elif diff < -f["min_notional"] * 1.2:
                if target == 0:
                    self.sell_all("target 0", f)
                else:
                    qty = math.floor(min(-diff / px, self.st["btc"]) / f["step"]) * f["step"]
                    if qty >= f["min_qty"]:
                        self._order("SELL", qty=qty)
        self.save()
        return {"trend": trend, "dip": dip, "target": target, "equity": self.st["cash"] + self.st["btc"] * px}


def run_loop(bot: SpotBot, once: bool = False, poll_seconds: float = 60.0):
    while True:
        try:
            r = bot.step()
            if r:
                print(json.dumps(r))
        except Exception as e:  # keep running; log the type only
            logging.warning("spot step failed: %s %s", type(e).__name__, getattr(e, "code", ""))
        if once:
            return
        time.sleep(poll_seconds)
