// Robot « Max + TER » — lancé par GitHub Actions juste avant chaque publication du site.
// 1. Télécharge les horaires SNCF (GTFS : TER, Intercités, TGV) et les tarifs Intercités (open data SNCF).
// 2. Garde les trains payants utiles (TER, tram-train, Intercités) pour les jours couverts par les données Max.
// 3. Relie chaque gare Max à sa gare dans les horaires (grâce aux numéros de train et aux horaires).
// 4. Écrit data/regional/ (non enregistré dans le projet : refait à chaque publication).
//
// Lancement : node scripts/build-regional.mjs                 (télécharge tout)
//             node scripts/build-regional.mjs --dir dossier   (GTFS déjà décompressé, sans tarifs)

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalize, KNOWN_UIC } from './stations-info.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');
const OUT = path.join(DATA, 'regional');
const GTFS_URL = 'https://eu.ftp.opendatasoft.com/sncf/plandata/Export_OpenData_SNCF_GTFS_NewTripId.zip';
const IC_API = 'https://ressources.data.sncf.com/api/explore/v2.1/catalog/datasets/tarifs-intercites';

const args = process.argv.slice(2);
const LOCAL_DIR = args.includes('--dir') ? args[args.indexOf('--dir') + 1] : null;

// Modes gardés comme trajets payants : 0 = TER, 1 = Intercités, 2 = Intercités de nuit
const PAID_MODES = { 'Train TER': 0, TramTrain: 0, Train: 0, INTERCITES: 1, 'INTERCITES de nuit': 2 };
// Modes utilisés seulement pour reconnaître les gares Max
const RAIL_MODES = new Set(['TGV INOUI', 'OUIGO', 'Lyria', 'ICE', ...Object.keys(PAID_MODES)]);

const readJSON = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

async function fetchWithRetry(url, tries = 4) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'le-meilleur-du-max (usage personnel)' } });
      if (res.ok) return res;
      last = new Error(`HTTP ${res.status} pour ${url}`);
    } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, 5000 * (i + 1)));
  }
  throw last;
}

async function downloadGTFS() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gtfs-'));
  const zip = path.join(dir, 'gtfs.zip');
  const res = await fetchWithRetry(GTFS_URL);
  fs.writeFileSync(zip, Buffer.from(await res.arrayBuffer()));
  execFileSync('unzip', ['-q', '-o', zip, '-d', dir]);
  return dir;
}

// Petit lecteur CSV (les fichiers GTFS SNCF n'ont pas de virgule dans les champs utiles,
// mais on gère quand même les guillemets).
function splitCSV(line) {
  if (line.indexOf('"') === -1) return line.split(',');
  const out = [];
  let f = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ',') { out.push(f); f = ''; }
    else f += c;
  }
  out.push(f);
  return out;
}

function eachRow(file, fn) {
  const text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  let pos = text.indexOf('\n');
  const header = splitCSV(text.slice(0, pos).replace(/\r$/, ''));
  const col = (name) => header.indexOf(name);
  fn(null, col);
  pos++;
  while (pos < text.length) {
    let end = text.indexOf('\n', pos);
    if (end === -1) end = text.length;
    const line = text.slice(pos, end).replace(/\r$/, '');
    if (line) fn(splitCSV(line), col);
    pos = end + 1;
  }
}

const toMin = (s) => { const p = String(s).split(':'); return p.length >= 2 ? +p[0] * 60 + +p[1] : null; };
const ymd = (d) => d.replace(/-/g, '');

function simpleName(s) {
  return normalize(s).replace(/\bSTE\b/g, 'SAINTE').replace(/\bST\b/g, 'SAINT')
    .replace(/\s*\(.*?\)\s*/g, ' ').replace(/\b(GARE|HALL \d.*|VILLE)\b/g, ' ').replace(/\s+/g, ' ').trim();
}

async function fetchIntercitesFares() {
  const meta = await (await fetchWithRetry(IC_API, 2)).json();
  const m = (meta.metas && meta.metas.default) || meta.metas || {};
  const where = encodeURIComponent('classe="2" and profil_tarifaire="Tarif Normal"');
  const rows = await (await fetchWithRetry(`${IC_API}/exports/json?where=${where}`)).json();
  return { updated: m.data_processed || m.modified || null, rows };
}

async function main() {
  const meta = readJSON(path.join(DATA, 'meta.json'));
  const net = readJSON(path.join(DATA, 'stations.json'));
  const days = meta.days;
  const dayKeys = new Set(days.map(ymd));

  const dir = LOCAL_DIR || await downloadGTFS();
  console.log(`Horaires lus depuis ${dir}`);

  let feedVersion = null;
  if (fs.existsSync(path.join(dir, 'feed_info.txt'))) {
    eachRow(path.join(dir, 'feed_info.txt'), (r, col) => { if (r) feedVersion = r[col('feed_version')] || r[col('feed_start_date')]; });
  }

  // Jours de circulation de chaque service (seulement les jours couverts par les données Max)
  const svcDays = new Map();
  const addSvc = (svc, d) => { if (!svcDays.has(svc)) svcDays.set(svc, []); svcDays.get(svc).push(d); };
  if (fs.existsSync(path.join(dir, 'calendar.txt'))) {
    const W = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    eachRow(path.join(dir, 'calendar.txt'), (r, col) => {
      if (!r) return;
      for (const d of days) {
        const k = ymd(d);
        if (k < r[col('start_date')] || k > r[col('end_date')]) continue;
        const wd = W[new Date(d + 'T12:00:00Z').getUTCDay()];
        if (r[col(wd)] === '1') addSvc(r[col('service_id')], d);
      }
    });
  }
  eachRow(path.join(dir, 'calendar_dates.txt'), (r, col) => {
    if (!r) return;
    const k = r[col('date')];
    if (!dayKeys.has(k)) return;
    const d = `${k.slice(0, 4)}-${k.slice(4, 6)}-${k.slice(6, 8)}`;
    const svc = r[col('service_id')];
    if (r[col('exception_type')] === '1') addSvc(svc, d);
    else if (svcDays.has(svc)) svcDays.set(svc, svcDays.get(svc).filter((x) => x !== d));
  });

  // Trains qui circulent un des jours
  const trips = new Map(); // trip_id -> { num, days, stops: [] , mode }
  eachRow(path.join(dir, 'trips.txt'), (r, col) => {
    if (!r) return;
    const ds = svcDays.get(r[col('service_id')]);
    if (!ds || !ds.length) return;
    trips.set(r[col('trip_id')], { num: String(r[col('trip_headsign')] || '').trim(), days: ds, stops: [], mode: null });
  });
  console.log(`${trips.size} trains circulent sur la période.`);

  // Gares (zones d'arrêt) : code UIC, nom, coordonnées
  const areas = new Map(); // uic -> { name, lat, lon }
  eachRow(path.join(dir, 'stops.txt'), (r, col) => {
    if (!r) return;
    const m = /^StopArea:OCE(\d{8})$/.exec(r[col('stop_id')]);
    if (m) areas.set(m[1], { name: r[col('stop_name')], lat: +r[col('stop_lat')], lon: +r[col('stop_lon')] });
  });

  // Horaires de passage
  let ignoredModes = {};
  eachRow(path.join(dir, 'stop_times.txt'), (r, col) => {
    if (!r) return;
    const t = trips.get(r[col('trip_id')]);
    if (!t) return;
    const m = /^StopPoint:OCE(.+)-(\d{8})$/.exec(r[col('stop_id')]);
    if (!m) return;
    if (!RAIL_MODES.has(m[1])) { ignoredModes[m[1]] = 1; return; }
    t.mode = m[1];
    t.stops.push([+r[col('stop_sequence')], m[2], toMin(r[col('arrival_time')]), toMin(r[col('departure_time')])]);
  });
  for (const t of trips.values()) t.stops.sort((a, b) => a[0] - b[0]);
  console.log(`Modes ignorés (cars, navettes…) : ${Object.keys(ignoredModes).join(', ') || 'aucun'}`);

  // ---------- Lien gares Max ↔ gares des horaires ----------
  // Pour chaque train Max (numéro + horaire), on cherche le même train dans les horaires SNCF.
  const byDayNum = new Map(); // "date|num" -> [trip]
  for (const t of trips.values()) {
    if (!t.num) continue;
    for (const d of t.days) {
      const k = `${d}|${t.num}`;
      if (!byDayNum.has(k)) byDayNum.set(k, []);
      byDayNum.get(k).push(t);
    }
  }
  const votes = net.stations.map(() => new Map());
  const vote = (i, uic) => votes[i].set(uic, (votes[i].get(uic) || 0) + 1);
  for (const d of days) {
    const f = path.join(DATA, 'days', `${d}.json`);
    if (!fs.existsSync(f)) continue;
    for (const [num, o, dest, dep, arr] of readJSON(f).rows) {
      const ts = byDayNum.get(`${d}|${num}`);
      if (!ts) continue;
      for (const t of ts) for (const s of t.stops) {
        if (s[3] % 1440 === dep % 1440) vote(o, s[1]);
        if (s[2] % 1440 === arr % 1440) vote(dest, s[1]);
      }
    }
  }
  const byName = new Map();
  for (const [uic, a] of areas) {
    const k = simpleName(a.name);
    if (!byName.has(k)) byName.set(k, uic);
  }
  const maxUic = net.stations.map((s, i) => {
    if (KNOWN_UIC[s.c]) return KNOWN_UIC[s.c];
    const v = [...votes[i].entries()].sort((a, b) => b[1] - a[1]);
    if (v.length) return v[0][0];
    return byName.get(simpleName(s.n)) || null;
  });
  const unmatched = net.stations.filter((s, i) => !maxUic[i]).map((s) => s.n);
  console.log(`Gares Max reliées aux horaires : ${net.stations.length - unmatched.length}/${net.stations.length}`);
  if (unmatched.length) console.log(`Non reliées : ${unmatched.join(' | ')}`);

  // ---------- Trains payants, par jour ----------
  const stopIdx = new Map();
  const stops = [];
  const sIdx = (uic) => {
    if (!stopIdx.has(uic)) {
      const a = areas.get(uic) || { name: uic, lat: 0, lon: 0 };
      stopIdx.set(uic, stops.length);
      stops.push([uic, a.name, Math.round(a.lat * 1e5) / 1e5, Math.round(a.lon * 1e5) / 1e5]);
    }
    return stopIdx.get(uic);
  };
  const maxMap = {};
  maxUic.forEach((u, i) => { if (u && areas.has(u)) maxMap[i] = sIdx(u); });

  const perDay = new Map(days.map((d) => [d, []]));
  let paid = 0;
  for (const t of trips.values()) {
    const mode = PAID_MODES[t.mode];
    if (mode === undefined || t.stops.length < 2) continue;
    const row = [t.num, mode];
    let last = -1;
    for (const s of t.stops) {
      if (s[2] === null || s[3] === null) continue;
      const i = sIdx(s[1]);
      if (i === last) continue;
      row.push(i, s[2], s[3]);
      last = i;
    }
    if (row.length < 8) continue;
    for (const d of t.days) if (perDay.has(d)) perDay.get(d).push(row);
    paid++;
  }
  console.log(`${paid} trains TER / Intercités gardés, ${stops.length} gares.`);

  // ---------- Tarifs Intercités ----------
  const ic = {};
  let faresUpdated = null;
  if (!LOCAL_DIR) {
    try {
      const f = await fetchIntercitesFares();
      faresUpdated = f.updated;
      for (const r of f.rows) {
        const a = stopIdx.get(String(r.origine_uic8)), b = stopIdx.get(String(r.destination_uic8));
        if (a === undefined || b === undefined || r.prix_min == null) continue;
        const k = a < b ? `${a}|${b}` : `${b}|${a}`;
        const lo = Math.round(+r.prix_min * 100) / 100, hi = Math.round(+(r.prix_max ?? r.prix_min) * 100) / 100;
        const cur = ic[k];
        ic[k] = cur ? [Math.min(cur[0], lo), Math.max(cur[1], hi)] : [lo, hi];
      }
      console.log(`${Object.keys(ic).length} tarifs Intercités.`);
    } catch (e) {
      console.log(`Tarifs Intercités indisponibles (${e.message}) : prix estimés à la place.`);
    }
  }

  // ---------- Écriture ----------
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(path.join(OUT, 'days'), { recursive: true });
  const stamp = Date.now().toString(36);
  for (const [d, rows] of perDay) {
    rows.sort((a, b) => a[4] - b[4]);
    fs.writeFileSync(path.join(OUT, 'days', `${d}.json`), JSON.stringify({ date: d, trips: rows }));
  }
  fs.writeFileSync(path.join(OUT, 'stops.json'), JSON.stringify({
    stamp, gtfs: feedVersion, builtAt: new Date().toISOString(), faresUpdated,
    days: [...perDay.keys()], stops, max: maxMap, ic,
  }));
  console.log(`Terminé : data/regional (${days.length} jours).`);
}

main().catch((e) => { console.error('ERREUR :', e.message); process.exit(1); });
