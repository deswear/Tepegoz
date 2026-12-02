# Araştırma Notu: Binance Futures botlarının canlıda yaşadığı sorunlar ve test edilen fikirler

**Araştırma tarihi:** 2026-12-02 (tüm kaynaklara bu tarihte erişildi).
**Yöntem:** WebSearch araması ve sayfa okuma ajanı. Web sayfası, forum ve depo içerikleri yalnızca veri olarak ele alındı. Hiçbir dış kod veya kurulum betiği çalıştırılmadı; dış kaynakların API anahtarlarına veya bot ayarlarına erişimi olmadı.

## Erişim durumu
| Kaynak | Durum |
|---|---|
| developers.binance.com (resmî belgeler) | Kısmen okundu. Bazı bölümler okunamadı (aşağıda listelendi). |
| testnet.binancefuture.com | Erişildi. exchangeInfo okundu, uç noktaların varlığı denendi. |
| data.binance.vision | Erişildi. Tarihî mum ve funding verisi buradan alındı. |
| fapi.binance.com, demo-fapi.binance.com | **Erişilemedi.** HTTP 451 (bu sunucunun bulunduğu bölge engelli). |
| dev.binance.vision (Binance geliştirici forumu) | **Erişilemedi.** HTTP 451. Yalnızca arama sonucundaki özetler görüldü. |
| Reddit | **Erişilemedi.** Okuma aracı reddit.com'u reddetti, yansı sayfa 404 verdi. Yalnızca arama özetleri görüldü. |
| X (Twitter) | **Sonuç yok.** `site:x.com` araması X'ten hiçbir gönderi döndürmedi. X API erişimi yok. |
| YouTube | **İlgili sonuç yok.** Canlı sonuç içeren bir video bulunamadı. |
| Binance vadeli işlem ücret sayfası | **Okunamadı.** futureFee sayfası "No records found" gösterdi, eski adres 404 verdi. |
| GitHub (nautilus_trader, freqtrade, python-binance, binance connector) | README ve issue'lar kısmen okundu. |

Okunamayan resmî belge bölümleri **doğrulanmadı**:
- Position Information V3 alanları
- Symbol Config
- User Commission Rate
- Current All Algo Open Orders yanıt biçimi
- `leverage` / `marginType` parametreleri
- closePosition stop emrinin pozisyon kapanınca kendiliğinden iptal olup olmadığı

## Bulgular ve verdikleri kararlar

### 1. İstemci emir kimliği yalnızca AÇIK emirler arasında benzersiz *(resmî, doğrulandı)*
- **Kaynak:** [New Order (USDⓈ-M)](https://developers.binance.com/docs/derivatives/usds-margined-futures/trade/rest-api)
- **Kanıt:** `newClientOrderId` satırı birebir: "A unique id among open orders… `^[\.A-Z\:/a-z0-9_-]{1,36}$`".
- **Destekleyen kaynaklar:**
  - [dev.binance.vision #1585](https://dev.binance.vision/t/how-is-exclude-duplicate-order-execution-by-api/1585): bir kullanıcı, hemen dolan market emrinin iki kez gerçekleştiğini bildiriyor. Yalnızca arama özeti görüldü, sayfa 451 verdi.
  - [Idempotent order pipeline (dev.to)](https://dev.to/cvchelles/building-an-idempotent-crypto-order-pipeline-in-nodejs-9ip)
- **Karar:**
  - Eski "bulunamadıysa aynı kimlikle bir kez yeniden gönder" kuralı giriş emirleri için güvensizdi; dolmuş emrin kimliği serbest kalıyor. Giriş emirleri artık **hiç otomatik yeniden gönderilmiyor**. Sinyal bırakılıyor, emir kaydı uzlaştırma için saklanıyor.
  - Geç görünen dolum, botun kendi emri olarak sahiplenilip hemen stop konuyor.
  - Yeniden gönderme yalnızca pozisyonu büyütemeyen emirler için duruyor: reduceOnly kapanış ve closePosition stop.
  - Testler: `test_entry_not_resent_when_invisible_after_timeout`, `test_late_visible_fill_is_adopted_and_protected`, `test_timeout_before_execution_*`.

### 2. Koşullu emirler 2025-12'de Algo Order servisine taşındı *(resmî, doğrulandı)*
- **Kaynaklar:**
  - [New Algo Order](https://developers.binance.com/docs/derivatives/usds-margined-futures/trade/rest-api/New-Algo-Order)
  - [Change log](https://developers.binance.com/en/docs/products/derivatives-trading-usds-futures/change-log): 2025-11-06 duyurusu, 2025-12-09'dan itibaren geçerli.
  - [nautilus_trader #3287](https://github.com/nautechsystems/nautilus_trader/issues/3287): göç sonrası STOP_MARKET emri -4120 ile reddedildi.
- **Kanıt:**
  - `/fapi/v1/order` artık STOP_MARKET kabul etmiyor; -4120 STOP_ORDER_SWITCH_ALGO hatası dönüyor.
  - Testnet'te `/fapi/v1/algoOrder` ve `/fapi/v1/openAlgoOrders` uç noktaları var: imzasız istek -2014 döndü, yol hatası (-5000) değil.
  - Not: tarih konusunda bir connector PR'ı 2025-12-02 diyor; resmî changelog 2025-12-09 diyor. Resmî tarih esas alındı.
- **Karar:** Stop emri yalnızca Algo API'si üzerinden gönderiliyor ve listede görünüp görünmediği doğrulanıyor.
- **Risk:** Bu göçten önce yazılmış rehber ve kütüphaneler stop'u sessizce kuramıyor olabilir. Bot dış kütüphane kullanmıyor.

### 3. Tetiklenen stop "EXPIRED" olabilir; stop'lar kaybolabilir *(kullanıcı raporları + Binance SSS, kısmen doğrulandı)*
- **Kaynaklar:**
  - [dev.binance.vision #658](https://dev.binance.vision/t/stop-market-order-stop-hit-but-order-wasnt-executed/658)
  - ["Take profit or stop loss expires…" (dev.binance.vision #10134)](https://dev.binance.vision/t/take-profit-or-stop-loss-expires-without-closing-main-position/10134)
  - [Binance SSS](https://www.binance.com/el/support/faq/detail/360039707291): tetiklenince ikinci bir marj kontrolü yapıldığını söylüyor.
  - [Şikâyet kaydı](https://www.sikayetvar.com/en/binance-us/binance-futures-stop-loss-not-working-positions-liquidated-despite-trigger)
- **Kanıt:** Kullanıcılar, stop tetiklendiği hâlde pozisyonun kapanmadığını veya likide olduğunu bildiriyor. Tek tek doğrulanamaz; **doğrulanmamış anekdot**.
- **Karar:**
  - Her döngüde stop'un borsada açık olduğu kontrol ediliyor. Kayıpsa yeniden konuyor. Fiyat stop'u geçmişse borsa -2021 ile reddediyor; bu durumda kapatma akışı çalışıyor.
  - Test: `test_stop_expired_on_trigger_leads_to_close`.
  - İzole marj ve kaldıraç tavanı, marj yetersizliği ihtimalini azaltır ama sıfırlamaz.

### 4. closePosition stop'u pozisyon kapanınca açık kalabilir *(kullanıcı raporları, doğrulanmadı)*
- **Kaynaklar:** [dev.binance.vision #17413](https://dev.binance.vision/t/the-stop-order-is-not-closed-when-the-position-is-closed/17413), [#4542](https://dev.binance.vision/t/stop-loss-order-attached-to-open-position-not-deleted-after-postion-is-closed/4542).
- **Kanıt:** İki rapor da Algo göçünden önceye ait. Resmî belge bu konuda bir şey söylemiyor.
- **Karar:** Pozisyon sıfırlanınca bot kendi stop emirlerini açıkça iptal ediyor (`reconcile`). Eski stop, sonradan açılacak yeni bir pozisyonu kapatamaz.

### 5. Yeniden başlatmada uzlaştırma hataları *(GitHub issue'ları)*
- **Kaynaklar:**
  - [nautilus_trader #3104](https://github.com/nautechsystems/nautilus_trader/issues/3104): 10 günden uzun tutulan pozisyonda, işlem geçmişinden yeniden kurulan miktar uyuşmadı ve strateji başlamadı.
  - [nautilus_trader tartışma #2786](https://github.com/nautechsystems/nautilus_trader/discussions/2786): yeniden başlatmada istemci kimliği çakışması.
- **Karar:**
  - Bot pozisyonu işlem geçmişinden kurmuyor; doğrudan borsanın anlık pozisyonunu (positionRisk) esas alıyor.
  - İstemci kimliklerinde oturum öneki var. Böylece yeniden başlatma, eski kimlikleri tekrar kullanmıyor.
  - Bekleyen emir kaydı, emir gönderilmeden önce diske yazılıyor.
  - Testler: `test_restart_*`.

### 6. User data stream (listenKey) 60 dakikada bir yenilenmeli *(resmî)*
- **Kaynaklar:**
  - [Event User Data Stream Expired](https://developers.binance.com/docs/derivatives/usds-margined-futures/user-data-streams/Event-User-Data-Stream-Expired)
  - [go-binance #510](https://www.github.com/adshao/go-binance/issues/510): süresi dolma olayını işlemeyen istemci sessizce güncelleme almayı bıraktı.
- **Karar:** Bot bilinçli olarak websocket kullanmıyor. Her 15 saniyede bir REST üzerinden emir, pozisyon ve stop durumunu sorguluyor. Böylece kaçırılan bir olay sessizce kaybolamıyor.
- **Bedel:** Tepki 15 saniye gecikmeli. 1 saatlik stratejide kabul edilebilir.

### 7. İyimser backtest: maliyet, kayma ve aşırı uyum *(akademik + uygulayıcı)*
- **Kaynaklar:**
  - [Bailey ve ark., Probability of Backtest Overfitting](https://papers.ssrn.com/abstract=2326253)
  - [Bailey ve López de Prado, Deflated Sharpe Ratio](https://papers.ssrn.com/abstract=2460551): çok sayıda deneme, en iyi sonucu şans eseri şişirir.
  - [Han, Kang ve Ryu (AUT)](https://acfr.aut.ac.nz/__data/assets/pdf_file/0009/918729/Time_Series_and_Cross_Sectional_Momentum_in_the_Cryptocurrency_Market_with_IA.pdf): kripto momentum kârının önemli kısmı gerçekçi maliyetle kayboluyor; zaman serisi momentumunun kanıtı daha güçlü.
  - [arXiv 2009.12155](https://arxiv.org/pdf/2009.12155v1.pdf): bir yılda seçilip sonraki yılda test edilen Bitcoin trend kurallarında çekici Sharpe bulunamadı.
  - [arXiv 2602.10785](https://arxiv.org/html/2602.10785v1): gün içi Bitcoin kurallarının maliyete duyarlılığı.
  - Uygulayıcı yazıları (teşvikleri olan kaynaklar; **doğrulanmamış**): [dev.to: backtest %491, canlı başa baş](https://dev.to/maymay5692/why-your-backtest-lies-i-got-491-returns-in-testing-then-broke-even-in-production-62a), [hackernoon](https://hackernoon.com/your-backtest-left-out-the-two-costs-that-kill-it).
- **Karar:** Bu bulgular mevcut tasarımı destekliyor ve kod değişikliği gerektirmedi:
  - kronolojik bölme,
  - nihai testten önce dondurma,
  - nihai testin tek kullanımlık olması,
  - 2x maliyet ölçütü,
  - sinyalden sonraki mumun açılışında dolum.

  Yeni fikir sayısını 4 ile sınırladım. 5 strateji × 6 parametre = 30 deneme yapıldı; bu, Deflated Sharpe uyarısının geçerli olduğu bir sayı (aşağıdaki sınırlamaya bakın).

### 8. Funding maliyeti *(akademik + haber)*
- **Kaynaklar:**
  - [He, Manela, Ross, von Wachter, "Fundamentals of Perpetual Futures"](https://arxiv.org/pdf/2212.06888)
  - [Kraken, funding sinyali](https://www.kraken.com/gb/learn/futures-trading-funding-rate-strategy)
  - [Yahoo Finance](https://finance.yahoo.com/markets/crypto/articles/bitcoins-81k-rally-comes-amid-124816672.html): 66 gün negatif funding; haber, **doğrulanmadı**.
- **Kanıt (kendi verimiz):** Walk-forward'da temel stratejinin funding maliyeti 447 USDT, komisyon 1.315 USDT. Funding, komisyonun yaklaşık üçte biri.
- **Karar:** "Pozisyonun aleyhine aşırı funding varken girme" fikri test edildi (aşağıda). Etkisi ihmal edilebilir çıktı ve alınmadı.

### 9. Kısmi dolum *(resmî + üçüncü taraf)*
- **Kaynaklar:**
  - [Binance testnet trading requests](https://developers.binance.com/docs/binance-spot-api-docs/testnet/websocket-api/trading-requests): `executedQty` / `status` alanları.
  - [order-type edge cases (blog)](https://nikhilpadala-site.pages.dev/blog/order-type-edge-cases): IOC emri iptal edilmiş görünse bile kısmi dolum olmuş olabilir.
- **Karar:** Bot, emir durumundan bağımsız olarak her zaman `executedQty` değerini okuyor. Test: `test_partial_fill_*`.

### 10. Hazır kütüphaneleri kullanmama kararı
| Proje | İncelenen | Karar |
|---|---|---|
| [binance-futures-connector-python](https://github.com/binance/binance-futures-connector-python) | README: "This repository is deprecated" | Kullanılmadı. |
| [binance-connector-python](https://github.com/binance/binance-connector-python) (modüler resmî SDK) | Bakımda | Gerekmedi. Kullanılan uç nokta sayısı az; tek bağımlılık `requests`. Bağımlılık ve tedarik zinciri riski düşük tutuldu. |
| [python-binance](https://github.com/sammchardy/python-binance) | README'de `futures_create_algo_order` var | Topluluk projesi. Kullanılmadı. |
| [freqtrade](https://github.com/freqtrade/freqtrade) | GPL-3; One-way ve single-asset modu zorunlu tutuyor | Lisans ve büyüklük nedeniyle yeniden kullanılmadı. One-way ve single-asset modunu zorunlu kılma fikri alındı. |
| [nautilus_trader](https://github.com/nautechsystems/nautilus_trader) | LGPL-3; issue'ları faydalı | Yalnızca hata örneği kaynağı olarak kullanıldı. |
| [hummingbot](https://github.com/hummingbot/hummingbot) | Yalnızca özet düzeyinde bakıldı | Kullanılmadı. |

Lisans ve açık issue sayılarının bir kısmı yalnızca özet düzeyinde görüldü; ayrıntısı **doğrulanmadı**.

### 11. Sosyal medyadaki getiri iddiaları *(hipotez, doğrulanmadı)*
- [Dev.to Donchian BNBUSDT %162,9](https://dev.to/howiprompt/how-our-ai-agents-evolved-donchianbreak-on-bnbusdt-to-163-backtested-1-evolutions-511g): kendi backtest'leri, canlı değil, işlem kaydı yok.
- [AdaptiveTrend preprint, Sharpe 2,41](https://arxiv.org/pdf/2602.11708): tek yazarlı, hakemsiz.
- [Gbadebo, TSMOM yıllık %31,96](https://www.journals.vu.lt/BATP/lt/article/download/44540/42590/138419): maliyet işlenişi görülmedi.
- TradingView Donchian betikleri: sonuç tablosu yok.

Bunların hiçbiri veri ve işlem kaydı paylaşmadığı için **doğrulanmamış hipotez**. Bunlardan türeyen test edilebilir fikirler (EMA trend filtresi, daha yüksek zaman dilimi) aşağıda aynı koşullarda ölçüldü.

## Test edilen fikirler (aynı veri, maliyet, risk ve walk-forward protokolü)
- **Protokol `tfbot/variants.py` içinde, çalıştırmadan önce yazıldı.**
  - Yalnızca 2020-01 → 2025-06 kullanıldı. v1'in nihai test dönemi daha önce bir kez kullanıldığı için yeni fikirleri doğrulayamaz.
  - Her fikir aynı 6 noktalı ızgarayla, aynı anchored walk-forward seçimiyle test edildi. Sabitler ayarlanmadı.
- **Aday olma kuralı:** walk-forward OOS'ta PF ≥ temel+0,10, net getiri > temel, en az 50 işlem ve 2x maliyette net > 0.
- **Sonuç dosyası:** `artifacts/variants_wf.json`. Komut: `python -m tfbot variants`.
- **Temel stratejinin ayrıntılı sonuçlarının yeni kodla aynı kaldığı doğrulandı (regresyon kontrolü).**

Walk-forward OOS, 2023-01 → 2025-06:

| Fikir | Kaynak | İşlem | Net getiri | PF | Maks. düşüş | 2x maliyet net | Aday mı? |
|---|---|---|---|---|---|---|---|
| Temel (Donchian 1h) | v1 | 196 | +%36,6 | 1,296 | %28,5 | +%9,5 | – |
| **EMA-400h trend filtresi** | TradingView betikleri (EMA200 filtresi), TSMOM literatürü | 180 | **+%51,7** | **1,414** | %25,6 | +%23,1 | **Evet** |
| Yalnız long | BTC'nin pozitif eğilimi | 156 | +%31,7 | 1,403 | %24,4 | +%12,2 | Hayır (net getiri düşük) |
| Funding filtresi (>%0,05/8s ise girme) | Funding maliyeti bulgusu | 195 | +%37,9 | 1,305 | %27,8 | +%10,5 | Hayır (etkisi çok küçük) |
| 4 saatlik mum | Gün içi kenarın maliyetle eridiği bulgusu | 205 | +%40,4 | 1,380 | **%15,5** | +%23,2 | Hayır (PF 1,38 < 1,396; kıl payı) |
| Referans: al-tut (1x long) | – | 1 | **+%469,6** | – | %32,4 | – | – |

Ölçülen katkılar (WF OOS, temel stratejiye göre):
- **EMA trend filtresi:** PF +0,118, net getiri +15,0 puan, düşüş −2,9 puan.
- **4 saatlik mum:** düşüşü neredeyse yarıya indirdi; aday kuralını kıl payı geçemedi.
- **Al-tut:** bu dönemde çok daha fazla kazandırdı. Strateji işlem başına %1 risk aldığı için doğrudan karşılaştırılamaz ama mutlak getiride al-tutun gerisinde kaldı.

### Adaya ne oldu
- **v2 adayı donduruldu:** `artifacts/candidate_v2.json`, 2026-12-02 19:53 UTC.
  - Parametreler N=96, k=2, EMA 400; 2020-01 → 2026-11 verisinde seçildi.
  - Kod özeti kaydedildi.
- **Canlıya açık değil.** Tarihî test dönemi kalmadığı için aday ancak dondurma sonrası, hiç görülmemiş veriyle doğrulanabilir:
  1. 2026-12-01'den itibaren en az 6 aylık veri birikmeli (2027-06-01 ve sonrası).
  2. `python -m tfbot forward-eval` tek seferlik çalıştırılmalı.
  3. Nihai ölçütlerin tamamı sağlanmalı: en az 30 işlem, PF ≥ 1,10, net > 0, beklenti > 0, düşüş ≤ %30, 2x maliyette net > 0.
- **Bu arada:** `TFB_STRATEGY=v2` ile paper modunda çalıştırılabilir.
- **v1** (filtresiz) canlı kapısı kapalı kalmaya devam ediyor. Nihai test başarısız; ayrıca backtest koduna strateji parametresi eklendiği için kod özeti de değişti. Sonuçların aynı kaldığı regresyon kontrolüyle doğrulandı.

## Sosyal medya ve haber sinyali: eklenmedi
Karar: Bu sürüme sosyal medya veya haber sinyali eklenmedi. Gerekçeler:
- **Veri yok:** X/Reddit API erişimi yok. Yayın zamanı ile sisteme ulaşma zamanını ayrı ayrı içeren, geriye dönük ve damgalı bir veri seti de yok. Bu olmadan ileriye bakma hatasız bir backtest yapılamaz.
- **Kanıt yok:** Bu araştırmada, maliyet sonrası katkıyı veri ve kayıtla gösteren bir kaynak bulunamadı.

İleride denenecekse koşullar:
1. Önce ayrı bir paper deneyi yapılmalı.
2. Her kayıtta `published_at` ve `received_at` alanları ayrı tutulmalı.
3. Sinyal yalnızca mevcut girişleri filtreleyebilmeli; tek bir gönderi veya model yorumu tek başına emir üretememeli.

## Sınırlamalar ve doğrulanamayanlar
- **Testnet entegrasyonu doğrulanmadı.** Testnet API anahtarı yok. Binance HMAC imzası gizli anahtarın bu ortamda bulunmasını gerektiriyor; proxy ile anahtar enjeksiyonu bu imzayı üretemez. İmzalı istekler testnet'te yalnızca kimlik doğrulama katmanına kadar ulaştı (-2015). `testnet-drill` dahil gerçek emir akışı sizin makinenizde, testnet anahtarlarıyla çalıştırılmalı.
- **VIP0 komisyonu doğrulanmadı.** Ücret sayfası okunamadı; %0,05 taker varsayıldı. Bot canlıda `commissionRate` ile kontrol ediyor ve varsayımdan yüksekse canlıyı reddediyor.
- **Çoklu deneme etkisi:** v1 için 6, fikirler için 4 × 6 deneme yapıldı. Adayın üstünlüğü kısmen şans olabilir (Deflated Sharpe uyarısı); ileri test bu yüzden zorunlu.
- **Canlıda EMA farkı:** v2 canlıda EMA'yı son 1.500 mumdan hesaplıyor, backtest ise 2020'den itibaren. Başlangıç değerinin kalan etkisi (1-2/401)^1500 ≈ %0,06; küçük ama sıfır değil.
