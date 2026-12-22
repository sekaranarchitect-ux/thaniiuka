// Dec 21: for each past signal of the X books (data/history/signals.json: [rule, ticker, unix time, NO price]) count the contracts that really
// traded in the next hour at that NO price or better for us (any trade whose NO price was at or below ours + 1c). Output: data/history/trades.json
import fs from "node:fs";
import { KALSHI } from "../src/sources.js";
const sleep = ms => new Promise(r => setTimeout(r, ms)), IN = JSON.parse(fs.readFileSync("data/history/signals.json", "utf8")), OUT = "data/history/trades.json", out = [], errors = [];
const save = step => fs.writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), step, n: IN.length, errors: errors.slice(0, 10), rows: out }));
async function get(url) { for (let i = 0; i < 5; i++) { const r = await fetch(url, { signal: AbortSignal.timeout(30000) }).catch(e => ({ ok: false, status: e.message })); if (r.ok) return r.json(); if (r.status === 404 || r.status === 400) return null; await sleep(1500 * 2 ** i); } throw new Error("gave up"); }
save("running");
for (const [rule, ticker, t, no] of IN) {
  try {
    let ts = [];
    for (const base of ["historical/trades", "markets/trades"]) { const j = await get(`${KALSHI}/${base}?ticker=${ticker}&min_ts=${t}&max_ts=${t + 3600}&limit=1000`); ts = (j && j.trades) || []; if (ts.length) break; await sleep(100); }
    let all = 0, near = 0, sellYes = 0, sum = 0;
    for (const x of ts) { const n = +(x.count_fp ?? x.count ?? 0), p = Math.round(+(x.no_price_dollars ?? x.no_price / 100) * 100), side = x.taker_outcome_side || x.taker_side; all += n; if (p <= no + 1) { near += n; if (side === "no") { sellYes += n; sum += n * p; } } }
    out.push([rule, ticker, t, no, Math.round(all), Math.round(near), Math.round(sellYes), sellYes ? +(sum / sellYes).toFixed(1) : null, ts.length]);
  } catch (e) { errors.push(ticker + " " + e.message); }
  if (out.length % 40 === 0) save("running"); await sleep(150);
}
save("done");
