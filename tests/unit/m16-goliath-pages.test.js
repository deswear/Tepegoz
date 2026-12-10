"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const { createApp } = require("../../server");
const { ArgusEventBus } = require("../../src/core/event-bus");

const MISSING_PAGES = [
  "goliath-3d.html",
  "goliath-atom-3d.html",
  "goliath-plasma-wraith-3d.html",
  "goliath-wormhole-3d.html",
];

function httpGet(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path: reqPath, method: "GET", agent: false },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function directive(csp, name) {
  return String(csp || "")
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name} `));
}

function inlineScriptBodies(html) {
  const source = String(html || "").replace(/\r\n?/g, "\n");
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  const bodies = [];
  let match;
  while ((match = re.exec(source)) !== null) {
    if (/\bsrc\s*=/i.test(match[1] || "")) continue;
    bodies.push(match[2] || "");
  }
  return bodies;
}

function assertInlineScriptsHashed(html, scriptSrc) {
  const bodies = inlineScriptBodies(html);
  assert.ok(bodies.length >= 1, "page must keep at least one inline script");
  for (const body of bodies) {
    const hash = `'sha256-${crypto.createHash("sha256").update(body, "utf8").digest("base64")}'`;
    assert.ok(scriptSrc.includes(hash), `CSP script-src missing hash ${hash}`);
  }
}

async function withApp(fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m16-goliath-"));
  const indexFile = path.join(tmpDir, "index.html");
  fs.writeFileSync(indexFile, "<html><body>TEPEGOZ</body></html>", "utf8");
  const prevDemo = process.env.ARGUS_DEMO_MODE;
  delete process.env.ARGUS_DEMO_MODE;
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
    await fn(app.getPort());
  } finally {
    if (prevDemo === undefined) delete process.env.ARGUS_DEMO_MODE;
    else process.env.ARGUS_DEMO_MODE = prevDemo;
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe("M16: Goliath pages", () => {
  it("serves /goliath-lab without dead links and allows only that page's asset hosts", async () => {
    await withApp(async (port) => {
      const lab = await httpGet(port, "/goliath-lab");
      assert.equal(lab.status, 200);
      assert.match(lab.text, /href="\/goliath-11d"/);
      for (const missing of MISSING_PAGES) {
        assert.equal(lab.text.includes(missing), false, `still links to missing ${missing}`);
      }

      const csp = lab.headers["content-security-policy"] || "";
      const scriptSrc = directive(csp, "script-src");
      const styleSrc = directive(csp, "style-src");
      const fontSrc = directive(csp, "font-src");
      assert.ok(scriptSrc, "missing script-src");
      assert.ok(scriptSrc.includes("'self'"));
      assert.ok(scriptSrc.includes("https://cdn.tailwindcss.com"));
      assert.equal(scriptSrc.includes("'unsafe-inline'"), false);
      assert.ok(styleSrc.includes("https://fonts.googleapis.com"));
      assert.ok(fontSrc.includes("https://fonts.gstatic.com"));
      assert.ok(csp.includes("object-src 'none'"));
      assert.ok(csp.includes("frame-ancestors 'none'"));
      assertInlineScriptsHashed(lab.text, scriptSrc);

      const home = await httpGet(port, "/");
      assert.equal(home.status, 200);
      const homeCsp = home.headers["content-security-policy"] || "";
      assert.equal(homeCsp.includes("cdn.tailwindcss.com"), false);
      assert.equal(homeCsp.includes("fonts.googleapis.com"), false);
      assert.equal(homeCsp.includes("fonts.gstatic.com"), false);
      assert.equal(homeCsp.includes("www.gstatic.com"), false);
    });
  });

  it("serves /goliath-11d with a hashed inline script and its script host", async () => {
    await withApp(async (port) => {
      const page = await httpGet(port, "/goliath-11d");
      assert.equal(page.status, 200);
      assert.match(page.text, /id="stage3d"/);
      const csp = page.headers["content-security-policy"] || "";
      const scriptSrc = directive(csp, "script-src");
      assert.ok(scriptSrc.includes("https://www.gstatic.com"));
      assert.equal(scriptSrc.includes("'unsafe-inline'"), false);
      assert.equal(scriptSrc.includes("cdn.tailwindcss.com"), false);
      assertInlineScriptsHashed(page.text, scriptSrc);
    });
  });
});
