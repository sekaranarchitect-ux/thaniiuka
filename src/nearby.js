// Upwind airports: every airport weather report in the country, refreshed by NOAA's Aviation Weather Center once a minute
// (aviationweather.gov/data/cache/metars.cache.csv.gz, the latest report from each station). For each of our airports we
// keep the other airports within 150 km and note which report precipitation now and since when. An airport upwind that
// starts reporting rain is the plainest sign the rain is on its way. Only small summaries are saved (.omcache/nearby.json).
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { precipOf } from "./wx.js";

const DIR = process.env.OM_CACHE || path.resolve(".omcache");
const FILE = path.join(DIR, "nearby.json");
const URL_ = process.env.METAR_CACHE_URL || "https://aviationweather.gov/data/cache/metars.cache.csv.gz";
const R_KM = 150;

/** Split one CSV line (fields may be quoted). */
function cells(line) {
  const out = []; let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true; else if (ch === ",") { out.push(cur); cur = ""; } else cur += ch;
  }
  out.push(cur); return out;
}

/** Parse the cache file: [{ id, lat, lon, t (ms), raw }] */
export function parseMetarCsv(text) {
  const lines = String(text).split(/\r?\n/), h = lines.findIndex(l => l.startsWith("raw_text,"));
  if (h < 0) throw new Error("no header line");
  const cols = cells(lines[h]), ix = n => cols.indexOf(n);
  const iRaw = ix("raw_text"), iId = ix("station_id"), iT = ix("observation_time"), iLa = ix("latitude"), iLo = ix("longitude");
  const out = [];
  for (const l of lines.slice(h + 1)) {
    if (!l) continue;
    const c = cells(l), lat = +c[iLa], lon = +c[iLo], t = Date.parse(c[iT]);
    if (!c[iId] || !isFinite(lat) || !isFinite(lon)) continue;
    out.push({ id: c[iId], lat, lon, t: isFinite(t) ? t : null, raw: c[iRaw] });
  }
  return out;
}

export const distKm = (a, b) => {
  const r = Math.PI / 180, dLa = (b.lat - a.lat) * r, dLo = (b.lon - a.lon) * r;
  const x = Math.sin(dLa / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLo / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(x));
};
export const bearing = (a, b) => {
  const r = Math.PI / 180, y = Math.sin((b.lon - a.lon) * r) * Math.cos(b.lat * r);
  const x = Math.cos(a.lat * r) * Math.sin(b.lat * r) - Math.sin(a.lat * r) * Math.cos(b.lat * r) * Math.cos((b.lon - a.lon) * r);
  return (Math.atan2(y, x) / r + 360) % 360;
};
export const angleDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

/**
 * Summarise the reports around each airport. points: station -> {lat, lon}. mem: station -> first-rain time (kept between runs).
 * Returns station -> { n (airports within 150 km reporting in the last 90 min), rain: [{ id, km, brg, kind, intensity, token, ageMin, sinceMin }] }
 */
export function summarise(reports, points, now, mem = {}) {
  const out = {}, fresh = reports.filter(r => r.t && now - r.t <= 90 * 60e3);
  for (const r of fresh) {                                                   // when each station started reporting precipitation
    const p = precipOf(r.raw);
    if (p) { if (!mem[r.id]) mem[r.id] = r.t; } else delete mem[r.id];
  }
  for (const [st, a] of Object.entries(points)) {
    if (!a || a.lat == null) continue;
    let n = 0; const rain = [];
    for (const r of fresh) {
      if (r.id === st || Math.abs(r.lat - a.lat) > 1.5 || Math.abs(r.lon - a.lon) > 2.5) continue;
      const km = distKm(a, r); if (km > R_KM) continue;
      n++;
      const p = precipOf(r.raw); if (!p) continue;
      rain.push({ id: r.id, km: Math.round(km), brg: Math.round(bearing(a, r)), kind: p.kind, intensity: p.intensity, token: p.token,
        ageMin: Math.round((now - r.t) / 60e3), sinceMin: mem[r.id] ? Math.round((now - mem[r.id]) / 60e3) : null });
    }
    rain.sort((x, y) => x.km - y.km);
    out[st] = { n, rain };
  }
  for (const id of Object.keys(mem)) if (now - mem[id] > 12 * 3600e3) delete mem[id];
  return out;
}

/** Fetch the national file at most every 90 seconds; otherwise reuse the last summary. */
export async function nearbyLoad(points, status, now = Date.now()) {
  if (process.env.NEARBY_DISABLE) return null;
  let store = { fetchedAt: 0, t: 0, mem: {}, out: {} };
  try { store = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch (e) {}
  if (now - (store.fetchedAt || 0) >= 90e3) {
    store.fetchedAt = now;
    try {
      const r = await fetch(URL_, { signal: AbortSignal.timeout(30000), headers: { "User-Agent": "rain-paper-bot (research)" } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      let buf = Buffer.from(await r.arrayBuffer());
      if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
      const reports = parseMetarCsv(buf.toString("utf8"));
      store.mem ||= {};
      store.out = summarise(reports, points, now, store.mem); store.t = now;
      status.nearby = `ok: ${reports.length} reports`;
    } catch (e) { status.nearby = "failed: " + String(e.message).slice(0, 80); }
    try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(store)); } catch (e) {}
  } else status.nearby = `cached ${Math.round((now - store.t) / 1000)} s`;
  return now - (store.t || 0) <= 15 * 60e3 ? store.out : null;
}

/** Mark the reports that lie upwind (within 50° of where the rain comes from). */
export function upwind(near, fromDeg) {
  if (!near) return null;
  const rain = near.rain.map(x => ({ ...x, up: fromDeg != null && angleDiff(x.brg, fromDeg) <= 50 }));
  return { n: near.n, rain, upRain: rain.filter(x => x.up).length };
}
