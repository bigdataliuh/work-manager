// Lightweight local static dev server that exposes ONLY the public frontend files
// (never .env, server/, .git/, or package.json) and proxies /api/* to the local API
// (or an optional remote target via API_PROXY_TARGET, e.g. http://47.96.74.166).
import { createReadStream, existsSync, statSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const host = process.env.WEB_HOST || "127.0.0.1";
const port = Number(process.env.WEB_PORT || 4173);
const apiPort = Number(process.env.PORT || 8787);
const rawProxyTarget = (process.env.API_PROXY_TARGET || "").trim();
const proxyTarget = rawProxyTarget ? new URL(rawProxyTarget) : null;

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

function rewriteProxyCookies(setCookieHeader) {
  if (!setCookieHeader) return setCookieHeader;
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  return list.map((cookie) =>
    String(cookie)
      .replace(/;\s*Secure\b/gi, "")
      .replace(/;\s*Domain=[^;]+/gi, "")
      .replace(/;\s*SameSite=None\b/gi, "; SameSite=Lax")
  );
}

const MOBILE_SIMULATOR_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>江苏文创工作台 · 手机端模拟器</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      height: 100%;
      background: #0f172a;
      color: #e2e8f0;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .sim-bar {
      height: 46px;
      padding: 0 16px;
      background: #1e293b;
      border-bottom: 1px solid rgba(255,255,255,0.08);
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-shrink: 0;
      font-size: 12.5px;
    }
    .sim-brand { font-weight: 700; display: flex; align-items: center; gap: 8px; }
    .sim-dot { width: 8px; height: 8px; border-radius: 999px; background: #22c55e; }
    .sim-controls { display: flex; align-items: center; gap: 6px; }
    .sim-btn {
      border: 1px solid rgba(255,255,255,0.14);
      background: rgba(255,255,255,0.06);
      color: #e2e8f0;
      padding: 5px 10px;
      border-radius: 7px;
      font-size: 12px;
      cursor: pointer;
    }
    .sim-btn:hover { background: rgba(255,255,255,0.14); }
    .sim-btn.active { background: #2563eb; border-color: #3b82f6; color: #fff; font-weight: 600; }
    .sim-stage {
      flex: 1;
      min-height: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      overflow: auto;
    }
    .phone-bezel {
      background: #020617;
      border: 10px solid #1e293b;
      border-radius: 42px;
      box-shadow: 0 28px 80px rgba(0,0,0,0.6), 0 0 0 1px rgba(255,255,255,0.12);
      overflow: hidden;
      display: flex;
      flex-direction: column;
      position: relative;
      max-height: calc(100vh - 74px);
      transition: width 0.2s ease, height 0.2s ease;
    }
    .phone-notch {
      height: 24px;
      background: #020617;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .phone-island {
      width: 92px;
      height: 16px;
      border-radius: 999px;
      background: #0f172a;
      border: 1px solid rgba(255,255,255,0.06);
    }
    iframe {
      width: 100%;
      flex: 1;
      border: none;
      background: #f5f6f9;
      display: block;
    }
    .phone-home {
      height: 18px;
      background: #020617;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
    }
    .phone-home-bar {
      width: 112px;
      height: 4px;
      border-radius: 999px;
      background: rgba(255,255,255,0.28);
    }
  </style>
</head>
<body>
  <div class="sim-bar">
    <div class="sim-brand">
      <span class="sim-dot"></span>
      <span>手机端真机模拟器</span>
      <span id="dim-label" style="color:#94a3b8;font-weight:500;">390 × 844 (iPhone 15)</span>
    </div>
    <div class="sim-controls">
      <button class="sim-btn" data-w="375" data-h="667" data-name="iPhone SE">375×667</button>
      <button class="sim-btn active" data-w="390" data-h="844" data-name="iPhone 15">390×844</button>
      <button class="sim-btn" data-w="430" data-h="932" data-name="Pro Max">430×932</button>
      <button class="sim-btn" id="btn-reload">↻ 刷新页面</button>
    </div>
  </div>
  <div class="sim-stage">
    <div id="bezel" class="phone-bezel" style="width: 410px; height: 906px;">
      <div class="phone-notch"><div class="phone-island"></div></div>
      <iframe id="phone-frame" src="/" title="手机端预览"></iframe>
      <div class="phone-home"><div class="phone-home-bar"></div></div>
    </div>
  </div>
  <script>
    const bezel = document.getElementById("bezel");
    const frame = document.getElementById("phone-frame");
    const dimLabel = document.getElementById("dim-label");
    document.querySelectorAll(".sim-btn[data-w]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const w = Number(btn.dataset.w);
        const h = Number(btn.dataset.h);
        bezel.style.width = (w + 20) + "px";
        bezel.style.height = (h + 62) + "px";
        dimLabel.textContent = w + " × " + h + " (" + btn.dataset.name + ")";
        document.querySelectorAll(".sim-btn[data-w]").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
      });
    });
    document.getElementById("btn-reload").addEventListener("click", () => {
      frame.contentWindow.location.reload();
    });
  </script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const cleanUrl = (req.url || "/").split("?")[0];
  if (cleanUrl === "/__mobile") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
    res.end(MOBILE_SIMULATOR_HTML);
    return;
  }

  if ((req.url || "").startsWith("/api/")) {
    const isRemote = Boolean(proxyTarget);
    const transport = proxyTarget?.protocol === "https:" ? https : http;
    const targetHostname = proxyTarget ? proxyTarget.hostname : "127.0.0.1";
    const targetPort = proxyTarget
      ? (proxyTarget.port ? Number(proxyTarget.port) : (proxyTarget.protocol === "https:" ? 443 : 80))
      : apiPort;

    const headers = { ...req.headers };
    if (isRemote && proxyTarget) {
      headers.host = proxyTarget.host;
      if (headers.origin) headers.origin = proxyTarget.origin;
      if (headers.referer) {
        try {
          const parsedRef = new URL(headers.referer);
          headers.referer = `${proxyTarget.origin}${parsedRef.pathname}${parsedRef.search}`;
        } catch {
          headers.referer = proxyTarget.origin + "/";
        }
      }
      delete headers["x-forwarded-host"];
    }

    const proxy = transport.request(
      {
        hostname: targetHostname,
        port: targetPort,
        path: req.url,
        method: req.method,
        headers
      },
      (upstream) => {
        const resHeaders = { ...upstream.headers };
        if (isRemote && resHeaders["set-cookie"]) {
          resHeaders["set-cookie"] = rewriteProxyCookies(resHeaders["set-cookie"]);
        }
        resHeaders["cache-control"] = "no-store";
        const statusCode = upstream.statusCode === 301 ? 302 : (upstream.statusCode || 502);
        res.writeHead(statusCode, resHeaders);
        upstream.pipe(res);
      }
    );
    proxy.on("error", (err) => {
      res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({
        message: isRemote
          ? `Remote API proxy (${proxyTarget.origin}) error: ${err.message}`
          : "Local API is not running on 127.0.0.1:" + apiPort
      }));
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

server.listen(port, host, () => {
  const apiDesc = proxyTarget ? proxyTarget.origin : `127.0.0.1:${apiPort}`;
  console.log(`work-manager web listening on http://${host}:${port} (proxying /api -> ${apiDesc})`);
});
