"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const { runRealBacktest, buyAndHoldPct, splitFolds, toKlines } = require("../../src/services/real-backtest");
const { simulateStrategyOnKlines, buildSidewaysKlines } = require("../../src/services/trader-service");

function rampBars(n, start, step) {
  const bars = [];
  for (let i = 0; i < n; i++) {
    const p = start + i * step;
    bars.push([1000 + i * 180000, p, p * 1.001, p * 0.999, p, 1000]);
  }
  return bars;
}

function fakeSim(netByCall) {
  const calls = [];
  const simulate = (klines, mode, opts) => {
    calls.push({ bars: klines.length, opts });
    const net = netByCall(opts, calls.length);
    return {
      netPnlPct: net,
      totalTrades: 50,
      winRatePct: 60,
      profitFactor: net > 0 ? 1.5 : 0.5,
      maxDrawdownPct: 5,
      journalMetrics: { payoffRatio: 1, expectancyPct: 0.1 },
    };
  };
  return { simulate, calls };
}

describe("M8 Real-kline backtest", () => {
  it("adds slippage on top of the fee in the simulator", () => {
    const klines = buildSidewaysKlines("DOGETRY", 160);
    const base = simulateStrategyOnKlines(klines, "enhanced", { feePct: 0.1 });
    const same = simulateStrategyOnKlines(klines, "enhanced", { feePct: 0.1, slippageBps: 0 });
    const slipped = simulateStrategyOnKlines(klines, "enhanced", { feePct: 0.1, slippageBps: 20 });
    assert.equal(same.finalCapital, base.finalCapital);
    assert.ok(base.totalTrades > 0);
    assert.ok(slipped.finalCapital < base.finalCapital);
  });

  it("charges costs on both sides of buy-and-hold", () => {
    const bars = rampBars(10, 100, 10 / 9);
    assert.equal(buyAndHoldPct(bars, 0), 10);
    assert.ok(buyAndHoldPct(bars, 0.001) < 10);
    assert.equal(buyAndHoldPct([], 0), 0);
  });

  it("splits into consecutive folds and keeps short data whole", () => {
    const folds = splitFolds(rampBars(1000, 1, 0.001), 4);
    assert.equal(folds.length, 4);
    assert.equal(folds.reduce((n, f) => n + f.length, 0), 1000);
    assert.ok(folds[0][folds[0].length - 1][0] < folds[1][0][0]);
    assert.equal(splitFolds(rampBars(300, 1, 0.001), 4).length, 1);
  });

  it("passes the simulator string klines with fee and slippage", () => {
    const { simulate, calls } = fakeSim(() => 5);
    runRealBacktest(rampBars(800, 1, 0.0001), { simulate, feePct: 0.04, slippageBps: 3, folds: 4 });
    const first = calls[0];
    assert.equal(first.opts.feePct, 0.04);
    assert.equal(first.opts.slippageBps, 3);
    assert.deepEqual(toKlines([[1, 2, 3, 4, 5, 6]]), [[1, "2", "3", "4", "5", "6"]]);
    assert.ok(calls.some((c) => c.opts.feePct === 0 && c.opts.slippageBps === 0));
    assert.equal(calls.length, 3 + 4);
  });

  it("fails when costs turn a gross edge into a loss", () => {
    const { simulate } = fakeSim((opts) => (opts.feePct === 0 ? 8 : -12));
    const r = runRealBacktest(rampBars(800, 1, 0), { simulate, folds: 4 });
    assert.equal(r.verdict.passed, false);
    assert.equal(r.costSensitivity.noCosts, 8);
    assert.ok(r.verdict.reasons.some((x) => x.includes("komisyon ve kayma")));
  });

  it("fails when it does not beat buy-and-hold even if profitable", () => {
    const { simulate } = fakeSim(() => 3);
    const r = runRealBacktest(rampBars(800, 100, 0.1), { simulate, folds: 4 });
    assert.ok(r.buyAndHoldPct > 3);
    assert.equal(r.verdict.passed, false);
    assert.ok(r.verdict.reasons.some((x) => x.includes("Al-ve-tut")));
  });

  it("passes only when every check holds", () => {
    const { simulate } = fakeSim(() => 4);
    const r = runRealBacktest(rampBars(800, 100, -0.01), { simulate, folds: 4 });
    assert.equal(r.verdict.passed, true, r.verdict.reasons.join(" | "));
    assert.equal(r.folds.length, 4);
  });

  it("rejects too little data", () => {
    assert.throws(() => runRealBacktest(rampBars(50, 1, 0)), /not enough bars/);
  });
});
