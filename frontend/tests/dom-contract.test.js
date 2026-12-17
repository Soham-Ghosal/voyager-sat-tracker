import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(frontendRoot, "index.html"), "utf8");
const mainJs = fs.readFileSync(path.join(frontendRoot, "src", "main.js"), "utf8");
const globeJs = fs.readFileSync(path.join(frontendRoot, "src", "globe.js"), "utf8");
const configJs = fs.readFileSync(path.join(frontendRoot, "src", "config.js"), "utf8");

test("every element ID referenced in main.js exists exactly once in index.html", () => {
  const htmlIds = new Map();
  for (const match of html.matchAll(/\bid="([^"]+)"/g)) {
    const id = match[1];
    htmlIds.set(id, (htmlIds.get(id) || 0) + 1);
  }

  for (const [id, count] of htmlIds.entries()) {
    assert.equal(count, 1, `Duplicate id="${id}" found in index.html`);
  }

  const referencedIds = [...mainJs.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.ok(referencedIds.length >= 40, `Expected UI ID references in main.js, got ${referencedIds.length}`);

  for (const id of referencedIds) {
    assert.ok(htmlIds.has(id), `Element id="${id}" referenced in main.js is missing from index.html`);
  }
});

test("frontend uses local Tailwind, valid favicon, honest attribution, and no private Cesium tokens", () => {
  assert.equal(html.includes("cdn.tailwindcss.com"), false, "Tailwind CDN must not be used");
  assert.equal(html.includes("Material+Symbols"), false, "External Material Symbols font must not be used");
  assert.match(html, /<link\s+rel="icon"[^>]+href="\/favicon\.svg"/i);
  assert.equal(fs.existsSync(path.join(frontendRoot, "public", "favicon.svg")), true);
  assert.match(html, /NASA GIBS/i);
  assert.match(html, /CelesTrak GP/i);
  assert.match(html, /CesiumJS/i);
  assert.match(html, /not measured telemetry/i);
  assert.match(configJs, /OpenStreetMap contributors/i);
  assert.equal(mainJs.includes("Widgets/widgets.css"), false, "vite-plugin-cesium already injects widgets.css");
  assert.equal(globeJs.includes("defaultAccessToken"), false, "No hardcoded Cesium Ion tokens allowed");
});

test("header precedes globe-stage in DOM order for mobile stacking and accessibility", () => {
  const headerIdx = html.indexOf("<header ");
  const stageIdx = html.indexOf('class="globe-stage"');
  assert.ok(headerIdx > 0 && stageIdx > 0);
  assert.ok(headerIdx < stageIdx, "Top navigation header should appear before globe-stage");
});
