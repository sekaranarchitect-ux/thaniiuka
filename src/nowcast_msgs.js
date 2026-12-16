// Phone messages and the live dashboard file built from the radar nowcast (Dec 15).
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { compass, nowcastResults } from "./nowcast.js";
import { localParts, dateKeyOf } from "./util.js";

export const WWW = process.env.WWW_DIR || path.resolve("www");
export const WEB_PORT = +(process.env.WEB_PORT || 8080);
export const dashUrl = cfg => (cfg && cfg.dashboard_url) || `http://198.199.80.112:${WEB_PORT}`;
const tLoc = (t, tz) => new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(new Date(t));
const in2 = x => (x == null ? "?" : x.toFixed(2));

/** One line per upwind / nearby airport reporting precipitation. */
export function nearText(near, max = 3) {
  if (!near) return "Nearby airports: no data.";
  const up = near.rain.filter(x => x.up), other = near.rain.filter(x => !x.up);
  const fmt = x => `${x.id} ${x.km} km ${compass(x.brg)} (${x.intensity} ${x.kind}${x.sinceMin != null && x.sinceMin >= 5 ? `, for ${x.sinceMin} min` : ""})`;
  if (up.length) return `Upwind airports reporting rain now: ${up.slice(0, max).map(fmt).join("; ")}.`;
  if (other.length) return `No upwind airport reports rain; others nearby: ${other.slice(0, 2).map(fmt).join("; ")}.`;
  return `None of the ${near.n} airports within 150 km reports rain right now.`;
}

/** "Rain heading for ..." alert. */
export function nowcastAlert({ c, m, f, meas, obs, now, cfg }) {
  const nc = obs.nc, mo = nc.motion || {}, at = now.getTime() + nc.etaMin * 60e3;
  const trend = nc.trend == null ? "" : nc.trend >= 15 ? ` Rain area growing (+${nc.trend}% in ~10 min).` : nc.trend <= -15 ? ` Rain area shrinking (${nc.trend}% in ~10 min): may weaken before it arrives.` : "";
  const title = `🛰 Rain heading for ${c.city}: ~${nc.etaMin} min`;
  const body =
    `Radar nowcast (NOAA MRMS, ${nc.ageMin} min old): rain moving ${mo.speedKmh ?? "?"} km/h from the ${compass(mo.fromDeg)}, ` +
    `reaching ${c.station} about ${tLoc(at, c.tz)} local (in ${nc.etaMin} min) and lasting about ${nc.durMin} min.` +
    `\nExpected at the airport: ${in2(nc.amtIn)} in. ${nc.pct}% of 9 track variations give 0.01 in or more before ${nc.horizonMin < f.hoursLeft * 60 - 5 ? "3 h from now" : "midnight"}.${trend}` +
    `${mo.src && mo.src !== "tracked" ? ` (Motion from ${mo.src}.)` : ""}` +
    `\n${nearText(obs.near)}` +
    `\nMeasured so far: ${in2(meas ? meas.total : 0)} in${meas && meas.trace ? " (trace)" : ""}.` +
    `\nKalshi YES ${m.yesAsk ?? "?"}¢ to buy (bid ${m.yesBid ?? "?"}¢), NO ${m.noAsk ?? "?"}¢. Forecasts: our model ${f.v2}%, NBM ${f.nbm ?? "?"}%, HRRR ${in2(f.hrrrAmt)} in.` +
    (obs.dryAir ? `\n💨 Dry air (${obs.air.tempC}°C, dew point ${obs.air.dewC}°C): light rain can evaporate before the gauge.` : "") +
    (c.station === "KMCO" ? `\n⚠ Orlando: our feeds cannot see this gauge's amounts.` : "") +
    `\n${f.hoursLeft.toFixed(1)} h left in the market day.\nTracks bend and showers fade; the gauge decides, and a trace settles NO.\nLive: ${dashUrl(cfg)}`;
  return { title, body };
}

const mid = m => (m.yesBid != null && m.yesAsk != null ? (m.yesBid + m.yesAsk) / 2 : null);

/** Daily list of today's cities that are still open (no 0.01 in yet), at the hours in config daily_rundown.hours_ct. */
export async function dailyRundown(cfg, state, seen, now, notify) {
  const dr = cfg.daily_rundown || {}, topic = process.env.NTFY_TOPIC;
  if (dr.enabled === false || !topic || process.env.ALERTS_DISABLE) return;
  const ct = localParts(now, "America/Chicago"), day = dateKeyOf(now, "America/Chicago");
  const hour = (dr.hours_ct || [8, 15]).filter(h => ct.h >= h && ct.h < h + 3).pop();
  if (hour == null) return;
  const key = day + "|" + hour; state.rundown ||= {};
  if (state.rundown[key]) return;
  const today = seen.filter(x => x.isToday && x.m.yesBid != null);
  if (!today.length) return;
  state.rundown[key] = now.toISOString();
  for (const k of Object.keys(state.rundown)) if (now - new Date(k.split("|")[0] + "T12:00:00Z") > 3 * 86400e3) delete state.rundown[k];
  const closed = today.filter(x => x.meas && x.meas.total >= 0.01);
  const open = today.filter(x => !closed.includes(x)).sort((a, b) => mid(b.m) - mid(a.m));
  const play = open.filter(x => mid(x.m) > 5 && mid(x.m) < 95), dry = open.filter(x => mid(x.m) <= 5), wet = open.filter(x => mid(x.m) >= 95);
  const line = x => {
    const nc = x.obs.nc, bits = [`${x.c.city} ${x.m.yesBid}–${x.m.yesAsk}¢`, `model ${x.f.v2}%`, `NBM ${x.f.nbm ?? "?"}%`];
    if (x.obs.rain && x.obs.rain.rainNow) bits.push("🌧 raining now");
    else if (nc && nc.etaMin != null && nc.pct) bits.push(`🛰 rain in ${nc.etaMin} min (${nc.pct}%)`);
    else if (nc && nc.nearestKm != null) bits.push(`nearest rain ${nc.nearestKm} km`);
    if (x.meas && x.meas.trace) bits.push("trace");
    return "• " + bits.join(" · ");
  };
  const body = [
    play.length ? `In play (${play.length}):\n${play.map(line).join("\n")}` : "No market between 6¢ and 94¢ right now.",
    wet.length ? `Priced wet (YES 95¢+), nothing measured yet: ${wet.map(x => x.c.city).join(", ")}.` : "",
    dry.length ? `Priced dry (YES 5¢ or less): ${dry.length} cities${dry.some(x => x.obs.nc && x.obs.nc.etaMin != null) ? `; radar rain heading for ${dry.filter(x => x.obs.nc && x.obs.nc.etaMin != null).map(x => x.c.city).join(", ")}` : ""}.` : "",
    closed.length ? `Already 0.01 in+ (closed): ${closed.map(x => x.c.city).join(", ")}.` : "",
    `Live dashboard (updates every minute): ${dashUrl(cfg)}`
  ].filter(Boolean).join("\n\n");
  await notify(topic, `📋 Open rain markets · ${hour <= 12 ? `${hour} AM` : `${hour - 12} PM`} CT · ${open.length} of ${today.length} open`, body, "default");
}

/** www/nowcast.json: everything the dashboard shows, rewritten every run (not saved to GitHub). */
export function writeDashboard(seen, now, status, nearbyOk) {
  const res = nowcastResults(), rows = [];
  for (const { m, c, f, meas, isToday, obs } of seen) {
    if (!isToday || m.yesBid == null) continue;
    const r = res[c.station], nc = obs.nc;
    rows.push({ city: c.city, st: c.station, tz: c.tz, left: +f.hoursLeft.toFixed(2), yb: m.yesBid, ya: m.yesAsk, na: m.noAsk,
      v2: f.v2, nws: f.nws ?? null, nbm: f.nbm ?? null, hrrr: f.hrrrAmt == null ? null : +f.hrrrAmt.toFixed(2),
      meas: meas ? meas.total : null, hourly: meas ? meas.hourly ?? null : null, trace: !!(meas && meas.trace), disputed: !!(meas && meas.disputed),
      rainNow: obs.rain ? !!obs.rain.rainNow : null, wx: obs.rain && obs.rain.lastPrecipT ? `${obs.rain.intensity} ${obs.rain.kind} ${obs.rain.minsSince} min ago` : null,
      mrms: obs.mrms ? { rate: obs.mrms.rateInHr, est: obs.mrms.estIn } : null,
      dry: obs.air ? { on: !!obs.dryAir, t: obs.air.tempC, td: obs.air.dewC } : null,
      nc: nc ? { eta: nc.etaMin, dur: nc.durMin, amt: nc.amtIn, pct: nc.pct, age: nc.ageMin, hor: nc.horizonMin, km: nc.nearestKm, brg: nc.nearestBrg,
        cover: nc.cover25, trend: nc.trend, sp: nc.motion ? nc.motion.speedKmh : null, from: nc.motion ? nc.motion.fromDeg : null,
        vx: nc.motion ? nc.motion.vx : null, vy: nc.motion ? nc.motion.vy : null, src: nc.motion ? nc.motion.src : null } : null,
      hours: (f.hours || []).map(h => [h.t, h.hrrr, h.nbm, h.nbmPop, h.nws]),
      near: obs.near || null, thumb: r && now - r.t <= 20 * 60e3 ? r.thumb : null,
      lat: r ? r.lat : null, lon: r ? r.lon ?? null : null });
  }
  const frameT = Math.max(0, ...Object.values(res).map(r => r.t || 0));
  const out = { at: now.toISOString(), frameAt: frameT ? new Date(frameT).toISOString() : null, nearby: nearbyOk, sources: { mrms: status.mrms, nowcast: status.nowcast, nearby: status.nearby, kalshi: status.kalshi }, rows };
  fs.mkdirSync(WWW, { recursive: true });
  const tmp = path.join(WWW, "nowcast.json.tmp"); fs.writeFileSync(tmp, JSON.stringify(out)); fs.renameSync(tmp, path.join(WWW, "nowcast.json"));
  status.dashboard = `${rows.length} markets`;
}

/** Start the small dashboard web server (src/web.js) if nothing answers on its port. Server only. */
export async function ensureWeb(status) {
  if (process.env.WEB_DISABLE || process.env.GITHUB_ACTIONS || !process.env.NTFY_TOPIC) return;
  const up = await new Promise(res => { const s = net.connect(WEB_PORT, "127.0.0.1"); s.setTimeout(800); s.on("connect", () => { s.destroy(); res(true); }); s.on("error", () => res(false)); s.on("timeout", () => { s.destroy(); res(false); }); });
  if (up) { status.web = `up on ${WEB_PORT}`; return; }
  try {
    const ch = spawn(process.execPath, [path.resolve("src/web.js")], { detached: true, stdio: "ignore", env: { ...process.env, WWW_DIR: WWW, WEB_PORT: String(WEB_PORT) } });
    ch.unref(); status.web = `started on ${WEB_PORT}`;
  } catch (e) { status.web = "failed: " + e.message; }
}
