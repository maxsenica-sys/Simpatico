// The daily self-test (server/selftest.ts) with a fake Claude: made-up lines go through our real
// translation, the grader's failures become misheard hints, recognition terms and phrasebook
// entries, and hints only reach the translator's prompt when their words were heard.
// Run: npx tsx test/selftest.test.ts
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { batchApi, reply } from "./sse";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "selftest-"));
process.env.ANTHROPIC_API_KEY = "x";
process.env.ANTHROPIC_BASE_URL = "http://localhost:3989";
process.env.ECHO_CHECK = "off";
process.env.BATCH_POLL_MS = "20";

const ALL = ["en", "tr", "es", "pt", "fr", "ru", "ar", "hi", "ur", "bn", "zh", "id"];
const eq = (tr: string) => Object.fromEntries(ALL.map((l) => [l, l === "tr" ? tr : `${l}: waited ages`]));

/** Prompts our translator was given (Haiku), and what each kind of request was. */
const translatorPrompts: string[] = [];
const kinds: string[] = [];
/** Sonnet and Opus (the writer and the grader): their answer to one request. */
function answer(j: { model?: string; messages: { content: unknown }[] }): string | null {
  const user = String(typeof j.messages[0].content === "string" ? j.messages[0].content : JSON.stringify(j.messages[0].content));
  if (/sonnet/.test(j.model ?? "")) {
    kinds.push("write");
    const lang = user.match(/\((\w+)\)\.$/)?.[1];
    const lines =
      lang === "tr"
        ? [
            { meant: "Akşam geliyorum tamam mı", heard: "akşam geliyom tamam mı", errors: [{ heard: "geliyom", meant: "geliyorum" }] },
            { meant: "Gözüm yollarda kaldı valla", heard: "gözüm yollarda kaldı valla", errors: [] },
          ]
        : [{ meant: "I'll grab the esky", heard: "ill grab the esky", errors: [{ heard: "ill", meant: "I'll" }] }];
    return JSON.stringify({ lines });
  }
  if (/opus/.test(j.model ?? "")) {
    kinds.push("grade");
    const lang = user.match(/<language>(\w+)/)?.[1];
    const items = JSON.parse(user.match(/<items>([\s\S]*)<\/items>/)![1]) as { n: number; heard: string; translation: string }[];
    assert.ok(items.every((it) => it.translation.startsWith("[")), "the grader sees our translator's output");
    if (lang === "tr")
      return JSON.stringify({
        results: items.map((it) => ({ n: it.n, pass: !/geliyom/.test(it.heard), problem: /geliyom/.test(it.heard) ? "mishearing" : "none" })),
        misheard: [
          { heard: "geliyom", meant: "geliyorum" },
          { heard: "hiç söylenmedi", meant: "x" }, // not in any failed line: dropped
        ],
        terms: ["Kadıköy", "Beşiktaş"],
        entries: [{ phrase: "gözüm yollarda kaldı", match: ["gözüm yollarda"], meaning: "I waited a long time for you", eq: eq("gözüm yollarda kaldı") }],
      });
    return JSON.stringify({ results: items.map((it) => ({ n: it.n, pass: true, problem: "none" })), misheard: [{ heard: "ill", meant: "I'll" }], terms: ["Nope"], entries: [] });
  }
  return null;
}
/** Requests Sonnet and Opus got directly rather than in a batch. */
let directJobs = 0;
const batches = batchApi((params) => answer(params as Parameters<typeof answer>[0]) ?? { error: "not a job" });
const llm = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (batches.handle(req, body, res)) return;
    const j = JSON.parse(body);
    const job = answer(j);
    if (job !== null) {
      directJobs++;
      return reply(res, j, "j", job);
    }
    const user = String(typeof j.messages[0].content === "string" ? j.messages[0].content : JSON.stringify(j.messages[0].content));
    // Our translator (refine / phraseTranslate).
    kinds.push("translate");
    translatorPrompts.push(user);
    const to = user.match(/<languages>.*? to ([\p{L} ()]+)<\/languages>/u)?.[1] ?? "?";
    const said = user.match(/<new_phrase[^>]*>([\s\S]*?)<\/new_phrase>/)?.[1] ?? user.match(/<utterance[^>]*>([\s\S]*?)<\/utterance>/)?.[1] ?? "";
    reply(res, j, "t", `[${to}] ${said.trim()}`);
  });
}).listen(3989);

const { runSelfTest, selfTestDue, targetsFor } = await import("../server/selftest");
const { loadHints, misheardTag } = await import("../server/hints");
const { phrasesIn } = await import("../server/phrasebook");
const { sonioxContext } = await import("../server/vocab");
const { refine } = await import("../server/refine");

// English lines go to Turkish and, between them, every other language.
{
  const day = 20000;
  const seen = new Set<string>();
  for (let i = 0; i < 10; i++) for (const t of targetsFor("en", i, day)) seen.add(t);
  assert.deepEqual([...seen].sort(), ALL.filter((l) => l !== "en").sort());
  assert.deepEqual(targetsFor("tr", 0, day), ["en"]);
  console.log("✓ self-test: every language is tested from and into English each day");
}

assert.ok(selfTestDue(), "due before the first run");
const now = Date.UTC(2026, 11, 2, 3);
const summary = await runSelfTest({ langs: ["tr", "en"], now });
assert.ok(summary);
assert.deepEqual(summary.pairs["tr>en"], { n: 2, pass: 1 });
assert.equal(summary.pairs["en>tr"].n, 1);
assert.equal(summary.misheard, 1, "only the pair heard in a failed line, and none from a language with no failures");
assert.equal(summary.terms, 2);
assert.equal(summary.entries, 1);
assert.equal(kinds.filter((k) => k === "write").length, 2);
assert.equal(kinds.filter((k) => k === "grade").length, 2);
assert.equal(kinds.filter((k) => k === "translate").length, 4, "tr: 2 lines into English; en: 1 line into Turkish and one other");
assert.equal(batches.created.length, 2, "one batch for every language's lines, one for every language's grades");
assert.deepEqual(batches.created.map((b) => b.map((r) => r.custom_id)), [["tr", "en"], ["tr", "en"]]);
assert.equal(directJobs, 0, "nothing asked twice");
assert.ok(!selfTestDue(now + 3600_000), "not due again the same day");
console.log("✓ self-test: lines written, translated by our translator, graded; failures counted per pair");

// What it learned is kept under /data, and used.
{
  const h = JSON.parse(readFileSync(join(process.env.DATA_DIR!, "hints.json"), "utf8"));
  assert.deepEqual(h.misheard.tr.map((m: { heard: string; meant: string }) => [m.heard, m.meant]), [["geliyom", "geliyorum"]]);
  assert.equal(h.misheard.en, undefined, "nothing from a language whose lines all passed");
  assert.deepEqual(h.runs.at(-1), { date: "2026-12-02", pairs: { "tr>en": "1/2", "en>tr": "1/1", [`en>${Object.keys(summary.pairs).find((k) => k.startsWith("en>") && k !== "en>tr")!.slice(3)}`]: "1/1" } });
  assert.ok(!JSON.stringify(h.runs).includes("geliyom"), "run history holds counts only");
  assert.ok(existsSync(join(process.env.DATA_DIR!, "phrasebook.json")));
  assert.deepEqual(phrasesIn("valla gözüm yollarda kaldı be", "tr").map((p) => p.phrase), ["gözüm yollarda kaldı"], "the new phrasebook entry is used");
  const ctx = sonioxContext("tr", []);
  assert.ok(ctx.terms.includes("Kadıköy") && ctx.terms.includes("Beşiktaş"), "new recognition terms join Soniox's terms");
  assert.equal(loadHints().terms.tr.length, 2);
  console.log("✓ self-test: misheard pairs, recognition terms and phrasebook entries are saved and used");
}

// The translator's prompt gets a hint only when its words were heard, and learned words only as
// hints for something heard that sounds like them.
{
  assert.match(misheardTag("akşam geliyom", "tr"), /"geliyom" is often speech recognition's mistake for "geliyorum"/);
  assert.equal(misheardTag("akşam geliyorum", "tr"), "", "said right: no hint");
  assert.equal(misheardTag("bugün hava güzel", "tr"), "");
  assert.equal(misheardTag("geliyom", "en"), "", "another language's pairs don't apply");
  translatorPrompts.length = 0;
  const signal = AbortSignal.timeout(5000);
  await refine({ source: "bugün hava güzel", sourceLang: "tr", targetLang: "en", speaker: "A", context: [], glossary: {}, signal, learned: ["Ezgi", "Kadıköy"] });
  await refine({ source: "akşam geliyom esky ile", sourceLang: "tr", targetLang: "en", speaker: "A", context: [], glossary: {}, signal, learned: ["Ezgi", "Kadıköy"] });
  const [plain, hinted] = translatorPrompts;
  assert.doesNotMatch(plain, /possible_mishearings|name_hints|Ezgi|Kadıköy|their_names_and_words/, "nothing irrelevant in the prompt");
  assert.match(hinted, /<possible_mishearings>/);
  assert.match(hinted, /"esky" may be Ezgi/);
  assert.doesNotMatch(hinted, /Kadıköy/, "learned words are never listed, only hinted when they match");
  console.log("✓ prompts: only the hints that match what was just heard are included");
}

llm.close();
console.log("\nSELF-TEST TESTS PASSED");
process.exit(0);
