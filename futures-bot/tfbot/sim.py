"""In-memory exchange with the same interface as BinanceFutures.

Used by `paper` mode (fed with live public prices) and by the test-suite, where
faults can be injected: outages, timeouts after execution, partial fills,
rejected / vanishing protective orders.
"""
from __future__ import annotations

import itertools
from typing import Callable, Optional

from .exchange import NotFound, Rejected, Unavailable, UnknownStatus

TERMINAL = {"FILLED", "CANCELED", "EXPIRED", "REJECTED"}


class SimExchange:
    def __init__(self, symbol_info: dict, balance: float = 10_000.0, taker_fee: float = 0.0005,
                 slippage: float = 0.0002, clock: Optional[Callable[[], int]] = None,
                 klines_source: Optional[Callable[[int], list]] = None):
        self.info = symbol_info
        self.symbol = symbol_info["symbol"]
        self.wallet = balance
        self.fee = taker_fee
        self.slip = slippage
        self.clock = clock or (lambda: 0)
        self.klines_source = klines_source
        self.price = 0.0
        self.pos_amt = 0.0
        self.entry_price = 0.0
        self.leverage = 1
        self.margin_type = "CROSSED"
        self.dual = False
        self.multi = False
        self.orders: dict[str, dict] = {}
        self.algos: dict[str, dict] = {}
        self.income_rows: list[dict] = []
        self.trades: list[dict] = []
        self._ids = itertools.count(1)
        # fault injection
        self.down = False
        self.fail_next: dict[str, list] = {}
        self.partial_ratio = 1.0          # fraction of IOC quantity that fills
        self.leave_open = False           # entry order stays NEW/PARTIALLY_FILLED (not IOC-expired)
        self.algo_reject = False
        self.algo_vanish = False          # accepted, but never shows up as open
        self.stop_expire_on_trigger = False  # trigger fires but the order expires (margin re-check)
        self.hidden_orders: set = set()   # accepted orders not yet visible to queries
        self.foreign_orders: list[dict] = []
        self.calls: list[str] = []

    # -- helpers ----------------------------------------------------------------
    def _gate(self, name: str):
        self.calls.append(name)
        if self.down:
            raise Unavailable("simulated outage")
        q = self.fail_next.get(name)
        if q:
            f = q.pop(0)
            if f == "unavailable":
                raise Unavailable("simulated unavailable")
            if f == "unknown_before":
                raise UnknownStatus("simulated timeout (not executed)")
            return f
        return None

    def set_price(self, p: float):
        self.price = p
        self._check_triggers()

    def unrealized(self) -> float:
        return self.pos_amt * (self.price - self.entry_price) if self.pos_amt else 0.0

    def _fill(self, side: str, qty: float, price: float, reduce_only: bool, order: dict):
        sgn = 1 if side == "BUY" else -1
        if reduce_only:
            if self.pos_amt == 0 or sgn * self.pos_amt > 0:
                return 0.0
            qty = min(qty, abs(self.pos_amt))
        realized = 0.0
        if self.pos_amt and sgn * self.pos_amt < 0:  # reducing
            closed = min(qty, abs(self.pos_amt))
            realized = closed * (price - self.entry_price) * (1 if self.pos_amt > 0 else -1)
            self.pos_amt += sgn * closed
            rest = qty - closed
            if abs(self.pos_amt) < 1e-12:
                self.pos_amt, self.entry_price = 0.0, 0.0
            if rest > 1e-12:
                self.pos_amt = sgn * rest
                self.entry_price = price
        else:
            new = abs(self.pos_amt) + qty
            self.entry_price = (abs(self.pos_amt) * self.entry_price + qty * price) / new
            self.pos_amt = sgn * new
        fee = qty * price * self.fee
        self.wallet += realized - fee
        t = self.clock()
        if realized:
            self.income_rows.append({"incomeType": "REALIZED_PNL", "income": str(realized), "time": t, "symbol": self.symbol})
        self.income_rows.append({"incomeType": "COMMISSION", "income": str(-fee), "time": t, "symbol": self.symbol})
        self.trades.append({"orderId": order["orderId"], "price": str(price), "qty": str(qty),
                            "commission": str(fee), "realizedPnl": str(realized), "time": t, "side": side})
        return qty

    def _check_triggers(self):
        for a in list(self.algos.values()):
            if a["algoStatus"] != "NEW":
                continue
            trig = float(a["triggerPrice"])
            hit = (self.price <= trig) if a["side"] == "SELL" else (self.price >= trig)
            if hit and self.pos_amt and self.stop_expire_on_trigger:
                a["algoStatus"] = "EXPIRED"
            elif hit and self.pos_amt:
                px = self.price * (1 - self.slip if a["side"] == "SELL" else 1 + self.slip)
                o = {"orderId": next(self._ids)}
                self._fill(a["side"], abs(self.pos_amt), px, True, o)
                a["algoStatus"] = "FINISHED"
                a["actualOrderId"] = o["orderId"]
            elif hit:
                a["algoStatus"] = "CANCELED"

    # -- interface --------------------------------------------------------------
    def server_time(self) -> int:
        self._gate("server_time")
        return self.clock()

    def sync_time(self) -> int:
        return 0

    def exchange_info_symbol(self, symbol):
        self._gate("exchange_info")
        return self.info

    def klines(self, symbol, interval, limit=1000):
        self._gate("klines")
        rows = self.klines_source(self.clock()) if self.klines_source else []
        return rows[-limit:]

    def mark_price(self, symbol):
        self._gate("mark_price")
        return self.price

    def position_mode_dual(self):
        self._gate("position_mode")
        return self.dual

    def multi_assets(self):
        self._gate("multi_assets")
        return self.multi

    def account(self):
        self._gate("account")
        margin = abs(self.pos_amt) * self.price / max(self.leverage, 1)
        avail = self.wallet + self.unrealized() - margin
        return {"totalWalletBalance": str(self.wallet), "availableBalance": str(avail),
                "totalUnrealizedProfit": str(self.unrealized()),
                "assets": [{"asset": "USDT", "walletBalance": str(self.wallet), "availableBalance": str(avail)}]}

    def positions(self):
        self._gate("positions")
        rows = []
        if self.pos_amt:
            rows.append({"symbol": self.symbol, "positionSide": "BOTH", "positionAmt": str(self.pos_amt),
                         "entryPrice": str(self.entry_price), "unRealizedProfit": str(self.unrealized()),
                         "markPrice": str(self.price)})
        return rows + [p for p in self.foreign_orders if p.get("_kind") == "position"]

    def symbol_config(self, symbol):
        self._gate("symbol_config")
        return {"symbol": symbol, "leverage": self.leverage, "marginType": self.margin_type}

    def commission_rate(self, symbol):
        self._gate("commission_rate")
        return {"symbol": symbol, "makerCommissionRate": "0.0002", "takerCommissionRate": str(self.fee)}

    def set_leverage(self, symbol, leverage):
        self._gate("set_leverage")
        self.leverage = leverage
        return {"leverage": leverage}

    def set_margin_type(self, symbol, margin_type):
        self._gate("set_margin_type")
        self.margin_type = margin_type

    def income(self, start_time, limit=1000):
        self._gate("income")
        return [r for r in self.income_rows if r["time"] >= start_time]

    def user_trades(self, symbol, order_id=None, start_time=None):
        self._gate("user_trades")
        return [t for t in self.trades if order_id is None or t["orderId"] == order_id]

    def new_order(self, **p):
        f = self._gate("new_order")
        cid = p["newClientOrderId"]
        if cid in self.orders:
            raise Rejected("duplicate clientOrderId", -4116, 400)
        qty = float(p["quantity"])
        side, typ = p["side"], p["type"]
        reduce_only = str(p.get("reduceOnly", "false")).lower() == "true"
        oid = next(self._ids)
        o = {"orderId": oid, "clientOrderId": cid, "symbol": p["symbol"], "side": side, "type": typ,
             "origQty": str(qty), "executedQty": "0", "avgPrice": "0", "status": "NEW",
             "reduceOnly": reduce_only, "timeInForce": p.get("timeInForce", "GTC")}
        self.orders[cid] = o
        sgn = 1 if side == "BUY" else -1
        px = self.price * (1 + sgn * self.slip)
        limit = float(p["price"]) if typ == "LIMIT" else None
        if limit is None or sgn * (limit - px) >= 0:
            want = qty if reduce_only or typ == "MARKET" else qty * self.partial_ratio
            from .risk import floor_step
            want = floor_step(want, float(self._step()))
            done = self._fill(side, want, px, reduce_only, o) if want > 0 else 0.0
            o["executedQty"] = str(done)
            o["avgPrice"] = str(px if done else 0)
            if done >= qty - 1e-12:
                o["status"] = "FILLED"
            elif self.leave_open and not reduce_only:
                o["status"] = "PARTIALLY_FILLED" if done else "NEW"
            else:
                o["status"] = "EXPIRED"
        elif not self.leave_open:
            o["status"] = "EXPIRED"
        if f == "unknown_after":
            raise UnknownStatus("simulated timeout after execution")
        return dict(o)

    def _step(self):
        for x in self.info["filters"]:
            if x["filterType"] == "LOT_SIZE":
                return x["stepSize"]
        return "0.001"

    def query_order(self, symbol, client_id):
        self._gate("query_order")
        if client_id not in self.orders or client_id in self.hidden_orders:
            raise NotFound("Order does not exist.", -2013, 400)
        return dict(self.orders[client_id])

    def cancel_order(self, symbol, client_id):
        self._gate("cancel_order")
        o = self.orders.get(client_id)
        if not o or o["status"] in TERMINAL:
            raise NotFound("Unknown order sent.", -2011, 400)
        o["status"] = "CANCELED"
        return dict(o)

    def open_orders(self, symbol=None):
        self._gate("open_orders")
        own = [dict(o) for o in self.orders.values() if o["status"] in ("NEW", "PARTIALLY_FILLED")]
        return own + [o for o in self.foreign_orders if o.get("_kind") == "order"]

    def new_algo(self, **p):
        f = self._gate("new_algo")
        cid = p["clientAlgoId"]
        if self.algo_reject:
            raise Rejected("Order would immediately trigger.", -2021, 400)
        if cid in self.algos:
            raise Rejected("duplicate clientAlgoId", -4116, 400)
        trig = float(p["triggerPrice"])
        if (p["side"] == "SELL" and self.price <= trig) or (p["side"] == "BUY" and self.price >= trig):
            raise Rejected("Order would immediately trigger.", -2021, 400)
        a = {"algoId": next(self._ids), "clientAlgoId": cid, "symbol": p["symbol"], "side": p["side"],
             "orderType": p["type"], "triggerPrice": str(trig), "algoStatus": "NEW",
             "closePosition": p.get("closePosition") == "true"}
        if not self.algo_vanish:
            self.algos[cid] = a
        if f == "unknown_after":
            raise UnknownStatus("simulated timeout after execution")
        return dict(a)

    def query_algo(self, client_algo_id):
        self._gate("query_algo")
        if client_algo_id not in self.algos:
            raise NotFound("Order does not exist.", -2013, 400)
        return dict(self.algos[client_algo_id])

    def cancel_algo(self, client_algo_id):
        self._gate("cancel_algo")
        a = self.algos.get(client_algo_id)
        if not a or a["algoStatus"] != "NEW":
            raise NotFound("Unknown order sent.", -2011, 400)
        a["algoStatus"] = "CANCELED"
        return {"clientAlgoId": client_algo_id, "code": "200"}

    def open_algo_orders(self, symbol=None):
        self._gate("open_algo_orders")
        own = [dict(a) for a in self.algos.values() if a["algoStatus"] == "NEW"]
        return own + [o for o in self.foreign_orders if o.get("_kind") == "algo"]
