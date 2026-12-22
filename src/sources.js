// Data sources. Everything here is public and needs no login.
import { hrrrRemember } from "./lamp.js";
import fs from "node:fs";
import path from "node:path";
import { getJson, pool, MM } from "./util.js";
import { CITIES, CLI_LOCS, cityFromText } from "./cities.js";

/* ---------------- Kalshi (public market data) ---------------- */
export const KALSHI = process.env.KALSHI_API || "https://api.elections.kalshi.com/trade-api/v2";
const MON = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
export function kalDate(m) {                       // event tickers end in -26DEC06 (year, month, day)
  const x = /-(\d{2})([A-Z]{3})(\d{2})(?:-|$)/.exec(String(m.event_ticker || m.ticker || ""));
  return x && MON[x[2]] ? `20${x[1]}-${String(MON[x[2]]).padStart(2, "0")}-${x[3]}` : null;
}
const cents = (m, k) => { const d = m[k + "_dollars"]; if (d != null && d !== "") return Math.round(parseFloat(d) * 100); const v = m[k]; return v == null ? null : +v; };

// Dec 21: Kalshi now sends counts as text fields ending in _fp ("1234.00"); the old plain fields are empty
export const count = (m, k) => { const v = m[k + "_fp"] ?? m[k]; return v == null || v === "" || isNaN(+v) ? null : Math.round(+v); };

async function marketsOfSeries(series) {
  const out = []; let cursor = "";
  for (let page = 0; page < 10; page++) {
    const j = await getJson(`${KALSHI}/markets?series_ticker=${encodeURIComponent(series)}&status=open&limit=1000${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`);
    out.push(...(j.markets || []));
    cursor = j.cursor; if (!cursor || !(j.markets || []).length) break;
  }
  return out;
}
// Returns { "City|YYYY-MM-DD": { ticker, yesBid, yesAsk, noBid, noAsk, last, strike } } for the lowest-strike ("any rain") market
export async function kalshiMarkets(status) {
  const raw = [];
  // 1) the daily "Where will it rain?" series (one event per day, one market per city)
  for (const s of ["KXRAIN"]) { try { raw.push(...await marketsOfSeries(s)); } catch (e) { status.kalshi_err = String(e.message); } }
  // 2) any per-city rain series (older layout), found from the series list
  try {
    const j = await getJson(`${KALSHI}/series?category=${encodeURIComponent("Climate and Weather")}`);
    const per = (j.series || []).filter(x => /rain|precip/i.test((x.title || "") + " " + (x.ticker || "")) && x.ticker !== "KXRAIN" &&
      !/snow|month|week|year|season|total/i.test(x.title || "") && cityFromText(x.title));
    const res = await pool(per, 4, s => marketsOfSeries(s.ticker).then(ms => ms.map(m => ({ ...m, _seriesCity: cityFromText(s.title) }))));
    res.forEach(r => { if (Array.isArray(r)) raw.push(...r); });
  } catch (e) { /* series list is optional */ }
  const best = {};
  for (const m of raw) {
    const city = m._seriesCity || cityFromText([m.yes_sub_title, m.subtitle, m.title, m.no_sub_title].filter(Boolean).join(" "));
    const date = kalDate(m);
    if (!city || !date) continue;
    const strike = m.floor_strike == null ? 0 : +m.floor_strike;
    const yesBid = cents(m, "yes_bid"), yesAsk = cents(m, "yes_ask");
    let noBid = cents(m, "no_bid"), noAsk = cents(m, "no_ask");
    if (noAsk == null && yesBid != null) noAsk = 100 - yesBid;
    if (noBid == null && yesAsk != null) noBid = 100 - yesAsk;
    const k = city + "|" + date;
    if (!best[k] || strike < best[k].strike) best[k] = { city, date, ticker: m.ticker, strike, yesBid, yesAsk, noBid, noAsk, last: cents(m, "last_price"), volume: count(m, "volume"), openInt: count(m, "open_interest") };
  }
  status.kalshi = `${Object.keys(best).length} city-day markets from ${raw.length} listed`;
  return best;
}

// Order book for one market. Kalshi lists only BIDS for each side: YES bids and NO bids, as [price in cents, shares].
// A YES ask at p is the same as a NO bid at 100 - p, so asks are built from the other side's bids.
export async function orderBook(ticker) {
  const j = await getJson(`${KALSHI}/markets/${encodeURIComponent(ticker)}/orderbook?depth=20`, { tries: 2, timeout: 15000 });
  const ob = j.orderbook || j.orderbook_fp || {};
  const side = k => {
    const raw = ob[k] || ob[k + "_dollars"] || [];
    return raw.map(l => Array.isArray(l) ? [/\./.test(String(l[0])) ? Math.round(parseFloat(l[0]) * 100) : +l[0], +l[1]] : [+l.price, +l.count])
      .filter(l => l[0] > 0 && l[0] < 100 && l[1] > 0);
  };
  const yesBids = side("yes").sort((a, b) => b[0] - a[0]), noBids = side("no").sort((a, b) => b[0] - a[0]);
  return {
    yesBids, noBids,
    yesAsks: noBids.map(([p, q]) => [100 - p, q]).sort((a, b) => a[0] - b[0]),
    noAsks: yesBids.map(([p, q]) => [100 - p, q]).sort((a, b) => a[0] - b[0])
  };
}

/* ---------------- NWS forecast grid (chance + amount) ---------------- */
function parseDur(s) {
  const m = /P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?/.exec(s || "") || [];
  return ((+m[1] || 0) * 24 + (+m[2] || 0)) * 3600e3 + (+m[3] || 0) * 60e3;
}
const gridSeries = (prop, k = 1) => ((prop && prop.values) || []).map(v => {
  const [st, du] = String(v.validTime).split("/"); const s = new Date(st).getTime();
  return { s, e: s + parseDur(du), v: v.value == null ? null : v.value * k, p: v.value };
});
export async function nwsGrids(cache, status) {
  let ok = 0;
  const res = await pool(CITIES, 6, async c => {
    let meta = cache.grid[c.station];
    if (!meta || !meta.url) {
      const st = await getJson(`https://api.weather.gov/stations/${c.station}`);
      const [lon, lat] = st.geometry.coordinates;
      const pt = await getJson(`https://api.weather.gov/points/${lat.toFixed(4)},${lon.toFixed(4)}`);
      meta = cache.grid[c.station] = { lat, lon, url: pt.properties.forecastGridData };
    }
    // NWS updates its grid about hourly: reuse a copy for up to 10 minutes so a 1-minute server loop stays polite
    const gfile = path.join(OM_DIR, "grid-" + c.station + ".json");
    let g = null;
    try { const x = JSON.parse(fs.readFileSync(gfile, "utf8")); if (Date.now() - x.at < (+process.env.GRID_MAX_AGE_MIN || 10) * 60e3) g = x.g; } catch (e) {}
    if (!g) {
      g = await getJson(meta.url);
      try { fs.mkdirSync(OM_DIR, { recursive: true }); fs.writeFileSync(gfile, JSON.stringify({ at: Date.now(), g: { properties: { probabilityOfPrecipitation: g.properties.probabilityOfPrecipitation, quantitativePrecipitation: g.properties.quantitativePrecipitation } } })); } catch (e) {}
    }
    const qp = g.properties.quantitativePrecipitation || {};
    const k = /mm/.test(qp.uom || "wmoUnit:mm") ? 1 / MM : 1;
    ok++;
    return { pop: gridSeries(g.properties.probabilityOfPrecipitation), qpf: gridSeries(qp, k) };
  });
  status.nws = `${ok}/${CITIES.length}`;
  const out = {}; CITIES.forEach((c, i) => { if (res[i] && !res[i].error) out[c.station] = res[i]; });
  return out;
}

/* ---------------- Open-Meteo models (one request per model for all cities) ---------------- */
const OM = [
  { id: "nbm", host: "https://api.open-meteo.com/v1/forecast", models: ["ncep_nbm_conus"], vars: "precipitation,precipitation_probability", conus: true },
  { id: "hrrr", host: "https://api.open-meteo.com/v1/forecast", models: ["ncep_hrrr_conus", "gfs_hrrr"], vars: "precipitation", conus: true },
  { id: "gefs", host: "https://ensemble-api.open-meteo.com/v1/ensemble", models: ["gfs025", "ncep_gefs025", "gfs_seamless"], vars: "precipitation" },
  { id: "ecens", host: "https://ensemble-api.open-meteo.com/v1/ensemble", models: ["ecmwf_ifs025", "ecmwf_ifs025_ensemble"], vars: "precipitation" }
];
// Open-Meteo allows about 10,000 location-calls a day, so model data is reused for up to an hour (GitHub Actions cache keeps the folder between runs)
const OM_DIR = process.env.OM_CACHE || path.resolve(".omcache");
const OM_MAX_AGE = 55 * 60e3;
function omCached(id) { try { const x = JSON.parse(fs.readFileSync(path.join(OM_DIR, id + ".json"), "utf8")); return Date.now() - x.at < OM_MAX_AGE ? x.data : null; } catch (e) { return null; } }
function omSave(id, data) { try { fs.mkdirSync(OM_DIR, { recursive: true }); fs.writeFileSync(path.join(OM_DIR, id + ".json"), JSON.stringify({ at: Date.now(), data })); } catch (e) {} }
export async function openMeteo(cache, status) {
  const locs = CITIES.map(c => cache.grid[c.station]).map(m => m && m.lat != null ? m : null);
  const all = locs.map((l, i) => l ? i : -1).filter(i => i >= 0);
  const conus = all.filter(i => locs[i].lat > 24 && locs[i].lat < 50 && locs[i].lon > -125.5 && locs[i].lon < -66);   // NBM/HRRR cover the lower 48 only
  const out = {};
  for (const set of OM) {
    out[set.id] = {};
    const idx = set.conus ? conus : all;
    const lat = idx.map(i => locs[i].lat.toFixed(3)).join(","), lon = idx.map(i => locs[i].lon.toFixed(3)).join(",");
    const hit = process.env.OM_NO_CACHE ? null : omCached(set.id);
    if (hit) { out[set.id] = hit; status[set.id] = "cached"; continue; }
    for (const m of set.models) {
      try {
        const j = await getJson(`${set.host}?latitude=${lat}&longitude=${lon}&hourly=${set.vars}&timeformat=unixtime&timezone=GMT&forecast_days=3&past_days=1&models=${m}`, { timeout: 60000 });
        const arr = Array.isArray(j) ? j : [j];
        idx.forEach((ci, k) => { if (arr[k] && arr[k].hourly) out[set.id][CITIES[ci].station] = arr[k].hourly; });
        status[set.id] = "ok"; omSave(set.id, out[set.id]); if (set.id === "hrrr" && !process.env.OM_NO_CACHE) hrrrRemember(out[set.id]); break;
      } catch (e) { status[set.id] = "unavailable"; }
    }
  }
  return out;
}
export const omSeries = (h, key) => (h.time || []).map((te, i) => { const v = (h[key] || [])[i]; return { s: te * 1000 - 3600e3, e: te * 1000, v, p: v }; });

/* ---------------- Airport reports (METAR/SPECI) for rain already measured ---------------- */
export async function metars(status) {
  const ids = CITIES.map(c => c.station);
  const out = {};
  for (let i = 0; i < ids.length; i += 25) {
    const chunk = ids.slice(i, i + 25);
    try {
      const j = await getJson(`https://aviationweather.gov/api/data/metar?ids=${chunk.join(",")}&format=json&hours=30`);
      (Array.isArray(j) ? j : []).forEach(r => { const id = r.icaoId || r.stationId; if (id) (out[id] || (out[id] = [])).push(r); });
    } catch (e) { status.metar = "partly unavailable"; }
  }
  if (!status.metar) status.metar = `${Object.keys(out).length}/${ids.length}`;
  return out;
}
// Dec 13 (Oklahoma City): the 5-minute feeds showed 0.01 in at 6:37 PM, but every airport report after it said trace (P0000), and the market
// was right. True when an airport report issued after fastMs (and within 75 min) carries a P-group of 0 (a trace) and none carries 0.01+.
export function hourlyDisputes(reports, fastMs, startMs) {
  if (!fastMs) return false;
  let traceAfter = false;
  for (const r of reports || []) {
    const t = (r.obsTime || 0) * 1000, m = /\bP(\d{4})\b/.exec(String(r.rawOb || ""));
    if (!m || t <= startMs) continue;
    if (+m[1] > 0) return false;                       // an hourly report does show measurable rain: no dispute
    if (t > fastMs && t - fastMs <= 75 * 60e3) traceAfter = true;
  }
  return traceAfter;
}
// Measured rain since local midnight from hourly P-groups (routine reports hold the hour's total; a SPECI holds the total since the last routine report)
export function measuredSince(reports, startMs, endMs) {
  const rs = (reports || []).map(r => ({ t: (r.obsTime || 0) * 1000, raw: String(r.rawOb || ""), type: String(r.metarType || (/^SPECI/.test(r.rawOb || "") ? "SPECI" : "METAR")) }))
    .filter(r => r.t > startMs && r.t <= endMs + 120000).sort((a, b) => a.t - b.t);
  let total = 0, trace = false, lastRoutine = -Infinity, pending = 0, lastRainT = null;
  for (const r of rs) {
    const m = /\bP(\d{4})\b/.exec(r.raw);
    const v = m ? +m[1] / 100 : null;
    if (m && +m[1] === 0) trace = true;
    if (/SPECI/.test(r.type)) { if (v != null && r.t > lastRoutine) { pending = Math.max(pending, v); if (v > 0) lastRainT = r.t; } continue; }
    if (v != null) { total += v; if (v > 0) lastRainT = r.t; }
    pending = 0; lastRoutine = r.t;
  }
  total += pending;
  // Dec 21: the 3- and 6-hour totals (6xxxx in the remarks) fill in rain missing from the hourly reports. Only periods that lie
  // wholly inside the market day count; a period adds only what the hourly reports in it did not show.
  let sixAdd = 0, coveredFrom = Infinity;
  for (const r of rs.slice().reverse()) {
    if (/SPECI/.test(r.type)) continue;
    const g = /\sRMK\b.*?\s6(\d{4})(?=\s|$)/.exec(r.raw), hr = Math.round(r.t / 3600e3) % 24;
    if (!g || hr % 3) continue;
    const from = r.t - (hr % 6 ? 3 : 6) * 3600e3;
    if (from < startMs || r.t > coveredFrom) continue;
    coveredFrom = from;
    const v = +g[1] / 100;
    if (v === 0) { trace = true; continue; }
    const hourly = rs.filter(x => !/SPECI/.test(x.type) && x.t > from + 60e3 && x.t <= r.t).reduce((s, x) => { const m = /\bP(\d{4})\b/.exec(x.raw); return s + (m ? +m[1] / 100 : 0); }, 0);
    if (v - hourly > 0.005) { sixAdd += v - hourly; if (lastRainT == null) lastRainT = from; }
  }
  total += sixAdd;
  return { total: Math.round(total * 100) / 100, trace: trace && total < 0.005, reports: rs.length, lastRainT, sixAdd: Math.round(sixAdd * 100) / 100 };
}

/* ---------------- Official Daily Climate Report (settlement) ---------------- */
const MONTHS = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];
export async function getCLIs(station, dateKeys, opts = {}) {
  const found = {};
  let list = null;
  for (const loc of (CLI_LOCS[station] || [station.slice(1)])) {
    try { const l = await getJson(`https://api.weather.gov/products/types/CLI/locations/${loc}`); if ((l["@graph"] || []).length) { list = l; break; } } catch (e) {}
  }
  if (!list) return found;
  for (const it of (list["@graph"] || []).slice(0, 10)) {
    if (dateKeys.every(k => found[k] && found[k].final && found[k].prelim)) break;
    if (opts.prelimOnly && dateKeys.every(k => found[k] && found[k].prelim)) break;     // Dec 19: same-day report only   // Dec 18: also keep the same-day (afternoon) report
    const prod = await getJson(`https://api.weather.gov/products/${it.id}`);
    const txt = (prod.productText || "").toUpperCase();
    const m = txt.match(/CLIMATE SUMMARY FOR\s+([A-Z]+)\s+(\d{1,2})\s+(\d{4})/);
    if (!m) continue;
    const key = `${m[3]}-${String(MONTHS.indexOf(m[1]) + 1).padStart(2, "0")}-${String(+m[2]).padStart(2, "0")}`;
    if (!dateKeys.includes(key)) continue;
    const pm = txt.match(/PRECIPITATION \(IN\)[\s\S]*?\n\s*(?:TODAY|YESTERDAY)\s+(T|MM|M|\d+\.\d+)/);
    if (!pm) continue;
    const issued = new Date(prod.issuanceTime || it.issuanceTime);
    // A report saying "YESTERDAY" is the final one issued the next morning; "TODAY" is the same-day preliminary
    const final = /\n\s*YESTERDAY\s/.test(txt.slice(txt.indexOf("PRECIPITATION (IN)")));
    const raw = pm[1], rec = { raw, val: raw === "T" ? 0 : /^M/.test(raw) ? null : parseFloat(raw), trace: raw === "T", issued: issued.toISOString(), final };
    const asOf = (txt.match(/VALID (?:TODAY )?AS OF\s+(\d{3,4}\s*[AP]M)/) || [])[1] || null;
    if (!final) {                                   // newest same-day report (list is newest first), e.g. "valid today as of 4 PM"
      const pre = { raw, val: rec.val, issued: rec.issued, asOf };
      if (found[key]) { if (!found[key].prelim) found[key].prelim = pre; continue; }
      found[key] = { ...rec, prelim: pre }; continue;
    }
    if (found[key] && found[key].final) continue;
    found[key] = { ...rec, prelim: found[key] ? found[key].prelim : null };
  }
  return found;
}

/* ---------------- MADIS 5-minute airport data (HFMETAR), public access ---------------- */
// Fetched by server/hf_fetch.py (needs python3-netcdf4, installed on the server) into .omcache/hf.json, which never goes to GitHub.
import { execFileSync } from "node:child_process";
export function hfLoad(stations, status) {
  if (process.env.HF_DISABLE) return null;
  const file = path.join(OM_DIR, "hf.json");
  if (!process.env.HF_JSON) {
    try {
      const out = execFileSync("python3", [path.resolve("server/hf_fetch.py"), stations.join(",")], { timeout: 120000, env: { ...process.env, OM_CACHE: OM_DIR }, encoding: "utf8" });
      status.hf = out.trim().split("\n").pop();
    } catch (e) { status.hf = "unavailable"; }
  }
  try {
    const j = JSON.parse(fs.readFileSync(process.env.HF_JSON || file, "utf8"));
    const st = j.stations || {};
    // how late the data arrives: median of (received - observed) over each station's newest report
    // delay = when this server first had the reading (index 5) minus the observation time; older records fall back to MADIS's own receipt time
    const lags = Object.values(st).map(r => Object.values(r).sort((a, b) => b[0] - a[0])[0]).filter(r => r && (r[5] || r[1])).map(r => ((r[5] || r[1]) - r[0]) / 60).sort((a, b) => a - b);
    if (lags.length) status.hf_delay_min = Math.round(lags[Math.floor(lags.length / 2)]);
    return st;
  } catch (e) { return null; }
}
// Rain since local midnight from 5-minute running accumulations (mm). The accumulation resets about once an hour,
// so add up each period's peak; the period running at midnight starts from its value just before midnight.
export function hfMeasured(recsObj, startMs, endMs) {
  if (!recsObj) return null;
  const s = startMs / 1000, e = endMs / 1000 + 60;
  const recs = Object.values(recsObj).filter(r => r[2] != null && !/[XB]/.test(r[4] || "")).sort((a, b) => a[0] - b[0]);
  const before = recs.filter(r => r[0] <= s).pop(), after = recs.filter(r => r[0] > s && r[0] <= e);
  if (!after.length) return null;
  let start = before ? before[2] : 0, peak = start, total = 0, lastRainT = null, prev = start;
  for (const r of after) {
    const a = r[2];
    if (a < peak - 0.05) { total += peak - start; start = 0; peak = a; if (a > 0.05) lastRainT = r[0] * 1000; }
    else { if (a > prev + 0.05) lastRainT = r[0] * 1000; peak = Math.max(peak, a); }
    prev = a;
  }
  total += Math.max(0, peak - start);
  const inches = Math.round((total / 25.4) * 100) / 100;
  const wxRain = after.some(r => /(RA|DZ|SN|UP|PL|GR|GS)/.test(r[3] || ""));
  return { total: inches, trace: inches < 0.005 && wxRain, lastRainT, reports: after.length, newest: after[after.length - 1][0] * 1000 };
}
