"use client";
/**
 * "Are you free?": instead of ringing someone you've called before, a light question they answer
 * with one tap ("Yes, call me", "In 10 minutes", "Not now"), from the notification or from the
 * app. Asked in the private room the two of you share (lib/pair.ts); the server keeps the
 * question in memory for half an hour, with the two names and the answer only (server/ask.ts).
 *
 * The app learns about questions and answers from the same check as "Waiting now"
 * (lib/waiting.ts, every 8 s while open): questions to me come back as `asks`, my own questions
 * and their answers as `answers`. The latter are kept here, so any screen can show them.
 */
import { useSyncExternalStore } from "react";
import { peerIdFor } from "./prefs";
import { loadProfile } from "./profile";
import type { RecentPerson } from "./recent";
import { deviceId } from "./usage";

export type AskReply = "yes" | "later" | "no";
/** A question to me: from `name`, in `room`, answered with `token`. */
export type AskIn = { room: string; name: string; token: string; at: number; person: RecentPerson | null };
/** My own question in a room, and its answer once there is one. */
export type MyAsk = { at: number; reply: AskReply | null };

/** The words for each answer (i18n keys). */
export const REPLY_KEY = { yes: "askYes", later: "askLater", no: "askNo" } as const;

/** A question lasts this long (the server forgets it then too). */
export const ASK_MS = 30 * 60_000;

const EMPTY: Record<string, MyAsk> = {};
let mine: Record<string, MyAsk> = EMPTY;
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

/** What the server said about my questions, by room (lib/waiting.ts). */
export function noteMyAsks(next: Record<string, MyAsk>) {
  const keys = Object.keys(next);
  const same = keys.length === Object.keys(mine).length && keys.every((k) => mine[k]?.at === next[k].at && mine[k]?.reply === next[k].reply);
  if (same) return;
  mine = keys.length ? next : EMPTY;
  emit();
}

/** My questions and their answers, by room; re-renders when one changes. */
export function useMyAsks(): Record<string, MyAsk> {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => mine,
    () => EMPTY,
  );
}

/** Ask every screen's presence check to run now (a question was just sent or answered). */
export const PRESENCE_NOW = "simpatico:presence-now";
function checkNow() {
  try {
    window.dispatchEvent(new Event(PRESENCE_NOW));
  } catch {}
}

export type AskResult = "ok" | "too-soon" | "too-many" | "failed";

/** Ask `person` "Are you free?" in our private room. */
export async function sendAsk(person: RecentPerson): Promise<AskResult> {
  const room = person.pair;
  const name = loadProfile().name.trim();
  if (!room || !name) return "failed";
  try {
    const r = await fetch("/api/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ room, seat: peerIdFor(room), name, to: person.name, device: deviceId() }),
    });
    if (r.status === 429) {
      const { error } = (await r.json().catch(() => ({}))) as { error?: string };
      return error === "too-many" ? "too-many" : "too-soon";
    }
    if (!r.ok) return "failed";
    // Shown as asked at once; the next check brings the server's own record.
    mine = { ...mine, [room]: { at: Date.now(), reply: null } };
    emit();
    checkNow();
    return "ok";
  } catch {
    return "failed";
  }
}

/** Answer a question (from the app's card). False if it is no longer open (answered, replaced, too old). */
export async function answerAsk(token: string, reply: AskReply): Promise<boolean> {
  markDone(token);
  try {
    const r = await fetch("/api/ask/reply", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token, reply }), keepalive: true });
    return r.ok;
  } catch {
    return false;
  } finally {
    checkNow();
  }
}

/** Questions answered here and answers already seen, so the same one isn't shown twice. */
const DONE_KEY = "talk.asksDone";
function list(): string[] {
  try {
    return JSON.parse(localStorage.getItem(DONE_KEY) ?? "[]") as string[];
  } catch {
    return [];
  }
}
export function isDone(key: string): boolean {
  return list().includes(key);
}
export function markDone(key: string) {
  try {
    localStorage.setItem(DONE_KEY, JSON.stringify([...list().filter((k) => k !== key), key].slice(-40)));
  } catch {}
}
