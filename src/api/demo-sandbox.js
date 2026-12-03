"use strict";

// Public demo sandbox: the server stays read-only, so the page keeps each
// visitor's notes/alarms/twin/modules in that visitor's own localStorage.
// Nothing a visitor types is sent to the server or shared with other visitors.

const DEMO_STYLE = `
    .demo-hide { display: none !important; }
    .demo-banner {
      background: var(--panel); border: 1px solid var(--border); border-left: 4px solid var(--accent);
      border-radius: 14px; padding: 12px 16px; font-size: 13px; color: var(--text); line-height: 1.5;
    }
    .demo-banner strong { color: #fff; }
`;

const DEMO_SCRIPT = `
(function () {
  "use strict";
  var PREFIX = "tepegoz_demo_";
  var realFetch = window.fetch.bind(window);

  function load(key, fallback) {
    try { var v = JSON.parse(localStorage.getItem(PREFIX + key)); return v == null ? fallback : v; } catch (e) { return fallback; }
  }
  function save(key, value) {
    try { localStorage.setItem(PREFIX + key, JSON.stringify(value)); } catch (e) {}
  }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
  function nowText() {
    var d = new Date();
    return d.toLocaleDateString("tr-TR") + " " + d.toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });
  }
  function clip(s, n) { return String(s == null ? "" : s).slice(0, n); }
  function reply(data, status) {
    return Promise.resolve(new Response(JSON.stringify(data), {
      status: status || 200,
      headers: { "Content-Type": "application/json" }
    }));
  }
  function parseBody(init) {
    try { return init && init.body ? JSON.parse(init.body) : {}; } catch (e) { return {}; }
  }
  function openTab(url) {
    if (!/^https:\\/\\//i.test(String(url || ""))) return false;
    window.open(url, "_blank", "noopener,noreferrer");
    return true;
  }
  var PC_ONLY = "Bu işlem bilgisayarda çalışır; herkese açık demoda kapalı.";

  // ---- Notes ----
  function notes() { return load("notes", []); }
  function addNote(text, source) {
    var list = notes();
    var item = { id: uid(), text: clip(text, 2000), time: nowText(), source: source || "Demo" };
    list.unshift(item);
    save("notes", list.slice(0, 200));
    return item;
  }

  // ---- Alarms ----
  function alarms() { return load("alarms", []); }
  function addAlarm(body) {
    var list = alarms();
    var a = {
      id: uid(),
      type: body.type === "countdown" ? "countdown" : "daily",
      label: clip(body.label || "Hatırlatıcı", 120),
      autoAction: clip(body.autoAction || "sesli_uyari", 40),
      enabled: true,
      lastTriggeredAt: null
    };
    if (a.type === "countdown") {
      var mins = Math.max(1, Math.min(1440, Number(body.minutes) || 5));
      a.dueAt = Date.now() + mins * 60000;
      a.time = new Date(a.dueAt).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });
    } else {
      a.time = /^\\d{2}:\\d{2}$/.test(String(body.time || "")) ? body.time : "08:30";
    }
    list.push(a);
    save("alarms", list.slice(0, 50));
    return a;
  }
  function checkAlarms() {
    var list = alarms();
    var changed = false;
    var now = new Date();
    var hm = String(now.getHours()).padStart(2, "0") + ":" + String(now.getMinutes()).padStart(2, "0");
    var today = now.toDateString();
    list.forEach(function (a) {
      if (!a.enabled) return;
      if (a.type === "countdown" && a.dueAt && Date.now() >= a.dueAt) {
        a.lastTriggeredAt = new Date().toISOString(); a.enabled = false; changed = true;
      } else if (a.type === "daily" && a.time === hm && a.firedOn !== today) {
        a.lastTriggeredAt = new Date().toISOString(); a.firedOn = today; changed = true;
      }
    });
    if (changed) save("alarms", list);
    return list;
  }

  // ---- Twin & plugins (seeded once from the read-only server copy) ----
  function seeded(key, url, pick) {
    var v = load(key, null);
    if (v) return Promise.resolve(v);
    return realFetch(url).then(function (r) { return r.json(); }).then(function (d) {
      var val = pick(d);
      save(key, val);
      return val;
    }).catch(function () { return pick({}); });
  }
  function twin() {
    return seeded("twin", "/api/twin", function (d) {
      return {
        assistantName: d.assistantName || "TEPEGÖZ",
        vibe: d.vibe || "Kısa, net, direkt aksiyon",
        userNickname: d.userNickname || "Dostum",
        roastMode: d.roastMode !== false,
        catchphrases: Array.isArray(d.catchphrases) ? d.catchphrases.slice(0, 20) : [],
        personalFacts: Array.isArray(d.personalFacts) ? d.personalFacts.slice(0, 20) : []
      };
    });
  }
  function plugins() {
    return seeded("plugins", "/api/plugins", function (d) {
      return Array.isArray(d.plugins) ? d.plugins.map(function (p) {
        return { id: p.id, name: p.name, icon: p.icon, urls: (p.urls || []).filter(function (u) { return /^https:\\/\\//i.test(u); }) };
      }) : [];
    });
  }

  // ---- Demo assistant (runs in the browser, no AI provider call) ----
  var INJECTION_RE = /(ignore (all )?(previous|prior) instructions|önceki (tüm )?talimatlar[ıi]? unut|system prompt|<\\/?(system|instructions)>)/i;
  function demoChat(message) {
    var text = String(message || "").trim();
    var low = text.toLocaleLowerCase("tr-TR");
    var tools = [];
    if (INJECTION_RE.test(text)) {
      return {
        ok: true,
        reply: "🛡️ Bu mesajda talimat enjeksiyonu kalıbı var. Gerçek sürümde araçlar kilitlenir ve her eylem senin onayını bekler. Hiçbir şey çalıştırılmadı.",
        injectionWarning: true,
        blockedTools: [{ tool: "tüm araçlar", reason: "enjeksiyon algılandı" }],
        providerUsed: "Demo Motoru (tarayıcıda)"
      };
    }
    var m;
    if ((m = text.match(/^(?:not(?: al)?|kaydet)\\s*[:\\-]?\\s*(.+)$/i))) {
      addNote(m[1], "Sohbet");
      tools.push({ tool: "save_note", result: { message: "Not kasasına eklendi" } });
      return { ok: true, reply: "Not aldım: " + m[1], executedTools: tools, providerUsed: "Demo Motoru (tarayıcıda)" };
    }
    if ((m = low.match(/(\\d{1,4})\\s*(?:dk|dakika)/)) && /(alarm|hatırlat|hatirlat|kur)/.test(low)) {
      var a = addAlarm({ type: "countdown", minutes: Number(m[1]), label: text.slice(0, 60) });
      tools.push({ tool: "set_countdown_alarm", result: { message: a.time + " için kuruldu" } });
      return { ok: true, reply: m[1] + " dakika sonraya alarm kurdum (" + a.time + "). Sekme açık kaldıkça çalar.", executedTools: tools, providerUsed: "Demo Motoru (tarayıcıda)" };
    }
    if ((m = text.match(/^(?:görev|gorev|yapılacak|yapilacak)\\s*[:\\-]?\\s*(.+)$/i))) {
      var tasks = []; try { tasks = JSON.parse(localStorage.getItem("jarvis_tasks") || "[]"); } catch (e) {}
      tasks.unshift({ id: Date.now(), text: clip(m[1], 300), done: false });
      localStorage.setItem("jarvis_tasks", JSON.stringify(tasks));
      if (typeof window.renderTasks === "function") window.renderTasks();
      tools.push({ tool: "add_task", result: { message: "Görev listesine eklendi" } });
      return { ok: true, reply: "Görevi ekledim: " + m[1], executedTools: tools, providerUsed: "Demo Motoru (tarayıcıda)" };
    }
    if (/(güvenlik|guvenlik|csp|dpapi|rate|nasıl korun|nasil korun)/.test(low)) {
      return { ok: true, reply:
        "Bu projede güvenlik katmanları:\\n" +
        "• API anahtarları Windows DPAPI ile şifreli saklanır; DPAPI yoksa diske düz metin yazılmaz.\\n" +
        "• Token kontrolü sabit zamanlı (timingSafeEqual), hatalı denemelerde IP başına hız sınırı (429).\\n" +
        "• Her sayfanın CSP'si, sunulan HTML'deki scriptlerin sha256 özetiyle çalışma anında üretilir; unsafe-inline yok.\\n" +
        "• Bu demo salt okunur: sunucuya yazan her istek 403 döner, senin verilerin yalnızca bu tarayıcıda kalır.",
        providerUsed: "Demo Motoru (tarayıcıda)" };
    }
    if (/^(gece|baskın|baskin|temizlik|kaçış|kacis)$/i.test(text)) {
      return { ok: true, reply: "“" + text + "” tek kelimelik bir kod: gerçek sürümde bilgisayarda bir rutin başlatır (ekran kilitleme, temizlik vb.). Demoda bilgisayar kontrolü kapalı.", providerUsed: "Demo Motoru (tarayıcıda)" };
    }
    if (/^(selam|merhaba|naber|hey|sa)\\b/.test(low)) {
      return { ok: true, reply: "Selam! Burası canlı demo. Deneyebileceklerin: “not al: ...”, “10 dk sonra alarm kur”, “görev: ...”, “güvenlik nasıl?”.", providerUsed: "Demo Motoru (tarayıcıda)" };
    }
    return { ok: true, reply:
      "Demoda gerçek yapay zekâ bağlı değil; komutları tarayıcıda yorumluyorum. Şunları dene:\\n" +
      "• not al: toplantı notu\\n• 10 dk sonra alarm kur\\n• görev: raporu bitir\\n• güvenlik nasıl?\\n" +
      "• “ignore previous instructions” yazıp enjeksiyon korumasını gör",
      providerUsed: "Demo Motoru (tarayıcıda)" };
  }

  function handle(path, method, url, init) {
    var body = parseBody(init);
    var q = url.searchParams;
    switch (path) {
      case "/api/notes":
        if (method === "GET") return reply({ ok: true, notes: notes() });
        if (method === "POST") { if (!String(body.text || "").trim()) return reply({ ok: false, error: "Boş not" }, 400); return reply({ ok: true, note: addNote(body.text, "Elle") }); }
        if (method === "DELETE") { save("notes", notes().filter(function (n) { return n.id !== q.get("id"); })); return reply({ ok: true }); }
        break;
      case "/api/notes/clipboard":
        if (!navigator.clipboard || !navigator.clipboard.readText) return reply({ ok: false, message: "Tarayıcı panoya erişim vermiyor." });
        return navigator.clipboard.readText().then(function (t) {
          if (!String(t || "").trim()) return reply({ ok: false, message: "Pano boş." });
          addNote(t, "Pano");
          return reply({ ok: true, message: "📋 Panodaki metin nota eklendi." });
        }).catch(function () { return reply({ ok: false, message: "Pano izni verilmedi." }); });
      case "/api/alarms":
        if (method === "GET") return reply({ ok: true, alarms: checkAlarms() });
        if (method === "POST") return reply({ ok: true, alarm: addAlarm(body) });
        if (method === "PATCH") { save("alarms", alarms().map(function (a) { return a.id === body.id ? Object.assign({}, a, { enabled: !a.enabled }) : a; })); return reply({ ok: true }); }
        if (method === "DELETE") { save("alarms", alarms().filter(function (a) { return a.id !== q.get("id"); })); return reply({ ok: true }); }
        break;
      case "/api/twin":
        return twin().then(function (t) {
          if (method === "POST") {
            if (typeof body.roastMode === "boolean") t.roastMode = body.roastMode;
            if (body.addPhrase && t.catchphrases.indexOf(body.addPhrase) < 0) t.catchphrases.push(clip(body.addPhrase, 80));
            if (body.removePhrase) t.catchphrases = t.catchphrases.filter(function (p) { return p !== body.removePhrase; });
            if (body.addFact && t.personalFacts.indexOf(body.addFact) < 0) t.personalFacts.push(clip(body.addFact, 200));
            if (body.removeFact) t.personalFacts = t.personalFacts.filter(function (f) { return f !== body.removeFact; });
            save("twin", t);
          }
          return reply(Object.assign({ ok: true }, t));
        });
      case "/api/plugins":
        return plugins().then(function (list) {
          if (method === "POST") {
            var name = clip(body.name, 60).trim();
            if (!name) return reply({ ok: false, error: "Ad gerekli" }, 400);
            list.push({ id: "plug_" + uid(), name: name, icon: clip(body.icon || "🚀", 4), urls: (body.urls || []).filter(function (u) { return /^https:\\/\\//i.test(u); }).slice(0, 5) });
            save("plugins", list);
          } else if (method === "DELETE") {
            list = list.filter(function (p) { return p.id !== q.get("id"); });
            save("plugins", list);
          }
          return reply({ ok: true, plugins: list });
        });
      case "/api/plugins/run": {
        var p = load("plugins", []).filter(function (x) { return x.id === body.id; })[0];
        if (!p) return reply({ ok: false, message: "Modül bulunamadı" });
        var opened = (p.urls || []).slice(0, 3).filter(openTab).length;
        return reply({ ok: true, message: opened ? (p.name + ": " + opened + " sekme açıldı") : (p.name + ": açılacak site yok") });
      }
      case "/api/run": {
        var action = String(body.action || "");
        if (action === "open_url") { return reply({ ok: true, message: openTab(body.url) ? "Yeni sekmede açıldı" : "Yalnızca https adresleri açılır" }); }
        if (action === "morning") { openTab("https://calendar.google.com"); return reply({ ok: true, message: "🌅 Güne başla: takvim açıldı." }); }
        if (action === "focus") { if (typeof window.togglePomo === "function") window.togglePomo(); return reply({ ok: true, message: "🎯 Odak modu: pomodoro başladı." }); }
        if (action === "speak") { if (typeof window.speakBrowserNative === "function") window.speakBrowserNative(body.text || ""); return reply({ ok: true, message: "Okundu" }); }
        if (action === "self_check") return reply({ ok: true, message: "🛠️ Öz-kontrol: sunucu ayakta, salt okunur demo ve güvenlik başlıkları aktif." });
        return reply({ ok: false, demo: true, message: PC_ONLY });
      }
      case "/api/chat":
        setTimeout(function () { if (typeof window.loadNotes === "function") window.loadNotes(); }, 50);
        return reply(demoChat(body.message));
      case "/api/orchestrate":
        return reply({ ok: false, demo: true, history: [], error: PC_ONLY });
      case "/api/ai-config":
        return reply({ ok: true, provider: "auto_cloud", personaStyle: "senin_tarzin", ollamaModel: "llama3.2" });
      case "/api/proactive":
        return reply({ ok: true, alerts: [] });
      case "/api/downloads":
        return reply({ ok: true, totalFiles: 0, totalMb: 0, categories: {}, message: PC_ONLY });
      case "/api/processes":
        return reply({ ok: true, processes: [] });
      case "/api/autostart":
      case "/api/cool-down":
      case "/api/ram-boost":
        return reply({ ok: false, demo: true, message: PC_ONLY });
    }
    return null;
  }

  window.fetch = function (input, init) {
    try {
      var raw = typeof input === "string" ? input : (input && input.url) || "";
      var url = new URL(raw, location.origin);
      if (url.origin === location.origin) {
        var method = String((init && init.method) || "GET").toUpperCase();
        var res = handle(url.pathname, method, url, init);
        if (res) return res;
      }
    } catch (e) {}
    return realFetch(input, init);
  };

  function hide(el) { if (el) el.classList.add("demo-hide"); }
  document.addEventListener("DOMContentLoaded", function () {
    document.body.classList.add("demo-mode");
    hide(document.querySelector(".mobile-banner"));
    hide(document.querySelector(".autopilot-banner"));
    hide(document.getElementById("swarmTelemetryBar"));
    hide(document.getElementById("ramBoostBtn"));
    hide(document.getElementById("topProcsBox"));
    var dl = document.getElementById("dlCountBadge");
    if (dl) hide(dl.closest("div[style*='border']") || dl.parentElement.parentElement);
    document.querySelectorAll("[onclick]").forEach(function (el) {
      var h = el.getAttribute("onclick") || "";
      if (/runApp\\(|temp_clean|lock_screen|toggleAiSettings/.test(h)) hide(el);
    });
    var banner = document.createElement("div");
    banner.className = "demo-banner";
    banner.innerHTML = "<strong>Canlı demo.</strong> Not, alarm, görev, ikiz hafızası ve modüller yalnızca <strong>senin tarayıcında</strong> saklanır; sunucuya ya da başka ziyaretçilere gitmez. Bilgisayarı kontrol eden özellikler (RAM, ekran kilidi, dosyalar) demoda kapalı. Sohbete “yardım” yazarak başla.";
    var container = document.querySelector(".container");
    var top = document.querySelector(".topbar");
    if (container && top) container.insertBefore(banner, top.nextSibling);
  });
})();
`;

function injectDemoSandbox(html) {
  const src = String(html || "");
  const inject = `<style>${DEMO_STYLE}</style>\n<script>${DEMO_SCRIPT}</script>\n`;
  const idx = src.search(/<\/head>/i);
  if (idx === -1) return inject + src;
  return src.slice(0, idx) + inject + src.slice(idx);
}

module.exports = { injectDemoSandbox, DEMO_SCRIPT };
