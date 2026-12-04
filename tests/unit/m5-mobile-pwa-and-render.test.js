"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const { createApp } = require("../../server");
const { ArgusEventBus } = require("../../src/core/event-bus");
const { MOBILE_APP_HTML, SERVICE_WORKER_JS } = require("../../src/api/mobile-pwa");
const { buildHtmlCsp } = require("../../src/api/router");
const automation = require("../../src/services/automation");

const RENDER_YAML_PATH = path.resolve(__dirname, "../../render.yaml");

function extractInlineScripts(html) {
  const normalized = String(html || "").replace(/\r\n?/g, "\n");
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  const scripts = [];
  let match;
  while ((match = scriptRe.exec(normalized)) !== null) {
    if (/\bsrc\s*=/i.test(match[1] || "")) continue;
    scripts.push(match[2] || "");
  }
  return scripts;
}

function httpReq(port, method, reqPath, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const headers = payload
      ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }
      : {};
    const req = http.request(
      { hostname: "127.0.0.1", port, path: reqPath, method, agent: false, headers },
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

describe("M5: Mobile PWA Integrity, Swarm UI & Render Healthcheck", () => {
  it("parses mobile-pwa.js inline script via vm.Script with zero syntax errors and strict SHA-256 CSP", () => {
    const scripts = extractInlineScripts(MOBILE_APP_HTML);
    assert.ok(scripts.length >= 1, "MOBILE_APP_HTML must have at least one inline script");

    const csp = buildHtmlCsp(MOBILE_APP_HTML);
    const scriptDirective = csp
      .split(";")
      .map((s) => s.trim())
      .find((s) => s.startsWith("script-src "));
    assert.ok(scriptDirective, "script-src directive missing");
    assert.equal(scriptDirective.includes("'unsafe-inline'"), false, "script-src must not allow unsafe-inline");

    for (const body of scripts) {
      assert.doesNotThrow(
        () => new vm.Script(body, { filename: "argus-mobile-pwa-inline.js" }),
        "mobile-pwa.js inline script must parse cleanly"
      );
      const expectedHash = `'sha256-${crypto.createHash("sha256").update(body, "utf8").digest("base64")}'`;
      assert.ok(scriptDirective.includes(expectedHash), `CSP missing hash ${expectedHash}`);
    }
  });

  it("has zero missing or duplicate DOM IDs referenced via getElementById, guards appendPendingActions, and removes fake %88 battery", () => {
    const idMatches = [...MOBILE_APP_HTML.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
    const htmlIds = new Set(idMatches);
    assert.equal(idMatches.length, htmlIds.size, "HTML must not contain duplicate id attributes");

    const scripts = extractInlineScripts(MOBILE_APP_HTML).join("\n");
    const referencedIds = [...new Set([...scripts.matchAll(/getElementById\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]))];
    const missingIds = referencedIds.filter((id) => !htmlIds.has(id));
    assert.deepEqual(missingIds, [], `Missing DOM IDs referenced by JS: ${missingIds.join(", ")}`);

    // Explicitly verify chatBox -> chatHistoryBox fix and container guard
    assert.equal(scripts.includes('getElementById("chatBox")'), false);
    assert.match(scripts, /appendPendingActions\(document\.getElementById\("chatHistoryBox"\)/);
    assert.match(scripts, /function appendPendingActions\(box,[\s\S]*?if \(!box \|\| !Array\.isArray\(pendingActions\)/);

    // Explicitly verify header PIN bar, authBanner, and micStatus exist
    for (const requiredId of ["pinBar", "pinEntry", "pinTokenInput", "btnSavePin", "pinSavedLine", "authBanner", "micStatus", "chatHistoryBox"]) {
      assert.ok(htmlIds.has(requiredId), `Expected DOM ID #${requiredId} to exist in HTML`);
    }

    // Explicitly verify zero fake %88 battery fallback and honest Bilinmiyor fallback
    assert.equal(MOBILE_APP_HTML.includes("batteryPct: 88"), false);
    assert.equal(MOBILE_APP_HTML.includes("%88"), false);
    assert.match(MOBILE_APP_HTML, /Bilinmiyor/);
  });

  it("contains zero inline on* event handlers, zero innerHTML, and wires XSS-safe Mobile Swarm UI", () => {
    // Check entire HTML document (outside script) and inside script strings for inline on* handlers
    const htmlWithoutScript = MOBILE_APP_HTML.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "");
    const htmlInlineEvents = htmlWithoutScript.match(/\bon[a-z]+\s*=\s*["']/gi) || [];
    assert.deepEqual(htmlInlineEvents, [], "HTML markup must not contain inline on* attributes");

    const scripts = extractInlineScripts(MOBILE_APP_HTML).join("\n");
    const jsInlineEvents =
      scripts.match(
        /\bon(click|dblclick|change|input|keydown|keyup|keypress|submit|focus|blur|mousedown|mouseup|mouseover|mouseout|load|error)\s*=\s*["']/gi
      ) || [];
    assert.deepEqual(jsInlineEvents, [], "Script must not generate inline on* attributes");
    assert.equal(/\.innerHTML\b/.test(scripts), false, "mobile-pwa.js must use textContent/DOM nodes instead of innerHTML");

    // Verify Mobile Swarm UI controls and endpoint wiring
    assert.match(MOBILE_APP_HTML, /id="swarmMobileCard"/);
    assert.match(MOBILE_APP_HTML, /id="btnSwarmRun"/);
    assert.match(MOBILE_APP_HTML, /id="btnSwarmReplay"/);
    assert.match(MOBILE_APP_HTML, /id="btnSwarmRefresh"/);
    assert.match(MOBILE_APP_HTML, /id="swarmStatusPill"/);
    assert.match(MOBILE_APP_HTML, /id="swarmSummaryOut"/);
    assert.match(MOBILE_APP_HTML, /id="swarmHistoryList"/);

    assert.match(scripts, /\/api\/orchestrate\?history=1/);
    assert.match(scripts, /mode:\s*"swarm"/);
    assert.match(scripts, /mode:\s*"swarm_replay"/);
    assert.match(scripts, /btnSwarmRunEl\.addEventListener\("click"/);
    assert.match(scripts, /btnSwarmReplayEl\.addEventListener\("click"/);
    assert.match(scripts, /btnSwarmRefreshEl\.addEventListener\("click"/);

    // Verify Mobile Reach & OSINT handlers (Enter key + 401 PIN handling + UX/UI rich renderers)
    assert.match(MOBILE_APP_HTML, /id="btnClearReach"/);
    assert.match(MOBILE_APP_HTML, /id="btnClearOsint"/);
    assert.match(SERVICE_WORKER_JS, /argus-mobile-pwa-v6\.4/);
    assert.match(scripts, /reachInputEl\.addEventListener\("keydown"/);
    assert.match(scripts, /osintInputEl\.addEventListener\("keydown"/);
    assert.match(scripts, /runReachTarget[\s\S]*showConn\(false,\s*status,\s*data\)/);
    assert.match(scripts, /runOsintSearch[\s\S]*showConn\(false,\s*status,\s*data\)/);
    assert.match(scripts, /function safeHttpHref\(/);
    assert.match(scripts, /function renderReachResult\(/);
    assert.match(scripts, /function renderLiveOsintResult\(/);
    assert.match(scripts, /function renderOsintCatalogResult\(/);
    assert.match(scripts, /"osint_lookup"/);
  });

  it("configures render.yaml with healthCheckPath: /api/status and safe cloud env defaults", () => {
    const yaml = fs.readFileSync(RENDER_YAML_PATH, "utf8");
    assert.match(yaml, /healthCheckPath:\s*\/api\/status/);
    assert.match(yaml, /key:\s*ARGUS_LAN\s*\n\s*value:\s*"?1"?/);
    assert.match(yaml, /key:\s*ARGUS_DISABLE_SIDE_EFFECTS\s*\n\s*value:\s*"?1"?/);
    assert.match(yaml, /key:\s*ARGUS_AUTOPILOT\s*\n\s*value:\s*"?0"?/);
    assert.match(yaml, /key:\s*ARGUS_DISABLE_SHORTCUT\s*\n\s*value:\s*"?1"?/);
    assert.match(yaml, /key:\s*ARGUS_NO_AUTOSTART\s*\n\s*value:\s*"?1"?/);
  });

  it("honors ARGUS_AUTOPILOT=0 and ARGUS_DISABLE_SIDE_EFFECTS=1 and serves /api/status + /mobile cleanly", async () => {
    const prevAuto = process.env.ARGUS_AUTOPILOT;
    const prevSide = process.env.ARGUS_DISABLE_SIDE_EFFECTS;
    process.env.ARGUS_AUTOPILOT = "0";
    process.env.ARGUS_DISABLE_SIDE_EFFECTS = "1";

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m5-mobile-render-"));
    const indexFile = path.join(tmpDir, "index.html");
    fs.writeFileSync(indexFile, "<html><body>Desktop</body></html>", "utf8");

    const app = createApp({
      baseDir: tmpDir,
      dataDir: tmpDir,
      indexFile,
      port: 0,
      eventBus: new ArgusEventBus({ keepAliveMs: 60000 }),
      enableAutoStart: false,
      enableBackgroundTimers: false,
      enableDesktopShortcut: false,
      enableInstanceLock: false,
    });
    await app.start();
    const port = app.getPort();

    try {
      const statusRes = await httpReq(port, "GET", "/api/status");
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.json.ok, true);
      assert.equal(statusRes.json.autopilotActive, false);

      const mobRes = await httpReq(port, "GET", "/mobile");
      assert.equal(mobRes.status, 200);
      assert.match(mobRes.headers["content-security-policy"], /script-src 'self' 'sha256-/);
      assert.match(mobRes.text, /id="swarmMobileCard"/);

      const hb = await httpReq(port, "POST", "/api/devices/heartbeat", { deviceId: "pixel-1", name: "Pixel", batteryPct: 80 });
      assert.equal(hb.status, 200);
      assert.deepEqual(hb.json.commands, []);
      const badHb = await httpReq(port, "POST", "/api/devices/heartbeat", { deviceId: "../etc" });
      assert.equal(badHb.status, 400);
      const clip = await httpReq(port, "POST", "/api/devices/clipboard", { text: "merhaba", source: "phone" });
      assert.equal(clip.status, 200);
      const hb2 = await httpReq(port, "POST", "/api/devices/heartbeat", { deviceId: "pixel-1" });
      assert.equal(hb2.json.sharedClipboard.text, "merhaba");
      const ack = await httpReq(port, "POST", "/api/devices/ack", { id: "c1", ok: true });
      assert.equal(ack.status, 200);
      const list = await httpReq(port, "GET", "/api/devices");
      assert.equal(list.json.devices.length, 1);
      assert.equal(list.json.devices[0].batteryPct, null);

      const cleanRes = automation.cleanTempFiles();
      assert.equal(cleanRes.ok, true);
      assert.equal(cleanRes.skipped, true);

      // Verify /api/osint overview, search, observable detection, /api/reach SSRF block, and osint_search action
      const osintOverview = await httpReq(port, "GET", "/api/osint");
      assert.equal(osintOverview.status, 200);
      assert.equal(osintOverview.json.ok, true);
      assert.ok(Array.isArray(osintOverview.json.categories) && osintOverview.json.categories.length >= 30);
      assert.ok(osintOverview.json.meta.totalToolsAll >= 1500);

      const osintSearch = await httpReq(port, "GET", "/api/osint?q=Agent-Reach&limit=6");
      assert.equal(osintSearch.status, 200);
      assert.equal(osintSearch.json.ok, true);
      assert.ok(osintSearch.json.totalMatched > 0);
      assert.ok(Array.isArray(osintSearch.json.tools) && osintSearch.json.tools.length > 0);

      const osintIp = await httpReq(port, "GET", "/api/osint?q=1.1.1.1&limit=4");
      assert.equal(osintIp.status, 200);
      assert.equal(osintIp.json.ok, true);
      assert.ok(Array.isArray(osintIp.json.observables) && osintIp.json.observables.some((o) => o.type === "ip"));

      const reachSsrf = await httpReq(port, "POST", "/api/reach", {
        channel: "auto",
        action: "read",
        target: "http://0177.0.0.1/admin",
      });
      assert.equal(reachSsrf.status, 400);
      assert.equal(reachSsrf.json.ok, false);
      assert.equal(reachSsrf.json.error.code, "BAD_INPUT");

      const runOsint = await httpReq(port, "POST", "/api/run", { action: "osint_search", query: "aml" });
      assert.equal(runOsint.status, 200);
      assert.equal(runOsint.json.ok, true);
      assert.ok(runOsint.json.data && runOsint.json.data.totalMatched > 0);

      const cmdOsint = await httpReq(port, "POST", "/api/command", { command: "aml osint araçları" });
      assert.equal(cmdOsint.status, 200);
      assert.equal(cmdOsint.json.ok, true);
      assert.ok(cmdOsint.json.data && cmdOsint.json.data.totalMatched > 0);
    } finally {
      await app.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
      if (prevAuto === undefined) delete process.env.ARGUS_AUTOPILOT;
      else process.env.ARGUS_AUTOPILOT = prevAuto;
      if (prevSide === undefined) delete process.env.ARGUS_DISABLE_SIDE_EFFECTS;
      else process.env.ARGUS_DISABLE_SIDE_EFFECTS = prevSide;
    }
  });
});
