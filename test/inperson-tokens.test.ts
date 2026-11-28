// In person with Soniox-like token streams: sub-word tokens with leading spaces, a language tag on
// every word (none on "<end>"/"<fin>" and on some punctuation), no translation_status, words still
// being recognised re-sent with every response, tags that change when a word is finished,
// loanwords, quick turns without an endpoint, "<fin>" only after the server asks to finalize.
// Fake Soniox, fake Claude. Run: npx tsx test/inperson-tokens.test.ts
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { reply } from "./sse";

process.env.SONIOX_API_KEY = "x";
process.env.SONIOX_URL = "ws://localhost:3985";
process.env.ANTHROPIC_API_KEY = "x";
process.env.ANTHROPIC_BASE_URL = "http://localhost:3984";
process.env.ECHO_CHECK = "off";

type Conn = { ws: WebSocket; config: any; finalizes: number[]; audio: number };
const conns: Conn[] = [];
/** What the fake Soniox does with a connection: answer, or refuse with an error. */
let onConnect: (c: Conn) => void = () => {};
const soniox = new WebSocketServer({ port: 3985 });
soniox.on("connection", (ws) => {
  const c: Conn = { ws, config: null, finalizes: [], audio: 0 };
  conns.push(c);
  ws.on("message", (m, binary) => {
    if (binary) return void c.audio++;
    const j = JSON.parse(String(m));
    if (!c.config) {
      c.config = j;
      onConnect(c);
    } else if (j.type === "finalize") c.finalizes.push(Date.now());
  });
});
const llm = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const j = JSON.parse(body);
    const content = String(j.messages[0].content);
    const to = content.match(/<languages>.*? to (\w+)/)?.[1] ?? "?";
    const text = (content.match(/<new_phrase[^>]*>([\s\S]*?)<\/new_phrase>/)?.[1] ?? content.match(/<fragment>([\s\S]*?)<\/fragment>/)?.[1] ?? content.match(/<utterance[^>]*>([\s\S]*?)<\/utterance>/)?.[1] ?? "").trim();
    reply(res, j, "m", `[${to}] ${text}`);
  });
}).listen(3984);

const { InPersonSession, splitBySide } = await import("../server/inperson");
const { SonioxStream } = await import("../server/soniox");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => boolean, what: string, ms = 4000) => {
  const t = Date.now();
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error(`timeout: ${what}`);
    await sleep(10);
  }
};

/** Soniox-style tokens: split into words (and a long word into pieces), a space in front of each. */
type Tok = { text: string; is_final: boolean; language?: string };
function toks(text: string, language: string | undefined, is_final: boolean): Tok[] {
  const out: Tok[] = [];
  text.split(" ").forEach((w, i) => {
    const pre = i || text.startsWith(" ") ? " " : "";
    const m = w.match(/^(.*?)([?.!,]?)$/)!;
    // Words of 7+ letters come in two pieces, as Soniox's sub-word tokens do.
    const pieces = m[1].length >= 7 ? [m[1].slice(0, 4), m[1].slice(4)] : [m[1]];
    pieces.forEach((p, k) => p && out.push({ text: (k ? "" : pre) + p, is_final, ...(language ? { language } : {}) }));
    if (m[2]) out.push({ text: m[2], is_final, ...(language ? { language } : {}) });
  });
  return out.filter((t) => t.text.trim() || t.text === " ");
}
const F = (text: string, lang?: string) => toks(text, lang, true);
const L = (text: string, lang?: string) => toks(text, lang, false);
const END = { text: "<end>", is_final: true };
const FIN = { text: "<fin>", is_final: true };
const say = (c: Conn, ...tokens: Tok[][]) => c.ws.send(JSON.stringify({ tokens: tokens.flat(), final_audio_proc_ms: 0, total_audio_proc_ms: 0 }));

function phone() {
  const got: any[] = [];
  const ws = { OPEN: 1, readyState: 1, send: (m: string) => got.push(JSON.parse(m)) } as any;
  const session = new InPersonSession(ws, "test");
  const own = (by: "me" | "them") => got.filter((m) => m.t === "own" && m.by === by);
  return {
    session,
    got,
    /** Last state of each line this side said (by id), as the phone keeps it. */
    said: (by: "me" | "them") => [...new Map(own(by).map((m) => [m.id, m])).values()].filter((m) => m.text).map((m) => m.text),
    lastOwn: (by: "me" | "them") => own(by).at(-1),
    /** Settled captions on a half. */
    caps: (half: "me" | "them") => got.filter((m) => m.t === "cap" && m.for === half && m.stage === "final" && m.text).map((m) => m.text),
  };
}
async function started(theirs: string | null) {
  const p = phone();
  const before = conns.length;
  p.session.message({ t: "start", mine: "en-AU", theirs });
  await until(() => conns.length > before && !!conns.at(-1)!.config, "stream opened");
  return { ...p, c: conns.at(-1)! };
}

// 0. The rule on its own.
{
  const mine = (l: string) => l === "en";
  const w = (text: string, language?: string) => toks(text, language, true) as any[];
  const run = (...t: any[][]) => {
    const s = splitBySide(t.flat(), mine, { cur: null, ended: false });
    s.out[s.runTo].push(...s.run);
    const text = (x: any[]) => x.filter((t) => !t.text.startsWith("<")).map((t) => t.text).join("").trim();
    return { me: text(s.out.me), them: text(s.out.them) };
  };
  assert.deepEqual(run(w("Bu akşam", "tr"), w(" party", "en"), w(" var mı?", "tr")), { me: "", them: "Bu akşam party var mı?" }, "a loanword stays in the sentence");
  assert.deepEqual(run(w("OK", "en"), w(" yarın görüşürüz", "tr")), { me: "", them: "OK yarın görüşürüz" }, "a loanword at the start too");
  assert.deepEqual(run(w("I went to the", "en"), w(" market", "tr"), w(" and bought bread", "en")), { me: "I went to the market and bought bread", them: "" }, "a mistagged word stays");
  assert.deepEqual(run(w("Do you want tea?", "en"), w(" Evet", "tr"), [END]), { me: "Do you want tea?", them: "Evet" }, "a short reply after a question is theirs");
  assert.deepEqual(run(w("Do you want tea?", "en"), w(" Evet lütfen.", "tr"), [END]), { me: "Do you want tea?", them: "Evet lütfen." }, "a quick reply without an endpoint is theirs");
  assert.deepEqual(run(w("Tea?", "en"), w(" Evet.", "tr"), w(" Great, two then.", "en")), { me: "Tea? Great, two then.", them: "Evet." }, "a one-word sentence between theirs is theirs");
  assert.deepEqual(run(w("Nerede", "tr"), w("?"), [END]), { me: "", them: "Nerede?" }, "untagged punctuation goes with its words");
  assert.deepEqual(run(w("I really like", "en"), w(" bence çok güzel", "tr"), w(" this place", "en"), [END]), { me: "I really like this place", them: "bence çok güzel" }, "talking over each other");
  console.log("✓ who said which words: loanwords, stray tags, quick replies, untagged punctuation");
}

// 1. A sentence as Soniox sends it: pieces, re-sent while recognised, then finished with "<end>".
{
  const p = await started("tr-TR");
  assert.deepEqual(p.c.config.language_hints, ["en", "tr"]);
  say(p.c, L("Where", "en"));
  say(p.c, L("Where is", "en"));
  say(p.c, F("Where is", "en"), L(" the market", "en"));
  say(p.c, F(" the market?", "en"), [END]);
  await until(() => p.caps("them").length > 0, "translated for them");
  assert.deepEqual(p.said("me"), ["Where is the market?"]);
  assert.match(p.caps("them")[0], /^\[Turkish\] Where is the market\?/);
  assert.deepEqual(p.said("them"), [], "nothing on their side");
  p.session.close("test");
  console.log("✓ a sentence in pieces, re-sent while recognised, is one line, translated");
}

// 2. A Turkish sentence with an English word in it stays whole, on their side.
{
  const p = await started("tr-TR");
  say(p.c, L("Bu akşam", "tr"), L(" party", "en"));
  say(p.c, F("Bu akşam", "tr"), L(" party", "en"), L(" var", "tr"));
  say(p.c, F(" party", "en"), F(" var mı?", "tr"), [END]);
  await until(() => p.caps("me").length > 0, "translated for me");
  assert.deepEqual(p.said("them"), ["Bu akşam party var mı?"]);
  assert.match(p.caps("me")[0], /^\[English\] Bu akşam party var mı\?/);
  assert.deepEqual(p.said("me"), [], "the English word is not shown as something I said");
  assert.deepEqual(p.caps("them"), [], "nor translated for them on its own");
  p.session.close("test");
  console.log("✓ a loanword stays in its sentence (it used to go to the other side, translated alone)");
}

// 3. A word first heard as English turns out Turkish when finished: no ghost line left on my side.
{
  const p = await started("tr-TR");
  say(p.c, L("Merhaba", "en"));
  await until(() => p.said("me").length > 0, "shown while recognised");
  say(p.c, F("Merhaba", "tr"), F(" nasılsın?", "tr"), [END]);
  await until(() => p.caps("me").length > 0, "translated for me");
  assert.deepEqual(p.said("them"), ["Merhaba nasılsın?"]);
  assert.deepEqual(p.said("me"), [], "the ghost line is cleared");
  assert.equal(p.lastOwn("me").final, true, "and I'm not shown as still talking");
  p.session.close("test");
  console.log("✓ a word whose language changes moves over without leaving a ghost behind");
}

// 4. Quick turns without an endpoint between them, and the floor changing on a full stop.
{
  const p = await started("tr-TR");
  say(p.c, F("Do you want tea?", "en"), L(" Evet", "tr"));
  say(p.c, F(" Evet", "tr"), F(" lütfen.", "tr"), [END]);
  await until(() => p.caps("me").length > 0 && p.caps("them").length > 0, "both translated");
  assert.deepEqual(p.said("me"), ["Do you want tea?"]);
  assert.deepEqual(p.said("them"), ["Evet lütfen."]);
  p.session.close("test");
  console.log("✓ a quick reply with no pause before it goes to the right side");
}

// 5. Speech ends: the server asks Soniox to finalize; a second end within the rate limit is sent
// later, not dropped (dropped, the reply stayed untranslated until someone spoke again).
{
  let fins = 0;
  onConnect = (c) => {
    c.ws.on("message", (m, binary) => {
      if (!binary && JSON.parse(String(m)).type === "finalize") {
        fins++;
        if (fins === 1) say(c, F("Where is the market?", "en"), [FIN]);
        else say(c, F("İki sokak ileride.", "tr"), [FIN]);
      }
    });
  };
  const p = await started("tr-TR");
  p.session.audio(Buffer.alloc(3200));
  say(p.c, L("Where is the market?", "en"));
  p.session.message({ t: "speech", on: false });
  await until(() => p.caps("them").length > 0, "first sentence");
  p.session.audio(Buffer.alloc(3200));
  say(p.c, L("İki sokak ileride.", "tr"));
  await sleep(20);
  p.session.message({ t: "speech", on: false });
  await until(() => p.caps("me").length > 0, "the quick reply is finalized too", 3000);
  assert.equal(p.c.finalizes.length, 2);
  assert.ok(p.c.finalizes[1] - p.c.finalizes[0] >= 1400, "still rate-limited");
  assert.deepEqual(p.said("them"), ["İki sokak ileride."]);
  onConnect = () => {};
  p.session.close("test");
  console.log("✓ a finalize asked for too soon is sent a moment later, not lost");
}

// 6. A finalize asked for while still connecting goes out once connected, after the audio.
{
  const before = conns.length;
  const stream = new SonioxStream({ source: "en", target: null, ref: "t" });
  stream.start();
  stream.sendAudio(Buffer.alloc(3200));
  stream.finalize();
  await until(() => conns.length > before && conns[before].finalizes.length === 1, "finalize after connecting");
  assert.equal(conns[before].audio, 1, "the audio went first");
  stream.close();
  console.log("✓ a finalize asked for while connecting is sent once connected");
}

// 7. Let them talk first: once their language is known, the stream is reopened at the next pause
// with their language in the hints (it was told mine only, for as long as people kept talking).
{
  const p = await started(null);
  assert.deepEqual(p.c.config.language_hints, ["en"]);
  p.session.audio(Buffer.alloc(3200));
  say(p.c, F("Merhaba", "tr"), F(" nasılsın", "tr"), F(" bugün?", "tr"));
  await until(() => p.got.some((m) => m.t === "lang"), "their language");
  await sleep(350); // nobody talking
  say(p.c, [FIN]);
  await until(() => p.caps("me").length > 0, "their first words translated");
  assert.deepEqual(p.said("them"), ["Merhaba nasılsın bugün?"]);
  await until(() => conns.at(-1) !== p.c && !!conns.at(-1)!.config, "a stream that knows their language");
  assert.deepEqual(conns.at(-1)!.config.language_hints, ["en", "tr"]);
  say(conns.at(-1)!, F("Çok güzel.", "tr"), [END]);
  await until(() => p.caps("me").length > 1, "translated from the new stream");
  p.session.close("test");
  console.log("✓ their language, once worked out, goes into the stream's hints at the next pause");
}

// 8. Soniox refuses (bad key, no credit): no reconnecting on every chunk of audio.
{
  onConnect = (c) => c.ws.send(JSON.stringify({ error_code: 402, error_message: "out of credit" }));
  const p = await started("tr-TR");
  await until(() => p.got.some((m) => m.t === "status" && m.state === "unavailable"), "unavailable");
  const before = conns.length;
  for (let i = 0; i < 10; i++) p.session.audio(Buffer.alloc(3200));
  await sleep(100);
  assert.equal(conns.length, before, "no new connection for a while");
  onConnect = () => {};
  p.session.close("test");
  console.log("✓ a refused stream isn't reopened for every chunk of audio");
}

// 9. A new connection (the phone came back) never reuses an earlier one's line ids.
{
  const ids = async () => {
    const p = await started("tr-TR");
    say(p.c, F("Hello there friend.", "en"), [END]);
    await until(() => p.caps("them").length > 0, "translated");
    p.session.close("test");
    return new Set(p.got.filter((m) => m.id).map((m) => m.id));
  };
  const a = await ids();
  const b = await ids();
  assert.ok(a.size > 0 && [...a].every((id) => !b.has(id)), `ids differ: ${[...a]} / ${[...b]}`);
  console.log("✓ line ids are unique across connections");
}

soniox.close();
llm.close();
console.log("\nIN PERSON TOKEN TESTS PASSED");
process.exit(0);
