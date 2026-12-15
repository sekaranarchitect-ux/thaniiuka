// Radar nowcast: where is the rain going, and when does it reach each airport?
// Input: every new NOAA MRMS 2-minute rain-rate grid (mrms.js hands it over). For each airport a ~350 x 350 km window is
// kept at 0.02° (about 2 km), the last 20 minutes of windows are stored, and the storm motion is found by sliding the
// newest window over one ~10 minutes older until they match best (block matching). The newest rain is then moved along
// that motion ("extrapolation", how forecasters nowcast the next 1–2 hours) to give arrival time, minutes of rain and
// expected rain at the airport. Nine variations of the track (speed ±20%, direction ±15°) give a % chance of 0.01 in.
// Storms grow and decay, so skill falls quickly after about an hour; the horizon is capped at 3 hours.
// Only small per-airport windows are saved (.omcache/nowcast/), never the national grid.
import fs from "node:fs";
import path from "node:path";

const DIR = path.join(process.env.OM_CACHE || path.resolve(".omcache"), "nowcast");
const FRAMES = path.join(DIR, "frames.json"), RESULTS = path.join(DIR, "results.json");
export const RES = 0.02, HALF = 1.6, N = Math.round(2 * HALF / RES) + 1;   // 161 x 161 cells
export const RAIN = 0.3;                      // mm/hr: lightest rate counted as rain arriving
const GAUGE = 0.254;                          // mm = 0.01 in
const STEP = 2, LEAD = 180;                   // minutes
const KM = 111.32;
const MEMBERS = [];
for (const f of [0.8, 1, 1.2]) for (const a of [-15, 0, 15]) MEMBERS.push({ f, a });
const DET = MEMBERS.findIndex(m => m.f === 1 && m.a === 0);

const q8 = v => (v > 0.05 ? Math.min(254, Math.round(v * 10)) : 0);         // stored as tenths of mm/hr (max 25.4 = 1 in/hr)

/** Cut the window around one airport from a parsed MRMS grid (0.01°), averaging 2 x 2 cells. Row 0 is the north edge. */
export function cropAt(g, lat, lon) {
  const out = new Uint8Array(N * N), north = !(g.scan & 64);
  let covered = 0;
  for (let r = 0; r < N; r++) {
    const la = lat + HALF - r * RES, jf = north ? (g.la1 - la) / g.dj : (la - g.la1) / g.dj, j0 = Math.round(jf - 0.5);
    for (let c = 0; c < N; c++) {
      let lo = lon - HALF + c * RES; if (lo < 0) lo += 360;
      const i0 = Math.round((lo - g.lo1) / g.di - 0.5);
      let s = 0, n = 0;
      for (let dj = 0; dj < 2; dj++) for (let di = 0; di < 2; di++) {
        const i = i0 + di, j = j0 + dj; if (i < 0 || j < 0 || i >= g.ni || j >= g.nj) continue;
        const v = g.vals[j * g.ni + i]; if (!(v >= 0)) continue;            // -3 no coverage, -1 missing, NaN bitmap gap
        s += v; n++;
      }
      if (n) { covered++; out[r * N + c] = q8(s / n); }
    }
  }
  return { cells: out, coverage: covered / (N * N) };
}

/** 2 x 2 means of log(1 + rate) on a coarser (0.04°) grid, used to find the motion. */
function coarse(cells) {
  const M = (N - 1) >> 1, out = new Float32Array(M * M);
  for (let r = 0; r < M; r++) for (let c = 0; c < M; c++) {
    let s = 0; for (let a = 0; a < 2; a++) for (let b = 0; b < 2; b++) s += cells[(2 * r + a) * N + 2 * c + b];
    out[r * M + c] = Math.log1p(s / 40);                                     // tenths of mm/hr -> mean mm/hr -> log
  }
  return { M, v: out };
}

/**
 * Storm motion between an older window B and the newest A, dtMin apart. Returns { vx, vy } in km/h (east, north),
 * speedKmh, fromDeg (direction it comes FROM, like wind), skill (0-1, how much better the match is than no movement),
 * or null when there is too little rain to track or the best match sits on the edge of the search.
 */
export function motion(A, B, dtMin, lat) {
  const a = coarse(A), b = coarse(B), M = a.M, thr = Math.log1p(RAIN);
  let na = 0, nb = 0; for (let i = 0; i < M * M; i++) { if (a.v[i] > thr) na++; if (b.v[i] > thr) nb++; }
  if (na < 25 || nb < 25) return null;
  const ky = 2 * RES * KM, kx = ky * Math.cos(lat * Math.PI / 180), h = dtMin / 60;
  const sy = Math.min(15, Math.ceil(130 * h / ky)), sx = Math.min(15, Math.ceil(130 * h / kx));
  const score = (dx, dy) => {                     // A(x, y) ~ B(x - dx, y - dy): rain moved dx columns east, dy rows south
    let s = 0, n = 0;
    for (let y = Math.max(0, dy); y < Math.min(M, M + dy); y++) {
      const ra = y * M, rb = (y - dy) * M;
      for (let x = Math.max(0, dx); x < Math.min(M, M + dx); x++) {
        const p = a.v[ra + x], q = b.v[rb + x - dx];
        if (p > 0 || q > 0) { s += Math.abs(p - q); n++; }
      }
    }
    return n >= 20 ? s / n : Infinity;
  };
  const S = new Map(); let best = null;
  for (let dy = -sy; dy <= sy; dy++) for (let dx = -sx; dx <= sx; dx++) {
    const v = score(dx, dy); S.set(dx + "," + dy, v);
    if (!best || v < best.v) best = { dx, dy, v };
  }
  if (!best || !isFinite(best.v)) return null;
  if (Math.abs(best.dx) === sx || Math.abs(best.dy) === sy) return null;   // on the edge: a different shower, not motion
  const zero = S.get("0,0"), skill = zero > 0 ? Math.max(0, 1 - best.v / zero) : 0;
  const sub = (m, c, p) => { const d = m - 2 * c + p; return isFinite(d) && d > 1e-9 ? Math.max(-0.5, Math.min(0.5, (m - p) / (2 * d))) : 0; };
  // refine on the full 0.02° windows around the coarse match (2 fine cells per coarse cell)
  const la = Float32Array.from(A, x => Math.log1p(x / 10)), lb = Float32Array.from(B, x => Math.log1p(x / 10));
  const fine = (dx, dy) => {
    let s = 0, n = 0;
    for (let y = Math.max(0, dy); y < Math.min(N, N + dy); y++) {
      const ra = y * N, rb = (y - dy) * N;
      for (let x = Math.max(0, dx); x < Math.min(N, N + dx); x++) { const p = la[ra + x], q = lb[rb + x - dx]; if (p > 0 || q > 0) { s += Math.abs(p - q); n++; } }
    }
    return n >= 80 ? s / n : Infinity;
  };
  const F = new Map(); let fb = null;
  for (let dy = 2 * best.dy - 2; dy <= 2 * best.dy + 2; dy++) for (let dx = 2 * best.dx - 2; dx <= 2 * best.dx + 2; dx++) {
    const v = fine(dx, dy); F.set(dx + "," + dy, v); if (!fb || v < fb.v) fb = { dx, dy, v };
  }
  const g = (dx, dy) => F.has(dx + "," + dy) ? F.get(dx + "," + dy) : fine(dx, dy);
  const fx = (fb.dx + sub(g(fb.dx - 1, fb.dy), fb.v, g(fb.dx + 1, fb.dy))) / 2;
  const fy = (fb.dy + sub(g(fb.dx, fb.dy - 1), fb.v, g(fb.dx, fb.dy + 1))) / 2;
  const vx = fx * kx / h, vy = -fy * ky / h;
  return finish({ vx, vy, skill: Math.round(skill * 100) / 100 });
}
function finish(m) {
  const sp = Math.hypot(m.vx, m.vy);
  return { ...m, vx: Math.round(m.vx * 10) / 10, vy: Math.round(m.vy * 10) / 10, speedKmh: Math.round(sp), fromDeg: Math.round((Math.atan2(-m.vx, -m.vy) * 180 / Math.PI + 360) % 360) };
}

/** Mean rate (mm/hr) in the 3 x 3 cells (about 6 km) around a point of the window given in km from the airport. */
function sampleKm(cells, lat, dxKm, dyKm) {
  const ky = RES * KM, kx = ky * Math.cos(lat * Math.PI / 180), mid = (N - 1) / 2;
  const c = Math.round(mid + dxKm / kx), r = Math.round(mid - dyKm / ky);
  if (r < 1 || c < 1 || r > N - 2 || c > N - 2) return null;                 // left the window: unknown
  let s = 0; for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) s += cells[(r + a) * N + c + b];
  return s / 90;
}

/** Rates at the airport every 2 minutes for the next 3 hours, for each track variation (null = rain source outside the window). */
export function extrapolate(cells, lat, mo) {
  return MEMBERS.map(({ f, a }) => {
    const t = a * Math.PI / 180, vx = mo ? (mo.vx * Math.cos(t) - mo.vy * Math.sin(t)) * f : 0, vy = mo ? (mo.vx * Math.sin(t) + mo.vy * Math.cos(t)) * f : 0;
    const rates = [];
    for (let L = 0; L <= (mo ? LEAD : 0); L += STEP) {
      const v = sampleKm(cells, lat, -vx * L / 60, -vy * L / 60);           // the rain over the airport at lead L is now upstream
      if (v == null) break;
      rates.push(Math.round(v * 10));
    }
    return rates;
  });
}

/** Distance (km) and bearing to the nearest rain in the window, and rain cover within 25 km. */
export function nearest(cells, lat) {
  const ky = RES * KM, kx = ky * Math.cos(lat * Math.PI / 180), mid = (N - 1) / 2, thr = RAIN * 10;
  let best = null, n25 = 0, w25 = 0;
  for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) {
    const dx = (c - mid) * kx, dy = (mid - r) * ky, d = Math.hypot(dx, dy), wet = cells[r * N + c] >= thr;
    if (d <= 25) { n25++; if (wet) w25++; }
    if (wet && (!best || d < best.d)) best = { d, brg: (Math.atan2(dx, dy) * 180 / Math.PI + 360) % 360 };
  }
  return { nearestKm: best ? Math.round(best.d) : null, nearestBrg: best ? Math.round(best.brg) : null, cover25: Math.round(100 * w25 / n25) };
}

/** Rain area in the window now vs ~10 minutes ago (+ growing / - weakening), %. */
function trendPct(A, B) {
  const thr = RAIN * 10; let a = 0, b = 0;
  for (let i = 0; i < A.length; i++) { if (A[i] >= thr) a++; if (B[i] >= thr) b++; }
  return b >= 50 ? Math.round(100 * (a - b) / b) : null;
}

/** Small picture of the window for the dashboard: 61 x 61 cells of 0.04° (±1.2°), levels 0-5 as a digit string. */
export function thumb(cells) {
  const S = 61, o = (N - 1) / 2 - 60; let s = "";
  for (let r = 0; r < S; r++) for (let c = 0; c < S; c++) {
    let m = 0; for (let a = 0; a < 2; a++) for (let b = 0; b < 2; b++) m = Math.max(m, cells[(o + 2 * r + a) * N + o + 2 * c + b] || 0);
    const v = m / 10; s += v < RAIN ? 0 : v < 1 ? 1 : v < 2.5 ? 2 : v < 7.6 ? 3 : v < 16 ? 4 : 5;
  }
  return s;
}

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { return d; } };
const b64 = u => Buffer.from(u).toString("base64"), unb64 = s => new Uint8Array(Buffer.from(s, "base64"));

/** Called with every new MRMS grid: store each airport's window, find the motion, extrapolate, save the results. */
export function nowcastIngest(g, points, validMs, status = {}) {
  const t0 = Date.now();
  const frames = readJson(FRAMES, {}), prev = readJson(RESULTS, {}), res = {};
  for (const [st, p] of Object.entries(points)) {
    if (!p || p.lat == null) continue;
    const { cells, coverage } = cropAt(g, p.lat, p.lon);
    if (coverage < 0.2) continue;                                            // outside the radar mosaic (Honolulu, Anchorage)
    const list = (frames[st] || []).filter(f => validMs - f.t <= 22 * 60e3 && f.t < validMs);
    // older window closest to 10 minutes back (at least 6)
    const ref = list.filter(f => validMs - f.t >= 6 * 60e3).sort((a, b) => Math.abs(validMs - a.t - 10 * 60e3) - Math.abs(validMs - b.t - 10 * 60e3))[0];
    let mo = null, src = null, B = null;
    if (ref) { B = unb64(ref.d); mo = motion(cells, B, (validMs - ref.t) / 60e3, p.lat); if (mo) src = "tracked"; }
    const old = prev[st];
    if (mo && old && old.motion && validMs - old.motionT <= 30 * 60e3 && old.motion.src !== "nearby") {   // smooth with the previous track
      mo = finish({ vx: (mo.vx + old.motion.vx) / 2, vy: (mo.vy + old.motion.vy) / 2, skill: mo.skill });
    }
    if (mo) mo.src = src;
    else if (old && old.motion && validMs - old.motionT <= 40 * 60e3) mo = { ...old.motion, src: "earlier track" };
    res[st] = { t: validMs, lat: p.lat, lon: p.lon, motion: mo, motionT: mo ? (src ? validMs : old.motionT) : null,
      members: extrapolate(cells, p.lat, mo), ...nearest(cells, p.lat), trend: B ? trendPct(cells, B) : null, thumb: thumb(cells) };
    // keep windows at least 4 minutes apart (enough for a 6-12 minute match)
    if (!list.length || validMs - list[list.length - 1].t >= 3.5 * 60e3) list.push({ t: validMs, d: b64(cells) });
    frames[st] = list;
  }
  // Airports with no track of their own borrow the mean motion of tracked airports within 600 km (same weather system)
  const tracked = Object.entries(res).filter(([, r]) => r.motion && r.motion.src === "tracked");
  for (const [st, r] of Object.entries(res)) {
    if (r.motion) continue;
    const near = tracked.filter(([s2]) => { const a = points[st], b = points[s2]; return Math.hypot((a.lat - b.lat) * KM, (a.lon - b.lon) * KM * Math.cos(a.lat * Math.PI / 180)) <= 600; });
    if (!near.length) continue;
    const vx = near.reduce((s, [, x]) => s + x.motion.vx, 0) / near.length, vy = near.reduce((s, [, x]) => s + x.motion.vy, 0) / near.length;
    r.motion = { ...finish({ vx, vy, skill: null }), src: "nearby" }; r.motionT = validMs;
    const { cells } = cropAt(g, r.lat, points[st].lon); r.members = extrapolate(cells, r.lat, r.motion);
  }
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(FRAMES, JSON.stringify(frames)); fs.writeFileSync(RESULTS, JSON.stringify(res));
  cache = res;
  const nTr = Object.values(res).filter(r => r.motion && r.motion.src === "tracked").length;
  status.nowcast = `ok: ${Object.keys(res).length} airports, ${nTr} tracked, ${Date.now() - t0} ms`;
  return res;
}

let cache = null;
export function nowcastResults() { if (!cache) cache = readJson(RESULTS, {}); return cache; }
export function nowcastReset() { cache = null; }

/**
 * The nowcast for one airport at time now, for the rest of its market day (minsLeft), at most 3 hours ahead.
 * { ageMin, etaMin (null = no rain arriving within the horizon, 0 = raining now), durMin, amtIn, pct, horizonMin,
 *   rateNowInHr, nearestKm, nearestBrg, cover25, trend, motion }
 */
export function nowcastFor(st, now, minsLeft, results = nowcastResults()) {
  const r = results[st]; if (!r) return null;
  const age = (now - r.t) / 60e3; if (age > 20 || age < -5) return null;
  const from = Math.max(0, Math.round(age / STEP)), maxL = LEAD / STEP, to = Math.min(maxL, Math.floor((age + Math.max(0, minsLeft)) / STEP));
  const one = rates => {
    let mm = 0, first = null, dur = 0, known = from < rates.length;
    for (let k = from; k <= to && k < rates.length; k++) {
      const v = rates[k] / 10; if (k < to) mm += v * STEP / 60;
      if (v >= RAIN) { dur += STEP; if (first == null) first = k; }
    }
    return { mm, eta: first == null ? null : Math.max(0, Math.round(first * STEP - age)), dur, known, reach: Math.min(rates.length - 1, to) * STEP - age };
  };
  const base = { ageMin: Math.round(age), nearestKm: r.nearestKm, nearestBrg: r.nearestBrg, cover25: r.cover25, trend: r.trend, motion: r.motion, fresh: age <= 10 };
  if (!r.motion) {                                                          // nothing to track: only "raining over the airport now or not"
    const r0 = ((r.members[DET] || [])[0] ?? 0) / 10;
    return { ...base, etaMin: r0 >= RAIN && age <= 6 ? 0 : null, durMin: null, amtIn: null, pct: null, horizonMin: 0, rateNowInHr: Math.round(r0 / 25.4 * 100) / 100 };
  }
  const all = r.members.map(one), det = all[DET] || all[0];
  if (!det) return null;
  const pct = Math.round(100 * all.filter(x => x.mm >= GAUGE).length / all.length);
  const rateNow = (r.members[DET] || [])[from];
  return { ...base, etaMin: det.eta, durMin: det.dur, amtIn: Math.round(det.mm / 25.4 * 100) / 100, pct,
    horizonMin: Math.max(0, Math.round(det.reach)), rateNowInHr: rateNow == null ? null : Math.round(rateNow / 10 / 25.4 * 100) / 100 };
}

export const compass = d => d == null ? "?" : ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"][Math.round(d / 45) % 8];
