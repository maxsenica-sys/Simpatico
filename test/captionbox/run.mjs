// Caption box test bench: real component, scripted calls, automatic checks.
//   node test/captionbox/run.mjs        (builds test/out/captionbox.js first)
// Scenarios: a 1:1 monologue with live previews that grow and shrink, a 3-person group call
// with people talking over each other, reading back with a finger while words keep coming,
// and starting again after a long pause. Each run counts what went wrong.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");
const root = fileURLToPath(new URL("../../", import.meta.url));
execFileSync(`${root}node_modules/.bin/esbuild`, ["test/captionbox/harness.tsx", "--bundle", "--outfile=test/out/captionbox.js", "--jsx=automatic", "--loader:.json=json", "--define:process.env.NODE_ENV=\"production\"", "--log-level=warning"], { cwd: root, stdio: "inherit" });

// The page the bench runs in: the app's own styles around the built harness.
mkdirSync(`${root}test/out`, { recursive: true });
writeFileSync(`${root}test/out/captionbox.html`, `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="../../app/globals.css"></head>\n<body><div id="root"></div><script src="captionbox.js"></script></body></html>\n`);

const only = process.argv[2];
const browser = await chromium.launch();

/** Runs inside the page: a scripted call plus the checks. */
async function scenario(name) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const box = () => document.querySelector(".cap-box-scroll");
  const state = new Map(); // id -> { text, tail, active }
  const send = (m) => {
    state.set(m.id, { text: m.text, tail: m.tail ?? "", active: m.stage !== "final", from: m.from, at: performance.now() });
    window.push(m);
  };
  const touch = { on: false, until: 0 };
  const problems = { missing: 0, hiddenWhileTalking: 0, newestOutOfView: 0, jumpsDown: 0, movedByPreview: 0, readBackMoved: 0, readBackLost: 0, scrolledThroughOld: 0 };
  const examples = {};
  const note = (k, s) => {
    problems[k]++;
    (examples[k] ??= []).length < 3 && examples[k].push(s);
  };

  // --- monitor: every 50 ms
  let pendingMissing = new Set();
  let nextMissing = new Set();
  let readBack = null; // { id, top } of the first visible line while reading back
  let outSince = 0;
  const lastTop = new Map();
  let lastSettled = "";
  // Settled text still gliding into place is movement we expect; only count it once at rest.
  let lastScrollTop = 0;
  const glideIdle = () => {
    const el = box();
    const idle = Math.abs(el.scrollTop - lastScrollTop) < 1;
    lastScrollTop = el.scrollTop;
    return idle;
  };
  let stop = false;
  (async () => {
    while (!stop) {
      await sleep(50);
      const el = box();
      if (!el) continue;
      const r = el.getBoundingClientRect();
      const ps = [...el.querySelectorAll("p.cap")];
      const shown = new Map(ps.map((p) => [p.dataset.id, p]));
      const active = [...state.entries()].filter(([, s]) => s.active && (s.text || s.tail));
      const following = !touch.on && Date.now() > touch.until && !document.querySelector(".cap-latest");
      // 1. Every line still being translated is on screen, with its words.
      // (Counted when it's still wrong on the next check: a line sent a moment ago may not be drawn yet.)
      // Settled words are in the box; the words still being spoken (the newest preview) are in
      // the preview strip under it.
      const newestTail = [...state.entries()].filter(([, s]) => s.active && s.tail).sort((a, b) => b[1].at - a[1].at)[0];
      const strip = document.querySelector(".cap-preview")?.textContent ?? "";
      for (const [id, s] of active) {
        const p = shown.get(id);
        let wrong = null;
        if (s.text && !p) wrong = `${id} not in the box`;
        else if (s.text && !p.textContent.includes(s.text.slice(-20))) wrong = `${id} lacks "${s.text.slice(-20)}"`;
        else if (newestTail?.[0] === id && !strip.includes(s.tail.slice(-15))) wrong = `${id}'s preview "${s.tail.slice(-15)}" not shown`;
        if (wrong && pendingMissing.has(id + wrong)) note("missing", wrong);
        if (wrong) nextMissing.add(id + wrong);
      }
      pendingMissing = nextMissing;
      nextMissing = new Set();
      // 2. The box isn't hidden while someone is talking.
      const op = parseFloat(getComputedStyle(el).opacity);
      if (active.length && (op < 0.99 || (!ps.length && !strip))) note("hiddenWhileTalking", `opacity ${op}, ${ps.length} lines`);
      // 3. Following: the newest words are in view (a glide may lag up to 0.5 s).
      if (following && active.length) {
        const newest = ps.at(-1);
        const nb = newest ? newest.offsetTop + newest.offsetHeight - el.scrollTop : 0;
        if (nb > el.clientHeight + 6) {
          outSince ||= Date.now();
          if (Date.now() - outSince > 700) note("newestOutOfView", `${Math.round(nb - el.clientHeight)}px below for ${Date.now() - outSince} ms`);
        } else outSince = 0;
      } else outSince = 0;
      // 3b. Following: earlier stretches never pass through the view (the box used to restart at
      // the top after a pause and scroll down through everything said before to the new words).
      if (following) {
        const seen = ps.filter((p) => p.classList.contains("old") && p.offsetTop + p.offsetHeight > el.scrollTop + 2 && p.offsetTop < el.scrollTop + el.clientHeight - 2);
        if (seen.length) note("scrolledThroughOld", `${seen.length} earlier lines in view while following (scrollTop ${Math.round(el.scrollTop)})`);
      }
      // 4. Following: no line moves down; and nothing moves at all when only the preview changed.
      const settledSig = ps.map((p) => p.textContent).join("|");
      const settledSame = settledSig === lastSettled;
      lastSettled = settledSig;
      const idle = glideIdle();
      for (const p of ps) {
        // Lines from earlier stretches sit above the box, out of view while following.
        if (p.classList.contains("old")) {
          lastTop.delete(p.dataset.id);
          continue;
        }
        const top = p.offsetTop - el.scrollTop;
        const was0 = lastTop.get(p.dataset.id);
        if (following && settledSame && idle && was0 !== undefined && Math.abs(top - was0) > 3) note("movedByPreview", `${p.dataset.id} ${Math.round(top - was0)}px with no new settled words`);
        const was = lastTop.get(p.dataset.id);
        if (following && was !== undefined && top - was > 3) note("jumpsDown", `${p.dataset.id} +${Math.round(top - was)}px`);
        lastTop.set(p.dataset.id, top);
      }
      // 5. Reading back: what you're looking at stays exactly where it is, and nothing vanishes.
      if (readBack) {
        const p = shown.get(readBack.id);
        if (!p) note("readBackLost", `${readBack.id} removed while reading`);
        else {
          const top = p.offsetTop - box().scrollTop;
          if (Math.abs(top - readBack.top) > 2) {
            note("readBackMoved", `${Math.round(top - readBack.top)}px`);
            readBack.top = top;
          }
        }
      }
    }
  })();

  // --- speech: words stream in, a phrase settles every few words, the preview after it
  // grows and sometimes shrinks (the translator catching up), then the line is final.
  const WORDS = "so I was thinking we could go to the market near the harbour tomorrow morning and then maybe have lunch with your mum if she is free because she said last week that she wanted to see the photos from the trip and I still have not sent them to her".split(" ");
  let seq = 0;
  const say = async (from, n, { wordMs = 300, overlapFinal = 700 } = {}) => {
    const id = `${from}-${++seq}~s`;
    const words = Array.from({ length: n }, (_, i) => WORDS[(i + seq * 7) % WORDS.length]);
    let settled = 0;
    for (let i = 1; i <= n; i++) {
      await sleep(wordMs);
      if (i - settled >= 6 + (seq % 3)) settled = i - 1 - (i % 2);
      // The preview: usually the rest, sometimes a word short, sometimes briefly empty.
      const k = i % 5 === 0 ? Math.max(settled, i - 2) : i % 7 === 0 ? settled : i;
      send({ from, id, stage: "steady", text: words.slice(0, settled).join(" "), tail: words.slice(settled, k).join(" ") || undefined });
    }
    // The closing phrase is translated after they stop: final a moment later (meanwhile the
    // next sentence may already have started).
    setTimeout(() => send({ from, id, stage: "final", text: words.join(" ") + "." }), overlapFinal);
  };

  const fingerBack = async () => {
    const el = box();
    // Only once there is something to scroll back to (the words no longer fit in the box).
    while (el.scrollHeight - el.clientHeight < 40) await sleep(100);
    const t = (type) => el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: [], changedTouches: [] }));
    touch.on = true;
    t("touchstart");
    for (let i = 0; i < 8; i++) {
      el.scrollTop = Math.max(0, el.scrollTop - 40);
      el.dispatchEvent(new Event("scroll"));
      t("touchmove");
      await sleep(30);
    }
    el.scrollTop = 0;
    el.dispatchEvent(new Event("scroll"));
    await sleep(200);
    t("touchend");
    touch.on = false;
    touch.until = Infinity; // reading back until Latest
    await sleep(100);
    const p = [...el.querySelectorAll("p.cap")].find((x) => x.offsetTop + x.offsetHeight > el.scrollTop + 4);
    readBack = p ? { id: p.dataset.id, top: p.offsetTop - el.scrollTop } : null;
  };
  const latest = async () => {
    readBack = null;
    document.querySelector(".cap-latest")?.click();
    await sleep(900);
    touch.until = 0;
    lastTop.clear();
  };

  if (name === "monologue") {
    window.setNames(null);
    await say("a", 30);
    await sleep(400);
    await say("a", 45);
    await sleep(300);
    await say("a", 25);
    await sleep(1500);
  } else if (name === "group") {
    window.setNames({ a: "Ezgi", b: "Coach", c: "Ivan" });
    const A = say("a", 60, { wordMs: 280 });
    await sleep(2500);
    const B = say("b", 12, { wordMs: 320 });
    await sleep(1200);
    const C = say("c", 3, { wordMs: 300 });
    await Promise.all([B, C]);
    await sleep(1500);
    const C2 = say("c", 2);
    await A;
    await C2;
    await say("b", 20);
    await sleep(1500);
  } else if (name === "readback") {
    window.setNames(null);
    const A = say("a", 40);
    await sleep(6000);
    await fingerBack();
    await sleep(6000);
    await latest();
    await A;
    await say("a", 30);
    await sleep(1500);
  } else if (name === "readback-group") {
    window.setNames({ a: "Ezgi", b: "Coach" });
    const A = say("a", 50);
    await sleep(5000);
    const B = say("b", 15);
    await sleep(1000);
    await fingerBack();
    await sleep(7000);
    await latest();
    await Promise.all([A, B]);
    await sleep(1500);
  } else if (name === "pause") {
    window.setNames(null);
    await say("a", 8);
    await sleep(23000);
    await say("a", 10);
    await sleep(1500);
  } else if (name === "resume-after-long") {
    // A long stretch of talking, a pause long enough for the box to clear, then more talking:
    // the new words appear in place, without scrolling down through everything said before.
    window.setNames(null);
    await say("a", 60);
    await sleep(23000);
    await say("a", 12);
    await sleep(1500);
  } else if (name === "long-readback") {
    // Group, reading back for 30 s while three people keep talking and lines finish.
    window.setNames({ a: "Ezgi", b: "Coach", c: "Ivan" });
    const A = say("a", 40);
    await sleep(4000);
    await fingerBack();
    const B = say("b", 30);
    await sleep(3000);
    const C = say("c", 25);
    await Promise.all([A, B, C]);
    await say("a", 20);
    await sleep(3000);
    await latest();
    await say("b", 15);
    await sleep(1500);
  } else if (name === "scroll-down-resume") {
    // Back up a little, then back down by hand (no Latest): it follows the new words again.
    window.setNames(null);
    const A = say("a", 60);
    await sleep(7000);
    await fingerBack();
    await sleep(2000);
    readBack = null;
    const el = box();
    const t = (type) => el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: [], changedTouches: [] }));
    touch.on = true;
    t("touchstart");
    el.scrollTop = el.scrollHeight;
    el.dispatchEvent(new Event("scroll"));
    t("touchmove");
    await sleep(150);
    t("touchend");
    touch.on = false;
    touch.until = Date.now() + 1200;
    lastTop.clear();
    await A;
    await sleep(1500);
    if (document.querySelector(".cap-latest")) note("newestOutOfView", "still showing Latest after scrolling back down");
  } else if (name === "tap-while-talking") {
    // A finger touches the box without scrolling (or brushes it) while words keep coming:
    // it must keep following the newest words.
    window.setNames(null);
    const A = say("a", 50);
    await sleep(7000);
    const el = box();
    const t = (type) => el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: [], changedTouches: [] }));
    for (let i = 0; i < 3; i++) {
      t("touchstart");
      await sleep(120);
      t("touchend");
      touch.until = Date.now() + 1500;
      await sleep(1500);
    }
    await A;
    await sleep(1500);
    if (document.querySelector(".cap-latest")) note("newestOutOfView", "a tap stopped it following the newest words");
  } else if (name === "rewording") {
    // Turkish-style: the meaning comes at the end, so the preview keeps being reworded, growing
    // to three lines and shrinking back; settled phrases arrive now and then.
    window.setNames(null);
    const id = "a-rw~s";
    const long = "when you get to the station after the long walk past the old mill and the river please call me";
    const short = "please call me";
    let settled = "";
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      const tail = i % 4 === 3 ? short : long.split(" ").slice(0, 6 + (i % 4) * 5).join(" ");
      if (i % 10 === 9) settled = (settled + " " + `phrase ${i} settled with several words in it`).trim();
      send({ from: "a", id, stage: "steady", text: settled, tail });
    }
    send({ from: "a", id, stage: "final", text: settled + " please call me." });
    await sleep(1500);
  } else if (name === "upside-down") {
    // In person's top half: the same box, rotated. Long speech, reading back, Latest.
    window.setRotated(true);
    window.setNames(null);
    const A = say("a", 45);
    await sleep(6000);
    await fingerBack();
    await sleep(5000);
    await latest();
    await A;
    await say("a", 20);
    await sleep(1500);
  } else if (name === "latest-after-quiet") {
    // Read back while they finish talking, keep reading for 25 s of quiet, then tap Latest:
    // the words must still be there (they used to vanish the instant you came back).
    window.setNames(null);
    const A = say("a", 40);
    await sleep(6000);
    await fingerBack();
    await A;
    await sleep(25000);
    readBack = null;
    document.querySelector(".cap-latest")?.click();
    await sleep(1200);
    touch.until = 0;
    lastTop.clear();
    const el = box();
    const lines = el.querySelectorAll("p.cap").length;
    const op = parseFloat(getComputedStyle(el).opacity);
    if (!lines || op < 0.99) note("missing", `after Latest: ${lines} lines, opacity ${op}`);
    if (el.scrollHeight - el.clientHeight - el.scrollTop > 6) note("newestOutOfView", "Latest didn't reach the newest words");
    // ...and it stays long enough to read (10 s later still there), and new speech carries on.
    await sleep(10000);
    if (!box().querySelectorAll("p.cap").length || parseFloat(getComputedStyle(box()).opacity) < 0.99) note("missing", "gone again 10 s after Latest");
    await say("a", 12);
    await sleep(1500);
  } else if (name === "deep-readback") {
    // Three stretches of talking with long pauses between. Scrolling back reaches the very
    // first words of the call, not just the latest stretch; Latest returns to the newest.
    window.setNames(null);
    await say("a", 14);
    const firstId = [...state.keys()][0];
    await sleep(22000);
    await say("a", 14);
    await sleep(22000);
    const A = say("a", 45);
    await sleep(8000);
    await fingerBack();
    await sleep(600);
    {
      const el = box();
      const t = (type) => el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: [], changedTouches: [] }));
      touch.on = true;
      t("touchstart");
      for (let i = 0; i < 12; i++) {
        el.scrollTop = Math.max(0, el.scrollTop - 60);
        el.dispatchEvent(new Event("scroll"));
        t("touchmove");
        await sleep(40);
      }
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
      await sleep(200);
      t("touchend");
      touch.on = false;
      await sleep(400);
      el.scrollTop = 0;
      el.dispatchEvent(new Event("scroll"));
      await sleep(300);
      const first = el.querySelector(`p.cap[data-id="${firstId}"]`);
      if (!first) note("readBackLost", "the first words of the call can't be reached by scrolling back");
      const p = [...el.querySelectorAll("p.cap")].find((x) => x.offsetTop + x.offsetHeight > el.scrollTop + 4);
      readBack = p ? { id: p.dataset.id, top: p.offsetTop - el.scrollTop } : null;
    }
    await sleep(5000);
    await latest();
    await A;
    await sleep(1500);
    if (document.querySelector(".cap-latest")) note("newestOutOfView", "still showing Latest at the end");
  } else if (name === "long-quiet-other") {
    // Group: Coach says "ok" and goes quiet; Ezgi keeps talking for 30 s.
    window.setNames({ a: "Ezgi", b: "Coach" });
    const A = say("a", 100, { wordMs: 300 });
    await sleep(1500);
    await say("b", 1);
    await A;
    await sleep(1500);
  }
  stop = true;
  await sleep(100);
  return { problems, examples };
}

const names = ["monologue", "group", "readback", "readback-group", "long-readback", "scroll-down-resume", "tap-while-talking", "rewording", "upside-down", "latest-after-quiet", "deep-readback", "pause", "resume-after-long", "long-quiet-other"].filter((n) => !only || n === only);
let total = 0;
for (const name of names) {
  if (only && only !== name) continue;
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
  page.on("pageerror", (e) => console.log("  page error:", e.message));
  await page.goto(`file://${root}test/out/captionbox.html`);
  await page.waitForFunction(() => typeof window.push === "function" && typeof window.setNames === "function");
  const { problems, examples } = await page.evaluate(scenario, name);
  const bad = Object.entries(problems).filter(([, n]) => n);
  total += bad.reduce((s, [, n]) => s + n, 0);
  console.log(`${bad.length ? "✗" : "✓"} ${name}${bad.length ? ": " + bad.map(([k, n]) => `${k} ×${n} (${examples[k].join("; ")})`).join(" | ") : ""}`);
  await page.close();
}

// --- Single checks: one thing the captions must do, looked at directly.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LONG = "so I was thinking we could go to the market near the harbour tomorrow morning and then maybe have lunch with your mum if she is free";
const checks = {
  // Someone leaves the call in the middle of a sentence: all their lines go from the call at once.
  async "left-mid-sentence"(page, push) {
    const bad = [];
    await page.evaluate(() => window.setNames({ a: "Ezgi", b: "Coach" }));
    await push({ from: "b", id: "b-1~s", stage: "steady", text: "so I was thinking we could", tail: "go to the GHOSTWORD" });
    await sleep(300);
    await page.evaluate(() => window.drop("b"));
    await sleep(500);
    if (await page.evaluate(() => (document.querySelector(".cap-preview")?.textContent ?? "").includes("GHOSTWORD"))) bad.push("what they were saying when they left stays in the strip of words still being spoken");
    // Ezgi then says two things, a while apart: the box moves on to them.
    await push({ from: "a", id: "a-1~s", stage: "final", text: `${LONG} one.` });
    await sleep(3400);
    await push({ from: "a", id: "a-2~s", stage: "final", text: `${LONG} two.` });
    await sleep(600);
    const held = await page.evaluate(() => {
      const p = document.querySelector('p.cap[data-id="b-1~s"]');
      return !!p && !p.classList.contains("old");
    });
    if (held) bad.push("the box stays on the stretch of talking of someone who left (their unfinished line holds it)");
    await sleep(21500);
    if (await page.evaluate(() => !!document.querySelector(".cap-frame.has-words"))) bad.push("the box never goes quiet after someone left mid-sentence");
    return bad;
  },
  // Words the server takes back (they turned out to be noise): gone from the call, and from the box.
  async "taken-back"(page, push) {
    const bad = [];
    await push({ from: "a", id: "a-1", stage: "live", text: "", tail: "mm PHANTOM" });
    await sleep(300);
    await push({ from: "a", id: "a-1", stage: "final", text: "" });
    await sleep(500);
    if (await page.evaluate(() => (document.querySelector(".cap-preview")?.textContent ?? "").includes("PHANTOM"))) bad.push("a preview that was taken back stays on screen");
    await push({ from: "a", id: "a-2", stage: "live", text: "hello NOISEWORD" });
    await sleep(300);
    await push({ from: "a", id: "a-2", stage: "final", text: "" });
    await sleep(500);
    if (await page.evaluate(() => (document.querySelector(".cap-box-scroll")?.textContent ?? "").includes("NOISEWORD"))) bad.push("words that were taken back stay in the box");
    await sleep(21500);
    if (await page.evaluate(() => !!document.querySelector(".cap-frame.has-words"))) bad.push("the box never goes quiet after words were taken back");
    return bad;
  },
  // Other wording of the same length that takes more lines: the newest line is still in view.
  async "reworded-same-length"(page, push) {
    const bad = [];
    for (let i = 1; i <= 3; i++) await push({ from: "a", id: `a-${i}`, stage: "final", text: `${LONG} ${i}.` });
    await sleep(1500);
    let out = 0;
    for (let i = 4; i <= 9; i++) {
      await push({ from: "a", id: `a-${i}`, stage: "live", text: Array(12).fill("iiii").join(" ") });
      await sleep(650);
      await push({ from: "a", id: `a-${i}`, stage: "live", text: Array(12).fill("WWWW").join(" ") });
      // (Time for the glide to the new end of the line, not for the once-a-second catch-up.)
      await sleep(420);
      const below = await page.evaluate(() => {
        const el = document.querySelector(".cap-box-scroll");
        const p = [...el.querySelectorAll("p.cap")].at(-1);
        return p.offsetTop + p.offsetHeight - el.scrollTop - el.clientHeight;
      });
      if (below > 6) out++;
      await push({ from: "a", id: `a-${i}`, stage: "final", text: Array(12).fill("WWWW").join(" ") });
      await sleep(900);
    }
    if (out) bad.push(`reworded with as many letters but more lines: the end of the line was below the edge ${out} time(s) of 6`);
    return bad;
  },
  // A tap on the box, then the phone turns: the box changed shape, the reader did not scroll back.
  async "tap-then-turn"(page, push) {
    const bad = [];
    for (let i = 1; i <= 6; i++) await push({ from: "a", id: `a-${i}`, stage: i < 6 ? "final" : "steady", text: `${LONG} ${i}.` });
    await sleep(1500);
    await page.evaluate(() => {
      const el = document.querySelector(".cap-box-scroll");
      const t = (type) => el.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: [], changedTouches: [] }));
      t("touchstart");
      t("touchend");
    });
    await sleep(100);
    await page.setViewportSize({ width: 844, height: 390 });
    await sleep(900);
    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(2500);
    await push({ from: "a", id: "a-6", stage: "steady", text: `${LONG} 6. ${LONG} LASTWORD` });
    await sleep(1500);
    const at = await page.evaluate(() => {
      const el = document.querySelector(".cap-box-scroll");
      const p = [...el.querySelectorAll("p.cap")].at(-1);
      return { latest: !!document.querySelector(".cap-latest"), below: Math.round(p.offsetTop + p.offsetHeight - el.scrollTop - el.clientHeight) };
    });
    if (at.latest || at.below > 6) bad.push(`stopped following after a tap and a turn of the phone (${at.latest ? "showing Latest, " : ""}newest line ${at.below}px below the edge)`);
    return bad;
  },
  // "Two lines" style: a line that has moved up above the window while its speaker is still
  // talking (someone else spoke meanwhile) keeps getting its words.
  async "paced-still-growing"(page, push) {
    const bad = [];
    await page.evaluate(() => window.setNames({ a: "Ezgi", b: "Coach" }));
    await push({ from: "a", id: "a-1~s", stage: "steady", text: "so I was thinking" });
    await sleep(300);
    await push({ from: "b", id: "b-1~s", stage: "steady", text: `${LONG} ${LONG} ${LONG}` });
    const above = await page
      .waitForFunction(() => {
        const w = document.querySelector(".captions");
        const p = document.querySelector('p.cap[data-id="a-1~s"]');
        return w && p && p.getBoundingClientRect().bottom <= w.getBoundingClientRect().top + 2;
      }, null, { timeout: 30000 })
      .then(() => true, () => false);
    if (!above) return ["(could not set up: the first line never moved above the window)"];
    await sleep(600);
    await push({ from: "a", id: "a-1~s", stage: "steady", text: "so I was thinking ZEBRA came later" });
    await sleep(800);
    if (!(await page.evaluate(() => (document.querySelector(".cap-track")?.textContent ?? "").includes("ZEBRA")))) bad.push("a line above the window stopped getting its words while its speaker was still talking");
    return bad;
  },
  // The dark background (More, Captions) covers the words and nothing above them. At the start of
  // a sentence only the strip of words still being spoken has any, and it shows its last two lines:
  // a third line of them, out of sight above the strip, used to pull the background up over nothing.
  async "background-starts-at-the-words"(page, push) {
    const bad = [];
    await page.evaluate(() => {
      window.setNames(null);
      document.querySelector(".call").classList.add("cap-box");
    });
    const where = () =>
      page.evaluate(() => {
        const f = document.querySelector(".cap-frame");
        const strip = f?.querySelector(".cap-preview");
        const p = strip?.querySelector("p");
        if (!f || !strip || !p) return null;
        const bg = getComputedStyle(f, "::before");
        return { bg: Math.round(f.getBoundingClientRect().top + parseFloat(bg.top)), strip: Math.round(strip.getBoundingClientRect().top), words: Math.round(p.getBoundingClientRect().top), on: bg.backgroundColor !== "rgba(0, 0, 0, 0)" };
      });
    for (const [label, n] of [["one line being spoken", 5], ["more than two lines being spoken", 40]]) {
      await push({ from: "a", id: "a-1~s", stage: "steady", text: "", tail: LONG.split(" ").slice(0, n).join(" ") + (n > 20 ? " " + LONG : "") });
      const w = await page.waitForFunction(() => document.querySelector(".cap-frame.has-words .cap-preview p"), null, { timeout: 5000 }).then(where, () => null);
      await sleep(2500);
      const at = (await where()) ?? w;
      if (!at) { bad.push(`${label}: (could not set up: no words in the strip)`); continue; }
      const first = Math.max(at.strip, at.words);
      if (!at.on) bad.push(`${label}: the background is not on`);
      if (at.bg > first + 1 || at.bg < first - 12) bad.push(`${label}: the background starts at ${at.bg}, the first words shown at ${first}`);
    }
    return bad;
  },
};
for (const [name, run] of Object.entries(checks)) {
  if (only && only !== name) continue;
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })).newPage();
  page.on("pageerror", (e) => console.log("  page error:", e.message));
  await page.goto(`file://${root}test/out/captionbox.html${name.startsWith("paced") ? "?paced" : name.startsWith("background") ? "?whole" : ""}`);
  await page.waitForFunction(() => typeof window.push === "function" && typeof window.setNames === "function" && typeof window.drop === "function");
  const bad = await run(page, (m) => page.evaluate((x) => window.push(x), m));
  total += bad.length;
  console.log(`${bad.length ? "✗" : "✓"} ${name}${bad.length ? ": " + bad.join(" | ") : ""}`);
  await page.close();
}
await browser.close();
console.log(total ? `\nCAPTION BOX: ${total} problems` : "\nCAPTION BOX TESTS PASSED");
process.exit(total ? 1 : 0);
