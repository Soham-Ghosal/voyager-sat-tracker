import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const frontendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const html = fs.readFileSync(path.join(frontendRoot, "index.html"), "utf8");
const mainJs = fs.readFileSync(path.join(frontendRoot, "src", "main.js"), "utf8");

test("every element ID referenced in main.js exists once in index.html", () => {
  const htmlIds = new Map();
  for (const match of html.matchAll(/\bid="([^"]+)"/g)) {
    const id = match[1];
    htmlIds.set(id, (htmlIds.get(id) || 0) + 1);
  }

  for (const [id, count] of htmlIds.entries()) {
    assert.equal(count, 1, `Duplicate id="${id}" found in index.html`);
  }

  const referencedIds = [...mainJs.matchAll(/getElement\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.ok(referencedIds.length > 0, "Expected getElement(...) references in main.js");

  for (const id of referencedIds) {
    assert.ok(htmlIds.has(id), `Element id="${id}" referenced in main.js is missing from index.html`);
  }
});

test("index.html uses local Tailwind, declares a valid favicon, and shows OSM attribution", () => {
  assert.equal(html.includes("cdn.tailwindcss.com"), false, "Tailwind CDN must not be used");
  assert.equal(html.includes("Material+Symbols"), false, "External Material Symbols font should be replaced by inline SVGs");
  assert.match(html, /<link\s+rel="icon"[^>]+href="\/favicon\.svg"/i);
  assert.equal(fs.existsSync(path.join(frontendRoot, "public", "favicon.svg")), true);
  assert.match(html, /OpenStreetMap contributors/i);
  assert.equal(mainJs.includes("Widgets/widgets.css"), false, "vite-plugin-cesium already injects widgets.css");
});
