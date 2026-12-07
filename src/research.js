// Research: measure how good our chance is against NWS and the market price, for every city, at two fixed times.
//  - "eve"  = 7 PM Central the evening before (calls for tomorrow's market day)
//  - "morn" = 9 AM Central on the day (calls for today's market day)
// At each slot the bot records every city's numbers (state.calls) and, for the D_all account, places a $1 paper bet
// on the side our model favours whenever it differs from the market midpoint by 3+ points and the order book offers value.
import { localParts, dateKeyOf, fmtCT, pool } from "./util.js";
import { cityByName } from "./cities.js";
import { getCLIs } from "./sources.js";
import { fillBuy, feeFor } from "./strategy.js";

export function researchSlot(now) {
  const h = localParts(now, "America/Chicago").h;
  return h === 19 ? "eve" : h === 9 ? "morn" : null;
}
const mid = m => (m.yesBid != null && m.yesAsk != null ? (m.yesBid + m.yesAsk) / 2 : null);
const inSlot = (x, slot) => (slot === "eve" ? !x.isToday : x.isToday);

export function recordCalls(state, seen, slot, now) {
  state.calls ||= {};
  for (const x of seen) {
    if (!inSlot(x, slot) || x.f.v2 == null) continue;
    const k = x.c.city + "|" + x.m.date;
    const rec = state.calls[k] ||= { city: x.c.city, station: x.c.station, date: x.m.date };
    if (rec[slot]) continue;
    rec[slot] = { at: now.toISOString(), v2: x.f.v2, v1: x.f.v1, nws: x.f.nws, ens: x.f.ens, nbm: x.f.nbm, mid: mid(x.m), yesBid: x.m.yesBid, yesAsk: x.m.yesAsk,
      midRisk: x.f.boundaryPop ?? null, measured: x.meas ? x.meas.total : null };
  }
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
    for (const r of byStation[st]) { const c = clis[r.date]; if (c && c.final && c.val != null) { state.outcomes[r.city + "|" + r.date] = c.val; n++; } }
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
