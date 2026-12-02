"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { TREND_CONFIG, trendSignals, backtestTrend, paperStep, newPaperState } = require("../../src/services/trend-strategy");
const { alignBars } = require("../../scripts/trend-paper");

const small = { ...TREND_CONFIG, coins: ["BTCUSDT", "ETHUSDT"], fast: 3, slow: 6, regimeDays: 1, intervalHours: 4 };

function series(prices) {
  return prices.map((p, i) => [i * 4 * 3600e3, i ? prices[i - 1] : p, p, p, p]);
}

describe("M9 Trend strategy (paper only)", () => {
  it("goes long only in an uptrend while BTC is above its regime average", () => {
    const up = Array.from({ length: 40 }, (_, i) => 100 + i);
    const down = Array.from({ length: 40 }, (_, i) => 200 - i * 2);
    const sig = trendSignals({ BTCUSDT: series(up), ETHUSDT: series(up) }, small);
    assert.equal(sig.ETHUSDT[39], 1);
    assert.equal(sig.ETHUSDT[2], 0);
    const blocked = trendSignals({ BTCUSDT: series(down), ETHUSDT: series(up) }, small);
    assert.equal(blocked.ETHUSDT[39], 0);
  });

  it("fills on the next bar and pays costs on each switch", () => {
    const up = Array.from({ length: 40 }, (_, i) => 100 + i);
    const r = backtestTrend({ BTCUSDT: series(up), ETHUSDT: series(up) }, { ...small, costPerSide: 0 });
    const costly = backtestTrend({ BTCUSDT: series(up), ETHUSDT: series(up) }, { ...small, costPerSide: 0.01 });
    assert.equal(r.trades, 2);
    assert.ok(r.returnPct > 0);
    assert.ok(costly.returnPct < r.returnPct);
    const flat = backtestTrend({ BTCUSDT: series(new Array(40).fill(100)), ETHUSDT: series(new Array(40).fill(100)) }, small);
    assert.equal(flat.returnPct, 0);
  });

  it("rejects misaligned or short data", () => {
    assert.throws(() => trendSignals({ BTCUSDT: series([1, 2]), ETHUSDT: series([1, 2]) }, small), /not enough/);
    const btc = series(Array.from({ length: 20 }, () => 1));
    assert.throws(() => trendSignals({ BTCUSDT: btc, ETHUSDT: btc.slice(1) }, small), /line up/);
  });

  it("paper step marks to market, charges cost, and logs switches", () => {
    let st = newPaperState(small, "t0", 1000);
    ({ state: st } = paperStep(st, { BTCUSDT: 100, ETHUSDT: 10 }, { BTCUSDT: 1, ETHUSDT: 0 }, small, "t1"));
    assert.equal(st.sleeves.BTCUSDT.held, 1);
    assert.equal(st.trades.length, 1);
    const res = paperStep(st, { BTCUSDT: 110, ETHUSDT: 12 }, { BTCUSDT: 0, ETHUSDT: 0 }, small, "t2");
    assert.equal(res.log[0].side, "SAT");
    const btc = res.state.sleeves.BTCUSDT.equity;
    assert.ok(Math.abs(btc - 500 * (1 - small.costPerSide) ** 2 * 1.1) < 1e-9);
    assert.equal(res.state.sleeves.ETHUSDT.equity, 500);
  });

  it("aligns coins on common closed-bar timestamps", () => {
    const out = alignBars({ BTCUSDT: [[1], [2], [3]], ETHUSDT: [[2], [3], [4]] }, ["BTCUSDT", "ETHUSDT"]);
    assert.deepEqual(out.BTCUSDT.map((b) => b[0]), [2, 3]);
    assert.deepEqual(out.ETHUSDT.map((b) => b[0]), [2, 3]);
  });
});
