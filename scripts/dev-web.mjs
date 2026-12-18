// Lightweight local static dev server that exposes ONLY the public frontend files
// (never .env, server/, .git/, or package.json) and proxies /api/* to the local API.
import { createReadStream, existsSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = Number(process.env.WEB_PORT || 4173);
const apiPort = Number(process.env.PORT || 8787);

const ALLOWED_ROOT_FILES = new Set(["index.html", "app.js", "styles.css"]);
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp"
};

function resolvePublicFile(urlPath) {
  const clean = decodeURIComponent(urlPath.split("?")[0]);
  const rel = clean === "/" ? "index.html" : clean.replace(/^\/+/, "");
  if (rel.includes("..")) return null;
  if (ALLOWED_ROOT_FILES.has(rel)) return path.join(root, rel);
  if (rel.startsWith("assets/")) {
    const full = path.resolve(root, rel);
    if (full.startsWith(path.join(root, "assets") + path.sep)) return full;
  }
  return null;
}

const server = http.createServer((req, res) => {
  if ((req.url || "").startsWith("/api/")) {
    const proxy = http.request(
      { host: "127.0.0.1", port: apiPort, path: req.url, method: req.method, headers: req.headers },
      (upstream) => {
        res.writeHead(upstream.statusCode || 502, upstream.headers);
        upstream.pipe(res);
      }
    );
    proxy.on("error", () => {
      res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ message: "Local API is not running on 127.0.0.1:" + apiPort }));
    });
    req.pipe(proxy);
    return;
  }

  const filePath = resolvePublicFile(req.url || "/");
  if (!filePath || !existsSync(filePath) || !statSync(filePath).isFile()) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-cache" });
  createReadStream(filePath).pipe(res);
});

server.listen(port, "127.0.0.1", () => {
  console.log(`work-manager web listening on http://127.0.0.1:${port} (proxying /api -> 127.0.0.1:${apiPort})`);
});
