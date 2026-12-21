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
    const res = String(m.result || "").toLowerCase(); if (res !== "yes" && res !== "no") continue;
    const city = cityFromText([m.yes_sub_title, m.subtitle, m.title, m.no_sub_title].filter(Boolean).join(" ")), date = kalDate(m);
    if (!city || !date) continue;
    const k = city + "|" + date, strike = m.floor_strike == null ? 0 : +m.floor_strike;
    if (!out[k] || strike < out[k].strike) out[k] = { result: res, ticker: m.ticker, value: m.expiration_value ?? null, strike };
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
    if (!r || r.ticker !== t.ticker || !["open", "won", "lost", "unsettled"].includes(t.status)) continue;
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
  if (now - (state.kalshiResultsAt || 0) < HOUR) { status.kalshi_results = Object.keys(state.kalshiResults).length + " saved"; return; }
  const first = !Object.keys(state.kalshiResults).length, minTs = Math.floor((now - (first ? 21 : 4) * 86400e3) / 1000);
  const all = []; let cursor = "";
  for (let p = 0; p < 10; p++) {
    const j = await getJson(`${KALSHI}/markets?series_ticker=KXRAIN&status=settled&min_close_ts=${minTs}&limit=1000${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`);
    all.push(...(j.markets || [])); cursor = j.cursor; if (!cursor || !(j.markets || []).length) break;
  }
  Object.assign(state.kalshiResults, readResults(all));
  const newest = all.filter(m => kalDate(m)).sort((a, b) => kalDate(b).localeCompare(kalDate(a)))[0], src = newest ? ruleSource(newest) : null;
  if (src) {
    if (state.kalshiRules && state.kalshiRules.source !== src) status.kalshi_rules_changed = `${state.kalshiRules.source} -> ${src}`;
    state.kalshiRules = { source: src, date: kalDate(newest), primary: String(newest.rules_primary || "").slice(0, 600), secondary: String(newest.rules_secondary || "").slice(0, 900) };
  }
  state.kalshiResultsAt = now.getTime();
  status.kalshi_results = `${Object.keys(state.kalshiResults).length} saved, source ${src || "unknown"}`;
}
/** SUMMARY lines: how often Kalshi and the final NWS report disagree */
export function resultLines(state) {
  const K = state.kalshiResults || {}, ks = Object.keys(K); if (!ks.length) return ["No results read yet."];
  const both = ks.filter(k => state.outcomes && state.outcomes[k] != null), diff = both.filter(k => (K[k].result === "yes") !== (state.outcomes[k] >= 0.005));
  const missing = ks.filter(k => state.cliCompare && state.cliCompare[k] && /^M/.test(state.cliCompare[k].final || ""));
  return [`Settlement source in Kalshi's rules: ${state.kalshiRules ? state.kalshiRules.source : "unknown"}. Paper trades are graded with Kalshi's own result.`, "",
    `City-days with both results: ${both.length}. Same side: ${both.length - diff.length}. Different: ${diff.length}.`,
    ...diff.map(k => `- ${k}: Kalshi ${K[k].result.toUpperCase()}${K[k].value != null ? " (" + K[k].value + ")" : ""}, NWS ${state.outcomes[k]} in`),
    ...missing.map(k => `- ${k}: NWS missing (M), Kalshi ${K[k].result.toUpperCase()}${K[k].value != null ? " (" + K[k].value + ")" : ""}`)];
}
