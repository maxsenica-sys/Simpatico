// The safety net for calls in the iPhone app's own engine (lib/soundCheck.ts): when a call moves to
// the page's engine because there is no sound, and all the times it must not.
// Run: npx tsx test/soundcheck.test.ts
import assert from "node:assert/strict";
import { ENGINE_REPORTS, MIN_CONNECTED_MS, SoundCheck, WATCH_MS, type Me } from "../lib/soundCheck";

const S = 1000;
const me: Me = { muted: false, noMic: false, reconnecting: false };
const muted: Me = { ...me, muted: true };

/** A call with these people, connected at t = 0; reports every 2 s from 4 s on (as the engines send them). */
function call(ids = ["q"]) {
  const c = new SoundCheck();
  for (const id of ids) c.connected(id, true, 0);
  return c;
}
/** Run reports from `from` to `to` (ms), every 2 s; `each(t)` gives them; returns the first verdict. */
function run(c: SoundCheck, from: number, to: number, each: (t: number) => void, who: Me = me) {
  for (let t = from; t <= to; t += 2 * S) {
    each(t);
    const v = c.check(t, who);
    if (v) return { ...v, at: t };
  }
  return null;
}

// 1. My voice reaches nobody: moves about 8 s in ("send").
{
  const c = call();
  const v = run(c, 4 * S, 20 * S, (t) => c.heard("q", false, me, false, t));
  assert.ok(v, "no sound sent: moves");
  assert.equal(v.why, "send");
  assert.ok(v.at >= 8 * S && v.at <= 10 * S, `within 6 to 10 s (${v.at})`);
  assert.equal(v.people, 1);
  assert.equal(c.check(30 * S, me), null, "once only");
}

// 2. It works: never, even if it stops working later (the network, not the engine).
{
  const c = call();
  c.heard("q", true, me, false, 4 * S);
  assert.equal(run(c, 6 * S, 40 * S, (t) => c.heard("q", false, me, false, t)), null);
}

// 3. Muted, or no microphone: no telling; unmuting starts the count again.
{
  const c = call();
  assert.equal(run(c, 4 * S, 20 * S, (t) => c.heard("q", false, muted, false, t), muted), null, "muted: never");
  const v = run(c, 22 * S, 40 * S, (t) => c.heard("q", false, me, false, t));
  assert.ok(v && v.why === "send" && v.at >= 26 * S, `after unmuting, three reports again (${v?.at})`);
  const d = call();
  const noMic = { ...me, noMic: true };
  assert.equal(run(d, 4 * S, 40 * S, (t) => d.heard("q", false, noMic, false, t), noMic), null, "no microphone: never");
}

// 4. They're in another app, or in the same room as me: no telling.
{
  const c = call();
  assert.equal(run(c, 4 * S, 40 * S, (t) => c.heard("q", false, me, true, t)), null);
}

// 5. Still connecting, or the connection drops in between: the count starts again.
{
  const c = new SoundCheck();
  c.heard("q", false, me, false, 2 * S); // before connected: ignored
  c.connected("q", true, 4 * S);
  c.heard("q", false, me, false, 6 * S);
  c.heard("q", false, me, false, 8 * S);
  c.connected("q", false, 9 * S);
  c.connected("q", true, 10 * S);
  c.heard("q", false, me, false, 12 * S);
  assert.equal(c.check(12 * S, me), null, "a drop starts the count again");
  c.heard("q", false, me, false, 14 * S);
  assert.equal(c.check(14 * S, me), null);
  c.heard("q", false, me, false, 16 * S);
  assert.equal(c.check(16 * S, me)?.why, "send");
}

// 6. Not before someone has been connected a few seconds, and not after the first WATCH_MS.
{
  const c = call();
  for (let t = 0; t < MIN_CONNECTED_MS; t += S) c.heard("q", false, me, false, t);
  assert.equal(c.check(MIN_CONNECTED_MS - 1, me), null, "too soon");
  const d = call();
  assert.equal(run(d, WATCH_MS + 2 * S, WATCH_MS + 20 * S, (t) => d.heard("q", false, me, false, t)), null, "too late");
}

// 7. My connection to the server is down: no verdict, and those reports don't count.
{
  const c = call();
  const down = { ...me, reconnecting: true };
  assert.equal(run(c, 4 * S, 20 * S, (t) => c.heard("q", false, down, false, t), down), null);
}

// 8. A group: only if nobody hears me. One who does means my sound goes out (it's their side).
{
  const c = call(["q", "r"]);
  const v = run(c, 4 * S, 20 * S, (t) => {
    c.heard("q", false, me, false, t);
    c.heard("r", false, me, false, t);
  });
  assert.equal(v?.why, "send", "nobody hears me");
  const d = call(["q", "r"]);
  const w = run(d, 4 * S, 40 * S, (t) => {
    d.heard("q", false, me, false, t);
    d.heard("r", t === 4 * S, me, false, t);
  });
  assert.equal(w, null, "someone heard me");
  // Someone not yet heard from (connected later): wait for them.
  const e = call(["q"]);
  e.connected("r", true, 7 * S);
  const x = run(e, 4 * S, 12 * S, (t) => e.heard("q", false, me, false, t));
  assert.equal(x, null, "r connected only just now: wait");
}

// 9. Their voice doesn't arrive while they talk ("receive"): only after longer than "send".
{
  const c = call();
  c.speaking("q", true, 3 * S);
  const v = run(c, 4 * S, 30 * S, (t) => c.received("q", false, false, t));
  assert.ok(v && v.why === "receive", "they talk, nothing arrives: moves");
  assert.ok(v.at >= 12 * S && v.at <= 16 * S, `${v.at}`);
}

// 10. "receive" never: they aren't talking (muted, silent, or only typing), or it worked once.
{
  const c = call();
  assert.equal(run(c, 4 * S, 40 * S, (t) => c.received("q", false, false, t)), null, "not talking");
  const d = call();
  d.speaking("q", true, 3 * S);
  d.speaking("q", false, 5 * S);
  assert.equal(run(d, 4 * S, 40 * S, (t) => d.received("q", false, false, t)), null, "talked only before it went quiet");
  const e = call();
  e.speaking("q", true, 3 * S);
  e.received("q", true, false, 4 * S);
  assert.equal(run(e, 6 * S, 40 * S, (t) => e.received("q", false, false, t)), null, "it worked once");
  const f = call();
  f.speaking("q", true, 3 * S);
  assert.equal(run(f, 4 * S, 40 * S, (t) => f.received("q", false, true, t)), null, "same room or away");
}

// 11. Their phone sends nothing (their own check moves their call): mine waits long enough for
// theirs, and their move (a reconnect) starts my count again.
{
  const c = call();
  c.speaking("q", true, 3 * S);
  for (let t = 4 * S; t <= 10 * S; t += 2 * S) {
    c.received("q", false, false, t);
    assert.equal(c.check(t, me), null, `not yet at ${t}`);
  }
  c.connected("q", false, 11 * S); // their phone moved to the page's engine
  c.speaking("q", false, 11 * S);
  c.connected("q", true, 14 * S);
  c.received("q", true, false, 20 * S);
  assert.equal(run(c, 22 * S, 40 * S, (t) => c.received("q", t < 24 * S, false, t)), null);
}

// 12. The phone's call audio not running at all (app builds that report it).
{
  const c = call();
  let v = null;
  for (let t = 2 * S, n = 0; t <= 20 * S && !v; t += 2 * S, n++) {
    c.engine(false, me, t);
    v = c.check(t, me);
  }
  assert.equal(v?.why, "engine");
  const d = call();
  d.engine(true, me, 7 * S);
  for (let t = 8 * S; t <= 30 * S; t += 2 * S) d.engine(false, me, t);
  assert.equal(d.check(30 * S, me), null, "it ran once: never");
  const e = call();
  for (let t = 0; t < MIN_CONNECTED_MS; t += S) e.engine(false, me, t);
  assert.equal(e.check(MIN_CONNECTED_MS - 1, me), null, "not in the first seconds (the phone's call system is still starting the sound)");
  assert.ok(ENGINE_REPORTS >= 3);
}

// 13. Someone who left is forgotten.
{
  const c = call(["q", "r"]);
  c.left("r");
  const v = run(c, 4 * S, 20 * S, (t) => c.heard("q", false, me, false, t));
  assert.equal(v?.why, "send");
  assert.equal(v?.people, 1);
}

console.log("soundcheck: all passed");
