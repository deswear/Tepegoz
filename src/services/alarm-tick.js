"use strict";

function minuteKeyFromDate(date) {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}-${hh}:${mm}`;
}

function firedMinuteKey(alarm) {
  if (!alarm || !alarm.lastTriggeredAt) return null;
  const prev = new Date(alarm.lastTriggeredAt);
  if (Number.isNaN(prev.getTime())) return null;
  return minuteKeyFromDate(prev);
}

/**
 * Daily alarms match the current HH:MM. A restart in that same minute must not
 * run the action again: lastTriggeredAt is on disk, the in-memory map is not.
 * A countdown fires once, when now is at or past triggerAtIso and that instant
 * was not already recorded.
 */
function shouldTriggerAlarm(alarm, now, recentlyTriggered) {
  if (!alarm || alarm.enabled === false) return false;
  const nowDate = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(nowDate.getTime())) return false;
  const key = minuteKeyFromDate(nowDate);

  if (alarm.type === "countdown" && alarm.triggerAtIso) {
    const at = new Date(alarm.triggerAtIso).getTime();
    if (!Number.isFinite(at) || nowDate.getTime() < at) return false;
    const prev = alarm.lastTriggeredAt ? new Date(alarm.lastTriggeredAt).getTime() : NaN;
    if (Number.isFinite(prev) && prev >= at) return false;
    return true;
  }

  const hhmm = `${String(nowDate.getHours()).padStart(2, "0")}:${String(nowDate.getMinutes()).padStart(2, "0")}`;
  if (alarm.time !== hhmm) return false;
  if (recentlyTriggered && recentlyTriggered.get(alarm.id) === key) return false;
  if (firedMinuteKey(alarm) === key) return false;
  return true;
}

module.exports = {
  minuteKeyFromDate,
  shouldTriggerAlarm,
};
