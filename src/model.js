// Our chance of 0.01 in or more in a market day: the same method as the rain dashboard (v1, then the corrected v2).
import { HOUR, MM } from "./util.js";
import { TROPICAL, SHOWERY } from "./cities.js";
import { omSeries } from "./sources.js";

export function sumWindow(series, a, b) {     // prorated total over [a, b); null unless 90% of the window is covered
  if (b <= a) return 0;
  let tot = 0, cov = 0;
  series.forEach(x => { const o = Math.min(x.e, b) - Math.max(x.s, a); if (o > 0 && x.v != null) { tot += x.v * o / (x.e - x.s); cov += o; } });
  return cov >= 0.9 * (b - a) ? tot : null;
}
// 6-hour blocks move together, separate blocks independent (same as the dashboard)
export function blockChance(series, a, b) {
  if (b <= a) return null;
  let q = 1, any = false;
  for (let t = a; t < b; t += 6 * HOUR) {
    const te = Math.min(b, t + 6 * HOUR);
    let m = null;
    series.forEach(x => { if (x.e > t && x.s < te && x.p != null) m = Math.max(m == null ? 0 : m, x.p); });
    if (m != null) { any = true; q *= 1 - Math.min(100, m) / 100; }
  }
  return any ? 1 - q : null;
}
const pct = x => x == null ? null : Math.round(x * 100);
function ensCount(h, a, b) {                   // members with 0.01 in (0.254 mm) or more in the window
  let n = 0, k = 0;
  Object.keys(h).filter(key => /^precipitation(_member\d+)?/.test(key) && !/probability/.test(key)).forEach(key => {
    const s = sumWindow(omSeries(h, key), a, b);
    if (s == null) return;
    n++; if (s >= 0.254) k++;
  });
  return { n, k };
}
/** Dec 21, recorded only: rain totals (in) of every member over the window -> share at 0.01/0.05/0.10 in, median, 90th percentile */
export function ensStats(sets, a, b) {
  const tot = {}, all = [];
  for (const [id, h] of Object.entries(sets)) {
    if (!h) continue;
    tot[id] = Object.keys(h).filter(k => /^precipitation(_member\d+)?/.test(k) && !/probability/.test(k)).map(k => sumWindow(omSeries(h, k), a, b)).filter(v => v != null).map(v => v / MM);
    all.push(...tot[id]);
  }
  if (!all.length) return null;
  all.sort((x, y) => x - y);
  const share = (v, t) => v && v.length ? Math.round(100 * v.filter(x => x >= t - 1e-9).length / v.length) : null, q = p => +all[Math.min(all.length - 1, Math.floor(p * all.length))].toFixed(3);
  return { gefs: share(tot.gefs, 0.01), ec: share(tot.ecens, 0.01), p05: share(all, 0.05), p10: share(all, 0.1), med: q(0.5), hi: q(0.9) };
}
const peakPop = (series, a, b) => { let m = null; series.forEach(x => { if (x.e > a && x.s < b && x.p != null) m = Math.max(m ?? 0, x.p); }); return m; };

// Calibration from the dashboard log (Nov 28 - Dec 4, 306 city-days): bin -> [average raw chance, what actually happened (shrunk)]
const CAL_BINS = [0, 5, 30, 50, 70, 95, 101];
const CAL = { 0: [1.2, 0.1], 1: [15.0, 4.7], 2: [39.6, 25.0], 3: [58.9, 51.5], 4: [83.9, 77.8], 5: [98.2, 97.6] };
const binOf = v => { for (let i = 0; i < CAL_BINS.length - 1; i++) if (v >= CAL_BINS[i] && v < CAL_BINS[i + 1]) return i; return CAL_BINS.length - 2; };

/**
 * x: { city, a, b, isToday, grid, om, measured, cli }
 * returns the features and chances used by the strategies
 */
export function assess({ city, a, b, isToday, grid, om, st }) {
  const f = { hoursLeft: (b - a) / HOUR };
  if (grid) {
    f.nws = pct(blockChance(grid.pop, a, b));
    f.qpf = sumWindow(grid.qpf, a, b);
    // rain expected within 3 hours either side of a market-day boundary (the Austin / Minneapolis trap)
    const startB = isToday ? null : a, endB = b;
    const nearEnd = peakPop(grid.pop, endB - 3 * HOUR, endB + 3 * HOUR);
    const nearStart = startB == null ? null : peakPop(grid.pop, startB - 3 * HOUR, startB + 3 * HOUR);
    f.boundaryPop = Math.max(nearEnd ?? 0, nearStart ?? 0);
  }
  const nbm = om.nbm && om.nbm[st], hr = om.hrrr && om.hrrr[st];
  if (nbm) { f.nbm = pct(blockChance(omSeries(nbm, "precipitation_probability"), a, b)); const s = sumWindow(omSeries(nbm, "precipitation"), a, b); f.nbmAmt = s == null ? null : s / MM; }
  if (hr) { const s = sumWindow(omSeries(hr, "precipitation"), a, b); f.hrrrAmt = s == null ? null : s / MM; }
  // Dec 12: when rain is expected inside the market day (from now on): hours with HRRR or NBM 0.01 in+ (0.25 mm), NBM or NWS chance 50%+
  {
    const a0 = Math.max(a, Date.now()), span = (ser, ok) => { let lo = null, hi = null, pk = null, pv = -1;
      for (const x of ser) if (x.e > a0 && x.s < b && x.v != null && ok(x)) { lo = lo == null ? x.s : Math.min(lo, x.s); hi = Math.max(hi ?? 0, x.e); if (x.v > pv) { pv = x.v; pk = x.s; } }
      return lo == null ? null : { from: Math.max(lo, a0), to: Math.min(hi, b), peak: pk }; };
    f.win = {
      hrrr: hr ? span(omSeries(hr, "precipitation"), x => x.v >= 0.25) : null,
      nbm: nbm ? span(omSeries(nbm, "precipitation"), x => x.v >= 0.25) : null,
      nbmPop: nbm ? span(omSeries(nbm, "precipitation_probability"), x => x.v >= 50) : null,
      nws: grid && grid.pop ? span(grid.pop, x => x.p >= 50) : null,
    };
    // Dec 16: hour by hour from now to the end of the market day (the dashboard shows radar for the first hours, these after)
    const hrSer = hr ? omSeries(hr, "precipitation") : [], nbSer = nbm ? omSeries(nbm, "precipitation") : [], npSer = nbm ? omSeries(nbm, "precipitation_probability") : [], nwSer = grid && grid.pop ? grid.pop : [];
    const sumIn = (ser, s0, e0) => { let mm = 0, any = false; for (const x of ser) if (x.e > s0 && x.s < e0 && x.v != null) { mm += x.v * (Math.min(x.e, e0) - Math.max(x.s, s0)) / (x.e - x.s); any = true; } return any ? Math.round(mm / 25.4 * 1000) / 1000 : null; };
    const maxOf = (ser, s0, e0, key) => { let m = null; for (const x of ser) if (x.e > s0 && x.s < e0) { const v = x[key] ?? x.v; if (v != null) m = Math.max(m ?? 0, v); } return m == null ? null : Math.round(m); };
    f.hours = [];
    for (let H = Math.floor(a0 / 3600e3) * 3600e3; H < b; H += 3600e3) {
      const s0 = Math.max(H, a0), e0 = Math.min(H + 3600e3, b); if (e0 <= s0) continue;
      f.hours.push({ t: H, hrrr: hr ? sumIn(hrSer, s0, e0) : null, nbm: nbm ? sumIn(nbSer, s0, e0) : null, nbmPop: nbm ? maxOf(npSer, s0, e0, "v") : null, nws: grid && grid.pop ? maxOf(nwSer, s0, e0, "p") : null });
    }
  }
  let n = 0, k = 0;
  for (const id of ["gefs", "ecens"]) { const h = om[id] && om[id][st]; if (!h) continue; const e = ensCount(h, a, b); n += e.n; k += e.k; }
  f.ens = n ? Math.round(100 * k / n) : null; f.ensN = n;
  f.es = ensStats({ gefs: om.gefs && om.gefs[st], ecens: om.ecens && om.ecens[st] }, a, b);

  // v1: average of NWS, NBM, ensemble; amount adjustments; cap at NWS + 30 (+10 Hawaii/Florida)
  const probs = [f.nws, f.nbm, f.ens].filter(v => v != null);
  if (!probs.length) return f;
  let p = probs.reduce((s, v) => s + v, 0) / probs.length / 100;
  const amts = [f.qpf, f.hrrrAmt, f.nbmAmt].filter(v => v != null).sort((x, y) => x - y);
  if (amts.length) {
    const med = amts[Math.floor((amts.length - 1) / 2)];
    if (med < 0.005 && p > 0.15) p *= 0.75;
    else if (med >= 0.05) p += (1 - p) * 0.25;
  }
  if (f.nws != null) p = Math.min(p, (f.nws + (TROPICAL.has(city) ? 10 : 30)) / 100);
  p = Math.min(0.99, Math.max(0.01, p));
  f.v1 = Math.round(p * 100);
  // v2: showery cities capped at NWS, then calibrated against what actually happened
  const raw = SHOWERY.has(city) && f.nws != null ? Math.min(f.v1, f.nws) : f.v1;
  const c = CAL[binOf(raw)];
  f.v2 = Math.round(Math.min(99, Math.max(1, c ? raw + (c[1] - c[0]) : raw)));
  return f;
}
