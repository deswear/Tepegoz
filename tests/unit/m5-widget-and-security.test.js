"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const dpapiVault = require("../../src/core/dpapi-vault");
const { createSecurityGuard } = require("../../src/api/security");
const { createRouter, buildHtmlCsp } = require("../../src/api/router");
const { WIDGET_HTML } = require("../../src/api/widget-view");
const { createTraderService } = require("../../src/services/trader-service");
const storage = require("../../src/core/storage");

function mockReq(overrides = {}) {
  return {
    method: "GET",
    url: "/api/status",
    headers: { host: "127.0.0.1:4545" },
    socket: { remoteAddress: "192.168.1.50" },
    ...overrides,
  };
}

describe("M5 — DPAPI Vault, IP Auth Rate Limiter, Strict SHA-256 CSP & ARGUS Kar Widget", () => {
  it("dpapi-vault seals and unseals secrets with mock DPAPI runner", () => {
    const fakeRunner = (action, b64) => {
      if (action === "protect") return Buffer.from(`SEALED:${b64}`, "utf8").toString("base64");
      if (action === "unprotect") {
        const decoded = Buffer.from(b64, "base64").toString("utf8");
        assert.ok(decoded.startsWith("SEALED:"));
        return decoded.slice("SEALED:".length);
      }
      throw new Error("unexpected action");
    };

    const sealed = dpapiVault.sealSecret("super-secret-api-key", fakeRunner);
    assert.ok(sealed.startsWith(dpapiVault.DPAPI_PREFIX));
    assert.notEqual(sealed, "super-secret-api-key");
    const unsealed = dpapiVault.unsealSecret(sealed, fakeRunner);
    assert.equal(unsealed, "super-secret-api-key");

    const cfg = dpapiVault.sealConfigSecrets(
      { grokApiKey: "xai-test-123", binanceApiSecret: "bin-sec-456", provider: "grok" },
      dpapiVault.SECRET_CONFIG_FIELDS,
      fakeRunner
    );
    assert.ok(cfg.grokApiKey.startsWith(dpapiVault.DPAPI_PREFIX));
    assert.ok(cfg.binanceApiSecret.startsWith(dpapiVault.DPAPI_PREFIX));
    assert.equal(cfg.provider, "grok");
    const restored = dpapiVault.unsealConfigSecrets(cfg, dpapiVault.SECRET_CONFIG_FIELDS, fakeRunner);
    assert.equal(restored.grokApiKey, "xai-test-123");
    assert.equal(restored.binanceApiSecret, "bin-sec-456");
  });

  it("security guard enforces per-IP rate limiting (429) on repeated failed auth attempts", async () => {
    const guard = createSecurityGuard({
      initialConfig: {
        lanLockEnabled: true,
        pin: "482910",
        rateLimitMaxFailures: 3,
        rateLimitWindowMs: 60000,
      },
    });

    const attackerReq = mockReq({ method: "POST", socket: { remoteAddress: "10.0.0.99" } });
    for (let i = 0; i < 3; i++) {
      const res = await guard.handleSecurityAction(attackerReq, { action: "verify", pin: "000000" });
      assert.equal(res.status, 401);
    }

    const blocked = await guard.handleSecurityAction(attackerReq, { action: "verify", pin: "482910" });
    assert.equal(blocked.status, 429);
    assert.equal(guard.isRateLimited(attackerReq), true);

    const apiBlocked = guard.authorizeRequest(
      mockReq({ method: "GET", socket: { remoteAddress: "10.0.0.99" } }),
      "/api/trader/widget"
    );
    assert.equal(apiBlocked.ok, false);
    assert.equal(apiBlocked.status, 429);

    // Different IP is unaffected
    const legitReq = mockReq({ method: "POST", socket: { remoteAddress: "10.0.0.100" } });
    const ok = await guard.handleSecurityAction(legitReq, { action: "verify", pin: "482910" });
    assert.equal(ok.status, 200);
    assert.ok(ok.body.token);
  });

  it("strict CSP computes sha256 hashes without unsafe-inline in script-src for /widget", () => {
    const csp = buildHtmlCsp(WIDGET_HTML);
    const scriptDirective = csp.split(";").map((s) => s.trim()).find((s) => s.startsWith("script-src "));
    assert.ok(scriptDirective, "script-src directive missing");
    assert.ok(scriptDirective.includes("'sha256-"), "expected sha256 script hash");
    assert.ok(!scriptDirective.includes("'unsafe-inline'"), "script-src must not allow unsafe-inline");
    assert.ok(csp.includes("object-src 'none'"));
    assert.ok(csp.includes("frame-ancestors 'none'"));
  });

  it("trader-service getWidgetSnapshot and router /api/trader/widget & /widget serve live P&L metrics", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-widget-test-"));
    try {
      const stateFile = path.join(tmpDir, "live-trader-state.json");
      const todayIso = new Date().toISOString();
      fs.writeFileSync(
        stateFile,
        JSON.stringify({
          enabled: true,
          strategyMode: "auto",
          quoteAsset: "USDT",
          peakEquity: 105.55,
          paperCash: { TRY: 0, USDT: 60 },
          positions: {
            BTCUSDT: {
              symbol: "BTCUSDT",
              side: "SHORT",
              leverage: 8,
              entryPrice: 68500,
              markPrice: 68000,
              margin: 43.5,
              qty: 0.005,
            },
          },
          closedTrades: [
            { symbol: "ETHUSDT", pnl: -0.193, closedAt: todayIso },
          ],
          stats: { wins: 0, losses: 1, netPnl: -0.193 },
        })
      );

      const traderService = createTraderService({
        dataDir: tmpDir,
        storage,
        eventBus: { broadcast: () => {} },
        speechQueue: { enqueueSpeech: () => {} },
        addAutopilotLog: () => {},
      });

      const snap = traderService.getWidgetSnapshot();
      assert.equal(snap.ok, true);
      assert.equal(snap.title, "ARGUS Kâr");
      assert.equal(snap.currencySymbol, "$");
      assert.ok(snap.equity > 0);
      assert.ok(snap.peakEquity >= snap.equity);
      assert.equal(snap.closedCount, 1);
      assert.equal(snap.winningCount, 0);
      assert.equal(snap.positions.length, 1);
      assert.equal(snap.positions[0].badge, "S8x");

      const handler = createRouter({
        staticCache: { getAsset: async () => Buffer.from("<html><script>console.log(1)</script></html>") },
        eventBus: { addSseClient: () => {}, getClientCount: () => 0 },
        storage,
        systemMonitor: { getSystemTelemetry: () => ({}), getTopRamProcesses: async () => [] },
        automation: { scanDownloads: () => ({}), getAutoStartStatus: () => ({}) },
        speechQueue: { enqueueSpeech: () => {} },
        notesService: { getNotes: () => [] },
        securityGuard: createSecurityGuard(),
        traderService,
        getBrain: () => null,
        getActivePort: () => 0,
        getAutopilotLog: () => [],
        addAutopilotLog: () => {},
        getProactiveAlerts: () => [],
        getPlugins: () => [],
        getAlarms: () => [],
      });

      const server = http.createServer(handler);
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      try {
        const apiRes = await fetch(`http://127.0.0.1:${port}/api/trader/widget`);
        assert.equal(apiRes.status, 200);
        assert.equal(apiRes.headers.get("x-content-type-options"), "nosniff");
        const apiJson = await apiRes.json();
        assert.equal(apiJson.title, "ARGUS Kâr");
        assert.equal(apiJson.positions[0].symbol, "BTCUSDT");

        const htmlRes = await fetch(`http://127.0.0.1:${port}/widget`);
        assert.equal(htmlRes.status, 200);
        const csp = htmlRes.headers.get("content-security-policy") || "";
        assert.ok(csp.includes("'sha256-"));
        assert.ok(!csp.includes("script-src 'self' 'unsafe-inline'"));
        const body = await htmlRes.text();
        assert.ok(body.includes("ARGUS Kâr"));
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
