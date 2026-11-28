"use client";
import { KNOWN_MAX, baseLang, isSupported, type ParticipantLang } from "@/shared/lang";

const KEY = "talk.lang.v1";
const AUTO_KEY = "talk.autolang.v1";
const KNOWN_KEY = "talk.knownlangs.v1";

/**
 * "Detect my language automatically" when the person has not chosen. Off for now: recognition
 * listens for their one language, which is the most accurate. Switch to true to make it the default.
 */
export const AUTO_DETECT_BY_DEFAULT = false;

function safeGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function safeSet(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {}
}

/** First supported language from the device's preference list, as a full BCP-47 tag. */
export function detectLang(): ParticipantLang {
  const prefs = [...(navigator.languages ?? []), navigator.language].filter(Boolean);
  const tag = prefs.find((t) => isSupported(t)) ?? "en";
  return { speaks: tag, reads: tag, ui: tag };
}

/** Set once from the device, persisted, never asked again. Carries the detection setting with it. */
export function loadLang(): ParticipantLang {
  const raw = safeGet(KEY);
  if (raw) {
    try {
      const v = JSON.parse(raw) as ParticipantLang;
      if (isSupported(v.speaks) && isSupported(v.reads)) return withDetect({ speaks: v.speaks, reads: v.reads, ui: v.ui || v.reads });
    } catch {}
  }
  const detected = detectLang();
  safeSet(KEY, JSON.stringify(detected));
  return withDetect(detected);
}

/** The detection setting and the learned languages are kept apart, so an unchosen setting follows AUTO_DETECT_BY_DEFAULT. */
export function saveLang(lang: ParticipantLang) {
  safeSet(KEY, JSON.stringify({ speaks: lang.speaks, reads: lang.reads, ui: lang.ui }));
}

/** The language settings with the current detection setting and learned languages (sent when joining). */
export function withDetect(lang: ParticipantLang): ParticipantLang {
  const { auto: _auto, known: _known, ...rest } = lang;
  if (!autoDetect()) return rest;
  const main = baseLang(lang.speaks);
  return { ...rest, auto: true, known: knownLangs().filter((k) => k !== main) };
}

export function autoDetect(): boolean {
  const v = safeGet(AUTO_KEY);
  return v === "1" || (v === null && AUTO_DETECT_BY_DEFAULT);
}

export function setAutoDetect(on: boolean) {
  safeSet(AUTO_KEY, on ? "1" : "0");
}

/** Languages this phone's person was heard speaking (base codes, newest first). */
export function knownLangs(): string[] {
  try {
    const v: unknown = JSON.parse(safeGet(KNOWN_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!baseLang(x)).slice(0, KNOWN_MAX) : [];
  } catch {
    return [];
  }
}

/** A finished line was surely said in `lang`: remember it (newest first), so recognition expects it next time. */
export function noteSpoken(lang: string | undefined) {
  const b = baseLang(lang);
  if (!b || b === baseLang(loadLang().speaks)) return;
  const list = knownLangs();
  if (list[0] === b) return;
  safeSet(KNOWN_KEY, JSON.stringify([b, ...list.filter((x) => x !== b)].slice(0, KNOWN_MAX)));
}

/** The single "change" affordance on the join screen sets all three to one language. */
export function langFromChoice(code: string): ParticipantLang {
  return withDetect({ speaks: code, reads: code, ui: code });
}

/** Stable per-room seat id, so a reload (or reopened tab) rejoins the same seat. */
export function peerIdFor(room: string): string {
  const key = `talk.peer.${room}`;
  let id = safeGet(key);
  if (!id || !/^[\w-]{8,64}$/.test(id)) {
    id = crypto.randomUUID();
    safeSet(key, id);
  }
  return id;
}

export function uiCode(lang: ParticipantLang): string {
  return baseLang(lang.ui) ?? baseLang(lang.reads) ?? "en";
}
