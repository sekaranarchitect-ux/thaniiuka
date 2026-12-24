// Offline test: replaces the internet with made-up data and checks the bot's decisions, settlement, files and messages.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "rainbot-"));
fs.mkdirSync(path.join(tmp, "data"));
process.env.BOT_DATA = path.join(tmp, "data");
process.env.NTFY_TOPIC = "test-topic";
process.env.HF_DISABLE = "1"; process.env.RADAR_DISABLE = "1"; process.env.MRMS_DISABLE = "1"; process.env.ONSET_DISABLE = "1";
process.env.GRID_MAX_AGE_MIN = "0.0001";                          // the test moves time forward, so never reuse a cached forecast grid
process.env.OM_CACHE = path.join(tmp, "om");
process.env.NEARBY_DISABLE = "1"; process.env.SNOW_WATCH_DISABLE = "1"; process.env.LAMP_DISABLE = "1"; process.env.TAF_DISABLE = "1"; process.env.HISTORY_DISABLE = "1"; process.env.NBS_DISABLE = "1"; process.env.REFS_DISABLE = "1"; process.env.KALSHI_RESULTS_DISABLE = "1"; process.env.WEB_DISABLE = "1"; process.env.WWW_DIR = path.join(tmp, "www");

const NOW = new Date("2026-12-06T18:00:00Z");                  // noon Central
const H = 3600e3;
const { CITIES } = await import("../src/cities.js");
// scenario per city: [our-ish chance, NWS pop %, qpf in per 6h, ensemble share 0..1, measured P-group (hundredths) or null, yesBid, yesAsk, date offset]
const S = {
  "Dallas": { pop: 90, qpf: 0.10, ens: 0.95, nbm: 90, yes: [68, 70], day: 0 },                       // clear YES value for careful book
  "Minneapolis": { pop: 11, qpf: 0.0, ens: 0.93, nbm: 10, yes: [50, 52], day: 1 },                   // big source gap: careful skips
  "Oklahoma City": { pop: 20, qpf: 0.0, ens: 0.3, nbm: 20, yes: [88, 90], day: 0, P: 3 },          // measured 0.03: snipe YES
  "Seattle": { pop: 10, qpf: 0.0, ens: 0.1, nbm: 8, yes: [40, 42], day: 0 },                          // NO value
};
const def = { pop: 5, qpf: 0, ens: 0.02, nbm: 3, yes: [3, 5], day: 0 };
const sc = c => S[c] || def;
const coord = Object.fromEntries(CITIES.map((c, i) => [c.station, { lat: 30 + i * 0.1, lon: -90 - i * 0.1 }]));
const byLat = lat => CITIES.find(c => Math.abs(coord[c.station].lat - lat) < 0.0005);
const dk = d => new Date(NOW.getTime() + d * 86400e3).toISOString().slice(0, 10);
const tick = d => { const [y, m, dd] = dk(d).split("-"); return `${y.slice(2)}${["JAN","FEB","MAR","APR","MAY","JUN","JUL","AUG","SEP","OCT","NOV","DEC"][+m - 1]}${dd}`; };

const sent = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = new URL(url), j = b => ({ ok: true, status: 200, json: async () => b });
  if (u.host === "ntfy.sh") { sent.push({ title: u.searchParams.get("title"), body: opts.body }); return j({}); }
  if (/\/markets\/[^/]+\/orderbook$/.test(u.pathname)) {
    const tk = decodeURIComponent(u.pathname.split("/").slice(-2)[0]);
    const st = tk.split("-").pop(), d = tk.includes(tick(0)) ? 0 : 1, c = CITIES.find(c => c.station === st), x = sc(c.city);
    const [bid, ask] = d === x.day ? x.yes : def.yes, deep = x.thin ? 5 : 100;
    return j({ orderbook: { yes: [[bid, 30], [bid - 1, deep]].filter(l => l[0] > 0), no: [[100 - ask, 8], [99 - ask, deep]].filter(l => l[0] > 0) } });
  }
  if (u.pathname.endsWith("/markets")) {
    const s = u.searchParams.get("series_ticker");
    if (s !== "KXRAIN") return j({ markets: [] });
    const ms = [];
    CITIES.forEach(c => { const x = sc(c.city); for (const d of [0, 1]) {
      const [b, a] = d === x.day ? x.yes : [def.yes[0], def.yes[1]];
      ms.push({ ticker: `KXRAIN-${tick(d)}-${c.station}`, event_ticker: `KXRAIN-${tick(d)}`, yes_sub_title: c.city, title: "Where will it rain?", floor_strike: 0, yes_bid: b, yes_ask: a, no_bid: 100 - a, no_ask: 100 - b, last_price: a });
    } });
    return j({ markets: ms, cursor: "" });
  }
  if (u.pathname.endsWith("/series")) return j({ series: [] });
  let m;
  if ((m = /\/stations\/(\w+)$/.exec(u.pathname))) return j({ geometry: { coordinates: [coord[m[1]].lon, coord[m[1]].lat] } });
  if ((m = /\/points\/([-\d.]+),([-\d.]+)$/.exec(u.pathname))) return j({ properties: { forecastGridData: `https://api.weather.gov/gridpoints/X/${byLat(+m[1]).station}` } });
  if ((m = /\/gridpoints\/X\/(\w+)$/.exec(u.pathname))) {
    const c = CITIES.find(c => c.station === m[1]), x = sc(c.city), vals = [], q = [];
    for (let t = NOW.getTime() - 12 * H; t < NOW.getTime() + 60 * H; t += 6 * H) {
      const iso = new Date(t).toISOString().replace(".000Z", "+00:00") + "/PT6H";
      vals.push({ validTime: iso, value: x.pop }); q.push({ validTime: iso, value: x.qpf * 25.4 });
    }
    return j({ properties: { probabilityOfPrecipitation: { values: vals }, quantitativePrecipitation: { uom: "wmoUnit:mm", values: q } } });
  }
  if (/open-meteo/.test(u.host)) {
    const lats = u.searchParams.get("latitude").split(",").map(Number), ens = /ensemble/.test(u.host);
    const time = []; for (let t = NOW.getTime() - 24 * H; t < NOW.getTime() + 72 * H; t += H) time.push(t / 1000);
    return j(lats.map(lat => { const x = sc(byLat(lat).city), h = { time };
      if (ens) { for (let k = 1; k <= 30; k++) h[`precipitation_member${String(k).padStart(2, "0")}`] = time.map(() => (k / 30 <= x.ens ? 0.1 : 0)); }
      else { h.precipitation = time.map(() => x.qpf * 25.4 / 6); h.precipitation_probability = time.map(() => x.nbm); }
      return { hourly: h }; }));
  }
  if (u.host === "aviationweather.gov") {
    const out = [];
    u.searchParams.get("ids").split(",").forEach(id => { const c = CITIES.find(c => c.station === id), x = sc(c.city);
      for (let t = NOW.getTime() - 6 * H + 7 * 60e3; t < NOW.getTime(); t += H)
        out.push({ icaoId: id, obsTime: t / 1000, metarType: "METAR", rawOb: `METAR ${id}${globalThis.WX_NOW && globalThis.WX_NOW[id] && t > NOW.getTime() - H ? " " + globalThis.WX_NOW[id] : ""} RMK AO2${x.P && t > NOW.getTime() - 2 * H ? " P000" + x.P : ""}` }); });
    return j(out);
  }
  if ((m = /\/products\/types\/CLI\/locations\/(\w+)$/.exec(u.pathname))) return j({ "@graph": [{ id: "cli-" + m[1], issuanceTime: NOW.toISOString() }] });
  if ((m = /\/products\/cli-(\w+)$/.exec(u.pathname))) {
    const [y, mo, d] = (globalThis.CLI_DATE || dk(-1)).split("-");
    const mon = ["JANUARY","FEBRUARY","MARCH","APRIL","MAY","JUNE","JULY","AUGUST","SEPTEMBER","OCTOBER","NOVEMBER","DECEMBER"][+mo - 1];
    return j({ issuanceTime: NOW.toISOString(), productText: `CLIMATE SUMMARY FOR ${mon} ${+d} ${y}\n...\nPRECIPITATION (IN)\n  YESTERDAY        0.12   0.10\n` });
  }
  return { ok: false, status: 404, json: async () => ({}) };
};

// an open trade from yesterday that should settle as a win
fs.writeFileSync(path.join(tmp, "data", "state.json"), JSON.stringify({ runs: 3, cache: { grid: {} }, trades: [
  { id: "A_careful-KAUS-x", book: "A_careful", status: "open", opened_utc: new Date(NOW - 20 * H).toISOString(), city: "Austin", station: "KAUS", market_date: dk(-1), side: "YES", priceC: 40, contracts: 25, cost: 10, fee: 0.42 }] }));

const cwd = process.cwd(); process.chdir(tmp); { const c0 = JSON.parse(fs.readFileSync(path.join(cwd, "config.json"), "utf8")); delete c0.alert_cities; delete c0.status_request; delete c0.test_alert; delete c0.alert_reset; if (c0.picks) delete c0.picks.send_now; for (const b of Object.values(c0.books || {})) if (b._off) b.enabled = true; fs.writeFileSync(path.join(tmp, "config.json"), JSON.stringify(c0)); }
const setMsgs = v => { const c = JSON.parse(fs.readFileSync(path.join(tmp, "config.json"), "utf8")); c.phone_messages = v; fs.writeFileSync(path.join(tmp, "config.json"), JSON.stringify(c)); };
setMsgs("all");                                  // the trade-message checks below need every message type
const { run } = await import("../src/bot.js");
const r = await run({ now: NOW, configPath: path.join(tmp, "config.json") });
const st = JSON.parse(fs.readFileSync(path.join(tmp, "data", "state.json"), "utf8"));
const trades = st.trades;
const pick = (b, c, d = 0) => trades.find(t => t.book === b && t.city === c && t.market_date === dk(d));
console.log("sources:", JSON.stringify(r.status));
const dal = trades.find(t => t.book === "A_careful" && t.city === "Dallas" && t.market_date === dk(0));
console.log("Dallas fill:", dal && dal.fill, dal && dal.priceC, dal && dal.contracts);
assert.ok(dal && /@/.test(dal.fill), "fills come from the order book");
console.log(trades.map(t => `${t.book} ${t.city} ${t.market_date} ${t.side} @${t.priceC} x${t.contracts} fee ${t.fee} ${t.status}${t.pnl != null ? " pnl " + t.pnl : ""} | ${t.why || ""}`).join("\n"));

assert.equal(pick("A_careful", "Dallas")?.side, "YES", "careful book buys Dallas YES");
assert.ok(!pick("A_careful", "Minneapolis", 1), "careful book skips Minneapolis (sources disagree)");
assert.equal(pick("B_loose", "Minneapolis", 1)?.side, "NO", "loose book takes Minneapolis NO");
assert.equal(pick("C_snipe", "Oklahoma City")?.side, "YES", "snipe buys measured Oklahoma City");
assert.equal(pick("A_careful", "Seattle")?.side, "NO", "careful book buys Seattle NO");
const aus = trades.find(t => t.city === "Austin");
assert.equal(aus.status, "won"); assert.equal(aus.pnl, Math.round((25 - 10 - 0.42) * 100) / 100);
assert.ok(fs.existsSync(path.join(tmp, "data", "trades.csv")) && fs.existsSync(path.join(tmp, "SUMMARY.md")));
assert.ok(fs.readdirSync(path.join(tmp, "data", "prices")).length === 1, "price log written");
assert.ok(sent.some(s => /new paper trade/.test(s.title)) && sent.some(s => /settled/.test(s.title)) && sent.some(s => /daily summary/.test(s.title)));
assert.equal(pick("A_careful_exit", "Dallas")?.side, "YES", "exit twin buys the same Dallas YES");
// forecast turns dry and Dallas YES falls to 60c: the exit twin should sell, the plain book should hold
S["Dallas"] = { pop: 3, qpf: 0, ens: 0.05, nbm: 3, yes: [60, 62], day: 0 };
// second run in the same day must not duplicate positions
assert.ok(!sent.some(s => /Rain observed|Radar:|0\.01 in measured/.test(s.title)), "no rain alerts on the first run (cities that already rained are not re-announced)");
globalThis.WX_NOW = { KOKC: "-RA BR", KSEA: "-RA BR" };   // rain now reported at Oklahoma City (already 0.03 in today) and Seattle (nothing yet)
const before = trades.length; await run({ now: new Date(NOW.getTime() + 600e3), configPath: path.join(tmp, "config.json") });
const sea = sent.filter(s => /Rain observed at airport: Seattle/.test(s.title));
{ const c1 = JSON.parse(fs.readFileSync(path.join(tmp, "config.json"), "utf8")); c1.alert_cities = { date: dk(0), cities: ["Dallas"] }; fs.writeFileSync(path.join(tmp, "config.json"), JSON.stringify(c1));
  globalThis.WX_NOW = { KSEA: "-RA BR", KMIA: "-RA" }; const n0 = sent.length;
  await run({ now: new Date(NOW.getTime() + 660e3), configPath: path.join(tmp, "config.json") });
  assert.ok(!sent.slice(n0).some(s => /Miami|Seattle/.test(s.title || "") && /Rain observed|Radar:/.test(s.title)), "watch list: no rain alerts for cities not on it");
  delete c1.alert_cities; fs.writeFileSync(path.join(tmp, "config.json"), JSON.stringify(c1)); globalThis.WX_NOW = { KOKC: "-RA BR", KSEA: "-RA BR" }; }
assert.equal(sea.length, 1, "rain-start alert sent once"); assert.match(sea[0].body, /light rain reported at KSEA/); assert.match(sea[0].body, /Kalshi YES \d+¢/);
assert.ok(!sent.some(s => /Oklahoma City/.test(s.title || "") && /Rain observed|Radar:|Rain ended/.test(s.title)), "no more alerts for a city once 0.01 in is measured");
const tr2 = JSON.parse(fs.readFileSync(path.join(tmp, "data", "state.json"), "utf8")).trades;
const keys = tr2.map(t => t.book + "|" + t.city + "|" + t.market_date);
console.log("new on run 2:", tr2.slice(before).map(t => `${t.book} ${t.city} ${t.side}`).join(", ") || "none");
assert.equal(new Set(keys).size, keys.length, "no duplicate trades on the next run (one per book per city-day)");
assert.ok(tr2.slice(before).every(t => ["I_fade_yes", "Q_fade_nws", "E_rainstart"].includes(t.book)), "only rain-start/fade can newly qualify on run 2 (rain now reported)");
const st2 = JSON.parse(fs.readFileSync(path.join(tmp, "data", "state.json"), "utf8")).trades;
const dx = st2.find(t => t.book === "A_careful_exit" && t.city === "Dallas" && t.market_date === dk(0)), dp = st2.find(t => t.book === "A_careful" && t.city === "Dallas" && t.market_date === dk(0));
console.log("exit:", dx.status, dx.sold_bidC, dx.pnl, dx.sell_why);
assert.equal(dx.status, "sold"); assert.equal(dx.sold_bidC, 60); assert.equal(dp.status, "open", "book without exits keeps holding");
assert.ok(sent.some(s => /sold .* early/.test(s.title)), "sold message sent");
console.log("\n" + fs.readFileSync(path.join(tmp, "SUMMARY.md"), "utf8").split("\n").slice(0, 12).join("\n"));
// research account: 7:10 PM Central records every city for tomorrow and places $1 bets
setMsgs("rain_alerts"); const nSent = sent.length;
const rEve = await run({ now: new Date("2026-12-07T01:10:00Z"), configPath: path.join(tmp, "config.json") });
assert.ok(!sent.slice(nSent).some(s => /Paper bot/.test(s.title)), "trading messages are off in rain_alerts mode");
setMsgs("all");
let st3 = JSON.parse(fs.readFileSync(path.join(tmp, "data", "state.json"), "utf8"));
const dall = st3.trades.filter(t => t.book === "D_all");
console.log("research:", rEve.status.D_all, "| calls recorded:", Object.values(st3.calls).filter(c => c.eve).length);
assert.ok(dall.length > 0 && dall.every(t => t.slot === "eve" && t.market_date === dk(1) && t.cost <= 1.01), "D_all bets are $1, for tomorrow, at the 7 PM slot");
const again = await run({ now: new Date("2026-12-07T01:20:00Z"), configPath: path.join(tmp, "config.json") });
assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, "data", "state.json"), "utf8")).trades.filter(t => t.book === "D_all").length, dall.length, "one research bet per city per slot");
// next morning after 9 AM: official results for every recorded city, research bets settle, scoreboard appears
globalThis.CLI_DATE = dk(1);
await run({ now: new Date("2026-12-08T16:00:00Z"), configPath: path.join(tmp, "config.json") });
st3 = JSON.parse(fs.readFileSync(path.join(tmp, "data", "state.json"), "utf8"));
console.log("outcomes:", Object.keys(st3.outcomes).length, "| D_all settled:", st3.trades.filter(t => t.book === "D_all" && t.status !== "open").length);
const md = fs.readFileSync(path.join(tmp, "SUMMARY.md"), "utf8");
assert.ok(/## Scoreboard/.test(md) && /7 PM evening before \| \d+/.test(md) && /## Research bets/.test(md), "scoreboard and research tables in SUMMARY.md");
console.log(md.slice(md.indexOf("## Scoreboard")).split("\n").slice(0, 24).join("\n"));
const liveFeed = JSON.parse(fs.readFileSync(path.join(tmp, "data", "live.json"), "utf8"));
assert.ok(liveFeed.at && typeof liveFeed.markets === "object", "live.json written for the dashboard");
for (const v of Object.values(liveFeed.markets)) assert.ok("fade" in v && "dryAir" in v && "consensus" in v);
// radar nowcast: rain 20 minutes west of Dallas (nothing measured yet) -> one "Rain heading for" alert, dashboard file written
{
  const t = new Date(NOW.getTime() + 1800e3), dir = path.join(tmp, "om", "nowcast"); fs.mkdirSync(dir, { recursive: true });
  const rates = Array.from({ length: 91 }, (_, k) => (k >= 10 && k < 40 ? 30 : 0));
  fs.writeFileSync(path.join(dir, "results.json"), JSON.stringify({ KDFW: { t: t.getTime() - 2 * 60e3, lat: 32.9, motion: { vx: 40, vy: 0, speedKmh: 40, fromDeg: 270, src: "tracked", skill: 0.5 },
    members: Array.from({ length: 9 }, () => rates), nearestKm: 14, nearestBrg: 270, cover25: 10, trend: 20, thumb: "0".repeat(3721) } }));
  (await import("../src/nowcast.js")).nowcastReset();
  globalThis.WX_NOW = {}; S["Dallas"] = { pop: 30, qpf: 0.05, ens: 0.3, nbm: 30, yes: [20, 22], day: 0 };
  const dk0 = dk, n1 = sent.length;
  await run({ now: t, configPath: path.join(tmp, "config.json") });
  const nca = sent.slice(n1).filter(s => /Rain heading for Dallas/.test(s.title));
  console.log(nca.map(s => s.title + "\n" + s.body).join("\n---\n"));
  assert.equal(nca.length, 1, "one nowcast alert for Dallas"); assert.match(nca[0].body, /from the west/); assert.match(nca[0].body, /100% of 9 track variations/);
  await run({ now: new Date(t.getTime() + 60e3), configPath: path.join(tmp, "config.json") });
  assert.equal(sent.filter(s => /Rain heading for Dallas/.test(s.title)).length, 1, "not repeated");
  const dash = JSON.parse(fs.readFileSync(path.join(tmp, "www", "nowcast.json"), "utf8")), dr = dash.rows.find(x => x.city === "Dallas");
  assert.ok(dr && dr.nc && dr.nc.pct === 100 && dr.thumb && dr.thumb.length === 3721, "dashboard row has the nowcast");
}
await run({ now: new Date("2026-12-06T14:30:00Z"), configPath: path.join(tmp, "config.json") });   // 8:30 AM CT on the market day
assert.ok(sent.some(s => /Open rain markets · 8 AM CT/.test(s.title)), "morning list of open cities sent");
console.log(sent.find(s => /Open rain markets/.test(s.title)).body.slice(0, 600));
console.log("\nALL OFFLINE CHECKS PASSED");
process.chdir(cwd);
