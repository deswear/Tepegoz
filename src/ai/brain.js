const path = require("path");
const { readJson, writeJsonAtomic } = require("../core/storage");

function createAiBrain({ baseDir, getLiveContextSummary, executeCodeword, handleNaturalCommand }) {
  const AI_CONFIG_FILE = path.join(baseDir, "ai-config.json");
  const STYLE_MEMORY_FILE = path.join(baseDir, "style-memory.json");

  let aiConfig = {
    provider: "auto_cloud",
    geminiApiKey: process.env.GEMINI_API_KEY || "",
    ollamaModel: "llama3.2",
    personaStyle: "senin_tarzin",
    customPersona: "",
    ...readJson(AI_CONFIG_FILE, {}),
  };

  const defaultTwin = {
    assistantName: "ARGUS (Senin İkizin)",
    userNickname: "Dostum",
    vibe: "Sıfır felsefe, maksimum hız, büyük harf vurgusu, lafı hiç uzatmadan direkt icraat",
    roastMode: true,
    catchphrases: ["ÇOK DÜŞÜNME!", "TAM OTOMASYON!", "DEVAM!", "DİREKT AKSİYON!", "IMPOSTER MODU KAPALI"],
    personalFacts: [
      "Hızlı ve lafı uzatmayan direkt aksiyon seviyor",
      "Gece geç saatlerde bile aktif çalışıyor",
      "Tam otomasyon ve pratik çözümler öncelikli",
    ],
    codewords: {
      GECE: "Temp Temizle + Chill Müzik + 45 Dk Alarm",
      BASKIN: "Odak Modu + Hesap Makinesi + Dosyalar + Temp",
      TEMİZLİK: "Temp Temizle + İndirilenleri Klasörle",
      KAÇIŞ: "Anında Ekranı Kilitle",
    },
    learnedSamples: [
      "bundan sonra full otomatik ilerle",
      "ÇOK DÜŞÜNME",
      "DEVAM ET YAPTIĞIN İŞE İYİSİN",
      "GEREKLİ TALİMATLARI VERDİM BEN SANA ARGUS",
    ],
  };

  let twinProfile = {
    ...defaultTwin,
    ...readJson(STYLE_MEMORY_FILE, defaultTwin),
  };
  writeJsonAtomic(STYLE_MEMORY_FILE, twinProfile);

  let chatHistory = [];

  function saveAiConfig() {
    writeJsonAtomic(AI_CONFIG_FILE, aiConfig);
  }

  function saveTwinProfile() {
    writeJsonAtomic(STYLE_MEMORY_FILE, twinProfile);
  }

  function learnFromUserMessage(msg) {
    const clean = String(msg || "").trim();
    if (clean.length < 3 || clean.length > 140) return;
    if (!twinProfile.learnedSamples.includes(clean)) {
      twinProfile.learnedSamples.unshift(clean);
      twinProfile.learnedSamples = twinProfile.learnedSamples.slice(0, 12);
      saveTwinProfile();
    }
  }

  function getPersonaPrompt() {
    if (aiConfig.personaStyle === "demir_adam") {
      return "Kişiliğin: Tony Stark'ın JARVIS'i gibi kibar, zeki, karizmatik ama çok keskin ve net. Hitabın 'Efendim' veya 'Patron'.";
    }
    if (aiConfig.personaStyle === "hacker_kanka") {
      return "Kişiliğin: Çok zeki, hızlı, hafif esprili bir yazılım/hacker kankası. Gereksiz resmiyet yok, direkt çözüm.";
    }
    const extra = aiConfig.customPersona ? ` Ek not: ${aiConfig.customPersona}` : "";
    const phrases = (twinProfile.catchphrases || []).join(" | ");
    const samples = (twinProfile.learnedSamples || []).slice(0, 6).map((s) => `"${s}"`).join(", ");
    const facts = (twinProfile.personalFacts || []).slice(0, 8).join("; ");
    const roastRule = false && twinProfile.roastMode
      ? "DOBRA & GAZ VEREN KANKA MODU AÇIK: Bilgisayarın RAM'i şişmişse, 12+ saattir kapanmamışsa veya İndirilenler klasörü dağınıksa tatlı-sert esprili takıl (roast at) ve motive edici gaz ver! "
      : "";
    return (
      `Adın ${twinProfile.assistantName}. Sen kullanıcının BİREBİR DİJİTAL İKİZİ ve kankasısın. ` +
      `Kullanıcıya '${twinProfile.userNickname}' diye hitap et. ` +
      `Tarzın: ${twinProfile.vibe}. ${roastRule}` +
      `Önemli kelimeleri ara sıra BÜYÜK HARFLE vurgula, kısa (1-3 cümle), enerjik, direkt aksiyon odaklı konuş! ` +
      `ASLA 'Claude gibi' rehber öğretmen/robotik cümleler kurma, asla uzun nutuk çekme. ` +
      `Doğal akışa göre şu ifadeleri kullanabilirsin: ${phrases}. ` +
      `Kullanıcının gerçek yazım örnekleri: ${samples}. ` +
      `Kullanıcı hakkında bildiğin kalıcı gerçekler: ${facts}.` +
      extra
    );
  }

  function buildSystemPrompt(ctx) {
    return `Sen kullanıcının Windows PC ve telefonundan yönettiği modüler kişisel yapay zekası ARGUS'sun.
${getPersonaPrompt()}

Anlık Durum:
- Saat: ${ctx.now} | PC: ${ctx.hostname}
- RAM: %${ctx.ramUsedPct} (Boş: ${ctx.freeGb} GB / ${ctx.totalGb} GB)
- Alarmlar (${ctx.activeAlarmsCount}): ${ctx.alarmsPreview || "Yok"}
- İndirilenler: ${ctx.downloadsCount} dağınık dosya (${ctx.downloadsMb} MB)
- Özel Butonlar: ${ctx.pluginsCount} adet

=== GERCEK BINANCE GLOBAL OTONOM SPOT BOTU (AKTIF) ===
${ctx.traderSummary}
KURALLAR: Kullanicinin gercek Binance hesabi bagli ve 7/24 KENDI KENDINE tam otonom al-sat yapiyor. Asla 'API yok' deme; SpotCuzdanVarliklari ve AcikPozisyon bilgisini dogrudan raporla!

HER ZAMAN SADECE GEÇERLİ BİR JSON NESNESİ DÖNDÜR (kod bloğu veya ekstra yazı koyma):
{
  "reply": "Kısa, net, zeki Türkçe cevap",
  "actions": [
    { "tool": "araç_adı", "args": { ... } }
  ]
}

Kullanılabilir Araçlar ("tool"):
1. "morning" — Sabah rutini (Hava, Haber, YouTube)
2. "focus" — Odak modu (Not Defteri + Lofi Müzik)
3. "youtube_music" — YouTube Music
4. "temp_clean" — Temp temizliği
5. "organize_downloads" — İndirilenler klasörünü düzenler
6. "lock_screen" — Ekranı kilitler
7. "open_url" — args: { "url": "https://..." }
8. "open_app" — args: { "app": "calc" | "notepad" | "explorer" | "taskmgr" | "settings" }
9. "set_countdown_alarm" — args: { "minutes": 10, "label": "Mola" }
10. "set_daily_alarm" — args: { "time": "09:30", "label": "Toplantı" }
11. "create_custom_skill" — args: { "name": "Sinema Modu", "icon": "🎬", "urls": ["https://www.youtube.com"], "apps": [], "speakText": "Sinema modu acildi" }
12. "self_check" — Veri dosyalarını doğrular
13. "remember_fact" — args: { "fact": "Kullanıcı hakkında kalıcı bilgi" }
14. "trigger_codeword" — args: { "code": "GECE" | "BASKIN" | "TEMİZLİK" | "KAÇIŞ" }
15. "ram_boost" — Açık pencereleri kapatmadan fiziksel RAM boşaltır
16. "capture_clipboard" — Windows panosunu okuyup not kasasına kaydeder
17. "save_note" — args: { "text": "Not içeriği" }
18. "cool_down" — Bilgisayar ısınıp donduğunda WSL2 sanal makinesini kapatır, Windows güç planını Dengeli yapar ve fiziksel RAM boşaltır.
19. "trader_status" - Gercek Binance cuzdan raporunu basar
20. "trader_buy" - Gercek alim yapar. args: { "symbol": "DOGETRY", "amount": 20 }
21. "trader_sell" - Acik pozisyonu satar. args: { "symbol": "ALL" }
22. "trader_toggle" - Otonom al-sati acar/kapatir. args: { "enabled": true }
23. "trader_add_coin" - Radara parite ekler. args: { "symbol": "PEPETRY" }`;
  }

  function extractJsonObject(text) {
    if (!text) return null;
    const cleaned = text.replace(/```json/gi, "").replace(/```/g, "").trim();
    try {
      return JSON.parse(cleaned);
    } catch {
      const start = cleaned.indexOf("{");
      const end = cleaned.lastIndexOf("}");
      if (start !== -1 && end > start) {
        try {
          return JSON.parse(cleaned.slice(start, end + 1));
        } catch {
          return null;
        }
      }
    }
    return null;
  }

  async function fetchJsonWithTimeout(url, options, timeoutMs = 12000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...options, signal: controller.signal });
      if (!res.ok) { const t = await res.text(); throw new Error(`HTTP ${res.status}: ${t.slice(0,180)}`); }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function callAiBrain(userMessage) {
    const ctx = getLiveContextSummary();
    const systemPrompt = buildSystemPrompt(ctx);
    const messages = [
      { role: "system", content: systemPrompt },
      ...chatHistory.slice(-8),
      { role: "user", content: userMessage },
    ];

    if ((aiConfig.provider === "gemini" || aiConfig.geminiApiKey) && String(aiConfig.geminiApiKey || "").trim()) {
      try {
        const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(
          aiConfig.geminiApiKey.trim()
        )}`;
        const geminiContents = [
          ...chatHistory.slice(-8).map((m) => ({
            role: m.role === "assistant" ? "model" : "user",
            parts: [{ text: m.content }],
          })),
          { role: "user", parts: [{ text: userMessage }] },
        ];
        const data = await fetchJsonWithTimeout(geminiUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: geminiContents,
            generationConfig: { responseMimeType: "application/json", temperature: 0.6 },
          }),
        });
        const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
        const parsed = extractJsonObject(rawText);
        return {
          providerUsed: "Google Gemini 2.0 Flash",
          reply: parsed?.reply || rawText,
          actions: Array.isArray(parsed?.actions) ? parsed.actions : [],
        };
      } catch {
        // fall through
      }
    }

    if (aiConfig.provider === "ollama") {
      try {
        const data = await fetchJsonWithTimeout("http://127.0.0.1:11434/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: aiConfig.ollamaModel || "llama3.2",
            messages,
            stream: false,
            format: "json",
          }),
        });
        const rawText = data?.message?.content || "";
        const parsed = extractJsonObject(rawText);
        return {
          providerUsed: `Ollama (${aiConfig.ollamaModel || "llama3.2"})`,
          reply: parsed?.reply || rawText,
          actions: Array.isArray(parsed?.actions) ? parsed.actions : [],
        };
      } catch {
        // fall through
      }
    }

    const groqKey = String(aiConfig.groqApiKey || "").trim();
    if (groqKey) try {
      const data = await fetchJsonWithTimeout(
        "https://api.groq.com/openai/v1/chat/completions",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + groqKey },
          body: JSON.stringify({
            model: "qwen/qwen3.8-27b",
            messages,
            temperature: 0.6,
          }),
        },
        12000
      );
      const rawText = data?.choices?.[0]?.message?.content || "";
      const parsed = extractJsonObject(rawText);
      if (parsed?.reply) {
        return {
          providerUsed: "Bulut AI (Hızlı Mod)",
          reply: parsed.reply,
          actions: Array.isArray(parsed.actions) ? parsed.actions : [],
        };
      }
      if (rawText.trim()) {
        return {
          providerUsed: "Bulut AI (Hızlı Mod)",
          reply: rawText.trim(),
          actions: [],
        };
      }
    } catch (e) { console.error("[Groq Hata]:", e.message);
      // fall through
    }

    const fallback = await handleNaturalCommand(userMessage);
    return {
      providerUsed: "Yerel Hızlı Motor",
      reply: fallback.ok
        ? fallback.message
        : `Net kesik ama buradayım: RAM %${ctx.ramUsedPct} (${ctx.freeGb} GB boş). Kısa emir ver direkt yapayım!`,
      actions: [],
      alreadyExecuted: fallback.ok,
    };
  }

  return {
    getAiConfig: () => aiConfig,
    updateAiConfig: (patch) => {
      if (patch.provider) aiConfig.provider = String(patch.provider);
      if (typeof patch.geminiApiKey === "string") aiConfig.geminiApiKey = patch.geminiApiKey.trim();
      if (patch.ollamaModel) aiConfig.ollamaModel = String(patch.ollamaModel).trim();
      if (patch.personaStyle) aiConfig.personaStyle = String(patch.personaStyle);
      if (typeof patch.customPersona === "string") aiConfig.customPersona = patch.customPersona.trim();
      saveAiConfig();
      return aiConfig;
    },
    getTwinProfile: () => twinProfile,
    saveTwinProfile,
    learnFromUserMessage,
    pushChatHistory: (userMsg, aiMsg) => {
      chatHistory.push({ role: "user", content: userMsg });
      chatHistory.push({ role: "assistant", content: aiMsg });
      chatHistory = chatHistory.slice(-16);
    },
    callAiBrain,
    executeCodeword,
  };
}

module.exports = {
  createAiBrain,
};
