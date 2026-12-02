"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const zlib = require("zlib");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { CoinRiskPlanner } = require("../../src/services/coin-risk-planner");
const { USDT_PAIRS, TRY_PAIRS } = require("../../src/services/trader-service");
const shippedPlans = require("../../src/services/coin-risk-plans.json");

function zipOf(name, text) {
  const data = Buffer.from(text);
  const compressed = zlib.deflateRawSync(data);
  const nameBuf = Buffer.from(name);
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(8, 8);
  header.writeUInt32LE(compressed.length, 18);
  header.writeUInt32LE(data.length, 22);
  header.writeUInt16LE(nameBuf.length, 26);
  return Buffer.concat([header, nameBuf, compressed]);
}

function flatBars(n, price, startTs) {
  const bars = [];
  for (let i = 0; i < n; i++) {
    bars.push([startTs + i * 180000, price, price * 1.001, price * 0.999, price, 1000]);
  }
  return bars;
}

describe("CoinRiskPlanner risk limits", () => {
  it("keeps the stop before liquidation and rejects leverage that cannot fit one", () => {
    const safe = CoinRiskPlanner.planProtectiveStop(100, 5, 0.85);
    assert.equal(safe.ok, true);
    assert.ok(safe.stopPrice > safe.liqPrice);
    assert.ok(safe.stopPct <= CoinRiskPlanner.maxStopPct(5));
    const liqDist = CoinRiskPlanner.liquidationDistancePct(5);
    assert.ok(safe.liquidationDistancePct > safe.stopPct);
    assert.ok(Math.abs(liqDist - (1 / 5 - 0.01) * 100) < 1e-9);

    const tooHigh = CoinRiskPlanner.planProtectiveStop(100, 80, 0.85);
    assert.equal(tooHigh.ok, false);
    assert.equal(CoinRiskPlanner.maxStopPct(80), 0);
  });

  it("blocks entries that would breach the daily loss kill switch or the per-trade cap", () => {
    const now = Date.parse("2026-11-26T12:00:00.000Z");
    const state = { riskHaltUntil: 0 };
    const first = CoinRiskPlanner.noteRealizedLoss(state, -100, 5000, now);
    assert.equal(first.halted, false);
    const second = CoinRiskPlanner.noteRealizedLoss(state, -60, 5000, now);
    assert.equal(second.halted, true);
    assert.ok(CoinRiskPlanner.haltActive(state, now));
    assert.equal(CoinRiskPlanner.haltActive(state, second.haltUntil + 1), false);

    const halted = CoinRiskPlanner.assessEntry({
      price: 10,
      leverage: 1,
      marginFraction: 0.5,
      stopPct: 0.85,
      equity: 5000,
      openPositions: 0,
      nowMs: now,
      riskHaltUntil: state.riskHaltUntil,
      dayGrossLoss: state.dailyRisk.grossLoss,
      dayStartEquity: 5000,
    });
    assert.equal(halted.ok, false);
    assert.equal(halted.code, "daily_loss_halt");

    const oversized = CoinRiskPlanner.assessEntry({
      price: 10,
      leverage: 10,
      marginFraction: 0.7,
      stopPct: 2.5,
      equity: 5000,
      openPositions: 0,
      nowMs: now,
      dayStartEquity: 5000,
    });
    assert.equal(oversized.ok, false);
    assert.equal(oversized.code, "max_loss_per_trade");

    const ok = CoinRiskPlanner.assessEntry({
      price: 10,
      leverage: 2,
      marginFraction: 0.5,
      stopPct: 0.85,
      equity: 5000,
      openPositions: 0,
      nowMs: Date.parse("2026-11-27T00:00:01.000Z"),
      dayStartEquity: 5000,
    });
    assert.equal(ok.ok, true);
    assert.ok(ok.stopPrice > ok.liqPrice);
  });

  it("sells only the tracked quantity and builds a safe client order id", () => {
    assert.deepEqual(CoinRiskPlanner.reduceOnlyQuantity(1.25, 100), { action: "sell", quantity: 1.25 });
    assert.deepEqual(CoinRiskPlanner.reduceOnlyQuantity(1.25, 0.4), { action: "sell", quantity: 0.4 });
    assert.equal(CoinRiskPlanner.reduceOnlyQuantity(0, 50).action, "drop");
    assert.equal(CoinRiskPlanner.reduceOnlyQuantity(1.25, 0).action, "hold");
    const id = CoinRiskPlanner.clientOrderId("DOGEUSDT", "STOP", "pos-1");
    assert.match(id, /^[A-Za-z0-9_-]{1,36}$/);
  });

  it("replays a take-profit, a stop, and a gap through liquidation with fees", () => {
    const start = Date.UTC(2026, 0, 1);
    const bars = flatBars(57, 100, start);
    bars[56] = [start + 56 * 180000, 100, 103, 99.5, 102, 1000];
    const signals = new Uint8Array(57);
    signals[55] = 1;
    const tp = CoinRiskPlanner.replay(bars, signals, {
      leverage: 2,
      stopPct: 1,
      tpPct: 2,
      marginFraction: 0.5,
      initialEquity: 1000,
    });
    assert.equal(tp.ok, true);
    assert.equal(tp.trades, 1);
    assert.equal(tp.liquidations, 0);
    assert.equal(tp.netPnl, 18);
    assert.equal(tp.wins, 1);

    bars[56] = [start + 56 * 180000, 100, 100.2, 98, 99, 1000];
    const sl = CoinRiskPlanner.replay(bars, signals, {
      leverage: 2,
      stopPct: 1,
      tpPct: 2,
      marginFraction: 0.5,
      initialEquity: 1000,
    });
    assert.equal(sl.trades, 1);
    assert.equal(sl.liquidations, 0);
    assert.equal(sl.netPnl, -12);

    bars[56] = [start + 56 * 180000, 100, 100.2, 90, 95, 1000];
    const liq = CoinRiskPlanner.replay(bars, signals, {
      leverage: 10,
      stopPct: 0.45,
      tpPct: 2,
      marginFraction: 0.2,
      initialEquity: 1000,
    });
    assert.equal(liq.ok, true);
    assert.equal(liq.liquidations, 1);
    assert.equal(liq.netPnl, -202);
  });

  it("selects higher leverage only when the stop stays before liquidation and both samples make money", () => {
    const n = 400;
    const start = Date.UTC(2026, 0, 1);
    const bars = [];
    let px = 100;
    for (let i = 0; i < n; i++) {
      const rally = i >= 56 && (i - 56) % 20 === 0;
      const open = px;
      const close = rally ? Number((px * 1.025).toFixed(6)) : px;
      const high = rally ? px * 1.03 : px * 1.001;
      const low = px * 0.999;
      bars.push([start + i * 180000, open, high, low, close, 1000]);
      px = close;
    }
    const signals = new Uint8Array(n);
    for (let i = 55; i < n; i += 20) signals[i] = 1;
    const chosen = CoinRiskPlanner.choose(bars, { auto: signals }, {
      minIsTrades: 4,
      minOosTrades: 2,
      grid: {
        leverages: [1, 2, 5, 8, 10],
        stopLossPcts: [0.45, 0.85],
        takeProfitPcts: [1.35, 3],
        marginFractions: [0.35, 0.5],
        modes: ["auto"],
      },
    });
    assert.equal(chosen.trade, true);
    assert.equal(chosen.candidate.leverage, 8);
    assert.equal(chosen.candidate.marginFraction, 0.5);
    assert.equal(chosen.candidate.stopLossPct, 0.45);
    assert.equal(chosen.candidate.takeProfitPct, 3);
    assert.equal(chosen.outOfSample.liquidations, 0);
    assert.ok(chosen.outOfSample.netPnlPct > 0);
    const stop = CoinRiskPlanner.planProtectiveStop(100, chosen.candidate.leverage, chosen.candidate.stopLossPct);
    assert.equal(stop.ok, true);
    assert.ok(chosen.candidate.worstCaseLossPct === undefined || CoinRiskPlanner.worstCaseLossPct(0.5, 8, 0.45) <= 3);

    const crash = bars.map((bar, i) => {
      if (i < 56 || (i - 56) % 20 !== 0) return [bar[0], 100, 100.1, 99.9, 100, 1000];
      return [bar[0], 100, 100.1, 94, 95, 1000];
    });
    const lost = CoinRiskPlanner.choose(crash, { auto: signals }, {
      minIsTrades: 4,
      minOosTrades: 2,
      grid: {
        leverages: [1, 5],
        stopLossPcts: [0.85],
        takeProfitPcts: [1.35],
        marginFractions: [0.5],
        modes: ["auto"],
      },
    });
    assert.equal(lost.trade, false);
  });

  it("ships automatic buys off because every coin lost on real klines, keeping the 1x 0.85/1.35 exit", () => {
    const symbols = USDT_PAIRS.concat(TRY_PAIRS);
    assert.equal(symbols.length, 10);
    for (const symbol of symbols) {
      const coin = shippedPlans.coins[symbol];
      assert.ok(coin, symbol);
      assert.equal(coin.trade, false);
      assert.equal(coin.reason, "real_klines_net_loss");
      assert.ok(coin.fixedReplay.netPnlPct <= 0);
      assert.equal(coin.strategyMode, "auto");
      assert.equal(coin.leverage, 1);
      assert.equal(coin.marginFraction, 0.5);
      assert.equal(coin.stopLossPct, 0.85);
      assert.equal(coin.takeProfitPct, 1.35);
      assert.equal(coin.exitMode, "fixed");
      const stop = CoinRiskPlanner.planProtectiveStop(100, coin.leverage, coin.stopLossPct);
      assert.equal(stop.ok, true);
      assert.ok(stop.stopPrice > stop.liqPrice);
      assert.ok(coin.fixedReplay.netPnlPct > coin.baseline.auto.netPnlPct);
      assert.ok(coin.baseline.agresif.netPnlPct < coin.baseline.auto.netPnlPct);
    }
  });

  it("does not enable automatic buys for a coin that does not make money on real klines", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-"));
    CoinRiskPlanner.writeCache(dir, "DOGETRY", "spot", flatBars(400, 5, 1000));
    const plan = await CoinRiskPlanner.prepareSymbol("DOGETRY", {
      market: "spot",
      cacheDir: dir,
      mcPaths: 0,
      signalFn: () => true,
      grid: { leverages: [1], stopLossPcts: [0.85], takeProfitPcts: [1.35], marginFractions: [0.5], modes: ["auto"] },
    });
    assert.equal(plan.trade, false);
    assert.equal(plan.reason, "real_klines_net_loss");
  });

  it("reads public klines and zip files without credentials", async () => {
    const csv = "open_time,open,high,low,close,volume\n1000,1,2,0.5,1.5,9\n";
    const unzipped = CoinRiskPlanner.unzipFirst(zipOf("DOGEUSDT-3m.csv", csv));
    const parsed = CoinRiskPlanner.parseKlineCsv(unzipped);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0][4], 1.5);

    const urls = [];
    const bars = await CoinRiskPlanner.fetchSpotKlines("DOGEUSDT", {
      bars: 5,
      fetchImpl: async (url, opts) => {
        urls.push(String(url));
        assert.equal(opts, undefined);
        assert.match(String(url), /^https:\/\/data-api\.binance\.vision\/api\/v3\/klines\?/);
        assert.doesNotMatch(String(url), /signature|apiKey|X-MBX/i);
        return {
          ok: true,
          status: 200,
          json: async () => [[1, "10", "11", "9", "10.5", "5"], [2, "10.5", "11", "10", "10.2", "6"]],
          text: async () => "",
        };
      },
    });
    assert.equal(bars.length, 2);
    assert.equal(urls.length, 1);
  });
});
