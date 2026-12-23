// End-to-end: In person when the phone misbehaves. What iOS does to a conversation that runs for a
// while: connections dropped mid-sentence (twice), a dead connection while the app is in the
// background with the microphone still on (the iPhone app), a slow uplink, the audio stuck
// "interrupted" (a phone call, Siri), a microphone that reports itself muted while it works, a
// language changed while the connection is down, and End while reconnecting.
// Usage: BASE=http://localhost:3000 node test/e2e-inperson-stress.mjs (server wired to test/mock-soniox.ts;
// run the mock with MOCK_SONIOX_CONNECT_MS=600, like the real service, for the backlog step to
// mean anything). ONLY=drops,backlog,ghost,… runs some steps.
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = process.env.BASE ?? "http://localhost:3000";
const ONLY = process.env.ONLY ? process.env.ONLY.split(",") : null;
const step = (s) => console.log("•", s);
const out = (f) => fileURLToPath(new URL(`./out/${f}`, import.meta.url));
const wav = fileURLToPath(new URL("./speech.wav", import.meta.url));
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`, "--autoplay-policy=no-user-gesture-required"] });
const errors = [];

/**
 * In the page before it loads: every socket (with what it sent and received), every microphone
 * track, a visibility switch, a way to make connections fail, a "half-open" connection (it takes
 * what is sent and never delivers it; nothing comes back), a slow uplink, and audio that iOS has
 * "interrupted".
 */
const spy = () => {
  window.__sockets = [];
  const Real = window.WebSocket;
  window.WebSocket = class extends Real {
    constructor(url, ...a) {
      super(window.__wsFail ? "ws://localhost:1/" : url, ...a);
      this.__sent = [];
      this.__got = [];
      this.__openedAt = Date.now();
      this.__hidden = document.visibilityState !== "visible";
      this.addEventListener("message", (e) => typeof e.data === "string" && this.__got.push(JSON.parse(e.data)));
      window.__sockets.push(this);
      // A slow uplink: what is sent waits in a queue that drains at `__uplink` bytes a second.
      if (window.__uplink) {
        const q = [];
        let held = 0;
        const realSend = Real.prototype.send.bind(this);
        Object.defineProperty(this, "bufferedAmount", { get: () => held + Real.prototype.__lookupGetter__("bufferedAmount").call(this) });
        this.send = (x) => {
          this.__sent.push(x);
          const n = typeof x === "string" ? x.length : x.byteLength;
          q.push([x, n]);
          held += n;
        };
        let last = Date.now();
        let budget = 0;
        const pump = setInterval(() => {
          if (this.readyState > 1) return clearInterval(pump);
          const now = Date.now();
          budget += ((now - last) / 1000) * window.__uplink;
          last = now;
          while (q.length && q[0][1] <= budget) {
            const [x, n] = q.shift();
            budget -= n;
            held -= n;
            realSend(x);
          }
          if (!q.length) budget = 0;
        }, 20);
      } else {
        const realSend = this.send.bind(this);
        this.send = (x) => {
          this.__sent.push(x);
          realSend(x);
        };
      }
    }
  };
  /** The connection still looks open but is dead both ways (a network change, iOS asleep). */
  window.__halfOpen = (ws) => {
    let held = 0;
    Object.defineProperty(ws, "bufferedAmount", { get: () => held });
    ws.send = (x) => (held += typeof x === "string" ? x.length : x.byteLength);
    ws.onmessage = null;
    ws.__dead = true;
  };
  window.__tracks = [];
  window.__gumFail = false;
  const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async (c) => {
    if (window.__gumFail) throw new DOMException("in use", "NotReadableError");
    const s = await gum(c);
    window.__tracks.push(...s.getTracks());
    return s;
  };
  // A microphone that says it is muted (window.__muted) whatever it really is.
  const mutedGet = Object.getOwnPropertyDescriptor(MediaStreamTrack.prototype, "muted").get;
  Object.defineProperty(MediaStreamTrack.prototype, "muted", { get() { return window.__muted ? true : mutedGet.call(this); }, configurable: true });
  // Audio "interrupted" by iOS (a call, Siri): the state says so and resume() never settles.
  const stateGet = Object.getOwnPropertyDescriptor(BaseAudioContext.prototype, "state").get;
  Object.defineProperty(BaseAudioContext.prototype, "state", { get() { return window.__interrupted ? "interrupted" : stateGet.call(this); }, configurable: true });
  const resume = AudioContext.prototype.resume;
  AudioContext.prototype.resume = function () {
    return window.__interrupted ? new Promise(() => {}) : resume.call(this);
  };
  let vis = "visible";
  Object.defineProperty(Document.prototype, "visibilityState", { get: () => vis, configurable: true });
  Object.defineProperty(Document.prototype, "hidden", { get: () => vis !== "visible", configurable: true });
  window.__setVisible = (on) => {
    vis = on ? "visible" : "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    if (on) window.dispatchEvent(new Event("pageshow"));
  };
};

const fresh = async () => {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true, locale: "en-AU", permissions: ["microphone"] });
  await ctx.addInitScript(spy);
  const p = await ctx.newPage();
  p.on("pageerror", (e) => {
    errors.push(e.message);
    console.log("  page error:", e.message);
  });
  await p.goto(BASE);
  await p.evaluate(() => {
    localStorage.setItem("talk.name", "Max");
    localStorage.setItem("talk.gender", "m");
    localStorage.setItem("talk.keep", "0");
    sessionStorage.setItem("talk.splash", "1");
  });
  return p;
};
const talk = async (p, before) => {
  await p.goto(BASE + "/talk");
  if (before) await p.evaluate(before);
  await p.getByRole("button", { name: "Start" }).click();
  await p.locator(".ip-live").waitFor({ timeout: 10000 });
  await p.waitForFunction(() => document.querySelector(".ip-half.me .cap")?.textContent.length > 3 && document.querySelector(".ip-half.them .cap")?.textContent.length > 3, null, { timeout: 30000 });
};
const caps = (p) => p.evaluate(() => [...document.querySelectorAll(".ip-half p.cap")].map((x) => ({ id: x.dataset.id, live: !x.classList.contains("done"), text: x.textContent })));
/** Captions that came from this connection (server ids carry the connection's own epoch). */
const newCaps = (p, n) =>
  p.waitForFunction(
    (n) => {
      const ws = window.__sockets.at(-1);
      const ids = new Set(ws.__got.filter((m) => m.t === "cap" && (m.text || m.tail)).map((m) => m.id));
      return ws.readyState === 1 && ids.size >= n;
    },
    n,
    { timeout: 30000 },
  );
const wait = (p, ms) => p.waitForTimeout(ms);
const run = (name) => !ONLY || ONLY.includes(name);

try {
  if (run("drops")) {
    step("The connection drops mid-sentence, twice: lines from before stay, none is left 'still being said', no id is shown twice");
    const p = await fresh();
    await talk(p);
    for (let round = 1; round <= 2; round++) {
      // Wait for a sentence in progress on the current connection, then cut it.
      const open = () =>
        p.evaluate(() => {
          const last = new Map();
          for (const m of window.__sockets.at(-1).__got) if (m.t === "cap") last.set(m.id, m.stage);
          return [...last].filter(([, st]) => st !== "final" && st !== "refined").map(([id]) => id);
        });
      await p.waitForFunction(() => {
        const last = new Map();
        for (const m of window.__sockets.at(-1).__got) if (m.t === "cap") last.set(m.id, m.stage);
        return [...last.values()].some((st) => st !== "final" && st !== "refined");
      }, null, { timeout: 20000 });
      const cut = await open();
      const n = await p.evaluate(() => window.__sockets.length);
      await p.evaluate(() => window.__sockets.at(-1).close());
      await p.waitForFunction((n) => window.__sockets.length > n && window.__sockets.at(-1).readyState === 1, n, { timeout: 15000 });
      await newCaps(p, 2);
      await wait(p, 4000);
      const now = await caps(p);
      const stale = now.filter((c) => cut.includes(c.id) && c.live);
      console.log(`  round ${round}: cut mid-sentence ${JSON.stringify(cut)} | still 'live' afterwards: ${JSON.stringify(stale.map((c) => c.id))}`);
      if (stale.length) throw new Error("a line from the dropped connection is still shown as being said: " + JSON.stringify(stale));
      const ids = now.map((c) => c.id);
      if (new Set(ids).size !== ids.length) throw new Error("a caption id is shown twice: " + JSON.stringify(ids));
    }
    // The "talking" sign belongs to a sentence on the live connection, not one the drop cut off.
    const talking = await p.evaluate(() => {
      const ws = window.__sockets.at(-1);
      const own = ws.__got.filter((m) => m.t === "own");
      return { shown: document.querySelectorAll(".ip-talking").length, fromNow: own.length };
    });
    console.log("  talking signs:", JSON.stringify(talking));
    const st = await p.evaluate(() => [...document.querySelectorAll(".ip-own-list p")].length);
    if (!st) throw new Error("what each person said should still be listed");
    await p.screenshot({ path: out("inperson-stress-1-drops.png") });
    await p.context().close();
  }

  if (run("talking")) {
    step("Cut off while someone is talking, then quiet: the 'talking' sign does not stay on");
    const p = await fresh();
    await talk(p);
    await p.waitForFunction(() => !!document.querySelector(".ip-talking"), null, { timeout: 20000 });
    const n = await p.evaluate(() => window.__sockets.length);
    // The connection drops while they talk, and nothing more is said: no audio reaches the new connection.
    await p.evaluate(() => {
      const ws = window.WebSocket;
      window.WebSocket = class extends ws {
        constructor(...a) {
          super(...a);
          const s = this.send.bind(this);
          this.send = (x) => (typeof x === "string" ? s(x) : undefined);
        }
      };
      window.__sockets.at(-1).close();
    });
    await p.waitForFunction((n) => window.__sockets.length > n && window.__sockets.at(-1).readyState === 1, n, { timeout: 15000 });
    await wait(p, 4000);
    const sign = await p.locator(".ip-talking").count();
    const live = (await caps(p)).filter((c) => c.live);
    const previews = await p.locator(".cap-preview p").count();
    console.log("  'talking' signs after the drop:", sign, "| lines still 'live':", live.length, "| words still previewed:", previews);
    if (previews) throw new Error("words from the dropped connection are still previewed as being said");
    if (sign) throw new Error("the 'talking' sign stayed on after the connection that showed it was gone");
    if (live.length) throw new Error("lines from the dropped connection still shown as being said: " + JSON.stringify(live));
    await p.context().close();
  }

  if (run("backlog")) {
    step("Connection down for a while with people still talking: once it is back, everything said meanwhile is transcribed, not only the last few seconds");
    const p = await fresh();
    await talk(p);
    await p.evaluate(() => {
      window.__wsFail = true;
      window.__sockets.at(-1).close();
    });
    await wait(p, 15000);
    const n = await p.evaluate(() => window.__sockets.length);
    await p.evaluate(() => (window.__wsFail = false));
    await p.waitForFunction((n) => window.__sockets.length > n && window.__sockets.at(-1).__got.some((m) => m.t === "ready"), n, { timeout: 15000 });
    // Only the backlog: stop sending anything new, and let it be transcribed.
    const r = await p.evaluate(async () => {
      const ws = window.__sockets.at(-1);
      await new Promise((r) => setTimeout(r, 1500));
      const frames = ws.__sent.filter((x) => typeof x !== "string").length;
      ws.send = () => {};
      await new Promise((r) => setTimeout(r, 5000));
      const own = new Map();
      for (const m of ws.__got) if (m.t === "own") own.set(m.id, m.text);
      const words = [...own.values()].join(" ").split(/\s+/).filter(Boolean).length;
      return { frames, words };
    });
    // The stand-in transcriber hears one word in every 300 ms of audio.
    const expected = Math.floor(r.frames / 3);
    console.log("  backlog sent:", r.frames, "frames (", (r.frames / 10).toFixed(1), "s ) | words transcribed:", r.words, "of about", expected);
    if (r.frames < 50) throw new Error("the speech said while the connection was down should have been sent once it was back");
    if (r.words < expected * 0.8) throw new Error("most of the backlog was never transcribed");
    await p.context().close();
  }

  if (run("background")) {
    step("iPhone app in the background, microphone still on: the connection dies there; it is replaced there, without waiting to be back on screen");
    const p = await fresh();
    await talk(p);
    const n = await p.evaluate(() => window.__sockets.length);
    await p.evaluate(() => {
      window.__setVisible(false);
      window.__halfOpen(window.__sockets.at(-1));
    });
    await p.waitForFunction((n) => window.__sockets.length > n && window.__sockets.at(-1).readyState === 1, n, { timeout: 40000 });
    const hidden = await p.evaluate(() => window.__sockets.at(-1).__hidden);
    if (!hidden) throw new Error("the new connection should have been made while still in the background");
    // And what was said meanwhile reaches it: captions keep coming while still away.
    await newCaps(p, 2);
    const sent = await p.evaluate(() => window.__sockets.at(-1).__sent.filter((x) => typeof x !== "string").length);
    console.log("  replaced in the background; audio frames sent on the new connection:", sent);
    await p.evaluate(() => window.__setVisible(true));
    await wait(p, 3000);
    if (await p.locator(".ip-stuck").count()) throw new Error("no Continue needed");
    await p.context().close();
  }

  if (run("slow")) {
    step("A slow uplink (slower than the audio itself): it is not taken for a dead connection over and over");
    const p = await fresh();
    await talk(p, () => (window.__uplink = 12000));
    const n = await p.evaluate(() => window.__sockets.length);
    // Back in the app a few times (each time it checks the connection), with audio still queued.
    for (let i = 0; i < 8; i++) {
      await wait(p, 5000);
      await p.evaluate(() => window.dispatchEvent(new Event("focus")));
    }
    const s = await p.evaluate(() => ({ sockets: window.__sockets.length, behind: window.__sockets.at(-1).bufferedAmount }));
    console.log("  sockets:", n, "→", s.sockets, "| still to send:", s.behind);
    if (s.sockets !== n) throw new Error("a slow but working connection was dropped and made again " + (s.sockets - n) + " times");
    step("…and when it does drop with audio still waiting to leave the phone, that audio goes out first on the next connection");
    const lostFrames = await p.evaluate(() => {
      window.__uplink = 0;
      const ws = window.__sockets.at(-1);
      // Speech still waiting in the socket when it dies: the frames whose bytes are in bufferedAmount.
      let left = ws.bufferedAmount;
      const frames = [];
      for (let i = ws.__sent.length - 1; i >= 0 && left > 32; i--) {
        const x = ws.__sent[i];
        left -= typeof x === "string" ? x.length : x.byteLength;
        if (typeof x !== "string") frames.unshift(Array.from(x.slice(0, 64)).join(","));
      }
      window.__lostFrames = frames;
      ws.close();
      return frames.length;
    });
    await p.waitForFunction((n) => window.__sockets.length > n && window.__sockets.at(-1).__sent.filter((x) => typeof x !== "string").length >= window.__lostFrames.length, n, { timeout: 15000 });
    const resent = await p.evaluate(() => {
      const first = window.__sockets.at(-1).__sent.filter((x) => typeof x !== "string").slice(0, window.__lostFrames.length).map((x) => Array.from(x.slice(0, 64)).join(","));
      return first.filter((f, i) => f === window.__lostFrames[i]).length;
    });
    console.log("  frames that never left the phone:", lostFrames, "| sent first on the next connection:", resent);
    if (lostFrames < 5 || resent !== lostFrames) throw new Error("audio stuck in the dead connection should be sent again, first, on the next one");
    await p.context().close();
  }

  if (run("interrupted")) {
    step("The audio stays 'interrupted' (a phone call) and resuming it never answers: the Continue button still shows; once it's over, one tap carries on");
    const p = await fresh();
    await talk(p);
    await p.evaluate(() => {
      window.__interrupted = true;
      for (const t of window.__tracks) t.stop();
    });
    await p.getByRole("alertdialog").getByRole("button", { name: "Continue" }).waitFor({ timeout: 30000 });
    await p.screenshot({ path: out("inperson-stress-2-interrupted.png") });
    const n = await p.evaluate(() => window.__sockets.at(-1).__got.filter((m) => m.t === "cap").length);
    // The call is over: it carries on by itself, or (if the card is still there) with one tap.
    await p.evaluate(() => (window.__interrupted = false));
    await p.getByRole("alertdialog").getByRole("button", { name: "Continue" }).click({ timeout: 3000 }).catch(() => {});
    await p.locator(".ip-stuck").waitFor({ state: "detached", timeout: 15000 });
    await p.waitForFunction((n) => window.__sockets.at(-1).__got.filter((m) => m.t === "cap").length > n + 3, n, { timeout: 30000 });
    await p.context().close();
  }

  if (run("muted")) {
    step("The microphone says it is muted but its sound keeps coming: it is not restarted (which cuts speech) and no Continue button shows");
    const p = await fresh();
    await talk(p);
    const tracks = await p.evaluate(() => window.__tracks.length);
    await p.evaluate(() => (window.__muted = true));
    await wait(p, 25000);
    const after = await p.evaluate(() => window.__tracks.length);
    const stuck = await p.locator(".ip-stuck").count();
    console.log("  microphone tracks:", tracks, "→", after, "| Continue shown:", !!stuck);
    if (after !== tracks) throw new Error("a working microphone was restarted " + (after - tracks) + " times");
    if (stuck) throw new Error("a working microphone should not ask for Continue");
    await p.evaluate(() => (window.__muted = false));
    await p.context().close();
  }

  if (run("langs")) {
    step("Their language worked out, then changed while the connection is down: the new connection is told both languages");
    const p = await fresh();
    await talk(p);
    await p.waitForFunction(() => /Español/.test(document.querySelector(".ip-half.them .ip-lang")?.textContent ?? ""), null, { timeout: 20000 });
    // Back on a new connection: it starts with the language that was worked out.
    let n = await p.evaluate(() => window.__sockets.length);
    await p.evaluate(() => window.__sockets.at(-1).close());
    await p.waitForFunction((n) => window.__sockets.length > n && window.__sockets.at(-1).readyState === 1, n, { timeout: 15000 });
    let start = await p.evaluate(() => window.__sockets.at(-1).__sent.map((x) => (typeof x === "string" ? JSON.parse(x) : null)).find((m) => m?.t === "start"));
    console.log("  start after the drop:", JSON.stringify({ mine: start.mine, theirs: start.theirs }));
    if (start.theirs !== "es") throw new Error("the language worked out on the first connection should be sent again");
    // Now changed while down.
    n = await p.evaluate(() => window.__sockets.length);
    await p.evaluate(() => {
      window.__wsFail = true;
      window.__sockets.at(-1).close();
    });
    await wait(p, 500);
    await p.locator(".ip-half.them .ip-lang").click();
    await p.locator(".ip-half.them .lang-item", { hasText: "Türkçe" }).first().click();
    await p.evaluate(() => (window.__wsFail = false));
    await p.waitForFunction(() => window.__sockets.at(-1).readyState === 1 && window.__sockets.at(-1).__got.some((m) => m.t === "ready"), null, { timeout: 15000 });
    start = await p.evaluate(() => window.__sockets.at(-1).__sent.map((x) => (typeof x === "string" ? JSON.parse(x) : null)).find((m) => m?.t === "start"));
    console.log("  start after changing it while down:", JSON.stringify({ mine: start.mine, theirs: start.theirs }));
    if (start.theirs !== "tr") throw new Error("a language changed while the connection was down should reach the new one");
    await p.context().close();
  }

  if (run("end")) {
    step("End while reconnecting: it stops for good (no new connection, the microphone is let go)");
    const p = await fresh();
    await talk(p);
    await p.evaluate(() => {
      window.__wsFail = true;
      window.__sockets.at(-1).close();
    });
    await wait(p, 1200);
    await p.getByRole("button", { name: "End" }).click();
    await p.getByRole("dialog", { name: "Conversation ended" }).waitFor({ timeout: 5000 });
    const n = await p.evaluate(() => window.__sockets.length);
    await p.evaluate(() => (window.__wsFail = false));
    await wait(p, 8000);
    const s = await p.evaluate(() => ({ sockets: window.__sockets.length, open: window.__sockets.filter((w) => w.readyState <= 1).length, live: window.__tracks.filter((t) => t.readyState === "live").length }));
    console.log("  after End:", JSON.stringify(s));
    if (s.sockets !== n || s.open) throw new Error("no connection after End");
    if (s.live) throw new Error("the microphone should be let go after End");
    await p.context().close();
  }

  if (run("ghost")) {
    step("Words first shown on my side turn out to be theirs: no ghost of them stays under 'You said' or in the saved conversation; a faint preview that came to nothing is not kept as a translation");
    const p = await fresh();
    await talk(p);
    // What the server says, message by message, on the open connection (with ids of its own: the
    // mock's lines go on beside them).
    const tell = (m) => p.evaluate((m) => window.__sockets.at(-1).dispatchEvent(new MessageEvent("message", { data: JSON.stringify(m) })), m);
    const own = (half) => p.evaluate((half) => [...document.querySelectorAll(`.ip-half.${half} .ip-own-list p`)].map((x) => x.textContent), half);
    // A word or two of theirs, first heard as my language (Soniox's tag changes once it is sure).
    await tell({ t: "own", by: "me", id: "ghost-me-1", text: "Merhaba ne", final: false });
    await tell({ t: "cap", for: "them", id: "ghost-me-1~s", stage: "steady", text: "", tail: "PREVIEWGHOST" });
    await p.waitForFunction(() => [...document.querySelectorAll(".ip-half.me .ip-own-list p")].some((x) => x.textContent === "Merhaba ne"), null, { timeout: 5000 });
    // They were the other person's: the server clears my line, and the words come as theirs.
    await tell({ t: "own", by: "me", id: "ghost-me-1", text: "", final: true });
    await tell({ t: "own", by: "them", id: "ghost-them-1", text: "Merhaba ne haber", final: true });
    await tell({ t: "cap", for: "me", id: "ghost-them-1~s", stage: "final", text: "Hello what's up" });
    await tell({ t: "cap", for: "them", id: "ghost-me-1~s", stage: "final", text: "" });
    await p.waitForFunction(() => [...document.querySelectorAll(".ip-half.them .ip-own-list p")].some((x) => x.textContent === "Merhaba ne haber"), null, { timeout: 5000 });
    // Nothing but a filler: its faint preview is replaced by nothing.
    await tell({ t: "own", by: "me", id: "ghost-me-2", text: "um yeah", final: false });
    await tell({ t: "cap", for: "them", id: "ghost-me-2~s", stage: "steady", text: "", tail: "PREVIEWFILLER" });
    await tell({ t: "own", by: "me", id: "ghost-me-2", text: "um yeah", final: true });
    await tell({ t: "cap", for: "them", id: "ghost-me-2~s", stage: "final", text: "" });
    await p.waitForFunction(() => [...document.querySelectorAll(".ip-half.me .ip-own-list p")].some((x) => x.textContent === "um yeah"), null, { timeout: 5000 });
    await wait(p, 300);
    const mine = await own("me");
    const theirCaps = await p.evaluate(() => [...document.querySelectorAll(".ip-half.them p.cap")].map((x) => x.textContent));
    console.log("  you said:", JSON.stringify(mine.slice(-3)), "| on their half:", JSON.stringify(theirCaps.slice(-2)));
    if (mine.includes("Merhaba ne")) throw new Error("their words are still listed under my 'You said'");
    if (theirCaps.some((c) => /PREVIEW/.test(c))) throw new Error("a preview that came to nothing is still on their half");
    await p.getByRole("button", { name: "End" }).click();
    await p.getByRole("dialog", { name: "Conversation ended" }).waitFor({ timeout: 5000 });
    await wait(p, 800);
    const lines = await p.evaluate(
      () =>
        new Promise((res) => {
          const q = indexedDB.open("simpatico", 1);
          q.onsuccess = () => {
            const g = q.result.transaction("talks").objectStore("talks").getAll();
            g.onsuccess = () => res(g.result.flatMap((t) => t.lines.map((l) => ({ who: l.who, said: l.said ?? "", read: l.read ?? "" }))));
          };
        }),
    );
    const about = lines.filter((l) => /Merhaba|PREVIEW|um yeah/.test(l.said + l.read));
    console.log("  saved:", JSON.stringify(about));
    if (lines.some((l) => l.who === "me" && /Merhaba/.test(l.said))) throw new Error("the saved conversation has their words as a line of mine");
    if (lines.some((l) => /PREVIEW/.test(l.read))) throw new Error("the saved conversation keeps a preview that came to nothing as a translation");
    if (!lines.some((l) => l.who === "them" && l.said === "Merhaba ne haber" && l.read === "Hello what's up")) throw new Error("their line should be saved once, with its translation");
    if (lines.filter((l) => /Merhaba/.test(l.said)).length !== 1) throw new Error("their words should be saved once");
    if (!lines.some((l) => l.who === "me" && l.said === "um yeah" && !l.read)) throw new Error("my filler should be saved as said, with no translation");
    await p.context().close();
  }

  if (errors.length) throw new Error("page errors: " + errors.join("; "));
  console.log("\nIN PERSON STRESS E2E PASSED");
  process.exit(0);
} catch (e) {
  console.error("\nIN PERSON STRESS E2E FAILED:", e.message);
  process.exit(1);
}
