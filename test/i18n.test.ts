export {};
// The app's words (i18n/*.json): every string in English is in all twelve languages, none of them
// empty, with no {placeholder} English doesn't fill in (a language may leave one out), and none
// with an em dash. A missing one would show in
// English to someone who reads another language.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const dir = join(import.meta.dirname, "..", "i18n");
const LANGS = ["en", "ar", "bn", "es", "fr", "hi", "id", "pt", "ru", "tr", "ur", "zh"];
const read = (l: string) => JSON.parse(readFileSync(join(dir, `${l}.json`), "utf8")) as Record<string, string>;
const holes = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
const ok = (c: unknown, m: string) => {
  if (!c) {
    console.error("✗ " + m);
    process.exit(1);
  }
  console.log("✓ " + m);
};

const files = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, ""));
ok(LANGS.every((l) => files.includes(l)) && files.every((f) => LANGS.includes(f)), `the twelve languages, no more, no fewer (found ${files.join(" ")})`);
const en = read("en");
for (const l of LANGS) {
  const d = read(l);
  // A key written twice: JSON keeps the last one, so an update to the first is silently lost.
  const keys = [...readFileSync(join(dir, `${l}.json`), "utf8").matchAll(/^\s*"((?:[^"\\]|\\.)*)"\s*:/gm)].map((m) => m[1]);
  const twice = keys.filter((k, i) => keys.indexOf(k) !== i);
  ok(!twice.length, `${l}: no string written twice${twice.length ? ` (twice: ${twice.join(", ")})` : ""}`);
  const missing = Object.keys(en).filter((k) => typeof d[k] !== "string" || !d[k].trim());
  ok(!missing.length, `${l}: every string is there${missing.length ? ` (missing: ${missing.join(", ")})` : ""}`);
  const extra = Object.keys(d).filter((k) => !(k in en));
  ok(!extra.length, `${l}: nothing English doesn't have${extra.length ? ` (extra: ${extra.join(", ")})` : ""}`);
  const wrong = Object.keys(en).filter((k) => holes(d[k]).some((h) => !holes(en[k]).includes(h)));
  ok(!wrong.length, `${l}: only {placeholders} English fills in${wrong.length ? ` (unknown in: ${wrong.join(", ")})` : ""}`);
  const dash = Object.keys(d).filter((k) => d[k].includes("\u2014"));
  ok(!dash.length, `${l}: no em dashes${dash.length ? ` (in: ${dash.join(", ")})` : ""}`);
}
