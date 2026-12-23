// Found by the review of the caption audit: when the backup translator's time ran out in the
// middle of a sentence, the sentence stayed twice, one copy never finished.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { reply } from "../sse";

const PORT = 4598;
const llm = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const j = JSON.parse(body);
    const content = String(j.messages[0].content);
    const phrase = content.match(/<new_phrase final="(\w+)"[^>]*>([\s\S]*?)<\/new_phrase>/);
    reply(res, j, "m", phrase ? `[${phrase[2].trim()}]` : "WHOLE");
  });
}).listen(PORT);
process.env.ANTHROPIC_API_KEY = "x";
process.env.ANTHROPIC_BASE_URL = `http://localhost:${PORT}`;

const { SpeakerPipeline } = await import("../../server/pipeline");
const { CallWords, STALE_MS } = await import("../../lib/captionState");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const words = new CallWords();
let s: any = { captions: [], transcript: [] };
const p: any = new SpeakerPipeline({
  ref: "rv-C",
  label: "A",
  toReader: (m: any) => {
    if (m.t !== "caption") return;
    console.log(`  +${Date.now() - t0}ms reader<- id=${m.id} stage=${m.stage} text=${JSON.stringify(m.text)}${m.tail ? " tail=" + JSON.stringify(m.tail) : ""}`);
    s = words.caption(s, { ...m, from: "peerA" }, Date.now());
  },
  toSpeaker: () => {},
  context: () => [],
  record: () => {},
  glossary: () => ({}),
  styles: () => ({ steady: false, instant: true }),
});
const tok = (text: string, is_final: boolean, tr = false) => ({ text, is_final, translation_status: tr ? "translation" : "original" });
p.setLanguages("en-AU", "tr-TR");
// The state claudeResult() leaves after four misses, with 500 ms of the window left.
p.backupUntil = Date.now() + 500;
console.log(`claudeWrites during backup: ${p.claudeWrites}`);
// Words arrive from the (translating) stream, exactly as the socket handler passes them on.
p.onTokens([tok("so yesterday I went", true), tok(" to the", false)]);
p.onTokens([tok("dün gittim", false, true)]);
await sleep(700); // the window runs out mid-sentence
console.log(`claudeWrites after expiry: ${p.claudeWrites}`);
p.onTokens([tok(" to the market near the harbour,", true), tok(" and", false)]);
await sleep(300);
p.onTokens([tok(" and bought fish.", true), tok("<end>", true)]);
await sleep(4500);

console.log("\ntranscript on the phone:");
for (const l of s.transcript) console.log(`  ${l.id} final=${l.final}: ${l.text}`);
console.log("captions still listed as being said:", s.captions.filter((c: any) => c.doneAt === null).map((c: any) => `${c.id}: ${c.text}`));
s = words.stale(s, Date.now() + STALE_MS + 1);
console.log(`after STALE_MS (${STALE_MS / 1000}s), what gets saved (final lines):`);
for (const l of s.transcript.filter((l: any) => l.final && l.text)) console.log(`  ${l.id}: ${l.text}`);
assert.deepEqual(s.captions.filter((c: any) => c.doneAt === null), [], "no line is left as still being said");
assert.ok(!s.transcript.some((l: any) => /-1$/.test(l.id) && l.text), "the word-by-word line was taken back, not kept beside the finished one");
console.log("✓ the backup running out mid-sentence leaves one finished line, not two");
p.stop();
llm.close();
process.exit(0);
