// Tiny web server for the live dashboard (started by the bot when nothing answers on WEB_PORT, default 8080).
// Serves only two things: the page (web/index.html) and the live data (www/nowcast.json). Read-only, no other files.
// It stops by itself after 6 hours so code updates pulled from GitHub take effect; the bot starts it again within a minute.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WWW = process.env.WWW_DIR || path.join(ROOT, "www"), PORT = +(process.env.WEB_PORT || 8080);
const FILES = { "/": [path.join(ROOT, "web", "index.html"), "text/html; charset=utf-8"], "/index.html": [path.join(ROOT, "web", "index.html"), "text/html; charset=utf-8"],
  "/nowcast.json": [path.join(WWW, "nowcast.json"), "application/json"] };

const server = http.createServer((req, res) => {
  const f = FILES[(req.url || "/").split("?")[0]];
  if (!f || !["GET", "HEAD"].includes(req.method)) { res.writeHead(404, { "Content-Type": "text/plain" }); return res.end("not found"); }
  fs.readFile(f[0], (err, buf) => {
    if (err) { res.writeHead(503, { "Content-Type": "text/plain" }); return res.end("not ready yet"); }
    res.writeHead(200, { "Content-Type": f[1], "Cache-Control": "no-store", "Access-Control-Allow-Origin": "*", "X-Content-Type-Options": "nosniff" });
    res.end(req.method === "HEAD" ? undefined : buf);
  });
});
server.on("error", () => process.exit(0));                 // port taken: another copy is already running
server.listen(PORT, "0.0.0.0");
setTimeout(() => process.exit(0), 6 * 3600e3).unref();
