// Radar near each airport, from the Iowa State Mesonet national reflectivity composite (NEXRAD, new image every 5 minutes).
// The image is a paletted PNG on a plain latitude/longitude grid; its world file (.wld) gives the position of each pixel.
// Pixel value v means (v * 0.5 - 32.5) dBZ; 0 = no echo. 20 dBZ is light rain, 35+ moderate, 45+ heavy.
// Only per-airport summaries are kept (.omcache/radar.json); the image itself is not saved.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const DIR = process.env.OM_CACHE || path.resolve(".omcache");
const FILE = path.join(DIR, "radar.json");
const BASE = process.env.RADAR_BASE || "https://mesonet.agron.iastate.edu/data/gis/images/4326/USCOMP/n0q_0";
export const dbzOf = v => (v ? v * 0.5 - 32.5 : null);
const RAIN_V = 105;                                    // 20 dBZ

/** Decode an 8-bit grayscale or paletted PNG into { width, height, px } (one byte per pixel). */
export function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let off = 8, width, height, depth, ctype; const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off), type = buf.toString("ascii", off + 4, off + 8), data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") { width = data.readUInt32BE(0); height = data.readUInt32BE(4); depth = data[8]; ctype = data[9]; if (data[12]) throw new Error("interlaced PNG"); }
    else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    off += 12 + len;
  }
  if (depth !== 8 || (ctype !== 3 && ctype !== 0)) throw new Error(`unsupported PNG (depth ${depth}, colour type ${ctype})`);
  const raw = zlib.inflateSync(Buffer.concat(idat)), px = Buffer.alloc(width * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (width + 1)], src = y * (width + 1) + 1, o = y * width, up = o - width;
    for (let x = 0; x < width; x++) {
      const a = x ? px[o + x - 1] : 0, b = y ? px[up + x] : 0, c = x && y ? px[up + x - 1] : 0;
      let v = raw[src + x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[o + x] = v & 255;
    }
  }
  return { width, height, px };
}

/** World file: A (deg per pixel east), D, B, E (deg per pixel north, negative), C, F (centre of the top-left pixel). */
export const parseWld = txt => { const [A, , , E, C, F] = String(txt).trim().split(/\s+/).map(Number); return { A, E, C, F }; };

/** Per-airport summary from a decoded image. */
export function radarAt(img, geo, lat, lon) {
  const { width, height, px } = img, { A, E, C, F } = geo;
  const cx = (lon - C) / A, cy = (lat - F) / E;
  if (cx < 0 || cy < 0 || cx >= width || cy >= height) return null;
  const kmX = 111.32 * Math.cos(lat * Math.PI / 180) * A, kmY = 111.32 * Math.abs(E);
  const R = 150, rx = Math.ceil(R / kmX), ry = Math.ceil(R / kmY);
  let at = 0, max25 = 0, n25 = 0, wet25 = 0, nearest = null, max100 = 0;
  const x0 = Math.max(1, Math.round(cx) - rx), x1 = Math.min(width - 2, Math.round(cx) + rx);
  const y0 = Math.max(1, Math.round(cy) - ry), y1 = Math.min(height - 2, Math.round(cy) + ry);
  for (let y = y0; y <= y1; y++) {
    const dy = (y - cy) * kmY;
    for (let x = x0; x <= x1; x++) {
      const dx = (x - cx) * kmX, d = Math.sqrt(dx * dx + dy * dy); if (d > R) continue;
      let v = px[y * width + x];
      if (v >= RAIN_V) {               // ignore lone speckles (clutter): need 3+ echo pixels in the 3x3 block around it
        let k = 0; for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) if (px[(y + j) * width + x + i] >= RAIN_V) k++;
        if (k < 3) v = 0;
      } else v = 0;                    // below 20 dBZ: not counted as rain
      if (d <= 3 && v > at) at = v;
      if (d <= 25) { n25++; if (v > max25) max25 = v; if (v) wet25++; }
      if (v && (nearest == null || d < nearest)) nearest = d;
      if (d <= 100 && v > max100) max100 = v;
    }
  }
  const r1 = x => x == null ? null : Math.round(x * 10) / 10;
  return { dbzAt: r1(dbzOf(at)), max25: r1(dbzOf(max25)), cover25: n25 ? Math.round(100 * wet25 / n25) : 0, nearestKm: nearest == null ? null : Math.round(nearest), max100: r1(dbzOf(max100)) };
}

/** Is rain moving toward the airport? From the last 40 minutes of nearest-echo distances. */
export function approach(hist, now) {
  const h = (hist || []).filter(x => x.nearestKm != null && now - x.t <= 40 * 60e3).sort((a, b) => a.t - b.t);
  if (h.length < 2) return null;
  const a = h[0], b = h[h.length - 1], mins = (b.t - a.t) / 60e3;
  if (mins < 8) return null;
  const speed = (a.nearestKm - b.nearestKm) / mins;            // km per minute, positive = closing in
  // steady = 3+ images, each no farther than the one before (by 2 km); jumps mean a different shower became the nearest
  const steady = h.length >= 3 && h.every((x, i) => !i || x.nearestKm <= h[i - 1].nearestKm + 2);
  return { speedKmh: Math.round(speed * 60), etaMin: speed > 0.1 ? Math.round(b.nearestKm / speed) : null, steady, scans: h.length };
}

/** Fetch the newest image (at most every 4 minutes), summarise every airport, keep 90 minutes of history. */
export async function radarLoad(points, status, now = Date.now()) {
  if (process.env.RADAR_DISABLE) return null;
  let store = { t: 0, fetchedAt: 0, stations: {}, hist: {} };
  try { store = JSON.parse(fs.readFileSync(FILE, "utf8")); store.hist ||= {}; } catch (e) {}
  if (now - (store.fetchedAt || 0) >= 4 * 60e3) {
    try {
      const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 60000);
      const [rp, rw] = await Promise.all([fetch(BASE + ".png", { signal: ctl.signal }), fetch(BASE + ".wld", { signal: ctl.signal })]);
      if (!rp.ok || !rw.ok) throw new Error(`HTTP ${rp.status}/${rw.status}`);
      const buf = Buffer.from(await rp.arrayBuffer()), geo = parseWld(await rw.text()); clearTimeout(to);
      const valid = Date.parse(rp.headers.get("last-modified") || "") || now;
      store.fetchedAt = now;
      if (valid !== store.t) {
        const img = decodePng(buf);
        store.t = valid; store.stations = {};
        for (const [st, p] of Object.entries(points)) {
          if (!p || p.lat == null) continue;
          const r = radarAt(img, geo, p.lat, p.lon); if (!r) continue;
          store.stations[st] = r;
          const h = store.hist[st] ||= []; h.push({ t: valid, nearestKm: r.nearestKm, max25: r.max25 });
          store.hist[st] = h.filter(x => now - x.t <= 90 * 60e3);
        }
      }
      status.radar = `ok: ${Object.keys(store.stations).length} airports, image ${Math.round((now - store.t) / 60e3)} min old`;
    } catch (e) { status.radar = "failed: " + String(e.message).slice(0, 80); }
    try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(store)); } catch (e) {}
  } else status.radar = `cached: image ${Math.round((now - store.t) / 60e3)} min old`;
  const out = {};
  for (const [st, r] of Object.entries(store.stations || {})) out[st] = { ...r, ageMin: Math.round((now - store.t) / 60e3), ...(approach(store.hist[st], now) || {}) };
  return out;
}
