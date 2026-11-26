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
  detectMarketRegime,
  buildSampleKlines,
  buildSidewaysKlines,
  rankCoinOpportunities,
  runPortfolioBacktest,
  runBacktest,
  optimizeSymbolParameters,
  runStrategyTournament,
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
});
