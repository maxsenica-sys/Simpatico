// "Phone app calls" (the owner's experiment): a ring for a phone with a VoIP token goes as a VoIP
// push (and only that), a second one stops it when the ring ends, and every other phone gets
// exactly what it got before. Run: npx tsx test/voip.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { startMockApns, until } from "./mock-apns";

const DIR = mkdtempSync(join(tmpdir(), "voip-"));
process.env.DATA_DIR = DIR;
process.env.UNLOCK_CODE = "owner-code-123";
const apns = await startMockApns();
process.env.APNS_HOST = apns.url;
const p8 = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
writeFileSync(join(DIR, "apns.json"), JSON.stringify({ keyId: "ABCDE12345", p8 }));
const { pushSubscribe, pushUnsubscribe, pushVoip, notifyWaiting, notifyRingEnded, voipAnswered } = await import("../server/push");
const { unlock } = await import("../server/usage");

let ip = 0;
async function call(fn: typeof pushSubscribe, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as import("node:http").IncomingMessage;
  (req as unknown as { headers: object }).headers = { "fly-client-ip": `10.1.0.${ip++}` };
  (req as unknown as { socket: object }).socket = {};
  let status = 0;
  let text = "";
  const res = { writeHead: (s: number) => (status = s), end: (t?: string) => (text = t ?? "") } as unknown as import("node:http").ServerResponse;
  await fn(req, res);
  return { status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}
const tick = () => new Promise((r) => setTimeout(r, 30));

const OWNER = "owner-device-0000001", OTHER = "other-device-0000001";
assert.equal(unlock(OWNER, "owner-code-123"), "owner");

// The owner's iPhone (notifications token + VoIP token) and a friend's iPhone (notifications only).
// Both follow their own call cards.
const OWNER_APNS = "ab12".repeat(16), OWNER_VOIP = "ee77".repeat(16);
const FRIEND_APNS = "cd34".repeat(16), FRIEND_VOIP = "ff88".repeat(16);
const OWNER_CARD = "ownercard1", FRIEND_CARD = "friendcar1";
const OWNER_SEAT = "owner-seat-0001", FRIEND_SEAT = "friend-seat-001";
const EZGI = "ezgi-seat-0001", EZGI_2 = "ezgi-seat-0002";
const EN = "{name} is waiting for you. Tap to join.";
assert.equal((await call(pushSubscribe, { apns: OWNER_APNS, rooms: { [OWNER_CARD]: { seat: OWNER_SEAT, own: true } }, text: EN })).status, 200);
assert.equal((await call(pushSubscribe, { apns: FRIEND_APNS, rooms: { [FRIEND_CARD]: { seat: FRIEND_SEAT, own: true } }, text: EN })).status, 200);

// Only the owner's phone may turn it on.
assert.equal((await call(pushVoip, { device: OTHER, apns: FRIEND_APNS, token: FRIEND_VOIP, on: true })).status, 403);
assert.equal((await call(pushVoip, { apns: FRIEND_APNS, token: FRIEND_VOIP, on: true })).status, 403);
assert.equal((await call(pushVoip, { device: OWNER, apns: OWNER_APNS, token: "not hex", on: true })).status, 400);
assert.equal((await call(pushVoip, { device: OWNER, apns: "nope", token: OWNER_VOIP, on: true })).status, 400);
const on = await call(pushVoip, { device: OWNER, apns: OWNER_APNS, token: OWNER_VOIP.toUpperCase(), on: true });
assert.deepEqual([on.status, on.body], [200, { ok: true, on: true, linked: true }]);
const diag = () => (existsSync(join(DIR, "diag.jsonl")) ? readFileSync(join(DIR, "diag.jsonl"), "utf8") : "");
console.log("✓ only the owner's phone can turn VoIP ringing on");

// A friend's phone (no VoIP token): a ring is today's ringing notification, nothing else.
let reached = 0;
notifyWaiting(FRIEND_CARD, "Ezgi", EZGI, new Set([EZGI]), { token: "ring-friend-1", onSent: () => reached++ });
await until(() => reached === 1);
await tick();
assert.equal(apns.got.length, 1);
assert.equal(apns.got[0].path, `/3/device/${FRIEND_APNS}`);
assert.equal(apns.got[0].headers["apns-push-type"], "alert");
assert.equal(apns.got[0].headers["apns-topic"], "app.simpatico");
assert.equal((apns.got[0].body.aps as Record<string, unknown>).category, "CALL");
notifyRingEnded(FRIEND_CARD, "left");
await tick();
assert.equal(apns.got.length, 1, "no 'stop ringing' push to a phone that wasn't rung full screen");
console.log("✓ a phone without a VoIP token gets the ringing notification as before, and nothing when the ring ends");

// The owner's phone: a VoIP push, and no notification.
apns.got.length = 0;
reached = 0;
const before = Math.floor(Date.now() / 1000);
notifyWaiting(OWNER_CARD, "Ezgi", EZGI, new Set([EZGI]), { token: "ring-owner-1", onSent: () => reached++ });
await until(() => reached === 1);
await tick();
assert.equal(apns.got.length, 1, "one push");
const v = apns.got[0];
assert.equal(v.path, `/3/device/${OWNER_VOIP}`, "to the VoIP token, not the notification token");
assert.equal(v.headers["apns-push-type"], "voip");
assert.equal(v.headers["apns-topic"], "app.simpatico.voip");
assert.equal(v.headers["apns-priority"], "10");
const expires = Number(v.headers["apns-expiration"]);
assert.ok(expires >= before + 30 && expires <= before + 35, "given up after about half a minute");
assert.deepEqual(v.body, { kind: "ring", room: OWNER_CARD, name: "Ezgi", token: "ring-owner-1", video: true });
console.log("✓ the owner's phone gets a VoIP push (right token, topic, type, priority, expiry) and no notification");

// The same ring isn't sent twice; a new ring (calling again) is, right away.
notifyWaiting(OWNER_CARD, "Ezgi", EZGI, new Set([EZGI]), { token: "ring-owner-1", onSent: () => reached++ });
await tick();
assert.equal(apns.got.length, 1);
console.log("✓ one ring rings once");

// The caller hangs up: the phone is told to stop ringing.
notifyRingEnded(OWNER_CARD, "left");
await until(() => apns.got.length === 2);
assert.equal(apns.got[1].path, `/3/device/${OWNER_VOIP}`);
assert.equal(apns.got[1].headers["apns-push-type"], "voip");
assert.equal(apns.got[1].headers["apns-topic"], "app.simpatico.voip");
assert.deepEqual(apns.got[1].body, { kind: "end", room: OWNER_CARD, reason: "left" });
notifyRingEnded(OWNER_CARD, "left");
await tick();
assert.equal(apns.got.length, 2, "told once");
console.log("✓ the caller leaves: a VoIP 'stop ringing' push follows");

// Ezgi calls again: rings at once (no few-minute pause as for notifications). The owner answers on
// that phone (its seat joins): that phone is not told to stop, it's in the call.
apns.got.length = 0;
notifyWaiting(OWNER_CARD, "Ezgi", EZGI, new Set([EZGI]), { token: "ring-owner-2", onSent: () => {} });
await until(() => apns.got.length === 1);
assert.equal(apns.got[0].body.kind, "ring");
notifyRingEnded(OWNER_CARD, "answered", OWNER_SEAT);
await tick();
assert.equal(apns.got.length, 1);
// Answered somewhere else (another phone or a browser with another seat): stop ringing here.
notifyWaiting(OWNER_CARD, "Ezgi", EZGI_2, new Set([EZGI_2]), { token: "ring-owner-3", onSent: () => {} });
await until(() => apns.got.length === 2);
notifyRingEnded(OWNER_CARD, "answered", "owner-laptop-seat");
await until(() => apns.got.length === 3);
assert.deepEqual(apns.got[2].body, { kind: "end", room: OWNER_CARD, reason: "answered" });
console.log("✓ answered on that phone: no stop push; answered elsewhere: stop push");

// Declined on the phone's own call screen: it already stopped, so nothing is sent when the ring ends.
apns.got.length = 0;
notifyWaiting(OWNER_CARD, "Ezgi", EZGI, new Set([EZGI]), { token: "ring-owner-4", onSent: () => {} });
await until(() => apns.got.length === 1);
voipAnswered(OWNER_CARD, OWNER_VOIP);
notifyRingEnded(OWNER_CARD, "left");
await tick();
assert.equal(apns.got.length, 1);
console.log("✓ declined on the phone: no stop push afterwards");

// Someone waiting (not ringing): the owner's phone gets the plain notification, as before.
apns.got.length = 0;
const OWNER_PAIR3 = "ownerpair3";
assert.equal((await call(pushSubscribe, { apns: OWNER_APNS, rooms: { [OWNER_PAIR3]: { seat: "owner-pair-seat3", own: false } }, text: EN })).status, 200);
notifyWaiting(OWNER_PAIR3, "Sam", "sam-seat-000001", new Set(["sam-seat-000001", "lea-seat-000001"]));
await until(() => apns.got.length === 1);
await tick();
assert.equal(apns.got.length, 1);
assert.equal(apns.got[0].path, `/3/device/${OWNER_APNS}`);
assert.equal(apns.got[0].headers["apns-push-type"], "alert");
assert.equal((apns.got[0].body.aps as Record<string, unknown>).category, "WAIT");
console.log("✓ notices that aren't rings are untouched");

// The VoIP push can't be delivered: the ringing notification goes instead.
apns.got.length = 0;
apns.answerWith((g) => (g.headers["apns-push-type"] === "voip" ? { status: 500, reason: "InternalServerError" } : { status: 200 }));
reached = 0;
notifyWaiting(OWNER_CARD, "Ezgi", EZGI, new Set([EZGI]), { token: "ring-owner-5", onSent: () => reached++ });
await until(() => reached === 1);
await tick();
assert.deepEqual(apns.got.map((g) => [g.path, g.headers["apns-push-type"]]), [[`/3/device/${OWNER_VOIP}`, "voip"], [`/3/device/${OWNER_APNS}`, "alert"]]);
notifyRingEnded(OWNER_CARD, "left");
await tick();
assert.equal(apns.got.length, 2, "nothing to stop: it rang as a notification");
console.log("✓ a VoIP push that fails falls back to the ringing notification");

// Turned off on the phone: back to the ringing notification (after the few-minute pause notifications have).
apns.answerWith(() => ({ status: 200 }));
assert.deepEqual((await call(pushVoip, { token: OWNER_VOIP, on: false })).body, { ok: true, on: false });
apns.got.length = 0;
const { resetRingsForTests } = await import("../server/ring");
resetRingsForTests();
// A different room the owner's phone follows, so the notification pause for the card doesn't apply.
const OWNER_PAIR = "ownerpair1";
assert.equal((await call(pushSubscribe, { apns: OWNER_APNS, rooms: { [OWNER_PAIR]: { seat: "owner-pair-seat", own: false } }, text: EN })).status, 200);
notifyWaiting(OWNER_PAIR, "Max", "max-pair-seat1", new Set(["max-pair-seat1"]), { token: "ring-off-1", onSent: () => {} });
await until(() => apns.got.length === 1);
await tick();
assert.equal(apns.got.length, 1);
assert.equal(apns.got[0].path, `/3/device/${OWNER_APNS}`);
assert.equal(apns.got[0].headers["apns-push-type"], "alert");
console.log("✓ turned off: rings are notifications again");

// The app was removed (VoIP token gone): forgotten, and the notification goes instead.
assert.equal((await call(pushVoip, { device: OWNER, apns: OWNER_APNS, token: OWNER_VOIP, on: true })).status, 200);
apns.got.length = 0;
apns.answerWith((g) => (g.headers["apns-push-type"] === "voip" ? { status: 410, reason: "Unregistered" } : { status: 200 }));
notifyWaiting(OWNER_PAIR, "Max", "max-pair-seat2", new Set(["max-pair-seat2"]), { token: "ring-gone-1", onSent: () => {} });
await until(() => apns.got.length === 2);
apns.answerWith(() => ({ status: 200 }));
apns.got.length = 0;
const OWNER_PAIR2 = "ownerpair2";
assert.equal((await call(pushSubscribe, { apns: OWNER_APNS, rooms: { [OWNER_PAIR2]: { seat: "owner-pair-seat2", own: false } }, text: EN })).status, 200);
notifyWaiting(OWNER_PAIR2, "Max", "max-pair-seat3", new Set(["max-pair-seat3"]), { token: "ring-gone-2", onSent: () => {} });
await until(() => apns.got.length === 1);
await tick();
assert.deepEqual(apns.got.map((g) => g.headers["apns-push-type"]), ["alert"]);
console.log("✓ a VoIP token the service calls gone is forgotten");

// Notifications switched off on the phone: its VoIP ringing goes with them.
assert.equal((await call(pushVoip, { device: OWNER, apns: OWNER_APNS, token: OWNER_VOIP, on: true })).status, 200);
await call(pushUnsubscribe, { apns: OWNER_APNS });
await new Promise((r) => setTimeout(r, 2200));
const saved = JSON.parse(readFileSync(join(DIR, "push.json"), "utf8")) as { subs: { endpoint: string }[] };
assert.ok(!saved.subs.some((s) => s.endpoint.startsWith("voip:") || s.endpoint === `apns:${OWNER_APNS}`));
assert.ok(existsSync(join(DIR, "push.json")));
console.log("✓ turning notifications off forgets the VoIP token too");

assert.ok(diag().includes("voip_sent"), "what happened is logged");
assert.ok(![OWNER_VOIP, OWNER_APNS, "ring-owner-1"].some((x) => diag().includes(x)), "tokens are never logged");
console.log("✓ tokens are never logged");

console.log("\nVOIP TESTS PASSED");
process.exit(0);
