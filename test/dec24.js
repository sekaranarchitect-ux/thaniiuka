import assert from "node:assert"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { findField, parseLambert, valueAt, refsLoad, HOURS } from "../src/refs.js"; import { fitLogit, applyLogit, recalFor, rained } from "../src/recal.js";
import { readResults, applyResults, resultLines } from "../src/kalshi_results.js"; import { recordLate, shadowLines, newInputLines } from "../src/research.js"; import { blindNo } from "../src/strategy.js"; import { bookStats } from "../src/ledger.js";
// 1. REFS: field choice, decoding (small file made with GDAL, values checked with ecCodes), loader
const idx = h => [`1:0:d=2026122312:APCP:surface:${h - 1}-${h} hour acc fcst:prob >0.254:prob fcst 0/14`, `2:100:d=2026122312:APCP:surface:${h - 6}-${h} hour acc fcst:prob >0.254:prob fcst 0/14:Neighborhood Probability`,
  `3:200:d=2026122312:APCP:surface:${h - 6}-${h} hour acc fcst:prob >0.254:prob fcst 0/14`, `4:900:d=2026122312:APCP:surface:${h - 6}-${h} hour acc fcst:prob >12.7:prob fcst 0/14`].join("\n");
assert.deepEqual([findField(idx(24), 24).from, findField(idx(24), 24).to], [200, 899]); assert.equal(findField(idx(24), 30), null);
const fx = JSON.parse(fs.readFileSync("test/refs_small.json")), msg = Buffer.from(fx.grib, "base64"), g = parseLambert(msg);
for (const [la, lo, v] of fx.points) assert.ok(Math.abs(valueAt(g, la, lo) - v) < 0.06); assert.equal(valueAt(g, 60, -150), null);
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "refs-")), "r.json"), pts = { KAAA: { lat: fx.points[0][0], lon: fx.points[0][1] } }, now = Date.UTC(2026, 11, 23, 17), seen = [];
const ff = async (u, o = {}) => { seen.push(u); const m = /f(\d\d)\.conus/.exec(u); if (!/refs\.20261223\/12\//.test(u)) return { ok: false, status: 404 };
  return u.endsWith(".idx") ? { ok: true, status: 200, text: async () => idx(+m[1]) } : (assert.equal(o.headers.Range, "bytes=200-899"), { ok: true, status: 206, arrayBuffer: async () => msg.buffer.slice(msg.byteOffset, msg.byteOffset + msg.length) }); };
let st = {}, got; for (let i = 0; i < 3; i++) { st = {}; got = await refsLoad(pts, st, { now: now + i * 60e3, fetchFn: ff, file }); if (i < 2) assert.equal(got, null); }
assert.equal(got.KAAA.rows.length, HOURS.length); assert.equal(got.KAAA.run, Date.UTC(2026, 11, 23, 12)); assert.match(st.refs, /^1 airports, run 12-23T12Z/);
const n0 = seen.length; await refsLoad(pts, {}, { now: now + 4 * 60e3, fetchFn: ff, file }); assert.equal(seen.length, n0, "no repeat");
const bad = {}; assert.equal(await refsLoad(pts, bad, { now, fetchFn: async () => ({ ok: false, status: 503 }), file: file + "2" }), null); assert.match(bad.refs, /not ready.*503/);
// 2. 60-day correction: NBM says 40% but it rains 20% of the time -> corrected near 20%; needs enough days; never uses the day before or later
const h = []; for (let d = 1; d <= 58; d++) for (let i = 0; i < 10; i++) { const p = i % 2 ? 40 : 90; h.push([new Date(Date.UTC(2026, 9, 24 + d)).toISOString().slice(0, 10), "eve", p, p, i % 2 ? (i === 1 ? 1 : 0) : 1, "C" + i]); }
const w = recalFor({}, "2026-12-24", "eve", h); assert.ok(Math.abs(applyLogit(w, 40, 40) - 20) < 2); assert.equal(recalFor({}, "2026-12-24", "morn", h), null); assert.equal(fitLogit(h.slice(0, 50).map(r => r.slice(2, 5))), null);
assert.deepEqual(recalFor({}, "2026-12-24", "eve", [...h, ["2026-12-23", "eve", 40, 40, 1, "Z"]]), w);
// 3. Orlando: listed books never bet NO there, YES still allowed
const c = JSON.parse(fs.readFileSync("config.json")).books; for (const b of ["N_consensus_loose", "T_afternoon_trace"]) { assert.ok(blindNo(c[b], "Orlando", { side: "NO" })); assert.ok(!blindNo(c[b], "Orlando", { side: "YES" })); assert.ok(!blindNo(c[b], "Miami", { side: "NO" })); }
assert.ok(!blindNo(c.X_morning_gap, "Orlando", { side: "NO" }), "frozen rule unchanged"); assert.ok(!blindNo(c.N_consensus, "Orlando", null));
// 5. late price: once, only today's market with 5-6 h left; scored on new days only
const S = { kalshiResults: { "A|2026-12-24": { result: "no" }, "B|2026-12-24": { result: "yes" }, "C|2026-12-24": { result: "scalar", payC: 40 } }, outcomes: { "C|2026-12-24": 0 } }, X = (city, hh, bid, today = true) => ({ c: { city, station: "K" }, m: { date: "2026-12-24", yesBid: bid, yesAsk: bid + 2 }, f: { hoursToEnd: hh }, isToday: today });
recordLate(S, [X("A", 5.9, 5), X("B", 5.5, 20), X("C", 5.5, 5), X("D", 4.9, 5), X("E", 5.5, 5, false)], new Date()); recordLate(S, [X("A", 5.2, 50)], new Date());
assert.equal(S.calls["A|2026-12-24"].late6.yesBid, 5); assert.ok(!S.calls["D|2026-12-24"] && !S.calls["E|2026-12-24"]); const sl = shadowLines(S).join("\n"); assert.match(sl, /3-9¢ .*\| 1\/1 \| 4\.7¢/); assert.match(sl, /10-29¢ .*\| 0\/1 \| -81\.1¢/);
S.calls["A|2026-12-24"].eve = { mid: 20, nbs: 10, nbsCal: 8, refs: 0 }; assert.match(newInputLines(S).join("\n"), /REFS, 7 PM evening before \| 1 \| 0\.000 \| 0\.010 \| 0\.040/);
// 6. partial payouts
const mk = (city, r, v) => ({ ticker: "KXRAIN-26DEC16-" + city.slice(0, 3).toUpperCase(), event_ticker: "KXRAIN-26DEC16", yes_sub_title: city, result: r, settlement_value_dollars: v });
const K = readResults([mk("Miami", "scalar", "0.2600"), mk("Houston", "", null), mk("Austin", "yes", "1.0000")]); assert.deepEqual([K["Miami|2026-12-16"].result, K["Miami|2026-12-16"].payC, K["Houston|2026-12-16"], K["Austin|2026-12-16"].payC], ["scalar", 26, undefined, undefined]);
const T = (side, status, priceC) => ({ book: "B", city: "Miami", ticker: "KXRAIN-26DEC16-MIA", market_date: "2026-12-16", side, status, priceC, contracts: 10, fee: 0.1, cost: priceC / 10, pnl: 0 }), P = { kalshiResults: K, outcomes: {}, trades: [T("NO", "unsettled", 50), T("YES", "open", 50), T("NO", "sold", 50)] };
const r = applyResults(P, () => { throw new Error("not for partial"); }, new Date()); assert.deepEqual(P.trades.map(t => [t.status, t.pnl]), [["partial", 2.3], ["partial", -2.5], ["sold", 0]]); assert.deepEqual([r.settled.length, r.regraded.length], [1, 1]);
assert.equal(applyResults(P, () => 0, new Date()).regraded.length, 0); assert.equal(bookStats(P.trades, "B").done, 3); assert.equal(rained(P, "Miami|2026-12-16"), null); assert.match(resultLines(P).join("\n"), /Miami\|2026-12-16: YES paid 26¢, NO 74¢/);
console.log("DEC 24 CHECKS PASSED");
