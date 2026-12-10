// Phone messages through ntfy (same app you already use). Title and priority go in the address, not headers, so symbols work.
// Every send is also recorded (time, title, ntfy's answer) so delivery problems show up in data/state.json -> notifyLog.
export const notifyLog = [];
export async function notify(topic, title, body, priority = "default") {
  const rec = { at: new Date().toISOString(), title, priority };
  try {
    const qs = `?title=${encodeURIComponent(title)}&priority=${priority}&tags=robot`;
    const r = await fetch("https://ntfy.sh/" + encodeURIComponent(topic) + qs, { method: "POST", body: body.slice(0, 3900) });
    rec.http = r.status;
    try { const j = await r.json(); rec.id = j.id; rec.ntfyTime = j.time; if (j.error) rec.error = j.error; } catch (e) {}
    if (!r.ok) console.error("ntfy refused", r.status);
  } catch (e) { rec.error = e.message; console.error("ntfy failed", e.message); }
  notifyLog.push(rec);
  return rec;
}
