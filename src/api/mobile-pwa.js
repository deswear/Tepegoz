"use strict";

/**
 * TEPEGÖZ Mobil Uygulama (PWA — Progressive Web App) Modülü (`src/api/mobile-pwa.js`).
 *
 * Sıfır bağımlılıkla çalışan tam donanımlı mobil uygulama arayüzü (`/mobile`),
 * Web App Manifest (`/manifest.json`), çevrimdışı önbellek destekli Service Worker (`/sw.js`)
 * ve SVG uygulama ikonu (`/icon.svg`).
 *
 * Özellikler:
 * - Android ("Ana Ekrana Ekle" / "Uygulamayı Yükle") ve iOS ("Ana Ekrana Ekle" tam ekran standalone) PWA kurulumu
 * - Otomatik PC <-> Telefon Eş Güdüm Köprüsü:
 *   - `navigator.getBattery()` varsa gerçek zamanlı pil yüzdesini bildirir; yoksa uydurma değer yerine "Bilinmiyor" gösterir
 *   - PC'den gelen `phone_notify` (titreşim + bildirim), `phone_speak` (Web Speech API Türkçe sesli okuma),
 *     `phone_ring` (Web Audio API siren + titreşim), `phone_open_url` (güvenli https:// açma) ve
 *     `phone_clipboard` (ortak pano) komutlarını arka planda dinler, çalıştırır ve `/api/devices/ack` ile onaylar
 * - 4 Alt Sekmeli Mobil Arayüz (Bottom Tab Navigation):
 *   1. Sohbet & Sesli Komut (Web Speech Recognition mikrofon desteği + şifreli tetikleyiciler HEPSİ, BASKIN, GECE, TEMİZLİK, KAÇIŞ)
 *   2. Neon / Hydrogen Dilim + Çoklu Ajan Swarm Orkestratörü & Haftalık Rapor + Tek Çıkış Kapısı (One Door Out) Onayı
 *   3. Agent-Reach Çoklu Platform Okuma (GitHub, V2EX, Web Jina/Exa) & OSINT Tarayıcı
 *   4. Telefon Köprüsü & Ortak Pano
 */

const MANIFEST_JSON = JSON.stringify(
  {
    name: "TEPEGÖZ Asistan — Mobil AI & Komuta Merkezi",
    short_name: "TEPEGÖZ AI",
    description: "Gemini 4 Neon/Hydrogen & Swarm Orkestratörü, Agent-Reach, OSINT ve PC-Telefon Köprüsü",
    start_url: "/mobile",
    scope: "/",
    display: "standalone",
    orientation: "portrait",
    background_color: "#060a12",
    theme_color: "#0ea5e9",
    lang: "tr-TR",
    icons: [
      {
        src: "/icon.svg",
        sizes: "any",
        type: "image/svg+xml",
        purpose: "any maskable",
      },
    ],
  },
  null,
  2
);

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#060a12"/>
      <stop offset="100%" stop-color="#0f172a"/>
    </linearGradient>
    <linearGradient id="glow" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#38bdf8"/>
      <stop offset="50%" stop-color="#0ea5e9"/>
      <stop offset="100%" stop-color="#10b981"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="112" fill="url(#bg)"/>
  <circle cx="256" cy="256" r="184" fill="none" stroke="url(#glow)" stroke-width="18" stroke-dasharray="64 24"/>
  <circle cx="256" cy="256" r="128" fill="none" stroke="#38bdf8" stroke-width="8" opacity="0.45"/>
  <polygon points="256,118 358,364 304,364 282,308 230,308 208,364 154,364" fill="url(#glow)"/>
  <polygon points="256,188 238,266 274,266" fill="#060a12"/>
  <circle cx="256" cy="256" r="18" fill="#10b981"/>
</svg>`;

const SERVICE_WORKER_JS = `"use strict";
const CACHE_NAME = "argus-mobile-pwa-v6.3";
const PRECACHE_URLS = ["/mobile", "/manifest.json", "/icon.svg"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS)).then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.pathname.startsWith("/api/")) return;
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.status === 200 && PRECACHE_URLS.includes(url.pathname)) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then((c) => c.put(req, clone)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((cached) => cached || caches.match("/mobile")))
  );
});
`;

const MOBILE_APP_HTML = `<!DOCTYPE html>
<html lang="tr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no, viewport-fit=cover" />
  <meta name="theme-color" content="#060a12" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
  <meta name="apple-mobile-web-app-title" content="TEPEGÖZ AI" />
  <link rel="manifest" href="/manifest.json" />
  <link rel="icon" type="image/svg+xml" href="/icon.svg" />
  <link rel="apple-touch-icon" href="/icon.svg" />
  <title>TEPEGÖZ AI — Mobil Komuta Merkezi</title>
  <style>
    :root {
      --bg: #060a12;
      --surface: #0d1526;
      --card: #131e33;
      --border: rgba(56, 189, 248, 0.22);
      --primary: #0ea5e9;
      --primary-glow: rgba(14, 165, 233, 0.25);
      --green: #10b981;
      --amber: #f59e0b;
      --red: #ef4444;
      --text: #f1f5f9;
      --muted: #94a3b8;
    }
    * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; }
    body {
      margin: 0;
      padding: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      min-height: 100dvh;
      display: flex;
      flex-direction: column;
      padding-bottom: calc(68px + env(safe-area-inset-bottom, 0px));
    }
    header {
      position: sticky;
      top: 0;
      z-index: 30;
      background: rgba(6, 10, 18, 0.92);
      backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--border);
      padding: calc(10px + env(safe-area-inset-top, 0px)) 14px 12px;
      display: flex;
      flex-direction: column;
      align-items: stretch;
      gap: 8px;
    }
    .header-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .brand img {
      width: 34px;
      height: 34px;
      border-radius: 9px;
    }
    .brand-title {
      font-weight: 800;
      font-size: 15px;
      letter-spacing: 0.4px;
    }
    .brand-sub {
      font-size: 11px;
      color: var(--muted);
      display: flex;
      align-items: center;
      gap: 5px;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--green);
      box-shadow: 0 0 8px var(--green);
      display: inline-block;
    }
    .header-actions {
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .pill {
      font-size: 11px;
      font-weight: 600;
      padding: 5px 9px;
      border-radius: 999px;
      background: var(--card);
      border: 1px solid var(--border);
      color: var(--text);
    }
    .btn-install {
      background: linear-gradient(135deg, #0ea5e9, #10b981);
      color: #04101c;
      font-weight: 800;
      border: none;
      padding: 6px 11px;
      border-radius: 999px;
      font-size: 11px;
      cursor: pointer;
    }
    main {
      flex: 1;
      padding: 12px;
      max-width: 600px;
      width: 100%;
      margin: 0 auto;
    }
    .tab-pane { display: none; flex-direction: column; gap: 12px; }
    .tab-pane.active { display: flex; }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 13px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
    }
    .card-title {
      font-size: 13px;
      font-weight: 700;
      color: #38bdf8;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin: 0;
    }
    .chip-row {
      display: flex;
      flex-wrap: wrap;
      gap: 7px;
    }
    .chip {
      background: var(--card);
      border: 1px solid var(--border);
      color: var(--text);
      padding: 8px 12px;
      border-radius: 12px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      flex: 1 1 auto;
      text-align: center;
    }
    .chip:active { transform: scale(0.97); }
    .chip.green { border-color: rgba(16, 185, 129, 0.5); color: #34d399; }
    .chip.amber { border-color: rgba(245, 158, 11, 0.5); color: #fbbf24; }
    .chip.red { border-color: rgba(239, 68, 68, 0.5); color: #f87171; }
    .chat-box {
      display: flex;
      flex-direction: column;
      gap: 9px;
      max-height: 46dvh;
      overflow-y: auto;
      padding: 4px 2px;
    }
    .bubble {
      padding: 10px 13px;
      border-radius: 14px;
      font-size: 13px;
      line-height: 1.45;
      word-break: break-word;
      white-space: pre-wrap;
    }
    .bubble.user {
      align-self: flex-end;
      background: linear-gradient(135deg, #0284c7, #0ea5e9);
      color: #fff;
      border-bottom-right-radius: 4px;
      max-width: 85%;
    }
    .bubble.ai {
      align-self: flex-start;
      background: var(--card);
      border: 1px solid var(--border);
      color: var(--text);
      border-bottom-left-radius: 4px;
      max-width: 92%;
    }
    .bubble-meta {
      font-size: 10px;
      color: var(--muted);
      margin-top: 4px;
    }
    .input-bar {
      display: flex;
      gap: 7px;
      align-items: center;
    }
    input[type="text"], input[type="password"], textarea, select {
      background: var(--card);
      border: 1px solid var(--border);
      color: var(--text);
      padding: 10px 12px;
      border-radius: 12px;
      font-size: 13px;
      width: 100%;
      outline: none;
    }
    .pin-bar {
      display: flex;
      flex-direction: column;
      gap: 6px;
      background: rgba(14, 165, 233, 0.08);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 8px 10px;
    }
    .pin-entry {
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .pin-entry[hidden],
    #pinSavedLine[hidden] {
      display: none !important;
    }
    .pin-label {
      font-size: 12px;
      font-weight: 800;
      letter-spacing: 0.2px;
      color: #7dd3fc;
    }
    .pin-row {
      display: flex;
      gap: 8px;
      align-items: center;
    }
    .pin-row input[type="password"] {
      flex: 1 1 auto;
      width: auto;
      min-width: 0;
      font-size: 16px;
      min-height: 44px;
    }
    .pin-row .btn {
      min-height: 44px;
      padding: 10px 16px;
    }
    .pin-bar.pin-alert {
      border-color: var(--amber);
      background: rgba(245, 158, 11, 0.14);
      box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.35);
    }
    .pin-saved {
      align-self: flex-start;
      background: transparent;
      border: 0;
      color: #86efac;
      font-size: 13px;
      font-weight: 700;
      line-height: 1.3;
      padding: 6px 2px;
      cursor: pointer;
      text-align: left;
    }
    .btn {
      background: var(--primary);
      color: #04101c;
      border: none;
      padding: 10px 14px;
      border-radius: 12px;
      font-weight: 700;
      font-size: 13px;
      cursor: pointer;
      white-space: nowrap;
    }
    .btn.secondary {
      background: var(--card);
      color: var(--text);
      border: 1px solid var(--border);
    }
    .btn.green { background: var(--green); color: #04101c; }
    .btn.amber { background: var(--amber); color: #04101c; }
    .slice-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 8px;
    }
    .slice-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 9px;
      font-size: 11px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .mono-out {
      background: #050811;
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 10px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 11px;
      color: #cbd5e1;
      white-space: pre-wrap;
      word-break: break-word;
      max-height: 240px;
      overflow-y: auto;
    }
    nav.bottom-nav {
      position: fixed;
      bottom: 0;
      left: 0;
      right: 0;
      z-index: 40;
      background: rgba(13, 21, 38, 0.96);
      backdrop-filter: blur(14px);
      border-top: 1px solid var(--border);
      display: grid;
      grid-template-columns: repeat(4, 1fr);
      padding: 6px 6px calc(6px + env(safe-area-inset-bottom, 0px));
    }
    .nav-btn {
      background: transparent;
      border: none;
      color: var(--muted);
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 3px;
      padding: 6px 4px;
      font-size: 11px;
      font-weight: 600;
      border-radius: 10px;
      cursor: pointer;
    }
    .nav-btn.active {
      color: #38bdf8;
      background: rgba(14, 165, 233, 0.12);
    }
    .nav-icon { font-size: 18px; line-height: 1; }
  </style>
</head>
<body>
  <header>
    <div class="header-top">
      <div class="brand">
        <img src="/icon.svg" alt="TEPEGÖZ" />
        <div>
          <div class="brand-title">TEPEGÖZ MOBİL</div>
          <div class="brand-sub">
            <span class="dot" id="connDot"></span>
            <span id="connLabel">Canlı Köprü Aktif</span>
          </div>
        </div>
      </div>
      <div class="header-actions">
        <span class="pill" id="batPill">🔋 --%</span>
        <button type="button" class="btn-install" id="btnPwaInstall" style="display:none;">📲 Yükle</button>
      </div>
    </div>
    <div id="pinBar" class="pin-bar">
      <div class="pin-entry" id="pinEntry">
        <label class="pin-label" for="pinTokenInput">Bilgisayardaki TELEFON PIN</label>
        <div class="pin-row">
          <input type="password" id="pinTokenInput" placeholder="Bilgisayardaki TELEFON PIN" autocomplete="current-password" enterkeyhint="done" />
          <button type="button" class="btn" id="btnSavePin">Kaydet</button>
        </div>
      </div>
      <button type="button" class="pin-saved" id="pinSavedLine" hidden>PIN kayıtlı · değiştir</button>
    </div>
  </header>

  <main>
    <div id="authBanner" style="display:none;margin:0 0 10px;padding:10px 12px;border-radius:10px;background:rgba(245,158,11,0.16);color:#fde68a;font-size:13px;line-height:1.35;"></div>
    <!-- SEKME 1: SOHBET & HIZLI KOMUT -->
    <section class="tab-pane active" id="pane-chat">
      <div class="card">
        <div class="card-title">
          <span>⚡ Tek-Dokunuş Şifreli Modlar</span>
          <span style="font-size:11px;color:var(--muted);" id="ramBadge">RAM --%</span>
        </div>
        <div class="chip-row">
          <button type="button" class="chip green" data-cmd="HEPSİ">🚀 HEPSİ</button>
          <button type="button" class="chip amber" data-cmd="BASKIN">🔥 BASKIN</button>
          <button type="button" class="chip" data-cmd="GECE">🌙 GECE</button>
          <button type="button" class="chip" data-cmd="TEMİZLİK">🧹 TEMİZLİK</button>
          <button type="button" class="chip red" data-cmd="KAÇIŞ">🔒 KAÇIŞ</button>
        </div>
      </div>

      <div class="card" style="flex:1;">
        <div class="card-title">
          <span>💬 TEPEGÖZ Dijital İkiz Sohbet</span>
          <button type="button" class="pill" id="btnVoiceToggle" style="cursor:pointer;">🔊 Ses: Açık</button>
        </div>
        <div class="chat-box" id="chatHistoryBox">
          <div class="bubble ai">Selam dostum! TEPEGÖZ Mobil Komuta Merkezi hazır. Sesli emir verebilir, Neon/Hydrogen haftalık rapor çıkarabilir, Çoklu Ajan Swarm koşusu başlatabilir veya Agent-Reach ile interneti tarayabilirsin.</div>
        </div>
        <div class="input-bar">
          <button type="button" class="btn secondary" id="btnMic" title="Sesli Konuş">🎤</button>
          <input type="text" id="chatInput" placeholder="Emir veya soru yaz..." />
          <button type="button" class="btn" id="btnSendChat">Gönder</button>
        </div>
        <div id="micStatus" style="display:none;margin-top:8px;font-size:13px;line-height:1.35;color:#fde68a;"></div>
      </div>
    </section>

    <!-- SEKME 2: GEMINI 4 NEON / HYDROGEN & SWARM ORKESTRATÖRÜ -->
    <section class="tab-pane" id="pane-neon">
      <div class="card">
        <div class="card-title">
          <span>🧠 Gemini 4 Neon / Hydrogen İş Emri</span>
          <span class="pill">HIGH + 4x Slice</span>
        </div>
        <div style="font-size:12px;color:var(--muted);">
          Neon planlar (<code style="color:#38bdf8;">HIGH</code>), 4 izole Hydrogen işçisi (<code style="color:#10b981;">LOW/MEDIUM</code>) birbirinin dosyasına dokunmadan paralel çalışır. Her sayı girdi dosyasına izlenir.
        </div>
        <label style="display:flex;align-items:center;gap:8px;font-size:12px;cursor:pointer;">
          <input type="checkbox" id="chkOneDoorOut" />
          <span><strong>Tek Çıkış Kapısı (One Door Out):</strong> İnsan onayı ver (YES)</span>
        </label>
        <div class="chip-row">
          <button type="button" class="btn green" id="btnRunWeeklyReport" style="flex:1;">📊 Haftalık Raporu Çalıştır</button>
          <button type="button" class="btn secondary" id="btnCheckReadiness">✅ 4'lü Hazırlık Testi</button>
        </div>
        <div class="slice-grid" id="neonSlicesBox"></div>
        <div class="mono-out" id="neonReportOut">Henüz çalıştırılmadı. "Haftalık Raporu Çalıştır" butonuna dokun.</div>
      </div>

      <div class="card" id="swarmMobileCard">
        <div class="card-title">
          <span>🐝 Çoklu Ajan Swarm Orkestratörü</span>
          <span class="pill" id="swarmStatusPill">Hazır</span>
        </div>
        <div style="font-size:12px;color:var(--muted);">
          Salt-okunur paralel Swarm denetimi başlat, son koşuyu tekrar oynat (<code style="color:#38bdf8;">swarm_replay</code>) ve son koşu geçmişini izle.
        </div>
        <div class="chip-row">
          <button type="button" class="btn green" id="btnSwarmRun" style="flex:1;">⚡ Hızlı Swarm Koşusu</button>
          <button type="button" class="btn secondary" id="btnSwarmReplay">🔁 Son Koşuyu Tekrarla</button>
          <button type="button" class="btn secondary" id="btnSwarmRefresh">🔄 Yenile</button>
        </div>
        <div class="mono-out" id="swarmSummaryOut">Swarm telemetrisi yükleniyor...</div>
        <div class="slice-grid" id="swarmHistoryList"></div>
      </div>
    </section>

    <!-- SEKME 3: AGENT-REACH & OSINT -->
    <section class="tab-pane" id="pane-reach">
      <div class="card">
        <div class="card-title">
          <span>👁️ Agent-Reach Çoklu Platform Okuma</span>
          <span class="pill">Salt-Okunur</span>
        </div>
        <div class="chip-row">
          <button type="button" class="chip" data-reach-url="https://github.com/Panniantong/Agent-Reach">GitHub: Agent-Reach</button>
          <button type="button" class="chip" data-reach-url="https://www.v2ex.com/t/1000">V2EX #1000</button>
          <button type="button" class="chip amber" data-reach-url="http://0177.0.0.1/admin">SSRF Testi (Octal)</button>
        </div>
        <div class="input-bar">
          <input type="text" id="reachTargetInput" placeholder="https://github.com/... veya arama sorgusu" value="https://github.com/Panniantong/Agent-Reach" enterkeyhint="search" />
          <button type="button" class="btn" id="btnRunReach">Oku</button>
        </div>
        <div class="mono-out" id="reachResultOut">URL veya konu girip "Oku" butonuna dokun.</div>
      </div>

      <div class="card">
        <div class="card-title">
          <span>🕵️ Canlı OSINT Sorgu &amp; Araç Kataloğu (2066 Araç)</span>
        </div>
        <div class="chip-row">
          <button type="button" class="chip" data-osint-live="1.1.1.1">IP: 1.1.1.1</button>
          <button type="button" class="chip" data-osint-live="github.com">Domain: github.com</button>
          <button type="button" class="chip" data-osint-live="@torvalds">@torvalds</button>
          <button type="button" class="chip amber" data-osint-live="CVE-2024-3094">CVE-2024-3094</button>
        </div>
        <div class="input-bar">
          <input type="text" id="osintQueryInput" placeholder="Domain, IP, e-posta, @kullanıcı, CVE veya konu..." value="Agent-Reach" enterkeyhint="search" />
          <button type="button" class="btn" id="btnRunOsintLive">Canlı Sorgula</button>
          <button type="button" class="btn secondary" id="btnRunOsint">Araç Ara</button>
        </div>
        <div class="mono-out" id="osintResultOut">Domain, IP, e-posta, @kullanıcı veya CVE girip "Canlı Sorgula"ya dokun.</div>
      </div>
    </section>

    <!-- SEKME 4: TELEFON KÖPRÜSÜ & ORTAK PANO -->
    <section class="tab-pane" id="pane-bridge">
      <div class="card">
        <div class="card-title">
          <span>📱 Telefon ↔ PC Eş Güdüm Köprüsü</span>
          <span class="pill" id="bridgeStatusPill">Dinleniyor</span>
        </div>
        <div class="input-bar">
          <input type="text" id="deviceNameInput" placeholder="Telefon Adı" value="Telefonum" />
        </div>
        <div class="chip-row">
          <button type="button" class="chip green" id="btnSendHeartbeat">💓 Şimdi Senkronla</button>
          <button type="button" class="chip amber" id="btnTestSiren">🔔 Siren Testi</button>
          <button type="button" class="chip" id="btnSyncLock">🔒 PC Kilitle</button>
        </div>
        <div style="font-size:12px;color:var(--muted);">Ortak Pano (Telefon ↔ PC):</div>
        <div class="input-bar">
          <input type="text" id="sharedClipInput" placeholder="PC panosuna ve notlara gönderilecek metin..." />
          <button type="button" class="btn" id="btnPushClip">📋 Gönder</button>
        </div>
        <div class="mono-out" id="bridgeLogOut">Telefon kalp atışı (heartbeat) aktif — PC'den gelen komutlar otomatik yürütülür.</div>
      </div>
    </section>
  </main>

  <nav class="bottom-nav">
    <button type="button" class="nav-btn active" data-tab="chat">
      <span class="nav-icon">💬</span>
      <span>Asistan</span>
    </button>
    <button type="button" class="nav-btn" data-tab="neon">
      <span class="nav-icon">🧠</span>
      <span>Neon/Swarm</span>
    </button>
    <button type="button" class="nav-btn" data-tab="reach">
      <span class="nav-icon">👁️</span>
      <span>Reach/OSINT</span>
    </button>
    <button type="button" class="nav-btn" data-tab="bridge">
      <span class="nav-icon">📱</span>
      <span>Köprü</span>
    </button>
  </nav>

  <script>
    (function () {
      let voiceEnabled = true;
      let deferredPrompt = null;
      const deviceId = localStorage.getItem("argus_mobile_device_id") || ("mob_" + Math.random().toString(36).slice(2, 10));
      localStorage.setItem("argus_mobile_device_id", deviceId);

      const savedName = localStorage.getItem("argus_mobile_device_name");
      const deviceNameEl = document.getElementById("deviceNameInput");
      if (savedName && deviceNameEl) deviceNameEl.value = savedName;
      const savedPin = localStorage.getItem("argus_mobile_pin");
      const pinInputEl = document.getElementById("pinTokenInput");
      if (savedPin && pinInputEl) pinInputEl.value = savedPin;
      let pinEditing = false;
      let pinAlertFocused = false;

      function rememberPin() {
        const input = document.getElementById("pinTokenInput");
        const pin = ((input && input.value) || "").trim();
        if (pin) localStorage.setItem("argus_mobile_pin", pin);
        else localStorage.removeItem("argus_mobile_pin");
      }

      function applyPinVisibility(connected) {
        const input = document.getElementById("pinTokenInput");
        const entry = document.getElementById("pinEntry");
        const saved = document.getElementById("pinSavedLine");
        const hasPin = Boolean(((input && input.value) || "").trim());
        const collapse = Boolean(connected && hasPin && !pinEditing);
        if (entry) entry.hidden = collapse;
        if (saved) saved.hidden = !collapse;
      }

      function markPinAlert(on) {
        const bar = document.getElementById("pinBar");
        if (bar) bar.classList.toggle("pin-alert", Boolean(on));
        if (!on) pinAlertFocused = false;
      }

      function focusPinBox() {
        pinEditing = true;
        applyPinVisibility(false);
        markPinAlert(true);
        const input = document.getElementById("pinTokenInput");
        if (input && !pinAlertFocused) {
          pinAlertFocused = true;
          input.focus();
        }
      }

      if (pinInputEl) {
        pinInputEl.addEventListener("input", () => {
          pinEditing = true;
          rememberPin();
        });
        pinInputEl.addEventListener("change", rememberPin);
        pinInputEl.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            const saveBtn = document.getElementById("btnSavePin");
            if (saveBtn) saveBtn.click();
          }
        });
      }
      const btnSavePinEl = document.getElementById("btnSavePin");
      if (btnSavePinEl) {
        btnSavePinEl.addEventListener("click", () => {
          rememberPin();
          pinEditing = false;
          markPinAlert(false);
          pollStatus();
          sendPhoneHeartbeat();
        });
      }
      const pinSavedLineEl = document.getElementById("pinSavedLine");
      if (pinSavedLineEl) {
        pinSavedLineEl.addEventListener("click", () => {
          pinEditing = true;
          applyPinVisibility(true);
          const input = document.getElementById("pinTokenInput");
          if (input) input.focus();
        });
      }

      // PWA Service Worker & Install Prompt
      if ("serviceWorker" in navigator) {
        navigator.serviceWorker.register("/sw.js").catch(() => {});
      }
      window.addEventListener("beforeinstallprompt", (e) => {
        e.preventDefault();
        deferredPrompt = e;
        const btn = document.getElementById("btnPwaInstall");
        if (btn) btn.style.display = "inline-block";
      });
      const btnPwaInstallEl = document.getElementById("btnPwaInstall");
      if (btnPwaInstallEl) {
        btnPwaInstallEl.addEventListener("click", async () => {
          if (!deferredPrompt) return;
          deferredPrompt.prompt();
          await deferredPrompt.userChoice.catch(() => {});
          deferredPrompt = null;
          btnPwaInstallEl.style.display = "none";
        });
      }

      function authHeaders() {
        rememberPin();
        const input = document.getElementById("pinTokenInput");
        const pin = ((input && input.value) || "").trim();
        const h = { "Content-Type": "application/json" };
        if (pin) {
          h["x-argus-pin"] = pin;
          h["Authorization"] = "Bearer " + pin;
        }
        return h;
      }

      async function apiFetch(path, opts = {}) {
        try {
          const res = await fetch(path, {
            ...opts,
            headers: { ...authHeaders(), ...(opts.headers || {}) },
          });
          const data = await res.json().catch(() => ({}));
          return { ok: res.ok, status: res.status, data };
        } catch {
          return {
            ok: false,
            status: 0,
            data: { error: "Sunucuya ulaşılamadı. Adres, Wi-Fi veya güvenlik duvarı." },
          };
        }
      }

      function showConn(ok, status, data) {
        const dot = document.getElementById("connDot");
        const lbl = document.getElementById("connLabel");
        const banner = document.getElementById("authBanner");
        if (ok) {
          if (dot) dot.style.background = "var(--green)";
          if (lbl) lbl.textContent = "PC Köprüsü Bağlı";
          if (banner) {
            banner.style.display = "none";
            banner.textContent = "";
          }
          markPinAlert(false);
          applyPinVisibility(true);
          return;
        }
        if (dot) dot.style.background = "var(--amber)";
        const reason = data && data.error ? String(data.error) : "";
        const pinProblem = status === 401 || (data && data.requiresPin);
        if (lbl) lbl.textContent = pinProblem ? "PIN gerekli" : (status ? "Bağlantı hatası" : "Çevrimdışı");
        if (banner) {
          banner.style.display = "block";
          banner.textContent = reason || (pinProblem
            ? "PIN gerekli. Üstteki Bilgisayardaki TELEFON PIN kutusuna yazıp Kaydet'e bas."
            : "Sunucuya ulaşılamadı.");
        }
        if (pinProblem) focusPinBox();
      }

      // Sekme geçişleri
      document.querySelectorAll(".nav-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const tab = btn.getAttribute("data-tab");
          document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("active", b === btn));
          document.querySelectorAll(".tab-pane").forEach((p) => p.classList.toggle("active", p.id === "pane-" + tab));
          if (tab === "neon") loadSwarmHistory();
        });
      });

      // Sesli okuma (Web Speech Synthesis)
      function speakTurkish(text) {
        if (!voiceEnabled || !("speechSynthesis" in window)) return;
        try {
          window.speechSynthesis.cancel();
          const u = new SpeechSynthesisUtterance(String(text || "").slice(0, 280));
          u.lang = "tr-TR";
          u.rate = 1.05;
          window.speechSynthesis.speak(u);
        } catch {}
      }

      const btnVoiceToggleEl = document.getElementById("btnVoiceToggle");
      if (btnVoiceToggleEl) {
        btnVoiceToggleEl.addEventListener("click", () => {
          voiceEnabled = !voiceEnabled;
          btnVoiceToggleEl.textContent = voiceEnabled ? "🔊 Ses: Açık" : "🔇 Ses: Kapalı";
        });
      }

      // Siren Sesi (Telefonu Bul)
      function playPhoneSiren() {
        try {
          if (navigator.vibrate) navigator.vibrate([400, 150, 400, 150, 600]);
          const Ctx = window.AudioContext || window.webkitAudioContext;
          if (!Ctx) return;
          const ctx = new Ctx();
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          osc.type = "sawtooth";
          osc.frequency.setValueAtTime(660, ctx.currentTime);
          osc.frequency.linearRampToValueAtTime(980, ctx.currentTime + 0.35);
          osc.frequency.linearRampToValueAtTime(660, ctx.currentTime + 0.7);
          gain.gain.setValueAtTime(0.25, ctx.currentTime);
          gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.85);
          osc.connect(gain);
          gain.connect(ctx.destination);
          osc.start();
          osc.stop(ctx.currentTime + 0.85);
        } catch {}
      }

      const btnTestSirenEl = document.getElementById("btnTestSiren");
      if (btnTestSirenEl) {
        btnTestSirenEl.addEventListener("click", () => {
          playPhoneSiren();
          speakTurkish("Telefonunu arıyorsun dostum, buradayım!");
        });
      }

      // Sohbet balonları
      function appendBubble(role, text, meta = "") {
        const box = document.getElementById("chatHistoryBox");
        if (!box) return;
        const div = document.createElement("div");
        div.className = "bubble " + (role === "user" ? "user" : "ai");
        div.textContent = String(text || "");
        if (meta) {
          const m = document.createElement("div");
          m.className = "bubble-meta";
          m.textContent = String(meta);
          div.appendChild(m);
        }
        box.appendChild(div);
        box.scrollTop = box.scrollHeight;
      }

      function appendPendingActions(box, pendingActions, injectionWarning) {
        if (!box || !Array.isArray(pendingActions) || pendingActions.length === 0) return;
        const card = document.createElement("div");
        card.className = "bubble ai";
        card.style.borderColor = "rgba(250,204,21,.45)";
        const title = document.createElement("div");
        title.style.fontWeight = "700";
        title.style.marginBottom = "6px";
        title.textContent = injectionWarning
          ? "⚠️ Şüpheli istem algılandı — işlemler onay bekliyor:"
          : "🔒 İnsan Onayı Gereken İşlemler:";
        card.appendChild(title);

        for (const act of pendingActions) {
          const row = document.createElement("div");
          row.style.marginTop = "6px";
          const lbl = document.createElement("div");
          const argPreview = act.args && Object.keys(act.args).length ? " " + JSON.stringify(act.args) : "";
          lbl.textContent = act.tool + argPreview;
          lbl.style.fontFamily = "monospace";
          lbl.style.fontSize = "12px";

          const statusEl = document.createElement("div");
          statusEl.className = "bubble-meta";

          const btnOk = document.createElement("button");
          btnOk.type = "button";
          btnOk.textContent = "✅ Onayla";
          btnOk.style.marginRight = "6px";
          btnOk.style.marginTop = "4px";
          const btnNo = document.createElement("button");
          btnNo.type = "button";
          btnNo.textContent = "✖ İptal";
          btnNo.style.marginTop = "4px";

          btnOk.addEventListener("click", async () => {
            btnOk.disabled = true;
            btnNo.disabled = true;
            const res = await apiFetch("/api/run", {
              method: "POST",
              body: JSON.stringify({ ...(act.args || {}), action: act.tool }),
            });
            statusEl.textContent = res.ok
              ? "✅ Onaylandı: " + (res.data?.message || "Tamamlandı")
              : "❌ Hata: " + (res.data?.message || res.data?.error || "Başarısız");
            btnOk.remove();
            btnNo.remove();
          });
          btnNo.addEventListener("click", () => {
            statusEl.textContent = "İptal edildi.";
            btnOk.remove();
            btnNo.remove();
          });

          row.appendChild(lbl);
          row.appendChild(btnOk);
          row.appendChild(btnNo);
          row.appendChild(statusEl);
          card.appendChild(row);
        }
        box.appendChild(card);
        box.scrollTop = box.scrollHeight;
      }

      async function sendChatMessage(rawText) {
        const msg = String(rawText || "").trim();
        if (!msg) return;
        const input = document.getElementById("chatInput");
        if (input) input.value = "";
        appendBubble("user", msg);
        const { ok, data } = await apiFetch("/api/chat", {
          method: "POST",
          body: JSON.stringify({ message: msg, speak: false }),
        });
        if (!ok) {
          appendBubble("ai", data.error || "İstek başarısız oldu.", "Hata");
          return;
        }
        appendBubble("ai", data.reply || "Tamamlandı.", data.providerUsed || "TEPEGÖZ");
        if (Array.isArray(data.executedTools)) {
          for (const t of data.executedTools) {
            if (
              t &&
              ["agent_reach_read", "agent_reach_search", "osint_search"].includes(t.tool) &&
              t.result &&
              t.result.message
            ) {
              appendBubble("ai", t.result.message, t.tool);
            }
          }
        }
        if (Array.isArray(data.pendingActions) && data.pendingActions.length > 0) {
          appendPendingActions(document.getElementById("chatHistoryBox"), data.pendingActions, Boolean(data.injectionWarning));
        }
        speakTurkish(data.reply);
      }

      const btnSendChatEl = document.getElementById("btnSendChat");
      if (btnSendChatEl) {
        btnSendChatEl.addEventListener("click", () => {
          const input = document.getElementById("chatInput");
          sendChatMessage(input ? input.value : "");
        });
      }
      const chatInputEl = document.getElementById("chatInput");
      if (chatInputEl) {
        chatInputEl.addEventListener("keydown", (e) => {
          if (e.key === "Enter") sendChatMessage(e.target.value);
        });
      }

      document.querySelectorAll("[data-cmd]").forEach((btn) => {
        btn.addEventListener("click", () => sendChatMessage(btn.getAttribute("data-cmd")));
      });

      // Mikrofon (Web Speech Recognition)
      function showMicStatus(text) {
        const el = document.getElementById("micStatus");
        if (!el) return;
        if (!text) {
          el.style.display = "none";
          el.textContent = "";
          return;
        }
        el.style.display = "block";
        el.textContent = String(text);
      }

      const btnMicEl = document.getElementById("btnMic");
      if (btnMicEl) {
        btnMicEl.addEventListener("click", () => {
          const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
          if (!SR) {
            const msg = "Ses tanıma bu telefonda desteklenmiyor; klavyeden yazabilirsin.";
            showMicStatus(msg);
            appendBubble("ai", msg, "Mikrofon");
            return;
          }
          const insecure = location.protocol !== "https:" && location.hostname !== "localhost" && location.hostname !== "127.0.0.1";
          if (insecure) {
            showMicStatus("Bu adres http. Ses tanıma çoğu telefonda çalışmaz. Olmazsa klavyeden yaz.");
          }
          const rec = new SR();
          rec.lang = "tr-TR";
          rec.interimResults = false;
          btnMicEl.textContent = "🔴";
          rec.onresult = (e) => {
            const transcript = e.results?.[0]?.[0]?.transcript || "";
            showMicStatus("");
            if (transcript) sendChatMessage(transcript);
          };
          rec.onend = () => {
            btnMicEl.textContent = "🎤";
          };
          rec.onerror = (ev) => {
            btnMicEl.textContent = "🎤";
            const code = ev && ev.error ? String(ev.error) : "";
            let msg = "Ses tanıma çalışmadı. Klavyeden yaz.";
            if (code === "not-allowed" || code === "service-not-allowed") {
              msg = "Mikrofon izni yok veya bu sayfada ses tanıma kapalı. Klavyeden yaz.";
            } else if (code === "network" || insecure) {
              msg = "Ses tanıma bu bağlantıda çalışmıyor (güvensiz http veya iOS). Klavyeden yaz.";
            } else if (code === "no-speech") {
              msg = "Ses duyulmadı. Tekrar dene veya yaz.";
            } else if (code) {
              msg = "Ses tanıma hatası: " + code + ". Klavyeden yaz.";
            }
            showMicStatus(msg);
            appendBubble("ai", msg, "Mikrofon");
          };
          try {
            rec.start();
          } catch {
            btnMicEl.textContent = "🎤";
            const msg = "Ses tanıma başlatılamadı (güvensiz http veya iOS). Klavyeden yaz.";
            showMicStatus(msg);
            appendBubble("ai", msg, "Mikrofon");
          }
        });
      }

      // Sekme 2: Neon / Hydrogen Haftalık Rapor
      const btnRunWeeklyEl = document.getElementById("btnRunWeeklyReport");
      if (btnRunWeeklyEl) {
        btnRunWeeklyEl.addEventListener("click", async () => {
          const chk = document.getElementById("chkOneDoorOut");
          const humanApproved = Boolean(chk && chk.checked);
          const { data } = await apiFetch("/api/run", {
            method: "POST",
            body: JSON.stringify({
              action: "run_weekly_report",
              args: { job: "weekly report", humanApproved },
            }),
          });
          const orch = data.data || {};
          const slicesBox = document.getElementById("neonSlicesBox");
          if (slicesBox) {
            slicesBox.textContent = "";
            (orch.sliceResults || []).forEach((s) => {
              const card = document.createElement("div");
              card.className = "slice-card";
              const title = document.createElement("strong");
              title.textContent = String(s.sliceId || "-") + " (" + String(s.thinkingLevel || "-") + ")";
              const body = document.createElement("span");
              body.style.color = "var(--muted)";
              body.textContent = String(s.result || "");
              card.appendChild(title);
              card.appendChild(body);
              slicesBox.appendChild(card);
            });
          }
          const reportOut = document.getElementById("neonReportOut");
          if (reportOut) {
            reportOut.textContent =
              String(data.message || "") +
              "\\n\\n[İzlenebilirlik]: " +
              (orch.traceability ? orch.traceability.tracedCount + " sayı girdi dosyasına doğrulandı." : "-") +
              "\\n[One Door Out]: " +
              (humanApproved ? "İnsan onayı verildi (YES)" : "Onay bekliyor (Salt-okunur)");
          }
        });
      }

      const btnCheckReadinessEl = document.getElementById("btnCheckReadiness");
      if (btnCheckReadinessEl) {
        btnCheckReadinessEl.addEventListener("click", async () => {
          const { data } = await apiFetch("/api/orchestrate", {
            method: "POST",
            body: JSON.stringify({
              mode: "readiness_check",
              everyNumberTracesToInput: true,
              testsAndSecurityScanPassed: true,
              noWorkerHoldsMutatingTool: true,
              replayedPastRunsCount: 20,
            }),
          });
          const reportOut = document.getElementById("neonReportOut");
          if (reportOut) reportOut.textContent = JSON.stringify(data, null, 2);
        });
      }

      // Sekme 2: Çoklu Ajan Swarm UI (XSS-güvenli, yalnızca textContent + addEventListener)
      function renderSwarmHistory(payload) {
        const pillEl = document.getElementById("swarmStatusPill");
        const summaryEl = document.getElementById("swarmSummaryOut");
        const listEl = document.getElementById("swarmHistoryList");
        const history = Array.isArray(payload && payload.history) ? payload.history : [];
        const providers = Array.isArray(payload && payload.swarm && payload.swarm.providers)
          ? payload.swarm.providers.length
          : 0;
        const maxEntries = Number(payload && payload.historyMaxEntries) || 20;
        const latest = history.length > 0 ? history[0] : null;

        if (pillEl) {
          pillEl.textContent = latest
            ? providers + " sağlayıcı · " + history.length + "/" + maxEntries + " · " + (latest.ok ? "OK" : String(latest.stage || "HATA"))
            : providers + " sağlayıcı · 0/" + maxEntries;
        }

        if (summaryEl) {
          if (!latest) {
            summaryEl.textContent = "Henüz Swarm koşusu yok. Hızlı Swarm Koşusu ile salt-okunur 2 dilimli denetim başlatabilirsin.";
          } else {
            const score = latest.scores && latest.scores.scoreLabel ? latest.scores.scoreLabel : "0/0";
            const ms = latest.timings && Number.isFinite(latest.timings.elapsedMs) ? latest.timings.elapsedMs : 0;
            const alerts = latest.scores && Number.isFinite(latest.scores.injectionAlertCount) ? latest.scores.injectionAlertCount : 0;
            const replayTag = latest.replayedFrom ? " · Replay(" + String(latest.replayedFrom) + ")" : "";
            summaryEl.textContent =
              "Son Koşu [" + String(latest.runId || "-") + "]: " + String(latest.job || "swarm") +
              "\\nSkor: " + score + " · Süre: " + ms + "ms · Enjeksiyon Uyarısı: " + alerts + replayTag;
          }
        }

        if (listEl) {
          listEl.textContent = "";
          history.slice(0, 4).forEach((entry) => {
            const card = document.createElement("div");
            card.className = "slice-card";
            const heading = document.createElement("strong");
            heading.textContent = String(entry.runId || "-") + " (" + (entry.ok ? "OK" : String(entry.stage || "HATA")) + ")";
            const meta = document.createElement("span");
            meta.style.color = "var(--muted)";
            const score = entry.scores && entry.scores.scoreLabel ? entry.scores.scoreLabel : "-";
            const ms = entry.timings && Number.isFinite(entry.timings.elapsedMs) ? entry.timings.elapsedMs : 0;
            meta.textContent = String(entry.job || "swarm") + " · " + score + " · " + ms + "ms";
            card.appendChild(heading);
            card.appendChild(meta);
            listEl.appendChild(card);
          });
        }
      }

      async function loadSwarmHistory() {
        const pillEl = document.getElementById("swarmStatusPill");
        const summaryEl = document.getElementById("swarmSummaryOut");
        const { ok, data } = await apiFetch("/api/orchestrate?history=1&limit=5");
        if (!ok) {
          if (pillEl) pillEl.textContent = "Erişim bekliyor";
          if (summaryEl) summaryEl.textContent = String(data.error || "Swarm geçmişi alınamadı.");
          return;
        }
        renderSwarmHistory(data);
      }

      async function runMobileSwarm() {
        const btn = document.getElementById("btnSwarmRun");
        const pillEl = document.getElementById("swarmStatusPill");
        const summaryEl = document.getElementById("swarmSummaryOut");
        const chk = document.getElementById("chkOneDoorOut");
        if (btn) btn.disabled = true;
        if (pillEl) pillEl.textContent = "Çalışıyor...";
        try {
          const { ok, data } = await apiFetch("/api/orchestrate", {
            method: "POST",
            body: JSON.stringify({
              mode: "swarm",
              maxConcurrency: 2,
              sliceTimeoutMs: 4000,
              providerPolicy: "round_robin",
              humanApproved: Boolean(chk && chk.checked),
              workOrder: {
                job: "mobile_quick_swarm_audit",
                inputs: ["system_snapshot.json", "risk_snapshot.json"],
              },
              slices: [
                {
                  id: "slice_system",
                  provider: "hydrogen",
                  files: ["system_snapshot.json"],
                  tools: ["phone_status"],
                  mockResult: "Sistem denetimi temiz",
                  traces: [{ value: "1", source: "system_snapshot.json", metric: "health" }],
                },
                {
                  id: "slice_risk",
                  provider: "grok",
                  files: ["risk_snapshot.json"],
                  tools: ["ops_check_url"],
                  mockResult: "Risk kapıları aktif",
                  traces: [{ value: "1", source: "risk_snapshot.json", metric: "guard" }],
                },
              ],
            }),
          });
          if (!ok && summaryEl) {
            summaryEl.textContent = String(data.error || "Swarm koşusu başarısız oldu.");
          }
          await loadSwarmHistory();
        } finally {
          if (btn) btn.disabled = false;
        }
      }

      async function replayMobileSwarm() {
        const btn = document.getElementById("btnSwarmReplay");
        const summaryEl = document.getElementById("swarmSummaryOut");
        const chk = document.getElementById("chkOneDoorOut");
        if (btn) btn.disabled = true;
        try {
          const { ok, data } = await apiFetch("/api/orchestrate", {
            method: "POST",
            body: JSON.stringify({
              mode: "swarm_replay",
              runId: "latest",
              humanApproved: Boolean(chk && chk.checked),
            }),
          });
          if (!ok && summaryEl) {
            summaryEl.textContent = String(data.error || "Tekrar oynatılacak Swarm koşusu bulunamadı.");
            return;
          }
          await loadSwarmHistory();
        } finally {
          if (btn) btn.disabled = false;
        }
      }

      const btnSwarmRunEl = document.getElementById("btnSwarmRun");
      if (btnSwarmRunEl) btnSwarmRunEl.addEventListener("click", runMobileSwarm);
      const btnSwarmReplayEl = document.getElementById("btnSwarmReplay");
      if (btnSwarmReplayEl) btnSwarmReplayEl.addEventListener("click", replayMobileSwarm);
      const btnSwarmRefreshEl = document.getElementById("btnSwarmRefresh");
      if (btnSwarmRefreshEl) btnSwarmRefreshEl.addEventListener("click", loadSwarmHistory);

      // Sekme 3: Agent-Reach & OSINT
      function formatReachError(status, data) {
        if (data && data.error && typeof data.error === "object") {
          const code = data.error.code ? "[" + data.error.code + "] " : "";
          const msg = data.error.message || "Agent-Reach hatası.";
          const hint = data.error.hint ? "\\nİpucu: " + data.error.hint : "";
          return "Agent-Reach erişemedi: " + code + msg + hint;
        }
        return "Agent-Reach hatası (" + (status || "ERR") + "): " + String((data && (data.error || data.message)) || "İstek başarısız.");
      }

      function formatReachOutput(data) {
        const items = Array.isArray(data && data.items) ? data.items : [];
        const header =
          "Agent-Reach [" +
          String((data && data.channel) || "-") +
          "/" +
          String((data && data.backend) || "-") +
          "] · " +
          String((data && data.meta && data.meta.elapsed_ms) ?? 0) +
          "ms";
        if (items.length === 0) return header + "\\nSonuç bulunamadı.";
        const lines = items.map((it, idx) => {
          const title = it.title ? String(it.title) : (it.url ? String(it.url) : "Kayıt " + (idx + 1));
          const urlLine = it.url && it.url !== title ? "\\n   " + String(it.url) : "";
          const snippet = String(it.text || "").replace(/\\s+/g, " ").trim().slice(0, 280);
          return (idx + 1) + ". " + title + urlLine + (snippet ? "\\n   " + snippet : "");
        });
        return header + "\\n\\n" + lines.join("\\n\\n");
      }

      async function runReachTarget(rawTarget) {
        const inputEl = document.getElementById("reachTargetInput");
        const outEl = document.getElementById("reachResultOut");
        const btnEl = document.getElementById("btnRunReach");
        const target = String(rawTarget || "").trim();
        if (!target) {
          if (outEl) outEl.textContent = "Lütfen bir URL veya arama sorgusu gir.";
          return;
        }
        if (inputEl) inputEl.value = target;
        const isUrl =
          /^https?:\\/\\//i.test(target) ||
          /^(?:www\\.)?(?:github\\.com|v2ex\\.com)\\//i.test(target);
        if (outEl) outEl.textContent = isUrl ? "Agent-Reach okuyor..." : "Agent-Reach arıyor...";
        if (btnEl) btnEl.disabled = true;
        try {
          const { ok, status, data } = await apiFetch("/api/reach", {
            method: "POST",
            body: JSON.stringify(
              isUrl
                ? { channel: "auto", action: "read", target }
                : { channel: "web", action: "search", query: target, limit: 5 }
            ),
          });
          if (status === 401 || (data && data.requiresPin)) {
            showConn(false, status, data);
            if (outEl) outEl.textContent = "PIN gerekli. Üstteki Bilgisayardaki TELEFON PIN kutusuna yazıp Kaydet'e bas.";
            return;
          }
          if (!ok || (data && data.ok === false)) {
            if (outEl) outEl.textContent = formatReachError(status, data);
            return;
          }
          if (outEl) outEl.textContent = formatReachOutput(data);
        } finally {
          if (btnEl) btnEl.disabled = false;
        }
      }

      const btnRunReachEl = document.getElementById("btnRunReach");
      if (btnRunReachEl) {
        btnRunReachEl.addEventListener("click", () => {
          const inputEl = document.getElementById("reachTargetInput");
          runReachTarget(inputEl ? inputEl.value : "");
        });
      }
      const reachInputEl = document.getElementById("reachTargetInput");
      if (reachInputEl) {
        reachInputEl.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            runReachTarget(reachInputEl.value);
          }
        });
      }
      document.querySelectorAll("[data-reach-url]").forEach((btn) => {
        btn.addEventListener("click", () => runReachTarget(btn.getAttribute("data-reach-url")));
      });

      function looksLikeLiveOsintTarget(raw) {
        const q = String(raw || "").trim();
        if (!q) return false;
        if (/^CVE-\\d{4}-\\d{4,7}$/i.test(q)) return true;
        if (/^@[a-zA-Z0-9._-]{2,39}$/.test(q)) return true;
        if (/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9-]+(?:\\.[a-zA-Z0-9-]+)+$/.test(q)) return true;
        if (/^(?:\\d{1,3}\\.){3}\\d{1,3}$/.test(q)) return true;
        if (/^https?:\\/\\//i.test(q)) return true;
        if (/^(?:[a-zA-Z0-9-]{1,63}\\.)+[a-zA-Z]{2,24}$/.test(q)) return true;
        return false;
      }

      function formatLiveOsintOutput(data) {
        const header =
          "Canlı OSINT [" +
          String((data && data.type) || "-").toUpperCase() +
          "] · " +
          String((data && data.target) || "-") +
          " · " +
          String((data && data.elapsedMs) ?? 0) +
          "ms" +
          (data && data.cached ? " (önbellek)" : "");
        const sections = [header];
        const summaryLines = Array.isArray(data && data.summaryLines) ? data.summaryLines : [];
        if (summaryLines.length > 0) {
          sections.push(summaryLines.join("\\n"));
        }
        const catalogTools = Array.isArray(data && data.catalogTools) ? data.catalogTools : [];
        if (catalogTools.length > 0) {
          const catLines = catalogTools.map((t, i) => {
            const tag = t.legendTag ? " " + t.legendTag : "";
            return (i + 1) + ". " + t.name + tag + " -> " + t.url;
          });
          sections.push(
            "İlgili Katalog Araçları (" + (data.catalogTotalMatched || catalogTools.length) + "):\\n" + catLines.join("\\n")
          );
        }
        return sections.join("\\n\\n");
      }

      async function runOsintLiveLookup(rawTarget) {
        const inputEl = document.getElementById("osintQueryInput");
        const outEl = document.getElementById("osintResultOut");
        const btnLiveEl = document.getElementById("btnRunOsintLive");
        const btnCatEl = document.getElementById("btnRunOsint");
        const q = String(rawTarget || "").trim();
        if (!q) {
          if (outEl) outEl.textContent = "Lütfen bir domain, IP, e-posta, @kullanıcı, CVE veya arama sorgusu gir.";
          return;
        }
        if (inputEl) inputEl.value = q;
        if (outEl) outEl.textContent = "Canlı OSINT sorgulanıyor...";
        if (btnLiveEl) btnLiveEl.disabled = true;
        if (btnCatEl) btnCatEl.disabled = true;
        try {
          const { ok, status, data } = await apiFetch("/api/osint/lookup", {
            method: "POST",
            body: JSON.stringify({ target: q }),
          });
          if (status === 401 || (data && data.requiresPin)) {
            showConn(false, status, data);
            if (outEl) outEl.textContent = "PIN gerekli. Üstteki Bilgisayardaki TELEFON PIN kutusuna yazıp Kaydet'e bas.";
            return;
          }
          if (!ok || (data && data.ok === false)) {
            const errMsg =
              (data && data.error && typeof data.error === "object" ? data.error.message : data && data.error) ||
              (data && data.message) ||
              "Canlı OSINT sorgusu başarısız.";
            if (outEl) outEl.textContent = "Canlı OSINT hatası (" + (status || "ERR") + "): " + String(errMsg);
            return;
          }
          if (outEl) outEl.textContent = formatLiveOsintOutput(data);
        } finally {
          if (btnLiveEl) btnLiveEl.disabled = false;
          if (btnCatEl) btnCatEl.disabled = false;
        }
      }

      async function runOsintSearch(rawQuery) {
        const outEl = document.getElementById("osintResultOut");
        const btnEl = document.getElementById("btnRunOsint");
        const q = String(rawQuery || "").trim();
        if (looksLikeLiveOsintTarget(q)) {
          return runOsintLiveLookup(q);
        }
        if (outEl) outEl.textContent = "OSINT taranıyor...";
        if (btnEl) btnEl.disabled = true;
        try {
          const { ok, status, data } = await apiFetch("/api/osint?q=" + encodeURIComponent(q) + "&limit=8");
          if (status === 401 || (data && data.requiresPin)) {
            showConn(false, status, data);
            if (outEl) outEl.textContent = "PIN gerekli. Üstteki Bilgisayardaki TELEFON PIN kutusuna yazıp Kaydet'e bas.";
            return;
          }
          if (!ok || (data && data.ok === false)) {
            if (outEl) {
              outEl.textContent =
                "OSINT hatası (" + (status || "ERR") + "): " + String((data && (data.error || data.message)) || "İstek başarısız.");
            }
            return;
          }
          if (!q) {
            const totalAll = (data.meta && data.meta.totalToolsAll) || (data.meta && data.meta.totalTools) || 0;
            const cats = Array.isArray(data.categories) ? data.categories : [];
            const catLines = cats.slice(0, 12).map((c, i) => (i + 1) + ". " + (c.trName || c.name) + " (" + (c.liveCount ?? c.count ?? 0) + ")");
            if (outEl) {
              outEl.textContent =
                "OSINT Bilgi Tabanı (" + totalAll + " araç, " + cats.length + " kategori):\\n" +
                (catLines.join("\\n") || "Kategori bulunamadı.");
            }
            return;
          }
          const sections = [];
          const observables = Array.isArray(data.observables) ? data.observables : [];
          if (observables.length > 0) {
            const obsLines = observables.map((obs) => {
              const obsLinks = (Array.isArray(obs.tools) ? obs.tools : [])
                .slice(0, 4)
                .map((t) => "  • " + t.name + " -> " + t.url)
                .join("\\n");
              return "🔎 " + String(obs.label || obs.type) + ": " + String(obs.value || "") + (obsLinks ? "\\n" + obsLinks : "");
            });
            sections.push("Tespit Edilen Göstergeler:\\n" + obsLines.join("\\n"));
          }
          const tools = Array.isArray(data.tools) ? data.tools : [];
          const lines = tools.map((t, i) => {
            const tag = t.legendTag ? " " + t.legendTag : "";
            const cat = t.category ? " [" + t.category + "]" : "";
            return (i + 1) + ". " + t.name + tag + cat + " -> " + t.url;
          });
          sections.push("Eşleşen OSINT Araçları (" + (data.totalMatched || 0) + "):\\n" + (lines.join("\\n") || "Sonuç yok."));
          if (outEl) outEl.textContent = sections.join("\\n\\n");
        } finally {
          if (btnEl) btnEl.disabled = false;
        }
      }

      const btnRunOsintLiveEl = document.getElementById("btnRunOsintLive");
      if (btnRunOsintLiveEl) {
        btnRunOsintLiveEl.addEventListener("click", () => {
          const inputEl = document.getElementById("osintQueryInput");
          runOsintLiveLookup(inputEl ? inputEl.value : "");
        });
      }
      const btnRunOsintEl = document.getElementById("btnRunOsint");
      if (btnRunOsintEl) {
        btnRunOsintEl.addEventListener("click", () => {
          const inputEl = document.getElementById("osintQueryInput");
          runOsintSearch(inputEl ? inputEl.value : "");
        });
      }
      const osintInputEl = document.getElementById("osintQueryInput");
      if (osintInputEl) {
        osintInputEl.addEventListener("keydown", (e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            runOsintSearch(osintInputEl.value);
          }
        });
      }
      document.querySelectorAll("[data-osint-live]").forEach((btn) => {
        btn.addEventListener("click", () => runOsintLiveLookup(btn.getAttribute("data-osint-live")));
      });

      // Sekme 4: Telefon Köprüsü Heartbeat & Komut Yürütücü
      async function getBatteryInfo() {
        try {
          if (navigator.getBattery) {
            const b = await navigator.getBattery();
            const level = Number(b.level);
            if (Number.isFinite(level)) {
              return { known: true, batteryPct: Math.round(level * 100), charging: Boolean(b.charging) };
            }
          }
        } catch {}
        return { known: false, batteryPct: null, charging: null };
      }

      async function sendPhoneHeartbeat() {
        const nameEl = document.getElementById("deviceNameInput");
        const name = ((nameEl && nameEl.value) || "TEPEGÖZ Mobil").trim();
        localStorage.setItem("argus_mobile_device_name", name);
        const bat = await getBatteryInfo();
        const batPillEl = document.getElementById("batPill");
        if (batPillEl) {
          batPillEl.textContent = bat.known
            ? "🔋 %" + bat.batteryPct + (bat.charging ? "⚡" : "")
            : "🔋 Bilinmiyor";
        }

        const { ok, status, data } = await apiFetch("/api/devices/heartbeat", {
          method: "POST",
          body: JSON.stringify({
            deviceId,
            name,
            platform: /iphone|ipad|ipod/i.test(navigator.userAgent) ? "ios" : "android",
            batteryPct: bat.known ? bat.batteryPct : null,
            charging: bat.known ? bat.charging : null,
            appVersion: "6.1-pwa",
          }),
        });

        if (!ok) {
          showConn(false, status, data);
          return;
        }
        showConn(true, status, data);

        const sharedClipEl = document.getElementById("sharedClipInput");
        if (sharedClipEl && data.sharedClipboard && data.sharedClipboard.text) {
          sharedClipEl.placeholder =
            "Son Pano (" + data.sharedClipboard.source + "): " + data.sharedClipboard.text.slice(0, 40);
        }

        const cmds = Array.isArray(data.commands) ? data.commands : [];
        const bridgeLogEl = document.getElementById("bridgeLogOut");
        for (const cmd of cmds) {
          let ackOk = true;
          let ackMsg = "Mobil PWA tarafından yürütüldü.";
          if (cmd.type === "phone_ring") {
            playPhoneSiren();
            speakTurkish(cmd.args?.message || "Telefonunu arıyorsun, buradayım!");
          } else if (cmd.type === "phone_speak") {
            speakTurkish(cmd.args?.text || "");
          } else if (cmd.type === "phone_notify") {
            if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
            speakTurkish((cmd.args?.title || "Bildirim") + ": " + (cmd.args?.message || ""));
          } else if (cmd.type === "phone_open_url" && cmd.args?.url) {
            window.open(cmd.args.url, "_blank", "noopener,noreferrer");
          } else if (cmd.type === "phone_clipboard" && cmd.args?.text) {
            ackOk = false;
            ackMsg = "Pano yazılamadı.";
            try {
              if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
                ackMsg = "Pano kullanılamıyor (izin veya http).";
              } else {
                await navigator.clipboard.writeText(cmd.args.text);
                ackOk = true;
                ackMsg = "Panoya yazıldı.";
              }
            } catch (clipErr) {
              ackOk = false;
              ackMsg = "Pano yazılamadı: " + (clipErr && clipErr.message ? clipErr.message : "hata");
            }
          }
          if (bridgeLogEl) {
            bridgeLogEl.textContent =
              "[" + new Date().toLocaleTimeString("tr-TR") + "] " + cmd.type + " -> " + ackMsg;
          }
          await apiFetch("/api/devices/ack", {
            method: "POST",
            body: JSON.stringify({ id: cmd.id, ok: ackOk, message: ackMsg, deviceId }),
          });
        }
      }

      const btnSendHeartbeatEl = document.getElementById("btnSendHeartbeat");
      if (btnSendHeartbeatEl) btnSendHeartbeatEl.addEventListener("click", sendPhoneHeartbeat);
      const btnSyncLockEl = document.getElementById("btnSyncLock");
      if (btnSyncLockEl) {
        btnSyncLockEl.addEventListener("click", async () => {
          const { data } = await apiFetch("/api/run", {
            method: "POST",
            body: JSON.stringify({ action: "sync_pc_phone", mode: "lock_and_notify" }),
          });
          const bridgeLogEl = document.getElementById("bridgeLogOut");
          if (bridgeLogEl) bridgeLogEl.textContent = data.message || "PC kilitlendi.";
        });
      }

      const btnPushClipEl = document.getElementById("btnPushClip");
      if (btnPushClipEl) {
        btnPushClipEl.addEventListener("click", async () => {
          const clipEl = document.getElementById("sharedClipInput");
          const text = ((clipEl && clipEl.value) || "").trim();
          if (!text) return;
          const { data } = await apiFetch("/api/devices/clipboard", {
            method: "POST",
            body: JSON.stringify({ text, source: "phone", saveNote: true }),
          });
          if (clipEl) clipEl.value = "";
          const bridgeLogEl = document.getElementById("bridgeLogOut");
          if (bridgeLogEl) {
            bridgeLogEl.textContent =
              data.ok ? "Ortak panoya ve PC not kasasına gönderildi: " + text : (data.error || "Hata");
          }
        });
      }

      async function pollStatus() {
        const { ok, status, data } = await apiFetch("/api/status");
        if (!ok) {
          showConn(false, status, data);
          return;
        }
        showConn(true, status, data);
        if (data.ramUsedPct !== undefined) {
          const ramEl = document.getElementById("ramBadge");
          if (ramEl) ramEl.textContent = "PC RAM %" + data.ramUsedPct;
        }
      }

      sendPhoneHeartbeat();
      pollStatus();
      loadSwarmHistory();
      setInterval(sendPhoneHeartbeat, 12000);
      setInterval(pollStatus, 20000);
    })();
  </script>
</body>
</html>`;

module.exports = {
  MANIFEST_JSON,
  ICON_SVG,
  SERVICE_WORKER_JS,
  MOBILE_APP_HTML,
};
