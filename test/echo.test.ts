// A subtitle that comes back in the speaker's own words: said in the reader's language already
// (shown as said), a failed translation that the second ask puts right, or a real failure (null).
// Also: the built-in sound-alike pairs reach the translator only when their word was heard.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { reply } from "./sse";

process.env.ANTHROPIC_API_KEY = "x";
process.env.ANTHROPIC_BASE_URL = "http://localhost:3986";
process.env.DATA_DIR = "/tmp/simpatico-echo-test";
delete process.env.ECHO_CHECK;

let mode: "same" | "fixed" | "stuck" = "same";
const asked: { second: boolean; user: string }[] = [];
const llm = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const b = JSON.parse(body);
    const first = b.messages[0].content as string;
    const source = first.match(/<utterance[^>]*>([\s\S]*?)<\/utterance>/)?.[1] ?? first.match(/<new_phrase[^>]*>([\s\S]*?)<\/new_phrase>/)?.[1] ?? "";
    const second = b.messages.length > 1;
    asked.push({ second, user: first });
    // First reply: the speaker's own words. Second: what the mode says.
    const text = !second ? source : mode === "same" ? "[same]" : mode === "fixed" ? "Dükkana yarın sabah gidelim bence" : source;
    reply(res, b, "msg_1", text);
  });
}).listen(3986);

const { refine, phraseTranslate, looksUntranslated } = await import("../server/refine");
const { misheardTag } = await import("../server/hints");
const sig = () => AbortSignal.timeout(5000);
const EN = "I think we should go to the shops tomorrow morning";
const R = () => refine({ source: EN, sourceLang: "tr-TR", targetLang: "en-AU", speaker: "A", context: [], glossary: {}, signal: sig() });
const P = (onPartial?: (t: string) => void) => phraseTranslate({ phrase: EN, before: "", shown: "", final: true, sourceLang: "tr-TR", targetLang: "en-AU", context: [], signal: sig(), onPartial });
try {
  assert.ok(looksUntranslated(EN, EN));
  mode = "same";
  assert.equal(await R(), EN, "said in the reader's language: shown as said (whole sentence)");
  assert.equal(await P(), EN, "said in the reader's language: shown as said (phrase)");
  assert.ok(asked.some((a) => a.second), "the translator was asked once which it is");
  console.log("✓ a sentence said in the reader's own language is shown as said, not dropped");
  mode = "fixed";
  assert.equal(await refine({ source: EN, sourceLang: "en-AU", targetLang: "tr-TR", speaker: "A", context: [], glossary: {}, signal: sig() }), "Dükkana yarın sabah gidelim bence");
  console.log("✓ a translation that failed the first time is used when the second ask gives one");
  mode = "stuck";
  assert.equal(await R(), null, "still the same words and not [same]: a failure (the pipeline's fallback shows the words)");
  console.log("✓ a real failure is still reported as one");
  const before = asked.length;
  assert.equal(await P(() => {}), EN, "a live preview is shown as it came");
  assert.equal(asked.length, before + 1, "and costs no second ask");
  console.log("✓ a live preview in the reader's language is shown without a second ask");

  assert.match(misheardTag("Bunu iğne söyler misin", "tr-TR"), /"iğne" is often speech recognition's mistake for "yine"/);
  assert.equal(misheardTag("Bugün hava çok güzel", "tr-TR"), "", "no hint when none of the words was heard");
  assert.match(misheardTag("I can meat you at five", "en-AU"), /"meat".*"meet"/);
  console.log("✓ built-in sound-alikes (iğne / yine …) reach the translator only when heard");
  console.log("echo: all passed");
} finally {
  llm.close();
}
process.exit(0);
