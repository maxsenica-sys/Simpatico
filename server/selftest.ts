import Anthropic from "@anthropic-ai/sdk";
import { baseLang, langInfo } from "../shared/lang";
import { askAll, type Ask } from "./batch";
import { addHints, hasWords, loadHints, saveHints } from "./hints";
import { log } from "./log";
import { recent } from "./store";
import { ENTRY_SCHEMA, PHRASEBOOK_LANGS, RULES, addEntries, savePhrasebook, type Draft } from "./phrasebook";
import { phraseTranslate, refine } from "./refine";

/**
 * The daily self-test: speech translation tested on itself, every day, in every app language.
 *
 *  1. Claude Sonnet writes a few realistic things people say in each language, the way real-time
 *     speech-to-text writes them: fast casual speech, no punctuation, fillers, and the mistakes
 *     recognition typically makes in that language (Turkish suffixes and vowels, words split or
 *     merged, names heard as ordinary words), each with what was really meant.
 *  2. Each line goes through our real translation (refine and phraseTranslate, with everything
 *     they normally get: the phrasebook, the misheard hints learned so far), into English, and
 *     English lines into every other language. Turkish ↔ English gets the most lines.
 *  3. Claude Opus grades every translation against what was meant. From the failures it writes
 *     (a) phrasebook entries for expressions that came out wrong, and (b) "often misheard" pairs
 *     and recognition terms for the language (server/hints.ts), which feed speech recognition's
 *     terms and, only when their words are heard, the translator's prompt.
 *
 * Nothing from anyone's conversations is used: every sentence is made up for the test, and the
 * log line holds only counts and pass rates. Same schedule and switch as the phrasebook
 * (PHRASEBOOK_DAILY, see startPhrasebookSchedule).
 */

/** Lines written per language per day. English lines each go to Turkish and one other language. */
const LINES: Record<string, number> = { tr: 8, en: 10 };
const LINES_OTHER = 4;
/** Most additions per language per day: a bad day can't flood the lists. */
const MAX_PAIRS_PER_DAY = 6;
const MAX_TERMS_PER_DAY = 6;
const MAX_ENTRIES_PER_DAY = 3;
const TRANSLATE_MS = 20_000;

const MISTAKES: Record<string, string> = {
  tr: "suffixes dropped, swapped or with the wrong vowel (gidiyom / gidiyorum, evde / evden, geldim mi / geldin mi), spoken contractions (napıyon, geliyom, bi), words split or merged (bişey / bi şey, de and da joined or split), ı/i, ğ and ş/s confusions, names and places heard as ordinary words",
  en: "homophones (their/there, your/you're, to/too), words split or merged (a lot / alot, gonna), slang and names heard as ordinary words, dropped word endings",
  es: "final s dropped, b/v and ll/y swaps, words merged or split, names and slang heard as ordinary words",
  pt: "nasal vowels and endings dropped, Brazilian spoken forms (tá, pra, cê, né), words merged or split, names heard as ordinary words",
  fr: "liaison and elision errors, homophones (ces/ses, a/à, et/est), words merged or split, names heard as ordinary words",
  ru: "unstressed vowels confused, endings dropped or wrong, prepositions merged with the next word, names heard as ordinary words",
  ar: "dialect words written as similar standard words, the article al- dropped or attached wrongly, similar consonants confused (ح/ه, ع/ا, ق/ك), words merged",
  hi: "English words in Hindi (Hinglish) written wrongly, nasal sounds dropped, compound verbs split, names heard as ordinary words",
  ur: "English loanwords written wrongly, similar letters confused, compound verbs split, names heard as ordinary words",
  bn: "similar consonants confused, English loanwords written wrongly, words merged or split, names heard as ordinary words",
  zh: "homophones written with the wrong characters (的/得/地, 在/再, 他/她), similar-sounding words, names written with ordinary characters",
  id: "affixes (me-, di-, ber-, -kan, -nya) dropped or split off, Jakarta spoken forms (gue, lo, nggak, udah), words merged or split, names heard as ordinary words",
};

const TOPICS = ["family news", "plans for the weekend", "food and cooking", "a trip abroad", "work and colleagues", "school and children", "sport (volleyball, football)", "health and the doctor", "shopping and prices", "friends and gossip", "phones and apps", "a wedding or celebration", "the weather and the house", "music and films"];

const linesSchema = {
  type: "object",
  additionalProperties: false,
  required: ["lines"],
  properties: {
    lines: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["meant", "heard", "errors"],
        properties: {
          meant: { type: "string" },
          heard: { type: "string" },
          errors: {
            type: "array",
            items: { type: "object", additionalProperties: false, required: ["heard", "meant"], properties: { heard: { type: "string" }, meant: { type: "string" } } },
          },
        },
      },
    },
  },
} as const;

const gradeSchema = {
  type: "object",
  additionalProperties: false,
  required: ["results", "misheard", "terms", "entries"],
  properties: {
    results: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["n", "pass", "problem"], properties: { n: { type: "integer" }, pass: { type: "boolean" }, problem: { type: "string", enum: ["none", "mishearing", "expression", "meaning", "grammar", "other"] } } },
    },
    misheard: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["heard", "meant"], properties: { heard: { type: "string" }, meant: { type: "string" } } },
    },
    terms: { type: "array", items: { type: "string" } },
    entries: { type: "array", items: ENTRY_SCHEMA },
  },
} as const;

export type TestLine = { meant: string; heard: string; errors: { heard: string; meant: string }[] };
type Graded = { results: { n: number; pass: boolean; problem: string }[]; misheard: { heard: string; meant: string }[]; terms: string[]; entries: Draft[] };
type Item = { n: number; line: TestLine; target: string; translation: string | null };

export type SelfTestSummary = { pairs: Record<string, { n: number; pass: number }>; misheard: number; terms: number; entries: number };

const DAY_MS = 86_400_000;

/** Due when the last run was more than 23 hours ago. */
export function selfTestDue(now = Date.now()): boolean {
  return now - (Date.parse(loadHints().lastRun ?? "") || 0) > 23 * 3600_000;
}

/** Which languages each line of `source` is translated into today. */
export function targetsFor(source: string, i: number, day: number): string[] {
  if (source !== "en") return ["en"];
  // English: every line into Turkish, and each into one other language, so every language is
  // tested from English every day.
  const others = PHRASEBOOK_LANGS.filter((l) => l !== "en" && l !== "tr");
  return ["tr", others[(i + day) % others.length]];
}

/** Sonnet writes the day's test lines for one language. */
function linesAsk(lang: string, count: number, day: number): Ask {
  const name = langInfo(lang).name;
  const topics = [0, 1, 2].map((k) => TOPICS[(day * 3 + k) % TOPICS.length]).join(", ");
  return {
    id: lang,
    model: "claude-sonnet-5-5",
    effort: "low",
    schema: linesSchema,
    system: `You write test material for a live speech translator used in casual calls and face-to-face conversations (friends, couples, families, travellers). Each line is something a person really says in ${name}, and what real-time speech-to-text would write for it.
- meant: what they really said, written correctly (one or two short spoken sentences, everyday and casual, sometimes with slang or a set expression).
- heard: the same as speech-to-text writes it while they talk fast: no punctuation, lower case where speech-to-text writes it so, fillers kept. In most lines put one or two mistakes real recognition makes in ${name}: ${MISTAKES[lang] ?? "words split or merged, similar-sounding words, names heard as ordinary words"}. Leave about one line in four without mistakes. The mistakes must be ones a recogniser really makes (sounds alike), not random typos.
- errors: each mistake in heard, as {heard: the wrong words exactly as they appear in heard, meant: the right words}. Empty when there is none.
Use names of people and places now and then. Topics today: ${topics}.`,
    user: `Write ${count} lines in ${name} (${lang}).`,
  };
}

/** The lines Sonnet wrote, as far as they are usable. */
function usableLines(out: { lines: TestLine[] } | null, count: number): TestLine[] {
  return (out?.lines ?? []).filter((l) => typeof l.heard === "string" && l.heard.trim() && typeof l.meant === "string" && l.meant.trim() && l.heard.length <= 400).slice(0, count);
}

/** Our real translation, the way captions get it (half the lines whole-sentence, half as a final phrase). */
async function translate(line: TestLine, source: string, target: string, n: number): Promise<string | null> {
  const signal = AbortSignal.timeout(TRANSLATE_MS);
  if (n % 2 === 0) return refine({ source: line.heard, sourceLang: source, targetLang: target, speaker: "A", context: [], glossary: {}, signal });
  const out = await phraseTranslate({ phrase: line.heard, before: "", shown: "", final: true, sourceLang: source, targetLang: target, context: [], signal });
  return out || null;
}

/** Opus grades one language's translations. */
function gradeAsk(lang: string, items: Item[]): Ask {
  const name = langInfo(lang).name;
  const langs = PHRASEBOOK_LANGS.map((l) => `${l} = ${langInfo(l).name}`).join(", ");
  const list = items.map((it) => ({
    n: it.n,
    target: `${it.target} = ${langInfo(it.target).name}`,
    meant: it.line.meant,
    heard: it.line.heard,
    known_mistakes: it.line.errors,
    translation: it.translation ?? "(no translation came back)",
  }));
  return {
    id: lang,
    model: "claude-opus-5-5",
    effort: "medium",
    schema: gradeSchema,
    system: `You check a live speech translator. Each item is something said in ${name}: what the person meant, what speech-to-text heard (with its mistakes), and the subtitle our translator wrote from what was heard.

results: one per item. pass is true when a native reader of the target language would understand from the subtitle what the person MEANT, in natural wording, with nothing important lost or added. A subtitle that keeps a recognition mistake which the sentence made clear (the meant word was obvious from the rest) fails with problem "mishearing"; one that keeps a mistake nobody could have repaired still passes if the rest is right. problem: "none" when it passes; else "mishearing", "expression" (an idiom, slang or set phrase translated word for word or wrongly), "meaning", "grammar" or "other".

From the FAILED items only (leave the lists empty when everything passed):
- misheard: pairs {heard, meant} that would have let the translator repair the mistake: heard exactly as speech-to-text wrote it (one to three words, as in the item), meant as it should be. Only confusions a recogniser really makes in ${name} again and again (similar sounds), never one-off guesses, and never where the heard words are also common correct words in a way that would mislead (a hint is only used when the sentence makes no sense as heard).
- terms: up to ${MAX_TERMS_PER_DAY} words or names speech recognition should be told about so it writes them right next time (correct spelling, in ${name}): names, places, slang. Not ordinary words.
- entries: up to ${MAX_ENTRIES_PER_DAY} phrasebook entries for ${name} expressions that came out wrong (an idiom, slang or set phrase), so the translator gets them right next time. Only real, current, widely used expressions.

${RULES}`,
    user: `<language>${lang} = ${name}</language>\n<languages_for_eq>${langs}</languages_for_eq>\n<items>${JSON.stringify(list)}</items>`,
  };
}

const reportsSchema = {
  type: "object",
  additionalProperties: false,
  required: ["misheard", "terms"],
  properties: {
    misheard: { type: "array", items: { type: "object", additionalProperties: false, required: ["heard", "meant"], properties: { heard: { type: "string" }, meant: { type: "string" } } } },
    terms: { type: "array", items: { type: "string" } },
  },
} as const;

/** Opus reads the lines people reported in one language and names what recognition misheard. */
function reportsAsk(lang: string, lines: { source: string; translation: string }[]): Ask {
  const name = langInfo(lang).name;
  return {
    id: lang,
    model: "claude-opus-5-5",
    effort: "medium",
    schema: reportsSchema,
    system: `People using a live speech translator marked these subtitles as wrong. Each item is what speech-to-text heard in ${name} (source) and the subtitle the reader saw (translation). Often the subtitle is wrong because speech-to-text wrote a similar-sounding word in place of the one that was said (in Turkish "iğne", needle, for "yine", again).

- misheard: pairs {heard, meant} for words in a source line that are clearly such a mistake: heard exactly as written in the source (one to three words), meant as the word that was almost certainly said. Only where the sentence makes no sense with the heard word and clear sense with a similar-sounding one. Never guesses, never style or translation problems. An empty list is the usual answer.
- terms: up to ${MAX_TERMS_PER_DAY} names, places or slang words in the sources that speech recognition should be told about (correct spelling, in ${name}). Not ordinary words.`,
    user: `<language>${lang} = ${name}</language>\n<items>${JSON.stringify(lines)}</items>`,
  };
}

/** Do at most `limit` at once. */
async function pool<T, R>(xs: T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(xs.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, xs.length) }, async () => {
      while (next < xs.length) {
        const i = next++;
        out[i] = await fn(xs[i]);
      }
    }),
  );
  return out;
}

let running = false;

/** One day's self-test in every app language. One run at a time; never throws for one language. */
export async function runSelfTest(opts: { langs?: string[]; now?: number } = {}): Promise<SelfTestSummary | null> {
  if (running) return null;
  running = true;
  const started = Date.now();
  const now = opts.now ?? Date.now();
  const day = Math.floor(now / DAY_MS);
  const today = new Date(now).toISOString().slice(0, 10);
  const client = new Anthropic();
  const h = loadHints();
  const summary: SelfTestSummary = { pairs: {}, misheard: 0, terms: 0, entries: 0 };
  try {
    const langs = opts.langs ?? PHRASEBOOK_LANGS;
    // Sonnet's lines and Opus's grades go in one batch each, for every language at once, at half
    // price (server/batch.ts). `run` names this run, so a restart mid-run reuses its batches.
    const run = h.lastRun ?? "first";
    const langFailed = (lang: string, error: string) => log("selftest_lang_failed", { lang, error });
    const written = await askAll<{ lines: TestLine[] }>(client, `selftest-lines:${run}`, langs.map((lang) => linesAsk(lang, LINES[lang] ?? LINES_OTHER, day)));
    // Our real translators, live (as captions get them), a language at a time.
    const itemsBy = new Map<string, Item[]>();
    for (const lang of langs) {
      const w = written.get(lang);
      if (!w) continue;
      if (!w.ok) {
        langFailed(lang, w.error);
        continue;
      }
      const lines = usableLines(w.value, LINES[lang] ?? LINES_OTHER);
      const jobs: Omit<Item, "translation">[] = [];
      lines.forEach((line, i) => targetsFor(lang, i, day).forEach((target) => jobs.push({ n: jobs.length, line, target })));
      const items: Item[] = await pool(jobs, 4, async (j) => ({ ...j, translation: await translate(j.line, lang, j.target, j.n).catch(() => null) }));
      if (items.length) itemsBy.set(lang, items);
    }
    const graded = await askAll<Graded>(client, `selftest-grade:${run}`, [...itemsBy].map(([lang, items]) => gradeAsk(lang, items)));
    for (const [lang, items] of itemsBy) {
      try {
        const answer = graded.get(lang);
        if (answer && !answer.ok) {
          langFailed(lang, answer.error);
          continue;
        }
        const g = answer?.value;
        if (!g) continue;
        const failed = new Set<number>();
        for (const r of g.results ?? []) {
          const it = items.find((x) => x.n === r.n);
          if (!it) continue;
          const key = `${lang}>${it.target}`;
          const p = (summary.pairs[key] ??= { n: 0, pass: 0 });
          p.n++;
          if (r.pass) p.pass++;
          else failed.add(r.n);
        }
        if (!failed.size) continue;
        // A pair is kept only if its words really were heard in a line that failed.
        const failedHeard = items.filter((it) => failed.has(it.n)).map((it) => it.line.heard);
        const pairs = (g.misheard ?? [])
          .filter((m) => typeof m.heard === "string" && typeof m.meant === "string" && m.heard.trim().split(/\s+/).length <= 3 && failedHeard.some((t) => hasWords(t, m.heard, lang)))
          .slice(0, MAX_PAIRS_PER_DAY);
        const terms = (g.terms ?? []).filter((t) => typeof t === "string").slice(0, MAX_TERMS_PER_DAY);
        const added = addHints(h, lang, pairs, terms, today);
        summary.misheard += added.misheard;
        summary.terms += added.terms;
        summary.entries += addEntries(lang, (g.entries ?? []).slice(0, MAX_ENTRIES_PER_DAY));
      } catch (err) {
        langFailed(lang, String(err));
      }
    }
    // Lines people reported with "Not right?" since the last run: what did speech recognition
    // mishear in them? Those sound-alike pairs join the memory the translator repairs from.
    try {
      const fresh = recent("reports", 300).filter((r) => typeof r.ts === "string" && typeof r.source === "string" && (!h.reportsSeen || String(r.ts) > h.reportsSeen));
      const byLang = new Map<string, { source: string; translation: string }[]>();
      for (const r of fresh) {
        const lang = baseLang(String(r.from ?? ""));
        if (!lang) continue;
        const list = byLang.get(lang) ?? [];
        if (list.length < 30) list.push({ source: String(r.source).slice(0, 600), translation: String(r.translation ?? "").slice(0, 600) });
        byLang.set(lang, list);
      }
      if (byLang.size) {
        const studied = await askAll<{ misheard: { heard: string; meant: string }[]; terms: string[] }>(client, `selftest-reports:${run}`, [...byLang].map(([lang, lines]) => reportsAsk(lang, lines)));
        for (const [lang, lines] of byLang) {
          const a = studied.get(lang);
          if (!a?.ok || !a.value) continue;
          const pairs = (a.value.misheard ?? []).filter((m) => typeof m.heard === "string" && typeof m.meant === "string" && m.heard.trim().split(/\s+/).length <= 3 && lines.some((l) => hasWords(l.source, m.heard, lang))).slice(0, MAX_PAIRS_PER_DAY);
          const added = addHints(h, lang, pairs, (a.value.terms ?? []).filter((t) => typeof t === "string").slice(0, MAX_TERMS_PER_DAY), today);
          summary.misheard += added.misheard;
          summary.terms += added.terms;
        }
        h.reportsSeen = fresh.map((r) => String(r.ts)).sort().at(-1) ?? h.reportsSeen;
        log("selftest_reports", { lines: fresh.length, langs: byLang.size });
      }
    } catch (err) {
      log("selftest_reports_failed", { error: String(err) });
    }
    h.lastRun = new Date(now).toISOString();
    // Pass rates only, the last 30 days: how translation is doing over time.
    const rates = Object.fromEntries(Object.entries(summary.pairs).map(([k, v]) => [k, `${v.pass}/${v.n}`]));
    h.runs = [...(h.runs ?? []), { date: today, pairs: rates }].slice(-30);
    await saveHints(h);
    if (summary.entries) await savePhrasebook();
    const total = Object.values(summary.pairs).reduce((a, p) => ({ n: a.n + p.n, pass: a.pass + p.pass }), { n: 0, pass: 0 });
    log("selftest_run", {
      ms: Date.now() - started,
      lines: total.n,
      passRate: total.n ? Math.round((total.pass / total.n) * 100) / 100 : null,
      pairs: Object.fromEntries(Object.entries(summary.pairs).map(([k, v]) => [k, Math.round((v.pass / v.n) * 100) / 100])),
      misheardAdded: summary.misheard,
      termsAdded: summary.terms,
      entriesAdded: summary.entries,
    });
    return summary;
  } finally {
    running = false;
  }
}
