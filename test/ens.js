import assert from "node:assert";
import { ensStats } from "../src/model.js"; import { count } from "../src/sources.js";
const H = 3600, time = [H, 2 * H], mk = v => [v * 25.4, 0];
const g = { time, precipitation: mk(0), precipitation_member01: mk(0.02) }, e = { time, precipitation: mk(0.06), precipitation_member01: mk(0.2) };
assert.deepEqual(ensStats({ gefs: g, ecens: e }, 0, 2 * H * 1000), { gefs: 50, ec: 100, p05: 50, p10: 25, med: 0.06, hi: 0.2 });
assert.equal(ensStats({ gefs: undefined, ecens: null }, 0, 1), null);
assert.equal(ensStats({ gefs: g }, 0, 2 * H * 1000).ec, null);
assert.equal(count({ volume_fp: "1234.00" }, "volume"), 1234); assert.equal(count({ volume: 7 }, "volume"), 7); assert.equal(count({}, "volume"), null);
console.log("ENSEMBLE DETAIL CHECKS PASSED");
