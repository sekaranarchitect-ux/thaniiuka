// Checks the MRMS reader on made-up GRIB2 files (no internet): both packings NOAA uses, positions, rates, accumulation.
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { parseGrib2, rateAt, accumSince, decodePngValues } from "../src/mrms.js";
const NI = 200, NJ = 100, LA1 = 40.995, LO1 = 260.005, D = 0.01;
const Y = new Float64Array(NI * NJ).fill(0);                      // mm/hr
for (let j = 0; j < NJ; j++) for (let i = 0; i < NI; i++) {
  const lat = LA1 - j * D, lon = LO1 + i * D - 360;
  if (Math.hypot((lat - 40.5) * 111, (lon + 99.5) * 84) <= 4) Y[j * NI + i] = 5.0;        // a 5 mm/hr shower at 40.5, -99.5
  if (i < 5) Y[j * NI + i] = -3;                                                       // no coverage strip
}
const X = Array.from(Y, y => Math.round(y * 10 + 30));               // R = -30, E = 0, D = 1 -> Y = (X - 30) / 10
const u32 = v => { const b = Buffer.alloc(4); b.writeUInt32BE(v); return b; };
const s32 = v => u32(v < 0 ? 2 ** 31 + Math.abs(v) : v), s16 = v => { const b = Buffer.alloc(2); b.writeUInt16BE(v < 0 ? 0x8000 + Math.abs(v) : v); return b; };
function sec(num, body) { return Buffer.concat([u32(5 + body.length), Buffer.from([num]), body]); }
function grib(tpl, bits, dataBytes) {
  const s3 = Buffer.alloc(67); s3.writeUInt16BE(0, 7);             // template 3.0 (octets 13-14 -> body offset 7)
  u32(NI).copy(s3, 25); u32(NJ).copy(s3, 29); s32(Math.round(LA1 * 1e6)).copy(s3, 41); s32(Math.round(LO1 * 1e6)).copy(s3, 45);
  s32(Math.round((LA1 - (NJ - 1) * D) * 1e6)).copy(s3, 50); s32(Math.round((LO1 + (NI - 1) * D) * 1e6)).copy(s3, 54);
  u32(Math.round(D * 1e6)).copy(s3, 58); u32(Math.round(D * 1e6)).copy(s3, 62); s3[66] = 0;
  const s5 = Buffer.alloc(16); u32(NI * NJ).copy(s5, 0); s5.writeUInt16BE(tpl, 4); s5.writeFloatBE(-30, 6); s16(0).copy(s5, 10); s16(1).copy(s5, 12); s5[14] = bits;
  const body = Buffer.concat([sec(1, Buffer.alloc(16)), sec(3, s3), sec(4, Buffer.alloc(29)), sec(5, s5), sec(6, Buffer.from([255])), sec(7, dataBytes), Buffer.from("7777")]);
  const s0 = Buffer.alloc(16); s0.write("GRIB", 0); s0[7] = 2; s0.writeBigUInt64BE(BigInt(16 + body.length), 8);
  return Buffer.concat([s0, body]);
}
// simple packing, 8 bits
const g0 = parseGrib2(grib(0, 8, Buffer.from(X)));
// PNG packing, 16-bit grey, mixed row filters
function png16(vals) {
  const rows = [];
  for (let y = 0; y < NJ; y++) {
    const f = y % 2, row = Buffer.alloc(NI * 2 + 1); row[0] = f; const raw = Buffer.alloc(NI * 2);
    for (let x = 0; x < NI; x++) raw.writeUInt16BE(vals[y * NI + x], x * 2);
    for (let k = 0; k < raw.length; k++) row[k + 1] = (raw[k] - (f === 1 && k >= 2 ? raw[k - 2] : 0)) & 255;
    rows.push(row);
  }
  const chunk = (t, d) => { const b = Buffer.alloc(12 + d.length); b.writeUInt32BE(d.length, 0); b.write(t, 4, "ascii"); d.copy(b, 8); return b; };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(NI, 0); ih.writeUInt32BE(NJ, 4); ih[8] = 16; ih[9] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ih), chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}
assert.equal(decodePngValues(png16(X)).vals[5], X[5]);
const g41 = parseGrib2(grib(41, 16, png16(X)));
for (const g of [g0, g41]) {
  assert.equal(g.ni, NI); assert.ok(Math.abs(g.lo1 - LO1) < 1e-6);
  const at = rateAt(g, 40.5, -99.5), edge = rateAt(g, 40.5, -99.42), dry = rateAt(g, 40.2, -98.6), nocov = rateAt(g, 40.5, -99.97);
  console.log({ at, edge, dry, nocov });
  assert.equal(at.rateMmHr, 5); assert.equal(edge.rateMmHr, 0); assert.equal(edge.max10MmHr, 5, "shower within 10 km");
  assert.equal(dry.max10MmHr, 0); assert.equal(nocov.rateMmHr, 0, "no-coverage (-3) is not rain");
}
const t0 = Date.UTC(2026, 11, 11, 6), hist = Array.from({ length: 31 }, (_, k) => ({ t: t0 + k * 2 * 60e3, rate: 25.4 }));   // 1 in/hr for an hour
assert.equal(accumSince(hist, t0, t0 + 3 * 3600e3), 1); assert.equal(accumSince(hist, t0 + 30 * 60e3, t0 + 3 * 3600e3), 0.5);
assert.equal(accumSince([{ t: t0, rate: 25.4 }, { t: t0 + 30 * 60e3, rate: 25.4 }], t0 - 1, t0 + 3600e3), 0, "30-minute gap is not filled");
console.log("MRMS CHECKS PASSED");
