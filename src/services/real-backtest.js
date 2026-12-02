"use strict";

// Honest backtest on real klines: costs included, consecutive out-of-sample folds, buy-and-hold benchmark.
const { simulateStrategyOnKlines } = require("./trader-service");

const MIN_FOLD_BARS = 120;
const MIN_TRADES = 30;

function toKlines(bars) {
  return bars.map((b) => [b[0], String(b[1]), String(b[2]), String(b[3]), String(b[4]), String(b[5])]);
}

function buyAndHoldPct(bars, costPerSide) {
  if (!Array.isArray(bars) || bars.length < 2) return 0;
  const first = Number(bars[0][4]);
  const last = Number(bars[bars.length - 1][4]);
  if (!(first > 0) || !(last > 0)) return 0;
  const keep = (1 - costPerSide) * (1 - costPerSide);
  return round2(((last / first) * keep - 1) * 100);
}

function splitFolds(bars, folds) {
  const k = Math.max(1, Math.floor(Number(folds) || 1));
  const size = Math.floor(bars.length / k);
  if (size < MIN_FOLD_BARS) return [bars];
  const out = [];
  for (let i = 0; i < k; i++) {
    out.push(bars.slice(i * size, i === k - 1 ? bars.length : (i + 1) * size));
  }
  return out;
}

function summarize(sim) {
  const jm = sim.journalMetrics || {};
  return {
    netPnlPct: sim.netPnlPct,
    trades: sim.totalTrades,
    winRatePct: sim.winRatePct,
    profitFactor: sim.profitFactor,
    maxDrawdownPct: sim.maxDrawdownPct,
    payoffRatio: Number.isFinite(jm.payoffRatio) ? jm.payoffRatio : 0,
    expectancyPct: Number.isFinite(jm.expectancyPct) ? jm.expectancyPct : 0,
  };
}

function runRealBacktest(bars, options = {}) {
  if (!Array.isArray(bars) || bars.length < MIN_FOLD_BARS) {
    throw new Error(`not enough bars: ${bars ? bars.length : 0} < ${MIN_FOLD_BARS}`);
  }
  const simulate = options.simulate || simulateStrategyOnKlines;
  const symbol = String(options.symbol || "DOGEUSDT").toUpperCase();
  const strategyMode = options.strategyMode || "auto";
  const initialCapital = Number(options.initialCapital) || 5000;
  const feePct = Number.isFinite(Number(options.feePct)) ? Math.max(0, Number(options.feePct)) : 0.1;
  const slippageBps = Number.isFinite(Number(options.slippageBps)) ? Math.max(0, Number(options.slippageBps)) : 5;
  const costPerSide = feePct / 100 + slippageBps / 10000;
  const base = { symbol, strategyMode, initialCapital, takeProfitPct: options.takeProfitPct, stopLossPct: options.stopLossPct };
  const run = (rows, fee, slip) => simulate(toKlines(rows), "enhanced", { ...base, feePct: fee, slippageBps: slip });

  const full = summarize(run(bars, feePct, slippageBps));
  const costSensitivity = {
    noCosts: summarize(run(bars, 0, 0)).netPnlPct,
    feeOnly: summarize(run(bars, feePct, 0)).netPnlPct,
    feeAndSlippage: full.netPnlPct,
  };

  const folds = splitFolds(bars, options.folds || 4).map((rows, idx) => ({
    fold: idx + 1,
    from: new Date(Number(rows[0][0])).toISOString(),
    to: new Date(Number(rows[rows.length - 1][0])).toISOString(),
    bars: rows.length,
    ...summarize(run(rows, feePct, slippageBps)),
    buyAndHoldPct: buyAndHoldPct(rows, costPerSide),
  }));

  const buyAndHold = buyAndHoldPct(bars, costPerSide);
  const positiveFolds = folds.filter((f) => f.netPnlPct > 0).length;
  const neededFolds = Math.ceil((folds.length * 2) / 3);

  const reasons = [];
  if (full.trades < MIN_TRADES) reasons.push(`Az işlem: ${full.trades} < ${MIN_TRADES}; sonuç istatistik olarak anlamsız.`);
  if (!(full.netPnlPct > 0)) reasons.push(`Masraflar sonrası net getiri negatif: %${full.netPnlPct}.`);
  if (!(full.profitFactor > 1)) reasons.push(`Kâr faktörü 1'in altında: ${full.profitFactor}.`);
  if (positiveFolds < neededFolds) reasons.push(`Dönemlerin yalnızca ${positiveFolds}/${folds.length} tanesi kârlı (gereken ${neededFolds}).`);
  if (!(full.netPnlPct > buyAndHold)) reasons.push(`Al-ve-tut (%${buyAndHold}) stratejiden iyi değil (%${full.netPnlPct}).`);
  if (costSensitivity.noCosts > 0 && full.netPnlPct <= 0) {
    reasons.push(`Masrafsız %${costSensitivity.noCosts} kazanıyor; kazancı komisyon ve kayma yiyor.`);
  } else if (!(costSensitivity.noCosts > 0)) {
    reasons.push(`Masrafsız bile kaybediyor (%${costSensitivity.noCosts}); sinyalde avantaj yok.`);
  }

  return {
    symbol,
    strategyMode,
    bars: bars.length,
    from: new Date(Number(bars[0][0])).toISOString(),
    to: new Date(Number(bars[bars.length - 1][0])).toISOString(),
    feePctPerSide: feePct,
    slippageBpsPerSide: slippageBps,
    full,
    buyAndHoldPct: buyAndHold,
    costSensitivity,
    folds,
    verdict: { passed: reasons.length === 0, reasons },
  };
}

function round2(x) {
  return Number(x.toFixed(2));
}

module.exports = { runRealBacktest, buyAndHoldPct, splitFolds, toKlines, MIN_TRADES, MIN_FOLD_BARS };
