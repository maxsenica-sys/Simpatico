// The translator layer (server/refine.ts): what happens to the model's reply before it reaches the
// screen, and what each request carries. Every block here failed before its fix.
// Run: npx tsx test/refine.test.ts
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.ANTHROPIC_API_KEY = "x";
process.env.ANTHROPIC_BASE_URL = "http://localhost:3983";
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "refine-"));
// The checks on a reply are what is being tested (the pipeline tests turn them off).
delete process.env.ECHO_CHECK;

/** What the fake Claude answers next, in order; a reply can say why it stopped. */
type Answer = string | { text: string; stop: string };
let script: Answer[] = [];
type Asked = { max_tokens: number; stream?: boolean; system: unknown; messages: { role: string; content: string }[] };
const asked: Asked[] = [];
function answer(res: ServerResponse, body: Asked, a: Answer) {
  const text = typeof a === "string" ? a : a.text;
  const stop = typeof a === "string" ? "end_turn" : a.stop;
  const message = { id: "msg_1", type: "message", role: "assistant", model: "m", content: [] as unknown[], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } };
  if (!body.stream) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...message, content: [{ type: "text", text }], stop_reason: stop, usage: { input_tokens: 10, output_tokens: 10 } }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const ev = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev("message_start", { message });
  ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  if (text) ev("content_block_delta", { index: 0, delta: { type: "text_delta", text } });
  ev("content_block_stop", { index: 0 });
  ev("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 10 } });
  ev("message_stop", {});
  res.end();
}
const llm = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const b = JSON.parse(body) as Asked;
    asked.push(b);
    answer(res, b, script.shift() ?? "");
  });
}).listen(3983);

const { subtitleOnly, looksUntranslated, leftovers, phraseHasMeaning, namesTag, guessedGender, refine, phraseTranslate, plainTranslate, modelParams, fixLookalikes } = await import("../server/refine");
const { phrasesIn } = await import("../server/phrasebook");
const { slangFor, leftInWords } = await import("../server/slang");

const sig = () => AbortSignal.timeout(5000);
type PhraseIn = Parameters<typeof phraseTranslate>[0];
const phrase = (over: Partial<PhraseIn> & { phrase: string }, replies: Answer[]) => {
  script = replies;
  asked.length = 0;
  return phraseTranslate({ before: "", shown: "", final: false, sourceLang: "tr-TR", targetLang: "en-AU", context: [], signal: sig(), ...over });
};
type RefineIn = Parameters<typeof refine>[0];
const whole = (over: Partial<RefineIn> & { source: string }, replies: Answer[]) => {
  script = replies;
  asked.length = 0;
  return refine({ sourceLang: "tr-TR", targetLang: "en-AU", speaker: "A", context: [], glossary: {}, signal: sig(), ...over });
};
const systemText = (a: Asked) => (typeof a.system === "string" ? a.system : (a.system as { text: string }[]).map((s) => s.text).join("\n"));
const user = (a: Asked) => a.messages[0].content;

try {
  // ---------------------------------------------------------------- subtitleOnly
  // A reply written on two lines is a two-line subtitle: only its last line used to be kept.
  assert.equal(subtitleOnly("I'm running late.\nI'll be there by six."), "I'm running late. I'll be there by six.");
  assert.equal(subtitleOnly("Geç kalıyorum.\n\nAltıda orada olurum."), "Geç kalıyorum. Altıda orada olurum.");
  // The same sentence written twice (a second attempt with no note between) is shown once, the later one.
  assert.equal(subtitleOnly("I'll pick you up at the airport around 9:30.\nI'll pick you up from the airport around 9:30."), "I'll pick you up from the airport around 9:30.");
  // Scripts without spaces are joined without one.
  assert.equal(subtitleOnly("昨日行きました。\n魚を買いました。"), "昨日行きました。魚を買いました。");
  // What comes after a note to itself is still the corrected subtitle; a note at the end is still dropped.
  assert.equal(subtitleOnly("Arre yaar, bas karo.\nWait, I should check: the target is English.\nHey, come on,\nenough already."), "Hey, come on, enough already.");
  assert.equal(subtitleOnly("I need this.\nI need that too.\nNote: casual register"), "I need this. I need that too.");
  // A typed message with line breaks: every line of its translation is kept, line breaks included,
  // and a line of it that opens like a note ("Note: ...", "Actually, ...") is the person's own.
  assert.equal(subtitleOnly("Shopping list:\nmilk\neggs", true), "Shopping list:\nmilk\neggs");
  assert.equal(subtitleOnly("See you at the airport.\nNote: bring your passport.\nActually, that means leaving at five.", true), "See you at the airport.\nNote: bring your passport.\nActually, that means leaving at five.");
  assert.equal(subtitleOnly("Let me translate that again.\nSee you at the airport.\nBring your passport.", true), "See you at the airport.\nBring your passport.");
  console.log("✓ a reply on several lines keeps all of them (a typed message keeps its line breaks)");

  // "The last quoted words" of a line that reads like a note were shown as the subtitle: a real
  // sentence became a fragment of itself, sometimes the one word still in the speaker's language.
  for (const real of [`"Hayır" - no, I won't do it`, `It literally means "my soul"`, `"Canım" is a nickname for my sister`, `He said "yes" - or maybe "no", I don't remember`, `"Canım" literally means "my soul"`]) {
    const out = subtitleOnly(real);
    assert.ok(out === "" || out === real, `${real} -> ${out}`);
  }
  // The two shapes seen from the model still give the subtitle it settled on.
  assert.equal(subtitleOnly(`"Oh come on" - no, "oha" is an exclamation of surprise, so: "No way, Cimbom won again."`), "No way, Cimbom won again.");
  assert.equal(subtitleOnly(`"kanka" is slang for mate, so the subtitle is "Mate, hang on"`), "Mate, hang on");
  assert.equal(subtitleOnly("Correction: it's at five"), "it's at five");
  console.log("✓ a sentence that talks about words is never cut down to its last quoted words");

  // Single quotes around the whole subtitle are dropped; two quoted words are not one wrapper.
  assert.equal(subtitleOnly("'Yes' or 'no'"), "'Yes' or 'no'");
  assert.equal(subtitleOnly("'Tamam' dedi, 'geliyorum'"), "'Tamam' dedi, 'geliyorum'");
  assert.equal(subtitleOnly("'I don't know'"), "I don't know");
  console.log("✓ quotes inside a subtitle are kept when it starts and ends with a quoted word");

  // ---------------------------------------------------------------- looksUntranslated
  // Numbers are the same in every language: a phone number or a score is not "the speaker's words handed back".
  assert.equal(looksUntranslated("0532 123 45 67", "0532 123 45 67"), false);
  assert.equal(looksUntranslated("3 2 1", "3, 2, 1"), false);
  assert.equal(looksUntranslated("Ayşe 0532 123 45 67", "Ayşe: 0532 123 45 67"), false);
  assert.equal(looksUntranslated("bugün saat 5 te 3 kişi geldi", "bugün saat 5 te 3 kişi geldi"), true, "a sentence with numbers in it handed back is still caught");
  console.log("✓ numbers alone never look like an untranslated sentence");

  // ---------------------------------------------------------------- leftovers
  // Turkish capital İ: "İnşallah" and "İşte" at the start of a sentence are the same words.
  assert.deepEqual(leftovers("İnşallah yarın geliriz", "İnşallah we'll come tomorrow", "tr", "en"), ["inşallah"]);
  assert.deepEqual(leftovers("İşte bu kadar", "İşte, that's all", "tr-TR", "en-AU"), ["işte"]);
  assert.deepEqual(leftovers("İnşallah yarın geliriz", "Hopefully we'll come tomorrow", "tr", "en"), []);
  console.log("✓ a Turkish word left in the subtitle is found with a capital İ too");

  // ---------------------------------------------------------------- phraseHasMeaning
  // A number is never a filler, however short ("the meeting is at" then "3").
  assert.equal(phraseHasMeaning("3", "en-AU"), true);
  assert.equal(phraseHasMeaning("5", "tr-TR"), true);
  // "you know" and "I mean" are fillers as pairs; "you", "know" and "mean" on their own are words ("I love" then "you").
  assert.equal(phraseHasMeaning("you", "en"), true);
  assert.equal(phraseHasMeaning("like you", "en"), true);
  assert.equal(phraseHasMeaning("I know", "en"), true);
  assert.equal(phraseHasMeaning("you know", "en"), false);
  assert.equal(phraseHasMeaning("um, I mean, you know", "en"), false);
  assert.equal(phraseHasMeaning("you know what I mean", "en"), true);
  // Japanese has no spaces: a whole clause is not "the short closing verb" just because it is one word.
  assert.equal(phraseHasMeaning("明日は友達と東京に行くつもりです", "ja"), true);
  assert.equal(phraseHasMeaning("明日は、東京に行くつもり", "ja"), true);
  assert.equal(phraseHasMeaning("行きました", "ja"), false);
  // As before.
  assert.equal(phraseHasMeaning("assignment", "en-AU"), true);
  assert.equal(phraseHasMeaning("um yeah", "en-AU"), false);
  assert.equal(phraseHasMeaning("gittim", "tr-TR"), false);
  assert.equal(phraseHasMeaning("作业", "zh"), true);
  assert.equal(phraseHasMeaning("", "en"), false);
  console.log("✓ a number, a lone 'you' and a long Japanese phrase all count as meaning");

  // ---------------------------------------------------------------- namesTag
  // The same word is no mishearing: Turkish ı/I ("ırmak", a river, and Irmak, in the call).
  assert.doesNotMatch(namesTag(["Irmak"], "ırmak kenarında yürüdük"), /name_hints/);
  assert.doesNotMatch(namesTag(["Işık"], "ışık çok güzel"), /name_hints/);
  assert.match(namesTag(["Max", "Ezgi"], "hey esky how was your day"), /"esky" may be Ezgi/);
  console.log("✓ a name said exactly as it is spelled gets no 'may be' hint (Turkish ı and I)");

  // ---------------------------------------------------------------- follow-ups (fixLeftovers)
  // The phrase was only a particle and came back as it was; asked again, the translator says it
  // adds nothing. The particle used to stay on screen ("I told you ya").
  assert.equal(await phrase({ phrase: "ya", before: "sana söyledim", shown: "I told you", final: true }, ["ya", "[nothing]"]), "");
  assert.equal(asked.length, 2, "asked once more, naming the word");
  assert.match(asked[1].messages[2].content, /<left_untranslated>ya<\/left_untranslated>/);
  // A reply that is more than the leftover still stands when the second try gives nothing.
  assert.equal(await phrase({ phrase: "ya gelmedi", before: "", shown: "", final: true }, ["ya, they didn't come", ""]), "ya, they didn't come");
  console.log("✓ a particle that adds nothing is not left on screen when the second try is empty");

  // The follow-up asks for the subtitle "again", and can get the whole line back (what is on
  // screen, then the phrase): only the new part may be added, or the line says everything twice.
  const shown = "I waited for an hour at the station in the cold and then I finally called";
  assert.equal(await phrase({ phrase: "ama hocam hiç gelmedi", before: "x", shown, final: true }, ["but hocam never came", `${shown} but the coach never came`]), "but the coach never came");
  assert.equal(await phrase({ phrase: "ama hocam hiç gelmedi", before: "x", shown, final: true }, ["but hocam never came", "but the coach never came"]), "but the coach never came");
  console.log("✓ a follow-up that repeats the line on screen adds only the new part");

  // ---------------------------------------------------------------- the "check again" retry
  // Asked again after an empty reply, the translator can hand the speaker's words back: not a subtitle.
  const tr = "yarın sabah erkenden yola çıkıyoruz";
  assert.equal(await phrase({ phrase: tr, shown: "We packed everything", before: "her şeyi topladık" }, ["[nothing]", tr]), "");
  assert.match(asked[1].messages[2].content, /^Check <new_phrase> again/);
  assert.equal(await phrase({ phrase: tr, shown: "We packed everything", before: "her şeyi topladık" }, ["[nothing]", "and we're setting off early tomorrow morning"]), "and we're setting off early tomorrow morning");
  // With nothing on screen yet, the question does not point at a tag that was never sent.
  await phrase({ phrase: tr }, ["[nothing]", "We're setting off early tomorrow morning"]);
  assert.doesNotMatch(user(asked[0]), /<subtitle_so_far>/);
  assert.doesNotMatch(asked[1].messages[2].content, /<subtitle_so_far>/);
  assert.match(asked[1].messages[2].content, /^Check <new_phrase> again/);
  // A phrase that cannot be said before the words after it may wait for them: the second try says so.
  await phrase({ phrase: "sonra annemle birlikte", shown: "We packed everything", before: "her şeyi topladık", ahead: "çarşıya gittik" }, ["[nothing]", "[nothing]"]);
  assert.match(asked[1].messages[2].content, /<next_words>/);
  await phrase({ phrase: tr, shown: "We packed everything", before: "her şeyi topladık", final: true }, ["[nothing]", "[nothing]"]);
  assert.doesNotMatch(asked[1].messages[2].content, /<next_words>/);
  console.log("✓ the second try's reply is checked too, and only names tags that were sent");

  // ---------------------------------------------------------------- cut off at max_tokens
  // Half a subtitle is never added to a line as if it were all of it.
  assert.equal(await phrase({ phrase: tr }, [{ text: "We're setting off early tomorrow", stop: "max_tokens" }]), null);
  assert.equal(await phrase({ phrase: tr }, ["[nothing]", { text: "We're setting off", stop: "max_tokens" }]), "");
  assert.equal(await phrase({ phrase: "ama hocam hiç gelmedi", final: true }, ["but hocam never came", { text: "but the coach", stop: "max_tokens" }]), "but hocam never came", "a cut-off follow-up never replaces the reply");
  // A long closing phrase (everything left of a long sentence) gets room for its translation.
  const long = Array.from({ length: 70 }, (_, i) => `kelime${i}`).join(" ");
  await phrase({ phrase: long, final: true }, ["ok"]);
  assert.ok(asked[0].max_tokens >= 1000, `a ${long.length}-character phrase was given ${asked[0].max_tokens} tokens`);
  await phrase({ phrase: tr }, ["ok"]);
  assert.equal(asked[0].max_tokens, 300, "an ordinary phrase keeps the small limit");
  // The whole-sentence translation: a cut-off reply is translated once more, plainly; cut off again, it is a failure.
  assert.equal(await whole({ source: "Dün akşam çarşıya gittim" }, [{ text: "Yesterday evening I went", stop: "max_tokens" }, "I went to the market last night"]), "I went to the market last night");
  assert.match(systemText(asked[1]), /inside <said>/);
  assert.equal(await whole({ source: "Dün akşam çarşıya gittim" }, [{ text: "Yesterday evening I went", stop: "max_tokens" }, { text: "I went to the", stop: "max_tokens" }]), null);
  script = [{ text: "I went to the", stop: "max_tokens" }];
  assert.equal(await plainTranslate("Dün akşam çarşıya gittim", "tr", "en", "test"), null);
  // A long typed message in a dense script gets room (one Chinese character is a word or half of one).
  await whole({ source: "我".repeat(600), sourceLang: "zh", targetLang: "hi" }, ["ठीक है"]);
  assert.ok(asked[0].max_tokens >= 2400, `600 Chinese characters were given ${asked[0].max_tokens} tokens`);
  console.log("✓ a reply cut off at max_tokens is never shown as a finished subtitle");

  // ---------------------------------------------------------------- "..." only where they stopped
  // Only the end of what they said can trail off; "..." after a phrase in the middle stays inside the line.
  assert.equal(await phrase({ phrase: "I'm going to do my assignment because", sourceLang: "en-AU", targetLang: "tr-TR", final: false }, ["Ödevimi yapacağım çünkü..."]), "Ödevimi yapacağım çünkü");
  assert.equal(await phrase({ phrase: "I'm going to do my assignment because", sourceLang: "en-AU", targetLang: "tr-TR", final: false }, ["Ödevimi yapacağım çünkü…"]), "Ödevimi yapacağım çünkü");
  assert.equal(await phrase({ phrase: "I'm going to do my assignment because", sourceLang: "en-AU", targetLang: "tr-TR", final: true }, ["Ödevimi yapacağım çünkü..."]), "Ödevimi yapacağım çünkü...");
  assert.equal(await whole({ source: "I'm going to do my assignment because", sourceLang: "en-AU", targetLang: "tr-TR" }, ["Ödevimi yapacağım çünkü..."]), "Ödevimi yapacağım çünkü...");
  console.log("✓ a trailing '...' is kept at the end of what they said, never in the middle of the line");

  // ---------------------------------------------------------------- a typed message with line breaks
  assert.equal(await whole({ source: "Alışveriş listesi:\nsüt\nyumurta" }, ["Shopping list:\nmilk\neggs"]), "Shopping list:\nmilk\neggs");
  // The second try (a word was left in Turkish) keeps the line breaks too.
  assert.equal(await whole({ source: "Alışveriş listesi:\nsüt\nyumurta ya" }, ["Shopping list:\nmilk\neggs ya", "Shopping list:\nmilk\neggs"]), "Shopping list:\nmilk\neggs");
  // And so does the plain translation it falls back to; for speech, only the first line is the translation.
  script = ["Shopping list:\nmilk\neggs"];
  assert.equal(await plainTranslate("Alışveriş listesi:\nsüt\nyumurta", "tr", "en", "test"), "Shopping list:\nmilk\neggs");
  script = ["I went to the market\n(informal)"];
  assert.equal(await plainTranslate("Çarşıya gittim", "tr", "en", "test"), "I went to the market");
  console.log("✓ a typed message with line breaks is translated whole");

  // ---------------------------------------------------------------- letters of another alphabet
  // The fast model sometimes writes a Cyrillic or Greek letter that looks like a Latin one inside
  // a word ("Plaj" + Cyrillic "а"): it reads the same but is not found by search, read aloud
  // wrongly, and sorted as another word.
  const CYR_A = "\u0430";
  assert.equal(fixLookalikes(`Plaj${CYR_A} gitmeyi düşünüyordum.`, "tr-TR"), "Plaja gitmeyi düşünüyordum.");
  assert.equal(fixLookalikes("\u0421ok güzel, \u0391yşe", "tr"), "Cok güzel, Ayşe", "capitals too (Cyrillic С, Greek Α)");
  assert.equal(fixLookalikes("th\u0435 b\u03bfat", "en-AU"), "the boat", "Cyrillic е, Greek ο");
  // Whole words in another alphabet are left alone (a name, a quoted word), and so is a subtitle
  // in a language written in that alphabet.
  assert.equal(fixLookalikes("Саша geldi", "tr"), "Саша geldi");
  assert.equal(fixLookalikes("Это iPhone", "ru"), "Это iPhone");
  assert.equal(fixLookalikes(`Plaj${CYR_A}`, "ru"), `Plaj${CYR_A}`);
  assert.equal(fixLookalikes("καλημέρα dedi", "tr"), "καλημέρα dedi");
  assert.equal(fixLookalikes("Çok güzel bir gün, İstanbul'dayız", "tr"), "Çok güzel bir gün, İstanbul'dayız");
  // On the way to the screen: whole sentences, phrases, previews and the plain translation.
  assert.equal(await whole({ source: "I was thinking we could go to the beach", sourceLang: "en-AU", targetLang: "tr-TR" }, [`Plaj${CYR_A} gitmeyi düşünüyordum.`]), "Plaja gitmeyi düşünüyordum.");
  assert.equal(await phrase({ phrase: "to the beach", sourceLang: "en-AU", targetLang: "tr-TR", final: true }, [`plaj${CYR_A}`]), "plaja");
  const partials: string[] = [];
  assert.equal(await phrase({ phrase: "to the beach", sourceLang: "en-AU", targetLang: "tr-TR", onPartial: (t) => partials.push(t) }, [`plaj${CYR_A}`]), "plaja");
  assert.deepEqual(partials, ["plaja"]);
  script = [`Plaj${CYR_A} gidelim`];
  assert.equal(await plainTranslate("Let's go to the beach", "en", "tr", "test"), "Plaja gidelim");
  console.log("✓ a look-alike letter of another alphabet inside a word is written in the subtitle's own alphabet");

  // ---------------------------------------------------------------- a brother or a sister
  // Turkish "kardeş" does not say which: "my brother" is a guess, like "he" for "o".
  assert.deepEqual(guessedGender("My brother is coming tomorrow", "Kardeşim yarın geliyor", "tr", "en"), ["brother"]);
  assert.deepEqual(guessedGender("My little sister called", "Küçük kardeşim aradı", "tr", "en"), ["sister"]);
  assert.deepEqual(guessedGender("My brother is coming tomorrow", "Erkek kardeşim yarın geliyor", "tr", "en"), [], "Turkish said so");
  assert.deepEqual(guessedGender("My sister is coming tomorrow", "B (English): Is your sister coming? Kardeşim yarın geliyor", "tr", "en"), [], "the conversation said so");
  assert.deepEqual(guessedGender("My sibling is coming tomorrow", "Kardeşim yarın geliyor", "tr", "en"), []);
  assert.deepEqual(guessedGender("My brother is coming tomorrow", "Mon frère vient demain", "fr", "en"), []);
  // The same in every language with such a word, not only Turkish.
  assert.deepEqual(guessedGender("My brother is coming tomorrow", "Adik saya datang besok", "id", "en"), ["brother"]);
  assert.deepEqual(guessedGender("My sister is coming tomorrow", "Adik perempuan saya datang besok", "id", "en"), [], "Indonesian said so");
  assert.deepEqual(guessedGender("My brother is coming tomorrow", "A testvérem holnap jön", "hu", "en"), ["brother"]);
  assert.deepEqual(guessedGender("My sister is coming tomorrow", "A húgom holnap jön", "hu", "en"), [], "Hungarian said so");
  assert.deepEqual(guessedGender("My brother is coming tomorrow", "동생이 내일 와요", "ko", "en"), ["brother"]);
  assert.deepEqual(guessedGender("My sister is coming tomorrow", "여동생이 내일 와요", "ko", "en"), [], "Korean said so");
  assert.deepEqual(guessedGender("My sibling is coming tomorrow", "Kapatid ko darating bukas", "tl", "en"), []);
  assert.equal(await whole({ source: "Kardeşim yarın geliyor" }, ["My brother is coming tomorrow", "My sibling is coming tomorrow"]), "My sibling is coming tomorrow");
  assert.match(asked[1].messages[2].content, /<check_gender>brother<\/check_gender>[\s\S]*"sibling"/);
  // The question about "he" and "she" is as it was.
  await whole({ source: "Bi daha arıycam onu" }, ["I'll call her again", "I'll call them again"]);
  assert.doesNotMatch(asked[1].messages[2].content, /sibling/);
  console.log("✓ 'kardeşim' is not turned into a brother or a sister nobody mentioned");

  // ---------------------------------------------------------------- words nobody said
  // Seen from the real model: "She's not my girlfriend" came back as "Lmao, cacaya para ...". A chat
  // abbreviation that is in the reply but was never said is not a translation of what was said.
  assert.equal(await phrase({ phrase: "She's not my girlfriend", sourceLang: "en-AU", targetLang: "tr-TR", final: true }, ["Lmao, cacaya para sadece üniden bir arkadaş", "O benim kız arkadaşım değil"]), "O benim kız arkadaşım değil");
  assert.equal(asked.length, 2, "asked again, like any phrase that came back with nothing usable");
  assert.equal(await whole({ source: "She's not my girlfriend", sourceLang: "en-AU", targetLang: "tr-TR" }, ["Lmao, cacaya para sadece üniden bir arkadaş", "O benim kız arkadaşım değil"]), "O benim kız arkadaşım değil");
  assert.match(systemText(asked[1]), /inside <said>/, "translated again, plainly");
  // Someone who says "lol" out loud said it.
  assert.equal(await phrase({ phrase: "lol that is so funny", sourceLang: "en-AU", targetLang: "tr-TR", final: true }, ["lol çok komik"]), "lol çok komik");
  console.log("✓ a reply with a chat abbreviation nobody said is not shown");

  // ---------------------------------------------------------------- the request, by model
  // Today's request for the fast model, exactly.
  assert.deepEqual(modelParams("claude-haiku-5-5", 300), { model: "claude-haiku-5-5", max_tokens: 300, thinking: { type: "disabled" }, output_config: { effort: "medium" } });
  // Sonnet and Opus answer 400 to thinking "disabled" (every request would fail and captions fall
  // back): thinking is left to the model at low effort, with room for it in max_tokens.
  for (const m of ["claude-sonnet-5-6", "claude-opus-5-6", "claude-opus-5-5", "claude-fable-5-2"]) {
    const p = modelParams(m, 300);
    assert.equal("thinking" in p, false, m);
    assert.deepEqual(p.output_config, { effort: "low" }, m);
    assert.ok(p.max_tokens >= 2000, m);
    assert.equal(p.model, m);
  }
  assert.ok(modelParams("claude-sonnet-5-6", 4000).max_tokens >= 5000, "a long message keeps its room on top of the thinking");
  // Claude Haiku 4.5 does not think unless asked and rejects `effort`.
  assert.deepEqual(modelParams("claude-haiku-4-5", 300), { model: "claude-haiku-4-5", max_tokens: 300 });
  // Every request of this file was built by it (the default model).
  await whole({ source: "Dün akşam çarşıya gittim" }, ["I went to the market last night"]);
  assert.deepEqual({ model: (asked[0] as unknown as { model: string }).model, thinking: (asked[0] as unknown as { thinking: unknown }).thinking, output_config: (asked[0] as unknown as { output_config: unknown }).output_config }, { model: "claude-haiku-5-5", thinking: { type: "disabled" }, output_config: { effort: "medium" } });
  console.log("✓ the request fits the model: today's for Haiku, no forced 'thinking off' for Sonnet and Opus");

  // ---------------------------------------------------------------- phrasebook
  // An idiom already translated with the phrase before is not announced again for the next phrase.
  await phrase({ phrase: "so we went home early", before: "honestly it was a piece of cake", shown: "Açıkçası çocuk oyuncağıydı", sourceLang: "en-AU", targetLang: "tr-TR" }, ["o yüzden eve erken gittik"]);
  assert.doesNotMatch(user(asked[0]), /<phrasebook>/);
  // One that ends in this phrase still is.
  await phrase({ phrase: "of cake really", before: "honestly it was a piece", shown: "Açıkçası", sourceLang: "en-AU", targetLang: "tr-TR" }, ["çocuk oyuncağıydı"]);
  assert.match(user(asked[0]), /<phrasebook>\n"piece of cake"/);
  console.log("✓ the phrasebook entry goes with the phrase that says it, not with the ones after");

  // Seed entries only match their idiom, not ordinary sentences with one of its words.
  const said = (t: string) => phrasesIn(t, "en").map((p) => p.phrase);
  assert.deepEqual(said("I saw two birds in the garden this morning"), []);
  assert.deepEqual(said("that kills two birds with one stone"), ["kill two birds with one stone"]);
  assert.deepEqual(said("I got the tickets from the box office"), []);
  assert.deepEqual(said("this flat ticks all the boxes"), ["tick all the boxes"]);
  assert.deepEqual(said("it ticked every box for me"), ["tick all the boxes"]);
  assert.deepEqual(said("the answer is on the same page of the book"), []);
  assert.deepEqual(said("good, we're on the same page then"), ["on the same page"]);
  assert.deepEqual(said("he hit the ball out of the court"), []);
  assert.deepEqual(said("the ball's in your court now"), ["the ball's in your court"]);
  assert.deepEqual(said("the ball is in their court"), ["the ball's in your court"]);
  // Everyday call phrases that go wrong word for word ("can't make it" came out as "won't be on time").
  assert.deepEqual(said("so I can't make it on Friday"), ["can't make it"]);
  assert.deepEqual(said("sorry, I won't be able to make it"), ["can't make it"]);
  assert.deepEqual(said("we can make it together"), []);
  assert.deepEqual(said("great, I'll be able to make it"), [], "never the Turkish for 'can't come' next to 'I can come'");
  assert.deepEqual(said("I'm running a bit late"), ["running late"]);
  assert.deepEqual(said("I went running in the park"), []);
  assert.deepEqual(said("let's catch up next week"), ["catch up"]);
  assert.deepEqual(said("I'll pick you up at nine"), ["pick you up"]);
  assert.match(phrasesIn("so I can't make it on Friday", "en")[0].eq.tr, /gelemeyeceğim/);
  console.log("✓ phrasebook seeds: ordinary sentences with one of an idiom's words don't match");

  // ---------------------------------------------------------------- slang reference
  // "Maccas" is checked for after each translation out of English (never left as it is), so the
  // reference must not also say that it stays.
  assert.ok(leftInWords("en").includes("Maccas"));
  assert.doesNotMatch(slangFor("en-AU", "tr-TR"), /brand names \([^)]*Maccas[^)]*\) stay/);
  console.log("✓ the slang reference and the leftover check agree about Maccas");

  // ---------------------------------------------------------------- prompts
  // Nothing of a request is in the system blocks: they are the same bytes for every request
  // between two languages (prompt caching).
  await whole({ source: "Dün akşam çarşıya gittim", context: [{ who: "B", lang: "en", text: "What did you do?" }], callNames: ["Max", "Ezgi"] }, ["I went to the market last night"]);
  const sysA = JSON.stringify(asked[0].system);
  await whole({ source: "Bugün hava çok güzel" }, ["The weather's lovely today"]);
  assert.equal(JSON.stringify(asked[0].system), sysA);
  await phrase({ phrase: tr, before: "her şeyi topladık", shown: "We packed everything", callNames: ["Max"] }, ["and we're off early tomorrow"]);
  const sysP = JSON.stringify(asked[0].system);
  await phrase({ phrase: "bugün hava çok güzel", final: true }, ["the weather's lovely today"]);
  assert.equal(JSON.stringify(asked[0].system), sysP);
  const phraseSystem = systemText(asked[0]);
  // "[nothing]" has two uses (nothing new, only fillers): the last rule must not say there is only one.
  assert.doesNotMatch(phraseSystem, /Only if the phrase is nothing but fillers/);
  assert.match(phraseSystem, /if nothing is new, reply with exactly \[nothing\]/);
  // What the real model got wrong (run by hand): the rules are there, in so many words.
  assert.match(phraseSystem, /<next_words>[^\n]*Never translate them/);
  assert.match(phraseSystem, /starts in lower case unless/);
  assert.match(phraseSystem, /word of address[^\n]*never added to a later phrase/);
  assert.match(phraseSystem, /Before you translate, read how <subtitle_so_far> ends/);
  assert.match(sysA, /keep the meaning exact/);
  assert.match(sysA, /Every number, time, name, place, negation, hedge/);
  assert.match(phraseSystem, /a pronoun picks the object up/);
  // The Turkish reference no longer teaches "işte" as nothing but a filler.
  const trRef = slangFor("tr-TR", "en-AU");
  assert.match(trRef, /"işte"[^\n]*"at work"/);
  assert.match(trRef, /"annemler"/);
  assert.match(trRef, /"kardeşim"[^\n]*sibling/);
  // Tags the request can carry are named in the instructions.
  for (const tag of ["people_in_call", "name_hints", "their_names_and_words", "phrasebook", "possible_mishearings", "speaker_profile", "people", "next_words", "subtitle_so_far"]) assert.ok(phraseSystem.includes(`<${tag}>`), tag);
  console.log("✓ the system prompts are the same bytes for every request; [nothing] rules agree");

  // The words said go into the request as they are, with everything of this request in the user message.
  await phrase({ phrase: 'he said "no" & left', before: "", shown: "", sourceLang: "en", targetLang: "tr", final: true, ahead: undefined }, ["x"]);
  assert.match(user(asked[0]), /<new_phrase final="true">he said "no" & left<\/new_phrase>$/);
  assert.doesNotMatch(user(asked[0]), /<said_so_far>|<subtitle_so_far>|<next_words>/);
  console.log("✓ empty parts of a request are left out, not sent as empty tags");

  // ---------------------------------------------------------------- a short last phrase, verb-last languages
  // Often the verb already written, but it can be the point of the sentence: it gets the one
  // second look every other phrase gets (it used to be dropped on the first "[nothing]").
  assert.equal(phraseHasMeaning("ödevim", "tr-TR"), false);
  assert.equal(phraseHasMeaning("ödevim", "tr-TR", true), true);
  assert.equal(phraseHasMeaning("宿題と", "ja-JP", true), true);
  assert.equal(phraseHasMeaning("숙제예요", "ko-KR", true), true);
  assert.equal(phraseHasMeaning("şey", "tr-TR", true), true);
  assert.equal(phraseHasMeaning("um", "en-AU", true), false, "a filler is still nothing");
  assert.equal(await phrase({ phrase: "ödevim", before: "bu akşam dışarıda olacağım yanımda da şey var", shown: "I'll be out tonight, and I've got", final: true }, ["[nothing]", "my assignment"]), "my assignment");
  assert.equal(asked.length, 2, "asked once more");
  assert.equal(await phrase({ phrase: "숙제예요", before: "오늘 밤에는 밖에 있을 거예요 같이 가는 건", shown: "I'll be out tonight, and what's coming with me is", final: true, sourceLang: "ko-KR" }, ["[nothing]", "my homework"]), "my homework");
  // A verb that really is on screen already: the second look says so, and that is accepted.
  assert.equal(await phrase({ phrase: "gittim", before: "kalan yolu yürüyerek", shown: "I walked the rest of the way", final: true }, ["[nothing]", "[nothing]"]), "");
  // Not the end of what they said: left alone, as before (the words come again with the next phrase).
  await phrase({ phrase: "aklıma", before: "birden", shown: "suddenly", final: false }, ["[nothing]"]);
  assert.equal(asked.length, 1);
  console.log("✓ a short last phrase answered with nothing gets a second look in verb-last languages too");

  // ---------------------------------------------------------------- never a rejected promise
  // Nothing at the call sites catches one, and an unhandled rejection stops the server for everyone.
  // (A request the code itself cannot build: the failure is before any of its own error handling.)
  const broken = null as unknown as never;
  assert.equal(await phraseTranslate({ phrase: "merhaba", before: "", shown: "", final: true, sourceLang: "tr-TR", targetLang: "en-AU", context: broken, signal: sig() }), null);
  assert.equal(await refine({ source: "merhaba", sourceLang: "tr-TR", targetLang: "en-AU", speaker: "A", context: broken, glossary: broken, signal: sig() }), null);
  assert.equal(await plainTranslate(broken, "tr-TR", "en-AU", "test"), null);
  console.log("✓ a failure inside the translator is an answer (nothing), never an error that stops the server");

  console.log("\nREFINE TESTS PASSED");
} finally {
  llm.close();
}
process.exit(0);
