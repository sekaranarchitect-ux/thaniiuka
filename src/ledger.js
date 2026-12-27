// Saving: state.json (open and closed paper trades), trades.csv (same, for Excel), prices/*.csv (every price seen), SUMMARY.md
import fs from "node:fs";
import path from "node:path";
import { fmtCT } from "./util.js";
import { resultLines } from "./kalshi_results.js";
import { scoreboard, cliCompareLines, lampLines, shadowLines, newInputLines, dewLines } from "./research.js";

export const DATA = process.env.BOT_DATA || path.resolve("data");
const f = p => path.join(DATA, p);

export function loadState() {
  try { const s = JSON.parse(fs.readFileSync(f("state.json"), "utf8")); s.trades ||= []; s.cache ||= { grid: {} }; s.cache.grid ||= {}; return s; }
  catch (e) { return { trades: [], cache: { grid: {} }, lastSummary: null, runs: 0 }; }
}
const csvCell = v => v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
const toCsv = (cols, rows) => [cols.join(","), ...rows.map(r => cols.map(c => csvCell(r[c])).join(","))].join("\n") + "\n";

const TRADE_COLS = ["id", "book", "status", "opened_utc", "opened_ct", "city", "station", "market_date", "ticker", "side", "priceC", "contracts", "fill",
  "cost", "fee", "fair", "edge", "v2", "v1", "nws", "ens", "qpf", "hours_left", "why", "cli", "settled_utc", "sold_ct", "sold_bidC", "sell_fee", "sell_why", "payC", "pnl", "mark_bidC", "mark_pnl"];

export function saveAll(state, snapRows, now, ticks = []) {
  fs.mkdirSync(f("prices"), { recursive: true });
  if (ticks.length) {                                        // minute-by-minute changes for markets still in play
    fs.mkdirSync(f("ticks"), { recursive: true });
    const tc = ["run_utc", "city", "market_date", "today", "yesBid", "yesAsk", "measured", "measured5", "measured1", "v2", "nws", "rainNow", "radarDbz", "radarKm", "ncEta", "ncPct", "upRain"];
    const tb = f(`ticks/${now.toISOString().slice(0, 10)}`);
    let tf = tb + ".csv";
    for (let n = 2; fs.existsSync(tf) && fs.readFileSync(tf, "utf8").split("\n", 1)[0] !== tc.join(","); n++) tf = `${tb}-v${n}.csv`;
    const ex = fs.existsSync(tf);
    fs.appendFileSync(tf, (ex ? "" : tc.join(",") + "\n") + ticks.map(r => tc.map(c => csvCell(r[c])).join(",")).join("\n") + "\n");
  }
  fs.writeFileSync(f("state.json"), JSON.stringify(state, null, 1));
  fs.writeFileSync(f("trades.csv"), toCsv(TRADE_COLS, state.trades));
  if (snapRows.length) {
    const cols = ["run_utc", "city", "market_date", "hours_left", "yesBid", "yesAsk", "noBid", "noAsk", "last", "volume", "v2", "v1", "nws", "nbm", "nbmAmt", "hrrrAmt", "ens", "ensN", "qpf", "boundaryPop", "measured", "measured5", "measured1", "trace", "yesAskQty", "noAskQty", "yesDepth5", "noDepth5", "book", "ticker",
      "rainNow", "wx", "radarDbz", "radarKm", "radarEta", "radarMax100", "onsetPct", "dryPct", "tempC", "dewC", "dewDep", "cloudBaseFt", "dryAir", "mrmsRate", "mrmsMax10", "mrmsEst", "ncEta", "ncPct", "ncAmt", "ncSpeed", "ncFrom", "upRain", "lamp", "hrrrWet", "hrrrN", "openInt", "ensGefs", "ensEc", "ens05", "ens10", "ensMed", "ensHi", "tafCov", "tafMain", "tafMaybe", "tafWx", "windKt", "wetHrs", "wetLight", "nbsP", "nbsAmt", "refsP"];
    // If the columns changed (new bot version), use the next file (-v2, -v3, ...) whose header matches, so layouts never mix
    const base = f(`prices/${now.toISOString().slice(0, 10)}`);
    let file = base + ".csv";
    for (let n = 2; fs.existsSync(file) && fs.readFileSync(file, "utf8").split("\n", 1)[0] !== cols.join(","); n++) file = `${base}-v${n}.csv`;
    const exists = fs.existsSync(file);
    fs.appendFileSync(file, (exists ? "" : cols.join(",") + "\n") + snapRows.map(r => cols.map(c => csvCell(r[c])).join(",")).join("\n") + "\n");
  }
  fs.writeFileSync(path.resolve(DATA, "..", "SUMMARY.md"), summaryMd(state, now));
}

export function bookStats(trades, book) {
  const t = trades.filter(x => x.book === book);
  const done = t.filter(x => x.status === "won" || x.status === "lost" || x.status === "sold" || x.status === "partial");
  const staked = done.reduce((s, x) => s + x.cost + x.fee, 0), pnl = done.reduce((s, x) => s + x.pnl, 0);
  const open = t.filter(x => x.status === "open");
  return { n: t.length, done: done.length, won: done.filter(x => x.status === "won" || ((x.status === "sold" || x.status === "partial") && x.pnl > 0)).length, pnl: Math.round(pnl * 100) / 100,
    roi: staked ? pnl / staked : null, open: open.length, openCost: Math.round(open.reduce((s, x) => s + x.cost + x.fee, 0) * 100) / 100,
    openMark: Math.round(open.reduce((s, x) => s + (x.mark_pnl ?? 0), 0) * 100) / 100 };
}

export function summaryMd(state, now) {
  const books = [...new Set(state.trades.map(t => t.book))].sort();
  const L = [`# Rain paper bot — results`, ``, `Paper trading only: no real orders. Updated ${fmtCT(now)}. Runs so far: ${state.runs || 0}.`, ``,
    `| Book | Trades | Closed (settled or sold) | Won / sold at profit | Win rate | Profit | Return on stake | Open (cost) | Open, marked at bid |`, `|---|---|---|---|---|---|---|---|---|`];
  for (const b of books) {
    const s = bookStats(state.trades, b);
    L.push(`| ${b} | ${s.n} | ${s.done} | ${s.won} | ${s.done ? Math.round(100 * s.won / s.done) + "%" : "—"} | $${s.pnl.toFixed(2)} | ${s.roi == null ? "—" : (100 * s.roi).toFixed(1) + "%"} | ${s.open} ($${s.openCost.toFixed(2)}) | $${s.openMark.toFixed(2)} |`);
  }
  if (!books.length) L.push(`| (no trades yet) | | | | | | | | |`);
  const open = state.trades.filter(t => t.status === "open");
  L.push(``, `## Open positions`, ``);
  if (!open.length) L.push(`None.`);
  else { L.push(`| Book | City | Day | Side | Price | Contracts | Why |`, `|---|---|---|---|---|---|---|`);
    open.forEach(t => L.push(`| ${t.book} | ${t.city} | ${t.market_date} | ${t.side} | ${t.priceC}¢ | ${t.contracts} | ${t.why} |`)); }
  const last = state.trades.filter(t => t.status === "won" || t.status === "lost" || t.status === "sold" || t.status === "partial").sort((a, b) => String(a.settled_utc || a.sold_utc).localeCompare(String(b.settled_utc || b.sold_utc))).slice(-25).reverse();
  L.push(``, `## Last settled trades`, ``);
  if (!last.length) L.push(`None yet. Trades settle the morning after their market day, from the official NWS climate report.`);
  else { L.push(`| Book | City | Day | Side | Price | Official report | Result | Profit |`, `|---|---|---|---|---|---|---|---|`);
    last.forEach(t => L.push(`| ${t.book} | ${t.city} | ${t.market_date} | ${t.side} | ${t.priceC}¢ | ${t.status === "sold" ? "sold early at " + t.sold_bidC + "¢" : t.status === "partial" ? "none; paid " + t.payC + "¢" : t.cli + " in"} | ${t.status} | $${t.pnl.toFixed(2)} |`)); }
  // Scoreboard: is our model more accurate than NWS and the market price?
  const sb = scoreboard(state);
  L.push(``, `## Scoreboard: our model vs NWS vs the market`, ``,
    `Every city, recorded at 7 PM Central the evening before and 9 AM Central on the day, scored against the official result. Brier score: lower is better (0 = perfect). "Hit" = right side of 50%.`, ``);
  if (!sb.n) L.push(`No finished city-days yet. The first scores appear the morning after the first 7 PM recording.`);
  else {
    const f3 = v => v == null ? "—" : v.toFixed(3), pc = v => v == null ? "—" : Math.round(100 * v) + "%";
    L.push(`| When | City-days | Brier v2 | Brier NWS | Brier market | Hit v2 | Hit NWS | Hit market |`, `|---|---|---|---|---|---|---|---|`);
    for (const [k, lab] of [["eve", "7 PM evening before"], ["morn", "9 AM same day"], ["all", "Both"]]) {
      const a = sb.bySlot[k]; if (!a) continue;
      L.push(`| ${lab} | ${a.n} | ${f3(a.v2)} | ${f3(a.nws)} | ${f3(a.mkt)} | ${pc(a.hv2)} | ${pc(a.hnws)} | ${pc(a.hmkt)} |`);
    }
    const cs = sb.cities.filter(c => c.n >= 2).map(c => ({ ...c, gain: c.mkt - c.v2 })).sort((a, b) => b.gain - a.gain);
    if (cs.length) {
      L.push(``, `**Where our model beats the market most** (positive = v2 better than the market price):`, ``, `| City | City-days | Brier v2 | Brier market | v2 better by |`, `|---|---|---|---|---|`);
      [...cs.slice(0, 5), ...(cs.length > 10 ? [{ city: "…" }] : []), ...cs.slice(Math.max(5, cs.length - 5))].forEach(c =>
        L.push(c.city === "…" ? `| … | | | | |` : `| ${c.city} | ${c.n} | ${f3(c.v2)} | ${f3(c.mkt)} | ${c.gain >= 0 ? "+" : ""}${c.gain.toFixed(3)} |`));
    }
  }
  // D_all research account by time slot and city
  const ra = state.trades.filter(t => t.slot && (t.status === "won" || t.status === "lost"));
  if (ra.length) {
    const sum = list => ({ n: list.length, pnl: list.reduce((s, t) => s + t.pnl, 0), stake: list.reduce((s, t) => s + t.cost + t.fee, 0), won: list.filter(t => t.status === "won").length });
    L.push(``, `## Research bets (D_all, $1 each)`, ``, `| Group | Bets | Won | Profit | Return |`, `|---|---|---|---|---|`);
    const row = (lab, x) => L.push(`| ${lab} | ${x.n} | ${x.won} | $${x.pnl.toFixed(2)} | ${x.stake ? (100 * x.pnl / x.stake).toFixed(1) + "%" : "—"} |`);
    row("All", sum(ra)); row("7 PM evening before", sum(ra.filter(t => t.slot === "eve"))); row("9 AM same day", sum(ra.filter(t => t.slot === "morn")));
    row("Bought YES", sum(ra.filter(t => t.side === "YES"))); row("Bought NO", sum(ra.filter(t => t.side === "NO")));
    row("Edge under 10 pts", sum(ra.filter(t => t.edge < 10))); row("Edge 10+ pts", sum(ra.filter(t => t.edge >= 10)));
    const byCity = [...new Set(ra.map(t => t.city))].map(c => ({ c, ...sum(ra.filter(t => t.city === c)) })).sort((a, b) => b.pnl - a.pnl);
    L.push(``, `Best cities: ${byCity.slice(0, 5).map(x => `${x.c} $${x.pnl.toFixed(2)}`).join(", ")}. Worst: ${byCity.slice(-5).reverse().map(x => `${x.c} $${x.pnl.toFixed(2)}`).join(", ")}.`);
  }
  // Feed delays: minutes between the reading and the bot receiving it
  const dl = (state.delays || []).filter(d => d.madis5 != null || d.synoptic != null);
  if (dl.length) {
    const med = xs => { const v = xs.filter(x => x != null).sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : null; };
    const q = (xs, f) => { const v = xs.filter(x => x != null).sort((a, b) => a - b); return v.length ? v[Math.min(v.length - 1, Math.floor(v.length * f))] : null; };
    const m5 = dl.map(d => d.madis5), sy = dl.map(d => d.synoptic);
    L.push(``, `## Feed delays (last 7 days)`, ``, `Minutes between an airport reading and the bot receiving it (median across stations, per run).`, ``, `| Feed | Runs | Typical delay | Slow runs (90th percentile) |`, `|---|---|---|---|`);
    if (med(m5) != null) L.push(`| MADIS 5-minute | ${m5.filter(x => x != null).length} | ${med(m5)} min | ${q(m5, 0.9)} min |`);
    if (med(sy) != null) L.push(`| Synoptic (${dl.some(d => d.synMode === "1M") ? "1-minute" : "5-minute"}) | ${sy.filter(x => x != null).length} | ${med(sy)} min | ${q(sy, 0.9)} min |`);
  }
  // Speed race: who spots measured rain first, and does Kalshi move before or after?
  const races = Object.values(state.race || {}).filter(r => r.mkt90 && r.firstSeen && r.mkt90 > r.firstSeen && (r.hourly || r.min5 || r.min1 || r.syn5 || r.wx || r.radar || r.nowcast || r.upwind));
  if (races.length) {
    const mins = (a, b) => (new Date(a) - new Date(b)) / 60000;
    const med = xs => { const v = xs.slice().sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : null; };
    L.push(``, `## Speed race: first 0.01 in vs Kalshi`, ``, `For city-days where the bot was watching before Kalshi's YES bid reached 90¢. Negative = our source saw the rain before the market moved.`, ``,
      `| Source | City-days | Median minutes vs market | Saw it first |`, `|---|---|---|---|`);
    for (const [k, lab] of [["nowcast", "Radar nowcast: 60%+ within 60 min (from Dec 15)"], ["upwind", "Upwind airport reports rain (from Dec 15)"], ["wx", "Rain-start report (any feed)"], ["radar", "Radar 30+ dBZ over the airport"], ["hourly", "Hourly reports (0.01 in)"], ["min5", "MADIS 5-minute (0.01 in)"], ["syn5", "Synoptic 5-minute (0.01 in)"], ["min1", "Synoptic 1-minute (0.01 in)"]]) {
      const d = races.filter(r => r[k]).map(r => mins(r[k], r.mkt90));
      if (d.length) L.push(`| ${lab} | ${d.length} | ${med(d).toFixed(0)} | ${d.filter(x => x < 0).length} of ${d.length} |`);
    }
  }
  // Dec 18: same-day (afternoon) official report vs the final one
  L.push(``, `## Afternoon vs final official reports`, ``, ...cliCompareLines(state));
  L.push(``, `## Kalshi results vs NWS reports`, ``, ...resultLines(state));
  L.push(``, `## New inputs under test: LAMP and HRRR steadiness (recorded only, no bets)`, ``, ...lampLines(state), ``, `### REFS and corrected NBM (recorded from Dec 24, no bets)`, ``, ...newInputLines(state), ``, `### Dry air on high-forecast, cheap YES days (recorded from Dec 27, no bets)`, ``, ...dewLines(state), ``, `### Price rules watched without betting`, ``, ...shadowLines(state));
  // Opening prices: how good is Kalshi's first price (about 4:10 AM CT the day before) compared with our forecasts then?
  const opened = Object.values(state.opens || {}).filter(o => !o.late && state.outcomes && state.outcomes[o.city + "|" + o.date] != null);
  L.push(``, `## Opening prices (first price after Kalshi lists the day, about 4:10 AM CT the day before)`, ``);
  if (!opened.length) L.push(`No settled city-days yet (tracking started Dec 10; Dec 12 markets are the first full set).`);
  else {
    const Y = o => (state.outcomes[o.city + "|" + o.date] >= 0.005 ? 1 : 0);
    const mid = s => (s.yesBid + s.yesAsk) / 2;
    const rows = [["Kalshi opening price", o => mid(o.open)], ["Kalshi 2 hours later", o => (o.h2 ? mid(o.h2) : null)],
      ["Our model (v2) at the open", o => o.open.v2], ["NWS at the open", o => o.open.nws], ["NBM at the open", o => o.open.nbm], ["Ensemble at the open", o => o.open.ens]];
    L.push(`| Source | City-days | Right (50% line) | Brier (lower = better) |`, `|---|---|---|---|`);
    for (const [lab, fn] of rows) {
      const xs = opened.map(o => [fn(o), Y(o)]).filter(([p]) => p != null);
      if (!xs.length) continue;
      const right = xs.filter(([p, y]) => (p >= 50) === (y === 1)).length, brier = xs.reduce((s, [p, y]) => s + (p / 100 - y) ** 2, 0) / xs.length;
      L.push(`| ${lab} | ${xs.length} | ${Math.round(100 * right / xs.length)}% | ${brier.toFixed(3)} |`);
    }
    const dis = opened.filter(o => o.open.v2 != null && Math.abs(o.open.v2 - mid(o.open)) >= 10);
    if (dis.length) {
      const ours = dis.filter(o => (o.open.v2 >= 50) === (Y(o) === 1)).length, mk = dis.filter(o => (mid(o.open) >= 50) === (Y(o) === 1)).length;
      L.push(``, `When our model and the opening price differed by 10+ points (${dis.length} city-days): our model right ${ours}, opening price right ${mk}.`);
    }
  }

  // Data sources on the last run (so problems can be seen from GitHub)
  const ls = state.lastStatus;
  if (ls) {
    L.push(``, `## Data sources (last run, ${fmtCT(ls.at)})`, ``);
    for (const [k, lab] of [["kalshi", "Kalshi"], ["refs", "REFS ensemble (recorded only)"], ["metar", "Airport reports"], ["hf", "MADIS 5-minute"], ["synoptic", "Synoptic"], ["synoptic_regular", "Synoptic regular stations (no 1-minute)"], ["synoptic_msg", "Synoptic message"], ["synoptic_wx", "Synoptic weather phrases (last hour)"], ["radar", "Radar"], ["mrms", "MRMS rain rate"], ["onset", "Rain-start history"], ["orderbooks", "Order books"]])
      if (ls[k] != null) L.push(`- ${lab}: ${String(ls[k]).replace(/\|/g, "/")}`);
  }
  L.push(``, `Full detail: data/trades.csv. Every Kalshi price the bot saw: data/prices/.`);
  return L.join("\n") + "\n";
}
