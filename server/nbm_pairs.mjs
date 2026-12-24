// One-time: NBM station chance vs result per city-day from the history file -> data/history/nbm_pairs.json (start data for src/recal.js)
import fs from "node:fs"; import zlib from "node:zlib"; import { nbsWindow } from "../src/nbs.js"; import { dayWindow, addDays } from "../src/util.js";
const D = JSON.parse(zlib.gunzipSync(fs.readFileSync("data/history/rain_history.json.gz"))), rows = [], from = process.argv[2] || "2026-10-20";
for (const m of D.markets) { if (m.date < from) continue; const [s, e] = dayWindow(m.date, m.tz), N = (D.mos[m.st] || {}).NBS || {};
  for (const [slot, run, a] of [["eve", addDays(m.date, -1) + "T18:00", s], ["morn", m.date + "T12:00", Date.parse(m.date + "T15:00Z")]]) {
    const r = N[run]; if (!r) continue; const w = nbsWindow({ run: 0, rows: r.map(x => [x[0] * 1000, x[1], null]) }, a, e); if (w) rows.push([m.date, slot, w.p, w.hi, m.y, m.city]); } }
fs.writeFileSync(process.argv[3] || "data/history/nbm_pairs.json", JSON.stringify({ what: "date, slot, NBM chance %, highest 6 h chance %, 1 = rain (Kalshi), city", rows }).replace(/\],\[/g, "],\n["));
console.log(rows.length);
