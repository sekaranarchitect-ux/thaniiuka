// Checks the rain-start signal, the history lookup and the new books' rules on made-up data (no internet).
import assert from "node:assert/strict";
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
process.env.BOT_DATA = fs.mkdtempSync(path.join(os.tmpdir(), "rules-"));
const { precipOf, rainState, airOf, isDryAir, precipWords } = await import("../src/wx.js");
const { onsetChance, dryChance } = await import("../src/onset.js");
const { decide, exitCheck } = await import("../src/strategy.js");
const cfg = JSON.parse(fs.readFileSync("config.json", "utf8")).books;

// 1. present weather
assert.deepEqual([precipOf("METAR KSTL 101251Z 28012KT 9SM -RA SCT019 RMK AO2 RAB11 P0000").kind, precipOf("... -RA ...").intensity], ["rain", "light"]);
assert.equal(precipOf("METAR KMCO 100053Z 08009KT 10SM VCSH FEW010 A3005"), null, "showers in the vicinity are not at the airport");
assert.equal(precipOf("METAR X 1SM +TSRA BR OVC010 RMK AO2").kind, "storm");
assert.equal(precipOf("METAR X 3SM -FZDZ BR").kind, "drizzle");
assert.equal(precipOf("METAR X 2SM -SN BR").kind, "snow");
assert.equal(precipOf("METAR X 10SM CLR RMK AO2 RAE1656 P0000"), null, "rain that ended (in the remarks) is not falling now");

// 2. combining sources: MADIS 5-minute shows rain 10 minutes ago, the hourly report is older and dry
const now = Date.UTC(2026, 11, 10, 12, 30), start = Date.UTC(2026, 11, 10, 6);
const rs = rainState({ metarList: [{ obsTime: (now - 40 * 60e3) / 1000, rawOb: "METAR KXXX 101151Z 10SM BKN020 RMK AO2" }],
  hfRecs: { a: [(now - 10 * 60e3) / 1000, 0, 0.2, "-RA BR", "V", 0] }, synRecs: null }, start, now);
console.log(rs);
assert.equal(rs.rainNow, true); assert.equal(rs.intensity, "light"); assert.equal(rs.src, "MADIS 5-min");
const old = rainState({ metarList: [{ obsTime: (now - 50 * 60e3) / 1000, rawOb: "METAR X -RA" }, { obsTime: (now - 5 * 60e3) / 1000, rawOb: "SPECI X 10SM BKN030" }] }, start, now);
assert.equal(old.rainNow, false, "a newer dry report means it stopped"); assert.equal(old.minsSince, 50);
assert.equal(rainState({ synRecs: { 1: { t: (now - 3 * 60e3) / 1000, precip_accum_one_minute: 0.01 } } }, start, now).rainNow, true, "a 1-minute gauge tip counts as rain falling");

// 3. history table lookup (blended with all airports)
fs.writeFileSync(path.join(process.env.BOT_DATA, "onset_table.json"), JSON.stringify({ built: new Date().toISOString(), complete: true,
  pooled: { onset: { "2-4|light|rain": [200, 120], "2-4|light|drizzle": [100, 30] }, dry: { "2-4": [1000, 30] } },
  stations: { KXXX: { onset: { "2-4|light|rain": [20, 18] }, dry: { "2-4": [100, 1] } } } }));
const oc = onsetChance("KXXX", 3, "rain", "light"); console.log(oc);
assert.equal(oc.pct, 75, "(18 + 20 x 0.6) / (20 + 20) = 75%");
assert.equal(onsetChance("KYYY", 3, "drizzle", "light").pct, 30, "airport without its own history uses all airports");
assert.equal(dryChance("KXXX", 3).pct, Math.round(1000 * (1 + 20 * 0.03) / 120) / 10);
const obsFor = (station, extra) => ({ station, onsetFn: (h, k, i) => onsetChance(station, h, k, i), dryFn: h => dryChance(station, h), ...extra });

// 4. rain-start book: light rain now, 3 h left, nothing measured, YES at 60c -> fair 75 -> buy YES
const f = { v2: 40, nws: 50, nbm: 45, hoursLeft: 3, now };
const m = { yesAsk: 60, noAsk: 42, yesBid: 58, noBid: 40 };
const rainObs = obsFor("KXXX", { rain: rs });
const wetRadar = { dbzAt: 28, nearestKm: 0, ageMin: 3 };
rainObs.radar = wetRadar;
let d = decide(cfg.E_rainstart, { ...m, yesAsk: 50, noAsk: 52 }, f, { total: 0 }, true, rainObs); console.log(d);
assert.equal(d.side, "YES"); assert.equal(d.fair, 60, "average of history 75% and the higher forecast 45%");
assert.equal(decide(cfg.E_rainstart, { ...m, yesAsk: 10, noAsk: 91 }, { ...f, v2: 17, nbm: 12, hrrrAmt: 0 }, { total: 0 }, true, rainObs), null, "Milwaukee Dec 10: forecasts expect nothing more");
assert.equal(decide(cfg.E_rainstart, { ...m, yesAsk: 40 }, f, { total: 0 }, true, { ...rainObs, radar: { dbzAt: null, nearestKm: 30, ageMin: 3 } }), null, "radar shows no rain over the airport");
assert.equal(decide(cfg.E_rainstart, m, f, { total: 0.02 }, true, rainObs), null, "already measured: the snipe book's job");
assert.equal(decide(cfg.E_rainstart, { ...m, yesAsk: 55, noAsk: 46 }, f, { total: 0 }, true, rainObs), null, "55c is too close to 60% (edge 5 < 8)");
// drizzle at an airport where drizzle usually stays a trace, market pays 60c YES -> NO at 41c is worth 70c
d = decide(cfg.E_rainstart, { ...m, noAsk: 41 }, f, { total: 0 }, true, obsFor("KYYY", { rain: { ...rs, kind: "drizzle" }, radar: wetRadar }));
assert.equal(d.side, "NO"); assert.equal(d.fair, 62, "drizzle history 30% averaged with forecast 45% -> 38% rain -> NO worth 62c");

// 5. radar incoming: echo 25 km away, 30 min out, 45 dBZ, YES at 30c
const rd = { dbzAt: null, nearestKm: 25, etaMin: 30, speedKmh: 50, max100: 45, ageMin: 3, steady: true };
d = decide(cfg.H_radar_incoming, { ...m, yesAsk: 30 }, f, { total: 0 }, true, obsFor("KXXX", { radar: rd, rain: { rainNow: false } })); console.log(d);
assert.equal(d.side, "YES"); assert.equal(d.fair, 41, "(75% x 0.5 arrive + forecast 45%) / 2");
assert.equal(decide(cfg.H_radar_incoming, { ...m, yesAsk: 30 }, f, { total: 0 }, true, obsFor("KXXX", { radar: { ...rd, steady: false }, rain: { rainNow: false } })), null, "nearest shower jumped around");
assert.equal(decide(cfg.H_radar_incoming, { ...m, yesAsk: 30 }, f, { total: 0 }, true, obsFor("KXXX", { radar: { ...rd, speedKmh: 127 }, rain: { rainNow: false } })), null, "127 km/h is a cell jump, not rain moving in");
assert.equal(decide(cfg.H_radar_incoming, { ...m, yesAsk: 30 }, f, { total: 0 }, true, obsFor("KXXX", { radar: { ...rd, etaMin: 90 }, rain: { rainNow: false } })), null, "too far out");
assert.equal(decide(cfg.H_radar_incoming, { ...m, yesAsk: 30 }, f, { total: 0 }, true, obsFor("KXXX", { radar: { ...rd, ageMin: 30 }, rain: { rainNow: false } })), null, "old radar image");

// 6. radar dry: 3 h left, nothing anywhere, NO at 90c -> fair about 99c
const clear = { dbzAt: null, nearestKm: null, etaMin: null, max100: null, ageMin: 4 };
const fd = { ...f, v2: 8, nws: 15 };
d = decide(cfg.F_radar_dry, { ...m, noAsk: 90 }, fd, { total: 0 }, true, obsFor("KXXX", { radar: clear, rain: { rainNow: false, lastPrecipT: null } })); console.log(d);
assert.equal(d.side, "NO"); assert.ok(d.fair >= 98);
assert.equal(decide(cfg.F_radar_dry, { ...m, noAsk: 90 }, fd, { total: 0 }, true, obsFor("KXXX", { radar: { ...clear, nearestKm: 60 }, rain: { rainNow: false } })), null, "rain within 100 km");
assert.equal(decide(cfg.F_radar_dry, { ...m, noAsk: 90 }, fd, { total: 0, trace: true }, true, obsFor("KXXX", { radar: clear, rain: { rainNow: false } })), null, "a trace already");
assert.equal(decide(cfg.F_radar_dry, { ...m, noAsk: 90 }, { ...fd, v2: 30 }, { total: 0 }, true, obsFor("KXXX", { radar: clear, rain: { rainNow: false } })), null, "our model not low enough");

// 7. evening all-agree book: 20 h left, v2 70 / NWS 75 / NBM 72 vs YES 55c -> fair 70, edge 15 -> YES; NBM missing -> no bet; 10 h left -> no bet
const fe = { v2: 70, nws: 75, nbm: 72, ens: 70, hoursLeft: 20, boundaryPop: 10 };
d = decide(cfg.G_agree_eve, { ...m, yesAsk: 55, noAsk: 47 }, fe, null, false, {}); assert.equal(d.side, "YES"); assert.equal(d.fair, 70);
assert.equal(decide(cfg.G_agree_eve, { ...m, yesAsk: 55, noAsk: 47 }, { ...fe, nbm: null }, null, false, {}), null);
assert.equal(decide(cfg.G_agree_eve, { ...m, yesAsk: 55, noAsk: 47 }, { ...fe, nbm: 50 }, null, false, {}), null, "NBM disagrees: fair 50 < 55");
assert.equal(decide(cfg.G_agree_eve, { ...m, yesAsk: 55, noAsk: 47 }, { ...fe, hoursLeft: 10 }, null, true, {}), null, "too close to the end of the day");
// 8. fade the hype: YES 50c, nothing measured, our model 30% -> NO at 52c; not when rain is measured or our model agrees
d = decide(cfg.I_fade_yes, { yesBid: 49, yesAsk: 51, noAsk: 52, noBid: 50 }, { v2: 30, nws: 40, nbm: 35, hoursLeft: 8 }, { total: 0 }, true, {});
assert.equal(d.side, "NO"); assert.equal(d.priceC, 52);
assert.equal(decide(cfg.I_fade_yes, { yesBid: 49, yesAsk: 51, noAsk: 52 }, { v2: 30, hoursLeft: 8 }, { total: 0.01 }, true, {}), null);
assert.equal(decide(cfg.I_fade_yes, { yesBid: 49, yesAsk: 51, noAsk: 52 }, { v2: 48, hoursLeft: 8 }, { total: 0 }, true, {}), null);
assert.equal(decide(cfg.I_fade_yes, { yesBid: 85, yesAsk: 87, noAsk: 15 }, { v2: 30, hoursLeft: 8 }, { total: 0 }, true, {}), null, "outside the band");
// 9. trading like the bots
const T0 = Date.now(), band = { dbzAt: null, nearestKm: 20, etaMin: 25, speedKmh: 48, max100: 38, ageMin: 3, steady: true };
const mk = (b, a) => ({ yesBid: b, yesAsk: a, noAsk: 100 - b, noBid: 100 - a });
d = decide(cfg.K_radar_swing, mk(48, 50), { v2: 20, hoursLeft: 4 }, { total: 0 }, true, { radar: band });
assert.equal(d.side, "YES"); assert.equal(d.priceC, 50);
assert.equal(decide(cfg.K_radar_swing, mk(78, 80), { v2: 20, hoursLeft: 4 }, { total: 0 }, true, { radar: band }), null, "already priced in (over 70c)");
assert.equal(decide(cfg.K_radar_swing, mk(48, 50), { v2: 20, hoursLeft: 4 }, { total: 0 }, true, { radar: { ...band, steady: false } }), null);
const px = [[T0 - 10 * 60e3, 50, 52], [T0 - 5 * 60e3, 55, 57], [T0, 64, 66]];
d = decide(cfg.K_momentum, mk(64, 66), { v2: 20, hoursLeft: 4 }, { total: 0 }, true, { radar: band, px });
assert.equal(d.side, "YES"); assert.equal(d.edge, 14);
assert.equal(decide(cfg.K_momentum, mk(64, 66), { v2: 20, hoursLeft: 4 }, { total: 0 }, true, { radar: { ...band, nearestKm: 90 }, px }), null, "no rain nearby: not a weather move");
assert.equal(decide(cfg.K_momentum, mk(56, 58), { v2: 20, hoursLeft: 4 }, { total: 0 }, true, { radar: band, px: [[T0 - 10 * 60e3, 50, 52], [T0, 56, 58]] }), null, "rise under 10c");
d = decide(cfg.L_fade_high, mk(87, 89), { v2: 8, nbm: 34, hoursLeft: 2 }, { total: 0 }, true, { radar: { ...band, dbzAt: 24 } });
assert.equal(d.side, "NO"); assert.equal(d.priceC, 13);
assert.equal(decide(cfg.L_fade_high, mk(87, 89), { v2: 8, nbm: 34, hoursLeft: 2 }, { total: 0 }, true, { radar: { ...band, dbzAt: 42 } }), null, "heavy rain over the airport");
assert.equal(decide(cfg.L_fade_high, mk(87, 89), { v2: 50, nbm: 34, hoursLeft: 2 }, { total: 0 }, true, { radar: band }), null, "our model agrees with the market");
// swing exits
const pos = { side: "YES", priceC: 50, contracts: 20 };
assert.match(exitCheck(cfg.K_radar_swing, pos, mk(63, 65), {}, { total: 0 }, true, { radar: band }).why, /take profit/);
assert.match(exitCheck(cfg.K_radar_swing, pos, mk(37, 39), {}, { total: 0 }, true, { radar: band }).why, /stop loss/);
assert.equal(exitCheck(cfg.K_radar_swing, pos, mk(37, 39), {}, { total: 0.02 }, true, { radar: band }), null, "0.01 in measured: hold to 100");
assert.equal(exitCheck(cfg.K_radar_swing, pos, mk(55, 57), {}, { total: 0 }, true, { radar: band }), null);
assert.match(exitCheck(cfg.K_radar_swing, pos, mk(52, 54), {}, { total: 0 }, true, { radar: { ...band, nearestKm: 90, etaMin: null } }).why, /band passed/);
assert.match(exitCheck(cfg.K_radar_swing, pos, mk(52, 54), {}, { total: 0 }, true, { radar: { ...band, nearestKm: 30, etaMin: null }, rain: { rainNow: false, minsSince: 25 } }).why, /rain ended/);
assert.match(exitCheck(cfg.K_radar_swing, { side: "YES", priceC: 14, contracts: 70 }, mk(6, 8), {}, { total: 0 }, true, { radar: band }).why, /stop loss/, "14c entry stops at 7c, not 2c");
// 10. consensus: guard and book
const wetF = { v2: 88, nws: 96, nbm: 78, ens: 100, nbmAmt: 0.36, hrrrAmt: 1.74, hoursLeft: 24 };
assert.equal(decide({ ...cfg.G_agree_eve, min_edge: 1 }, { yesBid: 96, yesAsk: 97, noAsk: 2 }, wetF, null, false, {}), null, "guard: no NO against a wet consensus");
d = decide(cfg.N_consensus, { yesBid: 82, yesAsk: 84, noAsk: 18 }, wetF, null, false, {}); assert.equal(d.side, "YES");
assert.equal(decide(cfg.N_consensus, { yesBid: 94, yesAsk: 96, noAsk: 6 }, wetF, null, false, {}), null, "already priced in");
d = decide(cfg.N_consensus, { yesBid: 11, yesAsk: 13, noAsk: 88 }, { v2: 2, nws: 5, nbm: 3, ens: 0, nbmAmt: 0, hrrrAmt: 0, hoursLeft: 24 }, null, false, {}); assert.equal(d.side, "NO");
assert.equal(rainState({ synRecs: { 1: { t: (now - 3 * 60e3) / 1000, metar_remark: "AO2 SLP172 SHRA DSNT SE-S 60000" } } }, start, now).rainNow, false, "distant showers in the remarks are not rain at the airport");
// 11. dry air
const cll = airOf("METAR KCLL 112353Z 15012KT 10SM BKN110 18/03 A3003 RMK AO2 SLP166 T01780028 10211 20178 56015");
assert.deepEqual([cll.tempC, cll.dewC, cll.dewDep, cll.cloudBaseFt, cll.ceilingFt], [17.8, 2.8, 15, 11000, 11000]); assert.equal(isDryAir(cll), true);
const humid = airOf("METAR KPHL 111054Z 35008KT 8SM -RA SCT011 OVC028 07/05 A2963 RMK AO2 P0000 T00670050");
assert.equal(humid.dewDep, 1.7); assert.equal(isDryAir(humid), false);
assert.equal(airOf("METAR KAUS 112053Z 17014G22KT 10SM BKN110 19/M02 A3005 RMK AO2").dewDep, 21, "M02 = minus 2");
d = decide(cfg.O_fade_dry, { yesBid: 37, yesAsk: 38, noAsk: 63 }, { v2: 16, nws: 39, nbm: 7, ens: 62, hoursLeft: 6 }, { total: 0 }, true, { air: cll, dryAir: true, radar: { dbzAt: 22, ageMin: 3 } });
assert.equal(d.side, "NO"); assert.equal(d.priceC, 63);
assert.equal(decide(cfg.O_fade_dry, { yesBid: 37, yesAsk: 38, noAsk: 63 }, { v2: 16, hoursLeft: 6 }, { total: 0 }, true, { air: humid, dryAir: false }), null, "humid air: no");
assert.equal(decide(cfg.O_fade_dry, { yesBid: 37, yesAsk: 38, noAsk: 63 }, { v2: 16, hoursLeft: 6 }, { total: 0 }, true, { air: cll, dryAir: true, radar: { dbzAt: null, nearestKm: 120, ageMin: 3 } }), null, "no rain around: plain fade book's job");
assert.equal(precipWords("Light Rain").intensity, "light"); assert.equal(precipWords("Thunderstorm").kind, "storm"); assert.equal(precipWords("Rain in vicinity"), null); assert.equal(precipWords("Cloudy"), null);
assert.equal(rainState({ synRecs: { 1: { t: (now - 3 * 60e3) / 1000, weather_summary: "Light Rain" } } }, start, now).rainNow, true, "Synoptic plain-words weather counts");
console.log("RULE CHECKS PASSED");

// "Possible NO" alert trigger (Dec 12, Milwaukee-like case)
{
  const { maybeNo } = await import("../src/strategy.js");
  const rd = (x = {}) => ({ ageMin: 4, dbzAt: null, nearestKm: 67, etaMin: null, ...x });
  const m = { yesBid: 82, yesAsk: 83, noAsk: 18 }, f = { v2: 65, nbm: 51, nws: 91, hoursLeft: 6.8 };
  assert.equal(maybeNo(m, f, { radar: rd() })?.why, "forecast", "Milwaukee 5 PM: market 82 vs model 65, rain 67 km away -> alert");
  assert.equal(maybeNo(m, f, { radar: rd({ dbzAt: 30, nearestKm: 0 }) }), null, "rain over the airport -> no alert");
  assert.equal(maybeNo(m, f, { radar: rd({ nearestKm: 15 }) }), null, "rain 15 km away -> no alert");
  assert.equal(maybeNo(m, f, { radar: rd({ etaMin: 90 }) }), null, "rain moving in before midnight -> no alert");
  assert.equal(maybeNo(m, f, { radar: rd(), rain: { rainNow: true } }), null, "rain falling now -> no alert");
  assert.equal(maybeNo(m, { ...f, v2: 75 }, { radar: rd() }), null, "model within 15 points of the market -> no alert");
  assert.equal(maybeNo(m, f, { radar: rd({ ageMin: 40 }) }), null, "stale radar -> no alert");
  assert.equal(maybeNo(m, f, { radar: null }), null, "no radar -> no alert");
  assert.equal(maybeNo({ yesBid: 55, yesAsk: 57, noAsk: 45 }, { v2: 50, nbm: 50, hoursLeft: 2.5 }, { radar: rd({ nearestKm: 80 }) })?.why, "late", "late evening, no rain within 50 km -> alert");
  assert.equal(maybeNo({ yesBid: 55, yesAsk: 57, noAsk: 45 }, { v2: 50, nbm: 50, hoursLeft: 2.5 }, { radar: rd({ nearestKm: 35 }) }), null, "late but rain 35 km away -> no alert");
  console.log("POSSIBLE-NO CHECKS PASSED");
}

// Dec 13: P_fade_nbm books (NBM-amount guard + take-profit exit)
{
  const { decide, exitCheck } = await import("../src/strategy.js");
  const book = { type: "fade", min_mid: 25, max_mid: 75, min_gap: 5, min_ask: 20, max_ask: 75, max_nbm_amt: 0.01, exit: { kind: "take_profit", take_profit_c: 12 } };
  const m = { yesBid: 60, yesAsk: 62, noAsk: 40, noBid: 38 }, f = { v2: 30, nws: 45, nbm: 22, nbmAmt: 0, hrrrAmt: 0.02, ens: 50, hoursLeft: 8 };
  assert.equal(decide(book, m, f, null, true)?.side, "NO", "NBM dry -> fade");
  assert.equal(decide(book, m, { ...f, nbmAmt: 0.04 }, null, true), null, "NBM 0.04 in -> no fade");
  assert.equal(decide(book, m, { ...f, nbmAmt: null }, null, true), null, "NBM amount missing -> no fade");
  const t = { side: "NO", priceC: 40 };
  assert.equal(exitCheck(book, t, { ...m, noBid: 51 }, f, null, true), null, "NO bid 51 vs 40 -> hold");
  assert.match(exitCheck(book, t, { ...m, noBid: 52 }, f, null, true)?.why || "", /take profit/, "NO bid 52 vs 40 -> sell");
  console.log("P_FADE_NBM CHECKS PASSED");
}

// Dec 13 Oklahoma City: 5-minute feeds 0.01 in at 6:37 PM, airport reports after it all P0000 (trace) -> disputed
{
  const { hourlyDisputes } = await import("../src/sources.js");
  const T = s => Date.parse(s) / 1000, start = Date.parse("2026-12-13T06:00:00Z");
  const reps = [
    { obsTime: T("2026-12-13T23:52:00Z"), rawOb: "METAR KOKC 132352Z 03012KT 10SM -RA OVC046 05/M04 A2998 RMK AO2 P0000 60000" },
    { obsTime: T("2026-12-14T00:40:00Z"), rawOb: "SPECI KOKC 140040Z 04018KT 10SM -RA -SN OVC035 02/00 A2999 RMK AO2 P0000" },
    { obsTime: T("2026-12-14T00:52:00Z"), rawOb: "METAR KOKC 140052Z 03016KT 10SM -RA -SN OVC035 02/00 A3000 RMK AO2 P0000" },
  ];
  const fast = Date.parse("2026-12-14T00:37:00Z");
  assert.equal(hourlyDisputes(reps, fast, start), true, "trace reports after the 5-min 0.01 -> disputed");
  assert.equal(hourlyDisputes(reps.slice(0, 1), fast, start), false, "no airport report yet after the 5-min reading -> not disputed");
  assert.equal(hourlyDisputes([...reps, { obsTime: T("2026-12-14T01:52:00Z"), rawOb: "METAR KOKC 140152Z RMK AO2 P0001" }], fast, start), false, "an airport report shows 0.01 -> not disputed");
  console.log("DISPUTED-0.01 CHECKS PASSED");
}

// Dec 16: max_nws guard on fades
{
  const { decide } = await import("../src/strategy.js");
  const fd = { type: "fade", min_mid: 25, max_mid: 75, min_gap: 5, min_ask: 20, max_ask: 75, max_nws: 50 };
  const m = { yesBid: 60, yesAsk: 62, noAsk: 40 }, f = { v2: 25, nws: 45, nbm: 20, nbmAmt: 0, ens: 40, hoursLeft: 10 };
  assert.equal(decide(fd, m, f, { total: 0 }, true, {})?.side, "NO", "NWS 45 -> fade ok");
  assert.equal(decide(fd, m, { ...f, nws: 70 }, { total: 0 }, true, {}), null, "NWS 70 -> no fade");
  console.log("MAX_NWS CHECKS PASSED");
}

// Dec 18: N_consensus_loose (no ensemble, looser thresholds)
{
  const { decide, consensus } = await import("../src/strategy.js");
  const lo = { type: "consensus", max_yes_ask: 85, max_no_ask: 90, ignore_ens: true, wet_v2: 75, wet_nws: 80, wet_nbm: 65, wet_amt: 0.05, dry_v2: 8, dry_nws: 15, dry_nbm: 15 };
  const f = { v2: 78, nws: 82, nbm: 67, ens: 40, nbmAmt: 0.06, hrrrAmt: 0.02 };
  assert.equal(consensus(f), null, "strict rule: ensemble 40 blocks");
  assert.equal(consensus(f, lo), "wet", "loose rule ignores the ensemble");
  assert.equal(consensus({ ...f, ens: null }, lo), "wet", "loose rule works without an ensemble value");
  assert.equal(decide(lo, { yesBid: 78, yesAsk: 80, noAsk: 22 }, f, { total: 0 }, false, {})?.side, "YES", "YES at 80c");
  assert.equal(consensus({ v2: 6, nws: 12, nbm: 14, ens: 60, nbmAmt: 0, hrrrAmt: 0 }, lo), "dry", "dry with high ensemble ignored");
  console.log("CONSENSUS LOOSE CHECKS PASSED");
}

// Dec 18: afternoon vs final official report comparison
{
  const { cliCompareLines } = await import("../src/research.js");
  const st = { cliCompare: { "Pittsburgh|2026-12-18": { prelim: "T", prelimAsOf: "400 PM", final: "0.02" }, "Austin|2026-12-18": { prelim: "0.00", final: "0.00" }, "Miami|2026-12-18": { prelim: "0.10", final: "M" } } };
  const L = cliCompareLines(st).join("\n");
  assert.match(L, /both reports: 3/); assert.match(L, /Same amount: 1/); assert.match(L, /Final higher .*: 1/); assert.match(L, /Crossed the 0.01 in line: 1/); assert.match(L, /Pittsburgh\|2026-12-18 afternoon T \(as of 400 PM\) → final 0.02/);
  console.log("CLI COMPARE CHECKS PASSED");
}

// Dec 19: T_afternoon_trace
{
  const { decide } = await import("../src/strategy.js");
  const bk = { type: "afterTrace", min_km: 30, max_nc: 30, max_nws: 50, min_ask: 20, max_ask: 95 };
  const m = { yesBid: 68, yesAsk: 71, noAsk: 32 }, f = { v2: 2, nws: 25, nbm: 3, nbmAmt: 0, hrrrAmt: 0, hoursLeft: 6 };
  const quiet = { prelim: { raw: "T", asOf: "0400 PM" }, rain: { rainNow: false }, radar: { dbzAt: null, nearestKm: 60 }, nc: { pct: 0 } };
  assert.equal(decide(bk, m, f, { total: 0.01 }, true, quiet)?.side, "NO", "report T, quiet -> NO (a stray 0.01 on our feeds is allowed)");
  assert.equal(decide(bk, m, f, { total: 0 }, true, { ...quiet, prelim: { raw: "0.03" } }), null, "report 0.03 -> no");
  assert.equal(decide(bk, m, f, { total: 0 }, true, { ...quiet, prelim: { raw: "0.00", asOf: "0700 AM" } }), null, "morning report -> no");
  assert.equal(decide(bk, m, f, { total: 0 }, true, { ...quiet, rain: { rainNow: true } }), null, "snow falling now -> no");
  assert.equal(decide(bk, m, f, { total: 0 }, true, { ...quiet, nc: { pct: 78 } }), null, "nowcast 78% -> no");
  assert.equal(decide(bk, m, f, { total: 0 }, true, { ...quiet, radar: { dbzAt: null, nearestKm: 15 } }), null, "rain 15 km -> no");
  assert.equal(decide(bk, m, { ...f, hrrrAmt: 0.03 }, { total: 0 }, true, quiet), null, "HRRR 0.03 in later -> no");
  assert.equal(decide(bk, m, f, { total: 0 }, false, quiet), null, "only today's market");
  console.log("AFTERNOON TRACE CHECKS PASSED");
}

// Dec 20: N_value (24 h+, cap 85 both sides)
{
  const { decide } = await import("../src/strategy.js");
  const v = { type: "consensus", ignore_ens: true, wet_v2: 75, wet_nws: 80, wet_nbm: 65, wet_amt: 0.05, dry_v2: 8, dry_nws: 15, dry_nbm: 15, max_yes_ask: 85, max_no_ask: 85, min_hours_to_end: 24 };
  const f = { v2: 80, nws: 88, nbm: 75, ens: null, nbmAmt: 0.11, hrrrAmt: 0.02, hoursToEnd: 31 };
  assert.equal(decide(v, { yesBid: 78, yesAsk: 80, noAsk: 22 }, f, null, false, {})?.side, "YES", "31 h ahead, 80c -> buy");
  assert.equal(decide(v, { yesBid: 85, yesAsk: 87, noAsk: 15 }, f, null, false, {}), null, "87c -> skip");
  assert.equal(decide(v, { yesBid: 78, yesAsk: 80, noAsk: 22 }, { ...f, hoursToEnd: 16 }, null, true, {}), null, "16 h before close -> skip");
  const fd = { v2: 2, nws: 5, nbm: 4, ens: null, nbmAmt: 0, hrrrAmt: 0, hoursToEnd: 30 };
  assert.equal(decide(v, { yesBid: 12, yesAsk: 14, noAsk: 88 }, fd, null, false, {}), null, "dry NO at 88c -> skip (cap 85)");
  assert.equal(decide(v, { yesBid: 16, yesAsk: 18, noAsk: 84 }, fd, null, false, {})?.side, "NO", "dry NO at 84c -> buy");
  console.log("N_VALUE CHECKS PASSED");
}
