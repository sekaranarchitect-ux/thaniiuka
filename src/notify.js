// Phone messages through ntfy (same app you already use). Title and priority go in the address, not headers, so symbols work.
import dns from "node:dns";
import https from "node:https";
// ntfy's free limit is counted per address; over IPv6 it is counted for a whole block shared with other DigitalOcean
// servers (Dec 10: "daily message quota reached" after 3 messages). So messages always go out over the Droplet's own IPv4.
function postIPv4(url, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: "POST", family: 4, lookup: (h, o, cb) => dns.lookup(h, { ...o, family: 4 }, cb), timeout: 20000 }, res => {
      let d = ""; res.on("data", c => { d += c; }); res.on("end", () => resolve({ status: res.statusCode, text: d }));
    });
    req.on("error", reject); req.on("timeout", () => req.destroy(new Error("timeout")));
    req.end(body);
  });
}
// Every send is also recorded (time, title, ntfy's answer) so delivery problems show up in data/state.json -> notifyLog.
export const notifyLog = [];
export async function notify(topic, title, body, priority = "default") {
  const rec = { at: new Date().toISOString(), title, priority };
  try {
    const qs = `?title=${encodeURIComponent(title)}&priority=${priority}&tags=robot`;
    const url = "https://ntfy.sh/" + encodeURIComponent(topic) + qs, data = body.slice(0, 3900);
    let r;
    if (globalThis.fetch && globalThis.fetch.name !== "fetch") {            // tests replace fetch: keep using it there
      const x = await fetch(url, { method: "POST", body: data }); r = { status: x.status, text: await x.text() };
    } else r = await postIPv4(url, data);
    rec.http = r.status; rec.via = "IPv4";
    try { const j = JSON.parse(r.text); rec.id = j.id; rec.ntfyTime = j.time; if (j.error) rec.error = j.error; } catch (e) {}
    if (r.status >= 300) console.error("ntfy refused", r.status);
  } catch (e) { rec.error = e.message; console.error("ntfy failed", e.message); }
  notifyLog.push(rec);
  return rec;
}
