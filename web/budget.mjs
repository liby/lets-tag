import { readdirSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { gzipSync } from "node:zlib";
import { parseSync } from "vite";

const SHARE_JS_LIMIT = 9_000;
const assets = readdirSync("dist/_astro");
const scripts = assets.filter((name) => name.endsWith(".js"));

function size(files) {
  return files.reduce((sum, file) => sum + gzipSync(readFileSync("dist/_astro/" + file)).length, 0);
}

function check(label, bytes, limit) {
  console.log(`${label}: ${bytes} / ${limit} bytes (gzip)`);
  if (!bytes || bytes > limit) process.exitCode = 1;
}

const html = readFileSync("dist/index.html", "utf8");
const shell = gzipSync(html).length + size(assets.filter((name) => name.endsWith(".css")));
const initial = new Set(scripts.filter((name) => html.includes("_astro/" + name)));
let main = 0;
for (const name of initial) {
  const code = readFileSync("dist/_astro/" + name, "utf8");
  main += gzipSync(code).length;
  const { staticImports, staticExports } = parseSync(name, code).module;
  for (const { moduleRequest } of [...staticImports, ...staticExports.flatMap((item) => item.entries)]) {
    if (moduleRequest) initial.add(basename(moduleRequest.value));
  }
}
const pow = size(scripts.filter((name) => name.startsWith("pow.worker-")));
const brush = size(assets.filter((name) => name.endsWith(".woff2")));
check("HTML + CSS", shell, 25_000);
check("Main JS", main, 26_000);
check("Share JS", size(scripts.filter((name) => name.startsWith("share."))), SHARE_JS_LIMIT);
check("PoW worker", pow, 1_000);
check("Brush font", brush, 390_000);
check("?uid= first load", shell + main + pow + brush, 460_000);
