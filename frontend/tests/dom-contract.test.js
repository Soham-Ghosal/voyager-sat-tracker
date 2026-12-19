import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(frontendRoot, "index.html"), "utf8");
const domJs = fs.readFileSync(path.join(frontendRoot, "src", "ui", "dom.js"), "utf8");
const mainJs = fs.readFileSync(path.join(frontendRoot, "src", "main.js"), "utf8");
const configJs = fs.readFileSync(path.join(frontendRoot, "src", "config.js"), "utf8");

function collectSourceFiles(dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(full));
    } else if (
      /\.(js|css)$/.test(entry.name) &&
      entry.name !== "main-backup.js" &&
      entry.name !== "counter.js"
    ) {
      results.push(full);
    }
  }
  return results;
}

const activeSources = collectSourceFiles(path.join(frontendRoot, "src"));

test("every element ID referenced in dom.js exists exactly once in index.html", () => {
  const htmlIds = new Map();
  for (const match of html.matchAll(/\bid="([^"]+)"/g)) {
    const id = match[1];
    htmlIds.set(id, (htmlIds.get(id) || 0) + 1);
  }

  for (const [id, count] of htmlIds.entries()) {
    assert.equal(count, 1, `Duplicate id="${id}" found in index.html`);
  }

  const referencedIds = [...domJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.ok(referencedIds.length >= 60, `Expected UI ID references in dom.js, got ${referencedIds.length}`);

  for (const id of referencedIds) {
    assert.ok(htmlIds.has(id), `Element id="${id}" referenced in dom.js is missing from index.html`);
  }

  for (const id of htmlIds.keys()) {
    assert.ok(referencedIds.includes(id), `Orphan id="${id}" in index.html is not referenced in dom.js`);
  }
});

test("zero Google Stitch tokens, fonts, Tailwind CDN, or Material Symbols remain in active source", () => {
  const forbidden = [
    /\bstitch\b/i,
    /surface-container/i,
    /outline-variant/i,
    /\bArchivo\b/,
    /\bCommissioner\b/,
    /Spline Sans/i,
    /tailwindcss\.com/i,
    /Material\+Symbols/i,
    /@import\s+["']tailwindcss["']/i
  ];

  const targets = [
    { label: "index.html", content: html },
    ...activeSources.map((file) => ({
      label: path.relative(frontendRoot, file),
      content: fs.readFileSync(file, "utf8")
    }))
  ];

  for (const { label, content } of targets) {
    for (const pattern of forbidden) {
      assert.equal(
        pattern.test(content),
        false,
        `Forbidden legacy pattern ${pattern} found in ${label}`
      );
    }
  }
});

test("valid favicon, honest attribution, CSP-clean HTML, and no Cesium Ion token or duplicate CSS", () => {
  assert.match(html, /<link\s+rel="icon"[^>]+href="\/favicon\.svg"/i);
  assert.equal(fs.existsSync(path.join(frontendRoot, "public", "favicon.svg")), true);
  assert.match(html, /NASA GIBS/i);
  assert.match(html, /CelesTrak GP/i);
  assert.match(html, /CesiumJS/i);
  assert.match(html, /not measured telemetry/i);
  assert.match(configJs, /OpenStreetMap contributors/i);
  assert.equal(mainJs.includes("Widgets/widgets.css"), false, "vite-plugin-cesium injects widgets.css");

  const inlineScripts = [...html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>/gi)];
  assert.equal(inlineScripts.length, 0, "Inline <script> tags violate strict CSP");

  // Cloudflare _headers CSP must allow CesiumJS Knockout/WASM evaluation and blob workers.
  const headersText = fs.readFileSync(path.join(frontendRoot, "public", "_headers"), "utf8");
  assert.match(headersText, /script-src[^;\n]*'unsafe-eval'/);
  assert.match(headersText, /worker-src[^;\n]*blob:/);

  for (const file of activeSources) {
    const content = fs.readFileSync(file, "utf8");
    assert.equal(
      content.includes("defaultAccessToken"),
      false,
      `Hardcoded Cesium defaultAccessToken found in ${path.relative(frontendRoot, file)}`
    );
  }
});

test("header precedes vgr-stage in DOM order and JS modules stay cleanly decomposed", () => {
  const headerIdx = html.indexOf("<header ");
  const stageIdx = html.indexOf('class="vgr-stage"');
  assert.ok(headerIdx > 0 && stageIdx > 0);
  assert.ok(headerIdx < stageIdx, "Top navigation header should appear before vgr-stage");

  const jsModules = activeSources.filter((file) => file.endsWith(".js"));
  assert.ok(jsModules.length >= 14, `Expected modular JS files, found ${jsModules.length}`);
  for (const file of jsModules) {
    const lineCount = fs.readFileSync(file, "utf8").split(/\r?\n/).length;
    assert.ok(
      lineCount <= 420,
      `Module ${path.relative(frontendRoot, file)} grew too large (${lineCount} lines)`
    );
  }
});
