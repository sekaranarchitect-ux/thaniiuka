// Checks the nowcast on made-up radar grids (no internet): a shower 90 km west of an airport moving east at 40 km/h.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
process.env.OM_CACHE = fs.mkdtempSync(path.join(os.tmpdir(), "nc-"));
const { nowcastIngest, nowcastFor, nowcastReset, motion, cropAt } = await import("../src/nowcast.js");
const LA1 = 37.995, LO1 = 260.005, D = 0.01, NI = 500, NJ = 400;
const AP = { lat: 35, lon: -97.5 }, km = 111.32 * Math.cos(35 * Math.PI / 180);
function grid(cx, cy, rate = 5, extra = []) {                         // blob centre in km east/north of the airport
  const vals = new Float32Array(NI * NJ);
  for (let j = 0; j < NJ; j++) for (let i = 0; i < NI; i++) {
    const lat = LA1 - j * D, lon = LO1 + i * D - 360, x = (lon - AP.lon) * km, y = (lat - AP.lat) * 111.32;
    if (Math.hypot((x - cx) / 1.6, y - cy) <= 25) vals[j * NI + i] = rate * (1 + 0.3 * Math.sin(x / 7) * Math.cos(y / 5));   // textured, elongated N-S
    for (const e of extra) if (Math.hypot(x - e[0], y - e[1]) <= 12) vals[j * NI + i] = 2;
    if (i > NI - 3) vals[j * NI + i] = -3;
  }
  return { ni: NI, nj: NJ, la1: LA1, lo1: LO1, di: D, dj: D, scan: 0, vals };
}
const t0 = Date.UTC(2026, 11, 15, 0, 0), pts = { KTST: AP, KFAR: { lat: 21, lon: -157 } };
// 40 km/h east and 10 km/h north; extra static-free shower in the north that moves the same way
const pos = t => [-130 + 40 * t / 60, -25 + 10 * t / 60];
let res;
for (const t of [-12, -8, -4, 0]) { const [x, y] = pos(t); res = nowcastIngest(grid(x, y, 5, [[x + 20, y + 80]]), pts, t0 + t * 60e3, {}); }
const m = res.KTST.motion; console.log("motion", m);
assert.ok(Math.abs(m.vx - 40) < 6 && Math.abs(m.vy - 10) < 6, "speed and direction found");
assert.ok(m.fromDeg > 240 && m.fromDeg < 270, "comes from the west-southwest");
assert.ok(!res.KFAR, "outside the radar window is skipped");
nowcastReset();
const nc = nowcastFor("KTST", t0 + 60e3, 600); console.log("nowcast", { ...nc, motion: undefined });
// blob leading edge: centre x = -130, half-width 40 km -> edge at -90 km, about 2.2 h away at 41 km/h; centre y -25 drifts to 0 by +150 min
assert.ok(nc.etaMin > 100 && nc.etaMin < 160, "arrival in about 2 h: " + nc.etaMin);
assert.ok(nc.pct >= 20 && nc.amtIn > 0.01, "rain expected near the end of the 3 h horizon");
const short = nowcastFor("KTST", t0 + 60e3, 60); assert.equal(short.etaMin, null); assert.equal(short.pct, 0, "market ends before it arrives");
assert.equal(nowcastFor("KTST", t0 + 30 * 60e3, 600), null, "too old");
// closer shower: about 40 minutes out, most track variations hit
const pos2 = t => [-75 + 40 * t / 60, 0];
for (const t of [-8, -4, 0]) { const [x, y] = pos2(t); res = nowcastIngest(grid(x, y), pts, t0 + 2 * 3600e3 + t * 60e3, {}); }
nowcastReset(); const close = nowcastFor("KTST", t0 + 2 * 3600e3, 600); console.log("close", { ...close, motion: close.motion.speedKmh });
assert.ok(close.etaMin >= 40 && close.etaMin <= 65, "eta " + close.etaMin); assert.ok(close.pct >= 70, "pct " + close.pct);
// no rain at all: no motion, no arrival
const empty = { ...grid(0, 0, 0) }; const a = cropAt(empty, 35, -97.5).cells; assert.equal(motion(a, a, 10, 35), null);
// raining over the airport now
for (const t of [-8, 0]) res = nowcastIngest(grid(-10 + 30 * t / 60, 0), pts, t0 + 3600e3 + t * 60e3, {});
nowcastReset(); const now2 = nowcastFor("KTST", t0 + 3600e3, 300); console.log("raining", { ...now2, motion: undefined });
assert.equal(now2.etaMin, 0); assert.ok(now2.rateNowInHr > 0.1);
console.log("NOWCAST CHECKS PASSED");
