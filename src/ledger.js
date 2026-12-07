// Saving: state.json (open and closed paper trades), trades.csv (same, for Excel), prices/*.csv (every price seen), SUMMARY.md
import fs from "node:fs";
import path from "node:path";
import { fmtCT } from "./util.js";

export const DATA = process.env.BOT_DATA || path.resolve("data");
const f = p => path.join(DATA, p);

export function loadState() {
  try { const s = JSON.parse(fs.readFileSync(f("state.json"), "utf8")); s.trades ||= []; s.cache ||= { grid: {} }; s.cache.grid ||= {}; return s; }
  catch (e) { return { trades: [], cache: { grid: {} }, lastSummary: null, runs: 0 }; }
}
const csvCell = v => v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
const toCsv = (cols, rows) => [cols.join(","), ...rows.map(r => cols.map(c => csvCell(r[c])).join(","))].join("\n") + "\n";

const TRADE_COLS = ["id", "book", "status", "opened_utc", "opened_ct", "city", "station", "market_date", "ticker", "side", "priceC", "contracts", "fill",
  "cost", "fee", "fair", "edge", "v2", "v1", "nws", "ens", "qpf", "hours_left", "why", "cli", "settled_utc", "sold_ct", "sold_bidC", "sell_fee", "sell_why", "pnl", "mark_bidC", "mark_pnl"];

export function saveAll(state, snapRows, now) {
  fs.mkdirSync(f("prices"), { recursive: true });
  fs.writeFileSync(f("state.json"), JSON.stringify(state, null, 1));
  fs.writeFileSync(f("trades.csv"), toCsv(TRADE_COLS, state.trades));
  if (snapRows.length) {
    const cols = ["run_utc", "city", "market_date", "hours_left", "yesBid", "yesAsk", "noBid", "noAsk", "last", "volume", "v2", "v1", "nws", "nbm", "nbmAmt", "hrrrAmt", "ens", "ensN", "qpf", "boundaryPop", "measured", "trace", "yesAskQty", "noAskQty", "yesDepth5", "noDepth5", "book", "ticker"];
    let file = f(`prices/${now.toISOString().slice(0, 10)}.csv`);
    // if the columns changed (new bot version), start a separate file for the rest of the day instead of mixing layouts
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8").split("\n", 1)[0] !== cols.join(",")) file = file.replace(/\.csv$/, "-v2.csv");
    const exists = fs.existsSync(file);
    fs.appendFileSync(file, (exists ? "" : cols.join(",") + "\n") + snapRows.map(r => cols.map(c => csvCell(r[c])).join(",")).join("\n") + "\n");
  }
  fs.writeFileSync(path.resolve(DATA, "..", "SUMMARY.md"), summaryMd(state, now));
}

export function bookStats(trades, book) {
  const t = trades.filter(x => x.book === book);
  const done = t.filter(x => x.status === "won" || x.status === "lost" || x.status === "sold");
  const staked = done.reduce((s, x) => s + x.cost + x.fee, 0), pnl = done.reduce((s, x) => s + x.pnl, 0);
  const open = t.filter(x => x.status === "open");
  return { n: t.length, done: done.length, won: done.filter(x => x.status === "won" || (x.status === "sold" && x.pnl > 0)).length, pnl: Math.round(pnl * 100) / 100,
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
  const last = state.trades.filter(t => t.status === "won" || t.status === "lost" || t.status === "sold").sort((a, b) => String(a.settled_utc || a.sold_utc).localeCompare(String(b.settled_utc || b.sold_utc))).slice(-25).reverse();
  L.push(``, `## Last settled trades`, ``);
  if (!last.length) L.push(`None yet. Trades settle the morning after their market day, from the official NWS climate report.`);
  else { L.push(`| Book | City | Day | Side | Price | Official report | Result | Profit |`, `|---|---|---|---|---|---|---|---|`);
    last.forEach(t => L.push(`| ${t.book} | ${t.city} | ${t.market_date} | ${t.side} | ${t.priceC}¢ | ${t.status === "sold" ? "sold early at " + t.sold_bidC + "¢" : t.cli + " in"} | ${t.status} | $${t.pnl.toFixed(2)} |`)); }
  L.push(``, `Full detail: data/trades.csv. Every Kalshi price the bot saw: data/prices/.`);
  return L.join("\n") + "\n";
}
