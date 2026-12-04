import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { SEED_MISHEARD } from "./hints-seed";
import { rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { baseLang } from "../shared/lang";
import { log } from "./log";
import { dataFile } from "./store";

/**
 * What the daily self-test (server/selftest.ts) has learned about speech recognition, per
 * language: "often misheard" pairs (what speech-to-text tends to write → what was meant) and extra
 * recognition terms. Kept in /data/hints.json next to the phrasebook. Everything in it was written
 * by Claude for made-up test sentences: no words of anyone's conversation.
 *
 * The terms join each speech stream's recognition context (server/vocab.ts); a misheard pair goes
 * to the translator only when its words were just heard (like the phrasebook), so the list can
 * grow without slowing captions down.
 */
export type Misheard = { heard: string; meant: string; added: string };
export type Hints = {
  misheard: Record<string, Misheard[]>;
  terms: Record<string, { t: string; added: string }[]>;
  lastRun?: string;
  /** The newest "Not right?" report already studied for mis-hearings (its time). */
  reportsSeen?: string;
  /** Pass rates of the last 30 runs ("tr>en": "7/8"): counts only. */
  runs?: { date: string; pairs: Record<string, string> }[];
};

/** Caps per language: the oldest go first. */
export const MAX_MISHEARD = 300;
export const MAX_TERMS = 200;
/** At most this many pairs go with one sentence to the translator. */
const MAX_IN_PROMPT = 4;

const FILE = () => dataFile("hints.json");
let hints: Hints | null = null;
let mtime = 0;
let checkedAt = 0;

/** Re-read at most once a minute when the file changed (a restore, a hand edit). */
export function loadHints(): Hints {
  const now = Date.now();
  if (hints && now - checkedAt < 60_000) return hints;
  checkedAt = now;
  try {
    const f = FILE();
    if (existsSync(f)) {
      const m = statSync(f).mtimeMs;
      if (!hints || m !== mtime) {
        const raw = JSON.parse(readFileSync(f, "utf8")) as Partial<Hints>;
        hints = { misheard: raw.misheard ?? {}, terms: raw.terms ?? {}, lastRun: raw.lastRun, reportsSeen: raw.reportsSeen, runs: raw.runs };
        mtime = m;
      }
    }
  } catch (err) {
    // A bad file never breaks calls: keep the last good version.
    log("hints_load_failed", { error: String(err) });
  }
  hints ??= { misheard: {}, terms: {} };
  return hints;
}

export async function saveHints(h: Hints): Promise<void> {
  hints = h;
  mkdirSync(dirname(FILE()), { recursive: true });
  await writeFile(FILE() + ".tmp", JSON.stringify(h));
  await rename(FILE() + ".tmp", FILE());
  try {
    mtime = statSync(FILE()).mtimeMs;
  } catch {}
}

/** Recognition terms the self-test added for this language. */
export function hintTerms(lang: string): string[] {
  return (loadHints().terms[baseLang(lang) ?? lang] ?? []).map((x) => x.t);
}

/** Lower case, no apostrophes or punctuation, single spaces, padded (Turkish İ/ı handled). */
export function normWords(text: string, lang: string): string {
  return ` ${text
    .toLocaleLowerCase(baseLang(lang) === "tr" ? "tr" : undefined)
    .replace(/['’`]/g, "")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim()} `;
}

const NO_SPACES = new Set(["zh", "ja", "th"]);

/** Are the words of `phrase` in `text` (both as given), as whole words (joined scripts: anywhere)? */
export function hasWords(text: string, phrase: string, lang: string): boolean {
  const l = baseLang(lang) ?? lang;
  const h = normWords(phrase, l).trim();
  if (!h) return false;
  const t = normWords(text, l);
  return NO_SPACES.has(l) ? t.includes(h) : t.includes(` ${h} `);
}

/** The misheard pairs whose "heard" words are in `text` (whole words; joined scripts: anywhere). */
export function misheardIn(text: string, sourceLang: string): Misheard[] {
  const lang = baseLang(sourceLang) ?? sourceLang;
  // What was learnt first (the self-test, reported lines), then the built-in sound-alikes.
  const list = [...(loadHints().misheard[lang] ?? []), ...(SEED_MISHEARD[lang] ?? [])];
  if (!list.length) return [];
  const t = normWords(text, lang);
  const found: Misheard[] = [];
  for (const m of list) {
    const h = normWords(m.heard, lang).trim();
    if (!h) continue;
    const hit = NO_SPACES.has(lang) ? t.includes(h) : t.includes(` ${h} `);
    // Already said the way it was meant: nothing to repair.
    if (hit && !t.includes(normWords(m.meant, lang)) && !found.some((f) => f.heard === m.heard)) found.push(m);
    if (found.length >= MAX_IN_PROMPT) break;
  }
  return found;
}

/** For the translator: likely mis-hearings in what was just heard (empty when there are none). */
export function misheardTag(text: string, sourceLang: string): string {
  const hits = misheardIn(text, sourceLang);
  if (!hits.length) return "";
  return `<possible_mishearings>\n${hits.map((m) => `"${m.heard}" is often speech recognition's mistake for "${m.meant}"`).join("\n")}\n</possible_mishearings>`;
}

/** Add what one self-test day found (deduplicated; caps keep the newest). Returns how many were new. */
export function addHints(h: Hints, lang: string, pairs: { heard: string; meant: string }[], terms: string[], today: string): { misheard: number; terms: number } {
  const l = baseLang(lang) ?? lang;
  const mList = (h.misheard[l] ??= []);
  const tList = (h.terms[l] ??= []);
  let m = 0;
  let t = 0;
  for (const p of pairs) {
    const heard = p.heard.trim();
    const meant = p.meant.trim();
    if (!heard || !meant || heard.length > 60 || meant.length > 60) continue;
    if (normWords(heard, l) === normWords(meant, l)) continue;
    if (mList.some((x) => normWords(x.heard, l) === normWords(heard, l))) continue;
    mList.push({ heard, meant, added: today });
    m++;
  }
  for (const raw of terms) {
    const term = raw.trim();
    if (!term || term.length > 40 || /[<>"\n]/.test(term)) continue;
    if (tList.some((x) => x.t.toLocaleLowerCase() === term.toLocaleLowerCase())) continue;
    tList.push({ t: term, added: today });
    t++;
  }
  if (mList.length > MAX_MISHEARD) mList.splice(0, mList.length - MAX_MISHEARD);
  if (tList.length > MAX_TERMS) tList.splice(0, tList.length - MAX_TERMS);
  return { misheard: m, terms: t };
}
