# Araştırma ve Doğrulama Raporu (2026-12-02)

Bu rapor `artifacts/frozen.json` ve `artifacts/final_report.json` dosyalarından üretildi. Rakamlar geçmiş veriye ait simülasyon sonuçlarıdır; gelecekteki kârın garantisi değildir.

## Sonuç
**Önceden belirlenen ölçütler karşılanmadı → canlı başlatma engelli.**
Nihai testte strateji maliyet sonrası küçük bir artı verdi (+%4,67), ama profit factor 1,054 (eşik 1,10) ve maliyetler 2 katına çıkınca sonuç ekside (−%8,36). Kenar (edge) maliyetlere karşı fazla ince. `python -m tfbot run --mode live` bu yüzden reddedilir.

## Veri
- Kaynak: Binance resmî veri arşivi `data.binance.vision`, USDⓈ-M BTCUSDT perpetual, 1 saatlik mumlar ve funding oranları.
- Aralık: 2020-01-01 00:00 → 2026-11-30 23:59 UTC. 60.624 mum, eksik mum yok. 7.578 funding kaydı.
- Bölümler (kronolojik, örtüşmesiz):
  - Geliştirme: 2020-01-01 → 2022-12-31
  - Walk-forward: 2023-01-01 → 2025-06-30, 6 aylık 5 pencere. Her pencerede parametre, pencereden önceki tüm veride seçilir.
  - Nihai test: 2025-07-01 → 2026-11-30 (17 ay). Parametreler ve ölçütler 2026-12-02 19:40:12 UTC'de donduruldu. Nihai test 19:40:18 UTC'de bir kez çalıştı. Kod özeti (SHA-256) `b229d4f9ec0b…` olarak kayıtlı.

## Strateji (Donchian trend takibi, 2 parametre)
- ATR = Wilder ATR(14). HH_N / LL_N = önceki N mumun en yüksek ve en düşük değeri (o anki mum hariç).
- Long girişi: kapanış > HH_N. Short girişi: kapanış < LL_N. Çıkış: kapanış, N/2 mumluk karşı kanalı kırarsa.
- Stop: dolum fiyatı ∓ k·ATR. Borsada STOP_MARKET (closePosition, MARK_PRICE) olarak durur.
- Pozisyon büyüklüğü: `qty = floor_step( min( R·E / (k·ATR + 2·c·P), min(maxNotional, E·maxLev)/P ) )`.
  - E = min(ayrılan sermaye, kullanılabilir bakiye)
  - R = işlem başına risk oranı
  - c = maliyet oranı
  - P = fiyat
  - Borsa asgarisi bu riskle karşılanamıyorsa işlem atlanır.
- Aynı anda tek pozisyon açılır. Zarardaki pozisyona ekleme yapılmaz. Aynı mumda ters yöne dönülmez.
- Sinyal yalnızca kapanmış mumdan üretilir. Emir bir sonraki mumun açılışında gerçekleşir.
- Parametre ızgarası: N ∈ {24, 48, 96}, k ∈ {2, 3}.
- Seçim kuralı: getiri / maks. düşüş oranı en yüksek olan seçilir; en az 30 işlem şartı var.
- Seçilen değerler: **N = 96, k = 2,0**. Walk-forward'ın her penceresi de aynı değerleri seçti.

## Maliyet varsayımları (her dolumda)
| Kalem | Varsayım |
|---|---|
| Komisyon | %0,05 taker (Binance VIP0 USDⓈ-M; resmî ücret sayfası okunamadı, bot canlıda `commissionRate` ile kontrol eder) |
| Spread | 0,5 baz puan (yarım spread) |
| Kayma | 2 baz puan |
| Funding | Gerçek tarihsel oranlar. Pozisyonun açık olduğu her funding anında, uçlar dahil, hesaba katılır. |
| Stop/hedef aynı mumda | Önce stop gerçekleşmiş sayılır. Boşluklu açılışta açılış fiyatından dolar. |

Araştırmada pozisyon boyutu 10.000 USDT başlangıç, işlem başına %1 risk ve en fazla 3x kaldıraçla hesaplandı. Bunlar sizin canlı ayarlarınız değildir.

## Ölçülen performans
| Dönem | İşlem | Net getiri | İşlem başı beklenti | PF | Maks. düşüş | Kazanma oranı |
|---|---|---|---|---|---|---|
| Walk-forward (OOS, 5 pencere) | 196 | +%36,64 | +21,31 USDT (0,224 R) | 1,296 | %28,45 | %19,9 |
| **Nihai test** | **120** | **+%4,67** | **+3,89 USDT (0,069 R)** | **1,054** | **%26,64** | %20,0 |
| Referans: al-tut (1x long perp, nihai dönem) | 1 | −%49,63 | – | – | %55,75 | – |

Nihai testteki giderler: komisyon 863,59 USDT, funding 36,11 USDT.

Walk-forward pencereleri (net getiri / PF):

| Pencere | Net getiri | PF |
|---|---|---|
| 2023 1. yarı | +%48,6 | 3,36 |
| 2023 2. yarı | −%4,3 | 0,87 |
| 2024 1. yarı | +%7,0 | 1,28 |
| 2024 2. yarı | +%4,8 | 1,16 |
| 2025 1. yarı | −%14,3 | 0,56 |

Getiri istikrarsız; olumlu sonucun büyük kısmı tek bir pencereden geliyor.

### Maliyet duyarlılığı (nihai test)
| Maliyet çarpanı | 0x | 1x | 1,5x | 2x | 3x |
|---|---|---|---|---|---|
| Net getiri | +%23,5 | +%4,7 | −%2,6 | −%8,4 | −%18,4 |
| PF | 1,26 | 1,05 | 0,97 | 0,90 | 0,77 |

### Parametre duyarlılığı (nihai test; yalnızca raporlama içindir, seçim için kullanılmadı)

Net getiri (%):

| N \ k | 1,5 | 2,0 | 2,5 |
|---|---|---|---|
| 84 | −7,0 | +6,1 | +10,3 |
| 96 | +10,8 | +4,7 | +3,4 |
| 108 | +15,6 | +7,3 | +1,6 |

Komşu parametrelerin çoğu pozitif ama sonuçlar küçük ve dağınık.

## Önceden belirlenen ölçütler (nihai testten önce donduruldu)
| Ölçüt | Eşik | Değer | Sonuç |
|---|---|---|---|
| WF işlem sayısı | ≥ 50 | 196 | ✔ |
| WF profit factor | ≥ 1,10 | 1,296 | ✔ |
| WF net getiri | > 0 | +%36,64 | ✔ |
| Nihai işlem sayısı | ≥ 30 | 120 | ✔ |
| Nihai profit factor | ≥ 1,10 | 1,054 | ✘ |
| Nihai net getiri | > 0 | +%4,67 | ✔ |
| Nihai beklenti | > 0 | +3,89 | ✔ |
| Nihai maks. düşüş | ≤ %30 | %26,64 | ✔ |
| 2x maliyette nihai net | > 0 | −%8,36 | ✘ |

## Bilinen sınırlar
- Funding, bar açılış fiyatıyla yaklaşık olarak hesaplandı. Spread ve kayma sabit varsayıldı; olağanüstü oynaklıktaki kayma modellenmedi.
- Boşluklu açılışta stop, açılıştan dolar. Gerçekte zarar risk bütçesini aşabilir.
- Nihai test bir kez kullanıldı. Bu stratejiyi değiştirip aynı veride yeniden test etmek, sonucu iyimser gösterir. Yeni bir deney için yeni ve görülmemiş bir test dönemi gerekir.
