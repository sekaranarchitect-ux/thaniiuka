// Checks the radar reader on a made-up image (no internet): PNG decoding, positions, distances and movement.
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { decodePng, parseWld, radarAt, approach } from "../src/radar.js";
const W = 1400, H = 800, geo = parseWld("0.01\n0\n0\n-0.01\n-100.0\n45.0\n");     // 0.01 deg pixels, top-left -100 E, 45 N
function png(px, filters) {           // encode with a mix of PNG row filters so the decoder's unfiltering is tested
  const rows = [];
  for (let y = 0; y < H; y++) {
    const f = filters[y % filters.length], o = y * W, row = Buffer.alloc(W + 1); row[0] = f;
    for (let x = 0; x < W; x++) {
      const a = x ? px[o + x - 1] : 0, b = y ? px[o - W + x] : 0, c = x && y ? px[o - W + x - 1] : 0;
      let pred = 0;
      if (f === 1) pred = a; else if (f === 2) pred = b; else if (f === 3) pred = (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      row[x + 1] = (px[o + x] - pred) & 255;
    }
    rows.push(row);
  }
  const chunk = (type, data) => { const b = Buffer.alloc(12 + data.length); b.writeUInt32BE(data.length, 0); b.write(type, 4, "ascii"); data.copy(b, 8); return b; };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4); ihdr[8] = 8; ihdr[9] = 3;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("PLTE", Buffer.alloc(768)), chunk("IDAT", zlib.deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}
const px = Buffer.alloc(W * H);
const put = (lat, lon, rKm, v) => { const cx = (lon + 100) / 0.01, cy = (45 - lat) / 0.01, kx = 111.32 * Math.cos(lat * Math.PI / 180) * 0.01, ky = 1.1132;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const d = Math.hypot((x - cx) * kx, (y - cy) * ky); if (d <= rKm) px[y * W + x] = Math.max(px[y * W + x], v); } };
put(40.0, -95.0, 10, 140);            // a 37.5 dBZ storm right over "airport A"
put(40.0, -92.0, 8, 115);             // 25 dBZ rain about 60 km west of "airport B" (40.0, -91.3)
px[(45 - 38) / 0.01 * W + (( -96 + 100) / 0.01)] = 200;   // one speckle (clutter) near "airport C"
const img = decodePng(png(px, [0, 1, 2, 3, 4]));
assert.ok(img.px.equals(px), "PNG decodes back to the same pixels with every row filter");
const A = radarAt(img, geo, 40.0, -95.0), B = radarAt(img, geo, 40.0, -91.3), C = radarAt(img, geo, 38.01, -96.0);
console.log({ A, B, C });
assert.equal(A.dbzAt, 37.5); assert.equal(A.nearestKm, 0); assert.ok(A.cover25 > 10);
assert.equal(B.dbzAt, null); assert.ok(B.nearestKm >= 50 && B.nearestKm <= 54, "rain edge about 52 km away"); assert.equal(B.max25, null);
assert.equal(C.nearestKm, null, "a single speckle is not rain"); assert.equal(C.dbzAt, null); assert.equal(C.max100, null);
const now = Date.now(), hist = [{ t: now - 30 * 60e3, nearestKm: 70 }, { t: now - 15 * 60e3, nearestKm: 60 }, { t: now, nearestKm: 50 }];
const ap = approach(hist, now); console.log(ap);
assert.equal(ap.speedKmh, 40); assert.equal(ap.etaMin, 75);
assert.equal(approach([{ t: now - 20 * 60e3, nearestKm: 40 }, { t: now, nearestKm: 45 }], now).etaMin, null, "moving away: no arrival time");
console.log("RADAR CHECKS PASSED");
