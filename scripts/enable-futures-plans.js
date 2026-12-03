"use strict";

// Owner's explicit choice: turn on automatic Tepegöz entries for the bundled USDⓈ-M futures coins.
// These plans LOST money on unseen data (see coin-risk-plans.json outOfSample). Leverage is forced
// to at least 2 so Tepegöz routes them to the futures wallet and never spends spot USDT.
// Undo: node scripts/enable-futures-plans.js --off   (then restart Tepegöz)
const fs = require("fs");
const path = require("path");
const { CoinRiskPlanner } = require("../src/services/coin-risk-planner");

const BUNDLED = path.join(__dirname, "..", "src", "services", "coin-risk-plans.json");

function buildRuntimePlans(bundled) {
  const coins = {};
  for (const [sym, plan] of Object.entries(bundled.coins || {})) {
    if (plan.market !== "futures-um") continue;
    const cand = plan.candidate || {};
    coins[sym] = {
      ...plan,
      ...cand,
      trade: true,
      leverage: Math.max(2, Number(cand.leverage) || 1),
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
  const doc = buildRuntimePlans(CoinRiskPlanner.readPlans(BUNDLED));
  fs.writeFileSync(file, JSON.stringify(doc, null, 1));
  for (const [s, p] of Object.entries(doc.coins)) {
    console.log(`${s}: kaldirac ${p.leverage}x, stop %${p.stopLossPct}, kar al %${p.takeProfitPct}, teminat payi ${p.marginFraction}`);
  }
  console.log("Acildi: " + file + " yazildi. Tepegöz'ü yeniden baslatin.");
  return 0;
}

if (require.main === module) process.exitCode = main();
module.exports = { buildRuntimePlans, main };
