import assert from "node:assert";
import { readResults, ruleSource, applyResults, resultLines } from "../src/kalshi_results.js";
const M = (c, code, d, result, x = {}) => ({ ticker: `KXRAIN-26DEC${d}-${code}`, event_ticker: `KXRAIN-26DEC${d}`, yes_sub_title: c, result, ...x });
const K = readResults([M("Miami", "MIA", 17, "no"), M("Houston", "HOU", 17, "yes", { expiration_value: "0.01" }), M("Austin", "AUS", 17, "")]);
assert.equal(K["Miami|2026-12-17"].result, "no"); assert.equal(K["Houston|2026-12-17"].value, "0.01"); assert.equal(K["Austin|2026-12-17"], undefined, "no result yet");
assert.equal(ruleSource({ rules_primary: "x", rules_secondary: "as reported by the Weather Company" }), "The Weather Company"); assert.equal(ruleSource({ rules_primary: "National Weather Service's Climatological Report" }), "NWS climate report");
const T = (city, code, side, status, pnl) => ({ city, ticker: `KXRAIN-26DEC17-${code}`, market_date: "2026-12-17", side, status, pnl });
const state = { kalshiResults: K, outcomes: { "Houston|2026-12-17": 0, "Austin|2026-12-17": 0 }, cliCompare: { "Miami|2026-12-17": { final: "MM" } },
  trades: [T("Miami", "MIA", "YES", "open"), T("Houston", "HOU", "NO", "won", 1), T("Houston", "HOU", "YES", "sold", 3), T("Austin", "AUS", "NO", "won", 1)] };
const r = applyResults(state, (t, w) => (w ? 1 : -10), new Date());
assert.equal(state.trades[0].status, "lost"); assert.equal(r.settled.length, 1); assert.equal(state.trades[1].status, "lost"); assert.equal(state.trades[1].pnl, -10); assert.equal(state.trades[1].regraded, "won");
assert.equal(state.trades[2].status, "sold", "sold trades stay"); assert.equal(state.trades[3].status, "won");
assert.equal(applyResults(state, () => 0, new Date()).regraded.length, 0, "only once");
assert.match(resultLines(state).join("\n"), /Different: 1/); assert.match(resultLines(state).join("\n"), /Miami.*missing/);
console.log("KALSHI RESULTS CHECKS PASSED");
