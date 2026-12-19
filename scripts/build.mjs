// Production build for the static frontend bundle.
// - minifies and bundles React in production mode
// - rewrites the cache-busting query in index.html to a content hash
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const root = new URL("..", import.meta.url);
const file = (name) => new URL(name, root);

await build({
  entryPoints: [file("src/app.jsx").pathname.replace(/^\/([A-Za-z]:)/, "$1")],
  bundle: true,
  format: "iife",
  platform: "browser",
  target: ["es2020"],
  minify: true,
  legalComments: "none",
  define: { "process.env.NODE_ENV": '"production"' },
  outfile: file("app.js").pathname.replace(/^\/([A-Za-z]:)/, "$1"),
  logLevel: "info",
});

const hashOf = (name) =>
  createHash("sha256").update(readFileSync(file(name))).digest("hex").slice(0, 10);

const indexPath = file("index.html");
const html = readFileSync(indexPath, "utf8");
const next = html
  .replace(/(\.\/assets\/favicon\.png)(\?v=[^"]*)?"/g, `$1?v=${hashOf("assets/favicon.png")}"`)
  .replace(/(\.\/styles\.css)(\?v=[^"]*)?"/, `$1?v=${hashOf("styles.css")}"`)
  .replace(/(\.\/app\.js)(\?v=[^"]*)?"/, `$1?v=${hashOf("app.js")}"`);

if (next !== html) {
  writeFileSync(indexPath, next);
  console.log("index.html asset versions updated");
}
