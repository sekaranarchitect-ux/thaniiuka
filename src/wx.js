// Rain-start signal: is precipitation falling at the airport right now, according to any report we have?
// Other traders buy YES as soon as steady rain starts (before the gauge reaches 0.01 in), so the bot needs this too.
// Sources, fastest first: Synoptic (1-minute tips or 5-minute reports with weather), MADIS 5-minute present weather,
// airport hourly/special reports (METAR/SPECI). Orlando's reports have no rain amounts, so this is its only live signal.

// Present-weather groups that mean precipitation at the station (VC = in the vicinity, not at the station: ignored)
const PRECIP = /^(\+|-)?(TS|SH|FZ|BL|DR)?((RA|DZ|SN|SG|PL|GR|GS|UP|IC)+)$/;

/** Parse the present-weather part of a METAR/SPECI (or a MADIS presWx string). */
export function precipOf(text) {
  if (!text) return null;
  let body = String(text).toUpperCase();
  const rmk = body.indexOf(" RMK"); if (rmk >= 0) body = body.slice(0, rmk);
  let best = null;
  for (const tok of body.split(/\s+/)) {
    if (/^VC/.test(tok) || tok.length > 12) continue;
    const m = PRECIP.exec(tok); if (!m) continue;
    const kinds = m[3];
    const kind = /TS/.test(m[2] || "") ? "storm" : /(SN|SG|PL|IC|GS|GR)/.test(kinds) && /RA|DZ/.test(kinds) ? "mix" : /(SN|SG|PL|IC)/.test(kinds) ? "snow"
      : /RA/.test(kinds) ? "rain" : /DZ/.test(kinds) ? "drizzle" : "rain";          // UP (unknown precip) counts as rain
    const intensity = m[1] === "+" ? "heavy" : m[1] === "-" ? "light" : "moderate";
    const rank = { light: 1, moderate: 2, heavy: 3 }[intensity] + (kind === "storm" ? 1 : 0);
    if (!best || rank > best.rank) best = { kind, intensity, rank, token: tok };
  }
  return best;
}

/** Plain-words weather ("Light Rain", "Thunderstorm", "Drizzle") as Synoptic's weather_summary/condition fields give it. */
export function precipWords(text) {
  if (!text) return null;
  const t = String(text).toLowerCase();
  if (/vicinity|distant|nearby|ended|no precip|virga/.test(t)) return null;
  const kind = /thunder/.test(t) ? "storm" : /snow|sleet|ice pellet|flurr/.test(t) ? "snow" : /drizzle/.test(t) ? "drizzle" : /rain|shower/.test(t) ? "rain" : null;
  if (!kind) return null;
  const intensity = /heavy/.test(t) ? "heavy" : /light/.test(t) ? "light" : "moderate";
  return { kind, intensity, rank: { light: 1, moderate: 2, heavy: 3 }[intensity] + (kind === "storm" ? 1 : 0), token: text };
}

/**
 * Combine every source into one view for a city's market day.
 * metarList: [{obsTime(s), rawOb}], hfRecs: {key: [obs, rcv, acc, wx, dd, seen]}, synRecs: {sec: {t, metar?, weather_*?, precip_accum_one_minute?}}
 * Returns { rainNow, intensity, kind, lastPrecipT, firstPrecipT, lastReportT, src, minsSince } (times in ms)
 */
export function rainState({ metarList, hfRecs, synRecs }, startMs, nowMs) {
  const ev = [];   // {t, p (precip object or null), src}
  for (const r of metarList || []) {
    const t = (r.obsTime || 0) * 1000; if (t <= startMs || t > nowMs + 120e3) continue;
    ev.push({ t, p: precipOf(r.rawOb), src: /^SPECI/.test(r.rawOb || "") ? "special report" : "hourly report" });
  }
  for (const r of Object.values(hfRecs || {})) {
    const t = r[0] * 1000; if (t <= startMs || t > nowMs + 120e3) continue;
    ev.push({ t, p: precipOf(r[3]), src: "MADIS 5-min" });
  }
  for (const r of Object.values(synRecs || {})) {
    const t = r.t * 1000; if (t <= startMs || t > nowMs + 120e3) continue;
    let p = null;
    // skip remarks fields: "SHRA DSNT" (distant showers) or "VCSH" there is not rain at the airport (Dec 11 San Antonio false alarm)
    for (const k of Object.keys(r)) if (/metar|weather|wx/i.test(k) && !/remark|rmk/i.test(k) && typeof r[k] === "string") {
      const q = precipOf(r[k]) || (/summary|condition/i.test(k) ? precipWords(r[k]) : null);       // Dec 11 Austin: "Light Rain" in plain words
      if (q && (!p || q.rank > p.rank)) p = q;
    }
    if (!p && r.precip_accum_one_minute > 0) p = { kind: "rain", intensity: r.precip_accum_one_minute >= 0.01 ? "moderate" : "light", rank: 2, token: "gauge tip" };
    const hasWx = p || Object.keys(r).some(k => /metar|weather|wx/i.test(k)) || "precip_accum_one_minute" in r;
    if (hasWx) ev.push({ t, p, src: "Synoptic" });
  }
  if (!ev.length) return null;
  ev.sort((a, b) => a.t - b.t);
  const wet = ev.filter(e => e.p);
  const last = ev[ev.length - 1], lastWet = wet[wet.length - 1] || null;
  // raining now = the newest report from the fastest source that has reported in the last 25 minutes shows precipitation,
  // or any report in the last 15 minutes does
  const recent = ev.filter(e => nowMs - e.t <= 25 * 60e3);
  // (or, where only hourly reports exist, the newest report of all shows precipitation and is under 70 minutes old)
  const rainNow = recent.length ? (recent[recent.length - 1].p != null || recent.some(e => e.p && nowMs - e.t <= 15 * 60e3))
    : (last.p != null && nowMs - last.t <= 70 * 60e3);
  const win = wet.filter(e => nowMs - e.t <= 30 * 60e3);
  const top = win.reduce((a, e) => (!a || e.p.rank > a.p.rank ? e : a), null) || lastWet;
  return {
    rainNow, lastPrecipT: lastWet ? lastWet.t : null, firstPrecipT: wet.length ? wet[0].t : null, lastReportT: last.t,
    intensity: top ? top.p.intensity : null, kind: top ? top.p.kind : null, src: rainNow && top ? top.src : lastWet ? lastWet.src : last.src,
    minsSince: lastWet ? Math.round((nowMs - lastWet.t) / 60e3) : null, reports: ev.length
  };
}

/**
 * Temperature, dew point and cloud height from an airport report (METAR/SPECI).
 * Dry air under a high cloud base often evaporates light rain before it reaches the gauge (virga):
 * Dec 11 College Station had a band overhead at 18 C / dew point 3 C, clouds at 11,000 ft, and nothing at the ground.
 */
export function airOf(raw) {
  if (!raw) return null;
  const body = String(raw).toUpperCase().split(" RMK")[0];
  const td = /\s(M?\d{2})\/(M?\d{2})?(\s|$)/.exec(body);
  const n = x => (x == null ? null : x[0] === "M" ? -Number(x.slice(1)) : Number(x));
  // precise tenths from the T group in the remarks when present (T01780028 = 17.8 / 2.8)
  const tg = /\sT([01])(\d{3})([01])(\d{3})/.exec(String(raw).toUpperCase());
  let t = td ? n(td[1]) : null, d = td ? n(td[2]) : null;
  if (tg) { t = (tg[1] === "1" ? -1 : 1) * Number(tg[2]) / 10; d = (tg[3] === "1" ? -1 : 1) * Number(tg[4]) / 10; }
  const layers = [...body.matchAll(/\s(FEW|SCT|BKN|OVC|VV)(\d{3})/g)].map(x => ({ cover: x[1], ft: Number(x[2]) * 100 }));
  const base = layers.length ? Math.min(...layers.map(l => l.ft)) : null;
  const ceil = layers.filter(l => l.cover === "BKN" || l.cover === "OVC" || l.cover === "VV").map(l => l.ft);
  if (t == null && base == null) return null;
  return { tempC: t, dewC: d, dewDep: t != null && d != null ? Math.round((t - d) * 10) / 10 : null, cloudBaseFt: base, ceilingFt: ceil.length ? Math.min(...ceil) : null, clear: /\s(CLR|SKC)(\s|$)/.test(body) };
}
/** Dry air: 8+ C between temperature and dew point, and no cloud below 5,000 ft. */
export const isDryAir = a => !!a && a.dewDep != null && a.dewDep >= 8 && (a.cloudBaseFt == null || a.cloudBaseFt >= 5000);
