/*
 * Le meilleur du Max by DDX — moteur « Max + TER »
 * ------------------------------------------------
 * Combine les trains MAX à 0 € (moteur routing.js) avec AU PLUS UN train payant
 * (TER ou Intercités), avant ou après la partie gratuite.
 *
 * Données régionales (data/regional/stops.json) :
 *   stops : [[uic, nom, lat, lon]]      max : { indexGareMax: indexGare }
 *   ic    : { "a|b": [prixMin, prixMax] } (tarifs Intercités plein tarif, 2de classe)
 * Un jour (data/regional/days/AAAA-MM-JJ.json) :
 *   trips : [[numéro, mode, gare, arrivée, départ, gare, arrivée, départ, ...]]
 *   mode : 0 = TER, 1 = Intercités, 2 = Intercités de nuit. Horaires en minutes.
 */
var Mixte = (function () {
  'use strict';

  var R = (typeof Routing !== 'undefined') ? Routing
    : (typeof require === 'function' ? require('./routing.js') : null);

  var DEFAULTS = {
    fromMin: 0,
    toMin: 1439,
    minChange: 10,       // minutes minimum entre deux trains dans la même gare
    maxWait: 180,        // 3 h maximum d'attente
    reduc: { ter: 0, ic: 0 }, // réductions en %
    perMinute: 0.12,     // « meilleur compromis » : 1 h de trajet compte comme 7,20 €
    perChange: 1,        // … et chaque changement comme 1 €
    limit: 30
  };

  var MODE_LABEL = ['TER', 'Intercités', 'Intercités de nuit'];

  function opt(o) {
    var r = {};
    for (var k in DEFAULTS) r[k] = DEFAULTS[k];
    if (o) for (var j in o) if (o[j] !== undefined && o[j] !== null) r[j] = o[j];
    return r;
  }

  // ------------------------------------------------------------------ préparation
  function prepare(reg, trips) {
    var maxOf = {}; // gare -> [gares Max]
    for (var m in reg.max) {
      var s = reg.max[m];
      (maxOf[s] = maxOf[s] || []).push(+m);
    }
    return { reg: reg, trips: trips || [], maxOf: maxOf };
  }

  function nStops(t) { return (t.length - 2) / 3; }
  function stopAt(t, p) { return t[2 + 3 * p]; }
  function arrAt(t, p) { return t[3 + 3 * p]; }
  function depAt(t, p) { return t[4 + 3 * p]; }

  // ------------------------------------------------------------------ prix
  function km(reg, t, i, k) {
    var d = 0;
    for (var p = i; p < k; p++) {
      var a = reg.stops[stopAt(t, p)], b = reg.stops[stopAt(t, p + 1)];
      d += haversine(a[2], a[3], b[2], b[3]);
    }
    return d * 1.2; // les voies ne vont pas en ligne droite
  }
  function haversine(la1, lo1, la2, lo2) {
    var r = Math.PI / 180, x = (la2 - la1) * r, y = (lo2 - lo1) * r;
    var h = Math.sin(x / 2) * Math.sin(x / 2) + Math.cos(la1 * r) * Math.cos(la2 * r) * Math.sin(y / 2) * Math.sin(y / 2);
    return 12742 * Math.asin(Math.sqrt(h));
  }
  /** Prix TER plein tarif estimé (barèmes régionaux, dégressifs avec la distance) */
  function terEstimate(k) {
    var p = k <= 100 ? 1.5 + 0.17 * k : 18.5 + 0.12 * (k - 100);
    return Math.max(2, Math.round(p * 10) / 10);
  }
  function round2(x) { return Math.round(x * 100) / 100; }

  function priceOf(rctx, t, i, k, o) {
    var reg = rctx.reg, mode = t[1];
    var dist = km(reg, t, i, k);
    var lo, hi, est = true;
    if (mode >= 1) {
      var a = stopAt(t, i), b = stopAt(t, k);
      var f = reg.ic && reg.ic[a < b ? a + '|' + b : b + '|' + a];
      if (f) { lo = f[0]; hi = f[1]; est = false; }
      else { var e = terEstimate(dist); lo = Math.round(e * 0.7); hi = Math.round(e * 1.5); }
    } else {
      lo = hi = terEstimate(dist);
    }
    var pct = mode >= 1 ? (o.reduc.ic || 0) : (o.reduc.ter || 0);
    var f2 = 1 - Math.min(100, Math.max(0, pct)) / 100;
    return { lo: round2(lo * f2), hi: round2(hi * f2), est: est, km: Math.round(dist) };
  }

  function paidLeg(rctx, t, i, k, o) {
    return {
      type: 'paid', num: t[0], mode: t[1], modeLabel: MODE_LABEL[t[1]] || 'Train',
      from: stopAt(t, i), to: stopAt(t, k), dep: depAt(t, i), arr: arrAt(t, k),
      stops: k - i, price: priceOf(rctx, t, i, k, o)
    };
  }

  // ------------------------------------------------------------------ index des trains payants
  /** Trains payants qui passent ensuite par une des gares cibles : gare de montée -> [{t,i,k,dep}] */
  function indexTo(rctx, targetSet) {
    var by = {};
    rctx.trips.forEach(function (t) {
      var n = nStops(t), k = -1;
      for (var p = 1; p < n; p++) if (targetSet[stopAt(t, p)]) { k = p; break; }
      if (k < 0) return;
      for (var i = 0; i < k; i++) {
        var s = stopAt(t, i);
        if (targetSet[s]) continue;
        (by[s] = by[s] || []).push({ t: t, i: i, k: k, dep: depAt(t, i) });
      }
    });
    for (var s in by) by[s].sort(function (a, b) { return a.dep - b.dep; });
    return by;
  }

  /** Trains payants qui partent d'une des gares de départ : gare de descente -> [{t,i,k,arr}] */
  function indexFrom(rctx, originSet) {
    var by = {};
    rctx.trips.forEach(function (t) {
      var n = nStops(t), i = -1;
      for (var p = 0; p < n - 1; p++) if (originSet[stopAt(t, p)]) { i = p; break; }
      if (i < 0) return;
      for (var k = i + 1; k < n; k++) {
        var s = stopAt(t, k);
        if (originSet[s]) continue;
        (by[s] = by[s] || []).push({ t: t, i: i, k: k, dep: depAt(t, i), arr: arrAt(t, k) });
      }
    });
    return by;
  }

  function lowerBound(list, t) {
    var lo = 0, hi = list.length;
    while (lo < hi) { var mid = (lo + hi) >> 1; if (list[mid].dep < t) lo = mid + 1; else hi = mid; }
    return lo;
  }

  function setOf(arr) { var s = {}; arr.forEach(function (x) { s[x] = 1; }); return s; }

  function maxIdsOf(rctx, stops) {
    var out = [];
    stops.forEach(function (s) { (rctx.maxOf[s] || []).forEach(function (m) { if (out.indexOf(m) < 0) out.push(m); }); });
    return out;
  }

  function cityMembers(net, s) {
    var c = net.cities[net.stations[s].k];
    return c ? c.members : [s];
  }

  // ------------------------------------------------------------------ trajet
  function build(parts, o) {
    var first = parts[0], last = parts[parts.length - 1];
    var dep = first.type === 'max' ? first.j.dep : first.dep;
    var arr = last.type === 'max' ? last.j.arr : last.arr;
    var lo = 0, hi = 0, est = false, trains = 0, paid = null;
    parts.forEach(function (p) {
      if (p.type === 'paid') { lo += p.price.lo; hi += p.price.hi; est = est || p.price.est; trains++; paid = p; }
      else if (p.type === 'max') trains += p.j.legs.length;
    });
    var j = {
      parts: parts, dep: dep, arr: arr, duration: arr - dep,
      price: { lo: round2(lo), hi: round2(hi), est: est },
      trains: trains, nCorr: trains - 1, paid: paid
    };
    j.score = j.price.lo + j.duration * o.perMinute + j.nCorr * o.perChange;
    j.key = parts.map(function (p) {
      return p.type === 'max' ? p.j.key : p.type === 'paid' ? p.num + ':' + p.from + '-' + p.to + '@' + p.dep : 'w';
    }).join('/');
    return j;
  }

  // ------------------------------------------------------------------ recherche
  /**
   * ctx     : contexte Max (Routing.prepare) ou null si les données Max manquent
   * rctx    : contexte régional (Mixte.prepare)
   * origins, targets : index de gares régionales
   */
  function search(ctx, rctx, origins, targets, options) {
    var o = opt(options);
    var reg = rctx.reg;
    var tSet = setOf(targets), oSet = setOf(origins);
    var Omax = ctx ? maxIdsOf(rctx, origins) : [];
    var Dmax = ctx ? maxIdsOf(rctx, targets) : [];
    var net = ctx ? ctx.net : null;
    var out = [];
    var stats = { maxOnly: 0, paidOnly: 0, maxThenPaid: 0, paidThenMax: 0 };

    // Villes (au sens des données Max) du départ et de l'arrivée, pour éviter les détours absurdes
    var oCity = {}, dCity = {};
    if (net) {
      Omax.forEach(function (m) { oCity[net.stations[m].k] = 1; });
      Dmax.forEach(function (m) { dCity[net.stations[m].k] = 1; });
    }

    // 1. Uniquement des trains Max
    if (Omax.length && Dmax.length) {
      var r1 = R.searchAtoB(ctx, Omax, Dmax, { fromMin: o.fromMin, toMin: o.toMin, timeBudgetMs: 3000 });
      r1.best.forEach(function (j) { out.push(build([{ type: 'max', j: j }], o)); stats.maxOnly++; });
    }

    // 2. Uniquement un train payant
    var toD = indexTo(rctx, tSet);
    origins.forEach(function (s) {
      (toD[s] || []).forEach(function (e) {
        if (e.dep < o.fromMin || e.dep > o.toMin) return;
        out.push(build([paidLeg(rctx, e.t, e.i, e.k, o)], o)); stats.paidOnly++;
      });
    });

    // 3. Max d'abord, puis un train payant jusqu'à l'arrivée
    if (Omax.length) {
      var fr = R.searchFrom(ctx, Omax, { fromMin: o.fromMin, toMin: o.toMin, timeBudgetMs: 4000 });
      var byStation = {};
      [fr.direct, fr.connections].forEach(function (group) {
        for (var x in group) byStation[x] = (byStation[x] || []).concat(group[x]);
      });
      Object.keys(byStation).forEach(function (xs) {
        var x = +xs;
        if (dCity[net.stations[x].k]) return; // déjà dans la ville d'arrivée : cas 1
        var boards = cityMembers(net, x).map(function (m) {
          return { m: m, stop: reg.max[m], wait: m === x ? o.minChange : R.transferTime(net, x, m) };
        }).filter(function (b) { return b.stop !== undefined && !tSet[b.stop] && toD[b.stop]; });
        if (!boards.length) return;
        byStation[xs].forEach(function (j) {
          boards.forEach(function (b) {
            var list = toD[b.stop];
            for (var q = lowerBound(list, j.arr + b.wait); q < list.length && list[q].dep <= j.arr + o.maxWait; q++) {
              var e = list[q];
              var parts = [{ type: 'max', j: j }];
              if (b.m !== x) parts.push({ type: 'walk', from: x, to: b.m, minutes: b.wait });
              parts.push(paidLeg(rctx, e.t, e.i, e.k, o));
              out.push(build(parts, o)); stats.maxThenPaid++;
            }
          });
        });
      });
    }

    // 4. Un train payant d'abord, puis des trains Max jusqu'à l'arrivée
    if (Dmax.length) {
      var fromO = indexFrom(rctx, oSet);
      Object.keys(fromO).forEach(function (ys) {
        var ids = rctx.maxOf[ys];
        if (!ids) return;
        ids = ids.filter(function (y) { return !dCity[net.stations[y].k] && !oCity[net.stations[y].k]; });
        if (!ids.length) return;
        var entries = fromO[ys].filter(function (e) { return e.dep >= o.fromMin && e.dep <= o.toMin; });
        if (!entries.length) return;
        var lo = Infinity, hi = -Infinity;
        entries.forEach(function (e) { lo = Math.min(lo, e.arr); hi = Math.max(hi, e.arr); });
        var r4 = R.searchAtoB(ctx, ids, Dmax, {
          fromMin: lo + o.minChange, toMin: hi + o.maxWait, maxLegs: 4, timeBudgetMs: 1500
        });
        entries.forEach(function (e) {
          r4.best.forEach(function (j) {
            if (j.dep < e.arr + o.minChange || j.dep > e.arr + o.maxWait) return;
            out.push(build([paidLeg(rctx, e.t, e.i, e.k, o), { type: 'max', j: j }], o)); stats.paidThenMax++;
          });
        });
      });
    }

    var kept = pareto(out);
    function top(cmp) { return kept.slice().sort(cmp).slice(0, o.limit); }
    return {
      all: kept,
      cheap: top(function (a, b) { return (a.price.lo - b.price.lo) || (a.arr - b.arr) || (b.dep - a.dep); }),
      fast: top(function (a, b) { return (a.duration - b.duration) || (a.price.lo - b.price.lo) || (a.dep - b.dep); }),
      balanced: top(function (a, b) { return (a.score - b.score) || (a.dep - b.dep); }),
      stats: stats,
      found: out.length
    };
  }

  /**
   * Enlève les trajets « battus » : un autre part au même moment ou plus tard, arrive au même
   * moment ou plus tôt, coûte autant ou moins et demande autant ou moins de trains.
   */
  function pareto(list) {
    var seen = {}, uniq = [];
    list.forEach(function (j) { if (!seen[j.key]) { seen[j.key] = 1; uniq.push(j); } });
    uniq.sort(function (a, b) { return (a.price.lo - b.price.lo) || (a.arr - b.arr) || (b.dep - a.dep) || (a.trains - b.trains); });
    var kept = [];
    for (var i = 0; i < uniq.length; i++) {
      var j = uniq[i], bad = false;
      for (var k = 0; k < kept.length && !bad; k++) {
        var b = kept[k];
        if (b.price.lo <= j.price.lo && b.dep >= j.dep && b.arr <= j.arr && b.trains <= j.trains) bad = true;
      }
      if (!bad) kept.push(j);
    }
    return kept;
  }

  return {
    DEFAULTS: DEFAULTS,
    MODE_LABEL: MODE_LABEL,
    prepare: prepare,
    search: search,
    terEstimate: terEstimate
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = Mixte;
