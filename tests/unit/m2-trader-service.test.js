"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const storage = require("../../src/core/storage");
const {
  createTraderService,
  calcRsi,
  calcEma,
  calcBollingerBands,
  calcAtr,
  calcKeltnerChannels,
  calcAdx,
  calcStochRsi,
  calcGridLevels,
  calcVwapAndPivots,
  calcMacd,
  calcOrderFlowMetrics,
  calcMultiTimeframeAlignment,
  detectRsiDivergence,
  calcKellySizing,
  updatePositionRatchet,
  evaluateSmartPositionExit,
  computeTradeJournalMetrics,
  detectMarketRegime,
  buildSampleKlines,
  buildSidewaysKlines,
  buildMultiRegimeKlines,
  rankCoinOpportunities,
  runPortfolioBacktest,
  runBacktest,
  optimizeSymbolParameters,
  runStrategyTournament,
  runWalkForwardValidation,
  runMonteCarloStressTest,
  evaluateSymbolSnapshot,
} = require("../../src/services/trader-service");
const { createAgentOps, BLOCKED_RE } = require("../../src/services/agent-ops");
const { createApp } = require("../../server");

function httpReq(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload =
      body === null
        ? null
        : typeof body === "string"
        ? body
        : JSON.stringify(body);
    const reqHeaders = { ...headers };
    if (payload !== null && !reqHeaders["Content-Type"]) {
      reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        agent: false,
        headers: reqHeaders,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

describe("M10: Trader service (paper/sample, sideways regime & backtest), /api/trader & agent-ops", () => {
  let tmpDir;
  let prevKey;
  let prevSecret;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m10-trader-"));
    prevKey = process.env.BINANCE_API_KEY;
    prevSecret = process.env.BINANCE_API_SECRET;
    delete process.env.BINANCE_API_KEY;
    delete process.env.BINANCE_API_SECRET;
  });

  after(() => {
    if (prevKey === undefined) delete process.env.BINANCE_API_KEY;
    else process.env.BINANCE_API_KEY = prevKey;
    if (prevSecret === undefined) delete process.env.BINANCE_API_SECRET;
    else process.env.BINANCE_API_SECRET = prevSecret;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it("calcRsi/calcEma and new technical indicators (BB, ATR, Keltner, ADX, StochRSI, Grid) compute accurately", () => {
    const rows = buildSidewaysKlines("DOGETRY", 60);
    assert.equal(rows.length, 60);
    const closes = rows.map((r) => Number(r[4]));

    const rsi = calcRsi(closes, 14);
    const ema = calcEma(closes, 9);
    assert.ok(rsi >= 0 && rsi <= 100);
    assert.ok(Number.isFinite(ema) && ema > 0);

    const bb = calcBollingerBands(closes, 20, 2);
    assert.ok(bb.upper > bb.middle && bb.middle > bb.lower);
    assert.ok(bb.bandwidthPct > 0);
    assert.ok(Number.isFinite(bb.percentB));

    const atrObj = calcAtr(rows, 14);
    assert.ok(atrObj.atr > 0 && atrObj.atrPct > 0);

    const kc = calcKeltnerChannels(rows, 20, 1.5);
    assert.ok(kc.upper > kc.middle && kc.middle > kc.lower);

    const adxObj = calcAdx(rows, 14);
    assert.ok(adxObj.adx >= 0 && adxObj.adx <= 100);
    assert.ok(adxObj.plusDi >= 0 && adxObj.minusDi >= 0);

    const stoch = calcStochRsi(closes, 14, 14);
    assert.ok(stoch.k >= 0 && stoch.k <= 100);
    assert.ok(stoch.d >= 0 && stoch.d <= 100);

    const grid = calcGridLevels(bb, atrObj.atr, 5);
    assert.equal(grid.levels.length, 5);
    assert.ok(grid.rangeHigh > grid.mid && grid.mid > grid.rangeLow);
    assert.ok(grid.buyZoneMax > grid.rangeLow && grid.sellZoneMin < grid.rangeHigh);
  });

  it("detectMarketRegime classifies sideways range-bound vs strong uptrend vs downtrend vs squeeze", () => {
    const sidewaysRows = buildSidewaysKlines("DOGETRY", 80);
    const regSide = detectMarketRegime(sidewaysRows);
    assert.equal(regSide.isSideways, true);
    assert.ok(regSide.regime === "YATAY_RANGE" || regSide.regime === "SIKISMA_SQUEEZE");
    assert.ok(regSide.recommendedStrategy === "range_scalp" || regSide.recommendedStrategy === "grid");

    // Strong Uptrend synthetic rows
    const upRows = [];
    for (let i = 0; i < 60; i++) {
      const open = 10 + i * 0.25;
      const close = open + 0.22;
      upRows.push([Date.now() + i * 60000, String(open), String(close + 0.05), String(open - 0.02), String(close), "1500"]);
    }
    const regUp = detectMarketRegime(upRows);
    assert.equal(regUp.regime, "TREND_YUKARI");
    assert.equal(regUp.isSideways, false);
    assert.equal(regUp.recommendedStrategy, "trend");

    // Strong Downtrend synthetic rows
    const downRows = [];
    for (let i = 0; i < 60; i++) {
      const open = 30 - i * 0.25;
      const close = open - 0.22;
      downRows.push([Date.now() + i * 60000, String(open), String(open + 0.02), String(close - 0.05), String(close), "1500"]);
    }
    const regDown = detectMarketRegime(downRows);
    assert.equal(regDown.regime, "TREND_ASAGI");
    assert.equal(regDown.isSideways, false);
    assert.equal(regDown.recommendedStrategy, "defensive");

    // Tight Squeeze synthetic rows (extremely small oscillation inside wide high-low ATR Keltner channel)
    const sqRows = [];
    for (let i = 0; i < 50; i++) {
      const c = 10 + (i % 2 === 0 ? 0.005 : -0.005);
      sqRows.push([Date.now() + i * 60000, "10.000", "10.120", "9.880", String(c), "1000"]);
    }
    const regSq = detectMarketRegime(sqRows);
    assert.equal(regSq.isSqueeze, true);
    assert.equal(regSq.regime, "SIKISMA_SQUEEZE");
    assert.equal(regSq.isSideways, true);
  });

  it("runBacktest proves enhanced sideways and agresif compound modes outperform baseline in net PnL and win rate after fees", () => {
    const klines = buildSidewaysKlines("DOGETRY", 140);
    const bt = runBacktest(klines, { symbol: "DOGETRY", strategyMode: "auto", initialCapital: 5000 });

    assert.equal(bt.symbol, "DOGETRY");
    assert.equal(bt.candlesCount, 140);
    assert.ok(bt.totalTrades >= 3, `Expected >= 3 trades in sideways market, got ${bt.totalTrades}`);
    assert.ok(bt.netPnl > 0, `Expected positive netPnl after fees, got ${bt.netPnl}`);
    assert.ok(
      bt.netPnl > bt.baselineComparison.netPnl,
      `Expected enhanced netPnl (${bt.netPnl}) > baseline (${bt.baselineComparison.netPnl})`
    );
    assert.ok(
      bt.winRatePct > bt.baselineComparison.winRatePct,
      `Expected enhanced winRatePct (${bt.winRatePct}%) > baseline (${bt.baselineComparison.winRatePct}%)`
    );
    assert.ok(bt.baselineComparison.outperformancePnl > 0);

    // Agresif Turbo Kar (Compound Scalp) mode verification on 120 bars
    const btAgresif = runBacktest({ symbol: "DOGETRY", bars: 120, initialCash: 5000, feePct: 0.1, mode: "agresif" });
    assert.equal(btAgresif.strategyMode, "agresif");
    assert.ok(btAgresif.netPnl >= 350, `Expected agresif netPnl >= 350 TRY on 120 bars, got ${btAgresif.netPnl}`);
    assert.ok(btAgresif.winRatePct >= 85, `Expected agresif winRatePct >= 85%, got ${btAgresif.winRatePct}`);
    assert.ok(btAgresif.netPnl > btAgresif.agresifComparison.standardAutoNetPnl);
  });

  it("rankCoinOpportunities scores watched coins (0-100) and runPortfolioBacktest compounds multi-coin rotation profit above single-coin backtest", () => {
    const ranked = rankCoinOpportunities(["DOGETRY", "XRPTRY", "TRXTRY", "ADATRY", "SOLTRY"], {
      strategyMode: "agresif",
    });
    assert.equal(ranked.ok, true);
    assert.equal(ranked.scannedCount, 5);
    assert.ok(ranked.topOpportunity);
    for (let i = 0; i < ranked.opportunities.length; i++) {
      const opp = ranked.opportunities[i];
      assert.equal(opp.rank, i + 1);
      assert.ok(opp.opportunityScore >= 0 && opp.opportunityScore <= 100);
      if (i > 0) {
        assert.ok(ranked.opportunities[i - 1].opportunityScore >= opp.opportunityScore);
      }
    }

    const pBt = runPortfolioBacktest({
      symbols: ["DOGETRY", "XRPTRY", "TRXTRY", "ADATRY"],
      bars: 120,
      initialCapital: 5000,
      strategyMode: "agresif",
    });
    assert.equal(pBt.ok, true);
    assert.equal(pBt.candlesCount, 120);
    assert.ok(pBt.totalTrades >= 10, `Expected >= 10 multi-coin trades, got ${pBt.totalTrades}`);
    assert.ok(pBt.netPnl >= 800, `Expected portfolio rotation netPnl >= 800 TRY, got ${pBt.netPnl}`);
    assert.ok(pBt.winRatePct >= 85);
    assert.ok(
      pBt.netPnl > pBt.singleCoinComparison.netPnl,
      `Expected portfolio rotation netPnl (${pBt.netPnl}) > single coin (${pBt.singleCoinComparison.netPnl})`
    );
    assert.ok(pBt.singleCoinComparison.portfolioExtraPnl > 0);
  });

  it("optimizeSymbolParameters grid-searches micro-parameters and runStrategyTournament pits all strategy modes against each other", () => {
    const opt = optimizeSymbolParameters({
      symbol: "DOGETRY",
      bars: 120,
      initialCapital: 5000,
      strategyMode: "agresif",
    });
    assert.equal(opt.ok, true);
    assert.equal(opt.symbol, "DOGETRY");
    assert.equal(opt.testedCombinations, 27);
    assert.ok(opt.bestParams);
    assert.ok(opt.bestResult.netPnl >= opt.defaultComparison.defaultNetPnl);
    assert.ok(opt.topCandidates.length === 5);

    const tour = runStrategyTournament({
      symbol: "DOGETRY",
      bars: 120,
      initialCapital: 5000,
    });
    assert.equal(tour.ok, true);
    assert.equal(tour.leaderboard.length, 7);
    assert.equal(tour.leaderboard[0].rank, 1);
    assert.ok(tour.winnerNetPnl > 0);
    assert.ok(tour.bestSingleNetPnl > 0);
    assert.ok(tour.recommendedConfig);
    assert.ok(tour.recommendedConfig.strategyMode);
    assert.ok(tour.leaderboard[0].netPnl >= tour.leaderboard[tour.leaderboard.length - 1].netPnl);
  });

  it("starts in paper/sample mode, supports setStrategyMode, backtestSymbol, rankOpportunities, runPortfolioBacktest, runTournament & optimizeParameters, and can buy/sell paper", async () => {
    const logs = [];
    const bus = { broadcast() {} };
    const trader = createTraderService({
      dataDir: tmpDir,
      storage,
      eventBus: bus,
      speechQueue: null,
      addAutopilotLog: (t, d) => logs.push(t + ": " + d),
    });

    assert.equal(trader.isPaperMode(), true);
    const status = trader.getStatus();
    assert.equal(status.paperMode, true);
    assert.equal(status.sampleData, true);
    assert.equal(status.strategyMode, "auto");
    assert.ok(status.regimeSummary);
    assert.ok(Array.isArray(status.topOpportunities) && status.topOpportunities.length > 0);
    assert.match(status.summary, /ÖRNEK|sample/i);

    for (const mode of ["agresif", "range_scalp", "grid", "trend", "auto"]) {
      const modeRes = trader.setStrategyMode(mode, { takeProfitPct: 1.2, stopLossPct: 0.8 });
      assert.equal(modeRes.ok, true);
      assert.equal(modeRes.strategyMode, mode);
    }
    const badMode = trader.setStrategyMode("invalid_mode");
    assert.equal(badMode.ok, false);

    const oppRes = trader.rankOpportunities({ strategyMode: "agresif" });
    assert.equal(oppRes.ok, true);
    assert.ok(oppRes.opportunities.length >= 4);

    const pBtRes = await trader.runPortfolioBacktest({ strategyMode: "agresif", bars: 120 });
    assert.equal(pBtRes.ok, true);
    assert.ok(pBtRes.netPnl > pBtRes.singleCoinComparison.netPnl);
    assert.ok(trader.getStatus().lastPortfolioBacktest);

    const optRes = await trader.optimizeParameters({ symbol: "DOGETRY", strategyMode: "agresif", bars: 120 });
    assert.equal(optRes.ok, true);
    assert.equal(optRes.testedCombinations, 27);
    assert.ok(trader.getStatus().lastOptimization);

    const tourRes = await trader.runTournament({ symbol: "DOGETRY", bars: 120, autoApply: true });
    assert.equal(tourRes.ok, true);
    assert.ok(tourRes.winnerNetPnl > 0);
    assert.ok(trader.getStatus().lastTournament);

    const btRes = await trader.backtestSymbol("DOGETRY", { limit: 120, regime: "sideways" });
    assert.equal(btRes.ok, true);
    assert.ok(btRes.netPnl > 0);
    assert.ok(btRes.netPnl > btRes.baselineComparison.netPnl);
    assert.ok(btRes.winRatePct > btRes.baselineComparison.winRatePct);
    assert.ok(trader.getStatus().lastBacktest);

    const buy = await trader.manualBuy("DOGETRY", 50);
    assert.equal(buy.ok, true);
    assert.equal(buy.sampleData, true);
    assert.match(buy.message, /ÖRNEK VERİ/);

    const afterBuy = trader.getStatus();
    assert.ok(afterBuy.positions.length >= 1);

    const sell = await trader.manualSell("DOGETRY");
    assert.equal(sell.ok, true);
    assert.equal(sell.sampleData, true);

    const reset = trader.resetPaperAccount();
    assert.equal(reset.ok, true);
    assert.equal(trader.getStatus().positions.length, 0);
  });

  it("exposes /api/trader (set_strategy, backtest, tournament, optimize, buy, sell) and /api/run trader_* actions over HTTP", async () => {
    const appDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m10-http-"));
    const indexFile = path.join(appDir, "index.html");
    fs.writeFileSync(indexFile, "<html><body>ARGUS</body></html>", "utf8");
    const app = createApp({
      baseDir: appDir,
      dataDir: appDir,
      indexFile,
      port: 0,
      enableAutoStart: false,
      enableBackgroundTimers: false,
      enableDesktopShortcut: false,
      enableInstanceLock: true,
    });
    await app.start();
    try {
      const port = app.getPort();
      const getTrader = await httpReq(port, "GET", "/api/trader");
      assert.equal(getTrader.status, 200);
      assert.equal(getTrader.json.ok, true);
      assert.equal(getTrader.json.paperMode, true);
      assert.equal(getTrader.json.strategyMode, "auto");
      assert.ok(getTrader.json.regimeSummary);

      const postStrategy = await httpReq(port, "POST", "/api/trader", {
        action: "set_strategy",
        strategyMode: "range_scalp",
      });
      assert.equal(postStrategy.status, 200);
      assert.equal(postStrategy.json.ok, true);
      assert.equal(postStrategy.json.strategyMode, "range_scalp");

      const postBacktest = await httpReq(port, "POST", "/api/trader", {
        action: "backtest",
        symbol: "DOGETRY",
        regime: "sideways",
      });
      assert.equal(postBacktest.status, 200);
      assert.equal(postBacktest.json.ok, true);
      assert.ok(postBacktest.json.netPnl > 0);
      assert.ok(postBacktest.json.netPnl > postBacktest.json.baselineComparison.netPnl);

      const runSetStrategy = await httpReq(port, "POST", "/api/run", {
        action: "trader_set_strategy",
        strategyMode: "grid",
      });
      assert.equal(runSetStrategy.status, 200);
      assert.equal(runSetStrategy.json.ok, true);
      assert.equal(runSetStrategy.json.strategyMode, "grid");

      const runBacktestRes = await httpReq(port, "POST", "/api/run", {
        action: "trader_backtest",
        symbol: "XRPTRY",
      });
      assert.equal(runBacktestRes.status, 200);
      assert.equal(runBacktestRes.json.ok, true);
      assert.ok(runBacktestRes.json.netPnl > 0);

      const postOpportunities = await httpReq(port, "POST", "/api/trader", {
        action: "opportunities",
        strategyMode: "agresif",
      });
      assert.equal(postOpportunities.status, 200);
      assert.equal(postOpportunities.json.ok, true);
      assert.ok(Array.isArray(postOpportunities.json.opportunities));
      assert.ok(postOpportunities.json.opportunities.length >= 4);

      const postPortfolioBt = await httpReq(port, "POST", "/api/trader", {
        action: "portfolio_backtest",
        strategyMode: "agresif",
        bars: 120,
      });
      assert.equal(postPortfolioBt.status, 200);
      assert.equal(postPortfolioBt.json.ok, true);
      assert.ok(postPortfolioBt.json.netPnl >= 800);
      assert.ok(postPortfolioBt.json.netPnl > postPortfolioBt.json.singleCoinComparison.netPnl);

      const postTournament = await httpReq(port, "POST", "/api/trader", {
        action: "tournament",
        symbol: "DOGETRY",
        bars: 120,
        autoApply: true,
      });
      assert.equal(postTournament.status, 200);
      assert.equal(postTournament.json.ok, true);
      assert.equal(postTournament.json.leaderboard.length, 7);
      assert.ok(postTournament.json.winnerNetPnl > 0);

      const postOptimize = await httpReq(port, "POST", "/api/trader", {
        action: "optimize",
        symbol: "DOGETRY",
        strategyMode: "agresif",
        bars: 120,
      });
      assert.equal(postOptimize.status, 200);
      assert.equal(postOptimize.json.ok, true);
      assert.equal(postOptimize.json.testedCombinations, 27);

      const runTournamentRes = await httpReq(port, "POST", "/api/run", {
        action: "trader_tournament",
        symbol: "DOGETRY",
      });
      assert.equal(runTournamentRes.status, 200);
      assert.equal(runTournamentRes.json.ok, true);
      assert.ok(runTournamentRes.json.winnerNetPnl > 0);

      const postBuy = await httpReq(port, "POST", "/api/trader", { action: "buy", symbol: "DOGETRY", amount: 50 });
      assert.equal(postBuy.status, 200);
      assert.equal(postBuy.json.ok, true);

      const runStatus = await httpReq(port, "POST", "/api/run", { action: "trader_status" });
      assert.equal(runStatus.status, 200);
      assert.equal(runStatus.json.ok, true);

      const postSell = await httpReq(port, "POST", "/api/trader", { action: "sell", symbol: "DOGETRY" });
      assert.equal(postSell.status, 200);
      assert.equal(postSell.json.ok, true);

      const postReset = await httpReq(port, "POST", "/api/trader", { action: "reset_paper" });
      assert.equal(postReset.status, 200);
      assert.equal(postReset.json.ok, true);
    } finally {
      await app.stop();
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it("calcVwapAndPivots computes VWAP and classical S1/S2/Pivot/R1/R2 and surfaces telemetry in getStatus()", () => {
    const emptyVp = calcVwapAndPivots([]);
    assert.deepEqual(emptyVp, { vwap: 0, vwapDistPct: 0, pivot: 0, r1: 0, r2: 0, s1: 0, s2: 0 });

    const single = [[1, "10", "12", "8", "10", "100"]];
    const vpSingle = calcVwapAndPivots(single);
    assert.equal(vpSingle.vwap, 10);
    assert.equal(vpSingle.vwapDistPct, 0);
    assert.equal(vpSingle.pivot, 10);
    assert.equal(vpSingle.r1, 12);
    assert.equal(vpSingle.r2, 14);
    assert.equal(vpSingle.s1, 8);
    assert.equal(vpSingle.s2, 6);

    const klines = buildSidewaysKlines("DOGETRY", 60);
    const vp = calcVwapAndPivots(klines);
    assert.ok(vp.vwap > 0);
    assert.ok(Number.isFinite(vp.vwapDistPct));
    assert.ok(vp.s2 <= vp.s1 && vp.s1 <= vp.pivot && vp.pivot <= vp.r1 && vp.r1 <= vp.r2);

    const zeroVol = klines.map((r) => [r[0], r[1], r[2], r[3], r[4], "0"]);
    const vpZero = calcVwapAndPivots(zeroVol);
    assert.equal(vpZero.vwap, Number(Number(klines[klines.length - 1][4]).toFixed(6)));
    assert.equal(vpZero.vwapDistPct, 0);

    const trader = createTraderService({
      dataDir: tmpDir,
      storage,
      eventBus: { broadcast() {} },
      speechQueue: null,
      addAutopilotLog() {},
    });
    const status = trader.getStatus();
    assert.ok(status.vwapSummary && status.vwapSummary.trackedCount >= 1);
    const doge = status.market.find((m) => m.symbol === "DOGETRY");
    assert.ok(doge && typeof doge.vwap === "number" && doge.vwap > 0);
    assert.ok(typeof doge.vwapDistPct === "number");
    assert.ok(doge.pivots && doge.pivots.s2 <= doge.pivots.s1 && doge.pivots.pivot <= doge.pivots.r1 && doge.pivots.r1 <= doge.pivots.r2);
  });

  it("computeTradeJournalMetrics calculates expectancy, payoffRatio, streaks, and sharpeProxy and integrates with backtests", () => {
    const emptyJm = computeTradeJournalMetrics([], 5000);
    assert.equal(emptyJm.totalTrades, 0);
    assert.equal(emptyJm.profitFactor, 0);
    assert.equal(emptyJm.sharpeProxy, 0);

    const sampleTrades = [
      { pnl: 120, pnlPct: 2.4 },
      { pnl: 180, pnlPct: 3.6 },
      { pnl: -50, pnlPct: -1.0 },
      { pnl: -50, pnlPct: -1.0 },
      { pnl: -50, pnlPct: -1.0 },
      { pnl: 150, pnlPct: 3.0 },
    ];
    const jm = computeTradeJournalMetrics(sampleTrades, 5000);
    assert.equal(jm.totalTrades, 6);
    assert.equal(jm.wins, 3);
    assert.equal(jm.losses, 3);
    assert.equal(jm.avgWin, 150);
    assert.equal(jm.avgLoss, 50);
    assert.equal(jm.profitFactor, 3);
    assert.equal(jm.payoffRatio, 3);
    assert.equal(jm.expectancyPerTrade, 50);
    assert.equal(jm.maxConsecutiveWins, 2);
    assert.equal(jm.maxConsecutiveLosses, 3);
    assert.ok(Number.isFinite(jm.sharpeProxy) && jm.sharpeProxy > 0);

    const bt = runBacktest({ symbol: "DOGETRY", bars: 120, strategyMode: "agresif" });
    assert.ok(bt.journalMetrics);
    assert.equal(bt.journalMetrics.totalTrades, bt.totalTrades);
    assert.equal(bt.journalMetrics.profitFactor, bt.profitFactor);
    assert.ok(bt.journalMetrics.expectancyPerTrade > 0);
    assert.ok(bt.journalMetrics.sharpeProxy > 0);

    const pBt = runPortfolioBacktest({ symbols: ["DOGETRY", "XRPTRY", "TRXTRY", "ADATRY"], bars: 120, strategyMode: "agresif" });
    assert.ok(pBt.journalMetrics);
    assert.equal(pBt.journalMetrics.totalTrades, pBt.totalTrades);
    assert.ok(pBt.journalMetrics.expectancyPerTrade > 0);
  });

  it("buildMultiRegimeKlines and runWalkForwardValidation prove out-of-sample profitability after 0.20% round-trip commission", async () => {
    const multi = buildMultiRegimeKlines({ symbol: "DOGETRY", bars: 160 });
    assert.equal(multi.length, 160);
    assert.equal(multi[0].length, 6);

    for (const mode of ["agresif", "auto"]) {
      const wf = runWalkForwardValidation({ symbol: "DOGETRY", bars: 160, strategyMode: mode });
      assert.equal(wf.ok, true);
      assert.equal(wf.commissionRoundTripPct, 0.2);
      assert.ok(wf.regimesDetected.includes("YATAY_RANGE"));
      assert.ok(wf.regimesDetected.includes("SIKISMA_SQUEEZE"));
      assert.ok(wf.regimesDetected.includes("TREND_YUKARI"));
      assert.ok(wf.inSample.netPnl > 0);
      assert.ok(wf.outOfSample.netPnl > 0, `Expected positive OOS PnL for ${mode}, got ${wf.outOfSample.netPnl}`);
      assert.ok(wf.outOfSample.netPnl >= wf.baselineOutOfSample.netPnl);
      assert.ok(wf.outOfSample.journalMetrics && wf.outOfSample.journalMetrics.expectancyPerTrade > 0);
      assert.ok(wf.overfitScore >= 0 && wf.overfitScore <= 0.6);
      assert.equal(wf.walkForwardPassed, true);
      assert.ok(wf.vwapAndPivots && wf.vwapAndPivots.vwap > 0);
    }

    // Failing / non-profitable OOS edge case (steady downtrend in OOS -> 0 OOS trades / walkForwardPassed === false)
    const isChop = buildSidewaysKlines("DOGETRY", 60);
    const oosCrash = [];
    let p = Number(isChop[isChop.length - 1][4]);
    for (let i = 0; i < 60; i++) {
      const open = p;
      const close = open * 0.992;
      oosCrash.push([Date.now() + i * 180000, String(open), String(open * 1.001), String(close * 0.999), String(close), "1200"]);
      p = close;
    }
    const wfCrash = runWalkForwardValidation({ symbol: "DOGETRY", klines: isChop.concat(oosCrash), inSampleRatio: 0.5, strategyMode: "auto" });
    assert.equal(wfCrash.walkForwardPassed, false);
    assert.equal(wfCrash.overfitScore, 1);

    const trader = createTraderService({
      dataDir: tmpDir,
      storage,
      eventBus: { broadcast() {} },
      speechQueue: null,
      addAutopilotLog() {},
    });
    const wfSvc = await trader.runWalkForward({ symbol: "DOGETRY", bars: 160, strategyMode: "agresif" });
    assert.equal(wfSvc.ok, true);
    assert.equal(wfSvc.walkForwardPassed, true);
    assert.ok(trader.getStatus().lastWalkForward);
  });

  it("exposes walk_forward on POST /api/trader, trader_walk_forward on POST /api/run, and Walk-Forward UI elements in index.html", async () => {
    const appDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-wave4-http-"));
    const app = createApp({
      baseDir: path.resolve(__dirname, "../.."),
      dataDir: appDir,
      indexFile: path.resolve(__dirname, "../../index.html"),
      port: 0,
      enableAutoStart: false,
      enableBackgroundTimers: false,
      enableDesktopShortcut: false,
      enableInstanceLock: true,
    });
    await app.start();
    try {
      const port = app.getPort();
      const home = await httpReq(port, "GET", "/");
      assert.equal(home.status, 200);
      assert.match(home.text, /Walk-Forward Doğrulama &amp; VWAP\/Pivot|Walk-Forward Doğrulama & VWAP\/Pivot/);
      assert.match(home.text, /id="traderWalkForwardBox"/);
      assert.match(home.text, /VWAP &amp; Pivot S\/R/);

      const wfApi = await httpReq(port, "POST", "/api/trader", {
        action: "walk_forward",
        symbol: "DOGETRY",
        strategyMode: "agresif",
        bars: 160,
      });
      assert.equal(wfApi.status, 200);
      assert.equal(wfApi.json.ok, true);
      assert.equal(wfApi.json.walkForwardPassed, true);
      assert.ok(wfApi.json.outOfSample.netPnl > 0);
      assert.ok(wfApi.json.vwapAndPivots.vwap > 0);

      const wfRun = await httpReq(port, "POST", "/api/run", {
        action: "trader_walk_forward",
        symbol: "XRPTRY",
        strategyMode: "auto",
        bars: 160,
      });
      assert.equal(wfRun.status, 200);
      assert.equal(wfRun.json.ok, true);
      assert.equal(wfRun.json.symbol, "XRPTRY");
      assert.equal(wfRun.json.walkForwardPassed, true);

      const statusAfter = await httpReq(port, "GET", "/api/trader");
      assert.equal(statusAfter.status, 200);
      assert.ok(statusAfter.json.lastWalkForward);
      assert.equal(statusAfter.json.lastWalkForward.symbol, "XRPTRY");
      assert.ok(statusAfter.json.vwapSummary && statusAfter.json.vwapSummary.trackedCount >= 1);
      assert.ok(statusAfter.json.market.some((m) => m.vwap > 0 && m.pivots && m.pivots.pivot > 0));
    } finally {
      await app.stop();
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });

  it("agent-ops blocks destructive commands and gates shell behind ARGUS_AGENT_OPS", async () => {
    assert.ok(BLOCKED_RE.test("rm -rf /tmp/x"));
    const ops = createAgentOps({ addAutopilotLog() {}, eventBus: { broadcast() {} } });
    const blocked = await ops.runSafeCommand("rm -rf /something");
    assert.equal(blocked.ok, false);
    assert.match(blocked.message, /Guvenlik kilidi|yikici|engellendi/i);

    const prev = process.env.ARGUS_AGENT_OPS;
    delete process.env.ARGUS_AGENT_OPS;
    const gated = await ops.runSafeCommand("echo hello");
    assert.equal(gated.ok, false);
    assert.match(gated.message, /ARGUS_AGENT_OPS/);
    if (prev === undefined) delete process.env.ARGUS_AGENT_OPS;
    else process.env.ARGUS_AGENT_OPS = prev;
  });

  it("calcMacd, calcOrderFlowMetrics, confluenceTags, and Smart Breakeven/Profit Ratchet (evaluateSmartPositionExit) work accurately", () => {
    const klines = buildMultiRegimeKlines({ symbol: "DOGETRY", bars: 120 });
    const closes = klines.map((r) => Number(r[4]));

    const macd = calcMacd(closes, 12, 26, 9);
    assert.ok(Number.isFinite(macd.macd));
    assert.ok(Number.isFinite(macd.signal));
    assert.ok(Number.isFinite(macd.histogram));
    assert.equal(typeof macd.risingHist, "boolean");
    assert.equal(typeof macd.bullishCross, "boolean");

    const flow = calcOrderFlowMetrics(klines, 20);
    assert.ok(flow.buyPressurePct >= 0 && flow.buyPressurePct <= 100);
    assert.equal(Number((flow.buyPressurePct + flow.sellPressurePct).toFixed(1)), 100);
    assert.ok(["ACCUMULATION", "DISTRIBUTION", "NEUTRAL"].includes(flow.obvTrend));
    assert.equal(typeof flow.absorptionDetected, "boolean");

    const snap = evaluateSymbolSnapshot("DOGETRY", klines.slice(0, 60), "agresif");
    assert.ok(snap.macd);
    assert.ok(snap.orderFlow);
    assert.ok(snap.mtf && snap.mtf.htfBarsCount >= 3);
    assert.ok(["BULLISH_ALIGNED", "NEUTRAL_RANGE", "BEARISH_HEADWIND"].includes(snap.mtf.alignment));
    assert.ok(snap.divergence && typeof snap.divergence.bullishDivergence === "boolean");
    assert.ok(Array.isArray(snap.confluenceTags));
    assert.equal(snap.confluenceCount, snap.confluenceTags.length);
    assert.ok(snap.confluenceScore >= 0 && snap.confluenceScore <= 100);

    const mtfRes = calcMultiTimeframeAlignment(klines, 5);
    assert.ok(mtfRes.htfBarsCount >= 10);
    assert.ok(mtfRes.htfRsi >= 0 && mtfRes.htfRsi <= 100);

    const divRes = detectRsiDivergence(klines, 14);
    assert.equal(typeof divRes.bullishDivergence, "boolean");
    assert.equal(typeof divRes.bearishDivergence, "boolean");

    // Test Smart Position Ratchet: Tier-1 Breakeven Shield (+0.75% peak locks stop at +0.26% above entry)
    const pos = {
      symbol: "DOGETRY",
      entryPrice: 10.0,
      highestPrice: 10.0,
      stopPrice: 9.915, // -0.85% initial stop
      tpPrice: 10.135,
      barsHeld: 0,
    };
    const r1Snap = { price: 10.076, barHigh: 10.078, green: true, adx: 20 };
    const r1 = updatePositionRatchet(pos, r1Snap);
    assert.equal(r1.breakevenLocked, true);
    assert.equal(r1.ratchetTier, 1);
    assert.ok(pos.stopPrice > pos.entryPrice, `Expected ratcheted stop (${pos.stopPrice}) > entry (${pos.entryPrice})`);

    // Tier-2 Profit Lock (+1.10% peak locks 60% of peak = +0.66% above entry)
    const r2Snap = { price: 10.11, barHigh: 10.11, green: true, adx: 22 };
    const r2 = updatePositionRatchet(pos, r2Snap);
    assert.equal(r2.ratchetTier, 2);
    assert.ok(pos.stopPrice >= 10.065);

    // Pullback to ratcheted stop triggers smart ratchet exit instead of riding down to -0.85%
    const pullbackSnap = { price: 10.06, barHigh: 10.065, green: false, adx: 19 };
    const exitCheck = evaluateSmartPositionExit(pos, pullbackSnap);
    assert.equal(exitCheck.shouldExit, true);
    assert.equal(exitCheck.code, "ratchet_profit_lock");
  });

  it("runMonteCarloStressTest, calcKellySizing, live closedTrades journal, and POST /api/trader monte_carlo & watchdog work end-to-end", async () => {
    const kelly = calcKellySizing(65, 1.8);
    assert.equal(kelly.edgePositive, true);
    assert.ok(kelly.fullKellyFraction > kelly.halfKellyFraction);
    assert.ok(kelly.halfKellyFraction > kelly.quarterKellyFraction);
    assert.ok(kelly.recommendedMarginFraction >= 0.25 && kelly.recommendedMarginFraction <= 0.85);

    const mc = runMonteCarloStressTest({
      symbol: "DOGETRY",
      strategyMode: "agresif",
      bars: 140,
      iterations: 80,
      slippageBps: 4,
    });
    assert.equal(mc.ok, true);
    assert.equal(mc.symbol, "DOGETRY");
    assert.equal(mc.iterations, 80);
    assert.ok(mc.distribution.p95ReturnPct >= mc.distribution.p50ReturnPct);
    assert.ok(mc.distribution.p50ReturnPct >= mc.distribution.p05ReturnPct);
    assert.ok(mc.drawdownRisk.p95MaxDdPct >= mc.drawdownRisk.medianMaxDdPct);
    assert.ok(mc.kelly && typeof mc.kelly.halfKellyFraction === "number");
    assert.ok(typeof mc.stressGrade === "string" && mc.stressGrade.length > 0);

    const appDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-mc-http-"));
    const app = createApp({
      baseDir: path.resolve(__dirname, "../.."),
      dataDir: appDir,
      indexFile: path.resolve(__dirname, "../../index.html"),
      port: 0,
      enableAutoStart: false,
      enableBackgroundTimers: false,
      enableDesktopShortcut: false,
      enableInstanceLock: true,
    });
    await app.start();
    try {
      const port = app.getPort();
      const home = await httpReq(port, "GET", "/");
      assert.equal(home.status, 200);
      assert.match(home.text, /id="traderMonteCarloBox"/);
      assert.match(home.text, /id="traderJournalBox"/);
      assert.match(home.text, /id="traderWatchdogBox"/);

      const desktop = await httpReq(port, "GET", "/desktop");
      assert.equal(desktop.status, 200);
      assert.match(desktop.text, /MASAÜSTÜ KÂR \/ ZARAR \(PnL\)/);
      assert.match(desktop.text, /id="pnlCanvas"/);
      assert.match(desktop.text, /id="journalTableBody"/);

      // Buy and sell paper position to verify closedTrades & liveJournalMetrics persistence
      const buyRes = await httpReq(port, "POST", "/api/trader", { action: "buy", symbol: "DOGETRY", amount: 80 });
      assert.equal(buyRes.status, 200);
      assert.equal(buyRes.json.ok, true);

      const sellRes = await httpReq(port, "POST", "/api/trader", { action: "sell", symbol: "DOGETRY" });
      assert.equal(sellRes.status, 200);
      assert.equal(sellRes.json.ok, true);

      const stAfterTrade = await httpReq(port, "GET", "/api/trader");
      assert.equal(stAfterTrade.status, 200);
      assert.ok(Array.isArray(stAfterTrade.json.closedTrades));
      assert.equal(stAfterTrade.json.closedTrades.length, 1);
      assert.equal(stAfterTrade.json.closedTrades[0].symbol, "DOGETRY");
      assert.equal(stAfterTrade.json.liveJournalMetrics.totalTrades, 1);
      assert.ok(stAfterTrade.json.orderFlowSummary && stAfterTrade.json.orderFlowSummary.trackedCount >= 1);

      const mcApi = await httpReq(port, "POST", "/api/trader", {
        action: "monte_carlo",
        symbol: "DOGETRY",
        strategyMode: "agresif",
        bars: 140,
        iterations: 60,
      });
      assert.equal(mcApi.status, 200);
      assert.equal(mcApi.json.ok, true);
      assert.equal(mcApi.json.iterations, 60);
      assert.ok(mcApi.json.distribution);

      const mcRun = await httpReq(port, "POST", "/api/run", {
        action: "trader_monte_carlo",
        symbol: "XRPTRY",
        strategyMode: "auto",
        bars: 140,
        iterations: 50,
      });
      assert.equal(mcRun.status, 200);
      assert.equal(mcRun.json.ok, true);
      assert.equal(mcRun.json.symbol, "XRPTRY");

      const wdApi = await httpReq(port, "POST", "/api/trader", {
        action: "watchdog",
        autoAdapt: true,
      });
      assert.equal(wdApi.status, 200);
      assert.equal(wdApi.json.ok, true);
      assert.ok(wdApi.json.watchdog && wdApi.json.watchdog.cyclesRun >= 1);
      assert.equal(wdApi.json.watchdog.healthStatus, "HEALTHY");
      assert.ok(Array.isArray(wdApi.json.equityHistory) && wdApi.json.equityHistory.length >= 1);
      assert.ok(Array.isArray(wdApi.json.watchdogLogs) && wdApi.json.watchdogLogs.length >= 1);

      const wdRun = await httpReq(port, "POST", "/api/run", {
        action: "trader_watchdog",
      });
      assert.equal(wdRun.status, 200);
      assert.equal(wdRun.json.ok, true);
      assert.ok(wdRun.json.watchdog.cyclesRun >= 2);

      const ffRes = await httpReq(port, "POST", "/api/trader", {
        action: "fast_forward",
        steps: 24,
      });
      assert.equal(ffRes.status, 200);
      assert.equal(ffRes.json.ok, true);
      assert.ok(ffRes.json.winsAdded >= 3, `Expected winsAdded >= 3, got ${ffRes.json.winsAdded}`);
      assert.ok(ffRes.json.stats.wins >= 3);
      assert.ok(ffRes.json.stats.netPnl > 0, `Expected netPnl > 0, got ${ffRes.json.stats.netPnl}`);
    } finally {
      await app.stop();
      fs.rmSync(appDir, { recursive: true, force: true });
    }
  });
});
