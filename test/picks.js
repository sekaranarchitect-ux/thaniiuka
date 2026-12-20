// Dec 16: picks messages (buy / quiet hours / sell / morning list)
import assert from "node:assert";
import { pickMessages } from "../src/picks.js";
process.env.NTFY_TOPIC = "test";
const cfg = { picks: { enabled: true, books: ["P_fade_nbm_tp", "N_consensus"], take_profit_books: ["P_fade_nbm_tp"], quiet_ct: [22, 7], morning_ct: 7, slippage_c: 2, stake_usd: 5 },
  books: { P_fade_nbm_tp: { exit: { kind: "take_profit", take_profit_c: 12 } }, N_consensus: {} } };
const sent = []; const notify = async (t, title, body) => sent.push({ title, body });
const state = {};
const tr = (book, city, side, priceC, d = "2026-12-16") => ({ book, city, market_date: d, side, priceC, why: "test" });
// 1 PM CT (19:00Z): buy message sent immediately, one per city-side even if two books buy
await pickMessages({ state, cfg, fresh: [tr("P_fade_nbm_tp", "Miami", "NO", 56), tr("N_consensus", "Miami", "NO", 56), tr("Other", "Dallas", "YES", 20)], sold: [], seenBy: {}, now: new Date("2026-12-16T19:00:00Z"), notify });
assert.equal(sent.length, 1, "one buy message for Miami, none for a book not in picks");
assert.match(sent[0].title, /BUY NO: Miami at ≤58¢/); assert.match(sent[0].body, /sell at 68¢/);
// 11 PM CT (05:00Z next day): new pick is held, not sent
await pickMessages({ state, cfg, fresh: [tr("N_consensus", "Atlanta", "YES", 80, "2026-12-17")], sold: [], seenBy: {}, now: new Date("2026-12-17T05:00:00Z"), notify });
assert.equal(sent.length, 1, "quiet hours: no message");
// sell signal in the afternoon
await pickMessages({ state, cfg, fresh: [], sold: [{ book: "P_fade_nbm_tp", city: "Miami", market_date: "2026-12-16", side: "NO", sold_bidC: 69, sell_why: "take profit" }], seenBy: {}, now: new Date("2026-12-16T21:00:00Z"), notify });
assert.match(sent[1].title, /SELL NO: Miami now at 69¢ \(bought 56¢\)/);
// morning list at 7 AM CT Dec 17 (13:00Z) shows Atlanta with its current ask
await pickMessages({ state, cfg, fresh: [], sold: [], seenBy: { "Atlanta|2026-12-17": { m: { yesBid: 79, yesAsk: 81 }, meas: { total: 0 } } }, now: new Date("2026-12-17T13:00:00Z"), notify });
assert.match(sent[2].title, /Picks this morning: 1 open/); assert.match(sent[2].body, /Atlanta today .* still buyable: ask 81¢ \(limit 82¢\), hold/);
await pickMessages({ state, cfg, fresh: [], sold: [], seenBy: {}, now: new Date("2026-12-17T13:30:00Z"), notify });
assert.equal(sent.length, 3, "morning list only once");
console.log("PICKS CHECKS PASSED");
// send_now: seeds open trades of the allowed books and sends the list immediately, filtered to those books
{
  const st = { trades: [{ book: "N_consensus", city: "West Palm Beach", market_date: "2026-12-18", side: "YES", priceC: 85, status: "open" }, { book: "I_fade_yes", city: "Detroit", market_date: "2026-12-18", side: "NO", priceC: 40, status: "open" }],
    picks: { "Columbus, OH|2026-12-18|NO": { city: "Columbus, OH", date: "2026-12-18", side: "NO", priceC: 72, limit: 74, books: ["P_fade_nbm_tp"], target: 84 } } };
  const c2 = { ...cfg, picks: { ...cfg.picks, books: ["N_consensus", "F_radar_dry"], send_now: "x1" } };
  const out = []; const nt = async (t, title, body) => out.push({ title, body });
  await pickMessages({ state: st, cfg: c2, fresh: [], sold: [], seenBy: { "West Palm Beach|2026-12-18": { m: { yesBid: 77, yesAsk: 78 }, meas: { total: 0 } } }, now: new Date("2026-12-17T14:15:00Z"), notify: nt });
  assert.equal(out.length, 1); assert.match(out[0].title, /Picks now: 1 open/); assert.match(out[0].body, /West Palm Beach tomorrow .*still buyable: ask 78¢/); assert.ok(!/Columbus|Detroit/.test(out[0].body), "only the allowed books");
  await pickMessages({ state: st, cfg: c2, fresh: [], sold: [], seenBy: {}, now: new Date("2026-12-17T14:20:00Z"), notify: nt });
  assert.equal(out.length, 1, "send_now only once per id");
  console.log("PICKS SEND_NOW PASSED");
}
// Dec 20: split book shows both prices; the resting second half sends nothing new
{
  const st = {}; const out = []; const nt = async (t, title, body) => out.push({ title, body });
  const c3 = { picks: { enabled: true, books: ["N_value", "N_split"], quiet_ct: [22, 7], slippage_c: 0, stake_usd: 5 }, books: { N_value: {}, N_split: { split: { under_c: 9 } } } };
  await pickMessages({ state: st, cfg: c3, fresh: [{ book: "N_value", city: "Houston", market_date: "2026-12-21", side: "YES", priceC: 84, why: "w" }, { book: "N_split", city: "Houston", market_date: "2026-12-21", side: "YES", priceC: 84, restingLimitC: 75, why: "w" }], sold: [], seenBy: {}, now: new Date("2026-12-20T15:00:00Z"), notify: nt });
  assert.equal(out.length, 1); assert.match(out[0].body, /buy YES at ≤84¢ \(half now\), and a limit for the other half at 75¢/);
  await pickMessages({ state: st, cfg: c3, fresh: [{ book: "N_split", city: "Houston", market_date: "2026-12-21", side: "YES", priceC: 75, resting: true, why: "w" }], sold: [], seenBy: {}, now: new Date("2026-12-20T18:00:00Z"), notify: nt });
  assert.equal(out.length, 1, "resting fill sends no new BUY");
  console.log("PICKS SPLIT PASSED");
}
