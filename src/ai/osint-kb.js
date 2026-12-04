const fs = require("fs");
const path = require("path");
const { foldTurkish, truncateCleanly } = require("./memory");

const DEFAULT_KB_PATH = path.join(__dirname, "..", "knowledge", "osint-framework.json");
// Ek OSINT kaynakları: yalnızca varsayılan bilgi tabanı yüklenirken birleştirilir (aynı adlı araçlar atlanır).
const EXTRA_KB_PATHS = [path.join(__dirname, "..", "knowledge", "awesome-osint-arsenal.json")];
const EXTRA_SOURCE_SCORE_PENALTY = 1;

const DEFAULT_LEGEND_LABELS = Object.freeze({
  T: "Yerel kurulum gerektirir (Tool)",
  D: "Google Dork sorgusu",
  R: "Kayıt / hesap gerektirir (Registration)",
  M: "URL'deki arama terimi elle düzenlenmelidir (Manual)",
  API: "Programatik API desteği mevcut",
});

function buildToolLegend(flags, legendMap = DEFAULT_LEGEND_LABELS) {
  const cleanFlags = Array.isArray(flags)
    ? flags
        .filter((f) => typeof f === "string" || typeof f === "number")
        .map((f) => String(f).trim())
        .filter(Boolean)
    : [];
  if (cleanFlags.length === 0) {
    return { flags: [], legendTag: "", legendLabels: [] };
  }
  const mergedLegend =
    legendMap && typeof legendMap === "object" && !Array.isArray(legendMap)
      ? { ...DEFAULT_LEGEND_LABELS, ...legendMap }
      : DEFAULT_LEGEND_LABELS;
  return {
    flags: cleanFlags,
    legendTag: `(${cleanFlags.join(", ")})`,
    legendLabels: cleanFlags.map((fl) =>
      Object.hasOwn(mergedLegend, fl) && typeof mergedLegend[fl] === "string" ? mergedLegend[fl] : fl
    ),
  };
}

const QUERY_EXPANSIONS = {
  sirket: ["business", "company", "corporate", "annual", "sec", "edgar", "registry"],
  firma: ["business", "company", "corporate", "registry", "profile"],
  kurum: ["business", "corporate", "government", "compliance", "registry"],
  kurulus: ["business", "company", "corporate", "compliance", "organization"],
  finans: ["business", "financial", "annual", "sec", "edgar", "compliance", "tax"],
  ticari: ["business", "commercial", "registry", "company"],
  bilanco: ["annual", "reports", "sec", "edgar", "financial"],
  uyumluluk: ["compliance", "sanctions", "aml", "kyc", "pep", "risk"],
  yaptirim: ["sanctions", "ofac", "opensanctions", "pep", "eu"],
  aml: ["aml", "kyc", "sanctions", "compliance", "beneficial", "ownership"],
  kyc: ["kyc", "aml", "compliance", "sanctions", "verification"],
  fatca: ["compliance", "tax", "financial", "aml", "risk"],
  crs: ["compliance", "tax", "financial", "aml", "risk"],
  kullanici: ["username", "profile", "sherlock", "whatsmyname", "social"],
  nick: ["username", "handle", "whatsmyname", "sherlock"],
  hesap: ["username", "social", "email", "account"],
  eposta: ["email", "breach", "mx", "holehe", "hunter"],
  mail: ["email", "mail", "mx", "breach", "spf"],
  sizinti: ["breach", "leak", "dark", "archives", "hibp"],
  ihlal: ["breach", "leak", "security", "cve"],
  alan: ["domain", "whois", "dns", "subdomain", "crt"],
  domain: ["domain", "whois", "dns", "subdomain", "certificate", "passivedns"],
  subdomain: ["subdomain", "crt", "certificate", "discovery"],
  bulut: ["cloud", "aws", "azure", "gcp", "s3", "bucket", "saas"],
  ip: ["ip", "ipv4", "ipv6", "asn", "bgp", "shodan", "censys", "geolocation"],
  ag: ["network", "ip", "bgp", "asn", "shodan", "mac"],
  gorsel: ["images", "reverse", "exif", "face", "pimeyes", "yandex"],
  resim: ["images", "reverse", "exif", "face"],
  fotograf: ["images", "exif", "reverse", "geolocation", "face"],
  video: ["videos", "youtube", "verification", "deepfake"],
  belge: ["documents", "docs", "pdf", "metadata", "exif"],
  sosyal: ["social", "networks", "twitter", "instagram", "linkedin", "facebook", "telegram"],
  telefon: ["telephone", "phone", "number", "carrier", "caller"],
  numara: ["telephone", "phone", "number", "lookup"],
  kamu: ["public", "records", "court", "property", "government", "patent"],
  mahkeme: ["court", "criminal", "legal", "public", "records"],
  ulasim: ["transportation", "vehicle", "vin", "flight", "marine", "ais"],
  arac: ["vehicle", "vin", "plate", "tools", "automation", "recon"],
  ucak: ["air", "flight", "adsb", "traffic"],
  gemi: ["marine", "vessel", "ais", "ship"],
  konum: ["geolocation", "maps", "coordinates", "suncalc", "overpass"],
  harita: ["maps", "geolocation", "coordinates", "overpass"],
  koordinat: ["coordinates", "geolocation", "maps", "mgrs", "suncalc"],
  uydu: ["satellite", "maps", "geolocation"],
  arama: ["search", "engines", "dork", "meta", "code"],
  dork: ["dork", "google", "search", "inurl", "filetype"],
  arsiv: ["archives", "wayback", "cached", "common", "crawl"],
  ceviri: ["translation", "language", "deepl"],
  mobil: ["mobile", "android", "ios", "apk", "forensics"],
  karanlik: ["dark", "web", "tor", "onion"],
  tor: ["tor", "onion", "dark", "web", "opsec"],
  dezenformasyon: ["disinformation", "verification", "fact", "deepfake", "invid"],
  dogrulama: ["verification", "fact", "disinformation", "email", "source"],
  kripto: ["blockchain", "cryptocurrency", "bitcoin", "ethereum", "wallet", "defi"],
  blokzincir: ["blockchain", "cryptocurrency", "mempool", "etherscan"],
  cuzdan: ["wallet", "bitcoin", "ethereum", "blockchain"],
  kodlama: ["encoding", "decoding", "base64", "javascript", "xor"],
  zararli: ["malicious", "malware", "virusshare", "pcap", "sandbox"],
  malware: ["malicious", "malware", "totalhash", "virusshare", "ransomware"],
  tehdit: ["threat", "cyber", "intelligence", "cti", "cve", "ioc", "phishing"],
  siber: ["cyber", "threat", "intelligence", "cve", "exploit", "malware"],
  zafiyet: ["cve", "nvd", "osv", "vulert", "exploits"],
  gizlilik: ["opsec", "privacy", "anonymous", "persona", "cleanup"],
  anonim: ["opsec", "anonymous", "tor", "persona"],
  kanit: ["evidence", "capture", "documentation", "forensic", "archive"],
  egitim: ["training", "courses", "geoguesser", "quiz"],
};

const STRONG_OSINT_TOKENS = new Set([
  "aml", "kyc", "fatca", "crs", "yaptirim", "uyumluluk", "subdomain", "dork",
  "sizinti", "malware", "tehdit", "zafiyet", "blokzincir", "dezenformasyon",
  "kripto", "cuzdan", "koordinat", "geolocation", "whois", "shodan", "censys",
]);

const OSINT_INTENT_RE =
  /\b(osint|istihbarat|framework|dork|whois|shodan|censys|crt\.sh|subdomain|sanctions|yaptirim|ofac|opensanctions|edgar|opencorporates|uyumluluk|kyc|aml|threat\s*intel|cti|ioc|malware|geoint|geolocation|suncalc|opsec|sock\s*puppet|wayback|hibp|whatsmyname|sherlock|holehe|maltego|spiderfoot|alan\s*adi|kullanici\s*adi|sirket\s*arastir|firma\s*arastir|istihbarat\s*arac)\b/;

let cachedIndex = null;

function tokenizeSearchText(text) {
  return foldTurkish(text)
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2);
}

function expandSearchTokens(tokens) {
  const expanded = new Set(tokens);
  for (const tok of tokens) {
    const direct = Object.hasOwn(QUERY_EXPANSIONS, tok) ? QUERY_EXPANSIONS[tok] : null;
    if (direct) {
      for (const e of direct) expanded.add(e);
    }
    for (const [k, vals] of Object.entries(QUERY_EXPANSIONS)) {
      if (tok.length >= 4 && (tok.startsWith(k) || k.startsWith(tok))) {
        expanded.add(k);
        for (const v of vals) expanded.add(v);
      }
    }
  }
  return Array.from(expanded);
}

function loadOsintKb(kbPath = DEFAULT_KB_PATH) {
  if (kbPath === DEFAULT_KB_PATH && cachedIndex) return cachedIndex;

  let data = null;
  try {
    data = JSON.parse(fs.readFileSync(kbPath, "utf8"));
  } catch {
    data = null;
  }

  if (!data || typeof data !== "object" || Array.isArray(data)) {
    data = {
      meta: {
        totalCategories: 0,
        totalFolders: 0,
        totalTools: 0,
        liveTools: 0,
        legend: { ...DEFAULT_LEGEND_LABELS },
      },
      categories: [],
      tools: [],
    };
  }

  const categories = (Array.isArray(data.categories) ? data.categories : []).filter(
    (c) => c && typeof c === "object" && !Array.isArray(c) && typeof c.name === "string" && c.name.trim()
  );
  const catLookup = new Map();
  const addCategory = (c) => {
    const subcategories = Array.isArray(c.subcategories) ? c.subcategories.filter((s) => typeof s === "string") : [];
    const aliases = Array.isArray(c.aliases) ? c.aliases.filter((a) => typeof a === "string") : [];
    catLookup.set(c.name, {
      ...c,
      subcategories,
      aliases,
      _search: foldTurkish(`${c.name} ${c.trName || ""} ${aliases.join(" ")} ${subcategories.join(" ")}`),
    });
  };
  for (const c of categories) addCategory(c);
  const mainCategoryNames = new Set(categories.map((c) => c.name));

  const isValidTool = (t) => t && typeof t === "object" && !Array.isArray(t) && typeof t.name === "string" && t.name.trim();
  const mapTool = (t) => {
    const cat = catLookup.get(t.category);
    const searchBlob = foldTurkish(
      `${t.name} ${t.category || ""} ${cat?.trName || ""} ${(cat?.aliases || []).join(" ")} ${t.path || ""} ${t.bestFor || ""} ${t.description || ""} ${t.input || ""} ${t.output || ""}`
    );
    return {
      ...t,
      _nameFolded: foldTurkish(t.name),
      _catFolded: foldTurkish(`${t.category || ""} ${cat?.trName || ""}`),
      _searchBlob: searchBlob,
      _tokens: new Set(tokenizeSearchText(searchBlob)),
    };
  };
  const tools = (Array.isArray(data.tools) ? data.tools : []).filter(isValidTool).map(mapTool);

  const extraSources = [];
  if (kbPath === DEFAULT_KB_PATH) {
    const seenNames = new Set(tools.map((t) => t._nameFolded));
    for (const extraPath of EXTRA_KB_PATHS) {
      let extra = null;
      try {
        extra = JSON.parse(fs.readFileSync(extraPath, "utf8"));
      } catch {
        extra = null;
      }
      if (!extra || typeof extra !== "object" || Array.isArray(extra)) continue;
      const extraMeta = extra.meta && typeof extra.meta === "object" && !Array.isArray(extra.meta) ? extra.meta : {};
      const sourceName = typeof extraMeta.name === "string" ? extraMeta.name : path.basename(extraPath, ".json");
      for (const c of Array.isArray(extra.categories) ? extra.categories : []) {
        if (c && typeof c === "object" && !Array.isArray(c) && typeof c.name === "string" && c.name.trim() && !catLookup.has(c.name)) {
          addCategory(c);
        }
      }
      let added = 0;
      for (const t of (Array.isArray(extra.tools) ? extra.tools : []).filter(isValidTool)) {
        if (typeof t.url !== "string" || !/^https:\/\/[^\s"'`<>]+$/i.test(t.url)) continue;
        const mapped = mapTool({ ...t, source: typeof t.source === "string" ? t.source : sourceName });
        if (seenNames.has(mapped._nameFolded)) continue;
        seenNames.add(mapped._nameFolded);
        tools.push(mapped);
        added++;
      }
      extraSources.push({
        name: sourceName,
        source: typeof extraMeta.source === "string" ? extraMeta.source : "",
        license: typeof extraMeta.license === "string" ? extraMeta.license : "",
        totalTools: added,
      });
    }
  }

  const metaObj = data.meta && typeof data.meta === "object" && !Array.isArray(data.meta) ? data.meta : null;
  const rawLegend =
    metaObj?.legend && typeof metaObj.legend === "object" && !Array.isArray(metaObj.legend)
      ? metaObj.legend
      : {};

  const built = {
    meta: metaObj
      ? {
          ...metaObj,
          legend: {
            ...DEFAULT_LEGEND_LABELS,
            ...rawLegend,
          },
          extraSources,
          totalToolsAll: tools.length,
        }
      : {
          name: "OSINT Framework",
          source: "https://github.com/lockfale/OSINT-Framework",
          website: "https://osintframework.com/",
          totalCategories: categories.length,
          totalFolders: 0,
          totalTools: tools.length,
          liveTools: tools.filter((t) => !t.deprecated).length,
          legend: { ...DEFAULT_LEGEND_LABELS },
          extraSources,
          totalToolsAll: tools.length,
        },
    categories: Array.from(catLookup.values()).filter((c) => mainCategoryNames.has(c.name)),
    extraCategories: Array.from(catLookup.values()).filter((c) => !mainCategoryNames.has(c.name)),
    tools,
  };

  if (kbPath === DEFAULT_KB_PATH) cachedIndex = built;
  return built;
}

function detectObservables(text) {
  const raw = typeof text === "string" || typeof text === "number" ? String(text).trim() : "";
  if (!raw) return [];
  const hits = [];
  const seen = new Set();

  const addHit = (type, value, label, tools) => {
    const key = `${type}:${value}`;
    if (seen.has(key)) return;
    seen.add(key);
    hits.push({ type, value, label, tools });
  };

  const emailMatch = raw.match(/\b[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/);
  if (emailMatch) {
    const email = emailMatch[0];
    addHit("email", email, "E-posta Adresi", [
      { name: "Hunter", url: "https://hunter.io/" },
      { name: "ThatsThem Reverse Email", url: "https://thatsthem.com/reverse-email-lookup" },
      { name: "OSINT Industries", url: "https://www.osint.industries/" },
    ]);
  }

  const ipMatch = raw.match(/\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b/);
  if (ipMatch) {
    const ip = ipMatch[0];
    addHit("ip", ip, "IPv4 Adresi", [
      { name: "RDAP IP", url: `https://rdap.org/ip/${ip}` },
      { name: "Shodan", url: `https://www.shodan.io/host/${ip}` },
      { name: "AbuseIPDB", url: `https://www.abuseipdb.com/check/${ip}` },
    ]);
  }

  for (const m of raw.matchAll(/(?<![@\w.-])((?:[a-zA-Z0-9-]{2,}\.)+(?:com|net|org|edu|gov|io|tr|news|ai|co|dev|uk|de|fr|ru|info|xyz)(?:\.[a-zA-Z]{2})?)\b/gi)) {
    const idx = m.index ?? 0;
    if (idx > 0 && raw[idx - 1] === "@") continue;
    const dom = m[1].toLowerCase();
    addHit("domain", dom, "Alan Adı (Domain)", [
      { name: "crt.sh Sertifika", url: `https://crt.sh/?q=%25.${dom}` },
      { name: "Domain Dossier", url: "https://centralops.net/co/DomainDossier.aspx" },
      { name: "Wayback Machine", url: `https://web.archive.org/web/*/${dom}` },
      { name: "Google Dork", url: `https://www.google.com/search?q=site:${encodeURIComponent(dom)}` },
    ]);
    break;
  }

  const btcMatch = raw.match(/\b(?:(?:1|3)[a-km-zA-HJ-NP-Z1-9]{25,34}|bc1[a-z0-9]{25,59})\b/);
  if (btcMatch) {
    const addr = btcMatch[0];
    addHit("btc", addr, "Bitcoin Adresi", [
      { name: "Mempool", url: `https://mempool.space/address/${addr}` },
      { name: "Bitcoin Who's Who", url: "https://www.bitcoinwhoswho.com/" },
      { name: "Wallet Explorer", url: "https://www.walletexplorer.com/" },
    ]);
  }

  const ethMatch = raw.match(/\b0x[a-fA-F0-9]{40}\b/);
  if (ethMatch) {
    const addr = ethMatch[0];
    addHit("eth", addr, "Ethereum / EVM Adresi", [
      { name: "Etherscan", url: `https://etherscan.io/address/${addr}` },
    ]);
  }

  const sha256Match = raw.match(/\b[0-9a-fA-F]{64}\b/);
  const sha1Match = !sha256Match ? raw.match(/\b[0-9a-fA-F]{40}\b/) : null;
  const md5Match = !sha256Match && !sha1Match ? raw.match(/\b[0-9a-fA-F]{32}\b/) : null;
  const hashVal = sha256Match?.[0] || sha1Match?.[0] || md5Match?.[0];
  if (hashVal) {
    addHit("hash", hashVal, "Dosya Hash'i", [
      { name: "VirusTotal", url: `https://www.virustotal.com/gui/file/${hashVal}` },
      { name: "VirusShare", url: "https://virusshare.com/" },
    ]);
  }

  const coordMatch = raw.match(/([+-]?(?:[1-8]?\d(?:\.\d{3,})|90(?:\.0{3,})))\s*,\s*([+-]?(?:1[0-7]\d(?:\.\d{3,})|[1-9]?\d(?:\.\d{3,})|180(?:\.0{3,})))/);
  if (coordMatch) {
    const lat = coordMatch[1];
    const lon = coordMatch[2];
    addHit("coords", `${lat},${lon}`, "Koordinat", [
      { name: "SunCalc", url: `https://suncalc.org/#/${lat},${lon},16` },
      { name: "Google Maps", url: `https://maps.google.com/?q=${lat},${lon}` },
      { name: "Overpass Turbo", url: "https://overpass-turbo.eu/" },
    ]);
  }

  const cveMatch = raw.match(/\bCVE-\d{4}-\d{4,7}\b/i);
  if (cveMatch) {
    const cve = cveMatch[0].toUpperCase();
    addHit("cve", cve, "CVE Zafiyeti", [
      { name: "NVD NIST", url: `https://nvd.nist.gov/vuln/detail/${cve}` },
      { name: "CVE MITRE", url: `https://www.cve.org/CVERecord?id=${cve}` },
    ]);
  }

  return hits;
}

function isOsintQuery(text) {
  if (typeof text !== "string" && typeof text !== "number") return false;
  const folded = foldTurkish(text);
  if (!folded) return false;
  if (OSINT_INTENT_RE.test(folded)) return true;
  if (detectObservables(text).length > 0) return true;
  const tokens = tokenizeSearchText(text);
  if (tokens.some((t) => STRONG_OSINT_TOKENS.has(t))) return true;
  const matchedExpansions = new Set(tokens.filter((t) => Object.hasOwn(QUERY_EXPANSIONS, t)));
  return matchedExpansions.size >= 2;
}

function scoreToolEntry(tool, queryFolded, rawTokens, expandedTokens, categoryFilterFolded) {
  if (categoryFilterFolded && !tool._catFolded.includes(categoryFilterFolded)) {
    return 0;
  }

  if (!queryFolded && categoryFilterFolded) {
    return (tool.deprecated ? 1 : 10) + (tool.description ? 2 : 0) + (tool.bestFor ? 1 : 0);
  }

  let score = 0;
  if (queryFolded.length >= 3 && tool._nameFolded.includes(queryFolded)) score += 10;
  if (queryFolded.length >= 4 && tool._catFolded.includes(queryFolded)) score += 7;
  if (queryFolded.length >= 4 && tool._searchBlob.includes(queryFolded)) score += 4;

  let matchedCount = 0;
  for (const tok of rawTokens) {
    if (tool._tokens.has(tok)) {
      score += 4.5;
      matchedCount++;
    } else if (tok.length >= 4 && tool._searchBlob.includes(tok)) {
      score += 2.5;
      matchedCount++;
    }
  }

  for (const tok of expandedTokens) {
    if (rawTokens.includes(tok)) continue;
    if (tool._tokens.has(tok)) {
      score += 2.2;
      matchedCount++;
    }
  }

  if (matchedCount === 0 && score === 0) return 0;
  if (!tool.deprecated && tool.status === "live") score += 2.5;
  else if (tool.deprecated) score -= 4;
  if (tool.bestFor) score += 0.8;
  if (tool.description) score += 0.5;
  if (tool.source === "awesome-osint-arsenal") score -= EXTRA_SOURCE_SCORE_PENALTY;
  return score;
}

function searchTools(query, { category = "", limit = 8, includeDeprecated = false, kbPath = DEFAULT_KB_PATH } = {}) {
  const kb = loadOsintKb(kbPath);
  const cleanQ = typeof query === "string" || typeof query === "number" ? String(query).trim() : "";
  const cleanCategory = typeof category === "string" || typeof category === "number" ? String(category).trim() : "";
  const queryFolded = foldTurkish(cleanQ);
  const categoryFilterFolded = foldTurkish(cleanCategory);
  const rawTokens = tokenizeSearchText(cleanQ);
  const expandedTokens = expandSearchTokens(rawTokens);
  const observables = detectObservables(cleanQ);

  // If only an observable was supplied, augment search tokens with its type
  const effectiveExpanded = [...expandedTokens];
  for (const obs of observables) {
    if (!effectiveExpanded.includes(obs.type)) effectiveExpanded.push(obs.type);
  }

  const matchedCategories = kb.categories
    .map((c) => {
      let cScore = 0;
      if (categoryFilterFolded && foldTurkish(c.name).includes(categoryFilterFolded)) cScore += 10;
      if (queryFolded && c._search.includes(queryFolded)) cScore += 6;
      for (const tok of effectiveExpanded) {
        if (c._search.includes(tok)) cScore += 2;
      }
      return { cat: c, score: cScore };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map(({ cat }) => ({
      name: cat.name,
      trName: cat.trName,
      count: cat.count,
      liveCount: cat.liveCount,
      subcategories: cat.subcategories.slice(0, 8),
    }));

  const scored = [];
  for (const tool of kb.tools) {
    if (!includeDeprecated && tool.deprecated) continue;
    const score = scoreToolEntry(tool, queryFolded, rawTokens, effectiveExpanded, categoryFilterFolded);
    if (score >= 3.0) {
      scored.push({ tool, score });
    }
  }

  scored.sort((a, b) => b.score - a.score || (a.tool.deprecated ? 1 : 0) - (b.tool.deprecated ? 1 : 0));
  const safeLimit = Math.max(1, Math.min(40, Number(limit) || 8));

  return {
    query: cleanQ,
    observables,
    matchedCategories,
    totalMatched: scored.length,
    tools: scored.slice(0, safeLimit).map(({ tool, score }) => {
      const legend = buildToolLegend(tool.flags, kb.meta?.legend);
      return {
        id: tool.id,
        name: tool.name,
        url: tool.url,
        category: tool.category,
        path: tool.path,
        description: tool.description,
        bestFor: tool.bestFor,
        input: tool.input,
        output: tool.output,
        pricing: tool.pricing,
        status: tool.status,
        opsec: tool.opsec,
        flags: legend.flags,
        legendTag: legend.legendTag,
        legendLabels: legend.legendLabels,
        score: Number(score.toFixed(1)),
      };
    }),
  };
}

function listCategories(kbPath = DEFAULT_KB_PATH) {
  const kb = loadOsintKb(kbPath);
  return {
    meta: kb.meta,
    categories: kb.categories.map((c) => ({
      name: c.name,
      trName: c.trName,
      count: c.count,
      liveCount: c.liveCount,
      subcategories: c.subcategories,
    })),
  };
}

function buildPromptContext(query, { maxTools = 6, kbPath = DEFAULT_KB_PATH } = {}) {
  if (!isOsintQuery(query)) return "";
  const res = searchTools(query, { limit: maxTools, kbPath });
  if (res.tools.length === 0 && res.observables.length === 0) return "";

  const lines = [];
  if (res.observables.length > 0) {
    lines.push(
      "Tespit Edilen OSINT Göstergeleri: " +
        res.observables
          .map((o) => `${o.label}=${o.value} (${o.tools.map((t) => `${t.name}: ${t.url}`).join(" | ")})`)
          .join("; ")
    );
  }
  if (res.matchedCategories.length > 0) {
    lines.push(
      "İlgili OSINT Framework Kategorileri: " +
        res.matchedCategories.map((c) => `${c.trName} [${c.liveCount} aktif araç]`).join(", ")
    );
  }
  if (res.tools.length > 0) {
    lines.push("OSINT Framework Eşleşen Araçlar (yalnızca bu doğrulanmış URL'leri öner):");
    for (const t of res.tools) {
      const flags = t.flags?.length ? ` [${t.flags.join(",")}]` : "";
      const summary = truncateCleanly(t.bestFor || t.description || t.path, 95);
      const nextLine = `- ${t.name}${flags} (${t.category}) => ${t.url}${summary ? ` — ${summary}` : ""}`;
      const candidate = [...lines, nextLine].join("\n");
      if (candidate.length > 1450) break;
      lines.push(nextLine);
    }
  }
  return lines.join("\n");
}

function formatOsintFallbackReply(query, kbPath = DEFAULT_KB_PATH) {
  if (!isOsintQuery(query)) return null;
  const res = searchTools(query, { limit: 5, kbPath });
  if (res.tools.length === 0 && res.observables.length === 0) return null;

  const parts = [];
  if (res.observables.length > 0) {
    const obs = res.observables[0];
    parts.push(
      `${obs.label} (${obs.value}) için hazır OSINT Framework rotası: ` +
        obs.tools.slice(0, 3).map((t) => `${t.name} (${t.url})`).join(" | ")
    );
  }
  if (res.tools.length > 0) {
    parts.push(
      `OSINT Framework (${res.totalMatched} eşleşme) en uygun araçlar: ` +
        res.tools
          .slice(0, 4)
          .map((t) => `${t.name} — ${t.url}`)
          .join(" | ")
    );
  }
  return parts.join(" • ");
}

function pickTopToolsForCategory(kb, catName, maxCount = 5) {
  return kb.tools
    .filter((t) => t.category === catName && !t.deprecated)
    .sort((a, b) => (b.bestFor ? 1 : 0) - (a.bestFor ? 1 : 0))
    .slice(0, maxCount)
    .map((t) => `${t.name} (${t.url})`);
}

function getTrainingFacts(kbPath = DEFAULT_KB_PATH) {
  const kb = loadOsintKb(kbPath);
  const facts = [
    {
      q: "OSINT Framework nedir ve kaç kategori ile araç içerir?",
      a: `Justin Nordine (lockfale) tarafından geliştirilen açık kaynaklı OSINT bilgi haritasıdır (osintframework.com / github.com/lockfale/OSINT-Framework). ${kb.meta.totalCategories} ana kategori, ${kb.meta.totalFolders} klasör ve ${kb.meta.totalTools} araç (${kb.meta.liveTools} aktif) içerir.`,
      source: "osint-framework",
    },
    {
      q: "OSINT Framework üzerindeki (T), (D), (R) ve (M) işaretleri ne anlama gelir?",
      a: "(T) yerel kurulum gerektiren araçları (Tool), (D) Google Dork gelişmiş arama sorgularını, (R) ücretsiz/kısmi erişim için kayıt (Registration) gerektiren siteleri, (M) ise URL içindeki arama teriminin elle düzenlenmesi (Manual) gerektiğini gösterir.",
      source: "osint-framework",
    },
  ];

  const categorySpecs = [
    ["Business Records", "Şirket araştırması, faaliyet raporu ve ticari kayıtlar için OSINT Framework araçları nelerdir?"],
    ["Compliance & Risk Intelligence", "Yaptırım taraması, AML/KYC, PEP ve gerçek faydalanıcı (FATCA/CRS uyumluluk) için OSINT Framework araçları nelerdir?"],
    ["Public Records", "Kamu kayıtları, mahkeme, mülk, vergi ve patent araştırması için OSINT Framework araçları nelerdir?"],
    ["Domain Name", "Alan adı, WHOIS, subdomain, crt.sh sertifika ve pasif DNS OSINT araçları nelerdir?"],
    ["Cloud Infrastructure", "AWS, Azure, GCP ve S3 bucket bulut altyapısı OSINT araçları nelerdir?"],
    ["IP & MAC Address", "IP adresi, ASN, BGP, Shodan port keşfi ve itibar kontrolü OSINT araçları nelerdir?"],
    ["Username", "Kullanıcı adı (username) ve sosyal profil taraması için OSINT Framework araçları nelerdir?"],
    ["Email Address", "E-posta doğrulama, veri sızıntısı ve tersine e-posta OSINT araçları nelerdir?"],
    ["People Search Engines", "Kişi arama ve açık profil tarama motorları OSINT Framework içinde hangileridir?"],
    ["Telephone Numbers", "Telefon numarası, operatör ve tersine numara OSINT araçları nelerdir?"],
    ["Social Networks", "Sosyal medya platformları (LinkedIn, X/Twitter, Instagram, Facebook, Reddit) OSINT araçları nelerdir?"],
    ["Instant Messaging", "Telegram, Discord, Slack ve mesajlaşma platformları OSINT araçları nelerdir?"],
    ["Images / Videos / Docs", "Görsel, yüz tanıma, EXIF metadata, video ve belge (PDF) OSINT araçları nelerdir?"],
    ["Geolocation Tools / Maps", "Coğrafi konum (GEOINT), koordinat, uydu ve SunCalc gölge analizi OSINT araçları nelerdir?"],
    ["Transportation", "Araç plakası/VIN, uçuş (ADS-B) ve denizcilik (AIS) ulaşım OSINT araçları nelerdir?"],
    ["Search Engines", "OSINT için özel arama motorları, Google Dork ve kod/akademik arama araçları nelerdir?"],
    ["Archives", "Web arşivi (Wayback Machine), önbellek ve sızıntı veri seti OSINT araçları nelerdir?"],
    ["Disinformation & Media Verification", "Dezenformasyon tespiti, deepfake analizi ve medya doğrulama OSINT araçları nelerdir?"],
    ["Blockchain & Cryptocurrency", "Bitcoin, Ethereum, DeFi, cüzdan ve blokzincir takibi için OSINT araçları nelerdir?"],
    ["Cyber Threat Intelligence", "Siber tehdit istihbaratı (CTI), CVE/NVD zafiyet, IOC ve phishing OSINT araçları nelerdir?"],
    ["Malicious File Analysis", "Zararlı dosya, hash, PCAP, Office/PDF ve malware analizi OSINT araçları nelerdir?"],
    ["Dark Web", "Dark Web, Tor ve onion araştırmaları için OSINT Framework kaynakları nelerdir?"],
    ["Encoding / Decoding", "Base64, Hex, XOR, barkod/QR ve JavaScript çözümleme OSINT araçları nelerdir?"],
    ["Tools", "OSINT otomasyonu, grafik ilişki haritalama ve keşif çerçeveleri nelerdir?"],
    ["AI Tools", "Yapay zekâ içerik tespiti ve OSINT için LLM araçları nelerdir?"],
    ["OpSec", "OSINT araştırmalarında operasyonel güvenlik (OpSec), persona ve anonimlik araçları nelerdir?"],
    ["Documentation / Evidence Capture", "OSINT belgeleme, ekran yakalama ve dijital kanıt koruma araçları nelerdir?"],
    ["Mobile OSINT", "Android ve iOS mobil uygulama / cihaz OSINT araçları nelerdir?"],
    ["Online Communities", "Forum, blog, IRC ve çevrimiçi topluluk arama OSINT araçları nelerdir?"],
    ["Language Translation", "Çok dilli OSINT araştırmaları için çeviri araçları nelerdir?"],
    ["Classifieds", "İlan ve ikinci el platformlarında OSINT taraması için hangi kaynaklar kullanılır?"],
    ["Dating", "Flört/tanışma platformlarında OSINT araştırması için listelenen kaynaklar nelerdir?"],
    ["Training", "OSINT pratik eğitimi, GeoGuessr ve doğrulama alıştırmaları nelerdir?"],
  ];

  for (const [catName, question] of categorySpecs) {
    const cat = kb.categories.find((c) => c.name === catName);
    if (!cat) continue;
    const topTools = pickTopToolsForCategory(kb, catName, 4);
    const subPreview = cat.subcategories.slice(0, 5).join(", ");
    const subText = subPreview ? ` Alt başlıklar: ${subPreview}.` : "";
    const answer = truncateCleanly(
      `${cat.trName} (${cat.liveCount} aktif araç): ${topTools.join(", ")}.${subText}`,
      580
    );
    facts.push({ q: question, a: answer, source: "osint-framework" });
  }

  return facts;
}

function buildTrainingPairs(limit = 40, kbPath = DEFAULT_KB_PATH) {
  return getTrainingFacts(kbPath)
    .slice(0, limit)
    .map((f) => ({ user: f.q, assistant: f.a }));
}

module.exports = {
  DEFAULT_KB_PATH,
  DEFAULT_LEGEND_LABELS,
  buildToolLegend,
  loadOsintKb,
  detectObservables,
  isOsintQuery,
  searchTools,
  listCategories,
  buildPromptContext,
  formatOsintFallbackReply,
  getTrainingFacts,
  buildTrainingPairs,
};
