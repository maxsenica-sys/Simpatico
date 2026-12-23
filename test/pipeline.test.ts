// Server-side pipeline checks against an in-process fake Soniox.
// Run: SONIOX_API_KEY=x SONIOX_URL=ws://localhost:3997 npx tsx test/pipeline.test.ts
import assert from "node:assert/strict";
import { WebSocketServer, type WebSocket } from "ws";

import { realign, SpeakerPipeline, wideUnits } from "../server/pipeline";
import { dropRepeat, isTrivialEdit } from "../server/text";
import { guessedGender, leftovers, looksUntranslated, namesTag, phraseHasMeaning, relevantPeople, subtitleOnly } from "../server/refine";
import { sonioxContext } from "../server/vocab";
import { reply } from "./sse";

delete process.env.ANTHROPIC_API_KEY; // pass 2 off: utterances settle on the literal text
const wss = new WebSocketServer({ port: 3997 });
const sockets: WebSocket[] = [];
let configs = 0;
const configList: any[] = [];
wss.on("connection", (ws) => {
  sockets.push(ws);
  ws.once("message", (m) => {
    configList.push(JSON.parse(String(m)));
    (ws as any).config = configList.at(-1);
    configs++;
  });
});
const openCount = () => sockets.filter((s) => s.readyState === s.OPEN).length;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => boolean, ms = 3000) => {
  const t = Date.now();
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error("timeout");
    await sleep(10);
  }
};
const tok = (text: string, is_final: boolean, tr = false) => ({ text, is_final, translation_status: tr ? "translation" : "original" });
const push = (ws: WebSocket, tokens: object[]) => ws.send(JSON.stringify({ tokens }));

const reader: any[] = [];
const speaker: any[] = [];
const p = new SpeakerPipeline({
  ref: "test-A",
  label: "A",
  toReader: (m) => reader.push(m),
  toSpeaker: (m) => speaker.push(m),
  context: () => [],
  record: () => {},
  glossary: () => ({}),
});
const audio = Buffer.alloc(3200);

// 1. No reader -> no upstream stream (never bill for an empty room)
p.setLanguages("en-AU", null);
p.audio(audio);
await sleep(100);
assert.equal(openCount(), 0, "no stream without a reader");

// 2. Live captions, then an endpoint settles the utterance with the late translation tail attached
p.setLanguages("en-AU", "tr-TR");
p.audio(audio);
await until(() => configs === 1);
const ws1 = sockets[0];
push(ws1, [tok("break", true), tok(" a leg", false)]);
push(ws1, [tok("break", false, true)]);
await until(() => reader.some((m) => m.t === "caption" && m.stage === "live" && m.text === "break"));
push(ws1, [tok(" a leg", true), tok("<end>", true)]);
push(ws1, [tok(" bacağını kır.", false, true)]);
push(ws1, [tok("break a leg.", true, true)]);
await until(() => reader.some((m) => m.t === "caption" && m.stage === "final"));
const fin = reader.find((m) => m.t === "caption" && m.stage === "final") as { text: string };
assert.equal(fin.text, "break a leg.", "translation tail is attributed to the closed utterance");
assert.ok(speaker.some((m) => m.t === "own" && m.final && m.text === "break a leg"), "speaker gets own transcript");

// 2b. Real Soniox order (verified live): final originals, final translation, THEN <end>.
// The speaker's line must still be marked final even though its text didn't change at <end>.
speaker.length = 0;
reader.length = 0;
push(ws1, [tok("Really?", true)]);
push(ws1, [tok("Gerçekten mi?", true, true)]);
await until(() => speaker.some((m) => m.t === "own" && m.text === "Really?"));
push(ws1, [tok("<end>", true)]);
await until(() => speaker.some((m) => m.t === "own" && m.final && m.text === "Really?"));
await until(() => reader.some((m) => m.t === "caption" && m.stage === "final" && m.text === "Gerçekten mi?"));
console.log("✓ real token order: translation before <end>, own line finalised");
console.log("✓ live → final, translation tail attributed correctly");

// 3. Upstream drop: reader told captions paused, next audio transparently reconnects
reader.length = 0;
ws1.terminate();
await until(() => reader.some((m) => m.t === "captions" && m.state === "paused"));
p.audio(audio);
await until(() => configs === 2, 4000);
await until(() => reader.some((m) => m.t === "captions" && m.state === "ok"));
console.log("✓ drop → paused → reconnect → ok");

// 4. Participant leaves: upstream closed immediately
p.stop();
await until(() => openCount() === 0, 1000);
console.log("✓ stop closes the upstream socket immediately");

// 5. Same language: transcribe only, no translation, settle straight away
reader.length = 0;
p.setLanguages("en-AU", "en-US");
p.audio(audio);
await until(() => configs === 3);
const ws3 = sockets[2];
push(ws3, [tok("hello there", true), tok("<fin>", true)]);
await until(() => reader.some((m) => m.t === "caption" && m.stage === "final" && m.text === "hello there"));
p.stop();
console.log("✓ same-language pair transcribes without translating");

const { createServer } = await import("node:http");
let interimCalls = 0;
/** "rewrite": whole-utterance rewrites fail; "all": every request fails (Claude down); "closing": closing phrases come back empty. */
let llmFail: "" | "rewrite" | "all" | "closing" | "short" = "";
const phraseCalls: { text: string; final: boolean }[] = [];
/** When each Live preview was asked for; settled phrases answer after `phraseDelay` ms. */
const previewCalls: number[] = [];
let phraseDelay = 0;
/** One test's own answers: what to reply (default when not given), fail the request, or answer late. `phrase` is null for a whole-sentence translation. */
let llmHook: ((q: { phrase: string | null; final: boolean; preview: boolean; content: string }) => { text?: string; fail?: boolean; delay?: number } | void) | null = null;
const llm = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const j = JSON.parse(body);
    const interim = JSON.stringify(j.system).includes("still talking");
    if (interim) interimCalls++;
    const phrase = String(j.messages[0].content).match(/<new_phrase final="(\w+)"[^>]*>([\s\S]*?)<\/new_phrase>/);
    const preview = /<new_phrase[^>]*preview="true"/.test(String(j.messages[0].content));
    const over = llmHook?.({ phrase: phrase ? phrase[2] : null, final: phrase?.[1] === "true", preview, content: String(j.messages[0].content) }) ?? {};
    if (llmFail === "all" || (llmFail === "rewrite" && !phrase) || over.fail) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "down" } }));
      return;
    }
    if (phrase) phraseCalls.push({ text: phrase[2], final: phrase[1] === "true" });
    // "short": a closing phrase of one or two words comes back as "nothing new" (it used to be lost).
    const empty = (llmFail === "closing" && phrase?.[1] === "true") || (llmFail === "short" && phrase?.[1] === "true" && phrase[2].trim().split(/\s+/).length <= 2);
    const text = over.text ?? (empty ? "[nothing]" : phrase ? `[${phrase[2].trim()}]` : interim ? "ARA-CEVIRI" : "TAM-CEVIRI");
    if (preview) previewCalls.push(Date.now());
    const delay = over.delay ?? (phrase && !preview ? phraseDelay : 0);
    if (delay) setTimeout(() => reply(res, j, "m", text), delay);
    else reply(res, j, "m", text);
  });
}).listen(3996);
process.env.ANTHROPIC_API_KEY = "x";
process.env.ANTHROPIC_BASE_URL = "http://localhost:3996";
reader.length = 0;
p.setLanguages("en-AU", "tr-TR");
p.audio(audio);
await until(() => configs === 4);
const ws4 = sockets[3];
assert.equal(configList[3].translation, undefined, "Claude writes the subtitles: Soniox only transcribes");
assert.ok(configList[0].translation, "without Claude, Soniox translates");
// 6. Live readers (default): a phrase settles once 8 words are safely recognised, and the words
//    after it show as a faint preview (tail) that is replaced, never the settled text.
const longLive = "so yesterday I went down to the market near the harbour and";
push(ws4, [tok(longLive, false)]);
await until(() => reader.some((m) => m.t === "caption" && m.style === "instant" && m.text.startsWith("[so yesterday")), 4000);
await until(() => reader.some((m) => m.t === "caption" && m.style === "instant" && /^\[harbour and\]$|^\[.*\]$/.test(m.tail ?? "")), 4000);
console.log("✓ live: settled phrase plus a faint preview of the words being spoken");
push(ws4, [tok(longLive + " bought fish", true), tok("<end>", true)]);
await until(() => reader.some((m) => m.t === "caption" && m.style === "instant" && m.stage === "final"), 4000);
const live = reader.filter((m) => m.t === "caption" && m.style === "instant");
for (let i = 1; i < live.length; i++) assert.ok(live[i].text.startsWith(live[i - 1].text), "settled text only grows");
assert.equal(live.at(-1).tail, undefined, "the final line has no preview");
assert.ok(!reader.some((m) => m.t === "caption" && !m.id.endsWith("~s")), "no word-by-word guesses when the LLM is on");
p.stop();
console.log("✓ live: no rewrites of settled text, final line clean");

// 6b. Steady captions: phrase by phrase from finalised words, append-only, closed by a final phrase.
//     With only steady readers, no interim calls are made and no whole-utterance rewrite is needed.
const steady: any[] = [];
const ps = new SpeakerPipeline({
  ref: "test-S",
  label: "A",
  toReader: (m) => steady.push(m),
  toSpeaker: () => {},
  context: () => [],
  record: () => {},
  glossary: () => ({}),
  styles: () => ({ steady: true, instant: false }),
});
const interimBefore = interimCalls;
ps.setLanguages("en-AU", "tr-TR");
ps.audio(audio);
await until(() => configs === 5);
const ws5 = sockets[4];
push(ws5, [tok("so yesterday I went to the market,", true), tok(" and I", false)]);
await until(() => steady.some((m) => m.stage === "steady" && m.text === "[so yesterday I went to the market,]"));
push(ws5, [tok(" and I bought some fresh fish", true)]);
// No clause end and under the length cap: a short pause ends the phrase.
await until(() => steady.some((m) => m.stage === "steady" && m.text.endsWith("[and I bought some fresh fish]")), 3000);
push(ws5, [tok(" for dinner.", true), tok("<end>", true)]);
await until(() => steady.some((m) => m.stage === "final"), 3000);
const shown = steady.filter((m) => m.t === "caption" && m.style === "steady").map((m) => m.text);
for (let i = 1; i < shown.length; i++) assert.ok(shown[i].startsWith(shown[i - 1]), `steady text only grows: ${shown[i - 1]} -> ${shown[i]}`);
assert.equal(shown.at(-1), "[so yesterday I went to the market,] [and I bought some fresh fish] [for dinner.]");
assert.ok(phraseCalls.at(-1)!.final, "the closing phrase is marked final");
assert.equal(interimCalls, interimBefore, "no interim calls without word-by-word readers");
ps.stop();
console.log("✓ steady captions: phrase by phrase, append-only, final phrase closes the line");

// 6b2. Calls too: the closing phrase keeps coming back empty, so the whole-sentence translation
//      becomes the line (it used to settle on the first half, the end never translated).
steady.length = 0;
llmFail = "closing";
ps.setLanguages("en-AU", "tr-TR");
ps.audio(audio);
await until(() => configs === 6);
push(sockets[5], [tok("so yesterday I went to the market,", true), tok(" and I", false)]);
await until(() => steady.some((m) => m.stage === "steady" && m.text === "[so yesterday I went to the market,]"));
push(sockets[5], [tok(" and I bought some fresh fish for dinner.", true), tok("<end>", true)]);
await until(() => steady.some((m) => m.stage === "final"), 8000);
assert.equal(steady.find((m) => m.stage === "final").text, "TAM-CEVIRI");
llmFail = "";
ps.stop();
console.log("✓ steady captions: a closing phrase that keeps failing is replaced by the whole-sentence translation");

// 6b3. The point at the very end: "...out with my" then "assignment". The translator answering
//      "nothing new" for that last word no longer loses it: the whole sentence stands in.
steady.length = 0;
llmFail = "short";
ps.setLanguages("en-AU", "tr-TR");
ps.audio(audio);
await until(() => configs === 7);
push(sockets[6], [tok("tonight I'm going to be out with my", true), tok(" ass", false)]);
await until(() => steady.some((m) => m.stage === "steady" && m.text.startsWith("[tonight I'm going to be out")), 4000);
push(sockets[6], [tok(" assignment", true), tok("<end>", true)]);
await until(() => steady.some((m) => m.stage === "final"), 8000);
assert.equal(steady.find((m) => m.stage === "final").text, "TAM-CEVIRI", "the last word is never dropped");
llmFail = "";
ps.stop();
console.log("✓ steady captions: a short last word that matters is never dropped");

// 6c. Steady, short utterance: nothing shown while speaking, then the whole-utterance rewrite once.
steady.length = 0;
ps.setLanguages("en-AU", "tr-TR");
ps.audio(audio);
await until(() => configs === 8);
const ws6 = sockets[7];
push(ws6, [tok("see you", true)]);
await sleep(1200);
push(ws6, [tok(" soon", true), tok("<end>", true)]);
await until(() => steady.some((m) => m.style === "steady" && m.stage === "final"), 4000);
const short = steady.filter((m) => m.style === "steady");
assert.equal(short.length, 1, "one settled line, no intermediate guesses");
assert.equal(short[0].text, "TAM-CEVIRI");
console.log("✓ steady captions: a short sentence appears once, already idiomatic");

// 6c2. Claude's whole-utterance rewrite fails and Soniox isn't translating: the sentence is
//      translated again as one closing phrase instead of being lost.
ps.stop();
steady.length = 0;
llmFail = "rewrite";
ps.setLanguages("en-AU", "tr-TR");
ps.audio(audio);
await until(() => configs === 9);
push(sockets[8], [tok("see you soon", true), tok("<end>", true)]);
await until(() => steady.some((m) => m.style === "steady" && m.stage === "final"), 6000);
assert.equal(steady.filter((m) => m.style === "steady").at(-1).text, "[see you soon]");
llmFail = "";
ps.stop();
console.log("✓ no Soniox backup needed: a failed rewrite is translated again as a phrase");

// 6c3. Claude keeps failing: Soniox's own translation comes back on as the backup.
steady.length = 0;
llmFail = "all";
ps.setLanguages("en-AU", "tr-TR");
ps.audio(audio);
await until(() => configs === 10);
push(sockets[9], [tok("one two three four five six seven eight nine ten eleven twelve", true)]);
ps.audio(audio); // the next words reopen the stream (now translating)
await until(() => configs === 11 || (ps.audio(audio), false), 15000);
assert.ok(configList[10].translation, "Soniox translates while Claude is down");
llmFail = "";
ps.stop();
console.log("✓ Claude down: Soniox translation comes back on as the backup");

// 6d. Type to talk: the speaker sees their line, the reader gets it translated, once.
//     (Its own list: the pipeline above, stopped, still finishes the sentence it was given.)
const typedLines: any[] = [];
const own: any[] = [];
const pt = new SpeakerPipeline({
  ref: "test-T", label: "A", toReader: (m) => typedLines.push(m), toSpeaker: (m) => own.push(m), context: () => [], record: () => {}, glossary: () => ({}),
});
pt.setLanguages("en-AU", "tr-TR");
pt.typed("my address is 12 Smith Street", true);
await until(() => typedLines.some((m) => m.stage === "final"), 4000);
assert.equal(typedLines.filter((m) => m.t === "caption").length, 1);
assert.equal(typedLines[0].text, "TAM-CEVIRI");
assert.ok(own.some((m) => m.t === "own" && m.final && m.text === "my address is 12 Smith Street"));
pt.stop();
ps.stop();

// 6e. Group call, one speaker read in two languages: one Soniox stream (transcription only),
//     its words passed to the second pipeline, and each language gets its own subtitles.
const trR: any[] = [];
const ruR: any[] = [];
const mk = (ref: string, out: any[]) =>
  new SpeakerPipeline({ ref, label: "A", toReader: (m) => out.push(m), toSpeaker: () => {}, context: () => [], record: () => {}, glossary: () => ({}), styles: () => ({ steady: true, instant: false }) });
const lead = mk("test-G-tr", trR);
const follower = mk("test-G-ru", ruR);
lead.setLanguages("en-AU", "tr-TR");
follower.setLanguages("en-AU", "ru-RU");
follower.follow(lead);
const before = configs;
lead.audio(audio);
follower.audio(audio);
await until(() => configs === before + 1);
await sleep(200);
assert.equal(configs, before + 1, "one stream for both languages");
assert.equal(configList.at(-1).translation, undefined);
push(sockets.at(-1)!, [tok("so yesterday I went to the market, and I bought some fresh fish", true), tok("<end>", true)]);
await until(() => trR.some((m) => m.stage === "final") && ruR.some((m) => m.stage === "final"), 6000);
assert.equal(trR.filter((m) => m.stage === "final").at(-1).text, "TAM-CEVIRI");
assert.equal(ruR.filter((m) => m.stage === "final").at(-1).text, "TAM-CEVIRI");
// The leader goes away: the follower opens its own stream on the next words.
lead.stop();
follower.follow(null);
follower.audio(audio);
await until(() => configs === before + 2);
follower.stop();
console.log("✓ group call: one Soniox stream per speaker, subtitles in each language");

// 6f. Live readers: no preview is paid for while a settled phrase is being translated (it would
//     cover the same words and be replaced as the phrase lands); the next one starts as it lands.
{
  const lv: any[] = [];
  let landed = 0;
  const toReader = (m: any) => {
    if (!landed && m.t === "caption" && m.text === "[so yesterday I went to the market,]") landed = Date.now();
    lv.push(m);
  };
  const pl = new SpeakerPipeline({ ref: "test-L", label: "A", toReader, toSpeaker: () => {}, context: () => [], record: () => {}, glossary: () => ({}), styles: () => ({ steady: false, instant: true }) });
  phraseDelay = 1000;
  const n = configs;
  pl.setLanguages("en-AU", "tr-TR");
  pl.audio(audio);
  await until(() => configs === n + 1);
  const wsL = sockets.at(-1)!;
  const asked = previewCalls.length;
  push(wsL, [tok("so yesterday I went to the market,", true)]);
  await until(() => phraseCalls.some((c) => c.text === "so yesterday I went to the market,"));
  push(wsL, [tok(" and I bought", false)]);
  await sleep(300);
  push(wsL, [tok(" and I bought some fresh", false)]);
  await sleep(300);
  push(wsL, [tok(" and I bought some fresh fish for", false)]);
  await until(() => landed > 0, 3000);
  assert.equal(previewCalls.filter((t) => t < landed).length, asked, "no preview while the phrase was being translated");
  await until(() => lv.some((m) => m.t === "caption" && /and I bought/.test(m.tail ?? "")), 1000);
  assert.ok(previewCalls[asked] - landed < 200, "the next preview starts as the phrase lands");
  phraseDelay = 0;
  pl.stop();
  console.log("✓ live: no paid preview for words a phrase in flight is about to settle");
}
console.log("✓ type to talk: translated once for the reader, shown to the speaker");

// ---------------------------------------------------------------------------------------------
// Ways a word could be lost, left untranslated or shown out of place (each failed before its fix).
// KEEP_GOING=1 runs them all and lists the failures instead of stopping at the first.
const failed: string[] = [];
async function scenario(name: string, fn: () => Promise<void>) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  try {
    await fn();
    console.log(`✓ ${name}`);
  } catch (e) {
    if (!process.env.KEEP_GOING) throw e;
    failed.push(name);
    console.log(`✗ ${name}: ${(e as Error).message}`);
  } finally {
    llmFail = "";
    llmHook = null;
    phraseDelay = 0;
  }
}
const steadyOnly = () => ({ steady: true, instant: false });
const liveOnly = () => ({ steady: false, instant: true });
const hostFor = (ref: string, out: any[], extra: object = {}) => ({ ref, label: "A", toReader: (m: any) => out.push(m), toSpeaker: () => {}, context: () => [], record: () => {}, glossary: () => ({}), ...extra });
const openStream = async (pl: SpeakerPipeline) => {
  const n = configs;
  pl.audio(audio);
  await until(() => configs === n + 1);
  return sockets.at(-1)!;
};
const finalOf = (out: any[]) => out.find((m) => m.t === "caption" && m.stage === "final");
/** Soniox-style tokens with a language tag (language detection), one per word. */
const said = (text: string, language: string, is_final = true) => text.split(" ").map((w, i) => ({ text: (i ? " " : "") + w, is_final, language, translation_status: "none" }));
const END = { text: "<end>", is_final: true, translation_status: "none" };

// A. Claude goes down. The fourth miss in a row switches to the backup (Soniox translating); when
//    that miss was the closing phrase of a sentence already finished, the sentence was dropped
//    mid-way: no final line, its words never shown, nobody told.
await scenario("Claude down: a sentence that had already ended still reaches the reader", async () => {
  const out: any[] = [];
  let told = 0;
  const pl = new SpeakerPipeline(hostFor("test-A", out, { styles: steadyOnly, missed: () => told++ }));
  try {
    pl.setLanguages("en-AU", "tr-TR");
    const ws = await openStream(pl);
    push(ws, [tok("so yesterday I went to the market,", true), tok(" and I", false)]);
    await until(() => out.some((m) => m.stage === "steady" && m.text === "[so yesterday I went to the market,]"));
    llmFail = "all";
    // Three misses: this one settles on what is shown, and the people are told.
    push(ws, [tok(" and I bought some fresh fish for dinner.", true), tok("<end>", true)]);
    await until(() => !!finalOf(out), 8000);
    assert.equal(told, 1);
    out.length = 0;
    // The fourth miss is this sentence's closing phrase.
    push(ws, [tok("see you soon", true), tok("<end>", true)]);
    await until(() => !!finalOf(out), 8000);
    assert.equal(finalOf(out).text, "see you soon", "never nothing: its words as they were said");
    assert.equal(told, 2, "and the people are told it could not be translated");
  } finally {
    pl.stop();
  }
});

// B. The speaker's connection drops (their pipeline is stopped) right after a sentence: its
//    translation was on its way and used to be thrown away.
await scenario("the speaker's connection goes: what they had just said still reaches the reader", async () => {
  const out: any[] = [];
  const own: any[] = [];
  const pl = new SpeakerPipeline(hostFor("test-B", out, { toSpeaker: (m: any) => own.push(m), styles: steadyOnly }));
  try {
    pl.setLanguages("en-AU", "tr-TR");
    let ws = await openStream(pl);
    llmHook = () => ({ delay: 300 });
    push(ws, [tok("see you soon", true), tok("<end>", true)]);
    await until(() => own.some((m) => m.t === "own" && m.final));
    pl.stop();
    await until(() => !!finalOf(out), 4000);
    assert.equal(finalOf(out).text, "TAM-CEVIRI", "a short sentence");
    // A long one: its closing phrase was on its way.
    out.length = 0;
    llmHook = null;
    pl.setLanguages("en-AU", "tr-TR");
    ws = await openStream(pl);
    push(ws, [tok("so yesterday I went to the market,", true), tok(" and I", false)]);
    await until(() => out.some((m) => m.stage === "steady" && m.text === "[so yesterday I went to the market,]"));
    phraseDelay = 300;
    push(ws, [tok(" and I bought some fresh fish for dinner.", true), tok("<end>", true)]);
    await until(() => phraseCalls.at(-1)!.final && phraseCalls.at(-1)!.text.includes("for dinner"));
    pl.stop();
    await until(() => !!finalOf(out), 4000);
    assert.equal(finalOf(out).text, "[so yesterday I went to the market,] [and I bought some fresh fish for dinner.]", "the end of a long sentence");
    // Stopped means stopped: no new stream for audio that still arrives.
    const n = configs;
    pl.audio(audio);
    await sleep(150);
    assert.equal(configs, n, "a stopped pipeline never opens a stream");
  } finally {
    pl.stop();
  }
});

// C. The reader's connection drops for a moment (their seat is kept, finished lines wait for them).
//    The end of the sentence being translated at that moment was never sent and never finished.
await scenario("the reader's connection drops for a moment: the end of the sentence waits for them", async () => {
  const { createRoom, seat, disconnect, catchUp, removePeer, typedText } = await import("../server/rooms");
  const fakeWs = () => ({ OPEN: 1, readyState: 1, sent: [] as any[], send(m: string) { this.sent.push(JSON.parse(m)); }, close() {} }) as any;
  const room = createRoom("pair")!;
  const en = { speaks: "en-AU", reads: "en-AU", ui: "en" };
  const tr = { speaks: "tr-TR", reads: "tr-TR", ui: "tr" };
  const a = seat(room, "speaker-0001", en, fakeWs(), { name: "Max" });
  const first = fakeWs();
  const b = seat(room, "reader-00001", tr, first, { name: "Ezgi", captionStyle: "steady" });
  assert.ok(a !== "room-full" && b !== "room-full");
  try {
    const ref = `${room.code}-${a.peer.label}-tr`;
    await until(() => sockets.some((x) => (x as any).config?.client_reference_id === ref));
    const ws = sockets.find((x) => (x as any).config?.client_reference_id === ref)!;
    const lines = (sock: any) => sock.sent.filter((m: any) => m.t === "caption");
    push(ws, [tok("so yesterday I went to the market,", true), tok(" and I", false)]);
    await until(() => lines(first).some((m: any) => m.text === "[so yesterday I went to the market,]"));
    phraseDelay = 500;
    push(ws, [tok(" and I bought some fresh fish for dinner.", true), tok("<end>", true)]);
    await until(() => phraseCalls.at(-1)!.final && phraseCalls.at(-1)!.text.includes("for dinner"));
    disconnect(room, b.peer, first);
    await sleep(900);
    const again = fakeWs();
    assert.ok(seat(room, "reader-00001", tr, again, { name: "Ezgi", captionStyle: "steady" }) !== "room-full");
    catchUp(b.peer);
    const got = lines(again);
    assert.equal(got.length, 1, `one line waits for them: ${JSON.stringify(got)}`);
    assert.equal(got[0].stage, "final");
    assert.equal(got[0].text, "[so yesterday I went to the market,] [and I bought some fresh fish for dinner.]");
    assert.equal(got[0].id, lines(first)[0].id, "the same line, finished");
    // Both languages of the line (for people who keep their conversations on their phone) wait
    // for them too: sent only to whoever was connected at that moment, they never had the original.
    const pairs = again.sent.filter((m: any) => m.t === "pair");
    assert.deepEqual(pairs.map((m: any) => [m.id, m.translation]), [[got[0].id, got[0].text]], "the original comes with it");
    assert.equal(pairs[0].source, "so yesterday I went to the market, and I bought some fresh fish for dinner.");

    // Type to talk: a long message is cut at the limit, never in the middle of a character (an
    // emoji, a rare Chinese character: two units each) which left half of one at the end.
    typedText(room, a.peer, `${"x".repeat(999)}\u{1F600} and more`);
    const typed = (a.peer.ws as any).sent.filter((m: any) => m.t === "own").at(-1).text;
    assert.equal(typed, "x".repeat(999), "the character that doesn't fit is left out whole");
  } finally {
    removePeer(room, a.peer, "test");
    removePeer(room, b.peer, "test");
  }
});

// D. Japanese is written without spaces and its verb comes last: an empty reply for a whole phrase
//    was taken as "nothing to add" (one "word"), and the phrase was never shown. The same rule
//    for every script without spaces: measured in characters, not in spaces.
await scenario("without spaces (Japanese, Chinese, Thai): a phrase that comes back empty goes out again", async () => {
  for (const [speaks, p1, live, p2, p3] of [
    ["ja-JP", "昨日は友達と一緒に映画を見に行って、", "それから", "それから晩ご飯を食べて、", "家に帰りました。"],
    ["zh-CN", "我昨天和朋友一起去看了一场电影，", "然后我们", "然后我们去吃了晚饭，", "就回家了。"],
    ["th-TH", "เมื่อวานนี้ฉันไปดูหนังกับเพื่อน, ", "แล้ว", "แล้วก็ไปกินข้าว, ", "แล้วก็กลับบ้าน"],
  ] as const) {
    const out: any[] = [];
    const pl = new SpeakerPipeline(hostFor(`test-D-${speaks}`, out, { styles: steadyOnly }));
    try {
      pl.setLanguages(speaks, "en-AU");
      const ws = await openStream(pl);
      let asked = 0;
      // Empty twice: the reply, and the translator's own "check again".
      llmHook = (q) => (q.phrase === p1.trim() && ++asked <= 2 ? { text: "[nothing]" } : undefined);
      push(ws, [tok(p1, true), tok(live, false)]);
      await until(() => asked >= 2);
      // Its words go out again, with the ones that follow.
      push(ws, [tok(p2, true)]);
      await until(() => out.some((m) => m.stage === "steady" && m.text === `[${(p1 + p2).trim()}]`));
      push(ws, [tok(p3, true), tok("<end>", true)]);
      await until(() => !!finalOf(out), 6000);
      assert.equal(finalOf(out).text, `[${(p1 + p2).trim()}] [${p3}]`, speaks);
    } finally {
      pl.stop();
    }
  }
});

// E. Group call, a reader of the speaker's own language: words Soniox heard and then took back
//    (a cough, a noise) stayed on their screen as an unfinished line for good.
await scenario("words that were taken back are cleared for readers of the original too", async () => {
  const orig: any[] = [];
  const pl = new SpeakerPipeline(hostFor("test-E", [], { toOriginal: (m: any) => orig.push(m), styles: steadyOnly }));
  try {
    pl.setLanguages("en-AU", "tr-TR");
    const ws = await openStream(pl);
    push(ws, [tok("uh", false)]);
    await until(() => orig.some((m) => m.stage === "live" && m.text === "uh"));
    push(ws, [tok("<fin>", true)]);
    await until(() => orig.some((m) => m.stage === "final" && m.text === ""), 1000);
    // Taken back while the sentence is still open: gone at once, as on the speaker's own screen,
    // and back when words come again.
    orig.length = 0;
    push(ws, [tok("uh", false)]);
    await until(() => orig.some((m) => m.stage === "live" && m.text === "uh"));
    push(ws, [tok("", false)]);
    await until(() => orig.at(-1).text === "", 1000);
    push(ws, [tok("hello there", false)]);
    await until(() => orig.at(-1).text === "hello there" && orig.at(-1).stage === "live", 1000);
    assert.equal(new Set(orig.map((m) => m.id)).size, 1, "the same line");
  } finally {
    pl.stop();
  }
});

// F. Claude goes down in the middle of a sentence (the fourth miss switches to the backup). The
//    sentence being said was cut in two: what was on screen was finished as it stood (a faint
//    preview left as a line of its own, never finished), and the whole sentence came again as a
//    second line, in the speaker's own words (there is no translation from Soniox for words
//    already said). It stays one line, finished by the translator if it can be, and if not the
//    people are told.
await scenario("Claude down mid-sentence: one line, not the sentence again in the speaker's own words", async () => {
  for (const [styles, wholeWorks] of [[liveOnly, true], [steadyOnly, true], [steadyOnly, false]] as const) {
    const out: any[] = [];
    let missed = 0;
    const pl = new SpeakerPipeline(hostFor("test-F", out, { styles, missed: () => missed++ }));
    try {
      pl.setLanguages("en-AU", "tr-TR");
      const ws = await openStream(pl);
      // The first phrase and the previews work; then every phrase fails.
      let down = false;
      llmHook = (q) => (q.phrase === null ? (wholeWorks ? undefined : { fail: true }) : down && !q.preview ? { fail: true } : undefined);
      push(ws, [tok("so yesterday I went to the market,", true), tok(" and I", false)]);
      await until(() => out.some((m) => m.t === "caption" && m.text === "[so yesterday I went to the market,]"));
      down = true;
      push(ws, [tok(" and I bought some fresh fish for dinner and then", true), tok(" we went", false)]);
      await until(() => out.some((m) => m.t === "caption" && m.stage === "final"), 12000);
      await sleep(300);
      const lines = out.filter((m) => m.t === "caption");
      assert.deepEqual([...new Set(lines.map((m) => m.id))], [lines[0].id], "one line");
      assert.ok(lines[0].id.endsWith("~s"));
      const last = lines.at(-1);
      assert.ok(last.stage === "final" && !last.tail, "finished, no faint words left");
      // The whole sentence when the translator can still give it; else what was shown, and the people are told.
      assert.equal(last.text, wholeWorks ? "TAM-CEVIRI" : "[so yesterday I went to the market,]");
      assert.equal(missed, wholeWorks ? 0 : 1);
    } finally {
      pl.stop();
    }
  }
});

// G. "Detect my language": after a sentence in the reader's language, a short reply in the
//    speaker's own ("Tamam.") is too short to count as a switch, and was passed on untranslated.
await scenario("language detection: a short reply in the speaker's own language is translated", async () => {
  const out: any[] = [];
  const pl = new SpeakerPipeline(hostFor("test-G", out, { styles: steadyOnly }));
  try {
    pl.setLanguages("tr-TR", "en-AU", { hints: ["tr", "en"], any: true });
    const ws = await openStream(pl);
    push(ws, [...said("I am at home now and very tired.", "en"), END]);
    await until(() => !!finalOf(out), 4000);
    assert.equal(finalOf(out).text, "I am at home now and very tired.", "said in the reader's language: as said");
    out.length = 0;
    push(ws, [...said("Tamam.", "tr"), END]);
    await until(() => !!finalOf(out), 4000);
    assert.equal(finalOf(out).text, "TAM-CEVIRI", "not passed on as if it were English");
    // And the other way round stays as it was: a stray tag does not make English Turkish.
    out.length = 0;
    push(ws, [...said("I went to the", "en"), ...said(" market", "tr"), ...said(" and then home.", "en"), END]);
    await until(() => !!finalOf(out), 4000);
    assert.equal(finalOf(out).text, "I went to the market and then home.");
  } finally {
    pl.stop();
  }
});

// H. "Detect my language", Live readers: the first two words of a sentence in the reader's
//    language were sent for translation (the language isn't settled yet after two short words).
await scenario("language detection: no preview is translated while the words look like the reader's language", async () => {
  const out: any[] = [];
  const pl = new SpeakerPipeline(hostFor("test-H", out, { styles: liveOnly }));
  try {
    pl.setLanguages("tr-TR", "en-AU", { hints: ["tr", "en"], any: true });
    const ws = await openStream(pl);
    const before = phraseCalls.length;
    push(ws, said("so I", "en", false));
    await sleep(400);
    push(ws, said("so I was thinking about dinner", "en", false));
    await until(() => out.some((m) => m.t === "caption" && m.tail === "so I was thinking about dinner"), 2000);
    assert.deepEqual(phraseCalls.slice(before), [], "English words for an English reader are never sent for translation");
  } finally {
    pl.stop();
  }
});

// I. A short sentence ("Yes.") waits for its whole-sentence translation; the next sentence's
//    preview or first phrase could land first, and the phone lists lines in the order they
//    arrive: "Yes." then showed up after the sentence that followed it.
for (const [style, styles] of [["live", liveOnly], ["steady", steadyOnly]] as const) {
  await scenario(`lines appear in the order they were said (${style})`, async () => {
    const out: any[] = [];
    const own: any[] = [];
    const pl = new SpeakerPipeline(hostFor(`test-I-${style}`, out, { toSpeaker: (m: any) => own.push(m), styles }));
    try {
      pl.setLanguages("en-AU", "tr-TR");
      const ws = await openStream(pl);
      llmHook = (q) => (q.phrase === null ? { delay: 800 } : undefined);
      push(ws, [tok("Yes.", true), tok("<end>", true)]);
      push(ws, [tok("and then I went down to the market, near the harbour I think", true)]);
      await until(() => out.some((m) => m.t === "caption" && m.stage === "final" && m.text === "TAM-CEVIRI"), 4000);
      await until(() => out.some((m) => m.t === "caption" && /went down/.test(`${m.text} ${m.tail ?? ""}`)), 4000);
      const order = [...new Set(out.filter((m) => m.t === "caption" && (m.text || m.tail)).map((m) => m.id))];
      const ids = [...new Set(own.filter((m) => m.t === "own").map((m) => `${m.id}~s`))];
      assert.deepEqual(order, ids, "first sentence first");
      // Nothing of the second sentence was lost by waiting.
      push(ws, [tok("<end>", true)]);
      await until(() => out.filter((m) => m.t === "caption" && m.stage === "final").length === 2, 4000);
      assert.equal(out.filter((m) => m.t === "caption" && m.stage === "final")[1].text, "[and then I went down to the market,] [near the harbour I think]");
    } finally {
      pl.stop();
    }
  });
}

//    Steady and Live readers of the same speaker each wait on their own: a line held back for
//    one is not sent again to the other.
await scenario("lines appear in the order they were said (both kinds of reader): each line once", async () => {
  const out: any[] = [];
  const pl = new SpeakerPipeline(hostFor("test-I-both", out, { styles: () => ({ steady: true, instant: true }) }));
  try {
    pl.setLanguages("en-AU", "tr-TR");
    const ws = await openStream(pl);
    llmHook = (q) => (q.phrase === null ? { delay: 800 } : undefined);
    // The first sentence is on a Live reader's screen (faintly) before it ends; a steady reader
    // has nothing of it until its whole-sentence translation lands.
    push(ws, [tok("see you over there", false)]);
    await until(() => out.some((m) => m.style === "instant" && m.tail), 3000);
    push(ws, [tok("see you over there.", true), tok("<end>", true)]);
    push(ws, [tok("and then I went down to the market, near the harbour I think", true)]);
    await sleep(300);
    push(ws, [tok("<end>", true)]);
    await until(() => out.filter((m) => m.t === "caption" && m.stage === "final").length >= 4, 6000);
    await sleep(300);
    for (const kind of ["steady", "instant"]) {
      const mine = out.filter((m) => m.t === "caption" && m.style === kind);
      const finals = mine.filter((m) => m.stage === "final");
      assert.deepEqual(finals.map((m) => m.text).sort(), ["TAM-CEVIRI", "[and then I went down to the market,] [near the harbour I think]"], `${kind}: each line finished once`);
      assert.equal(mine.find((m) => m.text || m.tail).id, finals.find((m) => m.text === "TAM-CEVIRI").id, `${kind}: first sentence first`);
      for (const f of finals) assert.equal(mine.filter((m) => m.id === f.id).at(-1), f, `${kind}: nothing after a line's final`);
    }
  } finally {
    pl.stop();
  }
});

//    When the speaker's pipeline stops (they left), nothing waits any longer: what was held
//    back goes out at once, while the other phone is still there to take it.
await scenario("the speaker leaves: a line held back behind an earlier one goes out at once", async () => {
  const out: any[] = [];
  const pl = new SpeakerPipeline(hostFor("test-I-stop", out, { styles: steadyOnly }));
  try {
    pl.setLanguages("en-AU", "tr-TR");
    const ws = await openStream(pl);
    llmHook = (q) => (q.phrase === null ? { delay: 1500 } : undefined);
    push(ws, [tok("Yes.", true), tok("<end>", true)]);
    push(ws, [tok("and then I went down to the market, near the harbour", true), tok(" I think", false)]);
    await sleep(400);
    assert.equal(out.filter((m) => m.t === "caption").length, 0, "held back behind the first sentence");
    pl.stop();
    assert.ok(out.some((m) => m.t === "caption" && m.text === "[and then I went down to the market,]"), "sent as the pipeline stops");
    await until(() => out.filter((m) => m.t === "caption" && m.stage === "final").length === 2, 6000);
  } finally {
    pl.stop();
  }
});

// J. Chinese with an English word in it. At the first space the sentence was re-counted in
//    "words" split at spaces, one of them all the characters so far: the count of what was already
//    translated then pointed past characters never shown ("然后回家做饭" here).
await scenario("Chinese with an English word in it: no characters are skipped", async () => {
  const out: any[] = [];
  const pl = new SpeakerPipeline(hostFor("test-J", out, { styles: steadyOnly }));
  try {
    pl.setLanguages("zh-CN", "en-AU");
    const ws = await openStream(pl);
    push(ws, [tok("我昨天去了商店买了很多东西，然后回家做饭", true)]);
    await until(() => out.some((m) => m.stage === "steady" && m.text === "[我昨天去了商店买了很多东西，]"));
    push(ws, [tok(" 用 iPhone 拍了照片发给朋友看看", true), tok("<end>", true)]);
    await until(() => !!finalOf(out), 4000);
    assert.equal(finalOf(out).text, "[我昨天去了商店买了很多东西，] [然后回家做饭 用 iPhone 拍了照片发给朋友看看]");
  } finally {
    pl.stop();
  }
  // How such a sentence is counted: by character, a Latin word or a number whole.
  assert.deepEqual(wideUnits("我用 Google Maps，找路"), ["我", "用", " Google", " Maps，", "找", "路"]);
  assert.equal(wideUnits("  我昨天 去了 iPhone 15 店 ").join(""), "我昨天 去了 iPhone 15 店", "the units joined give the text back");
});

// K. The translator is shown the speaker's next words only where the verb comes late (Turkish,
//    Japanese, Hindi, Persian; German and Dutch too). From English they tempted it to write those
//    words early, and the next phrase wrote them again: "Sahile gitmeyi düşünüyordum sahile" (seen
//    with the real model). And only words that are final: one still being recognised can change
//    (Turkish says "not" inside the verb), after the line was written around it.
await scenario("the next words are shown to the translator only where the verb comes late, and only final ones", async () => {
  const cases: [speaks: string, reads: string, phrase: string, more: string, live: string, ahead: string | null][] = [
    ["en-AU", "tr-TR", "I was thinking that maybe we could all go,", " to the beach on", " Sunday", null],
    ["es-ES", "en-AU", "estaba pensando que a lo mejor podríamos ir,", " a la playa el", " domingo", null],
    ["ar-SA", "en-AU", "كنت أفكر أنه ربما يمكننا أن نذهب،", " إلى الشاطئ يوم", " الأحد", null],
    ["zh-CN", "en-AU", "我在想我们这个周末也许可以一起，", "去海边玩一下", "好吗", null],
    ["tr-TR", "en-AU", "ben de diyordum ki hep beraber bu hafta sonu,", " plaja gidelim", " mi acaba", "plaja gidelim"],
    ["de-DE", "en-AU", "ich habe mir gedacht, dass wir am Wochenende alle zusammen,", " an den", " Strand fahren", "an den"],
    ["hi-IN", "en-AU", "मैं सोच रहा था कि शायद हम सब इस सप्ताहांत,", " समुद्र तट", " पर चलें", "समुद्र तट"],
    ["fa-IR", "en-AU", "داشتم فکر می‌کردم که شاید همه با هم آخر هفته،", " به ساحل", " برویم خوبه", "به ساحل"],
    // Without spaces between words: twice as many characters as words.
    ["ja-JP", "en-AU", "今度の週末はみんなで一緒に、", "海に行こうと", "思って", "海に行こうと"],
  ];
  for (const [speaks, reads, phrase, more, live, ahead] of cases) {
    const out: any[] = [];
    const seen: string[] = [];
    const pl = new SpeakerPipeline(hostFor(`test-K-${speaks}`, out, { styles: steadyOnly }));
    try {
      // (This phrase only: the pipeline before, stopped, still finishes what was said to it.)
      llmHook = (q) => void (q.phrase === phrase && seen.push(q.content));
      pl.setLanguages(speaks, reads);
      const ws = await openStream(pl);
      push(ws, [tok(phrase, true), tok(more, true), tok(live, false)]);
      await until(() => out.some((m) => m.stage === "steady"));
    } finally {
      pl.stop();
    }
    assert.ok(seen.length, speaks);
    if (ahead === null) assert.ok(!seen.some((c) => c.includes("<next_words>")), `${speaks}: only the phrase itself`);
    else assert.ok(seen[0].includes(`<next_words>${ahead}</next_words>`), `${speaks}: the words that are coming, the final ones only: ${seen[0].match(/<next_words>.*<\/next_words>/)?.[0]}`);
  }
});
// When the translator does write a word early and then again, at the join: shown once, and the
// phrase counts as answered (no whole-sentence translation in its place). This held already.
await scenario("a word the translator wrote early is not shown twice", async () => {
  assert.equal(dropRepeat("Bu akşam ödevimle", "ödevimle"), "");
  assert.equal(dropRepeat("Bu akşam ödevimle", "ödevimle."), "");
  const out: any[] = [];
  const pl = new SpeakerPipeline(hostFor("test-K2", out, { styles: steadyOnly }));
  try {
    pl.setLanguages("en-AU", "tr-TR");
    const ws = await openStream(pl);
    let whole = 0;
    llmHook = (q) => (q.phrase === null ? void whole++ : { text: q.final ? "ödevimle." : "Bu akşam bana yardım eder misin, ödevimle" });
    push(ws, [tok("can you help me out tonight, with my", true), tok(" assign", false)]);
    await until(() => out.some((m) => m.stage === "steady"), 3000);
    push(ws, [tok(" assignment.", true), tok("<end>", true)]);
    await until(() => !!finalOf(out), 4000);
    assert.equal(finalOf(out).text, "Bu akşam bana yardım eder misin, ödevimle");
    assert.equal(whole, 0);
  } finally {
    pl.stop();
  }
});

// L. A phrase that comes back empty counts as a miss and goes out again. With no new words the
//    answer is the same: it was asked again the moment it came back, over and over, for as long
//    as the sentence stayed open.
await scenario("an empty reply is not asked for again until there are more words", async () => {
  const out: any[] = [];
  const pl = new SpeakerPipeline(hostFor("test-L", out, { styles: steadyOnly }));
  try {
    pl.setLanguages("en-AU", "tr-TR");
    const ws = await openStream(pl);
    let asked = 0;
    llmHook = (q) => (q.phrase !== null && !q.phrase.includes("fish") ? (asked++, { text: "[nothing]" }) : undefined);
    push(ws, [tok("so yesterday I went to the market,", true)]);
    await until(() => asked >= 2);
    await sleep(1000);
    assert.equal(asked, 2, "asked once (and checked once), not in a loop, nor again at the pause");
    // More words: the whole stretch goes out again, nothing skipped.
    push(ws, [tok(" and I bought some fresh fish for dinner,", true)]);
    await until(() => out.some((m) => m.stage === "steady" && m.text === "[so yesterday I went to the market, and I bought some fresh fish for dinner,]"));
    push(ws, [tok("<end>", true)]);
    await until(() => !!finalOf(out), 4000);
    assert.equal(finalOf(out).text, "[so yesterday I went to the market, and I bought some fresh fish for dinner,]");
  } finally {
    pl.stop();
  }
  // "…with my" and then "assignment": the translator may answer [nothing] for words it cannot say
  // yet. They go out again with the word that completes them: one whole line, nobody told "missed".
  const out3: any[] = [];
  let missed = 0;
  const pl3 = new SpeakerPipeline(hostFor("test-L3", out3, { styles: steadyOnly, missed: () => missed++ }));
  try {
    pl3.setLanguages("en-AU", "tr-TR");
    const ws = await openStream(pl3);
    const asked: string[] = [];
    llmHook = (q) => (q.phrase === null ? undefined : (asked.push(q.phrase), q.phrase.endsWith("with my") ? { text: "[nothing]" } : undefined));
    push(ws, [tok("could you help me out tonight with my", true)]);
    await until(() => asked.length >= 2);
    push(ws, [tok(" assignment, please,", true), tok(" if you", false)]);
    await until(() => out3.some((m) => m.stage === "steady"), 3000);
    push(ws, [tok(" if you can.", true), tok("<end>", true)]);
    await until(() => !!finalOf(out3), 4000);
    assert.equal(finalOf(out3).text, "[could you help me out tonight with my assignment, please,] [if you can.]");
    assert.equal(missed, 0);
  } finally {
    pl3.stop();
  }
  // Fast speech with no commas: the phrase that came back empty was a long one (words had piled
  // up). It still goes out again, with the next phrase's worth of words, while they talk.
  const out2: any[] = [];
  const pl2 = new SpeakerPipeline(hostFor("test-L2", out2, { styles: steadyOnly }));
  try {
    pl2.setLanguages("en-AU", "tr-TR");
    const ws = await openStream(pl2);
    let asked = 0;
    llmHook = (q) => (q.phrase !== null && ++asked <= 2 ? { text: "[nothing]" } : undefined);
    const words = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => ` word${from + i + 1}`).join("");
    push(ws, [tok(words(0, 16).trim(), true)]);
    await until(() => asked >= 2);
    push(ws, [tok(words(16, 26), true)]);
    await until(() => out2.some((m) => m.stage === "steady"));
    const shown = out2.find((m) => m.stage === "steady").text;
    assert.ok(shown.startsWith("[word1 word2 ") && shown.includes(" word20 "), `from the first word, past the phrase that was empty: ${shown}`);
    push(ws, [tok("<end>", true)]);
    await until(() => !!finalOf(out2), 4000);
    assert.deepEqual(finalOf(out2).text.replace(/[\[\]]/g, "").split(" "), words(0, 26).trim().split(" "), "every word once, in order");
  } finally {
    pl2.stop();
  }
});

// M. The closing phrase comes back empty (the translator says its words are on screen already; it
//    may be right, it may not: the end of a sentence was lost that way). The whole sentence is
//    translated and becomes the line. When that fails once and the phrase comes back empty again,
//    it is the whole sentence that is asked for again (it used to be the same phrase twice more,
//    for the same answer, and then half a line and "missed"). And it always ends.
await scenario("an empty closing phrase: the whole sentence completes the line, tried twice, and it ends", async () => {
  for (const kind of ["rescued", "rescued at the second try", "nothing works"] as const) {
    const out: any[] = [];
    let missed = 0;
    const pl = new SpeakerPipeline(hostFor(`test-M-${kind}`, out, { styles: steadyOnly, missed: () => missed++ }));
    try {
      pl.setLanguages("en-AU", "tr-TR");
      const ws = await openStream(pl);
      let closing = 0;
      let whole = 0;
      llmHook = (q) => {
        if (q.phrase === null) return ++whole > (kind === "rescued" ? 0 : kind === "nothing works" ? 9 : 1) ? undefined : { fail: true };
        if (q.final) return closing++, { text: "[nothing]" };
      };
      push(ws, [tok("so yesterday I went to the market,", true), tok(" and I", false)]);
      await until(() => out.some((m) => m.stage === "steady" && m.text === "[so yesterday I went to the market,]"));
      push(ws, [tok(" and I bought some fresh fish for dinner.", true), tok("<end>", true)]);
      await until(() => !!finalOf(out), 12000);
      await sleep(300);
      if (kind === "nothing works") {
        // The line settles on what is shown, and the people are told.
        assert.equal(finalOf(out).text, "[so yesterday I went to the market,]");
        assert.ok(closing <= 6, `the closing phrase is tried three times at most: ${closing}`);
        assert.equal(whole, 2, "the whole sentence: twice");
        assert.equal(missed, 1, "told once");
      } else {
        assert.equal(finalOf(out).text, "TAM-CEVIRI");
        // Asked and checked once each time, never again while the whole sentence is on its way.
        assert.equal(closing, kind === "rescued" ? 2 : 4);
        assert.equal(whole, kind === "rescued" ? 1 : 2);
        assert.equal(missed, 0, "nothing was missed");
      }
      assert.equal(out.filter((m) => m.stage === "final").length, 1, "one final line");
    } finally {
      pl.stop();
    }
  }
});

// N. Soniox revises the words it is still recognising, and a phrase may already hold them. Where
//    the translated words end now was found by counting letters alone: a word taken back (or
//    written shorter, "three thirty" as "3:30") made the count run on over the next words, which
//    were then never translated.
await scenario("a word Soniox takes back does not cost the reader the next one", async () => {
  const out: any[] = [];
  const pl = new SpeakerPipeline(hostFor("test-N", out, { styles: steadyOnly }));
  try {
    pl.setLanguages("en-AU", "tr-TR");
    const ws = await openStream(pl);
    // A short pause: the phrase goes out with words still being recognised.
    push(ws, [tok("and the then we went", false)]);
    await until(() => out.some((m) => m.stage === "steady" && m.text === "[and the then we went]"), 3000);
    push(ws, [tok("and then we went home after lunch.", true), tok("<end>", true)]);
    await until(() => !!finalOf(out), 4000);
    assert.equal(finalOf(out).text, "[and the then we went] [home after lunch.]");
  } finally {
    pl.stop();
  }
  const w = (t: string) => t.split(" ");
  assert.equal(realign(w("and then we went home after"), "and the then we went", " ", 5), 4, "a word was taken back");
  assert.equal(realign(w("we went to the market a bit late"), "we went to the markets", " ", 5), 5, "a word got shorter");
  assert.equal(realign(w("I'll be there at 3:30 so wait for me"), "I'll be there at three thirty", " ", 6), 4, "nothing alike: from the first changed word");
  assert.equal(realign(w("I went to the marketplace so"), "I went to the market", " ", 5), 5, "a word got longer");
});

// P. In person: the words are fed from a shared stream that only transcribes. After four failed
//    phrases the pipeline switched to "Soniox translates" for five minutes, and there is no such
//    thing there: no subtitles while they spoke, sentences shown as the untranslated words.
await scenario("In person (words fed from a shared stream): the translator failing never switches to a backup that isn't there", async () => {
  const out: any[] = [];
  const pl = new SpeakerPipeline(hostFor("test-P", out, { styles: liveOnly }));
  try {
    pl.setLanguages("en-AU", "tr-TR");
    let down = true;
    let asked = 0;
    llmHook = (q) => (q.phrase !== null && !q.preview ? (asked++, down ? { fail: true } : undefined) : down ? { fail: true } : undefined);
    const before = configs;
    pl.feed([tok("so yesterday I went to the market,", true), tok(" and I", false)] as any);
    await until(() => asked >= 5, 8000);
    // Asked again, a little later each time: not as fast as it fails.
    const then = asked;
    await sleep(1000);
    assert.ok(asked - then <= 3, `not hammered while it is down: ${asked - then} more in a second`);
    down = false;
    await until(() => out.some((m) => m.text === "[so yesterday I went to the market,]"), 4000);
    pl.feed([tok(" and I bought some fresh fish for dinner.", true), tok("<end>", true)] as any);
    await until(() => !!finalOf(out), 4000);
    assert.equal(finalOf(out).text, "[so yesterday I went to the market,] [and I bought some fresh fish for dinner.]");
    assert.ok(out.filter((m) => m.t === "caption").every((m) => m.id.endsWith("~s")), "one line, the translator's");
    assert.equal(configs, before, "no stream of its own was opened");
  } finally {
    pl.stop();
  }
});

if (failed.length) {
  console.log(`\n${failed.length} FAILED:\n${failed.map((f) => `  ${f}`).join("\n")}`);
  process.exit(1);
}
llm.close();

// 7. Anti-flicker edit-distance rule
assert.equal(isTrivialEdit("Bunu yarın yaparız.", "bunu yarın yaparız"), true);
assert.equal(isTrivialEdit("I am going to the store tomorrow.", "I'm going to the store tomorrow."), true);
assert.equal(isTrivialEdit("break your leg", "good luck"), false);
console.log("✓ trivial-edit detection");

// A "translation" that is the source handed back is caught (Turkish in, Turkish out).
delete process.env.ECHO_CHECK;
assert.equal(looksUntranslated("bugün akşam yemeğe çıkalım mı", "bugün akşam yemeğe çıkalım mı?"), true);
assert.equal(looksUntranslated("bugün akşam yemeğe çıkalım mı", "Shall we go out for dinner tonight?"), false);
assert.equal(looksUntranslated("Ayşe", "Ayşe"), false);
console.log("✓ untranslated replies are rejected");

// Words of the speaker's language left in a translation are caught (and names are not).
assert.deepEqual(leftovers("Allah Allah bu da nerden çıktı şimdi", "Allah Allah, where did that come from now?", "tr-TR", "en-AU"), ["Allah Allah"]);
assert.deepEqual(leftovers("ya hani geçen sene konuşmuştuk", "ya, you know, we talked about it last year", "tr", "en"), ["ya"]);
assert.deepEqual(leftovers("ya hani geçen sene konuşmuştuk", "you know, we talked about it last year", "tr", "en"), []);
assert.deepEqual(leftovers("ya geliyorum", "ya voy", "tr", "es"), [], "Spanish has its own 'ya'");
assert.deepEqual(leftovers("привет, как дела", "hi, как дела", "ru", "en"), ["как дела"]);
assert.deepEqual(leftovers("Ezgi geldi", "Ezgi came", "tr", "en", ["Ezgi"]), []);
assert.deepEqual(leftovers("Мия спит", "Мия is asleep", "ru", "en", ["Мия"]), [], "a saved name in its own script is fine");
console.log("✓ words left in the speaker's language are caught; names are left alone");

// A phrase that starts by repeating the end of the line loses the repeat.
assert.equal(dropRepeat("we'd need to rent a car, because public transport is pretty limited there", "public transport is pretty limited there, what do you reckon?"), "what do you reckon?");
assert.equal(dropRepeat("I went to the market", "and bought some fish"), "and bought some fish");
assert.equal(dropRepeat("it's very very", "very good"), "very good", "one or two repeated words are left alone");
assert.equal(dropRepeat("so we should look at hotels now", "so we should look at hotels now"), "");
assert.equal(dropRepeat("otherwise the prices", "prices are going up a lot"), "are going up a lot");
assert.equal(dropRepeat("no", "no, wait, I meant tomorrow"), "no, wait, I meant tomorrow");
assert.equal(dropRepeat("and suddenly ran into Mia", "ran into her, so we grabbed a chai"), "so we grabbed a chai");
assert.equal(dropRepeat("I told my sister", "told her everything"), "told her everything", "a new verb about her is kept");
console.log("✓ a phrase never repeats the end of the subtitle");

// Words already translated, found again after Soniox revised them.
const w = (s: string) => s.split(" ");
assert.equal(realign(w("Dün akşam bir şey yaptık, sonra eve"), "Dün akşam bir şey yaptık,", " ", 5), 5, "unchanged");
assert.equal(realign(w("Dün akşam bişey yaptık, sonra eve"), "Dün akşam bir şey yaptık,", " ", 5), 4, "two words became one");
assert.equal(realign(w("Dün akşam bir şey yaptık, sonra eve"), "Dün akşam bişey yaptık,", " ", 4), 5, "one word became two");
assert.equal(realign(w("I went to the market , so"), "I went to the market", " ", 5), 5, "unchanged words keep the count");
assert.equal(realign(w("I went to the mar ket so"), "I went to the market", " ", 5), 6, "a word split");
assert.equal(realign(w("I went to them a ket so"), "I went to the market", " ", 5), 6, "boundaries moved: found by letters");
assert.equal(realign(w("so"), "so yesterday I went", " ", 4), 1, "words dropped");
assert.equal(realign(Array.from("我昨天去了商店"), "我昨天去了", "", 5), 5);
console.log("✓ revised words: the translated part is found again by its letters");

// "her" for a Turkish "o" with nothing saying who it is gets a second look; "annem" explains it.
assert.deepEqual(guessedGender("I'll call her again", "içim rahat etmedi bi daha arıycam onu", "tr", "en"), ["her"]);
assert.deepEqual(guessedGender("I'll call her again", "annem hasta bi daha arıycam onu", "tr", "en"), []);
assert.deepEqual(guessedGender("I'll call them again", "bi daha arıycam onu", "tr", "en"), []);
assert.deepEqual(guessedGender("she is tired", "она устала", "ru", "en"), [], "Russian says so itself");
assert.deepEqual(guessedGender("she still talks non-stop", "kilo vermiş ama hala aynı çok konuşuyo", "tr", "en"), ["she"], "'hala' (still) and 'kızma' (don't be angry) are not family words");
console.log("✓ a guessed he/she from a language without one is checked");

// The translator explaining itself, or saying there's nothing to add, never reaches the screen.
assert.equal(subtitleOnly('The subtitle so far already ends with "walked the rest of the way", so "gittim" (I went) adds nothing new.'), "");
assert.equal(subtitleOnly("[nothing]"), "");
// An empty reply loses meaning unless the phrase is only fillers, or a verb-last language's closing verb.
assert.equal(phraseHasMeaning("assignment", "en-AU"), true);
assert.equal(phraseHasMeaning("um yeah", "en-AU"), false);
assert.equal(phraseHasMeaning("gittim", "tr-TR"), false);
assert.equal(phraseHasMeaning("作业", "zh"), true);
assert.equal(subtitleOnly("there's nothing new at work"), "there's nothing new at work");
console.log("✓ the translator's notes to itself are never shown");

// Gender only goes to the translator where the words need it (English source).
assert.deepEqual(relevantPeople("I'm so tired", "en-AU", { speaker: "f" }), { speaker: "f", listener: undefined });
assert.equal(relevantPeople("My teacher was happy with us", "en-AU", { speaker: "f" }), undefined);
assert.deepEqual(relevantPeople("Are you ready?", "en", { speaker: "f", listener: "m" }), { speaker: undefined, listener: "m" });
assert.deepEqual(relevantPeople("Çok yoruldum", "tr", { speaker: "f" }), { speaker: "f" });
console.log("✓ gender is passed only where it matters");

// A name said in another accent: "Ezgi" heard as "esky". Recognition drops the competing slang
// term for this call, and the translator is told the word may be the name.
const ctxEzgi = sonioxContext("en-AU", ["Max", "Ezgi"]);
assert.ok(ctxEzgi.terms.includes("Ezgi") && !ctxEzgi.terms.includes("esky"), "esky gives way to Ezgi");
assert.ok(sonioxContext("en-AU", ["Max"]).terms.includes("esky"), "esky stays when no Ezgi is in the call");
assert.match(namesTag(["Max", "Ezgi"], "hey esky how was your day"), /"esky" may be Ezgi/);
assert.doesNotMatch(namesTag(["Max", "Ezgi"], "see you tomorrow"), /name_hints/);
console.log("✓ a name heard as a similar word is flagged, and doesn't lose to slang");

// A model second-guessing itself in the visible reply never reaches the screen.
assert.equal(subtitleOnly("Arre yaar, bas karo.\nWait, I should check: the target is English.\nHey, come on, enough already."), "Hey, come on, enough already.");
assert.equal(subtitleOnly("  Dude, that was legendary  "), "Dude, that was legendary");
assert.equal(subtitleOnly("Note: casual register\nSee you tomorrow!"), "See you tomorrow!");
assert.equal(subtitleOnly('"sarı gagalı ördekler için"'), "sarı gagalı ördekler için");
assert.equal(subtitleOnly("…and then we left"), "and then we left");
console.log("✓ subtitle-only cleanup");

wss.close();
console.log("\nPIPELINE TESTS PASSED");
process.exit(0);
