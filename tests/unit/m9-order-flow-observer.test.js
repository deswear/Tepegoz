"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createOrderFlowObserver, summarizeAggTrades, bookImbalance } = require("../../src/services/order-flow-observer");

describe("order-flow observer (observation only)", () => {
  it("splits taker buy and sell volume using the maker flag", () => {
    const s = summarizeAggTrades([
      { p: "100", q: "3", T: 1000, m: false },
      { p: "100", q: "1", T: 1001, m: true },
      { p: "101", q: "2", T: 1002, m: true },
    ]);
    assert.equal(s.takerBuyQty, 3);
    assert.equal(s.takerSellQty, 3);
    assert.equal(s.deltaQty, 0);
    assert.equal(s.deltaPct, 0);
    assert.equal(s.takerSellQuote, 302);
    assert.equal(s.cvdRangeQty, 3);
    assert.equal(s.firstTradeTime, 1000);
    assert.equal(s.lastTradeTime, 1002);
  });

  it("measures book imbalance only inside the price band", () => {
    const b = bookImbalance({ E: 5, bids: [["99.9", "6"], ["90", "1000"]], asks: [["100.1", "2"], ["110", "1000"]] }, 0.5);
    assert.equal(b.bidQty, 6);
    assert.equal(b.askQty, 2);
    assert.equal(b.imbalancePct, 50);
    assert.equal(b.eventTime, 5);
    assert.equal(bookImbalance({ bids: [], asks: [] }), null);
  });

  it("uses only public market endpoints, keeps receive time, and records to disk", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-of-"));
    const urls = [];
    const fetchImpl = async (url, opts = {}) => {
      urls.push(String(url));
      assert.equal(opts.method, undefined);
      assert.equal(opts.headers, undefined);
      const body = String(url).includes("aggTrades")
        ? [{ p: "100", q: "2", T: 10, m: false }]
        : { E: 11, bids: [["99.99", "1"]], asks: [["100.01", "1"]] };
      return { ok: true, status: 200, json: async () => body };
    };
    const obs = createOrderFlowObserver({ dataDir: dir, fetchImpl, now: () => Date.UTC(2026, 11, 2) });
    const r = await obs.observeAndRecord("btcusdt");
    assert.equal(r.ok, true);
    assert.equal(r.observationOnly, true);
    assert.equal(r.flow.lastTradeTime, 10);
    assert.equal(r.receivedAt, Date.UTC(2026, 11, 2));
    assert.ok(urls.every((u) => u.startsWith("https://fapi.binance.com/fapi/v1/") && !u.includes("signature")));
    assert.ok(urls.every((u) => /\/(aggTrades|depth)\?/.test(u)));
    const file = path.join(dir, "order-flow", "BTCUSDT-2026-12-02.jsonl");
    assert.equal(fs.readFileSync(file, "utf8").trim().split("\n").length, 1);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("rejects symbols that could alter the request URL", async () => {
    let called = false;
    const obs = createOrderFlowObserver({ fetchImpl: async () => { called = true; } });
    const r = await obs.observe("BTCUSDT&limit=1");
    assert.equal(r.ok, false);
    assert.equal(called, false);
  });
});
