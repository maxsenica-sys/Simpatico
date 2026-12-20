// Group-room logic: per-language pipelines and in-room floor control. Run: npx tsx test/rooms.test.ts
import assert from "node:assert/strict";
import { admitAudio, createRoom, seat, stopSpeaking, updatePipelines } from "../server/rooms";

const fakeWs = () => ({ OPEN: 1, readyState: 1, sent: [] as unknown[], send(m: string) { this.sent.push(JSON.parse(m)); }, close() {} }) as any;
const lang = (code: string) => ({ speaks: code, reads: code, ui: code });

const room = createRoom("group")!;
const coach = seat(room, "coach-0001", lang("tr-TR"), fakeWs(), { name: "Coach", inRoom: true });
const ivan = seat(room, "ivan-00001", lang("ru-RU"), fakeWs(), { name: "Ivan", inRoom: true });
const me = seat(room, "max-000001", lang("en-AU"), fakeWs(), { name: "Max", inRoom: false });
const ayse = seat(room, "ayse-00001", lang("tr-TR"), fakeWs(), { name: "Ayşe", inRoom: true });
assert.ok(coach !== "room-full" && ivan !== "room-full" && me !== "room-full" && ayse !== "room-full");
const [C, I, M, A] = [coach, ivan, me, ayse].map((r) => (r as Exclude<typeof r, "room-full">).peer);

// 1. Per-language pipelines: each speaker's speech goes to every OTHER language present.
updatePipelines(room);
assert.deepEqual([...C.pipelines.keys()].sort(), ["en", "ru"], "coach (tr) -> en for Max, ru for Ivan");
assert.deepEqual([...I.pipelines.keys()].sort(), ["en", "tr"], "Ivan (ru) -> en, tr");
assert.deepEqual([...M.pipelines.keys()].sort(), ["ru", "tr"], "Max (en) -> ru, tr");
assert.equal(C.primaryKey, "en"); // tie on count (1 each) -> alphabetical
assert.equal(A.primaryKey, "en");
console.log("✓ one pipeline per other language; same-language readers get the original words");

// 2. Floor control among in-room phones.
const t0 = 1_000_000;
assert.equal(admitAudio(room, C, -20, t0), true, "coach talks into his own phone: gets the floor");
assert.equal(admitAudio(room, I, -34, t0 + 100), false, "Ivan's phone hears the coach from across the room: dropped");
assert.equal(admitAudio(room, A, -30, t0 + 150), false, "Ayşe's phone too");
assert.equal(admitAudio(room, M, -25, t0 + 160), true, "Max is remote: always captioned");
assert.equal(admitAudio(room, C, -21, t0 + 200), true, "coach keeps the floor");
assert.equal(admitAudio(room, A, -8, t0 + 300), true, "Ayşe speaks right into her phone, clearly louder: takes over");
assert.equal(admitAudio(room, C, -22, t0 + 400), false, "coach's phone now only hears Ayşe from afar");
console.log("✓ in-room floor: nearest phone wins, echoes of the same voice are dropped");

// 3. After the speaker stops, a much quieter phone hearing the tail of the same voice is ignored,
//    but a normal-level new speaker gets the floor.
stopSpeaking(room, A);
assert.equal(room.floor, null);
assert.equal(admitAudio(room, I, -30, Date.now() + 100), false, "tail of Ayşe's voice on Ivan's phone: ignored");
assert.equal(admitAudio(room, I, -12, Date.now() + 200), true, "Ivan himself speaks: floor");
console.log("✓ release: quiet echoes ignored, real new speaker admitted");

// One-to-one, sitting together (each on their own phone): same in-room rules as a group.
{
  const duo = createRoom("pair")!;
  const a = seat(duo, "max-000002", lang("en-AU"), fakeWs(), { name: "Max", inRoom: true });
  const b = seat(duo, "ezgi-00002", lang("tr-TR"), fakeWs(), { name: "Ezgi", inRoom: true });
  assert.ok(a !== "room-full" && b !== "room-full");
  const [X, Y] = [a, b].map((r) => (r as Exclude<typeof r, "room-full">).peer);
  assert.ok(X.inRoom && Y.inRoom, "one-to-one calls keep the same-room choice");
  assert.equal(admitAudio(duo, X, -18, t0), true, "Max talks into his phone");
  assert.equal(admitAudio(duo, Y, -32, t0 + 100), false, "Ezgi's phone hearing Max: not captioned twice");
  console.log("✓ one-to-one in the same room: no echo, each voice captioned once");
}

// Personal call links: the room opens when someone visits and closes as soon as the last
// person has left; an ordinary room keeps working for 5 minutes so a dropped call can rejoin.
{
  const { ensureRoom, getRoom, removePeer, wasRoom, EMPTY_TTL_MS } = await import("../server/rooms");
  const code = "k7mzq2wx4z";
  const pr = ensureRoom(code)!;
  assert.ok(pr, "personal room opens on demand");
  const s1 = seat(pr, "me-0000001", lang("en-AU"), fakeWs(), { name: "Max", inRoom: false });
  const s2 = seat(pr, "ezgi-00001", lang("tr-TR"), fakeWs(), { name: "Ezgi", inRoom: false });
  assert.ok(s1 !== "room-full" && s2 !== "room-full");
  removePeer(pr, (s1 as Exclude<typeof s1, "room-full">).peer, "left");
  assert.ok(getRoom(code), "still open while Ezgi is there");
  removePeer(pr, (s2 as Exclude<typeof s2, "room-full">).peer, "left");
  assert.equal(getRoom(code), undefined, "closed the moment the second person left");
  assert.ok(wasRoom(code) && wasRoom(code.toUpperCase()), "a closed room's link says its call has ended");
  assert.ok(!wasRoom("zzzzzz"), "a code that never was says so");
  assert.ok(ensureRoom(code), "and opens again next time the link is used");
  assert.equal(EMPTY_TTL_MS, 5 * 60 * 1000);
  console.log("✓ personal link rooms close as soon as both have left; other rooms after 5 minutes");
}

// A call in the iPhone app's own engine is told what each side of its connections receives
// (lib/soundCheck.ts), and can hand its seat to the page's engine without leaving the call.
{
  const { relayStatus, handOver } = await import("../server/rooms");
  const duo = createRoom("pair")!;
  const wa = fakeWs();
  const wb = fakeWs();
  let closed: number | null = null;
  wa.close = (code: number) => (closed = code);
  const a = seat(duo, "app-000001", lang("en-AU"), wa, { name: "Max", native: true });
  const b = seat(duo, "web-000001", lang("tr-TR"), wb, { name: "Ezgi" });
  assert.ok(a !== "room-full" && b !== "room-full");
  const [N, W] = [a, b].map((r) => (r as Exclude<typeof r, "room-full">).peer);
  const status = { kind: "status", cam: true, wantVideo: true, recvVideo: true, recvAudio: false, away: false };
  relayStatus(W, N, status);
  assert.deepEqual(wa.sent.at(-1), { t: "link-status", peer: W.id, side: "out", audio: false, video: true, away: false, bg: false, noMic: false }, "what they receive from the app");
  relayStatus(N, W, { ...status, recvAudio: true, recvVideo: null });
  assert.deepEqual(wa.sent.at(-1), { t: "link-status", peer: W.id, side: "in", audio: true, video: null }, "what the app receives from them");
  const before = wb.sent.length;
  relayStatus(N, W, { kind: "offer", session: "x", sdp: "y" });
  relayStatus(W, N, { kind: "candidate", session: "x", candidate: {} });
  assert.equal(wb.sent.length, before, "the page's engine is told nothing extra");
  assert.equal(wa.sent.at(-1).side, "in", "only statuses are passed on");
  handOver(W, wb);
  assert.equal(W.webOnly, undefined, "only the app's own engine hands over");
  handOver(N, wa);
  assert.equal(closed, 4000, "the app's engine stops as if the seat had been opened elsewhere");
  assert.equal(N.webOnly, true, "and may not take it back");
  assert.equal(duo.peers.size, 2, "nobody left the call");
  console.log("✓ the app's own engine is told how its sound is doing, and hands its seat to the page");
}

console.log("\nROOM TESTS PASSED");
process.exit(0);
