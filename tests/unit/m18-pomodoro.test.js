"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

describe("M18: Pomodoro restart", () => {
  it("counts down from a deadline and arms a fresh 25:00 when the session ends", () => {
    const html = fs.readFileSync(path.resolve(__dirname, "../../index.html"), "utf8");
    const scriptMatch = html.match(/<script>([\s\S]*function finishPomo\(\)[\s\S]*?function resetPomo\(\)[\s\S]*?\n    \})/);
    assert.ok(scriptMatch, "pomodoro functions missing from index.html");

    const start = html.indexOf("const POMO_LENGTH_SEC");
    const end = html.indexOf("function readLegacyTasks");
    assert.ok(start !== -1 && end > start);
    const source = html.slice(start, end);

    const display = { textContent: "" };
    const button = { textContent: "Pomodoro Başlat" };
    const toasts = [];
    const spoken = [];
    let now = 1_000_000;
    const context = {
      POMO_LENGTH_SEC: undefined,
      document: {
        getElementById(id) {
          if (id === "pomoDisplay") return display;
          if (id === "pomoBtn") return button;
          return null;
        },
      },
      Date: { now: () => now },
      setInterval(fn) {
        return fn;
      },
      clearInterval() {},
      playBeepSiren() {},
      showToast(msg) { toasts.push(msg); },
      fetch(_url, init) {
        spoken.push(JSON.parse(init.body).text);
        return Promise.resolve({ json: async () => ({ ok: true }) });
      },
    };
    vm.createContext(context);
    vm.runInContext(source, context);

    assert.equal(display.textContent, "");
    context.renderPomo();
    assert.equal(display.textContent, "25:00");

    context.togglePomo();
    assert.equal(button.textContent, "Duraklat");
    assert.equal(display.textContent, "25:00");

    now += 2000;
    context.tickPomo();
    assert.equal(display.textContent, "24:58");

    context.togglePomo();
    assert.equal(button.textContent, "Devam Et");
    const paused = display.textContent;
    now += 5000;
    context.tickPomo();
    assert.equal(display.textContent, paused);

    context.finishPomo();
    assert.equal(display.textContent, "25:00");
    assert.equal(button.textContent, "Pomodoro Başlat");
    assert.equal(toasts.at(-1), "Pomodoro bitti. Yeni tur 25:00.");
    assert.equal(spoken.at(-1), "Pomodoro bitti.");

    context.togglePomo();
    assert.equal(button.textContent, "Duraklat");
    assert.equal(display.textContent, "25:00");
    now += 1000;
    context.tickPomo();
    assert.equal(display.textContent, "24:59");
  });
});
