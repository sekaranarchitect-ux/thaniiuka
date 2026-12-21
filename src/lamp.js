// Dec 21: LAMP (NWS station guidance, updated hourly with the latest airport reports, radar and lightning). RECORDED ONLY: no book uses it yet.
// Two text files per cycle on NOMADS: hours 1-25 (lavtxt) and 26-38 (lavtxt_ext). Rows used: P01 / P06 = chance of measurable rain
// (0.01 in+) in the 1 h / 6 h ending at the column's UTC hour. Only our airports are kept (.omcache/lamp.json).
import fs from "node:fs";
import path from "node:path";
const H = 3600e3;
const DIR = process.env.OM_CACHE || path.resolve(".omcache");
const FILE = path.join(DIR, "lamp.json");
const BASE = process.env.LAMP_BASE || "https://nomads.ncep.noaa.gov/pub/data/nccf/com/lmp/prod";
const pad = n => String(n).padStart(2, "0");

/** Parse a bulletin file: { KXXX: { issued, p01: {endMs: pct}, p06: {endMs: pct} } } for the wanted stations. ext = hours 26-38 file. */
export function parseLamp(text, wanted, ext = false) {
  const want = new Set(wanted), out = {};
  let cur = null, cols = null;
  for (const line of String(text).split(/\r?\n/)) {
    const h = /^\s*([A-Z0-9]{4})\s.*LAMP.*?(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{2})(\d{2})\s*UTC/.exec(line);
    if (h) {
      cols = null;
      cur = want.has(h[1]) ? (out[h[1]] = { issued: Date.UTC(+h[4], +h[2] - 1, +h[3], +h[5], +h[6]), p01: {}, p06: {} }) : null;
      continue;
    }
    if (!cur) continue;
    const r = /^ ?(UTC|P01|P06)(?=\s|\d)/.exec(line); if (!r) continue;
    if (r[1] === "UTC") {
      cols = [];
      const re = /\d{2}/g; re.lastIndex = r[0].length;
      let m, t = null;
      while ((m = re.exec(line))) {
        if (t == null) {                                   // the first column: first matching hour after the issue time (or after hour 25 in the ext file)
          t = Math.floor((cur.issued + (ext ? 24.5 * H : 0)) / H) * H + H;
          for (let i = 0; i < 24 && new Date(t).getUTCHours() !== +m[0]; i++) t += H;
        } else { t += H; if (new Date(t).getUTCHours() !== +m[0]) { cols = null; break; } }   // hours must run on one by one
        cols.push({ end: m.index + 2, t });
      }
      continue;
    }
    if (!cols) continue;
    const dst = r[1] === "P01" ? cur.p01 : cur.p06;
    for (const c of cols) {
      const s = line.slice(Math.max(r[0].length, c.end - 3), c.end).trim();
      if (/^\d{1,3}$/.test(s) && +s <= 100) dst[c.t] = +s;       // 999 = missing
    }
  }
  return out;
}

/** Chance (%) of 0.01 in+ in [a, b): whole 6-hour periods inside the window use P06, hours left over use the highest P01. null if under 90% covered. */
export function lampChance(L, a, b) {
  if (!L || b <= a) return null;
  const used = [], blocks = [];
  let q = 1, cov = 0;
  for (const [k, p] of Object.entries(L.p06 || {})) { const e = +k, s = e - 6 * H; if (s >= a && e <= b) { q *= 1 - p / 100; used.push([s, e]); cov += 6 * H; } }
  for (const [k, p] of Object.entries(L.p01 || {}).sort((x, y) => x[0] - y[0])) {
    const e = +k, s = e - H; if (e <= a || s >= b || used.some(([x, y]) => s >= x && e <= y)) continue;
    cov += Math.min(e, b) - Math.max(s, a);
    const last = blocks[blocks.length - 1];
    if (last && last.e === s && e - last.s <= 6 * H) { last.e = e; last.p = Math.max(last.p, p); } else blocks.push({ s, e, p });
  }
  if (cov < 0.9 * (b - a)) return null;
  for (const x of blocks) q *= 1 - x.p / 100;
  return Math.round(100 * (1 - q));
}

async function getText(url, fetchFn) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 20000);
  try { const r = await fetchFn(url, { signal: ctl.signal, headers: { "User-Agent": "thaniiuka rain bot (paper trading)" } }); if (!r.ok) throw new Error("HTTP " + r.status); return await r.text(); }
  finally { clearTimeout(t); }
}

/** Newest cycle for our airports; downloads once an hour, waits 10 min after a failed try. */
export async function lampLoad(stations, status, { now = Date.now(), fetchFn = fetch, file = FILE } = {}) {
  if (process.env.LAMP_DISABLE) return null;
  let c = {}; try { c = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) {}
  const save = () => { try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(c)); } catch (e) {} };
  const newest = Math.floor((now - 45 * 60e3) / H) * H + 30 * 60e3;      // the HH:30 cycle is posted about 10-15 min later
  if ((c.cycle || 0) < newest && now - (c.tried || 0) >= 10 * 60e3) {
    c.tried = now; c.err = null;
    for (const cyc of [newest, newest - H]) {
      if (cyc <= (c.cycle || 0)) break;
      const d = new Date(cyc), base = `${BASE}/lmp.${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}/lmp.t${pad(d.getUTCHours())}30z.`;
      try {
        const [t1, t2] = await Promise.all([getText(base + "lavtxt.ascii", fetchFn), getText(base + "lavtxt_ext.ascii", fetchFn).catch(() => "")]);
        const x = parseLamp(t1, stations), y = parseLamp(t2, stations, true);
        if (!Object.keys(x).length) throw new Error("no stations read");
        for (const s of Object.keys(x)) if (y[s] && y[s].issued === x[s].issued) { x[s].p01 = { ...y[s].p01, ...x[s].p01 }; x[s].p06 = { ...y[s].p06, ...x[s].p06 }; }
        c.cycle = cyc; c.data = x; c.err = null; break;
      } catch (e) { c.err = e.message; }
    }
    save();
  }
  const fresh = c.data && now - c.cycle < 4 * H, miss = fresh ? stations.filter(s => !c.data[s]) : [];
  status.lamp = fresh ? `${Object.keys(c.data).length}/${stations.length}, ${Math.round((now - c.cycle) / 60e3)} min old${miss.length ? ", missing " + miss.join(" ") : ""}` : "unavailable" + (c.err ? ": " + c.err : "");
  return fresh ? c.data : null;
}

/* ---- HRRR steadiness: keep every hourly HRRR download for 13 h and compare them over the same window ---- */
export function hrrrRemember(data, now = Date.now(), file = path.join(DIR, "hrrr_runs.json")) {
  let runs = []; try { runs = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) {}
  const slim = Object.fromEntries(Object.entries(data).map(([st, h]) => [st, { time: h.time, precipitation: h.precipitation }]));
  runs = runs.filter(r => now - r.at < 13 * H); runs.push({ at: now, data: slim });
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(runs)); } catch (e) {}
}
export function hrrrRuns(file = path.join(DIR, "hrrr_runs.json")) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { return []; } }
