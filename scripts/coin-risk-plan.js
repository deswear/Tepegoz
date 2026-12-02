"use strict";

// Public klines only. Never sends orders and never reads API keys.
const fs = require("fs");
const path = require("path");

const { CoinRiskPlanner } = require("../src/services/coin-risk-planner");
const {
  evaluateSymbolSnapshot,
  simulateStrategyOnKlines,
  USDT_PAIRS,
  TRY_PAIRS,
} = require("../src/services/trader-service");

function arg(name, fallback) {
  const idx = process.argv.indexOf(name);
  if (idx === -1) return fallback;
  return process.argv[idx + 1];
}

async function main() {
  const one = arg("--symbol", "");
  const symbols = one ? [one.toUpperCase()] : USDT_PAIRS.concat(TRY_PAIRS);
  const cacheDir = path.resolve(arg("--cache", path.join(process.cwd(), ".cache", "coin-risk")));
  const outFile = path.resolve(arg("--out", path.join(process.cwd(), "src", "services", "coin-risk-plans.json")));
  const refresh = process.argv.includes("--refresh");
  const mcPaths = Number(arg("--mc", "40"));
  const coins = {};
  for (let i = 0; i < symbols.length; i++) {
    const symbol = symbols[i];
    const started = Date.now();
    process.stderr.write(`[coin-plan] ${symbol} ${i + 1}/${symbols.length}\n`);
    const plan = await CoinRiskPlanner.prepareSymbol(symbol, {
      market: symbol.endsWith("USDT") ? "futures-um" : "spot",
      cacheDir,
      refresh,
      mcPaths,
      signalFn(window, mode) {
        const snap = evaluateSymbolSnapshot(symbol, window, mode, {});
        return Boolean(snap && String(snap.signal || "").startsWith("AL_"));
      },
      baselineFn: simulateStrategyOnKlines,
    });
    coins[symbol] = plan;
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    process.stderr.write(
      `[coin-plan] ${symbol} trade=${plan.trade} lev=${plan.leverage} sl=${plan.stopLossPct} tp=${plan.takeProfitPct} ` +
        `oos=${plan.outOfSample ? plan.outOfSample.netPnlPct : "n/a"} ${secs}s\n`
    );
  }
  const doc = {
    version: 1,
    generatedAt: new Date().toISOString(),
    feePerSide: CoinRiskPlanner.FEE_PER_SIDE,
    maintenanceMarginRate: CoinRiskPlanner.MMR,
    liqBufferPct: CoinRiskPlanner.LIQ_BUFFER_PCT,
    dailyLossPct: CoinRiskPlanner.DAILY_LOSS_PCT,
    seed: CoinRiskPlanner.SEED,
    mcPaths,
    note: "Automatic buys are on only for coins whose fixed exit made money on the saved real 3m history (trade=true). Stops are capped so they sit before the isolated liquidation price at the stated maintenance margin. Gross daily losses of 3% halt new entries until the next UTC day.",
    coins,
  };
  fs.writeFileSync(outFile, JSON.stringify(doc));
  process.stdout.write(outFile + "\n");
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
