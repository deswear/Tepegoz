const path = require("path");
const defaultStorage = require("../core/storage");

const FACTS_MAX = 300;
const HISTORY_MAX = 24;
const EPISODES_MAX = 40;
const FEEDBACK_MAX = 200;
const HABIT_PATTERNS_MAX = 50;
const FACT_ANSWER_MAX = 1200;
const EPISODE_SUMMARY_MAX = 320;

const CONCEPT_GROUPS = [
  ["kasiyor", "yavas", "donuyor", "isiniyor", "ram", "bellek", "wsl2", "termal", "sogutma", "cpu"],
  ["hukuk", "sinav", "vize", "final", "ictihat", "yargitay", "tmk", "tbk", "tck", "iuhf"],
  ["guvenlik", "siber", "acik", "owasp", "cve", "ssrf", "xss", "ctf", "pentest", "osint"],
  ["not", "hatirlat", "alarm", "pano", "kayit", "gorev", "rutin"],
  ["finans", "kripto", "quant", "fatca", "crs", "aml", "piyasa"],
];

const TURKISH_STOPWORDS = new Set([
  "nedir", "nerede", "neresi", "hangi", "nasil", "kac", "icin", "bana", "sadece",
  "cevabi", "yaz", "olan", "bir", "bu", "su", "ve", "ile", "mi", "ama", "fakat",
  "gibi", "daha", "cok", "sen", "ben", "biz", "dostum", "argus", "jarvis", "de",
  "da", "ki", "ne", "var", "yok", "oldu", "veya", "ya", "hem", "ise",
]);

const TRANSIENT_QUERY_RE = /\b(ram|bellek|durum|saat\s*kac|kac\s*mb|kac\s*gb|uptime|roast|gaz\s*ver|temp|indirilen|kilitle|ekrani\s*kilit)\b/;
const GREETING_WORD_RE = /^(?:selam|merhaba|naber|annaber|nasilsin|iyiyim|gunaydin|iyi\s*aksamlar|iyi\s*geceler|hey|hi|hello|test|deneme|duyuyor\s*musun|tamam|ok|eyvallah|tesekkur|tesekkurler|sag\s*ol|dostum|argus|jarvis|kanka)(?:\s+(?:selam|merhaba|naber|annaber|nasilsin|iyiyim|gunaydin|iyi\s*aksamlar|iyi\s*geceler|hey|hi|hello|test|deneme|duyuyor\s*musun|tamam|ok|eyvallah|tesekkur|tesekkurler|sag\s*ol|dostum|argus|jarvis|kanka))*$/;
const QUIZ_BOILERPLATE_RE = /(sadece|tek\s+(kelime(yle)?|cumle(yle)?|sayi(yi)?))[^.?!]*\byaz\.?\s*$/i;
const DURABLE_CUE_RE = /\b(unutma|hatirla|bundan\s+sonra|benim\s+adim|bana\s+.+\s+de|her\s+zaman|tercih\s+ederim|sevmem|severim|calisiyorum|hedefim|projem)\b/i;

const TR_SUFFIXES = [
  "larimiz", "lerimiz", "lariniz", "leriniz", "larindan", "lerinden",
  "sindaki", "sindeki", "daki", "deki", "taki", "teki",
  "lerim", "larim", "lerin", "larin",
  "imiz", "umuz", "iniz", "unuz",
  "lar", "ler", "nin", "nun", "den", "dan", "ten", "tan",
  "nda", "nde", "yla", "yle", "sin", "sun", "yor",
  "ecek", "acak", "mis", "mus", "dir", "dur",
  "tir", "tur", "lik", "luk", "ci", "cu",
  "si", "su", "ni", "nu", "na", "ne", "ya", "ye",
  "da", "de", "ta", "te",
  "im", "um", "em", "in", "un",
  "i", "u", "e", "a", "m",
];

function hasMojibake(text) {
  return /\uFFFD/.test(String(text || ""));
}

function truncateCleanly(text, maxLen) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (s.length <= maxLen) return s;
  const slice = s.slice(0, maxLen);
  const sentenceEnd = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("! "), slice.lastIndexOf("? "));
  if (sentenceEnd >= Math.floor(maxLen * 0.6)) {
    return slice.slice(0, sentenceEnd + 1).trim();
  }
  const lastSpace = slice.lastIndexOf(" ");
  if (lastSpace >= Math.floor(maxLen * 0.6)) {
    return slice.slice(0, lastSpace).trim();
  }
  return slice.trim();
}

function foldTurkish(text) {
  return String(text || "")
    .normalize("NFC")
    .replace(/İ/g, "i")
    .replace(/I/g, "ı")
    .toLocaleLowerCase("tr-TR")
    .replace(/\u0307/g, "")
    .replace(/ç/g, "c")
    .replace(/ğ/g, "g")
    .replace(/ı/g, "i")
    .replace(/ö/g, "o")
    .replace(/ş/g, "s")
    .replace(/ü/g, "u")
    .replace(/â/g, "a")
    .replace(/î/g, "i")
    .replace(/û/g, "u");
}

function getTurkishStems(token) {
  const stems = [];
  let cur = token;
  for (let step = 0; step < 4 && cur.length >= 5; step++) {
    let matched = false;
    for (const suffix of TR_SUFFIXES) {
      const minBase = suffix.length <= 2 ? 4 : 3;
      if (cur.endsWith(suffix) && cur.length - suffix.length >= minBase) {
        cur = cur.slice(0, cur.length - suffix.length);
        stems.push(cur);
        matched = true;
        break;
      }
    }
    if (!matched) break;
  }
  return stems;
}

function extractRootTokens(text) {
  const folded = foldTurkish(text);
  const rawTokens = folded.split(/[^a-z0-9]+/).filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const tok of rawTokens) {
    if (tok.length < 2 || TURKISH_STOPWORDS.has(tok)) continue;
    const stems = getTurkishStems(tok);
    const root = stems.length ? stems[stems.length - 1] : tok;
    if (TURKISH_STOPWORDS.has(root)) continue;
    if (!seen.has(root)) {
      seen.add(root);
      out.push(root);
    }
  }
  return out;
}

function tokenize(text, { includeStems = true } = {}) {
  const folded = foldTurkish(text);
  const rawTokens = folded.split(/[^a-z0-9]+/).filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const tok of rawTokens) {
    if (tok.length < 2 || TURKISH_STOPWORDS.has(tok)) continue;
    if (!seen.has(tok)) {
      seen.add(tok);
      out.push(tok);
    }
    if (includeStems) {
      for (const stem of getTurkishStems(tok)) {
        if (stem.length >= 3 && !TURKISH_STOPWORDS.has(stem) && !seen.has(stem)) {
          seen.add(stem);
          out.push(stem);
        }
      }
    }
  }
  return out;
}

function cleanQuestion(q) {
  return String(q || "")
    .replace(/[.,!?]?\s*(sadece|tek\s+(kelime(yle)?|cümle(yle)?|cumle(yle)?|sayı(yı)?|sayi(yi)?))[^.?!]*\byaz\.?\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isCleanStyleSample(msg) {
  const clean = String(msg || "").replace(/\s+/g, " ").trim();
  if (clean.length < 4 || clean.length > 140) return false;
  if (hasMojibake(clean)) return false;
  if (/^https?:\/\/\S+$/i.test(clean)) return false;
  if (/^[\d\s+\-*/=.,!?]+$/.test(clean)) return false;
  if (QUIZ_BOILERPLATE_RE.test(clean)) return false;
  return true;
}

function isGreetingText(text) {
  const cleaned = foldTurkish(text).replace(/[,!?.:;'"-]+/g, " ").replace(/\s+/g, " ").trim();
  return Boolean(cleaned) && GREETING_WORD_RE.test(cleaned);
}

function shouldLearnFact(question, answer) {
  const q = cleanQuestion(question);
  const a = String(answer || "").trim();
  if (!q || !a) return false;
  if (hasMojibake(q) || hasMojibake(a)) return false;
  if (q.length < 6 || q.length > 260 || a.length < 2 || a.length > FACT_ANSWER_MAX) return false;
  if (/^(net kesik ama buradayım|bir cevap üretemedim|bağlantı)/i.test(a)) return false;

  const foldedQ = foldTurkish(q).replace(/\s+/g, " ").trim();
  if (isGreetingText(foldedQ)) return false;
  if (TRANSIENT_QUERY_RE.test(foldedQ)) return false;
  if (tokenize(q, { includeStems: false }).length < 2) return false;
  return true;
}

function extractDurablePreference(userMsg) {
  const clean = String(userMsg || "").replace(/\s+/g, " ").trim();
  if (clean.length < 10 || clean.length > 140 || hasMojibake(clean)) return null;
  if (!DURABLE_CUE_RE.test(foldTurkish(clean))) return null;
  return clean.slice(0, 120);
}

function detectInlineCorrection(userMsg) {
  const clean = String(userMsg || "").replace(/\s+/g, " ").trim();
  if (clean.length < 6 || clean.length > 260 || hasMojibake(clean)) return null;
  const patterns = [
    /^(?:hay[ıi]r|yok|yanl[ıi][şs]|hata|[öo]yle\s+de[ğg]il)[\s,:-]+(?:do[ğg]rusu(?:\s+[şs]u)?[\s:,-]*)?(.{3,240})$/i,
    /^(?:do[ğg]rusu(?:\s+[şs]u)?|bunu\s+d[üu]zelt|d[üu]zelt(?:me)?)[\s:,-]+(.{3,240})$/i,
  ];
  for (const re of patterns) {
    const m = clean.match(re);
    if (m && m[1]) {
      const candidate = m[1].trim();
      if (candidate.length >= 2 && !candidate.endsWith("?")) return candidate;
    }
  }
  return null;
}

function charTrigrams(text) {
  const s = ` ${foldTurkish(text).replace(/[^a-z0-9]+/g, " ").trim()} `;
  const map = new Map();
  for (let i = 0; i <= s.length - 3; i++) {
    const tri = s.slice(i, i + 3);
    map.set(tri, (map.get(tri) || 0) + 1);
  }
  return map;
}

function cosineTrigramSimilarity(mapA, mapB) {
  if (mapA.size === 0 || mapB.size === 0) return 0;
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (const v of mapA.values()) magA += v * v;
  for (const v of mapB.values()) magB += v * v;
  for (const [k, va] of mapA.entries()) {
    const vb = mapB.get(k);
    if (vb) dot += va * vb;
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom > 0 ? dot / denom : 0;
}

function expandConceptTags(tokens) {
  const tags = new Set();
  for (const tok of tokens) {
    for (let i = 0; i < CONCEPT_GROUPS.length; i++) {
      if (CONCEPT_GROUPS[i].includes(tok)) tags.add(i);
    }
  }
  return tags;
}

function jaccardSimilarity(tokensA, tokensB) {
  if (!tokensA.length || !tokensB.length) return 0;
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

function isNearDuplicateText(textA, textB, threshold = 0.6) {
  const normA = foldTurkish(textA).trim();
  const normB = foldTurkish(textB).trim();
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  const setA = new Set(extractRootTokens(normA));
  const setB = new Set(extractRootTokens(normB));
  if (setA.size === 0 || setB.size === 0) return false;
  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter++;
  }
  const union = setA.size + setB.size - inter;
  const jaccard = union > 0 ? inter / union : 0;
  const containment = inter / Math.min(setA.size, setB.size);
  return jaccard >= threshold || (inter >= 2 && containment >= 0.66);
}

function computeQuestionMatch(q1, q2) {
  const normA = foldTurkish(cleanQuestion(q1));
  const normB = foldTurkish(cleanQuestion(q2));
  if (!normA || !normB) return { matched: false, score: 0 };
  if (normA === normB) return { matched: true, score: 1 };
  const setA = new Set(extractRootTokens(normA));
  const setB = new Set(extractRootTokens(normB));
  if (setA.size === 0 || setB.size === 0) return { matched: false, score: 0 };
  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter++;
  }
  const union = setA.size + setB.size - inter;
  const jaccard = union > 0 ? inter / union : 0;
  const containment = inter / Math.min(setA.size, setB.size);
  const matched = jaccard >= 0.72 || (inter >= 3 && containment >= 0.75);
  return { matched, score: Math.max(jaccard, inter >= 3 ? containment * 0.9 : 0) };
}

function getFactPriority(f) {
  let pri = (f.score || 0) * 10;
  if (f.source === "user_correction" || f.source === "manual") pri += 50;
  else if (f.source === "feedback_up") pri += 30;
  else if (String(f.source || "").startsWith("consolidate:")) pri -= 15;
  return pri;
}

function createMemoryStore({ baseDir, storage = defaultStorage } = {}) {
  const FACTS_FILE = path.join(baseDir, "learned-facts.json");
  const HISTORY_FILE = path.join(baseDir, "chat-history.json");
  const EPISODES_FILE = path.join(baseDir, "episodic-memory.json");
  const FEEDBACK_FILE = path.join(baseDir, "feedback-log.json");
  const HABITS_FILE = path.join(baseDir, "habit-patterns.json");

  storage.protectFile(FACTS_FILE);

  function loadCleanFacts() {
    const raw = storage.readJson(FACTS_FILE, []);
    if (!Array.isArray(raw)) return [];
    const cleaned = [];
    let dirty = false;
    for (const item of raw) {
      if (!item || typeof item.q !== "string" || typeof item.a !== "string") {
        dirty = true;
        continue;
      }
      if (hasMojibake(item.q) || hasMojibake(item.a)) {
        dirty = true;
        continue;
      }
      const foldedQ = foldTurkish(item.q).trim();
      if (isGreetingText(foldedQ) || TRANSIENT_QUERY_RE.test(foldedQ)) {
        dirty = true;
        continue;
      }
      const normalizedItem = {
        q: cleanQuestion(item.q),
        a: truncateCleanly(item.a, FACT_ANSWER_MAX),
        at: item.at || new Date().toISOString(),
        updatedAt: item.updatedAt || item.at || new Date().toISOString(),
        hits: Number.isFinite(item.hits) ? item.hits : 1,
        score: Number.isFinite(item.score) ? item.score : 0,
        source: item.source || "legacy",
      };
      const dupIdx = cleaned.findIndex((c) => computeQuestionMatch(normalizedItem.q, c.q).matched);
      if (dupIdx !== -1) {
        dirty = true;
        if (getFactPriority(normalizedItem) > getFactPriority(cleaned[dupIdx])) {
          cleaned[dupIdx] = { ...normalizedItem, hits: Math.max(normalizedItem.hits, cleaned[dupIdx].hits) + 1 };
        }
        continue;
      }
      cleaned.push(normalizedItem);
    }
    if (dirty) {
      storage.writeJsonAtomic(FACTS_FILE, cleaned.slice(0, FACTS_MAX));
    }
    return cleaned;
  }

  let facts = loadCleanFacts();
  let chatHistory = (() => {
    const raw = storage.readJson(HISTORY_FILE, []);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (m) =>
          m &&
          typeof m === "object" &&
          !Array.isArray(m) &&
          (m.role === "user" || m.role === "assistant") &&
          typeof m.content === "string"
      )
      .slice(-HISTORY_MAX);
  })();
  let episodes = (() => {
    const raw = storage.readJson(EPISODES_FILE, []);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((e) => e && typeof e === "object" && !Array.isArray(e) && typeof e.summary === "string" && e.summary.trim())
      .map((e) => ({
        ...e,
        topics: Array.isArray(e.topics) ? e.topics.filter((t) => typeof t === "string") : [],
      }))
      .slice(0, EPISODES_MAX);
  })();
  let feedbackLog = (() => {
    const raw = storage.readJson(FEEDBACK_FILE, []);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (fb) =>
          fb &&
          typeof fb === "object" &&
          !Array.isArray(fb) &&
          (fb.rating === 1 || fb.rating === -1) &&
          typeof fb.userMsg === "string" &&
          typeof fb.aiReply === "string"
      )
      .map((fb) => ({
        ...fb,
        tools: Array.isArray(fb.tools) ? fb.tools : [],
        correction: typeof fb.correction === "string" ? fb.correction : "",
      }))
      .slice(0, FEEDBACK_MAX);
  })();
  let habitPatterns = (() => {
    const raw = storage.readJson(HABITS_FILE, []);
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (h) =>
          h &&
          typeof h === "object" &&
          !Array.isArray(h) &&
          typeof h.norm === "string" &&
          typeof h.sample === "string" &&
          Number.isFinite(h.count)
      )
      .slice(0, HABIT_PATTERNS_MAX);
  })();

  function persistFacts() {
    storage.writeJsonAtomic(FACTS_FILE, facts.slice(0, FACTS_MAX));
  }

  function persistHistory() {
    storage.writeJsonQueued(HISTORY_FILE, chatHistory.slice(-HISTORY_MAX)).catch(() => {});
  }

  function persistEpisodes() {
    storage.writeJsonQueued(EPISODES_FILE, episodes.slice(0, EPISODES_MAX)).catch(() => {});
  }

  function persistFeedback() {
    storage.writeJsonQueued(FEEDBACK_FILE, feedbackLog.slice(0, FEEDBACK_MAX)).catch(() => {});
  }

  function persistHabits() {
    storage.writeJsonQueued(HABITS_FILE, habitPatterns.slice(0, HABIT_PATTERNS_MAX)).catch(() => {});
  }

  function findBestMatchingFactIndex(query) {
    let bestIdx = -1;
    let bestSim = 0;
    let matched = false;

    for (let i = 0; i < facts.length; i++) {
      const m = computeQuestionMatch(query, facts[i].q);
      if (m.score === 1) return { idx: i, sim: 1, matched: true };
      if (m.score > bestSim) {
        bestSim = m.score;
        bestIdx = i;
        matched = m.matched;
      }
    }
    return { idx: bestIdx, sim: bestSim, matched };
  }

  function rememberFact(question, answer, { source = "ai", force = false } = {}) {
    const q = cleanQuestion(question);
    const a = truncateCleanly(answer, FACT_ANSWER_MAX);
    if (!force && !shouldLearnFact(q, a)) return { saved: false, reason: "filtered" };
    if (!q || !a || hasMojibake(q) || hasMojibake(a)) return { saved: false, reason: "invalid" };

    const nowIso = new Date().toISOString();
    const { idx, sim, matched } = findBestMatchingFactIndex(q);
    if (idx !== -1 && (matched || sim >= 0.72)) {
      const existing = facts[idx];
      if (!force) {
        const existingProtected =
          existing.source === "user_correction" ||
          existing.source === "manual" ||
          (existing.score || 0) > 0 ||
          (String(source).startsWith("consolidate:") && existing.a.length >= a.length * 0.7);
        if (existingProtected || existing.a === a) {
          existing.hits = (existing.hits || 1) + 1;
          existing.updatedAt = nowIso;
          persistFacts();
          return { saved: false, updated: false, skippedDuplicate: true, fact: existing };
        }
      }
      if (existing.a === a && !force) {
        existing.hits = (existing.hits || 1) + 1;
        existing.updatedAt = nowIso;
        persistFacts();
        return { saved: true, updated: false, fact: existing };
      }
      existing.a = a;
      existing.updatedAt = nowIso;
      existing.source = source;
      existing.hits = (existing.hits || 1) + 1;
      if (force && existing.score < 0) existing.score = 0;
      persistFacts();
      return { saved: true, updated: true, fact: existing };
    }

    const entry = { q, a, at: nowIso, updatedAt: nowIso, hits: 1, score: 0, source };
    facts.unshift(entry);
    facts = facts.slice(0, FACTS_MAX);
    persistFacts();
    return { saved: true, updated: false, fact: entry };
  }

  function forgetFact(query) {
    const clean = cleanQuestion(query);
    if (!clean) return { removed: 0, remaining: facts.length };
    const qFolded = foldTurkish(clean);
    const { idx, sim } = findBestMatchingFactIndex(clean);

    let removedCount = 0;
    if (idx !== -1 && (sim >= 0.45 || foldTurkish(facts[idx].q).includes(qFolded))) {
      facts.splice(idx, 1);
      removedCount = 1;
    } else {
      const qTokens = tokenize(clean);
      if (qTokens.length > 0) {
        const before = facts.length;
        facts = facts.filter((f) => {
          const overlap = tokenize(`${f.q} ${f.a}`).filter((t) => qTokens.includes(t)).length;
          return overlap < Math.min(2, qTokens.length);
        });
        removedCount = before - facts.length;
      }
    }

    if (removedCount > 0) persistFacts();
    return { removed: removedCount, remaining: facts.length };
  }

  function scoreItems(query, docs, { limit = 5, minScore = 1.0 } = {}) {
    const qTokens = tokenize(query);
    if (qTokens.length === 0 || docs.length === 0) return [];
    const qExact = new Set(tokenize(query, { includeStems: false }));
    const qFolded = foldTurkish(query).trim();
    const qTrigrams = charTrigrams(query);
    const qConcepts = expandConceptTags(qTokens);

    // Compute simple IDF across docs so rare domain words outweigh common verbs
    const df = new Map();
    const docTokenLists = docs.map((d) => {
      const toks = new Set(tokenize(d.text));
      for (const t of toks) df.set(t, (df.get(t) || 0) + 1);
      return toks;
    });

    const nDocs = docs.length;
    const scored = [];
    for (let i = 0; i < docs.length; i++) {
      const d = docs[i];
      const dToks = docTokenLists[i];
      let score = 0;
      for (const qt of qTokens) {
        if (!dToks.has(qt)) continue;
        const idf = Math.max(1.0, Math.log(1 + (nDocs + 2) / ((df.get(qt) || 0) + 0.5)));
        score += qExact.has(qt) ? 1.5 * idf : 1.0 * idf;
      }
      if (qFolded.length >= 6 && foldTurkish(d.text).includes(qFolded)) {
        score += 2.0;
      }
      if (qConcepts.size > 0) {
        const dConcepts = expandConceptTags(Array.from(dToks));
        let conceptOverlap = 0;
        for (const c of qConcepts) {
          if (dConcepts.has(c)) conceptOverlap++;
        }
        if (conceptOverlap > 0) score += Math.min(2.0, conceptOverlap * 1.05);
      }
      const triSim = cosineTrigramSimilarity(qTrigrams, charTrigrams(d.text));
      if (triSim >= 0.22) {
        score += triSim * 3.0;
      }
      if (score >= minScore) {
        score += (d.boost || 0);
        scored.push({ item: d.raw, score });
      }
    }

    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.item);
  }

  function recallContext(query, { notes = [], plugins = [], limit = 5 } = {}) {
    const eligibleFacts = facts
      .filter((f) => (f.score ?? 0) > -2)
      .map((f) => ({
        raw: f,
        text: `${f.q} ${f.a}`,
        boost: Math.max(-1, Math.min(2, (f.score || 0) * 0.4)),
      }));

    const eligibleNotes = (Array.isArray(notes) ? notes : [])
      .filter((n) => n && n.text && !hasMojibake(n.text) && n.source !== "Echo Chamber (Bulut)")
      .map((n) => ({
        raw: n,
        text: `${n.source || ""} ${n.text}`,
        boost: n.readOnly ? 0 : 0.2,
      }));

    const eligiblePlugins = (Array.isArray(plugins) ? plugins : [])
      .filter((p) => p && p.name)
      .map((p) => ({
        raw: p,
        text: `${p.name} ${(p.urls || []).join(" ")}`,
        boost: 0.1,
      }));

    return {
      facts: scoreItems(query, eligibleFacts, { limit, minScore: 0.9 }),
      notes: scoreItems(query, eligibleNotes, { limit: Math.min(3, limit), minScore: 1.0 }),
      plugins: scoreItems(query, eligiblePlugins, { limit: 3, minScore: 0.8 }),
    };
  }

  function distillEvictedTurns(evictedTurns) {
    if (!Array.isArray(evictedTurns) || evictedTurns.length === 0) return;
    const userLines = evictedTurns
      .filter((m) => m.role === "user" && !hasMojibake(m.content))
      .map((m) => String(m.content || "").trim())
      .filter((t) => t.length >= 6 && !isGreetingText(t));
    if (userLines.length === 0) return;

    const topics = tokenize(userLines.join(" "), { includeStems: false }).slice(0, 6);
    const summary = userLines
      .slice(0, 3)
      .map((l) => l.slice(0, 75))
      .join(" | ")
      .slice(0, 220);

    episodes.unshift({
      id: `ep_${Date.now()}`,
      at: new Date().toISOString(),
      topics,
      summary,
    });
    episodes = episodes.slice(0, EPISODES_MAX);
    persistEpisodes();
  }

  function pushHistory(userMsg, aiMsg) {
    const u = String(userMsg || "").trim();
    const a = String(aiMsg || "").trim();
    if (!u || !a) return;
    const now = new Date().toISOString();
    chatHistory.push({ role: "user", content: u, at: now });
    chatHistory.push({ role: "assistant", content: a, at: now });

    if (chatHistory.length > HISTORY_MAX) {
      const overflow = chatHistory.length - HISTORY_MAX;
      const evicted = chatHistory.slice(0, overflow);
      chatHistory = chatHistory.slice(overflow);
      distillEvictedTurns(evicted);
    }
    persistHistory();
  }

  function getHistory(limit = 8) {
    return chatHistory.slice(-limit).map((m) => ({ role: m.role, content: m.content }));
  }

  function recordFeedback({ userMsg, aiReply, providerUsed = "", tools = [], rating, correction = "" }) {
    const numRating = Number(rating) >= 1 ? 1 : -1;
    const cleanUser = String(userMsg || "").trim();
    const cleanReply = String(aiReply || "").trim();
    const cleanCorr = String(correction || "").trim();

    const entry = {
      id: `fb_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      at: new Date().toISOString(),
      rating: numRating,
      userMsg: truncateCleanly(cleanUser, 800),
      aiReply: truncateCleanly(cleanReply, 1200),
      providerUsed: String(providerUsed || ""),
      tools: Array.isArray(tools) ? tools : [],
      correction: truncateCleanly(cleanCorr, 800),
    };
    feedbackLog.unshift(entry);
    feedbackLog = feedbackLog.slice(0, FEEDBACK_MAX);
    persistFeedback();

    let factAction = null;
    if (cleanUser) {
      const { idx, sim } = findBestMatchingFactIndex(cleanUser);
      if (numRating > 0) {
        if (idx !== -1 && sim >= 0.75) {
          facts[idx].score = (facts[idx].score || 0) + 1;
          facts[idx].updatedAt = entry.at;
          persistFacts();
          factAction = "boosted";
        } else if (shouldLearnFact(cleanUser, cleanReply)) {
          rememberFact(cleanUser, cleanReply, { source: "feedback_up", force: true });
          factAction = "learned";
        }
      } else {
        if (idx !== -1 && sim >= 0.65) {
          facts[idx].score = (facts[idx].score || 0) - 2;
          if (facts[idx].score <= -2 && !cleanCorr) {
            facts.splice(idx, 1);
            factAction = "pruned";
          } else {
            factAction = "penalized";
          }
          persistFacts();
        }
        if (cleanCorr) {
          rememberFact(cleanUser, cleanCorr, { source: "user_correction", force: true });
          factAction = "corrected";
        }
      }
    }

    return { ok: true, feedback: entry, factAction };
  }

  function analyzeHabits({ autopilotLog = [], plugins = [] } = {}) {
    const hourBuckets = { gece: 0, sabah: 0, ogle: 0, aksam: 0 };
    let ramSpikes = 0;

    for (const item of Array.isArray(autopilotLog) ? autopilotLog : []) {
      const d = item?.iso ? new Date(item.iso) : null;
      if (d && !Number.isNaN(d.getTime())) {
        const h = d.getHours();
        if (h < 6) hourBuckets.gece++;
        else if (h < 12) hourBuckets.sabah++;
        else if (h < 18) hourBuckets.ogle++;
        else hourBuckets.aksam++;
      }
      if (/RAM/i.test(String(item?.title || ""))) ramSpikes++;
    }

    const peakBucket = Object.entries(hourBuckets).sort((a, b) => b[1] - a[1])[0];
    const topPlugins = (Array.isArray(plugins) ? plugins : [])
      .filter((p) => (p.runCount || 0) > 0)
      .sort((a, b) => (b.runCount || 0) - (a.runCount || 0))
      .slice(0, 3)
      .map((p) => `${p.name} (${p.runCount}x)`);

    const existingPluginNames = new Set(
      (Array.isArray(plugins) ? plugins : []).map((p) => foldTurkish(p.name || ""))
    );
    const candidatePattern = habitPatterns
      .filter((h) => h.count >= 3 && !existingPluginNames.has(foldTurkish(h.sample)))
      .sort((a, b) => b.count - a.count)[0];
    const skillSuggestion = candidatePattern
      ? { sample: candidatePattern.sample, count: candidatePattern.count }
      : null;

    const parts = [];
    if (peakBucket && peakBucket[1] > 0) parts.push(`Yoğun zaman: ${peakBucket[0]}`);
    if (topPlugins.length > 0) parts.push(`Sık modüller: ${topPlugins.join(", ")}`);
    if (ramSpikes >= 3) parts.push(`Son loglarda ${ramSpikes} RAM uyarısı`);
    if (skillSuggestion) parts.push(`Sık tekrarlanan istek: "${skillSuggestion.sample}" (${skillSuggestion.count}x)`);

    return {
      hourBuckets,
      ramSpikes,
      topPlugins,
      skillSuggestion,
      summaryLine: parts.join(" | "),
    };
  }

  function recordCommandPattern(userMsg) {
    const clean = String(userMsg || "").replace(/\s+/g, " ").trim();
    if (clean.length < 4 || clean.length > 100 || hasMojibake(clean)) return null;
    if (isGreetingText(clean)) return null;
    const norm = tokenize(clean, { includeStems: false }).slice(0, 6).join(" ");
    if (!norm || norm.length < 4) return null;

    const now = new Date().toISOString();
    const existing = habitPatterns.find((h) => h.norm === norm);
    if (existing) {
      existing.count = (existing.count || 1) + 1;
      existing.lastAt = now;
      existing.sample = clean;
    } else {
      habitPatterns.unshift({ norm, sample: clean, count: 1, lastAt: now });
      habitPatterns = habitPatterns.slice(0, HABIT_PATTERNS_MAX);
    }
    persistHabits();
    return existing || habitPatterns[0];
  }

  function getToolFeedbackWarnings() {
    const counts = new Map();
    for (const fb of feedbackLog) {
      for (const t of Array.isArray(fb.tools) ? fb.tools : []) {
        const name = typeof t === "string" ? t : t?.tool;
        if (!name) continue;
        const stat = counts.get(name) || { pos: 0, neg: 0 };
        if (fb.rating > 0) stat.pos++;
        else stat.neg++;
        counts.set(name, stat);
      }
    }
    const warnings = [];
    for (const [tool, s] of counts.entries()) {
      if (s.neg >= 2 && s.neg > s.pos) {
        warnings.push(`"${tool}" aracı son ${s.neg} kez olumsuz geri bildirim aldı; kullanıcı açıkça istemedikçe tetikleme.`);
      }
    }
    return warnings;
  }

  function sanitizeModelTag(tag, fallback) {
    const cleaned = typeof tag === "string" ? tag.replace(/[\r\n\0-\x1f\x7f]/g, "").trim() : "";
    return /^[a-zA-Z0-9._:/-]+$/.test(cleaned) ? cleaned : fallback;
  }

  function sanitizeModelfileBlock(text) {
    let clean = String(text || "").replace(/"""/g, "'''").trim();
    if (clean.startsWith('"')) clean = " " + clean;
    if (clean.endsWith('"')) clean = clean + " ";
    return clean;
  }

  function buildOllamaTwinConfig({ baseModel = "homunculus-q3:latest", modelName = "jarvis-twin:latest", twinProfile, personaPrompt, maxPairs = 24, extraPairs = [], priorityPairs = [] } = {}) {
    const safeBaseModel = sanitizeModelTag(baseModel, "homunculus-q3:latest");
    const safeModelName = sanitizeModelTag(modelName, "jarvis-twin:latest");
    const sys = sanitizeModelfileBlock(
      personaPrompt ||
        `Sen ${twinProfile?.assistantName || "TEPEGÖZ"}. Kısa, net, Türkçe ve direkt aksiyon odaklı konuş.`
    );

    const pairs = [];
    const seen = new Set();
    const addPair = (u, a) => {
      const user = sanitizeModelfileBlock(u);
      const assistant = sanitizeModelfileBlock(a);
      if (!user || !assistant || hasMojibake(user) || hasMojibake(assistant)) return;
      const key = foldTurkish(user);
      if (seen.has(key)) return;
      seen.add(key);
      pairs.push({ user, assistant });
    };

    for (const pp of Array.isArray(priorityPairs) ? priorityPairs : []) {
      if (pairs.length >= maxPairs) break;
      if (pp && typeof pp === "object") addPair(pp.user ?? pp.q, pp.assistant ?? pp.a);
    }
    for (const fb of feedbackLog) {
      if (pairs.length >= maxPairs) break;
      if (fb.rating < 0 && fb.correction) addPair(fb.userMsg, fb.correction);
      else if (fb.rating > 0) addPair(fb.userMsg, fb.aiReply);
    }
    for (const f of facts) {
      if (pairs.length >= maxPairs) break;
      if ((f.score ?? 0) >= 0) addPair(f.q, f.a);
    }
    for (const ep of Array.isArray(extraPairs) ? extraPairs : []) {
      if (pairs.length >= maxPairs) break;
      if (ep && typeof ep === "object") addPair(ep.user ?? ep.q, ep.assistant ?? ep.a);
    }

    const messages = [{ role: "system", content: sys }];
    const mfLines = [
      `FROM ${safeBaseModel}`,
      "PARAMETER num_ctx 4096",
      "PARAMETER temperature 0.65",
      `SYSTEM """\n${sys}\n"""`,
    ];

    for (const p of pairs) {
      messages.push({ role: "user", content: p.user });
      messages.push({ role: "assistant", content: p.assistant });
      mfLines.push(`MESSAGE user """${p.user}"""`);
      mfLines.push(`MESSAGE assistant """${p.assistant}"""`);
    }

    return {
      modelName: safeModelName,
      baseModel: safeBaseModel,
      system: sys,
      parameters: { num_ctx: 4096, temperature: 0.65 },
      messages,
      pairCount: pairs.length,
      modelfile: mfLines.join("\n") + "\n",
    };
  }

  function addEpisode(summary, topics = []) {
    const clean = truncateCleanly(summary, EPISODE_SUMMARY_MAX);
    if (!clean || hasMojibake(clean)) return null;
    if (episodes.some((e) => isNearDuplicateText(e.summary, clean, 0.72))) return null;
    const ep = {
      id: `ep_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      at: new Date().toISOString(),
      topics: Array.isArray(topics) && topics.length ? topics.slice(0, 6) : tokenize(clean, { includeStems: false }).slice(0, 6),
      summary: clean,
    };
    episodes.unshift(ep);
    episodes = episodes.slice(0, EPISODES_MAX);
    persistEpisodes();
    return ep;
  }

  function exportTrainingDataset({ twinProfile, personaPrompt, extraPairs = [] } = {}) {
    const sys = String(
      personaPrompt ||
        `Sen ${twinProfile?.assistantName || "TEPEGÖZ"}. Kısa, net, Türkçe ve direkt aksiyon odaklı konuş.`
    ).trim();
    const lines = [];
    const seenUsers = new Set();

    const pushSample = (user, assistant, meta = {}) => {
      const u = String(user || "").trim();
      const a = String(assistant || "").trim();
      if (!u || !a || hasMojibake(u) || hasMojibake(a)) return;
      const key = foldTurkish(u);
      if (seenUsers.has(key)) return;
      seenUsers.add(key);
      lines.push(
        JSON.stringify({
          messages: [
            { role: "system", content: sys },
            { role: "user", content: u },
            { role: "assistant", content: a },
          ],
          meta,
        })
      );
    };

    // 1. Highest priority: user corrections & positive feedback
    for (const fb of feedbackLog) {
      if (fb.rating < 0 && fb.correction) {
        pushSample(fb.userMsg, fb.correction, { source: "correction", at: fb.at });
      } else if (fb.rating > 0) {
        pushSample(fb.userMsg, fb.aiReply, { source: "feedback_up", at: fb.at });
      }
    }

    // 2. Curated learned facts with non-negative score
    for (const f of facts) {
      if ((f.score ?? 0) < 0) continue;
      pushSample(f.q, f.a, { source: f.source || "learned_fact", hits: f.hits || 1 });
    }

    // 3. Domain knowledge pairs (e.g. OSINT Framework) appended after user feedback & facts
    for (const ep of Array.isArray(extraPairs) ? extraPairs : []) {
      if (!ep || typeof ep !== "object") continue;
      pushSample(ep.user ?? ep.q, ep.assistant ?? ep.a, { source: ep.source || "osint_framework" });
    }

    return {
      jsonl: lines.join("\n") + (lines.length ? "\n" : ""),
      count: lines.length,
      stats: {
        factsCount: facts.length,
        feedbackCount: feedbackLog.length,
        episodesCount: episodes.length,
        historyMessages: chatHistory.length,
      },
    };
  }

  function getStats() {
    const positive = feedbackLog.filter((f) => f.rating > 0).length;
    const negative = feedbackLog.filter((f) => f.rating < 0).length;
    return {
      factsCount: facts.length,
      historyMessages: chatHistory.length,
      episodesCount: episodes.length,
      feedbackTotal: feedbackLog.length,
      feedbackPositive: positive,
      feedbackNegative: negative,
    };
  }

  return {
    tokenize,
    foldTurkish,
    cleanQuestion,
    hasMojibake,
    isCleanStyleSample,
    shouldLearnFact,
    extractDurablePreference,
    detectInlineCorrection,
    isNearDuplicateText,
    truncateCleanly,
    extractRootTokens,
    rememberFact,
    forgetFact,
    listFacts: () => [...facts],
    recallContext,
    pushHistory,
    getHistory,
    getLastTurn: () => {
      if (chatHistory.length < 2) return null;
      const a = chatHistory[chatHistory.length - 1];
      const u = chatHistory[chatHistory.length - 2];
      return u?.role === "user" && a?.role === "assistant" ? { userMsg: u.content, aiReply: a.content } : null;
    },
    getRecentEpisodes: (limit = 4) => episodes.slice(0, limit),
    addEpisode,
    recordFeedback,
    getRecentFeedback: (limit = 20) => feedbackLog.slice(0, limit),
    getToolFeedbackWarnings,
    recordCommandPattern,
    analyzeHabits,
    buildOllamaTwinConfig,
    exportTrainingDataset,
    getStats,
  };
}

module.exports = {
  createMemoryStore,
  hasMojibake,
  truncateCleanly,
  foldTurkish,
  tokenize,
  extractRootTokens,
  isNearDuplicateText,
  cleanQuestion,
  isCleanStyleSample,
  shouldLearnFact,
  extractDurablePreference,
  detectInlineCorrection,
};
