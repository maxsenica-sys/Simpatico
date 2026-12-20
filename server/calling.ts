import type { IncomingMessage, ServerResponse } from "node:http";
import type { RingMsg } from "../shared/protocol";
import { log } from "./log";
import { cardOwner, limited, notifyRingEnded, notifyWaiting, readBody, voipAnswered, voipReceipt, wasSeated } from "./push";
import { RING_TIMEOUT_MS, ringConfirmed, ringEnd, ringFrom, ringIn, ringNotShown, ringNow, ringOf, ringSending, ringSent, ringStart, ringTimedOut, ringUnreached, roomOfToken, UNREACHED_MS, type Ring, type RingReply } from "./ring";
import { testDelivered } from "./ringtest";
import { getRoom, type Peer, type Room } from "./rooms";

/**
 * A call ringing, from the caller's side: who is calling whom, and telling the caller honestly how
 * it is going. "Calling…" until it is really ringing on the other side ("ringing": a phone's call
 * screen sent its delivery receipt, or the other person's open app picked the call up); if nothing
 * rang within a few seconds and no phone could be rung full screen, the caller is told so
 * ("unreached"), and whether a notification went instead. Quick answers ("busy", "soon") too.
 */

const CODE = /^[a-z0-9]{10}$/;
const SEAT_ID = /^[\w-]{8,64}$/;
/** A ring's one-time token (server/ring.ts makes 24 characters; under 64 accepted). */
const TOKEN = /^[\w-]{8,63}$/;
const VOIP = /^[0-9a-f]{64,200}$/i;

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

/** The one person connected to this room (they are calling whoever shares it), else null. */
export function callerOf(room: Room): string | null {
  const on = [...room.peers.values()].filter((p) => p.ws);
  return on.length === 1 ? on[0].id : null;
}

/**
 * Is `seat` someone this call is ringing for? Two people's private room: the other one. A call
 * card: its owner when a caller waits there; when the owner opens it, anyone who has been there.
 */
export function mayAnswer(code: string, caller: string, seat: string): boolean {
  if (!seat || seat === caller) return false;
  const owner = cardOwner(code);
  return !owner || owner === seat || (owner === caller && wasSeated(code, seat));
}

function sendRing(room: Room, seat: string, msg: RingMsg) {
  const ws = room.peers.get(seat)?.ws;
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  log("ring", { room: room.code, state: msg.state, ...(msg.sent ? { sent: msg.sent } : {}) });
}

/**
 * Tell the person waiting alone in `code` how their call is going: "ringing" (said once, and
 * never after a quick answer), or their quick answer.
 */
export function tellCaller(code: string, state: "ringing" | RingReply) {
  const room = getRoom(code);
  const caller = room ? callerOf(room) : null;
  const ring = room && ringIn(code, caller);
  if (!room || !caller || !ring) return;
  // Over (nobody answered in time): a late answer from a notification changes nothing.
  if (ring.over) return;
  if (state === "ringing") {
    if (!ringConfirmed(ring)) return;
  } else ring.reply = state;
  sendRing(room, caller, { t: "ring", state });
}

/**
 * `peer` just sat down alone in `room`: ring whoever shares it, and follow what becomes of each
 * phone's push. UNREACHED_MS later (or as soon as every push is answered after that), the caller
 * hears if nothing rang.
 */
export function startRing(room: Room, peer: Peer, present: Set<string>) {
  const code = room.code;
  const ring = ringStart(code, peer.id);
  ring.name = peer.name;
  notifyWaiting(code, peer.name, peer.id, present, {
    token: ring.token,
    sending: () => ringSending(ring),
    onSent: (how) => {
      ringSent(ring, how);
      checkReach(code, ring.token);
    },
  });
  setTimeout(() => checkReach(code, ring.token), UNREACHED_MS + 100).unref();
  // Calls to someone (their room, or a call card) ring like a phone's, then stop: "No answer".
  if (CODE.test(code)) setTimeout(() => checkTimeout(code, ring.token), RING_TIMEOUT_MS + 100).unref();
}

/**
 * Has ring `token` in `code` gone RING_TIMEOUT_MS without an answer? Then, once: the caller is told
 * "No answer", every phone ringing full screen stops, and it is kept as a missed call for them.
 */
export function checkTimeout(code: string, token: string, now = Date.now()) {
  const room = getRoom(code);
  const caller = room ? callerOf(room) : null;
  if (!room || !caller) return;
  const ring = ringIn(code, caller, now);
  if (!ring || ring.token !== token || !ringTimedOut(ring, now)) return;
  sendRing(room, caller, { t: "ring", state: "no-answer" });
  notifyRingEnded(code, "timeout");
  noteMissed(code, ring, now);
}

// ---------------------------------------------------------------------------------------------
// Missed calls. The phones themselves keep them (lib/missed.ts); the server only knows, in memory
// and for MISSED_MS, that the last ring in a room went unanswered, so that the phone being called
// can find out the next time it asks who is waiting (server.ts presence), even if it was off.

/** A ring the caller gave up on this soon (a call started by mistake) isn't a missed call. */
const MISSED_MIN_MS = 4_000;
const MISSED_MS = 24 * 60 * 60_000;
type Missed = { at: number; from: string; name: string };
const missed = new Map<string, Missed>();

function noteMissed(code: string, ring: Ring, now = Date.now()) {
  if (!CODE.test(code) || ring.reply || now - ring.at < MISSED_MIN_MS) return;
  missed.set(code, { at: ring.at, from: ring.from, name: ring.name ?? "" });
  if (missed.size > 20_000) for (const [c, m] of missed) if (now - m.at > MISSED_MS) missed.delete(c);
}

/**
 * For the phone of `seat` asking about room `code`: the last call there it didn't answer (`id`: when
 * it rang, on the server's clock, the same for every phone; `ago`: how long ago, for this phone's own).
 */
export function missedFor(code: string, seat: string, now = Date.now()): { id: number; ago: number; name: string } | null {
  const m = missed.get(code);
  if (!m) return null;
  if (now - m.at > MISSED_MS) {
    missed.delete(code);
    return null;
  }
  if (!mayAnswer(code, m.from, seat)) return null;
  return { id: m.at, ago: now - m.at, name: m.name };
}

/** Has ring `token` in `code` gone unanswered by every phone? Then the caller is told, once. */
export function checkReach(code: string, token: string, now = Date.now()) {
  const room = getRoom(code);
  const caller = room ? callerOf(room) : null;
  // The caller's connection is down for now: the ring is left as it is (callerGone decides).
  if (!room || !caller) return;
  const ring = ringIn(code, caller, now);
  if (!ring || ring.token !== token) return;
  const sent = ringUnreached(ring, now);
  if (sent) sendRing(room, caller, { t: "ring", state: "unreached", sent });
}

/** The caller is back on a new connection (a reload, a dropped socket): tell them again where their call stands. */
export function retellCaller(room: Room, seat: string) {
  if (ringFrom(room.code) !== seat) return;
  const ring = ringIn(room.code, callerOf(room));
  const msg = ring && ringNow(ring);
  if (msg) sendRing(room, seat, msg);
}

/** Nothing rings in this room any more (answered: `seat` joined). Phones ringing full screen stop. */
export function endRing(code: string, why: "answered" | "left", seat?: string) {
  ringEnd(code);
  // They're talking now: an earlier missed call in this room needn't be told any more.
  if (why === "answered") missed.delete(code);
  notifyRingEnded(code, why, seat);
}

/**
 * `seat` left room `code`: if they were the one calling, phones ringing full screen stop. (The
 * ring itself is left as it was: it ends by itself once the caller is gone, as it always has.)
 */
export function callerGone(code: string, seat: string) {
  if (ringFrom(code) !== seat) return;
  notifyRingEnded(code, "left");
  // Hung up before anyone answered (and not after "can't talk"): a missed call for them.
  const ring = ringOf(code);
  if (ring && !ring.over) {
    noteMissed(code, ring);
    // Once only (this is told on the socket, the beacon and the dropped connection alike).
    ring.over = true;
  }
}

/**
 * POST /api/ring/reply { reply: "busy" | "soon", room, seat } or { reply, token }: the person
 * being called answers without joining. From the app: the room and their seat (for a call card,
 * a seat that has really been there). From a notification's buttons: the one-time token it carried.
 */
export async function ringReplyRoute(req: IncomingMessage, res: ServerResponse) {
  const b = (await readBody(req, 2048)) as { room?: unknown; seat?: unknown; token?: unknown; reply?: unknown; voip?: unknown } | null;
  const reply = b?.reply === "busy" || b?.reply === "soon" ? b.reply : null;
  let code: string | null = null;
  if (typeof b?.token === "string" && b.token.length < 64) code = roomOfToken(b.token);
  else if (typeof b?.room === "string" && CODE.test(b.room) && typeof b.seat === "string" && SEAT_ID.test(b.seat)) {
    const room = getRoom(b.room);
    const ring = room && ringIn(b.room, callerOf(room));
    if (ring && mayAnswer(b.room, ring.from, b.seat)) code = b.room;
  }
  if (!reply || !code) return json(res, 200, { ok: false });
  // From the iPhone app's own call screen (Decline): that phone has stopped ringing already.
  voipAnswered(code, b?.voip);
  tellCaller(code, reply);
  return json(res, 200, { ok: true });
}

/**
 * POST /api/ring/delivered { token, voip, shown }: the iPhone app's delivery receipt, sent as soon
 * as a VoIP push of kind "ring" or "test" arrives. `token`: the one-time token the push carried;
 * `voip`: that phone's VoIP token; `shown`: its call screen took the call and is ringing. For a real
 * ring, a shown call tells the caller "ringing"; one that isn't shown gets that phone the ringing
 * notification instead. Answers { ok }: false for a ring that is over or wasn't sent to that phone.
 * Tokens are never logged.
 */
export async function ringDeliveredRoute(req: IncomingMessage, res: ServerResponse) {
  if (limited(req)) return json(res, 429, { error: "slow-down" });
  const b = (await readBody(req, 1024)) as { token?: unknown; voip?: unknown; shown?: unknown } | null;
  const token = typeof b?.token === "string" && TOKEN.test(b.token) ? b.token : null;
  const voip = typeof b?.voip === "string" && VOIP.test(b.voip) ? b.voip.toLowerCase() : null;
  if (!token || !voip || typeof b?.shown !== "boolean") return json(res, 400, { error: "bad-request" });
  const shown = b.shown;
  if (testDelivered(token, voip, shown)) return json(res, 200, { ok: true });
  const code = roomOfToken(token);
  const room = code ? getRoom(code) : undefined;
  const ring = code && room ? ringIn(code, callerOf(room)) : null;
  const got = ring ? voipReceipt(token, voip, shown) : null;
  if (!code || !ring || !got) {
    log("ring_delivered", { result: "unknown" });
    return json(res, 200, { ok: false });
  }
  log("ring_delivered", { room: code, shown: got === "shown" });
  if (got === "shown") tellCaller(code, "ringing");
  else ringNotShown(ring);
  return json(res, 200, { ok: true });
}

/**
 * GET /api/ring/state?room=&seat= — the caller only (their own seat): where their call stands,
 * with what was sent when it is "unreached" ({ state: "calling" | RingState, sent? }, or
 * { state: null } when nothing is ringing). The live news comes over the caller's socket.
 */
export function ringStateRoute(code: unknown, seat: unknown, res: ServerResponse) {
  if (typeof code !== "string" || !CODE.test(code) || typeof seat !== "string" || !SEAT_ID.test(seat)) return json(res, 400, { error: "bad-request" });
  const room = getRoom(code);
  const ring = room && ringFrom(code) === seat ? ringIn(code, callerOf(room)) : null;
  if (!ring) return json(res, 200, { state: null });
  const msg = ringNow(ring);
  return json(res, 200, msg ? { state: msg.state, ...(msg.sent ? { sent: msg.sent } : {}) } : { state: "calling" });
}
