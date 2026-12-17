// "Active now" / "Active N min ago" from calls: while someone is in a call they are active for
// their private rooms; the moment the call ends, "last active" starts from then (server.ts).
// Needs the server on :3000 (see the other e2e scripts).
import WebSocket from "ws";

const BASE = process.env.BASE ?? "http://localhost:3000";
const WS = BASE.replace(/^http/, "ws") + "/ws";
const rnd = () => Array.from({ length: 10 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 36)]).join("");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (cond, label) => {
  console.log(`${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failed++;
};

const pair = rnd(); // Bea and Al's private room
const callRoom = rnd(); // the room Bea is calling in (with someone else)
const beaSeat = "seat-bea-" + rnd();
const alSeat = "seat-al-" + rnd();
const lang = { speaks: "en-AU", reads: "en-AU", ui: "en" };
const look = async () => (await fetch(`${BASE}/api/waiting?codes=${pair}:${alSeat}`)).json();

// Before: nothing known.
let r = await look();
ok(!r.active?.[pair] && r.seenAgo?.[pair] === undefined, "nothing known before");

// Bea opens the app's home screen, then leaves it to start a call: "gone" at that moment.
await fetch(`${BASE}/api/active`, { method: "POST", body: JSON.stringify({ name: "Bea", rooms: [{ code: pair, seat: beaSeat }] }), headers: { "Content-Type": "application/json" } });
r = await look();
ok(r.active?.[pair]?.[0] === "Bea", "home screen open: Active now");

// In a call: active, even after the home screen said "gone" (it raced the call's join).
const ws = new WebSocket(WS);
await new Promise((res, rej) => (ws.on("open", res), ws.on("error", rej)));
const joined = new Promise((res) => ws.on("message", (d) => JSON.parse(d.toString()).t === "joined" && res()));
ws.send(JSON.stringify({ t: "join", room: callRoom, peerId: beaSeat + "x", lang, name: "Bea", presence: { name: "Bea", rooms: [{ code: pair, seat: beaSeat }] } }));
await joined;
await fetch(`${BASE}/api/active`, { method: "POST", body: JSON.stringify({ name: "Bea", rooms: [{ code: pair, seat: beaSeat }], gone: true }), headers: { "Content-Type": "application/json" } });
r = await look();
ok(r.active?.[pair]?.[0] === "Bea", "in a call: Active now (home screen's late 'gone' ignored)");

// Bea's own seat doesn't see herself.
const mine = await (await fetch(`${BASE}/api/waiting?codes=${pair}:${beaSeat}`)).json();
ok(!mine.active?.[pair], "not shown to herself");

// The call ends: no longer active; last active is that moment, to the second.
ws.send(JSON.stringify({ t: "leave" }));
await sleep(300);
const endedAt = Date.now();
r = await look();
ok(!r.active?.[pair], "call ended: no longer Active now");
ok(typeof r.seenAgo?.[pair] === "number" && r.seenAgo[pair] < 2000, `last active = end of the call (${r.seenAgo?.[pair]} ms ago)`);
await sleep(1500);
r = await look();
const drift = Math.abs(r.seenAgo[pair] - (Date.now() - endedAt));
ok(drift < 1500, `counts up from the end of the call (off by ${drift} ms)`);
ws.close();

// A call connection that drops without "leave" also ends it.
const ws2 = new WebSocket(WS);
await new Promise((res) => ws2.on("open", res));
const joined2 = new Promise((res) => ws2.on("message", (d) => JSON.parse(d.toString()).t === "joined" && res()));
ws2.send(JSON.stringify({ t: "join", room: callRoom, peerId: beaSeat + "y", lang, name: "Bea", presence: { name: "Bea", rooms: [{ code: pair, seat: beaSeat }] } }));
await joined2;
r = await look();
ok(r.active?.[pair]?.[0] === "Bea", "second call: Active now");
ws2.terminate();
await sleep(500);
r = await look();
ok(!r.active?.[pair] && r.seenAgo?.[pair] < 2000, "connection dropped: last active from then");

// Turned off: forgotten at once.
await fetch(`${BASE}/api/active`, { method: "POST", body: JSON.stringify({ rooms: [{ code: pair, seat: beaSeat }], forget: true }), headers: { "Content-Type": "application/json" } });
r = await look();
ok(!r.active?.[pair] && r.seenAgo?.[pair] === undefined, "turned off: forgotten");

console.log(failed ? `\n${failed} FAILED` : "\nPRESENCE TESTS PASSED");
process.exit(failed ? 1 : 0);
