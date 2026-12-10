// Rain-start probabilities from data/onset_table.json (built on the server by server/onset_history.py from past seasons).
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { DATA } from "./ledger.js";

const FILE = () => path.join(DATA, "onset_table.json");
let cache = null, cacheAt = 0;
export function onsetTable() {
  if (cache && Date.now() - cacheAt < 10 * 60e3) return cache;
  try { cache = JSON.parse(fs.readFileSync(FILE(), "utf8")); } catch (e) { cache = null; }
  cacheAt = Date.now();
  return cache;
}

/** Start the history builder in the background when the table is missing or a month old (server only). */
export function ensureOnsetTable(cities, status) {
  if (process.env.ONSET_DISABLE) return;
  const t = onsetTable();
  const age = t && t.built ? Date.now() - Date.parse(t.built) : Infinity;
  if (t && t.complete && age < 30 * 86400e3) { status.onset = `table ready (${Object.keys(t.stations).length} airports, built ${t.built.slice(0, 10)})`; return; }
  const dir = process.env.OM_CACHE || path.resolve(".omcache"), lock = path.join(dir, "onset.lock");
  try { if (Date.now() - fs.statSync(lock).mtimeMs < 3 * 3600e3) { status.onset = t ? `building (${Object.keys(t.stations || {}).length} airports so far)` : "building"; return; } } catch (e) {}
  try {
    fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(lock, new Date().toISOString());
    const log = fs.openSync(path.join(dir, "onset.log"), "a");
    const p = spawn("python3", [path.resolve("server/onset_history.py"), JSON.stringify(cities.map(c => [c.station, c.tz]))],
      { detached: true, stdio: ["ignore", log, log], env: { ...process.env, ONSET_OUT: FILE() } });
    p.unref();
    status.onset = "started building the rain-start history";
  } catch (e) { status.onset = "could not start: " + e.message; }
}

const BUCKETS = [[0, 1], [1, 2], [2, 4], [4, 8], [8, 14], [14, 24]];
const bucketOf = h => { for (const [a, b] of BUCKETS) if (h >= a && h < b) return `${a}-${b}`; return h >= 24 ? "14-24" : null; };
const groupsOf = (kind, intensity) => [intensity === "light" && kind !== "storm" ? "light" : "heavier", kind === "snow" || kind === "mix" ? "snow" : kind === "drizzle" ? "drizzle" : "rain"];

// Blend the airport's own history with all airports (weight 20 days), so small samples don't swing the answer.
function blend(t, station, part, key) {
  const P = (t.pooled[part] || {})[key], S = ((t.stations[station] || {})[part] || {})[key];
  if (!P || P[0] < 15) return null;
  const prior = P[1] / P[0], k = 20;
  const p = S ? (S[1] + k * prior) / (S[0] + k) : prior;
  return { p, n: S ? S[0] : 0, pooledN: P[0] };
}

/** Chance (0-100) that the day reaches 0.01 in, given precipitation is falling now and less than 0.01 in so far. */
export function onsetChance(station, hoursLeft, kind, intensity) {
  const t = onsetTable(); if (!t || !t.pooled) return null;
  const b = bucketOf(hoursLeft); if (!b) return null;
  const [ig, kg] = groupsOf(kind, intensity);
  // fall back to plain rain, then to light rain (the cautious answer) when a situation has too few past days
  const r = blend(t, station, "onset", `${b}|${ig}|${kg}`) || blend(t, station, "onset", `${b}|${ig}|rain`) || blend(t, station, "onset", `${b}|light|rain`);
  return r ? { pct: Math.round(100 * r.p), n: r.n, pooledN: r.pooledN, key: `${b}|${ig}|${kg}` } : null;
}
/** Chance (0-100) that a day with no precipitation reported so far still reaches 0.01 in. */
export function dryChance(station, hoursLeft) {
  const t = onsetTable(); if (!t || !t.pooled) return null;
  const b = bucketOf(hoursLeft); if (!b) return null;
  const r = blend(t, station, "dry", b);
  return r ? { pct: Math.round(100 * r.p * 10) / 10, n: r.n, pooledN: r.pooledN } : null;
}
