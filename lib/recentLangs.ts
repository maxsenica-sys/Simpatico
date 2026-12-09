import { baseLang } from "@/shared/lang";
import { LANGUAGES } from "@/shared/languages";
import { loadRecent } from "./recent";

/**
 * The languages this phone was last used with, newest first: what a language list offers at its
 * top ("Recently used"), ahead of every language in alphabetical order. Kept on the phone only.
 *
 * A short list on purpose: three is what a person actually switches between; more, and the top of
 * the list is a second list to read through.
 */
const KEY = "talk.recentLangs";
export const RECENT_LANGS = 3;
const known = new Set(LANGUAGES.map((l) => l.code as string));

function stored(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? "[]") as unknown;
    return Array.isArray(list) ? list.filter((c): c is string => typeof c === "string" && known.has(c)) : [];
  } catch {
    return [];
  }
}

/** A language was just chosen or spoken to: it goes to the front. */
export function noteLanguage(lang: string | null | undefined): void {
  const code = baseLang(lang ?? "");
  if (!code || !known.has(code)) return;
  try {
    localStorage.setItem(KEY, JSON.stringify([code, ...stored().filter((c) => c !== code)].slice(0, 8)));
  } catch {}
}

/**
 * Up to three, newest first, without `not` (your own language, when picking someone else's).
 * Before any were chosen here, the languages of the people you have called stand in.
 */
export function recentLanguages(not?: string | null): string[] {
  const skip = baseLang(not ?? "");
  const called = loadRecent().flatMap((r) => (baseLang(r.lang) && known.has(baseLang(r.lang)!) ? [baseLang(r.lang)!] : []));
  return [...new Set([...stored(), ...called])].filter((c) => c !== skip).slice(0, RECENT_LANGS);
}

/**
 * A language's name in the language of the screen ("Turkish", "Turco", "Türkisch"), for a list the
 * reader goes through alphabetically. Falls back to its English name.
 */
export function langNameIn(code: string, ui: string, english: string): string {
  try {
    const name = new Intl.DisplayNames([ui], { type: "language" }).of(code);
    if (name && name !== code) return name.charAt(0).toLocaleUpperCase(ui) + name.slice(1);
  } catch {}
  return english;
}
