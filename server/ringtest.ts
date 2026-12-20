import { randomBytes, randomInt } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { apnsConfigured, sendApns } from "./apns";
import { log } from "./log";
import { forgetVoip, limited, readBody, voipRegistration } from "./push";
import { validDevice } from "./usage";

/**
 * "Test my ringing" (Me > Incoming calls, in every iPhone app): a few seconds after the tap, the phone is sent
 * a VoIP push exactly like a real ring, for a made-up room, so the person can lock the phone and
 * see whether a call would really ring it. The app shows it as an incoming call that stops by
 * itself, and sends its delivery receipt (POST /api/ring/delivered) like for a real ring. The Me
 * page asks how it went (GET /api/push/voip/test/<id>).
 *
 * Kept in memory only, for a few minutes. The test id (known to the Me page) and the test token
 * (carried by the push, known to the phone's call screen) are separate random values.
 *
 * Anyone's phone may test, so each phone may ring itself only a few times in a while (counted by
 * its device id and by its VoIP token, so changing one alone doesn't get round it), on top of the
 * per-address limit every push route has. A test that can't ring (not registered, notifications
 * off) sends nothing and isn't counted.
 */
export type TestState = "waiting" | "sent" | "rang" | "failed";
/**
 * Why it didn't ring: "notifications" (this phone's notifications aren't registered, so calls
 * don't ring it), "unregistered" (no call registration from this phone yet), "refused" (the
 * push service turned the phone's address down), "not-shown" (the phone got it but its call
 * screen didn't show it), "no-answer" (sent, but the phone never said it arrived), "off" (the
 * server can't send to iPhones yet), "error" (anything else: try again later). A phone that has
 * tested too often is answered 429 instead (the app says "try again in a few minutes").
 */
export type TestReason = "notifications" | "unregistered" | "refused" | "not-shown" | "no-answer" | "off" | "error";
type Test = { id: string; token: string; voip: string; state: TestState; reason?: TestReason; at: number };

/** How long after the tap the push is sent: time to lock the phone. */
let DELAY_MS = 4_000;
/** The phone rings for 15 s; its receipt comes at the start. Without one by then, it didn't arrive. */
let ANSWER_MS = 20_000;
const KEEP_MS = 5 * 60_000;
const MAX_TESTS = 500;
/** Each phone: at most this many test rings in this long. */
let LIMIT_N = 5;
let LIMIT_MS = 10 * 60_000;
/** When each phone's recent test rings went, by "device:<id>" and by "voip:<token>". */
const rung = new Map<string, number[]>();
const DEFAULT_NAME = "Simpatico test call";

const tests = new Map<string, Test>();
const byToken = new Map<string, string>();
const VOIP = /^[0-9a-f]{64,200}$/i;

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function prune(now: number) {
  for (const [id, t] of tests) {
    if (now - t.at < KEEP_MS && tests.size <= MAX_TESTS) break;
    tests.delete(id);
    byToken.delete(t.token);
  }
}

/** A room code like a real one: 10 of a-z and 0-9. */
function fakeRoom(): string {
  const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < 10; i++) s += abc[randomInt(abc.length)];
  return s;
}

/** This phone has rung itself LIMIT_N times in the last LIMIT_MS (by either key). */
function tooOften(keys: string[], now: number): boolean {
  if (rung.size > 5_000) for (const [k, v] of rung) if (!v.some((at) => now - at < LIMIT_MS)) rung.delete(k);
  return keys.some((k) => (rung.get(k) ?? []).filter((at) => now - at < LIMIT_MS).length >= LIMIT_N);
}
function count(keys: string[], now: number) {
  for (const k of keys) rung.set(k, [...(rung.get(k) ?? []).filter((at) => now - at < LIMIT_MS), now]);
}

function fail(t: Test, reason: TestReason) {
  t.state = "failed";
  t.reason = reason;
  log("voip_test", { result: reason });
}

/**
 * POST /api/push/voip/test { device, token, name } (what the app sends to /api/push/voip, plus
 * the call's name in the phone's language, at most 60 characters). Answers { ok, id, state,
 * reason? }; the push goes DELAY_MS later.
 */
export async function voipTestRoute(req: IncomingMessage, res: ServerResponse) {
  if (limited(req)) return json(res, 429, { error: "slow-down" });
  const b = (await readBody(req, 2048)) as { device?: unknown; token?: unknown; name?: unknown } | null;
  const token = typeof b?.token === "string" && VOIP.test(b.token) ? b.token.toLowerCase() : null;
  const name = b?.name === undefined ? "" : typeof b.name === "string" && b.name.length <= 60 ? b.name.replace(/[\u0000-\u001f<>]/g, "").trim() : null;
  if (!token || !validDevice(b?.device) || name === null) return json(res, 400, { error: "bad-request" });
  const now = Date.now();
  prune(now);
  // One test at a time per phone: a second tap follows the one under way.
  for (const t of tests.values()) if (t.voip === token && (t.state === "waiting" || t.state === "sent")) return json(res, 200, { ok: true, id: t.id, state: t.state });
  const reg = voipRegistration(token);
  const keys = [`device:${String(b?.device)}`, `voip:${token}`];
  if (apnsConfigured() && reg === "linked") {
    if (tooOften(keys, now)) {
      log("voip_test", { result: "limit" });
      return json(res, 429, { error: "slow-down", reason: "limit" });
    }
    count(keys, now);
  }
  const t: Test = { id: randomBytes(16).toString("base64url"), token: randomBytes(18).toString("base64url"), voip: token, state: "waiting", at: now };
  tests.set(t.id, t);
  byToken.set(t.token, t.id);
  if (!apnsConfigured()) fail(t, "off");
  else if (!reg) fail(t, "unregistered");
  else if (reg === "unlinked") fail(t, "notifications");
  else {
    const payload = { kind: "test", room: fakeRoom(), name: name || DEFAULT_NAME, token: t.token };
    setTimeout(() => {
      // The same options as a real ring (server/push.ts).
      void sendApns(token, payload, { voip: true, ttl: 30 }).then((r) => {
        if (r.kind === "ok") {
          if (t.state === "waiting") t.state = "sent";
          log("voip_test", { result: "sent" });
          setTimeout(() => t.state === "sent" && fail(t, "no-answer"), ANSWER_MS).unref();
          return;
        }
        // Gone: a dead address. Forgotten now, so it can't silently swallow real calls either.
        if (r.kind === "gone") {
          forgetVoip(token);
          return fail(t, "refused");
        }
        fail(t, "error");
      });
    }, DELAY_MS).unref();
  }
  return json(res, 200, { ok: true, id: t.id, state: t.state, ...(t.reason ? { reason: t.reason } : {}) });
}

/** GET /api/push/voip/test/<id>: { state, reason? }, or 404 once it's forgotten. */
export function voipTestState(id: string, res: ServerResponse) {
  prune(Date.now());
  const t = tests.get(id);
  if (!t) return json(res, 404, { error: "not-found" });
  return json(res, 200, { state: t.state, ...(t.reason ? { reason: t.reason } : {}) });
}

/**
 * A delivery receipt (POST /api/ring/delivered) for a test push? True if `token` is a test's (it
 * is then dealt with here). A receipt after "no-answer" still counts: the phone did ring.
 */
export function testDelivered(token: string, voip: string, shown: boolean): boolean {
  const id = byToken.get(token);
  const t = id ? tests.get(id) : undefined;
  if (!t) return false;
  if (t.voip !== voip.toLowerCase() || t.state === "rang") return true;
  if (shown) {
    t.state = "rang";
    t.reason = undefined;
    log("voip_test", { result: "rang" });
  } else fail(t, "not-shown");
  return true;
}

/** Tests only. */
export function voipTestTimesForTests(delayMs: number, answerMs: number, limit?: { n: number; ms: number }) {
  DELAY_MS = delayMs;
  ANSWER_MS = answerMs;
  if (limit) {
    LIMIT_N = limit.n;
    LIMIT_MS = limit.ms;
  }
  rung.clear();
}
