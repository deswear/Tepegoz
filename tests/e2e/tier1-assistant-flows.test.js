"use strict";

const { describe, it, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { startIsolatedServer } = require("./helpers/harness");

const OFFLINE_ENV = {
  ARGUS_DEMO_MODE: "0",
  ARGUS_AUTOPILOT: "0",
  ARGUS_OLLAMA_FALLBACK: "0",
  ARGUS_DISABLE_SIDE_EFFECTS: "1",
  GEMINI_API_KEY: "",
  XAI_API_KEY: "",
  GROK_API_KEY: "",
  GROQ_API_KEY: "",
  OPENAI_API_KEY: "",
};

describe("Tier 1 — chat, notes, and alarms", () => {
  let server;

  before(async () => {
    server = await startIsolatedServer({ env: OFFLINE_ENV });
  });

  after(async () => {
    if (server) await server.stop();
  });

  it("serves the assistant page", async () => {
    const res = await server.request("/");
    assert.equal(res.status, 200);
    assert.match(res.text, /id="chatInput"/);
    assert.match(res.text, /id="noteInput"/);
    assert.match(res.text, /id="alarmTime"/);
    assert.match(res.text, /id="pomoDisplay"/);
  });

  it("saves, lists, and deletes a note", async () => {
    const created = await server.request("/api/notes", {
      method: "POST",
      body: { text: "tier1 not kaydi" },
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.ok, true);
    assert.equal(created.json.note.text, "tier1 not kaydi");
    const noteId = created.json.note.id;

    const listed = await server.request("/api/notes");
    assert.equal(listed.status, 200);
    assert.ok(listed.json.notes.some((n) => n.id === noteId && n.text === "tier1 not kaydi"));

    const removed = await server.request(`/api/notes?id=${encodeURIComponent(noteId)}`, {
      method: "DELETE",
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.json.notes.some((n) => n.id === noteId), false);
  });

  it("creates, disables, and deletes a daily alarm", async () => {
    const created = await server.request("/api/alarms", {
      method: "POST",
      body: { type: "daily", time: "07:15", label: "Tier1 Sabah" },
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.alarm.type, "daily");
    assert.equal(created.json.alarm.time, "07:15");
    assert.equal(created.json.alarm.label, "Tier1 Sabah");
    assert.equal(created.json.alarm.enabled, true);
    const alarmId = created.json.alarm.id;

    const disabled = await server.request("/api/alarms", {
      method: "PATCH",
      body: { id: alarmId, enabled: false },
    });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.json.alarm.enabled, false);

    const removed = await server.request(`/api/alarms?id=${encodeURIComponent(alarmId)}`, {
      method: "DELETE",
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.json.alarms.some((a) => a.id === alarmId), false);
  });

  it("rejects an empty chat message and creates a countdown from a local command", async () => {
    const empty = await server.request("/api/chat", {
      method: "POST",
      body: { message: "   ", speak: false },
    });
    assert.equal(empty.status, 400);
    assert.equal(empty.json.ok, false);
    assert.match(empty.json.error, /boş/i);

    const chat = await server.request("/api/chat", {
      method: "POST",
      body: { message: "5 dakika sonra alarm kur", speak: false },
    });
    assert.equal(chat.status, 200);
    assert.equal(chat.json.ok, true);
    assert.equal(chat.json.providerUsed, "Yerel Hızlı Motor");
    assert.match(chat.json.reply, /5 dk/);

    const listed = await server.request("/api/alarms");
    const created = listed.json.alarms.find((a) => a.label === "Komut (5 dk)");
    assert.ok(created, "chat command did not persist the countdown alarm");
    assert.equal(created.type, "countdown");
    assert.equal(created.enabled, true);
  });
});
