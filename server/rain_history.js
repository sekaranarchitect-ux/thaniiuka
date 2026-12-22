// Dec 21: one-time history builder (runs in the background on the server). Collects, for every settled Kalshi daily rain market since
// July 2026: Kalshi's result and hourly YES bid/ask (public API), and the NBM (NBS) and LAMP (LAV) station guidance AS ISSUED from the
// Iowa State Mesonet archive. Output: data/history/rain_history.json.gz + status.json. Pieces are kept in .omcache/history so it can resume.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { pathToFileURL } from "node:url";
import { KALSHI, kalDate } from "../src/sources.js";
import { CITIES, cityFromText } from "../src/cities.js";
const H = 3600, FROM = process.env.HIST_FROM || "2026-07-01", IEM = "https://mesonet.agron.iastate.edu/cgi-bin/request/mos.py";
const OUT = path.resolve("data/history"), TMP = path.resolve(".omcache/history");
const sleep = ms => new Promise(r => setTimeout(r, ms)), UA = { "User-Agent": "rain-paper-bot (research; contact via github)" };
const st = { started: new Date().toISOString(), step: "start", errors: [] };
const note = x => { Object.assign(st, x, { at: new Date().toISOString() }); fs.mkdirSync(OUT, { recursive: true }); fs.writeFileSync(path.join(OUT, "status.json"), JSON.stringify(st, null, 1)); };
const fail = (w, e) => { if (st.errors.length < 25) st.errors.push(`${w}: ${String(e.message || e).slice(0, 260)}`); };
async function get(url, kind = "json", tries = 5) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(120000) });
      if (r.ok) return kind === "json" ? await r.json() : await r.text();
      last = Object.assign(new Error(`HTTP ${r.status} ${(await r.text()).slice(0, 160)}`), { status: r.status });
      if (r.status === 404 || r.status === 400 || r.status === 422) break;
    } catch (e) { last = e; }
    await sleep(2000 * 2 ** i);
  }
  throw last;
}
const c100 = (o, k) => { const d = o && (o[k + "_dollars"] ?? o[k]); if (d == null || d === "") return null; const v = parseFloat(d); return isNaN(v) ? null : /\./.test(String(d)) || o[k + "_dollars"] != null ? Math.round(v * 100) : v; };
/** candles -> [[end_ts, yes bid, yes ask]] (closing quotes of each hour) */
export const quotes = cs => (cs || []).map(c => [c.end_period_ts, c100(c.yes_bid, "close"), c100(c.yes_ask, "close")]).filter(x => x[1] != null || x[2] != null);

/** MOS CSV -> { runtime ISO: [[valid ts, p06, p12, q06|null]] } for the wanted run hours, only rows with a 6-hour chance, up to 60 h ahead */
export function mosRows(text, hours) {
  const L = String(text).trim().split(/\r?\n/).filter(l => !l.startsWith("#")), head = (L[0] || "").split(",").map(s => s.trim().toLowerCase()), ix = n => head.indexOf(n);
  const iR = ix("runtime"), iF = ix("ftime"), i6 = ix("p06"), i12 = ix("p12"), iQ = ix("q06");
  if (iR < 0 || iF < 0 || i6 < 0) throw new Error("unexpected columns: " + (L[0] || "").slice(0, 200));
  const ts = s => Date.parse(String(s).trim().replace(" ", "T").replace(/(\+00(:?00)?|Z)?$/, "Z")) / 1000, num = v => v == null || v.trim() === "" || isNaN(+v) || +v > 900 ? null : +v, out = {};
  for (const l of L.slice(1)) {
    const c = l.split(","), r = ts(c[iR]), f = ts(c[iF]), p = num(c[i6]);
    if (!r || !f || p == null || p > 100 || f - r > 60 * H || !hours.includes(new Date(r * 1000).getUTCHours())) continue;
    (out[new Date(r * 1000).toISOString().slice(0, 16)] ||= []).push([f, p, i12 >= 0 ? num(c[i12]) : null, iQ >= 0 ? num(c[iQ]) : null]);
  }
  return out;
}
const cached = async (name, fn) => { const f = path.join(TMP, name); try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) {} const v = await fn(); fs.writeFileSync(f, JSON.stringify(v)); return v; };

async function main() {
  fs.mkdirSync(TMP, { recursive: true }); note({ step: "listing markets" });
  const raw = {};
  const list = async (label, base) => {
    let cursor = "", n = 0;
    for (let p = 0; p < 60; p++) {
      const j = await get(`${base}&limit=1000${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`);
      for (const m of j.markets || []) { raw[m.ticker] = { ...m, hist: label === "historical" }; n++; }
      cursor = j.cursor; if (!cursor || !(j.markets || []).length) break; await sleep(250);
    }
    st[label + "_markets"] = n;
  };
  try { await list("historical", `${KALSHI}/historical/markets?series_ticker=KXRAIN`); } catch (e) { fail("historical list", e); }
  try { await list("settled", `${KALSHI}/markets?series_ticker=KXRAIN&status=settled`); } catch (e) { fail("settled list", e); }
  const byCity = Object.fromEntries(CITIES.map(c => [c.city, c])), mk = [], unknown = {};
  for (const m of Object.values(raw)) {
    const date = kalDate(m), res = String(m.result || "").toLowerCase(), city = cityFromText([m.yes_sub_title, m.subtitle, m.title].filter(Boolean).join(" "));
    if (!date || date < FROM || !["yes", "no"].includes(res)) continue;
    if (!city || !byCity[city]) { const n = m.yes_sub_title || m.ticker; unknown[n] = (unknown[n] || 0) + 1; continue; }
    if (+(m.floor_strike || 0) > 0.005) continue;
    mk.push({ t: m.ticker, city, st: byCity[city].station, tz: byCity[city].tz, date, y: res === "yes" ? 1 : 0, val: m.expiration_value ?? null, hist: m.hist, trace: null });
  }
  mk.sort((a, b) => a.date.localeCompare(b.date));
  note({ step: "prices", markets: mk.length, first: mk[0] && mk[0].date, last: mk.length && mk[mk.length - 1].date, unknown });
  // prices: the 100-at-a-time call first, then the historical call for whatever it did not return
  const q = {}, win = d => { const t = Date.parse(d + "T00:00:00Z") / 1000; return [t - 24 * H, t + 34 * H]; };
  const days = [...new Set(mk.map(m => m.date))];
  for (const d of days) {
    const ms = mk.filter(m => m.date === d), [a, b] = win(d);
    try {
      const got = await cached(`px-${d}.json`, async () => {
        const o = {};
        for (let i = 0; i < ms.length; i += 90) {
          try { const j = await get(`${KALSHI}/markets/candlesticks?market_tickers=${ms.slice(i, i + 90).map(m => m.t).join(",")}&start_ts=${a}&end_ts=${b}&period_interval=60`); for (const x of j.markets || []) { const v = quotes(x.candlesticks); if (v.length) o[x.market_ticker] = v; } } catch (e) { fail("batch " + d, e); }
          await sleep(250);
        }
        for (const m of ms.filter(m => !o[m.t])) {
          try { const j = await get(`${KALSHI}/historical/markets/${m.t}/candlesticks?start_ts=${a}&end_ts=${b}&period_interval=60`, "json", 4); const v = quotes(j.candlesticks); if (v.length) o[m.t] = v; } catch (e) { fail("hist " + m.t, e); }
          await sleep(150);
        }
        if (!Object.keys(o).length) throw new Error("no prices for " + d);
        return o;
      });
      Object.assign(q, got);
    } catch (e) { fail("prices " + d, e); }
    note({ priced: Object.keys(q).length });
  }
  // forecasts as issued, one airport at a time
  note({ step: "forecasts" });
  const mos = {}, stations = [...new Set(mk.map(m => m.st))], end = new Date(Date.now() + 86400e3).toISOString().slice(0, 10);
  const start = new Date(Date.parse((mk[0] ? mk[0].date : FROM) + "T00:00:00Z") - 2 * 86400e3).toISOString().slice(0, 10);
  let bad = 0;
  for (const s of stations) for (const [model, hours] of [["NBS", [0, 12, 18]], ["LAV", [0, 12, 18]]]) {
    if (bad >= 6 && !Object.keys(mos).length) break;                                    // wrong address: stop asking
    try {
      const v = await cached(`mos-${s}-${model}.json`, async () => { const t = await get(`${IEM}?station=${s}&model=${model}&sts=${start}T00:00Z&ets=${end}T00:00Z&format=csv`, "text", 3); const r = mosRows(t, hours); if (!Object.keys(r).length) throw new Error("no rows: " + t.slice(0, 160)); return r; });
      (mos[s] ||= {})[model] = v;
    } catch (e) { bad++; fail(`${model} ${s}`, e); }
    note({ forecasts: Object.keys(mos).length + "/" + stations.length }); await sleep(1500);
  }
  const out = { built: new Date().toISOString(), markets: mk.map(m => ({ ...m, q: q[m.t] || [] })), mos };
  fs.writeFileSync(path.join(OUT, "rain_history.json.gz"), zlib.gzipSync(JSON.stringify(out), { level: 9 }));
  note({ step: "done", bytes: fs.statSync(path.join(OUT, "rain_history.json.gz")).size });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { fail("stopped", e); note({ step: "failed" }); process.exit(1); });
