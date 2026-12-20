// What the one language picker lists (lib/langChoices.ts): the current language and the last ones
// used first, then every language in alphabetical order in the reader's language, and a search that
// finds a language by any of its names, with or without accents.
// Run: npx tsx test/langChoices.test.ts
import assert from "node:assert/strict";
import { LANGUAGES } from "../shared/languages";
const { langChoices, fold, FIRST_MAX } = await import("../lib/langChoices");

const codes = (l: { code: string }[]) => l.map((x) => x.code);
const names = (l: { name: string }[]) => l.map((x) => x.name);

{
  const { first, all } = langChoices({ value: null, recent: [], ui: "en" });
  assert.deepEqual(first, [], "nothing chosen, nothing used: no first group");
  assert.equal(all.length, LANGUAGES.length, "every language listed");
  assert.deepEqual(names(all), [...names(all)].sort((a, b) => a.localeCompare(b, "en")), "alphabetical in English");
  assert.equal(all.find((l) => l.code === "tr")?.name, "Turkish");
  assert.equal(all.find((l) => l.code === "tr")?.native, "Türkçe");
  console.log("✓ every language, alphabetical by its name in the reader's language, with its own name");
}

{
  const { all } = langChoices({ value: null, recent: [], ui: "tr" });
  assert.equal(all.find((l) => l.code === "es")?.name, "İspanyolca", "names in Turkish, capitalised the Turkish way");
  assert.deepEqual(names(all), [...names(all)].sort((a, b) => a.localeCompare(b, "tr")), "alphabetical in Turkish");
  console.log("✓ a Turkish reader sees Turkish names in Turkish order");
}

{
  const { first, all } = langChoices({ value: "en-AU", recent: ["es", "tr", "en", "de", "fr"], ui: "en" });
  assert.deepEqual(codes(first), ["en", "es", "tr"], "the current one, then the recent ones, no repeats, at most three");
  assert.equal(first.length, FIRST_MAX);
  assert.equal(all.length, LANGUAGES.length, "the full list still has them all");
  console.log("✓ current and recent first (regional codes count as their language), at most", FIRST_MAX);
}

{
  const { first, all } = langChoices({ value: "es", exclude: "tr", recent: ["tr", "de", "xx-unknown"], ui: "en" });
  assert.deepEqual(codes(first), ["es", "de"], "the excluded and unknown languages never come first");
  assert.ok(!codes(all).includes("tr"), "the excluded language is not listed at all");
  console.log("✓ the other person's language is left out, unknown recent codes are ignored");
}

{
  const find = (query: string, ui = "en") => codes(langChoices({ value: "en", recent: ["es"], ui, query }).all);
  assert.equal(langChoices({ value: "en", recent: ["es"], ui: "en", query: "tu" }).first.length, 0, "searching hides the first group");
  assert.equal(find("turk")[0], "tr", "English name");
  assert.equal(find("türkçe")[0], "tr", "its own name");
  assert.equal(find("turkce")[0], "tr", "its own name without the accents");
  assert.equal(find("espanol")[0], "es");
  assert.equal(find("isp", "tr")[0], "es", "the reader's name for it (İspanyolca)");
  assert.equal(find("ISP", "tr")[0], "es", "any case");
  assert.equal(find("ingilizce", "tr")[0], "en");
  assert.ok(find("deutsch").includes("de"));
  assert.deepEqual(find("qqqq"), [], "nothing matches");
  // A name that starts with what is typed comes before one that only contains it.
  const ar = find("ar");
  assert.ok(ar.includes("ar") && ar.includes("bg"), "Arabic starts with it, Bulgarian contains it");
  assert.ok(ar.indexOf("ar") < ar.indexOf("bg"), "Arabic comes before Bulgarian");
  console.log("✓ search: any name, any case, with or without accents; starts before contains");
}

assert.equal(fold("  İSTANBUL "), "istanbul");
assert.equal(fold("Ağrı"), "agri");
console.log("✓ fold: lower case, no accents, dotless and dotted i alike");

console.log("\nLANGUAGE PICKER TESTS PASSED");
