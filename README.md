# TEPEGÖZ

Kişisel bilgisayar asistanı: sohbet, not, alarm, görev, pomodoro ve kendine yeni buton ekleyebilen bir "dijital ikiz". Node.js ile yazıldı, hiçbir dış bağımlılığı yok.

**Canlı demo:** https://tepegoz-demo.onrender.com
Demoda yazdıkların yalnızca kendi tarayıcında saklanır. Bilgisayarı kontrol eden özellikler (RAM, ekran kilidi, dosyalar) demoda kapalıdır.

## Güvenlik

- **Sırlar diskte şifreli:** API anahtarları Windows DPAPI ile mühürlenir. DPAPI yoksa (ör. Linux sunucu) sır diske düz metin yazılmaz, yalnızca bellekte tutulur.
- **Sabit zamanlı token kontrolü:** HMAC token'lar `timingSafeEqual` ile karşılaştırılır.
- **IP başına hız sınırı:** Hatalı PIN/token denemeleri 429 ile durdurulur. Proxy arkasında yalnızca kendi proxy'nin eklediği `X-Forwarded-For` girdisine güvenilir (`ARGUS_TRUST_PROXY=<hop sayısı>`).
- **sha256 CSP:** Her sayfanın Content-Security-Policy başlığı, sunulan HTML'deki scriptlerin sha256 özetinden çalışma anında üretilir; `unsafe-inline` yok.
- **Talimat enjeksiyonu koruması:** Şüpheli mesajlarda araçlar kilitlenir, dışarıya dönük her eylem insan onayı bekler.
- **Salt okunur demo modu:** `ARGUS_DEMO_MODE=1` iken sunucuya yazan her istek 403 döner.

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

Security highlights: DPAPI-sealed secrets that never fall back to plaintext on disk, constant-time token checks, per-IP rate limiting that trusts only your own proxy's `X-Forwarded-For` entry, a runtime sha256 CSP without `unsafe-inline`, prompt-injection gating, and a read-only public demo mode.

Live demo: https://tepegoz-demo.onrender.com (your data stays in your own browser).
