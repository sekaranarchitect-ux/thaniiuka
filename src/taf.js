// Dec 21: airport forecasts written by NWS forecasters (TAF), plus how long precipitation has been reported today. RECORDED ONLY, no bets.
import fs from "node:fs";
import path from "node:path";
import { precipOf } from "./wx.js";
const H = 3600e3, DIR = process.env.OM_CACHE || path.resolve(".omcache"), FILE = path.join(DIR, "taf.json");
const ms = v => v == null ? null : typeof v === "number" ? (v < 1e11 ? v * 1000 : v) : Date.parse(v) || null;

/** One decoded TAF -> { issued, from, to, parts: [{ s, e, type: main|maybe, kind, intensity }] } (only parts with precipitation) */
export function tafParts(t) {
  const parts = [];
  for (const f of t.fcsts || []) {
    const s = ms(f.timeFrom), e = ms(f.timeTo), p = precipOf(f.wxString); if (s == null || e == null || !p) continue;
    parts.push({ s, e, type: /TEMPO|PROB/i.test(f.fcstChange || "") || f.probability ? "maybe" : "main", kind: p.kind, intensity: p.intensity });
  }
  return { issued: ms(t.issueTime), from: ms(t.validTimeFrom), to: ms(t.validTimeTo), parts };
}
/** Over [a, b): share of the window the TAF covers, hours with precipitation in the main forecast and in TEMPO/PROB groups, and the kinds */
export function tafWindow(t, a, b) {
  if (!t || b <= a || t.from == null || t.to == null) return null;
  const cov = Math.max(0, Math.min(t.to, b) - Math.max(t.from, a)) / (b - a); if (cov <= 0) return null;
  const hrs = type => { let n = 0; for (let x = a; x < b; x += H / 4) if (t.parts.some(p => p.type === type && p.s <= x && p.e > x)) n += 0.25; return n; };
  const inn = t.parts.filter(p => p.e > a && p.s < b);
  return { cov: Math.round(cov * 100), main: hrs("main"), maybe: hrs("maybe"), wx: [...new Set(inn.map(p => (p.intensity === "moderate" ? "" : p.intensity + " ") + p.kind))].join("/") || null };
}
export async function tafLoad(stations, status, { now = Date.now(), fetchFn = fetch, file = FILE } = {}) {
  if (process.env.TAF_DISABLE) return null;
  let c = {}; try { c = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) {}
  if (now - (c.tried || 0) >= 20 * 60e3) {
    c.tried = now;
    try {
      const r = await fetchFn(`https://aviationweather.gov/api/data/taf?ids=${stations.join(",")}&format=json`, { signal: AbortSignal.timeout(20000), headers: { "User-Agent": "thaniiuka rain bot (paper trading)" } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const out = {}; for (const t of await r.json()) { const p = tafParts(t); if (stations.includes(t.icaoId) && (!out[t.icaoId] || p.issued > out[t.icaoId].issued)) out[t.icaoId] = p; }
      if (!Object.keys(out).length) throw new Error("no TAFs read");
      c.data = out; c.at = now; c.err = null;
    } catch (e) { c.err = e.message; }
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(c)); } catch (e) {}
  }
  const ok = c.data && now - c.at < 6 * H;
  status.taf = ok ? `${Object.keys(c.data).length}/${stations.length}` : "unavailable" + (c.err ? ": " + c.err : "");
  return ok ? c.data : null;
}
/** Clock hours since startMs in which an airport report showed precipitation, and whether all of it was light */
export function wetHours(reports, startMs, now) {
  const hrs = new Set(); let light = true, any = false;
  for (const r of reports || []) {
    const t = r.obsTime * 1000; if (t < startMs || t > now) continue;
    any = true; const p = precipOf(r.rawOb); if (!p) continue;
    hrs.add(Math.floor(t / H)); if (p.intensity !== "light") light = false;
  }
  return any ? { hours: hrs.size, light: hrs.size ? light : null } : null;
}
export const windKt = raw => { const m = /\s(?:\d{3}|VRB)(\d{2,3})(?:G\d{2,3})?KT\b/.exec(String(raw || "")); return m ? +m[1] : null; };
