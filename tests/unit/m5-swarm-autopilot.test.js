"use strict";

const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const { createApp } = require("../../server");
const { createAiBrain } = require("../../src/ai/brain");
const { createTraderService } = require("../../src/services/trader-service");
const {
  createSwarmAutopilot,
  runProviderSentinel,
  runOpportunityScanner,
  runTournamentOptimizer,
  runRiskGuardian,
} = require("../../src/services/swarm-autopilot");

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

describe("M5: Autonomous Swarm Orchestrator & Self-Healing 4-Agent Loop", () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m5-swarm-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("ProviderSentinelAgent auto-heals expired provider cooldowns and selects the healthiest available AI/local engine", async () => {
    let clock = 1700000000000;
    const brain = createAiBrain({
      baseDir: tmpDir,
      getLiveContextSummary: () => ({
        now: "2026-11-27 19:00",
        hostname: "SWARM-NODE",
        ramUsedPct: 45,
        freeGb: 8,
        totalGb: 16,
        activeAlarmsCount: 0,
        alarmsPreview: "Yok",
        downloadsCount: 0,
        downloadsMb: 0,
        pluginsCount: 0,
        traderSummary: "Kasa 5000 TRY",
      }),
      executeCodeword: () => null,
      handleNaturalCommand: async () => ({ ok: false }),
      nowFn: () => clock,
      rateLimitCooldownMs: 30000,
      fetchFn: async (url) => {
        if (url.includes("api.x.ai")) {
          return {
            ok: false,
            status: 429,
            headers: { get: () => null },
            text: async () => "rate_limit_exceeded",
          };
        }
        throw new Error("ECONNREFUSED");
      },
    });

    brain.updateAiConfig({
      provider: "grok",
      grokApiKey: "xai-key-1",
      grokModel: "grok-3-mini",
    });

    // Trigger Grok 429 cooldown
    await brain.callAiBrain("test");
    const sentinelDuringCooldown = runProviderSentinel({ brain });
    assert.equal(sentinelDuringCooldown.agent, "ProviderSentinelAgent");
    assert.equal(sentinelDuringCooldown.ok, true);
    assert.deepEqual(sentinelDuringCooldown.rateLimitedProviders, ["grok"]);
    assert.equal(sentinelDuringCooldown.fallbackActive, true);
    assert.equal(sentinelDuringCooldown.selectedProviderId, "local");

    // Advance clock past 30s cooldown: ProviderSentinelAgent auto-heals stale error state and restores Grok
    clock += 35000;
    const sentinelAfterExpiry = runProviderSentinel({ brain });
    assert.equal(sentinelAfterExpiry.ok, true);
    assert.deepEqual(sentinelAfterExpiry.autoHealedProviders, ["grok"]);
    assert.equal(sentinelAfterExpiry.cooldownCount, 0);
    assert.equal(sentinelAfterExpiry.selectedProviderId, "grok");
    assert.equal(sentinelAfterExpiry.selectedEngine, "xAI Grok (grok-3-mini)");
  });

  it("OpportunityScannerAgent, TournamentOptimizerAgent, and RiskGuardianAgent coordinate end-to-end in runSwarmTick", async () => {
    const storage = require("../../src/core/storage");
    const events = [];
    const logs = [];
    const traderService = createTraderService({
      dataDir: tmpDir,
      storage,
      eventBus: { broadcast: (ev, data) => events.push({ ev, data }) },
      speechQueue: { enqueueSpeech: () => {} },
      addAutopilotLog: (title, detail) => logs.push({ title, detail }),
    });

    // Start in 'trend' mode so we can verify TournamentOptimizerAgent auto-promotes the higher-scoring sideways/compound mode
    traderService.setStrategyMode("trend");
    assert.equal(traderService.getStatus().strategyMode, "trend");

    const swarm = createSwarmAutopilot({
      traderService,
      eventBus: { broadcast: (ev, data) => events.push({ ev, data }) },
      addAutopilotLog: (title, detail) => logs.push({ title, detail }),
      intervalMs: 600,
    });

    const tick = await swarm.runSwarmTick({ symbol: "DOGETRY" });
    assert.equal(tick.ok, true);
    assert.equal(tick.tickCount, 1);
    assert.match(tick.summary, /Otonom Swarm Döngüsü #1/);

    const { providerSentinel, opportunityScanner, tournamentOptimizer, riskGuardian } = tick.agents;
    assert.equal(providerSentinel.agent, "ProviderSentinelAgent");
    assert.equal(opportunityScanner.agent, "OpportunityScannerAgent");
    assert.ok(opportunityScanner.scannedCount >= 4);
    assert.ok(opportunityScanner.leadSymbol);
    assert.ok(opportunityScanner.leadScore > 0);

    assert.equal(tournamentOptimizer.agent, "TournamentOptimizerAgent");
    assert.equal(tournamentOptimizer.symbol, "DOGETRY");
    assert.equal(tournamentOptimizer.promoted, true);
    assert.ok(tournamentOptimizer.winnerNetPnl > 0);
    assert.equal(traderService.getStatus().strategyMode, tournamentOptimizer.promotedStrategy);

    assert.equal(riskGuardian.agent, "RiskGuardianAgent");
    assert.equal(riskGuardian.riskState, "GUARDED_READY");
    assert.equal(riskGuardian.workerIsolationClean, true);
    assert.equal(riskGuardian.unattendedReadiness.readyForUnattendedRun, true);
    assert.equal(riskGuardian.unattendedReadiness.score, "4/4");

    assert.ok(events.some((e) => e.ev === "swarm_tick"));
    assert.ok(logs.some((l) => l.title.includes("Swarm")));
  });

  it("exposes GET /api/swarm/status, POST /api/swarm/tick, GET /api/status.swarmStatus, and deterministic chat swarm trigger", async () => {
    const indexFile = path.join(tmpDir, "index.html");
    fs.writeFileSync(indexFile, "<html><body>TEPEGÖZ</body></html>", "utf8");

    const app = createApp({
      baseDir: tmpDir,
      dataDir: tmpDir,
      indexFile,
      port: 0,
      enableAutoStart: false,
      enableBackgroundTimers: false,
      enableDesktopShortcut: false,
      enableInstanceLock: false,
    });
    await app.start();

    try {
      const port = app.getPort();

      // 1. Initial GET /api/swarm/status
      const st1 = await httpReq(port, "GET", "/api/swarm/status");
      assert.equal(st1.status, 200);
      assert.equal(st1.json.ok, true);
      assert.equal(st1.json.tickCount, 0);
      assert.equal(st1.json.riskState, "GUARDED_READY");
      assert.equal(st1.json.unattendedReady, true);

      // 2. Manual POST /api/swarm/tick
      const tickRes = await httpReq(port, "POST", "/api/swarm/tick", { symbol: "DOGETRY" });
      assert.equal(tickRes.status, 200);
      assert.equal(tickRes.json.ok, true);
      assert.equal(tickRes.json.tickCount, 1);
      assert.ok(tickRes.json.agents.providerSentinel.ok);
      assert.ok(tickRes.json.agents.opportunityScanner.ok);
      assert.ok(tickRes.json.agents.tournamentOptimizer.ok);
      assert.ok(tickRes.json.agents.riskGuardian.ok);

      // 3. Start and stop background swarm loop via POST /api/swarm/tick
      const startLoop = await httpReq(port, "POST", "/api/swarm/tick", {
        action: "start",
        intervalMs: 5000,
      });
      assert.equal(startLoop.status, 200);
      assert.equal(startLoop.json.active, true);

      const statusMain = await httpReq(port, "GET", "/api/status");
      assert.equal(statusMain.status, 200);
      assert.ok(statusMain.json.swarmStatus);
      assert.equal(statusMain.json.swarmStatus.active, true);
      assert.equal(statusMain.json.swarmStatus.tickCount, 1);

      const stopLoop = await httpReq(port, "POST", "/api/swarm/tick", { action: "stop" });
      assert.equal(stopLoop.status, 200);
      assert.equal(stopLoop.json.active, false);

      // 4. Trigger swarm via POST /api/chat when using deterministic local engine
      const chatSwarm = await httpReq(port, "POST", "/api/chat", {
        message: "DOGETRY swarm döngüsünü çalıştır",
        speak: false,
      });
      assert.equal(chatSwarm.status, 200);
      assert.equal(chatSwarm.json.ok, true);
      assert.match(chatSwarm.json.reply, /Otonom Swarm Döngüsü #2/);
    } finally {
      await app.stop();
    }
  });
});
