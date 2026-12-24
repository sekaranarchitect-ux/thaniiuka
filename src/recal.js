// Dec 24: NBM station chance corrected with the last 60 days (all airports together). RECORDED ONLY: no book reads it.
// Same method as the Dec 23 check on 2025-26 data: logistic fit on the combined chance and the highest 6-hour chance.
import fs from "node:fs";
import path from "node:path";
import { DATA } from "./ledger.js";
const DAY = 86400e3, lg = p => { const q = Math.min(99, Math.max(1, p)); return Math.log(q / (100 - q)); };
/** rows [chance %, highest %, 1 = rain]: ridge logistic (penalty 1, as in the check). Returns [a, b, c] or null */
export function fitLogit(rows) {
  if (rows.length < 200) return null;
  const w = [0, 0, 0];
  for (let it = 0; it < 50; it++) {
    const g = [0, w[1], w[2]], A = [[1e-9, 0, 0], [0, 1, 0], [0, 0, 1]];
    for (const [p, h, y] of rows) { const x = [1, lg(p), lg(h)], q = 1 / (1 + Math.exp(-(w[0] + w[1] * x[1] + w[2] * x[2]))), v = q * (1 - q);
      for (let i = 0; i < 3; i++) { g[i] += (q - y) * x[i]; for (let j = 0; j < 3; j++) A[i][j] += v * x[i] * x[j]; } }
    const M = A.map((r, i) => [...r, g[i]]);
    for (let i = 0; i < 3; i++) { let k = i; for (let r = i + 1; r < 3; r++) if (Math.abs(M[r][i]) > Math.abs(M[k][i])) k = r; [M[i], M[k]] = [M[k], M[i]];
      for (let r = 0; r < 3; r++) if (r !== i) { const f = M[r][i] / M[i][i]; for (let c = i; c < 4; c++) M[r][c] -= f * M[i][c]; } }
    const s = M.map((r, i) => r[3] / r[i]); s.forEach((d, i) => { w[i] -= d; });
    if (!w.every(Number.isFinite)) return null;
    if (Math.max(...s.map(Math.abs)) < 1e-8) return w;
  }
  return null;
}
export const applyLogit = (w, p, h) => Math.round(1000 / (1 + Math.exp(-(w[0] + w[1] * lg(p) + w[2] * lg(h))))) / 10;
/** Rain result of a city-day: Kalshi's first, then the NWS report. null = unknown or a partial payout */
export function rained(state, k) {
  const r = (state.kalshiResults || {})[k]; if (r) return r.result === "yes" ? 1 : r.result === "no" ? 0 : null;
  const o = (state.outcomes || {})[k]; return o == null ? null : o >= 0.005 ? 1 : 0;
}
let seed = null;
const seedRows = () => { if (!seed) try { seed = JSON.parse(fs.readFileSync(path.join(DATA, "history/nbm_pairs.json"), "utf8")).rows; } catch (e) { seed = []; } return seed; };
/** { eve: weights, morn: weights } for market day `date`: the 60 days ending two days before it. Days before Dec 24 come from the history file */
export function recalFor(state, date, slot, hist = seedRows()) {
  const D = Date.parse(date), ok = d => { const n = (D - Date.parse(d)) / DAY; return n >= 2 && n < 62; }, rows = [], have = new Set();
  for (const [d, s, p, h, y, k] of hist) if (s === slot && ok(d)) { rows.push([p, h, y]); have.add(k + "|" + d); }
  for (const [k, r] of Object.entries(state.calls || {})) { const c = r[slot], y = c && c.nbs != null && ok(r.date) && !have.has(k) ? rained(state, k) : null; if (y != null) rows.push([c.nbs, c.nbsHi ?? c.nbs, y]); }
  return fitLogit(rows);
}
