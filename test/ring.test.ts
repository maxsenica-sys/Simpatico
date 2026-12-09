// Ringing: a call waiting alone, the other phone reached once, quick answers by token.
import assert from "node:assert/strict";
import { resetRingsForTests, ringEnd, ringFrom, ringIn, ringSeen, ringStart, roomOfToken } from "../server/ring";

resetRingsForTests();
const t0 = 1_000_000;
const ring = ringStart("aaaaaaaaaa", "seat-max-1", t0);
assert.equal(ringIn("aaaaaaaaaa", "seat-max-1", t0 + 1000), ring, "the caller alone in the room: it rings");
assert.equal(roomOfToken(ring.token), "aaaaaaaaaa", "the token finds the room");
assert.equal(ringSeen(ring), true, "reached: told once");
assert.equal(ringSeen(ring), false, "not told twice");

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
console.log("ring: ok");
