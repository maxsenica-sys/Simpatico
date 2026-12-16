"use client";
import { allTalks, importTalks } from "./saved";
/**
 * Moving to a new phone, or to a new Home Screen icon on the same phone (each icon has its own
 * storage on iPhone). Everything Simpatico keeps on this phone lives under "talk.*" keys:
 * profile and saved words, photo, call card, Recent with the private rooms you share with
 * people, your phone's private key and seat ids, and settings. "Copy everything" packs them
 * into one code; "Paste my data" on the other one unpacks it. Nothing goes through our server.
 */
const PREFIX = "SIMPATICO1:";
/** The compressed form, used in links (packForLink). */
const PREFIX2 = "SIMPATICO2:";
/** Per-install things that shouldn't be copied: the camera explainer and the Home Screen tip. */
const SKIP = new Set(["talk.mediaOk", "talk.a2hs"]);
const MAX_CHARS = 8_000_000;

export type MoveData = Record<string, string>;
export type MoveSummary = { name: string; people: number; words: number; photo: boolean; card: boolean };

function toB64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function fromB64(s: string): string {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

/** Everything under "talk.*" in this browser (the moved settings, profile, Recent and keys). */
function localData(): MoveData {
  const data: MoveData = {};
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith("talk.") || SKIP.has(k)) continue;
      const v = localStorage.getItem(k);
      if (v !== null) data[k] = v;
    }
  } catch {}
  return data;
}

/** What moves: the "talk.*" keys plus the saved conversations (kept in IndexedDB, lib/saved.ts). */
export type MoveBox = { data: MoveData; talks: unknown[] };

/** Gather everything, conversations included. */
export async function collect(): Promise<MoveBox> {
  let talks: unknown[] = [];
  try {
    talks = await allTalks();
  } catch {}
  return { data: localData(), talks };
}

/** The moving code (plain, for copying by hand). Without a box: settings only, at once. */
export function exportAll(box?: MoveBox): string {
  const b = box ?? { data: localData(), talks: [] };
  return PREFIX + toB64(JSON.stringify({ v: 1, at: Date.now(), data: b.data, talks: b.talks }));
}

async function squeeze(bytes: Uint8Array, how: "compress" | "decompress"): Promise<Uint8Array> {
  const stream = how === "compress" ? new CompressionStream("gzip") : new DecompressionStream("gzip");
  const out = new Response(new Blob([bytes as BlobPart]).stream().pipeThrough(stream));
  return new Uint8Array(await out.arrayBuffer());
}
function bytesToB64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Longest code put in an address (browsers take about 2 MB): the oldest conversations are left out past it. */
const MAX_LINK = 1_500_000;
/**
 * A short code for handing everything to the new address in one step: compressed, and put after
 * "#" in the link, which never leaves the phone (it is not sent to any server).
 */
export async function packForLink(box: MoveBox): Promise<string> {
  if (typeof CompressionStream === "undefined") return exportAll(box);
  const talks = [...box.talks].sort((a, b) => ((b as { startedAt?: number }).startedAt ?? 0) - ((a as { startedAt?: number }).startedAt ?? 0));
  for (let n = talks.length; ; n = Math.floor(n / 2)) {
    const json = JSON.stringify({ v: 1, at: Date.now(), data: box.data, talks: talks.slice(0, n) });
    const code = PREFIX2 + bytesToB64(await squeeze(new TextEncoder().encode(json), "compress"));
    if (code.length <= MAX_LINK || n === 0) return code;
  }
}

/** Find and check a moving code in pasted text or a link (it may arrive inside a message). */
export async function parseMove(text: string): Promise<MoveBox | null> {
  try {
    let json: string | null = null;
    const m2 = text.match(/SIMPATICO2:([\w-]+)/);
    const m1 = text.match(/SIMPATICO1:([\w-]+)/);
    if (m2 && m2[1].length <= MAX_CHARS) {
      const bin = atob(m2[1].replace(/-/g, "+").replace(/_/g, "/"));
      json = new TextDecoder().decode(await squeeze(Uint8Array.from(bin, (c) => c.charCodeAt(0)), "decompress"));
    } else if (m1 && m1[1].length <= MAX_CHARS) json = fromB64(m1[1]);
    if (!json) return null;
    const box = JSON.parse(json) as { v?: unknown; data?: unknown; talks?: unknown };
    if (box.v !== 1 || !box.data || typeof box.data !== "object") return null;
    const out: MoveData = {};
    for (const [k, v] of Object.entries(box.data as Record<string, unknown>)) {
      if (/^talk\.[\w.-]{1,80}$/.test(k) && typeof v === "string" && !SKIP.has(k)) out[k] = v;
    }
    const talks = Array.isArray(box.talks) ? box.talks : [];
    return Object.keys(out).length || talks.length ? { data: out, talks } : null;
  } catch {
    return null;
  }
}

/** True when this browser already has someone's Simpatico data (a name or a profile). */
export function hasLocalData(): boolean {
  try {
    return !!(localStorage.getItem("talk.name") || localStorage.getItem("talk.profile.v1"));
  } catch {
    return false;
  }
}

export function summarise(d: MoveData): MoveSummary {
  const json = <T,>(k: string, fallback: T): T => {
    try {
      return d[k] ? (JSON.parse(d[k]) as T) : fallback;
    } catch {
      return fallback;
    }
  };
  const profile = json<{ name?: string; words?: unknown[] }>("talk.profile.v1", {});
  const recent = json<unknown[]>("talk.recent.v1", []);
  return {
    name: (profile.name || d["talk.name"] || "").trim(),
    people: Array.isArray(recent) ? recent.length : 0,
    words: Array.isArray(profile.words) ? profile.words.length : 0,
    photo: !!d["talk.photo"],
    card: !!d["talk.mylink"],
  };
}

/**
 * Bring moved data in. The settings replace this install's (unless `keepSettings`); conversations
 * are added to the ones here, never removed.
 */
export async function applyMove(box: MoveBox, keepSettings = false): Promise<void> {
  if (!keepSettings && Object.keys(box.data).length) {
    const keep = new Set(["talk.mediaOk", "talk.a2hs"]);
    const old: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith("talk.") && !keep.has(k)) old.push(k);
    }
    for (const k of old) localStorage.removeItem(k);
    for (const [k, v] of Object.entries(box.data)) localStorage.setItem(k, v);
  }
  if (box.talks.length) await importTalks(box.talks);
}
