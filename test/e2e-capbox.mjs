// The newest words are always in view. Wherever captions or what was said are shown in a box that
// scrolls (the call's captions, your own words, the chat, In person, a saved conversation), a
// reader who is following along sees the whole newest sentence: never cut off at the bottom of the
// box with the rest waiting below it, never hidden while the box catches up. A reader who has
// scrolled back to read earlier words stays exactly where they are.
//
// Long sentences are spoken through real calls (two phones) and arrive phrase by phrase, so the
// boxes overflow while a sentence is still growing. Checked on upright and sideways iPhone sizes,
// every caption size, both reading styles, in a group, and as the iPhone app (its user agent).
//
// And in other writing: right to left (Arabic, with the whole app in Arabic), without spaces
// between words (Chinese), and with very long words (German).
//
// Against a running server wired to test/mock-soniox.ts started with long sentences:
//   MOCK_SONIOX_RUN=40 MOCK_SONIOX_BY_LANG=1 MOCK_SONIOX_WORDS="<a long sentence>" npx tsx test/mock-soniox.ts
// Usage: BASE=http://localhost:3000 node test/e2e-capbox.mjs   (ONLY=call,app,own,chat,saved,paced,group,scripts,inperson for some parts)
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = (process.env.BASE ?? "http://localhost:3000").replace(/\/$/, "");
const OUT = process.env.SHOTS ? process.env.SHOTS.replace(/\/?$/, "/") : fileURLToPath(new URL("./out/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const wav = fileURLToPath(new URL("./speech.wav", import.meta.url));
if (!existsSync(wav)) throw new Error("run test/e2e.mjs once first (it writes test/speech.wav)");
const args = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`, "--autoplay-policy=no-user-gesture-required"];
const APP_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 SimpaticoApp/1.0";
const only = process.env.ONLY ?? "";
const part = (name) => !only || only.split(",").includes(name);
const step = (s) => console.log("• " + s);
const failures = [];
const fail = (m) => {
  failures.push(m);
  console.log("  ✗ " + m);
};
const ok = (m) => console.log("  ✓ " + m);

/** The longest the newest line may be out of view while the box catches up with new words (ms). */
const CATCH_UP_MS = 600;

const browsers = [];
const open = async (name, gender, locale, view = { width: 390, height: 844 }, extra = {}) => {
  const b = await chromium.launch({ args });
  browsers.push(b);
  const ctx = await b.newContext({ viewport: view, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale, permissions: ["camera", "microphone"], ...extra });
  const p = await ctx.newPage();
  p.on("pageerror", (e) => console.log(`[${name} pageerror]`, e.message));
  await p.goto(BASE);
  await p.evaluate(([n, g]) => {
    localStorage.setItem("talk.name", n);
    localStorage.setItem("talk.gender", g);
    localStorage.setItem("talk.mediaOk", "1");
  }, [name, gender]);
  return p;
};
const closeAll = async () => {
  for (const b of browsers.splice(0)) await b.close().catch(() => {});
};

/**
 * Runs in the page: watches boxes on every frame. For each box: is the newest line (its last line
 * of text) wholly inside what the box shows? Measured in the box's own layout (so a half that is
 * turned upside down measures the same), counting what the box itself hides (its clip).
 */
const installWatch = () => {
  if (window.__w) return;
  const W = (window.__w = { boxes: {}, finger: false });
  W.look = (b) => {
    const el = document.querySelector(b.box);
    if (!el) return null;
    const lines = el.querySelectorAll(b.line);
    const p = lines[lines.length - 1];
    if (!p || !p.textContent.trim()) return null;
    const m = /inset\(([\d.]+)px(?: ([\d.]+)px)?(?: ([\d.]+)px)?/.exec(el.style.clipPath || "");
    const clipTop = m ? parseFloat(m[1]) : 0;
    const clipBottom = m ? parseFloat(m[3] ?? m[1]) : 0;
    let bottom;
    if (b.rects) {
      // Lines nested in other boxes (the chat's bubbles): where they are on screen.
      bottom = p.getBoundingClientRect().bottom - el.getBoundingClientRect().top - el.clientTop;
    } else {
      const top = (p.offsetParent === el ? p.offsetTop : p.offsetTop - el.offsetTop - el.clientTop) - el.scrollTop;
      bottom = top + p.offsetHeight;
    }
    const cs = getComputedStyle(p);
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.3;
    const shownTo = el.clientHeight - clipBottom;
    const below = bottom - shownTo; // > 0: that much of the newest line is under the edge
    const above = clipTop - (bottom - lh); // > 0: the box's own top clip covers it
    const opacity = parseFloat(getComputedStyle(el).opacity);
    return {
      hidden: below > 2 || above > 2 || bottom - lh < -2,
      below: Math.round(below * 10) / 10,
      clip: el.style.clipPath || "",
      scrollTop: el.scrollTop,
      toEnd: Math.round((el.scrollHeight - el.clientHeight - el.scrollTop) * 10) / 10,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      lines: lines.length,
      chars: p.textContent.length,
      opacity,
    };
  };
  const tick = () => {
    const now = performance.now();
    for (const b of Object.values(W.boxes)) {
      if (b.paused) continue;
      const following = !W.finger && !(b.away && document.querySelector(b.away));
      const s = following ? W.look(b) : null;
      if (!s) {
        b.since = 0;
        b.run = 0;
        continue;
      }
      b.frames++;
      if (s.scrollHeight - s.clientHeight > 4 || b.paced) b.overflowed++;
      // New words: the text grew.
      const size = s.lines * 100000 + s.chars;
      if (b.size && size > b.size) b.arrivals++;
      b.size = size;
      if (s.hidden) {
        b.hiddenFrames++;
        b.since ||= now;
        b.run++;
        const d = now - b.since;
        // A stall of the test machine (a few frames far apart) is not the box being slow: a miss
        // is one that lasted, and that the box had frames to put right.
        if (d > b.longest && b.run > 8) {
          b.longest = d;
          b.worst = s;
        }
      } else {
        b.since = 0;
        b.run = 0;
      }
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  W.watch = (name, box, line, away, rects) => (W.boxes[name] = { box, line, away, rects, frames: 0, hiddenFrames: 0, overflowed: 0, arrivals: 0, size: 0, longest: 0, worst: null, since: 0, run: 0, paused: false });
  W.reset = (name) => Object.assign(W.boxes[name], { frames: 0, hiddenFrames: 0, overflowed: 0, arrivals: 0, longest: 0, worst: null, since: 0, run: 0 });
  W.read = (name) => {
    const b = W.boxes[name];
    return { frames: b.frames, hiddenFrames: b.hiddenFrames, overflowed: b.overflowed, arrivals: b.arrivals, longest: Math.round(b.longest), worst: b.worst, now: W.look(b) };
  };
};
const watch = (p, name, box, line, away = null, rects = false) => p.evaluate(([n, b, l, a, r]) => window.__w.watch(n, b, l, a, r), [name, box, line, away, rects]);
const reset = (p, name) => p.evaluate((n) => window.__w.reset(n), name);
const read = (p, name) => p.evaluate((n) => window.__w.read(n), name);
const CAPS = [".cap-box-scroll", "p.cap", ".cap-latest"];

/**
 * Watch a box as words keep arriving (and through `change`, if given: a turn of the phone, another
 * size), then say what was seen: the newest line may be out of view only for the moment the box
 * takes to catch up, and never once it has come to rest.
 */
const follow = async (p, name, label, { ms = 4500, arrivals = 1, change = null, needOverflow = true, allow = CATCH_UP_MS } = {}) => {
  await reset(p, name);
  if (change) await change();
  const t0 = Date.now();
  let r;
  do {
    await p.waitForTimeout(Math.max(500, ms - (Date.now() - t0)));
    r = await read(p, name);
  } while (r.arrivals < arrivals && Date.now() - t0 < 25000);
  const share = r.frames ? Math.round((r.hiddenFrames / r.frames) * 100) : 0;
  const what = `${label}: newest line out of view for at most ${r.longest} ms (${share}% of ${r.frames} frames, new words ${r.arrivals} times)`;
  if (!r.frames) fail(`${label}: no words were shown to check`);
  else if (r.arrivals < arrivals) fail(`${label}: no new words arrived, nothing was tested`);
  else if (needOverflow && !r.overflowed) fail(`${label}: the box never filled up, nothing was tested`);
  else if (r.longest > allow) fail(`${what}; allowed ${allow} ms. ${JSON.stringify(r.worst)}`);
  else if (r.now?.hidden && r.longest > 0) {
    // Still out of view at the end of the watch: give it the catch-up time, then it must show.
    await p.waitForTimeout(allow);
    const again = await read(p, name);
    if (again.now?.hidden && again.longest > allow) fail(`${what}; and still out of view. ${JSON.stringify(again.now)}`);
    else ok(what);
  } else ok(what);
  return r;
};

/** A real finger on the screen (the browser scrolls, as on a phone). */
const finger = async (p) => {
  const cdp = await p.context().newCDPSession(p);
  const send = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y }] });
  return {
    /** Drag from (x, y) by dy (down the screen is positive: scrolls back to earlier words). */
    drag: async (x, y, dy, { hold = false, steps = 8 } = {}) => {
      await p.evaluate(() => (window.__w.finger = true));
      await send("touchStart", x, y);
      for (let i = 1; i <= steps; i++) {
        await send("touchMove", x, y + (dy * i) / steps);
        await p.waitForTimeout(30);
      }
      if (!hold) {
        await send("touchEnd", x, y + dy);
        await p.evaluate(() => (window.__w.finger = false));
      }
    },
    down: async (x, y) => {
      await p.evaluate(() => (window.__w.finger = true));
      await send("touchStart", x, y);
    },
    up: async (x, y) => {
      await send("touchEnd", x, y);
      await p.evaluate(() => (window.__w.finger = false));
    },
    /** The watch stops treating the box as held (a finger whose lift the page never hears about). */
    forget: () => p.evaluate(() => (window.__w.finger = false)),
  };
};
const boxPoint = (p, sel = ".cap-box-scroll") =>
  p.evaluate((sel) => {
    const r = document.querySelector(sel).getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), h: r.height };
  }, sel);
const show = (p) => p.evaluate(() => document.querySelector(".call")?.dispatchEvent(new MouseEvent("mousemove", { bubbles: true })));

/** A call between two phones: Max reads English, Ayşe reads Turkish; both microphones "speak". */
const pairCall = async ({ view = { width: 390, height: 844 }, extra = {}, prefs = null } = {}) => {
  const max = await open("Max", "m", "en-AU", view, extra);
  const ayse = await open("Ayşe", "f", "tr-TR");
  if (prefs) await max.evaluate((v) => localStorage.setItem("talk.captions.v1", JSON.stringify(v)), prefs);
  await max.goto(BASE);
  await max.getByRole("button", { name: /start a call/i }).click();
  await max.waitForURL(/\/r\//);
  const room = max.url();
  await max.getByRole("button", { name: /join with video/i }).click();
  await ayse.goto(room);
  await ayse.getByRole("button", { name: /Görüntülü katıl|join with video/i }).click();
  await max.waitForFunction(() => document.querySelector("video.remote")?.videoWidth > 0, null, { timeout: 20000 });
  await max.evaluate(installWatch);
  await ayse.evaluate(installWatch);
  return { max, ayse, room };
};
/** Wait until the captions box holds more than it can show (a long sentence has filled it). */
const filled = (p, by = 60) =>
  p.waitForFunction((by) => { const el = document.querySelector(".cap-box-scroll"); return !!el && el.scrollHeight - el.clientHeight > by && !!el.querySelector("p.cap"); }, by, { timeout: 60000 })
    .catch(() => { throw new Error("the captions box never filled up: start the mock with MOCK_SONIOX_RUN=40 (long sentences)"); });

const captionsSheet = async (p, choose) => {
  await show(p);
  await p.getByRole("button", { name: "More options" }).click();
  await p.getByRole("menuitem", { name: /Captions/ }).click();
  const sheet = p.getByRole("dialog", { name: "Captions" });
  await sheet.getByRole("radio", { name: choose, exact: true }).click();
  await p.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached" });
};
/** The first and the last line of the captions box at rest: whole, inside the box. */
const atRest = async (p, label) => {
  const r = await read(p, "caps");
  if (!r.now) fail(`${label}: the captions went away before the check`);
  else if (r.now.hidden) fail(`${label}: at rest the newest line is hidden (${JSON.stringify(r.now)})`);
  else ok(`${label}: the newest line shows`);
};

try {
  if (part("call")) {
    step("A call, upright iPhone (390x844): a long sentence fills the captions box phrase by phrase");
    const { max, ayse } = await pairCall();
    await watch(max, "caps", ...CAPS);
    await filled(max);
    await follow(max, "caps", "Live, medium", { ms: 9000, arrivals: 2 });
    await max.screenshot({ path: OUT + "capbox-390.png" });

    step("Every caption size, changed mid-sentence");
    for (const size of ["Small", "Large", "Extra large", "Medium"]) await follow(max, "caps", size, { change: () => captionsSheet(max, size) });

    step("The phone turns on its side mid-sentence, and back; then smaller phones, upright and sideways");
    for (const [w, h] of [[844, 390], [390, 844], [375, 667], [667, 375], [320, 568], [568, 320], [390, 844]]) {
      await follow(max, "caps", `${w}x${h}`, { change: () => max.setViewportSize({ width: w, height: h }) });
      if (w === 844) await max.screenshot({ path: OUT + "capbox-844.png" });
    }

    step("Steady reading style (settled words only), then Live again");
    await follow(max, "caps", "Steady", { ms: 7000, change: () => captionsSheet(max, "Steady") });
    await follow(max, "caps", "Live again", { change: () => captionsSheet(max, "Live") });

    step("Scrolled back to read earlier words: nothing moves under the reader, and nothing pulls them down");
    const f = await finger(max);
    const at = await boxPoint(max);
    await f.drag(at.x, at.y, 160);
    await max.locator(".cap-latest").waitFor({ timeout: 3000 }).catch(() => fail("scrolling back should offer Latest"));
    const where = () =>
      max.evaluate(() => {
        const el = document.querySelector(".cap-box-scroll");
        return { top: el.scrollTop, height: el.scrollHeight, latest: !!document.querySelector(".cap-latest") };
      });
    const before = await where();
    await max.waitForTimeout(6000);
    const after = await where();
    if (!after.latest) fail("the reader was pulled back to the newest words while reading earlier ones");
    else if (Math.abs(after.top - before.top) > 1) fail(`the text moved under the reader (${before.top} to ${after.top})`);
    else if (after.height <= before.height) fail("no new words arrived while reading back, nothing was tested");
    else ok(`stayed put for 6 s while ${after.height - before.height}px of new words arrived below`);

    step("Still reading back when the phone turns, and turns back: the line being read stays at the top");
    const reading = () =>
      max.evaluate(() => {
        const el = document.querySelector(".cap-box-scroll");
        const p = [...el.querySelectorAll("p.cap")].find((x) => x.offsetTop + x.offsetHeight > el.scrollTop + 1);
        return { id: p?.dataset.id ?? null, latest: !!document.querySelector(".cap-latest") };
      });
    const line0 = await reading();
    await max.setViewportSize({ width: 844, height: 390 });
    await max.waitForTimeout(900);
    const line1 = await reading();
    await max.setViewportSize({ width: 390, height: 844 });
    await max.waitForTimeout(900);
    const line2 = await reading();
    if (!line1.latest || !line2.latest) fail("turning the phone pulled the reader back to the newest words");
    else if (line1.id !== line0.id || line2.id !== line0.id) fail(`turning the phone lost the reader's place (${line0.id}, then ${line1.id}, then ${line2.id})`);
    else ok("the same line is at the top after each turn");

    step("Latest: back to the newest words, whole");
    await follow(max, "caps", "after Latest", { change: () => max.locator(".cap-latest").click() });

    step("Scrolled back by hand to the very first words: the first line is whole too");
    await f.drag(at.x, at.y, 160);
    await max.evaluate(() => (document.querySelector(".cap-box-scroll").scrollTop = 0));
    await max.waitForTimeout(400);
    const first = await max.evaluate(() => {
      const el = document.querySelector(".cap-box-scroll");
      const p = el.querySelector("p.cap");
      const m = /inset\(([\d.]+)px/.exec(el.style.clipPath || "");
      return { scrollTop: el.scrollTop, clipTop: m ? parseFloat(m[1]) : 0, firstTop: p.offsetTop - el.scrollTop };
    });
    if (first.scrollTop > 1) fail("could not scroll to the first words");
    else if (first.clipTop > first.firstTop + 2) fail(`at the very top the first line is hidden (clipped ${first.clipTop}px, the line starts at ${first.firstTop}px)`);
    else ok("the first line shows at the very top");
    await max.locator(".cap-latest").click();
    await max.waitForTimeout(600);

    step("A finger rests on the box while following and its lift is never heard (the system took it): following resumes by itself");
    await f.down(at.x, at.y);
    await max.waitForTimeout(300);
    await f.forget();
    await max.waitForTimeout(7000);
    await follow(max, "caps", "after a touch that never ended", { ms: 5000 });
    await f.up(at.x, at.y);

    step("At rest: they stop talking; the box a pixel or two short of its end still shows the newest line");
    await show(ayse);
    await ayse.getByRole("button", { name: /Mikrofonu kapat|Mute microphone/ }).click();
    // The last words settle; then nudge the box as a rounding or the end of a bounce would.
    await max.waitForFunction(() => {
      const w = (window.__q ??= { h: 0, at: performance.now() });
      const el = document.querySelector(".cap-box-scroll");
      if (el.scrollHeight !== w.h) Object.assign(w, { h: el.scrollHeight, at: performance.now() });
      return performance.now() - w.at > 2500;
    }, null, { timeout: 30000, polling: 100 });
    await atRest(max, "at the end");
    for (const short of [1, 1.5, 2]) {
      await max.evaluate((short) => {
        const el = document.querySelector(".cap-box-scroll");
        el.scrollTop = el.scrollHeight - el.clientHeight - short;
      }, short);
      await max.waitForTimeout(1600);
      await atRest(max, `${short}px short of the end`);
    }
    await closeAll();
  }

  if (part("app")) {
    step("As the iPhone app (its user agent), with the phone's text set larger: captions and your own words");
    const { max } = await pairCall({ extra: { userAgent: APP_UA } });
    if (!(await max.evaluate(() => /SimpaticoApp\//.test(navigator.userAgent)))) fail("the page should see the app's user agent");
    await watch(max, "caps", ...CAPS);
    await watch(max, "own", ".own-box", "p", ".own-latest");
    await filled(max);
    await follow(max, "caps", "the app, captions", { ms: 9000, arrivals: 2 });
    await follow(max, "own", "the app, your own words", { ms: 6000 });
    // The app follows the phone's text size (app/layout.tsx): the largest and the smallest it allows.
    for (const px of [19, 14]) {
      await follow(max, "caps", `text at ${px}px, captions`, { change: () => max.evaluate((px) => (document.documentElement.style.fontSize = px + "px"), px) });
      await follow(max, "own", `text at ${px}px, your own words`, { ms: 5000 });
    }
    await follow(max, "caps", "the app, on its side", { change: () => max.setViewportSize({ width: 844, height: 390 }) });
    await closeAll();
  }

  if (part("own") || part("chat") || part("saved")) {
    step("Your own words (the box under the buttons): the newest are in view as the sentence grows");
    const { max, ayse } = await pairCall();
    await watch(max, "own", ".own-box", "p", ".own-latest");
    await filled(max);
    if (part("own")) {
      await max.waitForFunction(() => { const el = document.querySelector(".own-box"); return !!el && el.scrollHeight - el.clientHeight > 20; }, null, { timeout: 30000 });
      await follow(max, "own", "upright", { ms: 8000, arrivals: 2 });
      for (const [w, h] of [[844, 390], [320, 568], [390, 844]]) await follow(max, "own", `${w}x${h}`, { change: () => max.setViewportSize({ width: w, height: h }) });
      // Scrolled back with a finger: new words do not pull the reader down. Latest: following again.
      const hand = await finger(max);
      const spot = await boxPoint(max, ".own-box");
      await hand.drag(spot.x, spot.y, 70);
      const back = await max.locator(".own-latest").waitFor({ timeout: 5000 }).then(() => true, () => false);
      const own = () => max.evaluate(() => { const el = document.querySelector(".own-box"); return { top: el.scrollTop, height: el.scrollHeight }; });
      const own0 = await own();
      await max.waitForFunction((h) => document.querySelector(".own-box").scrollHeight > h + 10, own0.height, { timeout: 20000 }).catch(() => {});
      await max.waitForTimeout(600);
      const own1 = await own();
      if (!back) fail("your own words: a finger could not scroll back to earlier words");
      else if (own1.height <= own0.height) fail("your own words: nothing new arrived while scrolled back, nothing was tested");
      else if (Math.abs(own1.top - own0.top) > 1) fail(`your own words moved under the reader (${own0.top} to ${own1.top})`);
      else ok(`scrolled back: stayed put while ${own1.height - own0.height}px of new words arrived`);
      if (back) await max.locator(".own-latest").click();
      await follow(max, "own", "after Latest", { arrivals: 2 });

      // Muted: the box settles back to one line, which must be the last one, whole. On a slow
      // phone (few frames while the box closes): the box keeping up with its own closing must not
      // be taken for the reader scrolling, which opened it again every few seconds.
      await show(max);
      await max.getByRole("button", { name: "Mute microphone" }).click();
      const slow = await max.context().newCDPSession(max);
      await slow.send("Emulation.setCPUThrottlingRate", { rate: 6 });
      const rested = await max.locator(".own-words.rest").waitFor({ timeout: 15000 }).then(() => true, () => false);
      await max.waitForTimeout(1200);
      const rest = await read(max, "own");
      if (!rested) {
        const why = await max.evaluate(() => {
          const el = document.querySelector(".own-box");
          return { box: document.querySelector(".own-words")?.className, toEnd: el ? el.scrollHeight - el.clientHeight - el.scrollTop : null, latest: !!document.querySelector(".own-latest"), muted: !!document.querySelector('[aria-label="Unmute microphone"]') };
        });
        fail(`muted: your own words never settled back to one line (${JSON.stringify(why)})`);
      } else if (!rest.now) fail("your own words went away at rest");
      else if (rest.now.hidden || rest.now.toEnd > 1.5) fail(`your own words at rest: the last line is not the one shown (${JSON.stringify(rest.now)})`);
      else ok("at rest: one line, the last one");
      await slow.send("Emulation.setCPUThrottlingRate", { rate: 1 });
      await show(max);
      await max.getByRole("button", { name: "Unmute microphone" }).click();
    }

    if (part("chat")) {
      step("The chat: a sentence still growing in its bubble stays in view, whole");
      await show(max);
      await max.locator(".controls").getByRole("button", { name: "Open chat" }).click();
      await max.getByRole("heading", { name: "Chat" }).waitFor();
      await max.locator(".talk-bubble").first().waitFor({ timeout: 15000 });
      await watch(max, "chat", ".sheet-body", ".talk-bubble", null, true);
      await max.waitForFunction(() => { const el = document.querySelector(".sheet-body"); return el.scrollHeight - el.clientHeight > 40; }, null, { timeout: 60000 });
      await follow(max, "chat", "the chat", { ms: 12000, arrivals: 3, allow: 250 });
      await max.screenshot({ path: OUT + "capbox-chat.png" });
      for (const [w, h] of [[320, 568], [844, 390], [390, 844]]) await follow(max, "chat", `the chat at ${w}x${h}`, { ms: 6000, arrivals: 2, allow: 250, change: () => max.setViewportSize({ width: w, height: h }) });

      step("The chat, scrolled back to read earlier messages: new ones do not pull the reader down");
      const f = await finger(max);
      const at = await boxPoint(max, ".sheet-body");
      await f.drag(at.x, at.y, 220);
      await max.waitForTimeout(400);
      const where = () => max.evaluate(() => { const el = document.querySelector(".sheet-body"); return { top: el.scrollTop, height: el.scrollHeight, bubbles: el.querySelectorAll(".talk-bubble").length, toEnd: el.scrollHeight - el.clientHeight - el.scrollTop }; });
      const before = await where();
      if (before.toEnd < 60) fail(`could not scroll the chat back (${JSON.stringify(before)})`);
      // Long enough for a new bubble (a new sentence) to be added, not only for one to grow.
      await max.waitForFunction((n) => document.querySelectorAll(".sheet-body .talk-bubble").length > n, before.bubbles, { timeout: 40000 });
      await max.waitForTimeout(1500);
      const after = await where();
      if (Math.abs(after.top - before.top) > 1) fail(`the chat moved under the reader when a new message came (${before.top} to ${after.top})`);
      else ok(`stayed put while ${after.bubbles - before.bubbles} new message(s) and ${after.height - before.height}px arrived below`);
      // Back at the end by hand: following again.
      await follow(max, "chat", "the chat, scrolled back down", { ms: 6000, arrivals: 2, allow: 250, change: () => max.evaluate(() => { const el = document.querySelector(".sheet-body"); el.scrollTop = el.scrollHeight; }) });

      step("A typed message at its longest: never cut through the middle of an emoji");
      // (An emoji is two units long: a cut between them leaves a broken character at the end.)
      const typed = await max.evaluate(async () => {
        const el = document.querySelector(".sheet textarea");
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        set.call(el, "a".repeat(999) + "\u{1F600}" + "b");
        el.dispatchEvent(new Event("input", { bubbles: true }));
        await new Promise((r) => setTimeout(r, 200));
        const v = el.value;
        set.call(el, "");
        el.dispatchEvent(new Event("input", { bubbles: true }));
        const last = v.charCodeAt(v.length - 1);
        return { length: v.length, half: last >= 0xd800 && last <= 0xdbff };
      });
      if (typed.half) fail("a typed message cut at its longest ends on half an emoji");
      else if (typed.length > 1000 || typed.length < 999) fail(`a typed message was cut to ${typed.length} (1000 at most)`);
      else ok(`cut to ${typed.length}, before the emoji that did not fit`);
      await max.getByRole("button", { name: "Close", exact: true }).click();
    }

    if (part("saved")) {
      step("The conversation after the call: every line can be read to its end, at every size");
      await show(max);
      await max.getByRole("button", { name: "End call" }).click();
      await ayse.getByRole("button", { name: "Konuşmayı gör" }).click();
      await ayse.locator(".talk-sheet").waitFor({ timeout: 8000 });
      for (const [w, h] of [[390, 844], [320, 568], [844, 390]]) {
        await ayse.setViewportSize({ width: w, height: h });
        await ayse.waitForTimeout(300);
        const end = await ayse.evaluate(() => {
          const body = document.querySelector(".talk-sheet .talk-body");
          body.scrollTop = body.scrollHeight;
          const last = [...body.querySelectorAll(".talk-bubble")].at(-1).getBoundingClientRect();
          const b = body.getBoundingClientRect();
          const bar = document.querySelector(".talk-sheet .talk-bar").getBoundingClientRect();
          const cut = [...body.querySelectorAll(".talk-bubble p")].filter((p) => p.scrollHeight > p.clientHeight + 1 || p.scrollWidth > p.clientWidth + 1).length;
          return { below: Math.round(last.bottom - Math.min(b.bottom, bar.top)), bubbles: body.querySelectorAll(".talk-bubble").length, cut, scrolls: body.scrollHeight > body.clientHeight };
        });
        if (!end.scrolls) fail(`${w}x${h}: the saved conversation is too short to test`);
        else if (end.below > 0) fail(`${w}x${h}: the last line of the conversation ends ${end.below}px below what can be seen`);
        else if (end.cut) fail(`${w}x${h}: ${end.cut} line(s) of the conversation are cut off inside their bubble`);
        else ok(`${w}x${h}: ${end.bubbles} lines, the last one whole at the end`);
      }
      await ayse.screenshot({ path: OUT + "capbox-saved.png" });
    }
    await closeAll();
  }

  if (part("paced")) {
    step("The Two lines style (Me, Captions): the window shows every line it has room for, the newest whole");
    const { max } = await pairCall({ prefs: { long: "scroll" } });
    await max.waitForFunction(() => (document.querySelector(".cap-track")?.offsetHeight ?? 0) > 150, null, { timeout: 60000 })
      .catch(() => { throw new Error("the captions never grew: start the mock with MOCK_SONIOX_RUN=40 (long sentences)"); });
    for (const [w, h, room] of [[390, 844, 3], [375, 667, 2], [844, 390, 2]]) {
      await max.setViewportSize({ width: w, height: h });
      // This style holds lines back to reading pace by design, so the newest line may wait its
      // turn. What must hold: when the window is full, it shows as many whole lines as it has room for.
      const seen = await max.evaluate(async (room) => {
        let most = 0;
        let cutWhileFitting = 0;
        const t0 = performance.now();
        while (performance.now() - t0 < 9000) {
          await new Promise((r) => setTimeout(r, 100));
          const win = document.querySelector(".captions-zone.scroll .captions");
          const tr = win?.querySelector(".cap-track");
          const first = tr?.querySelector("p.cap");
          if (!first) continue;
          const wr = win.getBoundingClientRect();
          const m = /inset\(([\d.]+)px(?: ([\d.]+)px)?(?: ([\d.]+)px)?/.exec(win.style.clipPath || "");
          const shownTo = wr.bottom - (m ? parseFloat(m[3] ?? m[1]) : 0);
          const lh = parseFloat(getComputedStyle(first).lineHeight);
          let whole = 0;
          for (const q of tr.querySelectorAll("p.cap")) {
            const r = q.getBoundingClientRect();
            for (let i = 0; i < Math.round(r.height / lh); i++) if (r.top + i * lh >= wr.top - 2 && r.top + (i + 1) * lh <= shownTo + 2) whole++;
          }
          most = Math.max(most, whole);
          // Everything left fits in the window, yet part of it is hidden.
          const trRect = tr.getBoundingClientRect();
          if (trRect.bottom <= wr.bottom + 2 && shownTo < wr.bottom - 2) cutWhileFitting++;
        }
        return { most, cutWhileFitting, room };
      }, room);
      if (seen.most < room) fail(`${w}x${h}: a window with room for ${room} lines never showed more than ${seen.most}`);
      else if (seen.cutWhileFitting > 3) fail(`${w}x${h}: the last line was hidden ${seen.cutWhileFitting} times though it fitted`);
      else ok(`${w}x${h}: up to ${seen.most} whole lines in a window of ${room}`);
    }
    await max.screenshot({ path: OUT + "capbox-paced.png" });
    await closeAll();
  }

  if (part("group")) {
    step("A group of three, two of them talking at length: names before the lines, the newest whole");
    const max = await open("Max", "m", "en-AU");
    const ayse = await open("Ayşe", "f", "tr-TR");
    const ivan = await open("Ivan", "m", "ru-RU");
    await max.goto(BASE);
    await max.getByRole("button", { name: /group call/i }).click();
    await max.waitForURL(/\/r\//);
    const url = max.url();
    await max.getByRole("button", { name: /join with video/i }).click();
    // The other two join with sound only: three phones' video is more than the test machine draws smoothly.
    for (const p of [ayse, ivan]) {
      await p.goto(url);
      await p.locator(".join-more").click();
      await p.locator(".join-audio").click();
    }
    await max.waitForFunction(() => document.querySelectorAll(".person:not(.pending):not(.invite-tile)").length === 2, null, { timeout: 30000 });
    await max.evaluate(installWatch);
    await watch(max, "caps", ...CAPS);
    await filled(max);
    await max.waitForFunction(() => new Set([...document.querySelectorAll(".cap-box-scroll .cap-who")].map((e) => e.textContent)).size >= 2, null, { timeout: 40000 }).catch(() => fail("two people's captions should be in the box"));
    await follow(max, "caps", "group, upright", { ms: 9000, arrivals: 3 });
    await max.screenshot({ path: OUT + "capbox-group.png" });
    for (const [w, h] of [[844, 390], [320, 568], [390, 844]]) await follow(max, "caps", `group at ${w}x${h}`, { arrivals: 2, change: () => max.setViewportSize({ width: w, height: h }) });
    await follow(max, "caps", "group, extra large", { arrivals: 2, change: () => captionsSheet(max, "Extra large") });

    step("Someone leaves in the middle of a sentence: their unfinished words go, the box carries on with who is left");
    await captionsSheet(max, "Medium");
    const said = () => max.evaluate(() => ({ strip: [...document.querySelectorAll(".cap-preview .cap-who")].map((e) => e.textContent) }));
    await max.waitForFunction(() => [...document.querySelectorAll(".cap-box-scroll .cap-who")].some((e) => e.textContent === "Ivan"), null, { timeout: 30000 }).catch(() => fail("Ivan never showed in the captions"));
    await ivan.context().browser().close();
    await max.waitForFunction(() => document.querySelectorAll(".person:not(.pending):not(.invite-tile)").length === 1, null, { timeout: 30000 });
    await max.waitForTimeout(2500);
    const left = await said();
    if (left.strip.some((n) => n !== "Ayşe")) fail(`words of someone who left are still shown as being spoken (${JSON.stringify(left.strip)})`);
    else ok("nothing of his is shown as still being spoken");
    await follow(max, "caps", "group, after one left", { ms: 7000, arrivals: 2 });
    await closeAll();
  }

  if (part("scripts")) {
    const label = (lang, key) => {
      const f = fileURLToPath(new URL(`../i18n/${lang}.json`, import.meta.url));
      return JSON.parse(readFileSync(existsSync(f) ? f : fileURLToPath(new URL("../i18n/en.json", import.meta.url)), "utf8"))[key];
    };
    for (const [locale, name, what] of [["ar-SA", "Omar", "right to left, the app in Arabic"], ["zh-CN", "Wei", "Chinese, no spaces between words"], ["de-DE", "Lena", "German, very long words"]]) {
      const lang = locale.slice(0, 2);
      step(`Other writing (${what}): the newest line whole, in the captions, your own words and the chat`);
      // Ayşe starts the call; the reader joins it with their phone in their own language.
      const ayse = await open("Ayşe", "f", "en-AU");
      const p = await open(name, "m", locale);
      await ayse.goto(BASE);
      await ayse.getByRole("button", { name: /start a call/i }).click();
      await ayse.waitForURL(/\/r\//);
      await ayse.getByRole("button", { name: /join with video/i }).click();
      await p.goto(ayse.url());
      await p.locator(".btn.primary.big").click();
      await p.waitForFunction(() => document.querySelector("video.remote")?.videoWidth > 0, null, { timeout: 20000 });
      await p.evaluate(installWatch);
      await watch(p, "caps", ...CAPS);
      await filled(p);
      const look = await p.evaluate(() => {
        const ps = [...document.querySelectorAll(".cap-box-scroll p.cap")];
        const last = ps.at(-1);
        const text = ps.map((x) => x.textContent).join(" ");
        return {
          page: document.documentElement.dir,
          dir: getComputedStyle(last).direction,
          text: text.slice(0, 400),
          lines: Math.max(...ps.map((x) => Math.round(x.offsetHeight / parseFloat(getComputedStyle(x).lineHeight)))),
          wide: Math.max(...ps.map((x) => x.scrollWidth - x.clientWidth)),
        };
      });
      if (lang === "ar") {
        if (look.page !== "rtl" || look.dir !== "rtl" || !/[\u0600-\u06ff]/.test(look.text)) fail(`Arabic captions are not laid out right to left (${JSON.stringify(look)})`);
        else ok("the captions are Arabic, right to left, in a right-to-left app");
        // A line that begins with the speaker's name, written in other letters: still right to left.
        const named = await p.evaluate(() => ({
          line: [...document.querySelectorAll(".cap-box-scroll p.cap")].filter((x) => x.querySelector(".cap-who")?.textContent).map((x) => getComputedStyle(x).direction),
          strip: [...document.querySelectorAll(".cap-preview p")].map((x) => getComputedStyle(x).direction),
        }));
        if (!named.line.length) fail("no caption line carries the speaker's name");
        else if (named.line.includes("ltr") || named.strip.includes("ltr")) fail(`an Arabic line after a name in Latin letters reads left to right (${JSON.stringify(named)})`);
        else ok("so are the lines that begin with a name in Latin letters");
      } else if (lang === "zh") {
        if (!/[\u3400-\u9fff]{12,}/.test(look.text) || look.lines < 2) fail(`Chinese captions without spaces did not wrap onto several lines (${JSON.stringify(look)})`);
        else ok(`the captions are Chinese with no spaces, wrapped onto ${look.lines} lines`);
      } else {
        if (!/[A-Za-zäöüß]{28,}/.test(look.text)) fail(`no very long German word in the captions (${JSON.stringify(look)})`);
        else ok("the captions hold very long words");
      }
      if (look.wide > 1) fail(`a line is wider than the box and cut at the side by ${look.wide}px`);
      await follow(p, "caps", `${lang} captions`, { ms: 9000, arrivals: 2 });
      await p.screenshot({ path: `${OUT}capbox-${lang}.png` });
      for (const [w, h] of [[320, 568], [844, 390], [390, 844]]) await follow(p, "caps", `${lang} captions at ${w}x${h}`, { arrivals: 2, change: () => p.setViewportSize({ width: w, height: h }) });
      await p.waitForTimeout(700);
      await atRest(p, `${lang} captions`);

      await watch(p, "own", ".own-box", "p", ".own-latest");
      await p.waitForFunction(() => { const el = document.querySelector(".own-box"); return !!el && el.scrollHeight - el.clientHeight > 20; }, null, { timeout: 40000 });
      await follow(p, "own", `${lang} own words`, { ms: 8000, arrivals: 2 });

      await show(p);
      await p.locator(".controls").getByRole("button", { name: label(lang, "showTranscript") }).click();
      await p.locator(".sheet-body .talk-bubble").first().waitFor({ timeout: 15000 });
      await watch(p, "chat", ".sheet-body", ".talk-bubble", null, true);
      await p.waitForFunction(() => { const el = document.querySelector(".sheet-body"); return el.scrollHeight - el.clientHeight > 40; }, null, { timeout: 60000 });
      await follow(p, "chat", `${lang} chat`, { ms: 9000, arrivals: 3, allow: 250 });
      await follow(p, "chat", `${lang} chat at 320x568`, { ms: 6000, arrivals: 2, allow: 250, change: () => p.setViewportSize({ width: 320, height: 568 }) });
      await p.screenshot({ path: `${OUT}capbox-${lang}-chat.png` });
      await closeAll();
    }
  }

  if (part("inperson")) {
    step("In person: each half follows its newest words (their half is upside down), and what each said");
    const b = await chromium.launch({ args });
    browsers.push(b);
    const page = await (await b.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "en-AU", permissions: ["microphone"] })).newPage();
    page.on("pageerror", (e) => console.log("[in person pageerror]", e.message));
    await page.goto(BASE);
    await page.evaluate(() => {
      localStorage.setItem("talk.name", "Max");
      localStorage.setItem("talk.gender", "m");
    });
    await page.reload();
    await page.getByRole("button", { name: /In person/ }).click();
    await page.waitForURL(/\/talk$/);
    await page.getByRole("button", { name: "Start" }).click();
    await page.locator(".ip-live").waitFor({ timeout: 10000 });
    await page.evaluate(installWatch);
    await watch(page, "me", ".ip-half.me .cap-box-scroll", "p.cap", ".ip-half.me .cap-latest");
    await watch(page, "them", ".ip-half.them .cap-box-scroll", "p.cap", ".ip-half.them .cap-latest");
    await watch(page, "said", ".ip-half.me .ip-own-list", "p", ".ip-half.me .ip-own-latest");
    const full = (half) =>
      page.waitForFunction((half) => { const el = document.querySelector(`.ip-half.${half} .cap-box-scroll`); return !!el && el.scrollHeight - el.clientHeight > 30; }, half, { timeout: 120000 })
        .catch(() => { throw new Error(`In person: the ${half} half never filled up: start the mock with MOCK_SONIOX_RUN=40`); });
    await full("me");
    await follow(page, "me", "my half (their words for me)", { ms: 9000, arrivals: 2 });
    await follow(page, "said", "what I said", { ms: 6000 });
    await full("them");
    await follow(page, "them", "their half, upside down (my words for them)", { ms: 9000, arrivals: 2 });
    await page.screenshot({ path: OUT + "capbox-inperson.png" });
    for (const [w, h] of [[844, 390], [320, 568], [390, 844]]) {
      await follow(page, "me", `my half at ${w}x${h}`, { ms: 6000, arrivals: 1, needOverflow: false, change: () => page.setViewportSize({ width: w, height: h }) });
      await follow(page, "them", `their half at ${w}x${h}`, { ms: 6000, arrivals: 1, needOverflow: false });
      await follow(page, "said", `what I said at ${w}x${h}`, { ms: 4000, arrivals: 0, needOverflow: false });
    }
    await closeAll();
  }
} catch (e) {
  console.error("\nE2E CAPBOX FAILED:", e.message);
  await closeAll();
  process.exit(1);
}
await closeAll();
if (failures.length) {
  console.error(`\nE2E CAPBOX FAILED: ${failures.length} problem(s)\n - ` + failures.join("\n - "));
  process.exit(1);
}
console.log("\nE2E CAPBOX PASSED");
