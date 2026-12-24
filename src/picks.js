// Dec 16: "picks" phone messages for manual trading. Copies what the proven paper books do:
//   🎯 BUY  when one of cfg.picks.books opens a trade (one message per city-day-side, buy limit = bot price + slippage)
//   💰 SELL when the take-profit book sells that city-day-side
//   📋 morning list of open picks with current prices
// Picks made during quiet hours (Central time) wait for the morning list.
import { notify as defaultNotify } from "./notify.js";

const hourCT = now => +new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", hour: "numeric", hourCycle: "h23" }).format(now);
const dateCT = now => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago" }).format(now);
const dayLabel = (d, today) => {
  const diff = Math.round((Date.parse(d + "T12:00:00Z") - Date.parse(today + "T12:00:00Z")) / 86400e3);
  const wd = new Date(d + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
  return diff === 0 ? `today (${wd})` : diff === 1 ? `tomorrow (${wd})` : wd;
};
// current prices for our side: bid we could sell at, ask we would pay
export function sidePrices(m, side) {
  if (!m) return {};
  return side === "YES" ? { bid: m.yesBid, ask: m.yesAsk } : { bid: m.yesAsk != null ? 100 - m.yesAsk : null, ask: m.noAsk ?? (m.yesBid != null ? 100 - m.yesBid : null) };
}

export async function pickMessages({ state, cfg, fresh, sold, settled = [], seenBy, now, notify = defaultNotify }) {
  const pc = cfg.picks, topic = process.env.NTFY_TOPIC;
  if (!pc || !pc.enabled || !topic) return;
  const skip = new Set(pc.skip_cities || []);                // Dec 17: cities whose gauge is in doubt (Miami)
  const books = new Set(pc.books || []), tpBooks = new Set(pc.take_profit_books || []);
  const [q0, q1] = pc.quiet_ct || [22, 7], h = hourCT(now), quiet = q0 > q1 ? (h >= q0 || h < q1) : (h >= q0 && h < q1);
  const today = dateCT(now), slip = pc.slippage_c ?? 2, stake = pc.stake_usd ?? 5;
  const P = state.picks ||= {};

  // 1. new picks from fresh trades
  const newOnes = [];
  for (const t of fresh) {
    if (!books.has(t.book) || skip.has(t.city)) continue;
    const key = `${t.city}|${t.market_date}|${t.side}`;
    const p = P[key];
    if (t.resting) continue;                                   // second half of a split order: the pick already told you
    if (p) { if (!p.books.includes(t.book)) p.books.push(t.book); if (t.restingLimitC) p.limit2 = t.restingLimitC; continue; }
    const tp = cfg.books[t.book] && cfg.books[t.book].exit && cfg.books[t.book].exit.kind === "take_profit" ? (cfg.books[t.book].exit.take_profit_c ?? 12) : null;
    P[key] = { city: t.city, date: t.market_date, side: t.side, priceC: t.priceC, limit: Math.min(97, t.priceC + slip), books: [t.book],
      target: tp != null ? t.priceC + tp : null, limit2: t.restingLimitC || null, why: t.why, opened: now.toISOString(), sent: false };
    newOnes.push(key);
  }
  const buyLine = p => `${p.side === "YES" ? "🟢" : "🔴"} ${p.city} ${dayLabel(p.date, today)}: buy ${p.side} at ≤${p.limit}¢` +
    (p.limit2 ? ` (half now), and a limit for the other half at ${p.limit2}¢ until the evening before` : "") +
    (p.target ? `, sell at ${p.target}¢ or more` : ", hold to the result");
  if (newOnes.length && !quiet) {
    for (const key of newOnes) {
      const p = P[key]; p.sent = true;
      await notify(topic, `🎯 BUY ${p.side}: ${p.city} at ≤${p.limit}¢ (${dayLabel(p.date, today)})`,
        `${buyLine(p)}.\nWhy: ${String(p.why || "").slice(0, 300)}\nBooks: ${p.books.join(", ")}. Suggested stake $${stake}. Don't pay more than ${p.limit}¢; the edge goes as the price rises.\n` +
        (p.target ? `I'll send 💰 SELL when the bid reaches ${p.target}¢.` : `This book holds to the official result (no sell message).`), "high");
    }
  }

  // 2. sell signals from the take-profit book
  for (const t of sold) {
    if (!tpBooks.has(t.book)) continue;
    const p = P[`${t.city}|${t.market_date}|${t.side}`];
    if (!p || p.soldSent) continue;
    p.soldSent = now.toISOString(); p.soldAt = t.sold_bidC;
    if (quiet) { p.sellQueued = true; continue; }
    const gain = Math.round((t.sold_bidC - p.priceC) / p.priceC * stake * 100) / 100;
    await notify(topic, `💰 SELL ${p.side}: ${p.city} now at ${t.sold_bidC}¢ (bought ${p.priceC}¢)`,
      `${p.city} ${dayLabel(p.date, today)}: the ${p.side} bid is ${t.sold_bidC}¢. Selling locks in about +$${gain.toFixed(2)} per $${stake} (before fees). ${t.sell_why}.\n` +
      `Holding instead pays 100¢ if ${p.side === "NO" ? "it stays under 0.01 in" : "0.01 in is measured"}, but can lose everything.`, "high");
  }

  // 3. results (once per pick)
  for (const t of settled) {
    const p = P[`${t.city}|${t.market_date}|${t.side}`];
    if (p && !p.result) p.result = t.status === "partial" ? "partial" : t.status === "won" ? "won" : "lost";
  }

  // 4. morning list (once a day at cfg.picks.morning_ct, default 7), only picks from the books currently in cfg.picks.books.
  //    cfg.picks.send_now = "<id>": send the list once right away, first adding open trades of those books as picks (Dec 17).
  const mh = pc.morning_ct ?? 7, sendNow = pc.send_now && state.picksSendNow !== pc.send_now;
  if (sendNow) {
    state.picksSendNow = pc.send_now;
    for (const t of state.trades || []) {
      if (t.status !== "open" || !books.has(t.book) || t.market_date < today) continue;
      const key = `${t.city}|${t.market_date}|${t.side}`;
      if (P[key]) { if (!P[key].books.includes(t.book)) P[key].books.push(t.book); continue; }
      P[key] = { city: t.city, date: t.market_date, side: t.side, priceC: t.priceC, limit: Math.min(97, t.priceC + slip), books: [t.book], target: null, why: t.why, opened: t.opened_utc || now.toISOString(), sent: true };
    }
  }
  if ((h === mh && state.picksMorning !== today) || sendNow) {
    if (!sendNow) state.picksMorning = today;
    const open = Object.entries(P).filter(([, p]) => p.date >= today && !p.result && !skip.has(p.city) && p.books.some(b => books.has(b))).sort((a, b) => a[1].date.localeCompare(b[1].date));
    const lines = open.map(([key, p]) => {
      const x = seenBy[p.city + "|" + p.date], { bid, ask } = sidePrices(x && x.m, p.side);
      const meas = x && x.meas && x.meas.total >= 0.01;
      let act;
      if (p.side === "NO" && meas) act = "0.01 in measured, lost";
      else if (p.soldSent) act = `sell signal at ${p.soldAt}¢ (${new Date(p.soldSent).toLocaleTimeString("en-US", { timeZone: "America/Chicago", hour: "numeric", minute: "2-digit" })} CT); bid now ${bid ?? "?"}¢`;
      else if (p.target && bid != null && bid >= p.target) act = `SELL now at ${bid}¢ (target ${p.target}¢)`;
      else if (ask != null && ask <= p.limit) act = `still buyable: ask ${ask}¢ (limit ${p.limit}¢)${p.limit2 ? `, other half limit ${p.limit2}¢` : ""}${p.target ? `, sell at ${p.target}¢+` : ", hold"}`;
      else act = `ask now ${ask ?? "?"}¢, above the ${p.limit}¢ limit: don't chase${p.target ? `; holders sell at ${p.target}¢+` : ""}`;
      return `${p.side === "YES" ? "🟢" : "🔴"} ${p.city} ${dayLabel(p.date, today)} ${p.side} (bot paid ${p.priceC}¢): ${act}`;
    });
    if (lines.length || sendNow) await notify(topic, `📋 ${sendNow ? "Picks now" : "Picks this morning"}: ${lines.length} open`, (lines.length ? lines.join("\n") : "No open picks from these books right now. New ones come as 🎯 BUY messages.") + `\n\nSuggested stake $${stake} each. Paper books copied: ${[...books].join(", ")}.`, "default");
    for (const [, p] of open) p.sent = true;
  }

  // tidy: drop picks more than 3 days old
  for (const [key, p] of Object.entries(P)) if (Date.parse(p.date + "T12:00:00Z") < now - 3 * 86400e3) delete P[key];
}
