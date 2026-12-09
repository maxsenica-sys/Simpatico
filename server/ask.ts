import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isBlocked } from "./blocks";
import { log } from "./log";
import { cardOwner, limited, notifyAnswer, notifyAsk, readBody, wasSeated } from "./push";
import { validDevice } from "./usage";

/**
 * "Are you free?": instead of ringing someone, a person sends a light question to the other
 * person of a room they share, who answers with one tap ("Yes, call me", "In 10 minutes",
 * "Not now"), from the notification or from the app. This keeps, in memory only:
 *  - the one open question per room: who asked (their seat id), the asker's name (shown to the
 *    other person) and the name the asker knows the other person by (shown back to the asker
 *    with the answer), when, and the answer once there is one;
 *  - a one-time token, so the answer can come straight from a notification's buttons;
 *  - when each room and each phone last asked, to keep it light (rate limits).
 * Nothing is written to disk, nothing about a conversation is involved, and a question is
 * forgotten after half an hour, or as soon as the two are in a call together.
 */
export type AskReply = "yes" | "later" | "no";
export type Ask = { from: string; name: string; to: string; at: number; token: string; reply: AskReply | null; repliedAt: number };

/** A question (and its answer) lasts this long. */
export const ASK_MS = 30 * 60_000;
/** One question per room this often. */
const ROOM_GAP_MS = 2 * 60_000;
/** And at most this many questions an hour from one phone. */
const PER_HOUR = 6;
const HOUR = 60 * 60_000;

/**
 * Tests only: a shorter gap between two questions in one room, so the end-to-end test can ask
 * three times in a row (test/e2e-ask.mjs). Never set in production; unset means two minutes.
 */
function roomGap(): number {
  const v = process.env.ASK_TEST_GAP_MS;
  const t = v ? Number(v) : NaN;
  return Number.isFinite(t) && t >= 0 ? t : ROOM_GAP_MS;
}

const asks = new Map<string, Ask>();
const byToken = new Map<string, string>();
const lastInRoom = new Map<string, number>();
const byPhone = new Map<string, number[]>();

function drop(code: string) {
  const a = asks.get(code);
  if (a) byToken.delete(a.token);
  asks.delete(code);
}

/**
 * May `phone` (a device id, or the address it came from) ask in room `code` now? Null when it
 * may; otherwise why not. Counts the question when it may.
 */
export function askAllowed(code: string, phone: string, now = Date.now()): null | "too-soon" | "too-many" {
  if (now - (lastInRoom.get(code) ?? -Infinity) < roomGap()) return "too-soon";
  const recent = (byPhone.get(phone) ?? []).filter((t) => now - t < HOUR);
  if (recent.length >= PER_HOUR) return "too-many";
  recent.push(now);
  byPhone.set(phone, recent);
  lastInRoom.set(code, now);
  if (byPhone.size > 20_000) for (const [k, v] of byPhone) if (!v.some((t) => now - t < HOUR)) byPhone.delete(k);
  if (lastInRoom.size > 20_000) for (const [k, t] of lastInRoom) if (now - t > ROOM_GAP_MS) lastInRoom.delete(k);
  return null;
}

/** `from` asks the other person of room `code`. A newer question replaces an older one. */
export function askStart(code: string, from: string, name: string, to: string, now = Date.now()): Ask {
  drop(code);
  const ask: Ask = { from, name, to, at: now, token: randomBytes(18).toString("base64url"), reply: null, repliedAt: 0 };
  asks.set(code, ask);
  byToken.set(ask.token, code);
  if (asks.size > 20_000) for (const [c, a] of asks) if (now - a.at > ASK_MS) drop(c);
  return ask;
}

/** The question in this room, if it is still open or recently answered. */
export function askIn(code: string, now = Date.now()): Ask | null {
  const a = asks.get(code);
  if (!a) return null;
  if (now - a.at > ASK_MS) {
    drop(code);
    return null;
  }
  return a;
}

/**
 * The answer, from the token the question carried. Once only: a token already answered, replaced
 * by a newer question, or older than half an hour is "gone" and changes nothing.
 */
export function askAnswer(token: string, reply: AskReply, now = Date.now()): { code: string; ask: Ask } | "gone" {
  const code = byToken.get(token);
  const ask = code ? askIn(code, now) : null;
  if (!code || !ask || ask.token !== token || ask.reply) return "gone";
  ask.reply = reply;
  ask.repliedAt = now;
  return { code, ask };
}

/**
 * The two are in the room together (they are talking now): the question is done. With `open`,
 * only a question nobody has answered yet goes (one of them is calling instead of waiting for it).
 */
export function askEnd(code: string, open = false) {
  const a = asks.get(code);
  if (a && (!open || !a.reply)) drop(code);
}

const CODE = /^[a-z0-9]{10}$/;
const SEAT_ID = /^[\w-]{8,64}$/;

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

/** A name as a phone sent it: one line, no markup, at most 40 characters. */
function cleanName(x: unknown): string {
  return typeof x === "string" ? x.replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 40) : "";
}

/**
 * May `seat` ask in room `code`? Two people's private room (nobody owns it): its code is known
 * only to their two phones, so either may. A call card: only someone who has really been in it,
 * asking its owner; never the owner, whose question would go to everyone who has called the card.
 * Nobody the room is closed to (blocked).
 */
export function mayAsk(code: string, seat: string): boolean {
  const owner = cardOwner(code);
  if (owner && (owner === seat || !wasSeated(code, seat))) return false;
  return !isBlocked(code, seat);
}

/** Is `seat` the one a question from `asker` in room `code` is for? The other person of a private room; a card's owner. */
export function mayBeAsked(code: string, asker: string, seat: string): boolean {
  if (!seat || seat === asker) return false;
  const owner = cardOwner(code);
  return !owner || owner === seat;
}

/**
 * For /api/waiting: what `seat` may see of room `code`'s question. Whoever asked: their question
 * and its answer ("answers"). The one it is for, while nobody has answered: who asks, and the
 * token to answer with ("asks"). Anyone else: nothing.
 */
export function askFor(code: string, seat: string, now = Date.now()): { answer?: { at: number; reply: AskReply | null }; ask?: { name: string; token: string; at: number } } | null {
  if (!SEAT_ID.test(seat)) return null;
  const a = askIn(code, now);
  if (!a) return null;
  if (seat === a.from) return { answer: { at: a.at, reply: a.reply } };
  if (!a.reply && mayBeAsked(code, a.from, seat)) return { ask: { name: a.name, token: a.token, at: a.at } };
  return null;
}

/**
 * POST /api/ask { room, seat, name, to, device }: "Are you free?" instead of ringing. `name` is
 * the asker's own (shown to the other person), `to` the name they know the other person by (shown
 * back to them with the answer). Light by design: one question per room every two minutes, a few
 * an hour from one phone. The other person is told by notification (server/push.ts notifyAsk)
 * and, with the app open, by /api/waiting ("asks"). Names are kept in memory only, never logged.
 */
export async function askRoute(req: IncomingMessage, res: ServerResponse) {
  if (limited(req)) return json(res, 429, { error: "slow-down" });
  const b = (await readBody(req, 2048)) as { room?: unknown; seat?: unknown; name?: unknown; to?: unknown; device?: unknown } | null;
  const name = cleanName(b?.name);
  if (typeof b?.room !== "string" || !CODE.test(b.room) || typeof b.seat !== "string" || !SEAT_ID.test(b.seat) || !name) return json(res, 400, { error: "bad-request" });
  const code = b.room;
  const seat = b.seat;
  if (!mayAsk(code, seat)) return json(res, 403, { error: "not-allowed" });
  const phone = validDevice(b.device) ? `d:${b.device}` : `ip:${String(req.headers["fly-client-ip"] ?? req.socket?.remoteAddress ?? "?")}`;
  const why = askAllowed(code, phone);
  if (why) return json(res, 429, { error: why });
  const ask = askStart(code, seat, name, cleanName(b.to));
  const phones = notifyAsk(code, seat, name, ask.token);
  log("ask", { phones });
  return json(res, 201, { ok: true, until: ask.at + ASK_MS });
}

/**
 * POST /api/ask/reply { token, reply: "yes" | "later" | "no" }: the answer, from the
 * notification's buttons or the app's card, with the one-time token the question carried.
 * Recorded once; the asker is told by notification (server/push.ts notifyAnswer) and, with the
 * app open, by /api/waiting ("answers"). A token already used or out of date: 410, nothing changes.
 */
export async function askReplyRoute(req: IncomingMessage, res: ServerResponse) {
  if (limited(req)) return json(res, 429, { error: "slow-down" });
  const b = (await readBody(req, 2048)) as { token?: unknown; reply?: unknown } | null;
  const reply = b?.reply === "yes" || b?.reply === "later" || b?.reply === "no" ? b.reply : null;
  if (!reply || typeof b?.token !== "string" || !b.token || b.token.length > 64) return json(res, 400, { error: "bad-request" });
  const r = askAnswer(b.token, reply);
  if (r === "gone") return json(res, 410, { error: "gone" });
  const phones = notifyAnswer(r.code, r.ask.from, r.ask.to, reply);
  log("ask_answered", { reply, phones });
  return json(res, 200, { ok: true });
}

/** Tests only. */
export function resetAsksForTests() {
  asks.clear();
  byToken.clear();
  lastInRoom.clear();
  byPhone.clear();
}
