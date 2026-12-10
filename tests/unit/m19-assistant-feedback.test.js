"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function extractFunction(source, name) {
  const sigs = [`async function ${name}(`, `function ${name}(`];
  const sig = sigs.find((item) => source.includes(item));
  assert.ok(sig, `${name} is missing`);
  const start = source.indexOf(sig);
  const brace = source.indexOf("{", start);
  let depth = 0;
  for (let i = brace; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

describe("M19: assistant error feedback", () => {
  const html = fs.readFileSync(path.resolve(__dirname, "../../index.html"), "utf8");
  const source = [
    "readApiJson",
    "apiErrorText",
    "addDailyAlarm",
    "addCountdown",
    "addManualNote",
    "sendAiChat",
  ].map((name) => extractFunction(html, name)).join("\n");

  function runUi(fetchImpl) {
    const values = {
      alarmTime: "08:30",
      alarmLabel: "Toplantı",
      alarmAction: "custom_url",
      alarmCustomUrl: "not-a-url",
      noteInput: "kalıcı not",
      chatInput: "merhaba",
    };
    const toasts = [];
    const chat = [];
    const context = {
      voiceReplyEnabled: false,
      document: {
        getElementById(id) {
          return {
            get value() { return values[id] || ""; },
            set value(next) { values[id] = next; },
          };
        },
      },
      fetch: fetchImpl,
      showToast(msg) { toasts.push(msg); },
      loadAlarms() {},
      loadNotes() {},
      loadPlugins() {},
      loadTwinProfile() {},
      fetchStatus() {},
      scanDownloads() {},
      loadAuditLog() {},
      updateTaintBadge() {},
      speakBrowserNative() {},
      appendChatMsg(role, text) { chat.push({ role, text }); },
      toasts,
      chat,
      values,
    };
    vm.createContext(context);
    vm.runInContext(source, context);
    return context;
  }

  it("keeps the alarm label and shows the server error when the URL is rejected", async () => {
    const ui = runUi(async () => ({
      ok: false,
      json: async () => ({ ok: false, error: "Geçersiz özel URL (http/https bekleniyor)." }),
    }));
    await ui.addDailyAlarm();
    assert.equal(ui.values.alarmLabel, "Toplantı");
    assert.equal(ui.toasts.at(-1), "Geçersiz özel URL (http/https bekleniyor).");
    assert.equal(ui.toasts.some((msg) => msg.includes("kuruldu")), false);
  });

  it("saves a note only after the server accepts it", async () => {
    const ui = runUi(async () => ({
      ok: true,
      json: async () => ({ ok: true, note: { text: "kalıcı not" } }),
    }));
    await ui.addManualNote();
    assert.equal(ui.values.noteInput, "");
    assert.equal(ui.toasts.at(-1), "📋 Not kasasına kaydedildi!");
  });

  it("shows a chat error instead of an empty reply when the server rejects the message", async () => {
    const ui = runUi(async () => ({
      ok: false,
      json: async () => ({ ok: false, error: "Mesaj boş olamaz.", reply: "Mesaj boş olamaz." }),
    }));
    await ui.sendAiChat("merhaba");
    assert.equal(ui.chat.at(-1).role, "ai");
    assert.equal(ui.chat.at(-1).text, "Mesaj boş olamaz.");
  });
});
