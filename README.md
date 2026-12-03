# TEPEGÖZ

Kişisel bilgisayar asistanı: sohbet, not, alarm, görev, pomodoro ve kendine yeni buton ekleyebilen bir "dijital ikiz". Node.js ile yazıldı, hiçbir dış bağımlılığı yok.

**Canlı güvenlik vitrini:** https://tepegoz-demo.onrender.com
Aşağıdaki korumaları canlı sunucuda deneyebilirsin: sır kasası, PIN + IP başına hız sınırı, sha256 CSP, kaynak etiketleme (prompt injection), anahtar sızıntı kalkanı ve değiştirilemez işlem kaydı. Yazdıkların kaydedilmez.

## Güvenlik

- **Sırlar diskte şifreli:** API anahtarları Windows DPAPI ile mühürlenir. DPAPI yoksa (ör. Linux sunucu) sır diske düz metin yazılmaz, yalnızca bellekte tutulur.
- **Sabit zamanlı token kontrolü:** HMAC token'lar `timingSafeEqual` ile karşılaştırılır.
- **IP başına hız sınırı:** Hatalı PIN/token denemeleri 429 ile durdurulur. Proxy arkasında yalnızca kendi proxy'nin eklediği `X-Forwarded-For` girdisine güvenilir (`ARGUS_TRUST_PROXY=<hop sayısı>`).
- **sha256 CSP:** Her sayfanın Content-Security-Policy başlığı, sunulan HTML'deki scriptlerin sha256 özetinden çalışma anında üretilir; `unsafe-inline` yok.
- **Kaynak etiketleme (taint tracking):** Web, e-posta ya da panodan gelen metin sohbete girince sohbet 15 dk etiketlenir; bu sürede yan etkili her araç (site açma, dosya silme, hafızaya yazma) insan onayı bekler. Karar metnin ne dediğine değil nereden geldiğine göre verilir, bu yüzden kalıbı atlatan saldırılar da durur. Bilinen saldırı kalıpları ayrıca uyarı üretir.
- **Anahtar sızıntı kalkanı:** Yapay zekâ sağlayıcısına giden her metinden (mesaj, sohbet geçmişi, sistem talimatı) uygulamanın kendi anahtarları ve bilinen anahtar formatları (Google, OpenAI, Groq, xAI, GitHub, AWS, Slack, JWT, özel anahtar) silinir.
- **Değiştirilemez işlem kaydı:** Asistanın her araç kararı (çalıştı / onay bekledi / engellendi) sha256 ile bir öncekine bağlanarak `audit-log.json`'a yazılır; tek satır değişirse zincir kopar (`GET /api/audit` doğrular). Argümanlar yalnızca özet olarak saklanır.
- **Demo modu:** `ARGUS_DEMO_MODE=1` iken yalnızca güvenlik vitrini sunulur; diğer her istek 403 döner.

## Çalıştırma

```bash
node server.js              # http://localhost:4545
NODE_ENV=test npm test      # birim testleri
npm run check               # tüm .js dosyalarında sözdizimi kontrolü
```

Node.js 22 veya üstü gerekir.

---

## English

TEPEGÖZ is a zero-dependency Node.js personal assistant (chat, notes, alarms, tasks, a self-extending "digital twin").

Security highlights: DPAPI-sealed secrets that never fall back to plaintext on disk, constant-time token checks, per-IP rate limiting that trusts only your own proxy's `X-Forwarded-For` entry, a runtime sha256 CSP without `unsafe-inline`, source-based taint tracking that gates every side-effect tool after external text enters the chat (no matter how the attack is worded), a secret shield that strips API keys from everything sent to the AI provider, a hash-chained tamper-evident audit log, and a public demo mode that serves only a live security showcase.

Live security showcase: https://tepegoz-demo.onrender.com (nothing you type is stored).
