"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const storage = require("../../src/core/storage");
const { createTraderService } = require("../../src/services/trader-service");
const { CoinRiskPlanner } = require("../../src/services/coin-risk-planner");

function service(dir) {
  return createTraderService({
    dataDir: dir,
    storage,
    eventBus: { broadcast() {} },
    speechQueue: null,
    addAutopilotLog() {},
  });
}

describe("trader execution risk guards", () => {
  let tmp;
  let prevKey;
  let prevSecret;
  let prevFetch;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "argus-risk-"));
    prevKey = process.env.BINANCE_API_KEY;
    prevSecret = process.env.BINANCE_API_SECRET;
    prevFetch = global.fetch;
    delete process.env.BINANCE_API_KEY;
    delete process.env.BINANCE_API_SECRET;
  });

  after(() => {
    if (prevKey === undefined) delete process.env.BINANCE_API_KEY;
    else process.env.BINANCE_API_KEY = prevKey;
    if (prevSecret === undefined) delete process.env.BINANCE_API_SECRET;
    else process.env.BINANCE_API_SECRET = prevSecret;
    global.fetch = prevFetch;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("opens a paper position with a stop before liquidation and blocks a second position and a daily halt", async () => {
    const dir = fs.mkdtempSync(path.join(tmp, "paper-"));
    const trader = service(dir);
    assert.equal(trader.isPaperMode(), true);
    const buy = await trader.manualBuy("DOGETRY", 50);
    assert.equal(buy.ok, true);
    const pos = trader.getStatus().positions[0];
    assert.ok(pos.stopPrice > pos.liqPrice);
    assert.equal(pos.leverage, 1);
    const second = await trader.manualBuy("XRPTRY", 50);
    assert.equal(second.ok, false);
    assert.equal(second.code, "max_positions");
    await trader.manualSell("DOGETRY");

    const haltedDir = fs.mkdtempSync(path.join(tmp, "halt-"));
    fs.writeFileSync(path.join(haltedDir, "live-trader-state.json"), JSON.stringify({
      paperCash: { TRY: 5000, USDT: 250 },
      positions: {},
      riskHaltUntil: Date.now() + 60 * 60 * 1000,
      dailyRisk: { day: new Date().toISOString().slice(0, 10), grossLoss: 200, startEquity: 5000 },
    }));
    const halted = service(haltedDir);
    const blocked = await halted.manualBuy("DOGETRY", 50);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, "daily_loss_halt");
  });

  it("places a futures stop before liquidation and flattens if that stop is rejected", async () => {
    const dir = fs.mkdtempSync(path.join(tmp, "fut-"));
    fs.writeFileSync(path.join(dir, "coin-risk-plans.json"), JSON.stringify({
      coins: {
        DOGEUSDT: {
          trade: true,
          market: "futures-um",
          leverage: 3,
          marginFraction: 0.3,
          stopLossPct: 0.8,
          takeProfitPct: 1.6,
          strategyMode: "auto",
          stopBeforeLiquidation: true,
        },
      },
    }));
    process.env.BINANCE_API_KEY = "unit-test-key";
    process.env.BINANCE_API_SECRET = "unit-test-secret";
    const calls = [];
    let failStop = false;
    let futAvail = "1000";
    let exPositions = [];
    let accountDown = false;
    const openAlgos = new Set();
    global.fetch = async (url, opts = {}) => {
      const u = String(url);
      calls.push({ url: u, method: opts.method || "GET" });
      if (u.includes("signature=")) {
        assert.equal(opts.headers && opts.headers["X-MBX-APIKEY"], "unit-test-key");
      }
      const body = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => JSON.stringify(obj) });
      if (u.includes("/fapi/v1/exchangeInfo")) {
        return body({ symbols: [{ symbol: "DOGEUSDT", filters: [
          { filterType: "LOT_SIZE", stepSize: "1", minQty: "1" },
          { filterType: "MARKET_LOT_SIZE", stepSize: "1", minQty: "1" },
          { filterType: "PRICE_FILTER", tickSize: "0.00001" },
        ] }] });
      }
      if (u.includes("/api/v3/exchangeInfo")) {
        return body({ symbols: [{ baseAsset: "DOGE", quoteAsset: "USDT", filters: [
          { filterType: "LOT_SIZE", stepSize: "1", minQty: "1" },
          { filterType: "PRICE_FILTER", tickSize: "0.0001" },
          { filterType: "MIN_NOTIONAL", minNotional: "5" },
        ] }] });
      }
      if (u.includes("/api/v3/klines") || u.includes("/fapi/v1/klines")) {
        const rows = [];
        for (let i = 0; i < 60; i++) rows.push([Date.now() - (60 - i) * 180000, "0.10", "0.101", "0.099", "0.10", "1000"]);
        return body(rows);
      }
      if (u.includes("/api/v3/account")) return body({ balances: [{ asset: "USDT", free: "1000", locked: "0" }] });
      if (u.includes("/fapi/v2/account") && accountDown) return { ok: false, status: 503, json: async () => ({}), text: async () => "" };
      if (u.includes("/fapi/v2/account")) return body({ assets: [], positions: exPositions });
      if (u.includes("/fapi/v2/balance")) return body([{ asset: "USDT", availableBalance: futAvail, balance: futAvail }]);
      if (u.includes("/api/v3/time") || u.includes("/fapi/v1/time")) return body({ serverTime: Date.now() });
      if (u.includes("/fapi/v1/marginType")) return body({ code: 200, msg: "success" });
      if (u.includes("/fapi/v1/leverage")) {
        assert.match(u, /leverage=3/);
        return body({ leverage: 3, symbol: "DOGEUSDT" });
      }
      if (u.includes("/fapi/v1/order") && u.includes("STOP_MARKET")) {
        return { ok: false, status: 400, json: async () => ({ code: -4120, msg: "Order type not supported for this endpoint." }), text: async () => "" };
      }
      if (u.includes("/fapi/v1/algoOrder") && opts.method === "POST") {
        const q = new URL(u).searchParams;
        const stop = Number(q.get("triggerPrice"));
        const liq = CoinRiskPlanner.liquidationPrice(0.1, 3);
        assert.ok(stop > liq, `stop ${stop} should be above liq ${liq}`);
        assert.equal(q.get("algoType"), "CONDITIONAL");
        assert.equal(q.get("type"), "STOP_MARKET");
        assert.equal(q.get("reduceOnly"), "true");
        assert.equal(q.get("workingType"), "MARK_PRICE");
        assert.match(q.get("triggerPrice"), /^\d+\.\d{5}$/);
        if (failStop) return { ok: false, status: 400, json: async () => ({ code: -2021, msg: "stop rejected" }), text: async () => "" };
        openAlgos.add(q.get("clientAlgoId"));
        return body({ algoId: 2, clientAlgoId: q.get("clientAlgoId"), algoStatus: "NEW" });
      }
      if (u.includes("/fapi/v1/algoOrder") && opts.method === "GET") {
        const id = new URL(u).searchParams.get("clientAlgoId");
        if (!openAlgos.has(id)) return { ok: false, status: 400, json: async () => ({ code: -2013, msg: "Order does not exist." }), text: async () => "" };
        return body({ clientAlgoId: id, algoStatus: "NEW" });
      }
      if (u.includes("/fapi/v1/algoOrder") && opts.method === "DELETE") {
        const id = new URL(u).searchParams.get("clientAlgoId");
        if (!openAlgos.delete(id)) return { ok: false, status: 400, json: async () => ({ code: -2011, msg: "Unknown order sent." }), text: async () => "" };
        return body({ clientAlgoId: id, code: "200", msg: "success" });
      }
      if (u.includes("/fapi/v1/order") && u.includes("side=BUY")) {
        return body({ executedQty: "1000", cumQuote: "100", orderId: 1 });
      }
      if (u.includes("/fapi/v1/order") && u.includes("side=SELL") && u.includes("reduceOnly=true")) {
        return body({ executedQty: "1000", cumQuote: "100", orderId: 3 });
      }
      return body({});
    };

    const trader = service(dir);
    assert.equal(trader.isPaperMode(), false);
    failStop = true;
    const flattened = await trader.manualBuy("DOGEUSDT", 100);
    assert.equal(flattened.ok, false);
    assert.equal(flattened.code, "stop_failed");
    assert.equal(trader.getStatus().positions.length, 0);
    const posts = calls.filter((c) => c.method === "POST" && c.url.includes("/fapi/v1/order"));
    assert.equal(posts.some((c) => c.url.includes("STOP_MARKET")), false);
    assert.ok(calls.some((c) => c.method === "POST" && c.url.includes("/fapi/v1/algoOrder")));
    assert.ok(posts.some((c) => c.url.includes("side=SELL") && c.url.includes("type=MARKET")));

    failStop = false;
    calls.length = 0;
    const opened = await trader.manualBuy("DOGEUSDT", 100);
    assert.equal(opened.ok, true, opened.message);
    const pos = trader.getStatus().positions[0];
    assert.equal(pos.leverage, 3);
    assert.equal(pos.market, "futures");
    assert.ok(pos.stopPrice > pos.liqPrice);
    assert.ok(calls.some((c) => c.method === "GET" && c.url.includes("/fapi/v1/algoOrder")), "stop must be verified on the exchange");
    assert.equal(openAlgos.size, 1);
    const entryPosts = calls.filter((c) => c.method === "POST" && c.url.includes("side=BUY")).length;
    const again = await trader.manualBuy("DOGEUSDT", 100);
    assert.equal(again.ok, false);
    const entryPostsAfter = calls.filter((c) => c.method === "POST" && c.url.includes("side=BUY")).length;
    assert.equal(entryPostsAfter, entryPosts);

    // The UI's fast-forward simulation must not run on live state (it used to drop real positions on paper).
    const ff = await trader.runFastForward({ steps: 4, silent: true });
    assert.equal(ff.code, "live_mode");
    assert.equal(trader.getStatus().positions.length, 1);

    const sold = await trader.manualSell("DOGEUSDT");
    assert.equal(sold.ok, true, sold.message);
    assert.equal(openAlgos.size, 0, "closing the position must cancel its exchange stop");

    // A position this process did not open (another copy, or by hand) still blocks a new entry.
    exPositions = [{ symbol: "ADAUSDT", positionAmt: "10", entryPrice: "0.5", leverage: "2" }];
    calls.length = 0;
    const blocked = await trader.manualBuy("DOGEUSDT", 100);
    assert.equal(blocked.ok, false);
    assert.equal(calls.filter((c) => c.method === "POST" && c.url.includes("side=BUY")).length, 0);
    exPositions = [];

    // If the exchange positions cannot be read, entries are refused rather than treated as zero.
    accountDown = true;
    calls.length = 0;
    const unknown = await trader.manualBuy("DOGEUSDT", 100);
    assert.equal(unknown.ok, false);
    assert.equal(calls.filter((c) => c.method === "POST" && c.url.includes("side=BUY")).length, 0);
    accountDown = false;

    // An empty futures wallet must not be topped up by spot USDT (spot belongs to the spot bot).
    futAvail = "0";
    calls.length = 0;
    const noMargin = await trader.manualBuy("DOGEUSDT");
    assert.equal(noMargin.ok, false);
    assert.equal(calls.filter((c) => c.method === "POST" && c.url.includes("side=BUY")).length, 0);
  });

  it("refuses to run a second live trader on the same machine", () => {
    const prevLock = process.env.ARGUS_LIVE_LOCK_FILE;
    process.env.ARGUS_LIVE_LOCK_FILE = path.join(tmp, "live.lock");
    process.env.BINANCE_API_KEY = "unit-test-key";
    process.env.BINANCE_API_SECRET = "unit-test-secret";
    global.fetch = async () => ({ ok: false, status: 503, json: async () => ({}), text: async () => "" });
    const first = service(fs.mkdtempSync(path.join(tmp, "a-")));
    const second = service(fs.mkdtempSync(path.join(tmp, "b-")));
    try {
      assert.equal(first.start(), undefined);
      const refused = second.start();
      assert.equal(refused.code, "live_instance_locked");
      assert.equal(refused.existingPid, process.pid);
      first.stop();
      assert.equal(second.start(), undefined);
    } finally {
      first.stop();
      second.stop();
      if (prevLock === undefined) delete process.env.ARGUS_LIVE_LOCK_FILE;
      else process.env.ARGUS_LIVE_LOCK_FILE = prevLock;
    }
  });

  it("does not sell the whole wallet when the tracked quantity is empty", async () => {
    const dir = fs.mkdtempSync(path.join(tmp, "reduce-"));
    fs.writeFileSync(path.join(dir, "live-trader-state.json"), JSON.stringify({
      quoteAsset: "USDT",
      paperCash: { TRY: 0, USDT: 0 },
      positions: {
        DOGEUSDT: {
          symbol: "DOGEUSDT",
          baseAsset: "DOGE",
          quoteAsset: "USDT",
          entryPrice: 0.1,
          qty: 0,
          spentQuote: 20,
          leverage: 1,
          market: "spot",
          openedAt: "2026-11-01T00:00:00.000Z",
        },
      },
    }));
    process.env.BINANCE_API_KEY = "unit-test-key";
    process.env.BINANCE_API_SECRET = "unit-test-secret";
    const calls = [];
    global.fetch = async (url, opts = {}) => {
      calls.push(String(url) + " " + (opts.method || "GET"));
      const body = (obj) => ({ ok: true, status: 200, json: async () => obj, text: async () => "" });
      if (String(url).includes("exchangeInfo")) {
        return body({ symbols: [{ baseAsset: "DOGE", quoteAsset: "USDT", filters: [
          { filterType: "LOT_SIZE", stepSize: "0.1", minQty: "0.1" },
          { filterType: "MIN_NOTIONAL", minNotional: "5" },
        ] }] });
      }
      if (String(url).includes("/api/v3/account")) {
        return body({ balances: [{ asset: "DOGE", free: "500", locked: "0" }, { asset: "USDT", free: "100", locked: "0" }] });
      }
      if (String(url).includes("/api/v3/time")) return body({ serverTime: Date.now() });
      if (String(url).includes("/api/v3/order")) {
        throw new Error("wallet sell should not be sent");
      }
      return body({});
    };
    const trader = service(dir);
    const sold = await trader.manualSell("DOGEUSDT");
    assert.equal(sold.ok, false);
    assert.equal(sold.code, "reduce_only");
    assert.equal(calls.some((c) => c.includes("/api/v3/order")), false);
  });
});
