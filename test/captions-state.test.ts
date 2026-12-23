// What each phone makes of the server's caption messages: what is on screen, what is in the
// messages, and what is saved. The two call engines themselves are driven (lib/call.ts in the page,
// lib/nativeCall.ts for the iPhone app's own engine, here with a stand-in for the app), with the
// message sequences the server really sends (server/pipeline.ts, server/rooms.ts).
// Run: npx tsx test/captions-state.test.ts
import assert from "node:assert/strict";
import { CallController, type CallState } from "../lib/call";
import { NativeCallController } from "../lib/nativeCall";
import { STALE_MS, clip } from "../lib/captionState";
import { mergeLines, type SavedLine } from "../lib/saved";
import type { PeerInfo, ServerMsg } from "../shared/protocol";

// ---------------------------------------------------------------- a phone, as far as the engines can tell

// The clock and the timers are the test's own: time passes only when it says so.
const T0 = 1_800_000_000_000;
let clock = T0;
let timerIds = 0;
const timers = new Map<number, { at: number; every: number; fn: () => void }>();
const g = globalThis as Record<string, unknown>;
Date.now = () => clock;
g.setTimeout = (fn: () => void, ms = 0) => (timers.set(++timerIds, { at: clock + Math.max(0, ms), every: 0, fn }), timerIds);
g.setInterval = (fn: () => void, ms = 0) => (timers.set(++timerIds, { at: clock + Math.max(1, ms), every: Math.max(1, ms), fn }), timerIds);
g.clearTimeout = g.clearInterval = (id: number) => void timers.delete(id);
/** Time passes (timers due meanwhile run, in order). */
function wait(ms: number) {
  const until = clock + ms;
  for (;;) {
    const next = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
    if (!next) break;
    clock = Math.max(clock, next[1].at);
    if (next[1].every) next[1].at += next[1].every;
    else timers.delete(next[0]);
    next[1].fn();
  }
  clock = until;
}
/** The page is asleep (the phone suspended it): time passes, its timers do not run until it wakes. */
const asleep = (ms: number) => void (clock += ms);
/** Let promises settle (the app answers the page asynchronously). */
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

const noop = () => {};
g.window = { addEventListener: noop, removeEventListener: noop };
g.document = { addEventListener: noop, removeEventListener: noop, visibilityState: "visible" };
g.fetch = async () => ({ ok: true });
function storage() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), size: () => m.size };
}
g.localStorage = storage();

const ROOM = "abc123";
const LANG = { speaks: "en-AU", reads: "en-AU" } as never;
const EZGI: PeerInfo = { id: "p-ezgi", name: "Ezgi", lang: { speaks: "tr-TR", reads: "tr-TR" } as never, inRoom: false };
const IVAN: PeerInfo = { id: "p-ivan", name: "Ivan", lang: { speaks: "ru-RU", reads: "ru-RU" } as never, inRoom: false };

type Msg = Record<string, unknown> & { t: string };
/** The server's messages, as it words them. Ids as the pipeline makes them: room, speaker, language, start, number. */
const mine = (n: number) => `${ROOM}-A-tr-k3x9-${n}`;
const hers = (n: number) => `${ROOM}-B-en-k3xa-${n}`;
const his = (n: number) => `${ROOM}-C-en-k3xb-${n}`;
const cap = (id: string, stage: string, text: string, tail?: string, from = EZGI.id): Msg => ({ t: "caption", id, from, stage, text, ...(tail ? { tail } : {}) });
const own = (id: string, text: string, final: boolean): Msg => ({ t: "own", id, text, final });
const pair = (id: string, source: string, translation: string): Msg => ({ t: "pair", id, source, translation });
const joined = (peer: PeerInfo): Msg => ({ t: "peer-joined", peer, offer: false });

/** `link`: this phone's connection to the server drops (false) or is back (true). */
type Engine = { name: string; state: () => CallState; got: (m: Msg) => void; leave: () => void; link: (up: boolean) => void; raw: unknown };

/** A call in the page's own engine (lib/call.ts). */
function web(): Engine {
  const local = { getVideoTracks: () => [], getAudioTracks: () => [], getTracks: () => [] } as unknown as MediaStream;
  const c = new CallController(ROOM, "seat", LANG, local, {});
  const any = c as unknown as { onServer(m: ServerMsg): void; patchParticipant(id: string, p: object): void; recomputePhase(): void; set(p: object): void };
  return {
    name: "page",
    raw: c,
    state: c.getState,
    got: (m) => {
      any.onServer(m as unknown as ServerMsg);
      // Connected to whoever joins (WebRTC, not part of this test), so the call counts as started.
      if (m.t === "peer-joined") {
        any.patchParticipant((m.peer as PeerInfo).id, { connected: true });
        any.recomputePhase();
      }
    },
    leave: () => c.leave(),
    // What the engine does when its socket closes, and when the server greets it again ("joined").
    link: (up) => any.set({ reconnecting: !up }),
  };
}

/**
 * The iPhone app's call engine, as far as the page can tell (mobile/ios NativeCall.swift): it
 * passes the server's messages on as they arrive and keeps a record of the call so far, which a
 * page that attaches later (answered on the phone's call screen, or reloaded mid-call) replays.
 * It records what the app records: finished captions only, never a passing one.
 */
function app(keeps: "as the app" | "everything" = "as the app") {
  const KEPT = ["caption", "own", "pair", "media", "captions", "joined", "peer-joined", "peer-left", "peer-info", "ring", "error", "usage"];
  const record: string[] = [];
  const LOCAL = { muted: false, noMic: false, camOn: false, camLive: false, facing: "user", audioOnly: true, inRoom: false, canSwitchCamera: false, reconnecting: false };
  /** What the page asked the app to send to the server. */
  const sent: Msg[] = [];
  const peers = new Map<string, PeerInfo>();
  let listeners = new Map<string, (e: Record<string, unknown>) => void>();
  let hold: Promise<void> | null = null;
  const snapshot = () => ({
    room: ROOM,
    peerId: "seat",
    selfId: "p-me",
    kind: peers.size > 1 ? "group" : "pair",
    max: peers.size > 1 ? 8 : 2,
    startedAt: T0,
    joined: true,
    local: LOCAL,
    peers: [...peers.values()].map((info) => ({ id: info.id, info, connected: true, failed: false, videoOk: false, remoteCam: false, partnerAudioOnly: false, away: false, bg: false, noMic: false, hasVideo: false, hasAudio: true })),
    messages: [...record],
  });
  const plugin = {
    addListener: async (event: string, cb: (e: Record<string, unknown>) => void) => (listeners.set(event, cb), { remove: async () => {} }),
    attach: async () => {
      const s = snapshot();
      await hold;
      return { snapshot: s };
    },
    send: async (o: { msg: string }) => void sent.push(JSON.parse(o.msg) as Msg),
    leave: async () => {},
    handOver: async () => {},
  };
  const emit = (event: string, data: Record<string, unknown>) => listeners.get(event)?.({ room: ROOM, ...data });
  const api = {
    /** A message from the server reaches the app: recorded, and passed on to the page if one is listening. */
    got(m: Msg) {
      if (m.t === "peer-joined") peers.set((m.peer as PeerInfo).id, m.peer as PeerInfo);
      if (m.t === "peer-left") peers.delete(m.peerId as string);
      if (KEPT.includes(m.t) && (keeps === "everything" || m.t !== "caption" || ["final", "refined"].includes(m.stage as string))) record.push(JSON.stringify(m));
      emit("server", { msg: JSON.stringify(m) });
    },
    emit,
    sent,
    /** The page (a new one after a reload) shows the call the app has going. `slow`: its answer waits until released. */
    async page(slow = false): Promise<Engine & { release: () => Promise<void> }> {
      (g as { Capacitor?: unknown }).Capacitor = { isNativePlatform: () => true, Plugins: { SimpaticoRTC: plugin } };
      listeners = new Map();
      let release = noop;
      hold = slow ? new Promise<void>((r) => (release = r)) : null;
      const c = new NativeCallController(ROOM, "seat", LANG, null, {});
      const attached = c.attach();
      if (!slow) assert.ok(await attached, "the page attaches to the app's call");
      return {
        name: "app",
        raw: c,
        state: c.getState,
        got: (m) => api.got(m),
        leave: () => c.leave(),
        // The app tells the page about its own connection to the server.
        link: (up) => emit("local", { ...LOCAL, reconnecting: !up }),
        release: async () => {
          release();
          assert.ok(await attached);
        },
      };
    },
  };
  return api;
}

/** What the call screen saves of a call (components/CallScreen.tsx talk()): finished lines, both languages. */
const saved = (s: CallState): SavedLine[] =>
  s.transcript
    .filter((l) => l.final && l.text && !l.media)
    .map((l) => ({ who: l.who, name: l.from ? s.names[l.from] : undefined, said: l.who === "me" ? l.text : l.other, read: l.who === "me" ? l.other : l.text, at: l.at }));
/** The messages as the person reads them: who, the words, finished or not, the other language. */
const lines = (s: CallState) => s.transcript.map((l) => ({ id: l.id, who: l.who, from: l.from, text: l.text, final: l.final, other: l.other }));
const shown = (s: CallState) => s.captions.map((c) => ({ id: c.id, from: c.from, text: c.text, tail: c.tail, stage: c.stage, done: c.doneAt !== null }));
const line = (s: CallState, id: string) => s.transcript.find((l) => l.id === id);
const caption = (s: CallState, id: string) => s.captions.find((c) => c.id === id);

let failed = 0;
async function check(what: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    console.log(`✓ ${what}`);
  } catch (err) {
    failed++;
    console.log(`✗ ${what}\n    ${String((err as Error).message).split("\n").slice(0, 6).join("\n    ")}`);
  }
}
/** The same check in both engines: the page's own, and the app's with the page attached from the start. */
async function both(what: string, fn: (e: Engine) => void | Promise<void>) {
  await check(`${what} (page)`, () => fn(web()));
  await check(`${what} (app)`, async () => fn(await app().page()));
}

// ---------------------------------------------------------------- one line, as the server sends it

await both("a long sentence grows phrase by phrase; the faint preview is replaced, never kept, and goes when the sentence ends", (e) => {
  e.got(joined(EZGI));
  const id = hers(1) + "~s";
  // Live reading style: the preview alone first (no settled words yet).
  e.got(cap(id, "steady", "", "I was"));
  assert.deepEqual(shown(e.state()), [{ id, from: EZGI.id, text: "", tail: "I was", stage: "steady", done: false }]);
  assert.equal(e.state().transcript.length, 0, "a preview alone is not in the messages");
  e.got(cap(id, "steady", "I was thinking,"));
  assert.equal(caption(e.state(), id)?.tail, undefined, "the preview went when its words settled");
  e.got(cap(id, "steady", "I was thinking,", "maybe we"));
  e.got(cap(id, "steady", "I was thinking,", "maybe we could"));
  assert.equal(caption(e.state(), id)?.tail, "maybe we could", "the preview is replaced, not added to");
  assert.equal(line(e.state(), id)?.text, "I was thinking,", "the messages hold settled words only");
  e.got(cap(id, "steady", "I was thinking, maybe we could meet"));
  e.got(pair(id, "Düşünüyordum da, belki yarın buluşabiliriz.", "I was thinking, maybe we could meet tomorrow."));
  e.got(cap(id, "final", "I was thinking, maybe we could meet tomorrow."));
  assert.deepEqual(shown(e.state()), [{ id, from: EZGI.id, text: "I was thinking, maybe we could meet tomorrow.", tail: undefined, stage: "final", done: true }]);
  assert.deepEqual(lines(e.state()), [{ id, who: "them", from: EZGI.id, text: "I was thinking, maybe we could meet tomorrow.", final: true, other: "Düşünüyordum da, belki yarın buluşabiliriz." }]);
  assert.deepEqual(saved(e.state()).map((l) => [l.who, l.name, l.said, l.read]), [["them", "Ezgi", "Düşünüyordum da, belki yarın buluşabiliriz.", "I was thinking, maybe we could meet tomorrow."]]);
});

await both("a short sentence: its original words reach the phone before the caption does, and are kept with it", (e) => {
  // steadyEmit() tells the room the line settled (the "pair") before it sends the finished
  // caption; nothing of a short sentence was on screen before that.
  e.got(joined(EZGI));
  const id = hers(2) + "~s";
  e.got(cap(id, "steady", "", "Sure"));
  e.got(pair(id, "Tabii.", "Sure."));
  e.got(cap(id, "final", "Sure."));
  assert.equal(line(e.state(), id)?.other, "Tabii.", "what she said, in her language");
  assert.deepEqual(saved(e.state()).map((l) => [l.said, l.read]), [["Tabii.", "Sure."]]);
});

await both("the whole sentence takes the line's place when its last phrase could not be translated: nothing doubled, nothing left over", (e) => {
  e.got(joined(EZGI));
  const id = hers(3) + "~s";
  e.got(cap(id, "steady", "It just would not"));
  e.got(cap(id, "steady", "It just would not", "transl"));
  e.got(pair(id, "Bir türlü çevirmedi.", "It simply refused to translate."));
  // Not a longer version of what was shown: another wording altogether.
  e.got(cap(id, "final", "It simply refused to translate."));
  assert.deepEqual(shown(e.state()), [{ id, from: EZGI.id, text: "It simply refused to translate.", tail: undefined, stage: "final", done: true }]);
  assert.deepEqual(lines(e.state()), [{ id, who: "them", from: EZGI.id, text: "It simply refused to translate.", final: true, other: "Bir türlü çevirmedi." }]);
});

await both("a finished line never changes again: a repeated or late message for it is dropped, also once it has left the screen", (e) => {
  e.got(joined(EZGI));
  const id = hers(4) + "~s";
  e.got(cap(id, "steady", "See you"));
  e.got(cap(id, "final", "See you on Friday."));
  e.got(cap(id, "steady", "See you", "on Fri"));
  assert.equal(caption(e.state(), id)?.text, "See you on Friday.");
  assert.equal(caption(e.state(), id)?.tail, undefined);
  // Half a minute on, the call no longer lists the finished caption; the line in the messages stays finished.
  wait(31_000);
  e.got(cap(id, "steady", "See you", "on Fri"));
  e.got(cap(hers(5) + "~s", "steady", "Next"));
  assert.deepEqual(lines(e.state())[0], { id, who: "them", from: EZGI.id, text: "See you on Friday.", final: true, other: undefined });
  assert.equal(caption(e.state(), id), undefined, "a late message does not bring a finished caption back");
  assert.equal(saved(e.state()).length, 1, "and it is still in the saved conversation");
});

await both("words the recogniser took back (a line that ends with no words) leave the screen and the messages", (e) => {
  e.got(joined(EZGI));
  // Word by word (no translator): shown while recognised, then gone (closeOpen() with nothing left).
  e.got(cap(hers(6), "live", "ghost"));
  assert.equal(line(e.state(), hers(6))?.text, "ghost");
  e.got(cap(hers(6), "final", ""));
  assert.deepEqual(shown(e.state()), []);
  assert.deepEqual(lines(e.state()), [], "no ghost of them is left in the messages");
  // The preview alone, then nothing.
  e.got(cap(hers(7) + "~s", "steady", "", "uh"));
  e.got(cap(hers(7) + "~s", "final", ""));
  assert.deepEqual(shown(e.state()), []);
  assert.deepEqual(lines(e.state()), []);
});

await both("my own words: shown as I speak, finished once, with how they were read", (e) => {
  e.got(joined(EZGI));
  e.got(own(mine(1), "Hi", false));
  e.got(own(mine(1), "Hi there", false));
  assert.deepEqual(lines(e.state()), [{ id: mine(1), who: "me", from: null, text: "Hi there", final: false, other: undefined }]);
  e.got(own(mine(1), "Hi there.", true));
  e.got(pair(mine(1) + "~s", "Hi there.", "Selam."));
  assert.deepEqual(lines(e.state()), [{ id: mine(1), who: "me", from: null, text: "Hi there.", final: true, other: "Selam." }]);
  // Words that were only noise: the line is taken back while I am still talking, then new words come.
  e.got(own(mine(2), "uh", false));
  e.got(own(mine(2), "", true));
  assert.equal(e.state().transcript.length, 1);
  e.got(own(mine(2), "So", false));
  e.got(own(mine(2), "So, Friday?", true));
  assert.deepEqual(saved(e.state()).map((l) => [l.who, l.said, l.read]), [["me", "Hi there.", "Selam."], ["me", "So, Friday?", undefined]]);
  assert.equal(e.state().captions.length, 0, "my own words are never among their captions");
});

await both("a typed message, and the words of someone who speaks my language (no translation)", (e) => {
  e.got(joined(EZGI));
  // Typed by her: the finished caption, then both languages.
  const t = `${ROOM}-B-en-k3xa-t9`;
  e.got(cap(t, "final", "On my way"));
  e.got(pair(t, "Yoldayım", "On my way"));
  // Typed by me.
  const m = `${ROOM}-A-tr-k3x9-t3`;
  e.got(own(m, "ok \u{1F44D}", true));
  e.got(pair(m, "ok \u{1F44D}", "tamam \u{1F44D}"));
  // Someone who speaks my language: their words as said.
  e.got(cap(his(1) + "-src", "live", "G'day", undefined, IVAN.id));
  e.got(cap(his(1) + "-src", "final", "G'day mate.", undefined, IVAN.id));
  assert.deepEqual(lines(e.state()), [
    { id: t, who: "them", from: EZGI.id, text: "On my way", final: true, other: "Yoldayım" },
    { id: m, who: "me", from: null, text: "ok \u{1F44D}", final: true, other: "tamam \u{1F44D}" },
    { id: his(1) + "-src", who: "them", from: IVAN.id, text: "G'day mate.", final: true, other: undefined },
  ]);
});

await both("two people talking over each other: each line keeps its own speaker and its own words", (e) => {
  e.got(joined(EZGI));
  e.got(joined(IVAN));
  const a = hers(8) + "~s";
  const b = his(2) + "~s";
  e.got(cap(a, "steady", "", "I think"));
  e.got(cap(b, "steady", "No wait,", undefined, IVAN.id));
  e.got(cap(a, "steady", "I think we should"));
  e.got(cap(b, "steady", "No wait,", "listen", IVAN.id));
  e.got(pair(b, "Нет, подожди, послушай.", "No wait, listen."));
  e.got(cap(b, "final", "No wait, listen.", undefined, IVAN.id));
  e.got(cap(a, "steady", "I think we should", "go"));
  e.got(pair(a, "Bence gitmeliyiz.", "I think we should go."));
  e.got(cap(a, "final", "I think we should go."));
  assert.deepEqual(lines(e.state()), [
    { id: b, who: "them", from: IVAN.id, text: "No wait, listen.", final: true, other: "Нет, подожди, послушай." },
    { id: a, who: "them", from: EZGI.id, text: "I think we should go.", final: true, other: "Bence gitmeliyiz." },
  ]);
  assert.deepEqual(saved(e.state()).map((l) => l.name), ["Ivan", "Ezgi"]);
  assert.ok(shown(e.state()).every((c) => c.done && !c.tail));
});

await both("other scripts pass through whole: right to left, joined emoji, letters with marks", (e) => {
  e.got(joined(EZGI));
  const id = hers(9) + "~s";
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
  const marks = "e\u0301a\u0308"; // e + acute, a + diaeresis, as separate marks
  e.got(cap(id, "steady", `مرحبا ${family}`, "كيف"));
  e.got(cap(id, "final", `مرحبا ${family} كيف حالك؟ ${marks}`));
  assert.equal(caption(e.state(), id)?.text, `مرحبا ${family} كيف حالك؟ ${marks}`);
  assert.equal(line(e.state(), id)?.text, `مرحبا ${family} كيف حالك؟ ${marks}`);
});

// ---------------------------------------------------------------- lines whose last word never comes

await both("the last thing they said before hanging up is kept: on screen, in the messages and in the saved conversation", (e) => {
  // The server stops the speaker's captions when they leave; the sentence in flight gets its last
  // phrase as an ordinary update and is never marked finished (measured: no "final" follows).
  e.got(joined(EZGI));
  e.got(cap(hers(1) + "~s", "final", "Thanks for today."));
  const id = hers(2) + "~s";
  e.got(cap(id, "steady", "Talk soon,", "bye"));
  e.got({ t: "peer-left", peerId: EZGI.id });
  assert.equal(e.state().phase, "ended", "one to one: the call is over here too");
  assert.deepEqual(lines(e.state()).map((l) => [l.text, l.final]), [["Thanks for today.", true], ["Talk soon,", true]]);
  assert.equal(saved(e.state()).length, 2, "both sentences are saved");
});

await both("in a group, someone leaves mid-sentence: their words stay, and the last phrase still arrives", (e) => {
  e.got(joined(EZGI));
  e.got(joined(IVAN));
  const id = hers(1) + "~s";
  e.got(cap(id, "steady", "I have to go,"));
  e.got({ t: "peer-left", peerId: EZGI.id });
  assert.deepEqual(lines(e.state()).map((l) => [l.text, l.final]), [["I have to go,", true]], "kept as it stood");
  // Her last phrase lands after she has gone (the translator was still writing it).
  e.got(cap(id, "steady", "I have to go, see you all tomorrow."));
  assert.equal(line(e.state(), id)?.text, "I have to go, see you all tomorrow.");
  wait(STALE_MS + 2_000);
  assert.deepEqual(lines(e.state()).map((l) => [l.text, l.final]), [["I have to go, see you all tomorrow.", true]]);
  assert.ok(shown(e.state()).every((c) => c.done), "and no caption of hers is left as still being said");
  assert.deepEqual(saved(e.state()).map((l) => [l.name, l.read]), [["Ezgi", "I have to go, see you all tomorrow."]]);
});

await both("I hang up while they are mid-sentence, and with my own last words still being recognised: both are saved as they stood", (e) => {
  e.got(joined(EZGI));
  e.got(cap(hers(1) + "~s", "steady", "And one more thing", "before"));
  e.got(own(mine(1), "Sorry, I have to", false));
  e.leave();
  assert.deepEqual(lines(e.state()).map((l) => [l.who, l.text, l.final]), [["them", "And one more thing", true], ["me", "Sorry, I have to", true]]);
  assert.equal(saved(e.state()).length, 2);
});

await both("a line whose end got lost (a connection that dropped) is kept as it stands after a while, and the next words are not held up", (e) => {
  e.got(joined(EZGI));
  const id = hers(1) + "~s";
  e.got(cap(id, "steady", "The train leaves at", "nine"));
  e.got(own(mine(1), "At what", false));
  wait(STALE_MS - 5_000);
  assert.equal(caption(e.state(), id)?.doneAt, null, "still waiting: nothing is cut short early");
  assert.equal(line(e.state(), id)?.final, false);
  wait(7_000);
  assert.deepEqual(shown(e.state()), [{ id, from: EZGI.id, text: "The train leaves at", tail: undefined, stage: "steady", done: true }]);
  assert.deepEqual(lines(e.state()).map((l) => [l.who, l.text, l.final]), [["them", "The train leaves at", true], ["me", "At what", true]]);
  assert.equal(saved(e.state()).length, 2, "it is in the saved conversation from now on");
  // The server finishes it after all: its wording is the line's.
  e.got(cap(id, "final", "The train leaves at nine."));
  assert.deepEqual(lines(e.state())[0], { id, who: "them", from: EZGI.id, text: "The train leaves at nine.", final: true, other: undefined });
  // A preview with no settled words is not words to keep.
  e.got(cap(hers(2) + "~s", "steady", "", "um"));
  wait(STALE_MS + 2_000);
  assert.equal(caption(e.state(), hers(2) + "~s"), undefined);
  assert.equal(line(e.state(), hers(2) + "~s"), undefined);
});

await both("my own connection drops mid-sentence: the line is not given up on while nothing can be heard, and the rest of it shows when the connection is back", (e) => {
  e.got(joined(EZGI));
  const id = hers(1) + "~s";
  e.got(cap(id, "steady", "The train leaves", "at"));
  e.link(false);
  wait(3 * 60_000);
  assert.equal(caption(e.state(), id)?.doneAt, null, "still open: silence means nothing while the connection is down");
  assert.equal(line(e.state(), id)?.final, false);
  // Back: the server sends what was missed (rooms.ts catchUp()), a moment later.
  e.link(true);
  wait(2_000);
  assert.equal(caption(e.state(), id)?.doneAt, null, "what was missed is given time to arrive");
  e.got(pair(id, "Tren dokuzda kalkıyor.", "The train leaves at nine."));
  e.got(cap(id, "final", "The train leaves at nine."));
  assert.deepEqual(shown(e.state()), [{ id, from: EZGI.id, text: "The train leaves at nine.", tail: undefined, stage: "final", done: true }]);
  assert.deepEqual(saved(e.state()).map((l) => [l.said, l.read]), [["Tren dokuzda kalkıyor.", "The train leaves at nine."]]);
});

await both("the page was asleep (the phone suspended it): a line is not given up on before the messages that waited with it are in", (e) => {
  e.got(joined(EZGI));
  const id = hers(1) + "~s";
  e.got(cap(id, "steady", "The train leaves", "at"));
  asleep(5 * 60_000);
  // Awake: the timers that were due run first, the messages that arrived meanwhile after them.
  wait(0);
  assert.equal(caption(e.state(), id)?.doneAt, null, "still open");
  e.got(cap(id, "final", "The train leaves at nine."));
  assert.equal(caption(e.state(), id)?.text, "The train leaves at nine.");
  assert.deepEqual(saved(e.state()).map((l) => l.read), ["The train leaves at nine."]);
  // And had nothing come, it would have been kept as it stood after the usual wait.
  const next = hers(2) + "~s";
  e.got(cap(next, "steady", "See you", "there"));
  asleep(5 * 60_000);
  wait(0);
  assert.equal(line(e.state(), next)?.final, false);
  wait(STALE_MS);
  assert.equal(line(e.state(), next)?.final, true);
  assert.deepEqual(saved(e.state()).map((l) => l.read), ["The train leaves at nine.", "See you"]);
});

await both("someone who keeps talking is never cut short: a long sentence stays open while its words keep coming", (e) => {
  e.got(joined(EZGI));
  const id = hers(1) + "~s";
  let text = "One";
  for (let i = 0; i < 30; i++) {
    text += ` and ${i}`;
    e.got(cap(id, "steady", text, "more"));
    wait(4_000);
  }
  assert.equal(caption(e.state(), id)?.doneAt, null);
  assert.equal(line(e.state(), id)?.final, false);
  e.got(cap(id, "final", text + "."));
  assert.equal(line(e.state(), id)?.text, text + ".");
});

// ---------------------------------------------------------------- the saved conversation

await both("lines that arrive in one burst (caught up after a reconnection) are all saved, in order", (e) => {
  e.got(joined(EZGI));
  // rooms.ts catchUp(): everything missed, at once.
  for (let n = 1; n <= 6; n++) {
    e.got(pair(hers(n) + "~s", `söz ${n}`, `line ${n}`));
    e.got(cap(hers(n) + "~s", "final", `line ${n}`));
  }
  const s = saved(e.state());
  assert.equal(new Set(s.map((l) => l.at)).size, 6, "no two lines share a moment");
  const kept = mergeLines([], s);
  assert.deepEqual(kept.map((l) => l.read), [1, 2, 3, 4, 5, 6].map((n) => `line ${n}`));
  assert.deepEqual(kept.map((l) => l.said), [1, 2, 3, 4, 5, 6].map((n) => `söz ${n}`));
});

await check("joining the lines from before a reload to the lines since never drops one of two different lines", () => {
  const l = (at: number, who: "me" | "them", read: string): SavedLine => ({ at, who, read });
  assert.equal(mergeLines([], [l(5, "them", "a"), l(5, "them", "b")]).length, 2, "two lines of the same moment, same side");
  assert.equal(mergeLines([l(5, "them", "a"), l(5, "them", "b")], []).length, 2);
  const both = mergeLines([l(5, "them", "a"), l(5, "them", "b"), l(6, "me", "c")], [l(5, "them", "a2"), l(5, "them", "b2"), l(7, "them", "d")]);
  assert.deepEqual(both.map((x) => x.read), ["a2", "b2", "c", "d"], "the newer version of each, nothing twice");
});

/** A call with a few things said, as the server sends it. Time passes between the sentences. */
function talk(e: { got: (m: Msg) => void }, from = 1) {
  const say = (n: number) => {
    const id = hers(n) + "~s";
    e.got(cap(id, "steady", `Part one of ${n},`, "part"));
    wait(1500);
    e.got(own(mine(n), `Cevap ${n}`, false));
    e.got(cap(id, "steady", `Part one of ${n}, part two`));
    wait(700);
    e.got(own(mine(n), `Cevap ${n}.`, true));
    e.got(pair(mine(n) + "~s", `Cevap ${n}.`, `Answer ${n}.`));
    e.got(pair(id, `${n} numaralı cümle.`, `Part one of ${n}, part two.`));
    e.got(cap(id, "final", `Part one of ${n}, part two.`));
    wait(3000);
  };
  for (let n = from; n < from + 3; n++) say(n);
}
const TALKED = (ns: number[]) => ns.flatMap((n) => [`Part one of ${n}, part two.`, `Answer ${n}.`]);
/**
 * The same from the app's record alone, with no page there when it was said: the record holds my
 * words as they were recognised and her captions only once finished, so my answer comes first.
 */
const RECORDED = (ns: number[]) => ns.flatMap((n) => [`Answer ${n}.`, `Part one of ${n}, part two.`]);

await check("the app's engine, page reloaded mid-call: every line once, in the order and at the times it was said, both languages", async () => {
  g.localStorage = storage();
  const phone = app();
  const before = await phone.page();
  before.got(joined(EZGI));
  talk(before);
  const prior = saved(before.state());
  assert.deepEqual(prior.map((l) => l.read), TALKED([1, 2, 3]));
  // The page goes (the phone took its memory back); the call carries on in the app.
  await settle();
  wait(60_000);
  const after = await phone.page();
  assert.deepEqual(lines(after.state()), lines(before.state()), "the messages are as they were");
  assert.deepEqual(after.state().transcript.map((l) => l.at), before.state().transcript.map((l) => l.at), "each line at the time it was said");
  talk(after, 4);
  const kept = mergeLines(prior, saved(after.state()));
  assert.deepEqual(kept.map((l) => l.read), TALKED([1, 2, 3, 4, 5, 6]), "nothing twice, nothing lost, in order");
  assert.ok(kept.every((l) => l.said && l.read), "both languages on every line");
});

await check("the app's engine, call answered on the phone's call screen before the page was up: what was said meanwhile is all there, in order", async () => {
  g.localStorage = storage();
  const phone = app();
  phone.got(joined(EZGI));
  talk(phone);
  const e = await phone.page();
  assert.deepEqual(saved(e.state()).map((l) => l.read), RECORDED([1, 2, 3]));
  assert.deepEqual(mergeLines([], saved(e.state())).map((l) => l.read), RECORDED([1, 2, 3]), "none lost for sharing a moment");
  assert.ok(saved(e.state()).every((l) => l.said && l.read), "both languages on every line");
  const at = e.state().transcript.map((l) => l.at);
  assert.deepEqual(at, [...at].sort((a, b) => a - b), "in time order");
});

await check("the app's engine: words that reach the page just before the app's record does stay after the earlier lines", async () => {
  g.localStorage = storage();
  const phone = app();
  phone.got(joined(EZGI));
  talk(phone);
  // The page is listening already; the app's answer (the call so far) is still on its way.
  const e = await phone.page(true);
  await settle();
  const now = hers(9) + "~s";
  phone.got(cap(now, "steady", "And right now"));
  await e.release();
  assert.equal(lines(e.state()).at(-1)?.id, now, "the sentence being said is the newest line");
  const at = e.state().transcript.map((l) => l.at);
  assert.deepEqual(at, [...at].sort((a, b) => a - b), "and the times agree");
  phone.got(pair(now, "Ve şu anda.", "And right now."));
  phone.got(cap(now, "final", "And right now."));
  assert.deepEqual(saved(e.state()).map((l) => l.read), [...RECORDED([1, 2, 3]), "And right now."]);
});

await check("the app's engine: a page that replays the call so far ends with the same messages as one that heard it live", async () => {
  for (const keeps of ["as the app", "everything"] as const) {
    g.localStorage = storage();
    const phone = app(keeps);
    const live = await phone.page();
    live.got(joined(EZGI));
    talk(live);
    live.got(cap(hers(7), "live", "ghost"));
    live.got(cap(hers(7), "final", ""));
    live.got(cap(hers(8) + "~s", "final", "Done."));
    live.got(cap(hers(8) + "~s", "steady", "Do"));
    await settle();
    wait(60_000);
    const replayed = await phone.page();
    assert.deepEqual(lines(replayed.state()), lines(live.state()), `the app keeps ${keeps}`);
  }
});

await check("the app's engine, moving the call to the page's engine: a sentence that finishes meanwhile is not lost", async () => {
  g.localStorage = storage();
  const phone = app();
  const e = await phone.page();
  e.got(joined(EZGI));
  e.got(cap(hers(1) + "~s", "steady", "Can you hear"));
  // lib/soundCheck.ts found no sound: the app's engine is stopping (lib/nativeCall.ts moveToPage).
  (e.raw as unknown as { moving: boolean }).moving = true;
  e.got(pair(hers(1) + "~s", "Beni duyabiliyor musun?", "Can you hear me?"));
  e.got(cap(hers(1) + "~s", "final", "Can you hear me?"));
  e.got(own(mine(1), "Yes.", true));
  assert.deepEqual(saved(e.state()).map((l) => [l.who, l.read ?? l.said]), [["them", "Can you hear me?"], ["me", "Yes."]]);
  // Nothing else of the stopping engine is acted on: its seat being handed over is not the call ending.
  e.got({ t: "peer-left", peerId: EZGI.id });
  assert.equal(e.state().participants.length, 1);
  assert.notEqual(e.state().phase, "ended");
});

// ---------------------------------------------------------------- the two engines, side by side

await check("the same messages give the same captions and the same messages list in both engines", async () => {
  g.localStorage = storage();
  const a = web();
  const b = await app().page();
  const script: (Msg | number)[] = [
    joined(EZGI),
    joined(IVAN),
    own(mine(1), "Mer", false),
    own(mine(1), "Merhaba.", true),
    pair(mine(1) + "~s", "Merhaba.", "Hello."),
    1200,
    cap(hers(1) + "~s", "steady", "", "Hi, how"),
    cap(hers(1) + "~s", "steady", "Hi, how are you,"),
    cap(his(1) + "~s", "steady", "", "Wait", IVAN.id),
    cap(hers(1) + "~s", "steady", "Hi, how are you,", "I was"),
    pair(his(1) + "~s", "Подождите.", "Wait."),
    cap(his(1) + "~s", "final", "Wait.", undefined, IVAN.id),
    900,
    pair(hers(1) + "~s", "Selam, nasılsın, seni düşünüyordum.", "Hi, how are you, I was thinking of you."),
    cap(hers(1) + "~s", "final", "Hi, how are you, I was thinking of you."),
    cap(hers(1) + "~s", "final", "Hi, how are you, I was thinking of you."),
    cap(hers(1) + "~s", "steady", "Hi, how", "late"),
    2000,
    cap(hers(2), "live", "word by"),
    cap(hers(2), "live", "word by word"),
    cap(hers(2), "refined", "Word by word."),
    pair(hers(2), "Kelime kelime.", "Word by word."),
    cap(hers(3), "live", "noise"),
    cap(hers(3), "final", ""),
    cap(hers(4) + "~s", "steady", "It would not"),
    pair(hers(4) + "~s", "Çevirmedi.", "It refused."),
    cap(hers(4) + "~s", "final", "It refused."),
    own(mine(2), "uh", false),
    own(mine(2), "", true),
    31_000,
    cap(hers(1) + "~s", "steady", "Hi, how", "later still"),
    cap(his(2) + "~s", "steady", "I am", "leaving", IVAN.id),
    cap(hers(5) + "~s", "steady", "Still here", "and"),
    { t: "peer-left", peerId: IVAN.id },
    cap(his(2) + "~s", "steady", "I am leaving now.", undefined, IVAN.id),
    STALE_MS + 5_000,
    cap(hers(6) + "~s", "steady", "", "last"),
  ];
  for (const step of script) {
    if (typeof step === "number") wait(step);
    else {
      a.got(step);
      b.got(step);
    }
    assert.deepEqual(shown(b.state()), shown(a.state()), `captions after ${JSON.stringify(step)}`);
    assert.deepEqual(lines(b.state()), lines(a.state()), `messages after ${JSON.stringify(step)}`);
  }
  assert.deepEqual(saved(b.state()), saved(a.state()), "and the same saved conversation");
  assert.deepEqual(
    lines(a.state()).map((l) => [l.who, l.text, l.final, l.other]),
    [
      ["me", "Merhaba.", true, "Hello."],
      ["them", "Hi, how are you, I was thinking of you.", true, "Selam, nasılsın, seni düşünüyordum."],
      ["them", "Wait.", true, "Подождите."],
      ["them", "Word by word.", true, "Kelime kelime."],
      ["them", "It refused.", true, "Çevirmedi."],
      ["them", "I am leaving now.", true, undefined],
      ["them", "Still here", true, undefined],
    ],
  );
});

// ---------------------------------------------------------------- typed messages

await check("a long typed message is cut between characters, never through one (both engines cut with the same function)", async () => {
  assert.equal(clip("a".repeat(999) + "\u{1F600}", 1000), "a".repeat(999));
  assert.equal(clip("ab\u{1F600}", 4), "ab\u{1F600}");
  assert.equal(clip("", 4), "");
  const phone = app();
  const e = await phone.page();
  const typed = (text: string) => {
    phone.sent.length = 0;
    assert.ok((e.raw as NativeCallController).sendTyped(text));
    return phone.sent.find((m) => m.t === "typed")?.text as string;
  };
  assert.equal(typed("  hello  "), "hello");
  assert.equal(typed("a".repeat(1200)), "a".repeat(1000));
  // The emoji is two UTF-16 units, the 1000th and the 1001st: half of it would show as a broken character.
  assert.equal(typed("a".repeat(999) + "\u{1F600} and more"), "a".repeat(999));
  assert.equal(typed("a".repeat(998) + "\u{1F600} and more"), "a".repeat(998) + "\u{1F600}");
});

if (failed) console.log(`\n${failed} failed`);
process.exit(failed ? 1 : 0);
