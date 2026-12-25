// The layout guard (lib/layoutGuard.ts): the iPhone app notices when the phone reports that its
// status bar and home bar take up no room, sets the margins itself, and tells the server. Runs the
// exact script the page runs, against a stand-in for the page whose reported margins can be changed.
import assert from "node:assert/strict";
import vm from "node:vm";
import { LAYOUT_GUARD } from "../lib/layoutGuard";
import { cleanLayout } from "../server/layout";

const APP = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 SimpaticoApp/1";
const SAFARI = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1";
const IPAD = APP.replace("iPhone;", "iPad;");

type Insets = [number, number, number, number];
function page(o: { ua?: string; screen?: [number, number]; land?: boolean; env: Insets; store?: Record<string, string>; keyboard?: number; hidden?: boolean }) {
  const [sw, sh] = o.screen ?? [430, 932];
  const p = {
    env: o.env,
    land: !!o.land,
    keyboard: o.keyboard ?? 0,
    now: 1_000_000,
    timers: [] as { at: number; fn: () => void; every?: number; id: number }[],
    vars: {} as Record<string, string>,
    notes: [] as Record<string, unknown>[],
    meta: "width=device-width, initial-scale=1, viewport-fit=cover",
    metaWrites: [] as string[],
    store: { ...(o.store ?? {}) } as Record<string, string>,
    listeners: {} as Record<string, (() => void)[]>,
  };
  let ids = 0;
  const inner = () => (p.land ? [sh, sw] : [sw, sh]);
  const win: Record<string, unknown> = {
    get innerWidth() { return inner()[0]; },
    get innerHeight() { return inner()[1]; },
    devicePixelRatio: 3,
    get visualViewport() { return { width: inner()[0], height: inner()[1] - p.keyboard, scale: 1, offsetTop: 0, addEventListener() {} }; },
    addEventListener: (n: string, f: () => void) => (p.listeners[n] ??= []).push(f),
  };
  const meta = { getAttribute: () => p.meta, setAttribute: (_: string, v: string) => { p.meta = v; p.metaWrites.push(v); } };
  const sandbox = {
    window: win,
    navigator: { userAgent: o.ua ?? APP, sendBeacon: (_url: string, blob: { text: string }) => { p.notes.push(JSON.parse(blob.text)); return true; } },
    screen: { width: sw, height: sh },
    location: { pathname: "/r/abc123xyz" },
    localStorage: { getItem: (k: string) => p.store[k] ?? null, setItem: (k: string, v: string) => { p.store[k] = v; } },
    Blob: class { text: string; constructor(parts: string[]) { this.text = parts.join(""); } },
    Date: { now: () => p.now },
    setTimeout: (fn: () => void, ms: number) => { p.timers.push({ at: p.now + ms, fn, id: ++ids }); return ids; },
    setInterval: (fn: () => void, ms: number) => { p.timers.push({ at: p.now + ms, fn, every: ms, id: ++ids }); return ids; },
    clearTimeout: (id: number) => { p.timers = p.timers.filter((t) => t.id !== id); },
    getComputedStyle: (e: { probe?: boolean }) =>
      e.probe
        ? { paddingTop: `${p.env[0]}px`, paddingRight: `${p.env[1]}px`, paddingBottom: `${p.env[2]}px`, paddingLeft: `${p.env[3]}px` }
        : { fontSize: "17px" },
    document: {
      visibilityState: o.hidden ? "hidden" : "visible",
      documentElement: {
        scrollWidth: inner()[0],
        clientWidth: inner()[0],
        appendChild() {},
        removeChild() {},
        style: { setProperty: (k: string, v: string) => { p.vars[k] = v; }, removeProperty: (k: string) => { delete p.vars[k]; } },
      },
      createElement: () => ({ probe: true, style: {} }),
      querySelector: () => meta,
      addEventListener: (n: string, f: () => void) => (p.listeners[n] ??= []).push(f),
    },
  };
  vm.runInNewContext(LAYOUT_GUARD, sandbox, { timeout: 1000 });
  /** Lets this much time pass, running what falls due in order. */
  const run = (ms: number) => {
    const end = p.now + ms;
    for (;;) {
      const next = p.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      p.now = next.at;
      if (next.every) next.at += next.every;
      else p.timers = p.timers.filter((t) => t !== next);
      next.fn();
    }
    p.now = end;
  };
  /** The app comes to the front. */
  const show = () => {
    sandbox.document.visibilityState = "visible";
    for (const f of p.listeners.visibilitychange ?? []) f();
  };
  return Object.assign(p, { run, show });
}
const KEY = "simpatico.safeArea";
const px = (v: Insets) => ({ "--safe-t": `${v[0]}px`, "--safe-r": `${v[1]}px`, "--safe-b": `${v[2]}px`, "--safe-l": `${v[3]}px` });

// ---------------------------------------------------------------- all is well: nothing is touched
{
  const p = page({ env: [59, 0, 34, 0] });
  p.run(10_000);
  assert.deepEqual(p.vars, {}, "the phone's own margins are used");
  assert.deepEqual(p.notes, []);
  assert.deepEqual(JSON.parse(p.store[KEY]), { "430x932P": [59, 0, 34, 0] }, "and remembered for this way up");
  assert.deepEqual(p.metaWrites, [], "the page's settings are left alone");
  console.log("✓ margins reported properly: nothing is changed, and they are remembered");
}

// ---------------------------------------------------------------- the case from the phone: all zero
{
  const p = page({ env: [59, 0, 34, 0] });
  p.run(5000);
  p.env = [0, 0, 0, 0]; // mid-call, the phone says there is no status bar or home bar
  p.run(1000); // the next look (there is one every three seconds)
  assert.deepEqual(p.vars, px([59, 0, 34, 0]), "this phone's own earlier margins are put in at once");
  assert.deepEqual(p.notes, [], "not reported yet: it may pass by itself");
  p.run(650);
  assert.equal(p.metaWrites.length, 1, "the web view is asked to work them out again");
  assert.equal(p.meta.includes("viewport-fit=cover"), false);
  p.run(100);
  assert.equal(p.meta, "width=device-width, initial-scale=1, viewport-fit=cover", "the page's setting is put straight back");
  p.run(700);
  assert.equal(p.notes.length, 1, "still wrong: the server is told, once");
  const n = (p.notes as Record<string, unknown>[])[0];
  assert.deepEqual([n.k, n.env, n.used, n.from, n.healed], ["430x932P", [0, 0, 0, 0], [59, 0, 34, 0], "memory", false]);
  assert.equal(n.at, "r", "which kind of screen, never the call's code");
  assert.equal(JSON.stringify(n).includes("abc123xyz"), false);
  p.run(60_000);
  assert.equal(p.notes.length, 1, "and not again while it stays wrong");
  assert.deepEqual(p.vars, px([59, 0, 34, 0]));
  assert.equal(p.metaWrites.length, 4, "the web view is asked again now and then (twice so far)");
  assert.equal(p.meta, "width=device-width, initial-scale=1, viewport-fit=cover");
  // The phone's values come back: the guard's own are taken away, and the server hears how it ended.
  p.env = [59, 0, 34, 0];
  p.run(3000);
  assert.deepEqual(p.vars, {});
  assert.equal(p.notes.length, 2);
  const end = (p.notes as Record<string, unknown>[])[1];
  assert.deepEqual([end.ok, end.healed, end.heals], [true, false, 2]);
  console.log("✓ margins reported as zero mid-call: put right within three seconds, reported once, released when the phone's return");
}

// ---------------------------------------------------------------- the nudge works
{
  const p = page({ env: [0, 0, 0, 0], store: { [KEY]: JSON.stringify({ "430x932P": [59, 0, 34, 0] }) } });
  assert.deepEqual(p.vars, px([59, 0, 34, 0]), "right from before the first paint");
  p.run(650);
  p.env = [59, 0, 34, 0]; // asking again gave the right answer
  p.run(700);
  assert.deepEqual(p.vars, {});
  assert.equal(p.notes.length, 1);
  assert.deepEqual([p.notes[0].ok, p.notes[0].healed], [true, true], "the server learns that asking again was enough");
  console.log("✓ wrong from the start: right before the first paint; when asking again is enough, that is what is reported");
}

// ---------------------------------------------------------------- started in the background by an incoming call
{
  const p = page({ env: [0, 0, 0, 0], hidden: true });
  assert.deepEqual(p.vars, px([59, 0, 34, 0]), "right before it is ever seen");
  p.run(5000);
  assert.equal(p.notes.length, 1);
  assert.deepEqual([p.notes[0].bg, p.notes[0].hidden, p.notes[0].healed], [true, true, false], "the server learns it started off screen");
  const asked = p.metaWrites.length;
  // The call is answered: the app comes to the front, and the web view is asked again there and then.
  p.show();
  assert.equal(p.metaWrites.length, asked + 1);
  p.run(200);
  p.env = [59, 0, 34, 0];
  p.run(600);
  assert.deepEqual(p.vars, {}, "the phone's own margins from here on");
  const end = (p.notes as Record<string, unknown>[])[1];
  assert.deepEqual([end.ok, end.healed, end.heals], [true, true, 2]);
  // Never more than four askings in one spell, however long it lasts.
  const q = page({ env: [0, 0, 0, 0] });
  q.run(600_000);
  assert.equal(q.metaWrites.length, 8, "asked four times (each a setting taken away and put back), then left");
  assert.equal(q.notes.length, 1);
  assert.deepEqual(q.vars, px([59, 0, 34, 0]), "and the guard's margins stay in place throughout");
  console.log("✓ started off screen by an incoming call: right before it is seen, asked again when it comes to the front");
}

// ---------------------------------------------------------------- a moment of zero while loading or turning
{
  const p = page({ env: [0, 0, 0, 0] });
  assert.deepEqual(p.vars, px([59, 0, 34, 0]), "no memory yet: the known margins for a screen this size");
  p.run(300);
  p.env = [59, 0, 34, 0];
  p.run(5000);
  assert.deepEqual(p.vars, {});
  assert.deepEqual(p.notes, [], "nothing to report");
  assert.deepEqual(p.metaWrites, []);
  console.log("✓ zero for a moment (page still loading, phone turning): covered, then left alone, nothing reported");
}

// ---------------------------------------------------------------- every size of iPhone, from the table
for (const [w, h, top] of [[440, 956, 62], [430, 932, 59], [428, 926, 47], [414, 896, 48], [402, 874, 62], [393, 852, 59], [390, 844, 47], [375, 812, 50], [320, 693, 46]] as const) {
  const p = page({ screen: [w, h], env: [0, 0, 0, 0] });
  assert.deepEqual(p.vars, px([top, 0, 34, 0]), `${w}x${h}`);
  const l = page({ screen: [w, h], land: true, env: [0, 0, 0, 0] });
  assert.deepEqual(l.vars, px([0, top, 21, top]), `${w}x${h} on its side`);
}
console.log("✓ every iPhone without a home button, upright and on its side, Display Zoom included");

// ---------------------------------------------------------------- what must not be touched
{
  // On its side the top margin really is 0.
  const side = page({ land: true, env: [0, 59, 21, 59] });
  side.run(10_000);
  assert.deepEqual([side.vars, side.notes], [{}, []]);
  assert.deepEqual(JSON.parse(side.store[KEY]), { "430x932L": [0, 59, 21, 59] });
  // On its side with the keyboard up: no bottom margin, the ends still there.
  const typing = page({ land: true, env: [0, 59, 0, 59], keyboard: 200 });
  typing.run(10_000);
  assert.deepEqual([typing.vars, typing.notes, typing.store[KEY]], [{}, [], undefined], "and a margin the keyboard hid is not remembered");
  // A phone with a home button that has never reported a margin (its status bar may be hidden).
  const se = page({ screen: [375, 667], env: [0, 0, 0, 0] });
  se.run(10_000);
  assert.deepEqual([se.vars, se.notes], [{}, []]);
  // The same phone once it has: 0 is then known to be wrong.
  const se2 = page({ screen: [375, 667], env: [0, 0, 0, 0], store: { [KEY]: JSON.stringify({ "375x667P": [20, 0, 0, 0] }) } });
  assert.deepEqual(se2.vars, px([20, 0, 0, 0]));
  // iPad (windows of any size), a browser, and the keyboard upright.
  const ipad = page({ ua: IPAD, screen: [820, 1180], env: [0, 0, 0, 0] });
  ipad.run(10_000);
  assert.deepEqual([ipad.vars, ipad.notes], [{}, []]);
  const safari = page({ ua: SAFARI, env: [0, 0, 0, 0] });
  safari.run(10_000);
  assert.deepEqual([safari.vars, safari.notes, safari.timers.length], [{}, [], 0], "a browser never runs it");
  const kb = page({ env: [0, 0, 0, 0], keyboard: 336, store: { [KEY]: JSON.stringify({ "430x932P": [59, 0, 34, 0] }) } });
  assert.deepEqual(kb.vars, px([59, 0, 0, 0]), "with the keyboard up there is no home bar to keep clear of");
  console.log("✓ left alone: on its side, keyboard up, home-button phones that never had a margin, iPad, browsers");
}

// ---------------------------------------------------------------- what the server keeps
{
  const rec = cleanLayout(
    { k: "430x932P", env: [0, 0, 0, 0], used: [59, 0, 34, 0], from: "memory", healed: false, boot: 1210, good: 3, inner: [430, 932], vv: [430, 932, 1, 0], dpr: 3, font: 17, fit: true, hidden: false, bg: true, heals: 1, at: "r", flags: ["wide", "nonsense"], extra: "anything else" },
    APP,
  )!;
  assert.deepEqual(rec, { screen: "430x932P", env: [0, 0, 0, 0], used: [59, 0, 34, 0], from: "memory", healed: false, boot: 1210, good: 3, inner: [430, 932], vv: [430, 932, 1, 0], dpr: 3, font: 17, fit: true, hidden: false, bg: true, heals: 1, at: "r", flags: ["wide"], device: "iOS other (Simpatico app)", os: "18_6" });
  assert.equal(cleanLayout({ k: "hello there", env: [0, 0, 0, 0] }, APP), null);
  assert.equal(cleanLayout({ k: "430x932P", env: ["a word", 0, 0, 0] }, APP), null);
  assert.equal(cleanLayout({ k: "430x932P", env: [0, 0, 0, 0], at: "/r/abc123xyz", from: "a sentence someone said" }, APP)!.at, undefined);
  assert.equal(cleanLayout(null, APP), null);
  console.log("✓ the server keeps numbers and fixed words only");
}

console.log("\nLAYOUT GUARD TESTS PASSED");
