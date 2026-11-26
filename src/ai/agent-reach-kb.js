"use strict";

/**
 * Agent-Reach tarzı sıfır bağımlılıklı, salt-okunur (read-only) web ve platform
 * okuma motoru (`agent-reach-kb.js`).
 *
 * İlham alınan repo: https://github.com/Panniantong/Agent-Reach (MIT)
 * - PyPI üzerindeki sahte `agent-reach` paketini ASLA kullanmaz.
 * - Şifre, cookie veya oturum bilgisi istemez; tamamen salt-okunur çalışır.
 * - Her kanal için sıralı (ordered fallback) arka uçlar ve birleşik zarf (envelope)
 *   şeması (`{ schema_version: 1, ok, channel, action, backend, items, meta, error }`)
 *   döndürür.
 * - SSRF koruması (özel/loopback IP'ler, octal/hex/decimal IPv4, localhost, metadata
 *   ve URL kimlik bilgisi maskeleme) içerir.
 */

const net = require("net");
const { foldTurkish } = require("./memory");

const SCHEMA_VERSION = 1;
const USER_AGENT = "windows:argus-asistan:6.1 (agent-reach-read-only)";
const TIMEOUT_MS = 10000;
const CACHE_MS = 3 * 60 * 1000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const ANTIBOT_SCAN_BYTES = 4096;
const EXA_MCP_URL = "https://mcp.exa.ai/mcp";

const ERROR_CODES = Object.freeze({
  BAD_INPUT: "BAD_INPUT",
  NOT_FOUND: "NOT_FOUND",
  RATE_LIMITED: "RATE_LIMITED",
  PLATFORM_BLOCKED: "PLATFORM_BLOCKED",
  UPSTREAM_BROKEN: "UPSTREAM_BROKEN",
  TIMEOUT: "TIMEOUT",
});

const DEFAULT_HINTS = Object.freeze({
  BAD_INPUT: "Geçersiz argüman veya güvenli olmayan URL. Yalnızca herkese açık http(s) adresleri desteklenir.",
  NOT_FOUND: "İstenen içerik veya kayıt bulunamadı (HTTP 404).",
  RATE_LIMITED: "Platform istek sınırına (rate limit) ulaşıldı. Biraz bekleyip tekrar dene.",
  PLATFORM_BLOCKED: "Platform doğrulama / anti-bot (Cloudflare / CAPTCHA) engeli döndürdü.",
  UPSTREAM_BROKEN: "Hedef platform şu an yanıt vermiyor veya beklenmeyen veri döndürdü.",
  TIMEOUT: "Hedef platform zaman aşımına uğradı.",
});

const BLOCKED_HOSTS = new Set([
  "home.arpa",
  "instance-data",
  "internal",
  "ip6-localhost",
  "ip6-loopback",
  "lan",
  "local",
  "localdomain",
  "localhost",
  "metadata.google.internal",
]);

const BLOCKED_SUFFIXES = [
  ".home.arpa",
  ".internal",
  ".lan",
  ".local",
  ".localdomain",
  ".localhost",
];

const URL_CREDENTIALS_RE = /([A-Za-z][A-Za-z0-9+.\-]{0,19}:\/\/)[^/\s@]+@/g;
const BARE_USERINFO_RE = /(?<![A-Za-z0-9._%+\-])[^:/\s@]+:[^/\s@]+@(?=[A-Za-z0-9.\-\[])/g;
const URL_QUERY_SECRET_RE =
  /([?&#](?:access[_-]?token|auth[_-]?token|token|bearer|api[_-]?key|key|password|passwd|secret|signature|sig|session(?:id)?|cookie|credential)=)[^&#\s]*/gi;

const cache = new Map();

/**
 * URL içindeki kullanıcı:şifre bilgilerini ve hassas sorgu parametrelerini maskeler.
 */
function scrubUrlCredentials(text) {
  let scrubbed = String(text ?? "").replace(URL_CREDENTIALS_RE, "$1***@");
  scrubbed = scrubbed.replace(BARE_USERINFO_RE, "***@");
  return scrubbed.replace(URL_QUERY_SECRET_RE, "$1***");
}

/**
 * Standart noktalı, sekizlik (0177.0.0.1), onaltılık (0x7f000001) ve tek tam sayı
 * (2130706433 veya 127.1) IPv4 gösterimlerini DNS sorgusu yapmadan 32-bit tam sayıya çevirir.
 */
function parseIpv4LiteralToUint32(host) {
  const clean = String(host || "").trim();
  if (!clean || clean.includes(":")) return null;
  const parts = clean.split(".");
  if (parts.length > 4) return null;

  const nums = [];
  for (const part of parts) {
    if (!part) return null;
    let val;
    if (/^0x[0-9a-fA-F]+$/.test(part)) {
      val = Number.parseInt(part.slice(2), 16);
    } else if (/^0[0-7]+$/.test(part)) {
      val = Number.parseInt(part.slice(1), 8);
    } else if (/^\d+$/.test(part)) {
      val = Number.parseInt(part, 10);
    } else {
      return null;
    }
    if (!Number.isFinite(val) || val < 0) return null;
    nums.push(val);
  }

  if (nums.length === 1) {
    if (nums[0] > 0xffffffff) return null;
    return nums[0] >>> 0;
  }
  if (nums.length === 2) {
    if (nums[0] > 0xff || nums[1] > 0xffffff) return null;
    return ((nums[0] << 24) | nums[1]) >>> 0;
  }
  if (nums.length === 3) {
    if (nums[0] > 0xff || nums[1] > 0xff || nums[2] > 0xffff) return null;
    return ((nums[0] << 24) | (nums[1] << 16) | nums[2]) >>> 0;
  }
  if (nums.some((n) => n > 0xff)) return null;
  return ((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0;
}

function isGlobalIpv4Uint32(num) {
  const b0 = (num >>> 24) & 0xff;
  const b1 = (num >>> 16) & 0xff;
  const b2 = (num >>> 8) & 0xff;
  if (b0 === 0) return false; // 0.0.0.0/8
  if (b0 === 10) return false; // 10.0.0.0/8
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return false; // 100.64.0.0/10 CGNAT
  if (b0 === 127) return false; // 127.0.0.0/8 loopback
  if (b0 === 169 && b1 === 254) return false; // 169.254.0.0/16 link-local & cloud metadata
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return false; // 172.16.0.0/12
  if (b0 === 192 && b1 === 0 && (b2 === 0 || b2 === 2)) return false; // 192.0.0.0/24, 192.0.2.0/24
  if (b0 === 192 && b1 === 168) return false; // 192.168.0.0/16
  if (b0 === 198 && (b1 === 18 || b1 === 19)) return false; // 198.18.0.0/15 benchmark
  if (b0 === 198 && b1 === 51 && b2 === 100) return false; // 198.51.100.0/24
  if (b0 === 203 && b1 === 0 && b2 === 113) return false; // 203.0.113.0/24
  if (b0 >= 224) return false; // multicast & reserved (224.0.0.0/4, 240.0.0.0/4)
  return true;
}

function isGlobalIpv6(host) {
  const clean = String(host || "").replace(/^\[|\]$/g, "").toLowerCase();
  if (!net.isIPv6(clean)) return false;
  if (clean === "::" || clean === "::1") return false;
  if (clean.startsWith("fe8") || clean.startsWith("fe9") || clean.startsWith("fea") || clean.startsWith("feb")) {
    return false; // fe80::/10 link-local
  }
  if (clean.startsWith("fc") || clean.startsWith("fd")) return false; // fc00::/7 unique local
  if (clean.startsWith("ff")) return false; // ff00::/8 multicast
  if (clean.startsWith("2001:db8:") || clean.startsWith("2001:0db8:")) return false; // doc
  if (clean.startsWith("::ffff:")) {
    const v4Part = clean.slice(7);
    const v4Num = parseIpv4LiteralToUint32(v4Part);
    if (v4Num !== null) return isGlobalIpv4Uint32(v4Num);
    return false;
  }
  return true;
}

/**
 * Yalnızca herkese açık (public) HTTP/HTTPS URL'lerini kabul eder; SSRF vektörlerini reddeder.
 */
function normalizePublicHttpUrl(rawUrl) {
  const candidate = typeof rawUrl === "string" || typeof rawUrl === "number" ? String(rawUrl).trim() : "";
  if (!candidate || candidate.includes("\\")) {
    throw new Error("only public HTTP(S) URLs are allowed");
  }
  for (let i = 0; i < candidate.length; i++) {
    const code = candidate.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      throw new Error("only public HTTP(S) URLs are allowed");
    }
  }

  const withScheme = candidate.includes("://") ? candidate : `https://${candidate}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error("only public HTTP(S) URLs are allowed");
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") {
    throw new Error("only public HTTP(S) URLs are allowed");
  }
  if (parsed.username || parsed.password) {
    throw new Error("only public HTTP(S) URLs are allowed");
  }

  // Raw authority check against encoded characters or ambiguous hosts before URL normalization
  const rawAuthority = withScheme.split("://", 2)[1].split(/[/?#]/, 1)[0];
  if (!rawAuthority || rawAuthority.includes("@") || rawAuthority.includes("%") || rawAuthority.includes("\\")) {
    throw new Error("only public HTTP(S) URLs are allowed");
  }
  const rawHostOnly = rawAuthority.startsWith("[")
    ? rawAuthority.slice(0, rawAuthority.indexOf("]") + 1)
    : rawAuthority.split(":")[0];

  const host = (parsed.hostname || "").toLowerCase().replace(/\.$/, "");
  if (
    !host ||
    host.includes("%") ||
    BLOCKED_HOSTS.has(host) ||
    BLOCKED_SUFFIXES.some((s) => host.endsWith(s))
  ) {
    throw new Error("only public HTTP(S) URLs are allowed");
  }

  const rawV4 = parseIpv4LiteralToUint32(rawHostOnly.replace(/\.$/, ""));
  const parsedV4 = parseIpv4LiteralToUint32(host);
  if (rawV4 !== null || parsedV4 !== null) {
    const v4 = rawV4 !== null ? rawV4 : parsedV4;
    if (!isGlobalIpv4Uint32(v4)) {
      throw new Error("only public HTTP(S) URLs are allowed");
    }
    return parsed.toString();
  }

  if (host.startsWith("[") || net.isIPv6(host.replace(/^\[|\]$/g, ""))) {
    if (!isGlobalIpv6(host)) {
      throw new Error("only public HTTP(S) URLs are allowed");
    }
    return parsed.toString();
  }

  if (!host.includes(".")) {
    throw new Error("only public HTTP(S) URLs are allowed");
  }

  return parsed.toString();
}

function domainMatches(host, ...domains) {
  const normalizedHost = String(host || "").toLowerCase().replace(/^\.+|\.+$/g, "");
  if (!normalizedHost) return false;
  for (const domain of domains) {
    const allowed = String(domain || "").toLowerCase().replace(/^\.+|\.+$/g, "");
    if (normalizedHost === allowed || normalizedHost.endsWith(`.${allowed}`)) {
      return true;
    }
  }
  return false;
}

function hostMatches(url, ...domains) {
  try {
    const normalized = normalizePublicHttpUrl(url);
    const parsed = new URL(normalized);
    const host = (parsed.hostname || "").toLowerCase().replace(/\.$/, "");
    return domainMatches(host, ...domains);
  } catch {
    return false;
  }
}

function makeItem({ title = null, url = null, author = null, published_at = null, text = null, raw = null } = {}) {
  return {
    title: title || null,
    url: url || null,
    author: author || null,
    published_at: published_at || null,
    text: text || null,
    raw: raw ?? null,
  };
}

function unixToIso(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(Math.trunc(n) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function makeEnvelope({
  channel = null,
  action = null,
  backend = null,
  items = [],
  elapsed_ms = 0,
  attempts = [],
  error = null,
} = {}) {
  return {
    schema_version: SCHEMA_VERSION,
    ok: error === null,
    channel,
    action,
    backend: error === null ? backend : null,
    items: error === null ? items : [],
    meta: {
      elapsed_ms: Math.max(0, Math.round(Number(elapsed_ms) || 0)),
      attempts: Array.isArray(attempts) ? attempts : [],
    },
    error:
      error === null
        ? null
        : {
            code: error.code || ERROR_CODES.UPSTREAM_BROKEN,
            message: scrubUrlCredentials(error.message || "Bilinmeyen hata").slice(0, 400),
            hint: error.hint || DEFAULT_HINTS[error.code] || "",
          },
  };
}

function isAntibotPage(text) {
  const sample = String(text || "").slice(0, ANTIBOT_SCAN_BYTES).toLowerCase();
  const jinaCaptcha = sample.includes("warning:") && sample.includes("requiring captcha");
  const challengeStructure =
    sample.includes("title: just a moment...") ||
    sample.includes("## performing security verification") ||
    sample.includes("title: attention required! | cloudflare");
  const cloudflareBlock =
    sample.includes("title: attention required! | cloudflare") &&
    (sample.includes("ray id") || sample.includes("/cdn-cgi/challenge-platform/"));
  return (jinaCaptcha && challengeStructure) || cloudflareBlock;
}

const EXA_HEADER_RE = /^(Title|URL|Published|Author):\s*(.*)$/;
const EXA_LIMIT_RE =
  /\b429\b|rate[ _-]?limit|too many requests|\bquota\b|(?:usage|request|daily|monthly|free)[ _-]+limit|(?:credit|credits|balance).{0,40}(?:exhaust|deplet|insufficient|exceed|reach)|(?:out of|insufficient|exhausted).{0,20}credits?/i;

function parseExaText(text) {
  const items = [];
  const blocks = `\n${String(text || "").trim()}`.split(/\n(?=Title: )/);
  for (const rawBlock of blocks) {
    const block = rawBlock.trim();
    if (!block.startsWith("Title:")) continue;
    const fields = {};
    const body = [];
    const lines = block.split(/\r?\n/);
    let i = 0;
    while (i < lines.length) {
      const m = lines[i].match(EXA_HEADER_RE);
      if (!m) break;
      fields[m[1].toLowerCase()] = m[2].trim();
      i += 1;
    }
    for (; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === "Highlights:" || line.trim() === "Text:") continue;
      body.push(line);
    }
    const na = (v) => (v === undefined || v === null || v === "" || v === "N/A" ? null : v);
    items.push(
      makeItem({
        title: na(fields.title),
        url: na(fields.url),
        author: na(fields.author),
        published_at: na(fields.published),
        text: body.join("\n").trim(),
        raw: fields,
      })
    );
  }
  return items;
}

function parseJinaMarkdown(url, body) {
  const raw = String(body || "");
  const titleMatch = raw.match(/^Title:\s*(.*)$/m);
  const publishedMatch = raw.match(/^Published Time:\s*(.*)$/m);
  const content = raw.includes("Markdown Content:") ? raw.split("Markdown Content:", 2)[1] : raw;
  return makeItem({
    title: titleMatch ? titleMatch[1].trim() : null,
    url,
    published_at: publishedMatch ? publishedMatch[1].trim() : null,
    text: content.trim(),
  });
}

const VTT_TIME_RE =
  /^(?:\d{2,}:)?\d{2}:\d{2}\.\d{3}[ \t]+-->[ \t]+(?:\d{2,}:)?\d{2}:\d{2}\.\d{3}(?:[ \t]|$)/;
const HTML_TAG_RE = /<[^>]+>/g;

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&#x27;/gi, "'");
}

/**
 * WebVTT altyazı metninden zaman damgalarını, etiketleri ve ardışık otomatik-altyazı tekrarlarını temizler.
 */
function vttToText(vtt) {
  const out = [];
  let inCue = false;
  let blockStart = true;
  let metadata = false;
  for (const rawLine of String(vtt || "").split(/\r?\n/)) {
    const s = rawLine.trim();
    if (!s) {
      inCue = false;
      blockStart = true;
      metadata = false;
      continue;
    }
    if (blockStart) {
      blockStart = false;
      metadata =
        s === "NOTE" || s === "STYLE" || s === "REGION" || s.startsWith("NOTE ") || s.startsWith("NOTE\t");
    }
    if (metadata) continue;
    if (VTT_TIME_RE.test(s)) {
      inCue = true;
      continue;
    }
    if (!inCue) continue;
    const clean = decodeHtmlEntities(s.replace(HTML_TAG_RE, "")).trim();
    if (clean && (out.length === 0 || out[out.length - 1] !== clean)) {
      out.push(clean);
    }
  }
  return out.join("\n");
}

async function fetchWithTimeout(url, options = {}, fetchImpl = globalThis.fetch, timeoutMs = TIMEOUT_MS) {
  if (typeof fetchImpl !== "function") {
    throw Object.assign(new Error("fetch unavailable"), { code: ERROR_CODES.UPSTREAM_BROKEN });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      ...options,
      headers: {
        "User-Agent": USER_AGENT,
        ...(options.headers || {}),
      },
      signal: controller.signal,
    });
    return res;
  } catch (err) {
    if (err && (err.name === "AbortError" || /aborted|timeout/i.test(String(err.message)))) {
      throw Object.assign(new Error("upstream did not answer in time"), { code: ERROR_CODES.TIMEOUT });
    }
    throw Object.assign(new Error(`network error: ${err?.message || "unreachable"}`), {
      code: ERROR_CODES.UPSTREAM_BROKEN,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function readBoundedText(res, maxBytes = MAX_RESPONSE_BYTES) {
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw Object.assign(new Error(`response exceeds ${maxBytes} byte safety limit`), {
      code: ERROR_CODES.UPSTREAM_BROKEN,
    });
  }
  return text;
}

async function callExaMcp(toolName, args, fetchImpl, timeoutMs = TIMEOUT_MS) {
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: toolName, arguments: args },
  });
  const res = await fetchWithTimeout(
    EXA_MCP_URL,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: payload,
    },
    fetchImpl,
    timeoutMs
  );
  if (res.status === 429) {
    throw Object.assign(new Error("Exa HTTP 429"), { code: ERROR_CODES.RATE_LIMITED });
  }
  if (!res.ok) {
    throw Object.assign(new Error(`Exa HTTP ${res.status}`), { code: ERROR_CODES.UPSTREAM_BROKEN });
  }
  const raw = await readBoundedText(res);
  const dataLines = raw
    .split(/\r?\n/)
    .filter((ln) => ln.startsWith("data:"))
    .map((ln) => ln.slice(5).trim())
    .filter(Boolean);
  const jsonText = dataLines.length > 0 ? dataLines[dataLines.length - 1] : raw;
  let msg;
  try {
    msg = JSON.parse(jsonText);
  } catch {
    throw Object.assign(new Error("Exa returned unreadable JSON-RPC payload"), {
      code: ERROR_CODES.UPSTREAM_BROKEN,
    });
  }
  if (msg.error) {
    const errText = String(msg.error.message || JSON.stringify(msg.error));
    const rpcCode = msg.error.code;
    if (rpcCode === -32602 || rpcCode === "-32602") {
      throw Object.assign(new Error(`Exa rejected arguments: ${errText.slice(0, 200)}`), {
        code: ERROR_CODES.BAD_INPUT,
      });
    }
    if (rpcCode === 429 || rpcCode === "429" || EXA_LIMIT_RE.test(errText)) {
      throw Object.assign(new Error(`Exa rate limit: ${errText.slice(0, 200)}`), {
        code: ERROR_CODES.RATE_LIMITED,
      });
    }
    throw Object.assign(new Error(`Exa error: ${errText.slice(0, 200)}`), {
      code: ERROR_CODES.UPSTREAM_BROKEN,
    });
  }
  const result = msg.result || {};
  const contentList = Array.isArray(result.content) ? result.content : [];
  const text = contentList
    .filter((c) => c && c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
  if (result.isError) {
    if (EXA_LIMIT_RE.test(text)) {
      throw Object.assign(new Error(`Exa rate limit: ${text.slice(0, 200)}`), {
        code: ERROR_CODES.RATE_LIMITED,
      });
    }
    throw Object.assign(new Error(`Exa tool error: ${text.slice(0, 200)}`), {
      code: ERROR_CODES.UPSTREAM_BROKEN,
    });
  }
  return text;
}

// ── Kanal 1: Web (Exa Semantik Arama + Jina Reader -> Exa Okuma Yedekli) ──

async function webSearch({ query, limit = 5 }, { fetchImpl = globalThis.fetch } = {}) {
  const q = String(query || "").trim().slice(0, 300);
  if (!q) {
    throw Object.assign(new Error("missing required argument: query"), { code: ERROR_CODES.BAD_INPUT });
  }
  const n = Math.min(Math.max(1, Number(limit) || 5), 15);
  const text = await callExaMcp("web_search_exa", { query: q, objective: q, numResults: n }, fetchImpl);
  const items = parseExaText(text);
  if (!items.length) {
    throw Object.assign(new Error("Exa returned no recognizable search results"), {
      code: ERROR_CODES.UPSTREAM_BROKEN,
    });
  }
  return { backend: "exa", items: items.slice(0, n) };
}

async function jinaReadUrl(url, fetchImpl) {
  const jinaUrl = `https://r.jina.ai/${url}`;
  const res = await fetchWithTimeout(
    jinaUrl,
    { headers: { Accept: "text/plain" } },
    fetchImpl
  );
  if (res.status === 404) {
    throw Object.assign(new Error("HTTP 404"), { code: ERROR_CODES.NOT_FOUND });
  }
  if (res.status === 429) {
    throw Object.assign(new Error("Jina Reader HTTP 429"), { code: ERROR_CODES.RATE_LIMITED });
  }
  if (!res.ok) {
    throw Object.assign(new Error(`Jina Reader HTTP ${res.status}`), { code: ERROR_CODES.UPSTREAM_BROKEN });
  }
  const body = await readBoundedText(res);
  if (isAntibotPage(body)) {
    throw Object.assign(new Error("Jina Reader returned an anti-bot verification page"), {
      code: ERROR_CODES.PLATFORM_BLOCKED,
    });
  }
  if (!body.trim()) {
    throw Object.assign(new Error("Jina Reader returned empty body"), { code: ERROR_CODES.UPSTREAM_BROKEN });
  }
  return [parseJinaMarkdown(url, body)];
}

async function exaReadUrl(url, fetchImpl) {
  const text = await callExaMcp("web_fetch_exa", { urls: [url], maxCharacters: 20000 }, fetchImpl);
  const items = parseExaText(text);
  if (items.length > 0) {
    items[0].url = items[0].url || url;
    return items.slice(0, 1);
  }
  if (!text.trim()) {
    throw Object.assign(new Error("Exa returned no content"), { code: ERROR_CODES.UPSTREAM_BROKEN });
  }
  return [makeItem({ url, text: text.trim() })];
}

// ── Kanal 2: GitHub (Repo Arama, Repo/README ve Issue/PR Okuma) ──

const GITHUB_TARGET_RE =
  /^(?:https?:\/\/(?:www\.)?github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(?:issues|pull)\/(\d+))?\/?(?:[?#].*)?$/i;

function parseGithubTarget(target) {
  const m = String(target || "").trim().match(GITHUB_TARGET_RE);
  if (!m) {
    throw Object.assign(new Error("target must be owner/repo or a github.com repo/issue/PR link"), {
      code: ERROR_CODES.BAD_INPUT,
    });
  }
  return {
    owner: m[1],
    repo: m[2],
    number: m[3] ? Number(m[3]) : null,
  };
}

async function githubApiGet(path, { fetchImpl = globalThis.fetch, env = process.env, accept = "application/vnd.github+json" } = {}) {
  const headers = { Accept: accept };
  const token = env.GH_TOKEN || env.GITHUB_TOKEN || "";
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetchWithTimeout(`https://api.github.com${path}`, { headers }, fetchImpl);
  if (res.status === 404) {
    throw Object.assign(new Error("GitHub API returned HTTP 404"), { code: ERROR_CODES.NOT_FOUND });
  }
  if (res.status === 429 || (res.status === 403 && res.headers?.get?.("x-ratelimit-remaining") === "0")) {
    throw Object.assign(new Error("GitHub API rate limit"), { code: ERROR_CODES.RATE_LIMITED });
  }
  if (!res.ok) {
    throw Object.assign(new Error(`GitHub API HTTP ${res.status}`), { code: ERROR_CODES.UPSTREAM_BROKEN });
  }
  return readBoundedText(res);
}

function formatGithubRepoItem(repo, readmeText = null) {
  return makeItem({
    title: repo.full_name || null,
    url: repo.html_url || null,
    author: repo.owner?.login || null,
    published_at: repo.created_at || null,
    text: readmeText || repo.description || null,
    raw: {
      description: repo.description ?? null,
      stargazers_count: repo.stargazers_count ?? null,
      forks_count: repo.forks_count ?? null,
      language: repo.language ?? null,
      topics: repo.topics ?? [],
      pushed_at: repo.pushed_at ?? null,
      open_issues_count: repo.open_issues_count ?? null,
      archived: Boolean(repo.archived),
      license: repo.license?.spdx_id ?? null,
    },
  });
}

async function githubSearch({ query, limit = 5 }, opts = {}) {
  const q = String(query || "").trim().slice(0, 200);
  if (!q) {
    throw Object.assign(new Error("missing required argument: query"), { code: ERROR_CODES.BAD_INPUT });
  }
  const n = Math.min(Math.max(1, Number(limit) || 5), 15);
  const qs = new URLSearchParams({ q, per_page: String(n) });
  const raw = await githubApiGet(`/search/repositories?${qs.toString()}`, opts);
  const data = JSON.parse(raw);
  const items = (Array.isArray(data.items) ? data.items : []).slice(0, n).map((r) => formatGithubRepoItem(r));
  return { backend: "github-api", items };
}

async function githubRead({ target }, opts = {}) {
  const { owner, repo, number } = parseGithubTarget(target);
  if (number === null) {
    const infoRaw = await githubApiGet(`/repos/${owner}/${repo}`, opts);
    const info = JSON.parse(infoRaw);
    let readmeText = null;
    try {
      const readme = await githubApiGet(`/repos/${owner}/${repo}/readme`, {
        ...opts,
        accept: "application/vnd.github.raw",
      });
      readmeText = String(readme || "").slice(0, 12000);
    } catch (err) {
      if (err?.code !== ERROR_CODES.NOT_FOUND) throw err;
    }
    return { backend: "github-api", items: [formatGithubRepoItem(info, readmeText)] };
  }

  const issueRaw = await githubApiGet(`/repos/${owner}/${repo}/issues/${number}`, opts);
  const issue = JSON.parse(issueRaw);
  const commentsRaw = await githubApiGet(`/repos/${owner}/${repo}/issues/${number}/comments?per_page=30`, opts);
  const comments = JSON.parse(commentsRaw);
  const parts = [issue.body || ""];
  for (const c of Array.isArray(comments) ? comments : []) {
    parts.push(`\n@${c?.user?.login || ""}: ${c?.body || ""}`);
  }
  return {
    backend: "github-api",
    items: [
      makeItem({
        title: issue.title,
        url: issue.html_url,
        author: issue.user?.login || null,
        published_at: issue.created_at || null,
        text: parts.join("\n").trim(),
        raw: {
          state: issue.state,
          labels: (Array.isArray(issue.labels) ? issue.labels : []).map((l) => l?.name).filter(Boolean),
          comments: issue.comments,
          is_pull_request: Boolean(issue.pull_request),
        },
      }),
    ],
  };
}

// ── Kanal 3: V2EX (Gündem Başlıkları, Node ve Konu Okuma) ──

const V2EX_TOPIC_RE = /^(?:https?:\/\/)?(?:www\.)?v2ex\.com\/t\/(\d+)/i;

function parseV2exTopicId(target) {
  const t = String(target || "").trim();
  if (/^\d+$/.test(t)) return Number(t);
  const m = t.match(V2EX_TOPIC_RE);
  if (m) return Number(m[1]);
  throw Object.assign(new Error("target must be a V2EX topic link (https://www.v2ex.com/t/<id>) or id"), {
    code: ERROR_CODES.BAD_INPUT,
  });
}

function formatV2exTopicItem(topic, customText = null, customRaw = null) {
  return makeItem({
    title: topic?.title || null,
    url: topic?.url || null,
    author: topic?.member?.username || null,
    published_at: unixToIso(topic?.created),
    text: customText !== null ? customText : topic?.content || null,
    raw: customRaw !== null ? customRaw : topic,
  });
}

async function v2exGetJson(path, fetchImpl) {
  const res = await fetchWithTimeout(`https://www.v2ex.com${path}`, {}, fetchImpl);
  if (res.status === 404) {
    throw Object.assign(new Error("V2EX HTTP 404"), { code: ERROR_CODES.NOT_FOUND });
  }
  if (res.status === 429) {
    throw Object.assign(new Error("V2EX HTTP 429"), { code: ERROR_CODES.RATE_LIMITED });
  }
  if (!res.ok) {
    throw Object.assign(new Error(`V2EX HTTP ${res.status}`), { code: ERROR_CODES.UPSTREAM_BROKEN });
  }
  const text = await readBoundedText(res);
  return JSON.parse(text);
}

async function v2exHot({ limit = 8 } = {}, { fetchImpl = globalThis.fetch } = {}) {
  const n = Math.min(Math.max(1, Number(limit) || 8), 20);
  const data = await v2exGetJson("/api/topics/hot.json", fetchImpl);
  const items = (Array.isArray(data) ? data : []).slice(0, n).map((t) => formatV2exTopicItem(t));
  return { backend: "v2ex-api", items };
}

async function v2exRead({ target }, { fetchImpl = globalThis.fetch } = {}) {
  const id = parseV2exTopicId(target);
  const data = await v2exGetJson(`/api/topics/show.json?id=${id}`, fetchImpl);
  const topic = Array.isArray(data) && data.length ? data[0] : data;
  if (!topic || typeof topic !== "object" || !topic.id) {
    throw Object.assign(new Error(`V2EX topic not found: ${id}`), { code: ERROR_CODES.NOT_FOUND });
  }
  const repliesData = await v2exGetJson(`/api/replies/show.json?topic_id=${id}&page=1`, fetchImpl);
  const replies = Array.isArray(repliesData) ? repliesData : [];
  const lines = [topic.content || ""];
  for (const r of replies.slice(0, 25)) {
    lines.push(`\n@${r?.member?.username || ""}: ${r?.content || ""}`);
  }
  return {
    backend: "v2ex-api",
    items: [formatV2exTopicItem(topic, lines.join("\n").trim(), { topic, replies })],
  };
}

// ── Birleşik Çalıştırıcı (Ordered Fallback Dispatcher) ──

const CHANNELS = Object.freeze({
  web: {
    name: "web",
    level: "default",
    description: "Web semantik arama (Exa) ve temiz Markdown sayfa okuma (Jina Reader -> Exa yedekli)",
    actions: ["search", "read"],
  },
  github: {
    name: "github",
    level: "default",
    description: "GitHub repo arama, README ve Issue/PR tartışma okuma",
    actions: ["search", "read"],
  },
  v2ex: {
    name: "v2ex",
    level: "default",
    description: "V2EX teknoloji topluluğu popüler konular ve başlık okuma",
    actions: ["hot", "read"],
  },
});

function detectChannelForUrl(rawUrl) {
  if (hostMatches(rawUrl, "github.com")) return "github";
  if (hostMatches(rawUrl, "v2ex.com")) return "v2ex";
  return "web";
}

/**
 * Agent-Reach birleşik eylem çalıştırıcısı.
 * Her zaman `{ schema_version: 1, ok, channel, action, backend, items, meta, error }` döndürür.
 */
async function runReachAction(channelName, actionName, params = {}, options = {}) {
  const started = Date.now();
  const elapsed = () => Date.now() - started;
  const ch = String(channelName || "").trim().toLowerCase();
  const act = String(actionName || "").trim().toLowerCase();
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const env = options.env || process.env;

  if (ch === "auto" && act === "read") {
    let normalized;
    try {
      normalized = normalizePublicHttpUrl(params?.target || params?.url);
    } catch (err) {
      return makeEnvelope({
        channel: "web",
        action: "read",
        elapsed_ms: elapsed(),
        error: { code: ERROR_CODES.BAD_INPUT, message: err.message },
      });
    }
    const detected = detectChannelForUrl(normalized);
    return runReachAction(detected, "read", { target: normalized }, options);
  }

  if (!Object.hasOwn(CHANNELS, ch)) {
    return makeEnvelope({
      channel: ch || null,
      action: act || null,
      elapsed_ms: elapsed(),
      error: {
        code: ERROR_CODES.BAD_INPUT,
        message: `unknown channel: ${ch}; valid: ${Object.keys(CHANNELS).join(", ")}`,
      },
    });
  }

  const cacheKey = JSON.stringify([ch, act, params]);
  const cached = cache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_MS) {
    return cached.value;
  }

  const attempts = [];
  let envelope;

  try {
    if (ch === "web" && act === "search") {
      const res = await webSearch(params, { fetchImpl });
      attempts.push({ backend: res.backend, result: "ok" });
      envelope = makeEnvelope({
        channel: "web",
        action: "search",
        backend: res.backend,
        items: res.items,
        elapsed_ms: elapsed(),
        attempts,
      });
    } else if (ch === "web" && act === "read") {
      let url;
      try {
        url = normalizePublicHttpUrl(params?.target || params?.url);
      } catch (err) {
        return makeEnvelope({
          channel: "web",
          action: "read",
          elapsed_ms: elapsed(),
          error: { code: ERROR_CODES.BAD_INPUT, message: err.message },
        });
      }
      // Sıralı arka uç: 1. Jina Reader -> 2. Exa web_fetch_exa
      try {
        const items = await jinaReadUrl(url, fetchImpl);
        attempts.push({ backend: "jina", result: "ok" });
        envelope = makeEnvelope({
          channel: "web",
          action: "read",
          backend: "jina",
          items,
          elapsed_ms: elapsed(),
          attempts,
        });
      } catch (jinaErr) {
        const jinaCode = jinaErr?.code || ERROR_CODES.UPSTREAM_BROKEN;
        attempts.push({ backend: "jina", result: jinaCode, message: jinaErr.message });
        if (jinaCode === ERROR_CODES.NOT_FOUND || jinaCode === ERROR_CODES.BAD_INPUT) {
          throw jinaErr;
        }
        const items = await exaReadUrl(url, fetchImpl);
        attempts.push({ backend: "exa", result: "ok" });
        envelope = makeEnvelope({
          channel: "web",
          action: "read",
          backend: "exa",
          items,
          elapsed_ms: elapsed(),
          attempts,
        });
      }
    } else if (ch === "github" && act === "search") {
      const res = await githubSearch(params, { fetchImpl, env });
      attempts.push({ backend: res.backend, result: "ok" });
      envelope = makeEnvelope({
        channel: "github",
        action: "search",
        backend: res.backend,
        items: res.items,
        elapsed_ms: elapsed(),
        attempts,
      });
    } else if (ch === "github" && act === "read") {
      const res = await githubRead({ target: params?.target || params?.url }, { fetchImpl, env });
      attempts.push({ backend: res.backend, result: "ok" });
      envelope = makeEnvelope({
        channel: "github",
        action: "read",
        backend: res.backend,
        items: res.items,
        elapsed_ms: elapsed(),
        attempts,
      });
    } else if (ch === "v2ex" && act === "hot") {
      const res = await v2exHot(params, { fetchImpl });
      attempts.push({ backend: res.backend, result: "ok" });
      envelope = makeEnvelope({
        channel: "v2ex",
        action: "hot",
        backend: res.backend,
        items: res.items,
        elapsed_ms: elapsed(),
        attempts,
      });
    } else if (ch === "v2ex" && act === "read") {
      const res = await v2exRead({ target: params?.target || params?.url }, { fetchImpl });
      attempts.push({ backend: res.backend, result: "ok" });
      envelope = makeEnvelope({
        channel: "v2ex",
        action: "read",
        backend: res.backend,
        items: res.items,
        elapsed_ms: elapsed(),
        attempts,
      });
    } else {
      return makeEnvelope({
        channel: ch,
        action: act,
        elapsed_ms: elapsed(),
        error: {
          code: ERROR_CODES.BAD_INPUT,
          message: `unknown action '${act}' for ${ch}; valid: ${CHANNELS[ch].actions.join(", ")}`,
        },
      });
    }
  } catch (err) {
    const code = err?.code || ERROR_CODES.UPSTREAM_BROKEN;
    if (attempts.length === 0 || attempts[attempts.length - 1].result === "ok") {
      attempts.push({ backend: ch, result: code, message: err?.message || "error" });
    }
    return makeEnvelope({
      channel: ch,
      action: act,
      elapsed_ms: elapsed(),
      attempts,
      error: { code, message: err?.message || "Reach operation failed" },
    });
  }

  if (envelope && envelope.ok) {
    cache.set(cacheKey, { at: Date.now(), value: envelope });
  }
  return envelope;
}

// ── Niyet Ayrıştırma ve Jarvis Beyin Entegrasyonu ──

const URL_IN_TEXT_RE = /https?:\/\/[^\s"'`<>)\]]+/i;
const READ_VERB_RE =
  /\b(oku|okur|okusana|ozetle|özetle|incele|icinde\s+ne|içinde\s+ne|ne\s+yaziyor|ne\s+yazıyor|icerigi|içeriği|metni|acikla|açıkla|agent[\s-]*reach)\b/i;
const WEB_SEARCH_VERB_RE =
  /\b(web[\s']*de\s+ara|internette\s+ara|agent[\s-]*reach\s+ile\s+ara|exa\s+ile\s+ara|web\s+aramasi|web\s+araması)\b/i;
const OPEN_ONLY_RE = /\b(tarayicida\s+ac|tarayıcıda\s+aç|sekmede\s+ac|sekmede\s+aç)\b/i;

function isAgentReachQuery(text) {
  const raw = String(text || "").trim();
  if (!raw) return false;
  if (OPEN_ONLY_RE.test(raw)) return false;
  if (WEB_SEARCH_VERB_RE.test(raw)) return true;
  const urlMatch = raw.match(URL_IN_TEXT_RE);
  if (urlMatch) {
    try {
      normalizePublicHttpUrl(urlMatch[0]);
      if (READ_VERB_RE.test(raw) || hostMatches(urlMatch[0], "github.com", "v2ex.com")) {
        return true;
      }
    } catch {
      return false;
    }
  }
  if (/\bv2ex\b/i.test(raw) && /\b(gundem|gündem|populer|popüler|hot|baslik|başlık|neler)\b/i.test(raw)) {
    return true;
  }
  return false;
}

function parseAgentReachIntent(text) {
  const raw = String(text || "").trim();
  const urlMatch = raw.match(URL_IN_TEXT_RE);
  if (urlMatch) {
    try {
      const url = normalizePublicHttpUrl(urlMatch[0]);
      const channel = detectChannelForUrl(url);
      return { channel, action: "read", params: { target: url } };
    } catch {
      // fall through
    }
  }
  if (/\bv2ex\b/i.test(raw)) {
    return { channel: "v2ex", action: "hot", params: { limit: 6 } };
  }
  const query = raw
    .replace(WEB_SEARCH_VERB_RE, " ")
    .replace(/\b(agent[\s-]*reach|exa|jina|lütfen|lutfen|bana|jarvis|argus)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  return { channel: "web", action: "search", params: { query: query || raw.slice(0, 200), limit: 5 } };
}

function buildPromptContext(envelope) {
  if (!envelope) return "";
  if (!envelope.ok) {
    return `Agent-Reach Canlı Sonuç (${envelope.channel}/${envelope.action}): alınamadı — [${envelope.error?.code}] ${envelope.error?.message}. Kullanıcıya bunu kısaca söyle; içerik uydurma.`;
  }
  const items = Array.isArray(envelope.items) ? envelope.items.slice(0, 6) : [];
  if (items.length === 0) {
    return `Agent-Reach Canlı Sonuç (${envelope.channel}/${envelope.action}, ${envelope.backend}): sonuç bulunamadı.`;
  }
  const lines = items.map((it, idx) => {
    const title = it.title ? `${it.title}` : it.url || `Kayıt ${idx + 1}`;
    const snippet = String(it.text || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 420);
    return `${idx + 1}. ${title}${it.url ? ` (${it.url})` : ""}${snippet ? ` — ${snippet}` : ""}`;
  });
  return (
    `Agent-Reach Canlı Sonuçları (${envelope.channel}/${envelope.action} • arka uç: ${envelope.backend} • ${items.length} kayıt):\n` +
    lines.join("\n") +
    "\nKurallar: Yalnızca bu doğrulanmış içeriğe dayanarak Türkçe özetle. Okunmayan kısmı uydurma."
  );
}

function formatReachFallbackReply(envelope) {
  if (!envelope) return "";
  if (!envelope.ok) {
    return `Agent-Reach (${envelope.channel}/${envelope.action}) erişemedi: [${envelope.error?.code}] ${envelope.error?.message}`;
  }
  if (!envelope.items || envelope.items.length === 0) {
    return `Agent-Reach (${envelope.channel}/${envelope.action}) için sonuç bulunamadı.`;
  }
  if (envelope.action === "read" && envelope.items.length === 1) {
    const item = envelope.items[0];
    const head = item.title ? `${item.title} (${item.url || envelope.channel})` : item.url || envelope.channel;
    const snippet = String(item.text || "").replace(/\s+/g, " ").trim().slice(0, 500);
    return `Agent-Reach [${envelope.backend}] Okuma Özeti — ${head}:\n${snippet || "(Metin içeriği boş)"}`;
  }
  return (
    `Agent-Reach [${envelope.channel}/${envelope.backend}] sonuçları:\n` +
    envelope.items
      .slice(0, 5)
      .map((it, i) => `${i + 1}. ${it.title || it.url || "Kayıt"}${it.url ? ` — ${it.url}` : ""}`)
      .join("\n")
  );
}

function _resetForTests() {
  cache.clear();
}

module.exports = {
  SCHEMA_VERSION,
  ERROR_CODES,
  CHANNELS,
  scrubUrlCredentials,
  parseIpv4LiteralToUint32,
  normalizePublicHttpUrl,
  domainMatches,
  hostMatches,
  isAntibotPage,
  parseExaText,
  parseJinaMarkdown,
  vttToText,
  parseGithubTarget,
  parseV2exTopicId,
  detectChannelForUrl,
  runReachAction,
  isAgentReachQuery,
  parseAgentReachIntent,
  buildPromptContext,
  formatReachFallbackReply,
  _resetForTests,
};
