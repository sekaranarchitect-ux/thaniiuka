// Dec 24: REFS, NOAA's new high-resolution ensemble (replaced HREF Nov 3, 2026; 14 member forecasts). RECORDED ONLY: no book reads it.
// Uses the chance of 0.01 in+ in each 6-hour period, from the "eas" files (ensemble agreement scale: share of the 14 forecasts, smoothed over nearby points
// where they disagree; the "prob" files only hold 0.5 in+ neighbourhood chances); only that one field is downloaded (byte range from the .idx list).
import fs from "node:fs";
import path from "node:path";
const H = 3600e3, DIR = process.env.OM_CACHE || path.resolve(".omcache"), FILE = path.join(DIR, "refs.json");
const BASES = ["https://noaa-rrfs-ops-pds.s3.amazonaws.com", "https://nomads.ncep.noaa.gov/pub/data/nccf/com/refs/prod"];
export const HOURS = [6, 12, 18, 24, 30, 36, 42, 48, 54];

/** .idx list -> { from, to } bytes of the 6-hour "0.01 in+" chance ending at forecast hour h (a neighbourhood field only if there is no other) */
export function findField(idx, h) {
  const L = String(idx).split("\n").map(s => s.trim()).filter(Boolean).map(s => ({ s, at: +s.split(":")[1] }));
  const at = nb => L.findIndex(({ s }) => { const m = /:APCP:surface:(\d+)-(\d+) hour acc fcst:prob >0?\.254:/.exec(s); return m && +m[2] === h && +m[2] - +m[1] === 6 && (nb || !/neighbo/i.test(s)); });
  const i = at(false) >= 0 ? at(false) : at(true); if (i < 0) return null;
  const next = L.slice(i + 1).find(x => x.at > L[i].at);
  return { from: L[i].at, to: next ? next.at - 1 : null, line: L[i].s };
}

const u = (b, o, n) => { let v = 0; for (let k = 0; k < n; k++) v = v * 256 + b[o + k]; return v; };
const sg = (b, o, n) => { const v = u(b, o, n), t = 2 ** (8 * n - 1); return v >= t ? -(v - t) : v; };       // sign bit, not two's complement
/** n unsigned integers of `bits` bits, starting at byte `off`. Returns [values, next byte] */
function unpack(b, off, n, bits) {
  const out = new Float64Array(n); if (!bits) return [out, off];
  let acc = 0, have = 0, p = off;
  for (let i = 0; i < n; i++) { let need = bits, v = 0;
    while (need) { if (!have) { acc = b[p++]; have = 8; } const t = Math.min(need, have); v = v * 2 ** t + ((acc >> (have - t)) & ((1 << t) - 1)); have -= t; need -= t; }
    out[i] = v; }
  return [out, off + Math.ceil(n * bits / 8)];
}
/** One GRIB2 message on a Lambert grid, simple (5.0) or complex packing without/with spatial differencing (5.2 / 5.3) */
export function parseLambert(b) {
  if (b.toString("ascii", 0, 4) !== "GRIB" || b[7] !== 2) throw new Error("not GRIB2");
  let off = 16, g = null, P = null, bm = null, d = null;
  while (off < b.length - 4 && b.toString("ascii", off, off + 4) !== "7777") {
    const len = b.readUInt32BE(off), num = b[off + 4], s = off - 1;                       // s + octet number, as in the format tables
    if (len < 5) throw new Error("bad section");
    if (num === 3) {
      if (u(b, s + 13, 2) !== 30) throw new Error("grid template " + u(b, s + 13, 2));
      g = { nx: u(b, s + 31, 4), ny: u(b, s + 35, 4), la1: sg(b, s + 39, 4) / 1e6, lo1: u(b, s + 43, 4) / 1e6, lov: u(b, s + 52, 4) / 1e6, dx: u(b, s + 56, 4) / 1e3, dy: u(b, s + 60, 4) / 1e3,
        scan: b[s + 65], l1: sg(b, s + 66, 4) / 1e6, l2: sg(b, s + 70, 4) / 1e6, n: u(b, s + 7, 4) };
      if (g.scan !== 64) throw new Error("scan mode " + g.scan);
    } else if (num === 5) {
      P = { n: u(b, s + 6, 4), t: u(b, s + 10, 2), R: b.readFloatBE(s + 12), E: sg(b, s + 16, 2), D: sg(b, s + 18, 2), bits: b[s + 20] };
      if (P.t === 2 || P.t === 3) Object.assign(P, { miss: b[s + 23], ng: u(b, s + 32, 4), wRef: b[s + 36], wBits: b[s + 37], lRef: u(b, s + 38, 4), lInc: b[s + 42], lLast: u(b, s + 43, 4), lBits: b[s + 47], ord: P.t === 3 ? b[s + 48] : 0, xo: P.t === 3 ? b[s + 49] : 0 });
      else if (P.t !== 0) throw new Error("packing template " + P.t);
      if (P.miss) throw new Error("missing-value mode " + P.miss);
    } else if (num === 6) { if (b[s + 6] === 0) bm = b.subarray(s + 7, s + 1 + len); else if (b[s + 6] !== 255) throw new Error("bitmap " + b[s + 6]); }
    else if (num === 7) d = b.subarray(s + 6, s + 1 + len);
    off += len;
  }
  if (!g || !P || !d) throw new Error("incomplete GRIB2");
  let X;
  if (P.t === 0) X = unpack(d, 0, P.n, P.bits)[0];
  else {
    let p = 0; const first = []; let min = 0;
    if (P.ord) { for (let k = 0; k < P.ord; k++, p += P.xo) first.push(sg(d, p, P.xo)); min = sg(d, p, P.xo); p += P.xo; }
    let ref, wid, ln; [ref, p] = unpack(d, p, P.ng, P.bits); [wid, p] = unpack(d, p, P.ng, P.wBits); [ln, p] = unpack(d, p, P.ng, P.lBits);
    X = new Float64Array(P.n); let i = 0, bit = p * 8;
    for (let q = 0; q < P.ng; q++) {
      const w = P.wRef + wid[q], n = q === P.ng - 1 ? P.lLast : P.lRef + P.lInc * ln[q];
      if (i + n > P.n) throw new Error("group lengths do not add up");
      for (let k = 0; k < n; k++) { let v = 0, need = w; while (need) { const o = 8 - (bit & 7), t = Math.min(need, o); v = v * 2 ** t + ((d[bit >> 3] >> (o - t)) & ((1 << t) - 1)); bit += t; need -= t; } X[i++] = ref[q] + v; }
    }
    if (i !== P.n) throw new Error("group lengths do not add up");
    if (P.ord === 1) { X[0] = first[0]; for (let k = 1; k < P.n; k++) X[k] += min + X[k - 1]; }
    else if (P.ord === 2) { X[0] = first[0]; X[1] = first[1]; for (let k = 2; k < P.n; k++) X[k] += min + 2 * X[k - 1] - X[k - 2]; }
  }
  const N = g.nx * g.ny, vals = new Float32Array(N), e = 2 ** P.E, D = 10 ** P.D;
  for (let i = 0, j = 0; i < N; i++) vals[i] = bm && !((bm[i >> 3] >> (7 - (i & 7))) & 1) ? NaN : (P.R + X[j++] * e) / D;
  return { ...g, vals };
}
/** Value at the grid point nearest to lat/lon (null outside the map) */
export function valueAt(g, lat, lon) {
  const R = 6371229, r = Math.PI / 180, t = a => Math.tan(Math.PI / 4 + a * r / 2);
  const n = Math.abs(g.l1 - g.l2) < 1e-6 ? Math.sin(g.l1 * r) : Math.log(Math.cos(g.l1 * r) / Math.cos(g.l2 * r)) / Math.log(t(g.l2) / t(g.l1)), F = Math.cos(g.l1 * r) * t(g.l1) ** n / n;
  const xy = (la, lo) => { let dl = ((lo - g.lov) % 360 + 540) % 360 - 180; const rho = R * F / t(la) ** n; return [rho * Math.sin(n * dl * r), -rho * Math.cos(n * dl * r)]; };
  const [x0, y0] = xy(g.la1, g.lo1), [x, y] = xy(lat, lon), i = Math.round((x - x0) / g.dx), j = Math.round((y - y0) / g.dy);
  if (i < 0 || j < 0 || i >= g.nx || j >= g.ny) return null;
  const v = g.vals[j * g.nx + i]; return Number.isFinite(v) ? v : null;
}

const p2 = n => String(n).padStart(2, "0");
const urlOf = (base, run, h) => { const d = new Date(run), hh = p2(d.getUTCHours()); return `${base}/refs.${d.toISOString().slice(0, 10).replace(/-/g, "")}/${hh}/ensprod/refs.t${hh}z.eas.f${p2(h)}.conus.grib2`; };
/** Reads the newest complete run (00/06/12/18Z), three periods per bot run so no run gets slow. Returns { KXXX: { run, rows: [[end ms, chance, null]] } } */
export async function refsLoad(points, status, { now = Date.now(), fetchFn = fetch, file = FILE } = {}) {
  if (process.env.REFS_DISABLE) return null;
  let c = {}; try { c = JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) {}
  const get = async (url, opt = {}) => { const r = await fetchFn(url, { ...opt, signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error("HTTP " + r.status); return r; };
  const work = !!c.next;
  try {
    if (!c.next && now - (c.tried || 0) >= 10 * 60e3) {
      c.tried = now; const top = Math.floor((now - 2 * H) / (6 * H)) * 6 * H; let err = null;
      find: for (const run of [top, top - 6 * H, top - 12 * H]) { if (run <= (c.run || 0)) break;
        for (const base of BASES) try { await get(urlOf(base, run, 54) + ".idx"); c.next = { run, base, done: 0, fails: 0, rows: {} }; break find; } catch (e) { err = e.message; } }
      c.err = c.next || c.run >= top - 6 * H ? null : err;
    }
    for (let k = 0; c.next && k < 3; k++) {
      const n = c.next, h = HOURS[n.done], url = urlOf(n.base, n.run, h), idx = await (await get(url + ".idx")).text(), f = findField(idx, h);
      if (!f && process.env.BOT_DATA == null && file === FILE) try { fs.writeFileSync(path.resolve("data", "refs_fields.txt"), url + "\n" + String(idx).split("\n").filter(s => /APCP|TPRATE|PRATE|WEASD/.test(s)).join("\n")); } catch (e) {}   // public NOAA list, for finding the right field
      if (!f) throw new Error(`no 6-hour 0.01 in field at hour ${h}; list has: ` + (String(idx).split("\n").filter(s => /APCP/.test(s)).slice(0, 4).map(s => s.split(":").slice(5, 7).join(" ")).join("; ") || "no APCP"));
      const r = await get(url, { headers: { Range: `bytes=${f.from}-${f.to ?? ""}` } });
      if (r.status !== 206) throw new Error("byte range not honoured (" + r.status + ")");
      const g = parseLambert(Buffer.from(await r.arrayBuffer())); let any = 0;
      for (const [st, p] of Object.entries(points)) { if (!p || p.lat == null) continue; const v = valueAt(g, p.lat, p.lon); if (v == null) continue;
        if (v < -0.5 || v > 100.5) throw new Error("chance out of range: " + v); (n.rows[st] ||= []).push([n.run + h * H, Math.max(0, Math.min(100, Math.round(v * 10) / 10)), null]); any++; }
      if (!any) throw new Error("no airports on the map");
      n.done++; n.fails = 0; c.line = f.line;
      if (n.done === HOURS.length) { c.run = n.run; c.data = Object.fromEntries(Object.entries(n.rows).filter(([, x]) => x.length === HOURS.length).map(([s, rows]) => [s, { run: n.run, rows }])); c.gotAt = now; c.next = null; c.err = null; }
    }
  } catch (e) { c.err = String(e.message).slice(0, 200); if (c.next && ++c.next.fails >= 5) { c.next = null; c.tried = now; } }
  if (work || c.next || c.tried === now) try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(c)); } catch (e) {}
  const tail = (c.next ? `; reading ${new Date(c.next.run).toISOString().slice(5, 13)}Z ${c.next.done}/${HOURS.length}` : "") + (c.err ? ` (last error: ${c.err})` : "");
  if (!c.data || now - c.run > 20 * H) { status.refs = "not ready" + tail; return null; }
  status.refs = `${Object.keys(c.data).length} airports, run ${new Date(c.run).toISOString().slice(5, 13)}Z, read ${((c.gotAt - c.run) / H).toFixed(1)} h after${tail}`;
  return c.data;
}
