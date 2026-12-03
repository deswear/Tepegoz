"use strict";

// Secret shield: no API key, token or private key leaves for an AI provider.
// Known secrets (the app's own keys) are removed by value; common key formats by pattern.

const SECRET_PATTERNS = Object.freeze([
  { kind: "private_key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  { kind: "openai_key", re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g },
  { kind: "xai_key", re: /\bxai-[A-Za-z0-9]{20,}/g },
  { kind: "groq_key", re: /\bgsk_[A-Za-z0-9]{20,}/g },
  { kind: "google_key", re: /\bAIza[0-9A-Za-z_-]{35,}/g },
  { kind: "github_token", re: /\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}/g },
  { kind: "aws_access_key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "slack_token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { kind: "jwt", re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g },
]);

const MIN_KNOWN_SECRET_LEN = 8;

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Returns { text, count, kinds } with every secret replaced by [GİZLİ:<kind>].
 * knownSecrets: exact values the app holds (its own API keys).
 */
function redactSecrets(input, knownSecrets = []) {
  let text = String(input ?? "");
  let count = 0;
  const kinds = new Set();

  const known = [...new Set(knownSecrets.map((s) => String(s || "").trim()))]
    .filter((s) => s.length >= MIN_KNOWN_SECRET_LEN)
    .sort((a, b) => b.length - a.length);
  for (const value of known) {
    text = text.replace(new RegExp(escapeRegExp(value), "g"), () => {
      count += 1;
      kinds.add("app_key");
      return "[GİZLİ:app_key]";
    });
  }
  for (const { kind, re } of SECRET_PATTERNS) {
    text = text.replace(re, () => {
      count += 1;
      kinds.add(kind);
      return `[GİZLİ:${kind}]`;
    });
  }
  return { text, count, kinds: [...kinds] };
}

module.exports = { SECRET_PATTERNS, redactSecrets };
