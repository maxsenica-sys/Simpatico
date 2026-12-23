import { baseLang } from "../shared/lang";

/**
 * Which language a sentence was said in, from Soniox's per-token language tags, for people who
 * switch languages mid-conversation ("Detect my language automatically").
 *
 * Accents make Soniox tag a few tokens with the wrong language now and then (a Turkish speaker's
 * English "the" tagged Turkish, a word or two of Azerbaijani in Turkish), so a stray tag must not
 * flip the sentence. The rule:
 *  - each token counts by its length in letters (a character of Chinese, Japanese, Korean or Thai
 *    counts as WIDE_WEIGHT letters: one carries about a word's worth);
 *  - the sentence stays in `current` (the language of the sentence before) unless another language
 *    has a clear majority of it (SWITCH_SHARE of the weight) AND a run of consecutive tokens in it
 *    of at least SWITCH_RUN letters (about two short words), so stray words scattered through a
 *    short sentence cannot do it even when they add up;
 *  - tokens with no tag, or a language not `allowed`, count for `current`.
 */
export const SWITCH_SHARE = 0.6;
export const SWITCH_RUN = 8;
const WIDE_WEIGHT = 3;
const WIDE = /[฀-๿぀-ヿ㐀-鿿가-힯豈-﫿]/u;
const LETTER = /[\p{L}\p{M}\p{N}]/u;

export type LangToken = { text: string; language?: string };

export function tokenWeight(text: string): number {
  let w = 0;
  for (const ch of text) {
    if (WIDE.test(ch)) w += WIDE_WEIGHT;
    else if (LETTER.test(ch)) w += 1;
  }
  return w;
}

export function sentenceLang(tokens: LangToken[], current: string, allowed: (lang: string) => boolean = () => true): string {
  const totals = new Map<string, number>();
  const runs = new Map<string, number>();
  let total = 0;
  let runLang = "";
  let run = 0;
  for (const t of tokens) {
    const w = tokenWeight(t.text);
    if (!w) continue; // spaces and punctuation neither count nor break a run
    const tagged = baseLang(t.language ?? "");
    const lang = tagged && allowed(tagged) ? tagged : current;
    totals.set(lang, (totals.get(lang) ?? 0) + w);
    total += w;
    run = lang === runLang ? run + w : w;
    runLang = lang;
    runs.set(lang, Math.max(runs.get(lang) ?? 0, run));
  }
  let best = current;
  for (const [lang, w] of totals) if (w > (totals.get(best) ?? 0)) best = lang;
  if (best === current) return current;
  const share = (totals.get(best) ?? 0) / total;
  return share >= SWITCH_SHARE && (runs.get(best) ?? 0) >= SWITCH_RUN ? best : current;
}

/**
 * What the tags alone point to: the language most of the tagged words are in (by the same
 * weights) and its share of them; null when no word is tagged with an allowed language.
 * sentenceLang keeps the language of the sentence before when in doubt; this is for telling
 * that doubt apart from "plainly the same language still".
 */
export function taggedLang(tokens: LangToken[], allowed: (lang: string) => boolean = () => true): { lang: string; share: number } | null {
  const totals = new Map<string, number>();
  let total = 0;
  for (const t of tokens) {
    const w = tokenWeight(t.text);
    const lang = baseLang(t.language ?? "");
    if (!w || !lang || !allowed(lang)) continue;
    totals.set(lang, (totals.get(lang) ?? 0) + w);
    total += w;
  }
  let best = "";
  for (const [lang, w] of totals) if (w > (totals.get(best) ?? 0)) best = lang;
  return best ? { lang: best, share: (totals.get(best) ?? 0) / total } : null;
}

/** Enough of the sentence was tagged `lang` to remember it on the phone as a language they speak. */
export function sureEnough(tokens: LangToken[], lang: string): boolean {
  return tokens.reduce((n, t) => n + (baseLang(t.language ?? "") === lang ? tokenWeight(t.text) : 0), 0) >= 12;
}
