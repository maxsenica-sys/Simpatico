"use client";
/**
 * Calls in one tap, like a phone. The Join screen (components/JoinScreen.tsx) is for the first
 * call on a phone and for people who came by a link; after that:
 *  - "call": Call on someone in Recent, Contacts or their card rings them straight from the tap,
 *    once this phone knows the person's name and has been allowed the camera and microphone;
 *  - "answer": Accept on the ring screen (components/IncomingCall.tsx) joins at once (if the
 *    phone hasn't been allowed the camera and microphone yet, it asks, then joins);
 *  - "resume": a page that reloads in the middle of a call (iOS Safari does when it is short of
 *    memory) goes back into it by itself, on the same seat, as it was (see useResumeNote).
 * Kept in this tab only (sessionStorage), and only for a moment: a tap is meant for now.
 */
import { useEffect } from "react";
import type { CallLike, CallState } from "./call";

export type JoinHow = "call" | "answer" | "resume";

/** sessionStorage: a tap that means "join this room as soon as it opens". */
const TAP_KEY = "talk.joinNow";
/** sessionStorage: the call this page is in (for coming back after a reload). */
const LIVE_KEY = "talk.callNow";
/** A tap is acted on within this long (the camera can take a while to start). */
const TAP_MS = 2 * 60_000;
/** A call is still worth going back to this long after the page last said it was in it. */
const LIVE_MS = 60_000;
const NOTE_EVERY_MS = 5_000;

function read<T>(key: string): T | null {
  try {
    const raw = sessionStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
function write(key: string, value: unknown) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
  } catch {}
}
function local(key: string): string {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

/** This phone has made a call before: it knows the person's name and has been allowed the camera and microphone. */
export function readyToCall(): boolean {
  return !!local("talk.name").trim() && !!local("talk.mediaOk");
}

/** Join `room` as soon as its page opens (`how`: calling them, or answering). */
export function joinOnArrival(room: string, how: Exclude<JoinHow, "resume">) {
  write(TAP_KEY, { room, how, at: Date.now() });
}

/**
 * Call: ring `room` straight from this tap when the phone is ready for it (else its Join screen
 * comes first, as on a first call). `go` opens the room (the router, or a full load).
 */
export function placeCall(room: string, go: (path: string) => void) {
  if (readyToCall()) joinOnArrival(room, "call");
  go(`/r/${room}`);
}

/** Answer: join `room` at once (asking for the camera and microphone first if the phone never has). */
export function answerCall(room: string, go: (path: string) => void) {
  joinOnArrival(room, "answer");
  go(`/r/${room}`);
}

type Tap = { room: string; how: JoinHow; at: number };
type Live = { room: string; at: number; audioOnly: boolean; inRoom: boolean; muted?: boolean };

/**
 * How to join `room` now that its page has opened, if at once: a tap for it, or a call this page
 * was in before it reloaded (with how it stood). Read once: a later visit to the room asks again.
 */
export function takeJoinNow(room: string): { how: JoinHow; audioOnly?: boolean; inRoom?: boolean; muted?: boolean } | null {
  const tap = read<Tap>(TAP_KEY);
  write(TAP_KEY, null);
  const live = read<Live>(LIVE_KEY);
  if (live?.room === room && Date.now() - live.at < LIVE_MS) return { how: "resume", audioOnly: live.audioOnly, inRoom: live.inRoom, muted: !!live.muted };
  if (tap?.room === room && Date.now() - tap.at < TAP_MS && (tap.how === "call" || tap.how === "answer")) return { how: tap.how };
  return null;
}

/** The call is over here (hung up, ended, or left for home): nothing to go back to after a reload. */
export function forgetLiveCall() {
  write(LIVE_KEY, null);
}

const OVER = ["ended", "gone", "full", "replaced", "unavailable", "limit"];

/**
 * The call screen's note of the call it shows, renewed every few seconds while someone is in it
 * with me, so a reload goes back into it (takeJoinNow). Gone when the call ends or the screen
 * closes (a reload doesn't close it: the page just stops).
 */
export function useResumeNote(call: CallLike, s: CallState) {
  const live = s.startedAt !== null && !OVER.includes(s.phase);
  const over = OVER.includes(s.phase);
  useEffect(() => {
    if (!live) {
      if (over) forgetLiveCall();
      return;
    }
    const note = () => {
      const st = call.getState();
      // Muted stays muted after the reload: a microphone never comes on by itself.
      write(LIVE_KEY, { room: call.info.room, at: Date.now(), audioOnly: st.audioOnly, inRoom: st.inRoom, muted: st.muted } satisfies Live);
    };
    note();
    const id = setInterval(note, NOTE_EVERY_MS);
    return () => clearInterval(id);
  }, [call, live, over, s.audioOnly, s.inRoom, s.muted]);
  useEffect(() => () => forgetLiveCall(), [call]);
}
