// Research: measure how good our chance is against NWS and the market price, for every city, at two fixed times.
//  - "eve"  = 7 PM Central the evening before (calls for tomorrow's market day)
//  - "morn" = 9 AM Central on the day (calls for today's market day)
// At each slot the bot records every city's numbers (state.calls) and, for the D_all account, places a $1 paper bet
// on the side our model favours whenever it differs from the market midpoint by 3+ points and the order book offers value.
import { localParts, dateKeyOf, fmtCT, pool } from "./util.js";
import { cityByName } from "./cities.js";
import { getCLIs } from "./sources.js";
import { fillBuy, feeFor } from "./strategy.js";
import { recalFor, applyLogit, rained } from "./recal.js";

export function researchSlot(now) {
  const h = localParts(now, "America/Chicago").h;
  return h === 19 ? "eve" : h === 9 ? "morn" : null;
}
const mid = m => (m.yesBid != null && m.yesAsk != null ? (m.yesBid + m.yesAsk) / 2 : null);
const inSlot = (x, slot) => (slot === "eve" ? !x.isToday : x.isToday);

export function recordCalls(state, seen, slot, now) {
  state.calls ||= {}; const fits = {};
  for (const x of seen) {
    if (!inSlot(x, slot) || x.f.v2 == null) continue;
    const k = x.c.city + "|" + x.m.date;
    const rec = state.calls[k] ||= { city: x.c.city, station: x.c.station, date: x.m.date };
    if (rec[slot]) continue;
    const nb = x.f.nbs, w = nb ? (fits[x.m.date] === undefined ? (fits[x.m.date] = recalFor(state, x.m.date, slot)) : fits[x.m.date]) : null;
    const air = x.obs && x.obs.air, dg = air && air.dewDep != null ? Math.round(air.dewDep * 18) / 10 : null;   // Dec 27: temperature minus dew point now, F (recorded only)
    rec[slot] = { dewGapF: dg, nbs: nb ? nb.p : null, nbsHi: nb ? nb.hi ?? null : null, nbsCal: w ? applyLogit(w, nb.p, nb.hi ?? nb.p) : null, refs: x.f.refs ? x.f.refs.p : null, at: now.toISOString(), v2: x.f.v2, v1: x.f.v1, nws: x.f.nws, ens: x.f.ens, nbm: x.f.nbm, taf: x.f.taf ?? null, lamp: x.f.lamp ?? null, hrrrWet: x.f.hrrrWet ?? null, hrrrAmt: x.f.hrrrAmt ?? null, ensGefs: x.f.es ? x.f.es.gefs : null, ensEc: x.f.es ? x.f.es.ec : null, ens05: x.f.es ? x.f.es.p05 : null, mid: mid(x.m), yesBid: x.m.yesBid, yesAsk: x.m.yesAsk,
      midRisk: x.f.boundaryPop ?? null, measured: x.meas ? x.meas.total : null };
  }
}

/** Dec 24: price about 6 hours before the market day ends, once per city-day (first run inside the 5-6 h window) */
export function recordLate(state, seen, now) {
  for (const x of seen) {
    const h = x.f.hoursToEnd; if (!x.isToday || !(h > 5 && h <= 6) || x.m.yesBid == null || x.m.yesAsk == null) continue;
    const rec = (state.calls ||= {})[x.c.city + "|" + x.m.date] ||= { city: x.c.city, station: x.c.station, date: x.m.date };
    rec.late6 ||= { at: now.toISOString(), yesBid: x.m.yesBid, yesAsk: x.m.yesAsk, measured: x.meas ? x.meas.total : null };
  }
}
/** Brier scores on the same city-days: REFS, NBM station, NBM corrected with the last 60 days, market */
export function newInputLines(state) {
  const L = [];
  for (const [slot, lab] of [["eve", "7 PM evening before"], ["morn", "9 AM same day"]]) for (const mixed of [false, true]) for (const [need, nm] of [[["refs"], "REFS"], [["nbsCal"], "Corrected NBM"]]) {
    const xs = Object.entries(state.calls || {}).map(([k, r]) => ({ ...(r[slot] || {}), y: rained(state, k) })).filter(c => c.y != null && c.mid != null && c.nbs != null && need.every(n => c[n] != null) && !(c.measured >= 0.005) && !(mixed && (c.mid < 10 || c.mid > 90)));
    if (!xs.length) continue;
    const b = key => (xs.reduce((s, x) => s + (x[key] / 100 - x.y) ** 2, 0) / xs.length).toFixed(3);
    L.push(`| ${nm}, ${lab}${mixed ? ", market 10-90¢" : ""} | ${xs.length} | ${b(need[0])} | ${b("nbs")} | ${b("mid")} |`);
  }
  return L.length ? ["Brier score, lower is better.", "", "| Input and time | City-days | New input | NBM station | Market |", "|---|---|---|---|---|", ...L] : ["No settled city-days yet."];
}

export function researchTrades(book, rules, seen, slot, state, now, cfg) {
  const out = [];
  const have = new Set(state.trades.filter(t => t.book === book).map(t => t.id));
  for (const x of seen) {
    if (!inSlot(x, slot) || x.f.v2 == null) continue;
    if (x.isToday && x.meas && x.meas.total >= 0.01) continue;              // already decided: nothing to learn
    const m = x.m, md = mid(m);
    if (md == null || m.yesAsk >= 99 || m.yesAsk <= 1) continue;
    const id = `${book}-${x.c.station}-${m.date}-${slot}`;
    if (have.has(id)) continue;
    const diff = x.f.v2 - md;
    if (Math.abs(diff) < (rules.min_diff ?? 3)) continue;
    const side = diff > 0 ? "YES" : "NO";
    const limit = Math.floor(side === "YES" ? x.f.v2 : 100 - x.f.v2) - 1;   // only buy below our own value
    const asks = x.book ? (side === "YES" ? x.book.yesAsks : x.book.noAsks) : [[side === "YES" ? m.yesAsk : m.noAsk, 1e6]];
    const fb = fillBuy(asks, limit, rules.stake_dollars ?? 1);
    if (!fb) continue;
    const fee = feeFor(fb.contracts, fb.avgC, cfg.fee_rate);
    out.push({ id, book, slot, status: "open", opened_utc: now.toISOString(), opened_ct: fmtCT(now), opened_ct_date: dateKeyOf(now, "America/Chicago"),
      city: x.c.city, station: x.c.station, market_date: m.date, ticker: m.ticker, side, priceC: fb.avgC, contracts: fb.contracts,
      fill: fb.levels.map(([p, q]) => `${q}@${p}`).join(" "), cost: Math.round(fb.contracts * fb.avgC) / 100, fee,
      fair: side === "YES" ? x.f.v2 : 100 - x.f.v2, edge: Math.round(((side === "YES" ? x.f.v2 : 100 - x.f.v2) - fb.avgC) * 10) / 10,
      v2: x.f.v2, v1: x.f.v1, nws: x.f.nws, ens: x.f.ens, qpf: x.f.qpf == null ? null : +x.f.qpf.toFixed(3), hours_left: +x.f.hoursLeft.toFixed(1),
      why: `${slot === "eve" ? "7 PM" : "9 AM"} research bet: v2 ${x.f.v2}% vs market ${md}%` });
  }
  return out;
}

// Once a day, fetch the official result for every recorded city-day that has finished (not only the ones we bet on)
export async function fetchOutcomes(state, now) {
  state.outcomes ||= {};
  const due = Object.values(state.calls || {}).filter(r => state.outcomes[r.city + "|" + r.date] == null &&
    r.date < dateKeyOf(now, cityByName(r.city).tz) && (now - new Date(r.date + "T12:00:00Z")) < 6 * 86400e3);
  const byStation = {}; due.forEach(r => (byStation[r.station] ||= []).push(r));
  let n = 0;
  await pool(Object.keys(byStation), 4, async st => {
    const clis = await getCLIs(st, byStation[st].map(r => r.date)).catch(() => ({}));
    for (const r of byStation[st]) {
      const c = clis[r.date]; if (!(c && c.final)) continue;
      if (c.val != null) { state.outcomes[r.city + "|" + r.date] = c.val; n++; }
      // Dec 18: afternoon (same-day) report vs final, to learn how often a late "T" becomes 0.01+ (or the other way)
      (state.cliCompare ||= {})[r.city + "|" + r.date] = { prelim: c.prelim ? c.prelim.raw : null, prelimAsOf: c.prelim ? c.prelim.asOf : null, prelimIssued: c.prelim ? c.prelim.issued : null, final: c.raw };
    }
  });
  return n;
}

// Scoreboard: Brier score (lower is better) and hit rate for v2, NWS and the market, per slot and per city
export function scoreboard(state) {
  const rows = [];
  for (const [k, r] of Object.entries(state.calls || {})) {
    const o = (state.outcomes || {})[k]; if (o == null) continue;
    const y = o > 0.0005 ? 1 : 0;
    for (const slot of ["eve", "morn"]) {
      const c = r[slot]; if (!c || c.mid == null) continue;
      rows.push({ city: r.city, date: r.date, slot, y, v2: c.v2, nws: c.nws ?? c.v2, mkt: c.mid });
    }
  }
  const agg = list => {
    const n = list.length; if (!n) return null;
    const b = key => list.reduce((s, x) => s + (x[key] / 100 - x.y) ** 2, 0) / n;
    const hit = key => list.filter(x => (x[key] >= 50 ? 1 : 0) === x.y).length / n;
    return { n, v2: b("v2"), nws: b("nws"), mkt: b("mkt"), hv2: hit("v2"), hnws: hit("nws"), hmkt: hit("mkt") };
  };
  const bySlot = { eve: agg(rows.filter(x => x.slot === "eve")), morn: agg(rows.filter(x => x.slot === "morn")), all: agg(rows) };
  const cities = [...new Set(rows.map(x => x.city))].map(c => ({ city: c, ...agg(rows.filter(x => x.city === c)) }));
  return { bySlot, cities, n: rows.length };
}

// Dec 21: LAMP and HRRR steadiness against our model and the market, on the same city-days (nothing measured yet)
export function lampLines(state) {
  const L = [];
  for (const [slot, lab] of [["eve", "7 PM evening before"], ["morn", "9 AM same day"]]) for (const mixed of [false, true]) {
    const xs = [];
    for (const [k, r] of Object.entries(state.calls || {})) {
      const o = (state.outcomes || {})[k], c = r[slot];
      if (o == null || !c || c.mid == null || c.lamp == null || c.measured >= 0.005 || (mixed && (c.mid < 10 || c.mid > 90))) continue;
      xs.push({ ...c, y: o > 0.0005 ? 1 : 0 });
    }
    if (!xs.length) continue;
    const b = key => { const v = xs.filter(x => x[key] != null); return v.length ? (v.reduce((s, x) => s + (x[key] / 100 - x.y) ** 2, 0) / v.length).toFixed(3) : "-"; };
    L.push(`| ${lab}${mixed ? ", market 10-90¢" : ""} | ${xs.length} | ${b("lamp")} | ${b("hrrrWet")} | ${b("ensEc")} | ${b("ensGefs")} | ${b("ens05")} | ${b("v2")} | ${b("nbm")} | ${b("nws")} | ${b("mid")} |`);
  }
  return L.length ? ["Brier score, lower is better.", "", "| When | City-days | LAMP | HRRR runs wet | ECMWF 0.01+ | GEFS 0.01+ | Ensemble 0.05+ | v2 | NBM | NWS | Market |", "|---|---|---|---|---|---|---|---|---|---|---|", ...L] : ["No settled city-days yet (recording started Dec 21)."];
}

// Dec 21: simple price rules followed on the 7 PM calls, one contract at the ask with the fee. Split at Dec 21 = the day the rule was written down.
export function shadowLines(state) {
  const fee = p => 7 * p * (100 - p) / 10000, L = [];
  const rules = [["NO when evening YES is 20-40¢", e => e.mid >= 20 && e.mid < 40, "NO"], ["YES when our evening model is 70%+ and YES costs 88¢ or less", e => e.v2 >= 70 && e.yesAsk <= 88, "YES"], ["YES when evening YES costs 80-97¢ (history: 337/361, +2.7¢)", e => e.yesAsk >= 80 && e.yesAsk <= 97, "YES"]];
  for (const [lab, ok, side] of rules) for (const [when, inn] of [["Dec 8-21 (looked at first)", d => d <= "2026-12-21"], ["Dec 22 on (new days)", d => d > "2026-12-21"]]) {
    let n = 0, w = 0, c = 0; const days = {};
    for (const [k, r] of Object.entries(state.calls || {})) {
      const e = r.eve, o = rained(state, k);
      if (o == null || !e || e.yesAsk == null || e.yesBid == null || e.mid == null || !inn(r.date) || !ok(e)) continue;
      const p = side === "YES" ? e.yesAsk : 100 - e.yesBid, win = side === "YES" ? o : !o, x = (win ? 100 : 0) - p - fee(p);
      n++; w += win ? 1 : 0; c += x; days[r.date] = (days[r.date] || 0) + x;
    }
    if (n) L.push(`| ${lab} | ${when} | ${w}/${n} | ${(c / n).toFixed(1)}¢ | ${Object.values(days).filter(x => x > 0).length} of ${Object.keys(days).length} |`);
  }
  // Dec 27 (no bets): two price rules from the five-month history, counted only on days not seen when they were chosen
  const ready = e => e && e.yesAsk != null && e.yesBid != null && e.yesAsk - e.yesBid <= 15 && !(e.measured >= 0.005);
  for (const [lab, slot, side, ok] of [["YES when evening YES costs 86-97¢ (history: 238/246, +4.1¢)", "eve", "YES", e => e.yesAsk >= 86 && e.yesAsk <= 97],
    ["NO at 9 AM when YES bid is 10-90¢, outside the morning gap rule (history: 450/728, -0.1¢)", "morn", "NO", e => e.nbs != null && e.yesBid >= 10 && e.yesBid <= 90 && e.yesBid - e.nbs < 10]]) {
    let n = 0, w = 0, c = 0; const days = {};
    for (const [k, r] of Object.entries(state.calls || {})) {
      const e = r[slot], o = r.date >= "2026-12-27" && ready(e) && ok(e) ? rained(state, k) : null; if (o == null) continue;
      const p = side === "YES" ? e.yesAsk : 100 - e.yesBid, win = side === "YES" ? o : !o, x = (win ? 100 : 0) - p - fee(p); n++; w += win ? 1 : 0; c += x; days[r.date] = (days[r.date] || 0) + x;
    }
    if (n) L.push(`| ${lab} | Dec 27 on (new days) | ${w}/${n} | ${(c / n).toFixed(1)}¢ | ${Object.values(days).filter(x => x > 0).length} of ${Object.keys(days).length} |`);
  }
  // Dec 24: cheap YES about 6 hours before the end. History Jul 15-Dec 20 (hourly prices): 3-9¢ 265/269, +3.3¢; 10-29¢ 165/188, +4.1¢
  for (const [lab, lo, hi] of [["NO with ~6 h left when YES bid is 3-9¢ (history: 265/269, +3.3¢)", 3, 10], ["NO with ~6 h left when YES bid is 10-29¢ (history: 165/188, +4.1¢)", 10, 30]]) {
    let n = 0, w = 0, c = 0; const days = {};
    for (const [k, r] of Object.entries(state.calls || {})) {
      const e = r.late6, o = e && r.date >= "2026-12-24" ? rained(state, k) : null; if (o == null || !(e.yesBid >= lo && e.yesBid < hi)) continue;
      const p = 100 - e.yesBid, x = (o ? 0 : 100) - p - fee(p); n++; w += o ? 0 : 1; c += x; days[r.date] = (days[r.date] || 0) + x;
    }
    if (n) L.push(`| ${lab} | Dec 24 on (new days) | ${w}/${n} | ${(c / n).toFixed(1)}¢ | ${Object.values(days).filter(x => x > 0).length} of ${Object.keys(days).length} |`);
  }
  return L.length ? ["| Rule | Days | Won | Per contract | Days in profit |", "|---|---|---|---|---|", ...L] : ["No settled days yet."];
}

/** Dec 27, recorded only: evening dew point gap on days when NBM says 80%+ but YES costs 60-85c (Muse: median 6 F when it rained, 22 F when dry, 9 cases) */
export function dewLines(state) {
  const L = [];
  for (const [lab, inn] of [["under 15°F", g => g < 15], ["15°F or more", g => g >= 15]]) {
    const xs = Object.entries(state.calls || {}).map(([k, r]) => ({ ...(r.eve || {}), y: rained(state, k) })).filter(e => e.y != null && e.dewGapF != null && e.nbs >= 80 && e.yesAsk >= 60 && e.yesAsk <= 85 && inn(e.dewGapF));
    if (xs.length) L.push(`| ${lab} | ${xs.length} | ${xs.filter(x => x.y).length} |`);
  }
  return L.length ? ["| Evening dew point gap | City-days | Rained |", "|---|---|---|", ...L] : ["No settled city-days yet."];
}

// Dec 18: how often the same-day official report differs from the final one
export function cliCompareLines(state) {
  const rows = Object.entries(state.cliCompare || {}).filter(([, x]) => x.prelim != null);
  if (!rows.length) return ["No pairs yet (collected from Dec 18 onward, at the 9 AM CT results fetch)."];
  const num = r => r === "T" ? 0 : /^M/.test(r || "") ? null : parseFloat(r);
  let same = 0, up = 0, down = 0, cross = []; 
  for (const [k, x] of rows) {
    const a = num(x.prelim), b = num(x.final); if (a == null || b == null) continue;
    if (Math.abs(a - b) < 0.005) same++; else if (b > a) up++; else down++;
    if ((a >= 0.01) !== (b >= 0.01)) cross.push(`${k} afternoon ${x.prelim}${x.prelimAsOf ? " (as of " + x.prelimAsOf + ")" : ""} → final ${x.final}`);
  }
  return [`City-days with both reports: ${rows.length}. Same amount: ${same}. Final higher (more rain after the afternoon report): ${up}. Final lower (corrected down): ${down}.`,
    `Crossed the 0.01 in line: ${cross.length}${cross.length ? ":" : "."}`, ...cross.map(c => "- " + c)];
}
