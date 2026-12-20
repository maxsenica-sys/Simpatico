import { baseLang } from "@/shared/lang";
import { LANGUAGES } from "@/shared/languages";

/**
 * What the language picker (components/LangPicker.tsx) lists, worked out apart from the screen so
 * it can be tested: the language chosen now and the ones used lately first, then every language
 * in alphabetical order by its name in the reader's language. With something typed in the search
 * box, only the languages whose name (in the reader's language, its own, or English) or code
 * starts with it, or has a word that does; then those that merely contain it.
 */

/** How many go in the first group, the current one included: what a person actually switches between. */
export const FIRST_MAX = 3;

export type LangChoice = { code: string; name: string; native: string };

const known = new Set(LANGUAGES.map((l) => l.code as string));

/** A language's name in the reader's language ("Turkish", "Turco", "Türkçe"), capitalised; its English name if the phone has none. */
export function nameIn(code: string, ui: string, english: string): string {
  try {
    const name = new Intl.DisplayNames([ui], { type: "language" }).of(code);
    if (name && name !== code) return name.charAt(0).toLocaleUpperCase(ui) + name.slice(1);
  } catch {}
  return english;
}

/** For matching what is typed: lower case, no accents ("Español" and "espanol" match, "Türkçe" and "turkce", "İ" and "ı" and "i"). */
export function fold(s: string): string {
  return s
    .toLocaleLowerCase("en")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/ı/g, "i")
    .trim();
}

export function langChoices(o: {
  /** The language chosen now (any form, "en-AU" too), or null. */
  value: string | null;
  /** Never listed (the other person's language, when picking your own). */
  exclude?: string | null;
  /** Lately used, newest first (lib/recentLangs.ts). */
  recent: string[];
  /** The reader's language, for the names and their order. */
  ui: string;
  /** What is typed in the search box. */
  query?: string;
}): { first: LangChoice[]; all: LangChoice[] } {
  const not = baseLang(o.exclude ?? "");
  const all = LANGUAGES.filter((l) => l.code !== not)
    .map((l) => ({ code: l.code as string, name: nameIn(l.code, o.ui, l.name), native: l.native, english: l.name }))
    .sort((a, b) => a.name.localeCompare(b.name, o.ui));
  const q = fold(o.query ?? "");
  if (q) {
    const words = (l: (typeof all)[number]) => [l.name, l.native, l.english, l.code].map(fold);
    const starts = all.filter((l) => words(l).some((w) => w.startsWith(q) || w.split(/[\s-]+/).some((p) => p.startsWith(q))));
    const contains = all.filter((l) => !starts.includes(l) && words(l).some((w) => w.includes(q)));
    return { first: [], all: [...starts, ...contains].map(strip) };
  }
  const cur = baseLang(o.value ?? "");
  const firstCodes = [...new Set([cur, ...o.recent.map((c) => baseLang(c))])].filter((c): c is NonNullable<typeof c> => !!c && c !== not && known.has(c)).slice(0, FIRST_MAX);
  const byCode = new Map(all.map((l) => [l.code, l]));
  return { first: firstCodes.flatMap((c) => (byCode.has(c) ? [strip(byCode.get(c)!)] : [])), all: all.map(strip) };
}

const strip = ({ code, name, native }: LangChoice & { english?: string }): LangChoice => ({ code, name, native });
