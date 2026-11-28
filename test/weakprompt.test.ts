// "Weak connection. Switch to audio only?": after "Not now" we only ask again when the call gets
// quite bad (3 drops, or weak for minutes), and remember the answer for the next call.
// Run: npx tsx test/weakprompt.test.ts
import assert from "node:assert/strict";
import { DROP_MERGE_MS, MAX_DISMISSALS, REMEMBER_KEY, REMEMBER_MS, SUSTAINED_WEAK_MS, WeakPrompt, rememberedNotNow } from "../lib/weakPrompt";

const mem = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
};
const S = 1000;
let t = 1_000_000_000;
const weak = (p: WeakPrompt, since: number | null = t - 10 * S) => p.check({ now: t, weak: true, weakSince: since, audioOnly: false });
const fine = (p: WeakPrompt) => p.check({ now: t, weak: false, weakSince: null, audioOnly: false });
/** One real outage: the connection drops and comes back. */
const drop = (p: WeakPrompt) => {
  t += 30 * S;
  return p.noteDrop(t);
};

// 1. First weak connection in a call: ask. "Not now" → weak again: no ask.
let st = mem();
let p = new WeakPrompt(t, st);
assert.equal(fine(p).show, false);
assert.equal(weak(p).show, true, "first weak connection asks");
p.dismiss(t);
assert.equal(weak(p).show, false);
t += 2 * 60 * S;
assert.equal(weak(p, t - 30 * S).show, false, "weak again after Not now: still quiet");
assert.equal(fine(p).show, false);
t += 10 * 60 * S;
assert.equal(weak(p, t - 60 * S).show, false, "still quiet much later");
console.log("✓ after Not now, a weak connection alone does not ask again");

// 2. Drops: 1 and 2 stay quiet, the 3rd asks once more (logged as a re-ask).
assert.equal(drop(p), true);
assert.equal(weak(p).show, false);
drop(p);
assert.equal(weak(p).show, false);
drop(p);
let r = weak(p);
assert.equal(r.show, true, "3 drops since Not now: ask again");
assert.deepEqual(r.reask, { drops: 3, reason: "drops", dismissals: 1 });
assert.equal(weak(p).reask, undefined, "the re-ask is reported once");
// Even if the connection reads fine between checks, a fresh drop keeps the question up.
assert.equal(fine(p).show, true, "right after a drop");
t += 2 * 60 * S;
assert.equal(fine(p).show, false, "hides on a good connection a while after the drop");
assert.equal(weak(p).show, true, "and comes back while still due and weak");
console.log("✓ 3 drops since Not now ask once more");

// 3. Drops close together (each person + the socket) are one outage.
let q = new WeakPrompt(t, mem());
q.dismiss(t);
t += 60 * S;
assert.equal(q.noteDrop(t), true);
assert.equal(q.noteDrop(t + 2 * S), false);
assert.equal(q.noteDrop(t + 4 * S), false, "still the same outage");
assert.equal(q.drops, 1);
assert.equal(q.noteDrop(t + 4 * S + DROP_MERGE_MS + 1), true);
assert.equal(q.drops, 2);
console.log("✓ simultaneous drops count once");

// 4. Second Not now: quiet again, needs 3 more drops; never more than MAX_DISMISSALS asks.
p.dismiss(t);
assert.equal(p.dismissals, 2);
assert.equal(weak(p).show, false, "second Not now holds");
drop(p);
drop(p);
assert.equal(weak(p).show, false, "2 drops after the second Not now: quiet");
drop(p);
assert.equal(weak(p).show, true, "3 more drops: ask once more");
p.dismiss(t);
assert.equal(p.dismissals, MAX_DISMISSALS);
for (let i = 0; i < 10; i++) drop(p);
t += SUSTAINED_WEAK_MS * 2;
assert.equal(weak(p, t - SUSTAINED_WEAK_MS * 2).show, false, "never asks again in this call");
console.log("✓ a second Not now holds for 3 more drops; at most 3 asks per call");

// 5. Remembered across calls: the next call on the same bad connection doesn't ask straight away,
//    but 3 drops still allow one ask.
assert.ok(st.m.has(REMEMBER_KEY));
p = new WeakPrompt(t, st);
assert.equal(p.remembered, true);
assert.equal(weak(p).show, false, "new call, weak at once: quiet");
drop(p);
drop(p);
assert.equal(weak(p).show, false);
drop(p);
assert.equal(weak(p).show, true, "new call: 3 drops still ask");
// After the remembered window it asks as normal again.
p = new WeakPrompt(t + REMEMBER_MS + S, st);
assert.equal(p.remembered, false);
assert.equal(rememberedNotNow(t + REMEMBER_MS + S, st), false);
assert.equal(p.check({ now: t + REMEMBER_MS + S, weak: true, weakSince: t, audioOnly: false }).show, true, "a day later it asks again");
console.log("✓ Not now is remembered across calls for a day");

// 6. Choosing audio only forgets it; audio only never shows the banner.
p = new WeakPrompt(t, st);
p.choseAudioOnly();
assert.equal(st.m.has(REMEMBER_KEY), false);
assert.equal(p.check({ now: t, weak: true, weakSince: t - 60 * S, audioOnly: true }).show, false);
assert.equal(new WeakPrompt(t, st).remembered, false, "next call asks normally");
console.log("✓ choosing audio only forgets the Not now");

// 7. Weak without a break for minutes after Not now also asks once.
p = new WeakPrompt(t, mem());
assert.equal(weak(p).show, true);
p.dismiss(t);
const since = t - 60 * S; // was already weak before the Not now: count from the Not now
t += SUSTAINED_WEAK_MS - S;
assert.equal(weak(p, since).show, false, "not yet");
t += 2 * S;
r = weak(p, since);
assert.equal(r.show, true, "weak for 5 minutes since Not now: ask");
assert.equal(r.reask?.reason, "sustained");
// A real break resets it: weak again only briefly stays quiet.
p.dismiss(t);
t += SUSTAINED_WEAK_MS + S;
assert.equal(weak(p, t - 60 * S).show, false, "a short weak spell after the second Not now stays quiet");
console.log("✓ weak for minutes on end asks once more");

// 8. Storage that throws (private mode, blocked) changes nothing else.
const bad = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => { throw new Error("blocked"); } };
p = new WeakPrompt(t, bad);
assert.equal(weak(p).show, true);
p.dismiss(t);
p.choseAudioOnly();
assert.equal(rememberedNotNow(t, bad), false);
assert.equal(rememberedNotNow(t, null), false);
console.log("✓ blocked storage is harmless");

console.log("weak connection prompt: all passed");
