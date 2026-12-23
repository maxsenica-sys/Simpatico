// Found by the review of the caption audit: the "whole line written again" rule counted words
// by spaces, so in Japanese, Chinese or Thai the line was shown twice.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { reply } from "../sse";

const PORT = 4597;
const T: Record<string, { first: string; left: string; fixedNew: string }> = {
  ko: { first: "어제 시장 근처에 갔어요,", left: "그리고 рыбу 샀어요.", fixedNew: "그리고 생선을 샀어요." },
  ja: { first: "昨日は市場の近くに行って、", left: "そして рыбу を買いました。", fixedNew: "そして魚を買いました。" },
};
let lang = "ko";
const llm = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const j = JSON.parse(body);
    const first = String(j.messages[0].content);
    const last = j.messages.at(-1);
    const phrase = first.match(/<new_phrase final="(\w+)"[^>]*>([\s\S]*?)<\/new_phrase>/);
    const t = T[lang];
    let text = "WHOLE";
    if (j.messages.length >= 3 && String(last.content).includes("<left_untranslated>")) {
      // What the code comment describes: asked for "the subtitle again", the model writes the whole line.
      text = `${t.first}${lang === "ko" ? " " : ""}${t.fixedNew}`;
      console.log(`  llm follow-up (left_untranslated) -> ${text}`);
    } else if (phrase) text = phrase[1] === "true" ? t.left : t.first;
    reply(res, j, "m", text);
  });
}).listen(PORT);
process.env.ANTHROPIC_API_KEY = "x";
process.env.ANTHROPIC_BASE_URL = `http://localhost:${PORT}`;
delete process.env.ECHO_CHECK; // the leftover check must be on

const { SpeakerPipeline } = await import("../../server/pipeline");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tok = (text: string, is_final: boolean) => ({ text, is_final, translation_status: "original" });

for (const [l, tag] of [["ko", "ko-KR"], ["ja", "ja-JP"]] as const) {
  lang = l;
  let final = "";
  const p = new SpeakerPipeline({
    ref: `rv-D-${l}`,
    label: "A",
    toReader: (m: any) => {
      if (m.t === "caption" && m.stage === "final") final = m.text;
    },
    toSpeaker: () => {},
    context: () => [],
    record: () => {},
    glossary: () => ({}),
    styles: () => ({ steady: true, instant: false }),
  });
  p.setLanguages("ru-RU", tag);
  console.log(`\nreader of ${tag}:`);
  p.feed([tok("вчера я ходил вниз на большой рынок возле старой гавани,", true), tok(" и", false)]);
  await sleep(500);
  p.feed([tok(" и купил рыбу.", true), tok("<end>", true)]);
  await sleep(2500);
  console.log(`  final line shown: ${final}`);
  assert.ok(final, `${tag}: a line was shown`);
  const head = Array.from(final as string).slice(0, 6).join("");
  assert.equal((final as string).indexOf(head), (final as string).lastIndexOf(head), `${tag}: the line is not written twice`);
  p.stop();
}
console.log("✓ a follow-up that writes the whole line again adds only the new part, with or without spaces (Korean, Japanese)");
llm.close();
process.exit(0);
