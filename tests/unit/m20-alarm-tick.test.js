"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { minuteKeyFromDate, shouldTriggerAlarm } = require("../../src/services/alarm-tick");

describe("M20: alarm tick does not repeat a fire", () => {
  const at = new Date(2026, 11, 10, 9, 0, 30);

  it("fires a daily alarm once per minute and skips a restart in that minute", () => {
    const alarm = { id: "morning", enabled: true, type: "daily", time: "09:00", lastTriggeredAt: null };
    assert.equal(shouldTriggerAlarm(alarm, at, new Map()), true);

    const seen = new Map([["morning", minuteKeyFromDate(at)]]);
    assert.equal(shouldTriggerAlarm(alarm, at, seen), false);

    const restarted = {
      ...alarm,
      lastTriggeredAt: at.toISOString(),
    };
    assert.equal(shouldTriggerAlarm(restarted, new Date(2026, 11, 10, 9, 0, 50), new Map()), false);
    assert.equal(shouldTriggerAlarm(restarted, new Date(2026, 11, 11, 9, 0, 5), new Map()), true);
  });

  it("fires a countdown once, including after a restart that already recorded it", () => {
    const trigger = new Date(2026, 11, 10, 9, 5, 0).toISOString();
    const pending = { id: "cd", enabled: true, type: "countdown", triggerAtIso: trigger, lastTriggeredAt: null };
    assert.equal(shouldTriggerAlarm(pending, new Date(2026, 11, 10, 9, 4, 59), new Map()), false);
    assert.equal(shouldTriggerAlarm(pending, new Date(2026, 11, 10, 9, 5, 1), new Map()), true);

    const recorded = { ...pending, lastTriggeredAt: new Date(2026, 11, 10, 9, 5, 2).toISOString() };
    assert.equal(shouldTriggerAlarm(recorded, new Date(2026, 11, 10, 9, 6, 0), new Map()), false);
    assert.equal(shouldTriggerAlarm({ ...pending, enabled: false }, new Date(2026, 11, 10, 9, 6, 0), new Map()), false);
  });
});
