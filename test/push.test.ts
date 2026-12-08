// "Someone's waiting" notifications: who gets told, who doesn't. Run: npx tsx test/push.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { startMockApns, until } from "./mock-apns";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "push-"));
const keys = (await import("web-push")).default.generateVAPIDKeys();
process.env.VAPID_PUBLIC_KEY = keys.publicKey;
process.env.VAPID_PRIVATE_KEY = keys.privateKey;

const webpush = (await import("web-push")).default;
const sent: { endpoint: string; body: string }[] = [];
(webpush as unknown as { sendNotification: unknown }).sendNotification = async (sub: { endpoint: string }, payload: string) => {
  sent.push({ endpoint: sub.endpoint, body: JSON.parse(payload).body });
  return { statusCode: 201 };
};
// The iPhone app's push service: a local stand-in, and a key as the owner would have added it.
const apns = await startMockApns();
process.env.APNS_HOST = apns.url;
const p8 = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
writeFileSync(join(process.env.DATA_DIR, "apns.json"), JSON.stringify({ keyId: "ABCDE12345", p8 }));
const { pushSubscribe, notifyWaiting, pushUnsubscribe, noteSeat } = await import("../server/push");

let ip = 0;
async function call(fn: typeof pushSubscribe, body: unknown) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as import("node:http").IncomingMessage;
  (req as unknown as { headers: object; socket: object }).headers = { "fly-client-ip": `10.0.0.${ip++}` };
  (req as unknown as { socket: object }).socket = {};
  let status = 0;
  const res = { writeHead: (s: number) => (status = s), end: () => {} } as unknown as import("node:http").ServerResponse;
  await fn(req, res);
  return status;
}
const tick = () => new Promise((r) => setTimeout(r, 10));
const sub = (n: number) => ({ endpoint: `https://web.push.apple.com/QGx${n}abcdef`, keys: { p256dh: "BPk" + "x".repeat(80), auth: "a".repeat(22) } });
const CARD = "maxcard222";
const MAX = "max-seat-00001", EZGI = "ezgi-seat-0001", SAM = "sam-seat-00001";
const EN = "{name} is waiting for you. Tap to join.", TR = "{name} seni bekliyor. Katılmak için dokun.";

// Max owns his card; Ezgi and Sam have each called it before (the server saw their seats).
noteSeat(CARD, MAX);
noteSeat(CARD, EZGI);
noteSeat(CARD, SAM);
assert.equal(await call(pushSubscribe, { subscription: sub(1), rooms: { [CARD]: { seat: MAX, own: true } }, text: EN }), 200);
assert.equal(await call(pushSubscribe, { subscription: sub(2), rooms: { [CARD]: { seat: EZGI, own: false } }, text: TR }), 200);
assert.equal(await call(pushSubscribe, { subscription: sub(3), rooms: { [CARD]: { seat: SAM, own: false } }, text: EN }), 200);
assert.equal(await call(pushSubscribe, { subscription: { endpoint: "https://attacker.example/x", keys: sub(9).keys }, rooms: {} }), 400, "only real push services");
console.log("✓ subscriptions accepted only for real push services");

// Someone else can't take over Max's card.
assert.equal(await call(pushSubscribe, { subscription: sub(4), rooms: { [CARD]: { seat: "thief-seat-001", own: true } }, text: EN }), 200);

// Ezgi opens Max's card: only Max is told, in his language. Not Sam, not the would-be thief.
notifyWaiting(CARD, "Ezgi", EZGI, new Set([EZGI]));
await tick();
assert.deepEqual(sent, [{ endpoint: sub(1).endpoint, body: "Ezgi is waiting for you. Tap to join." }]);
console.log("✓ someone opens Max's card: only Max is told (not his other contacts)");

notifyWaiting(CARD, "Ezgi", EZGI, new Set([EZGI]));
await tick();
assert.equal(sent.length, 1);
console.log("✓ no repeat notifications within a few minutes");

// Max opens his own card: the people who've called it are told (Ezgi in Turkish).
sent.length = 0;
notifyWaiting(CARD, "Max", MAX, new Set([MAX]));
await tick();
assert.deepEqual(sent.map((s) => s.body).sort(), ["Max is waiting for you. Tap to join.", "Max seni bekliyor. Katılmak için dokun."]);
assert.ok(!sent.some((s) => s.endpoint === sub(4).endpoint), "a fake owner claim isn't the owner");
console.log("✓ Max opens his card: people who've called it are told, each in their language");

sent.length = 0;
notifyWaiting("othercard1", "Sam", SAM, new Set([SAM]));
await tick();
assert.equal(sent.length, 0);
console.log("✓ cards nobody follows notify nobody");

// A private room of two (nobody owns it): when one opens it, the other is told.
sent.length = 0;
const PAIR = "pairroom77", MAX_P = "max-pair-seat1", EZGI_P = "ezgi-pair-seat";
assert.equal(await call(pushSubscribe, { subscription: sub(5), rooms: { [PAIR]: { seat: EZGI_P, own: false } }, text: TR }), 200);
assert.equal(await call(pushSubscribe, { subscription: sub(6), rooms: { [PAIR]: { seat: MAX_P, own: false } }, text: EN }), 200);
notifyWaiting(PAIR, "Max", MAX_P, new Set([MAX_P]));
await tick();
assert.deepEqual(sent, [{ endpoint: sub(5).endpoint, body: "Max seni bekliyor. Katılmak için dokun." }]);
console.log("✓ private room of two: Max opens it, Ezgi is told (and not Max)");

await call(pushUnsubscribe, { endpoint: sub(1).endpoint });
notifyWaiting(CARD, "Someone", "x-seat-000001", new Set(["x-seat-000001"]));
await tick();
assert.ok(!sent.some((s) => s.endpoint === sub(1).endpoint));
console.log("✓ switching it off stops notifications");

// The iPhone app: its push address is a device token. Lea's iPhone follows her own card, her
// private room with Max, and Max's card (she has called it before).
assert.equal(apns.got.length, 0, "browsers' notifications never go to the app's service");
sent.length = 0;
const LEA_CARD = "leacard333", LEA_PAIR = "leapair444";
const LEA = "lea-seat-00001", LEA_P = "lea-pair-seat1", LEA_M = "lea-at-max-001", MAX_L = "max-lea-seat01";
const PHONE = "ab12".repeat(16);
noteSeat(CARD, LEA_M);
const leaRooms = { [LEA_CARD]: { seat: LEA, own: true }, [LEA_PAIR]: { seat: LEA_P, own: false }, [CARD]: { seat: LEA_M, own: false } };
assert.equal(await call(pushSubscribe, { apns: "not hex", rooms: leaRooms, text: EN }), 400);
assert.equal(await call(pushSubscribe, { apns: "abc123", rooms: leaRooms, text: EN }), 400, "too short to be a device token");
assert.equal(await call(pushSubscribe, { apns: PHONE.toUpperCase(), rooms: leaRooms, text: TR, acts: { busy: "Konuşamam", soon: "Birazdan ararım" } }), 200);
// A stranger's iPhone can't follow Max's card without having been there, like any other phone.
const STRANGER = "cd34".repeat(16);
assert.equal(await call(pushSubscribe, { apns: STRANGER, rooms: { [CARD]: { seat: "nobody-seat-01", own: false } }, text: EN }), 200);
console.log("✓ the iPhone app subscribes with its device token");

// Ezgi calls Lea's card and waits alone: a ringing call, with the token for its quick answers.
let reached = 0;
notifyWaiting(LEA_CARD, "Ezgi", EZGI, new Set([EZGI]), { token: "ring-token-1", onSent: () => reached++ });
await until(() => reached === 1);
assert.equal(apns.got.length, 1);
assert.equal(apns.got[0].path, `/3/device/${PHONE}`);
assert.equal(apns.got[0].headers["apns-collapse-id"], `wait-${LEA_CARD}`);
assert.deepEqual(apns.got[0].body, {
  aps: { alert: { title: "Simpatico", body: "Ezgi seni bekliyor. Katılmak için dokun." }, sound: "ring.wav", category: "CALL", "thread-id": LEA_CARD, "interruption-level": "active" },
  url: `/r/${LEA_CARD}`,
  token: "ring-token-1",
});
assert.equal(reached, 1, "the caller hears it is ringing");
assert.equal(sent.length, 0);
console.log("✓ a call to the iPhone app rings: its own sound, quick answers, in the phone's language");

notifyWaiting(LEA_CARD, "Ezgi", EZGI, new Set([EZGI]), { token: "ring-token-2", onSent: () => reached++ });
await tick();
assert.equal(apns.got.length, 1);
console.log("✓ the app isn't told twice within a few minutes either");

// Max opens his own card (nobody is rung, others are already there): a plain "waiting" note to
// Lea's iPhone, none to the stranger's.
apns.got.length = 0;
notifyWaiting(CARD, "Max", MAX, new Set([MAX, EZGI, SAM]));
await until(() => apns.got.length === 1);
await tick();
assert.equal(apns.got.length, 1);
assert.equal(apns.got[0].path, `/3/device/${PHONE}`);
const plain = apns.got[0].body.aps as Record<string, unknown>;
assert.equal(plain.category, "WAIT");
assert.equal(plain.sound, "default");
assert.equal(apns.got[0].body.token, undefined);
console.log("✓ someone waiting (not ringing) is a plain notification; the same rules decide who is told");

// The app was removed from that phone: its token is forgotten.
apns.got.length = 0;
apns.answerWith(() => ({ status: 410, reason: "Unregistered" }));
notifyWaiting(LEA_PAIR, "Max", MAX_L, new Set([MAX_L]));
await until(() => apns.got.length === 1);
await tick();
apns.answerWith(() => ({ status: 200 }));
apns.got.length = 0;
assert.equal(await call(pushSubscribe, { apns: STRANGER, rooms: { [LEA_PAIR]: { seat: "other-pair-seat", own: false } }, text: EN }), 200);
notifyWaiting(LEA_PAIR, "Max", MAX_L, new Set([MAX_L]));
await until(() => apns.got.length === 1);
await tick();
assert.deepEqual(apns.got.map((g) => g.path), [`/3/device/${STRANGER}`], "only the phone that still has the app");
console.log("✓ a phone that no longer has the app is forgotten");

// Switched off in the app.
apns.got.length = 0;
assert.equal(await call(pushSubscribe, { apns: STRANGER, rooms: { otherpair9: { seat: "other-pair-seat", own: false } }, text: EN }), 200);
await call(pushUnsubscribe, { apns: STRANGER.toUpperCase() });
notifyWaiting("otherpair9", "Max", MAX_L, new Set([MAX_L]));
await tick();
await tick();
assert.equal(apns.got.length, 0);
console.log("✓ switching it off in the app stops notifications");

console.log("\nPUSH TESTS PASSED");
process.exit(0);
