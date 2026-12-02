import hashlib
import hmac
import logging
from urllib.parse import parse_qsl, urlsplit

import pytest
import requests

from tfbot.cli import Redact
from tfbot.exchange import BinanceFutures, NotFound, Rejected, Unavailable, UnknownStatus, classify


class FakeResp:
    def __init__(self, status, body, headers=None):
        self.status_code, self._b, self.headers, self.text = status, body, headers or {}, str(body)

    def json(self):
        return self._b


class FakeSession:
    def __init__(self, resp=None, exc=None):
        self.resp, self.exc, self.urls = resp, exc, []

    def request(self, method, url, headers=None, timeout=None):
        self.urls.append((method, url, headers))
        if self.exc:
            raise self.exc
        return self.resp


def test_signature_is_hmac_of_query_and_key_in_header():
    s = FakeSession(FakeResp(200, {"orderId": 1}))
    c = BinanceFutures("https://x", "KEY", "SECRET", session=s)
    c.new_order(symbol="BTCUSDT", side="BUY", type="MARKET", quantity="0.001", newClientOrderId="tfbt-E-1")
    method, url, headers = s.urls[0]
    q = urlsplit(url).query
    body, sig = q.rsplit("&signature=", 1)
    assert hmac.new(b"SECRET", body.encode(), hashlib.sha256).hexdigest() == sig
    assert headers == {"X-MBX-APIKEY": "KEY"} and "SECRET" not in url
    assert dict(parse_qsl(body))["newClientOrderId"] == "tfbt-E-1"


def test_repr_hides_secret():
    assert "SECRET" not in repr(BinanceFutures("https://x", "KEY", "SECRET"))


@pytest.mark.parametrize("status,body,mut,cls", [
    (400, {"code": -2013, "msg": "Order does not exist."}, False, NotFound),
    (400, {"code": -2021, "msg": "Order would immediately trigger."}, True, Rejected),
    (503, {"code": -1007, "msg": "Timeout"}, True, UnknownStatus),
    (503, {"msg": "Unknown error, please check your request or try again later."}, True, UnknownStatus),
    (503, {"msg": "Service Unavailable."}, False, Unavailable),
    (429, {"code": -1003, "msg": "Too many"}, True, Unavailable),
    (418, {"code": -1003, "msg": "banned"}, True, Unavailable),
])
def test_error_classification(status, body, mut, cls):
    assert type(classify(status, body, mut)) is cls


def test_read_timeout_on_order_is_unknown_status():
    c = BinanceFutures("https://x", "K", "S", session=FakeSession(exc=requests.exceptions.ReadTimeout()))
    with pytest.raises(UnknownStatus):
        c.new_order(symbol="BTCUSDT", side="BUY", type="MARKET", quantity="1", newClientOrderId="a")
    with pytest.raises(Unavailable):
        c.account()


def test_connect_timeout_is_unavailable():
    c = BinanceFutures("https://x", "K", "S", session=FakeSession(exc=requests.exceptions.ConnectTimeout()))
    with pytest.raises(Unavailable):
        c.new_order(symbol="BTCUSDT", side="BUY", type="MARKET", quantity="1", newClientOrderId="a")


def test_missing_keys_refused_before_network():
    s = FakeSession(FakeResp(200, {}))
    with pytest.raises(Rejected):
        BinanceFutures("https://x", session=s).account()
    assert not s.urls


def test_log_redaction():
    rec = logging.LogRecord("x", logging.INFO, "", 0, "key=%s", ("supersecretvalue123",), None)
    Redact(["supersecretvalue123"]).filter(rec)
    assert "supersecret" not in rec.getMessage()
