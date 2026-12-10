"use strict";

function createTasksService({
  tasksFile,
  storage,
  eventBus,
  addAutopilotLog,
  maxTasks = 100,
} = {}) {
  const loaded = storage.readJson(tasksFile, []);
  let tasks = Array.isArray(loaded) ? loaded.filter(isTask) : [];

  function isTask(item) {
    return item && typeof item.id === "string" && typeof item.text === "string";
  }

  function listTasks() {
    return tasks.map((t) => ({ id: t.id, text: t.text, done: Boolean(t.done) }));
  }

  async function persist() {
    await storage.writeJsonQueued(tasksFile, tasks);
    if (eventBus && typeof eventBus.broadcast === "function") {
      eventBus.broadcast("tasks_updated", { tasks: listTasks() });
    }
  }

  async function addTask(text, done = false) {
    const clean = String(text ?? "").trim().slice(0, 200);
    if (!clean) return { ok: false, status: 400, error: "Görev metni boş olamaz." };
    const item = {
      id: `task_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      text: clean,
      done: Boolean(done),
    };
    tasks.unshift(item);
    tasks = tasks.slice(0, maxTasks);
    await persist();
    if (typeof addAutopilotLog === "function") {
      addAutopilotLog("Görev Eklendi", clean.slice(0, 80));
    }
    return { ok: true, task: { ...item }, tasks: listTasks() };
  }

  async function setDone(id, done) {
    const cleanId = String(id ?? "").trim();
    if (!cleanId) return { ok: false, status: 400, error: "Görev ID gerekli." };
    const target = tasks.find((t) => t.id === cleanId);
    if (!target) return { ok: false, status: 404, error: "Görev bulunamadı." };
    target.done = typeof done === "boolean" ? done : !target.done;
    await persist();
    return { ok: true, task: { id: target.id, text: target.text, done: target.done }, tasks: listTasks() };
  }

  async function deleteTask(id) {
    const cleanId = String(id ?? "").trim();
    if (!cleanId) return { ok: false, status: 400, error: "Görev ID gerekli." };
    const prev = tasks.length;
    tasks = tasks.filter((t) => t.id !== cleanId);
    if (tasks.length === prev) return { ok: false, status: 404, error: "Görev bulunamadı." };
    await persist();
    return { ok: true, tasks: listTasks() };
  }

  return { listTasks, addTask, setDone, deleteTask };
}

module.exports = { createTasksService };
