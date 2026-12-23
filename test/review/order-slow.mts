// Found by the review of the caption audit: the fallback translation of a short sentence ran on
// its own clock and could land after the next sentence had been shown.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { reply } from "../sse";

const PORT = 4596;
let wholeN = 0;
const llm = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const j = JSON.parse(body);
    const content = String(j.messages[0].content);
    const phrase = content.match(/<new_phrase final="(\w+)"[^>]*>([\s\S]*?)<\/new_phrase>/);
    const preview = /<new_phrase[^>]*preview="true"/.test(content);
    const nth = phrase ? 0 : ++wholeN; const text = phrase ? `[${phrase[2].trim()}]` : nth === 1 ? "[nothing]" : "PLAIN-X";
    const kind = phrase ? (preview ? "preview" : `phrase final=${phrase[1]}`) : "whole-sentence";
    console.log(`  llm<- ${kind}: ${phrase ? phrase[2].trim() : ""}`);
    const delay = phrase ? 0 : nth === 1 ? 2500 : 3000;
    if (delay) setTimeout(() => reply(res, j, "m", text), delay);
    else reply(res, j, "m", text);
  });
}).listen(PORT);

process.env.ANTHROPIC_API_KEY = "x";
process.env.ANTHROPIC_BASE_URL = `http://localhost:${PORT}`;
process.env.DIAG_FILE = "off";
process.env.ECHO_CHECK = "off";

const { SpeakerPipeline } = await import("../../server/pipeline");
const { CallWords } = await import("../../lib/captionState");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const style = (process.argv[2] ?? "instant") as "instant" | "steady";
const words = new CallWords();
let s: any = { captions: [], transcript: [] };
const p = new SpeakerPipeline({
  ref: "rv-A",
  label: "A",
  toReader: (m: any) => {
    if (m.t !== "caption") return;
    console.log(`  +${Date.now() - t0}ms reader<- id=${m.id} stage=${m.stage} text=${JSON.stringify(m.text)} tail=${JSON.stringify(m.tail)}`);
    s = words.caption(s, { ...m, from: "peerA" }, Date.now());
  },
  toSpeaker: () => {},
  context: () => [],
  record: () => {},
  glossary: () => ({}),
  styles: () => ({ steady: style === "steady", instant: style === "instant" }),
});
const tok = (text: string, is_final: boolean) => ({ text, is_final, translation_status: "original" });
p.setLanguages("en-AU", "tr-TR");

// x: a short sentence, said slowly enough for a preview to land.
p.feed([tok("Yes", false)]);
await sleep(100);
p.feed([tok("Yes.", true), tok("<end>", true)]);
await sleep(150);
// u: the next sentence, long enough for a phrase to settle at once.
p.feed([tok(" And then we went down to the market near the harbour,", true), tok(" and", false)]);
await sleep(1500);
p.feed([tok(" and bought fish.", true), tok("<end>", true)]);
await sleep(7000);

console.log(`\nstyle=${style}: transcript order on the phone (as saved):`);
for (const l of s.transcript) console.log(`  at=${l.at - t0}ms final=${l.final} ${l.id}: ${l.text}`);
const ids = s.transcript.map((l: any) => l.id.replace(/^.*-(\d+(~s)?)$/, "$1"));
assert.deepEqual(ids, ["1~s", "2~s"], "the lines are listed in the order they were said");
assert.ok(s.transcript.every((l: any) => l.final), "both lines are finished");
console.log("✓ a short sentence whose translation falls back late still comes before the next one");
p.stop();
llm.close();
process.exit(0);
