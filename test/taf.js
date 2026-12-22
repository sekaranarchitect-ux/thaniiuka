import assert from "node:assert"; import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { tafParts, tafWindow, tafLoad, wetHours, windKt } from "../src/taf.js"; import { shadowLines } from "../src/research.js";
const h = n => 1797897600 + n * 3600, T = { icaoId: "KDEN", issueTime: "2026-12-21T23:20:00.000Z", validTimeFrom: h(0), validTimeTo: h(24), fcsts: [
  { timeFrom: h(0), timeTo: h(6), wxString: null }, { timeFrom: h(6), timeTo: h(10), fcstChange: "FM", wxString: "-SN BR" }, { timeFrom: h(10), timeTo: h(14), fcstChange: "TEMPO", wxString: "SHSN" }, { timeFrom: h(14), timeTo: h(24), fcstChange: "FM", wxString: "VCSH" }] };
const t = tafParts(T); assert.equal(t.parts.length, 2, "vicinity showers do not count");
assert.deepEqual(tafWindow(t, h(4) * 1000, h(28) * 1000), { cov: 83, main: 4, maybe: 4, wx: "light snow/snow" });
assert.equal(tafWindow(t, h(30) * 1000, h(40) * 1000), null); assert.equal(tafWindow(undefined, 0, 1), null);
const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "taf-")), "t.json"); let n = 0, st = {};
const f = async () => { n++; return { ok: true, json: async () => [T] }; };
await tafLoad(["KDEN"], st, { now: h(0) * 1000, fetchFn: f, file }); await tafLoad(["KDEN"], st, { now: h(0) * 1000 + 60e3, fetchFn: f, file }); assert.equal(n, 1); assert.equal(st.taf, "1/1");
const R = (x, raw) => ({ obsTime: h(x), rawOb: raw });
assert.deepEqual(wetHours([R(1, "K 1 10SM -RA OVC010 RMK A"), R(1.5, "K -RA"), R(2, "K -SN"), R(3, "K 10SM CLR RMK RAE10")], h(0) * 1000, h(4) * 1000), { hours: 2, light: true });
assert.equal(wetHours([R(1, "K RA")], h(0) * 1000, h(4) * 1000).light, false); assert.equal(windKt("KDEN 220053Z 36012G20KT 10SM"), 12); assert.equal(windKt("KDEN 00000KT"), 0);
assert.match(shadowLines({ calls: { "A|2026-12-22": { date: "2026-12-22", eve: { mid: 30, yesBid: 29, yesAsk: 31, v2: 10 } } }, outcomes: { "A|2026-12-22": 0 } }).join(), /new days\) \| 1\/1/);
console.log("TAF CHECKS PASSED");
