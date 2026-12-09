// "Are you free?" (server/ask.ts): who may ask, who is asked, the limits, the one-time token, the
// answer going back to the asker, and that no names reach the log. Run: npx tsx test/ask.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { startMockApns, until } from "./mock-apns";

const DIR = mkdtempSync(join(tmpdir(), "ask-"));
process.env.DATA_DIR = DIR;
delete process.env.DIAG_FILE;
delete process.env.ASK_TEST_GAP_MS;
const keys = (await import("web-push")).default.generateVAPIDKeys();
process.env.VAPID_PUBLIC_KEY = keys.publicKey;
process.env.VAPID_PRIVATE_KEY = keys.privateKey;

// Browsers' push service: kept, not sent.
const webpush = (await import("web-push")).default;
const web: { endpoint: string; payload: Record<string, unknown> }[] = [];
(webpush as unknown as { sendNotification: unknown }).sendNotification = async (sub: { endpoint: string }, payload: string) => {
  web.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
  return { statusCode: 201 };
};
// The iPhone app's push service: a local stand-in, and a key as the owner would have added it.
const apns = await startMockApns();
process.env.APNS_HOST = apns.url;
const p8 = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
writeFileSync(join(DIR, "apns.json"), JSON.stringify({ keyId: "ABCDE12345", p8 }));

const { pushSubscribe, noteSeat } = await import("../server/push");
const { askAllowed, askAnswer, askEnd, askFor, askIn, askReplyRoute, askRoute, askStart, mayAsk, resetAsksForTests, ASK_MS } = await import("../server/ask");

let ip = 0;
type Handler = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<unknown>;
async function call(fn: Handler, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as unknown as import("node:http").IncomingMessage;
  (req as unknown as { headers: object }).headers = { "fly-client-ip": `10.1.0.${ip++}` };
  (req as unknown as { socket: object }).socket = {};
  let status = 0;
  let text = "";
  const res = { writeHead: (s: number) => (status = s), end: (t?: string) => (text = t ?? "") } as unknown as import("node:http").ServerResponse;
  await fn(req, res);
  return { status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}
const tick = () => new Promise((r) => setTimeout(r, 20));
const webSub = (n: number) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/ask${n}abcdef`, keys: { p256dh: "BPk" + "x".repeat(80), auth: "a".repeat(22) } });

// Max and Ezgi share a private room. Max uses a browser (English); Ezgi the iPhone app (Turkish).
const PAIR = "pairroom22", MAX = "max-pair-seat1", EZGI = "ezgi-pair-seat";
const EZGI_PHONE = "ef56".repeat(16);
const EN = "{name} is waiting for you. Tap to join.";
const TR_ASK = { text: "{name}: Müsait misin?", answer: "{name}: {answer}", yes: "Evet, ara beni", later: "10 dakika sonra", no: "Şimdi değil" };
assert.equal((await call(pushSubscribe as Handler, { subscription: webSub(1), rooms: { [PAIR]: { seat: MAX, own: false } }, text: EN })).status, 200);
assert.equal((await call(pushSubscribe as Handler, { apns: EZGI_PHONE, rooms: { [PAIR]: { seat: EZGI, own: false } }, text: EN, ask: TR_ASK })).status, 200);

// Lea owns a call card; Sam and Kim have called it; Lea's phone is a browser, Kim's and Sam's too.
const CARD = "leacard555", LEA = "lea-card-seat1", SAM = "sam-card-seat1", KIM = "kim-card-seat1", NOBODY = "nobody-seat-01";
noteSeat(CARD, LEA);
noteSeat(CARD, SAM);
noteSeat(CARD, KIM);
assert.equal((await call(pushSubscribe as Handler, { subscription: webSub(2), rooms: { [CARD]: { seat: LEA, own: true } }, text: EN })).status, 200);
assert.equal((await call(pushSubscribe as Handler, { subscription: webSub(3), rooms: { [CARD]: { seat: SAM, own: false } }, text: EN })).status, 200);
const KIM_PHONE = "ab78".repeat(16);
assert.equal((await call(pushSubscribe as Handler, { apns: KIM_PHONE, rooms: { [CARD]: { seat: KIM, own: false } }, text: EN })).status, 200);

// ---- Who may ask
assert.equal(mayAsk(PAIR, MAX), true, "either person of a private room");
assert.equal(mayAsk(PAIR, EZGI), true);
assert.equal(mayAsk(CARD, KIM), true, "someone who has called the card, asking its owner");
assert.equal(mayAsk(CARD, LEA), false, "never the owner: it would go to everyone who has called her card");
assert.equal(mayAsk(CARD, NOBODY), false, "never someone who has not been there");
assert.equal((await call(askRoute as Handler, { room: CARD, seat: LEA, name: "Lea", to: "Kim" })).status, 403);
assert.equal((await call(askRoute as Handler, { room: CARD, seat: NOBODY, name: "Eve", to: "Lea" })).status, 403);
assert.equal((await call(askRoute as Handler, { room: PAIR, seat: MAX, name: "", to: "Ezgi" })).status, 400, "a name is needed");
assert.equal((await call(askRoute as Handler, { room: "short", seat: MAX, name: "Max" })).status, 400);
assert.equal((await call(askRoute as Handler, { room: PAIR, seat: "x", name: "Max" })).status, 400);
assert.equal(web.length + apns.got.length, 0, "nothing sent for a refused question");
console.log("✓ only someone who belongs to the room may ask (and a card's owner may not)");

// ---- Who is asked: Max asks in the private room; only Ezgi's iPhone, in Turkish, with three answers.
const asked = await call(askRoute as Handler, { room: PAIR, seat: MAX, name: "Max", to: "Ezgi", device: "max-device-000001" });
assert.equal(asked.status, 201);
await until(() => apns.got.length === 1);
await tick();
assert.equal(web.length, 0, "not Max's own phone");
assert.equal(apns.got.length, 1);
const q = apns.got[0];
assert.equal(q.path, `/3/device/${EZGI_PHONE}`);
assert.equal(q.headers["apns-collapse-id"], `ask-${PAIR}`);
const token = askIn(PAIR)!.token;
assert.deepEqual(q.body, {
  aps: { alert: { title: "Simpatico", body: "Max: Müsait misin?" }, sound: "default", category: "ASK", "thread-id": `ask-${PAIR}`, "interruption-level": "active" },
  url: "/",
  token,
});
console.log("✓ the other person of the room is asked, in their language, with category ASK and the one-time token");

// With the app open: Ezgi sees the question (and the token); Max sees his own, not yet answered.
assert.deepEqual(askFor(PAIR, EZGI), { ask: { name: "Max", token, at: askIn(PAIR)!.at } });
assert.deepEqual(askFor(PAIR, MAX), { answer: { at: askIn(PAIR)!.at, reply: null } });
assert.equal(askFor(PAIR, "bad seat"), null);
console.log("✓ /api/waiting: the question to the one asked, the answer (none yet) to the asker");

// ---- Limits: one question per room every two minutes, a few an hour from one phone.
const again = await call(askRoute as Handler, { room: PAIR, seat: MAX, name: "Max", to: "Ezgi", device: "max-device-000001" });
assert.equal(again.status, 429);
assert.equal(again.body.error, "too-soon");
assert.equal(askIn(PAIR)!.token, token, "the open question is unchanged");
const t0 = 5_000_000;
for (let i = 0; i < 6; i++) assert.equal(askAllowed(`roomlimit${i}`, "d:busy-phone", t0 + i), null);
assert.equal(askAllowed("roomlimit9", "d:busy-phone", t0 + 10), "too-many", "a seventh within the hour");
assert.equal(askAllowed("roomlimit9", "d:other-phone", t0 + 10), null, "another phone may");
assert.equal(askAllowed("roomlimit9", "d:busy-phone2", t0 + 20), "too-soon", "that room has just been asked");
assert.equal(askAllowed("roomlimit0", "d:busy-phone", t0 + 61 * 60_000), null, "an hour later, again");
console.log("✓ rate limits: one per room per two minutes, six an hour per phone");

// ---- The answer: once, back to the asker only, in his language.
apns.got.length = 0;
assert.equal((await call(askReplyRoute as Handler, { token, reply: "maybe" })).status, 400);
assert.equal((await call(askReplyRoute as Handler, { token: "not-a-token", reply: "yes" })).status, 410);
const yes = await call(askReplyRoute as Handler, { token, reply: "yes" });
assert.equal(yes.status, 200);
await until(() => web.length === 1);
await tick();
assert.equal(apns.got.length, 0, "not back to Ezgi");
assert.deepEqual(web, [{ endpoint: webSub(1).endpoint, payload: { title: "Simpatico", body: "Ezgi: Yes, call me", url: `/r/${PAIR}`, tag: `ask-${PAIR}` } }]);
assert.equal((await call(askReplyRoute as Handler, { token, reply: "no" })).status, 410, "answered once only");
assert.equal(askIn(PAIR)!.reply, "yes", "the second answer changed nothing");
assert.equal(askFor(PAIR, EZGI), null, "an answered question is no longer shown to her");
assert.deepEqual(askFor(PAIR, MAX)?.answer?.reply, "yes", "his app sees the answer");
console.log("✓ answered once: Max is told \"Ezgi: Yes, call me\" (a tap opens the room); a second answer is 410");

// ---- A test-only shorter gap (never set in production) lets the room be asked again at once.
process.env.ASK_TEST_GAP_MS = "0";
web.length = 0;
apns.got.length = 0;
const second = await call(askRoute as Handler, { room: PAIR, seat: MAX, name: "Max", to: "Ezgi", device: "max-device-000001" });
assert.equal(second.status, 201);
const token2 = askIn(PAIR)!.token;
assert.notEqual(token2, token);
await until(() => apns.got.length === 1);
// "Not now" arrives quietly.
assert.equal((await call(askReplyRoute as Handler, { token: token2, reply: "no" })).status, 200);
await until(() => web.length === 1);
assert.deepEqual(web[0].payload, { title: "Simpatico", body: "Ezgi: Not now", url: "/", tag: `ask-${PAIR}`, silent: true });
console.log("✓ \"Not now\" arrives without a sound; a new question has a new token");

// A newer question replaces an open one: the older token is gone.
apns.got.length = 0;
const third = await call(askRoute as Handler, { room: PAIR, seat: MAX, name: "Max", to: "Ezgi" });
assert.equal(third.status, 201);
const token3 = askIn(PAIR)!.token;
await until(() => apns.got.length === 1);
assert.equal((await call(askRoute as Handler, { room: PAIR, seat: MAX, name: "Max", to: "Ezgi" })).status, 201);
await until(() => apns.got.length === 2);
assert.equal((await call(askReplyRoute as Handler, { token: token3, reply: "later" })).status, 410, "replaced");
console.log("✓ a newer question replaces an open one: the older token is gone");
delete process.env.ASK_TEST_GAP_MS;

// ---- A call card: Kim (iPhone app) asks Lea (browser, English words by default); only Lea, not Sam.
web.length = 0;
apns.got.length = 0;
assert.equal((await call(askRoute as Handler, { room: CARD, seat: KIM, name: "Kim", to: "Lea" })).status, 201);
await until(() => web.length === 1);
await tick();
assert.equal(apns.got.length, 0);
assert.equal(web[0].endpoint, webSub(2).endpoint, "the owner only, not her other callers");
const cardToken = askIn(CARD)!.token;
assert.deepEqual(web[0].payload, {
  title: "Simpatico",
  body: "Kim: Are you free?",
  url: "/",
  tag: `ask-${CARD}`,
  kind: "ask",
  token: cardToken,
  acts: { yes: "Yes, call me", later: "In 10 minutes", no: "Not now" },
});
assert.equal(askFor(CARD, SAM), null, "another caller of the card does not see it");
assert.ok(askFor(CARD, LEA)?.ask, "the owner does");
console.log("✓ a call card: only its owner is asked; browsers get the three answers' words with it");

// Lea answers "Not now": back to Kim's iPhone, quietly (no sound, passive), as a plain notification.
assert.equal((await call(askReplyRoute as Handler, { token: cardToken, reply: "no" })).status, 200);
await until(() => apns.got.length === 1);
assert.equal(apns.got[0].path, `/3/device/${KIM_PHONE}`);
assert.deepEqual(apns.got[0].body, {
  aps: { alert: { title: "Simpatico", body: "Lea: Not now" }, category: "WAIT", "thread-id": `ask-${CARD}`, "interruption-level": "passive" },
  url: "/",
});
console.log("✓ the answer to the iPhone app: category WAIT, and \"Not now\" without a sound");

// ---- Expiry, and the end of a question once the two are talking.
resetAsksForTests();
const old = askStart("expiry0001", "seat-a-000001", "A", "B", 1_000);
assert.equal(askAnswer(old.token, "yes", 1_000 + ASK_MS + 1), "gone", "half an hour later the token is gone");
assert.equal(askIn("expiry0001", 1_000 + ASK_MS + 1), null);
const open = askStart("talking001", "seat-a-000001", "A", "B");
askEnd("talking001", true);
assert.equal(askAnswer(open.token, "yes"), "gone", "one of them calling ends an unanswered question");
const answered = askStart("talking002", "seat-a-000001", "A", "B");
assert.notEqual(askAnswer(answered.token, "yes"), "gone");
askEnd("talking002", true);
assert.ok(askIn("talking002"), "an answered one stays while the asker calls");
askEnd("talking002");
assert.equal(askIn("talking002"), null, "and goes once both are in the call");
console.log("✓ questions expire after half an hour, and end once the two are in a call");

// ---- Privacy: the log has counts, never names or tokens.
const diag = existsSync(join(DIR, "diag.jsonl")) ? readFileSync(join(DIR, "diag.jsonl"), "utf8") : "";
assert.ok(diag.includes('"event":"ask"') && diag.includes('"event":"ask_answered"'), "questions and answers are counted");
for (const secret of ["Max", "Ezgi", "Kim", "Lea", "Müsait", token, token2, cardToken]) assert.ok(!diag.includes(secret), `the log does not contain ${secret}`);
console.log("✓ the log has counts only: no names, no words, no tokens");

// ---- The iPhone app holds the buttons: an "ASK" category with the three answers, sent from the
// background to /api/ask/reply; CALL and WAIT as they were. (Checked in the source: no Swift here.)
const swift = readFileSync(new URL("../mobile/ios/App/App/AppDelegate.swift", import.meta.url), "utf8");
assert.ok(swift.includes('UNNotificationCategory(identifier: "ASK"'), "the ASK category");
assert.ok(swift.includes('static let replies = ["yes", "later", "no"]') && swift.includes('identifier: "ask.\\(reply)"'), "its three answers");
assert.ok(swift.includes('"Yes, call me"') && swift.includes('"In 10 minutes"') && swift.includes('"Not now"'), "English until the app sends its words");
assert.ok(swift.includes('path: "/api/ask/reply"'), "answered in the background");
assert.ok(swift.includes('UNNotificationCategory(identifier: "CALL", actions: [acceptAction, soonAction, busyAction]') && swift.includes('UNNotificationCategory(identifier: "WAIT", actions: []'), "CALL and WAIT unchanged");
console.log("✓ the iPhone app has the ASK category and answers it in the background");

await apns.stop();
console.log("\nASK TESTS PASSED");
process.exit(0);
