function createNotesService({
  notesFile,
  storage,
  eventBus,
  automation,
  addAutopilotLog,
  maxNotes = 40,
}) {
  const loaded = storage.readJson(notesFile, []);
  let notesList = Array.isArray(loaded) ? loaded : [];

  function listNotes() {
    return [...notesList];
  }

  async function addNote(text, source = "Manuel") {
    const clean = String(text ?? "").trim().slice(0, 500);
    if (!clean) return null;

    const item = {
      id: `note_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      time: new Date().toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" }),
      source: String(source || "Manuel").trim().slice(0, 40) || "Manuel",
      text: clean,
    };

    notesList.unshift(item);
    notesList = notesList.slice(0, maxNotes);

    await storage.writeJsonQueued(notesFile, notesList);
    if (typeof addAutopilotLog === "function") {
      addAutopilotLog("Not Kasasına Yazıldı", `[${item.source}] ${clean.slice(0, 45)}`);
    }
    if (eventBus && typeof eventBus.broadcast === "function") {
      eventBus.broadcast("notes_updated", { notes: [...notesList] });
    }
    return item;
  }

  async function deleteNote(id) {
    const cleanId = String(id ?? "").trim();
    if (!cleanId) {
      return { ok: false, status: 400, error: "Not ID gerekli." };
    }

    const prevLen = notesList.length;
    notesList = notesList.filter((n) => n.id !== cleanId);
    if (notesList.length === prevLen) {
      return { ok: false, status: 404, error: "Not bulunamadı." };
    }

    await storage.writeJsonQueued(notesFile, notesList);
    if (eventBus && typeof eventBus.broadcast === "function") {
      eventBus.broadcast("notes_updated", { notes: [...notesList] });
    }
    return { ok: true, notes: [...notesList] };
  }

  async function captureClipboard() {
    const clip = await automation.readClipboardText();
    if (!clip) {
      return {
        ok: false,
        message: "Panoda kopyalanmış bir metin bulunamadı.",
        notes: [...notesList],
      };
    }
    const saved = await addNote(clip, "Pano (Ctrl+C)");
    return {
      ok: true,
      message: "Panodaki metin yakalandı ve not kasasına kaydedildi!",
      note: saved,
      notes: [...notesList],
    };
  }

  function persistNotesSync() {
    storage.writeJsonAtomic(notesFile, notesList);
    return notesList.length;
  }

  return {
    listNotes,
    addNote,
    deleteNote,
    captureClipboard,
    persistNotesSync,
  };
}

module.exports = {
  createNotesService,
};
