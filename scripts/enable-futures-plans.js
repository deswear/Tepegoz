"use strict";

// Owner's explicit choice: turn on automatic Tepegöz entries for the bundled USDⓈ-M futures coins.
// These plans LOST money on unseen data (see coin-risk-plans.json outOfSample). Leverage is forced
// to at least 2 so Tepegöz routes them to the futures wallet and never spends spot USDT.
// Higher leverage: node scripts/enable-futures-plans.js --leverage 3
// Undo: node scripts/enable-futures-plans.js --off   (then restart Tepegöz)
const fs = require("fs");
const path = require("path");
const { CoinRiskPlanner } = require("../src/services/coin-risk-planner");

const BUNDLED = path.join(__dirname, "..", "src", "services", "coin-risk-plans.json");

// Keeps one stopped trade under the 3% daily loss budget, or the entry gate refuses every trade.
const MAX_STOP_LOSS_OF_EQUITY_PCT = 2.7;

function buildRuntimePlans(bundled, minLeverage = 2) {
  const floor = Math.max(2, Math.min(20, Math.floor(Number(minLeverage) || 2)));
  const coins = {};
  for (const [sym, plan] of Object.entries(bundled.coins || {})) {
    if (plan.market !== "futures-um") continue;
    const cand = plan.candidate || {};
    const leverage = Math.max(floor, Number(cand.leverage) || 1);
    const stopPct = Number(cand.stopLossPct || plan.stopLossPct) || 1;
    const fraction = Number(cand.marginFraction || plan.marginFraction) || 0.5;
    const cap = Math.floor((MAX_STOP_LOSS_OF_EQUITY_PCT / (leverage * stopPct)) * 100) / 100;
    coins[sym] = {
      ...plan,
      ...cand,
      trade: true,
      leverage,
      marginFraction: Math.min(fraction, cap),
      stopBeforeLiquidation: true,
      reason: "owner_enabled_unverified",
    };
  }
  return { version: 1, generatedAt: new Date().toISOString(), note: "Enabled by the owner; not validated.", coins };
}

function main(argv = process.argv.slice(2), env = process.env) {
  const dataDir = path.resolve(env.ARGUS_DATA_DIR || path.join(__dirname, ".."));
  const file = path.join(dataDir, "coin-risk-plans.json");
  if (argv.includes("--off")) {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    console.log("Kapatildi: " + file + " silindi. Tepegöz'ü yeniden baslatin.");
    return 0;
  }
  const li = argv.indexOf("--leverage");
  const doc = buildRuntimePlans(CoinRiskPlanner.readPlans(BUNDLED), li >= 0 ? argv[li + 1] : 2);
  fs.writeFileSync(file, JSON.stringify(doc, null, 1));
  for (const [s, p] of Object.entries(doc.coins)) {
    console.log(`${s}: kaldirac ${p.leverage}x, stop %${p.stopLossPct}, kar al %${p.takeProfitPct}, teminat payi ${p.marginFraction}`);
  }
  console.log("Acildi: " + file + " yazildi. Tepegöz'ü yeniden baslatin.");
  return 0;
}

if (require.main === module) process.exitCode = main();
module.exports = { buildRuntimePlans, main };
