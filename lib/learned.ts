/**
 * "Learned from your conversations": names and unusual words that came up in this person's own
 * conversations, remembered on this phone only (localStorage), so speech recognition and the
 * translator get them right next time. Nothing here is sent anywhere except, like the Me page's
 * words, with a call or In person session (held in the server's memory while it lasts).
 *
 * After each conversation the phone looks at what was said and picks out:
 *  - names: words written with a capital letter that don't start a sentence ("Kadıköy'de" gives
 *    "Kadıköy"; "Ayşe Yılmaz" stays together), in languages that write names that way;
 *  - words the translator kept as they were in the other language (names, brands, slang it had
 *    no translation for), for languages that aren't close cousins (Spanish and Portuguese share
 *    too many ordinary words);
 *  - Latin-script words in a language written in another script ("iPhone", "Netflix").
 * Each word counts once per conversation; its score halves every HALF_LIFE_DAYS it isn't heard,
 * and the lowest go first beyond MAX_PER_LANG. Removing a word stops it being learned again.
 */
import { baseLang } from "@/shared/lang";

export type LearnedWord = { w: string; n: number; last: number };
export type LearnedStore = {
  v: 1;
  langs: Record<string, LearnedWord[]>;
  /** Words removed by hand: never learned again. */
  ignored: Record<string, string[]>;
  /** The newest conversations learned from, and their words, so each word counts once per conversation. */
  talks: { id: string; words: string[] }[];
};
/** What learning needs from a finished conversation (a SavedTalk has all of it). */
export type TalkForLearning = {
  id: string;
  kind: "pair" | "group" | "inperson";
  langs: string[];
  lines: { who: "me" | "them"; said?: string; read?: string }[];
};

const KEY = "talk.learned.v1";
export const MAX_PER_LANG = 150;
/** How many of a language's words go with a session (the server takes at most 40). */
export const SEND_PER_LANG = 40;
export const HALF_LIFE_DAYS = 30;
/** Below this score a word is forgotten (heard once, about three months ago). */
const MIN_SCORE = 0.12;
const MAX_IGNORED = 300;
const MAX_TALKS = 30;
const DAY = 86_400_000;

/** Languages whose ordinary nouns are capitalised: capitals don't mean names there. */
const CAPITAL_NOUNS = new Set(["de", "lb"]);
/** Close cousins: a word kept as it was is likely just the same word in both. */
const COUSINS = [new Set(["es", "pt", "it", "ca", "gl", "fr", "ro"]), new Set(["ms", "id"]), new Set(["hi", "ur"]), new Set(["da", "no", "sv"]), new Set(["cs", "sk"]), new Set(["sr", "hr", "bs"]), new Set(["ru", "uk", "be"])];
/** Written with capitals but not names, or too common to help. */
const NOT_NAMES = new Set(
  "i i'm i'll i've i'd ok okay oh hey hi yes no mr mrs ms dr mum mom dad god allah monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december english tamam evet hayır".split(" "),
);
/** Common words that end up kept in translations anyway (fillers, greetings). */
const TOO_COMMON = new Set("ok okay yeah yes no hmm haha hah aha wow hey hi bye ciao hello pardon sorry bravo taxi hotel bus internet super".split(" "));
const SENTENCE_END = /[.!?…。！？؟]["'”’)\]]*$/u;
const LATIN = /^[A-Za-z][A-Za-z'’.-]*$/;
const CASED = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Georgian}]/u;

const fresh = (): LearnedStore => ({ v: 1, langs: {}, ignored: {}, talks: [] });
const lower = (w: string, lang: string) => w.toLocaleLowerCase(lang === "tr" || lang === "az" ? "tr" : undefined);

export function score(x: LearnedWord, now = Date.now()): number {
  return x.n * 0.5 ** (Math.max(0, now - x.last) / (HALF_LIFE_DAYS * DAY));
}

/** A word as said, without the punctuation around it. */
function clean(token: string): string {
  return token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

/** Names and unusual words in one line said in `lang` (`read`: its translation, in `readLang`). */
export function pickWords(said: string, lang: string, read?: string, readLang?: string): string[] {
  const l = baseLang(lang) ?? lang;
  const out = new Set<string>();
  const tokens = said.split(/\s+/).filter(Boolean);
  const cased = CASED.test(said) && !CAPITAL_NOUNS.has(l);
  // Names: a capital that doesn't start a sentence; neighbours join ("Ayşe Yılmaz").
  let run: string[] = [];
  const endRun = () => {
    if (run.length) out.add(run.join(" "));
    run = [];
  };
  tokens.forEach((tok, i) => {
    const startsSentence = i === 0 || SENTENCE_END.test(tokens[i - 1]);
    // "Kadıköy'de", "John's": the name without its ending.
    const w = clean(tok).split(/['’]/)[0];
    const name =
      cased &&
      !startsSentence &&
      w.length >= 2 &&
      /^\p{Lu}/u.test(w) &&
      !/\p{N}/u.test(w) &&
      !NOT_NAMES.has(lower(w, l)) &&
      // An all-capital shout ("NO WAY") isn't a name; short acronyms ("NBA") are fine.
      !(w.length > 4 && w === w.toUpperCase());
    if (name && run.length < 3) run.push(w);
    else {
      endRun();
      if (name) run.push(w);
    }
    // Punctuation, or an ending after an apostrophe ("Kadıköy'de"), closes a name.
    if (/[.!?…,;:]["'”’)\]]*$/u.test(tok) || /['’]/.test(clean(tok))) endRun();
  });
  endRun();
  const rl = baseLang(readLang) ?? readLang;
  if (read && rl && rl !== l) {
    // Kept as they were in the other language: names, brands, slang with no translation.
    const cousins = COUSINS.some((c) => c.has(l) && c.has(rl));
    const readWords = new Set(read.split(/\s+/).map((t) => lower(clean(t), rl)).filter(Boolean));
    // Most of the line came back as it was: not translated at all (a failure, or the same
    // language), so nothing in it was kept on purpose.
    const long = tokens.map((t) => lower(clean(t), l)).filter((k) => k.length >= 3);
    const echoed = long.length >= 3 && long.filter((k) => readWords.has(k)).length / long.length > 0.5;
    for (const tok of echoed ? [] : tokens) {
      const w = clean(tok).split(/['’]/)[0];
      const k = lower(w, l);
      if (w.length < 3 || /\p{N}/u.test(w) || TOO_COMMON.has(k) || NOT_NAMES.has(k) || !readWords.has(k)) continue;
      if (cousins && !/^\p{Lu}/u.test(w)) continue;
      if (![...out].some((x) => x.split(" ").includes(w))) out.add(w);
    }
  }
  // Latin letters in a language written in another script: brands and names.
  const latinLetters = (said.match(/\p{Script=Latin}/gu) ?? []).length;
  const otherLetters = (said.match(/\p{L}/gu) ?? []).length - latinLetters;
  if (otherLetters > latinLetters) {
    for (const tok of tokens) {
      const w = clean(tok);
      if (w.length >= 2 && LATIN.test(w) && !TOO_COMMON.has(w.toLowerCase()) && !NOT_NAMES.has(w.toLowerCase())) out.add(w);
    }
  }
  return [...out].filter((w) => w.length <= 40);
}

/** Every line's language in a finished conversation: mine first; theirs when there is one other. */
function lineLangs(t: TalkForLearning): { me: string | null; them: string | null } {
  const me = baseLang(t.langs[0]);
  const others = [...new Set(t.langs.slice(1).map((l) => baseLang(l)).filter((l): l is NonNullable<typeof l> => !!l && l !== me))];
  return { me, them: t.kind !== "group" && others.length === 1 ? others[0] : null };
}

/** Learn from one conversation (pure: returns the new store). Safe to call again as it grows. */
export function learnFromTalk(store: LearnedStore, talk: TalkForLearning, now = Date.now()): LearnedStore {
  const { me, them } = lineLangs(talk);
  const found = new Map<string, Set<string>>();
  for (const line of talk.lines) {
    const lang = line.who === "me" ? me : them;
    if (!lang || !line.said?.trim()) continue;
    const readLang = line.who === "me" ? them : me;
    const set = found.get(lang) ?? new Set<string>();
    for (const w of pickWords(line.said, lang, line.read, readLang ?? undefined)) set.add(w);
    found.set(lang, set);
  }
  let next = store;
  for (const [lang, words] of found) next = addWords(next, lang, [...words], talk.id, now);
  return next;
}

/** Count each word once for conversation `talkId`, then forget faded words and keep the best MAX_PER_LANG. */
export function addWords(store: LearnedStore, lang: string, words: string[], talkId: string, now = Date.now()): LearnedStore {
  const l = baseLang(lang) ?? lang;
  const s: LearnedStore = { v: 1, langs: { ...store.langs }, ignored: store.ignored, talks: [...store.talks] };
  const talkIdx = s.talks.findIndex((t) => t.id === talkId);
  const talk = talkIdx >= 0 ? { ...s.talks[talkIdx], words: [...s.talks[talkIdx].words] } : { id: talkId, words: [] };
  const ignored = new Set((s.ignored[l] ?? []).map((w) => lower(w, l)));
  const list = [...(s.langs[l] ?? [])].map((x) => ({ ...x }));
  for (const w of words) {
    const k = lower(w, l);
    const tk = `${l}:${k}`;
    if (!k || ignored.has(k) || talk.words.includes(tk)) continue;
    talk.words.push(tk);
    const had = list.find((x) => lower(x.w, l) === k);
    if (had) {
      had.n += 1;
      had.last = now;
      // The spelling heard most recently with capitals wins ("istanbul" < "İstanbul").
      if (/^\p{Lu}/u.test(w)) had.w = w;
    } else list.push({ w, n: 1, last: now });
  }
  if (talkIdx >= 0) s.talks[talkIdx] = talk;
  else s.talks.push(talk);
  if (s.talks.length > MAX_TALKS) s.talks.splice(0, s.talks.length - MAX_TALKS);
  s.langs[l] = list;
  return prune(s, now);
}

/** Forget words whose score has faded; keep the best MAX_PER_LANG per language. */
export function prune(store: LearnedStore, now = Date.now()): LearnedStore {
  const langs: Record<string, LearnedWord[]> = {};
  for (const [l, list] of Object.entries(store.langs)) {
    const kept = list
      .filter((x) => score(x, now) >= MIN_SCORE)
      .sort((a, b) => score(b, now) - score(a, now))
      .slice(0, MAX_PER_LANG);
    if (kept.length) langs[l] = kept;
  }
  return { ...store, langs };
}

/** Remove one word (×): it won't be learned again. */
export function removeWord(store: LearnedStore, lang: string, word: string): LearnedStore {
  const l = baseLang(lang) ?? lang;
  const k = lower(word, l);
  const list = (store.langs[l] ?? []).filter((x) => lower(x.w, l) !== k);
  const langs = { ...store.langs, [l]: list };
  if (!list.length) delete langs[l];
  const ignored = { ...store.ignored, [l]: [...(store.ignored[l] ?? []).filter((w) => w !== k), k].slice(-MAX_IGNORED) };
  return { ...store, langs, ignored };
}

/** The best words of each language, for a session (empty languages left out). */
export function topWords(store: LearnedStore, langs: string[], perLang = SEND_PER_LANG, now = Date.now()): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const code of [...new Set(langs.map((x) => baseLang(x)).filter((x): x is NonNullable<typeof x> => !!x))].slice(0, 4)) {
    const words = [...(store.langs[code] ?? [])]
      .filter((x) => score(x, now) >= MIN_SCORE)
      .sort((a, b) => score(b, now) - score(a, now))
      .slice(0, perLang)
      .map((x) => x.w);
    if (words.length) out[code] = words;
  }
  return out;
}

// ------------------------------------------------------------------ on this phone

export function loadLearned(): LearnedStore {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null") as LearnedStore | null;
    if (raw && raw.v === 1 && raw.langs && typeof raw.langs === "object") return { v: 1, langs: raw.langs, ignored: raw.ignored ?? {}, talks: Array.isArray(raw.talks) ? raw.talks : [] };
  } catch {}
  return fresh();
}

export function saveLearned(store: LearnedStore) {
  try {
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {}
}

/** Everything learned, and the words removed by hand, gone. */
export function clearLearned() {
  try {
    localStorage.removeItem(KEY);
  } catch {}
}

/** After a conversation (or as it is put away): learn from it, on this phone. Never throws. */
export function learnFrom(talk: TalkForLearning) {
  try {
    saveLearned(learnFromTalk(loadLearned(), talk));
  } catch {}
}

/** Languages with learned words, the most first. */
export function learnedLanguages(): string[] {
  return Object.entries(loadLearned().langs)
    .sort((a, b) => b[1].length - a[1].length)
    .map(([l]) => l);
}

/** What goes with a call or In person session: the best words of these languages (the first four). */
export function learnedFor(langs: string[]): Record<string, string[]> | undefined {
  const out = topWords(loadLearned(), langs);
  return Object.keys(out).length ? out : undefined;
}
