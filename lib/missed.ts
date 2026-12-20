"use client";
/**
 * Missed calls, kept on this phone only (like Recent). The server knows, for a day and in memory
 * only, that the last ring in a room went unanswered (server/calling.ts); the home screen's
 * presence check (lib/waiting.ts) hands that over here, and from then on it is this phone's.
 *  - Recent shows "Missed call · 14:02" in red on that person's row until you next talk;
 *  - home shows "Missed call from Max" with Call back, unless the call was seen ringing here
 *    (the app open, components/IncomingCall.tsx): then it was declined by not answering, not missed.
 */
import { useEffect, useState } from "react";
import type { RecentPerson } from "./recent";

const KEY = "talk.missed.v1";
const SHOWN_KEY = "talk.ringsShown";
const KEEP = 30;
const CHANGED = "simpatico:missed";

/** `id`: when it rang, on the server's clock (one ring, the same for every phone). `at`: this phone's clock. */
export type MissedCall = { room: string; id: number; at: number; name: string; seen: boolean };

export function loadMissed(): MissedCall[] {
  try {
    const list = JSON.parse(localStorage.getItem(KEY) ?? "[]") as MissedCall[];
    return Array.isArray(list) ? list.filter((m) => m && typeof m.room === "string" && typeof m.at === "number") : [];
  } catch {
    return [];
  }
}

function save(list: MissedCall[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list.slice(-KEEP)));
  } catch {}
  window.dispatchEvent(new Event(CHANGED));
}

/** This ring was on screen here (the app open): if nobody answers it, there is nothing to tell later. */
export function noteRingShown(room: string, ringAt: number) {
  try {
    const shown = JSON.parse(sessionStorage.getItem(SHOWN_KEY) ?? "[]") as string[];
    sessionStorage.setItem(SHOWN_KEY, JSON.stringify([...shown, `${room}:${ringAt}`].slice(-30)));
  } catch {}
}

function wasShown(room: string, id: number): boolean {
  try {
    return (JSON.parse(sessionStorage.getItem(SHOWN_KEY) ?? "[]") as string[]).includes(`${room}:${id}`);
  } catch {
    return false;
  }
}

/** From the presence check: calls to this phone nobody answered (server.ts presence `missed`). */
export function noteMissedCalls(found: Record<string, { id: number; ago: number; name: string }> | undefined) {
  if (!found) return;
  const list = loadMissed();
  let changed = false;
  for (const [room, m] of Object.entries(found)) {
    if (typeof m?.id !== "number" || typeof m.ago !== "number" || list.some((x) => x.room === room && x.id === m.id)) continue;
    list.push({ room, id: m.id, at: Date.now() - Math.max(0, m.ago), name: String(m.name ?? "").slice(0, 60), seen: wasShown(room, m.id) });
    changed = true;
  }
  if (changed) save(list.sort((a, b) => a.at - b.at));
}

/** The last missed call from this person since we last talked, if any. */
export function missedFrom(person: RecentPerson, list: MissedCall[]): MissedCall | null {
  const rooms = [person.pair, person.room].filter(Boolean);
  const last = list.filter((m) => rooms.includes(m.room)).at(-1);
  return last && last.at > person.at ? last : null;
}

/** The banner was answered (Call back) or put aside. */
export function markMissedSeen(room: string) {
  const list = loadMissed();
  if (!list.some((m) => m.room === room && !m.seen)) return;
  save(list.map((m) => (m.room === room ? { ...m, seen: true } : m)));
}

/** The list, kept up to date as calls are found or seen. */
export function useMissed(): MissedCall[] {
  const [list, setList] = useState<MissedCall[]>([]);
  useEffect(() => {
    const load = () => setList(loadMissed());
    load();
    window.addEventListener(CHANGED, load);
    window.addEventListener("storage", load);
    return () => {
      window.removeEventListener(CHANGED, load);
      window.removeEventListener("storage", load);
    };
  }, []);
  return list;
}
