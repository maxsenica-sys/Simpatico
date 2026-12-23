// Local stand-in for Soniox's real-time WebSocket and the Anthropic Messages API, for tests.
// Soniox mock: ws://localhost:3999 — emits fake word tokens proportional to audio received,
// translation tokens trailing each finalized segment, and <end>/<fin> markers.
// LLM mock: http://localhost:3998/v1/messages — echoes "✨ <utterance>" after a delay.
// Counting: every request is counted by kind (test/llm-count.ts); GET /stats returns the counts so
// far (POST /stats/reset starts again), and they are printed when the mock is stopped.
import { LlmCounter } from "./llm-count";
import { reply } from "./sse";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";

// MOCK_SONIOX_WORDS: other words to "hear" (e.g. a sentence full of names, for the end-of-call test).
const WORDS = (process.env.MOCK_SONIOX_WORDS ?? "so I was thinking we could grab dinner later if you are free tonight").split(" ");
// MOCK_SONIOX_CONNECT_MS: how long a connection takes to be accepted (the real service takes a few
// hundred ms, during which the server must hold the audio it is given).
const CONNECT_MS = Number(process.env.MOCK_SONIOX_CONNECT_MS ?? 0);
// MOCK_SONIOX_DEAF=1: hears the audio but recognises no words (too fast, too far, noise), for the
// "didn't catch that" note.
const DEAF = process.env.MOCK_SONIOX_DEAF === "1";
// MOCK_SONIOX_RUN: how many words are heard before the sentence ends by itself (8 unless set). A
// long run is one long sentence, translated phrase by phrase while it is still being said (for the
// captions box test: the box fills up and has to keep the newest line in view).
const RUN = Math.max(1, Number(process.env.MOCK_SONIOX_RUN ?? 8));
// MOCK_SONIOX_BY_LANG=1: someone whose language is Arabic, Urdu, Chinese or German is heard in
// their own script (right to left; no spaces between words; very long words), so the captions of
// every kind of writing can be tested. Chinese arrives as it does from the real service: no spaces.
const BY_LANG: Record<string, { words: string[]; join: string }> =
  process.env.MOCK_SONIOX_BY_LANG === "1"
    ? {
        ar: { words: "كنت أفكر أن نذهب غدا صباحا إلى السوق القريب من الميناء ثم نتناول الغداء مع والدتك إذا كانت متفرغة لأنها قالت الأسبوع الماضي إنها تريد أن ترى صور الرحلة".split(" "), join: " " },
        ur: { words: "میں سوچ رہا تھا کہ ہم کل صبح بندرگاہ کے قریب والے بازار چلیں اور پھر آپ کی والدہ کے ساتھ دوپہر کا کھانا کھائیں کیونکہ انہوں نے پچھلے ہفتے کہا تھا".split(" "), join: " " },
        zh: { words: "我在 想 我们 明天 早上 可以 去 港口 附近 的 市场 然后 如果 你 妈妈 有空 的话 也许 可以 和 她 一起 吃 午饭 因为 她 上周 说 她 想 看看 旅行 的 照片".split(" "), join: "" },
        de: { words: "Die Donaudampfschifffahrtsgesellschaft hat ihre Rechtsschutzversicherungsgesellschaften wegen der Geschwindigkeitsbegrenzungen und der Arbeitsunfähigkeitsbescheinigung benachrichtigt weil die Nahrungsmittelunverträglichkeit im Kraftfahrzeughaftpflichtversicherungsvertrag steht".split(" "), join: " " },
      }
    : {};
// Their "translations" come back as the words alone, without the mark and the language name the
// mock puts in front: those are Latin letters, and would make a right-to-left line read left to right.
const OWN_SCRIPT = /[\u0600-\u06ff\u3400-\u9fff]/;
// And what is translated for someone who reads one of these languages comes back in it: as many
// words as were said, from that language's sentence.
const READS: Record<string, string> = { Arabic: "ar", Urdu: "ur", Chinese: "zh", German: "de" };
const inScript = (target: string, said: string): string | null => {
  const to = BY_LANG[Object.entries(READS).find(([name]) => target.includes(name))?.[1] ?? ""];
  if (!to) return null;
  const n = said.trim().split(/\s+/).filter(Boolean).length;
  return Array.from({ length: n }, (_, i) => to.words[i % to.words.length]).join(to.join);
};
const wss = new WebSocketServer({ port: Number(process.env.MOCK_SONIOX_PORT ?? 3999), ...(CONNECT_MS ? { verifyClient: (_: unknown, cb: (ok: boolean) => void) => void setTimeout(() => cb(true), CONNECT_MS) } : {}) });
let openSockets = 0;

wss.on("connection", (ws, req) => {
  openSockets++;
  const auth = req.headers.authorization;
  let config: { language_hints: string[]; translation?: { target_language: string }; enable_language_identification?: boolean } | null = null;
  // In person (language identification on): sentences alternate between the two people, the
  // second one speaking Spanish unless the hints name their language.
  let sentence = 0;
  const lang = () => {
    if (!config?.enable_language_identification) return {};
    const [a, b] = [config.language_hints[0], config.language_hints[1] ?? "es"];
    return { language: sentence % 2 ? b : a };
  };
  const word = (w: string) => (config?.enable_language_identification && sentence % 2 ? `${config.language_hints[1] ?? "es"}~${w}` : w);
  // This speaker's own words and how they are joined (see MOCK_SONIOX_BY_LANG).
  const script = () => (config?.enable_language_identification ? undefined : BY_LANG[config?.language_hints?.[0]?.split("-")[0] ?? ""]);
  const gap = (i: number) => (i ? (script()?.join ?? " ") : "");
  let bytes = 0;
  let wordIdx = 0;
  let pendingWords: string[] = [];
  const send = (tokens: object[]) => ws.readyState === ws.OPEN && ws.send(JSON.stringify({ tokens, final_audio_proc_ms: 0, total_audio_proc_ms: 0 }));
  const translate = (words: string[]) => {
    const target = config?.translation?.target_language;
    if (!target) return;
    const tr = words.map((w) => `${target}:${w}`);
    // Trailing translation tokens: a non-final preview then the final version.
    setTimeout(() => send(tr.map((w, i) => ({ text: (i ? " " : "") + w, is_final: false, translation_status: "translation", language: target }))), 60);
    setTimeout(() => send(tr.map((w, i) => ({ text: (i ? " " : "") + w + (i === tr.length - 1 ? "." : ""), is_final: true, translation_status: "translation", language: target }))), 160);
  };
  const finalizeAll = (marker: string) => {
    const words = pendingWords;
    pendingWords = [];
    const toks = words.map((w, i) => ({ text: gap(i) + word(w), is_final: true, translation_status: config?.translation ? "original" : "none", ...lang() }));
    send([...toks, { text: marker, is_final: true, translation_status: config?.translation ? "original" : "none", ...lang() }]);
    translate(words);
    sentence++;
  };

  ws.on("message", (data, isBinary) => {
    if (!isBinary) {
      const s = data.toString();
      if (s === "") return ws.close(1000);
      const msg = JSON.parse(s);
      if (!config) {
        config = msg;
        console.log(JSON.stringify({ mock: "soniox_config", auth: auth?.slice(0, 12), hints: msg.language_hints, target: msg.translation?.target_language ?? null, open: openSockets, terms: msg.context?.terms?.slice(0, 6) }));
        return;
      }
      if (msg.type === "finalize") finalizeAll("<fin>");
      return;
    }
    if (DEAF) return;
    bytes += (data as Buffer).length;
    // One "word" per 300 ms of audio (16 kHz * 2 bytes * 0.3 s).
    while (bytes >= 9600) {
      bytes -= 9600;
      const said = script()?.words ?? WORDS;
      pendingWords.push(said[wordIdx++ % said.length]);
      send(pendingWords.map((w, i) => ({ text: gap(i) + word(w), is_final: false, translation_status: config?.translation ? "original" : "none", ...lang() })));
      if (pendingWords.length >= RUN) finalizeAll("<end>"); // endpoint on long runs
    }
  });
  ws.on("close", () => {
    openSockets--;
    console.log(JSON.stringify({ mock: "soniox_closed", open: openSockets }));
  });
});

let calls = 0;
const counter = new LlmCounter();
const printStats = () => console.log(JSON.stringify({ mock: "llm_stats", ...counter.summary() }));
for (const sig of ["SIGTERM", "SIGINT"] as const)
  process.on(sig, () => {
    printStats();
    process.exit(0);
  });
createServer((req, res) => {
  if (req.url?.startsWith("/stats")) {
    if (req.method === "POST") counter.reset();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(counter.summary()));
    return;
  }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const parsed = JSON.parse(body || "{}");
    const content: string = parsed.messages?.[0]?.content ?? "";
    const utterance = content.match(/<utterance[^>]*>([\s\S]*?)<\/utterance>/)?.[1] ?? "";
    // Steady captions: one phrase at a time, answered quickly and marked ◆.
    const phrase = content.match(/<new_phrase[^>]*>([\s\S]*?)<\/new_phrase>/)?.[1];
    // Live preview of the words still being spoken: marked ~.
    const fragment = content.match(/<fragment>([\s\S]*?)<\/fragment>/)?.[1];
    const target = content.match(/<languages>.* to (.*)<\/languages>/)?.[1] ?? "?";
    const hasContext = content.includes("<recent_conversation>");
    const n = ++calls;
    // Every 4th call is deliberately late, to exercise the 1500 ms deadline.
    const delay = phrase !== undefined || fragment !== undefined ? 250 : n % 4 === 0 ? 2200 : 350;
    console.log(JSON.stringify({ mock: "llm_call", n, target, hasContext, delay, model: parsed.model, thinking: parsed.thinking }));
    const words = phrase ?? fragment ?? utterance ?? "";
    const out = inScript(target, words) ?? (OWN_SCRIPT.test(words) ? words : null) ?? (phrase !== undefined ? `◆ (${target}) ${phrase}` : fragment !== undefined ? `~ (${target}) ${fragment}` : `✨ (${target}) ${utterance}`);
    counter.add(parsed, out);
    setTimeout(() => {
      if (res.destroyed) return;
      reply(res, parsed, `msg_${n}`, out);
    }, delay);
  });
}).listen(Number(process.env.MOCK_LLM_PORT ?? 3998));

console.log(JSON.stringify({ mock: "ready", soniox: `ws://localhost:${process.env.MOCK_SONIOX_PORT ?? 3999}`, llm: `http://localhost:${process.env.MOCK_LLM_PORT ?? 3998}` }));
