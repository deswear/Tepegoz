"use strict";

// Public klines only. Never sends orders and never reads API keys.
const path = require("path");

const { CoinRiskPlanner } = require("../src/services/coin-risk-planner");
const { runRealBacktest } = require("../src/services/real-backtest");

function arg(name, fallback) {
  const idx = process.argv.indexOf(name);
  if (idx === -1) return fallback;
  return process.argv[idx + 1];
}

async function loadBars(symbol, market, cacheDir, refresh, bars) {
  const maxAgeMs = 12 * 60 * 60 * 1000;
  const cached = refresh ? null : CoinRiskPlanner.readCache(cacheDir, symbol, market, maxAgeMs);
  if (cached) return cached;
  const fresh = market === "futures-um"
    ? await CoinRiskPlanner.fetchFuturesKlines(symbol, {})
    : await CoinRiskPlanner.fetchSpotKlines(symbol, { bars });
  if (fresh && fresh.length) CoinRiskPlanner.writeCache(cacheDir, symbol, market, fresh);
  return fresh;
}

function pct(x) {
  const n = Number(x) || 0;
  return (n > 0 ? "+" : "") + n.toFixed(2) + "%";
}

function printReport(r) {
  const out = [];
  out.push(`\n${r.symbol} • ${r.strategyMode} • ${r.bars} mum (3m) • ${r.from.slice(0, 10)} → ${r.to.slice(0, 10)}`);
  out.push(`Masraf: komisyon %${r.feePctPerSide} + kayma ${r.slippageBpsPerSide} bps (her yön)\n`);
  out.push(`Tüm dönem: net ${pct(r.full.netPnlPct)} | işlem ${r.full.trades} | kazanma %${r.full.winRatePct} | kâr faktörü ${r.full.profitFactor} | en büyük düşüş %${r.full.maxDrawdownPct}`);
  out.push(`Al-ve-tut: ${pct(r.buyAndHoldPct)}`);
  out.push(`Masraf etkisi: masrafsız ${pct(r.costSensitivity.noCosts)} → komisyonla ${pct(r.costSensitivity.feeOnly)} → komisyon+kayma ${pct(r.costSensitivity.feeAndSlippage)}\n`);
  out.push("Dönem  Başlangıç   Net        İşlem  Kazanma  KF     Al-tut");
  for (const f of r.folds) {
    out.push(
      `${String(f.fold).padEnd(6)} ${f.from.slice(0, 10)}  ${pct(f.netPnlPct).padEnd(10)} ${String(f.trades).padEnd(6)} %${String(f.winRatePct).padEnd(7)} ${String(f.profitFactor).padEnd(6)} ${pct(f.buyAndHoldPct)}`
    );
  }
  out.push("");
  if (r.verdict.passed) {
    out.push("SONUÇ: GEÇTİ. Sıradaki adım: haftalarca kağıt üzerinde işlem, sonra çok küçük parayla dene.");
  } else {
    out.push("SONUÇ: KALDI. Bu strateji bu veride gerçek parayla çalıştırılmamalı.");
    for (const reason of r.verdict.reasons) out.push("  - " + reason);
  }
  process.stdout.write(out.join("\n") + "\n");
}

async function main() {
  const symbol = String(arg("--symbol", "DOGEUSDT")).toUpperCase();
  const market = arg("--market", symbol.endsWith("USDT") ? "futures-um" : "spot");
  const cacheDir = path.resolve(arg("--cache", path.join(process.cwd(), ".cache", "coin-risk")));
  const bars = await loadBars(symbol, market, cacheDir, process.argv.includes("--refresh"), Number(arg("--bars", "28800")));
  const report = runRealBacktest(bars, {
    symbol,
    strategyMode: arg("--mode", "auto"),
    feePct: Number(arg("--fee", "0.1")),
    slippageBps: Number(arg("--slip", "5")),
    folds: Number(arg("--folds", "4")),
  });
  if (process.argv.includes("--json")) process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  else printReport(report);
  process.exitCode = report.verdict.passed ? 0 : 2;
}

main().catch((err) => {
  process.stderr.write(`[real-backtest] ${err && err.message ? err.message : err}\n`);
  process.exitCode = 1;
});
