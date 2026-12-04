"use strict";

const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const osintLive = require("../../src/ai/osint-live");
const taint = require("../../src/ai/taint");
const { MOBILE_APP_HTML } = require("../../src/api/mobile-pwa");
const { createApp } = require("../../server");
const { ArgusEventBus } = require("../../src/core/event-bus");

function makeJsonResponse(status, data) {
  const text = JSON.stringify(data);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => data,
  };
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

async function withTempApp(demoMode, fn) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "argus-m15-live-"));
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
    await fn(app.getPort());
  } finally {
    if (prevDemo === undefined) delete process.env.ARGUS_DEMO_MODE;
    else process.env.ARGUS_DEMO_MODE = prevDemo;
    await app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

describe("M15: Live OSINT Lookup Engine, SSRF Guards, Taint & PWA", () => {
  beforeEach(() => {
    osintLive._resetForTests();
  });

  it("classifies valid targets and blocks private/loopback/octal/metadata SSRF targets", () => {
    assert.deepEqual(osintLive.classifyTarget("1.1.1.1"), { type: "ip", value: "1.1.1.1" });
    assert.deepEqual(osintLive.classifyTarget("https://Sub.Example.COM/path?x=1"), {
      type: "domain",
      value: "sub.example.com",
    });
    assert.deepEqual(osintLive.classifyTarget("Alice@Example.com"), {
      type: "email",
      value: "alice@example.com",
      domain: "example.com",
    });
    assert.deepEqual(osintLive.classifyTarget("cve-2024-3094"), {
      type: "cve",
      value: "CVE-2024-3094",
    });
    assert.deepEqual(osintLive.classifyTarget("@torvalds"), {
      type: "username",
      value: "torvalds",
    });
    assert.deepEqual(osintLive.classifyTarget("open source threat intel"), {
      type: "query",
      value: "open source threat intel",
    });

    for (const blocked of [
      "127.0.0.1",
      "192.168.1.1",
      "10.0.0.1",
      "169.254.169.254",
      "0177.0.0.1",
      "0x7f000001",
      "localhost",
      "admin@localhost",
      "http://metadata.google.internal/computeMetadata",
    ]) {
      const cls = osintLive.classifyTarget(blocked);
      assert.equal(cls.type, "blocked", `Expected ${blocked} to be blocked, got ${cls.type}`);
    }
    assert.equal(osintLive.classifyTarget("").type, "invalid");
  });

  it("runs mocked IP lookup (RDAP + ipwho.is + PTR)", async () => {
    const mockFetch = async (url) => {
      if (url === "https://rdap.org/ip/1.1.1.1") {
        return makeJsonResponse(200, {
          handle: "1.1.1.0 - 1.1.1.255",
          name: "APNIC-LABS",
          country: "AU",
          startAddress: "1.1.1.0",
          endAddress: "1.1.1.255",
          status: ["active"],
          events: [{ eventAction: "registration", eventDate: "2011-08-10T00:00:00Z" }],
        });
      }
      if (url === "https://ipwho.is/1.1.1.1") {
        return makeJsonResponse(200, {
          success: true,
          country: "Australia",
          country_code: "AU",
          region: "Queensland",
          city: "Brisbane",
          connection: { asn: 13335, org: "Cloudflare, Inc.", isp: "Cloudflare, Inc." },
          timezone: { id: "Australia/Brisbane" },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    const mockDns = { reverse: async () => ["one.one.one.one"] };

    const res = await osintLive.runLiveOsintLookup("1.1.1.1", {
      fetchFn: mockFetch,
      dnsImpl: mockDns,
    });
    assert.equal(res.ok, true);
    assert.equal(res.type, "ip");
    assert.equal(res.data.rdap.name, "APNIC-LABS");
    assert.equal(res.data.geo.asn, 13335);
    assert.deepEqual(res.data.ptr.hostnames, ["one.one.one.one"]);
    assert.ok(res.summaryLines.some((l) => l.includes("AS13335")));
    assert.ok(res.summaryLines.some((l) => l.includes("one.one.one.one")));
  });

  it("runs mocked domain lookup (DNS + SPF/DMARC + RDAP + crt.sh + Wayback)", async () => {
    const mockFetch = async (url) => {
      if (url === "https://rdap.org/domain/example.com") {
        return makeJsonResponse(200, {
          status: ["client transfer prohibited"],
          entities: [{ roles: ["registrar"], vcardArray: ["vcard", [["fn", {}, "text", "Example Registrar"]]] }],
          events: [
            { eventAction: "registration", eventDate: "1995-08-14T04:00:00Z" },
            { eventAction: "expiration", eventDate: "2027-08-13T04:00:00Z" },
          ],
          nameservers: [{ ldhName: "a.iana-servers.net" }],
        });
      }
      if (url === "https://crt.sh/?q=%25.example.com&output=json") {
        return makeJsonResponse(200, [
          { name_value: "www.example.com\n*.example.com", issuer_name: "C=US, O=DigiCert Inc" },
          { name_value: "api.example.com", issuer_name: "C=US, O=Let's Encrypt" },
        ]);
      }
      if (url === "https://archive.org/wayback/available?url=example.com") {
        return makeJsonResponse(200, {
          archived_snapshots: {
            closest: {
              available: true,
              url: "https://web.archive.org/web/20260101000000/http://example.com/",
              timestamp: "20260101000000",
            },
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };
    const mockDns = {
      resolve4: async () => ["93.184.216.34"],
      resolve6: async () => ["2606:2800:220:1:248:1893:25c8:1946"],
      resolveNs: async () => ["a.iana-servers.net"],
      resolveMx: async () => [{ exchange: "mail.example.com", priority: 10 }],
      resolveTxt: async (host) =>
        host.startsWith("_dmarc.") ? [["v=DMARC1; p=reject"]] : [["v=spf1 -all"]],
    };

    const res = await osintLive.runLiveOsintLookup("example.com", {
      fetchFn: mockFetch,
      dnsImpl: mockDns,
    });
    assert.equal(res.ok, true);
    assert.equal(res.type, "domain");
    assert.deepEqual(res.data.dns.a, ["93.184.216.34"]);
    assert.equal(res.data.dns.spf, "v=spf1 -all");
    assert.equal(res.data.dns.dmarc, "v=DMARC1; p=reject");
    assert.equal(res.data.rdap.registrar, "Example Registrar");
    assert.equal(res.data.crtsh.totalCerts, 2);
    assert.ok(res.data.crtsh.subdomains.includes("api.example.com"));
    assert.equal(res.data.wayback.available, true);
  });

  it("runs mocked email, CVE, and @username lookups", async () => {
    const mockFetch = async (url) => {
      if (url.startsWith("https://gravatar.com/")) {
        return makeJsonResponse(200, {
          entry: [{ displayName: "Alice", profileUrl: "https://gravatar.com/alice" }],
        });
      }
      if (url === "https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=CVE-2024-3094") {
        return makeJsonResponse(200, {
          vulnerabilities: [
            {
              cve: {
                id: "CVE-2024-3094",
                published: "2024-03-29T17:15:00.000",
                vulnStatus: "Analyzed",
                descriptions: [{ lang: "en", value: "Malicious code discovered in upstream xz tarballs." }],
                metrics: { cvssMetricV31: [{ cvssData: { baseScore: 10.0, baseSeverity: "CRITICAL" } }] },
              },
            },
          ],
        });
      }
      if (url === "https://api.github.com/users/torvalds") {
        return makeJsonResponse(200, { login: "torvalds", name: "Linus Torvalds", html_url: "https://github.com/torvalds", public_repos: 9 });
      }
      if (url.includes("gitlab.com")) return makeJsonResponse(200, []);
      if (url.includes("hacker-news.firebaseio.com")) return makeJsonResponse(200, null);
      if (url.includes("keybase.io")) return makeJsonResponse(200, { them: [null] });
      if (url.includes("reddit.com")) return makeJsonResponse(404, {});
      throw new Error(`Unexpected URL: ${url}`);
    };
    const mockDns = {
      resolveMx: async () => [{ exchange: "mx.example.com", priority: 10 }],
      resolveTxt: async () => [["v=spf1 -all"]],
    };

    const emailRes = await osintLive.runLiveOsintLookup("alice@example.com", { fetchFn: mockFetch, dnsImpl: mockDns });
    assert.equal(emailRes.ok, true);
    assert.equal(emailRes.type, "email");
    assert.equal(emailRes.data.gravatar.found, true);

    const cveRes = await osintLive.runLiveOsintLookup("CVE-2024-3094", { fetchFn: mockFetch });
    assert.equal(cveRes.ok, true);
    assert.equal(cveRes.type, "cve");
    assert.equal(cveRes.data.nvd.cvssScore, 10);
    assert.equal(cveRes.data.nvd.cvssSeverity, "CRITICAL");

    const userRes = await osintLive.runLiveOsintLookup("@torvalds", { fetchFn: mockFetch });
    assert.equal(userRes.ok, true);
    assert.equal(userRes.type, "username");
    assert.equal(userRes.data.foundCount, 1);
    assert.equal(userRes.data.platforms.find((p) => p.platform === "GitHub").found, true);
    assert.equal(userRes.data.platforms.find((p) => p.platform === "Reddit").found, false);
  });

  it("never calls fetch or dns for SSRF-blocked targets", async () => {
    let called = false;
    const failIfCalled = async () => {
      called = true;
      throw new Error("Should never be called");
    };
    for (const target of ["127.0.0.1", "192.168.1.1", "0177.0.0.1", "localhost", "169.254.169.254"]) {
      const res = await osintLive.runLiveOsintLookup(target, {
        fetchFn: failIfCalled,
        dnsImpl: { reverse: failIfCalled, resolve4: failIfCalled },
        reachRunner: failIfCalled,
      });
      assert.equal(res.ok, false);
      assert.equal(res.error.code, "BAD_INPUT");
    }
    assert.equal(called, false);
  });

  it("enforces HTTP /api/osint/lookup SSRF rejection, demo 403, taint mark, and Mobile PWA controls", async () => {
    assert.equal(taint.UNTRUSTED_SOURCE_TOOLS.has("osint_lookup"), true);
    assert.match(MOBILE_APP_HTML, /id="btnRunOsintLive"/);
    assert.match(MOBILE_APP_HTML, /data-osint-live="/);
    assert.match(MOBILE_APP_HTML, /\/api\/osint\/lookup/);

    await withTempApp(false, async (port) => {
      const blocked = await httpReq(port, "GET", "/api/osint/lookup?target=127.0.0.1");
      assert.equal(blocked.status, 400);
      assert.equal(blocked.json.ok, false);
      assert.equal(blocked.json.error.code, "BAD_INPUT");
    });

    await withTempApp(true, async (port) => {
      const demo = await httpReq(port, "POST", "/api/osint/lookup", { target: "1.1.1.1" });
      assert.equal(demo.status, 403);
      assert.equal(demo.json.demo, true);
    });
  });

  it("extracts ARTEX-style enrichment facts, pivotable assets, and domain reverse PTR records", async () => {
    const mockFetch = async (url) => {
      if (url.startsWith("https://rdap.org/domain/")) {
        return makeJsonResponse(200, {
          entities: [{ roles: ["registrar"], vcardArray: ["vcard", [["fn", {}, "text", "Example Registrar"]]] }],
          events: [{ eventAction: "registration", eventDate: "1995-08-14T04:00:00Z" }],
          nameservers: [{ ldhName: "ns1.example.com" }],
        });
      }
      if (url.startsWith("https://crt.sh/")) {
        return makeJsonResponse(200, [{ name_value: "portal.example.com", issuer_name: "O=Let's Encrypt" }]);
      }
      if (url.startsWith("https://archive.org/")) {
        return makeJsonResponse(200, { archived_snapshots: {} });
      }
      if (url === "https://rdap.org/ip/1.1.1.1") {
        return makeJsonResponse(200, { handle: "APNIC", name: "APNIC-LABS", country: "AU" });
      }
      if (url === "https://ipwho.is/1.1.1.1") {
        return makeJsonResponse(200, {
          success: true,
          country: "Australia",
          city: "Brisbane",
          connection: { asn: 13335, org: "Cloudflare, Inc." },
        });
      }
      if (url === "https://api.github.com/users/torvalds") {
        return makeJsonResponse(200, { login: "torvalds", name: "Linus Torvalds", html_url: "https://github.com/torvalds", public_repos: 9 });
      }
      if (url.includes("gitlab.com")) return makeJsonResponse(200, []);
      if (url.includes("hacker-news.firebaseio.com")) return makeJsonResponse(200, null);
      if (url.includes("keybase.io")) return makeJsonResponse(200, { them: [null] });
      if (url.includes("reddit.com")) return makeJsonResponse(404, {});
      throw new Error(`Unexpected URL: ${url}`);
    };
    const mockDns = {
      resolve4: async () => ["93.184.216.34"],
      resolve6: async () => [],
      resolveNs: async () => ["ns1.example.com"],
      resolveMx: async () => [{ exchange: "mail.example.com", priority: 10 }],
      resolveTxt: async () => [["v=spf1 -all"]],
      reverse: async (ip) => (ip === "93.184.216.34" ? ["edge.example.com"] : ["one.one.one.one"]),
    };

    const domRes = await osintLive.runLiveOsintLookup("example.com", { fetchFn: mockFetch, dnsImpl: mockDns });
    assert.equal(domRes.ok, true);
    assert.deepEqual(domRes.data.dns.ptr, [{ ip: "93.184.216.34", hostnames: ["edge.example.com"] }]);
    assert.ok(domRes.facts.some((f) => f.source === "reverse-dns" && f.text.includes("edge.example.com")));
    assert.ok(domRes.assets.some((a) => a.type === "ip" && a.value === "93.184.216.34" && a.pivotable === true));
    assert.ok(domRes.assets.some((a) => a.type === "subdomain" && a.value === "edge.example.com" && a.pivotable === true));
    assert.ok(domRes.assets.some((a) => a.type === "subdomain" && a.value === "portal.example.com" && a.pivotable === true));

    const ipRes = await osintLive.runLiveOsintLookup("1.1.1.1", { fetchFn: mockFetch, dnsImpl: mockDns });
    assert.equal(ipRes.ok, true);
    assert.ok(ipRes.facts.some((f) => f.source === "geo" && f.text.includes("AS13335")));
    assert.ok(ipRes.assets.some((a) => a.type === "asn" && a.value.includes("AS13335") && a.pivotable === false));
    assert.ok(ipRes.assets.some((a) => a.type === "subdomain" && a.value === "one.one.one.one" && a.pivotable === true));

    const userRes = await osintLive.runLiveOsintLookup("@torvalds", { fetchFn: mockFetch });
    assert.equal(userRes.ok, true);
    assert.ok(userRes.facts.some((f) => f.source === "profile" && f.text.includes("GitHub")));
    assert.ok(userRes.assets.some((a) => a.type === "profile" && a.value === "GitHub:torvalds" && a.pivotable === false));
  });

  it("embeds desktop OSINT workspace, ARTEX asset graph, evidence dossier, and command palette in index.html", () => {
    const htmlPath = path.resolve(__dirname, "../../index.html");
    const html = fs.readFileSync(htmlPath, "utf8");
    assert.match(html, /<title>[^<]*TEPEGÖZ/i);
    for (const token of [
      "osintDesktopInput",
      "osintGraphSvg",
      "osintEvidenceBar",
      "cmdPaletteOverlay",
      "/api/osint/lookup",
      "/api/audit",
      "/api/taint",
      "taint.active || taint.tainted",
      "e.ts || e.at || e.time",
    ]) {
      assert.ok(html.includes(token), `index.html missing ${token}`);
    }
  });

  it("never issues reverse PTR queries or pivotable assets for private/loopback/metadata A/AAAA records", async () => {
    const reverseCalls = [];
    const mockFetch = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify([]),
    });
    const mockDns = {
      resolve4: async () => ["127.0.0.1", "192.168.1.5", "10.0.0.1", "169.254.169.254", "93.184.216.34"],
      resolve6: async () => ["::1", "fe80::1"],
      resolveNs: async () => [],
      resolveMx: async () => [],
      resolveTxt: async () => [],
      reverse: async (ip) => {
        reverseCalls.push(ip);
        return ["edge.rebind.example"];
      },
    };

    const res = await osintLive.runLiveOsintLookup("rebind.example", { fetchFn: mockFetch, dnsImpl: mockDns });
    assert.equal(res.ok, true);
    assert.deepEqual(reverseCalls, ["93.184.216.34"]);
    assert.deepEqual(res.data.dns.ptr, [{ ip: "93.184.216.34", hostnames: ["edge.rebind.example"] }]);

    const ipAssets = res.assets.filter((a) => a.type === "ip");
    for (const priv of ["127.0.0.1", "192.168.1.5", "10.0.0.1", "169.254.169.254", "::1", "fe80::1"]) {
      const entry = ipAssets.find((a) => a.value === priv);
      assert.ok(entry, `Missing IP asset for ${priv}`);
      assert.equal(entry.pivotable, false, `Expected pivotable=false for ${priv}`);
    }
    const pubEntry = ipAssets.find((a) => a.value === "93.184.216.34");
    assert.ok(pubEntry);
    assert.equal(pubEntry.pivotable, true);
  });
});
