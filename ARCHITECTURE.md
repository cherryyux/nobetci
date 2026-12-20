# Nöbetçi Eczane — kod haritası

İstanbul'da en yakın nöbetçi eczaneyi gösteren tek sayfalık web uygulaması. Bir sunucusu yok: listeyi GitHub Actions düzenli aralıklarla çekip repoya JSON dosyası olarak kaydediyor, site de bu dosyayı okuyor.

## Büyük resim

```
GitHub Actions (her saat :17 ve :47)
   └─ scripts/fetch.mjs ── EczaneAPI'den listeyi çeker (gerekiyorsa)
        └─ scripts/geocode.mjs ── konumu eksik eczaneleri adresten bulur (OpenStreetMap)
             └─ data/istanbul.json ── repoya commit'lenir, değiştiyse site yeniden yayınlanır
                                                       │
telefon: index.html ── data/*.json'u okur ── konumuna göre sıralar ── en yakını en üstte
```

API anahtarı (`ECZANEAPI_KEY`) GitHub secret'ında durur ve sadece Actions'ta kullanılır; tarayıcıya hiç gitmez. Kullanıcının konumu telefonda kalır.

## Dosya haritası

| Dosya / klasör | Ne iş yapar |
|---|---|
| `index.html` | Uygulamanın tamamı: görünüm (CSS) ve kod (JS) tek dosyada. |
| `sw.js` | Service worker: uygulamayı önbelleğe alır, internet zayıfken son listeyi gösterir. |
| `manifest.webmanifest`, `icons/` | "Ana ekrana ekle" ile uygulama gibi kurulum. |
| `data/index.json` | Hangi illerin verisi olduğunu listeler. |
| `data/istanbul.json` | Nöbet listesi: günlere göre eczaneler. Elle düzenlenmez, Actions yazar. |
| `data/geocache-istanbul.json` | Adresten bulunan konumların önbelleği; aynı adres her seferinde tekrar aranmasın diye. |
| `scripts/fetch.mjs` | API'yi çağırır, gelen veriyi sadeleştirip `data/` altına yazar. Node 20+, ek paket yok. |
| `scripts/geocode.mjs` | Konumu olmayan eczanelerin yerini OpenStreetMap Nominatim'den bulur. |
| `test/` | `fetch.mjs` için testler, sahte API verisiyle (`test/fixture.mjs`). Çalıştırmak için `npm test`. |
| `.github/workflows/update.yml` | Zamanlanmış iş: listeyi çeker, değiştiyse commit'ler ve GitHub Pages'e yayınlar. |

## Veri biçimi (`data/istanbul.json`)

Dosya küçük kalsın diye alan adları tek harf:

| Alan | Anlamı |
|---|---|
| `n` | Eczanenin adı |
| `a` | Adres |
| `d` | İlçe |
| `t`, `t2` | Telefon(lar) |
| `y`, `x` | Enlem, boylam (bilinmiyorsa `null`) |
| `q` | Konum adresten bulunduysa doğruluk seviyesi: `1` sokak, daha büyüğü mahalle merkezi. Uygulamada mesafe `~` ile gösterilir. |

`days` altında her tarih (`2026-12-20` gibi) o günün nöbet listesini tutar. `fetchedAt` ve `fetchedDay` son çekilme zamanı.

## `index.html` içinde ne nerede

Kod bölümlere ayrılmış; `// ---------- … ----------` başlıklarını arayarak bul.

| Bölüm / fonksiyon | Ne yapıyor |
|---|---|
| `state` | Uygulamanın o anki durumu: yüklenen liste, konum, seçili ilçe. |
| `time` → `dutyInfo` | Hangi günün listesinin geçerli olduğuna karar verir. Nöbet günü sabah 09:00'da değişir; pazar bütün gün nöbettir. |
| `formatting` → `km` | İki nokta arasındaki kuş uçuşu mesafe (haversine formülü). `walk` kaba yürüme süresi verir. |
| `mapsHref` | Google Maps yol tarifi linki; koordinat yerine ad + adresle açar ki eczanenin kendi kaydı bulunsun. |
| `data` → `loadData`, `pickRows` | JSON dosyalarını indirir ve bugünün satırlarını seçer. |
| `location` → `locate` | Telefondan konum ister. |
| `rendering` → `render`, `renderHero`, `renderDistrict` | Ekranı çizer: en yakın eczane büyük kartta, sonra yakındakiler, sonra ilçe listesi. Konumu bilinmeyen eczaneler yakın ilçelerdeyse ayrıca listelenir ki gözden kaçmasın. |
| `events` | Tıklamalar: konum iste, ilçe seç, paylaş/kopyala. |
| `start` | Açılışta veriyi yükler, konum izni daha önce reddedilmediyse konumu ister. |

Cihazda kaydedilen tek şey son seçilen ilçe (`localStorage`, anahtar `district`).

## Liste ne zaman çekiliyor (`scripts/fetch.mjs` → `fetchReason`)

İş saatte iki kez çalışır ama API'yi günde genelde iki kez çağırır:
- **Yeni gün:** gece yarısından sonraki ilk çalışmada yeni günün listesi.
- **Akşam kontrolü:** 17:00'den sonra bir kez daha, nöbet 19:00'da başlamadan son dakika değişiklikleri için.
- API bazen dünkü listeyi yeni tarihle tekrar gönderiyor. Bir günün listesi bir önceki günle yarıdan fazla aynıysa o gün alınmaz, dosyaya `retry` olarak not edilir ve bir saat sonra tekrar istenir.
- Dosyada dünden itibaren günler tutulur; yeni gelen veri eskisiyle birleştirilir, böylece eksik bir cevap hâlâ geçerli olan listeyi silmez.
- Elle çalıştırırsan (`FORCE`) her durumda çeker.

Veri değişmediyse commit de yayın da yapılmaz.

## Önbellek davranışı (`sw.js`)

- **Nöbet verisi (`/data/`):** önce internet, olmazsa son kaydedilen.
- **Sayfanın kendisi:** önce internet, böylece güncellemeler ilk açılışta gelir. 4 saniyede cevap gelmezse önbellekteki açılır.
- **İkon ve yazı tipleri:** önce önbellek, arkada güncellenir.
- Önbelleğin adı `nobetci-v7`. Dosya listesi değiştiğinde bu numarayı artırmak eski önbelleği temizler.

## Elle denemek

```
ECZANEAPI_KEY=... node scripts/fetch.mjs   # listeyi çek
npx serve .                                # siteyi localhost'ta aç
npm test                                   # testleri çalıştır
```
