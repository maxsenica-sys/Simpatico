// Cost and speed bench for live translation, in-process and repeatable (seeded): two people talk
// (English and Turkish, alternating, short replies and long run-on sentences) through the real
// caption pipelines (server/pipeline.ts, server/refine.ts), against a scripted speech recogniser that
// delivers words as Soniox does (words while they are still being recognised, finished words later,
// "<fin>" after the phone's speech end) and a stand-in for Claude with realistic timing (time to
// first text 0.55-0.9 s, then streamed). Nothing is billed: it counts what would be.
//
// Reports, per reading style: Claude requests per conversation-minute by kind, estimated tokens and
// US$ per conversation-hour, how long after a sentence ends its final line lands, how quickly heard
// words show on a Live reader's screen (faint preview or settled), how often the preview moves, and
// how many previews were paid for but never shown.
//
// Run: npx tsx scripts/cost-bench.ts [live|steady|both] [--seed N] [--json out.json] [--trace] [--samples]
// Compare with an earlier version of the pipeline: BENCH_REV=<git revision> (its server/pipeline.ts
// is copied next to the current one for the run, so it uses today's refine.ts and the rest).
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { WebSocketServer, type WebSocket } from "ws";
import { LlmCounter, KINDS, type Kind } from "../test/llm-count";

const SONIOX_PORT = Number(process.env.BENCH_SONIOX_PORT ?? 9391);
const LLM_PORT = Number(process.env.BENCH_LLM_PORT ?? 9392);
process.env.SONIOX_API_KEY = "x";
process.env.SONIOX_URL = `ws://localhost:${SONIOX_PORT}`;
process.env.ANTHROPIC_API_KEY = "x";
process.env.ANTHROPIC_BASE_URL = `http://localhost:${LLM_PORT}`;
process.env.ECHO_CHECK = "off";
process.env.DIAG_FILE = "off";
process.env.DATA_DIR ??= "/tmp/cost-bench-data";

const args = process.argv.slice(2);
const which = args.find((a) => !a.startsWith("--") && !/^\d+$/.test(a)) ?? "both";
const seedArg = Number(args[args.indexOf("--seed") + 1]);
const jsonOut = args.includes("--json") ? args[args.indexOf("--json") + 1] : null;

// Production prices (US$ per 1M tokens, Claude Haiku 5.5) and the cached prompt size seen there.
const PRICE = { input: 0.1, output: 0.5, cacheRead: 0.01 };
const PROD_CACHED_TOKENS = 11_480;

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ------------------------------------------------------------------ the conversation
type Turn = { who: "A" | "B"; text: string };
const SCRIPT: Turn[] = [
  { who: "A", text: "hey how are you going" },
  { who: "B", text: "iyiyim sağ ol, sen nasılsın" },
  { who: "A", text: "yeah not bad, just got back from work actually, it was a pretty long day to be honest" },
  { who: "B", text: "ay geçmiş olsun ya" },
  { who: "A", text: "so what are you up to this weekend, are you still planning to go down to the coast with your sister or did that fall through in the end" },
  { who: "B", text: "hayır hayır gidiyoruz, otel ayarladık ama daha uçak bileti almadık, bu akşam bakacağız" },
  { who: "A", text: "oh really" },
  { who: "A", text: "that sounds amazing, I've never been there but my mate told me the beaches are unreal and the food is really cheap" },
  { who: "B", text: "evet" },
  { who: "B", text: "orası çok güzel ya, denize girersin, akşamları da sahilde balık yersin, kesin seversin bence" },
  { who: "A", text: "I was thinking we could maybe catch up next week if you're free, there's a new Turkish place near the station that everyone keeps talking about" },
  { who: "B", text: "tabii olur, gelecek hafta salı ya da çarşamba bana uyar" },
  { who: "A", text: "no worries" },
  { who: "A", text: "honestly I don't mind, whatever works for you, I'm pretty flexible after five most days except Thursday because I've got footy training with the boys" },
  { who: "B", text: "tamam o zaman çarşamba diyelim" },
  { who: "A", text: "alright sounds good, I'll text you the address tonight" },
  { who: "A", text: "anyway how's your mum doing, is she feeling any better after the surgery" },
  { who: "B", text: "annem daha iyi şükür, doktor iki hafta dinlenmesi lazım dedi ama evde hiç durmuyor ki, sürekli bir şeyler yapıyor" },
  { who: "A", text: "that's good to hear" },
  { who: "A", text: "tell her I said hi and that she needs to take it easy for a bit, seriously" },
  { who: "B", text: "söylerim söylerim, o da seni çok soruyor zaten" },
  { who: "A", text: "aw that's sweet" },
  { who: "B", text: "bu arada sen yeni işe başladın mı, geçen sefer bahsetmiştin" },
  { who: "A", text: "yeah I started two weeks ago, it's a lot more work than I expected but the people are nice and the boss is pretty chill so I can't complain really" },
  { who: "B", text: "ne güzel, sevindim" },
  { who: "A", text: "thanks" },
  { who: "B", text: "peki ben kapatayım artık, yarın erken kalkmam lazım, görüşürüz" },
  { who: "A", text: "okay see you, have a good night" },
];

// ------------------------------------------------------------------ fake Claude
type Usage = { preview: Set<number>; previewShown: Set<number>; state: Map<number, string>; showAt: Map<number, number>; gone: Map<number, number> };
const counter = new LlmCounter();
const usage: Usage = { preview: new Set(), previewShown: new Set(), state: new Map(), showAt: new Map(), gone: new Map() };
/** What the speaker's pipeline was doing when a preview was asked for (bench diagnostics). */
let stateOf: (user: string) => string = () => "";
let llmRand = rng(1);
let reqNo = 0;
let traceStart = Date.now();
const sampled = new Set<string>();

function sendMessage(res: import("node:http").ServerResponse, body: { model?: string; stream?: boolean }, text: string, ttft: number) {
  const id = `msg_${reqNo}`;
  const message = { id, type: "message", role: "assistant", model: body.model, content: [] as unknown[], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 9000 } };
  if (!body.stream) {
    setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...message, content: [{ type: "text", text }], stop_reason: "end_turn", usage: { ...message.usage, output_tokens: Math.ceil(text.length / 4) } }));
    }, ttft + text.length * 2);
    return;
  }
  setTimeout(() => {
    if (res.destroyed) return;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const ev = (type: string, data: object) => !res.destroyed && res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    ev("message_start", { message });
    ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
    const parts = text.match(/.{1,10}/gsu) ?? [];
    parts.forEach((p, i) =>
      setTimeout(() => {
        ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: p } });
        if (i === parts.length - 1) {
          ev("content_block_stop", { index: 0 });
          ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: Math.ceil(text.length / 4) } });
          ev("message_stop", {});
          res.end();
        }
      }, i * 20),
    );
  }, ttft);
}

const llm = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    const body = JSON.parse(raw);
    const n = ++reqNo;
    const user = String(body.messages?.[0]?.content ?? "");
    const phrase = user.match(/<new_phrase[^>]*>([\s\S]*?)<\/new_phrase>/)?.[1];
    const utterance = user.match(/<utterance[^>]*>([\s\S]*?)<\/utterance>/)?.[1];
    // A translation about as long as what was said, marked so the screen shows whose it is.
    const words = (phrase ?? utterance ?? "ok").toUpperCase();
    const kind0 = /preview="true"/.test(user) ? "preview" : "";
    const text = kind0 === "preview" ? `p${n}: ${words}` : words;
    const kind: Kind = counter.add(body, text);
    // --trace: every request as it is made (when, what kind, which words), to follow one sentence.
    if (args.includes("--trace")) console.error(`${((Date.now() - traceStart) / 1000).toFixed(2)}s ${kind}${body.messages.length > 1 ? " (follow-up)" : ""}: ${phrase ?? utterance ?? ""}`);
    // --samples: print one request of each kind (late in the run, so the conversation has context).
    if (args.includes("--samples") && reqNo > 150 && !sampled.has(kind)) {
      sampled.add(kind);
      console.error(`--- ${kind} (${user.length} chars)\n${body.messages.map((m: { content: unknown }) => String(m.content)).join("\n>>>\n")}\n`);
    }
    if (kind === "preview") {
      usage.preview.add(n);
      usage.state.set(n, stateOf(user));
    }
    const ttft = 550 + Math.round(llmRand() * 350);
    sendMessage(res, body, text, ttft);
  });
}).listen(LLM_PORT);

// ------------------------------------------------------------------ fake speech recognition
const sockets = new Map<string, WebSocket>();
const finalizers = new Map<string, () => void>();
const wss = new WebSocketServer({ port: SONIOX_PORT });
wss.on("connection", (ws) => {
  ws.once("message", (m) => {
    const cfg = JSON.parse(String(m));
    sockets.set(cfg.client_reference_id, ws);
    ws.on("message", (d, binary) => {
      if (binary) return;
      const msg = JSON.parse(String(d));
      if (msg.type === "finalize") setTimeout(() => finalizers.get(cfg.client_reference_id)?.(), 250);
    });
  });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ------------------------------------------------------------------ the run
type Line = { pipeline: string; words: string[]; heardAt: number[]; endAt: number; lastWordAt: number; id?: string; finalAt?: number; covered: number[]; cover?: number };
/** Samples, while someone talks, of how many words heard are not on the reader's screen yet. */
const behind: number[] = [];

async function run(style: "live" | "steady", seed: number) {
  const { SpeakerPipeline } = (await import(pipelineModule)) as typeof import("../server/pipeline");
  const rand = rng(seed);
  llmRand = rng(seed + 1);
  counter.reset();
  usage.preview.clear();
  usage.previewShown.clear();
  usage.state.clear();
  usage.showAt.clear();
  usage.gone.clear();
  behind.length = 0;
  const history: { who: string; lang: string; text: string }[] = [];
  const lines: Line[] = [];
  const current = new Map<string, Line>();
  const tailChanges: number[] = [];
  let lastTail = new Map<string, string>();
  const mk = (who: "A" | "B", speaks: string, reads: string) => {
    const ref = `bench-${who}`;
    const pl = new SpeakerPipeline({
      ref,
      label: who,
      toReader: (m) => {
        if (m.t !== "caption") return;
        const now = Date.now();
        const mine = style === "live" ? m.style === "instant" : m.style === "steady";
        if (!mine) return;
        const line = lines.find((l) => l.id === m.id.replace(/~s$/, ""));
        if (!line) return;
        const was = (lastTail.get(m.id) ?? "").match(/p(\d+):/)?.[1];
        const is = (m.tail ?? "").match(/p(\d+):/)?.[1];
        if (is) {
          usage.previewShown.add(Number(is));
          if (!usage.showAt.has(Number(is))) usage.showAt.set(Number(is), now);
        }
        if (was && was !== is && !usage.gone.has(Number(was))) usage.gone.set(Number(was), now);
        if ((m.tail ?? "") !== (lastTail.get(m.id) ?? "") && m.tail) tailChanges.push(now);
        lastTail.set(m.id, m.tail ?? "");
        const cover = style === "live" ? (m.cover ?? 0) : m.stage === "final" ? line.words.length : 0;
        line.cover = m.stage === "final" ? line.words.length : cover;
        for (let i = 0; i < Math.min(cover, line.words.length); i++) if (line.covered[i] === undefined && line.heardAt[i] !== undefined) line.covered[i] = now - line.heardAt[i];
        if (m.stage === "final" && line.finalAt === undefined) {
          line.finalAt = now;
          if (args.includes("--trace")) console.error(`${((now - traceStart) / 1000).toFixed(2)}s final line: ${m.text}`);
        }
      },
      toSpeaker: (m) => {
        if (m.t === "own" && m.text) {
          const l = current.get(ref);
          if (l && !l.id) l.id = m.id;
        }
      },
      context: () => history.slice(-6),
      record: (l) => history.push(l),
      glossary: () => ({}),
      people: () => ({ speaker: who === "A" ? "m" : "f", listener: who === "A" ? "f" : "m" }),
      profile: () => (who === "A" ? { from: "AU", topics: ["sport", "food"], words: ["Bondi"] } : { from: "TR", topics: ["family"] }),
      callNames: () => ["Max", "Ayşe"],
      callWords: () => ["Bondi"],
      speakerName: () => (who === "A" ? "Max" : "Ayşe"),
      styles: () => ({ steady: style === "steady", instant: style === "live" }),
    });
    pl.setLanguages(speaks, reads);
    return { pl, ref };
  };
  const A = mk("A", "en-AU", "tr-TR");
  const B = mk("B", "tr-TR", "en-AU");
  stateOf = (user) => {
    const who = /English \(Australia\) to/.test(user) ? A : B;
    const u = (who.pl as unknown as { open: { steadyBusy: boolean } | null }).open;
    const l = current.get(who.ref);
    return [u?.steadyBusy ? "phrase-in-flight" : "", l?.lastWordAt ? "after-last-word" : ""].filter(Boolean).join("+") || "plain";
  };
  const chunk = Buffer.alloc(3840);
  A.pl.warm();
  B.pl.warm();
  await sleep(800);
  const started = Date.now();
  let speechMs = 0;
  let prev: "A" | "B" | null = null;
  for (const turn of SCRIPT) {
    const { pl, ref } = turn.who === "A" ? A : B;
    // A reply comes 0.5-1.4 s after the other person stops; the same person going on, after 1.1-1.8 s.
    await sleep(prev === turn.who ? 1100 + rand() * 700 : 500 + rand() * 900);
    prev = turn.who;
    const words = turn.text.split(" ");
    const line: Line = { pipeline: ref, words, heardAt: [], endAt: 0, lastWordAt: 0, covered: [] };
    lines.push(line);
    current.set(ref, line);
    const t0 = Date.now();
    if (args.includes("--trace")) {
      traceStart = t0;
      console.error(`\n--- ${turn.who}: ${turn.text}`);
    }
    // Word timing: about 2.5-3.5 words a second, longer words take longer.
    const at: number[] = [];
    let t = 0;
    for (const w of words) {
      t += 140 + Array.from(w).length * 32 + rand() * 90;
      at.push(t);
    }
    const ws = () => sockets.get(ref);
    let finals = 0;
    const tok = (i: number, fin: boolean) => ({ text: (i ? " " : "") + words[i], is_final: fin, translation_status: "none" });
    let done = false;
    finalizers.set(ref, () => {
      if (done) return;
      done = true;
      const toks = [];
      for (let i = finals; i < words.length; i++) toks.push(tok(i, true));
      finals = words.length;
      line.endAt = Date.now();
      ws()?.send(JSON.stringify({ tokens: [...toks, { text: "<fin>", is_final: true }] }));
    });
    // Recognition responses every ~120 ms while they talk: words heard so far, finished ones
    // final (about 1.8 s behind), the rest re-sent each time as still being recognised.
    while (Date.now() - t0 < at[at.length - 1] + 100) {
      const now = Date.now() - t0;
      // How far behind the screen is right now: words heard but not shown (faint or settled).
      behind.push(line.heardAt.length - (line.cover ?? 0));
      pl.audio(chunk);
      const heard = at.filter((x) => x <= now).length;
      for (let i = line.heardAt.length; i < heard; i++) line.heardAt[i] = Date.now();
      const canFinal = at.filter((x) => x <= now - 1800).length;
      const toks = [];
      for (let i = finals; i < canFinal; i++) toks.push(tok(i, true));
      finals = Math.max(finals, canFinal);
      for (let i = finals; i < heard; i++) toks.push(tok(i, false));
      if (toks.length) ws()?.send(JSON.stringify({ tokens: toks }));
      await sleep(120);
    }
    line.lastWordAt = Date.now();
    speechMs += Date.now() - t0;
    // The phone's voice gate closes 0.7 s after the last word: speech ended, Soniox finalizes.
    for (let k = 0; k < 6; k++) {
      pl.audio(chunk);
      await sleep(120);
    }
    if (args.includes("--trace")) console.error(`${((Date.now() - t0) / 1000).toFixed(2)}s (last word at ${((line.lastWordAt - t0) / 1000).toFixed(2)}s) speech ended`);
    pl.speechEnded();
    const t1 = Date.now();
    while (!done && Date.now() - t1 < 3000) await sleep(20);
  }
  // Let the last lines land.
  const t2 = Date.now();
  while (lines.some((l) => l.finalAt === undefined) && Date.now() - t2 < 10_000) await sleep(50);
  const minutes = (Date.now() - started) / 60000;
  A.pl.stop();
  B.pl.stop();
  return { minutes, speechMinutes: speechMs / 60000, lines, tailChanges, summary: counter.summary() };
}

const pct = (xs: number[], p: number) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

/** Previews by what the pipeline was doing when each was asked for: how many, how many shown, how long on screen. */
function previewStates() {
  const out: Record<string, { paid: number; shown: number; onScreenMs: number }> = {};
  for (const n of usage.preview) {
    const st = usage.state.get(n) ?? "?";
    const r = (out[st] ??= { paid: 0, shown: 0, onScreenMs: 0 });
    r.paid++;
    if (usage.previewShown.has(n)) {
      r.shown++;
      r.onScreenMs += (usage.gone.get(n) ?? usage.showAt.get(n)!) - usage.showAt.get(n)!;
    }
  }
  for (const r of Object.values(out)) r.onScreenMs = r.shown ? Math.round(r.onScreenMs / r.shown) : 0;
  return out;
}

function report(style: string, r: Awaited<ReturnType<typeof run>>) {
  const perMin = (n: number) => Math.round((n / r.minutes) * 10) / 10;
  const by = r.summary.by;
  const rows = KINDS.filter((k) => by[k]).map((k) => ({ kind: k, calls: by[k].calls, perMin: perMin(by[k].calls), freshTok: by[k].avgFreshTok, outTok: by[k].avgOutTok, cachedTokMock: by[k].avgCachedTok }));
  let fresh = 0;
  let out = 0;
  let calls = 0;
  for (const k of KINDS) {
    if (!by[k]) continue;
    calls += by[k].calls;
    fresh += by[k].freshChars / 4;
    out += by[k].outChars / 4;
  }
  // Per conversation-hour, with the cached prompt at its production size.
  const perHour = 60 / r.minutes;
  const cost = {
    cacheRead: (calls * PROD_CACHED_TOKENS * PRICE.cacheRead) / 1e6,
    input: (fresh * PRICE.input) / 1e6,
    output: (out * PRICE.output) / 1e6,
  };
  const usd = (x: number) => Math.round(x * perHour * 1000) / 1000;
  const finals = r.lines.filter((l) => l.finalAt !== undefined && l.endAt);
  const afterEnd = finals.map((l) => l.finalAt! - l.endAt);
  const afterLast = finals.map((l) => l.finalAt! - l.lastWordAt);
  const lags = r.lines.flatMap((l) => l.covered.filter((x) => x !== undefined));
  const shown = [...usage.previewShown].filter((n) => usage.preview.has(n)).length;
  const res = {
    style,
    minutes: Math.round(r.minutes * 100) / 100,
    speechMinutes: Math.round(r.speechMinutes * 100) / 100,
    lines: r.lines.length,
    linesFinal: finals.length,
    callsPerMin: perMin(calls),
    kinds: rows,
    tokensPerMin: { cachedRead: Math.round((calls * PROD_CACHED_TOKENS) / r.minutes), fresh: Math.round(fresh / r.minutes), output: Math.round(out / r.minutes) },
    usdPerConversationHour: { cacheRead: usd(cost.cacheRead), input: usd(cost.input), output: usd(cost.output), total: usd(cost.cacheRead + cost.input + cost.output) },
    finalAfterSpeechEndMs: { avg: Math.round(avg(afterEnd)), p50: pct(afterEnd, 50), p90: pct(afterEnd, 90), max: Math.max(...afterEnd) },
    finalAfterLastWordMs: { avg: Math.round(avg(afterLast)), p50: pct(afterLast, 50), p90: pct(afterLast, 90) },
    wordOnScreenMs: style === "live" ? { avg: Math.round(avg(lags)), p50: pct(lags, 50), p90: pct(lags, 90), words: lags.length } : undefined,
    wordsBehindWhileTalking: style === "live" ? Math.round(avg(behind) * 100) / 100 : undefined,
    previews: style === "live" ? { paid: usage.preview.size, shown, neverShown: usage.preview.size - shown, updatesPerSpeechMin: Math.round(r.tailChanges.length / r.speechMinutes), byState: previewStates() } : undefined,
  };
  console.log(JSON.stringify(res, null, 1));
  return res;
}

// BENCH_REV: the pipeline as it was at that revision (a temporary copy, removed at the end).
const rev = process.env.BENCH_REV;
const revCopy = rev ? new URL(`../server/.bench-pipeline-${rev.replace(/[^\w.-]/g, "_")}.ts`, import.meta.url) : null;
if (rev && revCopy) writeFileSync(revCopy, execFileSync("git", ["show", `${rev}:server/pipeline.ts`]));
const pipelineModule = revCopy ? revCopy.href : "../server/pipeline";

const results = [];
const seed = Number.isFinite(seedArg) ? seedArg : 7;
for (const style of which === "both" ? (["live", "steady"] as const) : [which as "live" | "steady"]) {
  console.error(`running ${style}…`);
  results.push(report(style, await run(style, seed)));
}
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(results, null, 1));
if (revCopy) rmSync(revCopy, { force: true });
llm.close();
wss.close();
process.exit(0);
