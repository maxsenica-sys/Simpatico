import { randomBytes } from "node:crypto";
import type { RingMsg, RingSent } from "../shared/protocol";

/**
 * Ringing: someone sitting alone in a call card's room or two people's private room is calling
 * whoever shares that room. This keeps, in memory only and only while they wait:
 *  - whether the call is really ringing on the other side: a phone's call screen said it is
 *    showing the ring, or the other person's open app picked the call up ("ringing");
 *  - what could be sent to their phones (pushes still on their way, VoIP pushes taken, ringing
 *    notifications taken), so that after a few seconds without a ring the caller can be told
 *    plainly that their phone didn't ring ("unreached");
 *  - a quick answer from the other person without joining ("can't talk" / "call you back soon");
 *  - a one-time token so that answer (and a phone's delivery receipt) can come straight from a push;
 *  - whether it has rung for RING_TIMEOUT_MS without an answer ("no answer", like a phone: it stops).
 * Nothing is written to disk, and a ring is forgotten when the caller leaves or someone joins.
 */
export type RingReply = "busy" | "soon";
export type Ring = {
  from: string;
  at: number;
  reply: RingReply | null;
  token: string;
  /** Pushes for this ring whose push service hasn't answered yet. */
  pending: number;
  /** Phones a VoIP push was taken for (their call screen should be ringing; no receipt yet, or an older app). */
  voip: number;
  /** Phones a ringing notification was taken for. */
  notified: number;
  /** The caller has been told "ringing"; or "unreached", and what was sent instead. */
  ringing: boolean;
  unreached: RingSent | null;
  /** Nobody answered in RING_TIMEOUT_MS: it rings nowhere any more, and the caller has been told. */
  over: boolean;
  /** The caller's name, for a missed call on a call card (server/calling.ts). Memory only. */
  name?: string;
};

const RING_MS = 3 * 60_000;
/** A call rings this long, like a phone's, then stops on every phone: "No answer" for the caller, a missed call for them. */
export const RING_TIMEOUT_MS = 40_000;
/** How long after the ring went out, with nothing confirmed, the caller is told their phone didn't ring. */
export const UNREACHED_MS = 8_000;
const rings = new Map<string, Ring>();
const byToken = new Map<string, string>();

function drop(code: string) {
  const r = rings.get(code);
  if (r) byToken.delete(r.token);
  rings.delete(code);
}

/** `seat` has just sat down alone in room `code`. */
export function ringStart(code: string, seat: string, now = Date.now()): Ring {
  drop(code);
  const ring: Ring = { from: seat, at: now, reply: null, token: randomBytes(18).toString("base64url"), pending: 0, voip: 0, notified: 0, ringing: false, unreached: null, over: false };
  rings.set(code, ring);
  byToken.set(ring.token, code);
  if (rings.size > 20_000) for (const [c, r] of rings) if (now - r.at > RING_MS) drop(c);
  return ring;
}

/** Someone joined, or the caller left: nothing is ringing in this room any more. */
export function ringEnd(code: string) {
  drop(code);
}

/** The ring in this room as it stands, whether or not the caller is still there. */
export function ringOf(code: string): Ring | null {
  return rings.get(code) ?? null;
}

/** Who is calling in this room (their seat), whether or not they are still there. */
export function ringFrom(code: string): string | null {
  return rings.get(code)?.from ?? null;
}

/** The ring in this room, if the caller (`alone`: the only seat there now) is still waiting. */
export function ringIn(code: string, alone: string | null, now = Date.now()): Ring | null {
  const r = rings.get(code);
  if (!r) return null;
  if (r.from !== alone || now - r.at > RING_MS) {
    drop(code);
    return null;
  }
  return r;
}

/** A push for this ring has gone to a phone's push service; its answer is awaited. */
export function ringSending(ring: Ring) {
  ring.pending++;
}

/** That push's answer: a VoIP push was taken, a ringing notification was taken, or nothing could be sent (null). */
export function ringSent(ring: Ring, how: "voip" | "notification" | null) {
  ring.pending = Math.max(0, ring.pending - 1);
  if (how === "voip") ring.voip++;
  else if (how === "notification") ring.notified++;
}

/** A phone that was sent a VoIP push says its call screen isn't showing it (it gets a ringing notification instead). */
export function ringNotShown(ring: Ring) {
  ring.voip = Math.max(0, ring.voip - 1);
}

/**
 * It is really ringing on the other side. True the first time (the caller is told once), and
 * never after a quick answer. It may come after "unreached" (they opened the app later).
 */
export function ringConfirmed(ring: Ring): boolean {
  if (ring.ringing || ring.reply || ring.over) return false;
  ring.ringing = true;
  return true;
}

/**
 * Should the caller be told their phone didn't ring, and what was sent instead? Only once, only
 * UNREACHED_MS after the ring went out, only when nothing confirmed it, every push has been
 * answered, and no phone took a VoIP push (its call screen may well be ringing: an app too old
 * to send receipts, or a receipt on its way). Null: not (or not yet).
 */
export function ringUnreached(ring: Ring, now = Date.now()): RingSent | null {
  if (ring.ringing || ring.reply || ring.over || ring.unreached || now - ring.at < UNREACHED_MS || ring.pending > 0 || ring.voip > 0) return null;
  ring.unreached = ring.notified > 0 ? "notification" : "none";
  return ring.unreached;
}

/** Where this ring stands for the caller now (to tell them again after their connection came back). */
export function ringNow(ring: Ring): RingMsg | null {
  if (ring.reply) return { t: "ring", state: ring.reply };
  if (ring.over) return { t: "ring", state: "no-answer" };
  if (ring.ringing) return { t: "ring", state: "ringing" };
  if (ring.unreached) return { t: "ring", state: "unreached", sent: ring.unreached };
  return null;
}

/**
 * Has this ring gone RING_TIMEOUT_MS without an answer? Then it is over (true, once): it stops
 * ringing everywhere and the caller is told "No answer". Not after a quick answer ("can't talk").
 */
export function ringTimedOut(ring: Ring, now = Date.now()): boolean {
  if (ring.over || ring.reply || now - ring.at < RING_TIMEOUT_MS) return false;
  ring.over = true;
  return true;
}

export function roomOfToken(token: string): string | null {
  return byToken.get(token) ?? null;
}

/** Tests only. */
export function resetRingsForTests() {
  rings.clear();
  byToken.clear();
}
