// The app's words in its 12 languages (i18n/*.json): no em dashes anywhere (commas, colons and
// "?" read better, and an em dash reads as a pause the translation never meant), every translated
// key is one the app has, and no translation has a {placeholder} the English doesn't fill in.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const dir = join(import.meta.dirname, "..", "i18n");
const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
assert.equal(files.length, 12, "en ar bn es fr hi id pt ru tr ur zh");
const load = (f: string) => JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, string>;
const en = load("en.json");
const holes = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);

const dashes: string[] = [];
for (const f of files) {
  const strings = load(f);
  for (const [key, value] of Object.entries(strings)) {
    assert.equal(typeof value, "string", `${f} ${key}`);
    if (value.includes("\u2014")) dashes.push(`${f} ${key}: ${value}`);
    if (f === "en.json") continue;
    assert.ok(key in en, `${f} has "${key}", which the app no longer uses`);
    for (const h of holes(value)) assert.ok(holes(en[key]).includes(h), `${f} ${key}: {${h}} is never filled in`);
  }
}
assert.deepEqual(dashes, [], "no em dashes in the app's words");
console.log(`✓ ${files.length} languages: no em dashes, no stray keys, placeholders all filled in`);
