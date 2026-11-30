// Konumu olmayan eczanelerin yerini adresinden bulur (OpenStreetMap Nominatim).
// Önce sokak, olmazsa mahalle merkezi aranır; sonuç her zaman ilçe adıyla doğrulanır.
// Bulunanlar data/geocache.json'da saklanır, aynı eczane bir daha sorgulanmaz.
//
// Nominatim kullanım kuralları: saniyede en fazla 1 istek, kendini tanıtan User-Agent, toplu iş yok.
// Burada günde birkaç düzine istek oluyor, çoğu da önbellekten geliyor.

import {readFile, writeFile, rename} from 'node:fs/promises';

const BASE = (process.env.NOMINATIM_BASE || 'https://nominatim.openstreetmap.org').replace(/\/$/, '');
const DELAY = Number(process.env.GEOCODE_DELAY_MS ?? 1100);
const MAX_LOOKUPS = Number(process.env.GEOCODE_MAX ?? 80);
const RETRY_DAYS = 14;
const UA = 'nobetci-eczane/1.0 (+https://github.com/cherryyux/nobetci)';
// İstanbul + çevresi; sonuç bunun dışındaysa reddedilir.
const BOUNDS = {istanbul: [40.8, 41.6, 27.9, 29.95]};

const lower = s => String(s || '').toLocaleLowerCase('tr-TR');
const plain = s => lower(s).replace(/ç/g, 'c').replace(/ğ/g, 'g').replace(/ı/g, 'i').replace(/ö/g, 'o')
  .replace(/ş/g, 's').replace(/ü/g, 'u').normalize('NFD').replace(/[̀-ͯ]/g, '');
const titleTr = s => lower(s).replace(/(^|[\s(.-])(\p{L})/gu, (m, a, b) => a + b.toLocaleUpperCase('tr-TR'));

export const cacheKey = r => `${plain(r.n).replace(/[^a-z0-9]/g, '')}|${plain(r.a).replace(/[^a-z0-9]/g, '')}`;

/** "ERENKÖY MAH. ÖMERPAŞA SOK. NO:54/A" → {mahalle: 'Erenköy', street: 'Ömerpaşa Sokak'} */
// JS's \b only knows ASCII letters, so Turkish words need Unicode-aware edges.
const word = alts => new RegExp(`(?<![\\p{L}\\p{N}])(?:${alts})(?![\\p{L}\\p{N}])\\.?`, 'giu');
const RULES = [
  [word('MAHALLESİ|MAHALLESI|MAH|MH'), ' Mahallesi '],
  [word('CADDESİ|CADDESI|CAD|CD'), ' Caddesi '],
  [word('SOKAĞI|SOKAGI|SOKAK|SOK|SK'), ' Sokak '],
  [word('BULVARI|BULV|BLVR|BLV'), ' Bulvarı '],
];
export function parseAddress(addr) {
  let s = ` ${String(addr || '').replace(/\s+/g, ' ')} `;
  s = s.replace(/(?<![\p{L}])NO\s*[:.]?\s*\d.*$/iu, ' ');   // kapı numarası ve sonrası
  for (const [re, to] of RULES) s = s.replace(re, to);
  s = s.replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  const m = s.match(/^(.*?)\s*Mahallesi\s*(.*)$/u);
  const mahalle = m ? titleTr(m[1].trim()) : '';
  const rest = (m ? m[2] : s).trim();
  const st = rest.match(/^(.*?(?:Caddesi|Sokak|Bulvarı|Yolu|YOLU|Yokuşu|YOKUŞU))(?![\p{L}])/u);
  const street = st ? titleTr(st[1].trim()) : '';
  return {mahalle, street};
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function search(q, city) {
  const b = BOUNDS[city];
  const params = new URLSearchParams({q, format: 'jsonv2', limit: '3', countrycodes: 'tr', 'accept-language': 'tr', addressdetails: '0'});
  if (b) { params.set('viewbox', `${b[2]},${b[1]},${b[3]},${b[0]}`); params.set('bounded', '1'); }
  const res = await fetch(`${BASE}/search?${params}`, {headers: {'User-Agent': UA, Accept: 'application/json'}, signal: AbortSignal.timeout(20000)});
  if (res.status === 429 || res.status === 403) throw Object.assign(new Error(`Nominatim ${res.status}`), {stop: true});
  if (!res.ok) throw new Error(`Nominatim HTTP ${res.status}`);
  return res.json();
}

function pick(results, district, city) {
  const b = BOUNDS[city];
  for (const r of results || []) {
    const y = Number(r.lat), x = Number(r.lon);
    if (!Number.isFinite(y) || !Number.isFinite(x)) continue;
    if (b && (y < b[0] || y > b[1] || x < b[2] || x > b[3])) continue;
    // Aynı adlı mahalle/sokak başka ilçede de olabilir: ilçe adı sonucun içinde geçmeli.
    if (district && !plain(r.display_name).includes(plain(district))) continue;
    return {y: +y.toFixed(6), x: +x.toFixed(6)};
  }
  return null;
}

/** Returns {y, x, q} (q 1 = street, 2 = neighbourhood centre) or null. */
export async function geocodeRow(r, city, cityName) {
  const {mahalle, street} = parseAddress(r.a);
  const tail = [r.d, cityName].filter(Boolean).join(', ');
  const tries = [];
  if (street && mahalle) tries.push([`${street}, ${mahalle} Mahallesi, ${tail}`, 1]);
  if (street) tries.push([`${street}, ${tail}`, 1]);
  if (mahalle) tries.push([`${mahalle} Mahallesi, ${tail}`, 2]);
  let first = true;
  for (const [q, level] of tries) {
    if (!first) await sleep(DELAY);
    first = false;
    const hit = pick(await search(q, city), r.d, city);
    if (hit) return {...hit, q: level};
  }
  return null;
}

/**
 * Fills y/x for rows without a point. Uses, in order: the provider's own point for the same pharmacy
 * on another day, the cache, then Nominatim. Mutates `out.days`; returns how many rows got a point.
 */
export async function fillMissing(out, cacheFile, now = new Date(), log = console.log) {
  if (/^(0|false|no)$/i.test(process.env.GEOCODE || '')) return 0;
  let cache = {};
  try { cache = JSON.parse(await readFile(cacheFile, 'utf8')); } catch {}
  const rows = Object.values(out.days || {}).flat();
  // Provider points for the same pharmacy on other days are exact.
  for (const r of rows) if (r.y != null && !r.q) cache[cacheKey(r)] = {y: r.y, x: r.x, q: 0, t: cache[cacheKey(r)]?.t || now.toISOString().slice(0, 10)};
  const today = now.toISOString().slice(0, 10);
  const stale = t => !t || (Date.parse(today) - Date.parse(t)) / 864e5 >= RETRY_DAYS;
  let filled = 0, lookups = 0, stopped = false;
  const done = new Map();
  for (const r of rows) {
    if (r.y != null) continue;
    const key = cacheKey(r);
    let hit = done.get(key) ?? cache[key];
    if ((!hit || (hit.miss && stale(hit.t))) && !stopped && lookups < MAX_LOOKUPS && r.a) {
      if (lookups) await sleep(DELAY);
      lookups++;
      try {
        const g = await geocodeRow(r, out.city, out.name);
        hit = g ? {...g, t: today} : {miss: true, t: today};
        cache[key] = hit;
        log(`  ${g ? '⌖' : '·'} ${r.n} (${r.d}): ${g ? (g.q === 1 ? 'sokak' : 'mahalle merkezi') : 'bulunamadı'}`);
      } catch (e) {
        log(`  ! konum araması durdu: ${e.message}`);
        if (e.stop) stopped = true;
        continue;
      }
    }
    done.set(key, hit);
    if (hit && !hit.miss) {
      r.y = hit.y; r.x = hit.x;
      if (hit.q) r.q = hit.q;
      filled++;
    }
  }
  const tmp = cacheFile + '.tmp';
  await writeFile(tmp, JSON.stringify(Object.fromEntries(Object.entries(cache).sort())));
  await rename(tmp, cacheFile);
  if (lookups || filled) log(`  konum: ${filled} eczaneye konum eklendi, ${lookups} yeni arama`);
  return filled;
}
