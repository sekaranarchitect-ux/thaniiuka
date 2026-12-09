// Synoptic 1-minute airport data (HF-ASOS, station ids like KMSP1M). Only runs when SYNOPTIC_TOKEN is set on the server.
// Raw readings are kept in .omcache/syn.json (never saved to GitHub). Synoptic calls the 1-minute feed experimental.
import fs from "node:fs";
import path from "node:path";
import { getJson } from "./util.js";

const DIR = process.env.OM_CACHE || path.resolve(".omcache");
const FILE = path.join(DIR, "syn.json");
const API = process.env.SYNOPTIC_API || "https://api.synopticdata.com/v2";
const KEEP_S = 30 * 3600;
export let synMode = null;          // "1M" (1-minute network) or "5min" (regular stations, when 1-minute access is not available)

export async function synopticLoad(stations, status) {
  const token = process.env.SYNOPTIC_TOKEN;
  if (!token) return null;
  let store = { stations: {}, backfilled: {} };
  try { store = JSON.parse(fs.readFileSync(FILE, "utf8")); store.stations ||= {}; store.backfilled ||= {}; } catch (e) {}
  // Try the 1-minute network (KMSP1M...). If the account can't see it (e.g. the trial), retry in 6 hours and meanwhile
  // use the regular airport stations with Synoptic's 5-minute readings blended in (hfmetars=1).
  const try1M = !(store.no1mUntil && Date.now() < store.no1mUntil);
  const prevMode = store.mode;
  store.mode = try1M ? "1M" : "5min";
  if (!try1M && store.had1M) { store.stations = {}; store.backfilled = {}; store.had1M = false; }
  const ids = stations.map(s => try1M ? s + "1M" : s);
  const extra = try1M ? "" : "&hfmetars=1";
  let got = 0, vars = new Set(), errs = 0;
  for (let i = 0; i < ids.length; i += 20) {
    const chunk = ids.slice(i, i + 20);
    const needBack = chunk.some(id => !store.backfilled[id]);
    const recent = needBack ? 1800 : 15;                    // first time: 30 hours; afterwards the last 15 minutes
    try {
      const j = await getJson(`${API}/stations/timeseries?token=${encodeURIComponent(token)}&stid=${chunk.join(",")}&recent=${recent}&units=english&obtimezone=utc&qc=on&qc_remove_data=on${extra}`, { timeout: 60000, tries: 2 });
      if (j.SUMMARY && j.SUMMARY.RESPONSE_CODE !== 1 && !(j.STATION || []).length) {
        status.synoptic_msg = String(j.SUMMARY.RESPONSE_MESSAGE || "").slice(0, 120); errs++;
        // no 1-minute access: keep the 5-minute memory as it is, use it this run, and try 1-minute again in 6 hours
        if (try1M && /no stations|access/i.test(status.synoptic_msg)) { store.no1mUntil = Date.now() + 6 * 3600e3; store.mode = store.had1M ? "1M" : "5min"; break; }
        continue;
      }
      for (const st of j.STATION || []) {
        const id = String(st.STID || "").replace(/1M$/, ""); const ob = st.OBSERVATIONS || {};
        if (st.STID !== id && store.mode !== "1M") continue;
        const times = ob.date_time || [];
        const pv = Object.keys(ob).filter(k => /^precip/.test(k));
        pv.forEach(k => vars.add(k.replace(/_set_\d+$/, "")));
        const mem = store.stations[id] ||= {};
        times.forEach((t, n) => {
          const sec = Math.floor(Date.parse(t) / 1000); if (!sec) return;
          const rec = mem[sec] ||= { t: sec, seen: Math.floor(Date.now() / 1000) };
          pv.forEach(k => { const v = ob[k][n]; if (v != null) rec[k.replace(/_set_\d+$/, "")] = v; });
          got++;
        });
        if (needBack) store.backfilled[st.STID] = true;
        if (try1M) store.had1M = true;
      }
      if (needBack) chunk.forEach(id => { store.backfilled[id] = true; });
    } catch (e) { errs++; status.synoptic_msg = String(e.message).slice(0, 80); }
  }
  const cut = Date.now() / 1000 - KEEP_S;
  for (const id of Object.keys(store.stations)) for (const k of Object.keys(store.stations[id])) if (+k < cut) delete store.stations[id][k];
  try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(store)); } catch (e) {}
  // delay: how long after the observation time we first saw it (newest record per station)
  const lags = Object.values(store.stations).map(m => Object.values(m).sort((a, b) => b.t - a.t)[0]).filter(r => r && r.seen).map(r => (r.seen - r.t) / 60).sort((a, b) => a - b);
  status.synoptic = `${store.mode === "1M" ? "1-minute" : "5-minute (no 1-minute access)"}: ${Object.keys(store.stations).length} stations, ${got} readings this run${errs ? `, ${errs} errors` : ""}; precip fields: ${[...vars].join(" ") || "none"}`;
  if (lags.length) status.syn_delay_min = Math.round(lags[Math.floor(lags.length / 2)]);
  synMode = store.mode === "1M" && store.had1M ? "1M" : "5min";
  return store.stations;
}

// Rain since local midnight (inches) from whichever precipitation fields the 1-minute stations carry
export function synMeasured(recsObj, startMs, endMs) {
  if (!recsObj) return null;
  const s = startMs / 1000, e = endMs / 1000 + 60;
  const recs = Object.values(recsObj).sort((a, b) => a.t - b.t);
  const today = recs.filter(r => r.t > s && r.t <= e), before = recs.filter(r => r.t <= s);
  if (!today.length) return null;
  const fields = [...new Set(today.flatMap(r => Object.keys(r).filter(k => /^precip/.test(k))))];
  let best = 0, firstT = null;
  for (const k of fields) {
    let total = 0, t01 = null;
    if (/since_local_midnight/.test(k)) {
      for (const r of today) if (r[k] != null) { total = Math.max(total, r[k]); if (!t01 && total >= 0.005) t01 = r.t; }
    } else if (/one_minute|five_minute|fifteen_minute|^precip_accum$|_increment/.test(k) && !/one_hour|three_hour|six_hour|24_hour/.test(k)) {
      for (const r of today) if (r[k] != null) { total += r[k]; if (!t01 && total >= 0.005) t01 = r.t; }
    } else if (/one_hour/.test(k)) {                          // running hourly accumulation that resets
      const b = before.filter(r => r[k] != null).pop();
      let start = b ? b[k] : 0, peak = start, acc = 0;
      for (const r of today) {
        const a = r[k]; if (a == null) continue;
        if (a < peak - 0.002) { acc += peak - start; start = 0; peak = a; } else peak = Math.max(peak, a);
        if (!t01 && acc + peak - start >= 0.005) t01 = r.t;
      }
      total = acc + Math.max(0, peak - start);
    } else continue;
    if (total > best) best = total;
    if (t01 && (!firstT || t01 < firstT)) firstT = t01;
  }
  return { total: Math.round(best * 100) / 100, first01T: firstT ? firstT * 1000 : null, reports: today.length, fields };
}
