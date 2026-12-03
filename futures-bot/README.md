# tfbot: Binance USDⓈ-M Futures trend botu

Tek sembol (BTCUSDT) ve tek zaman dilimi (1h) için Donchian kanal kırılımına dayalı bir trend takip botu. Dört modu var: `backtest`, `paper` (varsayılan), `testnet` ve `live`. Her modda aynı strateji ve aynı risk kodu çalışır.

Kâr garantisi yoktur. Araştırma sonuçları ve canlı kapının neden kapalı olduğu için **RAPOR.md** dosyasına bakın.

## Kurulum (Windows PowerShell)
Python 3.11 veya üstü gerekir.
```powershell
cd futures-bot
py -3.11 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-dev.txt
Copy-Item .env.example .env
notepad .env        # risk sınırlarını ve anahtarları SİZ doldurun
.\.venv\Scripts\python.exe -m pytest -q
```

## Modlar
```powershell
# 1) Backtest: veriyi indirir, gerekirse dondurur ve nihai testi çalıştırır, raporu ve canlı kapının durumunu yazar
.\.venv\Scripts\python.exe -m tfbot backtest

# 2) Paper: canlı piyasa verisi + sanal hesap. Anahtar gerekmez, gerçek emir gitmez.
.\.venv\Scripts\python.exe -m tfbot run --mode paper

# 3) Testnet: önce açılış kontrolü, sonra çalıştırma
.\.venv\Scripts\python.exe -m tfbot check --mode testnet
.\.venv\Scripts\python.exe -m tfbot run --mode testnet
#    Koruyucu emir hatası tatbikatı (yalnız testnet'te). Asgari tutarlı bir pozisyon açar,
#    stop emrini bilerek hatalı gönderir, botun pozisyonu kapatıp girişleri durdurduğunu doğrular:
.\.venv\Scripts\python.exe -m tfbot testnet-drill --mode testnet

# 4) Live
.\.venv\Scripts\python.exe -m tfbot check --mode live     # emir göndermez, ayar değiştirmez
.\.venv\Scripts\python.exe -m tfbot run --mode live
```
`--once` tek bir döngü çalıştırır ve çıkar.

### Strateji sürümleri
- `TFB_STRATEGY=v1` (varsayılan): dondurulmuş Donchian stratejisi. Canlı kapısı kapalı (bkz. RAPOR.md).
- `TFB_STRATEGY=v2`: EMA-400h trend filtreli aday. Canlıya açılması için 2026-12-01 sonrası en az 6 aylık veriyle tek seferlik ileri test gerekir (bkz. RESEARCH.md). O zamana kadar paper modunda çalıştırın.
- `TFB_LONG_ONLY=true`: yalnızca alım (long) yapar, açığa satış açmaz. `MAX_LEVERAGE=1` ile birlikte spota benzer çalışır.
  - Sahip, kanıt olmadan canlı çalıştırmayı bilerek seçerse: `.env` içine `TFB_ACCEPT_UNVERIFIED=true` yazar. Yalnızca `MAX_RISK_PER_TRADE_PCT` en fazla 1 ise çalışır; bot her açılışta uyarı yazar. Satırı silmek kapıyı yeniden kapatır.
```powershell
.\.venv\Scripts\python.exe -m tfbot variants       # fikirlerin walk-forward karşılaştırması
.\.venv\Scripts\python.exe -m tfbot forward-eval   # v2 ileri testi (2027-06-01'den önce reddedilir)
```

Live modun başlaması için hepsinin aynı anda sağlanması gerekir:
1. `.env` içinde `LIVE_TRADING_ENABLED=true`.
2. Komutta açıkça `--mode live` (`TFB_MODE=live` ortam değişkeni tek başına yetmez).
3. Beş risk sınırının da dolu ve geçerli olması.
4. `BINANCE_LIVE_API_KEY` ve `BINANCE_LIVE_API_SECRET` tanımlı olması.
5. Araştırma kapısının açık olması: dondurulmuş nihai test geçmiş olmalı, kod aynı kalmalı, sembol ve zaman dilimi aynı olmalı. **Şu an kapalı.**
6. Açılış kontrolünün geçmesi:
   - bağlantı kurulabilmeli,
   - hesap One-way modunda olmalı, Multi-Assets kapalı olmalı,
   - sembol filtreleri okunabilmeli,
   - hesabın taker komisyonu varsayımı aşmamalı,
   - botun kaydında olmayan açık emir veya pozisyon bulunmamalı.

İlk açılışta bot, başlamadan önce kapanmış mumda işlem yapmaz. İlk emir, ancak bot çalışırken kapanan bir mumda geçerli bir sinyal oluşursa gönderilir.

## Durdurma komutları (bot çalışırken ikinci bir pencereden)
```powershell
.\.venv\Scripts\python.exe -m tfbot halt-entries   --mode live   # yeni girişleri durdurur; stop emri yönetilmeye devam eder
.\.venv\Scripts\python.exe -m tfbot resume-entries --mode live
.\.venv\Scripts\python.exe -m tfbot close-all      --mode live   # giriş emirlerini iptal eder, pozisyonu reduceOnly ile kapatır, girişleri durdurur
.\.venv\Scripts\python.exe -m tfbot close-all      --mode live --now --yes   # bot çalışmıyorsa hemen uygular
.\.venv\Scripts\python.exe -m tfbot status         --mode live
```
Botu durdurmak için `Ctrl+C` kullanın. Borsadaki stop emri yerinde kalır.

## Güvenlik davranışı
- **Emir kimliği:** Her emre benzersiz `newClientOrderId` / `clientAlgoId` verilir. Biçim `tfb<mod>-<tür>-<oturum>-<sıra>`. Kimlik emirden önce diske yazılır.
- **Zaman aşımı:** Zaman aşımı veya belirsiz durumda emir önce kimlikle borsada sorgulanır. Binance kimliği yalnızca açık emirler arasında benzersiz tuttuğu için giriş emirleri **asla** otomatik yeniden gönderilmez: sinyal bırakılır, geç görünen bir dolum botun emri olarak sahiplenilip hemen stop konur. Yalnızca pozisyonu büyütemeyen emirler (reduceOnly kapanış, closePosition stop) aynı kimlikle bir kez yeniden gönderilir. Durum belirsizken yeni giriş yapılmaz.
- **Giriş ve kısmi dolum:** Giriş, LIMIT IOC emriyle yapılır (en fazla %0,1 sapma). Kısmi dolumda gerçekleşen miktar izlenir, kalan emir iptal edilir.
- **Koruyucu stop:** Stop, Algo Order API'si üzerinden borsaya gönderilir (`STOP_MARKET`, `closePosition`, `MARK_PRICE`) ve listede görünüp görünmediği kontrol edilir. Kurulamazsa sırasıyla:
  1. kritik uyarı verilir,
  2. yeni girişler durur,
  3. giriş emirleri iptal edilir,
  4. pozisyon reduceOnly MARKET emriyle kapatılır.
- **Yeniden başlatma:** Bekleyen emir, pozisyon ve stop kayıtları borsadakilerle uzlaştırılır. Kayıtta olmayan emir veya pozisyon varsa giriş yapılmaz ve sebebi gösterilir.
- **Giriş yapılmayan durumlar:**
  - Veri bayatsa (son kapanmış mum beklenen mum değilse) ya da sinyal 5 dakikadan eskiyse.
  - Borsaya ulaşılamıyorsa. 3 döngü üst üste başarısız olursa CRITICAL uyarı verilir.
- **Günlük kayıp:** UTC günü esas alınır. Şunların toplamıdır:
  - gerçekleşen kâr/zarar,
  - komisyon,
  - funding,
  - açık pozisyon zararındaki değişim.

  Limit aşılınca o gün yeni giriş yapılmaz ve giriş emirleri iptal edilir; stop emirleri yönetilmeye devam eder.
- **Kayıtlar:**
  - `state/<mod>_BTCUSDT_journal.jsonl`: sinyal gerekçesi, risk kararı, emir kimliği, dolumlar ve uyarılar.
  - `state/tfbot_<mod>.log`
  - Anahtarlar hiçbir dosyaya yazılmaz; loglarda maskelenir.

## Doğrulanan Binance bilgileri (resmî belgeler, 2026-12-02)
- REST adresleri: canlı `https://fapi.binance.com`, testnet `https://demo-fapi.binance.com`. Bazı katalog sayfaları testnet için `https://testnet.binancefuture.com` adresini veriyor; gerekirse `TFB_TESTNET_URL` ile değiştirin.
- 2025-12-09'dan beri koşullu emirler (`STOP_MARKET` vb.) `/fapi/v1/order` üzerinden gönderilemez (hata -4120). `POST /fapi/v1/algoOrder` kullanılır (`algoType=CONDITIONAL`, `triggerPrice`, `clientAlgoId`).
- `newClientOrderId` deseni: `^[\.A-Z\:/a-z0-9_-]{1,36}$`.
- HTTP 503 "Unknown error" ve -1007 yanıtlarında emir durumu belirsizdir; işlemin gerçekleşmiş olabileceği varsayılır.
- Sembol filtreleri her açılışta `exchangeInfo`'dan okunur: PRICE_FILTER, LOT_SIZE, MARKET_LOT_SIZE, MIN_NOTIONAL.
- Testnet'in BTCUSDT değerleri (tick 0,10; adım 0,0001; asgari nominal 50) ve oran limitleri (6000 ağırlık/dk, 1200 emir/dk) doğrudan testnet'ten okundu.

Okunamayan sayfaları ve doğrulanamayan noktaları RAPOR.md ile PR açıklaması listeler.

## Bilinen sınırlar
- Paper modunun sanal hesabı bellekte tutulur; yeniden başlatmada sıfırlanır.
- Testnet ve live kodu gerçek bir anahtarla bu ortamda denenemedi (aşağıya bakın).

## Spot botu (BTCUSDT, kaldıraçsız)
Kasa iki eşit parçaya bölünür: fiyat 200 günlük ortalamanın üstündeyken BTC tutan trend parçası ve 3 düşüş gününden sonra alıp ilk yükselişte satan parça. Karar her gün kapanışında (UTC) verilir. Bot yalnızca `SPOT_BUDGET_USDT` kadar USDT'yi ve kendi aldığı BTC'yi kullanır. Ay içinde bütçenin `SPOT_MONTHLY_MAX_LOSS_PCT` (varsayılan 10) kadarı kaybedilirse BTC'yi satar ve ay sonuna kadar bekler. Emir sonucu belirsiz kalırsa durur ve `spot-resume` bekler.
```powershell
.\.venv\Scripts\python.exe -m tfbot spot --mode paper          # gerçek fiyat, sanal bakiye
.\.venv\Scripts\python.exe -m tfbot spot --mode live           # LIVE_TRADING_ENABLED, TFB_ACCEPT_UNVERIFIED ve anahtarlar gerekir
.\.venv\Scripts\python.exe -m tfbot spot-resume --mode live
```
Canlıdan önce parayı futures cüzdanından spot cüzdanına aktarın. API anahtarında yalnızca Spot işlem izni olsun; çekim izni kapalı kalsın.
