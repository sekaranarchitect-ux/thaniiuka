// Rain paper bot: one run = read prices and forecasts, place paper trades, settle finished days, save, notify.
// Paper trading only. This program never places a real order and needs no Kalshi login.
import fs from "node:fs";
import path from "node:path";
import { CITIES, cityByName } from "./cities.js";
import { dateKeyOf, addDays, dayWindow, fmtCT, localParts, pool } from "./util.js";
import { hourlyDisputes, kalshiMarkets, nwsGrids, openMeteo, metars, measuredSince, getCLIs, orderBook, hfLoad, hfMeasured } from "./sources.js";
import { assess } from "./model.js";
import { decide, feeFor, contractsFor, wins, pnlOf, exitCheck, fillBuy, fillSell, blindNo } from "./strategy.js";
import { loadState, saveAll, bookStats } from "./ledger.js";
import { researchSlot, recordCalls, researchTrades, fetchOutcomes, recordLate } from "./research.js";
import { synopticLoad, synMeasured, synMode } from "./synoptic.js";
import { pickMessages } from "./picks.js";
import { snowWatch } from "./snowwatch.js";
import { resultsLoad, applyResults } from "./kalshi_results.js";
import { nbsLoad, nbsWindow } from "./nbs.js";
import { refsLoad } from "./refs.js";
import { tafLoad, tafWindow, wetHours, windKt } from "./taf.js";
import { lampLoad, lampChance, hrrrRuns } from "./lamp.js";
import { sumWindow } from "./model.js";
import { omSeries } from "./sources.js";
import { notify, notifyLog } from "./notify.js";
import { rainState, airOf, isDryAir } from "./wx.js";
import { consensus, maybeNo } from "./strategy.js";
import fsLive from "node:fs";
import pathLive from "node:path";
import { DATA as DATA_DIR } from "./ledger.js";
import { radarLoad } from "./radar.js";
import { mrmsLoad, accumSince } from "./mrms.js";
import { ensureOnsetTable, onsetChance, dryChance } from "./onset.js";
import { nowcastIngest, nowcastFor } from "./nowcast.js";
import { nearbyLoad, upwind } from "./nearby.js";
import { nowcastAlert, dailyRundown, writeDashboard, ensureWeb } from "./nowcast_msgs.js";

// Dec 23 check: 48 Orlando (KMCO) reports, none with a rain amount, and no 5-minute feed
const BLIND_GAUGE = new Set(["KMCO"]);
// Nowcast columns for the logs and live.json
const ncCols = obs => ({ ncEta: obs.nc ? obs.nc.etaMin : null, ncPct: obs.nc ? obs.nc.pct : null, ncAmt: obs.nc ? obs.nc.amtIn : null,
  ncSpeed: obs.nc && obs.nc.motion ? obs.nc.motion.speedKmh : null, ncFrom: obs.nc && obs.nc.motion ? obs.nc.motion.fromDeg : null, upRain: obs.near ? obs.near.upRain : null });

export async function run({ now = new Date(), configPath = path.resolve("config.json") } = {}) {
  const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const state = loadState();
  state.runs = (state.runs || 0) + 1;
  const status = {};
  const log = (...a) => console.log(...a);

  /* 1. prices and data */
  const [markets, grids] = await Promise.all([kalshiMarkets(status).catch(e => { status.kalshi = "failed: " + e.message; return {}; }), nwsGrids(state.cache, status)]);
  const [om, metsNow, lamp, taf, nbs] = await Promise.all([openMeteo(state.cache, status), metars(status),
    lampLoad(CITIES.map(c => c.station), status).catch(e => { status.lamp = "failed: " + e.message; return null; }),
    tafLoad(CITIES.map(c => c.station), status).catch(e => { status.taf = "failed: " + e.message; return null; }),
    nbsLoad(CITIES.map(c => c.station), status).catch(e => { status.nbs = "failed: " + e.message; return null; })]);
  const hruns = process.env.OM_NO_CACHE ? [] : hrrrRuns();
  // The airport-report feed only returns the most recent hours, so earlier rain drops out of it during the day.
  // Keep every report seen in the last 48 h (by station and time) and add up from that memory instead.
  state.metarSeen ||= {};
  const keepAfter = now.getTime() / 1000 - 48 * 3600;
  for (const [st, list] of Object.entries(metsNow)) {
    const mem = state.metarSeen[st] ||= {};
    for (const r of list) if (r.obsTime && r.rawOb) mem[r.obsTime] = { obsTime: r.obsTime, rawOb: r.rawOb, metarType: r.metarType };
  }
  for (const st of Object.keys(state.metarSeen)) for (const t of Object.keys(state.metarSeen[st])) if (+t < keepAfter) delete state.metarSeen[st][t];
  const mets = Object.fromEntries(Object.entries(state.metarSeen).map(([st, m]) => [st, Object.values(m)]));
  const hf = hfLoad(CITIES.map(c => c.station), status);                 // MADIS 5-minute readings (server only)
  const syn = await synopticLoad(CITIES.map(c => c.station), status).catch(e => { status.synoptic = "failed: " + e.message; return null; });   // Synoptic 1-minute (trial)
  // radar near every airport (positions from the NWS lookup kept in state.cache.grid)
  const radar = await radarLoad(Object.fromEntries(CITIES.map(c => [c.station, state.cache.grid[c.station]])), status).catch(e => { status.radar = "failed: " + e.message; return null; });
  const points = Object.fromEntries(CITIES.map(c => [c.station, state.cache.grid[c.station]]));
  const refs = await refsLoad(points, status, { now: now.getTime() }).catch(e => { status.refs = "failed: " + e.message; return null; });   // recorded only
  // MRMS every 2 minutes; each new grid also feeds the radar nowcast (storm motion and arrival time at every airport)
  const mrms = await mrmsLoad(points, status, Date.now(), process.env.NOWCAST_DISABLE ? null : (g, valid) => nowcastIngest(g, points, valid, status)).catch(e => { status.mrms = "failed: " + e.message; return null; });
  const nearby = await nearbyLoad(points, status).catch(e => { status.nearby = "failed: " + e.message; return null; });   // every airport's latest report
  const marketCities = [...new Set(Object.values(markets).map(m => m.city))].map(cityByName).filter(Boolean);
  if (marketCities.length) ensureOnsetTable(marketCities, status);
  state.race ||= {};
  // delay log: how many minutes after the reading each feed delivers it (median over stations, each run)
  state.delays ||= [];
  state.delays.push({ t: now.toISOString(), madis5: status.hf_delay_min ?? null, synoptic: status.syn_delay_min ?? null, synMode: null });
  state.delays = state.delays.filter(d => now - new Date(d.t) < 7 * 86400e3);
  log("sources", JSON.stringify(status));

  // Dec 19: today's afternoon official report ("valid today as of 4 PM") for the T_afternoon_trace book. Asked per station
  // from 4:15 PM local, at most every 30 min, until found. 38 of 38 afternoon reports matched the final on the 0.01 line (Dec 18).
  state.prelimCli ||= {}; state.prelimTry ||= {};
  const wantPre = [];
  // Dec 21: a morning report (as of 7-8 AM) is not the afternoon one: keep asking until a report valid 4 PM or later is found
  const isAfternoon = x => { const q = x && /^(\d{1,2})\d{2}\s*(AM|PM)/i.exec(String(x.asOf || "")); return !!q && /PM/i.test(q[2]) && (+q[1] % 12) >= 4; };
  for (const m of Object.values(markets)) {
    const c = cityByName(m.city); if (!c || m.date !== dateKeyOf(now, c.tz)) continue;
    const lp = localParts(now, c.tz), k = m.city + "|" + m.date;
    if (lp.h < 16 || (lp.h === 16 && lp.min < 15) || isAfternoon(state.prelimCli[k]) || now - (state.prelimTry[c.station] || 0) < 30 * 60e3) continue;
    if (!wantPre.some(x => x.c.station === c.station)) wantPre.push({ c, m, k });
  }
  if (wantPre.length && !process.env.CLI_PRELIM_DISABLE) await pool(wantPre, 4, async ({ c, m, k }) => {
    state.prelimTry[c.station] = now.getTime();
    try { const r = await getCLIs(c.station, [m.date], { prelimOnly: true }); const x = r[m.date];
      if (x && x.prelim && dateKeyOf(new Date(x.prelim.issued), c.tz) === m.date) state.prelimCli[k] = x.prelim; } catch (e) {}
  });
  for (const k of Object.keys(state.prelimCli)) if (now - new Date(state.prelimCli[k].issued) > 3 * 86400e3) delete state.prelimCli[k];
  status.prelim_cli = Object.keys(state.prelimCli).length;

  /* 2. assess every open market for today / tomorrow (each city's own calendar) */
  const snap = [], seen = [];
  for (const key of Object.keys(markets)) {
    const m = markets[key], c = cityByName(m.city); if (!c) continue;
    const today = dateKeyOf(now, c.tz), isToday = m.date === today;
    if (!isToday && m.date !== addDays(today, 1)) continue;
    const [s, e] = dayWindow(m.date, c.tz), a = Math.max(now.getTime(), s);
    if (e <= a) continue;
    const f = assess({ city: c.city, a, b: e, isToday, grid: grids[c.station], om, st: c.station });
    f.now = now.getTime();
    // Dec 21: recorded only (no book reads these): LAMP chance, and how many of the last hourly HRRR downloads give 0.01 in+
    f.taf = taf ? tafWindow(taf[c.station], a, e) : null;
    f.nbs = nbs ? nbsWindow(nbs[c.station], a, e) : null;
    f.refs = refs ? nbsWindow(refs[c.station], a, e) : null;   // Dec 24, recorded only: same way of adding up the 6-hour periods
    f.lamp = lamp ? lampChance(lamp[c.station], a, e) : null;
    { const v = hruns.map(r => r.data[c.station] ? sumWindow(omSeries(r.data[c.station], "precipitation"), a, e) : null).filter(x => x != null);
      f.hrrrN = v.length; f.hrrrWet = v.length ? Math.round(100 * v.filter(x => x >= 0.254).length / v.length) : null; }
    f.hoursToEnd = (e - now.getTime()) / 3600e3;           // hours until this market day ends (hoursLeft = hours left inside the day: 24 before it starts)
    const meas = isToday ? measuredSince(mets[c.station], s, now.getTime()) : null;
    const hourlyOnly = meas ? meas.total : null; if (meas) meas.hourly = hourlyOnly;
    if (meas && hf) {                                                      // the 5-minute readings usually see rain sooner than the hourly reports
      const h = hfMeasured(hf[c.station], s, now.getTime());
      if (h) {
        meas.hf = h.total; meas.hfRainT = h.lastRainT;
        if (h.total > meas.total) { meas.total = h.total; meas.src = "5-min"; }
        if (h.lastRainT && (!meas.lastRainT || h.lastRainT > meas.lastRainT)) meas.lastRainT = h.lastRainT;
        if (h.trace && meas.total < 0.005) meas.trace = true;
      }
    }
    let synTotal = null;
    if (meas && syn) {
      const y = synMeasured(syn[c.station], s, now.getTime());
      if (y) { synTotal = y.total; meas.syn = y.total; meas.synFirst01T = y.first01T; if (y.total > meas.total) { meas.total = y.total; meas.src = "1-min"; } }
    }
    // A lone 0.01 in from the 5-minute feeds that later airport reports call a trace is not counted (Dec 13 Oklahoma City settled-market lesson)
    if (meas && meas.hourly < 0.005 && meas.total >= 0.005 && meas.total < 0.015) {
      const fastT = Math.min(...[meas.synFirst01T, meas.hfRainT].filter(Boolean));
      if (isFinite(fastT) && hourlyDisputes(mets[c.station], fastT, s)) { meas.disputed = meas.total; meas.total = 0; meas.trace = true; meas.src = "hourly (5-min 0.01 disputed)"; }
    }
    // Rain-start signal (present weather from every report) and radar over the airport
    const obs = { radar: radar ? radar[c.station] || null : null, station: c.station,
      onsetFn: (h, kind, intensity) => onsetChance(c.station, h, kind, intensity), dryFn: h => dryChance(c.station, h) };
    if (isToday) obs.prelim = state.prelimCli[m.city + "|" + m.date] || null;
    if (isToday) obs.rain = rainState({ metarList: mets[c.station], hfRecs: hf ? hf[c.station] : null, synRecs: syn ? syn[c.station] : null }, s, now.getTime());
    if (obs.rain && obs.rain.rainNow) obs.onset = onsetChance(c.station, f.hoursLeft, obs.rain.kind, obs.rain.intensity);
    if (isToday) obs.dry = dryChance(c.station, f.hoursLeft);
    if (isToday) {                                         // radar nowcast and airports around this one (upwind = where the rain comes from)
      try {
        obs.nc = nowcastFor(c.station, now.getTime(), f.hoursLeft * 60);
        obs.near = upwind(nearby ? nearby[c.station] : null, obs.nc && obs.nc.motion ? obs.nc.motion.fromDeg : null);
      } catch (e) { obs.nc = null; obs.near = null; status.nowcast_read = "failed: " + e.message; }
    }
    if (isToday && mrms && mrms[c.station] && mrms[c.station].ageMin <= 15) {   // MRMS rain rate at the ground, and its estimate since midnight
      const q = mrms[c.station]; obs.mrms = { rateInHr: q.rateInHr, max10InHr: q.max10InHr, ageMin: q.ageMin, estIn: accumSince(q.hist, s, now.getTime()) };
    }
    {                                                      // dry air and cloud height from the newest airport report (last 2 h)
      const lastMet = (mets[c.station] || []).filter(r => now.getTime() / 1000 - r.obsTime <= 7200).sort((a, b) => b.obsTime - a.obsTime)[0];
      obs.wind = lastMet ? windKt(lastMet.rawOb) : null; if (isToday) obs.wet = wetHours(mets[c.station], s, now.getTime());
      obs.air = lastMet ? airOf(lastMet.rawOb) : null; obs.dryAir = isDryAir(obs.air);
    }
    if (isToday && m.yesBid != null && m.yesAsk != null) {                   // 40 minutes of prices, for the momentum book
      const pk = c.city + "|" + m.date, h = (state.px ||= {})[pk] ||= [];
      h.push([now.getTime(), m.yesBid, m.yesAsk]); state.px[pk] = h.filter(x => now - x[0] <= 40 * 60e3); obs.px = state.px[pk];
    }
    // Speed race: when did each source first show 0.01 in, and when did Kalshi's YES bid reach 90¢?
    if (isToday) {
      const k = c.city + "|" + m.date, r = state.race[k] ||= { city: c.city, date: m.date };
      const at = now.toISOString();
      if (!r.hourly && hourlyOnly >= 0.01) r.hourly = at;
      if (!r.min5 && meas && meas.hf >= 0.01) r.min5 = at;
      const sk = synMode === "1M" ? "min1" : "syn5";
      state.delays[state.delays.length - 1].synMode = synMode;
      if (!r[sk] && synTotal >= 0.01) r[sk] = at;
      if (!r.mkt90 && m.yesBid >= 90) r.mkt90 = at;
      if (!r.wx && obs.rain && obs.rain.rainNow) r.wx = at;                          // first report of precipitation falling
      if (!r.radar && obs.radar && obs.radar.dbzAt >= 30) r.radar = at;              // first radar echo of 30+ dBZ over the airport
      if (!r.firstSeen) r.firstSeen = at;

      // Phone alerts (the only messages now): rain started at the airport, then 0.01 in measured. Once each per city per market day.
      // Dec 12: optional watch list. config "alert_cities": {"date": "YYYY-MM-DD", "cities": [...]}: while that date is today or ahead
      // (Central time), rain alerts go only to those cities for that market day. After the date passes, all cities alert again.
      const wl = cfg.alert_cities, wlOn = wl && wl.date && dateKeyOf(now, "America/Chicago") <= wl.date;
      const topicNow = wlOn && !((wl.cities || []).includes(c.city) && m.date === wl.date) ? null : process.env.NTFY_TOPIC, al = state.alerts ||= {};
      const started = obs.rain && obs.rain.rainNow, hitAny = meas && meas.total >= 0.01;
      // Dec 13 (Oklahoma City): a lone 0.01 in on the 5-minute feeds, with no airport report showing it, is only "unconfirmed" until an airport
      // report shows 0.01+ or the 5-minute feeds reach 0.02 in. The city stays on alert until then.
      const unconf = hitAny && !(hourlyOnly >= 0.01) && meas.total < 0.015, hit = hitAny && !unconf;
      const onRadar = obs.radar && obs.radar.ageMin <= 15 && obs.radar.dbzAt >= 30;
      // Rain-observed and radar alerts re-arm after a "rain ended" alert (Dec 11 Austin: rain at 3 PM ended, came back at 6 PM, no alert),
      // several rounds per city-day (see maxRounds). "0.01 in measured" is once per day.
      const rounds = al[k + "|rounds"] || 0, again = rounds > 0;
      // Dec 15 (Louisville): snow on and off used up 3 rounds before 8 AM. Watch-list cities have no limit; others config alert_rounds_max (6).
      const maxRounds = wlOn ? 99 : (cfg.alert_rounds_max ?? 6);
      // Dec 12: once 0.01 in is measured the city-day is settled for us: no more rain/radar/ended alerts for it, only cities still waiting.
      const done = !!al[k + "|0.01"], quietNow = hit || done;
      const newStart = !quietNow && started && !al[k + "|start"] && rounds < maxRounds, newHit = hit && !done, newRadar = !quietNow && onRadar && !al[k + "|radar"] && rounds < maxRounds;
      // Dec 13: only mark an alert as sent when it can actually be sent (a city off the watch list used up its flags without a message)
      if (topicNow) {
        if (newStart) { al[k + "|start"] = at; delete al[k + "|ended"]; }
        if (newHit) al[k + "|0.01"] = at;
        if (newRadar) { al[k + "|radar"] = at; delete al[k + "|ended"]; }
      }
      const synTxt = synTotal != null ? `Synoptic gauge (${synMode === "1M" ? "1-minute" : "5-minute"}): ${synTotal.toFixed(2)} in so far today.` : "Synoptic gauge: no reading for this airport.";
      // separate messages, in order: rain observed -> radar -> 0.01 in measured (several can go out in the same minute)
      if (topicNow && state.alertsArmed && (newStart || newHit || newRadar) && !process.env.ALERTS_DISABLE) {
        const rn = obs.rain || {}, rd = obs.radar;
        const tLoc = t => t ? new Intl.DateTimeFormat("en-US", { timeZone: c.tz, hour: "numeric", minute: "2-digit" }).format(new Date(t)) : "?";
        const price = m.yesAsk != null ? `Kalshi YES ${m.yesAsk}¢ to buy (bid ${m.yesBid ?? "?"}¢), NO ${m.noAsk ?? "?"}¢ to buy.` : "Kalshi price not available.";
        const radarTxt = rd ? (rd.dbzAt != null ? `Radar: ${rd.dbzAt} dBZ over the airport${rd.dbzAt >= 35 ? " (moderate or heavier)" : " (light)"}.` : rd.nearestKm != null ? `Radar: nearest rain ${rd.nearestKm} km away.` : "Radar: no rain nearby.") : "";
        const srcs = [hourlyOnly >= 0.01 ? "hourly report" : null, meas && meas.hf >= 0.01 ? "MADIS 5-min" : null, synTotal >= 0.01 ? `Synoptic ${synMode === "1M" ? "1-min" : "5-min"}` : null].filter(Boolean);
        const left = `${f.hoursLeft.toFixed(1)} h left in the market day (ends 11:59 PM local).`;
        const models = `Forecasts: our model ${f.v2}%, NWS ${f.nws ?? "?"}%, NBM ${f.nbm ?? "?"}%.`;
        const hitMsg = async () => notify(topicNow, `✅ 0.01 in measured${al[k + "|0.01u"] ? " (confirmed)" : ""}: ${c.city}`,
            `${meas.total.toFixed(2)} in at ${c.station} so far today, seen by ${srcs.join(" + ") || "our feeds"}${srcs.length === 1 && !srcs[0].startsWith("hourly") ? " (only one source so far; the hourly report confirms at :51–:56)" : ""}.` +
            `${rn.firstPrecipT ? ` Rain first reported ${tLoc(rn.firstPrecipT)} local.` : ""}\n${synTxt}\n${price}\nThe official report settles it; a reading of 0.01 in or more means YES.\n${left}`, "max");
        if (newStart) {
          const fc = Math.max(f.v2 ?? 0, f.nbm ?? 0), quiet = fc < 30 && !((f.hrrrAmt ?? 0) >= 0.01);
          const noEcho = rd && rd.ageMin <= 15 && !(rd.dbzAt >= 20 || (rd.nearestKm != null && rd.nearestKm <= 5));
          const oc = (obs.onset ? `\nEstimate: ${Math.round((obs.onset.pct + fc) / 2)}% to reach 0.01 in (past seasons ${obs.onset.pct}%, forecasts ${fc}%).` : "") +
            (quiet ? "\n⚠ Forecasts expect little or no more rain (our model and NBM under 30%, HRRR 0.00 in): often ends as a trace." : "") +
            (noEcho ? "\n⚠ Radar shows no rain over the airport: may be a brief sprinkle." : "") +
            (obs.dryAir ? `\n💨 Dry air: ${obs.air.tempC}°C with dew point ${obs.air.dewC}°C${obs.air.cloudBaseFt ? `, clouds from ${obs.air.cloudBaseFt.toLocaleString()} ft` : ""}: light rain often evaporates before reaching the gauge.` : "") +
            (obs.mrms ? `\n🌧 NOAA radar rain rate at the airport: ${obs.mrms.rateInHr.toFixed(2)} in/hr (up to ${obs.mrms.max10InHr.toFixed(2)} within 10 km); radar estimate today ${obs.mrms.estIn.toFixed(2)} in.` : "");
          await notify(topicNow, `🌧 Rain observed${again ? " again" : ""} at airport: ${c.city}`,
            `${rn.intensity || ""} ${rn.kind || "precipitation"} reported at ${c.station} at ${tLoc(rn.lastPrecipT)} local (${rn.src}). Nothing measured yet${meas && meas.trace ? " (trace only)" : ""}.${oc}\n${radarTxt}\n${synTxt}\n${price}\n${models}\n${left}\nRain starting does not guarantee 0.01 in: light drizzle often ends as a trace (settles NO).`, "max");
        }
        if (state.alertsArmedRadar && newRadar) {
          const rd = obs.radar;
          await notify(topicNow, `📡 Radar: rain${again ? " again" : ""} over ${c.city} airport`,
            `${rd.dbzAt} dBZ over ${c.station} on the ${new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" }).format(new Date(Date.now() - rd.ageMin * 60e3))} CT radar image (${rd.dbzAt >= 45 ? "heavy" : rd.dbzAt >= 35 ? "moderate" : "light to moderate"}); rain covers ${rd.cover25}% of the area within 25 km.` +
            `\n${obs.rain && obs.rain.lastPrecipT ? `Airport report: ${obs.rain.intensity} ${obs.rain.kind} ${obs.rain.minsSince} min ago (${obs.rain.src}).` : "No airport report of rain yet."}` +
            `\n${synTxt}\nKalshi YES ${m.yesAsk ?? "?"}¢ to buy (bid ${m.yesBid ?? "?"}¢), NO ${m.noAsk ?? "?"}¢. Forecasts: our model ${f.v2}%, NWS ${f.nws ?? "?"}%, NBM ${f.nbm ?? "?"}%. ${f.hoursLeft.toFixed(1)} h left.` +
            (obs.dryAir ? `\n💨 Dry air: ${obs.air.tempC}°C with dew point ${obs.air.dewC}°C${obs.air.cloudBaseFt ? `, clouds from ${obs.air.cloudBaseFt.toLocaleString()} ft` : ""}: light echoes like this often evaporate before reaching the ground.` : "") +
          (obs.mrms ? `\n🌧 NOAA radar rain rate at the airport: ${obs.mrms.rateInHr.toFixed(2)} in/hr (up to ${obs.mrms.max10InHr.toFixed(2)} within 10 km); radar estimate today ${obs.mrms.estIn.toFixed(2)} in.` : "") +
          `\nRadar can show rain that evaporates before the ground or passes quickly; the gauge decides.`, "max");
        }
        if (newHit) await hitMsg();
      }
      if (topicNow && state.alertsArmed && !process.env.ALERTS_DISABLE && !done && !hit) {
        const price2 = `Kalshi YES ${m.yesAsk ?? "?"}¢ to buy (bid ${m.yesBid ?? "?"}¢), NO ${m.noAsk ?? "?"}¢.`;
        if (unconf && !al[k + "|0.01u"]) {
          al[k + "|0.01u"] = at;
          await notify(topicNow, `⚠️ 0.01 in on 5-minute data only (not confirmed): ${c.city}`,
            `The 5-minute feeds show ${meas.total.toFixed(2)} in at ${c.station}, but no airport report shows it yet (hourly ${(hourlyOnly ?? 0).toFixed(2)} in). ` +
            `The official result follows the airport reports. On Dec 13 Oklahoma City showed 0.01 in on the 5-minute data and settled as a trace.\n` +
            `You'll get ✅ if an airport report confirms it (or the 5-minute feeds reach 0.02 in), or ❌ if the next report says trace.\n${price2}\n${f.hoursLeft.toFixed(1)} h left.`, "high");
        } else if (meas && meas.disputed && al[k + "|0.01u"] && !al[k + "|0.01x"]) {
          al[k + "|0.01x"] = at;
          await notify(topicNow, `❌ Not confirmed: ${c.city} airport report says trace`,
            `The airport report after the 5-minute 0.01 in shows only a trace, so the bot no longer counts it (0.00 in, trace). ${price2}\n${f.hoursLeft.toFixed(1)} h left. Rain alerts for this city stay on.`, "high");
        }
      }
      // Rain ended without 0.01 in: after a rain-observed alert, no precipitation reported for 20+ minutes, no rain over or
      // within 15 km of the airport on a fresh radar image and none moving in, and less than 0.01 in measured. Once per city-day.
      if (topicNow && (al[k + "|start"] || al[k + "|radar"]) && !al[k + "|ended"] && !quietNow && obs.rain && !obs.rain.rainNow && (obs.rain.minsSince ?? 0) >= 20 &&
          obs.radar && obs.radar.ageMin <= 15 && obs.radar.dbzAt == null && (obs.radar.nearestKm == null || obs.radar.nearestKm >= 15) &&
          !(obs.radar.etaMin != null && obs.radar.etaMin < f.hoursLeft * 60) && !process.env.ALERTS_DISABLE) {
        al[k + "|ended"] = at; delete al[k + "|start"]; delete al[k + "|radar"]; delete al[k + "|nowcast"]; al[k + "|rounds"] = (al[k + "|rounds"] || 0) + 1;   // re-arm for new rain
        const rd = obs.radar;
        const blind = BLIND_GAUGE.has(c.station);
        await notify(topicNow, blind ? `🌦️ Rain stopped, amount unknown: ${c.city}` : `☀️ Rain ended without 0.01 in: ${c.city}`,
          (blind ? `No precipitation reported at ${c.station} for ${obs.rain.minsSince} min. This airport's reports carry no rain amounts, so we can't see how much fell: it may already be 0.01 in or more. Don't read this as a NO signal.`
            : `No precipitation reported at ${c.station} for ${obs.rain.minsSince} min, and nothing measurable: ${(meas ? meas.total : 0).toFixed(2)} in so far${meas && meas.trace ? " (trace)" : ""} by every feed. ${synTxt}`) +
          `\nRadar: no rain over the airport; ${rd.nearestKm != null ? `nearest rain ${rd.nearestKm} km away` : "no rain within 150 km"}, nothing moving in.` +
          `\nKalshi YES ${m.yesAsk ?? "?"}¢ to buy (bid ${m.yesBid ?? "?"}¢), NO ${m.noAsk ?? "?"}¢ to buy (bid ${m.noBid ?? "?"}¢). ${f.hoursLeft.toFixed(1)} h left: more rain later would still count.`, "max");
      }
      // Dec 12: "possible NO" alert (user buys NO by hand). Today's market, nothing measured, no rain falling, YES still priced high, and
      // either (a) our model and NBM both 15+ points under the market with no rain over/near the airport or moving in, or
      // (b) 3 h or less left, YES 50c+, no rain within 50 km and nothing moving in. Once per city-day.
      {
        const rd = obs.radar, mn = maybeNo(m, f, obs), gap = mn && mn.gap;
        if (topicNow && state.alertsArmed && isToday && !quietNow &&
            mn && !BLIND_GAUGE.has(c.station) && !al[k + "|maybeNo"] && !process.env.ALERTS_DISABLE) {
          al[k + "|maybeNo"] = at;
          await notify(topicNow, `🔻 Possible NO: ${c.city}`,
            `Kalshi YES ${m.yesBid}-${m.yesAsk}¢, so NO costs ${m.noAsk}¢ (pays 100¢ if it stays under 0.01 in).` +
            `\nNothing measured at ${c.station} yet${meas && meas.trace ? " (trace only)" : ""}; no rain reported now.` +
            `\nForecasts: our model ${f.v2}%, NBM ${f.nbm ?? "?"}%, NWS ${f.nws ?? "?"}%; HRRR ${(f.hrrrAmt ?? 0).toFixed(2)} in.${gap != null ? ` Market is ${gap} points above our model/NBM.` : ""}` +
            `\nRadar: ${rd.nearestKm != null ? `nearest rain ${rd.nearestKm} km away` : "no rain within 150 km"}, nothing moving in.` +
            (obs.dryAir ? `\n💨 Dry air (${obs.air.tempC}°C, dew point ${obs.air.dewC}°C): light rain may evaporate before the gauge.` : "") +
            `\n${f.hoursLeft.toFixed(1)} h left (until 11:59 PM local). Risk: late light rain reaching 0.01 in is our most common miss. Suggest a small NO with a limit at or below ${m.noAsk}¢.`, "max");
        }
      }
      // Dec 15: radar nowcast alert. Rain is moving toward an airport that has no 0.01 in yet: most track variations give 0.01 in,
      // arriving within the hour, and YES is not already priced in. Once per rain round (re-arms after "rain ended"), like the others.
      {
        const nc = obs.nc, nk = cfg.nowcast_alert || {};
        const ncOn = nk.enabled !== false && nc && nc.fresh && nc.pct != null && nc.pct >= (nk.min_pct ?? 60) && nc.etaMin != null && nc.etaMin >= 1 &&
          nc.etaMin <= (nk.max_eta_min ?? 60) && (nc.amtIn ?? 0) >= 0.01;
        if (ncOn && !r.nowcast) r.nowcast = at;                                     // speed race
        if (obs.near && obs.near.upRain && !r.upwind) r.upwind = at;
        const priced = m.yesAsk == null || m.yesAsk <= (nk.max_yes_ask ?? 95);
        if (topicNow && state.alertsArmed && !process.env.ALERTS_DISABLE && ncOn && priced && !quietNow && !started && !al[k + "|nowcast"] && rounds < maxRounds) {
          al[k + "|nowcast"] = at; delete al[k + "|ended"];
          const { title, body } = nowcastAlert({ c, m, f, meas, obs, now, cfg });
          await notify(topicNow, title, body, "max");
        }
      }
    }
    // Opening prices: Kalshi's first price for each city-day (lists the next day about 4:10 AM CT), our forecasts at that
    // moment, and the price 2 hours later. Scored against the official result in SUMMARY.md.
    if (m.yesBid != null && m.yesAsk != null && (m.yesBid > 0 || m.yesAsk > 0)) {          // empty books (0/0 right at listing) are not a price
      const ok = c.city + "|" + m.date, op0 = (state.opens ||= {})[ok];
      // Dec 12 fix: replace a saved empty book with the first real price; if that comes 30+ min after listing, it isn't an opening price
      if (op0 && !(op0.open.yesBid > 0 || op0.open.yesAsk > 0)) { const lateFix = now - new Date(op0.open.t) > 30 * 60e3; delete state.opens[ok]; if (lateFix) state.opens[ok] = { city: c.city, date: m.date, open: { t: now.toISOString() }, late: true, fixed: true }; }
      const op = state.opens[ok];
      const snapNow = { t: now.toISOString(), hoursToEnd: +f.hoursToEnd.toFixed(1), yesBid: m.yesBid, yesAsk: m.yesAsk, v2: f.v2, nws: f.nws ?? null, nbm: f.nbm ?? null, ens: f.ens ?? null };
      if (!op) state.opens[ok] = { city: c.city, date: m.date, open: snapNow, late: f.hoursToEnd < 36 };      // late = bot first saw it well after the open (listing is ~42-50 h before the end)
      else if (op.late && !op.fixed) {                     // Dec 11 fix: records made with "hours left inside the day" (always 24 before the day starts)
        const [, e0] = dayWindow(m.date, c.tz); op.late = (e0 - new Date(op.open.t).getTime()) / 3600e3 < 36; op.fixed = true;
      }
      else if (!op.h2 && now - new Date(op.open.t) >= 2 * 3600e3) op.h2 = snapNow;
    }
    seen.push({ m, c, f, meas, isToday, obs });
  }

  for (const k of Object.keys(state.race)) if (now - new Date(state.race[k].date + "T12:00:00Z") > 12 * 86400e3) delete state.race[k];
  if (Object.keys(markets).length) { state.alertsArmed = true; state.alertsArmedRadar = true; }
  // Dec 15: list of today's open cities (no 0.01 in yet) at the hours in config daily_rundown (default 8 AM and 3 PM CT)
  await dailyRundown(cfg, state, seen, now, notify).catch(e => { status.rundown = "failed: " + e.message; });
  // One-off test message (set "test_alert" in config.json to a new id to send another)
  if (cfg.test_alert && state.testAlertSent !== cfg.test_alert && process.env.NTFY_TOPIC) {
    state.testAlertSent = cfg.test_alert;
    const t = new Date();
    await notify(process.env.NTFY_TOPIC, "🔔 Test alert (timing check)", `Sent by the server at ${t.toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit", second: "2-digit" })} CT. Compare with the time your phone shows for this message.`, "max");
  }
  // One-time alert reset (Dec 13): config "alert_reset": {"id": "...", "keys": ["City|YYYY-MM-DD", ...]} clears that city-day's rain/radar/ended flags
  const ar = cfg.alert_reset;
  if (ar && ar.id && state.alertResetDone !== ar.id) {
    state.alertResetDone = ar.id;
    for (const key of ar.keys || []) for (const sfx of ["start", "radar", "ended", "rounds", "maybeNo", "0.01u", "0.01x", "nowcast"]) delete (state.alerts || {})[key + "|" + sfx];
  }
  // On-request status message (Dec 12): config "status_request": {"id": "...", "date": "YYYY-MM-DD", "cities": [...]}. Change id to send again.
  const sr = cfg.status_request;
  if (sr && sr.id && state.statusSent !== sr.id && process.env.NTFY_TOPIC) {
    state.statusSent = sr.id;
    for (const name of sr.cities || []) {
      const x = seen.find(z => z.c.city === name && z.m.date === sr.date);
      if (!x) { await notify(process.env.NTFY_TOPIC, `📋 ${name} ${sr.date}: no data`, "The bot has no market for this city and date right now.", "high"); continue; }
      const { m, c, f, meas, obs } = x, tot = meas ? meas.total : 0, rd = obs.radar, rn = obs.rain || {};
      const tLoc = new Intl.DateTimeFormat("en-US", { timeZone: c.tz, hour: "numeric", minute: "2-digit" }).format(now);
      const head = tot >= 0.01 ? `✅ ${tot.toFixed(2)} in measured` : `${tot.toFixed(2)} in${meas && meas.trace ? " (trace)" : ""}, under 0.01`;
      await notify(process.env.NTFY_TOPIC, `📋 ${name} ${sr.date}: ${head}`,
        `As of ${tLoc} local (${f.hoursLeft.toFixed(1)} h left).` +
        `\nGauge: hourly ${meas && meas.hourly != null ? meas.hourly.toFixed(2) : "?"} in, MADIS 5-min ${meas && meas.hf != null ? meas.hf.toFixed(2) : "?"} in, Synoptic ${meas && meas.syn != null ? meas.syn.toFixed(2) : "?"} in.` +
        `\n${rn.lastPrecipT ? `Last rain reported: ${rn.intensity || ""} ${rn.kind || "rain"} ${rn.minsSince} min ago${rn.rainNow ? " (still falling)" : ""}.` : "No rain reported today."}` +
        `\nRadar: ${rd ? (rd.dbzAt != null ? `${rd.dbzAt} dBZ over the airport` : rd.nearestKm != null ? `nearest rain ${rd.nearestKm} km` : "no rain within 150 km") : "n/a"}${obs.mrms ? `; NOAA radar estimate today ${obs.mrms.estIn.toFixed(2)} in` : ""}.` +
        `\nKalshi YES ${m.yesBid ?? "?"}-${m.yesAsk ?? "?"}¢, NO ${m.noAsk ?? "?"}¢. Official result: NWS climate report tomorrow morning.`, "high");
    }
  }
  for (const k of Object.keys(state.opens || {})) if (now - new Date(k.split("|")[1] + "T12:00:00Z") > 30 * 86400e3) delete state.opens[k];
  for (const k of Object.keys(state.px || {})) if (now - new Date(k.split("|")[1] + "T12:00:00Z") > 2 * 86400e3) delete state.px[k];
  for (const k of Object.keys(state.sig || {})) if (now - new Date(k.split("|")[2] + "T12:00:00Z") > 2 * 86400e3) delete state.sig[k];
  for (const k of Object.keys(state.alerts || {})) if (now - new Date(k.split("|")[1] + "T12:00:00Z") > 4 * 86400e3) delete state.alerts[k];

  /* 2b. order books (how many shares are really on offer at each price) for markets that are still in play */
  const held = new Set(state.trades.filter(t => t.status === "open").map(t => t.city + "|" + t.market_date));
  const live = seen.filter(x => x.m.ticker && ((x.m.yesAsk != null && x.m.yesAsk > 1 && x.m.yesAsk < 99) || held.has(x.c.city + "|" + x.m.date)));
  let books = 0;
  await pool(live, 5, async x => { try { x.book = await orderBook(x.m.ticker); books++; } catch (e) { x.book = null; } });
  status.orderbooks = `${books}/${live.length}`;
  const top = (lv, k = 3) => (lv || []).slice(0, k).map(([p, q]) => `${p}x${q}`).join(" ");
  const within = (lv, c) => (lv || []).filter(([p]) => lv.length && p <= lv[0][0] + c).reduce((t, [, q]) => t + q, 0);
  for (const { m, c, f, meas, book, obs } of seen) {
    const rn = obs.rain, rd = obs.radar;
    snap.push({ run_utc: now.toISOString(), city: c.city, market_date: m.date, hours_left: f.hoursLeft.toFixed(1), yesBid: m.yesBid, yesAsk: m.yesAsk,
      noBid: m.noBid, noAsk: m.noAsk, last: m.last, volume: m.volume, v2: f.v2, v1: f.v1, nws: f.nws, nbm: f.nbm, nbmAmt: f.nbmAmt == null ? null : f.nbmAmt.toFixed(3),
      hrrrAmt: f.hrrrAmt == null ? null : f.hrrrAmt.toFixed(3), ens: f.ens, ensN: f.ensN,
      qpf: f.qpf == null ? null : f.qpf.toFixed(3), boundaryPop: f.boundaryPop, measured: meas ? meas.total : null, measured5: meas && meas.hf != null ? meas.hf : null, measured1: meas && meas.syn != null ? meas.syn : null, trace: meas ? meas.trace : null,
      yesAskQty: book && book.yesAsks[0] ? book.yesAsks[0][1] : null, noAskQty: book && book.noAsks[0] ? book.noAsks[0][1] : null,
      yesDepth5: book ? within(book.yesAsks, 5) : null, noDepth5: book ? within(book.noAsks, 5) : null,
      book: book ? `Ybid ${top(book.yesBids)} | Nbid ${top(book.noBids)}` : null, ticker: m.ticker,
      rainNow: rn ? (rn.rainNow ? 1 : 0) : null, wx: rn && rn.lastPrecipT ? `${rn.intensity} ${rn.kind} ${rn.minsSince}m ago (${rn.src})` : null,
      radarDbz: rd ? rd.dbzAt : null, radarKm: rd ? rd.nearestKm : null, radarEta: rd ? rd.etaMin ?? null : null, radarMax100: rd ? rd.max100 : null,
      onsetPct: obs.onset ? obs.onset.pct : null, dryPct: obs.dry ? obs.dry.pct : null,
      tempC: obs.air ? obs.air.tempC : null, dewC: obs.air ? obs.air.dewC : null, dewDep: obs.air ? obs.air.dewDep : null,
      cloudBaseFt: obs.air ? obs.air.cloudBaseFt : null, dryAir: obs.air ? (obs.dryAir ? 1 : 0) : null,
      mrmsRate: obs.mrms ? obs.mrms.rateInHr : null, mrmsMax10: obs.mrms ? obs.mrms.max10InHr : null, mrmsEst: obs.mrms ? obs.mrms.estIn : null,
      ...ncCols(obs), lamp: f.lamp ?? null, hrrrWet: f.hrrrWet ?? null, hrrrN: f.hrrrN ?? null, openInt: m.openInt ?? null, ensGefs: f.es ? f.es.gefs : null, ensEc: f.es ? f.es.ec : null, ens05: f.es ? f.es.p05 : null, ens10: f.es ? f.es.p10 : null, ensMed: f.es ? f.es.med : null, ensHi: f.es ? f.es.hi : null,
      tafCov: f.taf ? f.taf.cov : null, tafMain: f.taf ? f.taf.main : null, tafMaybe: f.taf ? f.taf.maybe : null, tafWx: f.taf ? f.taf.wx : null,
      windKt: obs.wind ?? null, wetHrs: obs.wet ? obs.wet.hours : null, wetLight: obs.wet && obs.wet.light != null ? (obs.wet.light ? 1 : 0) : null, nbsP: f.nbs ? f.nbs.p : null, nbsAmt: f.nbs ? f.nbs.amt : null, refsP: f.refs ? f.refs.p : null });
  }

  /* 2c. tick log: every minute, record any market still in play whose price or measured rain changed (shows who moves first) */
  state.lastTick ||= {};
  const ticks = [];
  for (const { m, c, f, meas, isToday, obs } of seen) {
    if (m.yesAsk == null || m.yesBid == null) continue;
    const rainNow = obs.rain ? (obs.rain.rainNow ? 1 : 0) : null, rdz = obs.radar ? obs.radar.dbzAt : null, rkm = obs.radar ? obs.radar.nearestKm : null;
    const nn = ncCols(obs);
    const k = c.city + "|" + m.date, cur = [m.yesBid, m.yesAsk, meas ? meas.total : null, meas && meas.hf != null ? meas.hf : null, meas && meas.syn != null ? meas.syn : null, f.v2, f.nws, rainNow, rdz, rkm, nn.ncEta, nn.ncPct, nn.upRain].join(",");
    const inPlay = (m.yesBid > 2 && m.yesAsk < 98) || (state.lastTick[k] && state.lastTick[k] !== cur);
    if (!inPlay || state.lastTick[k] === cur) continue;
    state.lastTick[k] = cur;
    ticks.push({ run_utc: now.toISOString(), city: c.city, market_date: m.date, yesBid: m.yesBid, yesAsk: m.yesAsk, measured: meas ? meas.total : null,
      measured5: meas && meas.hf != null ? meas.hf : null, measured1: meas && meas.syn != null ? meas.syn : null, v2: f.v2, nws: f.nws, today: isToday ? 1 : 0,
      rainNow, radarDbz: rdz, radarKm: rkm, ncEta: nn.ncEta, ncPct: nn.ncPct, upRain: nn.upRain });
  }
  for (const k of Object.keys(state.lastTick)) { const d = k.split("|")[1]; if (now - new Date(d + "T12:00:00Z") > 3 * 86400e3) delete state.lastTick[k]; }

  /* 3. paper trades */
  const fresh = [];
  const todayCT = dateKeyOf(now, "America/Chicago");
  const slot = researchSlot(now);
  if (slot) recordCalls(state, seen, slot, now);
  recordLate(state, seen, now);
  for (const [book, rules] of Object.entries(cfg.books)) {
    if (!rules.enabled) continue;
    if (rules.type === "research") {
      if (slot) { const r = researchTrades(book, rules, seen, slot, state, now, cfg); state.trades.push(...r); status[book] = `${r.length} research bets`; }
      continue;
    }
    const already = new Set(state.trades.filter(t => t.book === book).map(t => t.city + "|" + t.market_date));
    let dayCount = state.trades.filter(t => t.book === book && t.opened_ct_date === todayCT).length;
    const cands = [];
    for (const x of seen) {
      if (already.has(x.c.city + "|" + x.m.date)) continue;                 // one position per city-day per book
      let d = decide(rules, x.m, x.f, x.meas, x.isToday, x.obs); if (blindNo(rules, x.c.city, d)) d = null;
      if (rules.delay_min) {                     // "+N minutes" books: the signal must still hold N minutes later (a person buying by hand)
        const sk = book + "|" + x.c.city + "|" + x.m.date; state.sig ||= {};
        if (!d) { delete state.sig[sk]; continue; }
        state.sig[sk] ||= now.getTime();
        if (now - state.sig[sk] < rules.delay_min * 60e3) continue;
      }
      if (d) cands.push({ x, d });
    }
    cands.sort((p, q) => q.d.edge - p.d.edge);
    let n = 0;
    for (const { x, d } of cands) {
      if (n >= cfg.max_new_trades_per_run || dayCount >= cfg.max_trades_per_book_per_day) break;
      // Fill against the real order book: only shares actually offered, at prices no worse than our limit
      let contracts, priceC = d.priceC, fill = "top of book (no order book)";
      if (x.book) {
        const limit = rules.type === "snipe" ? (d.side === "YES" ? rules.max_yes_ask : rules.max_no_ask) : d.limit ?? Math.floor(d.fair - rules.min_edge);
        const stakeNow = (rules.stake ?? cfg.stake_dollars) * (rules.split ? (rules.split.now_frac ?? 0.5) : 1);
        const fb = fillBuy(d.side === "YES" ? x.book.yesAsks : x.book.noAsks, limit, stakeNow);
        if (!fb) { status.no_fill = (status.no_fill || 0) + 1; continue; }
        contracts = fb.contracts; priceC = fb.avgC; fill = fb.levels.map(([p, q]) => `${q}@${p}`).join(" ");
      } else contracts = contractsFor(rules.stake ?? cfg.stake_dollars, d.priceC);
      const fee = feeFor(contracts, priceC, cfg.fee_rate);
      const t = { id: `${book}-${x.c.station}-${x.m.date}`, book, status: "open", opened_utc: now.toISOString(), opened_ct: fmtCT(now), opened_ct_date: todayCT,
        city: x.c.city, station: x.c.station, market_date: x.m.date, ticker: x.m.ticker, side: d.side, priceC, contracts, fill,
        cost: Math.round(contracts * priceC) / 100, fee, fair: d.fair, edge: Math.round((d.fair - priceC) * 10) / 10, v2: x.f.v2, v1: x.f.v1, nws: x.f.nws, ens: x.f.ens,
        qpf: x.f.qpf == null ? null : +x.f.qpf.toFixed(3), hours_left: +x.f.hoursLeft.toFixed(1), why: d.why };
      state.trades.push(t); fresh.push(t); n++; dayCount++;
      if (rules.split) {                         // Dec 20 (N_split): the other part waits as a limit order a few cents lower
        const sp = rules.split, lim = Math.max(1, Math.round(priceC) - (sp.under_c ?? 9));
        (state.resting ||= []).push({ id: t.id + "-2", book, city: t.city, station: t.station, market_date: t.market_date, ticker: t.ticker, side: t.side,
          limitC: lim, stake: (rules.stake ?? cfg.stake_dollars) * (1 - (sp.now_frac ?? 0.5)), created: now.toISOString(),
          expires: new Date(now.getTime() + Math.max(0, (x.f.hoursToEnd ?? 0) - (sp.until_hours_to_end ?? 12)) * 3600e3).toISOString(), why: t.why });
        t.restingLimitC = lim;
      }
    }
  }
  /* 3a. resting limit orders (N_split): fill when the ask comes down to the limit while the forecasts still agree */
  for (const o of state.resting || []) {
    if (o.done) continue;
    if (now > new Date(o.expires)) { o.done = "expired"; continue; }
    const x = seen.find(z => z.c.city === o.city && z.m.date === o.market_date), rules = cfg.books[o.book];
    if (!x || !rules) continue;
    const k = consensus(x.f, rules); if ((o.side === "YES" && k !== "wet") || (o.side === "NO" && k !== "dry")) continue;
    if (x.meas && x.meas.total >= 0.01) continue;
    const ask = o.side === "YES" ? x.m.yesAsk : x.m.noAsk; if (ask == null || ask > o.limitC) continue;
    let contracts, priceC = ask, fill = "top of book (no order book)";
    if (x.book) { const fb = fillBuy(o.side === "YES" ? x.book.yesAsks : x.book.noAsks, o.limitC, o.stake); if (!fb) continue; contracts = fb.contracts; priceC = fb.avgC; fill = fb.levels.map(([p, q]) => `${q}@${p}`).join(" "); }
    else contracts = contractsFor(o.stake, ask);
    const t = { id: o.id, book: o.book, status: "open", opened_utc: now.toISOString(), opened_ct: fmtCT(now), opened_ct_date: todayCT, city: o.city, station: o.station,
      market_date: o.market_date, ticker: o.ticker, side: o.side, priceC, contracts, fill, cost: Math.round(contracts * priceC) / 100, fee: feeFor(contracts, priceC, cfg.fee_rate),
      fair: null, edge: null, v2: x.f.v2, v1: x.f.v1, nws: x.f.nws, ens: x.f.ens, qpf: x.f.qpf == null ? null : +x.f.qpf.toFixed(3), hours_left: +x.f.hoursLeft.toFixed(1),
      why: `resting limit ${o.limitC}c filled (second half): ${o.why}`, resting: true };
    state.trades.push(t); fresh.push(t); o.done = "filled";
  }
  state.resting = (state.resting || []).filter(o => !o.done || now - new Date(o.created) < 4 * 86400e3);

  /* 3b. early exits for books that have them (sell at the bid, pay the fee again) */
  const sold = [];
  const seenBy = Object.fromEntries(seen.map(x => [x.c.city + "|" + x.m.date, x]));
  for (const t of state.trades.filter(t => t.status === "open")) {
    const rules = cfg.books[t.book]; if (!rules || !rules.exit) continue;
    if (t.opened_utc === now.toISOString()) continue;                         // never sell in the same run it was bought
    const x = seenBy[t.city + "|" + t.market_date]; if (!x) continue;
    const e = exitCheck(rules, t, x.m, x.f, x.meas, x.isToday, x.obs);
    if (process.env.BOT_DEBUG) console.log("exitcheck", t.book, t.city, x.m.yesBid, x.f.v2, x.f.nws, x.f.boundaryPop, !!e);
    if (!e) continue;
    if (x.book) {                                                           // sell into the real bids; wait if they can't take the whole position
      const fs = fillSell(t.side === "YES" ? x.book.yesBids : x.book.noBids, t.contracts);
      if (!fs) { status.no_exit_fill = (status.no_exit_fill || 0) + 1; continue; }
      e.bidC = fs.avgC;
    }
    const sellFee = feeFor(t.contracts, e.bidC, cfg.fee_rate);
    const pnl = Math.round((t.contracts * e.bidC / 100 - sellFee - t.cost - t.fee) * 100) / 100;
    Object.assign(t, { status: "sold", sold_utc: now.toISOString(), sold_ct: fmtCT(now), sold_bidC: e.bidC, sell_fee: sellFee, sell_why: e.why, pnl });
    sold.push(t);
  }

  /* 4. mark open positions at the current bid (what they could be sold for) */
  for (const t of state.trades.filter(t => t.status === "open")) {
    const m = markets[t.city + "|" + t.market_date]; if (!m) continue;
    const bid = t.side === "YES" ? m.yesBid : m.noBid;
    if (bid != null) { t.mark_bidC = bid; t.mark_pnl = Math.round((t.contracts * (bid - t.priceC) / 100 - t.fee) * 100) / 100; }
  }

  /* 5. settle finished days from the official climate report (final = issued the next morning) */
  const settled = [];
  const due = state.trades.filter(t => t.status === "open" && t.market_date < dateKeyOf(now, cityByName(t.city).tz));
  const byStation = {}; due.forEach(t => (byStation[t.station] ||= new Set()).add(t.market_date));
  const clis = {};
  await pool(Object.keys(byStation), 4, async st => { clis[st] = await getCLIs(st, [...byStation[st]]).catch(() => ({})); });
  for (const t of due) {
    const r = clis[t.station] && clis[t.station][t.market_date];
    if (r && r.final && r.val != null) {
      const w = wins(t.side, r.val);
      Object.assign(t, { status: w ? "won" : "lost", cli: r.trace ? "T" : r.val.toFixed(2), settled_utc: now.toISOString(), pnl: pnlOf(t, w) });
      settled.push(t);
    } else if (now - new Date(t.opened_utc) > 5 * 86400e3) { t.status = "unsettled"; t.pnl = 0; }
  }

  /* 5a. Kalshi's own results decide (The Weather Company is the source named in the rules) */
  try {
    await resultsLoad(state, status, now);
    const kr = applyResults(state, pnlOf, now); settled.push(...kr.settled);
    if (kr.regraded.length) status.kalshi_regraded = kr.regraded.length;
  } catch (e) { status.kalshi_results = "failed: " + e.message; }

  /* 5b. once a day, fetch official results for every recorded city-day (for the scoreboard) */
  if (localParts(now, "America/Chicago").h >= 9 && state.lastOutcomes !== todayCT) {
    const n = await fetchOutcomes(state, now).catch(e => { console.error("outcomes failed", e.message); return -1; });
    if (n >= 0) state.lastOutcomes = todayCT;
    status.outcomes = n;
  }

  const fmtH = (t, tz) => new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "numeric" }).format(new Date(t));
  // Live signals for the dashboard (data/live.json, pushed to GitHub every 5 minutes; derived values only)
  try {
    const live = { at: now.toISOString(), markets: {} };
    for (const { m, c, f, meas, isToday, obs } of seen) {
      if (m.yesBid == null || m.yesAsk == null) continue;
      const mid = (m.yesBid + m.yesAsk) / 2, k = consensus(f), measured = meas ? meas.total : null;
      const fc = Math.max(f.v2 ?? 0, f.nbm ?? 0);
      const fade = !(measured >= 0.005) && !(meas && meas.trace) && mid >= 25 && mid <= 75 && f.v2 != null && f.v2 <= mid - 5 && k !== "wet";
      live.markets[c.city + "|" + m.date] = { city: c.city, date: m.date, station: c.station, today: isToday ? 1 : 0, hoursToEnd: +f.hoursToEnd.toFixed(1),
        yesBid: m.yesBid, yesAsk: m.yesAsk, noAsk: m.noAsk, mid, v2: f.v2, nws: f.nws ?? null, nbm: f.nbm ?? null, ens: f.ens ?? null, lamp: f.lamp ?? null, hrrrWet: f.hrrrWet ?? null, hrrrN: f.hrrrN ?? null,
        nbmAmt: f.nbmAmt == null ? null : +f.nbmAmt.toFixed(3), hrrrAmt: f.hrrrAmt == null ? null : +f.hrrrAmt.toFixed(3),
        measured, trace: meas ? !!meas.trace : null, rainNow: obs.rain ? (obs.rain.rainNow ? 1 : 0) : null,
        wx: obs.rain && obs.rain.lastPrecipT ? `${obs.rain.intensity} ${obs.rain.kind} ${obs.rain.minsSince} min ago (${obs.rain.src})` : null,
        radarDbz: obs.radar ? obs.radar.dbzAt : null, radarKm: obs.radar ? obs.radar.nearestKm : null, radarEta: obs.radar ? obs.radar.etaMin ?? null : null,
        estimate: obs.onset ? Math.round((obs.onset.pct + fc) / 2) : null, consensus: k, fade,
        dryAir: obs.air ? !!obs.dryAir : null, tempC: obs.air ? obs.air.tempC : null, dewC: obs.air ? obs.air.dewC : null, cloudBaseFt: obs.air ? obs.air.cloudBaseFt : null,
        mrmsRate: obs.mrms ? obs.mrms.rateInHr : null, mrmsMax10: obs.mrms ? obs.mrms.max10InHr : null, mrmsEst: obs.mrms ? obs.mrms.estIn : null,
        ...ncCols(obs), ncDur: obs.nc ? obs.nc.durMin : null, ncAge: obs.nc ? obs.nc.ageMin : null,
        rainWin: f.win ? Object.fromEntries(Object.entries(f.win).map(([kk, w]) => [kk, w ? { from: fmtH(w.from, c.tz), to: fmtH(w.to, c.tz), peak: w.peak ? fmtH(w.peak, c.tz) : null } : null])) : null };
    }
    fsLive.mkdirSync(DATA_DIR, { recursive: true });
    fsLive.writeFileSync(pathLive.join(DATA_DIR, "live.json"), JSON.stringify(live));
  } catch (e) { status.live = "live.json failed: " + e.message; }
  // Live dashboard data (www/nowcast.json, every run, kept on the server only) and its small web server
  try { writeDashboard(seen, now, status, !!nearby); } catch (e) { status.dashboard = "failed: " + e.message; }
  await ensureWeb(status).catch(e => { status.web = "failed: " + e.message; });
  // Dec 21: one-time history job (config "history_job": a new id starts it once, in the background)
  if (cfg.history_job && state.historyJob !== cfg.history_job && !process.env.HISTORY_DISABLE) {
    state.historyJob = cfg.history_job;
    try {
      const { spawn } = await import("node:child_process"), fsH = await import("node:fs"); fsH.mkdirSync(".omcache", { recursive: true });
      const log = fsH.openSync(".omcache/history.log", "a");
      spawn("nice", ["-n", "15", process.execPath, cfg.history_script || "server/rain_history.js"], { detached: true, stdio: ["ignore", log, log] }).unref(); status.history = "started " + cfg.history_job;
    } catch (e) { status.history = "could not start: " + e.message; }
  }
  // Dec 20: snow watch for Telluride and Santa Fe (prediction only, no market), config "snow_watch"
  if (!process.env.SNOW_WATCH_DISABLE) { try { await snowWatch({ state, cfg, now }); status.snow_watch = "ok"; } catch (e) { status.snow_watch = "error: " + e.message; } }
  // Dec 16 (moved Dec 17 so its messages are logged): picks for manual trading (🎯 buy / 💰 sell / 📋 morning list), config "picks"
  try { await pickMessages({ state, cfg, fresh, sold, settled, seenBy, now }); } catch (e) { status.picks = "error: " + e.message; }
  state.lastStatus = { at: now.toISOString(), ...status };
  if (notifyLog.length) state.notifyLog = [...(state.notifyLog || []), ...notifyLog.splice(0)].slice(-20);                 // shown in SUMMARY.md (data sources section)

  /* 6. save and tell the phone */
  // keep the price log to one snapshot per half hour (the first run after :00 and :30) so the files stay small
  const snapSlot = now.toISOString().slice(0, 13) + (now.getUTCMinutes() < 30 ? ":00" : ":30");
  const keepSnap = state.lastSnapSlot !== snapSlot; if (keepSnap) state.lastSnapSlot = snapSlot;
  saveAll(state, keepSnap ? snap : [], now, ticks);
  // Trading messages are off (Dec 10: user wants only the rain alerts). Set "phone_messages": "all" in config.json to turn them back on.
  const topic = cfg.phone_messages === "all" ? process.env.NTFY_TOPIC : null;
  if (topic) {
    const research = state.trades.filter(t => t.opened_utc === now.toISOString() && cfg.books[t.book] && cfg.books[t.book].type === "research");
    if (research.length) await notify(topic, `🤖 Paper bot: ${research.length} research bets ($1 each)`,
      `${research.filter(t => t.side === "YES").length} YES, ${research.filter(t => t.side === "NO").length} NO at the ${research[0].slot === "eve" ? "7 PM" : "9 AM"} check. Used only to measure where our model beats the market.`, "min");
    if (fresh.length) await notify(topic, `🤖 Paper bot: ${fresh.length} new paper trade${fresh.length > 1 ? "s" : ""}`,
      fresh.map(t => `${t.book}: ${t.city} ${t.market_date} ${t.side} at ${t.priceC}¢ ×${t.contracts} (edge +${t.edge}) — ${t.why}`).join("\n") + "\n\nPaper only, no real money.");
    if (sold.length) await notify(topic, `🤖 Paper bot: sold ${sold.length} early`,
      sold.map(t => `${t.book}: ${t.city} ${t.market_date} ${t.side} bought ${t.priceC}¢ → sold ${t.sold_bidC}¢ (${t.pnl >= 0 ? "+" : ""}$${t.pnl.toFixed(2)}) — ${t.sell_why}`).join("\n"));
    if (settled.length) await notify(topic, `🤖 Paper bot: ${settled.length} settled`,
      settled.map(t => `${t.book}: ${t.city} ${t.market_date} ${t.side} at ${t.priceC}¢ → CLI ${t.cli} → ${t.status.toUpperCase()} ${t.pnl >= 0 ? "+" : ""}$${t.pnl.toFixed(2)}`).join("\n"));
    if (!Object.keys(markets).length && state.lastKalshiWarn !== todayCT) {
      state.lastKalshiWarn = todayCT;
      await notify(topic, "🤖 Paper bot: no Kalshi rain markets found", `The bot could not read any open rain markets (${status.kalshi}). It will keep trying every run; trades and the price log pause until it can.`, "default");
    }
    const ct = localParts(now, "America/Chicago");
    if (ct.h >= 8 && state.lastSummary !== todayCT) {
      state.lastSummary = todayCT;
      const books = Object.keys(cfg.books).filter(b => cfg.books[b].enabled);
      await notify(topic, `🤖 Paper bot daily summary · ${todayCT}`, books.map(b => {
        const s = bookStats(state.trades, b);
        return `${b}: ${s.done} settled, ${s.won} won${s.done ? ` (${Math.round(100 * s.won / s.done)}%)` : ""}, profit $${s.pnl.toFixed(2)}${s.roi != null ? ` (${(100 * s.roi).toFixed(1)}% of stake)` : ""}; ${s.open} open`;
      }).join("\n") + "\n\nPaper only, no real money.", "low");
      saveAll(state, [], now);
    }
  }
  log(`markets ${Object.keys(markets).length}, assessed ${seen.length}, new trades ${fresh.length}, sold ${sold.length}, settled ${settled.length}`);
  return { status, fresh, settled, sold, seen: seen.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  run().catch(e => { console.error(e); process.exit(1); });
}
