"use strict";

/**
 * Zero-dependency, SSRF-safe, read-only Live OSINT Lookup engine (`osint-live.js`).
 *
 * Strictly queries hardcoded public OSINT APIs (RDAP, ipwho.is, crt.sh, Wayback,
 * Gravatar, NVD, GitHub/GitLab/HN/Keybase/Reddit) and Node `dns.promises`.
 * Never issues HTTP requests directly to arbitrary user-supplied target hosts.
 */

const crypto = require("crypto");
const dns = require("dns");
const net = require("net");
const agentReachKb = require("./agent-reach-kb");
const osintKb = require("./osint-kb");

const DEFAULT_TIMEOUT_MS = 6000;
const MAX_RESPONSE_BYTES = 512 * 1024;
const CACHE_TTL_MS = 2 * 60 * 1000;
const MAX_CACHE_ENTRIES = 100;
const USER_AGENT = "windows:tepegoz-osint:6.3 (read-only)";

const CVE_RE = /^CVE-\d{4}-\d{4,7}$/i;
const EMAIL_RE = /^[a-zA-Z0-9._%+-]+@([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)$/;
const USERNAME_HANDLE_RE = /^[a-zA-Z0-9._-]{2,39}$/;
const DOMAIN_RE = /^(?:[a-zA-Z0-9-]{1,63}\.)+[a-zA-Z]{2,24}$/;
const INTERNAL_SINGLE_HOSTS = new Set([
  "localhost",
  "ip6-localhost",
  "ip6-loopback",
  "internal",
  "local",
  "lan",
  "instance-data",
]);

const liveCache = new Map();

function uint32ToIpv4(num) {
  return [
    (num >>> 24) & 0xff,
    (num >>> 16) & 0xff,
    (num >>> 8) & 0xff,
    num & 0xff,
  ].join(".");
}

function classifyIpCandidate(clean, isIpv6Bracketed = false) {
  const hostForUrl = isIpv6Bracketed ? `[${clean}]` : clean;
  try {
    const normalized = agentReachKb.normalizePublicHttpUrl(`http://${hostForUrl}`);
    const parsed = new URL(normalized);
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
    const v4 = agentReachKb.parseIpv4LiteralToUint32(hostname);
    return {
      type: "ip",
      value: v4 !== null ? uint32ToIpv4(v4) : hostname.toLowerCase(),
    };
  } catch {
    return {
      type: "blocked",
      error: "Yalnızca herkese açık (public) IP ve alan adları sorgulanabilir.",
    };
  }
}

function isPublicIp(ip) {
  const clean = String(ip || "").trim();
  if (!clean) return false;
  return classifyIpCandidate(clean, net.isIPv6(clean)).type === "ip";
}

function classifyTarget(rawInput, forcedType = "") {
  const clean = typeof rawInput === "string" || typeof rawInput === "number"
    ? String(rawInput).trim()
    : "";
  const forced = typeof forcedType === "string" ? forcedType.trim().toLowerCase() : "";

  if (!clean) {
    return { type: "invalid", error: "Hedef veya sorgu boş olamaz." };
  }
  if (/[\u0000-\u001f\u007f]/.test(clean)) {
    return { type: "invalid", error: "Geçersiz kontrol karakteri içeriyor." };
  }

  if (forced === "query") {
    const bareCandidate = clean.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  if (INTERNAL_SINGLE_HOSTS.has(bareCandidate)) {
    return {
      type: "blocked",
      error: "Yalnızca herkese açık (public) IP ve alan adları sorgulanabilir.",
    };
  }

  return { type: "query", value: clean.slice(0, 300) };
  }

  if (forced === "cve" || (!forced && CVE_RE.test(clean))) {
    if (!CVE_RE.test(clean)) {
      return { type: "invalid", error: "Geçerli CVE formatı: CVE-YYYY-NNNN" };
    }
    return { type: "cve", value: clean.toUpperCase() };
  }

  if (forced === "email" || (!forced && EMAIL_RE.test(clean))) {
    const m = clean.match(EMAIL_RE);
    if (!m) {
      return { type: "invalid", error: "Geçerli bir e-posta adresi girin." };
    }
    const domainPart = m[1].toLowerCase();
    try {
      const normalized = agentReachKb.normalizePublicHttpUrl(`https://${domainPart}`);
      const host = new URL(normalized).hostname.toLowerCase().replace(/\.$/, "");
      if (!DOMAIN_RE.test(host)) {
        return {
          type: "blocked",
          error: "Yalnızca herkese açık (public) e-posta alan adları sorgulanabilir.",
        };
      }
      return { type: "email", value: clean.toLowerCase(), domain: host };
    } catch {
      return {
        type: "blocked",
        error: "Yalnızca herkese açık (public) e-posta alan adları sorgulanabilir.",
      };
    }
  }

  const userPrefixMatch = clean.match(/^(?:@|(?:username|user|kullanici)\s*:\s*@?)([a-zA-Z0-9._-]{2,39})$/i);
  if (forced === "username" || (!forced && userPrefixMatch)) {
    const handle = userPrefixMatch
      ? userPrefixMatch[1]
      : clean.replace(/^@/, "");
    if (!USERNAME_HANDLE_RE.test(handle)) {
      return { type: "invalid", error: "Geçerli kullanıcı adı 2-39 karakter (harf, rakam, ., _, -) olmalıdır." };
    }
    return { type: "username", value: handle };
  }

  const unbracketed = clean.replace(/^\[|\]$/g, "");
  const isIpLiteral =
    agentReachKb.parseIpv4LiteralToUint32(clean) !== null ||
    net.isIP(unbracketed) !== 0;
  if (forced === "ip" || (!forced && isIpLiteral)) {
    const isV6 = net.isIPv6(unbracketed);
    if (!isV6 && agentReachKb.parseIpv4LiteralToUint32(clean) === null && !net.isIPv4(clean)) {
      return { type: "invalid", error: "Geçerli bir IPv4 veya IPv6 adresi girin." };
    }
    return classifyIpCandidate(unbracketed, isV6);
  }

  const hasHttpScheme = /^https?:\/\//i.test(clean);
  const looksLikeDomain = hasHttpScheme || DOMAIN_RE.test(clean.replace(/\.$/, ""));
  if (forced === "domain" || (!forced && looksLikeDomain)) {
    try {
      const normalized = agentReachKb.normalizePublicHttpUrl(clean);
      const parsed = new URL(normalized);
      const host = (parsed.hostname || "").toLowerCase().replace(/\.$/, "");
      const bareHost = host.replace(/^\[|\]$/g, "");
      if (agentReachKb.parseIpv4LiteralToUint32(bareHost) !== null || net.isIP(bareHost) !== 0) {
        return classifyIpCandidate(bareHost, net.isIPv6(bareHost));
      }
      if (!DOMAIN_RE.test(host)) {
        return { type: "invalid", error: "Geçerli bir alan adı girin." };
      }
      return { type: "domain", value: host };
    } catch {
      return {
        type: "blocked",
        error: "Yalnızca herkese açık (public) IP ve alan adları sorgulanabilir.",
      };
    }
  }

  const bareCandidate = clean.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  if (INTERNAL_SINGLE_HOSTS.has(bareCandidate)) {
    return {
      type: "blocked",
      error: "Yalnızca herkese açık (public) IP ve alan adları sorgulanabilir.",
    };
  }

  return { type: "query", value: clean.slice(0, 300) };
}

function withTimeout(promise, timeoutMs, label = "timeout") {
  let timer = null;
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error(label);
      err.code = "TIMEOUT";
      reject(err);
    }, timeoutMs);
    Promise.resolve(promise).then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function readResponseTextCapped(res, maxBytes = MAX_RESPONSE_BYTES) {
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        if (total + buf.length > maxBytes) {
          const sliceLen = maxBytes - total;
          if (sliceLen > 0) chunks.push(buf.subarray(0, sliceLen));
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(buf);
        total += buf.length;
      }
    } finally {
      reader.releaseLock?.();
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  if (typeof res.text === "function") {
    const txt = await res.text();
    const buf = Buffer.from(String(txt || ""), "utf8");
    return buf.length > maxBytes ? buf.subarray(0, maxBytes).toString("utf8") : buf.toString("utf8");
  }
  if (typeof res.json === "function") {
    return JSON.stringify(await res.json());
  }
  return "";
}

async function fetchJsonCapped(url, { fetchFn = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = MAX_RESPONSE_BYTES, headers = {} } = {}) {
  if (typeof fetchFn !== "function") {
    return { ok: false, status: 0, error: "Fetch API kullanilamiyor." };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": USER_AGENT,
        ...headers,
      },
      signal: controller.signal,
    });
    if (!res || !res.ok) {
      return {
        ok: false,
        status: Number(res?.status || 0),
        error: `HTTP ${res?.status || 0}`,
      };
    }
    const text = await readResponseTextCapped(res, maxBytes);
    if (!text.trim()) {
      return { ok: false, status: res.status, error: "Bos yanit" };
    }
    try {
      return { ok: true, status: res.status, data: JSON.parse(text) };
    } catch {
      // Fallback if response was truncated at maxBytes (e.g., very large crt.sh JSON array)
      if (text.trim().startsWith("[")) {
        const lastObjEnd = text.lastIndexOf("},");
        if (lastObjEnd > 0) {
          try {
            return { ok: true, status: res.status, data: JSON.parse(`${text.slice(0, lastObjEnd + 1)}]`), truncated: true };
          } catch {
            // ignore
          }
        }
      }
      return { ok: false, status: res.status, error: "Gecersiz JSON yaniti" };
    }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err?.name === "AbortError" ? "Zaman asimi" : String(err?.message || "Ag hatasi"),
    };
  } finally {
    clearTimeout(timer);
  }
}

function pickRdapEventDate(events, actionName) {
  if (!Array.isArray(events)) return null;
  const hit = events.find((e) => String(e?.eventAction || "").toLowerCase() === actionName);
  return hit?.eventDate ? String(hit.eventDate) : null;
}

function pickRdapRegistrar(entities) {
  if (!Array.isArray(entities)) return null;
  for (const ent of entities) {
    const roles = Array.isArray(ent?.roles) ? ent.roles.map((r) => String(r).toLowerCase()) : [];
    if (!roles.includes("registrar")) continue;
    const vcard = Array.isArray(ent?.vcardArray?.[1]) ? ent.vcardArray[1] : [];
    const fn = vcard.find((row) => Array.isArray(row) && row[0] === "fn");
    if (fn && typeof fn[3] === "string" && fn[3].trim()) return fn[3].trim();
    if (typeof ent.handle === "string" && ent.handle.trim()) return ent.handle.trim();
  }
  return null;
}

async function lookupIp(ip, { fetchFn, dnsImpl, timeoutMs }) {
  const [rdapRes, geoRes, ptrRes] = await Promise.allSettled([
    fetchJsonCapped(`https://rdap.org/ip/${encodeURIComponent(ip)}`, { fetchFn, timeoutMs }),
    fetchJsonCapped(`https://ipwho.is/${encodeURIComponent(ip)}`, { fetchFn, timeoutMs }),
    withTimeout(dnsImpl.reverse(ip), timeoutMs, "DNS PTR timeout"),
  ]);

  const rdapRaw = rdapRes.status === "fulfilled" ? rdapRes.value : { ok: false, error: rdapRes.reason?.message };
  const rdap = rdapRaw.ok && rdapRaw.data
    ? {
        ok: true,
        handle: rdapRaw.data.handle || null,
        name: rdapRaw.data.name || null,
        country: rdapRaw.data.country || null,
        startAddress: rdapRaw.data.startAddress || null,
        endAddress: rdapRaw.data.endAddress || null,
        status: Array.isArray(rdapRaw.data.status) ? rdapRaw.data.status : [],
        registration: pickRdapEventDate(rdapRaw.data.events, "registration"),
        lastChanged: pickRdapEventDate(rdapRaw.data.events, "last changed"),
      }
    : { ok: false, error: rdapRaw.error || "RDAP alinamadi" };

  const geoRaw = geoRes.status === "fulfilled" ? geoRes.value : { ok: false, error: geoRes.reason?.message };
  const geo = geoRaw.ok && geoRaw.data && geoRaw.data.success !== false
    ? {
        ok: true,
        country: geoRaw.data.country || null,
        countryCode: geoRaw.data.country_code || null,
        region: geoRaw.data.region || null,
        city: geoRaw.data.city || null,
        asn: geoRaw.data.connection?.asn ?? null,
        org: geoRaw.data.connection?.org || null,
        isp: geoRaw.data.connection?.isp || null,
        timezone: geoRaw.data.timezone?.id || null,
      }
    : { ok: false, error: geoRaw.data?.message || geoRaw.error || "Konum/ASN alinamadi" };

  const ptr = ptrRes.status === "fulfilled" && Array.isArray(ptrRes.value)
    ? { ok: true, hostnames: ptrRes.value.slice(0, 5) }
    : { ok: false, hostnames: [], error: ptrRes.reason?.message || "PTR kaydi yok" };

  const summaryLines = [];
  if (geo.ok) {
    const loc = [geo.country, geo.region, geo.city].filter(Boolean).join(" / ");
    const netLabel = [geo.asn ? `AS${geo.asn}` : "", geo.org || geo.isp].filter(Boolean).join(" · ");
    summaryLines.push(`Konum & Ağ: ${loc || "-"} | ${netLabel || "-"}`);
  }
  if (rdap.ok) {
    summaryLines.push(`RDAP: ${rdap.name || rdap.handle || "-"} (${rdap.startAddress || "?"} - ${rdap.endAddress || "?"}) [${rdap.country || "-"}]`);
  }
  if (ptr.ok && ptr.hostnames.length > 0) {
    summaryLines.push(`Ters DNS (PTR): ${ptr.hostnames.join(", ")}`);
  }

  return {
    data: { rdap, geo, ptr },
    summaryLines,
  };
}

async function resolveMailPosture(domain, dnsImpl, timeoutMs) {
  const [mxRes, txtRes, dmarcRes] = await Promise.allSettled([
    withTimeout(dnsImpl.resolveMx(domain), timeoutMs, "MX timeout"),
    withTimeout(dnsImpl.resolveTxt(domain), timeoutMs, "TXT timeout"),
    withTimeout(dnsImpl.resolveTxt(`_dmarc.${domain}`), timeoutMs, "DMARC timeout"),
  ]);

  const mx = mxRes.status === "fulfilled" && Array.isArray(mxRes.value)
    ? mxRes.value
        .slice()
        .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
        .slice(0, 8)
        .map((m) => `${m.exchange} (pri:${m.priority})`)
    : [];

  const txtRecords = txtRes.status === "fulfilled" && Array.isArray(txtRes.value)
    ? txtRes.value.map((chunks) => (Array.isArray(chunks) ? chunks.join("") : String(chunks)))
    : [];
  const spf = txtRecords.find((r) => /^v=spf1\b/i.test(r.trim())) || null;

  const dmarcRecords = dmarcRes.status === "fulfilled" && Array.isArray(dmarcRes.value)
    ? dmarcRes.value.map((chunks) => (Array.isArray(chunks) ? chunks.join("") : String(chunks)))
    : [];
  const dmarc = dmarcRecords.find((r) => /^v=DMARC1\b/i.test(r.trim())) || null;

  return { mx, spf, dmarc };
}

async function lookupDomain(domain, { fetchFn, dnsImpl, timeoutMs }) {
  const [aRes, aaaaRes, nsRes, mailRes, rdapRes, crtRes, wbRes] = await Promise.allSettled([
    withTimeout(dnsImpl.resolve4(domain), timeoutMs, "A timeout"),
    withTimeout(dnsImpl.resolve6(domain), timeoutMs, "AAAA timeout"),
    withTimeout(dnsImpl.resolveNs(domain), timeoutMs, "NS timeout"),
    resolveMailPosture(domain, dnsImpl, timeoutMs),
    fetchJsonCapped(`https://rdap.org/domain/${encodeURIComponent(domain)}`, { fetchFn, timeoutMs }),
    fetchJsonCapped(`https://crt.sh/?q=%25.${encodeURIComponent(domain)}&output=json`, { fetchFn, timeoutMs, maxBytes: MAX_RESPONSE_BYTES }),
    fetchJsonCapped(`https://archive.org/wayback/available?url=${encodeURIComponent(domain)}`, { fetchFn, timeoutMs }),
  ]);

  const dnsData = {
    a: aRes.status === "fulfilled" && Array.isArray(aRes.value) ? aRes.value.slice(0, 10) : [],
    aaaa: aaaaRes.status === "fulfilled" && Array.isArray(aaaaRes.value) ? aaaaRes.value.slice(0, 6) : [],
    ns: nsRes.status === "fulfilled" && Array.isArray(nsRes.value) ? nsRes.value.slice(0, 8) : [],
    ...(mailRes.status === "fulfilled" ? mailRes.value : { mx: [], spf: null, dmarc: null }),
    ptr: [],
  };

  if (dnsImpl && typeof dnsImpl.reverse === "function") {
    const ptrTargets = [...dnsData.a, ...dnsData.aaaa].filter((ip) => isPublicIp(ip)).slice(0, 4);
    if (ptrTargets.length > 0) {
      const ptrTimeoutMs = Math.min(Number(timeoutMs) || DEFAULT_TIMEOUT_MS, 2500);
      const ptrSettled = await Promise.allSettled(
        ptrTargets.map((ip) => withTimeout(dnsImpl.reverse(ip), ptrTimeoutMs, "PTR timeout"))
      );
      for (let i = 0; i < ptrTargets.length; i++) {
        const res = ptrSettled[i];
        if (res.status === "fulfilled" && Array.isArray(res.value) && res.value.length > 0) {
          const hostnames = res.value.map((h) => String(h).replace(/\.$/, "")).filter(Boolean).slice(0, 4);
          if (hostnames.length > 0) {
            dnsData.ptr.push({ ip: ptrTargets[i], hostnames });
          }
        }
      }
    }
  }

  const rdapRaw = rdapRes.status === "fulfilled" ? rdapRes.value : { ok: false, error: rdapRes.reason?.message };
  const rdap = rdapRaw.ok && rdapRaw.data
    ? {
        ok: true,
        registrar: pickRdapRegistrar(rdapRaw.data.entities),
        status: Array.isArray(rdapRaw.data.status) ? rdapRaw.data.status.slice(0, 6) : [],
        created: pickRdapEventDate(rdapRaw.data.events, "registration"),
        expires: pickRdapEventDate(rdapRaw.data.events, "expiration"),
        updated: pickRdapEventDate(rdapRaw.data.events, "last changed"),
        nameservers: Array.isArray(rdapRaw.data.nameservers)
          ? rdapRaw.data.nameservers.map((n) => n?.ldhName).filter(Boolean).slice(0, 8)
          : [],
      }
    : { ok: false, error: rdapRaw.error || "RDAP alinamadi" };

  const crtRaw = crtRes.status === "fulfilled" ? crtRes.value : { ok: false, error: crtRes.reason?.message };
  let crtsh;
  if (crtRaw.ok && Array.isArray(crtRaw.data)) {
    const subSet = new Set();
    const issuerCounts = new Map();
    for (const row of crtRaw.data) {
      const names = String(row?.name_value || "").split(/\r?\n/);
      for (const n of names) {
        const cleanSub = n.trim().toLowerCase().replace(/^\*\./, "");
        if (cleanSub && (cleanSub === domain || cleanSub.endsWith(`.${domain}`))) {
          subSet.add(cleanSub);
        }
      }
      const issuer = String(row?.issuer_name || "").match(/O=([^,]+)/)?.[1]?.trim() || String(row?.issuer_name || "").slice(0, 50);
      if (issuer) issuerCounts.set(issuer, (issuerCounts.get(issuer) || 0) + 1);
    }
    const subdomains = [...subSet].slice(0, 15);
    const issuers = [...issuerCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name]) => name);
    crtsh = {
      ok: true,
      totalCerts: crtRaw.data.length,
      uniqueSubdomainsCount: subSet.size,
      subdomains,
      issuers,
    };
  } else {
    crtsh = { ok: false, error: crtRaw.error || "crt.sh alinamadi" };
  }

  const wbRaw = wbRes.status === "fulfilled" ? wbRes.value : { ok: false, error: wbRes.reason?.message };
  const closest = wbRaw.ok ? wbRaw.data?.archived_snapshots?.closest : null;
  const wayback = wbRaw.ok
    ? {
        ok: true,
        available: Boolean(closest?.available),
        url: closest?.url || null,
        timestamp: closest?.timestamp || null,
      }
    : { ok: false, available: false, error: wbRaw.error || "Wayback alinamadi" };

  const summaryLines = [];
  if (dnsData.a.length || dnsData.aaaa.length) {
    summaryLines.push(`DNS IP: ${[...dnsData.a, ...dnsData.aaaa].join(", ")}`);
  }
  if (dnsData.ptr.length) {
    summaryLines.push(
      `Ters DNS (PTR): ${dnsData.ptr.map((p) => `${p.ip} -> ${p.hostnames.join(", ")}`).join(" | ")}`
    );
  }
  if (dnsData.ns.length) {
    summaryLines.push(`NS: ${dnsData.ns.join(", ")}`);
  }
  if (dnsData.mx.length || dnsData.spf || dnsData.dmarc) {
    summaryLines.push(
      `E-posta Güvenliği: MX(${dnsData.mx.length}) · SPF: ${dnsData.spf ? "Var" : "Yok"} · DMARC: ${dnsData.dmarc ? "Var" : "Yok"}`
    );
  }
  if (rdap.ok) {
    summaryLines.push(
      `RDAP: Kayıtçı=${rdap.registrar || "-"} · Kayıt=${rdap.created ? rdap.created.slice(0, 10) : "-"} · Bitiş=${rdap.expires ? rdap.expires.slice(0, 10) : "-"}`
    );
  }
  if (crtsh.ok) {
    summaryLines.push(
      `Sertifika (crt.sh): ${crtsh.totalCerts} sertifika · ${crtsh.uniqueSubdomainsCount} benzersiz alt alan adı${crtsh.subdomains.length ? ` (${crtsh.subdomains.slice(0, 5).join(", ")})` : ""}`
    );
  }
  if (wayback.ok) {
    summaryLines.push(
      wayback.available
        ? `Wayback Arşivi: Var (${wayback.timestamp || "-"}) -> ${wayback.url}`
        : "Wayback Arşivi: Kayıt bulunamadı"
    );
  }

  return {
    data: { dns: dnsData, rdap, crtsh, wayback },
    summaryLines,
  };
}

async function lookupEmail(email, domain, { fetchFn, dnsImpl, timeoutMs }) {
  const hash = crypto.createHash("sha256").update(email.toLowerCase()).digest("hex");
  const [mailRes, gravRes] = await Promise.allSettled([
    resolveMailPosture(domain, dnsImpl, timeoutMs),
    fetchJsonCapped(`https://gravatar.com/${hash}.json`, { fetchFn, timeoutMs }),
  ]);

  const mailDns = mailRes.status === "fulfilled" ? mailRes.value : { mx: [], spf: null, dmarc: null };
  const gravRaw = gravRes.status === "fulfilled" ? gravRes.value : { ok: false, status: 0, error: gravRes.reason?.message };

  let gravatar;
  if (gravRaw.ok && Array.isArray(gravRaw.data?.entry) && gravRaw.data.entry[0]) {
    const entry = gravRaw.data.entry[0];
    gravatar = {
      ok: true,
      found: true,
      displayName: entry.displayName || entry.preferredUsername || null,
      profileUrl: entry.profileUrl || `https://gravatar.com/${hash}`,
    };
  } else if (gravRaw.status === 404) {
    gravatar = { ok: true, found: false, displayName: null, profileUrl: null };
  } else {
    gravatar = { ok: false, found: false, error: gravRaw.error || "Gravatar alinamadi" };
  }

  const summaryLines = [
    `Alan Adı (${domain}): MX(${mailDns.mx.length})${mailDns.mx.length ? ` [${mailDns.mx.slice(0, 2).join(", ")}]` : ""} · SPF: ${mailDns.spf ? "Var" : "Yok"} · DMARC: ${mailDns.dmarc ? "Var" : "Yok"}`,
    gravatar.ok
      ? gravatar.found
        ? `Gravatar: Bulundu (${gravatar.displayName || "Profil"}) -> ${gravatar.profileUrl}`
        : "Gravatar: Kayıtlı profil bulunamadı"
      : `Gravatar: Sorgulanamadı (${gravatar.error})`,
  ];

  return {
    data: { domain, mailDns, gravatar },
    summaryLines,
  };
}

async function lookupCve(cveId, { fetchFn, timeoutMs }) {
  const nvdRes = await fetchJsonCapped(
    `https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=${encodeURIComponent(cveId)}`,
    { fetchFn, timeoutMs }
  );

  if (!nvdRes.ok) {
    return {
      data: { nvd: { ok: false, error: nvdRes.error || "NVD alinamadi" } },
      summaryLines: [`NVD (${cveId}): Sorgulanamadı (${nvdRes.error})`],
    };
  }

  const vuln = nvdRes.data?.vulnerabilities?.[0]?.cve;
  if (!vuln) {
    return {
      data: { nvd: { ok: true, found: false, id: cveId } },
      summaryLines: [`NVD (${cveId}): Kayıt bulunamadı.`],
    };
  }

  const enDesc = (Array.isArray(vuln.descriptions) ? vuln.descriptions : []).find((d) => d?.lang === "en")?.value || "";
  const m31 = vuln.metrics?.cvssMetricV31?.[0]?.cvssData;
  const m30 = vuln.metrics?.cvssMetricV30?.[0]?.cvssData;
  const m2 = vuln.metrics?.cvssMetricV2?.[0]?.cvssData;
  const cvss = m31 || m30 || m2 || null;

  const nvd = {
    ok: true,
    found: true,
    id: vuln.id || cveId,
    published: vuln.published || null,
    lastModified: vuln.lastModified || null,
    vulnStatus: vuln.vulnStatus || null,
    cvssScore: cvss?.baseScore ?? null,
    cvssSeverity: cvss?.baseSeverity || vuln.metrics?.cvssMetricV2?.[0]?.baseSeverity || null,
    description: String(enDesc).replace(/\s+/g, " ").trim().slice(0, 400),
    references: (Array.isArray(vuln.references) ? vuln.references : []).slice(0, 5).map((r) => r.url).filter(Boolean),
  };

  const summaryLines = [
    `NVD ${nvd.id}: Skor=${nvd.cvssScore ?? "-"} (${nvd.cvssSeverity || "-"}) · Durum=${nvd.vulnStatus || "-"} · Yayın=${nvd.published ? nvd.published.slice(0, 10) : "-"}`,
    nvd.description ? `Özet: ${nvd.description}` : "",
  ].filter(Boolean);

  return {
    data: { nvd },
    summaryLines,
  };
}

async function lookupUsername(handle, { fetchFn, timeoutMs }) {
  const enc = encodeURIComponent(handle);
  const [gh, gl, hn, kb, rd] = await Promise.allSettled([
    fetchJsonCapped(`https://api.github.com/users/${enc}`, { fetchFn, timeoutMs }),
    fetchJsonCapped(`https://gitlab.com/api/v4/users?username=${enc}`, { fetchFn, timeoutMs }),
    fetchJsonCapped(`https://hacker-news.firebaseio.com/v0/user/${enc}.json`, { fetchFn, timeoutMs }),
    fetchJsonCapped(`https://keybase.io/_/api/1.0/user/lookup.json?usernames=${enc}`, { fetchFn, timeoutMs }),
    fetchJsonCapped(`https://www.reddit.com/user/${enc}/about.json`, { fetchFn, timeoutMs }),
  ]);

  const val = (settled) => (settled.status === "fulfilled" ? settled.value : { ok: false, status: 0, error: settled.reason?.message });

  const ghRes = val(gh);
  const github = ghRes.ok && ghRes.data?.login
    ? {
        platform: "GitHub",
        checked: true,
        found: true,
        url: ghRes.data.html_url || `https://github.com/${enc}`,
        details: [ghRes.data.name, ghRes.data.public_repos != null ? `${ghRes.data.public_repos} repo` : null].filter(Boolean).join(" · "),
      }
    : { platform: "GitHub", checked: ghRes.status === 404 || ghRes.ok, found: false, url: `https://github.com/${enc}`, error: ghRes.status === 404 ? undefined : ghRes.error };

  const glRes = val(gl);
  const glUser = glRes.ok && Array.isArray(glRes.data) ? glRes.data[0] : null;
  const gitlab = glUser
    ? {
        platform: "GitLab",
        checked: true,
        found: true,
        url: glUser.web_url || `https://gitlab.com/${enc}`,
        details: glUser.name || "",
      }
    : { platform: "GitLab", checked: glRes.ok, found: false, url: `https://gitlab.com/${enc}`, error: glRes.ok ? undefined : glRes.error };

  const hnRes = val(hn);
  const hnFound = Boolean(hnRes.ok && hnRes.data && hnRes.data.id);
  const hackernews = {
    platform: "Hacker News",
    checked: hnRes.ok || hnRes.status === 404,
    found: hnFound,
    url: `https://news.ycombinator.com/user?id=${enc}`,
    details: hnFound && hnRes.data.karma != null ? `${hnRes.data.karma} karma` : "",
    ...(hnRes.ok || hnRes.status === 404 ? {} : { error: hnRes.error }),
  };

  const kbRes = val(kb);
  const kbUser = kbRes.ok && Array.isArray(kbRes.data?.them) ? kbRes.data.them[0] : null;
  const kbFound = Boolean(kbUser && kbUser.id);
  const keybase = {
    platform: "Keybase",
    checked: kbRes.ok,
    found: kbFound,
    url: `https://keybase.io/${enc}`,
    details: kbFound ? kbUser.profile?.full_name || "" : "",
    ...(kbRes.ok ? {} : { error: kbRes.error }),
  };

  const rdRes = val(rd);
  const rdFound = Boolean(rdRes.ok && rdRes.data?.data?.name && !rdRes.data?.data?.is_suspended);
  const reddit = {
    platform: "Reddit",
    checked: rdRes.ok || rdRes.status === 404,
    found: rdFound,
    url: `https://www.reddit.com/user/${enc}`,
    details: rdFound && rdRes.data.data.total_karma != null ? `${rdRes.data.data.total_karma} karma` : "",
    ...(rdRes.ok || rdRes.status === 404 ? {} : { error: rdRes.error }),
  };

  const platforms = [github, gitlab, hackernews, keybase, reddit];
  const foundCount = platforms.filter((p) => p.found).length;
  const summaryLines = [
    `@${handle} açık profil taraması (${foundCount}/${platforms.length} platformda bulundu):`,
    ...platforms.map((p) =>
      p.found
        ? `✓ ${p.platform}: BULUNDU${p.details ? ` (${p.details})` : ""} -> ${p.url}`
        : p.checked
        ? `✗ ${p.platform}: Bulunamadı`
        : `? ${p.platform}: Erişilemedi (${p.error || "hata"})`
    ),
  ];

  return {
    data: { handle, foundCount, platforms },
    summaryLines,
  };
}

async function lookupWebQuery(query, { reachRunner }) {
  const runner = typeof reachRunner === "function" ? reachRunner : agentReachKb.runReachAction;
  const env = await runner("web", "search", { query, limit: 6 });
  const items = env?.ok && Array.isArray(env.items) ? env.items.slice(0, 6) : [];
  const summaryLines = items.length > 0
    ? [
        `Canlı Web OSINT Araması (${items.length} sonuç · ${env.backend || "web"}):`,
        ...items.map((it, i) => `${i + 1}. ${it.title || it.url} -> ${it.url}`),
      ]
    : [`Canlı web araması sonuç döndürmedi (${env?.error?.message || "kayıt yok"}).`];

  return {
    data: {
      web: {
        ok: Boolean(env?.ok),
        backend: env?.backend || null,
        items,
        error: env?.ok ? null : env?.error || null,
      },
    },
    summaryLines,
  };
}

function extractEnrichmentGraph(type, target, data) {
  const facts = [];
  const assets = [];
  const seenAssets = new Set();

  function addFact(parent, text, source) {
    if (facts.length >= 40) return;
    const t = String(text || "").trim();
    if (!t) return;
    facts.push({
      parent: String(parent || target || "").trim(),
      text: t,
      source: String(source || "osint"),
    });
  }

  function addAsset(assetType, value, pivotable = false, extra = null) {
    if (assets.length >= 36) return;
    const cleanType = String(assetType || "").trim();
    const cleanVal = String(value || "").trim();
    if (!cleanType || !cleanVal) return;
    const key = `${cleanType}:${cleanVal.toLowerCase()}`;
    if (seenAssets.has(key)) return;
    seenAssets.add(key);
    const entry = { type: cleanType, value: cleanVal, pivotable: Boolean(pivotable) };
    if (extra && typeof extra.url === "string" && extra.url) {
      entry.url = extra.url;
    }
    assets.push(entry);
  }

  if (!data || typeof data !== "object") {
    return { facts, assets };
  }

  if (type === "domain") {
    const dnsInfo = data.dns || {};
    for (const ip of Array.isArray(dnsInfo.a) ? dnsInfo.a : []) {
      addFact(target, `A ${ip}`, "dns");
      addAsset("ip", ip, isPublicIp(ip));
    }
    for (const ip6 of Array.isArray(dnsInfo.aaaa) ? dnsInfo.aaaa : []) {
      addFact(target, `AAAA ${ip6}`, "dns");
      addAsset("ip", ip6, isPublicIp(ip6));
    }
    for (const ns of Array.isArray(dnsInfo.ns) ? dnsInfo.ns : []) {
      const cleanNs = String(ns).replace(/\.$/, "");
      addFact(target, `NS ${cleanNs}`, "dns");
      addAsset("nameserver", cleanNs, true);
    }
    for (const mx of Array.isArray(dnsInfo.mx) ? dnsInfo.mx : []) {
      addFact(target, `MX ${mx}`, "dns");
      const mxHost = String(mx).split(/\s+/)[0].replace(/\.$/, "");
      if (mxHost) addAsset("mail", mxHost, false);
    }
    if (dnsInfo.spf) addFact(target, `SPF ${dnsInfo.spf}`, "dns");
    if (dnsInfo.dmarc) addFact(target, `DMARC ${dnsInfo.dmarc}`, "dns");
    for (const ptrItem of Array.isArray(dnsInfo.ptr) ? dnsInfo.ptr : []) {
      for (const h of Array.isArray(ptrItem?.hostnames) ? ptrItem.hostnames : []) {
        addFact(target, `reverse-dns ${ptrItem.ip} -> ${h}`, "reverse-dns");
        addAsset("subdomain", h, true);
      }
    }
    if (data.rdap?.ok) {
      if (data.rdap.registrar) addFact(target, `Registrar: ${data.rdap.registrar}`, "rdap");
      if (data.rdap.created) addFact(target, `Created: ${String(data.rdap.created).slice(0, 10)}`, "rdap");
      if (data.rdap.expires) addFact(target, `Expires: ${String(data.rdap.expires).slice(0, 10)}`, "rdap");
      for (const ns of Array.isArray(data.rdap.nameservers) ? data.rdap.nameservers : []) {
        addAsset("nameserver", String(ns).replace(/\.$/, ""), true);
      }
    }
    if (data.crtsh?.ok) {
      addFact(target, `crt.sh: ${data.crtsh.totalCerts || 0} sertifika, ${data.crtsh.uniqueSubdomainsCount || 0} alt alan`, "crt.sh");
      for (const sub of Array.isArray(data.crtsh.subdomains) ? data.crtsh.subdomains : []) {
        addAsset("subdomain", sub, true);
      }
    }
    if (data.wayback?.ok && data.wayback.available) {
      addFact(target, `Wayback snapshot: ${data.wayback.timestamp || "-"}`, "wayback");
      if (data.wayback.url) addAsset("archive", data.wayback.url, false, { url: data.wayback.url });
    }
  } else if (type === "ip") {
    if (data.geo?.ok) {
      const loc = [data.geo.country, data.geo.city].filter(Boolean).join(" / ");
      if (loc) addFact(target, `Konum: ${loc}`, "geo");
      if (data.geo.asn) {
        const asnLabel = `AS${data.geo.asn}${data.geo.org ? ` (${data.geo.org})` : ""}`;
        addFact(target, `Ağ: ${asnLabel}`, "geo");
        addAsset("asn", asnLabel, false);
      } else if (data.geo.org || data.geo.isp) {
        addFact(target, `Sağlayıcı: ${data.geo.org || data.geo.isp}`, "geo");
      }
    }
    if (data.rdap?.ok) {
      addFact(
        target,
        `RDAP: ${data.rdap.name || data.rdap.handle || "-"} [${data.rdap.startAddress || "?"}-${data.rdap.endAddress || "?"}]`,
        "rdap"
      );
    }
    if (data.ptr?.ok) {
      for (const host of Array.isArray(data.ptr.hostnames) ? data.ptr.hostnames : []) {
        addFact(target, `PTR ${host}`, "reverse-dns");
        addAsset("subdomain", host, true);
      }
    }
  } else if (type === "email") {
    if (data.domain) {
      addFact(target, `E-posta alan adı: ${data.domain}`, "email");
      addAsset("domain", data.domain, true);
    }
    if (data.gravatar?.ok && data.gravatar.found) {
      const label = data.gravatar.displayName || "Gravatar Profili";
      addFact(target, `Gravatar: ${label}`, "gravatar");
      addAsset("profile", `Gravatar:${label}`, false, { url: data.gravatar.profileUrl || undefined });
    }
    const mail = data.mailDns || {};
    for (const mx of Array.isArray(mail.mx) ? mail.mx : []) {
      addFact(data.domain || target, `MX ${mx}`, "dns");
    }
    if (mail.spf) addFact(data.domain || target, `SPF ${mail.spf}`, "dns");
    if (mail.dmarc) addFact(data.domain || target, `DMARC ${mail.dmarc}`, "dns");
  } else if (type === "cve") {
    const nvd = data.nvd || {};
    if (nvd.ok && nvd.found) {
      addFact(target, `CVSS ${nvd.cvssScore ?? "-"} (${nvd.cvssSeverity || "-"})`, "nvd");
      if (nvd.published) addFact(target, `Yayın: ${String(nvd.published).slice(0, 10)}`, "nvd");
      if (nvd.vulnStatus) addFact(target, `Durum: ${nvd.vulnStatus}`, "nvd");
      if (Array.isArray(nvd.cwes) && nvd.cwes.length) {
        addFact(target, `CWE: ${nvd.cwes.join(", ")}`, "nvd");
      }
      for (const refUrl of Array.isArray(nvd.references) ? nvd.references : []) {
        addAsset("url", refUrl, false, { url: refUrl });
      }
    }
  } else if (type === "username") {
    const handle = data.handle || target;
    for (const p of Array.isArray(data.platforms) ? data.platforms : []) {
      if (p?.found) {
        addFact(target, `${p.platform}: ${p.details || "Bulundu"}`, "profile");
        addAsset("profile", `${p.platform}:${handle}`, false, { url: p.url });
      }
    }
  } else if (type === "query") {
    for (const item of Array.isArray(data.web?.items) ? data.web.items : []) {
      if (item?.url) {
        addFact(target, item.title || item.url, data.web.backend || "web");
        addAsset("url", item.url, false, { url: item.url });
      }
    }
  }

  return { facts, assets };
}

function cacheGet(key) {
  const entry = liveCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    liveCache.delete(key);
    return null;
  }
  return entry.value;
}

function cacheSet(key, value) {
  if (liveCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = liveCache.keys().next().value;
    if (oldest !== undefined) liveCache.delete(oldest);
  }
  liveCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, value });
}

async function runLiveOsintLookup(rawInput, opts = {}) {
  const {
    type: forcedType = "",
    fetchFn = globalThis.fetch,
    dnsImpl = dns.promises,
    reachRunner = agentReachKb.runReachAction,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    bypassCache = false,
  } = opts;

  const cls = classifyTarget(rawInput, forcedType);
  if (cls.type === "invalid" || cls.type === "blocked") {
    return {
      ok: false,
      target: String(rawInput ?? "").trim(),
      type: cls.type,
      cached: false,
      error: {
        code: "BAD_INPUT",
        message: cls.error,
      },
      summaryLines: [cls.error],
      data: null,
      facts: [],
      assets: [],
      catalogTotalMatched: 0,
      catalogTools: [],
    };
  }

  const hasCustomDi =
    opts.fetchFn !== undefined ||
    opts.dnsImpl !== undefined ||
    opts.reachRunner !== undefined;
  const cacheKey = `${cls.type}:${cls.value}`;
  if (!hasCustomDi && !bypassCache) {
    const cached = cacheGet(cacheKey);
    if (cached) {
      return { ...cached, cached: true };
    }
  }

  const startedAt = Date.now();
  let lookupResult;
  if (cls.type === "ip") {
    lookupResult = await lookupIp(cls.value, { fetchFn, dnsImpl, timeoutMs });
  } else if (cls.type === "domain") {
    lookupResult = await lookupDomain(cls.value, { fetchFn, dnsImpl, timeoutMs });
  } else if (cls.type === "email") {
    lookupResult = await lookupEmail(cls.value, cls.domain, { fetchFn, dnsImpl, timeoutMs });
  } else if (cls.type === "cve") {
    lookupResult = await lookupCve(cls.value, { fetchFn, timeoutMs });
  } else if (cls.type === "username") {
    lookupResult = await lookupUsername(cls.value, { fetchFn, timeoutMs });
  } else {
    lookupResult = await lookupWebQuery(cls.value, { reachRunner });
  }

  const catalog = osintKb.searchTools(cls.value, { limit: 6 });
  const graph = extractEnrichmentGraph(cls.type, cls.value, lookupResult.data);
  const result = {
    ok: true,
    target: cls.value,
    type: cls.type,
    cached: false,
    elapsedMs: Date.now() - startedAt,
    summaryLines: lookupResult.summaryLines,
    data: lookupResult.data,
    facts: graph.facts,
    assets: graph.assets,
    observables: catalog.observables,
    catalogTotalMatched: catalog.totalMatched,
    catalogTools: catalog.tools,
  };

  if (!hasCustomDi && !bypassCache) {
    cacheSet(cacheKey, result);
  }
  return result;
}

function formatLiveOsintReply(result) {
  if (!result) return "OSINT sorgusu başarısız.";
  if (!result.ok) {
    return `Canlı OSINT Engeli/Hatası: ${result.error?.message || "Geçersiz hedef."}`;
  }
  const header = `Canlı OSINT [${result.type.toUpperCase()}] — ${result.target} (${result.elapsedMs ?? 0}ms):`;
  const lines = [header, ...(result.summaryLines || [])];
  if (Array.isArray(result.catalogTools) && result.catalogTools.length > 0) {
    lines.push(
      "İlgili Katalog Araçları: " +
        result.catalogTools
          .slice(0, 4)
          .map((t) => `${t.name} (${t.url})`)
          .join(" | ")
    );
  }
  return lines.join("\n");
}

function _resetForTests() {
  liveCache.clear();
}

module.exports = {
  classifyTarget,
  extractEnrichmentGraph,
  runLiveOsintLookup,
  formatLiveOsintReply,
  _resetForTests,
};
