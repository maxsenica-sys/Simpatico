// "Detect my language automatically": the per-sentence language rule, and captions for someone who
// switches languages mid-call (passed through when already in the reader's language, otherwise
// translated from the language actually spoken). Fake Soniox and fake Claude.
// Run: npx tsx test/multilang.test.ts
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { reply } from "./sse";

process.env.SONIOX_API_KEY = "x";
process.env.SONIOX_URL = "ws://localhost:3989";
process.env.ANTHROPIC_BASE_URL = "http://localhost:3988";
process.env.ECHO_CHECK = "off";
delete process.env.ANTHROPIC_API_KEY; // part 2 first: Soniox translates

const { SWITCH_RUN, sentenceLang, sureEnough, tokenWeight } = await import("../server/spokenlang");
const { sanitizeLang } = await import("../shared/lang");
const { SpeakerPipeline } = await import("../server/pipeline");
const { createRoom, detectFor, info, seat, updatePipelines } = await import("../server/rooms");
const { InPersonSession } = await import("../server/inperson");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => boolean, what: string, ms = 4000) => {
  const t = Date.now();
  while (!fn()) {
    if (Date.now() - t > ms) throw new Error(`timeout: ${what}`);
    await sleep(10);
  }
};
/** Soniox-style tokens: one per word, spaces in front, tagged with a language. */
const words = (text: string, language: string, is_final = true) =>
  text.split(" ").map((w, i) => ({ text: (i ? " " : "") + w, is_final, language, translation_status: "none" }));
const T = (text: string, language?: string) => ({ text, language });

// ------------------------------------------------------------------ 1. the rule
{
  const tr = "Bugün markete gittim ve çok yoruldum";
  const tokTr = (s: string) => s.split(" ").map((w) => T(` ${w}`, "tr"));
  const tokEn = (s: string) => s.split(" ").map((w) => T(` ${w}`, "en"));
  assert.equal(sentenceLang(tokTr(tr), "tr"), "tr", "all Turkish stays Turkish");
  assert.equal(sentenceLang(tokEn("I went to the shop and I am really tired now"), "tr"), "en", "a whole English sentence switches");
  assert.equal(sentenceLang([...tokTr("Bugün markete gittim"), T(" the", "en"), ...tokTr("ve çok yoruldum")], "tr"), "tr", "a stray English token does not flip it");
  assert.equal(sentenceLang([...tokEn("I went to the"), T(" market", "tr"), T(" ve", "tr"), ...tokEn("then home")], "en"), "en", "stray Turkish in English stays English");
  // Half and half: no clear majority, keep the language of the sentence before.
  assert.equal(sentenceLang([...tokTr("Bugün markete gittim"), ...tokEn("and it was great")], "tr"), "tr", "no clear majority: keep current");
  assert.equal(sentenceLang([...tokTr("Bugün markete gittim"), ...tokEn("and it was great")], "en"), "en", "...either way");
  // Majority by letters, but only scattered: needs a run.
  const scattered = [T(" ok", "en"), T(" ve", "tr"), T(" yes", "en"), T(" de", "tr"), T(" no", "en"), T(" so", "en")];
  assert.ok(scattered.filter((t) => t.language === "en").reduce((n, t) => n + tokenWeight(t.text), 0) < 3 * SWITCH_RUN);
  assert.equal(sentenceLang(scattered, "tr"), "tr", "scattered short words without a run do not switch");
  // Untagged tokens and languages that aren't allowed count for the current one.
  assert.equal(sentenceLang([T("Merhaba"), T(" nasılsın")], "tr"), "tr");
  assert.equal(sentenceLang(tokTr(tr).map((t) => ({ ...t, language: "az" })), "tr", (l) => l === "tr" || l === "en"), "tr", "not allowed: Azerbaijani misfire stays Turkish");
  assert.equal(sentenceLang(tokTr(tr).map((t) => ({ ...t, language: "az" })), "tr"), "az", "any language allowed: it switches");
  // Sub-word pieces count by length, so a long word made of pieces is a run.
  assert.equal(sentenceLang([T(" Ent", "de"), T("schul", "de"), T("digung", "de"), T(" bitte", "de")], "en"), "de");
  // Chinese characters carry more than a letter each.
  assert.ok(tokenWeight("北京") > tokenWeight("ab"));
  assert.equal(sentenceLang([T("我"), T("想", "zh"), T("去", "zh"), T("北京", "zh")], "en"), "zh", "four Chinese characters are enough");
  assert.equal(tokenWeight(" , . ?"), 0);
  assert.equal(sentenceLang([], "tr"), "tr");
  assert.equal(sureEnough(tokEn("I went home"), "en"), false, "too short to learn from");
  assert.equal(sureEnough(tokEn("I went home after work today"), "en"), true);
  console.log("✓ per-sentence language: majority by length, needs a clear run, sticky otherwise");
}

// ------------------------------------------------------------------ 2. the setting on the wire
{
  assert.deepEqual(sanitizeLang({ speaks: "tr-TR", reads: "tr-TR", ui: "tr" }), { speaks: "tr-TR", reads: "tr-TR", ui: "tr" }, "old phones: as before");
  assert.deepEqual(sanitizeLang({ speaks: "tr-TR", auto: "yes", known: ["en"] }), { speaks: "tr-TR", reads: "tr-TR", ui: "tr-TR" }, "only a real true turns it on");
  assert.deepEqual(sanitizeLang({ speaks: "tr-TR", auto: true, known: ["en-GB", "tr", "xx", 5, "de", "en"] })?.known, ["en", "de"], "known: supported, deduped, not the main one");
  console.log("✓ the setting travels with the join info; old phones behave as before");
}

// ------------------------------------------------------------------ fakes
const configs: any[] = [];
const sockets: WebSocket[] = [];
const soniox = new WebSocketServer({ port: 3989 });
soniox.on("connection", (ws) => {
  sockets.push(ws);
  ws.once("message", (m) => configs.push(JSON.parse(String(m))));
});
const llmCalls: { from: string; to: string; text: string }[] = [];
const llm = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const j = JSON.parse(body);
    const content = String(j.messages[0].content);
    // The speaker's own language comes with its region ("Turkish (Türkiye) to English (Australia)").
    const [, from = "?", to = "?"] = content.match(/<languages>(\w+)(?: \([^)]*\))? to (\w+)/) ?? [];
    const text = (content.match(/<new_phrase[^>]*>([\s\S]*?)<\/new_phrase>/)?.[1] ?? content.match(/<fragment>([\s\S]*?)<\/fragment>/)?.[1] ?? content.match(/<utterance[^>]*>([\s\S]*?)<\/utterance>/)?.[1] ?? "").trim();
    llmCalls.push({ from, to, text });
    reply(res, j, "m", `[${from}>${to}] ${text}`);
  });
}).listen(3988);
const push = (ws: WebSocket, tokens: object[]) => ws.send(JSON.stringify({ tokens }));
const audio = Buffer.alloc(3200);
const END = { text: "<end>", is_final: true, translation_status: "none" };

function pipeline(ref: string) {
  const reader: any[] = [];
  const speaker: any[] = [];
  const recorded: any[] = [];
  const settled: any[] = [];
  const p = new SpeakerPipeline({
    ref,
    label: "A",
    toReader: (m) => reader.push(m),
    toSpeaker: (m) => speaker.push(m),
    context: () => [],
    record: (l) => recorded.push(l),
    glossary: () => ({}),
    settled: (id, source, translation, lang) => settled.push({ id, source, translation, lang }),
  });
  return { p, reader, speaker, recorded, settled };
}
const finals = (reader: any[]) => reader.filter((m) => m.t === "caption" && m.stage === "final" && m.text).map((m) => m.text);

// ------------------------------------------------------------------ 3. Soniox translating (no Claude)
{
  const { p, reader, speaker } = pipeline("ml-soniox");
  p.setLanguages("tr-TR", "en-AU", { hints: ["tr", "en"], any: true });
  p.audio(audio);
  await until(() => configs.length === 1, "stream opens");
  const c = configs[0];
  assert.deepEqual(c.language_hints, ["tr", "en"]);
  assert.equal(c.language_hints_strict, false);
  assert.equal(c.enable_language_identification, true);
  assert.equal(c.translation?.target_language, "en", "Soniox translates into the reader's language");
  const ws = sockets[0];
  // English to an English reader: Soniox leaves it untranslated, the reader gets the words as said.
  push(ws, [...words("I am  at home now.", "en"), END]);
  await until(() => finals(reader).includes("I am at home now."), "English passed through");
  assert.ok(speaker.some((m) => m.t === "own" && m.final && m.lang === "en"), "the speaker's phone learns English");
  // Turkish, with a stray English token: translated.
  reader.length = 0;
  push(ws, [...words("Ben şimdi evdeyim", "tr"), { text: " okay", is_final: true, language: "en", translation_status: "original" }, ...words(" ve yorgunum.", "tr")]);
  push(ws, [{ text: "I am home now, okay, and tired.", is_final: true, translation_status: "translation", language: "en", source_language: "tr" }, END]);
  await until(() => finals(reader).includes("I am home now, okay, and tired."), "Turkish translated");
  // Strict, as before, when detection is off.
  p.setLanguages("tr-TR", "en-AU");
  p.audio(audio);
  await until(() => configs.length === 2, "strict stream");
  assert.deepEqual(configs[1].language_hints, ["tr"]);
  assert.equal(configs[1].language_hints_strict, true);
  assert.equal(configs[1].enable_language_identification, undefined);
  p.stop();
  console.log("✓ Soniox path: the reader's own language passes through, the rest is translated; off = strict");
}

// ------------------------------------------------------------------ 4. Claude writes the subtitles
process.env.ANTHROPIC_API_KEY = "x";
{
  const toEn = pipeline("ml-en");
  const toTr = pipeline("ml-tr");
  const detect = { hints: ["tr", "en"], any: true };
  toEn.p.setLanguages("tr-TR", "en-AU", detect);
  toTr.p.setLanguages("tr-TR", "tr-TR", detect);
  // Group call: one stream (the English reader's pipeline leads), the Turkish reader follows.
  toTr.p.follow(toEn.p);
  const before = configs.length;
  toEn.p.audio(audio);
  toTr.p.audio(audio);
  await until(() => configs.length === before + 1, "one shared stream");
  await sleep(100);
  assert.equal(configs.length, before + 1, "followers share the stream");
  assert.equal(configs.at(-1).translation, undefined, "Claude translates; Soniox only transcribes");
  const ws = sockets.at(-1)!;

  // An English sentence: English reader gets it as said, the Turkish reader a translation from English.
  push(ws, [...words("I am at home now.", "en"), END]);
  await until(() => finals(toEn.reader).includes("I am at home now."), "English as said for the English reader");
  await until(() => finals(toTr.reader).some((t) => t.startsWith("[English>Turkish]")), "English translated for the Turkish reader");
  assert.ok(!llmCalls.some((c) => c.to === "English" && c.text.includes("home now")), "no translation call for words already in English");
  assert.equal(toEn.recorded.at(-1).lang, "en", "context line has the spoken language");
  assert.ok(toEn.settled.every((s) => s.lang === "en"));

  // Back to Turkish: the English reader gets a translation from Turkish, the Turkish reader the words as said.
  for (const x of [toEn, toTr]) x.reader.length = 0;
  push(ws, [...words("Şimdi evdeyim ve çok yorgunum.", "tr"), END]);
  await until(() => finals(toEn.reader).some((t) => t.startsWith("[Turkish>English]")), "Turkish translated for the English reader");
  await until(() => finals(toTr.reader).includes("Şimdi evdeyim ve çok yorgunum."), "Turkish as said for the Turkish reader");
  assert.ok(!llmCalls.some((c) => c.to === "Turkish" && c.text.includes("yorgunum")), "no translation call for words already in Turkish");

  // A long sentence in phrases: every phrase goes out with the spoken language.
  for (const x of [toEn, toTr]) x.reader.length = 0;
  llmCalls.length = 0;
  push(ws, words("so yesterday I went to the market with my brother and we bought a lot of fruit", "en"));
  push(ws, [END]);
  await until(() => toTr.reader.some((m) => m.stage === "final" && m.text), "long English sentence settles");
  await until(() => finals(toEn.reader).some((t) => t.includes("fruit")), "long English sentence as said");
  assert.ok(finals(toEn.reader).every((t) => !t.includes("[")), "nothing translated for the English reader");
  assert.ok(llmCalls.length > 0 && llmCalls.every((c) => c.from === "English" && c.to === "Turkish"), `phrases translated from English: ${JSON.stringify(llmCalls)}`);
  toEn.p.stop();
  toTr.p.stop();
  console.log("✓ Claude path, two readers: words already in the reader's language as said, the rest translated from the language spoken");
}

// ------------------------------------------------------------------ 5. rooms
{
  const fakeWs = () => ({ OPEN: 1, readyState: 1, sent: [] as unknown[], send(m: string) { this.sent.push(JSON.parse(m)); }, close() {} }) as any;
  const room = createRoom("group")!;
  const seatIn = (id: string, l: any) => {
    const r = seat(room, id, l, fakeWs(), { name: id });
    assert.ok(r !== "room-full");
    return r.peer;
  };
  const S = seatIn("speaker-01", sanitizeLang({ speaks: "tr-TR", auto: true, known: ["de"] })!);
  const E = seatIn("english-01", sanitizeLang({ speaks: "en-AU" })!);
  const Tk = seatIn("turkish-01", sanitizeLang({ speaks: "tr-TR" })!);
  updatePipelines(room);
  assert.deepEqual([...S.pipelines.keys()].sort(), ["en", "tr"], "readers of the speaker's own language get a pipeline too");
  assert.deepEqual(detectFor(room, S), { hints: ["tr", "en", "de"], any: true }, "hints: theirs, the call's, learned");
  assert.equal(detectFor(room, E), null, "off: strict");
  assert.deepEqual([...Tk.pipelines.keys()], ["en"], "others unchanged: Turkish reader of a Turkish speaker gets the original words");
  assert.deepEqual(info(S).lang, { speaks: "tr-TR", reads: "tr-TR", ui: "tr-TR" }, "learned languages are not shown to others");
  for (const p of [S, E, Tk]) for (const pl of p.pipelines.values()) pl.stop();
  console.log("✓ rooms: a detecting speaker gets a pipeline per reader language and hints from the call");
}

// ------------------------------------------------------------------ 6. In person
{
  const got: any[] = [];
  const ws = { OPEN: 1, readyState: 1, send: (m: string) => got.push(JSON.parse(m)) } as any;
  const session = new InPersonSession(ws, "test");
  const before = configs.length;
  session.message({ t: "start", mine: "tr-TR", theirs: "es-ES", auto: true, known: ["en", "es"] });
  session.audio(audio);
  await until(() => configs.length === before + 1, "in person stream");
  assert.deepEqual(configs.at(-1).language_hints, ["tr", "es", "en"], "my learned languages join the hints");
  const s = sockets.at(-1)!;
  // My English goes to my side, translated from English for them; their Spanish to theirs.
  push(s, [...words("I am at home now and very tired.", "en"), END]);
  await until(() => got.some((m) => m.t === "cap" && m.for === "them" && m.stage === "final" && m.text.startsWith("[English>Spanish]")), "my English translated for them");
  assert.ok(got.some((m) => m.t === "own" && m.by === "me" && m.final && m.lang === "en"), "the phone learns English");
  push(s, [...words("Estoy en casa ahora.", "es"), END]);
  await until(() => got.some((m) => m.t === "cap" && m.for === "me" && m.stage === "final" && m.text.startsWith("[Spanish>Turkish]")), "their Spanish translated for me");
  session.close("test");
  // Off: as before.
  const b2 = configs.length;
  const s2 = new InPersonSession({ OPEN: 1, readyState: 1, send: () => {} } as any, "test");
  s2.message({ t: "start", mine: "tr-TR", theirs: "es-ES", known: ["en"] });
  s2.audio(audio);
  await until(() => configs.length === b2 + 1, "in person stream, off");
  assert.deepEqual(configs.at(-1).language_hints, ["tr", "es"]);
  s2.close("test");
  console.log("✓ In person: learned languages are mine and go into the hints; theirs as before");
}

soniox.close();
llm.close();
process.exit(0);
