// Ringing, from the caller's side (server/calling.ts) and "Test my ringing" (server/ringtest.ts):
// "Calling…" until a phone's delivery receipt (or the other person's open app) says it is really
// ringing; "didn't ring" only when no phone could be rung full screen, saying what went instead;
// dead VoIP tokens forgotten; the test ring, how it went, and how often a phone may ask for one.
// The push service is a local stand-in.
// Run: npx tsx test/ringing.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { startMockApns, until, type Got } from "./mock-apns";

const DIR = mkdtempSync(join(tmpdir(), "ringing-"));
process.env.DATA_DIR = DIR;
const apns = await startMockApns();
process.env.APNS_HOST = apns.url;
const p8 = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
writeFileSync(join(DIR, "apns.json"), JSON.stringify({ keyId: "ABCDE12345", p8 }));
const { pushSubscribe, pushVoip, voipRegistration } = await import("../server/push");
const { callerGone, checkReach, checkTimeout, endRing, missedFor, retellCaller, ringDeliveredRoute, ringStateRoute, startRing, tellCaller } = await import("../server/calling");
const { voipTestRoute, voipTestState, voipTestTimesForTests } = await import("../server/ringtest");
const { ensureRoom, seat } = await import("../server/rooms");
const { RING_TIMEOUT_MS, UNREACHED_MS, ringIn } = await import("../server/ring");

type Res = { status: number; body: Record<string, unknown> };
function fakeRes(): { res: import("node:http").ServerResponse; out: () => Res } {
  let status = 0;
  let text = "";
  const res = { writeHead: (s: number) => (status = s), end: (t?: string) => (text = t ?? "") } as unknown as import("node:http").ServerResponse;
  return { res, out: () => ({ status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} }) };
}
let ip = 0;
async function post(fn: (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<unknown>, body: unknown, from?: string): Promise<Res> {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as import("node:http").IncomingMessage;
  (req as unknown as { headers: object }).headers = { "fly-client-ip": from ?? `10.2.0.${ip++}` };
  (req as unknown as { socket: object }).socket = {};
  const { res, out } = fakeRes();
  await fn(req, res);
  return out();
}
function get(fn: (res: import("node:http").ServerResponse) => void): Res {
  const { res, out } = fakeRes();
  fn(res);
  return out();
}
const tick = () => new Promise((r) => setTimeout(r, 30));
const fakeWs = () => ({ OPEN: 1, readyState: 1, sent: [] as Record<string, unknown>[], send(m: string) { this.sent.push(JSON.parse(m)); }, close() {} });
const lang = { speaks: "tr-TR", reads: "tr-TR", ui: "tr" };
const rings = (ws: ReturnType<typeof fakeWs>) => ws.sent.filter((m) => m.t === "ring");
const later = () => Date.now() + UNREACHED_MS + 1;

// Phones. A: the iPhone app with notifications and a call screen (VoIP). B: notifications only.
// C: notifications and a call screen whose VoIP token the push service will call gone.
const A_APNS = "a1".repeat(32), A_VOIP = "a2".repeat(32);
const B_APNS = "b1".repeat(32);
const C_APNS = "c1".repeat(32), C_VOIP = "c2".repeat(32);
const DEVICE = "device-0000000001";
const CALLEE = "callee-seat-0001", CALLER = "caller-seat-0001";
const EN = "{name} is waiting for you. Tap to join.";
const ROOMS = { a1: "rooma00001", a2: "rooma00002", a3: "rooma00003", a4: "rooma00004", a5: "rooma00005", a6: "rooma00006", b1: "roomb00001", b2: "roomb00002", c1: "roomc00001", none: "roomn00001" };
const follow = (...codes: string[]) => Object.fromEntries(codes.map((c) => [c, { seat: CALLEE, own: false }]));
assert.equal((await post(pushSubscribe, { apns: A_APNS, rooms: follow(ROOMS.a1, ROOMS.a2, ROOMS.a3, ROOMS.a4, ROOMS.a5, ROOMS.a6), text: EN })).status, 200);
assert.equal((await post(pushSubscribe, { apns: B_APNS, rooms: follow(ROOMS.b1, ROOMS.b2), text: EN })).status, 200);
assert.equal((await post(pushSubscribe, { apns: C_APNS, rooms: follow(ROOMS.c1), text: EN })).status, 200);
assert.equal((await post(pushVoip, { device: DEVICE, apns: A_APNS, token: A_VOIP, on: true })).body.linked, true);
assert.equal((await post(pushVoip, { device: DEVICE, apns: C_APNS, token: C_VOIP, on: true })).body.linked, true);

/** Ezgi sits down alone in `code`: the call rings. Her socket, and the room. */
function call(code: string) {
  const room = ensureRoom(code)!;
  const ws = fakeWs();
  const r = seat(room, CALLER, lang, ws as never, { name: "Ezgi" });
  assert.ok(r !== "room-full");
  startRing(room, r.peer, new Set([CALLER]));
  return { room, ws };
}
const sentTo = (token: string, type: "voip" | "alert") => (g: Got) => g.path === `/3/device/${token}` && g.headers["apns-push-type"] === type;

// 1. A phone's call screen says it is ringing: the caller hears "Ringing", once.
apns.got.length = 0;
const one = call(ROOMS.a1);
await until(() => apns.got.length === 1);
await tick();
assert.ok(sentTo(A_VOIP, "voip")(apns.got[0]), "a VoIP push, not a notification");
const token = String(apns.got[0].body.token);
assert.deepEqual(rings(one.ws), [], "only sent so far: still 'Calling…'");
assert.deepEqual(get((res) => ringStateRoute(ROOMS.a1, CALLER, res)).body, { state: "calling" });
checkReach(ROOMS.a1, token, later());
assert.deepEqual(rings(one.ws), [], "a call screen was sent the ring: never 'didn't ring' for it");

// Strict about what it takes.
assert.equal((await post(ringDeliveredRoute, { token, voip: "not hex", shown: true })).status, 400);
assert.equal((await post(ringDeliveredRoute, { token, voip: A_VOIP })).status, 400, "shown is required");
assert.equal((await post(ringDeliveredRoute, { token, voip: A_VOIP, shown: "yes" })).status, 400);
assert.equal((await post(ringDeliveredRoute, { token: "x".repeat(64), voip: A_VOIP, shown: true })).status, 400, "a token under 64 characters");
assert.equal((await post(ringDeliveredRoute, { token: "bad token!", voip: A_VOIP, shown: true })).status, 400);
assert.equal((await post(ringDeliveredRoute, null)).status, 400);
assert.deepEqual((await post(ringDeliveredRoute, { token: "unknown-token-1234", voip: A_VOIP, shown: true })).body, { ok: false });
assert.deepEqual((await post(ringDeliveredRoute, { token, voip: C_VOIP, shown: true })).body, { ok: false }, "not a phone this ring went to");
assert.deepEqual(rings(one.ws), []);
assert.deepEqual((await post(ringDeliveredRoute, { token, voip: A_VOIP.toUpperCase(), shown: true })).body, { ok: true });
assert.deepEqual(rings(one.ws), [{ t: "ring", state: "ringing" }]);
assert.deepEqual((await post(ringDeliveredRoute, { token, voip: A_VOIP, shown: true })).body, { ok: true });
tellCaller(ROOMS.a1, "ringing");
assert.equal(rings(one.ws).length, 1, "told once");
assert.deepEqual(get((res) => ringStateRoute(ROOMS.a1, CALLER, res)).body, { state: "ringing" });
assert.deepEqual(get((res) => ringStateRoute(ROOMS.a1, CALLEE, res)).body, { state: null }, "only the caller may ask");
assert.equal(get((res) => ringStateRoute("nope", CALLER, res)).status, 400);
// Her page reloads (same seat, new connection): she is told again where her call stands.
const again = fakeWs();
seat(one.room, CALLER, lang, again as never, { name: "Ezgi" });
retellCaller(one.room, CALLER);
assert.deepEqual(rings(again), [{ t: "ring", state: "ringing" }]);
console.log("✓ 'Ringing' only once the phone's call screen says so (receipt checked strictly), told once, told again after a reload");

// 2. The callee's open app picks the call up (what GET /api/waiting does): that is ringing too.
apns.got.length = 0;
const two = call(ROOMS.a2);
await until(() => apns.got.length === 1);
tellCaller(ROOMS.a2, "ringing");
assert.deepEqual(rings(two.ws), [{ t: "ring", state: "ringing" }]);
console.log("✓ the other person's open app showing the call counts as ringing");

// 3. The call screen got it but can't show it: that phone gets the ringing notification at once,
// and with nothing else ringing the caller hears it didn't ring, and that a notification went.
apns.got.length = 0;
const three = call(ROOMS.a3);
await until(() => apns.got.length === 1);
await tick();
const token3 = String(apns.got[0].body.token);
assert.deepEqual((await post(ringDeliveredRoute, { token: token3, voip: A_VOIP, shown: false })).body, { ok: true });
await until(() => apns.got.length === 2);
await tick();
assert.ok(sentTo(A_APNS, "alert")(apns.got[1]), "the ringing notification instead");
assert.equal((apns.got[1].body.aps as Record<string, unknown>).category, "CALL");
assert.equal(apns.got[1].body.token, token3);
assert.deepEqual(rings(three.ws), []);
checkReach(ROOMS.a3, token3, later());
assert.deepEqual(rings(three.ws), [{ t: "ring", state: "unreached", sent: "notification" }]);
assert.deepEqual(get((res) => ringStateRoute(ROOMS.a3, CALLER, res)).body, { state: "unreached", sent: "notification" });
console.log("✓ a call screen that can't show the call: the notification goes at once, and the caller is told it didn't ring");

// 4. A phone with notifications only: "didn't ring, we sent a notification", not before the time,
// and "Ringing" after all if they open the app later.
apns.got.length = 0;
const four = call(ROOMS.b1);
await until(() => apns.got.length === 1);
await tick();
assert.ok(sentTo(B_APNS, "alert")(apns.got[0]));
const token4 = String(apns.got[0].body.token);
checkReach(ROOMS.b1, token4, Date.now());
assert.deepEqual(rings(four.ws), [], "not before a few seconds");
checkReach(ROOMS.b1, "some-other-ring-token", later());
assert.deepEqual(rings(four.ws), [], "an older ring's timer changes nothing");
checkReach(ROOMS.b1, token4, later());
checkReach(ROOMS.b1, token4, later());
assert.deepEqual(rings(four.ws), [{ t: "ring", state: "unreached", sent: "notification" }], "told once");
tellCaller(ROOMS.b1, "ringing");
assert.deepEqual(rings(four.ws).at(-1), { t: "ring", state: "ringing" });
console.log("✓ notifications only: told it didn't ring (a notification went), once, after a few seconds; it can still ring later");

// 5. Nothing could be sent: nobody follows the room, or the only phone's address is refused.
const five = call(ROOMS.none);
await tick();
checkReach(ROOMS.none, ringIn(ROOMS.none, CALLER)!.token, later());
assert.deepEqual(rings(five.ws), [{ t: "ring", state: "unreached", sent: "none" }]);
apns.got.length = 0;
apns.answerWith((g) => (g.path === `/3/device/${B_APNS}` ? { status: 400, reason: "BadDeviceToken" } : { status: 200 }));
const six = call(ROOMS.b2);
await until(() => apns.got.length === 1);
await tick();
checkReach(ROOMS.b2, String(apns.got[0].body.token), later());
assert.deepEqual(rings(six.ws), [{ t: "ring", state: "unreached", sent: "none" }]);
apns.answerWith(() => ({ status: 200 }));
console.log("✓ nothing could be sent (no phone, a refused address): 'we couldn't reach their phone'");

// 6. A dead VoIP token: forgotten at once, and the ringing notification goes in the same ring.
apns.got.length = 0;
apns.answerWith((g) => (g.path === `/3/device/${C_VOIP}` ? { status: 410, reason: "Unregistered" } : { status: 200 }));
const seven = call(ROOMS.c1);
await until(() => apns.got.length === 2);
await tick();
assert.ok(sentTo(C_VOIP, "voip")(apns.got[0]));
assert.ok(sentTo(C_APNS, "alert")(apns.got[1]), "falls back to the notification right away");
assert.equal(voipRegistration(C_VOIP), null, "the dead token is forgotten");
checkReach(ROOMS.c1, String(apns.got[0].body.token), later());
assert.deepEqual(rings(seven.ws), [{ t: "ring", state: "unreached", sent: "notification" }]);
apns.answerWith(() => ({ status: 200 }));
// The app opens again and registers its (new) token: it is kept fresh.
const before = Date.now();
assert.equal((await post(pushVoip, { device: DEVICE, apns: C_APNS, token: C_VOIP, on: true })).body.linked, true);
assert.equal(voipRegistration(C_VOIP), "linked");
await new Promise((r) => setTimeout(r, 2200));
const saved = JSON.parse(readFileSync(join(DIR, "push.json"), "utf8")) as { subs: { endpoint: string; at: number }[] };
assert.ok(saved.subs.find((s) => s.endpoint === `voip:${C_VOIP}`)!.at >= before, "its time is brought up to date");
console.log("✓ a VoIP token called gone is forgotten and the notification rings instead; re-registering keeps it fresh");

// 7. Nobody answers in time: once, the caller hears "No answer", the call screen that rang is told
// to stop, and the phone being called finds a missed call (the caller's own phone doesn't).
apns.got.length = 0;
const timed = call(ROOMS.a4);
await until(() => apns.got.length === 1);
await tick();
const token8 = String(apns.got[0].body.token);
await post(ringDeliveredRoute, { token: token8, voip: A_VOIP, shown: true });
assert.deepEqual(rings(timed.ws), [{ t: "ring", state: "ringing" }]);
const overAt = Date.now() + RING_TIMEOUT_MS + 1;
checkTimeout(ROOMS.a4, token8, Date.now());
checkTimeout(ROOMS.a4, "some-other-ring-token", overAt);
assert.equal(rings(timed.ws).length, 1, "not before its time, nor for an older ring");
assert.equal(missedFor(ROOMS.a4, CALLEE), null);
checkTimeout(ROOMS.a4, token8, overAt);
checkTimeout(ROOMS.a4, token8, overAt);
assert.deepEqual(rings(timed.ws).at(-1), { t: "ring", state: "no-answer" });
assert.equal(rings(timed.ws).length, 2, "told once");
await until(() => apns.got.length === 2);
await tick();
assert.ok(sentTo(A_VOIP, "voip")(apns.got[1]), "the phone that rang is told to stop");
assert.deepEqual(apns.got[1].body, { kind: "end", room: ROOMS.a4, reason: "timeout" });
assert.deepEqual(get((res) => ringStateRoute(ROOMS.a4, CALLER, res)).body.state, "no-answer");
tellCaller(ROOMS.a4, "busy");
tellCaller(ROOMS.a4, "ringing");
assert.equal(rings(timed.ws).length, 2, "a late answer changes nothing");
const m = missedFor(ROOMS.a4, CALLEE);
assert.equal(m?.name, "Ezgi");
assert.equal(m?.id, ringIn(ROOMS.a4, CALLER)!.at, "one id for the ring, the same on every phone");
assert.equal(missedFor(ROOMS.a4, CALLER), null, "not for the caller");
// They call back and talk: nothing left to tell.
endRing(ROOMS.a4, "answered", CALLEE);
assert.equal(missedFor(ROOMS.a4, CALLEE), null);
console.log("✓ no answer in time: the caller is told once, the ring stops on the phone, and it's a missed call there");

// Hung up while it rang: a missed call, unless it was only a moment (a call started by mistake)
// or they had answered "can't talk".
const hung = call(ROOMS.a5);
await tick();
ringIn(ROOMS.a5, CALLER)!.at -= 6_000;
callerGone(ROOMS.a5, CALLER);
assert.equal(missedFor(ROOMS.a5, CALLEE)?.name, "Ezgi");
callerGone(ROOMS.a5, CALLER);
checkTimeout(ROOMS.a5, ringIn(ROOMS.a5, CALLER)!.token, Date.now() + RING_TIMEOUT_MS + 1);
assert.ok(!rings(hung.ws).some((r) => r.state === "no-answer"), "over already: no 'No answer' after hanging up");
call(ROOMS.a6);
await tick();
callerGone(ROOMS.a6, CALLER);
assert.equal(missedFor(ROOMS.a6, CALLEE), null, "a ring of a moment isn't a missed call");
// Both rang the phone, and both were then told to stop.
await until(() => apns.got.filter((g) => g.body.kind === "end").length === 3);
await tick();
assert.deepEqual(apns.got.filter((g) => g.body.kind === "end").map((g) => g.body.reason), ["timeout", "left", "left"]);
console.log("✓ hanging up after a while is a missed call for them; a ring of a moment isn't");

// 8. "Test my ringing".
voipTestTimesForTests(50, 400);
assert.equal((await post(voipTestRoute, { token: A_VOIP })).status, 400, "the device id is required");
assert.equal((await post(voipTestRoute, { device: DEVICE, token: "nope" })).status, 400);
assert.equal((await post(voipTestRoute, { device: DEVICE, token: A_VOIP, name: "x".repeat(61) })).status, 400);
assert.deepEqual((await post(voipTestRoute, { device: DEVICE, token: "d2".repeat(32) })).body.reason, "unregistered");
assert.equal((await post(pushVoip, { device: DEVICE, apns: "e1".repeat(32), token: "e2".repeat(32), on: true })).body.linked, false);
const unlinked = await post(voipTestRoute, { device: DEVICE, token: "e2".repeat(32) });
assert.deepEqual([unlinked.body.state, unlinked.body.reason], ["failed", "notifications"], "notifications off: calls can't ring it");
assert.deepEqual(get((res) => voipTestState(String(unlinked.body.id), res)).body, { state: "failed", reason: "notifications" });
assert.equal(get((res) => voipTestState("no-such-test-0000", res)).status, 404);

apns.got.length = 0;
const started = await post(voipTestRoute, { device: DEVICE, token: A_VOIP, name: "Simpatico test araması" });
assert.equal(started.body.state, "waiting");
const id = String(started.body.id);
assert.equal((await post(voipTestRoute, { device: DEVICE, token: A_VOIP })).body.id, id, "one test at a time");
const sentAt = Math.floor(Date.now() / 1000);
await until(() => apns.got.length === 1);
await tick();
const push = apns.got[0];
assert.ok(sentTo(A_VOIP, "voip")(push));
assert.equal(push.headers["apns-topic"], "app.simpatico.voip");
assert.equal(push.headers["apns-priority"], "10");
const exp = Number(push.headers["apns-expiration"]);
assert.ok(exp >= sentAt + 29 && exp <= sentAt + 35, "the same expiry as a real ring");
assert.deepEqual(Object.keys(push.body).sort(), ["kind", "name", "room", "token"]);
assert.equal(push.body.kind, "test");
assert.equal(push.body.name, "Simpatico test araması");
assert.match(String(push.body.room), /^[a-z0-9]{10}$/);
assert.notEqual(push.body.token, id, "the push's token isn't the test's id");
assert.deepEqual(get((res) => voipTestState(id, res)).body, { state: "sent" });
assert.deepEqual((await post(ringDeliveredRoute, { token: String(push.body.token), voip: A_VOIP, shown: true })).body, { ok: true });
assert.deepEqual(get((res) => voipTestState(id, res)).body, { state: "rang" });
console.log("✓ test ring: a VoIP push like a real ring a moment later, and 'It works' once the phone says it rang");

// No receipt: "didn't ring", no answer (a late receipt still counts). A receipt saying not shown. Default name.
apns.got.length = 0;
const quiet = String((await post(voipTestRoute, { device: DEVICE, token: A_VOIP })).body.id);
await until(() => apns.got.length === 1);
assert.equal(apns.got[0].body.name, "Simpatico test call");
await new Promise((r) => setTimeout(r, 500));
assert.deepEqual(get((res) => voipTestState(quiet, res)).body, { state: "failed", reason: "no-answer" });
await post(ringDeliveredRoute, { token: String(apns.got[0].body.token), voip: A_VOIP, shown: true });
assert.deepEqual(get((res) => voipTestState(quiet, res)).body, { state: "rang" });
apns.got.length = 0;
const hidden = String((await post(voipTestRoute, { device: DEVICE, token: A_VOIP })).body.id);
await until(() => apns.got.length === 1);
await tick();
await post(ringDeliveredRoute, { token: String(apns.got[0].body.token), voip: A_VOIP, shown: false });
assert.deepEqual(get((res) => voipTestState(hidden, res)).body, { state: "failed", reason: "not-shown" });

// The push service refuses the address: "refused", and that token is forgotten.
apns.got.length = 0;
apns.answerWith((g) => (g.headers["apns-push-type"] === "voip" ? { status: 400, reason: "BadDeviceToken" } : { status: 200 }));
const refused = String((await post(voipTestRoute, { device: DEVICE, token: A_VOIP })).body.id);
await until(() => apns.got.length === 1);
await tick();
assert.deepEqual(get((res) => voipTestState(refused, res)).body, { state: "failed", reason: "refused" });
assert.equal(voipRegistration(A_VOIP), null);
apns.answerWith(() => ({ status: 200 }));
console.log("✓ test ring: no answer, not shown, and a refused address are each said plainly (and a refused address is forgotten)");

// Anyone's iPhone may test (no owner check), but each phone only a few times in a while: counted
// by its device id and by its VoIP token, and only tests that really ring. Waiting it out works.
voipTestTimesForTests(10, 400, { n: 2, ms: 1_500 });
const L_APNS = "f1".repeat(32), L_VOIP = "f2".repeat(32), L_VOIP2 = "f3".repeat(32), L_UNLINKED = "f4".repeat(32);
const OTHER_DEVICE = "device-0000000002";
assert.equal((await post(pushSubscribe, { apns: L_APNS, rooms: follow("rooml00001"), text: EN })).status, 200);
assert.equal((await post(pushVoip, { device: DEVICE, apns: L_APNS, token: L_VOIP, on: true })).body.linked, true);
assert.equal((await post(pushVoip, { device: DEVICE, apns: "f5".repeat(32), token: L_UNLINKED, on: true })).body.linked, false);
const ringOnce = async (device: string, token: string) => {
  const r = await post(voipTestRoute, { device, token });
  if (r.status !== 200) return r;
  const tid = String(r.body.id);
  await until(() => (get((res) => voipTestState(tid, res)).body.state as string) !== "waiting");
  // Answered, so the next tap starts a new test rather than following this one.
  const sent = apns.got.at(-1)!;
  await post(ringDeliveredRoute, { token: String(sent.body.token), voip: token, shown: true });
  return r;
};
apns.got.length = 0;
for (let i = 0; i < 4; i++) assert.equal((await post(voipTestRoute, { device: DEVICE, token: L_UNLINKED })).body.reason, "notifications", "a test that can't ring isn't counted");
assert.equal((await ringOnce(DEVICE, L_VOIP)).status, 200);
assert.equal((await ringOnce(DEVICE, L_VOIP)).status, 200);
const third = await post(voipTestRoute, { device: DEVICE, token: L_VOIP });
assert.deepEqual([third.status, third.body.reason], [429, "limit"], "a third test ring in a short while is refused");
assert.equal(apns.got.length, 2, "and nothing is sent for it");
// The same token from another device id, or the same device id with another token: still refused.
assert.equal((await post(voipTestRoute, { device: OTHER_DEVICE, token: L_VOIP })).status, 429);
assert.equal((await post(pushVoip, { device: DEVICE, apns: L_APNS, token: L_VOIP2, on: true })).body.linked, true);
assert.equal((await post(voipTestRoute, { device: DEVICE, token: L_VOIP2 })).status, 429);
await new Promise((r) => setTimeout(r, 1_600));
assert.equal((await ringOnce(DEVICE, L_VOIP2)).status, 200, "allowed again after a while");
voipTestTimesForTests(50, 400);
console.log("✓ test ring: any iPhone may test, a few times in a while per phone (device id and token), only real rings counted");

// Rate limited like the other routes.
let last = 0;
for (let i = 0; i < 22; i++) last = (await post(ringDeliveredRoute, { token: "unknown-token-1234", voip: A_VOIP, shown: true }, "10.9.9.9")).status;
assert.equal(last, 429);
console.log("✓ receipts are rate limited");

const diag = existsSync(join(DIR, "diag.jsonl")) ? readFileSync(join(DIR, "diag.jsonl"), "utf8") : "";
assert.ok(diag.includes("ring_delivered") && diag.includes("voip_test"), "what happened is logged");
assert.ok(![A_VOIP, A_APNS, B_APNS, C_VOIP, C_APNS, L_APNS, L_VOIP, L_VOIP2, OTHER_DEVICE, token, token3, token4, id, String(push.body.token)].some((x) => diag.toLowerCase().includes(x.toLowerCase())), "tokens are never logged");
assert.ok(!diag.includes("Simpatico test araması") && !diag.includes("Ezgi"), "nor names");
console.log("✓ tokens and names are never logged");

console.log("\nRINGING TESTS PASSED");
process.exit(0);
