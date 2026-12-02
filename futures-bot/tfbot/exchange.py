"""Minimal Binance USDⓈ-M Futures REST client (HMAC-SHA256 signed).

Error classes tell the engine whether an order request *may* have executed:
  Rejected       definite failure (4xx with an error code) -> nothing was placed
  NotFound       order / algo order does not exist (-2013, -2011)
  Unavailable    request certainly not executed (connect failure, 429, 418, 503 "Service Unavailable")
  UnknownStatus  request may or may not have executed (timeout, -1007, -1006,
                 503 "Unknown error...", connection dropped after sending)
"""
from __future__ import annotations

import hashlib
import hmac
import logging
import time
from typing import Any, Optional
from urllib.parse import urlencode

import requests

log = logging.getLogger("tfbot.exchange")

LIVE_URL = "https://fapi.binance.com"
TESTNET_URL = "https://demo-fapi.binance.com"   # alt: https://testnet.binancefuture.com


class ExchangeError(Exception):
    def __init__(self, msg: str, code: Optional[int] = None, status: Optional[int] = None):
        super().__init__(msg)
        self.code, self.status = code, status


class Rejected(ExchangeError):
    pass


class NotFound(Rejected):
    pass


class Unavailable(ExchangeError):
    pass


class UnknownStatus(ExchangeError):
    pass


UNKNOWN_CODES = {-1006, -1007}
NOT_FOUND_CODES = {-2013, -2011}


def classify(status: int, body: Any, mutating: bool) -> ExchangeError:
    code = body.get("code") if isinstance(body, dict) else None
    msg = body.get("msg", "") if isinstance(body, dict) else str(body)[:200]
    text = f"HTTP {status} code={code} {msg}"
    if status in (418, 429):
        return Unavailable(text, code, status)
    if code in NOT_FOUND_CODES:
        return NotFound(text, code, status)
    if code in UNKNOWN_CODES or (status == 503 and "unknown" in msg.lower()):
        return UnknownStatus(text, code, status)
    if status >= 500 or status == 408:
        return (UnknownStatus if mutating else Unavailable)(text, code, status)
    return Rejected(text, code, status)


class BinanceFutures:
    def __init__(self, base_url: str, api_key: str = "", api_secret: str = "",
                 timeout: float = 10.0, recv_window: int = 5000, session: Optional[requests.Session] = None):
        self.base = base_url.rstrip("/")
        self._key = api_key
        self._secret = api_secret.encode()
        self.timeout = timeout
        self.recv_window = recv_window
        self.s = session or requests.Session()
        self.time_offset = 0
        self.used_weight = 0

    def __repr__(self):  # never print secrets
        return f"BinanceFutures({self.base})"

    # -- transport --------------------------------------------------------
    def _request(self, method: str, path: str, params: Optional[dict] = None, signed: bool = False):
        params = {k: v for k, v in (params or {}).items() if v is not None}
        headers = {}
        mutating = method != "GET"
        if signed:
            if not self._key or not self._secret:
                raise Rejected("API key/secret missing for this mode")
            params["timestamp"] = int(time.time() * 1000) + self.time_offset
            params["recvWindow"] = self.recv_window
            q = urlencode(params)
            sig = hmac.new(self._secret, q.encode(), hashlib.sha256).hexdigest()
            q = f"{q}&signature={sig}"
            headers["X-MBX-APIKEY"] = self._key
        else:
            q = urlencode(params)
        url = f"{self.base}{path}" + (f"?{q}" if q else "")
        try:
            r = self.s.request(method, url, headers=headers, timeout=self.timeout)
        except requests.exceptions.ConnectTimeout as e:
            raise Unavailable(f"connect timeout: {type(e).__name__}")
        except requests.exceptions.Timeout as e:
            raise (UnknownStatus if mutating else Unavailable)(f"read timeout: {type(e).__name__}")
        except requests.exceptions.ConnectionError as e:
            raise (UnknownStatus if mutating else Unavailable)(f"connection error: {type(e).__name__}")
        w = r.headers.get("X-MBX-USED-WEIGHT-1M")
        if w:
            self.used_weight = int(w)
        try:
            body = r.json()
        except ValueError:
            body = {"msg": r.text[:200]}
        if r.status_code != 200:
            raise classify(r.status_code, body, mutating)
        return body

    # -- public -------------------------------------------------------------
    def server_time(self) -> int:
        return int(self._request("GET", "/fapi/v1/time")["serverTime"])

    def sync_time(self) -> int:
        t0 = time.time()
        st = self.server_time()
        local = int((t0 + time.time()) / 2 * 1000)
        self.time_offset = st - local
        return self.time_offset

    def exchange_info_symbol(self, symbol: str) -> dict:
        info = self._request("GET", "/fapi/v1/exchangeInfo")
        for s in info["symbols"]:
            if s["symbol"] == symbol:
                return s
        raise Rejected(f"symbol {symbol} not found")

    def klines(self, symbol: str, interval: str, limit: int = 1000) -> list:
        return self._request("GET", "/fapi/v1/klines", {"symbol": symbol, "interval": interval, "limit": limit})

    def mark_price(self, symbol: str) -> float:
        return float(self._request("GET", "/fapi/v1/premiumIndex", {"symbol": symbol})["markPrice"])

    # -- account ------------------------------------------------------------
    def position_mode_dual(self) -> bool:
        return bool(self._request("GET", "/fapi/v1/positionSide/dual", signed=True)["dualSidePosition"])

    def multi_assets(self) -> bool:
        return bool(self._request("GET", "/fapi/v1/multiAssetsMargin", signed=True)["multiAssetsMargin"])

    def account(self) -> dict:
        return self._request("GET", "/fapi/v3/account", signed=True)

    def positions(self) -> list:
        return self._request("GET", "/fapi/v3/positionRisk", signed=True)

    def symbol_config(self, symbol: str) -> dict:
        r = self._request("GET", "/fapi/v1/symbolConfig", {"symbol": symbol}, signed=True)
        return r[0] if isinstance(r, list) and r else (r if isinstance(r, dict) else {})

    def commission_rate(self, symbol: str) -> dict:
        return self._request("GET", "/fapi/v1/commissionRate", {"symbol": symbol}, signed=True)

    def set_leverage(self, symbol: str, leverage: int) -> dict:
        return self._request("POST", "/fapi/v1/leverage", {"symbol": symbol, "leverage": leverage}, signed=True)

    def set_margin_type(self, symbol: str, margin_type: str) -> None:
        try:
            self._request("POST", "/fapi/v1/marginType", {"symbol": symbol, "marginType": margin_type}, signed=True)
        except Rejected as e:
            if e.code != -4046:  # "No need to change margin type."
                raise

    def income(self, start_time: int, limit: int = 1000) -> list:
        return self._request("GET", "/fapi/v1/income", {"startTime": start_time, "limit": limit}, signed=True)

    def user_trades(self, symbol: str, order_id: Optional[int] = None, start_time: Optional[int] = None) -> list:
        return self._request("GET", "/fapi/v1/userTrades",
                             {"symbol": symbol, "orderId": order_id, "startTime": start_time}, signed=True)

    # -- orders ---------------------------------------------------------------
    def new_order(self, **p) -> dict:
        p.setdefault("newOrderRespType", "RESULT")
        return self._request("POST", "/fapi/v1/order", p, signed=True)

    def query_order(self, symbol: str, client_id: str) -> dict:
        return self._request("GET", "/fapi/v1/order", {"symbol": symbol, "origClientOrderId": client_id}, signed=True)

    def cancel_order(self, symbol: str, client_id: str) -> dict:
        return self._request("DELETE", "/fapi/v1/order", {"symbol": symbol, "origClientOrderId": client_id}, signed=True)

    def open_orders(self, symbol: Optional[str] = None) -> list:
        return self._request("GET", "/fapi/v1/openOrders", {"symbol": symbol}, signed=True)

    def new_algo(self, **p) -> dict:
        p.setdefault("algoType", "CONDITIONAL")
        return self._request("POST", "/fapi/v1/algoOrder", p, signed=True)

    def query_algo(self, client_algo_id: str) -> dict:
        return self._request("GET", "/fapi/v1/algoOrder", {"clientAlgoId": client_algo_id}, signed=True)

    def cancel_algo(self, client_algo_id: str) -> dict:
        return self._request("DELETE", "/fapi/v1/algoOrder", {"clientAlgoId": client_algo_id}, signed=True)

    def open_algo_orders(self, symbol: Optional[str] = None) -> list:
        r = self._request("GET", "/fapi/v1/openAlgoOrders", {"symbol": symbol}, signed=True)
        return r.get("orders", r) if isinstance(r, dict) else r


class PublicMarketData:
    """Unsigned market data only (paper mode reads live prices without any key)."""

    def __init__(self, base_url: str = LIVE_URL, timeout: float = 10.0):
        self.c = BinanceFutures(base_url, timeout=timeout)

    def __getattr__(self, name):
        if name in ("server_time", "klines", "mark_price", "exchange_info_symbol", "sync_time"):
            return getattr(self.c, name)
        raise AttributeError(name)
