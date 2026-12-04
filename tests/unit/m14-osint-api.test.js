"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const { createApp } = require("../../server");
const { ArgusEventBus } = require("../../src/core/event-bus");
const osintKb = require("../../src/ai/osint-kb");
const { MOBILE_APP_HTML } = require("../../src/api/mobile-pwa");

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

async function withTempApp(demoMode, fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m14-osint-"));
  const indexFile = path.join(tmpDir, "index.html");
  fs.writeFileSync(indexFile, "<html><body>TEPEGOZ</body></html>", "utf8");
  const prevDemo = process.env.ARGUS_DEMO_MODE;
  if (demoMode) process.env.ARGUS_DEMO_MODE = "1";
  else delete process.env.ARGUS_DEMO_MODE;

  const app = createApp({
    baseDir: tmpDir,
    dataDir: tmpDir,
    indexFile,
    port: 0,
    host: "127.0.0.1",
    eventBus: new ArgusEventBus({ keepAliveMs: 60000 }),
    enableAutoStart: false,
    enableBackgroundTimers: false,
    enableDesktopShortcut: false,
    enableInstanceLock: false,
  });
  await app.start();
  try {
    await fn(app.getPort(), app);
  } finally {
    if (prevDemo === undefined) delete process.env.ARGUS_DEMO_MODE;
    else process.env.ARGUS_DEMO_MODE = prevDemo;
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe("M14: TEPEGÖZ OSINT KB, /api/osint & Mobile PWA Integration", () => {
  it("loads >2000 merged tools from osint-framework.json and awesome-osint-arsenal.json", () => {
    const kb = osintKb.loadOsintKb();
    assert.ok(Array.isArray(kb.categories) && kb.categories.length >= 30);
    assert.ok(kb.meta.totalToolsAll > 2000, `Expected >2000 tools, got ${kb.meta.totalToolsAll}`);
    assert.ok(Array.isArray(kb.meta.extraSources) && kb.meta.extraSources.length >= 1);
  });

  it("serves /api/osint overview, query search, IP observable detection, and /api/run osint_search", async () => {
    await withTempApp(false, async (port) => {
      const overview = await httpReq(port, "GET", "/api/osint");
      assert.equal(overview.status, 200);
      assert.equal(overview.json.ok, true);
      assert.ok(overview.json.categories.length >= 30);
      assert.ok(overview.json.meta.totalToolsAll >= 2000);

      const whois = await httpReq(port, "GET", "/api/osint?q=whois&limit=6");
      assert.equal(whois.status, 200);
      assert.equal(whois.json.ok, true);
      assert.ok(whois.json.totalMatched > 0);
      assert.ok(whois.json.tools.length > 0 && whois.json.tools.length <= 6);

      const ipRes = await httpReq(port, "GET", "/api/osint?q=1.1.1.1&limit=4");
      assert.equal(ipRes.status, 200);
      assert.equal(ipRes.json.ok, true);
      assert.ok(ipRes.json.observables.some((o) => o.type === "ip" && o.value === "1.1.1.1"));

      const runRes = await httpReq(port, "POST", "/api/run", {
        action: "osint_search",
        query: "shodan",
        limit: 3,
      });
      assert.equal(runRes.status, 200);
      assert.equal(runRes.json.ok, true);
      assert.ok(runRes.json.data && Array.isArray(runRes.json.data.tools) && runRes.json.data.tools.length > 0);

      const runOverview = await httpReq(port, "POST", "/api/run", { action: "osint_search" });
      assert.equal(runOverview.status, 200);
      assert.equal(runOverview.json.ok, true);
      assert.ok(runOverview.json.data && Array.isArray(runOverview.json.data.categories));
    });
  });

  it("blocks /api/osint in ARGUS_DEMO_MODE=1 with 403", async () => {
    await withTempApp(true, async (port) => {
      const res = await httpReq(port, "GET", "/api/osint?q=whois");
      assert.equal(res.status, 403);
      assert.equal(res.json.demo, true);
    });
  });

  it("exposes Mobile PWA OSINT DOM elements and checks !ok on /api/osint", () => {
    assert.match(MOBILE_APP_HTML, /id="osintQueryInput"/);
    assert.match(MOBILE_APP_HTML, /id="btnRunOsint"/);
    assert.match(MOBILE_APP_HTML, /id="osintResultOut"/);
    assert.match(MOBILE_APP_HTML, /\/api\/osint\?q=/);
    assert.match(MOBILE_APP_HTML, /if \(!ok \|\| \(data && data\.ok === false\)\)/);
  });
});
