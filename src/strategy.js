// Trading rules. Each "book" is a separate paper account so different rule sets can be compared side by side.

// Kalshi trading fee per order: 7% x contracts x price x (1 - price), rounded up to the cent
export const feeFor = (contracts, priceC, rate = 0.07) => Math.ceil(rate * contracts * (priceC / 100) * (1 - priceC / 100) * 100 - 1e-9) / 100;
export const contractsFor = (stake, priceC) => Math.max(1, Math.floor((stake * 100) / priceC));

/**
 * m: market { yesAsk, noAsk, ... }; f: features from assess(); meas: measured today (or null); isToday
 * returns { side, priceC, fair, edge, why } or null
 */
export function decide(book, m, f, meas, isToday, obs = {}) {
  if (book.type === "snipe") return snipe(book, m, f, meas, isToday);
  if (book.type === "consensus") {          // Dec 20: N_value / N_split buy only the day before (24+ h before close)
    if (book.min_hours_to_end != null && (f.hoursToEnd ?? 0) < book.min_hours_to_end) return null;
    return consensusBook(book, m, f, meas, isToday);
  }
  if (book.type === "nbsNo") return nbsNo(book, m, f, meas, isToday);
  if (book.type === "afterTrace") return afterTrace(book, m, f, meas, isToday, obs);
  // Guard for every other book: never bet against a full consensus (e.g. Houston Dec 12: every model wet, 0.36-1.74 in)
  const r0 = decideInner(book, m, f, meas, isToday, obs), k = consensus(f);
  if (r0 && ((k === "wet" && r0.side === "NO") || (k === "dry" && r0.side === "YES"))) return null;
  return r0;
}
// Dec 24: airports whose reports carry no rain amounts (Orlando KMCO): a book can list them so it never bets NO there on a "dry" gauge
export const blindNo = (book, city, d) => !!d && d.side === "NO" && (book.skip_no_cities || []).includes(city);
function decideInner(book, m, f, meas, isToday, obs) {
  if (book.type === "onset") return onsetRule(book, m, f, meas, isToday, obs);
  if (book.type === "radar_in") return radarIn(book, m, f, meas, isToday, obs);
  if (book.type === "radar_dry") return radarDry(book, m, f, meas, isToday, obs);
  if (book.type === "fade") return fade(book, m, f, meas);
  if (book.type === "fade_dry") return fadeDry(book, m, f, meas, isToday, obs);
  if (book.type === "radar_swing") return radarSwing(book, m, f, meas, isToday, obs);
  if (book.type === "momentum") return momentum(book, m, f, meas, isToday, obs);
  if (book.type === "fade_high") return fadeHigh(book, m, f, meas, isToday, obs);
  if (f.v2 == null || m.yesAsk == null || m.noAsk == null) return null;
  if (isToday && meas && meas.total >= 0.01) return null;            // already measured: the snipe book's job
  if (f.hoursLeft < (book.min_hours_left ?? 0)) return null;
  if (book.min_hours_to_end != null && (f.hoursToEnd ?? 0) < book.min_hours_to_end) return null;     // e.g. M_open: only right after Kalshi lists the day
  const v2 = f.v2, nws = f.nws;
  if (!book.use_v2_only && nws == null) return null;
  if (f.ens != null && nws != null && Math.abs(f.ens - nws) > (book.max_source_gap ?? 100)) return null;   // sources disagree
  if (book.skip_boundary_risk && (f.boundaryPop ?? 0) >= 40 && v2 > 8 && v2 < 92) return null;          // rain expected near midnight
  let fairYes = book.use_v2_only ? v2 : Math.min(v2, nws);
  let fairNo = 100 - (book.use_v2_only ? v2 : Math.max(v2, nws));
  if (book.require_all_agree) {                                         // our model, NWS and NBM must all be on the same side of the price
    if (f.nbm == null || nws == null) return null;
    fairYes = Math.min(v2, nws, f.nbm); fairNo = 100 - Math.max(v2, nws, f.nbm);
  }
  const cands = [];
  if (m.yesAsk >= book.min_ask && m.yesAsk <= book.max_ask) cands.push({ side: "YES", priceC: m.yesAsk, fair: fairYes, edge: fairYes - m.yesAsk });
  // a trace already today makes NO riskier: the careful book stays out
  const traceRisk = isToday && meas && meas.trace && !book.use_v2_only;
  if (!traceRisk && m.noAsk >= book.min_ask && m.noAsk <= book.max_ask) cands.push({ side: "NO", priceC: m.noAsk, fair: fairNo, edge: fairNo - m.noAsk });
  const best = cands.filter(c => c.edge >= book.min_edge).sort((x, y) => y.edge - x.edge)[0];
  if (!best) return null;
  best.why = `v2 ${v2}%, NWS ${nws ?? "?"}%${book.require_all_agree ? `, NBM ${f.nbm}%` : ""}, ensemble ${f.ens ?? "?"}%, amount ${f.qpf == null ? "?" : f.qpf.toFixed(2)} in; fair ${best.fair}¢ vs ask ${best.priceC}¢`;
  return best;
}

function snipe(book, m, f, meas, isToday) {
  if (!isToday || !meas) return null;
  if (meas.total >= book.min_measured_in && m.yesAsk != null && m.yesAsk <= book.max_yes_ask && m.yesAsk > 0)
    return { side: "YES", priceC: m.yesAsk, fair: 98, edge: 98 - m.yesAsk, why: `${meas.total.toFixed(2)} in already measured at the airport` };
  const quiet = meas.total < 0.005 && !(meas.lastRainT && (f.now ?? Date.now()) - meas.lastRainT < 2 * 3600e3);
  // Safety check: if the market already prices rain as likely (YES bid 30¢+), it probably knows of rain we missed. Stay out.
  if (m.yesBid != null && m.yesBid >= 30) return null;
  if (quiet && f.hoursLeft <= book.late_no_hours_left && f.v2 != null && f.v2 <= book.late_no_max_chance &&
      (f.nws ?? 0) <= book.late_no_max_chance && m.noAsk != null && m.noAsk <= book.max_no_ask && m.noAsk > 0)
    return { side: "NO", priceC: m.noAsk, fair: 100 - f.v2, edge: 100 - f.v2 - m.noAsk, why: `${f.hoursLeft.toFixed(1)} h left, nothing measured, v2 ${f.v2}%, NWS ${f.nws}%` };
  return null;
}

// Side picker shared by the observation books: YES if our fair value beats the YES ask, NO if it beats the NO ask.
function pick(book, m, fairYes, why, minNo) {
  const c = [];
  if (m.yesAsk != null && m.yesAsk >= (book.min_ask ?? 2) && m.yesAsk <= (book.max_ask ?? 95)) c.push({ side: "YES", priceC: m.yesAsk, fair: fairYes, edge: fairYes - m.yesAsk, limit: Math.floor(fairYes - book.min_edge) });
  const nm = minNo ?? book.min_edge_no;
  if (nm != null && m.noAsk != null && m.noAsk >= (book.min_ask ?? 2) && m.noAsk <= (book.max_no_ask ?? book.max_ask ?? 95))
    c.push({ side: "NO", priceC: m.noAsk, fair: 100 - fairYes, edge: 100 - fairYes - m.noAsk, limit: Math.floor(100 - fairYes - nm), minEdge: nm });
  const best = c.filter(x => x.edge >= (x.minEdge ?? book.min_edge)).sort((a, b) => b.edge - a.edge)[0];
  if (!best) return null;
  best.why = `${why}; fair ${best.fair}¢ vs ask ${best.priceC}¢`;
  return best;
}

// Rain is falling at the airport now and less than 0.01 in is measured: how often do such days reach 0.01 in? (history table)
function onsetRule(book, m, f, meas, isToday, obs) {
  const r = obs.rain;
  if (!isToday || !r || !r.rainNow || (meas && meas.total >= 0.01)) return null;
  if (f.hoursLeft < (book.min_hours_left ?? 0.25)) return null;
  let intensity = r.intensity;
  if (obs.radar && obs.radar.dbzAt >= 40 && intensity === "light") intensity = "moderate";       // radar says it's heavier than reported
  const oc = obs.onsetFn && obs.onsetFn(f.hoursLeft, r.kind, intensity);
  if (!oc) return null;
  // Dec 10 lessons (Milwaukee light rain, YES 10c -> 3c): radar must show the rain, and the forecasts must expect more of it
  const rd = obs.radar;
  if (book.need_radar !== false && rd && rd.ageMin <= 15 && !(rd.dbzAt >= 20 || (rd.nearestKm != null && rd.nearestKm <= 5))) return null;
  const fc = Math.max(f.v2 ?? 0, f.nbm ?? 0);
  if (fc < (book.min_forecast ?? 30) && !((f.hrrrAmt ?? 0) >= 0.01)) return null;
  const fair = book.blend_forecast === false ? oc.pct : Math.round((oc.pct + fc) / 2);
  return pick(book, m, fair, `forecasts ${fc}%, history ${oc.pct}% -> ${fair}%; ${intensity} ${r.kind} falling now (${r.src}, ${r.minsSince ?? 0} min ago${obs.radar ? `, radar ${obs.radar.dbzAt ?? 0} dBZ` : ""}); in past seasons ${oc.pct}% of such days reached 0.01 in (${oc.key}, ${oc.n} days at this airport)`);
}

// Rain on radar heading for the airport, not there yet, and nothing measured: buy YES before it arrives
function radarIn(book, m, f, meas, isToday, obs) {
  const rd = obs.radar, r = obs.rain;
  if (!isToday || !rd || rd.ageMin > 15 || (meas && meas.total >= 0.005) || (r && r.rainNow)) return null;
  if (rd.nearestKm == null || rd.nearestKm > (book.max_km ?? 40) || rd.etaMin == null || rd.etaMin > (book.max_eta_min ?? 60)) return null;
  if ((rd.max100 ?? 0) < (book.min_dbz ?? 30) || f.hoursLeft * 60 < rd.etaMin + 60) return null;
  if (book.need_steady !== false && !rd.steady) return null;                       // Dec 10: 87-127 km/h "approaches" were cell jumps
  if (rd.speedKmh > (book.max_speed_kmh ?? 80)) return null;
  const oc = obs.onsetFn && obs.onsetFn(f.hoursLeft - rd.etaMin / 60, "rain", rd.max100 >= 40 ? "moderate" : "light");
  if (!oc) return null;
  const fc = Math.max(f.v2 ?? 0, f.nbm ?? 0);
  if (fc < (book.min_forecast ?? 30) && !((f.hrrrAmt ?? 0) >= 0.01)) return null;
  const fair = Math.round((oc.pct * (book.arrive_prob ?? 0.5) + fc) / 2);
  return pick(book, m, fair, `rain ${rd.nearestKm} km away moving in at ${rd.speedKmh} km/h (about ${rd.etaMin} min), up to ${rd.max100} dBZ; if it arrives, ${oc.pct}% of such days reach 0.01 in; counted at ${Math.round(100 * (book.arrive_prob ?? 0.7))}% to arrive`, null);
}

// Late in the day, nothing reported, nothing measured and no rain on radar nearby: NO is very likely
function radarDry(book, m, f, meas, isToday, obs) {
  const rd = obs.radar, r = obs.rain;
  if (!isToday || !rd || rd.ageMin > 15 || !meas || meas.total >= 0.005 || meas.trace) return null;
  if (f.hoursLeft > (book.max_hours_left ?? 10) || f.hoursLeft < (book.min_hours_left ?? 0.5)) return null;
  if (r && (r.rainNow || (r.lastPrecipT && (f.now ?? Date.now()) - r.lastPrecipT < 3 * 3600e3))) return null;
  if (rd.nearestKm != null && rd.nearestKm <= (book.min_clear_km ?? 100)) return null;
  if (rd.etaMin != null && rd.etaMin < f.hoursLeft * 60) return null;
  if (f.v2 == null || f.v2 > (book.max_v2 ?? 15) || (f.nws ?? 0) > (book.max_nws ?? 30)) return null;
  const dp = obs.dryFn && obs.dryFn(f.hoursLeft);
  const rainLater = Math.max(1, Math.round((dp ? dp.pct : 5) * (book.clear_factor ?? 0.6)));
  if (m.noAsk == null || m.noAsk > (book.max_ask ?? 96) || m.noAsk < 50) return null;
  const fairNo = 100 - rainLater, edge = fairNo - m.noAsk;
  if (edge < book.min_edge) return null;
  return { side: "NO", priceC: m.noAsk, fair: fairNo, edge, limit: Math.floor(fairNo - book.min_edge),
    why: `${f.hoursLeft.toFixed(1)} h left, nothing reported or measured, no rain on radar within ${book.min_clear_km ?? 100} km; past dry days rained later ${dp ? dp.pct : "?"}% (radar-clear counted ${rainLater}%); v2 ${f.v2}%, NWS ${f.nws}%; fair ${fairNo}¢ vs ask ${m.noAsk}¢` };
}

// Fade the hype (Dec 10 analysis): before any rain is measured, YES at 35-90c rained far less often than the price said.
// Buy NO when YES is in the middle band and our model is below the market.
function fade(book, m, f, meas) {
  if (meas && (meas.total >= 0.005 || meas.trace)) return null;
  if (m.yesBid == null || m.yesAsk == null || m.noAsk == null || f.v2 == null) return null;
  const mid = (m.yesBid + m.yesAsk) / 2;
  if (mid < (book.min_mid ?? 25) || mid > (book.max_mid ?? 75)) return null;
  if (f.v2 > mid - (book.min_gap ?? 5)) return null;
  if (m.noAsk > (book.max_ask ?? 75) || m.noAsk < (book.min_ask ?? 20)) return null;
  // Dec 13 backtest: only fade when NBM expects no measurable rain (amount under 0.01 in) for the rest of the day
  if (book.max_nbm_amt != null && !(f.nbmAmt != null && f.nbmAmt < book.max_nbm_amt)) return null;
  // Dec 16 backtest: don't bet NO when NWS says rain is more likely than not (blocked fades won 11/35, -$92.55; Dec 12 and Dec 15 winter systems)
  if (book.max_nws != null && f.nws != null && f.nws >= book.max_nws) return null;
  return { side: "NO", priceC: m.noAsk, fair: 100 - f.v2, edge: 100 - f.v2 - m.noAsk, limit: m.noAsk,
    why: `YES ${mid}¢ in the 25-75 band with nothing measured, our model ${f.v2}% (NWS ${f.nws ?? "?"}%, NBM ${f.nbm ?? "?"}%${book.max_nbm_amt != null ? `, NBM amount ${(f.nbmAmt ?? 0).toFixed(3)} in` : ""}): the market has overpaid for YES in this band` };
}

// ---- Consensus (Dec 11): every forecast agrees, with amounts to match. Dry consensus came true 98% (41 city-days),
// wet consensus 3 of 4. The market usually knows it already, so it is a guard for the other books and a small paper book.
export function consensus(f, c = {}) {
  if (!f || f.v2 == null || f.nws == null || f.nbm == null || (f.ens == null && !c.ignore_ens)) return null;
  const ens = c.ignore_ens ? null : f.ens;                    // Dec 18: N_consensus_loose ignores the ensemble (least accurate source)
  const amt = Math.max(f.nbmAmt ?? 0, f.hrrrAmt ?? 0);
  if (f.v2 >= (c.wet_v2 ?? 80) && f.nws >= (c.wet_nws ?? 85) && f.nbm >= (c.wet_nbm ?? 70) && (ens == null || ens >= (c.wet_ens ?? 90)) && amt >= (c.wet_amt ?? 0.10)) return "wet";
  if (f.v2 <= (c.dry_v2 ?? 5) && f.nws <= (c.dry_nws ?? 10) && f.nbm <= (c.dry_nbm ?? 10) && (ens == null || ens <= (c.dry_ens ?? 10)) && amt < 0.005) return "dry";
  return null;
}
function consensusBook(book, m, f, meas, isToday) {
  if (isToday && meas && (meas.total >= 0.005 || meas.trace)) return null;
  const k = consensus(f, book);
  if (k === "wet" && m.yesAsk != null && m.yesAsk >= 50 && m.yesAsk <= (book.max_yes_ask ?? 85))
    return { side: "YES", priceC: m.yesAsk, fair: 97, edge: 97 - m.yesAsk, limit: m.yesAsk, why: `wet consensus: our model ${f.v2}%, NWS ${f.nws}%, NBM ${f.nbm}%, ${book.ignore_ens ? "" : `ensemble ${f.ens}%, `}up to ${Math.max(f.nbmAmt ?? 0, f.hrrrAmt ?? 0).toFixed(2)} in; YES only ${m.yesAsk}¢` };
  if (k === "dry" && m.noAsk != null && m.noAsk >= 50 && m.noAsk <= (book.max_no_ask ?? 90))
    return { side: "NO", priceC: m.noAsk, fair: 98, edge: 98 - m.noAsk, limit: m.noAsk, why: `dry consensus: our model ${f.v2}%, NWS ${f.nws}%, NBM ${f.nbm}%, ${book.ignore_ens ? "" : `ensemble ${f.ens}%, `}0.00 in; NO only ${m.noAsk}¢` };
  return null;
}

// ---- Trading like the market's bots (Dec 10): they trade the price swing on radar, not the final result ----
const midOf = m => (m.yesBid + m.yesAsk) / 2;
// K_radar_swing: rain band closing in steadily, nothing measured, YES still cheap -> buy YES, sell into the rise (see swing exit)
function radarSwing(book, m, f, meas, isToday, obs) {
  const rd = obs.radar;
  if (!isToday || !rd || rd.ageMin > 15 || (meas && meas.total >= 0.005) || m.yesAsk == null || m.yesBid == null) return null;
  if (!rd.steady || rd.nearestKm == null || rd.nearestKm > (book.max_km ?? 40) || rd.speedKmh > (book.max_speed_kmh ?? 80) || rd.etaMin == null) return null;
  if (f.hoursLeft * 60 < rd.etaMin + 30) return null;
  if (m.yesAsk < (book.min_ask ?? 5) || m.yesAsk > (book.max_ask ?? 70)) return null;
  return { side: "YES", priceC: m.yesAsk, fair: m.yesAsk, edge: 0, limit: m.yesAsk,
    why: `rain band ${rd.nearestKm} km away, closing steadily at ${rd.speedKmh} km/h (about ${rd.etaMin} min), up to ${rd.max100} dBZ; YES ${m.yesAsk}¢ before the market prices it in` };
}
// K_momentum: YES jumped 10+ cents in the last ~10 minutes with rain on radar nearby and nothing measured -> follow the move
function momentum(book, m, f, meas, isToday, obs) {
  const rd = obs.radar, px = obs.px;
  if (!isToday || !px || px.length < 2 || (meas && meas.total >= 0.005) || m.yesAsk == null || m.yesBid == null) return null;
  const now = px[px.length - 1][0], win = (book.window_min ?? 10) * 60e3;
  const old = px.filter(([t]) => now - t >= win - 3 * 60e3 && now - t <= win + 3 * 60e3)[0];
  if (!old) return null;
  const rise = midOf(m) - (old[1] + old[2]) / 2;
  if (rise < (book.min_rise ?? 10)) return null;
  if (!rd || rd.ageMin > 15 || !(rd.dbzAt >= 20 || (rd.nearestKm != null && rd.nearestKm <= (book.max_km ?? 40)))) return null;
  if (m.yesAsk > (book.max_ask ?? 90)) return null;
  return { side: "YES", priceC: m.yesAsk, fair: m.yesAsk, edge: rise, limit: m.yesAsk,
    why: `YES up ${rise.toFixed(1)}¢ in ${Math.round((now - old[0]) / 60e3)} min with rain ${rd.dbzAt != null ? `over the airport (${rd.dbzAt} dBZ)` : `${rd.nearestKm} km away`}; following the move at ${m.yesAsk}¢` };
}
// L_fade_high: the bots have bid YES to 75-95c on light or unproven rain while our model and NBM stay low -> cheap NO
function fadeHigh(book, m, f, meas, isToday, obs) {
  const rd = obs.radar;
  if (!isToday || !meas || meas.total >= 0.005 || m.yesBid == null || m.yesAsk == null || m.noAsk == null) return null;
  const mid = midOf(m);
  if (mid < (book.min_mid ?? 75) || mid > (book.max_mid ?? 95)) return null;
  if (rd && rd.dbzAt != null && rd.dbzAt >= (book.max_dbz ?? 35)) return null;
  if (f.v2 == null || f.v2 > (book.max_v2 ?? 35) || (f.nbm != null && f.nbm > (book.max_nbm ?? 40))) return null;
  if (m.noAsk < (book.min_ask ?? 4) || m.noAsk > (book.max_ask ?? 25)) return null;
  return { side: "NO", priceC: m.noAsk, fair: 100 - f.v2, edge: 100 - f.v2 - m.noAsk, limit: m.noAsk,
    why: `YES ${mid}¢ with nothing measured, radar ${rd && rd.dbzAt != null ? rd.dbzAt + " dBZ" : "no rain"} over the airport, our model ${f.v2}%, NBM ${f.nbm ?? "?"}%: NO at ${m.noAsk}¢ pays if it ends as a trace` };
}

// O_fade_dry (Dec 11): the market bids YES on light echoes overhead while the air is too dry for rain to reach the gauge
function fadeDry(book, m, f, meas, isToday, obs) {
  if (!isToday || !obs.dryAir || (meas && (meas.total >= 0.005 || meas.trace))) return null;
  if (m.yesBid == null || m.yesAsk == null || m.noAsk == null || f.v2 == null) return null;
  const mid = (m.yesBid + m.yesAsk) / 2, rd = obs.radar;
  if (mid < (book.min_mid ?? 25) || mid > (book.max_mid ?? 90) || f.v2 > mid - (book.min_gap ?? 10)) return null;
  if (rd && rd.dbzAt != null && rd.dbzAt >= (book.max_dbz ?? 35)) return null;
  if (obs.rain && obs.rain.rainNow && obs.rain.intensity !== "light") return null;
  // only when there is rain around to evaporate: echo over the airport, rain within 25 km, or light rain reported (dry air alone is common in December)
  const near = (rd && (rd.dbzAt != null || (rd.nearestKm != null && rd.nearestKm <= (book.near_km ?? 25)))) || (obs.rain && obs.rain.rainNow);
  if (!near) return null;
  if (m.noAsk < (book.min_ask ?? 10) || m.noAsk > (book.max_ask ?? 75)) return null;
  const a = obs.air;
  return { side: "NO", priceC: m.noAsk, fair: 100 - f.v2, edge: 100 - f.v2 - m.noAsk, limit: m.noAsk,
    why: `YES ${mid}¢, nothing measured, dry air ${a.tempC}°C / dew point ${a.dewC}°C${a.cloudBaseFt ? `, clouds from ${a.cloudBaseFt} ft` : ""}, radar ${rd && rd.dbzAt != null ? rd.dbzAt + " dBZ" : "no rain"} over the airport, our model ${f.v2}%: light rain likely evaporates` };
}

// Did a position win, given the official report?
export const wins = (side, cliVal) => side === "YES" ? cliVal > 0.0005 : cliVal <= 0.0005;
export function pnlOf(t, won) {
  const cost = t.contracts * t.priceC / 100;
  return Math.round(((won ? t.contracts - cost : -cost) - t.fee) * 100) / 100;
}

/**
 * Should an open position be sold now? Returns { bidC, why } or null.
 * Holding is worth our fair value; selling gets the bid. Sell when the bid beats our value by a margin,
 * when rain is expected near midnight (timing could go either way), or when a NO is already beaten by measured rain.
 */
export function exitCheck(book, t, m, f, meas, isToday, obs = {}) {
  const ex = book.exit; if (!ex || !m) return null;
  const bid = t.side === "YES" ? m.yesBid : m.noBid;
  if (bid == null || bid <= 0) return null;
  if (ex.kind === "take_profit") {                 // Dec 13: sell once the bid is take_profit_c above what we paid; otherwise hold to the result
    if (bid >= t.priceC + (ex.take_profit_c ?? 12)) return { bidC: bid, why: `take profit: bid ${bid}¢ vs bought ${t.priceC}¢` };
    return null;
  }
  if (ex.kind === "swing") {                       // trade the price move: take profit, cut losses, or get out when the rain goes away
    if (isToday && meas && meas.total >= 0.01) return null;                       // measured: YES will settle at 100, hold
    if (bid >= t.priceC + (ex.take_profit_c ?? 10)) return { bidC: bid, why: `take profit: bid ${bid}¢ vs bought ${t.priceC}¢` };
    const sl = Math.min(ex.stop_loss_c ?? 10, Math.max(2, Math.round(t.priceC * (ex.stop_loss_frac ?? 0.5))));   // cheap entries: half the price (Dec 11: 7c and 14c buys rode to 1c)
    if (bid <= t.priceC - sl) return { bidC: bid, why: `stop loss: bid ${bid}¢ vs bought ${t.priceC}¢` };
    const r = obs.rain, rd = obs.radar;
    if (r && !r.rainNow && (r.minsSince ?? 0) >= 20 && rd && rd.ageMin <= 15 && rd.dbzAt == null && (rd.nearestKm == null || rd.nearestKm >= 15) && rd.etaMin == null)
      return { bidC: bid, why: `rain ended without 0.01 in and radar is clear nearby` };
    if (ex.band_gone && rd && rd.ageMin <= 15 && !(r && r.rainNow) && rd.dbzAt == null && (rd.nearestKm == null || rd.nearestKm > (ex.band_gone_km ?? 60)))
      return { bidC: bid, why: `the rain band passed or faded (nearest rain ${rd.nearestKm ?? "over 150"} km)` };
    return null;
  }
  if (isToday && meas && meas.total >= 0.01) {
    return t.side === "NO" ? { bidC: bid, why: `${meas.total.toFixed(2)} in already measured: NO is beaten, sell what's left` } : null;
  }
  if (!f || f.v2 == null) return null;
  const nws = f.nws ?? f.v2;
  const fair = t.side === "YES" ? (book.use_v2_only ? f.v2 : Math.min(f.v2, nws)) : 100 - (book.use_v2_only ? f.v2 : Math.max(f.v2, nws));
  if (bid >= fair + (ex.margin_pts ?? 5)) return { bidC: bid, why: `bid ${bid}¢ beats our value ${fair}¢ (v2 ${f.v2}%, NWS ${f.nws ?? "?"}%)` };
  if ((f.boundaryPop ?? 0) >= (ex.midnight_risk_pct ?? 40) && f.v2 > 8 && f.v2 < 92)
    return { bidC: bid, why: `rain expected near midnight (${f.boundaryPop}%): timing could go either way` };
  return null;
}

/**
 * Fill a paper BUY against real order-book depth: take the cheapest offers up to limitC, spending at most stake dollars.
 * Returns { contracts, avgC, levels } or null when nothing is available at or below the limit.
 */
export function fillBuy(asks, limitC, stake) {
  let budget = stake * 100, n = 0, spent = 0; const used = [];
  for (const [p, q] of asks || []) {
    if (p > limitC || budget < p) break;
    const take = Math.min(q, Math.floor(budget / p));
    if (take <= 0) break;
    n += take; spent += take * p; budget -= take * p; used.push([p, take]);
  }
  return n ? { contracts: n, avgC: Math.round((spent / n) * 10) / 10, levels: used } : null;
}
/** Fill a paper SELL of n contracts against real bids (best first). Returns { avgC, filled } or null if the book can't take them all. */
export function fillSell(bids, n) {
  let left = n, got = 0;
  for (const [p, q] of bids || []) { const take = Math.min(q, left); got += take * p; left -= take; if (!left) break; }
  return left ? null : { avgC: Math.round((got / n) * 10) / 10, filled: n };
}


// "Possible NO" phone alert (Dec 12). Today's market, nothing measured, no rain falling, NO 50c or less, and either
// (a) YES bid 60c+ with our model and NBM both 15+ points under it and no rain over/within 25 km or moving in, or
// (b) 3 h or less left, YES bid 50c+, no rain within 50 km and nothing moving in. Returns {gap, why} or null.
export function maybeNo(m, f, obs) {
  const rd = obs && obs.radar;
  if (!rd || !(rd.ageMin <= 15) || m.yesBid == null || m.noAsk == null || m.noAsk > 50) return null;
  if (obs.rain && obs.rain.rainNow) return null;
  const fcMax = Math.max(f.v2 ?? 0, f.nbm ?? 0), gap = m.yesBid - fcMax;
  const noneNear = rd.dbzAt == null && (rd.nearestKm == null || rd.nearestKm >= 25) && !(rd.etaMin != null && rd.etaMin < f.hoursLeft * 60);
  const noneWide = noneNear && (rd.nearestKm == null || rd.nearestKm >= 50);
  if (m.yesBid >= 60 && gap >= 15 && noneNear) return { gap, why: "forecast" };
  if (f.hoursLeft <= 3 && m.yesBid >= 50 && noneWide) return { gap, why: "late" };
  return null;
}

// Dec 19 (T_afternoon_trace): after the afternoon official report says T or 0.00, buy NO when nothing more is coming.
// Pittsburgh Dec 18: report "T" at 4 PM, YES still 71c, final 0.00. Afternoon vs final crossed the 0.01 line 0 of 38 times.
/** Dec 21: NO rules fixed in the July-December 2026 history test. Same clock and same forecast run as the test:
 *  evening (01-03Z, the day before, 18Z run or newer) and morning (14-16Z, same day, 12Z run). */
function nbsNo(book, m, f, meas, isToday) {
  const n = f.nbs; if (!n || f.now == null || m.yesBid == null || m.noAsk == null || m.yesAsk == null || m.yesAsk - m.yesBid > 15) return null;
  const h = new Date(f.now).getUTCHours(), age = (f.now - n.run) / 3600e3;
  const eve = !isToday && h >= 1 && h < 4 && age <= 10 && f.hoursToEnd <= 33, morn = isToday && h >= 14 && h < 17 && new Date(n.run).getUTCHours() === 12 && age <= 5;
  if (!((eve && book.evening) || (morn && book.morning)) || (meas && meas.total >= 0.005)) return null;
  if (book.max_p != null && (n.p > book.max_p || n.amt)) return null;
  if (book.min_gap != null && m.yesBid - n.p < book.min_gap) return null;
  if (m.noAsk < book.min_ask || m.noAsk > book.max_ask) return null;
  const fair = Math.round(100 - n.p);
  return { side: "NO", priceC: m.noAsk, fair, edge: fair - m.noAsk, limit: m.noAsk, why: `NBM station forecast ${n.p}% and ${n.amt == null ? "?" : n.amt.toFixed(2)} in for the ${eve ? "day" : "rest of the day"} (run ${new Date(n.run).toISOString().slice(11, 13)}Z); YES bid ${m.yesBid}c, NO ${m.noAsk}c` };
}
function afterTrace(book, m, f, meas, isToday, obs = {}) {
  const p = obs.prelim; if (!isToday || !p || !(p.raw === "T" || p.raw === "0.00")) return null;
  // Dec 21: only a report valid as of 4 PM or later counts (Dec 20 Austin/San Antonio bets used the 7 AM report)
  const am = String(p.asOf || "").match(/^(\d{1,2})(\d{2})\s*(AM|PM)/i);
  if (!am) return null;
  const h24 = (+am[1] % 12) + (am[3].toUpperCase() === "PM" ? 12 : 0);
  if (h24 < (book.min_asof_hour ?? 16)) return null;
  if (meas && meas.total >= 0.02) return null;                       // more than a stray 0.01 on our feeds since: skip
  const rn = obs.rain || {}, rd = obs.radar, nc = obs.nc;
  if (rn.rainNow) return null;
  if (!rd || rd.dbzAt != null || (rd.nearestKm != null && rd.nearestKm < (book.min_km ?? 30))) return null;
  if (nc && nc.pct != null && nc.pct >= (book.max_nc ?? 30)) return null;
  if (Math.max(f.nbmAmt ?? 0, f.hrrrAmt ?? 0) >= 0.01 || (f.nws != null && f.nws >= (book.max_nws ?? 50))) return null;
  if (m.noAsk == null || m.noAsk > (book.max_ask ?? 95) || m.noAsk < (book.min_ask ?? 20)) return null;
  return { side: "NO", priceC: m.noAsk, fair: 96, edge: 96 - m.noAsk, limit: m.noAsk,
    why: `afternoon official report says ${p.raw}${p.asOf ? " (as of " + p.asOf + ")" : ""}; no rain now, nearest ${rd.nearestKm ?? ">150"} km, nowcast ${nc && nc.pct != null ? nc.pct + "%" : "n/a"}, forecasts 0.00 in, NWS ${f.nws ?? "?"}%; NO ${m.noAsk}c` };
}
