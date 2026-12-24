// Dec 21: NBM station text guidance (NBS), read from NOAA. The July-December 2026 history test (server/rain_history.js) used the Iowa State
// archive of the same bulletins. Used by the paper books X_nbm_dry and X_morning_gap.
import fs from "node:fs";
import path from "node:path";
const H = 3600e3, DIR = process.env.OM_CACHE || path.resolve(".omcache"), FILE = path.join(DIR, "nbs2.json");
/** NBS text file (all US stations) -> { KXXX: { run, rows: [[end ms, p06, q06 in 1/100 in]] } } for the wanted airports */
export function parseNbs(text, wanted) {
  const want = new Set(wanted), out = {}, S = String(text); let cur = null, cols = null, pos = 0;
  while (pos < S.length) {
    let e = S.indexOf("\n", pos); if (e < 0) e = S.length; const line = S.slice(pos, e); pos = e + 1;
    if (line.includes("NBS GUIDANCE")) {
      const h = /^\s*(\S+)\s+NBM.*GUIDANCE\s+(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{2})(\d{2})\s*UTC/.exec(line); cols = null;
      cur = h && want.has(h[1]) ? (out[h[1]] = { run: Date.UTC(+h[4], +h[2] - 1, +h[3], +h[5], +h[6]), rows: [] }) : null; continue;
    }
    if (!cur) continue;
    const lab = line.slice(1, 4);
    if (lab === "FHR") { cols = []; const re = /\d+/g; re.lastIndex = 4; let m; while ((m = re.exec(line))) cols.push([m.index + m[0].length, +m[0]]); }
    else if (cols && (lab === "P06" || lab === "Q06")) for (const [end, h] of cols) {
      const v = line.slice(Math.max(4, end - 3), end).trim(); if (!/^\d{1,3}$/.test(v) || (lab === "P06" && +v > 100)) continue;
      const t = cur.run + h * H, r = cur.rows.find(x => x[0] === t);
      if (lab === "P06") cur.rows.push([t, +v, null]); else if (r && +v < 900) r[2] = +v;
    }
  }
  for (const k of Object.keys(out)) if (!out[k].rows.length) delete out[k];
  return out;
}
/** Same sum as the history test: 6-hour periods with at least 3 h inside [a, b), chances combined, amounts added (in). Needs 3 periods, or all of a short window. */
export function nbsWindow(x, a, b) {
  if (!x) return null;
  let q = 1, n = 0, amt = 0, any = false, hi = 0;
  for (const [f, p, q6] of x.rows) { if (Math.min(f, b) - Math.max(f - 6 * H, a) < 3 * H) continue; q *= 1 - p / 100; n++; hi = Math.max(hi, p); if (q6 != null) { amt += q6; any = true; } }
  return n < 3 ? null : { p: Math.round(1000 * (1 - q)) / 10, amt: any ? amt / 100 : null, run: x.run, hi };
}
export async function nbsLoad(stations, status, { now = Date.now(), fetchFn = fetch, file = FILE } = {}) {
  if (process.env.NBS_DISABLE) return null;
  let c = {}; try { c = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) {}
  const want = Math.floor((now - 60 * 60e3) / (6 * H)) * 6 * H;                       // 00/06/12/18Z runs, out a little over an hour later
  if ((c.newest || 0) < want && now - (c.tried || 0) >= 4 * 60e3) {
    c.tried = now;
    const d = new Date(want), p2 = n => String(n).padStart(2, "0"), hh = p2(d.getUTCHours());
    try {
      const r = await fetchFn(`https://nomads.ncep.noaa.gov/pub/data/nccf/com/blend/prod/blend.${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}/${hh}/text/blend_nbstx.t${hh}z`, { signal: AbortSignal.timeout(45000), headers: { "User-Agent": "thaniiuka rain bot (paper trading)" } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const x = parseNbs(await r.text(), stations); if (!Object.keys(x).length) throw new Error("no airports read");
      c = { data: x, newest: want, gotAt: now, tried: now, err: null };
    } catch (e) { c.err = e.message; }
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(c)); } catch (e) {}
  }
  if (!c.data || !c.newest || now - c.newest > 14 * H) { status.nbs = "unavailable" + (c.err ? ": " + c.err : ""); return null; }
  status.nbs = `${Object.keys(c.data).length}/${stations.length}, run ${new Date(c.newest).toISOString().slice(5, 13)}Z, read ${Math.round((c.gotAt - c.newest) / 60e3)} min after${c.err ? " (last try: " + c.err + ")" : ""}`;
  return c.data;
}
