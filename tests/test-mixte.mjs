// Tests de l'onglet « Max + TER ».
//   node tests/test-mixte.mjs
// Construit de petits fichiers d'horaires à partir de l'extrait réel
// tests/echantillon-horaires-2026-12-11.txt, lance scripts/build-regional.mjs dessus,
// puis cherche Paris → Luçon le 11 décembre 2026 avec les vraies données Max de data/.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const Routing = require('../assets/routing.js');
const Mixte = require('../assets/mixte.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DAY = '2026-12-11';

let failures = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? '  ✔' : '  ✘'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!cond) failures++;
}
const hhmm = (m) => `${String(Math.floor((m % 1440) / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

const meta = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/meta.json'), 'utf8'));
if (!meta.days.includes(DAY)) {
  console.log(`Le ${DAY} n'est plus dans les données Max : test ignoré.`);
  process.exit(0);
}

// ---------- 1. Fichiers d'horaires d'exemple ----------
const MODES = { G: 'TGV INOUI', O: 'OUIGO', I: 'INTERCITES', R: 'Train TER' };
const src = fs.readFileSync(path.join(ROOT, 'tests/echantillon-horaires-2026-12-11.txt'), 'utf8').split('\n');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-test-'));
const stops = ['stop_id,stop_name,stop_desc,stop_lat,stop_lon,zone_id,stop_url,location_type,parent_station'];
const trips = ['route_id,service_id,trip_id,trip_headsign,direction_id,block_id,shape_id'];
const times = ['trip_id,arrival_time,departure_time,stop_id,stop_sequence,stop_headsign,pickup_type,drop_off_type,shape_dist_traveled'];
const points = new Set();
let section = '';
for (const line of src) {
  if (!line || line.startsWith('#')) continue;
  if (line.startsWith('[')) { section = line; continue; }
  if (section === '[gares]') {
    const [uic, name, lat, lon] = line.split(',');
    stops.push(`StopArea:OCE${uic},${name},,${lat},${lon},,,1,`);
  } else {
    const [id, num, rest] = line.split(',');
    trips.push(`L1,S1,${id},${num},0,,`);
    rest.split(';').forEach((s, i) => {
      const [u, m, a, d] = s.split('|');
      const sp = `StopPoint:OCE${MODES[m]}-87${u}`;
      points.add(sp);
      times.push(`${id},${a.slice(0, 2)}:${a.slice(2)}:00,${d.slice(0, 2)}:${d.slice(2)}:00,${sp},${i},,0,0,`);
    });
  }
}
for (const sp of points) stops.push(`${sp},x,,0,0,,,0,StopArea:OCE${sp.slice(-8)}`);
fs.writeFileSync(path.join(dir, 'stops.txt'), stops.join('\n'));
fs.writeFileSync(path.join(dir, 'trips.txt'), trips.join('\n'));
fs.writeFileSync(path.join(dir, 'stop_times.txt'), times.join('\n'));
fs.writeFileSync(path.join(dir, 'calendar_dates.txt'), `service_id,date,exception_type\nS1,${DAY.replace(/-/g, '')},1`);
fs.writeFileSync(path.join(dir, 'feed_info.txt'), 'feed_id,feed_version\n0,test');

console.log('\n=== Construction des données régionales (extrait) ===');
execFileSync('node', [path.join(ROOT, 'scripts/build-regional.mjs'), '--dir', dir], { stdio: 'inherit' });

const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/regional/stops.json'), 'utf8'));
const day = JSON.parse(fs.readFileSync(path.join(ROOT, `data/regional/days/${DAY}.json`), 'utf8'));
const net = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/stations.json'), 'utf8'));
const rows = (d) => { const f = path.join(ROOT, `data/days/${d}.json`); return fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')).rows : []; };

console.log('\n=== Lien gares Max ↔ horaires ===');
const stopName = (i) => reg.stops[i][1];
const maxIdx = (code) => net.stations.findIndex((s) => s.c === code);
for (const [code, uic] of [['FRNTE', '87481002'], ['FRACL', '87484006'], ['FRPMO', '87391003']]) {
  const s = reg.max[maxIdx(code)];
  check(`${net.stations[maxIdx(code)].n} reliée à ${uic}`, s !== undefined && reg.stops[s][0] === uic, s !== undefined ? stopName(s) : 'non reliée');
}

console.log('\n=== Paris → Luçon le vendredi 11 décembre ===');
const ctx = Routing.prepare(net, [rows(DAY), rows('2026-12-12')]);
const rctx = Mixte.prepare(reg, day.trips);
const find = (name) => reg.stops.findIndex((s) => s[1] === name);
const paris = reg.stops.map((s, i) => (/^Paris/.test(s[1]) ? i : -1)).filter((i) => i >= 0);
const lucon = [find('Luçon')];
const t0 = Date.now();
const res = Mixte.search(ctx, rctx, paris, lucon, { fromMin: 5 * 60, toMin: 23 * 60 });
console.log(`  ${res.found} combinaisons trouvées, ${res.all.length} gardées, en ${Date.now() - t0} ms`, res.stats);

function show(j) {
  const parts = j.parts.map((p) => {
    if (p.type === 'max') return j.parts.length && p.j.legs.map((l) => `MAX ${l.t} ${net.stations[l.o].n} ${hhmm(l.dep)} → ${net.stations[l.d].n} ${hhmm(l.arr)}`).join(' | ');
    if (p.type === 'walk') return `changement de gare ${p.minutes} min`;
    return `${p.modeLabel} ${p.num} ${stopName(p.from)} ${hhmm(p.dep)} → ${stopName(p.to)} ${hhmm(p.arr)} (${p.price.lo}–${p.price.hi} €${p.price.est ? ' estimé' : ''})`;
  });
  return `${hhmm(j.dep)} → ${hhmm(j.arr)}, ${j.price.lo} €  ::  ${parts.join('  +  ')}`;
}
console.log('  Moins cher :'); res.cheap.slice(0, 4).forEach((j) => console.log('   ', show(j)));
console.log('  Plus rapide :'); res.fast.slice(0, 3).forEach((j) => console.log('   ', show(j)));
console.log('  Compromis :'); res.balanced.slice(0, 3).forEach((j) => console.log('   ', show(j)));

const combo = res.all.find((j) => j.parts.length === 2 && j.parts[0].type === 'max' &&
  j.parts[0].j.legs.some((l) => l.t === '8803') && j.paid && j.paid.num === '3833');
check('Propose MAX 8803 jusqu\'à Nantes puis l\'Intercités 3833 jusqu\'à Luçon', !!combo, combo ? show(combo) : '');
check('Le moins cher contient une partie Max', res.cheap.length && res.cheap[0].parts.some((p) => p.type === 'max'));
check('Un seul train payant par trajet', res.all.every((j) => j.parts.filter((p) => p.type === 'paid').length <= 1));
check('Correspondances entre 10 min et 3 h', res.all.every((j) => {
  for (let i = 1; i < j.parts.length; i++) {
    const a = j.parts[i - 1], b = j.parts[i];
    if (a.type === 'walk' || b.type === 'walk') continue;
    const arr = a.type === 'max' ? a.j.arr : a.arr, dep = b.type === 'max' ? b.j.dep : b.dep;
    if (dep - arr < 10 || dep - arr > 180) return false;
  }
  return true;
}));

console.log('\n=== Réductions ===');
const r2 = Mixte.search(ctx, rctx, paris, lucon, { fromMin: 5 * 60, toMin: 23 * 60, reduc: { ter: 0, ic: 30 } });
const c2 = r2.all.find((j) => j.key === (combo && combo.key));
check('-30 % sur les Intercités appliqué', combo && c2 && Math.abs(c2.price.lo - combo.price.lo * 0.7) < 0.02,
  combo && c2 ? `${combo.price.lo} € → ${c2.price.lo} €` : '');
check('Estimation TER plausible (Nantes–La Roche ≈ 75 km)', Mixte.terEstimate(75) > 10 && Mixte.terEstimate(75) < 18, `${Mixte.terEstimate(75)} €`);

fs.rmSync(path.join(ROOT, 'data/regional'), { recursive: true, force: true });
console.log(failures ? `\n${failures} test(s) en échec` : '\nTous les tests sont passés.');
process.exit(failures ? 1 : 0);
