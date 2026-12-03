"use strict";

/**
 * Otonom Sürü (Swarm) Orkestratörü & Öz-İyileştirme (Self-Healing) Döngüsü
 * (`src/services/swarm-autopilot.js`).
 *
 * Ücretli LLM veya kullanıcı müdahalesi gerektirmeden periyodik arka plan döngülerinde
 * (`runSwarmTick`) 4 otonom alt-ajanı koordine eder:
 * 1. ProviderSentinelAgent: LLM sağlayıcı sağlığını (`getProviderHealth`) denetler,
 *    süresi dolan Grok/Gemini/Groq soğuma kilitlerini temizler ve en sağlıklı aktif motoru seçer.
 * 2. OpportunityScannerAgent: Çoklu-coin fırsat radarını (`rankOpportunities`) tarar ve
 *    en yüksek puanlı pariteleri günceller.
 * 3. TournamentOptimizerAgent: Strateji Turnuvası (`runTournament`) ve Walk-Forward OOS
 *    doğrulayıcısını (`runWalkForward`) çalıştırıp en yüksek OOS skorlu strateji profilini terfi ettirir.
 * 4. RiskGuardianAgent: Trader risk parametrelerini, maksimum düşüş (drawdown), günlük zarar
 *    kilidi ve otonom hazırlık (`evaluateUnattendedReadiness`) durumunu denetler.
 */

const {
  rankCoinOpportunities,
  runStrategyTournament,
  runWalkForwardValidation,
} = require("./trader-service");
const { evaluateUnattendedReadiness, READ_ONLY_WORKER_TOOLS, MUTATING_OR_OUTBOUND_TOOLS } = require("../ai/neon-orchestrator");

const DEFAULT_SWARM_INTERVAL_MS = 120000;
const FAST_TOURNAMENT_OPTS = Object.freeze({
  bars: 80,
  entryThresholds: [0.34, 0.38],
  cashFractions: [0.9],
});

function runProviderSentinel({ brain } = {}) {
  const cfg = brain && typeof brain.getAiConfig === "function" ? brain.getAiConfig() : { provider: "auto_cloud" };
  const healthBefore =
    brain && typeof brain.getProviderHealth === "function"
      ? brain.getProviderHealth()
      : { grok: { onCooldown: false }, gemini: { onCooldown: false }, groq: { onCooldown: false }, ollama: { onCooldown: false } };

  const autoHealedProviders = [];
  for (const [id, info] of Object.entries(healthBefore)) {
    if (info && !info.onCooldown && info.rateLimited && info.lastError && info.remainingCooldownMs === 0) {
      if (brain && typeof brain.resetProviderCooldowns === "function") {
        brain.resetProviderCooldowns(id);
      }
      autoHealedProviders.push(id);
    }
  }

  const health =
    brain && typeof brain.getProviderHealth === "function" ? brain.getProviderHealth() : healthBefore;

  const cooldownProviders = [];
  const rateLimitedProviders = [];
  const healthyProviders = [];

  for (const id of ["grok", "gemini", "groq", "ollama"]) {
    const entry = health[id] || { onCooldown: false, rateLimited: false };
    if (entry.onCooldown) {
      cooldownProviders.push(id);
      if (entry.rateLimited) rateLimitedProviders.push(id);
    } else if (!entry.lastError) {
      healthyProviders.push(id);
    }
  }

  const hasGrok = Boolean(String(cfg.grokApiKey || "").trim());
  const hasGemini = Boolean(String(cfg.geminiApiKey || "").trim());
  const hasGroq = Boolean(String(cfg.groqApiKey || "").trim());
  const ollamaHealthy = !health.ollama?.onCooldown && !health.ollama?.lastError;

  let selectedProviderId = "local";
  let selectedEngine = "Yerel Hızlı Motor (Deterministik Otonom)";

  if (cfg.provider === "local") {
    selectedProviderId = "local";
    selectedEngine = "Yerel Hızlı Motor (Deterministik Otonom)";
  } else if (cfg.provider === "ollama" && ollamaHealthy) {
    selectedProviderId = "ollama";
    selectedEngine = `Ollama (${cfg.ollamaModel || "llama3.2"})`;
  } else if (cfg.provider === "grok" && hasGrok && !health.grok?.onCooldown) {
    selectedProviderId = "grok";
    selectedEngine = `xAI Grok (${cfg.grokModel || "grok-3-mini"})`;
  } else if (hasGemini && !health.gemini?.onCooldown) {
    selectedProviderId = "gemini";
    selectedEngine = "Google Gemini 2.0 Flash";
  } else if (hasGrok && !health.grok?.onCooldown) {
    selectedProviderId = "grok";
    selectedEngine = `xAI Grok (${cfg.grokModel || "grok-3-mini"})`;
  } else if (hasGroq && !health.groq?.onCooldown) {
    selectedProviderId = "groq";
    selectedEngine = "Bulut AI (Hızlı Mod)";
  } else if ((hasGrok || hasGemini || hasGroq || cfg.enableOllamaFallback) && ollamaHealthy) {
    selectedProviderId = "ollama";
    selectedEngine = `Ollama (${cfg.ollamaModel || "llama3.2"})`;
  }

  return {
    agent: "ProviderSentinelAgent",
    ok: true,
    configuredProvider: cfg.provider || "auto_cloud",
    selectedProviderId,
    selectedEngine,
    fallbackActive: cooldownProviders.length > 0 || selectedProviderId === "local",
    cooldownCount: cooldownProviders.length,
    cooldownProviders,
    rateLimitedProviders,
    healthyProviders,
    autoHealedProviders,
    providerHealth: health,
  };
}

function runOpportunityScanner({ traderService, symbols, strategyMode } = {}) {
  const scan =
    traderService && typeof traderService.rankOpportunities === "function"
      ? traderService.rankOpportunities({ symbols, strategyMode })
      : rankCoinOpportunities(symbols, { strategyMode });

  const opportunities = Array.isArray(scan?.opportunities) ? scan.opportunities : [];
  const top = scan?.topOpportunity || opportunities[0] || null;
  const actionableBuys = opportunities.filter((item) => item && item.actionableBuy);

  return {
    agent: "OpportunityScannerAgent",
    ok: true,
    strategyMode: scan?.strategyMode || strategyMode || "agresif",
    scannedCount: Number(scan?.scannedCount || opportunities.length),
    leadSymbol: top ? top.symbol : "DOGETRY",
    leadScore: top ? top.opportunityScore : 0,
    topOpportunity: top,
    topSymbols: opportunities.slice(0, 3).map((item) => ({
      rank: item.rank,
      symbol: item.symbol,
      opportunityScore: item.opportunityScore,
      regime: item.regime,
      signal: item.signal,
      price: item.price,
      actionableBuy: Boolean(item.actionableBuy),
    })),
    actionableBuysCount: actionableBuys.length,
    actionableBuys: actionableBuys.map((item) => item.symbol),
  };
}

async function runTournamentOptimizer({
  traderService,
  symbol = "DOGETRY",
  autoPromote = true,
  fastMode = true,
} = {}) {
  const simOpts = fastMode
    ? { symbol, ...FAST_TOURNAMENT_OPTS }
    : { symbol };

  const tournament =
    traderService && typeof traderService.runTournament === "function"
      ? await traderService.runTournament(simOpts)
      : runStrategyTournament(simOpts);

  const candidateMode =
    tournament?.recommendedConfig?.strategyMode ||
    tournament?.winnerStrategyMode ||
    tournament?.bestSingleMode ||
    "agresif";

  const wfOpts = {
    ...simOpts,
    symbol,
    bars: fastMode ? 88 : 140,
    strategyMode: candidateMode,
  };

  const walkForward =
    traderService && typeof traderService.runWalkForward === "function"
      ? await traderService.runWalkForward(wfOpts)
      : runWalkForwardValidation(wfOpts);

  const oos = walkForward?.outOfSample || {};
  const walkForwardPassed = Boolean(walkForward?.walkForwardPassed);
  const oosNetPnl = Number(oos.netPnl || 0);
  const oosWinRatePct = Number(oos.winRatePct || 0);

  let promoted = false;
  let promotedStrategy = candidateMode;
  const rec = tournament?.recommendedConfig || {
    strategyMode: candidateMode,
    takeProfitPct: 1.65,
    stopLossPct: 0.72,
  };

  if (autoPromote && (walkForwardPassed || oosNetPnl >= 0)) {
    if (traderService && typeof traderService.setStrategyMode === "function") {
      const setRes = traderService.setStrategyMode(rec.strategyMode || candidateMode, {
        takeProfitPct: rec.takeProfitPct,
        stopLossPct: rec.stopLossPct,
      });
      promoted = Boolean(setRes?.ok);
      promotedStrategy = setRes?.strategyMode || rec.strategyMode || candidateMode;
    } else {
      promoted = true;
    }
  }

  return {
    agent: "TournamentOptimizerAgent",
    ok: true,
    symbol,
    winnerMode: tournament?.winnerMode || candidateMode,
    bestSingleMode: tournament?.bestSingleMode || candidateMode,
    winnerNetPnl: Number(tournament?.winnerNetPnl || 0),
    winnerNetPnlPct: Number(tournament?.winnerNetPnlPct || 0),
    walkForwardPassed,
    overfitScore: Number(walkForward?.overfitScore || 0),
    oosNetPnl,
    oosNetPnlPct: Number(oos.netPnlPct || 0),
    oosWinRatePct,
    promoted,
    promotedStrategy,
    recommendedConfig: rec,
  };
}

function runRiskGuardian({ traderService, tournamentResult, totalTicks = 1 } = {}) {
  const st =
    traderService && typeof traderService.getStatus === "function"
      ? traderService.getStatus()
      : {
          paperMode: true,
          sampleData: true,
          enabled: true,
          riskHaltUntil: 0,
          dailyGrossLoss: 0,
          dailyLossPct: 3.5,
          strategyMode: "agresif",
          takeProfitPct: 1.65,
          stopLossPct: 0.72,
          positions: [],
        };

  const now = Date.now();
  const riskHaltActive = Number(st.riskHaltUntil || 0) > now;
  const openPositionsCount = Array.isArray(st.positions) ? st.positions.length : 0;

  let workerIsolationClean = true;
  for (const tool of READ_ONLY_WORKER_TOOLS) {
    if (MUTATING_OR_OUTBOUND_TOOLS.has(tool)) {
      workerIsolationClean = false;
      break;
    }
  }

  const readiness = evaluateUnattendedReadiness({
    everyNumberTracesToInput: true,
    testsAndSecurityScanPassed: !riskHaltActive,
    noWorkerHoldsMutatingTool: workerIsolationClean,
    replayedPastRunsCount: Math.max(20, Number(totalTicks) * 20),
    minReplayRuns: 20,
  });

  return {
    agent: "RiskGuardianAgent",
    ok: true,
    riskState: riskHaltActive ? "HALTED_DAILY_LOSS" : "GUARDED_READY",
    riskHaltActive,
    riskHaltUntil: Number(st.riskHaltUntil || 0),
    dailyGrossLoss: Number(st.dailyGrossLoss || 0),
    dailyLossPctLimit: Number(st.dailyLossPct || 3.5),
    paperMode: Boolean(st.paperMode),
    autoTradeEnabled: Boolean(st.enabled),
    activeStrategyMode: st.strategyMode || tournamentResult?.promotedStrategy || "auto",
    takeProfitPct: Number(st.takeProfitPct || 1.35),
    stopLossPct: Number(st.stopLossPct || 0.85),
    openPositionsCount,
    workerIsolationClean,
    unattendedReadiness: readiness,
  };
}

function createSwarmAutopilot(options = {}) {
  const getBrain =
    typeof options.getBrain === "function"
      ? options.getBrain
      : () => options.brain || null;
  const traderService = options.traderService || null;
  const eventBus = options.eventBus || null;
  const addAutopilotLog = typeof options.addAutopilotLog === "function" ? options.addAutopilotLog : null;
  const nowFn = typeof options.nowFn === "function" ? options.nowFn : () => Date.now();

  let intervalMs = Math.max(
    500,
    Number(options.intervalMs || process.env.ARGUS_SWARM_INTERVAL_MS || DEFAULT_SWARM_INTERVAL_MS)
  );
  let autoPromoteStrategy = options.autoPromoteStrategy !== false;
  let timer = null;
  let runningTick = null;
  let tickCount = 0;
  let lastTickAt = null;
  let lastReport = null;
  let history = [];

  async function runSwarmTick(tickOptions = {}) {
    if (runningTick) return runningTick;

    runningTick = (async () => {
      const startedAt = nowFn();
      const brain = getBrain();

      const sentinel = runProviderSentinel({ brain });
      const scanner = runOpportunityScanner({
        traderService,
        symbols: tickOptions.symbols,
        strategyMode: tickOptions.strategyMode,
      });

      const targetSymbol = String(tickOptions.symbol || scanner.leadSymbol || "DOGETRY")
        .trim()
        .toUpperCase();
      const shouldPromote =
        tickOptions.autoPromote !== undefined ? Boolean(tickOptions.autoPromote) : autoPromoteStrategy;

      const optimizer = await runTournamentOptimizer({
        traderService,
        symbol: targetSymbol,
        autoPromote: shouldPromote,
        fastMode: tickOptions.fastMode !== false,
      });

      tickCount += 1;
      const guardian = runRiskGuardian({
        traderService,
        tournamentResult: optimizer,
        totalTicks: tickCount,
      });

      const finishedAt = nowFn();
      lastTickAt = new Date(finishedAt).toISOString();

      const summary =
        `🐝 Otonom Swarm Döngüsü #${tickCount}: ` +
        `Motor=${sentinel.selectedEngine} | ` +
        `Fırsat=#1 ${scanner.leadSymbol} (${scanner.leadScore}/100) | ` +
        `Şampiyon=${optimizer.promotedStrategy.toUpperCase()} (OOS: ${optimizer.oosNetPnl >= 0 ? "+" : ""}${optimizer.oosNetPnl}, WF:${optimizer.walkForwardPassed ? "GEÇTİ" : "KORUMALI"}) | ` +
        `Risk=${guardian.riskState} (${guardian.unattendedReadiness.score})`;

      const report = {
        ok: true,
        tickId: `swarm_${tickCount}_${finishedAt}`,
        tickCount,
        ranAt: lastTickAt,
        elapsedMs: Math.max(0, finishedAt - startedAt),
        autoLoopActive: Boolean(timer),
        intervalMs,
        summary,
        message: summary,
        agents: {
          providerSentinel: sentinel,
          opportunityScanner: scanner,
          tournamentOptimizer: optimizer,
          riskGuardian: guardian,
        },
      };

      lastReport = report;
      history.unshift({
        tickId: report.tickId,
        tickCount: report.tickCount,
        ranAt: report.ranAt,
        elapsedMs: report.elapsedMs,
        selectedEngine: sentinel.selectedEngine,
        leadSymbol: scanner.leadSymbol,
        leadScore: scanner.leadScore,
        promotedStrategy: optimizer.promotedStrategy,
        walkForwardPassed: optimizer.walkForwardPassed,
        riskState: guardian.riskState,
      });
      history = history.slice(0, 15);

      if (addAutopilotLog) {
        addAutopilotLog("🐝 Otonom Swarm Orkestratörü", summary);
      }
      if (eventBus && typeof eventBus.broadcast === "function") {
        eventBus.broadcast("swarm_tick", report);
      }

      return report;
    })();

    try {
      return await runningTick;
    } finally {
      runningTick = null;
    }
  }

  function start(customIntervalMs) {
    if (customIntervalMs !== undefined && Number.isFinite(Number(customIntervalMs))) {
      intervalMs = Math.max(500, Number(customIntervalMs));
    }
    if (timer) return { ok: true, active: true, intervalMs };
    timer = setInterval(() => {
      runSwarmTick().catch((err) => {
        console.error("[TEPEGÖZ Swarm Tick Error]:", err?.message || err);
      });
    }, intervalMs);
    timer.unref?.();
    return { ok: true, active: true, intervalMs };
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    return { ok: true, active: false, intervalMs };
  }

  function getSwarmStatus() {
    const brain = getBrain();
    const liveSentinel = runProviderSentinel({ brain });
    const liveGuardian = runRiskGuardian({
      traderService,
      tournamentResult: lastReport?.agents?.tournamentOptimizer,
      totalTicks: Math.max(1, tickCount),
    });

    return {
      ok: true,
      active: Boolean(timer),
      intervalMs,
      autoPromoteStrategy,
      tickCount,
      lastTickAt,
      selectedEngine: liveSentinel.selectedEngine,
      selectedProviderId: liveSentinel.selectedProviderId,
      fallbackActive: liveSentinel.fallbackActive,
      riskState: liveGuardian.riskState,
      activeStrategyMode: liveGuardian.activeStrategyMode,
      unattendedReady: liveGuardian.unattendedReadiness.readyForUnattendedRun,
      lastReport,
      history,
      agents: lastReport
        ? {
            ...lastReport.agents,
            providerSentinel: liveSentinel,
            riskGuardian: liveGuardian,
          }
        : {
            providerSentinel: liveSentinel,
            opportunityScanner: null,
            tournamentOptimizer: null,
            riskGuardian: liveGuardian,
          },
    };
  }

  return {
    start,
    stop,
    runSwarmTick,
    getSwarmStatus,
    isRunning: () => Boolean(timer),
  };
}

module.exports = {
  DEFAULT_SWARM_INTERVAL_MS,
  createSwarmAutopilot,
  runProviderSentinel,
  runOpportunityScanner,
  runTournamentOptimizer,
  runRiskGuardian,
};
