"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const crypto = require("node:crypto");
const { isDemoAllowed } = require("../../src/api/router");
const { DEMO_SCRIPT } = require("../../src/api/demo-sandbox");
const { createApp } = require("../../server");

describe("M11 public demo mode (ARGUS_DEMO_MODE=1)", () => {
  it("allows only read-only GET APIs and pages", () => {
    assert.equal(isDemoAllowed("GET", "/"), true);
    assert.equal(isDemoAllowed("GET", "/api/status"), true);
    assert.equal(isDemoAllowed("GET", "/api/processes"), false);
    assert.equal(isDemoAllowed("GET", "/api/ai-config"), false);
    assert.equal(isDemoAllowed("GET", "/api/notes"), false);
    assert.equal(isDemoAllowed("POST", "/api/run"), false);
    assert.equal(isDemoAllowed("POST", "/api/security"), false);
    assert.equal(isDemoAllowed("DELETE", "/api/notes"), false);
  });

  it("refuses writes over HTTP with 403 while reads still work", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m11-"));
    const prev = process.env.ARGUS_DEMO_MODE;
    process.env.ARGUS_DEMO_MODE = "1";
    let app;
    try {
      app = createApp({ dataDir: tmpDir, port: 0, host: "127.0.0.1", lockPath: path.join(tmpDir, ".lock") });
      await app.start();
      const port = app.server.address().port;
      const base = `http://127.0.0.1:${port}`;
      const read = await fetch(`${base}/api/status`);
      assert.equal(read.status, 200);
      const write = await fetch(`${base}/api/notes`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base },
        body: JSON.stringify({ text: "x" }),
      });
      assert.equal(write.status, 403);
      assert.equal((await write.json()).demo, true);
      const hostInfo = await fetch(`${base}/api/processes`);
      assert.equal(hostInfo.status, 403);
      const home = await (await fetch(`${base}/`)).text();
      assert.ok(home.includes("System Architecture"), "rest of the panel is still served");
      assert.ok(!/trader|binance/i.test(home), "no trade code in the panel");
      assert.equal((await fetch(`${base}/desktop`)).status, 404);
      // Demo page carries the browser sandbox; its script hash is in the CSP.
      const homeRes = await fetch(`${base}/`);
      const demoHtml = await homeRes.text();
      assert.ok(demoHtml.includes("tepegoz_demo_"), "demo sandbox injected");
      const hash = crypto.createHash("sha256").update(DEMO_SCRIPT, "utf8").digest("base64");
      assert.ok((homeRes.headers.get("content-security-policy") || "").includes(`'sha256-${hash}'`));
      const mobile = await fetch(`${base}/mobile`, { redirect: "manual" });
      assert.equal(mobile.status, 302);
      assert.equal(mobile.headers.get("location"), "/");
    } finally {
      if (prev === undefined) delete process.env.ARGUS_DEMO_MODE;
      else process.env.ARGUS_DEMO_MODE = prev;
      if (app) await app.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("does not inject the sandbox outside demo mode", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m11b-"));
    const prev = process.env.ARGUS_DEMO_MODE;
    delete process.env.ARGUS_DEMO_MODE;
    let app;
    try {
      app = createApp({ dataDir: tmpDir, port: 0, host: "127.0.0.1", lockPath: path.join(tmpDir, ".lock") });
      await app.start();
      const port = app.server.address().port;
      const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      assert.ok(!html.includes("tepegoz_demo_"));
    } finally {
      if (prev !== undefined) process.env.ARGUS_DEMO_MODE = prev;
      if (app) await app.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
