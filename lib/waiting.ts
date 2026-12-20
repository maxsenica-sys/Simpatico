"use client";
import { useEffect, useState } from "react";
import { peerIdFor } from "./prefs";
import { myCallCode } from "./profile";
import { loadRecent, samePerson, type RecentPerson } from "./recent";
import { isBlockedName } from "./blocks";
import { noteMyAsks, PRESENCE_NOW, type AskIn, type MyAsk } from "./ask";
import { noteMissedCalls } from "./missed";

/** `ringAt`: they are alone in the room, calling (when the ring began, to tell one ring from the next). */
export type Waiting = { name: string; room: string; person: RecentPerson | null; ringAt?: number };
/** `asks`: "Are you free?" questions waiting for my answer (lib/ask.ts). */
/** `seen`: for a private room (pair code), when the other person was last active (this phone's clock, ms): app open or call ended. */
export type Presence = { waiting: Waiting[]; active: RecentPerson[]; seen: Record<string, number>; asks: AskIn[] };

const SHOW_KEY = "talk.showActive";

/**
 * "Show when I'm active" (Me): on unless turned off. Both ways, as in most chat apps: with it off,
 * nobody sees "Active now" or "Active 5 min ago" for me, and I don't see it for anyone either.
 */
export function showActive(): boolean {
  try {
    return localStorage.getItem(SHOW_KEY) !== "0";
  } catch {
    return true;
  }
}
export function setShowActive(on: boolean) {
  try {
    if (on) localStorage.removeItem(SHOW_KEY);
    else localStorage.setItem(SHOW_KEY, "0");
  } catch {}
}

const CHECK_MS = 8_000;
const ACTIVE_MS = 20_000;

type Answer = {
  waiting: Record<string, string[]>;
  active?: Record<string, string[]>;
  seen?: Record<string, number>;
  /** Exactly how long ago (ms), up to a day and a half. */
  seenAgo?: Record<string, number>;
  ringing?: Record<string, number>;
  asks?: Record<string, { name: string; token: string; at: number }>;
  answers?: Record<string, MyAsk>;
  /** Calls to this phone nobody answered (lib/missed.ts keeps them from here on). */
  missed?: Record<string, { id: number; ago: number; name: string }>;
};

/**
 * Several parts of a screen check at once (the home screen's list, the incoming call, the
 * "Are you free?" card): the same question asked within a moment shares one request.
 */
let shared: { query: string; at: number; answer: Promise<Answer> } | null = null;
function ask(query: string): Promise<Answer> {
  const now = Date.now();
  if (shared && shared.query === query && now - shared.at < 2_500) return shared.answer;
  const answer = fetch(`/api/waiting?codes=${query}`, { cache: "no-store" }).then((r) => r.json() as Promise<Answer>);
  const mine = (shared = { query, at: now, answer });
  answer.catch(() => {
    if (shared === mine) shared = null;
  });
  return answer;
}
// A question was just sent or answered: the next check asks the server afresh. (Added before any
// screen's own listener, so it runs first; those then check at once and share one request.)
if (typeof window !== "undefined") window.addEventListener(PRESENCE_NOW, () => (shared = null));

/**
 * While the home screen is open:
 *  - "Active now": tell the people I share a private room with (lib/pair.ts) that I have the
 *    app open, and find out which of them do;
 *  - "Waiting now": who is sitting in my call card room, a card room I've talked in, or one of
 *    our private rooms, right now.
 * Only room codes this phone already holds are asked about; nothing is stored on the server.
 */
export function usePresence(recent: RecentPerson[], me: string, opts: { announce?: boolean } = {}): Presence {
  const announce = opts.announce ?? true;
  const [state, setState] = useState<Presence>({ waiting: [], active: [], seen: {}, asks: [] });
  const sig = recent.map((r) => `${r.name}|${r.room ?? ""}|${r.pair ?? ""}`).join(",");
  useEffect(() => {
    let live = true;
    let checkTimer: ReturnType<typeof setTimeout> | null = null;
    let activeTimer: ReturnType<typeof setInterval> | null = null;
    const mine = myCallCode();
    const pairs = recent.filter((r) => r.pair).map((r) => ({ code: r.pair!, seat: peerIdFor(r.pair!) }));
    const cards = [...new Set(recent.map((r) => r.room).filter((r): r is string => !!r && r !== mine))];
    const query = [`${mine}:${peerIdFor(mine)}`, ...cards.map((c) => `${c}:${peerIdFor(c)}`), ...pairs.map((p) => `${p.code}:${p.seat}`)].slice(0, 50).join(",");

    const show = showActive();
    let forgotten = false;
    const sayActive = (gone = false) => {
      if (!announce || !pairs.length) return;
      // Turned off: the server is told once to drop any trace of this phone, then nothing more.
      if (!show) {
        if (forgotten) return;
        forgotten = true;
        void fetch("/api/active", { method: "POST", body: JSON.stringify({ rooms: pairs, forget: true }), headers: { "Content-Type": "application/json" } }).catch(() => {});
        return;
      }
      if (!me && !gone) return;
      const body = JSON.stringify({ name: me, rooms: pairs, gone: gone || undefined });
      try {
        if (gone && navigator.sendBeacon?.("/api/active", new Blob([body], { type: "application/json" }))) return;
        void fetch("/api/active", { method: "POST", body, headers: { "Content-Type": "application/json" }, keepalive: gone }).catch(() => {});
      } catch {}
    };

    const check = async () => {
      if (document.visibilityState === "visible") {
        try {
          const res = await ask(query);
          const waiting: Waiting[] = [];
          for (const [room, names] of Object.entries(res.waiting)) {
            const pairPerson = recent.find((p) => p.pair === room) ?? null;
            for (const name of names) {
              if (me && samePerson(name, me) && room !== pairPerson?.pair) continue; // me, on another phone
              const person = pairPerson ?? recent.find((p) => samePerson(p.name, name)) ?? null;
              // Someone else's card: only the person we talked to there counts.
              if (room !== mine && !pairPerson && !(person && person.room === room)) continue;
              if (!waiting.some((x) => x.person ? x.person === person : samePerson(x.name, name))) waiting.push({ name: person?.name ?? name, room, person, ringAt: res.ringing?.[room] });
            }
          }
          const active = show ? recent.filter((p) => p.pair && res.active?.[p.pair]?.length) : [];
          const seen: Record<string, number> = {};
          const now = Date.now();
          if (show)
            for (const p of recent) {
              if (!p.pair || isBlockedName(p.name)) continue;
              const ago = res.seenAgo?.[p.pair] ?? (typeof res.seen?.[p.pair] === "number" ? res.seen[p.pair] * 60_000 : undefined);
              if (typeof ago === "number" && ago >= 0) seen[p.pair] = now - ago;
            }
          // "Are you free?": questions to me (from the person of that private room, or someone on my card).
          const asks: AskIn[] = [];
          for (const [room, a] of Object.entries(res.asks ?? {})) {
            const person = recent.find((p) => p.pair === room) ?? recent.find((p) => samePerson(p.name, a.name)) ?? null;
            if (room !== mine && !recent.some((p) => p.pair === room)) continue;
            asks.push({ room, name: person?.name ?? a.name, token: a.token, at: a.at, person });
          }
          noteMyAsks(res.answers ?? {});
          noteMissedCalls(Object.fromEntries(Object.entries(res.missed ?? {}).filter(([, m]) => !isBlockedName(m.name))));
          if (live) setState({ waiting: waiting.filter((w) => !isBlockedName(w.name)), active: active.filter((p) => !isBlockedName(p.name)), seen, asks: asks.filter((a) => !isBlockedName(a.name)) });
        } catch {}
      }
      if (live) checkTimer = setTimeout(check, CHECK_MS);
    };

    const start = () => {
      sayActive();
      if (activeTimer) clearInterval(activeTimer);
      activeTimer = setInterval(() => document.visibilityState === "visible" && sayActive(), ACTIVE_MS);
      if (checkTimer) clearTimeout(checkTimer);
      void check();
    };
    const onVis = () => {
      if (document.visibilityState === "visible") start();
      else sayActive(true);
    };
    // A question was just sent or answered here: check now rather than in a few seconds.
    const onNow = () => {
      if (checkTimer) clearTimeout(checkTimer);
      void check();
    };
    start();
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener(PRESENCE_NOW, onNow);
    return () => {
      live = false;
      if (checkTimer) clearTimeout(checkTimer);
      if (activeTimer) clearInterval(activeTimer);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener(PRESENCE_NOW, onNow);
      sayActive(true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig, me, announce]);
  return state;
}

/**
 * "Active N min ago" (0 to 59, to the minute), then "Active today" (this phone's own day), else
 * nothing (the list shows when they last talked). `at`: when they were last active (usePresence).
 */
export function activeLabel(at: number | undefined, now = Date.now()): { key: "activeNow" } | { key: "activeAgo"; n: number } | { key: "activeToday" } | null {
  if (typeof at !== "number") return null;
  const ms = Math.max(0, now - at);
  const min = Math.floor(ms / 60_000);
  // Under a minute since they left: still "Active now"; then "Active 1 min ago" to 59.
  if (min < 1) return { key: "activeNow" };
  if (min < 60) return { key: "activeAgo", n: min };
  const a = new Date(at);
  const b = new Date(now);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate() ? { key: "activeToday" } : null;
}

/** Sent with a call's join: "Active now" while in the call, last active when it ends (server.ts callPresence). */
export function callPresence(name: string | undefined): { name: string; rooms: { code: string; seat: string }[] } | undefined {
  if (typeof window === "undefined" || !showActive()) return undefined;
  const n = (name ?? "").trim();
  if (!n) return undefined;
  const rooms = loadRecent()
    .filter((r) => r.pair && !isBlockedName(r.name))
    .map((r) => ({ code: r.pair!, seat: peerIdFor(r.pair!) }))
    .slice(0, 50);
  return rooms.length ? { name: n, rooms } : undefined;
}

/**
 * Rings already answered or put aside on this phone (this session): "Can't talk", "Call you back
 * soon" or Accept on the incoming call (components/IncomingCall.tsx). The caller stays in the room
 * for a few seconds after a no; the home screen doesn't show them as waiting meanwhile.
 */
const RINGS_KEY = "talk.ringsAnswered";
const RING_ANSWERED = "simpatico:ring-answered";
export function ringsAnswered(): string[] {
  try {
    return JSON.parse(sessionStorage.getItem(RINGS_KEY) ?? "[]") as string[];
  } catch {
    return [];
  }
}
export function markRingAnswered(key: string) {
  try {
    sessionStorage.setItem(RINGS_KEY, JSON.stringify([...ringsAnswered(), key].slice(-30)));
  } catch {}
  window.dispatchEvent(new Event(RING_ANSWERED));
}
export const ringKey = (w: Waiting) => `${w.room}:${w.ringAt}`;

/** Who is waiting, less anyone whose ring was just answered here (kept up to date as rings are answered). */
export function useStillWaiting(waiting: Waiting[]): Waiting[] {
  const [done, setDone] = useState<string[]>([]);
  useEffect(() => {
    const load = () => setDone(ringsAnswered());
    load();
    window.addEventListener(RING_ANSWERED, load);
    return () => window.removeEventListener(RING_ANSWERED, load);
  }, []);
  return waiting.filter((w) => !w.ringAt || !done.includes(ringKey(w)));
}
