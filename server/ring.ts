import { randomBytes } from "node:crypto";

/**
 * Ringing: someone sitting alone in a call card's room or two people's private room is calling
 * whoever shares that room. This keeps, in memory only and only while they wait:
 *  - whether the other phone has been reached (its app saw the call, or a notification went out);
 *  - a quick answer from the other person without joining ("can't talk" / "call you back soon");
 *  - a one-time token so that answer can come straight from a notification's buttons.
 * Nothing is written to disk, and a ring is forgotten when the caller leaves or someone joins.
 */
export type RingReply = "busy" | "soon";
export type RingState = "seen" | RingReply;
type Ring = { from: string; at: number; seen: boolean; reply: RingReply | null; token: string };

const RING_MS = 3 * 60_000;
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
  const ring: Ring = { from: seat, at: now, seen: false, reply: null, token: randomBytes(18).toString("base64url") };
  rings.set(code, ring);
  byToken.set(ring.token, code);
  if (rings.size > 20_000) for (const [c, r] of rings) if (now - r.at > RING_MS) drop(c);
  return ring;
}

/** Someone joined, or the caller left: nothing is ringing in this room any more. */
export function ringEnd(code: string) {
  drop(code);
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

/** The other phone has been reached. True the first time (the caller is told once). */
export function ringSeen(ring: Ring): boolean {
  if (ring.seen) return false;
  ring.seen = true;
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
