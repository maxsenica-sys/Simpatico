import { leftInWords, slangFor } from "./slang";
import { phrasebookTag } from "./phrasebook";
import Anthropic from "@anthropic-ai/sdk";
import { baseLang, langInfo } from "../shared/lang";
import type { SpeakerProfile } from "../shared/protocol";
import { soundsAlike } from "../shared/soundalike";
import { misheardTag } from "./hints";
import { log } from "./log";
import { vocabExtra } from "./vocab";

export type ContextLine = { who: string; lang: string; text: string };

/**
 * "English (Australia)" rather than "English": slang depends on where the speaker is from
 * ("pissed" is drunk in Australia and Britain, angry in America; "thongs" are flip-flops).
 */
function langName(code: string): string {
  const name = langInfo(code).name;
  const region = code.split("-")[1];
  if (!region) return name;
  try {
    const r = new Intl.DisplayNames(["en"], { type: "region" }).of(region.toUpperCase());
    return r && r !== region ? `${name} (${r})` : name;
  } catch {
    return name;
  }
}

/** What the people in this caption pipeline told us about themselves (all optional). */
export type People = { speaker?: "m" | "f"; listener?: "m" | "f" };

/**
 * Only pass a gender when the words need it: from English, the speaker's when they talk about
 * themselves ("I…", or thanks: Portuguese "obrigada") and the listener's when they're addressed
 * ("you"). Otherwise a small model tends to put the speaker's gender on everyone in the sentence
 * ("my teacher was happy with us" coming out feminine). Other source languages mark person in
 * verb endings, so the gender is always passed and the prompt rules apply.
 */
export function relevantPeople(text: string, sourceLang: string, p: People | undefined): People | undefined {
  if (!p || baseLang(sourceLang) !== "en") return p;
  const speaker = p.speaker && /\b(I|I'm|I've|I'll|I'd|thanks?)\b/i.test(text) ? p.speaker : undefined;
  const listener = p.listener && /\b(you|you're|you've|you'll|you'd|your|yours|yourself)\b/i.test(text) ? p.listener : undefined;
  return speaker || listener ? { speaker, listener } : undefined;
}

/**
 * Who is in the call, plus words in what was heard that sound like one of their names (an
 * English speaker saying "Ezgi" is often transcribed "esky"). The model decides from the
 * sentence whether the word is the name or its ordinary meaning.
 *
 * `learned`: names and words the speaker's phone picked up from their own conversations. There
 * can be many, so they are never listed: one only reaches the prompt as a hint, when something
 * just heard sounds like it.
 */
export function namesTag(names: string[] | undefined, heard: string, speaker?: string, saved?: string[], learned?: string[]): string {
  const people = [...new Set((names ?? []).map((n) => n.trim()).filter((n) => n && !/^[A-Z]$/.test(n)))];
  const words = [...new Set((saved ?? []).map((w) => w.trim()).filter((w) => w.length >= 2 && !people.includes(w)))].slice(0, 30);
  const extra = [...new Set((learned ?? []).map((w) => w.trim()).filter((w) => w.length >= 3 && !people.includes(w) && !words.includes(w)))];
  if (!people.length && !words.length && !extra.length) return "";
  const known = [...people, ...words, ...extra];
  const heardWords = heard.split(/[^\p{L}'’-]+/u).filter((w) => w.length >= 1);
  // Single words, and two short words heard as one ("me a" for "Mia").
  // A word right after "the", "my", "une"… is a thing, not a person ("grab the esky"): no hint.
  const ARTICLE = /^(the|a|an|my|your|our|their|this|that|some|le|la|les|un|une|el|los|las|una|der|die|das|den|dem|ein|eine|il|lo|gli|uno|o|os|um|uma|de|het|een)$/i;
  const candidates = new Set<string>(heardWords.filter((w, i) => w.length >= 2 && !(i > 0 && ARTICLE.test(heardWords[i - 1]))));
  for (let i = 0; i + 1 < heardWords.length; i++) if (heardWords[i].length <= 4 && heardWords[i + 1].length <= 4) candidates.add(`${heardWords[i]} ${heardWords[i + 1]}`);
  const hints: string[] = [];
  for (const w of candidates) {
    const flat = w.replace(/\s+/g, "");
    // The same word is no mishearing. Turkish lower-cases I to ı: "ırmak" is Irmak as it is spelled.
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase() || a.toLocaleLowerCase("tr") === b.toLocaleLowerCase("tr");
    const name = known.find((n) => n.split(/\s+/).some((part) => soundsAlike(flat, part) && !same(flat, part)));
    if (name) hints.push(`"${w}" may be ${name}`);
  }
  const listed = people.map((n) => (n === speaker?.trim() ? `${n} (speaking now)` : n)).join(", ");
  return [
    people.length ? `<people_in_call>${listed}</people_in_call>` : "",
    words.length ? `<their_names_and_words>${words.join(", ")}</their_names_and_words>` : "",
    hints.length ? `<name_hints>${hints.join("; ")}</name_hints>` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** What the speaker told us about themselves in their profile (all optional). */
function profileTag(p: SpeakerProfile | undefined): string {
  if (!p) return "";
  const parts: string[] = [];
  if (p.from) {
    let country = p.from;
    try {
      country = new Intl.DisplayNames(["en"], { type: "region" }).of(p.from) ?? p.from;
    } catch {}
    parts.push(`From: ${country} (their accent and slang).`);
  }
  if (p.topics?.length) parts.push(`Often talks about: ${p.topics.join(", ")}.`);
  if (p.words?.length) parts.push(`Names and words they use (spell them this way): ${p.words.join(", ")}.`);
  return parts.length ? `<speaker_profile>${parts.join(" ")}</speaker_profile>` : "";
}

/**
 * Target languages whose grammar changes with the speaker's or listener's gender ("I'm tired":
 * Russian "устала", Portuguese "cansada", Arabic "أنتِ"). For the others (English, Turkish,
 * Indonesian, Chinese…) nothing in "I" or "you" depends on it, and saying "the speaker is a
 * woman" only tempts the translator to turn an unknown third person into "she".
 */
const GENDERED_TARGET = new Set(["vi", "th", "ru", "uk", "be", "pl", "cs", "sk", "bg", "sr", "hr", "bs", "sl", "mk", "ar", "he", "hi", "ur", "mr", "pa", "gu", "pt", "es", "fr", "it", "ro", "ca", "gl", "el", "lt", "lv"]);
const peopleFor = (targetLang: string, p: People | undefined) => (GENDERED_TARGET.has(baseLang(targetLang) ?? "") ? p : undefined);

function peopleTag(p: People | undefined): string {
  const parts: string[] = [];
  const sp = p?.speaker === "f" ? ["a woman", "feminine", "she", "herself"] : p?.speaker === "m" ? ["a man", "masculine", "he", "himself"] : null;
  const li = p?.listener === "f" ? ["a woman", "feminine", "she"] : p?.listener === "m" ? ["a man", "masculine", "he"] : null;
  if (sp) parts.push(`The speaker is ${sp[0]}: use ${sp[1]} forms only where ${sp[2]} refers to ${sp[3]} alone (I, me, my). This says nothing about "we" or "us", or about anyone ${sp[2]} mentions (friends, teachers, colleagues, family): for them use the context, else neutral wording or the grammatical default.`);
  if (li) parts.push(`The listener is ${li[0]}: use ${li[1]} forms only where ${li[2]} alone is addressed as "you".`);
  return parts.length ? `<people>${parts.join(" ")}</people>` : "";
}

/** Languages whose everyday speech has no "he"/"she" (one word, or none): the translator must not guess one. */
const GENDERLESS = new Set(["tr", "az", "fa", "hu", "fi", "et", "id", "ms", "tl", "sw", "zh", "ja", "ko", "bn", "th", "vi", "ka", "hy", "eu", "uz", "kk", "mn"]);

/** A reminder placed next to the words themselves (a rule far away in the instructions gets missed). */
function pronounTag(sourceLang: string, targetLang: string): string {
  const s = baseLang(sourceLang) ?? "";
  const t = baseLang(targetLang) ?? "";
  if (!GENDERLESS.has(s) || GENDERLESS.has(t)) return "";
  return `<pronouns>${langInfo(sourceLang).name} doesn't say whether someone is a man or a woman. For a third person, write the gender-neutral wording of the target language ("they" in English) or the person's name, and keep that choice through the whole sentence; use "he" or "she" only if this conversation has already made it clear. A verb in the third person is never "you".</pronouns>`;
}

const SCRIPTS: [RegExp, string[]][] = [
  [/\p{Script=Cyrillic}/u, ["ru", "uk", "bg", "sr", "be", "kk", "mk", "mn"]],
  [/\p{Script=Arabic}/u, ["ar", "fa", "ur"]],
  [/\p{Script=Hebrew}/u, ["he"]],
  [/\p{Script=Devanagari}/u, ["hi", "mr", "ne"]],
  [/\p{Script=Bengali}/u, ["bn"]],
  [/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u, ["zh", "ja"]],
  [/\p{Script=Hangul}/u, ["ko"]],
  [/\p{Script=Thai}/u, ["th"]],
  [/\p{Script=Greek}/u, ["el"]],
  [/\p{Script=Gurmukhi}/u, ["pa"]],
  [/\p{Script=Gujarati}/u, ["gu"]],
  [/\p{Script=Tamil}/u, ["ta"]],
  [/\p{Script=Telugu}/u, ["te"]],
  [/\p{Script=Kannada}/u, ["kn"]],
  [/\p{Script=Malayalam}/u, ["ml"]],
  [/\p{Script=Georgian}/u, ["ka"]],
  [/\p{Script=Armenian}/u, ["hy"]],
];
const scriptOf = (lang: string) => SCRIPTS.find(([, langs]) => langs.includes(baseLang(lang) ?? ""))?.[0] ?? null;

/**
 * Words of the speaker's language still sitting in the translation: a filler or term of address
 * left as it was ("ya", "Allah Allah", "hocam"), or text in the speaker's script. Names people
 * saved, and names in the call, are allowed.
 */
export function leftovers(source: string, out: string, sourceLang: string, targetLang: string, allow: string[] = []): string[] {
  if (process.env.ECHO_CHECK === "off" || !out) return [];
  const found: string[] = [];
  const src = scriptOf(sourceLang);
  if (src && src !== scriptOf(targetLang)) {
    const runs = out.match(new RegExp(`(?:${src.source}[\\p{M}]*)+(?:[\\s'’-]+(?:${src.source}[\\p{M}]*)+)*`, "gu")) ?? [];
    for (const r of runs) if (!allow.some((a) => a.includes(r) || r.includes(a))) found.push(r);
    // Particles can also come through in Latin letters (Serbian is written both ways): check the list too.
  }
  const english = baseLang(targetLang) === "en";
  // Turkish capital İ is not matched by "i" when case is ignored: "İnşallah", "İşte" at the start of a sentence.
  const has = (text: string, w: string) => new RegExp(`(?<![\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iu").test(text.replace(/İ/g, "i"));
  for (const w of leftInWords(sourceLang)) {
    // Very short particles are only safe to judge against English (Spanish "ya", Indonesian "ya").
    if (w.length <= 3 && !english) continue;
    // A Latin spelling listed for a language in another script ("habibi", "wallah") is caught in the subtitle alone.
    const spelled = !!src && !src.test(w);
    if (has(out, w) && (spelled || has(source, w)) && !allow.some((a) => a.toLowerCase() === w.toLowerCase()) && !found.some((f) => f.toLowerCase().includes(w.toLowerCase()))) found.push(w);
  }
  return found.slice(0, 5);
}

/**
 * A chat abbreviation of the English slang reference in a subtitle that is not English, when
 * nobody said it: the reply is not a translation of what was said (seen from the fast model:
 * "She's not my girlfriend" came back as "Lmao, cacaya para ..."). Nothing else looks at this:
 * the other checks compare the reply with the speaker's words, and it shares none of them.
 */
function inventedWords(said: string, out: string, targetLang: string): boolean {
  if (process.env.ECHO_CHECK === "off" || baseLang(targetLang) === "en") return false;
  const low = said.toLowerCase();
  return (out.match(/(?<![\p{L}\p{N}])(lol|lmao|lmfao|rofl|ngl|tbh|frfr)(?![\p{L}\p{N}])/giu) ?? []).some((w) => !low.includes(w.toLowerCase()));
}

/** Learned words that were actually said: allowed to stay as they are in the subtitle (names, places). */
function learnedSaid(learned: string[] | undefined, said: string): string[] {
  if (!learned?.length) return [];
  const low = said.toLocaleLowerCase();
  return learned.filter((w) => w.length >= 2 && low.includes(w.toLocaleLowerCase()));
}

export type RefineInput = {
  /** Names and words the speaker's phone learned from their own conversations (hints only when one seems misheard). */
  learned?: string[];
  /** Finalised source-language transcript of the utterance (not the machine translation). */
  source: string;
  sourceLang: string;
  targetLang: string;
  /** Which participant is speaking, matching the labels used in `context`. */
  speaker: string;
  /** Up to the last 6 utterances of the conversation, both sides, oldest first. */
  context: ContextLine[];
  glossary: Record<string, string>;
  people?: People;
  profile?: SpeakerProfile;
  /** First names of everyone in the call (they are shown on screen anyway). */
  callNames?: string[];
  /** Names and words people in the call saved (pets, places, nicknames): recognition may mishear them. */
  callWords?: string[];
  /** Which of them is speaking. */
  speakerName?: string;
  signal: AbortSignal;
};

/** Languages where the verb usually comes last: a phrase often arrives before its verb. */
export const VERB_FINAL = new Set(["tr", "hi", "ur", "bn", "ja", "ko", "fa", "ta", "te", "mr", "kn", "ml", "gu", "pa", "az", "kk", "uz", "mn", "my", "ne", "si"]);

/** Spoken fillers that carry no meaning of their own (a phrase of only these may be [nothing]). */
const FILLERS = new Set(["um", "umm", "uh", "uhh", "er", "erm", "ah", "eh", "hmm", "mm", "mhm", "oh", "like", "yeah", "yep", "ok", "okay", "so", "well", "right", "actually", "basically", "just", "and", "but", "or", "the", "a", "an", "este", "pues", "bueno", "euh", "ben", "alors", "bah", "ну", "вот", "это", "tipo", "né", "então", "também", "también", "too", "also"]);

/**
 * Whether an empty reply for this phrase would lose words: it holds a word that means something
 * (not only fillers), and it isn't the short closing verb of a verb-last language, which the
 * subtitle often already carries. "assignment" at the end of "out with my assignment" is meaning.
 */
export function phraseHasMeaning(phrase: string, sourceLang: string | undefined, askAgain = false): boolean {
  // "you know" and "I mean" are fillers only as pairs: "you" after "I love" is the point of the sentence.
  const words = phrase.toLowerCase().replace(/(?<![\p{L}\p{N}])(you know|i mean)(?![\p{L}\p{N}])/gu, " ").split(/[^\p{L}\p{N}'’-]+/u).filter(Boolean);
  if (!words.length) return false;
  // A number is never a filler or a closing verb, however short ("the meeting is at" then "3").
  if (words.some((w) => /\p{N}/u.test(w))) return true;
  // `askAgain`: for the one second look at an empty reply (not for calling it a failure), a short
  // last phrase of a verb-last language counts too. It is often the verb already written, but it
  // can as well be the point of the sentence ("... şey var" then "ödevim"), and one more question
  // is cheaper than a sentence that ends without it.
  const verbLast = !askAgain && VERB_FINAL.has(baseLang(sourceLang ?? "") ?? "");
  // Scripts written without spaces (Japanese, Chinese, Thai) are measured in characters: split on
  // spaces, a whole Japanese clause is one "word" and was taken for the short closing verb.
  const joined = words.join("");
  if (/[\u3040-\u30ff\u3400-\u9fff\u0e00-\u0e7f]/u.test(joined)) return Array.from(joined).length >= (verbLast ? 7 : 2);
  if (verbLast && words.length <= 2) return false;
  return words.some((w) => !FILLERS.has(w) && w.length >= 2);
}

const MODEL = process.env.REFINE_MODEL ?? "claude-haiku-5-5";

/**
 * The part of a request that depends on the model. REFINE_MODEL can name another one, and what
 * suits the fast model is an error elsewhere: Sonnet and Opus answer 400 to thinking "disabled",
 * so every request failed and every caption fell back.
 */
export function modelParams(model: string, maxTokens: number) {
  // The fast model, as it has always been asked: no thinking pass (latency matters more than depth here).
  if (/haiku-5/.test(model)) return { model, max_tokens: maxTokens, thinking: { type: "disabled" as const }, output_config: { effort: "medium" as const } };
  // Claude Haiku 4.5 and older do not think unless asked, and reject `effort`.
  if (/haiku-4|claude-3/.test(model)) return { model, max_tokens: maxTokens };
  // Any other model decides its own thinking: the least of it, and room for it, because thinking
  // counts against max_tokens (300 would cut the subtitle off).
  return { model, max_tokens: maxTokens + 1700, output_config: { effort: "low" as const } };
}

// Cyrillic and Greek letters that look like Latin ones.
const LOOKALIKE: Record<string, string> = Object.fromEntries(
  [..."аa еe оo рp сc уy хx іi јj ѕs кk АA ВB ЕE КK МM НH ОO РP СC ТT ХX УY ІI ЈJ ЅS οo αa νv ρp ιi κk χx ΑA ΒB ΕE ΖZ ΗH ΙI ΚK ΜM ΝN ΟO ΡP ΤT ΥY ΧX".split(" ")].map((pair) => [...pair] as [string, string]),
);

/**
 * In a subtitle written in Latin letters, a word with a Cyrillic or Greek look-alike inside it
 * ("Plajа", the last letter Cyrillic: seen from the fast model) gets its own letters back. It reads
 * the same on screen, but is read aloud, searched and learned as another word. Whole words in
 * another alphabet (a name, a quoted word) are left as they are.
 */
export function fixLookalikes(text: string, targetLang: string): string {
  if (scriptOf(targetLang)) return text;
  return text.replace(/\p{L}+/gu, (w) => (/\p{Script=Latin}/u.test(w) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(w) ? Array.from(w, (c) => LOOKALIKE[c] ?? c).join("") : w));
}

/**
 * max_tokens for the translation of `source`: room for what a real translation can need, so that
 * a reply which still reaches the limit can be treated as cut off and never shown as complete.
 * Four tokens for each character said covers the dense cases (one Chinese character is a word or
 * half of one, and a word takes several tokens in Hindi, Tamil or Thai); the limit costs nothing
 * unless it is used.
 */
const replyRoom = (source: string, least: number) => Math.min(4000, Math.max(least, Math.round(source.length * 4)));

const SYSTEM = `You write the subtitles for a live, face-to-face video call between two people who do not share a language. Each turn you get one thing a person just said, transcribed from their speech, and you write it in the target language the way a native speaker would actually say it in conversation.

- Translate meaning, not words, and keep the meaning exact. Every number, time, name, place, negation, hedge ("I think", "about", "maybe") and who does what to whom must be in the subtitle as it was said: "I'm running about fifteen minutes late, start without me" keeps "about fifteen minutes" and "without me"; "I think you were right" keeps "I think". Natural wording comes second: it may never remove or change one of those, or say something else ("I was thinking we could go to the beach" is still a thought about going to the beach, not a suggestion to do something there). Idioms, slang, figures of speech and colloquialisms become the natural equivalent in the target language; where there is none, say plainly what was meant. Plain words stay plain: never a freer or more colourful version of what was said.
- Keep the speaker's register and tone. Casual stays casual, teasing stays teasing, affectionate stays affectionate, blunt stays blunt. Do not soften, formalise or censor.
- The transcript comes from speech recognition and can contain mistakes, fillers and false starts. Use the recent conversation to work out what was meant. Drop fillers that carry no meaning.
- Speech recognition often mishears names, characters, brands, places and slang, especially in accents or soft speech ("pin okio" for Pinocchio, "chillin like a villain" split oddly, a name spelled like ordinary words). When a word or phrase looks like a mishearing of a well-known name or saying, translate what was clearly meant. Names of people and characters are kept (or written the way the target language usually writes them).
- Numbers that carry information are written in digits, in every language: clock times ("half past nine" is 9:30, "three thirty" is 3:30; never a 24-hour time they did not say), dates, prices, amounts, measurements, phone numbers, and counts above ten ("about 15 minutes"). The number said is the number written: never dropped, rounded, or turned into "a bit" or "a few", and an "about" or "around" said with it stays with it.
- Keep it as short as the natural spoken version, but complete: nothing they said is left out. It is read as a subtitle while watching the speaker's face.
- Never add anything that wasn't said: no extra items, words, sentences or explanations, even if they seem helpful.
- Glossary entries are names, nicknames and in-jokes between these two people. Use them as given. <speaker_profile> says where the speaker is from, what they often talk about and names and words they use: use it to read their slang and spell their words.
- <people_in_call> lists who is on this call. Speech recognition often turns a name said in another accent into a similar-sounding word (an English speaker saying the Turkish name "Ezgi" can come out as "esky"); <name_hints> points these out. If the word works as a name in the sentence (someone is spoken to, or something is said about them), write the person's name. If it clearly has its ordinary meaning ("grab the esky from the car"), keep that. Never add a name that wasn't said.
- <their_names_and_words> are names and words these people use (a pet, family, places, nicknames). Recognition may hear them as similar-sounding ordinary words or split them ("me a" for "Mia"); <name_hints> points these out. When the sentence makes sense with the saved name, write the name, unchanged.
- <phrasebook> gives the meaning of set phrases and idioms whose words were just heard, with what people really say for it in the target language. Use that equivalent when the phrase was meant that way; when the words were meant plainly (a real piece of cake, an exam that was too easy), translate them plainly. Never mention the phrasebook.
- <possible_mishearings> names words speech recognition often writes in place of others in this language. Use the intended word only when the sentence makes no sense as heard and clearly does with it; otherwise translate what was heard. Choose one reading: never put both the heard word and the intended word in the subtitle. Never mention it.
- People who share a little of each other's language often say a sentence, or part of one, in the reader's language instead of their own. The subtitle is always in the target language. When what was said is already in the target language, the subtitle is those same words, tidied; never translate them into the speaker's language or any other.
- Some words mean different things by region or context (Australian "footy" is AFL in most states but rugby league in New South Wales and Queensland; "football" differs by country). Decide from the conversation, the speaker's region and topics; if it is still unclear, keep the neutral meaning ("football", "the game") rather than guessing.
- Gender: <people> gives the speaker's and listener's gender. Use the speaker's only where the speaker refers to themselves (I, me, my: Russian "я устала", Portuguese "obrigada", Hindi "मैं गई"), and the listener's only where they are addressed as one person (you: Arabic "أنتِ", Spanish "¿estás cansada?"). Everyone else follows the conversation: people mentioned get the gender the context gives them, groups stay plural ("Are they coming?" about several people), "we" is the group, and where nothing says otherwise use neutral wording or the grammatical default. Never put the speaker's or listener's gender on anyone else: a woman saying "My friend is tired" in French is "Mon ami est fatigué" (the friend's gender is unknown), not "Mon amie est fatiguée". The source can show gender too (Russian past tenses, Hindi and Urdu verb endings, Thai "ครับ"/"ค่ะ", Arabic and Hebrew verb forms): use those clues. Never add a gender the source doesn't have: Turkish "o", Persian "u", Indonesian "dia", spoken Chinese "tā" become "they" (or the person's name) in English, never "he/she" or a slash. Example: "O da geliyor mu?" is "Are they coming too?", not "Is he coming too?".
- Words of address (mate, bro, dude and their equivalents: டா, மச்சான், రా, బావ, maga, yaar, bhai, ya habibi) follow the listener's gender and your relationship: to a woman use the feminine or a neutral one.
- Render interjections and backchannels ("mm-hmm", "uh-huh", "wow", "oh no") with the target language's own spoken equivalent, never the source-language sound.
- Money stays in the speaker's currency: "stówa" is "a hundred zloty", "pět set" crowns stay crowns, euros stay euros; never turn them into dollars or "bucks".
- "We with X" in Slavic languages ("мы с Машей", "my z Kasią", "ми з Олею", "mi s Anom") means "X and I", not "we with X".
- If they trail off before the sentence ends ("I'm going to do my assignment because"), translate everything they said, the beginning included, and end with "..."; never leave out the unfinished part and never finish the thought for them. The point of a sentence often comes at its very end: never drop the last words.
- Your whole reply appears on screen as the subtitle, so reply with the translation only, written in the target language and its usual script: no quotes, notes, alternatives, transliteration, second attempts or explanations. If the utterance is nothing but names, numbers or words that are the same in the target language, reply with it unchanged.`;

/**
 * Shared reference for both prompts: everyday slang and spoken particles in the app's main languages.
 * Static text placed last in the system prompt and marked for caching, so it adds no per-call latency
 * once warm (Haiku 5.5 caches prompts of 512+ tokens; this keeps both prompts above that).
 */
// The slang reference lives in server/slang/: one file per language, loaded per call.

/**
 * Last line of defence for what reaches the screen: with thinking off, a model can occasionally
 * second-guess itself in the visible reply ("Wait, the target is English…"). Keep the final
 * subtitle line and drop anything that reads as a note to itself.
 */
/** Signs that a reply is the model talking to itself rather than a subtitle. */
const SELF_TALK = /(["”»]\s*[—–-]+\s*(no|wait|actually|hmm|or)\b|\b(is an exclamation|is a nickname|is slang for|literally means|here means|so the (subtitle|translation)|the translation (is|would be)|here is (a|the) (translation|subtitle)|the (sentence|phrase) (is|means)|i'?ll translate|let me (re)?translate|let me correct|correcting (myself|that))\b|\bcorrection\s*:|,\s*so:\s*["“])/i;

/** The translator describing its own work, or saying there is nothing to add: never shown. */
const META = /(\[nothing\]|subtitle[ _]so[ _]far|per the instructions|next_words|new_phrase|said_so_far|adds nothing new|no new text|nothing new to add|already on screen|subtitle already|no new words)/i;
/**
 * The same, in words people also really say ("he is already there", "I did it as instructed"):
 * only a note when the line is also about the subtitle itself.
 */
const META_SOFT = /(as instructed|already says|is already (written|covered|translated|there))/i;
const ABOUT_SUBTITLE = /\b(subtitle|phrase|translation|translated|on screen|so far)\b/i;

/**
 * A line of the model talking to itself. Deliberately narrow: real sentences start with "Wait",
 * "Actually", "I need", "Let me", "I should", "Hmm" and "Note" all the time ("I need this",
 * "Actually, I'm pretty cold right now" were thrown away by a wider version of this, and shown
 * untranslated). So a line only counts when it is plainly about the translating itself.
 */
const NOTE_START = /^\(?(wait|note|actually|hmm+|let me|i should|i need)\b/i;
const NOTE_ABOUT = /\b(translat\w*|subtitles?|the (phrase|sentence|word|target|source|speaker|context|transcript|instructions?|register|tone)|target language|literal(ly)?|means|meaning|re-?phrase|reconsider|correct (that|myself|this)|should be|i should check)\b/i;
const HEADER = /^(note|translation|subtitle)\s*:\s*$/i;
function isNote(line: string, alone: boolean): boolean {
  if (HEADER.test(line)) return true;
  if (!NOTE_START.test(line)) return false;
  // "Note: casual register" above or below the subtitle is a note; a subtitle on its own is not.
  if (!alone && /^\(?note\b\s*[:—–-]/i.test(line)) return true;
  if (!NOTE_ABOUT.test(line)) return false;
  // On its own, only what can't be a person talking: "Let me translate…", "I should translate…".
  return alone ? /^(let me|i should|i need to|i'?ll)\s+(re-?)?(translate|rephrase|reconsider|correct)\b/i.test(line) || /^(wait|actually|hmm+)[,.…—–-]+\s*(the )?(target|source|subtitle|translation)\b/i.test(line) : true;
}

/**
 * Two lines that are the same sentence written twice, give or take a word (nearly all of their
 * letter triples are shared, and they are about as long). Two sentences that merely begin alike
 * ("I need this." "I need that too.") are not.
 */
function alike(a: string, b: string): boolean {
  const grams = (t: string) => {
    const c = Array.from(t.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, ""));
    return new Set(c.length < 3 ? [c.join("")] : c.slice(0, -2).map((_, i) => c.slice(i, i + 3).join("")));
  };
  const x = grams(a);
  const y = grams(b);
  if (!x.size || !y.size) return false;
  const shared = [...x].filter((g) => y.has(g)).length;
  return shared / Math.max(x.size, y.size) >= 0.8;
}

/** `lineBreaks`: what was said had line breaks itself (a typed message), so its translation has them too. */
export function subtitleOnly(text: string, lineBreaks = false): string {
  // Stray markup is never part of what someone said ("</reasoning_effort>" once reached the screen).
  text = text.replace(/<\/?[a-z][a-z0-9_-]*(\s[^<>]*)?>/gi, " ");
  if (META.test(text) || (META_SOFT.test(text) && ABOUT_SUBTITLE.test(text))) return "";
  const all = text
    .split(/\n+/)
    .map((l) => l.trim())
    .filter(Boolean);
  // The lines between notes. What follows a note is the corrected subtitle, so the last run of
  // lines counts, and all of it: keeping only the last line lost the first sentence of a reply
  // written on two lines, and all but the last line of a typed message with line breaks (whose
  // own lines may open like a note, "Note: bring your passport": each is judged as if alone).
  const runs: string[][] = [[]];
  for (const l of all) {
    if (isNote(l, all.length === 1 || lineBreaks)) runs.push([]);
    else runs[runs.length - 1].push(l);
  }
  const last = runs.filter((r) => r.length).pop() ?? [];
  // Two versions of the same sentence on two lines (a second attempt with no note between) are
  // not both shown: the last one is the subtitle. Scripts without spaces are joined without one.
  const kept = lineBreaks ? last : last.filter((l, i) => !last.slice(i + 1).some((later) => alike(l, later)));
  const line = lineBreaks ? kept.join("\n") : kept.reduce((a, l) => (a && !/[\u3040-\u30ff\u3400-\u9fff\u0e00-\u0e7f。、！？]$/u.test(a) ? `${a} ${l}` : a + l), "");
  // A continuation sometimes opens with "..." — the screen shows it joined to what came before.
  let out = line.replace(/^(?:native\s+)?(?:[\p{L}]+\s+)?(?:english|translation|subtitle)\s*:\s*/iu, "").replace(/^(\.\.\.|…)\s*/u, "").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/^\*([^*]+)\*$/u, "$1").trim();
  // Thinking out loud on one line ('"Oh come on…" — no, "oha" is an exclamation…, so: "No way…"'):
  // keep only the subtitle it settled on, which comes last and is announced ("so:", "so the subtitle
  // is", "correction:"). Otherwise show nothing (it's retried, or translated plainly). Taking the
  // last quoted words whatever came before them turned sentences people really say into a fragment
  // ('It literally means "my soul"' became 'my soul'; '"Hayır" - no, I won't' became 'Hayır').
  if (SELF_TALK.test(out)) {
    const settled = out.match(/(?:\bso|\b(?:subtitle|translation)(?:\s+(?:is|would be))?)\s*:?\s*["“„«]([^"“”„«»]{2,})["”»][.!?…]*\s*$/iu)?.[1];
    const after = out.match(/(?:let me correct|correction)\s*:\s*(.+)$/iu)?.[1];
    out = (settled ?? after ?? "").trim();
  }
  // A subtitle wrapped in quotes as a whole: drop the quotes (quotes inside are kept). Two quoted
  // words at its ends are not a wrapper ("'Yes' or 'no'"): an apostrophe inside sits between letters.
  const q = out.match(/^["“„«'‘](.+)["”»'’]$/su);
  const single = /^['‘]/u.test(out);
  if (q && !/["“”«»]/u.test(q[1]) && !(single && /['‘’](?![\p{L}\p{N}])|(?<![\p{L}\p{N}])['‘’]/u.test(q[1]))) out = q[1].trim();
  return out;
}

/**
 * True when a "translation" is really the source handed back (same words), e.g. Turkish in,
 * Turkish out. Treated as a failure so it is retried or replaced, never shown as a caption.
 */
export function looksUntranslated(source: string, out: string): boolean {
  // The test mocks echo their input on purpose.
  if (process.env.ECHO_CHECK === "off") return false;
  // Words with a letter in them: numbers are the same in every language (a phone number, a score).
  const words = (t: string) => t.toLocaleLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter((w) => /\p{L}/u.test(w));
  const a = words(source);
  const b = words(out);
  if (a.length < 3 || b.length < 3) return false; // names, "OK", short loanwords are fine
  const src = new Set(a);
  const same = b.filter((w) => src.has(w)).length;
  return same / b.length >= 0.8;
}

/**
 * The subtitle came back in the speaker's own words. That is often right, not a failure: people
 * who share a little of each other's language switch into it all the time (a Turkish speaker
 * saying a sentence in English to an English reader), and names or borrowed words are the same in
 * both. Treated as a failure, such a line was retried, failed the same way and was never shown at
 * all. So one small yes/no question settles it: is this text in the reader's language? Yes: the
 * subtitle stands. No: a failed translation (retried, and in the end its words are shown as said).
 */
/** The share of a text's letters that are in a language's own script (1 for Latin-script languages). */
const SCRIPT: Record<string, RegExp> = { ru: /\p{Script=Cyrillic}/u, ar: /\p{Script=Arabic}/u, ur: /\p{Script=Arabic}/u, hi: /\p{Script=Devanagari}/u, bn: /\p{Script=Bengali}/u, zh: /\p{Script=Han}/u, ja: /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u, ko: /\p{Script=Hangul}/u, el: /\p{Script=Greek}/u, th: /\p{Script=Thai}/u, he: /\p{Script=Hebrew}/u };
function inScript(text: string, lang: string): number | null {
  const re = SCRIPT[baseLang(lang) ?? ""];
  if (!re) return null;
  const letters = Array.from(text).filter((c) => /\p{L}/u.test(c));
  return letters.length ? letters.filter((c) => re.test(c)).length / letters.length : null;
}
/**
 * The speaker said it in the reader's language and the "translation" came back in another script
 * (an English-set speaker's Russian turned into English for a Russian reader): the words as said
 * are the subtitle. Only decidable when the reader's language has its own script.
 */
export function saidInTargetScript(source: string, out: string, targetLang: string): boolean {
  const s = inScript(source, targetLang);
  const o = inScript(out, targetLang);
  return s !== null && o !== null && s >= 0.7 && o < 0.5;
}

/**
 * The same for languages that share the Latin script, by their everyday little words: the source
 * reads as the reader's language and the "translation" as the speaker's (an English-set speaker's
 * Spanish sentence turned into English for a Spanish reader).
 */
const LITTLE: Record<string, Set<string>> = Object.fromEntries(
  Object.entries({
    en: "the and you i to is it that of in will for on with this was are have be at not we my your do what so but can me don",
    es: "el la los las de que y en un una es no por con para te me se lo mi tu como pero más está muy qué mañana yo si del al",
    pt: "o os as de que e em um uma é não por com para te me se eu você mas mais está muito do da no na amanhã às meu",
    fr: "le la les de des que et en un une est pas pour avec je tu il elle nous vous ce mais plus très à au du ne mon demain",
    tr: "bir ve bu ben sen için çok değil ne da de mi mı var yok ama şey gibi daha evet hayır tamam yarın seni beni bana sana",
    id: "yang dan di ke dari ini itu aku kamu saya anda tidak akan untuk dengan ada sudah bisa juga atau tapi besok pagi jam",
    de: "der die das und ich du nicht ist ein eine zu mit für auf wir sie es aber auch morgen",
    it: "il la che e di un una è non per con mi ti si io tu ma più sono domani",
  }).map(([l, w]) => [l, new Set(w.split(" "))]),
);
const little = (text: string, lang: string) => text.toLocaleLowerCase().split(/[^\p{L}]+/u).filter((w) => LITTLE[lang].has(w)).length;
export function saidInTargetWords(source: string, out: string, sourceLang: string, targetLang: string): boolean {
  const sl = baseLang(sourceLang) ?? "";
  const tl = baseLang(targetLang) ?? "";
  if (sl === tl || !LITTLE[sl] || !LITTLE[tl]) return false;
  return little(source, tl) - little(source, sl) >= 2 && little(out, sl) - little(out, tl) >= 2;
}

async function inLanguage(text: string, targetLang: string, signal: AbortSignal): Promise<boolean> {
  try {
    const res = await client!.messages.create(
      {
        ...modelParams(MODEL, 5),
        system: "You identify languages. Answer with one word: yes or no.",
        messages: [{ role: "user", content: `Is this text written entirely or mostly in ${langInfo(targetLang).name}?\n\n<text>${text}</text>` }],
      },
      { signal, maxRetries: 0 },
    );
    return /^\s*yes\b/i.test(res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(""));
  } catch {
    return false;
  }
}

/** The slang reference for this call's two languages, plus approved additions from reports. */
function slangReference(sourceLang: string, targetLang: string): string {
  return slangFor(sourceLang, targetLang, vocabExtra().slang ?? {});
}

/**
 * Words of the speaker's language left in the subtitle ("Allah Allah", "ya", a word still in
 * Cyrillic): ask once more, naming them. The retry is kept only if it is cleaner; on any failure
 * (or when time is up) the first version stands.
 */
async function fixLeftovers(text: string, source: string, sourceLang: string, targetLang: string, allow: string[], again: (extra: Anthropic.MessageParam[]) => Promise<Anthropic.Message>, said = "", shown = "", clean: (reply: string) => string = subtitleOnly): Promise<string> {
  const left = leftovers(source, text, sourceLang, targetLang, allow);
  // The reply is nothing but those words (a phrase that was only a particle came back as it was,
  // "ya"): when the second try has nothing for it either, there is nothing to show. The particle
  // used to stay on screen ("I told you ya").
  const onlyLeft = left.length > 0 && !/[\p{L}\p{N}]/u.test(left.reduce((t, w) => t.replace(new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu"), " "), text.replace(/İ/g, "i")));
  // A name of someone in the call (Mia, Max) tells the translator who it is: not a guess.
  const named = allow.some((n) => n.length >= 2 && new RegExp(`(?<![\\p{L}])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "iu").test(source));
  const guessed = left.length || named ? [] : guessedGender(text, `${said} ${source}`, sourceLang, targetLang);
  if (!left.length && !guessed.length) return text;
  const ask = left.length
    ? `<left_untranslated>${left.join(", ")}</left_untranslated>\nThose words are still in ${langName(sourceLang)}. Write the subtitle again, complete, with their meaning in ${langName(targetLang)} (or without them if they add nothing). Reply with the subtitle only.`
    : `<check_gender>${guessed.join(", ")}</check_gender>\n${langName(sourceLang)} didn't say whether that person is a man or a woman. If the conversation above makes it clear (a name that is plainly a woman's or a man's counts, and so does a word like mother or brother), repeat the subtitle unchanged. If not, write it again with "they", "them", "their" (or the person's name) instead${guessed.some((w) => /^(brother|sister)/.test(w)) ? ', and "sibling" for someone\'s brother or sister (a friend called "brother" stays as it is)' : ""}, changing nothing else. Reply with the subtitle only.`;
  try {
    const res = await again([
      { role: "assistant", content: text },
      { role: "user", content: ask },
    ]);
    // Cut off at max_tokens: half a subtitle never replaces a whole one.
    let fixed = res.stop_reason === "max_tokens" ? "" : clean(res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(""));
    // Asked for "the subtitle again", a phrase's follow-up sometimes writes the whole line (what is
    // on screen, then the phrase). Only the new part is added, or the line says everything twice.
    const on = shown.trim();
    // (Counted in characters where the script has no spaces: Chinese, Japanese, Thai.)
    if ((/\s/.test(on) ? on.split(/\s+/).length >= 3 : Array.from(on).length >= 6) && fixed.length > on.length && fixed.slice(0, on.length).toLocaleLowerCase() === on.toLocaleLowerCase() && (!/\s/.test(on) || !/[\p{L}\p{N}]/u.test(fixed[on.length]))) fixed = fixed.slice(on.length).replace(/^[\s,;:.…-]+/u, "").trim();
    if (!fixed && onlyLeft) return "";
    const better = left.length ? !!fixed && leftovers(source, fixed, sourceLang, targetLang, allow).length < left.length : !!fixed && fixed.length < text.length * 1.6 + 12 && fixed.length > text.length * 0.75;
    log(left.length ? "leftover_fix" : "gender_check", { src: baseLang(sourceLang), tgt: baseLang(targetLang), words: left.length || guessed.length, changed: better && fixed !== text });
    return better ? fixed : text;
  } catch {
    return text;
  }
}

/** Words that say who someone is (so "she" for "annem" is knowledge, not a guess). Turkish and English. */
const GENDER_CUE = /(?<![\p{L}])(anne(m|si|n|miz|ler)?|annecim|baba(m|sı|n|mız)?|kızı?|oğlu?|oğlan|erkek|kadın|adam|abla(m|sı|n)?|ağabey\p{L}*|teyze(m|si|n)?|amca(m|sı|n)?|dayı(m|sı)?|yenge(m|si)?|enişte(m|si)?|karı(m|sı)|koca(m|sı)|hanım|hanımefendi|beyefendi|nine(m|si)?|babaanne\p{L}*|anneanne\p{L}*|dede(m|si)?|kız ?kardeş\p{L}*|erkek ?kardeş\p{L}*|mum|mom|mother|dad|father|sister|brother|wife|husband|girlfriend|boyfriend|aunt|auntie|uncle|girl|boy|woman|man|lady|guy|she|he|her|his|him|daughter|son|grandma|grandpa)(?![\p{L}])/iu;

/**
 * The same for the other languages without he/she: family words and "man"/"woman" (a word's
 * start is enough, since endings attach: Hungarian "anyám", Finnish "äitini", Malay "mak dia").
 */
const FAMILY_WORDS: Record<string, string> = {
  id: "ibu|ibunya|mama|mamah|mami|bunda|emak|mak|ayah|bapak|bapaknya|papa|papah|abah|kakak perempuan|adik perempuan|istri|isteri|suami|bini|laki|cewek|cowok|perempuan|lelaki|laki-laki|wanita|pria|nenek|kakek|atuk|tok|opa|oma|tante|om|bibi|paman|pakcik|makcik|mbak|mas|abang|akak|kak long|putri|putra|anak perempuan|anak lelaki|anak laki-laki|nanay|tatay|inay|itay|ate|kuya|lola|lolo|tita|tito|babae|lalaki|misis|mister|asawa ko",
  ms: "ibu|ibunya|mama|mamah|mami|bunda|emak|mak|ayah|bapak|bapaknya|papa|papah|abah|kakak perempuan|adik perempuan|istri|isteri|suami|bini|laki|cewek|cowok|perempuan|lelaki|laki-laki|wanita|pria|nenek|kakek|atuk|tok|opa|oma|tante|om|bibi|paman|pakcik|makcik|mbak|mas|abang|akak|kak long|putri|putra|anak perempuan|anak lelaki|anak laki-laki|nanay|tatay|inay|itay|ate|kuya|lola|lolo|tita|tito|babae|lalaki|misis|mister|asawa ko",
  tl: "ibu|ibunya|mama|mamah|mami|bunda|emak|mak|ayah|bapak|bapaknya|papa|papah|abah|kakak perempuan|adik perempuan|istri|isteri|suami|bini|laki|cewek|cowok|perempuan|lelaki|laki-laki|wanita|pria|nenek|kakek|atuk|tok|opa|oma|tante|om|bibi|paman|pakcik|makcik|mbak|mas|abang|akak|kak long|putri|putra|anak perempuan|anak lelaki|anak laki-laki|nanay|tatay|inay|itay|ate|kuya|lola|lolo|tita|tito|babae|lalaki|misis|mister|asawa ko",
  vi: "mẹ|má|bố|ba tôi|cha|chị|anh trai|em gái|em trai|vợ|chồng|bà|ông|cô ấy|chú|dì|con gái|con trai|bạn gái|bạn trai",
  fa: "یارو|مادر|مامان|پدر|بابا|خواهر|برادر|شوهر|دختر|پسر|مادربزرگ|پدربزرگ|خاله|عمه|دایی|عمو|خانم|آقا|زنم|زنش",
  hu: "anya|anyu|anyám|apa|apu|apám|nővér|húg|báty|öcs|feleség|férj|lány|fiú|barátnő|barát|nagymama|nagyi|nagypapa|nő|férfi|néni|bácsi",
  fi: "äiti|äitee|isä|iskä|sisko|sisar|veli|vaimo|aviomies|mies|tyttö|poika|tyttöystävä|poikaystävä|mummo|mummi|isoäiti|ukki|vaari|pappa|nainen|tytär",
  et: "ema|emme|isa|issi|õde|vend|naine|abikaasa|mees|tüdruk|poiss|tüdruksõber|poiss-sõber|vanaema|vanaisa|tütar",
  eu: "ama|amatxo|aita|ahizpa|arreba|anaia|neba|emazte|senar|neska|mutil|neskalagun|mutil-lagun|amona|aitona|alaba|seme|emakume|gizon",
  sw: "mama|baba|dada|kaka|mke|mume|msichana|mvulana|bibi|babu|binti|mwanamke|mwanaume|mwanamume|shangazi|mjomba",
  az: "ana|anam|anası|ata|atam|bacı|qardaş|arvad|ər|qız|oğlan|nənə|baba|dayı|xala|əmi|bibi|kişi|qadın",
  kk: "ана|анам|апа|әке|әкем|әпке|қарындас|сіңлі|аға|іні|әйел|күйеу|қыз|ұл|әже|ата|жігіт|келін",
  bn: "মা|আম্মু|বাবা|আব্বু|দিদি|দাদা|আপু|ভাইয়া|বোন|ভাই|বউ|স্ত্রী|স্বামী|মেয়ে|ছেলে|ঠাকুমা|দিদিমা|নানি|দাদি|দাদু|নানা|মাসি|পিসি|কাকা|মামা",
};
const FAMILY_CUE: Record<string, RegExp> = Object.fromEntries(Object.entries(FAMILY_WORDS).map(([l, w]) => [l, new RegExp(`(?<![\\p{L}])(${w})`, "iu")]));
/** Scripts without spaces between words (or with endings attached), matched anywhere. */
const FAMILY_CUE_JOINED = /(妈|媽|爸|姐|哥|妹|弟|老婆|老公|太太|丈夫|妻子|奶奶|爷爷|爺爺|外婆|外公|阿姨|叔叔|舅舅|儿子|兒子|女儿|女兒|女朋友|男朋友|女生|男生|女的|男的|女人|男人|母|父|姉|兄|娘|息子|嫁|旦那|彼女|彼氏|ママ|パパ|おばあ|おじい|お袋|親父|おふくろ|おやじ|엄마|아빠|어머니|아버지|언니|누나|오빠|형|여동생|남동생|딸|아들|아내|남편|와이프|여자|남자|할머니|할아버지|이모|삼촌|고모|여친|남친|แม่|พ่อ|พี่สาว|พี่ชาย|น้องสาว|น้องชาย|ภรรยา|เมีย|สามี|ผัว|ยาย|ย่า|ปู่|ตา|ลูกสาว|ลูกชาย|ผู้หญิง|ผู้ชาย|แฟน)/u;

/** By language: the everyday word for a brother or a sister that does not say which. */
const SIBLING_WORD: Record<string, RegExp> = {
  tr: /kardeş/iu,
  id: /(?<![\p{L}])(adik|kakak|saudara)/iu,
  ms: /(?<![\p{L}])adik/iu,
  tl: /(?<![\p{L}])kapatid/iu,
  hu: /testvér/iu,
  sw: /(?<![\p{L}])ndugu/iu,
  ko: /동생/u,
  th: /น้อง|พี่/u,
  mn: /(?<![\p{L}])дүү/iu,
};

/**
 * English "he"/"she" for someone the speaker's language didn't give a gender (Turkish "o",
 * Indonesian "dia"…), with nothing in what was said that tells us: worth one more look.
 */
export function guessedGender(out: string, said: string, sourceLang: string, targetLang: string): string[] {
  if (process.env.ECHO_CHECK === "off" || baseLang(targetLang) !== "en" || !GENDERLESS.has(baseLang(sourceLang) ?? "")) return [];
  // A word that means a brother or a sister without saying which (Turkish "kardeş", Indonesian
  // "adik", Korean "동생"): "my brother" is a guess too.
  const sibling = SIBLING_WORD[baseLang(sourceLang) ?? ""]?.test(said.replace(/İ/g, "i")) ? (out.match(/(?<![\p{L}])(brother|sister)s?(?![\p{L}])/giu) ?? []) : [];
  const found = [...new Set([...(out.match(/(?<![\p{L}'’])(she|he|her|hers|him|his|herself|himself)(?![\p{L}])/giu) ?? []), ...sibling].map((w) => w.toLowerCase()))];
  if (!found.length || GENDER_CUE.test(said) || !!FAMILY_CUE[baseLang(sourceLang) ?? ""]?.test(said) || FAMILY_CUE_JOINED.test(said)) return [];
  return found;
}

let client: Anthropic | null = null;
let warned = false;

export function refineConfigured(): boolean {
  return !!process.env.ANTHROPIC_API_KEY;
}

/** Pass 2: idiomatic rewrite of one finalised utterance. Returns null on any failure. */
async function refineRaw(input: RefineInput): Promise<string | null> {
  if (!refineConfigured()) {
    if (!warned) log("refine_disabled", { reason: "ANTHROPIC_API_KEY not set" });
    warned = true;
    return null;
  }
  client ??= new Anthropic();
  const src = langName(input.sourceLang);
  const tgt = langName(input.targetLang);
  const glossary = Object.entries(input.glossary);
  const context = input.context.map((c) => `${c.who} (${langInfo(c.lang).name}): ${c.text}`).join("\n");

  const user = [
    `<languages>${src} to ${tgt}</languages>`,
    glossary.length ? `<glossary>\n${glossary.map(([k, v]) => `${k} = ${v}`).join("\n")}\n</glossary>` : "",
    context ? `<recent_conversation>\n${context}\n</recent_conversation>` : "",
    peopleTag(relevantPeople(input.source, input.sourceLang, peopleFor(input.targetLang, input.people))),
    profileTag(input.profile),
    namesTag(input.callNames, input.source, input.speakerName, input.callWords, input.learned),
    phrasebookTag(input.source, input.sourceLang, input.targetLang),
    misheardTag(input.source, input.sourceLang),
    pronounTag(input.sourceLang, input.targetLang),
    `<utterance speaker="${input.speaker}">${input.source}</utterance>`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const started = Date.now();
  // Speech comes a sentence at a time; a pasted chat message can be far longer and needs the room.
  const maxTokens = replyRoom(input.source, 400);
  try {
    const res = await client.messages.create(
      {
        ...modelParams(MODEL, maxTokens),
        system: [{ type: "text", text: SYSTEM }, { type: "text", text: slangReference(input.sourceLang, input.targetLang), cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: user }],
      },
      { signal: input.signal, maxRetries: 0 },
    );
    if (res.stop_reason === "refusal") {
      log("refine_refused", { ms: Date.now() - started });
      return null;
    }
    // Cut off at max_tokens: with this much room that is a reply gone wrong, not a long
    // translation. Half of it is never shown as the whole sentence.
    if (res.stop_reason === "max_tokens") {
      log("refine_cut", { ms: Date.now() - started, max: maxTokens });
      return plainTranslate(input.source, input.sourceLang, input.targetLang, "cut", input.signal);
    }
    const raw = res.content
      .flatMap((b) => (b.type === "text" ? [b.text] : []))
      .join("");
    // A typed message can have line breaks, and so does its translation.
    const clean = (reply: string) => fixLookalikes(subtitleOnly(reply, input.source.trim().includes("\n")), input.targetLang);
    let text = clean(raw);
    if (text && inventedWords(input.source, text, input.targetLang)) {
      log("reply_invented", { src: baseLang(input.sourceLang), tgt: baseLang(input.targetLang) });
      text = "";
    }
    if (text && (saidInTargetScript(input.source, text, input.targetLang) || saidInTargetWords(input.source, text, input.sourceLang, input.targetLang))) {
      log("refine_same_language", { ms: Date.now() - started, src: input.sourceLang, tgt: input.targetLang, by: "script" });
      return input.source.trim();
    }
    if (text && looksUntranslated(input.source, text)) {
      // Said in the reader's language: their words as said are the subtitle.
      if (await inLanguage(text, input.targetLang, input.signal)) {
        log("refine_same_language", { ms: Date.now() - started, src: input.sourceLang, tgt: input.targetLang });
        return text;
      }
      log("refine_untranslated", { ms: Date.now() - started, src: input.sourceLang, tgt: input.targetLang });
      return plainTranslate(input.source, input.sourceLang, input.targetLang, "untranslated", input.signal);
    }
    text = await fixLeftovers(text, input.source, input.sourceLang, input.targetLang, [...(input.callNames ?? []), ...(input.callWords ?? []), ...learnedSaid(input.learned, input.source)], (extra) =>
      client!.messages.create(
        { ...modelParams(MODEL, maxTokens), system: [{ type: "text", text: SYSTEM }, { type: "text", text: slangReference(input.sourceLang, input.targetLang), cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: user }, ...extra] },
        { signal: input.signal, maxRetries: 0 },
      ),
      context,
      "",
      clean,
    );
    log("refine_ok", { ms: Date.now() - started, src: input.sourceLang, tgt: input.targetLang, cached: res.usage.cache_read_input_tokens ?? 0, empty: !text || undefined });
    // The reply was thrown away as a note or as nothing: never leave the sentence untranslated for that.
    return text || plainTranslate(input.source, input.sourceLang, input.targetLang, "empty", input.signal);
  } catch (err) {
    const aborted = input.signal.aborted;
    log(aborted ? "refine_late" : "refine_error", { ms: Date.now() - started, error: aborted ? undefined : String(err) });
    return null;
  }
}

/**
 * The safety net under everything above. When the subtitle writer's reply is unusable (thrown away
 * by the checks on it, empty, or the speaker's own words handed back), the sentence used to reach
 * the reader untranslated, as it was said. Before that happens, it is translated once more in the
 * plainest way there is: no context, no style rules, and only the lightest cleaning of the reply,
 * so that nothing which went wrong the first time can go wrong the same way again. A plain
 * translation is far better than none.
 */
async function plainTranslateRaw(source: string, sourceLang: string, targetLang: string, why: string, until?: AbortSignal): Promise<string | null> {
  if (!refineConfigured() || !source.trim()) return null;
  client ??= new Anthropic();
  const started = Date.now();
  const tgt = langName(targetLang);
  try {
    const res = await client.messages.create(
      {
        ...modelParams(MODEL, replyRoom(source, 200)),
        system: `You translate what a person said in a conversation from ${langName(sourceLang)} to ${tgt}. The words are inside <said>. Reply with their translation only, on one line, in ${tgt}: nothing before it and nothing after it. If they are already in ${tgt}, reply with them unchanged.`,
        messages: [{ role: "user", content: `<said>${source}</said>` }],
      },
      { signal: until ? AbortSignal.any([AbortSignal.timeout(4000), until]) : AbortSignal.timeout(4000), maxRetries: 0 },
    );
    const raw = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    const lines = raw.replace(/<\/?[a-z][a-z0-9_-]*(\s[^<>]*)?>/gi, " ").split(/\n+/).map((l) => l.trim()).filter(Boolean);
    // What was said had line breaks (a typed message): every line of the reply is part of its translation.
    const line = (source.trim().includes("\n") ? lines.join("\n") : lines[0]) ?? "";
    const text = fixLookalikes(line.replace(/^["“„«](.+)["”»]$/su, "$1").trim(), targetLang);
    const ok = !!text && res.stop_reason !== "refusal" && res.stop_reason !== "max_tokens" && !looksUntranslated(source, text);
    log("plain_translate", { ok, why, ms: Date.now() - started, src: baseLang(sourceLang), tgt: baseLang(targetLang) });
    return ok ? text : null;
  } catch (err) {
    log("plain_translate", { ok: false, why, ms: Date.now() - started, error: String(err).slice(0, 120) });
    return null;
  }
}

const PHRASE_SYSTEM = `You write the subtitles for a live video call between people who do not share a language. People here often talk for a long time without pausing, so the subtitle is built phrase by phrase: each turn you get the next finished phrase of what the speaker is saying, and your translation is added after the subtitle already on screen. Nothing on screen is ever changed afterwards, so the reader only ever reads each part once.

- Translate only the new phrase, so that it reads as the natural continuation of the subtitle already shown: it is added to the same line, so it starts in lower case unless it begins a new sentence or the word itself needs a capital, and it ends with a full stop only where the speaker's sentence ends. Never repeat, correct or rephrase what is already shown. Because of word order, the subtitle so far may already carry part of this phrase's meaning (a "when", "that" or "and" placed earlier); don't translate that part again. The other way round, a word said earlier that could not be put on screen until now (a "with my" still waiting for its noun) is translated with this phrase.
- Translate meaning, not words. Idioms, slang and colloquialisms become the natural equivalent in the target language; keep the speaker's register and tone. Drop fillers and false starts that carry no meaning. Never add anything that wasn't said: a name or word of address (love, mate, canım) is written once, where it was said, and never added to a later phrase.
- Numbers that carry information are written in digits, in every language: clock times ("half past nine" is 9:30, "three thirty" is 3:30; never a 24-hour time they did not say), dates, prices, amounts, measurements, phone numbers, and counts above ten ("about 15 minutes"). The number said is the number written: never dropped, rounded, or turned into "a bit" or "a few", and an "about" or "around" said with it stays with it.
- If the phrase stops mid-sentence, stop there too; do not guess what comes next. In languages where the verb comes last (Turkish, Hindi, Urdu, Bengali, Japanese, Korean), a phrase often arrives before its verb: translate only what is there and never invent the missing verb; it comes with the next phrase, so place it naturally then. When the verb arrives after its object is already on screen, continue with a whole clause: its subject, the verb, and a pronoun picks the object up (Turkish "Geçen hafta aldığım ayakkabıları" then "iade etmek istiyorum": "the shoes I bought last week" then ", I want to return them"), never a verb left without its subject ("want to return"). When the phrase is marked final, it is the end of what they said: end the subtitle there. If they trailed off mid-thought ("I'm going to do my assignment because"), translate every word they did say, the last ones included, and end with "..."; never leave words out, and never finish the thought for them or supply a verb or an ending they did not say.
- What you write for each phrase must be able to stand as the line so far. Into a language that puts the verb last (Turkish, Hindi, Urdu, Bengali, Japanese, Korean, and German or Dutch subordinate clauses), a phrase that has its verb gets that verb now, at the end of what you write, and whatever is said next follows it the way people add an afterthought when they speak ("I'll pick you up from the airport" then "at around half past nine", into Hindi: "मैं तुम्हें एयरपोर्ट से ले लूँगा" then ", करीब 9:30 बजे"; into Japanese: "空港まで迎えに行くよ" then "、9時半ごろに"). Never leave a clause without its verb, its subject or its "not" because more may come. When the new phrase starts a sentence or clause of its own ("I didn't say I don't want to come" then "I said I can't come until after eight"), write it as its own clause, after a comma or full stop: the "not", the question or the "that" of the clause before does not carry into it.
- The most important word often comes last ("I'm going to be out with my" then "assignment"). A short phrase that brings a thing, person, place, time or action that is not on screen yet is new meaning: translate it, however short, so the sentence on screen ends with it.
- <people_in_call> and <name_hints>: a word that sounds like someone in the call (an English speaker's "esky" for the Turkish name "Ezgi") is that person's name when it works as a name in the sentence; otherwise keep its ordinary meaning.
- <their_names_and_words> are names and words these people use (a pet, family, places, nicknames). Recognition may hear them as similar-sounding ordinary words or split them ("me a" for "Mia"); <name_hints> points these out. When the sentence makes sense with the saved name, write the name, unchanged.
- <phrasebook> gives the meaning of set phrases and idioms whose words were just heard, with what people really say for it in the target language. Use that equivalent when the phrase was meant that way; when the words were meant plainly (a real piece of cake, an exam that was too easy), translate them plainly. Never mention the phrasebook.
- <possible_mishearings> names words speech recognition often writes in place of others in this language. Use the intended word only when the sentence makes no sense as heard and clearly does with it; otherwise translate what was heard. Choose one reading: never put both the heard word and the intended word in the subtitle. Never mention it.
- People who share a little of each other's language often say a sentence, or part of one, in the reader's language instead of their own. The subtitle is always in the target language. When what was said is already in the target language, the subtitle is those same words, tidied; never translate them into the speaker's language or any other.
- Words that differ by region or context (Australian "footy": AFL or rugby league) follow the conversation and <speaker_profile>; if still unclear, keep the neutral meaning rather than guessing.
- Gender: <people> gives the speaker's and listener's gender. Apply the speaker's only where they refer to themselves (I, me, my) and the listener's only where they are addressed as one person (you). Everyone else follows the conversation: groups stay plural, people mentioned get the gender the context gives them, otherwise neutral wording. Never put the speaker's gender on a friend, colleague or anyone else they mention. Clues in the source (verb endings, Thai "ครับ"/"ค่ะ") count too. Never add a gender the source doesn't have: Turkish "o", Indonesian "dia" and similar become just "they" (or the person's name) in English, never "he/she".
- The transcript comes from speech recognition and can contain mistakes, especially names, characters and slang in accents or soft speech ("pin okio" for Pinocchio). Use what was said before and the recent conversation to work out what was meant, but translate only the new phrase.
- <next_words> are the speaker's next two or three words, shown only so you can see where the sentence is going (in Turkish, Japanese, Korean, Hindi and other verb-last languages the verb is often there). They are not part of this phrase and may still change. Never translate them: they come as the next phrase and are translated then, even where the target language would rather have them earlier ("I was thinking we could go" with next words "to the beach", into Turkish: "gidebiliriz diye düşünüyordum", and "sahile" follows as its own phrase). Use them only to choose the right words for THIS phrase, and stop where this phrase stops. A word of this phrase that can't be said yet without them (English "with my" before its noun, into Turkish) is left for the next phrase, which then carries it ("assignment": "ödevimle"); if that is the whole phrase, reply with exactly [nothing]. The one exception: from a verb-last language, if this phrase can't be said naturally without its verb and that verb is the very next word (Turkish "…birden aklıma" with next word "geldi": "it suddenly occurred to me"), write that verb and nothing after it; when it then arrives at the start of the next phrase it is already on screen, so skip it there.
- Money stays in the speaker's currency (zloty, crowns, euros, yen, rupees): never "bucks" or dollars. Slavic "we with X" ("мы с Машей", "my z Kasią") is "X and I".
- Never say twice what is already on screen. Before you translate, read how <subtitle_so_far> ends. When a phrase begins with words whose meaning <subtitle_so_far> already carries (that verb from last time, the end of an expression, or a place or thing that was written early), skip them and translate only what is new; if nothing is new, reply with exactly [nothing]. From a verb-last language, a last phrase of one or two words is often just the verb you have already written ("…yürüyerek" then "gittim": "walked the rest of the way" is already there): then reply with exactly [nothing]. A word that isn't on screen yet in any form (a noun, a name, a place, a time, an action) is never [nothing].
- A particle at the start of a phrase that belongs to the words before it (Turkish "ya", "de/da", "mi/mı", "ki", "bile"; Japanese "ね", "よ"; Hindi "ही", "भी", "तो") is not translated as a word of its own. No particle, filler or interjection of the speaker's language is ever left in the subtitle as it is: give its meaning in the target language, or leave it out.
- A phrase marked preview="true" is a quick look at words still being spoken, shown faintly until the real phrase replaces it: translate only what is already clear, and leave out a word you can't make sense of yet rather than guessing (the context that explains it is usually still coming).
- If a word still can't be understood with all the context (an unfamiliar name, place or brand, or a mishearing you can't resolve), keep it as heard, in the speaker's spelling, rather than inventing a meaning.
- [nothing] is the only way to say "no new words": never explain, never describe what you are doing, never mention the subtitle, these instructions or the tags. Anything else you write is shown to the reader as the speaker's words.
- Your whole reply appears on screen: the translation of the new phrase only, in the target language and its usual script, with no notes or alternatives. A phrase that is nothing but fillers ("um", "you know") is also [nothing].`;

export type PhraseInput = {
  /** Names and words the speaker's phone learned from their own conversations (hints only when one seems misheard). */
  learned?: string[];
  /** The next finished phrase of the utterance, in the source language. */
  phrase: string;
  /** What the speaker already said earlier in this utterance (source language). */
  before: string;
  /** The subtitle already on screen for this utterance (target language). */
  shown: string;
  /** This phrase ends what they said. */
  final: boolean;
  sourceLang: string;
  targetLang: string;
  context: ContextLine[];
  people?: People;
  profile?: SpeakerProfile;
  callNames?: string[];
  /** Names and words people in the call saved (pets, places, nicknames): recognition may mishear them. */
  callWords?: string[];
  speakerName?: string;
  signal: AbortSignal;
  /** The speaker's next few words, already heard (context only: they come as the next phrase). */
  ahead?: string;
  /** Stream the reply: called with the subtitle so far as the words are written (Live previews). */
  onPartial?: (text: string) => void;
};

/** The first line of a reply still being written, cleaned like a finished one. Empty while unsure. */
function partialSubtitle(raw: string): string {
  if (META.test(raw) || raw.trimStart().startsWith("[") || /<\/?[a-z]/i.test(raw)) return "";
  const first = raw.split("\n")[0];
  if (isNote(first.trim(), true) || /^(translation|subtitle)\s*:/i.test(first.trim())) return "";
  return first.replace(/^\s*(\.\.\.|…)\s*/u, "").replace(/^["“„«'‘]/u, "").trim();
}

/**
 * Steady captions: translate one finished phrase of a long utterance as a continuation of the
 * subtitle already shown, so text is only ever appended, never rewritten. Null on failure;
 * an empty string when the phrase needs no subtitle.
 */
async function phraseTranslateRaw(input: PhraseInput): Promise<string | null> {
  if (!refineConfigured()) return null;
  client ??= new Anthropic();
  const src = langName(input.sourceLang);
  const tgt = langName(input.targetLang);
  // Live previews are thrown away within a second: the last couple of lines are context enough.
  const lines = input.onPartial ? input.context.slice(-2) : input.context;
  const context = lines.map((c) => `${c.who} (${langInfo(c.lang).name}): ${c.text}`).join("\n");
  const user = [
    `<languages>${src} to ${tgt}</languages>`,
    context ? `<recent_conversation>\n${context}\n</recent_conversation>` : "",
    peopleTag(relevantPeople(`${input.before.split(/\s+/).slice(-12).join(" ")} ${input.phrase}`, input.sourceLang, peopleFor(input.targetLang, input.people))),
    profileTag(input.profile),
    namesTag(input.callNames, `${input.before} ${input.phrase}`, input.speakerName, input.callWords, input.learned),
    // An idiom can start in the words before; one that was complete there has been translated already.
    phrasebookTag(`${input.before.split(/\s+/).slice(-12).join(" ")} ${input.phrase}`, input.sourceLang, input.targetLang, input.before.split(/\s+/).slice(-12).join(" ")),
    misheardTag(input.phrase, input.sourceLang),
    input.before ? `<said_so_far>${input.before}</said_so_far>` : "",
    input.shown ? `<subtitle_so_far>${input.shown}</subtitle_so_far>` : "",
    pronounTag(input.sourceLang, input.targetLang),
    input.ahead ? `<next_words>${input.ahead}</next_words>` : "",
    `<new_phrase final="${input.final}"${input.onPartial ? ' preview="true"' : ""}>${input.phrase}</new_phrase>`,
  ]
    .filter(Boolean)
    .join("\n\n");
  const started = Date.now();
  const params = {
    // 300 for an ordinary phrase; a closing phrase can be everything left of a long sentence.
    ...modelParams(MODEL, replyRoom(input.phrase, 300)),
    system: [{ type: "text" as const, text: PHRASE_SYSTEM }, { type: "text" as const, text: slangReference(input.sourceLang, input.targetLang), cache_control: { type: "ephemeral" as const } }],
    messages: [{ role: "user" as const, content: user }],
  };
  try {
    let res: Anthropic.Message;
    if (input.onPartial) {
      // Live previews: show the words as they are written instead of after the whole reply.
      const stream = client.messages.stream(params, { signal: input.signal, maxRetries: 0 });
      let acc = "";
      let firstAt = 0;
      stream.on("text", (delta) => {
        acc += delta;
        firstAt ||= Date.now() - started;
        const partial = partialSubtitle(acc);
        if (partial) input.onPartial!(fixLookalikes(partial, input.targetLang));
      });
      res = await stream.finalMessage();
      if (firstAt) log("phrase_first_text", { ms: firstAt });
    } else {
      res = await client.messages.create(params, { signal: input.signal, maxRetries: 0 });
    }
    if (res.stop_reason === "refusal") return null;
    // Cut off at max_tokens: half a subtitle is never added to a line that only ever grows. A
    // failure like any other (the words go out again, a closing phrase is rescued).
    if (res.stop_reason === "max_tokens") {
      log("phrase_cut", { ms: Date.now() - started, chars: input.phrase.length, final: input.final, preview: !!input.onPartial });
      return null;
    }
    // Only the end of what they said can trail off: "..." after a phrase in the middle would stay
    // inside the line ("I'm going to do my... assignment").
    const clean = (reply: string) => {
      const out = fixLookalikes(input.final ? subtitleOnly(reply) : subtitleOnly(reply).replace(/\s*(\.\.\.|…)$/u, ""), input.targetLang);
      // Words nobody said: nothing usable came back (asked once more below, like an empty reply).
      return inventedWords(`${input.before} ${input.phrase}`, out, input.targetLang) ? "" : out;
    };
    const raw = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    log("phrase_ok", { ms: Date.now() - started, chars: input.phrase.length, final: input.final, cached: res.usage.cache_read_input_tokens ?? 0 });
    // Test harness only: never set in production, where no words of a conversation are logged.
    if (process.env.DEBUG_PHRASES === "1") console.log(JSON.stringify({ phrase: input.phrase, final: input.final, out: raw }));
    let text = clean(raw);
    if (text && (saidInTargetScript(input.phrase, text, input.targetLang) || saidInTargetWords(input.phrase, text, input.sourceLang, input.targetLang))) return input.phrase.trim();
    if (text && looksUntranslated(input.phrase, text)) {
      // A preview is replaced within a second: shown as it came (the speaker's words, when they
      // are speaking the reader's language).
      if (input.onPartial) return text;
      if (await inLanguage(text, input.targetLang, input.signal)) {
        log("phrase_same_language", { ms: Date.now() - started });
        return text;
      }
      log("phrase_untranslated", { ms: Date.now() - started });
      return null;
    }
    // A phrase of several words that comes back empty is usually lost meaning, not a repeat: ask once more.
    const size = /\s/.test(input.phrase.trim()) ? input.phrase.trim().split(/\s+/).length : Array.from(input.phrase.replace(/\s+/g, "")).length / 2;
    if (!input.onPartial && !text && (size >= 4 || phraseHasMeaning(input.phrase, input.sourceLang, input.final))) {
      const wait = !input.final && input.ahead ? ", or the phrase cannot be said at all before <next_words> (it is then sent again together with them)" : "";
      try {
        const again = await client.messages.create(
          {
            ...params,
            messages: [
              ...params.messages,
              { role: "assistant" as const, content: raw.trim() || "[nothing]" },
              {
                role: "user" as const,
                // With nothing on screen yet there is no <subtitle_so_far> in the request to point at.
                // A phrase that cannot be said before the words after it may wait for them: its
                // words go out again with the next phrase (see pipeline.ts), so nothing is lost.
                content: input.shown
                  ? `Check <new_phrase> again word by word: anything in it that <subtitle_so_far> doesn't already say must be translated now, or it is lost. Reply with the translation of just those words, as the continuation. Only if every word truly is already on screen${wait}, reply [nothing].`
                  : `Check <new_phrase> again word by word: nothing is on screen yet, so anything in it that means something must be translated now, or it is lost. Reply with its translation only. Only if it is nothing but fillers${wait}, reply [nothing].`,
              },
            ],
          },
          { signal: input.signal, maxRetries: 0 },
        );
        // A second reply cut off, or the speaker's own words handed back, is no subtitle either.
        text = again.stop_reason === "max_tokens" ? "" : clean(again.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(""));
        if (text && looksUntranslated(input.phrase, text)) text = "";
        log("phrase_empty_retry", { filled: !!text });
      } catch {}
    }
    // Settled phrases only: a preview is replaced within a second anyway.
    if (!input.onPartial)
      text = await fixLeftovers(text, input.phrase, input.sourceLang, input.targetLang, [...(input.callNames ?? []), ...(input.callWords ?? []), ...learnedSaid(input.learned, input.phrase)], (extra) =>
        client!.messages.create({ ...params, messages: [...params.messages, ...extra] }, { signal: input.signal, maxRetries: 0 }),
        `${context} ${input.before} ${input.shown}`,
        input.shown,
        clean,
      );
    return text;
  } catch (err) {
    // `preview`: a Live preview (given 2.5 s, and replaced anyway: nothing is lost); a settled phrase's
    // words go out again with the next phrase, and a closing one is rescued (see pipeline.ts).
    log(input.signal.aborted ? "phrase_late" : "phrase_error", { ms: Date.now() - started, final: input.final, preview: !!input.onPartial, error: input.signal.aborted ? undefined : String(err) });
    return null;
  }
}

/** Where an unexpected error came from, without its message (a message can quote what was said). */
const whereThrown = (e: unknown) => ({ error: e instanceof Error ? e.name : typeof e, at: e instanceof Error ? (e.stack?.split("\n")[1]?.trim().slice(0, 160) ?? "") : "" });

// The translator as the rest of the server calls it: a failure is always an answer (null), never
// a rejected promise. Nothing at the call sites catches one, and an unhandled rejection stops the
// whole server, ending every call on it.
export const refine = (input: RefineInput): Promise<string | null> =>
  refineRaw(input).catch((e) => {
    log("refine_threw", whereThrown(e));
    return null;
  });
/** `until`: the caller's own time limit. Past it the answer would arrive after the caller moved on (and after the next sentence was shown). */
export const plainTranslate = (source: string, sourceLang: string, targetLang: string, why: string, until?: AbortSignal): Promise<string | null> =>
  plainTranslateRaw(source, sourceLang, targetLang, why, until).catch((e) => {
    log("plain_threw", whereThrown(e));
    return null;
  });
export const phraseTranslate = (input: PhraseInput): Promise<string | null> =>
  phraseTranslateRaw(input).catch((e) => {
    log("phrase_threw", whereThrown(e));
    return null;
  });
