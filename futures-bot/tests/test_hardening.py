"""Security hardening tests: DPAPI vault, transport guards, locks, fail-closed loaders, manifest."""
import json
import math
import os
import socket
import sys

import certifi
import pytest
import requests

from tfbot.config import load_dotenv
from tfbot.data import Bar
from tfbot.engine import Engine, StateStore
from tfbot.exchange import MAX_RESPONSE_BYTES, BinanceFutures, Rejected, TLS12HttpAdapter, Unavailable
from tfbot.hardening import (
    InstanceLock,
    append_chained_journal,
    assert_dns_global,
    build_integrity_manifest,
    clear_dns_cache,
    open_bounded_console_log,
    scan_repo_for_secrets,
    validate_exchange_url,
    verify_integrity_manifest,
    verify_journal_chain,
)
from tfbot.orderflow import compute_flow_series, depth_imbalance_from_book
from tfbot.risk import RiskLimits
from tfbot.sim import SimExchange
from tfbot.spot import DAY_MS, SpotBot
from tfbot.strategy import Signal, StrategyParams
from tfbot.vault import is_sealed, seal_env_file, seal_secret, unseal_secret

_win32 = pytest.mark.skipif(sys.platform != "win32", reason="DPAPI manifest signing requires Windows")


@_win32
def test_dpapi_round_trip_and_tamper_fail_closed():
    secret = "DummyTestApiSecretValue_0123456789ABCDEF"
    sealed = seal_secret(secret)
    assert is_sealed(sealed)
    assert secret not in sealed
    assert unseal_secret(sealed) == secret

    # Tamper payload bytes in the middle of the base64 DPAPI blob -> must fail closed
    mid = len(sealed) // 2
    tampered = sealed[:mid] + ("A" if sealed[mid] != "A" else "B") + sealed[mid + 1:]
    with pytest.raises(RuntimeError):
        unseal_secret(tampered)


@_win32
def test_seal_env_file_and_transparent_load_dotenv(tmp_path, monkeypatch):
    env_file = tmp_path / ".env"
    test_key = "FakeTestKey_998877665544332211"
    test_sec = "FakeTestSec_112233445566778899"
    env_file.write_text(
        f"TFB_SYMBOL=BTCUSDT\nBINANCE_LIVE_API_KEY={test_key}\nBINANCE_LIVE_API_SECRET={test_sec}\nBINANCE_TESTNET_API_KEY=\n",
        encoding="utf-8",
    )
    res = seal_env_file(str(env_file))
    assert set(res["sealed_keys"]) == {"BINANCE_LIVE_API_KEY", "BINANCE_LIVE_API_SECRET"}
    assert "BINANCE_TESTNET_API_KEY" in res["empty"]

    raw_disk = env_file.read_text(encoding="utf-8")
    assert test_key not in raw_disk
    assert test_sec not in raw_disk
    assert "dpapi:" in raw_disk

    monkeypatch.delenv("BINANCE_LIVE_API_KEY", raising=False)
    monkeypatch.delenv("BINANCE_LIVE_API_SECRET", raising=False)
    load_dotenv(str(env_file))
    assert os.environ["BINANCE_LIVE_API_KEY"] == test_key
    assert os.environ["BINANCE_LIVE_API_SECRET"] == test_sec


def test_url_allowlist_and_rate_limit_guard():
    for bad in (
        "http://fapi.binance.com",
        "https://user:pass@fapi.binance.com",
        "https://127.0.0.1/fapi/v1/time",
        "https://evil.example.com",
    ):
        with pytest.raises(ValueError):
            validate_exchange_url(bad, check_host=True)

    validate_exchange_url("https://fapi.binance.com", check_host=True)

    # Non-Binance host blocked when using a real requests.Session
    c = BinanceFutures("https://evil.example.com", "K", "S", session=requests.Session())
    with pytest.raises(ValueError):
        c.server_time()

    # Rate-limit guard blocks GET when used_weight >= 4800
    c2 = BinanceFutures("https://fapi.binance.com", "K", "S", session=requests.Session())
    c2.used_weight = 4800
    with pytest.raises(Unavailable, match="rate-limit guard"):
        c2.server_time()


def test_instance_lock_prevents_duplicate_and_releases(tmp_path):
    lock_file = str(tmp_path / "bot.lock")
    lock1 = InstanceLock(lock_file).acquire()
    try:
        with pytest.raises(RuntimeError, match="another instance"):
            InstanceLock(lock_file).acquire()
    finally:
        lock1.release()

    with InstanceLock(lock_file):
        pass


def test_orderflow_nonfinite_and_invalid_values_fail_closed():
    bars = [Bar(i * 3_600_000, 100.0, 101.0, 99.0, 100.5, 10.0, (i + 1) * 3_600_000 - 1) for i in range(4)]
    fmap = {
        bars[0].open_time: (100.0, 60.0),
        bars[1].open_time: (float("nan"), 10.0),
        bars[2].open_time: (-5.0, 1.0),
        bars[3].open_time: (10.0, 15.0),     # taker_buy > volume
    }
    s = compute_flow_series(bars, fmap)
    assert s.bar_delta[0] == pytest.approx(20.0)
    assert s.bar_delta[1] is None
    assert s.bar_delta[2] is None
    assert s.bar_delta[3] is None

    bad_book = {"E": 1_700_000_000_000, "bids": [["nan", "1"]], "asks": [["100.0", "1"]]}
    assert depth_imbalance_from_book(bad_book, 1_700_000_001_000) is None


def test_corrupt_state_files_raise_runtime_error(tmp_path):
    st_store = StateStore(str(tmp_path / "eng"), "paper", "BTCUSDT")
    with open(st_store.path, "w", encoding="utf-8") as fh:
        fh.write("{corrupt-json")
    with pytest.raises(RuntimeError, match="corrupt state file"):
        st_store.load()

    spot_path = str(tmp_path / "spot_live.json")
    with open(spot_path, "w", encoding="utf-8") as fh:
        fh.write("{broken")
    with pytest.raises(RuntimeError, match="corrupt spot state file"):
        SpotBot(object(), spot_path, 100.0)


@_win32
def test_integrity_manifest_detects_tamper(tmp_path):
    pkg = tmp_path / "tfbot"
    pkg.mkdir()
    mod = pkg / "sample.py"
    mod.write_text("x = 1\n", encoding="utf-8")
    man = str(tmp_path / "integrity_manifest.json")

    build_integrity_manifest(str(tmp_path), man)
    ok, issues = verify_integrity_manifest(str(tmp_path), man)
    assert ok and not issues

    mod.write_text("x = 2\n", encoding="utf-8")
    ok2, issues2 = verify_integrity_manifest(str(tmp_path), man)
    assert not ok2 and any("hash mismatch" in i for i in issues2)


def test_assert_dns_global_blocks_private_and_allows_public(monkeypatch):
    clear_dns_cache()

    def fake_private(host, port):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("169.254.169.254", 0))]

    monkeypatch.setattr(socket, "getaddrinfo", fake_private)
    with pytest.raises(ValueError, match="non-global IP"):
        assert_dns_global("fapi.binance.com")

    clear_dns_cache()

    def fake_loopback(host, port):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", 0))]

    monkeypatch.setattr(socket, "getaddrinfo", fake_loopback)
    with pytest.raises(ValueError, match="non-global IP"):
        assert_dns_global("fapi.binance.com")

    clear_dns_cache()

    def fake_public(host, port):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("8.8.8.8", 0))]

    monkeypatch.setattr(socket, "getaddrinfo", fake_public)
    assert_dns_global("fapi.binance.com")


def test_exchange_oversized_response_and_error_scrubbing():
    class BigResp:
        status_code = 200
        headers = {"Content-Length": str(MAX_RESPONSE_BYTES + 1)}
        content = b"{}"
        text = "{}"

        def json(self):
            return {}

    class ErrResp:
        status_code = 400
        headers = {}
        content = b'{"code":-1000,"msg":"bad key MyApiKey_1234567890"}'
        text = content.decode()

        def json(self):
            return {"code": -1000, "msg": "bad key MyApiKey_1234567890 MySecret_9876543210"}

    class Sess:
        def __init__(self, r):
            self.r = r

        def request(self, *a, **kw):
            return self.r

    c_big = BinanceFutures("https://fapi.binance.com", "MyApiKey_1234567890", "MySecret_9876543210", session=Sess(BigResp()))
    with pytest.raises(Unavailable, match="MAX_RESPONSE_BYTES"):
        c_big.server_time()

    c_err = BinanceFutures("https://fapi.binance.com", "MyApiKey_1234567890", "MySecret_9876543210", session=Sess(ErrResp()))
    with pytest.raises(Rejected) as ei:
        c_err.server_time()
    assert "MyApiKey_1234567890" not in str(ei.value)
    assert "MySecret_9876543210" not in str(ei.value)
    assert "***" in str(ei.value)


def test_spot_hardening_rejection_state_bounds_and_staleness(tmp_path):
    class SpotEx:
        def __init__(self, fail_exc=None, srv=None):
            self.fail_exc = fail_exc
            self.srv = srv if srv is not None else 230 * DAY_MS + 1000

        def klines(self, symbol, interval="1d", limit=1000):
            return [[i * DAY_MS, 100 + i, 100 + i, 100 + i, 100 + i, 1, (i + 1) * DAY_MS - 1] for i in range(230)]

        def server_time(self):
            return self.srv

        def price(self, symbol):
            return 330.0

        def filters(self, symbol):
            return {"step": 0.00001, "min_qty": 0.00001, "min_notional": 5.0}

        def balances(self):
            return {"USDT": 1000.0, "BTC": 0.0}

        def market_order(self, *a, **kw):
            raise self.fail_exc

    # 1) Definite Rejected clears pending without halting
    p1 = str(tmp_path / "spot_rej.json")
    b1 = SpotBot(SpotEx(fail_exc=Rejected("insufficient")), p1, 100.0, now=lambda: 230 * DAY_MS + 1000)
    assert b1._order("BUY", quote=50.0) is False
    assert b1.st["pending"] is None
    assert b1.st["halted"] is False

    # 2) Stale bar vs server_time refuses to trade
    p2 = str(tmp_path / "spot_stale.json")
    b2 = SpotBot(SpotEx(srv=300 * DAY_MS), p2, 100.0, now=lambda: 300 * DAY_MS)
    assert b2.step() is None

    # 3) Negative / invalid spot state values raise RuntimeError
    p3 = str(tmp_path / "spot_bad.json")
    with open(p3, "w", encoding="utf-8") as fh:
        json.dump({"cash": -5.0, "btc": 0.0, "target": 0.0, "halted": False, "pending": None}, fh)
    with pytest.raises(RuntimeError, match="out-of-range"):
        SpotBot(SpotEx(), p3, 100.0)


def test_bounded_console_log_and_secret_leak_scan(tmp_path):
    log_p = tmp_path / "console.log"
    log_p.write_text("X" * 200, encoding="utf-8")
    fh = open_bounded_console_log(str(log_p), max_bytes=100)
    fh.write("fresh\n")
    fh.close()
    assert (tmp_path / "console.log.1").exists()
    assert log_p.read_text(encoding="utf-8") == "fresh\n"

    # Sealed dpapi value is safe; raw hardcoded key is flagged
    (tmp_path / "safe.py").write_text("KEY = 'dpapi:AAAA'\n", encoding="utf-8")
    assert scan_repo_for_secrets(str(tmp_path)) == []
    (tmp_path / "leak.py").write_text("BINANCE_LIVE_API_KEY=" + "Z" * 40 + "\n", encoding="utf-8")
    leaks = scan_repo_for_secrets(str(tmp_path))
    assert leaks == ["leak.py:1"]


@_win32
def test_signed_manifest_tamper_detection(tmp_path):
    pkg = tmp_path / "tfbot"
    pkg.mkdir()
    mod = pkg / "mod.py"
    mod.write_text("a = 1\n", encoding="utf-8")
    man = tmp_path / "artifacts" / "integrity_manifest.json"

    doc = build_integrity_manifest(str(tmp_path), str(man), sign=True)
    assert "hmac_sha256" in doc
    ok, issues = verify_integrity_manifest(str(tmp_path), str(man), require_sig=True)
    assert ok and not issues

    # Forging manifest JSON with matching file hash but invalid HMAC must fail
    mod.write_text("a = 2\n", encoding="utf-8")
    import hashlib
    doc["files"]["tfbot/mod.py"] = hashlib.sha256(b"a = 2\n").hexdigest()
    man.write_text(json.dumps(doc), encoding="utf-8")
    ok_bad, issues_bad = verify_integrity_manifest(str(tmp_path), str(man), require_sig=True)
    assert not ok_bad and any("HMAC" in i for i in issues_bad)


def test_hash_chained_journal_verification_and_tamper_detection(tmp_path):
    jpath = str(tmp_path / "test_journal.jsonl")
    # Leading legacy unchained line before chain starts
    with open(jpath, "w", encoding="utf-8") as fh:
        fh.write(json.dumps({"event": "LEGACY"}) + "\n")

    append_chained_journal(jpath, {"event": "FIRST", "n": 1})
    append_chained_journal(jpath, {"event": "SECOND", "n": 2})
    append_chained_journal(jpath, {"event": "THIRD", "n": 3})
    ok, issues = verify_journal_chain(jpath)
    assert ok and not issues

    # Modify a field in SECOND -> _hash mismatch
    lines = open(jpath, encoding="utf-8").read().splitlines()
    tampered = list(lines)
    tampered[2] = tampered[2].replace('"n": 2', '"n": 99')
    open(jpath, "w", encoding="utf-8").write("\n".join(tampered) + "\n")
    ok_t, issues_t = verify_journal_chain(jpath)
    assert not ok_t and any("_hash mismatch" in i for i in issues_t)

    # Delete middle chained line -> broken _prev link
    deleted = [lines[0], lines[1], lines[3]]
    open(jpath, "w", encoding="utf-8").write("\n".join(deleted) + "\n")
    ok_d, issues_d = verify_journal_chain(jpath)
    assert not ok_d and any("broken _prev" in i for i in issues_d)


def test_default_exchange_transport_tls12_and_no_proxy_env():
    c = BinanceFutures("https://fapi.binance.com")
    assert c.s.trust_env is False
    assert c.s.max_redirects == 0
    assert c.s.verify == certifi.where()
    assert isinstance(c.s.adapters["https://"], TLS12HttpAdapter)


def test_fat_finger_circuit_breakers_engine_and_spot(tmp_path):
    info = {"symbol": "BTCUSDT", "status": "TRADING", "contractType": "PERPETUAL", "filters": [
        {"filterType": "PRICE_FILTER", "tickSize": "0.10", "minPrice": "1", "maxPrice": "1000000"},
        {"filterType": "LOT_SIZE", "stepSize": "0.001", "minQty": "0.001", "maxQty": "1000"},
        {"filterType": "MARKET_LOT_SIZE", "stepSize": "0.001", "minQty": "0.001", "maxQty": "120"},
        {"filterType": "MIN_NOTIONAL", "notional": "100"}]}
    ex = SimExchange(info, balance=10_000)
    eng = Engine(ex, "paper", "BTCUSDT", "1h", StrategyParams(10, 2.0, 5),
                 RiskLimits(10_000, 0.01, 20_000, 3, 500),
                 StateStore(str(tmp_path / "eng"), "paper", "BTCUSDT"), 0.00075)
    eng.load_filters()

    # >50% stop_distance or NaN ref_price must block before touching exchange/orders
    eng.enter(Signal("ENTER", 1, 100.0, 60_000.0, "huge stop"), 50_000.0)
    eng.enter(Signal("ENTER", 1, 100.0, 500.0, "nan px"), float("nan"))
    assert ex.orders == {}
    recs = [json.loads(line) for line in open(eng.store.journal_path, encoding="utf-8")]
    assert len(recs) == 2 and all(not r["ok"] and "fat-finger" in r["reason"] for r in recs)

    class SpySpot:
        def __init__(self):
            self.called = False

        def market_order(self, *a, **kw):
            self.called = True
            return {}

    spy = SpySpot()
    sb = SpotBot(spy, str(tmp_path / "spot.json"), budget=100.0)
    assert sb._order("BUY", quote=500.0) is False
    assert sb._order("SELL", qty=-1.0) is False
    assert spy.called is False


def test_multi_symbol_ownership_isolation_and_unique_cids(tmp_path):
    info = {"symbol": "ETHUSDT", "status": "TRADING", "contractType": "PERPETUAL", "filters": [
        {"filterType": "PRICE_FILTER", "tickSize": "0.01", "minPrice": "1", "maxPrice": "100000"},
        {"filterType": "LOT_SIZE", "stepSize": "0.001", "minQty": "0.001", "maxQty": "1000"},
        {"filterType": "MARKET_LOT_SIZE", "stepSize": "0.001", "minQty": "0.001", "maxQty": "120"},
        {"filterType": "MIN_NOTIONAL", "notional": "20"}]}
    ex = SimExchange(info, balance=100.0)
    lim = RiskLimits(75.0, 0.025, 225.0, 3.0, 7.5)
    eng_eth = Engine(ex, "live", "ETHUSDT", "4h", StrategyParams(24, 2.0, 14), lim,
                     StateStore(str(tmp_path / "live"), "live", "ETHUSDT"), 0.00075,
                     allowed_external_symbols={"ETHUSDT", "SOLUSDT"})
    eng_sol = Engine(ex, "live", "SOLUSDT", "4h", StrategyParams(24, 2.0, 14), lim,
                     StateStore(str(tmp_path / "live"), "live", "SOLUSDT"), 0.00075,
                     allowed_external_symbols={"ETHUSDT", "SOLUSDT"})

    # Sibling session prefixes keep clientOrderIds disjoint even within same second
    assert eng_eth.new_cid("E") != eng_sol.new_cid("E")
    assert eng_eth.new_cid("E").startswith("tfbl-E-eth")
    assert eng_sol.new_cid("E").startswith("tfbl-E-sol")

    # SOLUSDT activity is ignored by ETHUSDT engine, while unexpected BTCUSDT is flagged
    sol_pos = [{"symbol": "SOLUSDT", "positionAmt": "0.39"}]
    sol_ord = [{"symbol": "SOLUSDT", "clientOrderId": "tfbl-E-sol123-1"}]
    sol_alg = [{"symbol": "SOLUSDT", "clientAlgoId": "tfbl-S-sol123-2"}]
    assert eng_eth.ownership_problems(sol_pos, sol_ord, sol_alg) == []

    btc_pos = [{"symbol": "BTCUSDT", "positionAmt": "0.01"}]
    probs = eng_eth.ownership_problems(sol_pos + btc_pos, sol_ord, sol_alg)
    assert len(probs) == 1 and "BTCUSDT" in probs[0]
