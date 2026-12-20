// Dec 20: snow watch for places with no Kalshi market (prediction only, never traded). Config "snow_watch":
//   { enabled, places: [{ name, station, lat, lon, tz }], forecast_ct: 7, send_now: "<id>" }
// Phone: ❄️ snow started / ☀️ snow stopped at the airport (airport reports), and a daily snow outlook (Open-Meteo daily
// snowfall, 16 days; first 7 days by day plus the week-2 total). Writes data/snowwatch.json (forecast summary) for the chat.
import fs from "node:fs";
import path from "node:path";
import { notify as defaultNotify } from "./notify.js";

const CM_IN = 0.3937;
const hourCT = now => +new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hourCycle: "h23" }).format(now);
const dateCT = now => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(now);

// Snow in a report's present weather (before the remarks): SN, SHSN, -SN, +SN, BLSN, DRSN, RASN, SNRA, FZRA is not snow.
export function snowIn(raw) {
  const body = String(raw || "").split(" RMK")[0];
  const m = body.match(/(?:^|\s)([-+]|VC)?(SH|BL|DR|TS)?(?:RA|DZ)?(SN|SG|PL|GS)(?:RA|DZ)?(?=\s|$)/);
  if (!m || m[1] === "VC") return null;
  const inten = m[1] === "-" ? "light" : m[1] === "+" ? "heavy" : "moderate";
  const kind = m[3] === "SN" ? (m[2] === "BL" || m[2] === "DR" ? "blowing snow" : m[2] === "SH" ? "snow showers" : "snow") : m[3] === "PL" ? "ice pellets" : m[3] === "GS" ? "snow pellets" : "snow grains";
  return { inten, kind };
}
// Snow depth on the ground (remark 4/sss, inches), reported a few times a day
export const snowDepth = raw => { const m = String(raw || "").match(/\s4\/(\d{3})(?:\s|$)/); return m ? +m[1] : null; };

async function getJson(url, f = fetch) { const r = await f(url, { headers: { "User-Agent": "thaniiuka rain bot (paper trading)" } }); if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); }

export function outlookLines(p, daily) {
  const d = daily.time.map((t, i) => ({ t, cm: daily.snowfall_sum[i] ?? 0, pp: daily.precipitation_probability_max ? daily.precipitation_probability_max[i] : null, hi: daily.temperature_2m_max[i], lo: daily.temperature_2m_min[i] }));
  const wk1 = d.slice(0, 7), wk2 = d.slice(7, 14), sum = a => a.reduce((s, x) => s + (x.cm || 0), 0) * CM_IN;
  const day = x => new Date(x.t + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
  const lines = wk1.map(x => `${day(x)}: ${x.cm * CM_IN >= 0.05 ? (x.cm * CM_IN).toFixed(1) + " in" : "–"}${x.pp != null ? ` (${x.pp}%)` : ""}, ${Math.round(x.lo * 9 / 5 + 32)}–${Math.round(x.hi * 9 / 5 + 32)}°F`);
  const snowy2 = wk2.filter(x => x.cm * CM_IN >= 0.3).map(day);
  return { wk1: +sum(wk1).toFixed(1), wk2: +sum(wk2).toFixed(1), lines, snowy2, days: d };
}

export async function snowWatch({ state, cfg, now, notify = defaultNotify, fetchFn = fetch, dataDir = "data" }) {
  const sw = cfg.snow_watch, topic = process.env.NTFY_TOPIC;
  if (!sw || !sw.enabled || !(sw.places || []).length) return;
  const S = state.snow ||= { at: {}, last: 0 };
  const places = sw.places;

  // 1. airport reports every 5 minutes: snow start / stop
  if (now - (S.last || 0) >= 5 * 60e3) {
    S.last = now.getTime();
    const ids = places.map(p => p.station).join(",");
    const list = await getJson(`https://aviationweather.gov/api/data/metar?ids=${ids}&hours=2&format=json`, fetchFn);
    for (const p of places) {
      const reps = (list || []).filter(r => r.icaoId === p.station).sort((a, b) => b.obsTime - a.obsTime);
      if (!reps.length) continue;
      const st = S.at[p.station] ||= { snowing: false, since: null, lastSnowT: null, depth: null };
      const newest = reps[0], sn = snowIn(newest.rawOb), dep = reps.map(r => snowDepth(r.rawOb)).find(v => v != null);
      if (dep != null) st.depth = dep;
      if (sn) st.lastSnowT = newest.obsTime * 1000;
      const tLoc = t => new Intl.DateTimeFormat("en-US", { timeZone: p.tz, hour: "numeric", minute: "2-digit" }).format(new Date(t));
      if (sn && !st.snowing) {
        st.snowing = true; st.since = newest.obsTime * 1000;
        if (topic) await notify(topic, `❄️ Snow at ${p.name}: ${sn.inten} ${sn.kind}`, `${p.station} reported ${sn.inten} ${sn.kind} at ${tLoc(st.since)} local.${st.depth != null ? ` Snow on the ground: ${st.depth} in.` : ""}\nReport: ${newest.rawOb}\n(Prediction only: no Kalshi market for ${p.name}.)`, "default");
      } else if (!sn && st.snowing && st.lastSnowT && now - st.lastSnowT >= 60 * 60e3) {
        st.snowing = false;
        if (topic) await notify(topic, `☀️ Snow stopped at ${p.name}`, `No snow reported at ${p.station} since ${tLoc(st.lastSnowT)} local (snow began ${tLoc(st.since)}).${st.depth != null ? ` Snow on the ground: ${st.depth} in.` : ""}`, "default");
      }
    }
  }

  // 2. daily outlook (and once on request): Open-Meteo daily snowfall for 16 days
  const fh = sw.forecast_ct ?? 7, today = dateCT(now), sendNow = sw.send_now && S.sentNow !== sw.send_now;
  if ((hourCT(now) === fh && S.outlookDay !== today) || sendNow || !S.outlookAt || now - new Date(S.outlookAt) > 6 * 3600e3) {
    const out = {};
    for (const p of places) {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${p.lat}&longitude=${p.lon}&daily=snowfall_sum,precipitation_probability_max,temperature_2m_max,temperature_2m_min&timezone=${encodeURIComponent(p.tz)}&forecast_days=16`;
      try { const j = await getJson(url, fetchFn); out[p.name] = { station: p.station, ...outlookLines(p, j.daily) }; } catch (e) { out[p.name] = { error: e.message }; }
    }
    S.outlookAt = now.toISOString();
    try { fs.writeFileSync(path.join(dataDir, "snowwatch.json"), JSON.stringify({ at: now.toISOString(), source: "Open-Meteo best-match forecast (daily snowfall, 16 days)", places: out, airports: S.at }, null, 1)); } catch (e) {}
    if ((hourCT(now) === fh && S.outlookDay !== today) || sendNow) {
      if (!sendNow) S.outlookDay = today; else S.sentNow = sw.send_now;
      const body = Object.entries(out).map(([name, o]) => o.error ? `${name}: forecast unavailable (${o.error})` :
        `${name}: next 7 days ${o.wk1} in, week 2 about ${o.wk2} in${o.snowy2.length ? ` (snowiest: ${o.snowy2.join(", ")})` : ""}\n` + o.lines.join("\n")).join("\n\n");
      if (topic) await notify(topic, `❄️ Snow outlook: ${Object.entries(out).map(([n, o]) => `${n} ${o.wk1 ?? "?"} in`).join(", ")} (7 days)`, body + "\n\nSnowfall is a model estimate at the town/airport point (not the ski mountain). Week 2 is low confidence.", "default");
    }
  }
}
