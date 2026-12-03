"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const dpapiVault = require("../../src/core/dpapi-vault");
const { createSecurityGuard } = require("../../src/api/security");
const { createRouter, buildHtmlCsp } = require("../../src/api/router");
const { WIDGET_HTML } = require("../../src/api/widget-view");
const { DESKTOP_APP_HTML } = require("../../src/api/desktop-app");
const { MOBILE_APP_HTML } = require("../../src/api/mobile-pwa");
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

function makeTestRouter({ securityGuard, traderService, indexBuf }) {
  return createRouter({
    staticCache: {
      getAsset: async () => indexBuf || Buffer.from("<html><script>console.log(1)</script></html>"),
    },
    eventBus: { addSseClient: () => {}, getClientCount: () => 0 },
    storage,
    systemMonitor: { getSystemTelemetry: () => ({}), getTopRamProcesses: async () => [] },
    automation: { scanDownloads: () => ({}), getAutoStartStatus: () => ({}) },
    speechQueue: { enqueueSpeech: () => {} },
    notesService: { listNotes: () => [], getNotes: () => [] },
    securityGuard,
    traderService,
    getBrain: () => null,
    getActivePort: () => 0,
    getAutopilotLog: () => [],
    addAutopilotLog: () => {},
    getProactiveAlerts: () => [],
    getPlugins: () => [],
    getAlarms: () => [],
  });
}

describe("M5 — DPAPI Vault, IP Auth Rate Limiter, Strict SHA-256 CSP & TEPEGÖZ Kar Widget", () => {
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

  it("security guard enforces per-IP rate limiting (429 + Retry-After) on repeated failed auth attempts", async () => {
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
    assert.ok(Number(blocked.headers?.["Retry-After"]) >= 1);
    assert.equal(guard.isRateLimited(attackerReq), true);

    const apiBlocked = guard.authorizeRequest(
      mockReq({ method: "GET", socket: { remoteAddress: "10.0.0.99" } }),
      "/api/trader/widget"
    );
    assert.equal(apiBlocked.ok, false);
    assert.equal(apiBlocked.status, 429);
    assert.ok(Number(apiBlocked.headers?.["Retry-After"]) >= 1);

    // Different IP is unaffected
    const legitReq = mockReq({ method: "POST", socket: { remoteAddress: "10.0.0.100" } });
    const ok = await guard.handleSecurityAction(legitReq, { action: "verify", pin: "482910" });
    assert.equal(ok.status, 200);
    assert.ok(ok.body.token);
  });

  it("POST /api/security enforces rate-limit (429 + Retry-After) against action=disable and action=enable brute force and clears failures on valid auth", async () => {
    // 1. Brute-forcing action: "disable" with wrong currentPin over HTTP
    const disableGuard = createSecurityGuard({
      initialConfig: {
        lanLockEnabled: true,
        requireLocalhostAuth: true,
        pin: "482910",
        rateLimitMaxFailures: 3,
        rateLimitWindowMs: 60000,
      },
    });
    const disableServer = http.createServer(makeTestRouter({ securityGuard: disableGuard }));
    await new Promise((resolve) => disableServer.listen(0, "127.0.0.1", resolve));
    const disablePort = disableServer.address().port;
    try {
      for (let i = 0; i < 3; i++) {
        const res = await fetch(`http://127.0.0.1:${disablePort}/api/security`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "disable", currentPin: `00000${i}` }),
        });
        assert.equal(res.status, 401);
      }

      // 4th attempt even with the CORRECT currentPin must be blocked with HTTP 429 + Retry-After
      const blocked = await fetch(`http://127.0.0.1:${disablePort}/api/security`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "disable", currentPin: "482910" }),
      });
      assert.equal(blocked.status, 429);
      const retryAfter = Number(blocked.headers.get("retry-after"));
      assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1, "expected positive Retry-After header");
      const blockedJson = await blocked.json();
      assert.equal(blockedJson.ok, false);
      assert.ok(blockedJson.retryAfterSec >= 1);

      // LAN lock must remain enabled
      const statusRes = await fetch(`http://127.0.0.1:${disablePort}/api/security`);
      const statusJson = await statusRes.json();
      assert.equal(statusJson.lanLockEnabled, true);
      assert.equal(statusJson.rateLimited, true);
    } finally {
      await new Promise((resolve) => disableServer.close(resolve));
    }

    // 2. Brute-forcing action: "enable" (changing PIN with wrong currentPin) over HTTP
    const enableGuard = createSecurityGuard({
      initialConfig: {
        lanLockEnabled: true,
        requireLocalhostAuth: true,
        pin: "654321",
        rateLimitMaxFailures: 3,
        rateLimitWindowMs: 60000,
      },
    });
    const enableServer = http.createServer(makeTestRouter({ securityGuard: enableGuard }));
    await new Promise((resolve) => enableServer.listen(0, "127.0.0.1", resolve));
    const enablePort = enableServer.address().port;
    try {
      for (let i = 0; i < 3; i++) {
        const res = await fetch(`http://127.0.0.1:${enablePort}/api/security`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "enable", currentPin: `99999${i}`, pin: "111111" }),
        });
        assert.equal(res.status, 401);
      }

      // 4th attempt even with valid currentPin must be rate-limited (429 + Retry-After)
      const blocked = await fetch(`http://127.0.0.1:${enablePort}/api/security`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "enable", currentPin: "654321", pin: "111111" }),
      });
      assert.equal(blocked.status, 429);
      const retryAfter = Number(blocked.headers.get("retry-after"));
      assert.ok(Number.isFinite(retryAfter) && retryAfter >= 1, "expected positive Retry-After header");
      assert.equal(enableGuard.verifyPin("654321"), true);
      assert.equal(enableGuard.verifyPin("111111"), false);

      // Protected API route also returns 429 + Retry-After for the locked-out IP
      const notesBlocked = await fetch(`http://127.0.0.1:${enablePort}/api/notes`);
      assert.equal(notesBlocked.status, 429);
      assert.ok(Number(notesBlocked.headers.get("retry-after")) >= 1);
    } finally {
      await new Promise((resolve) => enableServer.close(resolve));
    }

    // 3. Valid currentPin clears previous failed attempts; shared bucket blocks cross-action splitting
    const clearGuard = createSecurityGuard({
      initialConfig: {
        lanLockEnabled: true,
        pin: "778899",
        rateLimitMaxFailures: 3,
        rateLimitWindowMs: 60000,
      },
    });
    const lanReq = mockReq({ method: "POST", socket: { remoteAddress: "10.0.0.55" } });
    assert.equal((await clearGuard.handleSecurityAction(lanReq, { action: "enable", currentPin: "bad1", pin: "1234" })).status, 401);
    assert.equal((await clearGuard.handleSecurityAction(lanReq, { action: "disable", currentPin: "bad2" })).status, 401);
    // Valid auth on attempt #3 succeeds and clears the failure counter
    const okChange = await clearGuard.handleSecurityAction(lanReq, {
      action: "enable",
      currentPin: "778899",
      pin: "112233",
    });
    assert.equal(okChange.status, 200);
    assert.equal(clearGuard.isRateLimited(lanReq), false);

    // Next 2 failures must return 401 (counter was reset), 3rd reaches limit, 4th returns 429 + Retry-After
    assert.equal((await clearGuard.handleSecurityAction(lanReq, { action: "verify", pin: "0000" })).status, 401);
    assert.equal((await clearGuard.handleSecurityAction(lanReq, { action: "enable", currentPin: "0000", pin: "4444" })).status, 401);
    assert.equal((await clearGuard.handleSecurityAction(lanReq, { action: "disable", currentPin: "0000" })).status, 401);
    const rateLimitedAfterMix = await clearGuard.handleSecurityAction(lanReq, { action: "disable", currentPin: "112233" });
    assert.equal(rateLimitedAfterMix.status, 429);
    assert.ok(Number(rateLimitedAfterMix.headers?.["Retry-After"]) >= 1);
  });

  it("rotates tokenSecret on PIN change (enable) and disable, immediately invalidating old HMAC tokens", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-sec-rotate-"));
    const secFile = path.join(tmpDir, "security.json");
    try {
      const guard = createSecurityGuard({
        securityFile: secFile,
        storage,
        initialConfig: {
          lanLockEnabled: true,
          requireLocalhostAuth: true,
          pin: "1234",
        },
      });
      const server = http.createServer(makeTestRouter({ securityGuard: guard }));
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();

      try {
        // 1. Mint session token with initial PIN
        const verifyRes = await fetch(`http://127.0.0.1:${port}/api/security`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "verify", pin: "1234" }),
        });
        assert.equal(verifyRes.status, 200);
        const { token: tokenBeforeChange } = await verifyRes.json();
        assert.ok(tokenBeforeChange);
        assert.equal(guard.verifyToken(tokenBeforeChange), true);

        const notesBefore = await fetch(`http://127.0.0.1:${port}/api/notes`, {
          headers: { Authorization: `Bearer ${tokenBeforeChange}` },
        });
        assert.equal(notesBefore.status, 200);

        // 2. Change PIN via action: "enable" -> rotates tokenSecret
        const changeRes = await fetch(`http://127.0.0.1:${port}/api/security`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "enable", currentPin: "1234", pin: "5678" }),
        });
        assert.equal(changeRes.status, 200);
        const { token: tokenAfterChange } = await changeRes.json();
        assert.ok(tokenAfterChange);
        assert.notEqual(tokenAfterChange, tokenBeforeChange);

        // Old token is immediately rejected both directly and over HTTP
        assert.equal(guard.verifyToken(tokenBeforeChange), false);
        const notesOldToken = await fetch(`http://127.0.0.1:${port}/api/notes`, {
          headers: { Authorization: `Bearer ${tokenBeforeChange}` },
        });
        assert.equal(notesOldToken.status, 401);

        // New token works immediately
        assert.equal(guard.verifyToken(tokenAfterChange), true);
        const notesNewToken = await fetch(`http://127.0.0.1:${port}/api/notes`, {
          headers: { Authorization: `Bearer ${tokenAfterChange}` },
        });
        assert.equal(notesNewToken.status, 200);

        const savedAfterChange = storage.readJson(secFile, null);
        // No DPAPI in tests: the secret must never reach disk in plaintext.
        assert.ok(savedAfterChange && !("tokenSecret" in savedAfterChange));

        // 3. Disable LAN lock -> rotates tokenSecret again
        const disableRes = await fetch(`http://127.0.0.1:${port}/api/security`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "disable", currentPin: "5678" }),
        });
        assert.equal(disableRes.status, 200);
        assert.equal(guard.verifyToken(tokenAfterChange), false);

        const savedAfterDisable = storage.readJson(secFile, null);
        assert.ok(!("tokenSecret" in savedAfterDisable));

        // Re-enabling LAN lock without changing PIN must NOT revive tokenAfterChange
        const reEnableRes = await fetch(`http://127.0.0.1:${port}/api/security`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "enable", requireLocalhostAuth: true }),
        });
        assert.equal(reEnableRes.status, 200);
        const replayOld = await fetch(`http://127.0.0.1:${port}/api/notes`, {
          headers: { Authorization: `Bearer ${tokenAfterChange}` },
        });
        assert.equal(replayOld.status, 401);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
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

  it("eliminates all dynamic inline onclick/on* handlers inside JS scripts in index.html & desktop-app.js and produces valid CSP hashes for /, /desktop, /widget, /mobile", async () => {
    const indexPath = path.resolve(__dirname, "../../index.html");
    const indexHtml = fs.readFileSync(indexPath, "utf8");

    const views = [
      { route: "/", name: "index.html", html: indexHtml, requireDelegation: true },
      { route: "/desktop", name: "desktop-app.js", html: DESKTOP_APP_HTML, requireDelegation: true },
      { route: "/widget", name: "widget-view.js", html: WIDGET_HTML, requireDelegation: false },
      { route: "/mobile", name: "mobile-pwa.js", html: MOBILE_APP_HTML, requireDelegation: false },
    ];

    for (const view of views) {
      const normalized = view.html.replace(/\r\n?/g, "\n");
      const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
      const scriptBodies = [];
      let match;
      while ((match = scriptRe.exec(normalized)) !== null) {
        if (/\bsrc\s*=/i.test(match[1] || "")) continue;
        scriptBodies.push(match[2] || "");
      }
      assert.ok(scriptBodies.length >= 1, `${view.name} must contain at least one inline script`);

      const csp = buildHtmlCsp(view.html);
      const scriptDirective = csp
        .split(";")
        .map((s) => s.trim())
        .find((s) => s.startsWith("script-src "));
      assert.ok(scriptDirective, `${view.name} missing script-src directive`);
      assert.ok(
        !scriptDirective.includes("'unsafe-inline'"),
        `${view.name} script-src must never contain unsafe-inline`
      );
      assert.ok(csp.includes("object-src 'none'"), `${view.name} missing object-src 'none'`);
      assert.ok(csp.includes("frame-ancestors 'none'"), `${view.name} missing frame-ancestors 'none'`);

      for (const body of scriptBodies) {
        // Parse JS AST/syntax cleanly
        assert.doesNotThrow(
          () => new vm.Script(body, { filename: `${view.name}-inline.js` }),
          `${view.name} inline script must parse cleanly`
        );

        // Verify zero dynamically generated inline HTML event handler attributes inside JS strings
        const htmlInlineEventRe = /<[a-z][^>]*\bon[a-z]+\s*=\s*["']/gi;
        const inlineEventAttrRe =
          /\bon(click|dblclick|change|input|keydown|keyup|keypress|submit|focus|blur|mousedown|mouseup|mouseover|mouseout|load|error)\s*=\s*["']/gi;
        assert.deepEqual(
          body.match(htmlInlineEventRe) || [],
          [],
          `${view.name} must not contain dynamic HTML tags with inline on* handlers inside <script>`
        );
        assert.deepEqual(
          body.match(inlineEventAttrRe) || [],
          [],
          `${view.name} must not contain dynamic inline event handler attributes inside <script>`
        );

        // Verify buildHtmlCsp includes the exact SHA-256 hash of this static script block
        const expectedHash = `'sha256-${crypto.createHash("sha256").update(body, "utf8").digest("base64")}'`;
        assert.ok(
          scriptDirective.includes(expectedHash),
          `${view.name} CSP script-src missing hash ${expectedHash}`
        );
      }

      if (view.requireDelegation) {
        const joinedScripts = scriptBodies.join("\n");
        assert.ok(
          joinedScripts.includes('document.addEventListener("click"'),
          `${view.name} must register delegated document click listener`
        );
        assert.ok(
          joinedScripts.includes("data-action="),
          `${view.name} must emit data-action attributes for dynamic controls`
        );
        assert.ok(
          joinedScripts.includes("function escHtml("),
          `${view.name} must escape dynamic HTML/attribute values via escHtml`
        );
      }
    }

    // Verify all migrated dynamic actions are wired in index.html & desktop-app.js
    for (const action of [
      "send-ai-chat",
      "remove-twin-phrase",
      "remove-twin-fact",
      "run-plugin",
      "delete-plugin",
      "toggle-alarm",
      "delete-alarm",
      "delete-note",
      "toggle-task",
      "delete-task",
      "apply-tournament-config",
    ]) {
      assert.ok(indexHtml.includes(`data-action="${action}"`), `index.html missing data-action="${action}"`);
      assert.ok(indexHtml.includes(`case "${action}":`), `index.html delegated handler missing case "${action}"`);
    }
    for (const action of ["close-position", "quick-buy"]) {
      assert.ok(DESKTOP_APP_HTML.includes(`data-action="${action}"`), `desktop-app.js missing data-action="${action}"`);
      assert.ok(DESKTOP_APP_HTML.includes(`"${action}"`), `desktop-app.js delegated handler missing "${action}"`);
    }

    // Verify HTTP router serves matching strict SHA-256 CSP headers on all 4 views
    const server = http.createServer(
      makeTestRouter({
        securityGuard: createSecurityGuard(),
        indexBuf: Buffer.from(indexHtml, "utf8"),
      })
    );
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    try {
      for (const view of views) {
        const res = await fetch(`http://127.0.0.1:${port}${view.route}`);
        assert.equal(res.status, 200, `GET ${view.route} expected 200`);
        const csp = res.headers.get("content-security-policy") || "";
        assert.equal(csp, buildHtmlCsp(view.html), `GET ${view.route} CSP header mismatch`);
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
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
      assert.equal(snap.title, "TEPEGÖZ Kâr");
      assert.equal(snap.currencySymbol, "$");
      assert.ok(snap.equity > 0);
      assert.ok(snap.peakEquity >= snap.equity);
      assert.equal(snap.closedCount, 1);
      assert.equal(snap.winningCount, 0);
      assert.equal(snap.positions.length, 1);
      assert.equal(snap.positions[0].badge, "S8x");

      const handler = makeTestRouter({
        securityGuard: createSecurityGuard(),
        traderService,
      });

      const server = http.createServer(handler);
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      try {
        const apiRes = await fetch(`http://127.0.0.1:${port}/api/trader/widget`);
        assert.equal(apiRes.status, 200);
        assert.equal(apiRes.headers.get("x-content-type-options"), "nosniff");
        const apiJson = await apiRes.json();
        assert.equal(apiJson.title, "TEPEGÖZ Kâr");
        assert.equal(apiJson.positions[0].symbol, "BTCUSDT");

        const htmlRes = await fetch(`http://127.0.0.1:${port}/widget`);
        assert.equal(htmlRes.status, 200);
        const csp = htmlRes.headers.get("content-security-policy") || "";
        assert.ok(csp.includes("'sha256-"));
        assert.ok(!csp.includes("script-src 'self' 'unsafe-inline'"));
        const body = await htmlRes.text();
        assert.ok(body.includes("TEPEGÖZ Kâr"));
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
