"use strict";

// Taint tracking: decide by where text came from, not by what it says.
// Once external text (web page, e-mail, clipboard) enters the conversation,
// every side-effect tool needs a human click until the taint expires or is cleared.

// Tools whose output is text written by someone other than the user.
const UNTRUSTED_SOURCE_TOOLS = Object.freeze(
  new Set(["agent_reach_read", "agent_reach_search", "osint_lookup", "capture_clipboard"])
);

// Tools that change something on the machine, open something, or write to memory.
const SIDE_EFFECT_TOOLS = Object.freeze(
  new Set([
    "morning",
    "focus",
    "youtube_music",
    "open_url",
    "open_app",
    "temp_clean",
    "organize_downloads",
    "lock_screen",
    "ram_boost",
    "cool_down",
    "create_custom_skill",
    "trigger_codeword",
    "remember_fact",
    "save_note",
    "set_countdown_alarm",
    "set_daily_alarm",
  ])
);

const UNTRUSTED_SOURCES = Object.freeze(["web", "email", "file", "clipboard", "external"]);
const DEFAULT_TTL_MS = 15 * 60 * 1000;

function createTaintTracker({ ttlMs = DEFAULT_TTL_MS, nowFn = () => Date.now() } = {}) {
  let sources = [];
  let expiresAt = 0;

  function isTainted() {
    if (expiresAt && nowFn() >= expiresAt) {
      sources = [];
      expiresAt = 0;
    }
    return expiresAt > 0;
  }

  function mark(source) {
    const label = String(source || "external").replace(/[^a-z0-9_:-]/gi, "_").slice(0, 40);
    isTainted();
    if (!sources.includes(label)) sources = [...sources, label].slice(-5);
    expiresAt = nowFn() + ttlMs;
  }

  function clear() {
    sources = [];
    expiresAt = 0;
  }

  function status() {
    const active = isTainted();
    return {
      active,
      sources: active ? [...sources] : [],
      expiresInSec: active ? Math.ceil((expiresAt - nowFn()) / 1000) : 0,
    };
  }

  return { isTainted, mark, clear, status };
}

/**
 * Policy for one tool call. Returns { allow, reason }.
 * - confirmationTools: tools that always need a click (existing chat gate).
 * - injectionDetected: pattern scan hit; locks confirmation tools even when confirmed.
 * - tainted: external text is in play; every side-effect tool needs a click.
 */
function decideToolCall({ tool, tainted = false, injectionDetected = false, confirmed = false, confirmationTools = new Set() }) {
  if (confirmationTools.has(tool)) {
    if (injectionDetected) return { allow: false, reason: "injection_detected_approval_required" };
    if (!confirmed) return { allow: false, reason: tainted ? "untrusted_source_approval_required" : "human_approval_required" };
    return { allow: true, reason: "human_approved" };
  }
  if (tainted && SIDE_EFFECT_TOOLS.has(tool)) {
    if (!confirmed) return { allow: false, reason: "untrusted_source_approval_required" };
    return { allow: true, reason: "human_approved" };
  }
  return { allow: true, reason: SIDE_EFFECT_TOOLS.has(tool) ? "trusted_source" : "read_only" };
}

module.exports = {
  UNTRUSTED_SOURCE_TOOLS,
  SIDE_EFFECT_TOOLS,
  UNTRUSTED_SOURCES,
  DEFAULT_TTL_MS,
  createTaintTracker,
  decideToolCall,
};
