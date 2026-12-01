// node --test test/  — fetch.mjs'yi sahte bir EczaneAPI sunucusuna karşı çalıştırır.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {execFile} from 'node:child_process';
import {mkdtemp, readFile, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {payload, day, pharmaciesFor} from './fixture.mjs';
import {transform, phone, trDay} from '../scripts/fetch.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const today = trDay();

function server(handler) {
  return new Promise(res => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => res(s));
  });
}
function run(env) {
  return new Promise(res => {
    execFile(process.execPath, [join(root, 'scripts/fetch.mjs')], {env: {PATH: process.env.PATH, ...env}},
      (err, stdout, stderr) => res({code: err ? err.code : 0, stdout, stderr}));
  });
}

test('phone numbers are normalised to 0XXXXXXXXXX', () => {
  assert.equal(phone('0212 000 12 34'), '02120001234');
  assert.equal(phone('(0212) 000 11 22'), '02120001122');
  assert.equal(phone('+90 532 000 11 22'), '05320001122');
  assert.equal(phone('2120001122'), '02120001122');
  assert.equal(phone('yok'), '');
  assert.equal(phone(null), '');
});

test('transform keeps good rows, drops broken ones, other cities and duplicates', () => {
  const {days, skipped, noPoint, foreign} = transform(payload(today), 'istanbul');
  const y = days[day(today, -1)];
  assert.ok(y && days[today] && days[day(today, 1)], 'three days');
  assert.equal(skipped, 1, 'one row without a name');
  assert.equal(noPoint, 1, 'one row with 0,0');
  assert.equal(foreign, 1, 'Çankaya row filed under İstanbul is dropped');
  assert.ok(!y.some(r => r.d === 'Çankaya'));
  assert.equal(y.find(r => r.id === 'old-name').d, 'Eyüpsultan', 'Eyüp mapped to Eyüpsultan');
  assert.ok(!y.some(r => r.n === 'Başka İl Eczanesi'), 'other city left out');
  assert.equal(new Set(y.map(r => r.id)).size, y.length, 'no duplicate ids');
  const noAddr = y.find(r => r.id === 'no-addr');
  assert.equal(noAddr.a, '');
  assert.equal(noAddr.t, '02120001122');
  assert.equal(noAddr.y, 41.0375, 'string coordinates parsed');
  assert.equal(y.find(r => r.id === 'no-phone').t, '');
  assert.equal(y.find(r => r.id === 'bad-point').y, null);
});

test('transform rejects a failed answer', () => {
  assert.throws(() => transform({success: false}, 'istanbul'));
  assert.throws(() => transform(null, 'istanbul'));
});

test('end to end: one request a day, FORCE asks again, failures keep the old file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nobetci-'));
  let calls = 0, mode = 'ok', lastKey = '';
  const s = await server((req, res) => {
    calls++;
    lastKey = req.headers['x-api-key'];
    const url = new URL(req.url, 'http://x');
    assert.equal(url.pathname, '/api/v1/pharmacies/on-duty');
    assert.equal(url.searchParams.get('city'), 'istanbul');
    if (mode === '429') { res.writeHead(429); return res.end('{"success":false}'); }
    if (mode === '401') { res.writeHead(401); return res.end('{}'); }
    res.writeHead(200, {'content-type': 'application/json'});
    res.end(JSON.stringify(payload(today)));
  });
  const env = {GEOCODE: '0', ECZANEAPI_KEY: 'test-key', ECZANEAPI_BASE: `http://127.0.0.1:${s.address().port}/api/v1`, DATA_DIR: dir};

  let r = await run(env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(calls, 1);
  assert.equal(lastKey, 'test-key');
  const out = JSON.parse(await readFile(join(dir, 'istanbul.json'), 'utf8'));
  assert.equal(out.fetchedDay, today);
  assert.equal(out.name, 'İstanbul');
  assert.deepEqual(Object.keys(out.days), [day(today, -1), today, day(today, 1)]);
  const idx = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'));
  assert.deepEqual(idx.cities, [{slug: 'istanbul', name: 'İstanbul'}]);
  const idxBefore = await readFile(join(dir, 'index.json'), 'utf8');

  r = await run(env);
  assert.equal(r.code, 0);
  assert.equal(calls, 1, 'second run the same day does not call the API');
  assert.match(r.stdout, /liste güncel|akşam kontrolü/);
  assert.equal(await readFile(join(dir, 'index.json'), 'utf8'), idxBefore, 'skipped run leaves index.json alone (no commit)');

  r = await run({...env, FORCE: '1'});
  assert.equal(calls, 2, 'FORCE asks again');

  const before = await readFile(join(dir, 'istanbul.json'), 'utf8');
  mode = '429';
  r = await run({...env, FORCE: '1'});
  assert.equal(r.code, 1, 'quota error fails the job');
  assert.equal(calls, 3, '429 is not retried');
  assert.equal(await readFile(join(dir, 'istanbul.json'), 'utf8'), before, 'old list kept');

  mode = '401';
  r = await run({...env, FORCE: '1'});
  assert.equal(r.code, 1);
  assert.match(r.stderr, /Anahtar reddedildi/);

  r = await run({DATA_DIR: dir});
  assert.equal(r.code, 1);
  assert.match(r.stderr, /ECZANEAPI_KEY tanımlı değil/);
  s.close();
});

test('old days are pruned, a still-running list survives a partial answer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nobetci-'));
  const old = {city: 'istanbul', name: 'İstanbul', fetchedDay: day(today, -1), days: {
    [day(today, -3)]: [{id: 'a', n: 'Çok Eski', a: '', d: 'Fatih', t: '', y: null, x: null}],
    [day(today, -1)]: [{id: 'b', n: 'Dünkü Liste', a: '', d: 'Fatih', t: '', y: 41, x: 29}],
  }};
  await writeFile(join(dir, 'istanbul.json'), JSON.stringify(old));
  const only = payload(today);
  only.data = only.data.slice(1); // API answers only today and tomorrow
  const s = await server((req, res) => { res.writeHead(200); res.end(JSON.stringify(only)); });
  const r = await run({GEOCODE: '0', ECZANEAPI_KEY: 'k', ECZANEAPI_BASE: `http://127.0.0.1:${s.address().port}/api/v1`, DATA_DIR: dir});
  s.close();
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(await readFile(join(dir, 'istanbul.json'), 'utf8'));
  assert.ok(!out.days[day(today, -3)], 'three days ago dropped');
  assert.equal(out.days[day(today, -1)][0].n, 'Dünkü Liste', 'yesterday kept from the old file');
  assert.ok(out.days[today].length > 10);
});

test('fetch schedule: new day after midnight, one evening check, otherwise skip', async () => {
  const {fetchReason} = await import('../scripts/fetch.mjs');
  const at = s => new Date(s);                       // times in +03:00
  const prev = (fetchedAt, day) => ({fetchedAt: at(fetchedAt).toISOString(), fetchedDay: day, days: {[day]: [{}]}});
  const p0035 = prev('2026-11-25T00:35:00+03:00', '2026-11-25');
  assert.equal(fetchReason(null, at('2026-11-25T00:17:00+03:00')), 'yeni gün');
  assert.equal(fetchReason(prev('2026-11-24T17:20:00+03:00', '2026-11-24'), at('2026-11-25T00:17:00+03:00')), 'yeni gün');
  assert.equal(fetchReason(p0035, at('2026-11-25T09:17:00+03:00')), null, 'daytime: no call');
  assert.equal(fetchReason(p0035, at('2026-11-25T16:17:00+03:00')), null);
  assert.equal(fetchReason(p0035, at('2026-11-25T17:17:00+03:00')), 'akşam kontrolü');
  assert.equal(fetchReason(prev('2026-11-25T17:17:00+03:00', '2026-11-25'), at('2026-11-25T18:17:00+03:00')), null, 'evening check only once');
  assert.equal(fetchReason(p0035, at('2026-11-25T20:17:00+03:00')), 'akşam kontrolü', 'missed 17/18 runs are made up later');
  assert.equal(fetchReason(p0035, at('2026-11-25T10:00:00+03:00'), true), 'elle istendi');
  // 00:17 run on the 26th, previous evening fetch on the 25th
  assert.equal(fetchReason(prev('2026-11-25T17:17:00+03:00', '2026-11-25'), at('2026-11-26T00:17:00+03:00')), 'yeni gün');
});

test('geocoding: street first, then neighbourhood, district must match, cache reused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nobetci-geo-'));
  const seen = [];
  const s = await server((req, res) => {
    const q = new URL(req.url, 'http://x').searchParams.get('q');
    seen.push(q);
    let body = [];
    if (q.startsWith('Ömerpaşa Sokak, Erenköy')) body = [{lat: '40.9712', lon: '29.0790', display_name: 'Ömerpaşa Sokak, Erenköy, Kadıköy, İstanbul'}];
    if (q.startsWith('Halk Sokak')) body = [{lat: '41.0', lon: '29.0', display_name: 'Halk Sokak, Üsküdar, İstanbul'}]; // wrong district
    if (q.startsWith('Sahrayıcedit Mahallesi')) body = [{lat: '40.9800', lon: '29.0880', display_name: 'Sahrayıcedit, Kadıköy, İstanbul'}];
    res.writeHead(200, {'content-type': 'application/json'}); res.end(JSON.stringify(body));
  });
  process.env.NOMINATIM_BASE = `http://127.0.0.1:${s.address().port}`;
  process.env.GEOCODE_DELAY_MS = '0';
  const {fillMissing} = await import(`../scripts/geocode.mjs?t=${Date.now()}`);
  const out = {city: 'istanbul', name: 'İstanbul', days: {
    '2026-11-29': [
      {id: '1', n: 'Melis Hanli Eczanesi', a: 'ERENKÖY MAH. ÖMERPAŞA SOK. NO:54/A', d: 'Kadıköy', t: '', y: null, x: null},
      {id: '2', n: 'Halk Eczanesi', a: 'SAHRAYICEDİT MAHALLESİ HALK SOKAK NO:8A-8B', d: 'Kadıköy', t: '', y: null, x: null},
      {id: '3', n: 'Hiç Eczanesi', a: 'BİLİNMEZ MAH. YOK SOK. NO:1', d: 'Kadıköy', t: '', y: null, x: null},
      {id: '4', n: 'Tam Eczanesi', a: 'Bir Sok. No:1', d: 'Fatih', t: '', y: 41.01, x: 28.95},
    ],
    '2026-11-30': [{id: '9', n: 'Tam Eczanesi', a: 'Bir Sok. No:1', d: 'Fatih', t: '', y: null, x: null}],
  }};
  const cacheFile = join(dir, 'geocache.json');
  const n = await fillMissing(out, cacheFile, new Date('2026-11-30T00:00:00Z'), () => {});
  const [melis, halk, hic] = out.days['2026-11-29'];
  assert.deepEqual([melis.y, melis.x, melis.q], [40.9712, 29.079, 1], 'street hit');
  assert.deepEqual([halk.y, halk.q], [40.98, 2], 'wrong-district street rejected, neighbourhood centre used');
  assert.equal(hic.y, null, 'not found stays empty');
  const tam30 = out.days['2026-11-30'][0];
  assert.deepEqual([tam30.y, tam30.q], [41.01, undefined], "provider's own point from another day, exact");
  assert.equal(n, 3);
  const calls = seen.length;
  // second run: everything answered from cache, the miss is not retried before 14 days
  const again = JSON.parse(JSON.stringify(out));
  for (const r of Object.values(again.days).flat()) if (r.id !== '4') { r.y = r.x = null; delete r.q; }
  await fillMissing(again, cacheFile, new Date('2026-12-01T00:00:00Z'), () => {});
  assert.equal(seen.length, calls, 'no new lookups');
  assert.equal(again.days['2026-11-29'][0].y, 40.9712);
  s.close();
});

test('a day that repeats the previous night is rejected and the earlier good copy kept', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'nobetci-dup-'));
  const good = pharmaciesFor(today, 99);                     // an earlier, correct list for "today"
  const old = {city: 'istanbul', name: 'İstanbul', fetchedDay: day(today, -1), fetchedAt: new Date(Date.now() - 864e5).toISOString(),
    days: {[today]: transform({success: true, data: [{date: today, pharmacies: good.map(p => ({...p, duty: {date: today}}))}]}, 'istanbul').days[today]}};
  await writeFile(join(dir, 'istanbul.json'), JSON.stringify(old));
  const bad = payload(today);
  bad.data[1].pharmacies = bad.data[0].pharmacies.map(p => ({...p, duty: {date: today}})); // today = copy of yesterday
  const s = await server((req, res) => { res.writeHead(200); res.end(JSON.stringify(bad)); });
  const env = {GEOCODE: '0', ECZANEAPI_KEY: 'k', ECZANEAPI_BASE: `http://127.0.0.1:${s.address().port}/api/v1`, DATA_DIR: dir};
  let r = await run(env);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /kopyası, alınmadı/);
  let out = JSON.parse(await readFile(join(dir, 'istanbul.json'), 'utf8'));
  assert.deepEqual(out.days[today].map(x => x.id), old.days[today].map(x => x.id), 'earlier good list kept');
  assert.ok(!out.retry, 'no retry needed when a good copy exists');
  // no earlier copy: the day stays empty and is asked for again later
  const dir2 = await mkdtemp(join(tmpdir(), 'nobetci-dup2-'));
  r = await run({...env, DATA_DIR: dir2});
  out = JSON.parse(await readFile(join(dir2, 'istanbul.json'), 'utf8'));
  assert.ok(!out.days[today], 'copied day not stored');
  assert.deepEqual(out.retry, [today]);
  s.close();
  const {fetchReason} = await import('../scripts/fetch.mjs');
  assert.equal(fetchReason(out, new Date(Date.parse(out.fetchedAt) + 60e3)), null, 'not again within 2h');
});
