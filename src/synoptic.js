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
        const pv = Object.keys(ob).filter(k => /^precip/.test(k) || /metar|weather/.test(k));   // amounts + present weather (rain-start signal)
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
  // Airports the 1-minute network does not carry (Orlando, Detroit, Cleveland, Central Park so far): ask for their regular
  // station with 5-minute reports blended in, every 5 minutes. Their records go into the same memory.
  if (store.mode === "1M") {
    const missing = stations.filter(s => !store.stations[s] || !Object.keys(store.stations[s]).length || store.regular?.[s]);
    if (missing.length && !(store.regAt && Date.now() - store.regAt < 5 * 60e3)) {
      store.regAt = Date.now(); store.regular ||= {};
      for (let i = 0; i < missing.length; i += 20) {
        const chunk = missing.slice(i, i + 20), back = chunk.some(id => !store.backfilled["reg:" + id]);
        try {
          const j = await getJson(`${API}/stations/timeseries?token=${encodeURIComponent(token)}&stid=${chunk.join(",")}&recent=${back ? 1800 : 30}&units=english&obtimezone=utc&hfmetars=1`, { timeout: 60000, tries: 2 });
          for (const st of j.STATION || []) {
            const id = String(st.STID || ""); const ob = st.OBSERVATIONS || {}; if (!chunk.includes(id)) continue;
            const pv = Object.keys(ob).filter(k => /^precip/.test(k) || /metar|weather/.test(k));
            pv.forEach(k => vars.add(k.replace(/_set_\d+$/, "")));
            const mem = store.stations[id] ||= {}; store.regular[id] = true;
            (ob.date_time || []).forEach((t, n) => {
              const sec = Math.floor(Date.parse(t) / 1000); if (!sec) return;
              const rec = mem[sec] ||= { t: sec, seen: Math.floor(Date.now() / 1000) };
              pv.forEach(k => { const v = ob[k][n]; if (v != null) rec[k.replace(/_set_\d+$/, "")] = v; });
              got++;
            });
          }
          chunk.forEach(id => { store.backfilled["reg:" + id] = true; });
        } catch (e) { errs++; status.synoptic_msg = String(e.message).slice(0, 80); }
      }
    }
    status.synoptic_regular = Object.keys(store.regular || {}).join(" ") || "none";
  }
  const cut = Date.now() / 1000 - KEEP_S;
  for (const id of Object.keys(store.stations)) for (const k of Object.keys(store.stations[id])) if (+k < cut) delete store.stations[id][k];
  try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(store)); } catch (e) {}
  // delay: how long after the observation time we first saw it (newest record per station)
  const lags = Object.values(store.stations).map(m => Object.values(m).sort((a, b) => b.t - a.t)[0]).filter(r => r && r.seen).map(r => (r.seen - r.t) / 60).sort((a, b) => a - b);
  {                                                       // weather phrases seen in the last hour (to check the rain-start parser understands them)
    const ph = new Set(), cut1 = Date.now() / 1000 - 3600;
    for (const mem of Object.values(store.stations)) for (const r of Object.values(mem)) if (r.t > cut1)
      for (const [k, v] of Object.entries(r)) if (/summary|condition/i.test(k) && typeof v === "string" && v.trim()) ph.add(v.trim());
    status.synoptic_wx = [...ph].slice(0, 15).join(" / ") || "none";
  }
  status.synoptic = `${store.mode === "1M" ? "1-minute" : "5-minute (no 1-minute access)"}: ${Object.keys(store.stations).length} stations, ${got} readings this run${errs ? `, ${errs} errors` : ""}; precip fields: ${[...vars].join(" ") || "none"}`;
  if (lags.length) status.syn_delay_min = Math.round(lags[Math.floor(lags.length / 2)]);
  synMode = store.mode === "1M" && store.had1M ? "1M" : "5min";
  return store.stations;
}

// Rain since local midnight (inches) from whichever precipitation fields the 1-minute stations carry
/* Rain since the market day started, from Synoptic records. Each field is counted the way Synoptic reports it:
   - since_local_midnight: running total for the day -> take the highest value
   - one_hour / plain precip_accum: running totals that reset -> add the rises, restart after each reset
   - one_minute / _increment: rain in that report only -> add them up
   - five_minute / fifteen_minute: ROLLING windows repeated every minute -> only add windows that do not overlap
   (Dec 9-10 bug: rolling 5-minute windows were added every minute, so one 0.01 in tip became 0.05 in.)
   The answer is the most reliable field. When two reliable fields disagree, the lower one is used, so a single bad
   field cannot create "measured rain"; both come in the same report, so this adds no delay. */
export function synMeasured(recsObj, startMs, endMs) {
  if (!recsObj) return null;
  const s = startMs / 1000, e = endMs / 1000 + 60;
  const recs = Object.values(recsObj).sort((a, b) => a.t - b.t);
  const today = recs.filter(r => r.t > s && r.t <= e), before = recs.filter(r => r.t <= s);
  if (!today.length) return null;
  const fields = [...new Set(today.flatMap(r => Object.keys(r).filter(k => /^precip/.test(k))))];
  const per = {};                                             // field -> { total, t01, kind }
  const mark = (tot, t, st) => { if (!st.t01 && tot >= 0.005) st.t01 = t; };
  for (const k of fields) {
    const st = { total: 0, t01: null, kind: null };
    if (/since_local_midnight/.test(k)) {
      st.kind = "midnight";
      for (const r of today) if (r[k] != null) { st.total = Math.max(st.total, r[k]); mark(st.total, r.t, st); }
    } else if (/one_hour/.test(k) || /^precip_accum$/.test(k)) {   // running total that resets
      st.kind = /one_hour/.test(k) ? "hour" : "accum";
      const b = before.filter(r => r[k] != null).pop();
      let start = b ? b[k] : 0, peak = start, acc = 0;
      for (const r of today) {
        const a = r[k]; if (a == null) continue;
        if (a < peak - 0.002) { acc += peak - start; start = 0; peak = a; } else peak = Math.max(peak, a);
        mark(acc + peak - start, r.t, st);
      }
      st.total = acc + Math.max(0, peak - start);
    } else if (/one_minute|_increment/.test(k)) {
      st.kind = "minute";
      for (const r of today) if (r[k] != null) { st.total += r[k]; mark(st.total, r.t, st); }
    } else if (/five_minute|fifteen_minute/.test(k)) {
      st.kind = "window";
      const w = (/five_minute/.test(k) ? 5 : 15) * 60;
      let last = -Infinity;
      for (const r of today) if (r[k] != null && r.t >= last + w - 30) { last = r.t; st.total += r[k]; mark(st.total, r.t, st); }
    } else continue;
    per[k] = st;
  }
  const order = ["midnight", "hour", "minute", "accum", "window"];
  const reliable = Object.values(per).filter(x => x.kind === "midnight" || x.kind === "hour" || x.kind === "minute");
  let pick;
  if (reliable.length >= 2) {                                 // cross-check inside the same report: use the lower one
    pick = reliable.reduce((a, b) => (b.total < a.total ? b : a));
    const agreeT = reliable.every(x => x.t01) ? Math.max(...reliable.map(x => x.t01)) : null;
    pick = { ...pick, t01: pick.total >= 0.005 ? agreeT || pick.t01 : null };
  } else {
    pick = Object.values(per).sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))[0] || { total: 0, t01: null };
  }
  const totals = Object.fromEntries(Object.entries(per).map(([k, v]) => [k, Math.round(v.total * 1000) / 1000]));
  return { total: Math.round(pick.total * 100) / 100, first01T: pick.t01 ? pick.t01 * 1000 : null, reports: today.length, fields, totals };
}
