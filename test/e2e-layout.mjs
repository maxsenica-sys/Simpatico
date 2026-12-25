// The layout guard in a real browser (lib/layoutGuard.ts). Chromium tells a page that the status
// bar and home bar take up no room, which is exactly what an iPhone once told the app mid-call
// (26 Dec 2026): the call's buttons ended up under the clock and the home screen's name under the
// status bar. So here the fault is always present, and the app has to put itself right:
//   as the iPhone app, on every iPhone size, upright and on its side: the home screen, the Me page,
//   the join screen and a call all keep clear of where the status bar, Dynamic Island and home bar
//   are; the server is told once; a browser (not the app) is left exactly as it was.
// Usage: BASE=http://localhost:3000 node test/e2e-layout.mjs
import { createRequire } from "node:module";
import { existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = (process.env.BASE ?? "http://localhost:3000").replace(/\/$/, "");
const OUT = fileURLToPath(new URL("./out/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const wav = fileURLToPath(new URL("./speech.wav", import.meta.url));
if (!existsSync(wav)) throw new Error("run test/e2e.mjs once first (it writes test/speech.wav)");
const args = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`, "--autoplay-policy=no-user-gesture-required"];
const APP_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 SimpaticoApp/1.0";
const step = (s) => console.log(`• ${s}`);
const problems = [];
const check = (ok, what) => (ok ? console.log(`  ✓ ${what}`) : (console.log(`  ✗ ${what}`), problems.push(what)));

const browser = await chromium.launch({ args });
const phone = async (w, h, ua = APP_UA) => {
  const ctx = await browser.newContext({ locale: "en-AU", viewport: { width: w, height: h }, screen: { width: Math.min(w, h), height: Math.max(w, h) }, userAgent: ua, permissions: ["camera", "microphone"] });
  const notes = [];
  const answers = [];
  // What the guard sends (a beacon's contents can't be read from outside the page, so the page hands them over).
  await ctx.exposeBinding("__layoutNote", (_, text) => notes.push(JSON.parse(text)));
  await ctx.addInitScript(() => {
    const send = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = (url, body) => {
      if (String(url).endsWith("/api/client-layout")) body.text().then((t) => window.__layoutNote(t));
      return send(url, body);
    };
  });
  const page = await ctx.newPage();
  page.on("response", (r) => { if (r.url().endsWith("/api/client-layout")) answers.push(r.status()); });
  page.on("pageerror", (e) => console.log("[pageerror]", e.message));
  return { ctx, page, notes, answers };
};
const margins = (page) =>
  page.evaluate(() => {
    const cs = getComputedStyle(document.documentElement);
    return ["--safe-t", "--safe-r", "--safe-b", "--safe-l"].map((v) => cs.getPropertyValue(v).trim());
  });
/** The highest and lowest things a person can see or tap on the page, and the furthest left and right. */
const edges = (page) =>
  page.evaluate(() => {
    let top = Infinity, bottom = -Infinity, left = Infinity, right = -Infinity, topEl = "", bottomEl = "";
    const name = (e) => `${e.tagName.toLowerCase()}.${[...e.classList].join(".")}`;
    for (const e of document.querySelectorAll("button, a, input, select, h1, h2, h3, p, span, label, img, svg, video")) {
      const r = e.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      const cs = getComputedStyle(e);
      if (cs.visibility === "hidden" || cs.display === "none" || Number(cs.opacity) === 0) continue;
      if (r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) continue;
      // What scrolls is cut off by its box, not by the screen: only what sits still counts for the bottom.
      if (r.top < top) { top = r.top; topEl = name(e); }
      if (e.closest(".tabs, .tabbar, nav, .controls, .topbar, .top-stack")) {
        if (r.bottom > bottom) { bottom = r.bottom; bottomEl = name(e); }
      }
      left = Math.min(left, r.left);
      right = Math.max(right, r.right);
    }
    return { top: Math.round(top), bottom: Math.round(bottom), left: Math.round(left), right: Math.round(right), topEl, bottomEl, w: innerWidth, h: innerHeight };
  });

try {
  // ------------------------------------------------------------ the phone in the report
  step("iPhone 15 Pro Max size (430x932), as the app: the home screen");
  const a = await phone(430, 932);
  await a.page.goto(BASE);
  await a.page.getByText("Recent", { exact: false }).first().waitFor({ timeout: 15000 }).catch(() => {});
  await a.page.waitForTimeout(300);
  check((await margins(a.page)).join(" ") === "59px 0px 34px 0px", `the margins are this phone's (${(await margins(a.page)).join(" ")})`);
  let e = await edges(a.page);
  check(e.top >= 59, `nothing sits under the status bar or Dynamic Island: the highest thing is ${e.top}px down (${e.topEl})`);
  await a.page.screenshot({ path: OUT + "layout-home-guarded.png" });
  // What the phone showed: the same page with the guard's margins taken away.
  await a.page.evaluate(() => ["--safe-t", "--safe-r", "--safe-b", "--safe-l"].forEach((v) => document.documentElement.style.removeProperty(v)));
  const broken = await edges(a.page);
  await a.page.screenshot({ path: OUT + "layout-home-unguarded.png" });
  check(broken.top < 40, `without the guard this is the fault from the phone: the highest thing is ${broken.top}px down, under the status bar`);
  await a.page.waitForTimeout(3300);
  e = await edges(a.page);
  check(e.top >= 59, `and the guard puts it right again by itself within three seconds (${e.top}px)`);
  check(a.notes.length === 1, `the server is told once (${a.notes.length})`);
  const n = a.notes[0] ?? {};
  check(n.k === "430x932P" && String(n.env) === "0,0,0,0" && String(n.used) === "59,0,34,0" && n.from === "table" && n.healed === false && n.at === "home", `with what was measured: ${JSON.stringify({ k: n.k, env: n.env, used: n.used, from: n.from, healed: n.healed, at: n.at })}`);
  check(String(a.answers) === "201", `and the server took it (${a.answers})`);
  check(/viewport-fit=cover/.test(await a.page.evaluate(() => document.querySelector('meta[name="viewport"]').content)), "the page's own settings are as they were");
  check((await a.page.evaluate(() => document.querySelectorAll('meta[name="viewport"]').length)) === 1, "and there is still one of them");

  step("…the Me page");
  await a.page.goto(BASE + "/profile");
  await a.page.waitForTimeout(600);
  e = await edges(a.page);
  check(e.top >= 59, `highest thing ${e.top}px down (${e.topEl})`);

  step("…a call");
  await a.page.goto(BASE);
  await a.page.getByRole("button", { name: "Start a call" }).click();
  await a.page.waitForURL(/\/r\/[a-z0-9]{6}$/);
  await a.page.waitForTimeout(500);
  e = await edges(a.page);
  check(e.top >= 59, `the join screen: highest thing ${e.top}px down (${e.topEl})`);
  await a.page.locator(".field input").fill("Max");
  await a.page.getByRole("button", { name: "Join with video" }).click();
  await a.page.getByText("Waiting for them to join").waitFor({ timeout: 20000 });
  await a.page.waitForTimeout(500);
  const bar = await a.page.evaluate(() => {
    const r = document.querySelector(".top-stack")?.getBoundingClientRect();
    const end = [...document.querySelectorAll(".top-stack button")].map((b) => b.getBoundingClientRect().top).sort((x, y) => x - y)[0];
    return { stack: r ? Math.round(r.top) : -1, button: Math.round(end ?? -1) };
  });
  check(bar.stack >= 59 + 12 && bar.button >= 59, `Mic, Camera, Chat, More and End are below the status bar (their row starts ${bar.stack}px down, the first button ${bar.button}px)`);
  await a.page.screenshot({ path: OUT + "layout-call-guarded.png" });
  check(a.notes.length <= 3 && a.notes.every((x) => x.at === "home" || x.at === "profile" || x.at === "r"), `the server heard once a page at most (${a.notes.length}), and never a call's code`);
  check(!JSON.stringify(a.notes).includes(a.page.url().split("/").pop()), "the call's code is in no report");
  // Remembered on the phone: what this phone reports when it reports properly (nothing yet: it never has).
  check((await a.page.evaluate(() => localStorage.getItem("simpatico.safeArea"))) === null, "margins of zero are never remembered as this phone's own");
  await a.ctx.close();

  // ------------------------------------------------------------ every size, both ways up
  step("every iPhone size, upright and on its side");
  for (const [w, h, top] of [[440, 956, 62], [402, 874, 62], [393, 852, 59], [390, 844, 47], [375, 812, 50]]) {
    const up = await phone(w, h);
    await up.page.goto(BASE);
    await up.page.waitForTimeout(700);
    const m = (await margins(up.page)).join(" ");
    const eu = await edges(up.page);
    check(m === `${top}px 0px 34px 0px` && eu.top >= top, `${w}x${h}: margins ${m}, highest thing ${eu.top}px down`);
    await up.page.setViewportSize({ width: h, height: w });
    await up.page.waitForTimeout(500);
    const ms = (await margins(up.page)).join(" ");
    const es = await edges(up.page);
    check(ms === `0px ${top}px 21px ${top}px`, `${w}x${h} turned on its side: margins ${ms}`);
    check(es.left >= 0 && es.right <= h, `…and nothing runs off the sides (${es.left} to ${es.right} of ${h})`);
    await up.page.setViewportSize({ width: w, height: h });
    await up.page.waitForTimeout(500);
    check((await margins(up.page)).join(" ") === `${top}px 0px 34px 0px`, `${w}x${h} turned back upright: margins as before`);
    await up.ctx.close();
  }

  // ------------------------------------------------------------ what must not change
  step("left alone: an iPhone with a home button, an iPad, and a browser");
  for (const [label, w, h, ua] of [
    ["iPhone SE (375x667) as the app", 375, 667, APP_UA],
    ["iPad (820x1180) as the app", 820, 1180, APP_UA.replace("iPhone;", "iPad;")],
    ["Safari on an iPhone (not the app)", 430, 932, APP_UA.replace(" SimpaticoApp/1.0", " Version/18.0 Safari/604.1")],
  ]) {
    const o = await phone(w, h, ua);
    await o.page.goto(BASE);
    await o.page.waitForTimeout(1800);
    const inline = await o.page.evaluate(() => document.documentElement.style.getPropertyValue("--safe-t"));
    check(inline === "" && (await margins(o.page)).join(" ") === "0px 0px 0px 0px" && o.notes.length === 0, `${label}: nothing set, nothing reported`);
    await o.ctx.close();
  }
} finally {
  await browser.close();
}

if (problems.length) {
  console.log(`\nE2E LAYOUT FAILED: ${problems.length} problem(s)`);
  for (const p of problems) console.log("  - " + p);
  process.exit(1);
}
console.log("\nE2E LAYOUT PASSED");
