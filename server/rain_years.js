// Dec 23: multi-year training table (runs once in the background on the server). For each of our airports with NBM station guidance, 2022 to now:
// the official NWS daily rain total (trace kept apart) and the NBM (NBS) forecast AS ISSUED the evening before and the same morning.
// Source: Iowa State Mesonet archive, one request at a time. NBS cycles there: 01/07/13/19Z to May 5 2026, 00/06/12/18Z after.
// Output: data/history/rain_years.json.gz, years_status.json. Pieces stay in .omcache/years so it can resume.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { pathToFileURL } from "node:url";
import { CITIES } from "../src/cities.js";
const H = 3600, IEM = "https://mesonet.agron.iastate.edu", OUT = path.resolve("data/history"), TMP = path.resolve(".omcache/years"), Y0 = 2022, UA = { "User-Agent": "rain-paper-bot (research; contact via github)" };
const STATIONS = "KABQ KATL KAUS KBOS KCLE KCLL KCMH KDCA KDEN KDFW KPBI KDTW KEWR KHOU KIND KLAS KLAX KLEX KMCO KMIA KMKE KMSP KMSY KNYC KOKC KORD KPHL KPIT KPVD KSAN KSAT KSDF KSEA KSFO KSGF KSTL KTPA KTTN".split(" ");
const sleep = ms => new Promise(r => setTimeout(r, ms)), iso = t => new Date(t * 1000).toISOString();
const ts = s => Date.parse(String(s).trim().replace(" ", "T").replace(/(\+00(:?00)?|Z)?$/, "Z")) / 1000, num = v => v == null || v.trim() === "" || isNaN(+v) || +v > 900 ? null : +v;
const st = { started: new Date().toISOString(), step: "start", done: 0, errors: [] };
const note = x => { Object.assign(st, x, { at: new Date().toISOString() }); fs.mkdirSync(OUT, { recursive: true }); fs.writeFileSync(path.join(OUT, "years_status.json"), JSON.stringify(st, null, 1)); };
const fail = (w, e) => { if (st.errors.length < 30) st.errors.push(`${w}: ${String(e.message || e).slice(0, 220)}`); };
async function get(url) {
  let last;
  for (let i = 0; i < 6; i++) {
    try { const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(180000) }); if (r.ok) return await r.text(); last = new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 120)}`); if ([400, 404, 422].includes(r.status)) break; } catch (e) { last = e; }
    await sleep(5000 * 2 ** i);
  }
  throw last;
}
/** Official daily totals: { date: inches | "T" }; missing days left out */
export function cliDays(text) {
  const out = {};
  for (const r of JSON.parse(text).results || []) { const v = String(r.precip ?? "").trim(); if (!r.valid || v === "" || /^M/i.test(v)) continue; if (/^T/i.test(v) || (+v > 0 && +v < 0.005)) out[r.valid] = "T"; else if (!isNaN(+v)) out[r.valid] = +(+v).toFixed(2); }
  return out;
}
/** NBS CSV -> Map(run ts -> [[period end, P06, Q06, mean temp F, mean wind kt, highest snow chance]]) for the cycles used */
export function runs(text) {
  const L = String(text).trim().split(/\r?\n/).filter(l => !l.startsWith("#")), h = (L[0] || "").split(",").map(s => s.trim().toLowerCase()), i = n => h.indexOf(n);
  const [iR, iF, iP, iQ, iT, iW, iS] = ["runtime", "ftime", "p06", "q06", "tmp", "wsp", "psn"].map(i); if (iR < 0 || iF < 0 || iP < 0) throw new Error("unexpected columns: " + (L[0] || "").slice(0, 150));
  const by = new Map();
  for (const l of L.slice(1)) { const c = l.split(","), r = ts(c[iR]), f = ts(c[iF]); if (!r || !f || f - r > 48 * H) continue; if (!by.has(r)) by.set(r, []); by.get(r).push([f, num(c[iP]), num(c[iQ] ?? ""), num(c[iT] ?? ""), num(c[iW] ?? ""), num(c[iS] ?? "")]); }
  const avg = v => { v = v.filter(x => x != null); return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : null; }, out = new Map();
  for (const [r, rows] of by) out.set(r, rows.filter(x => x[1] != null && x[1] <= 100).map(x => { const n = rows.filter(y => y[0] > x[0] - 6 * H && y[0] <= x[0]), s = n.map(y => y[5]).filter(v => v != null); return [x[0], x[1], x[2], avg(n.map(y => y[3])), avg(n.map(y => y[4])), s.length ? Math.max(...s) : null]; }));
  return out;
}
export const stdOffset = tz => { const d = new Date(Date.UTC(2026, 0, 15, 12)), p = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", hour: "numeric", day: "numeric" }).formatToParts(d), g = k => +p.find(x => x.type === k).value; return (g("hour") - 12 + (g("day") - 15) * 24) * H; };
/** 6-hour periods with at least 3 h inside [a, b): [P06, Q06, temp, wind, snow chance]; null when fewer than 3 */
export function periods(rows, a, b) { const v = (rows || []).filter(x => Math.min(x[0], b) - Math.max(x[0] - 6 * H, a) >= 3 * H).sort((x, y) => x[0] - y[0]).map(x => x.slice(1)); return v.length < 3 ? null : v; }
/** One station's table rows: [date, official, evening periods, morning periods, evening periods from the run 6 h earlier, morning periods from the run 12 h earlier] */
export function table(cli, R, off) {
  const pick = (...t) => { for (const x of t) if (R.has(x)) return R.get(x); return null; }, out = [];
  for (const d of Object.keys(cli).sort()) {
    const z = Date.parse(d + "T00:00:00Z") / 1000, a = z - off, b = a + 24 * H, t = z + 14 * H, m = Math.max(a, t);
    const eve = periods(pick(z - 6 * H, z - 5 * H), a, b), morn = periods(pick(z + 12 * H, z + 13 * H), m, b); if (!eve && !morn) continue;
    out.push([d, cli[d], eve, morn, periods(pick(z - 12 * H, z - 11 * H), a, b), periods(pick(z, z + H), m, b)]);
  }
  return out;
}
async function main() {
  fs.mkdirSync(TMP, { recursive: true }); const now = new Date(), Y1 = now.getUTCFullYear(), rows = {}; note({ step: "running", total: STATIONS.length });
  for (const s of STATIONS) {
    const f = path.join(TMP, s + ".json"), c = CITIES.find(x => x.station === (s === "KPBI" ? "KDJT" : s));
    try { rows[s] = JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) {
      const cli = {}, R = new Map(); let bad = 0;
      for (let y = Y0; y <= Y1; y++) {
        try { Object.assign(cli, cliDays(await get(`${IEM}/json/cli.py?station=${s}&year=${y}`))); } catch (e) { bad++; fail(`CLI ${s} ${y}`, e); } await sleep(1500);
        for (const [m0, m1] of [["01-01", "07-01"], ["07-01", "12-31"]]) {
          const e1 = m1 === "12-31" ? `${y + 1}-01-01` : `${y}-${m1}`; if (`${y}-${m0}` > now.toISOString().slice(0, 10)) continue;
          try { for (const [k, v] of runs(await get(`${IEM}/cgi-bin/request/mos.py?station=${s}&model=NBS&sts=${y}-${m0}T00:00Z&ets=${e1}T00:00Z&format=csv`))) R.set(k, v); } catch (e) { bad++; fail(`NBS ${s} ${y}-${m0}`, e); } await sleep(2500);
        }
        note({ now: `${s} ${y}` });
      }
      const t = table(cli, R, stdOffset(c.tz)); if (!t.length) { fail(s, "no usable days"); continue; }
      rows[s] = t; if (!bad) fs.writeFileSync(f, JSON.stringify(t));
    }
    note({ done: Object.keys(rows).length, days: Object.values(rows).reduce((n, v) => n + v.length, 0) });
  }
  fs.writeFileSync(path.join(OUT, "rain_years.json.gz"), zlib.gzipSync(JSON.stringify({ built: new Date().toISOString(), fields: ["P06", "Q06", "temp F", "wind kt", "snow %"], rows }), { level: 9 }));
  note({ step: "done", bytes: fs.statSync(path.join(OUT, "rain_years.json.gz")).size });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { fail("stopped", e); note({ step: "failed" }); process.exit(1); });
