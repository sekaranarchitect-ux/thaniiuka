// MRMS (NOAA Multi-Radar Multi-Sensor) surface rain rate near each airport, new grid every 2 minutes, from NOAA's open data
// on AWS (noaa-mrms-pds, product PrecipRate_00.00, GRIB2, mm/hr on a 0.01-degree grid). Unlike reflectivity (dBZ), this is
// NOAA's estimate of rain actually falling at the ground, so it helps tell real rain (Austin Dec 11) from echoes that never
// reach the gauge (College Station Dec 11). Only per-airport summaries are kept (.omcache/mrms.json).
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const DIR = process.env.OM_CACHE || path.resolve(".omcache");
const FILE = path.join(DIR, "mrms.json");
const BUCKET = process.env.MRMS_BASE || "https://noaa-mrms-pds.s3.amazonaws.com";
const PRODUCT = "CONUS/PrecipRate_00.00";
const MM = 25.4;

/** PNG of any integer depth used by GRIB2 template 5.41: grey 8/16 bit, RGB (24-bit values), RGBA (32-bit). */
export function decodePngValues(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let off = 8, w, h, depth, ctype; const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString("ascii", off + 4, off + 8), data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; ctype = data[9]; if (data[12]) throw new Error("interlaced PNG"); }
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[ctype];
  if (!ch || (depth !== 8 && depth !== 16)) throw new Error(`unsupported PNG (depth ${depth}, colour type ${ctype})`);
  const bpp = ch * depth / 8, stride = w * bpp, raw = zlib.inflateSync(Buffer.concat(idat)), out = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], src = y * (stride + 1) + 1, o = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[o + x - bpp] : 0, b = y ? out[o - stride + x] : 0, c = x >= bpp && y ? out[o - stride + x - bpp] : 0;
      let v = raw[src + x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[o + x] = v & 255;
    }
  }
  const vals = new Float64Array(w * h);
  for (let i = 0; i < w * h; i++) { let v = 0; for (let k = 0; k < bpp; k++) v = v * 256 + out[i * bpp + k]; vals[i] = v; }
  return { width: w, height: h, vals };
}

// GRIB2 signed integers use a sign bit, not two's complement
const sInt = (buf, o, n) => { let v = 0; for (let k = 0; k < n; k++) v = v * 256 + buf[o + k]; const top = 2 ** (8 * n - 1); return v >= top ? -(v - top) : v; };
const uInt = (buf, o, n) => { let v = 0; for (let k = 0; k < n; k++) v = v * 256 + buf[o + k]; return v; };

/** Decode one GRIB2 message on a lat/lon grid (template 3.0) packed simply (5.0) or as PNG (5.41). */
export function parseGrib2(buf) {
  if (buf.toString("ascii", 0, 4) !== "GRIB" || buf[7] !== 2) throw new Error("not GRIB2");
  let off = 16, grid = null, pack = null, bitmap = null, data = null;
  while (off < buf.length - 4) {
    if (buf.toString("ascii", off, off + 4) === "7777") break;
    const len = buf.readUInt32BE(off), num = buf[off + 4], s = off;
    if (num === 3) {
      const tpl = uInt(buf, s + 12, 2); if (tpl !== 0) throw new Error("grid template " + tpl);
      grid = { ni: uInt(buf, s + 30, 4), nj: uInt(buf, s + 34, 4), la1: sInt(buf, s + 46, 4) / 1e6, lo1: sInt(buf, s + 50, 4) / 1e6,
        la2: sInt(buf, s + 55, 4) / 1e6, lo2: sInt(buf, s + 59, 4) / 1e6, di: uInt(buf, s + 63, 4) / 1e6, dj: uInt(buf, s + 67, 4) / 1e6, scan: buf[s + 71] };
    } else if (num === 5) {
      pack = { n: uInt(buf, s + 5, 4), tpl: uInt(buf, s + 9, 2), R: buf.readFloatBE(s + 11), E: sInt(buf, s + 15, 2), D: sInt(buf, s + 17, 2), bits: buf[s + 19] };
    } else if (num === 6) {
      if (buf[s + 5] === 0) bitmap = buf.subarray(s + 6, s + len);
    } else if (num === 7) data = buf.subarray(s + 5, s + len);
    off += len;
  }
  if (!grid || !pack || !data) throw new Error("incomplete GRIB2");
  const n = grid.ni * grid.nj, scaleE = 2 ** pack.E, scaleD = 10 ** pack.D, vals = new Float32Array(n);
  let raw;
  if (pack.tpl === 41) raw = pack.bits === 0 ? null : decodePngValues(Buffer.from(data)).vals;
  else if (pack.tpl === 0) {
    raw = new Float64Array(pack.n);
    if (pack.bits) for (let i = 0, bit = 0; i < pack.n; i++, bit += pack.bits) {
      let v = 0; for (let b = 0; b < pack.bits; b++) { const p = bit + b; v = v * 2 + ((data[p >> 3] >> (7 - (p & 7))) & 1); } raw[i] = v;
    }
  } else throw new Error("packing template " + pack.tpl);
  for (let i = 0, j = 0; i < n; i++) {
    if (bitmap && !((bitmap[i >> 3] >> (7 - (i & 7))) & 1)) { vals[i] = NaN; continue; }
    vals[i] = (pack.R + (raw ? raw[j] : 0) * scaleE) / scaleD; j++;
  }
  return { ...grid, vals };
}

/** Rain rate (mm/hr) at an airport: highest within 2 km, and highest within 10 km. Negative (no coverage) counts as none. */
export function rateAt(g, lat, lon) {
  const lon360 = lon < 0 ? lon + 360 : lon, north = !(g.scan & 64);          // scan bit 2 (64) clear: rows run north to south
  const i0 = Math.round((lon360 - g.lo1) / g.di), j0 = Math.round(north ? (g.la1 - lat) / g.dj : (lat - g.la1) / g.dj);
  if (i0 < 0 || j0 < 0 || i0 >= g.ni || j0 >= g.nj) return null;
  const kx = 111.32 * Math.cos(lat * Math.PI / 180) * g.di, ky = 111.32 * g.dj;
  let at = 0, near = 0;
  for (let dj = -Math.ceil(10 / ky); dj <= Math.ceil(10 / ky); dj++) for (let dI = -Math.ceil(10 / kx); dI <= Math.ceil(10 / kx); dI++) {
    const i = i0 + dI, j = j0 + dj; if (i < 0 || j < 0 || i >= g.ni || j >= g.nj) continue;
    const d = Math.hypot(dI * kx, dj * ky); if (d > 10) continue;
    const v = g.vals[j * g.ni + i]; if (!(v > 0)) continue;
    if (d <= 2 && v > at) at = v;
    if (v > near) near = v;
  }
  return { rateMmHr: Math.round(at * 10) / 10, max10MmHr: Math.round(near * 10) / 10 };
}

/** Radar-estimated rain since startMs from the stored 2-minute rates (gaps over 10 minutes are not filled). */
export function accumSince(hist, startMs, nowMs) {
  const h = (hist || []).filter(x => x.t >= startMs - 10 * 60e3 && x.t <= nowMs).sort((a, b) => a.t - b.t);
  let mm = 0;
  for (let k = 1; k < h.length; k++) {
    const dt = (h[k].t - h[k - 1].t) / 3600e3; if (dt <= 0 || dt > 10 / 60) continue;
    const t0 = Math.max(h[k - 1].t, startMs), part = (h[k].t - t0) / 3600e3; if (part <= 0) continue;
    mm += h[k].rate * part;
  }
  return Math.round(mm / MM * 1000) / 1000;
}

async function getText(url) { const r = await fetch(url, { signal: AbortSignal.timeout(30000) }); if (!r.ok) throw new Error("HTTP " + r.status); return r.text(); }

/** Looks for a newer grid every minute (NOAA adds one every 2 minutes); keeps 30 hours of per-airport rates. onGrid(g, validMs) gets
 *  each new full grid (the radar nowcast uses it). Returns station -> { rateInHr, max10InHr, ageMin, hist }. */
export async function mrmsLoad(points, status, now = Date.now(), onGrid = null) {
  if (process.env.MRMS_DISABLE) return null;
  let store = { t: 0, fetchedAt: 0, key: null, hist: {} };
  try { store = JSON.parse(fs.readFileSync(FILE, "utf8")); store.hist ||= {}; } catch (e) {}
  if (now - (store.fetchedAt || 0) >= 55e3) {
    store.fetchedAt = now;
    try {
      const day = d => new Date(d).toISOString().slice(0, 10).replace(/-/g, "");
      let keys = [];
      for (const d of [day(now), day(now - 86400e3)]) {
        const xml = await getText(`${BUCKET}/?list-type=2&prefix=${encodeURIComponent(`${PRODUCT}/${d}/`)}`);
        keys = [...xml.matchAll(/<Key>([^<]+\.grib2\.gz)<\/Key>/g)].map(x => x[1]);
        if (keys.length) break;
      }
      // the listing is sorted by name (= time); one page holds 1000 keys, a day has at most 720
      const key = keys.sort().pop(); if (!key) throw new Error("no files listed");
      const m = /(\d{8})-(\d{2})(\d{2})(\d{2})\.grib2/.exec(key);
      const valid = m ? Date.UTC(+m[1].slice(0, 4), +m[1].slice(4, 6) - 1, +m[1].slice(6, 8), +m[2], +m[3], +m[4]) : now;
      if (key !== store.key) {
        const r = await fetch(`${BUCKET}/${key}`, { signal: AbortSignal.timeout(60000) });
        if (!r.ok) throw new Error("HTTP " + r.status);
        const g = parseGrib2(zlib.gunzipSync(Buffer.from(await r.arrayBuffer())));
        let n = 0;
        for (const [st, p] of Object.entries(points)) {
          if (!p || p.lat == null) continue;
          const v = rateAt(g, p.lat, p.lon); if (!v) continue;
          const h = store.hist[st] ||= []; h.push({ t: valid, rate: v.rateMmHr, max10: v.max10MmHr });
          store.hist[st] = h.filter(x => now - x.t <= 30 * 3600e3); n++;
        }
        store.key = key; store.t = valid;
        if (onGrid) { try { onGrid(g, valid); } catch (e) { status.nowcast = "failed: " + String(e.message).slice(0, 80); } }
        status.mrms = `ok: ${n} airports, grid ${Math.round((now - valid) / 60e3)} min old`;
      } else status.mrms = `no newer grid (${Math.round((now - store.t) / 60e3)} min old)`;
    } catch (e) { status.mrms = "failed: " + String(e.message).slice(0, 80); }
    try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(store)); } catch (e) {}
  } else status.mrms = `cached: grid ${Math.round((now - store.t) / 60e3)} min old`;
  const out = {};
  for (const [st, h] of Object.entries(store.hist)) {
    const last = h[h.length - 1]; if (!last) continue;
    out[st] = { rateInHr: Math.round(last.rate / MM * 100) / 100, max10InHr: Math.round(last.max10 / MM * 100) / 100, ageMin: Math.round((now - last.t) / 60e3), hist: h };
  }
  return out;
}
