// Checks the Synoptic reader with a made-up API response (no token or internet needed).
import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
process.env.OM_CACHE = fs.mkdtempSync(path.join(os.tmpdir(), "syn-")); process.env.SYNOPTIC_TOKEN = "test";
const t0 = Math.floor(Date.now() / 1000 / 3600) * 3600 - 6 * 3600;   // a recent hour (kept within the 30-hour memory)
const times = [], hr = [], mid = [];
for (let k = -10; k <= 40; k++) { const t = t0 + k * 60; times.push(new Date(t * 1000).toISOString()); hr.push(k < 0 ? 0.02 : k < 20 ? 0.02 + 0.001 * k : 0.001 * (k - 20)); mid.push(k < 0 ? null : 0.001 * k); }
let calls = 0;
globalThis.fetch = async url => { calls++; const u = new URL(url);
  const st = u.searchParams.get("stid").split(",");
  return { ok: true, status: 200, json: async () => ({ SUMMARY: { RESPONSE_CODE: 1 }, STATION: st.filter(s => s === "KMSP1M").map(s => ({ STID: s,
    OBSERVATIONS: { date_time: times, precip_accum_one_hour_set_1: hr, precip_accum_since_local_midnight_set_1: mid } })) }) }; };
const { synopticLoad, synMeasured } = await import("../src/synoptic.js");
const status = {}; const st = await synopticLoad(["KMSP", "KDFW"], status);
console.log(status);
const r = synMeasured(st.KMSP, t0 * 1000, (t0 + 40 * 60) * 1000);
console.log(r);
assert.ok(Math.abs(r.total - 0.04) <= 0.01, "total since midnight about 0.04 in");
assert.ok(r.first01T && r.first01T <= (t0 + 10 * 60) * 1000, "first 0.01 found");
assert.ok(!fs.readFileSync(path.join(process.env.OM_CACHE, "syn.json"), "utf8").includes("test"), "token not stored");
const before = calls; await synopticLoad(["KMSP", "KDFW"], {}); assert.equal(calls - before, 1, "one request per 20 stations after backfill");
// account without 1-minute access: falls back to regular station ids with hfmetars=1
fs.rmSync(path.join(process.env.OM_CACHE, "syn.json"));
const urls = [];
globalThis.fetch = async url => { urls.push(url); const u = new URL(url); const st = u.searchParams.get("stid").split(",");
  if (st[0].endsWith("1M")) return { ok: true, status: 200, json: async () => ({ SUMMARY: { RESPONSE_CODE: 2, RESPONSE_MESSAGE: "No stations found for this request, or your account does not have access" } }) };
  return { ok: true, status: 200, json: async () => ({ SUMMARY: { RESPONSE_CODE: 1 }, STATION: st.filter(s => s === "KMSP").map(s => ({ STID: s, OBSERVATIONS: { date_time: times, precip_accum_since_local_midnight_set_1: mid } })) }) }; };
const s1 = {}; await synopticLoad(["KMSP", "KDFW"], s1); const s2 = {}; const st2 = await synopticLoad(["KMSP", "KDFW"], s2);
const mod = await import("../src/synoptic.js");
console.log(s1.synoptic, "|", s2.synoptic);
assert.equal(mod.synMode, "5min"); assert.ok(urls.some(u => /hfmetars=1/.test(u) && /stid=KMSP,KDFW/.test(u))); assert.ok(st2.KMSP);
console.log("SYNOPTIC CHECKS PASSED");
