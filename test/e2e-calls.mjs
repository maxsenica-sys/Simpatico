// Me > Incoming calls, the iPhone app's "Ring like a phone call" (lib/phoneCalls.ts) and "Test my
// ringing", in a page that looks like the app (its user agent and a stand-in for its plugins):
//  - the row sits right under Notifications, for everyone in the app, saying how calls ring; the
//    whole list still fits one screen at 390x844, and nothing is wider than the screen at 320x568;
//  - nowhere else: not in a browser, not in an app without the feature, not in mainland China (the
//    app says it isn't available there), and a link to the page shows the list instead;
//  - the page: the switch (it tells the app), "Test my ringing" right under it, and one line saying
//    what the test does, how it went (rang, couldn't ring, tested too often) or that notifications
//    are off; it fits at 320x568, 375x667, 390x844 and 430x932, in English and in Turkish;
//  - the owner's Plan and codes sheet no longer holds the switch.
// Against a running server (no Apple push key, so a real test answers "can't ring right now").
// Usage: BASE=http://localhost:3000 node test/e2e-calls.mjs   (SHOTS=<folder> for screenshots)
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = (process.env.BASE ?? "http://localhost:3000").replace(/\/$/, "");
const OUT = process.env.SHOTS ? process.env.SHOTS.replace(/\/?$/, "/") : fileURLToPath(new URL("./out/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const step = (s) => console.log("• " + s);
const fail = (m) => {
  throw new Error(m);
};
const browser = await chromium.launch();
const APP_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 SimpaticoApp/1.0";
const SIZES = [
  [320, 568],
  [375, 667],
  [390, 844],
  [430, 932],
];

/**
 * A phone. `app`: looks like the iPhone app, with `calls` ({ available, on } or null: an app
 * without the feature), `rtc` (the native call engine, which answers test rings) and `perm`
 * (notifications: "granted", "denied" or "default"). `blocked`: someone is blocked (one more row).
 */
const phone = async ({ app = true, calls = { available: true, on: true }, rtc = true, perm = "granted", w = 390, h = 844, locale = "en-AU", lang = "en", owner = false, blocked = false } = {}) => {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale, ...(app ? { userAgent: APP_UA } : {}) });
  await ctx.addInitScript(
    ({ app, calls, rtc, perm }) => {
      try {
        sessionStorage.setItem("talk.splash", "1");
      } catch {}
      if (!app) return;
      // As the real bridge: the listener itself, not a promise of one (see test/e2e-native.mjs).
      const listen = () => ({ remove: async () => {} });
      const VOIP = "ab".repeat(32), APNS = "cd".repeat(32);
      const state = (window.__calls = { ...(calls ?? {}), setOn: [] });
      const plugins = {
        SimpaticoNotify: { status: async () => ({ permission: perm, token: perm === "granted" ? APNS : null }), register: async () => ({ granted: perm === "granted", token: APNS }), setLabels: async () => ({}), notify: async () => ({}), addListener: listen },
      };
      if (calls)
        plugins.SimpaticoCalls = {
          status: async () => ({ available: state.available, on: state.available && state.on, token: VOIP }),
          setOn: async ({ on }) => (state.setOn.push(on), (state.on = on), { available: state.available, on: state.available && on, token: VOIP }),
          addListener: listen,
        };
      if (rtc) plugins.SimpaticoRTC = { info: async () => ({ version: 1, active: null }), setUp: async () => ({ active: null }), addListener: listen };
      window.Capacitor = { isNativePlatform: () => true, Plugins: plugins };
    },
    { app, calls, rtc, perm },
  );
  if (owner) await ctx.route("**/api/usage?*", async (r) => r.fulfill({ json: { ...(await (await r.fetch()).json()), owner: true, unlimited: true } }));
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("[pageerror]", e.message));
  await page.goto(BASE + "/icon.svg");
  await page.evaluate(
    ({ lang, perm, blocked }) => {
      localStorage.setItem("talk.name", "Sam Carter");
      localStorage.setItem("talk.lang.v1", JSON.stringify({ speaks: lang, reads: lang, ui: lang }));
      localStorage.setItem("talk.notify.asked", "1");
      // This phone's notifications token, as lib/push.ts keeps it once they're on.
      if (perm === "granted") localStorage.setItem("talk.notify.token", "cd".repeat(32));
      if (blocked) localStorage.setItem("talk.blocked.v1", JSON.stringify([{ name: "Jordan", at: Date.now() - 86400000, bans: [] }]));
    },
    { lang, perm, blocked },
  );
  return page;
};
const atList = async (page) => {
  await page.locator(".me-top").waitFor({ timeout: 8000 });
  await page.locator(".me-head .free-chip").waitFor({ timeout: 8000 });
  await page.waitForTimeout(400);
};
const rowTexts = (page) =>
  page.locator(".me-top .me-row").evaluateAll((els) =>
    els.map((e) => {
      const c = e.cloneNode(true);
      for (const x of c.querySelectorAll(".visually-hidden, .avatar, .me-tile, .me-sub")) x.remove();
      return c.textContent.replace(/\s+/g, " ").trim();
    }),
  );
const callsRow = (page) => page.locator('.me-top [data-open="calls"]');
const callsPage = (page) => page.locator('.me-page[data-page="calls"]');
const line = (page) => page.locator("#me-calls-line");

/** Nothing wider than the screen, no words cut off, everything a finger tall; `below`: wholly above the bar at the bottom. */
const fits = async (page, label, { below = null, noScroll = false } = {}) => {
  await page.waitForTimeout(350);
  const bad = await page.evaluate(
    ({ below, noScroll }) => {
      const out = [];
      const W = window.innerWidth, H = window.innerHeight;
      if (document.documentElement.scrollWidth > W + 1) out.push(`the page scrolls sideways (${document.documentElement.scrollWidth} > ${W})`);
      const root = document.querySelector(".me-top, .me-page");
      for (const el of root.querySelectorAll("*")) {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height || el.closest(".visually-hidden")) continue;
        const name = `${el.tagName.toLowerCase()}.${String(el.className?.baseVal ?? el.className).trim().replace(/\s+/g, ".")} "${(el.getAttribute("aria-label") ?? el.textContent).trim().slice(0, 30)}"`;
        if (r.right > W + 1 || r.left < -1) out.push(`${name} reaches past the side of the screen (${Math.round(r.left)}..${Math.round(r.right)} of ${W})`);
        if (el.matches(".me-row, .me-val, .me-lbl, .me-back, .btn, .me-hint") && el.scrollWidth > el.clientWidth + 1) out.push(`${name} cuts its words off`);
        const tap = el.matches(".me-row, .me-back, .me-link, .btn, .switch");
        const big = (b) => b.height >= 43.5 && b.width >= 43.5;
        const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
        const held = [...(el.labels ?? [])].some((l) => {
          const b = l.getBoundingClientRect();
          return big(b) && b.left <= cx && cx <= b.right && b.top <= cy && cy <= b.bottom;
        });
        if (tap && !held && !big(r)) out.push(`${name} is too small to tap (${Math.round(r.width)}x${Math.round(r.height)})`);
      }
      if (below) {
        const bar = document.querySelector(".tabbar").getBoundingClientRect().top;
        const call = document.querySelector(".tab-call-circle").getBoundingClientRect().top;
        for (const sel of below) {
          const r = document.querySelector(sel).getBoundingClientRect();
          const covered = r.bottom > bar + 0.5 || (r.bottom > call + 0.5 && r.left < window.innerWidth / 2 + 40 && r.right > window.innerWidth / 2 - 40);
          if (covered) out.push(`${sel} is under the bar at the bottom (ends at ${Math.round(r.bottom)}, the bar starts at ${Math.round(Math.min(bar, call))})`);
        }
      }
      if (noScroll && document.documentElement.scrollHeight > H + 1) out.push(`the list scrolls (${document.documentElement.scrollHeight} > ${H})`);
      return out;
    },
    { below, noScroll },
  );
  if (bad.length) fail(`${label}:\n  - ${[...new Set(bad)].join("\n  - ")}`);
};

/** The test ring's two routes answered here: `answers` in turn for the state, `start` for the start. */
const fakeTest = async (page, { start = { ok: true, id: "test-id-0000000001", state: "waiting" }, status = 200, answers = [] } = {}) => {
  await page.route("**/api/push/voip/test", (r) => r.fulfill({ status, json: start }));
  let i = 0;
  await page.route("**/api/push/voip/test/*", (r) => r.fulfill({ json: answers[Math.min(i++, answers.length - 1)] }));
};

try {
  step("In a browser: no Incoming calls row, and a link to its page shows the list");
  let p = await phone({ app: false });
  await p.goto(BASE + "/profile");
  await atList(p);
  if (await callsRow(p).count()) fail("a browser should not show Incoming calls");
  await p.goto(BASE + "/profile?p=calls");
  await atList(p);
  if (new URL(p.url()).pathname + new URL(p.url()).search !== "/profile") fail("a link to the calls page in a browser should land on the list, is " + p.url());
  await p.context().close();

  step("In an app without the feature, and in mainland China (the app says it isn't available): no row");
  for (const [label, opts] of [
    ["an app without the feature", { calls: null }],
    ["mainland China", { calls: { available: false, on: false } }],
  ]) {
    p = await phone(opts);
    await p.goto(BASE + "/profile");
    await atList(p);
    if (await callsRow(p).count()) fail(`${label}: Incoming calls should not show`);
    await p.goto(BASE + "/profile?p=calls");
    await atList(p);
    if (await callsPage(p).count()) fail(`${label}: a link to the calls page should show the list`);
    await p.context().close();
  }

  step("The iPhone app, for everyone: Incoming calls right under Notifications, saying calls ring full screen");
  p = await phone();
  await p.goto(BASE + "/profile");
  await atList(p);
  await callsRow(p).waitFor();
  const rows = await rowTexts(p);
  console.log("  rows:", rows.join(" | "));
  const at = rows.indexOf("Incoming callsFull screen");
  if (at < 0 || rows[at - 1] !== "Notifications" || !rows[at + 1].startsWith("Show when I'm active")) fail("Incoming calls (Full screen) should come right after Notifications");
  if (rows.length !== 10) fail("only Incoming calls should be added to the list");
  await fits(p, "the app's list at 390x844", { below: [".me-legal"], noScroll: true });
  await p.screenshot({ path: OUT + "calls-me-390x844.png" });
  for (const [w, h] of SIZES) {
    await p.setViewportSize({ width: w, height: h });
    await fits(p, `the app's list at ${w}x${h}`, w >= 390 ? { below: [".me-legal"], noScroll: true } : {});
  }
  await p.setViewportSize({ width: 390, height: 844 });
  await p.context().close();

  step("With someone blocked too (one more row): whole on a 430x932 phone; at 390x844 it scrolls a little, nothing off the side");
  p = await phone({ blocked: true, w: 430, h: 932 });
  await p.goto(BASE + "/profile");
  await atList(p);
  await callsRow(p).waitFor();
  await fits(p, "the app's list with someone blocked at 430x932", { below: [".me-legal"], noScroll: true });
  await p.setViewportSize({ width: 390, height: 844 });
  await fits(p, "the app's list with someone blocked at 390x844");

  step("The page: the switch (on), what it does, Test my ringing right under it, and what the test does");
  await callsRow(p).click();
  await callsPage(p).waitFor();
  if ((await callsPage(p).locator("h1").innerText()).trim() !== "Incoming calls") fail("the page should be called Incoming calls");
  const sw = p.getByRole("switch", { name: "Ring like a phone call" });
  if (!(await sw.isChecked())) fail("the switch should be on");
  await p.getByText("Calls ring full screen, even when your phone is locked, and show in the Phone app's Recents.").waitFor();
  const test = p.getByRole("button", { name: "Test my ringing" });
  await test.waitFor();
  const [swBox, testBox] = [await sw.boundingBox(), await test.boundingBox()];
  if (testBox.y < swBox.y || testBox.y - (swBox.y + swBox.height) > 80) fail("Test my ringing should be right under the switch");
  if ((await line(p).innerText()).trim() !== "Your phone rings in a few seconds, like a real call.") fail("before a test, the line should say what it does");
  if (/experiment/i.test(await callsPage(p).innerText())) fail("nothing should call it an experiment");
  await p.screenshot({ path: OUT + "calls-page-390x844.png" });
  for (const [w, h] of SIZES) {
    await p.setViewportSize({ width: w, height: h });
    await fits(p, `the calls page at ${w}x${h}`);
    await p.screenshot({ path: OUT + `calls-page-${w}x${h}.png` });
  }
  await p.setViewportSize({ width: 390, height: 844 });

  step("Off: the app is told, Saved shows, Test my ringing goes, and the list says calls come as a notification");
  await sw.uncheck();
  await p.waitForFunction(() => window.__calls.setOn.at(-1) === false);
  await callsPage(p).locator(".me-saved-now.on").waitFor();
  if (await test.count()) fail("off, there is nothing to test");
  if (!(await line(p).isHidden())) fail("off, no line under it");
  if ((await p.evaluate(() => localStorage.getItem("talk.phoneCalls.off"))) !== "1") fail("turning it off should be remembered (so it isn't turned on again by itself)");
  await callsPage(p).getByRole("button", { name: "Back: Me" }).click();
  await atList(p);
  if (!/Incoming calls\s*Notification/.test(await callsRow(p).innerText())) fail("off, the row should say Notification");
  await callsRow(p).click();
  await p.getByRole("switch", { name: "Ring like a phone call" }).check();
  await p.waitForFunction(() => window.__calls.setOn.at(-1) === true);
  await test.waitFor();
  if (await p.evaluate(() => localStorage.getItem("talk.phoneCalls.off"))) fail("turned on again, it should no longer be remembered as off");

  step("Test my ringing against this server (no Apple key): it says plainly it couldn't ring, without the owner's words");
  await test.click();
  await line(p).filter({ hasText: "Your phone didn't ring. Calls can't ring iPhones right now. Try again later." }).waitFor({ timeout: 8000 });
  await p.context().close();

  step("A test that rings: lock your phone, then It works (screen reader told each time)");
  p = await phone();
  await fakeTest(p, { answers: [{ state: "sent" }, { state: "sent" }, { state: "rang" }] });
  await p.goto(BASE + "/profile?p=calls");
  await callsPage(p).waitFor();
  await p.getByRole("button", { name: "Test my ringing" }).click();
  await line(p).filter({ hasText: /Lock your phone now|Calling your phone now/ }).waitFor();
  if (!(await p.getByRole("button", { name: "Test my ringing" }).isDisabled())) fail("while a test runs, the button should wait");
  if ((await line(p).getAttribute("role")) !== "status") fail("the line should be a live status");
  await line(p).filter({ hasText: "It works: your phone rang." }).waitFor({ timeout: 8000 });
  if (!(await line(p).evaluate((el) => el.classList.contains("ok")))) fail("It works should be shown in green");
  await p.screenshot({ path: OUT + "calls-rang-390x844.png" });
  await p.context().close();

  step("Tested too often (the server answers 429): try again in a few minutes");
  p = await phone();
  await fakeTest(p, { status: 429, start: { error: "slow-down", reason: "limit" } });
  await p.goto(BASE + "/profile?p=calls");
  await callsPage(p).waitFor();
  await p.getByRole("button", { name: "Test my ringing" }).click();
  await line(p).filter({ hasText: "Your phone didn't ring. You've tested a few times already. Try again in a few minutes." }).waitFor();
  await p.context().close();

  step("Notifications not allowed: the row says nothing, the page says calls can only ring with them on");
  p = await phone({ perm: "denied" });
  await p.goto(BASE + "/profile");
  await atList(p);
  await callsRow(p).waitFor();
  if ((await callsRow(p).locator(".me-val").count()) !== 0) fail("with notifications blocked, the row should not claim how calls ring");
  await fits(p, "the app's list with notifications blocked at 390x844", { below: [".me-legal"], noScroll: true });
  await callsRow(p).click();
  await line(p).filter({ hasText: "Calls can only ring while notifications are on." }).waitFor();
  await p.context().close();

  step("An app whose engine can't answer a test ring: the switch, no Test my ringing");
  p = await phone({ rtc: false });
  await p.goto(BASE + "/profile?p=calls");
  await p.getByRole("switch", { name: "Ring like a phone call" }).waitFor();
  if (await p.getByRole("button", { name: "Test my ringing" }).count()) fail("an app that can't answer a test should not offer one");
  await p.context().close();

  step("Turkish: the list and the page fit at every size, and read as Turkish");
  for (const [w, h] of SIZES) {
    p = await phone({ locale: "tr-TR", lang: "tr", w, h });
    await p.goto(BASE + "/profile");
    await atList(p);
    if (!/Gelen aramalar/.test(await callsRow(p).innerText())) fail("Turkish: the row should say Gelen aramalar");
    await fits(p, `the Turkish list at ${w}x${h}`, w >= 390 ? { below: [".me-legal"], noScroll: true } : {});
    await callsRow(p).click();
    await callsPage(p).waitFor();
    await p.getByRole("switch", { name: "Telefon araması gibi çalsın" }).waitFor();
    await p.getByRole("button", { name: "Çalmayı test et" }).waitFor();
    await fits(p, `the Turkish calls page at ${w}x${h}`);
    if (w === 320) await p.screenshot({ path: OUT + "calls-page-tr-320x568.png" });
    await p.context().close();
  }

  step("Arabic at 320x568: mirrored, nothing off the side");
  p = await phone({ locale: "ar-EG", lang: "ar", w: 320, h: 568 });
  await p.goto(BASE + "/profile?p=calls");
  await callsPage(p).waitFor();
  await p.waitForTimeout(300);
  await fits(p, "the Arabic calls page at 320x568");
  await p.context().close();

  step("The owner's Plan and codes sheet no longer holds the switch (the owner's tools stay)");
  p = await phone({ owner: true });
  await p.goto(BASE + "/profile");
  await atList(p);
  await p.locator(".me-head .free-chip").click();
  await p.locator(".free-sheet").waitFor();
  await p.waitForTimeout(800);
  if (await p.locator(".free-sheet").getByRole("switch").count()) fail("the sheet should not hold the switch any more");
  if (await p.locator(".free-sheet").getByText("Test my ringing").count()) fail("the sheet should not hold Test my ringing any more");
  await p.locator(".free-sheet").getByText("iPhone notifications key").waitFor();
  await p.locator(".free-sheet").getByText("iPhone notifications key").scrollIntoViewIfNeeded();
  await p.screenshot({ path: OUT + "calls-owner-sheet-390x844.png" });
  await p.context().close();

  console.log("\nCALLS E2E PASSED");
} catch (e) {
  console.log("\nCALLS E2E FAILED:", e.message);
  process.exitCode = 1;
} finally {
  await browser.close();
}
