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

let mode: "same" | "stuck" = "same";
// The plain last-resort translation: what it answers (empty: it fails too).
let plain = "";
let dropped = "";
const asked: { second: boolean; user: string }[] = [];
const llm = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const b = JSON.parse(body);
    const first = b.messages[0].content as string;
    const source = first.match(/<utterance[^>]*>([\s\S]*?)<\/utterance>/)?.[1] ?? first.match(/<new_phrase[^>]*>([\s\S]*?)<\/new_phrase>/)?.[1] ?? "";
    // The yes/no language question, or the subtitle (the speaker's own words, as if untranslated).
    const second = /identify languages/.test(typeof b.system === "string" ? b.system : JSON.stringify(b.system));
    const last = /inside <said>/.test(typeof b.system === "string" ? b.system : "");
    asked.push({ second, user: first });
    const text = last ? plain : second ? (mode === "same" ? "yes" : "No.") : dropped || source;
    reply(res, b, "msg_1", text);
  });
}).listen(3986);

const { refine, phraseTranslate, looksUntranslated, saidInTargetScript, saidInTargetWords } = await import("../server/refine");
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
  mode = "stuck";
  assert.equal(await R(), null, "the same words and not the reader's language: a failure (the pipeline's fallback shows the words)");
  console.log("✓ a real failure is still reported as one");
  plain = "Bence yarın sabah alışverişe gidelim.";
  assert.equal(await R(), plain, "the speaker's words handed back: translated once more, plainly");
  // A reply the checks throw away (the model talking to itself) no longer loses the sentence.
  dropped = "Let me translate that again.";
  assert.equal(await R(), plain, "a discarded reply: translated once more, plainly");
  plain = "";
  assert.equal(await R(), null, "and when that fails too, it is a failure");
  dropped = "";
  console.log("✓ an unusable reply gets one plain translation before the sentence is given up on");
  const before = asked.length;
  assert.equal(await P(() => {}), EN, "a live preview is shown as it came");
  assert.equal(asked.length, before + 1, "and costs no second ask");
  console.log("✓ a live preview in the reader's language is shown without a second ask");

  assert.ok(saidInTargetScript("Я позвоню тебе завтра утром", "I'll call you tomorrow morning", "ru"), "Russian said to a Russian reader, turned into English: caught by its script");
  assert.ok(!saidInTargetScript("I will call you tomorrow", "Я позвоню тебе завтра", "ru"), "a normal translation into Russian is left alone");
  assert.ok(!saidInTargetScript("Te llamo mañana", "I'll call you tomorrow", "es"), "Latin-script languages are left to the translator's own rule");
  const EN9 = "I'll call you tomorrow morning at nine";
  assert.ok(saidInTargetWords("Te llamo mañana por la mañana a las nueve", EN9, "en-AU", "es"), "Spanish said to a Spanish reader, turned into English");
  assert.ok(saidInTargetWords("Je t'appelle demain matin à neuf heures", EN9, "en", "fr"), "French");
  assert.ok(saidInTargetWords("Eu te ligo amanhã de manhã às nove", EN9, "en", "pt-BR"), "Portuguese");
  assert.ok(saidInTargetWords("Yarın sabah seni ararım ama çok geç değil", "I'll call you tomorrow morning but not too late", "en", "tr"), "Turkish");
  assert.ok(!saidInTargetWords("I will call you tomorrow morning at nine", "Te llamo mañana por la mañana a las nueve", "en", "es"), "a normal translation is left alone");
  assert.ok(!saidInTargetWords("Te llamo mañana por la mañana a las nueve", EN9, "es", "en"), "and so is the normal direction");
  console.log("✓ said in the reader's language but translated away from it: caught by the script");
  assert.match(misheardTag("Bunu iğne söyler misin", "tr-TR"), /"iğne" is often speech recognition's mistake for "yine"/);
  assert.equal(misheardTag("Bugün hava çok güzel", "tr-TR"), "", "no hint when none of the words was heard");
  assert.match(misheardTag("I can meat you at five", "en-AU"), /"meat".*"meet"/);
  console.log("✓ built-in sound-alikes (iğne / yine …) reach the translator only when heard");
  console.log("echo: all passed");
} finally {
  llm.close();
}
process.exit(0);
