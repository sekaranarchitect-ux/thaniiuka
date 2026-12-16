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
