// Checks the 5-minute accumulation logic: resets, the period running at midnight, QC failures, traces.
import assert from "node:assert/strict";
const { hfMeasured } = await import("../src/sources.js");
const t0 = 1_800_000_000, m = 300;                  // 5-minute steps
const R = (k, mm, wx = "", qc = "V") => [t0 + k * m, t0 + k * m + 420, mm, wx, qc];
const obj = list => Object.fromEntries(list.map(r => [String(r[0]), r]));
// 0.5 mm already in the period before midnight (k<=2), midnight at k=2.5; period rises to 1.0 then resets, new period to 0.75
const recs = obj([R(0, 0.25), R(1, 0.5), R(2, 0.5), R(3, 0.75), R(4, 1.0), R(5, 0, "-RA"), R(6, 0.5, "-RA"), R(7, 0.75, "-RA"), R(8, 9.9, "", "X")]);
const mid = (t0 + 2.5 * m) * 1000;
let h = hfMeasured(recs, mid, (t0 + 8 * m) * 1000);
console.log(h);
assert.equal(h.total, Math.round(((1.0 - 0.5) + 0.75) / 25.4 * 100) / 100);   // 1.25 mm since midnight, QC-failed 9.9 ignored
// dry day with drizzle reported -> trace
h = hfMeasured(obj([R(0, 0), R(1, 0, "DZ"), R(2, 0, "DZ")]), (t0 + 0.5 * m) * 1000, (t0 + 3 * m) * 1000);
assert.equal(h.total, 0); assert.equal(h.trace, true);
// one 0.25 mm step (= 0.01 in) counts as measurable
h = hfMeasured(obj([R(0, 0), R(1, 0.254)]), (t0 + 0.5 * m) * 1000, (t0 + 2 * m) * 1000);
assert.equal(h.total, 0.01);
console.log("HF CHECKS PASSED");
