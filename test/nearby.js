// Checks the upwind-airport reader on a made-up national report file (same layout as aviationweather.gov's cache).
import assert from "node:assert/strict";
import { parseMetarCsv, summarise, upwind } from "../src/nearby.js";
const now = Date.UTC(2026, 11, 15, 0, 30), iso = m => new Date(now - m * 60e3).toISOString().replace(".000", "");
const rows = [
  ["KOKC 150025Z 18010KT 10SM -RA OVC020 08/06 A2990", "KOKC", iso(5), 35.39, -97.6],                 // our airport itself: ignored
  ["KPWA 150015Z 25012KT 5SM RA BR OVC012 07/06 A2991", "KPWA", iso(15), 35.53, -97.65],             // 16 km N, raining
  ["KCSM 150010Z 26015KT 3SM +TSRA OVC010 09/08 A2992", "KCSM", iso(20), 35.34, -99.2],              // 145 km W, storm
  ["KTUL 150020Z 18008KT 10SM VCSH OVC040 10/05 A2989", "KTUL", iso(10), 36.2, -95.89],              // 180 km and vicinity only
  ["KDFW 150020Z 18008KT 10SM -RA OVC040 10/05 A2989", "KDFW", iso(10), 32.9, -97.04],               // 280 km: too far
  ["KEND 142200Z 18008KT 10SM -RA OVC040 10/05 A2989", "KEND", iso(150), 36.34, -97.92],             // stale
];
const csv = "No errors\nNo warnings\n12 ms\ndata source=metars\n6 results\nraw_text,station_id,observation_time,latitude,longitude,temp_c\n" +
  rows.map(r => `${r[0]},${r[1]},${r[2]},${r[3]},${r[4]},5`).join("\n") + "\n";
const reps = parseMetarCsv(csv); assert.equal(reps.length, 6);
const mem = { KCSM: now - 40 * 60e3 };
const s = summarise(reps, { KOKC: { lat: 35.39, lon: -97.6 } }, now, mem).KOKC;
console.log(JSON.stringify(s));
assert.equal(s.n, 2); assert.deepEqual(s.rain.map(x => x.id), ["KPWA", "KCSM"]);
assert.equal(s.rain[1].kind, "storm"); assert.equal(s.rain[1].sinceMin, 40); assert.equal(s.rain[0].sinceMin, 15);
const u = upwind(s, 260); assert.equal(u.upRain, 1); assert.ok(u.rain.find(x => x.id === "KCSM").up);
console.log("NEARBY CHECKS PASSED");
