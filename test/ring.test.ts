// Ringing: a call waiting alone, really ringing told once, "didn't ring" only when nothing could ring, quick answers by token.
import assert from "node:assert/strict";
import { resetRingsForTests, ringConfirmed, ringEnd, ringFrom, ringIn, ringNotShown, ringNow, ringSending, ringSent, ringStart, ringUnreached, roomOfToken, UNREACHED_MS } from "../server/ring";

resetRingsForTests();
const t0 = 1_000_000;
const ring = ringStart("aaaaaaaaaa", "seat-max-1", t0);
assert.equal(ringIn("aaaaaaaaaa", "seat-max-1", t0 + 1000), ring, "the caller alone in the room: it rings");
assert.equal(roomOfToken(ring.token), "aaaaaaaaaa", "the token finds the room");
assert.equal(ringConfirmed(ring), true, "ringing: told once");
assert.equal(ringConfirmed(ring), false, "not told twice");
assert.deepEqual(ringNow(ring), { t: "ring", state: "ringing" });

// Someone else is the one alone now (the caller left and the other came): that ring is over.
assert.equal(ringIn("aaaaaaaaaa", "seat-ezgi-1", t0 + 2000), null);
assert.equal(roomOfToken(ring.token), null, "its token no longer answers anything");

// A new ring replaces the old one and gets a new token.
const a = ringStart("bbbbbbbbbb", "seat-max-1", t0);
const b = ringStart("bbbbbbbbbb", "seat-max-1", t0 + 5000);
assert.notEqual(a.token, b.token);
assert.equal(roomOfToken(a.token), null);
assert.equal(roomOfToken(b.token), "bbbbbbbbbb");

// Nobody alone (two people in the room, or nobody): nothing rings.
assert.equal(ringIn("bbbbbbbbbb", null, t0 + 6000), null);

// A ring gives up after a few minutes.
const c = ringStart("cccccccccc", "seat-max-1", t0);
assert.equal(ringIn("cccccccccc", "seat-max-1", t0 + 4 * 60_000), null);
assert.equal(roomOfToken(c.token), null);

// Answered by joining.
const d = ringStart("dddddddddd", "seat-max-1", t0);
assert.equal(ringFrom("dddddddddd"), "seat-max-1", "who is calling");
ringEnd("dddddddddd");
assert.equal(roomOfToken(d.token), null);
assert.equal(ringFrom("dddddddddd"), null);
// "Didn't ring": only after UNREACHED_MS, only once every push is answered, never while a phone
// took a VoIP push (its call screen may be ringing), and saying what was sent instead.
const e = ringStart("eeeeeeeeee", "seat-max-1", t0);
ringSending(e);
ringSending(e);
ringSent(e, "notification");
assert.equal(ringUnreached(e, t0 + UNREACHED_MS - 1), null, "too early");
assert.equal(ringUnreached(e, t0 + UNREACHED_MS), null, "a push is still on its way");
ringSent(e, null);
assert.equal(ringNow(e), null, "still just calling");
assert.equal(ringUnreached(e, t0 + UNREACHED_MS), "notification");
assert.equal(ringUnreached(e, t0 + UNREACHED_MS + 1), null, "told once");
assert.deepEqual(ringNow(e), { t: "ring", state: "unreached", sent: "notification" });
assert.equal(ringConfirmed(e), true, "they open the app later: it rings after all");

const f = ringStart("ffffffffff", "seat-max-1", t0);
assert.equal(ringUnreached(f, t0 + UNREACHED_MS), "none", "nothing could be sent at all");

const g = ringStart("gggggggggg", "seat-max-1", t0);
ringSending(g);
ringSent(g, "voip");
assert.equal(ringUnreached(g, t0 + UNREACHED_MS), null, "a call screen was sent the ring: no 'didn't ring'");
ringNotShown(g);
ringSending(g);
ringSent(g, "notification");
assert.equal(ringUnreached(g, t0 + UNREACHED_MS), "notification", "its call screen couldn't show it: the notification went instead");

const h = ringStart("hhhhhhhhhh", "seat-max-1", t0);
h.reply = "busy";
assert.equal(ringConfirmed(h), false, "a quick answer stands");
assert.equal(ringUnreached(h, t0 + UNREACHED_MS), null);
console.log("ring: ok");
