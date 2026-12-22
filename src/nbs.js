// Dec 21: NBM station text guidance (NBS) from the Iowa State Mesonet: the same source as the July-December 2026 history test
// (server/rain_history.js). Used by the paper books X_nbm_dry and X_morning_gap.
import fs from "node:fs";
import path from "node:path";
const H = 3600e3, DIR = process.env.OM_CACHE || path.resolve(".omcache"), FILE = path.join(DIR, "nbs.json");
const ts = s => Date.parse(String(s).trim().replace(" ", "T").replace(/(\+00(:?00)?|Z)?$/, "Z")), num = v => v == null || v.trim() === "" || isNaN(+v) || +v > 900 ? null : +v;
/** CSV -> { KXXX: { run, rows: [[end ms, p06, q06]] } }, the newest run per airport */
export function parseNbs(text) {
  const L = String(text).trim().split(/\r?\n/).filter(l => !l.startsWith("#")), h = (L[0] || "").split(",").map(s => s.trim().toLowerCase()), ix = n => h.indexOf(n), out = {};
  const iS = ix("station"), iR = ix("runtime"), iF = ix("ftime"), i6 = ix("p06"), iQ = ix("q06");
  if ([iS, iR, iF, i6].some(i => i < 0)) throw new Error("unexpected columns: " + (L[0] || "").slice(0, 120));
  for (const l of L.slice(1)) {
    const c = l.split(","), s = String(c[iS]).trim(), r = ts(c[iR]), f = ts(c[iF]), p = num(c[i6]); if (!s || !r || !f || p == null || p > 100) continue;
    if (!out[s] || r > out[s].run) out[s] = { run: r, rows: [] };
    if (r === out[s].run) out[s].rows.push([f, p, iQ >= 0 ? num(c[iQ]) : null]);
  }
  return out;
}
/** Same sum as the history test: 6-hour periods with at least 3 h inside [a, b), chances combined, amounts added (in). Needs 3 periods, or all of a short window. */
export function nbsWindow(x, a, b) {
  if (!x) return null;
  let q = 1, n = 0, amt = 0, any = false;
  for (const [f, p, q6] of x.rows) { if (Math.min(f, b) - Math.max(f - 6 * H, a) < 3 * H) continue; q *= 1 - p / 100; n++; if (q6 != null) { amt += q6; any = true; } }
  return n < 3 ? null : { p: Math.round(1000 * (1 - q)) / 10, amt: any ? amt / 100 : null, run: x.run };
}
export async function nbsLoad(stations, status, { now = Date.now(), fetchFn = fetch, file = FILE } = {}) {
  if (process.env.NBS_DISABLE) return null;
  let c = {}; try { c = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) {}
  const want = Math.floor((now - 65 * 60e3) / (6 * H)) * 6 * H;                       // 00/06/12/18Z runs, out a little over an hour later
  const have = c.data ? Math.min(...Object.values(c.data).map(x => x.run)) : 0;
  if (have < want && now - (c.tried || 0) >= 5 * 60e3) {
    c.tried = now;
    try {
      const r = await fetchFn(`https://mesonet.agron.iastate.edu/api/1/mos.txt?${stations.map(s => "station=" + s).join("&")}&model=NBS`, { signal: AbortSignal.timeout(25000), headers: { "User-Agent": "rain-paper-bot (research; contact via github)" } });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const d = parseNbs(await r.text()); if (!Object.keys(d).length) throw new Error("no rows");
      c.data = d; c.err = null; const nr = Math.max(...Object.values(d).map(x => x.run)); if (nr !== c.newest) { c.newest = nr; c.gotAt = now; }
    } catch (e) { c.err = e.message; }
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(c)); } catch (e) {}
  }
  if (!c.data) { status.nbs = "unavailable" + (c.err ? ": " + c.err : ""); return null; }
  status.nbs = `${Object.keys(c.data).length}/${stations.length}, run ${new Date(c.newest).toISOString().slice(5, 13)}Z arrived after ${Math.round((c.gotAt - c.newest) / 60e3)} min${c.err ? " (last try: " + c.err + ")" : ""}`;
  return c.data;
}
