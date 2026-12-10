const QUIZ_BOILERPLATE_RE = /(sadece|tek\s+(kelime(yle)?|cumle(yle)?|sayi(yi)?))[^.?!]*\byaz\.?\s*$/i;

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

function isCleanStyleSample(msg) {
  const clean = String(msg || "").replace(/\s+/g, " ").trim();
  if (clean.length < 4 || clean.length > 140) return false;
  if (hasMojibake(clean)) return false;
  if (/^https?:\/\/\S+$/i.test(clean)) return false;
  if (/^[\d\s+\-*/=.,!?]+$/.test(clean)) return false;
  if (QUIZ_BOILERPLATE_RE.test(clean)) return false;
  return true;
}

module.exports = {
  hasMojibake,
  truncateCleanly,
  foldTurkish,
  isCleanStyleSample,
};
