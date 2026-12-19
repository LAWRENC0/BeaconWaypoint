// Checks for mistakes that have left the page dead before. Run with: node --test
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const html = read("index.html"), app = read("app.js");

test("every local module is loaded with the same version", () => {
  const versions = [...html.matchAll(/src="app\.js\?v=(\d+)"/g), ...app.matchAll(/from "\.\/[^"]*?\.js(?:\?v=(\d+))?"/g)].map((m) => m[1]);
  assert.equal(versions.length, 4);
  assert.equal(new Set(versions).size, 1, `versions found: ${versions}`);
});

test("every element app.js looks up exists in the page", () => {
  const ids = [...app.matchAll(/\$\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.ok(ids.length > 30);
  assert.deepEqual(ids.filter((id) => !html.includes(`id="${id}"`)), []);
});

test("no syntax newer than older phone browsers understand", () => {
  for (const f of ["app.js", "geo.js", "elevation.js"]) {
    assert.ok(!/\?\.[A-Za-z_[(]|\?\?/.test(read(f)), `${f} uses ?. or ??`);
  }
});
