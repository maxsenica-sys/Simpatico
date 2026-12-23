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
/** What the fake Claude was asked: a phrase (settled or a preview) or a whole sentence (refine). */
type Asked = { kind: "phrase" | "preview" | "refine"; text: string; final: boolean; content: string };
const asked: Asked[] = [];
/** Test hook: a reply of its own for a request (a number: fail with that status), or undefined for the echo. */
let answer: (a: Asked) => string | number | undefined = () => undefined;
const llm = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const j = JSON.parse(body);
    const content = String(j.messages[0].content);
    const to = content.match(/<languages>.*? to (\w+)/)?.[1] ?? "?";
    const phrase = content.match(/<new_phrase final="(\w+)"( preview="true")?>([\s\S]*?)<\/new_phrase>/);
    const text = (phrase?.[3] ?? content.match(/<fragment>([\s\S]*?)<\/fragment>/)?.[1] ?? content.match(/<utterance[^>]*>([\s\S]*?)<\/utterance>/)?.[1] ?? "").trim();
    const a: Asked = { kind: phrase ? (phrase[2] ? "preview" : "phrase") : "refine", text, final: phrase?.[1] === "true", content };
    asked.push(a);
    const own = answer(a);
    if (typeof own === "number") {
      res.writeHead(own, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: "down" } }));
      return;
    }
    reply(res, j, "m", own ?? `[${to}] ${text}`);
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
type Tok = { text: string; is_final: boolean; language?: string; start_ms?: number; end_ms?: number };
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
/**
 * With Soniox's timings (ms on the stream's clock): each word (or piece of one) `ms` long from
 * `at`, punctuation at the end of the word before it.
 */
function timed(text: string, lang: string | undefined, is_final: boolean, at: number, ms = 250): Tok[] {
  let t = at;
  let end = at;
  return toks(text, lang, is_final).map((tok) => {
    if (!/[\p{L}\p{N}]/u.test(tok.text)) return { ...tok, start_ms: end, end_ms: end };
    const piece = { ...tok, start_ms: t, end_ms: t + ms - 40 };
    end = piece.end_ms;
    t += ms;
    return piece;
  });
}
const TF = (text: string, lang: string | undefined, at: number, ms?: number) => timed(text, lang, true, at, ms);
const TL = (text: string, lang: string | undefined, at: number, ms?: number) => timed(text, lang, false, at, ms);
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

// 0b. Short replies with Soniox's word timings: a pause, or the phone's speech end ("cut"), is where
// a turn can change even with no full stop and no "<fin>" there. Loanwords inside a sentence stay.
{
  const mine = (l: string) => l === "en";
  const FINT = { text: "<fin>", is_final: true };
  const split = (t: any[][], cuts: number[] = []) => {
    const s = splitBySide(t.flat(), mine, { cur: null, ended: false }, { cuts });
    s.out[s.runTo].push(...s.run);
    // Each side's lines, as its pipeline would close them (at "<end>"/"<fin>").
    const lines = (x: any[]) =>
      x.reduce((acc: string[], t) => (t.text.startsWith("<") ? (acc.at(-1) ? [...acc, ""] : acc) : [...acc.slice(0, -1), (acc.at(-1) ?? "") + t.text]), [""]).map((l: string) => l.trim()).filter(Boolean);
    return { me: lines(s.out.me), them: lines(s.out.them) };
  };
  assert.deepEqual(split([TF("Do you want tea", "en", 0), TF(" Evet", "tr", 1600), [FINT]]), { me: ["Do you want tea"], them: ["Evet"] }, "no question mark: the pause before it");
  assert.deepEqual(split([TF("Do you want tea?", "en", 0), TF(" Evet.", "tr", 1100)]), { me: ["Do you want tea?"], them: ["Evet."] }, "a one-word reply, nothing after it yet");
  assert.deepEqual(split([TF("Nasılsın", "tr", 0), TF(" Good", "en", 1100), [FINT]]), { me: ["Good"], them: ["Nasılsın"] }, "the other way");
  assert.deepEqual(split([TF("Nasılsın?", "tr", 0), TF(" Good.", "en", 600), TF(" Sen?", "tr", 900)]), { me: ["Good."], them: ["Nasılsın?", "Sen?"] }, "a one-word reply between two of theirs, no pauses");
  assert.deepEqual(split([TF("Do you want tea?", "en", 0), TF(" Evet", "tr", 1600), TF(" OK I'll make some", "en", 2500), [FINT]]), { me: ["Do you want tea?", "OK I'll make some"], them: ["Evet"] }, "a reply with pauses on both sides, no full stop");
  assert.deepEqual(split([TF("Bu akşam", "tr", 0), TF(" party", "en", 500), TF(" var mı?", "tr", 750), [FINT]]), { me: [], them: ["Bu akşam party var mı?"] }, "a loanword in a sentence");
  assert.deepEqual(split([TF("Bu akşam", "tr", 0), TF(" party", "en", 1100), TF(" var mı?", "tr", 1350), [FINT]]), { me: [], them: ["Bu akşam party var mı?"] }, "a loanword after a hesitation");
  assert.deepEqual(split([TF("Ben de bu akşam", "tr", 0), TF(" meeting", "en", 1000), TF(" yapacağım.", "tr", 1500), [FINT]]), { me: [], them: ["Ben de bu akşam meeting yapacağım."] }, "a loanword after the floor is theirs");
  // Two quick exchanges, the finalizes never sent (each speech end too soon after the last): the
  // phone's speech ends are on the stream's clock.
  assert.deepEqual(
    split([TF("Tea", "en", 1000), TF(" Evet", "tr", 2600), TF(" Sugar", "en", 4200), TF(" Hayır", "tr", 5800), [FINT]], [1900, 3500, 5100]),
    { me: ["Tea", "Sugar"], them: ["Evet", "Hayır"] },
    "quick short turns, no punctuation, no <fin> between",
  );
  assert.deepEqual(
    split([TF("Tea?", "en", 1000), TF(" Evet.", "tr", 1500), TF(" Sugar?", "en", 2000), TF(" Hayır.", "tr", 2500), [FINT]]),
    { me: ["Tea?", "Sugar?"], them: ["Evet.", "Hayır."] },
    "quick short turns in one breath, with punctuation",
  );
  // A speech end before words still being recognised ends the finished ones now.
  const s = splitBySide(TF("Evet", "tr", 1000), mine, { cur: null, ended: false }, { cuts: [1600], until: 2200 });
  assert.equal(s.out.them.map((t) => t.text).join(""), "Evet<end>", "finished at the speech end");
  console.log("✓ short replies: pauses and speech ends are turns (\"Do you want tea\" / \"Evet\"), loanwords still stay");
}

// 0c. A long word of the other language inside a sentence (a place, a brand, a borrowed word:
// "Melbourne", "Instagram", "presentation") is one word, however many letters: the sentence stays
// whole. It used to change the floor on its own (8 letters), cutting the sentence in three, the
// word translated alone on the other half. Two words still change it; one long word that is a
// whole turn (it began where a turn can change) is still the other person's.
{
  const mine = (l: string) => l === "en";
  const w = (text: string, language?: string) => toks(text, language, true) as any[];
  const run = (...t: any[][]) => {
    const s = splitBySide(t.flat(), mine, { cur: null, ended: false });
    s.out[s.runTo].push(...s.run);
    const text = (x: any[]) => x.filter((t) => !t.text.startsWith("<")).map((t) => t.text).join("").trim();
    return { me: text(s.out.me), them: text(s.out.them) };
  };
  assert.deepEqual(run(w("Ben de yarın", "tr"), w(" Melbourne", "en"), w("'a gidiyorum.", "tr"), [END]), { me: "", them: "Ben de yarın Melbourne'a gidiyorum." }, "a long place name inside their sentence");
  assert.deepEqual(run(w("We are going to", "en"), w(" Kapadokya", "tr"), w(" next week.", "en"), [END]), { me: "We are going to Kapadokya next week.", them: "" }, "and inside mine");
  assert.deepEqual(run(w("Instagram", "en"), w("'da gördüm bunu.", "tr"), [END]), { me: "", them: "Instagram'da gördüm bunu." }, "a long borrowed word at the start of their sentence");
  assert.deepEqual(run(TF("Ben yarın", "tr", 0), TF(" presentation", "en", 1100), TF(" yapacağım.", "tr", 1700), [END]), { me: "", them: "Ben yarın presentation yapacağım." }, "after a hesitation too");
  // At the end of the sentence too (where a name most often is in Spanish or English): like any
  // other single word that began inside a sentence, it stays with the speaker.
  assert.deepEqual(run(w("Yo vivo ahora en", "es"), w(" Melbourne", "en"), w(".", "es"), [END]), { me: "", them: "Yo vivo ahora en Melbourne." }, "a long place name at the end of their sentence");
  // (A short sentence: its one long word used to outweigh the rest, and the whole sentence was mine.)
  assert.deepEqual(run(w("Vivo en", "es"), w(" Melbourne", "en"), w(".", "es"), [END]), { me: "", them: "Vivo en Melbourne." }, "and of a short one");
  assert.deepEqual(run(w("Vivo en", "es"), w(" Melbourne.", "en"), [END]), { me: "", them: "Vivo en Melbourne." }, "with the full stop tagged like the name");
  assert.deepEqual(run(TF("Trabajo en", "es", 0), TF(" Microsoft", "en", 900), TF(" y vivo cerca", "es", 2600), [END]), { me: "", them: "Trabajo en Microsoft y vivo cerca" }, "and before a pause");
  assert.deepEqual(run(w("My favourite is", "en"), w(" Kapadokya", "tr"), [END]), { me: "My favourite is Kapadokya", them: "" }, "and at the end of mine");
  // Still turns of their own.
  assert.deepEqual(run(w("Do you want tea?", "en"), w(" Kesinlikle", "tr"), [END]), { me: "Do you want tea?", them: "Kesinlikle" }, "a long one-word reply after a question");
  assert.deepEqual(run(TF("Do you want tea", "en", 0), TF(" Kesinlikle", "tr", 1600), TF(" OK I'll make some", "en", 2800), [END]), { me: "Do you want tea OK I'll make some", them: "Kesinlikle" }, "a long one-word reply between pauses");
  assert.deepEqual(run(w("Teşekkürler", "tr"), [END]), { me: "", them: "Teşekkürler" }, "one long word on its own");
  assert.deepEqual(run(w("Teşekkürler", "tr")), { me: "", them: "Teşekkürler" }, "and shown on their side while it is all there is");
  assert.deepEqual(run(w("I really like", "en"), w(" kesinlikle güzel", "tr"), w(" this place", "en"), [END]), { me: "I really like this place", them: "kesinlikle güzel" }, "two words over mine are still theirs");
  assert.deepEqual(run(w("今天天气很好", "zh")), { me: "", them: "今天天气很好" }, "scripts without spaces: by length, as before");
  console.log("✓ one long word of the other language stays in its sentence; two words, or a whole turn, still change sides");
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

// 4b. Short replies as the phone sends them: each turn a stretch of speech (a second of pre-roll,
// the words, 0.7 s of quiet), then its speech end; Soniox's words carry their timings.
{
  /** One stretch of speech of `words` 100 ms chunks; returns where its words start on the stream's clock. */
  const clock = new Map<unknown, number>();
  const stretch = (p: ReturnType<typeof phone>, words: number, end = true) => {
    const at = clock.get(p) ?? 0;
    for (let i = 0; i < 10 + words + 7; i++) p.session.audio(Buffer.alloc(3200), i >= 10 && i < 10 + words ? -30 : -62);
    clock.set(p, at + (17 + words) * 100);
    if (end) p.session.message({ t: "speech", on: false });
    return at + 1000;
  };
  const ok = (p: ReturnType<typeof phone>) => until(() => p.got.some((m) => m.t === "status" && m.state === "ok"), "stream ready");

  // "Do you want tea?" … "Evet." Each finalize answered with "<fin>".
  {
    const p = await started("tr-TR");
    await ok(p);
    const a = stretch(p, 12);
    say(p.c, TF("Do you want tea?", "en", a), [FIN]);
    const b = stretch(p, 4);
    say(p.c, TL("Evet", "tr", b));
    await until(() => p.c.finalizes.length === 2, "the reply finalized");
    say(p.c, TF(" Evet.", "tr", b), [FIN]);
    await until(() => p.caps("me").length > 0 && p.caps("them").length > 0, "both translated");
    assert.deepEqual(p.said("me"), ["Do you want tea?"]);
    assert.deepEqual(p.said("them"), ["Evet."]);
    assert.match(p.caps("me")[0], /^\[English\] Evet\./);
    p.session.close("test");
  }

  // "Nasılsın?" … "Good." in one stretch of speech (answered within 0.7 s), no full stop.
  {
    const p = await started("tr-TR");
    await ok(p);
    const a = stretch(p, 14);
    say(p.c, TF("Nasılsın", "tr", a), TL(" Good", "en", a + 1050));
    say(p.c, TF(" Good", "en", a + 1050), [FIN]);
    await until(() => p.caps("me").length > 0 && p.caps("them").length > 0, "both translated");
    assert.deepEqual(p.said("them"), ["Nasılsın"]);
    assert.deepEqual(p.said("me"), ["Good"]);
    p.session.close("test");
  }

  // Two quick exchanges: "Tea?" "Evet" "Sugar?" "Hayır". The reply's finalize is held back (too
  // soon after the last) and then dropped, as the next person is already talking: no "<fin>"
  // after "Evet", and no full stop. It is still theirs, and translated before anyone stops again.
  {
    const p = await started("tr-TR");
    await ok(p);
    const a = stretch(p, 6);
    say(p.c, TF("Tea?", "en", a), [FIN]);
    const b = stretch(p, 4);
    const c = stretch(p, 6, false); // talking again at once
    say(p.c, TF(" Evet", "tr", b), TL(" Sugar", "en", c));
    await until(() => p.caps("me").length > 0, "Evet translated while they're still talking", 3000);
    assert.match(p.caps("me")[0], /^\[English\] Evet/);
    p.session.message({ t: "speech", on: false });
    say(p.c, TF(" Sugar?", "en", c), [FIN]);
    const d = stretch(p, 4);
    say(p.c, TF(" Hayır", "tr", d), [FIN]);
    await until(() => p.caps("me").length > 1 && p.caps("them").length > 1, "all translated");
    assert.deepEqual(p.said("me"), ["Tea?", "Sugar?"]);
    assert.deepEqual(p.said("them"), ["Evet", "Hayır"]);
    assert.equal(p.c.finalizes.length < 4, true, "(a finalize was dropped, as on a phone)");
    p.session.close("test");
  }
  console.log("✓ short replies as the phone sends them: one word, in one breath, and quick exchanges with no <fin> between");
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
  assert.ok(p.c.finalizes[1] - p.c.finalizes[0] >= 550, "still rate-limited (600 ms In person)");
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

/** The settled Live line on a half (the last final caption of the ~s line), and every version sent. */
const line = (p: ReturnType<typeof phone>, half: "me" | "them") => p.got.filter((m) => m.t === "cap" && m.for === half && m.id.endsWith("~s"));
const missed = (p: ReturnType<typeof phone>) => p.got.filter((m) => m.t === "missed");

// 10. Fast Turkish: the closing phrase of a sentence keeps coming back empty (the translator
// thinks it has nothing new to say). The end of the sentence is never lost: the whole-sentence
// translation becomes the line. And the closing phrase isn't shown its own sentence as if it had
// already been said (the conversation so far is what came BEFORE this sentence).
{
  asked.length = 0;
  answer = (a) => (a.kind === "phrase" && a.final ? "[nothing]" : a.kind === "refine" ? `REFINED ${a.text}` : undefined);
  const p = await started("tr-TR");
  say(p.c, L("Dün akşam arkadaşlarla dışarı çıktık, sonra eve", "tr"));
  await until(() => line(p, "me").some((m) => m.stage === "steady" && m.text.includes("çıktık,")), "the first phrase shown while speaking");
  say(p.c, F("Dün akşam arkadaşlarla dışarı çıktık, sonra eve gidip hemen uyuduk.", "tr"), [END]);
  await until(() => line(p, "me").some((m) => m.stage === "final"), "the line settles", 12000);
  const fin = line(p, "me").find((m) => m.stage === "final");
  assert.equal(fin.text, "REFINED Dün akşam arkadaşlarla dışarı çıktık, sonra eve gidip hemen uyuduk.", "the whole-sentence translation, not the half shown");
  assert.deepEqual(missed(p), [], "nothing was missed");
  const closing = asked.filter((a) => a.kind === "phrase" && a.final);
  assert.ok(closing.length >= 1);
  for (const a of closing) assert.doesNotMatch(a.content.match(/<recent_conversation>[\s\S]*?<\/recent_conversation>/)?.[0] ?? "", /uyuduk/, "the sentence isn't in its own 'recent conversation'");
  answer = () => undefined;
  p.session.close("test");
  console.log("✓ a closing phrase that keeps failing: the whole-sentence translation is the line");
}

// 11. The closing phrase and the whole-sentence translation both fail: the line settles on what
// was shown, and the phone is told part of what they said couldn't be translated (whose words).
{
  answer = (a) => (a.kind === "phrase" && a.final ? "[nothing]" : a.kind === "refine" ? 500 : undefined);
  const p = await started("tr-TR");
  say(p.c, L("Dün akşam arkadaşlarla dışarı çıktık, sonra eve", "tr"));
  await until(() => line(p, "me").some((m) => m.stage === "steady" && m.text.includes("çıktık,")), "the first phrase shown while speaking");
  say(p.c, F("Dün akşam arkadaşlarla dışarı çıktık, sonra eve gidip hemen uyuduk.", "tr"), [END]);
  await until(() => line(p, "me").some((m) => m.stage === "final"), "the line settles", 15000);
  assert.equal(line(p, "me").find((m) => m.stage === "final").text, "[English] Dün akşam arkadaşlarla dışarı çıktık,");
  assert.deepEqual(missed(p), [{ t: "missed", why: "untranslated", by: "them" }]);
  answer = () => undefined;
  p.session.close("test");
  console.log("✓ nothing could translate the end: the phone is told, for the right person");
}

// 12. Soniox revises words still being recognised, changing how many words there are ("bir şey"
// heard as "bişey" once finished). The words already translated are found again by their text,
// so no word after them is skipped (nor any translated twice).
{
  asked.length = 0;
  const p = await started("tr-TR");
  say(p.c, L("Dün akşam bir şey yaptık, sonra eve", "tr"));
  await until(() => line(p, "me").some((m) => m.stage === "steady" && m.text.includes("yaptık,")), "the first phrase shown while speaking");
  say(p.c, F("Dün akşam bişey yaptık,", "tr"), L(" sonra eve gittik", "tr"));
  await sleep(50);
  say(p.c, F(" sonra eve gittik ve uyuduk.", "tr"), [END]);
  await until(() => line(p, "me").some((m) => m.stage === "final"), "the line settles", 8000);
  const phrases = asked.filter((a) => a.kind === "phrase").map((a) => a.text);
  assert.equal(phrases.join(" ").replace(/bir şey/, "bişey"), "Dün akşam bişey yaptık, sonra eve gittik ve uyuduk.", `every word translated once: ${JSON.stringify(phrases)}`);
  p.session.close("test");

  // The other way: "bişey" heard as "bir şey" once finished.
  asked.length = 0;
  const q = await started("tr-TR");
  say(q.c, L("Dün akşam bişey yaptık, sonra eve", "tr"));
  await until(() => line(q, "me").some((m) => m.stage === "steady" && m.text.includes("yaptık,")), "the first phrase shown while speaking");
  say(q.c, F("Dün akşam bir şey yaptık,", "tr"), F(" sonra eve gittik ve uyuduk.", "tr"), [END]);
  await until(() => line(q, "me").some((m) => m.stage === "final"), "the line settles", 8000);
  const again = asked.filter((a) => a.kind === "phrase").map((a) => a.text);
  assert.equal(again.join(" "), "Dün akşam bişey yaptık, sonra eve gittik ve uyuduk.", `every word translated once: ${JSON.stringify(again)}`);
  q.session.close("test");
  console.log("✓ words revised while being recognised: nothing skipped, nothing twice");
}

// 12b. Continuous fast speech with no comma and no pause: a phrase is cut by time (about 4 s of
// speech), not only once the word cap (12 for Turkish) is reached.
{
  asked.length = 0;
  const p = await started("tr-TR");
  const words = "ben de tam o sırada markete gitmek üzereydim ama birden yağmur başladı ve eve geri döndüm".split(" ");
  const t0 = Date.now();
  let first = 0;
  for (let i = 1; i <= words.length && !first; i++) {
    say(p.c, L(words.slice(0, i).join(" "), "tr"));
    await sleep(400);
    if (asked.some((a) => a.kind === "phrase")) first = i;
  }
  assert.ok(first && first < 12, `a phrase before the word cap (after ${first} words)`);
  assert.ok(Date.now() - t0 < 6000);
  p.session.close("test");
  console.log("✓ continuous speech without a pause: phrases cut by time too");
}

// 13. Speech came in (1.5 s, a real level) but Soniox heard no words: the phone is told, once
// (at most one note every 15 s). Not for a short sound, a quiet one, or when words did come.
// Soniox answers each finalize with "<fin>" once it has finished the audio before it (here after
// `finMs`, or never), and only then is a stretch judged.
{
  /** What the phone sends: a second of room before the speech (pre-roll), the speech, 0.7 s of quiet after. */
  const talk = (p: ReturnType<typeof phone>, seconds: number, db: number, room = -62) => {
    const chunk = (level: number) => p.session.audio(Buffer.alloc(3200), level);
    for (let i = 0; i < 10; i++) chunk(room + (i % 3) - 1);
    for (let i = 0; i < Math.round(seconds * 10); i++) chunk(db + [0, -4, -2, -7, -1, -9, -3, -5][i % 8]);
    for (let i = 0; i < 7; i++) chunk(room + (i % 3) - 1);
  };
  const ok = (p: ReturnType<typeof phone>) => until(() => p.got.some((m) => m.t === "status" && m.state === "ok"), "stream ready");
  /** A session whose fake Soniox answers finalizes after `finMs` (null: never), with `words` first if any. */
  const session = async (finMs: number | null, words?: () => Tok[]) => {
    onConnect = (c) =>
      c.ws.on("message", (m, binary) => {
        if (binary || JSON.parse(String(m)).type !== "finalize" || finMs === null) return;
        setTimeout(() => say(c, ...(words ? [words()] : []), [FIN]), finMs);
      });
    const p = await started("tr-TR");
    onConnect = () => {};
    await ok(p);
    return p;
  };
  const a = await session(50); // nothing recognised
  const b = await session(50); // too short to be speech
  const c = await session(50); // too quiet: noise, not someone talking
  const d = await session(50); // words did come
  const e = await session(50); // a café's noise holding the gate open: no speaking level in it
  const f = await session(50); // the gate reopening on a sound just after speech (a cup, a laugh)
  const g = await session(3500, () => F("Merhaba nasılsın?", "tr")); // Soniox far behind (the phone's backlog): words came late
  const h = await session(null); // Soniox never finished with it: nobody knows
  talk(a, 1.5, -30);
  talk(b, 0.3, -30);
  talk(c, 1.5, -75);
  talk(d, 1.5, -30);
  say(d.c, F("Merhaba", "tr"));
  for (let i = 0; i < 64; i++) e.session.audio(Buffer.alloc(3200), -45 + (i % 3) - 1);
  for (let i = 0; i < 12; i++) f.session.audio(Buffer.alloc(3200), i === 3 ? -38 : -62 + (i % 3));
  talk(g, 2, -30);
  talk(h, 2, -30);
  await sleep(50);
  for (const p of [a, b, c, d, e, f, g, h]) p.session.message({ t: "speech", on: false });
  await until(() => missed(a).length > 0, "told nothing was heard", 5000);
  assert.deepEqual(missed(a), [{ t: "missed", why: "heard" }]);
  await until(() => g.caps("me").length > 0, "the late words translated", 8000);
  await sleep(300);
  for (const [name, p] of Object.entries({ b, c, d, e, f, g })) assert.deepEqual(missed(p), [], `no note: ${name}`);
  // Again straight away: no second note within 15 s.
  talk(a, 1.5, -30);
  a.session.message({ t: "speech", on: false });
  await sleep(1000);
  assert.equal(missed(a).length, 1, "at most one note every 15 s");
  await sleep(7500);
  assert.deepEqual(missed(h), [], "no note when Soniox never said it was done");
  for (const p of [a, b, c, d, e, f, g, h]) p.session.close("test");

  // Soniox reports its final words reach past the stretch (no "<fin>" needed).
  onConnect = () => {};
  const k = await started("tr-TR");
  await ok(k);
  talk(k, 1.5, -30);
  k.session.message({ t: "speech", on: false });
  await sleep(100);
  k.c.ws.send(JSON.stringify({ tokens: [], final_audio_proc_ms: 1000, total_audio_proc_ms: 3200 }));
  await sleep(100);
  assert.deepEqual(missed(k), [], "not yet: Soniox hasn't finished the stretch");
  k.c.ws.send(JSON.stringify({ tokens: [], final_audio_proc_ms: 3200, total_audio_proc_ms: 3200 }));
  await until(() => missed(k).length > 0, "told once Soniox is past it", 2000);
  k.session.close("test");

  // Not while the stream is connecting (Soniox down, reconnecting): that isn't the speaker's fault.
  onConnect = (conn) => conn.ws.send(JSON.stringify({ error_code: 503, error_message: "busy" }));
  const down = await started("tr-TR");
  await until(() => down.got.some((m) => m.t === "status" && m.state === "paused"), "dropped");
  talk(down, 1.5, -30);
  down.session.message({ t: "speech", on: false });
  await sleep(3000);
  assert.deepEqual(missed(down), [], "no note while the stream is down");
  onConnect = () => {};
  down.session.close("test");
  console.log("✓ speech with no words recognised: one quiet note once Soniox is done with it; not for noise, a sound, short or late words, or a down stream");
}

// 14. A place name inside their sentence, as the phone gets it: one line, translated once, and
// nothing of it on my side.
{
  const p = await started("tr-TR");
  say(p.c, F("Ben de yarın", "tr"), L(" Melbourne", "en"));
  say(p.c, F(" Melbourne", "en"), F("'a gidiyorum.", "tr"), [END]);
  await until(() => p.caps("me").length > 0, "translated for me");
  await sleep(100);
  assert.deepEqual(p.said("them"), ["Ben de yarın Melbourne'a gidiyorum."]);
  assert.deepEqual(p.caps("me"), ["[English] Ben de yarın Melbourne'a gidiyorum."]);
  assert.deepEqual(p.said("me"), [], "nothing of it is mine");
  assert.deepEqual(p.caps("them"), [], "nor translated the other way");
  p.session.close("test");
  console.log("✓ a long name or borrowed word inside a sentence: one line, translated once, the right way");
}

// 15. The stream goes (Soniox dropped it) while words are still being recognised and a short word
// is waiting to be given to a side: the words still being recognised are kept, as a call keeps
// them (they used to vanish: "Evet lütfen" settled as "Evet").
{
  const p = await started("tr-TR");
  say(p.c, F("Do you want tea?", "en"), F(" Evet", "tr"), L(" lütfen", "tr"));
  await until(() => p.said("them").length > 0, "shown while recognised");
  p.c.ws.close();
  await until(() => p.caps("me").length > 0, "translated for me");
  await sleep(100);
  assert.deepEqual(p.said("them"), ["Evet lütfen"], "the words still being recognised are kept");
  assert.match(p.caps("me")[0], /^\[English\] Evet lütfen/);
  assert.deepEqual(p.said("me"), ["Do you want tea?"]);
  p.session.close("test");

  // Without a word waiting, too (the same words, the same result).
  const q = await started("tr-TR");
  say(q.c, F("Evet lütfen", "tr"), L(" bir tane", "tr"));
  await until(() => q.said("them").length > 0, "shown while recognised");
  q.c.ws.close();
  await until(() => q.caps("me").length > 0, "translated for me");
  assert.deepEqual(q.said("them"), ["Evet lütfen bir tane"]);
  q.session.close("test");
  console.log("✓ the stream goes mid-word: the words still being recognised are kept");
}

// 16. A language changed by hand while a short word is waiting to be given to a side: the line is
// settled once (it used to be settled as shown, and then given out again as a second line).
{
  const p = await started("tr-TR");
  say(p.c, F("Do you want tea?", "en"), F(" Evet", "tr"), L(" lütfen", "tr"));
  await until(() => p.said("them").length > 0, "shown while recognised");
  p.session.message({ t: "theirs", lang: "az" });
  await until(() => p.caps("me").length > 0 && p.caps("them").length > 0, "both translated");
  await sleep(300);
  assert.deepEqual(p.said("them"), ["Evet lütfen"], "their line once, whole");
  assert.deepEqual(p.said("me"), ["Do you want tea?"]);
  assert.equal(p.caps("me").length, 1, "one caption for it");
  p.session.close("test");
  console.log("✓ a language changed by hand mid-word: the line is settled once");
}

// 17. Let them talk first: their first sentence is replayed whole once their language is known,
// with the words Soniox tagged as a sister language (Turkish heard as Azerbaijani, Hindi as Urdu)
// and a borrowed word of mine in it ("OK"). Those used to be left out of it. Something heard
// before in yet another language (a noise, a stray word) is still not replayed.
{
  const p = await started(null);
  say(p.c, F("Hmm", "de"), [END]);
  say(p.c, F("Merhaba", "tr"), F(" nasılsın", "az"), F(" bugün", "tr"), F(" iyi misin?", "tr"), [END]);
  await until(() => p.got.some((m) => m.t === "lang"), "their language");
  assert.equal(p.got.find((m) => m.t === "lang").theirs, "tr");
  await until(() => p.caps("me").length > 0, "their first words translated");
  assert.deepEqual(p.said("them"), ["Merhaba nasılsın bugün iyi misin?"], "no word left out");
  p.session.close("test");

  const q = await started(null);
  say(q.c, F("OK", "en"), F(" yarın sabah görüşürüz.", "tr"), [END]);
  await until(() => q.caps("me").length > 0, "their first words translated");
  assert.deepEqual(q.said("them"), ["OK yarın sabah görüşürüz."], "a borrowed word stays in their sentence");
  assert.deepEqual(q.said("me"), []);
  q.session.close("test");
  console.log("✓ let them talk first: their first sentence is replayed whole");
}

// 18. The conversation the translator is shown is in the order things were said. My short reply
// to their question arrives with the end of their question (the floor changes at my word): their
// question is finished first, so my reply is translated knowing what it answers. (My side used to
// be handled first whatever the order: "Good." went out with no question before it, and the
// question was recorded after its answer.)
{
  asked.length = 0;
  const recent = (a: Asked) => a.content.match(/<recent_conversation>([\s\S]*?)<\/recent_conversation>/)?.[1].trim() ?? "";
  const p = await started("tr-TR");
  say(p.c, F("Nasılsın?", "tr"));
  say(p.c, F(" Good.", "en"), [FIN]);
  await until(() => p.caps("me").length > 0 && p.caps("them").length > 0, "both translated");
  const question = asked.find((a) => a.kind === "refine" && a.text === "Nasılsın?")!;
  const reply = asked.find((a) => a.kind === "refine" && a.text === "Good.")!;
  assert.ok(question && reply);
  assert.equal(recent(question), "", "nothing was said before their question");
  assert.equal(recent(reply), "B (Turkish): Nasılsın?", "my reply is translated with their question before it");
  p.session.close("test");

  // Several quick turns finished in one go: still in order.
  asked.length = 0;
  const q = await started("tr-TR");
  say(q.c, F("Tea?", "en"), F(" Evet.", "tr"), F(" Sugar?", "en"), F(" Hayır.", "tr"), [FIN]);
  await until(() => q.caps("me").length > 1 && q.caps("them").length > 1, "all translated");
  say(q.c, F("Tamam o zaman.", "tr"), [END]);
  await until(() => q.caps("me").length > 2, "the next one translated");
  const next = asked.find((a) => a.kind === "refine" && a.text === "Tamam o zaman.")!;
  assert.equal(recent(next), ["A (English): Tea?", "B (Turkish): Evet.", "A (English): Sugar?", "B (Turkish): Hayır."].join("\n"));
  q.session.close("test");
  console.log("✓ the conversation given to the translator is in the order it was said");
}

// 19. Let them talk first, as the phone really sends audio: everything the microphone hears, all
// the time people are talking (not only speech), so there is never a gap in the audio. Once their
// language is known the stream is still reopened with it at the next speech end, and the audio
// sent after that speech end goes to the new stream (nothing of what comes next is lost).
{
  const p = await started(null);
  await until(() => p.got.some((m) => m.t === "status" && m.state === "ok"), "stream ready");
  for (let i = 0; i < 12; i++) p.session.audio(Buffer.alloc(3200), -30);
  say(p.c, F("Merhaba", "tr"), F(" nasılsın", "tr"), F(" bugün?", "tr"));
  await until(() => p.got.some((m) => m.t === "lang"), "their language");
  for (let i = 0; i < 7; i++) p.session.audio(Buffer.alloc(3200), -62);
  p.session.message({ t: "speech", on: false });
  await until(() => p.c.finalizes.length === 1, "finalized at the speech end");
  // The microphone keeps sending (the room, and the start of whatever is said next).
  for (let i = 0; i < 3; i++) p.session.audio(Buffer.alloc(3200), -62);
  say(p.c, [FIN]);
  await until(() => conns.at(-1) !== p.c && !!conns.at(-1)!.config, "a stream that knows their language");
  const next = conns.at(-1)!;
  assert.deepEqual(next.config.language_hints, ["en", "tr"]);
  await until(() => next.audio >= 3, "the audio since the speech end goes to the new stream");
  assert.equal(next.audio, 3, "only that audio (what the old stream had finished is not sent again)");
  await until(() => p.caps("me").length > 0, "their first words translated");
  assert.deepEqual(p.said("them"), ["Merhaba nasılsın bugün?"]);
  say(next, F("Çok güzel.", "tr"), [END]);
  await until(() => p.caps("me").length > 1, "translated from the new stream");
  p.session.close("test");
  console.log("✓ their language reaches the stream's hints at the next speech end, with audio never stopping");
}

// 20. Let them talk first, and their language is picked by hand before enough was heard to work
// it out: what they had said until then is shown and translated, not thrown away.
{
  const p = await started(null);
  say(p.c, F("Hmm", "de"), [END]);
  say(p.c, F("Merhaba!", "tr"), [END]);
  await sleep(100);
  assert.deepEqual(p.said("them"), [], "(nothing of theirs is shown while their language isn't known)");
  p.session.message({ t: "theirs", lang: "tr-TR" });
  await until(() => p.caps("me").length > 0, "their first word translated");
  await sleep(200);
  assert.deepEqual(p.said("them"), ["Merhaba!"]);
  assert.deepEqual(p.caps("me"), ["[English] Merhaba!"]);
  p.session.close("test");
  console.log("✓ their language picked by hand: what they had already said is not lost");
}

soniox.close();
llm.close();
console.log("\nIN PERSON TOKEN TESTS PASSED");
process.exit(0);
