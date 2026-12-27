import assert from "node:assert"; import fs from "node:fs"; import { shadowLines, dewLines, recordCalls } from "../src/research.js";
const c = JSON.parse(fs.readFileSync("config.json")); assert.deepEqual(c.picks.books, ["F_radar_dry"]); for (const b of ["N_value", "N_split"]) assert.ok(c.books[b].enabled, b + " still trades on paper");
const R = (d, o) => ({ date: d, ...o }), S = { kalshiResults: {}, calls: {} }, add = (k, d, y, o) => { S.kalshiResults[k + "|" + d] = { result: y ? "yes" : "no" }; S.calls[k + "|" + d] = R(d, o); };
add("A", "2026-12-28", 1, { eve: { yesBid: 88, yesAsk: 90, mid: 89, nbs: 95 } }); add("B", "2026-12-26", 1, { eve: { yesBid: 88, yesAsk: 90, mid: 89 } });   // B: before the start day
add("C", "2026-12-28", 0, { morn: { yesBid: 30, yesAsk: 32, mid: 31, nbs: 25 } }); add("D", "2026-12-28", 0, { morn: { yesBid: 40, yesAsk: 42, mid: 41, nbs: 25 } });   // D: a gap signal, left out
add("E", "2026-12-28", 0, { morn: { yesBid: 30, yesAsk: 32, mid: 31, nbs: 25, measured: 0.01 } });
add("F", "2026-12-28", 0, { eve: { yesBid: 74, yesAsk: 76, mid: 75, nbs: 88, dewGapF: 22 } }); add("G", "2026-12-28", 1, { eve: { yesBid: 74, yesAsk: 76, mid: 75, nbs: 88, dewGapF: 5.4 } });
const t = shadowLines(S).join("\n"); assert.match(t, /86-97¢ .*Dec 27 on.*\| 1\/1 \| 9\.4¢/); assert.match(t, /outside the morning gap rule .*\| 1\/1 \| 28\.5¢/);
assert.match(dewLines(S).join("\n"), /under 15°F \| 1 \| 1 \|\n\| 15°F or more \| 1 \| 0 \|/); assert.deepEqual(dewLines({}), ["No settled city-days yet."]);
const Z = { calls: {} }; recordCalls(Z, [{ c: { city: "A", station: "K" }, m: { date: "2026-12-28", yesBid: 50, yesAsk: 52 }, f: { v2: 50 }, obs: { air: { dewDep: 10 } } }], "eve", new Date("2026-12-28T01:00:00Z"));
assert.equal(Z.calls["A|2026-12-28"].eve.dewGapF, 18);
console.log("DEC 27 CHECKS PASSED");
