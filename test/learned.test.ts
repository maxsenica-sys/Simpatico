// Learning on the phone (lib/learned.ts) and recognition context for In person (server/vocab.ts).
// Run: npx tsx test/learned.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "learned-"));
const L = await import("../lib/learned");
const { sonioxContext, cleanLearned } = await import("../server/vocab");

const DAY = 86_400_000;
const empty = (): import("../lib/learned").LearnedStore => ({ v: 1, langs: {}, ignored: {}, talks: [] });

// 1. Picking words: names (not a sentence's first word), Turkish endings, kept-as-is words, Latin in other scripts.
{
  assert.deepEqual(L.pickWords("Yarın Kadıköy'de Ayşe Yılmaz ile buluşacağız.", "tr"), ["Kadıköy", "Ayşe Yılmaz"]);
  assert.deepEqual(L.pickWords("Bugün çok yoruldum. Sonra konuşuruz", "tr"), [], "a sentence's first word isn't a name");
  assert.deepEqual(L.pickWords("I told Mike about it, OK?", "en"), ["Mike"]);
  assert.deepEqual(L.pickWords("Ich habe den Hund gesehen", "de"), [], "German nouns have capitals: not names");
  assert.ok(L.pickWords("kanka bugün maç var", "tr", "mate there's a match today", "en").length === 0, "a translated word isn't kept");
  assert.deepEqual(L.pickWords("we had pide at the market", "en", "pazarda pide yedik", "tr"), ["pide"], "a word kept as it was in the translation");
  assert.deepEqual(L.pickWords("la casa es grande", "es", "a casa é grande", "pt"), [], "close cousins share ordinary words");
  assert.deepEqual(L.pickWords("so I was thinking we could grab dinner", "en", "so I was thinking we could grab dinner", "es"), [], "a line that came back untranslated teaches nothing");
  assert.deepEqual(L.pickWords("я купил новый iPhone вчера", "ru"), ["iPhone"], "Latin letters in another script");
  console.log("✓ learning: names, words kept in the translation and Latin words in other scripts are picked out");
}

// 2. Counting, once per conversation; decay; cap; remove; send the best.
{
  const now = Date.UTC(2026, 11, 1);
  const talk = (id: string, lines: { who: "me" | "them"; said: string; read?: string }[], kind: "pair" | "inperson" = "inperson") => ({ id, kind, langs: ["en-AU", "tr"], lines });
  let s = empty();
  s = L.learnFromTalk(s, talk("a", [{ who: "me", said: "Say hi to Ezgi from me." }, { who: "them", said: "Tamam, Ezgi'ye söylerim." }]), now);
  assert.deepEqual(s.langs.en?.map((x) => [x.w, x.n]), [["Ezgi", 1]]);
  assert.deepEqual(s.langs.tr?.map((x) => [x.w, x.n]), [["Ezgi", 1]], "their words are learned in their language");
  // The same conversation again (saved again as it grows): counted once.
  s = L.learnFromTalk(s, talk("a", [{ who: "me", said: "Say hi to Ezgi from me." }, { who: "me", said: "And to Bondi Beach too" }]), now);
  assert.equal(s.langs.en!.find((x) => x.w === "Ezgi")!.n, 1, "once per conversation");
  assert.ok(s.langs.en!.some((x) => x.w === "Bondi Beach"), "new words of a conversation that grew are added");
  s = L.learnFromTalk(s, talk("b", [{ who: "me", said: "Is Ezgi coming?" }], "pair"), now + DAY);
  assert.equal(s.langs.en!.find((x) => x.w === "Ezgi")!.n, 2, "a second conversation counts");
  // Group calls: only my own lines (whose language is known).
  const g = L.learnFromTalk(empty(), { id: "g", kind: "group", langs: ["en", "tr", "es"], lines: [{ who: "them", said: "Hola Pedro" }, { who: "me", said: "Hi Pedro" }] }, now);
  assert.deepEqual(Object.keys(g.langs), ["en"]);

  // Decay: a word heard once fades and is forgotten after a few months; a frequent one stays longer.
  const old = L.prune({ ...empty(), langs: { en: [{ w: "Faded", n: 1, last: now - 120 * DAY }, { w: "Often", n: 6, last: now - 120 * DAY }, { w: "Fresh", n: 1, last: now }] } }, now);
  assert.deepEqual(old.langs.en.map((x) => x.w), ["Fresh", "Often"]);
  assert.ok(L.score({ w: "x", n: 4, last: now - L.HALF_LIFE_DAYS * DAY }, now) === 2, "half the score after a half-life");

  // Cap: at most MAX_PER_LANG, the lowest scores go.
  let big = empty();
  for (let i = 0; i < L.MAX_PER_LANG + 20; i++) big = L.addWords(big, "tr", [`İsim${String.fromCharCode(65 + (i % 26))}${i}`], `t${i}`, now + i);
  assert.equal(big.langs.tr.length, L.MAX_PER_LANG);
  assert.ok(big.talks.length <= 30, "only the newest conversations are remembered for counting");

  // Remove: gone, and not learned again.
  s = L.removeWord(s, "en", "Ezgi");
  assert.ok(!s.langs.en!.some((x) => x.w === "Ezgi"));
  s = L.learnFromTalk(s, talk("c", [{ who: "me", said: "Tell Ezgi I said hi" }]), now + 2 * DAY);
  assert.ok(!s.langs.en!.some((x) => x.w === "Ezgi"), "a removed word isn't learned again");

  // Sent with a session: the best per language, the languages asked for.
  const top = L.topWords(s, ["tr-TR", "en", "es"], 40, now + 2 * DAY);
  assert.deepEqual(Object.keys(top).sort(), ["en", "tr"]);
  assert.deepEqual(top.tr, ["Ezgi"]);
  // The server takes only plain, short values, a few languages, 40 words each.
  const cleaned = cleanLearned({ tr: ["Ezgi", "<b>x</b>", 5, "a".repeat(60)], xx: ["nope"], en: Array.from({ length: 80 }, (_, i) => `W${i}`) });
  assert.deepEqual(cleaned!.tr, ["Ezgi", "bx/b", "a".repeat(40)]);
  assert.equal(cleaned!.en.length, 40);
  assert.equal(cleaned!.xx, undefined);
  assert.equal(cleanLearned("nope"), undefined);
  console.log("✓ learning: counted once per conversation, fades with time, capped, removable, sent within limits");
}

// 3. Recognition context: a call hears one language; In person hears both, names first, the budget shared.
{
  const call = sonioxContext("en-AU", ["Max"], { learned: { en: ["Bondi"] } });
  assert.ok(call.terms.includes("arvo") && call.terms.includes("Bondi") && !call.terms.includes("kanka"), "a call's stream: its speaker's language only");
  assert.match(JSON.stringify(call.general), /video call/);

  const ip = sonioxContext(["en-AU", "tr"], ["Max"], { learned: { en: ["Bondi"], tr: ["Zeynepcik"] }, setting: "inperson" });
  assert.equal(ip.terms[0], "Max", "names first");
  for (const t of ["arvo", "kanka", "Bondi", "Zeynepcik", "Kadıköy"]) assert.ok(ip.terms.includes(t), `In person has ${t}`);
  assert.ok(ip.terms.indexOf("Zeynepcik") < ip.terms.indexOf("kanka"), "learned words before the built-in lists");
  assert.doesNotMatch(JSON.stringify(ip), /video call/);
  assert.match(ip.general.find((g) => g.key === "setting")!.value, /face-to-face/);
  assert.match(ip.text!, /face to face, one in English and the other in Turkish/);
  const size = ip.terms.reduce((n, t) => n + t.length + 3, 0) + JSON.stringify(ip.general).length + ip.text!.length;
  assert.ok(size < 9000, `within Soniox's context size (${size})`);
  // Fair share: with a huge list on one side, the other still gets its words in.
  const huge = sonioxContext(["en", "tr"], [], { learned: { en: Array.from({ length: 40 }, (_, i) => `Englishname${i}`) }, setting: "inperson" });
  const trCount = huge.terms.filter((t) => /[çğışöüİ]/.test(t)).length;
  assert.ok(trCount > 40, `Turkish keeps its share (${trCount})`);
  console.log("✓ context: In person's one stream gets both languages' names and words, fairly, as a face-to-face conversation");
}

console.log("\nLEARNED TESTS PASSED");
