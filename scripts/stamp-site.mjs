#!/usr/bin/env node
/**
 * Stamps a staged static site directory (e.g. `_site/`) with a per-deploy
 * cache-busting `?v=<sha>` query parameter on `index.html` assets AND every
 * relative ES module `.js` import in `src/`, so browsers NEVER serve a stale
 * cached ES module across GitHub Pages deploys (where `max-age=600` applies).
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const STATIC_IMPORT_RE = /(from\s+["'])(\.\.?\/[^"']+?\.js)(?:\?[^"']*)?(["'])/g;
const SIDE_EFFECT_IMPORT_RE = /(import\s+["'])(\.\.?\/[^"']+?\.js)(?:\?[^"']*)?(["'])/g;
const DYNAMIC_IMPORT_RE = /(import\s*\(\s*["'])(\.\.?\/[^"']+?\.js)(?:\?[^"']*)?(["']\s*\))/g;

export function stampJsSource(source, version) {
  const v = encodeURIComponent(String(version));
  return String(source)
    .replace(STATIC_IMPORT_RE, `$1$2?v=${v}$3`)
    .replace(SIDE_EFFECT_IMPORT_RE, `$1$2?v=${v}$3`)
    .replace(DYNAMIC_IMPORT_RE, `$1$2?v=${v}$3`);
}

export function stampIndexHtml(html, version) {
  const v = encodeURIComponent(String(version));
  return String(html)
    .replace(/(href=["']styles\/[^"']+?\.css)(?:\?[^"']*)?(["'])/g, `$1?v=${v}$2`)
    .replace(/(src=["']config\.js)(?:\?[^"']*)?(["'])/g, `$1?v=${v}$2`)
    .replace(/(src=["']src\/main\.js)(?:\?[^"']*)?(["'])/g, `$1?v=${v}$2`);
}

function walkJsFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkJsFiles(full, out);
    else if (name.endsWith(".js")) out.push(full);
  }
  return out;
}

export function stampSite(siteDir, version) {
  const root = resolve(siteDir);
  const indexPath = join(root, "index.html");
  writeFileSync(indexPath, stampIndexHtml(readFileSync(indexPath, "utf8"), version), "utf8");

  const srcDir = join(root, "src");
  const jsFiles = walkJsFiles(srcDir);
  for (const file of jsFiles) {
    const next = stampJsSource(readFileSync(file, "utf8"), version);
    writeFileSync(file, next, "utf8");
  }
  return { version, jsCount: jsFiles.length };
}

const argv1 = process.argv[1] || "";
if (argv1 && (import.meta.url === `file:///${argv1.replace(/\\/g, "/")}` || argv1.endsWith("stamp-site.mjs"))) {
  const siteDir = process.argv[2] || "_site";
  const rawVer = process.argv[3] || process.env.GITHUB_SHA || String(Date.now());
  const ver = rawVer.slice(0, 10);
  const result = stampSite(siteDir, ver);
  console.log(`Stamped ${siteDir} with v=${result.version} (${result.jsCount} JS modules)`);
}
