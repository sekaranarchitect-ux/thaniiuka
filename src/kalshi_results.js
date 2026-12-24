// Dec 21: Kalshi's own results. The rules name The Weather Company (weather.com/kalshi) as the official source, trace and missing = 0 in,
// not the NWS climate report the paper books were graded with. Results are read from Kalshi's settled markets once an hour; where they
// differ from the NWS report, Kalshi's result decides the paper trade (that is what pays).
import { getJson } from "./util.js";
import { KALSHI, kalDate } from "./sources.js";
import { cityFromText } from "./cities.js";
const HOUR = 3600e3;

/** Settled markets -> { "City|date": { result: "yes"|"no", ticker, value } } (daily series, lowest strike) */
export function readResults(markets) {
  const out = {};
  for (const m of markets || []) {
    let res = String(m.result || "").toLowerCase();
    // Dec 24: no YES/NO winner ("scalar", e.g. Miami Dec 15-17 with no official total): every YES contract pays settlement_value_dollars, NO the rest
    const v = m.settlement_value_dollars == null || m.settlement_value_dollars === "" ? NaN : +m.settlement_value_dollars;
    if (res !== "yes" && res !== "no") { if (!((res === "scalar" && v >= 0 && v <= 1) || (res === "" && v > 0 && v < 1))) continue; res = "scalar"; }
    const city = cityFromText([m.yes_sub_title, m.subtitle, m.title, m.no_sub_title].filter(Boolean).join(" ")), date = kalDate(m);
    if (!city || !date) continue;
    const k = city + "|" + date, strike = m.floor_strike == null ? 0 : +m.floor_strike;
    if (!out[k] || strike < out[k].strike) out[k] = { result: res, ticker: m.ticker, value: m.expiration_value ?? null, strike, ...(res === "scalar" ? { payC: Math.round(v * 1e4) / 100 } : {}) };
  }
  return out;
}
/** Settlement source named in the rules text */
export function ruleSource(m) {
  const t = `${m.rules_primary || ""} ${m.rules_secondary || ""}`;
  return /weather company|weather\.com/i.test(t) ? "The Weather Company" : /national weather service|climatological report/i.test(t) ? "NWS climate report" : t.trim() ? "other" : null;
}
/** Kalshi's result decides: settles open trades and corrects ones graded differently. Returns { settled, regraded }. */
export function applyResults(state, pnlOf, now) {
  const settled = [], regraded = [];
  for (const t of state.trades || []) {
    const r = (state.kalshiResults || {})[t.city + "|" + t.market_date];
    if (!r || r.ticker !== t.ticker || !["open", "won", "lost", "unsettled", "partial"].includes(t.status)) continue;
    if (r.result === "scalar") {
      const pay = t.side === "YES" ? r.payC : 100 - r.payC, pnl = Math.round((t.contracts * (pay - t.priceC) / 100 - t.fee) * 100) / 100;
      if (t.status === "partial" && t.payC === pay) continue;
      const was = t.status; Object.assign(t, { status: "partial", kalshi: "scalar", payC: pay, pnl, settled_utc: t.settled_utc || now.toISOString() });
      if (was === "open") settled.push(t); else { t.regraded = was; regraded.push(t); }
      continue;
    }
    const w = t.side === (r.result === "yes" ? "YES" : "NO"), st = w ? "won" : "lost";
    t.kalshi = r.result;
    if (t.status === st) continue;
    const was = t.status;
    Object.assign(t, { status: st, pnl: pnlOf(t, w), settled_utc: t.settled_utc || now.toISOString() });
    if (was === "open") settled.push(t); else { t.regraded = was; regraded.push(t); }
  }
  return { settled, regraded };
}
export async function resultsLoad(state, status, now) {
  if (process.env.KALSHI_RESULTS_DISABLE) return;
  state.kalshiResults ||= {};
  if (state.kalshiPartialRead === 2 && now - (state.kalshiResultsAt || 0) < HOUR) { status.kalshi_results = Object.keys(state.kalshiResults).length + " saved"; return; }
  const first = !Object.keys(state.kalshiResults).length, reread = first || state.kalshiPartialRead !== 2, minTs = Math.floor((now - (reread ? 21 : 4) * 86400e3) / 1000);
  const all = []; let cursor = "";
  for (let p = 0; p < 10; p++) {
    const j = await getJson(`${KALSHI}/markets?series_ticker=KXRAIN&status=settled&min_close_ts=${minTs}&limit=1000${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`);
    all.push(...(j.markets || [])); cursor = j.cursor; if (!cursor || !(j.markets || []).length) break;
  }
  Object.assign(state.kalshiResults, readResults(all));
  // markets that ended without YES or NO, as Kalshi sent them (last 30), so an unread kind of result is visible
  const odd = all.filter(m => !/^(yes|no)$/i.test(m.result || "")).map(m => ({ t: m.ticker, status: m.status, result: m.result ?? null, v: m.settlement_value_dollars ?? null, v0: m.settlement_value ?? null, ev: m.expiration_value ?? null, close: m.close_time ?? null })).slice(0, 30);
  state.kalshiOdd = { at: now.toISOString(), read: all.length, odd };
  const newest = all.filter(m => kalDate(m)).sort((a, b) => kalDate(b).localeCompare(kalDate(a)))[0], src = newest ? ruleSource(newest) : null;
  if (src) {
    if (state.kalshiRules && state.kalshiRules.source !== src) status.kalshi_rules_changed = `${state.kalshiRules.source} -> ${src}`;
    state.kalshiRules = { source: src, date: kalDate(newest), primary: String(newest.rules_primary || "").slice(0, 600), secondary: String(newest.rules_secondary || "").slice(0, 900) };
  }
  state.kalshiResultsAt = now.getTime(); state.kalshiPartialRead = 2;
  status.kalshi_results = `${Object.keys(state.kalshiResults).length} saved, source ${src || "unknown"}`;
}
/** SUMMARY lines: how often Kalshi and the final NWS report disagree */
export function resultLines(state) {
  const K = state.kalshiResults || {}, all = Object.keys(K), ks = all.filter(k => K[k].result !== "scalar"), part = all.filter(k => K[k].result === "scalar").sort(); if (!all.length) return ["No results read yet."];
  const both = ks.filter(k => state.outcomes && state.outcomes[k] != null), diff = both.filter(k => (K[k].result === "yes") !== (state.outcomes[k] >= 0.005));
  const missing = ks.filter(k => state.cliCompare && state.cliCompare[k] && /^M/.test(state.cliCompare[k].final || ""));
  return [`Settlement source in Kalshi's rules: ${state.kalshiRules ? state.kalshiRules.source : "unknown"}. Paper trades are graded with Kalshi's own result.`, "",
    `City-days with both results: ${both.length}. Same side: ${both.length - diff.length}. Different: ${diff.length}.`,
    ...diff.map(k => `- ${k}: Kalshi ${K[k].result.toUpperCase()}${K[k].value != null ? " (" + K[k].value + ")" : ""}, NWS ${state.outcomes[k]} in`),
    ...missing.map(k => `- ${k}: NWS missing (M), Kalshi ${K[k].result.toUpperCase()}${K[k].value != null ? " (" + K[k].value + ")" : ""}`),
    ...(part.length ? ["", `Partial payouts (no YES or NO winner): ${part.length}.`, ...part.map(k => `- ${k}: YES paid ${K[k].payC}¢, NO ${Math.round((100 - K[k].payC) * 100) / 100}¢`)] : [])];
}
