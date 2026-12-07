// Phone messages through ntfy (same app you already use). Title and priority go in the address, not headers, so symbols work.
export async function notify(topic, title, body, priority = "default") {
  try {
    const qs = `?title=${encodeURIComponent(title)}&priority=${priority}&tags=robot`;
    const r = await fetch("https://ntfy.sh/" + encodeURIComponent(topic) + qs, { method: "POST", body: body.slice(0, 3900) });
    if (!r.ok) console.error("ntfy refused", r.status);
  } catch (e) { console.error("ntfy failed", e.message); }
}
