// Time and network helpers
export const HOUR = 3600e3;
export const MM = 25.4;                       // mm per inch

export function localParts(d, tz) {
  const p = {};
  new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(d).forEach(x => { p[x.type] = x.value; });
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, min: +p.minute };
}
const pad = n => String(n).padStart(2, "0");
export const dateKeyOf = (d, tz) => { const p = localParts(d, tz); return `${p.y}-${pad(p.m)}-${pad(p.d)}`; };
export function addDays(key, n) {
  const [y, m, d] = key.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n, 12));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}
// UTC instant of 00:00 local on a given local date
export function midnightOf(key, tz) {
  const [y, m, d] = key.split("-").map(Number);
  for (let h = 3; h <= 11; h++) {
    const c = new Date(Date.UTC(y, m - 1, d, h));
    const lp = localParts(c, tz);
    if (lp.h === 0 && lp.d === d) return c;
  }
  return new Date(Date.UTC(y, m - 1, d, 5));
}
export const dayWindow = (key, tz) => [midnightOf(key, tz).getTime(), midnightOf(addDays(key, 1), tz).getTime()];
export const fmtCT = d => new Date(d).toLocaleString("en-US", { timeZone: "America/Chicago", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) + " CT";

const UA = process.env.BOT_USER_AGENT || "rain-paper-bot (github actions; paper trading research)";
export async function getJson(url, { tries = 3, timeout = 25000, headers = {} } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeout);
    try {
      const r = await fetch(url, { signal: ctl.signal, headers: { "User-Agent": UA, Accept: "application/geo+json, application/json", ...headers } });
      clearTimeout(t);
      if (r.status === 404) throw Object.assign(new Error("HTTP 404"), { status: 404 });
      if (!r.ok) throw Object.assign(new Error("HTTP " + r.status), { status: r.status });
      return await r.json();
    } catch (e) {
      clearTimeout(t); last = e;
      if (e.status === 404 || e.status === 400) break;
      await new Promise(res => setTimeout(res, 1000 * (i + 1)));
    }
  }
  throw last;
}
// Run fn over items with at most n at a time
export async function pool(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; try { out[k] = await fn(items[k], k); } catch (e) { out[k] = { error: e }; } }
  }));
  return out;
}
