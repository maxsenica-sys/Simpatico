// Found by the review of the caption audit: picking their language by hand threw away a finished
// word of theirs that was still waiting to be given a side.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";

const { reply } = await import("../sse");
process.env.SONIOX_API_KEY = "x";
process.env.SONIOX_URL = "ws://localhost:4599";
process.env.ANTHROPIC_API_KEY = "x";
process.env.ANTHROPIC_BASE_URL = "http://localhost:4596";
process.env.ECHO_CHECK = "off";

const sockets: WebSocket[] = [];
const soniox = new WebSocketServer({ port: 4599 });
soniox.on("connection", (ws) => sockets.push(ws));
const llm = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const j = JSON.parse(body);
    const content = String(j.messages[0].content);
    const phrase = content.match(/<new_phrase final="\w+"[^>]*>([\s\S]*?)<\/new_phrase>/)?.[1] ?? content.match(/<utterance[^>]*>([\s\S]*?)<\/utterance>/)?.[1] ?? "";
    reply(res, j, "m", `[EN] ${phrase.trim()}`);
  });
}).listen(4596);

const { InPersonSession } = await import("../../server/inperson");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tok = (text: string, language: string, is_final = true) => ({ text, is_final, language, translation_status: "original" });

for (const [name, tokens] of [
  ["one finished word waiting for a side + one being recognised", [tok("Merhaba,", "tr", true), tok(" nasılsınız", "tr", false)]],
  ["two words still being recognised", [tok("Merhaba", "tr", false), tok(" nasılsınız", "tr", false)]],
] as const) {
  const got: any[] = [];
  const ws = { OPEN: 1, readyState: 1, send: (m: string) => got.push(JSON.parse(m)) } as any;
  const session = new InPersonSession(ws, "test");
  const n = sockets.length;
  session.message({ t: "start", mine: "en-AU", theirs: null });
  session.audio(Buffer.alloc(3200));
  while (sockets.length === n) await sleep(10);
  await sleep(100);
  sockets[n].send(JSON.stringify({ tokens }));
  await sleep(200);
  session.message({ t: "theirs", lang: "tr-TR" }); // picked by hand while they are talking
  await sleep(2500);
  const own = got.filter((m) => m.t === "own" && m.by === "them" && m.text);
  const caps = got.filter((m) => m.t === "cap" && m.for === "me" && (m.text || m.tail));
  console.log(`${name}:`);
  console.log(`  their words shown on their half: ${JSON.stringify(own.at(-1)?.text ?? null)} (final=${own.at(-1)?.final ?? "-"})`);
  console.log(`  translation shown to me:         ${JSON.stringify(caps.at(-1)?.text ?? null)}`);
  if (name.startsWith("one finished word")) {
    assert.match(String(own.at(-1)?.text ?? ""), /Merhaba/, "their finished word is shown");
    assert.ok(caps.at(-1)?.text, "and translated for me");
  }
  session.close("test");
}
console.log("✓ In person: picking their language by hand keeps the word they had already finished");
process.exit(0);
