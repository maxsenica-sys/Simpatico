// Call notifications are offered by the app itself, once (components/NotifyAsk.tsx, lib/push.ts):
//  - only after a first call (someone in Recent), a small card on the home screen says why in their
//    terms ("So Ezgi can ring you next time"), with "Turn on" (the tap a browser needs before it will
//    ask) and "Not now"; after either it never comes back by itself;
//  - nothing shows before anyone has been called, where notifications are already allowed or
//    blocked, were switched off on the Me page, or cannot be shown at all;
//  - the iPhone app (stood in for here: its user agent and its notifications plugin) shows the same
//    card; the phone's own question shows only from its Turn on tap, never by itself.
// Usage: BASE=http://localhost:3000 node test/e2e-notify.mjs   (SHOTS=<folder> for the screenshots)
//
// Needs the full Chromium (`channel: "chromium"`): the cut-down headless one the other tests use
// tells every page that notifications are blocked, so the card could never be seen in it.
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
const browser = await chromium.launch({ channel: "chromium" });
const top = await browser.newBrowserCDPSession();

/**
 * A phone on the home screen. `permission`: where notifications stand before the app is opened
 * ("default" is a browser that has never been asked). `splash`: leave the opening animation in.
 */
const phone = async ({ permission = "default", name = "Max", size = [390, 844], locale = "en-AU", store = {}, init, initArg, userAgent, splash = false, recent = true } = {}) => {
  const ctx = await browser.newContext({ viewport: { width: size[0], height: size[1] }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale, ...(userAgent ? { userAgent } : {}) });
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("[pageerror]", e.message));
  // What the page sends our server when it follows its call card: caught here (page.sent), never sent on.
  page.sent = [];
  await ctx.route("**/api/push/subscribe", async (route) => {
    page.sent.push(route.request().postDataJSON());
    await route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
  });
  // Count every time the page asks the browser for permission, and whether it came from a tap.
  await page.addInitScript((splash) => {
    try {
      if (!splash) sessionStorage.setItem("talk.splash", "1");
    } catch {}
    window.__asks = [];
    if (window.Notification?.requestPermission) {
      const real = Notification.requestPermission.bind(Notification);
      Notification.requestPermission = (...a) => (window.__asks.push(navigator.userActivation?.isActive ?? null), real(...a));
    }
  }, splash);
  if (init) await page.addInitScript(init, initArg);
  if (permission === "granted") await ctx.grantPermissions(["notifications"], { origin: BASE });
  // A page the app does not run on, to set the phone up before the app's first open.
  await page.goto(BASE + "/icon.svg");
  if (permission === "denied") {
    const { targetInfo } = await (await ctx.newCDPSession(page)).send("Target.getTargetInfo");
    await top.send("Browser.setPermission", { origin: BASE, browserContextId: targetInfo.browserContextId, permission: { name: "notifications" }, setting: "denied" });
  }
  // `recent`: a first call is behind them (Ezgi, in Recent), the reason the card is shown at all.
  await page.evaluate(([name, store, recent]) => {
    if (name) localStorage.setItem("talk.name", name);
    if (recent) localStorage.setItem("talk.recent.v1", JSON.stringify([{ name: "Ezgi", lang: "tr", at: Date.now(), calls: 1, seconds: 300, pair: "pairroom77" }]));
    for (const [k, v] of Object.entries(store)) localStorage.setItem(k, v);
  }, [name, store, recent]);
  await page.goto(BASE);
  await home(page);
  return page;
};
/** The home screen is up (its two tiles are there). */
const home = (page) => page.locator(".home2 .htile").first().waitFor({ timeout: 15000 });
const card = (page) => page.locator(".notify-ask");
const perm = (page) => page.evaluate(() => (window.Notification ? Notification.permission : "none"));
const asked = (page) => page.evaluate(() => localStorage.getItem("talk.notify.asked"));
/** Long enough for the home screen to have decided (it asks the browser, or the phone, first). */
const settled = (page) => page.waitForTimeout(1200);
const absent = async (page, why) => {
  await settled(page);
  if (await card(page).count()) fail(why);
};
/** The card is a small part of the page (not a screen over it), wholly in view, its buttons a finger tall. */
const cardFits = async (page, label) => {
  await page.waitForTimeout(350);
  const bad = await page.evaluate(() => {
    const out = [];
    const W = window.innerWidth, H = window.innerHeight;
    const el = document.querySelector(".notify-ask");
    const r = el.getBoundingClientRect();
    if (r.left < 0 || r.right > W || r.top < 0 || r.bottom > H) out.push(`the card is not wholly on the screen (${Math.round(r.left)},${Math.round(r.top)} .. ${Math.round(r.right)},${Math.round(r.bottom)} of ${W}x${H})`);
    if (r.height > H * 0.36) out.push(`the card takes ${Math.round((r.height / H) * 100)}% of the screen's height: it should be small`);
    if (document.documentElement.scrollWidth > W + 1) out.push("the page scrolls sideways");
    if (el.closest("[aria-modal='true']") || getComputedStyle(el).position === "fixed") out.push("the card should be part of the page, not a box over it");
    const btns = [...el.querySelectorAll("button")];
    if (btns.length !== 2) out.push(`two buttons expected, found ${btns.length}`);
    for (const b of btns) {
      const q = b.getBoundingClientRect();
      if (q.height < 43.5 || q.width < 43.5) out.push(`"${b.textContent.trim()}" is too small to tap (${Math.round(q.width)}x${Math.round(q.height)})`);
      if (b.scrollWidth > b.clientWidth + 1) out.push(`"${b.textContent.trim()}" cuts its words off`);
      if (q.left < r.left || q.right > r.right) out.push(`"${b.textContent.trim()}" reaches past the card`);
    }
    const p = el.querySelector("p");
    if (p.scrollWidth > p.clientWidth + 1) out.push("the line of words is cut off");
    // The rest of the home screen is still there to use.
    const tile = document.querySelector(".htile");
    if (!tile || tile.getBoundingClientRect().height < 44) out.push("the home screen's own buttons should still be there");
    return out;
  });
  if (bad.length) fail(`the notifications card at ${label}:\n  - ${bad.join("\n  - ")}`);
};

/** The iPhone app, stood in for: its user agent, and the plugin the app gives the page (lib/native.ts). */
const APP_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 SimpaticoApp/1.0";
const TOKEN = "ab".repeat(32);
const fakeApp = (permission) => {
  window.__app = { registers: 0, questions: 0, permission };
  const SimpaticoNotify = {
    // The phone's own question (shown only while it has never been answered): here "Allow" at once.
    register: async () => {
      window.__app.registers++;
      if (window.__app.permission === "default") {
        window.__app.questions++;
        window.__app.permission = "granted";
      }
      const granted = window.__app.permission === "granted";
      return { granted, token: granted ? "ab".repeat(32) : null };
    },
    status: async () => ({ permission: window.__app.permission, token: null }),
    setLabels: async () => ({}),
    notify: async () => ({}),
    addListener: () => ({ remove: async () => {} }), // as the real bridge: not a promise
  };
  window.Capacitor = { isNativePlatform: () => true, Plugins: { SimpaticoNotify } };
  // A web view has no notifications of its own.
  try {
    delete window.Notification;
    delete window.PushManager;
  } catch {}
};
const registers = (page) => page.evaluate(() => window.__app.registers);

try {
  step("No one called yet: no card (there is no one to be rung by)");
  let p = await phone({ recent: false });
  await absent(p, "before a first call the card must not show");
  if ((await p.evaluate(() => window.__asks.length)) !== 0) fail("nothing may be asked before a first call");
  await p.context().close();

  step("After a first call, in a browser that can notify: one small card on the home screen, nothing asked yet");
  p = await phone();
  if ((await perm(p)) !== "default") fail(`this browser should not have been asked yet, it says "${await perm(p)}" (is this the full Chromium?)`);
  await card(p).waitFor({ timeout: 8000 });
  await card(p).getByText("So Ezgi can ring you next time").waitFor();
  await card(p).getByRole("button", { name: "Turn on" }).waitFor();
  await card(p).getByRole("button", { name: "Not now" }).waitFor();
  if ((await card(p).count()) !== 1) fail("one card, once");
  if ((await p.evaluate(() => window.__asks.length)) !== 0) fail("the browser must not be asked before a tap");
  await cardFits(p, "390x844");
  await p.screenshot({ path: OUT + "notify-card.png" });
  for (const [w, h] of [[320, 568], [844, 390]]) {
    await p.setViewportSize({ width: w, height: h });
    await cardFits(p, `${w}x${h}`);
    await p.screenshot({ path: OUT + `notify-card-${w}x${h}.png` });
  }
  await p.setViewportSize({ width: 390, height: 844 });
  // Not answered yet: it is still there the next time the home screen opens.
  await p.reload();
  await card(p).waitFor({ timeout: 8000 });

  step("Not now: the card goes for good (a reload, the Me tab and back), and the browser was never asked");
  await card(p).getByRole("button", { name: "Not now" }).click();
  await card(p).waitFor({ state: "detached" });
  if ((await asked(p)) !== "1") fail("the choice should be remembered on the phone");
  await p.reload();
  await home(p);
  await absent(p, "after Not now the card must not come back on a reload");
  await p.locator(".tabbar").getByRole("link", { name: "Me", exact: true }).click();
  await p.locator(".me-head").waitFor();
  await p.locator(".tabbar").getByRole("link", { name: "Home" }).click();
  await home(p);
  await absent(p, "after Not now the card must not come back when the home screen is opened again");
  if ((await p.evaluate(() => window.__asks.length)) !== 0) fail("Not now must not ask the browser anything");
  if ((await perm(p)) !== "default") fail("Not now must leave the browser's own setting alone");
  step("The Me page's switch is still the way to turn it on later");
  await p.goto(BASE + "/profile");
  if (!(await p.getByRole("switch", { name: "Notifications" }).isChecked())) fail("the setting itself stays on: Not now only puts the question off");
  // Not allowed yet: said under the switch, with Turn on beside it.
  await p.locator(".me-sub").getByText("Not allowed yet").waitFor();
  await p.locator(".me-sub").getByRole("button", { name: "Turn on" }).click();
  await p.waitForFunction(() => window.__asks.length === 1, null, { timeout: 5000 });
  await p.context().close();

  step("Turn on: the browser's own question comes from that tap; the card never comes back, whatever was answered");
  p = await phone();
  await card(p).waitFor({ timeout: 8000 });
  await card(p).getByRole("button", { name: "Turn on" }).click();
  await card(p).waitFor({ state: "detached" });
  const asks = await p.evaluate(() => window.__asks);
  if (asks.length !== 1) fail(`Turn on should ask the browser once, asked ${asks.length} times`);
  if (asks[0] !== true) fail("the browser must be asked straight from the tap, or it will not show its question");
  if ((await asked(p)) !== "1") fail("the choice should be remembered on the phone");
  await p.reload();
  await home(p);
  await absent(p, "after Turn on the card must not come back (here the question was closed without an answer)");
  if ((await p.evaluate(() => window.__asks.length)) !== 0) fail("after a reload nothing may ask again by itself");
  await p.context().close();

  step("Right to left, and the longest words on the smallest phone: the card still fits");
  for (const [locale, why, on, later] of [
    ["ar-EG", "ليتمكّن Ezgi من الاتصال بك في المرة القادمة", "تشغيل", "ليس الآن"],
    ["ru-RU", "Тогда Ezgi сможет позвонить тебе в следующий раз", "Включить", "Не сейчас"],
    ["tr-TR", "Böylece Ezgi bir dahaki sefere seni arayabilir", "Aç", "Şimdi değil"],
  ]) {
    p = await phone({ locale, size: [320, 568] });
    await card(p).waitFor({ timeout: 8000 });
    await card(p).getByText(why).waitFor();
    await card(p).getByRole("button", { name: on, exact: true }).waitFor();
    await card(p).getByRole("button", { name: later, exact: true }).waitFor();
    await cardFits(p, `${locale} 320x568`);
    if (locale === "ar-EG") {
      const sides = await p.evaluate(() => ({ dir: document.documentElement.dir, icon: document.querySelector(".notify-ask-icon").getBoundingClientRect().left, words: document.querySelector(".notify-ask p").getBoundingClientRect().left }));
      if (sides.dir !== "rtl" || !(sides.icon > sides.words)) fail("right to left: the bell should sit on the right of the words");
    }
    await p.screenshot({ path: OUT + `notify-card-${locale.slice(0, 2)}-320x568.png` });
    await p.context().close();
  }

  step("Already allowed: no card, and nothing asked");
  p = await phone({ permission: "granted" });
  if ((await perm(p)) !== "granted") fail("setup: notifications should be allowed here, says " + (await perm(p)));
  await absent(p, "someone who already allowed notifications must not see the card");
  if ((await p.evaluate(() => window.__asks.length)) !== 0) fail("already allowed: nothing to ask");
  await p.context().close();

  step("Already blocked: no card, and nothing asked");
  p = await phone({ permission: "denied" });
  if ((await perm(p)) !== "denied") fail("setup: notifications should be blocked here, says " + (await perm(p)));
  await absent(p, "someone who already said no to the browser must not see the card");
  if ((await p.evaluate(() => window.__asks.length)) !== 0) fail("already blocked: nothing to ask");
  await p.context().close();

  step("Switched off on the Me page before: no card");
  p = await phone({ store: { "talk.notify": "off" } });
  await absent(p, "someone who turned notifications off on the Me page has decided: no card");
  await p.context().close();

  step("A browser that cannot notify (an iPhone's Safari before Simpatico is on the Home Screen): nothing shows");
  p = await phone({ init: () => { try { delete window.PushManager; } catch {} } });
  if (await p.evaluate(() => "PushManager" in window)) fail("setup: this page should not be able to notify");
  await absent(p, "where notifications cannot work there should be no card");
  await p.context().close();

  step("A brand-new person with no name yet also gets the card in a browser (it asks nothing by itself)");
  p = await phone({ name: "" });
  await card(p).waitFor({ timeout: 8000 });
  await p.context().close();

  // ---------------------------------------------------------------------------------- the iPhone app
  step("iPhone app, no one called yet (a new install's first screens): no card, nothing asked");
  p = await phone({ userAgent: APP_UA, init: fakeApp, initArg: "default", splash: true, name: "", recent: false });
  await p.waitForTimeout(4000);
  if ((await registers(p)) !== 0) fail("iPhone app: nobody should be asked before a first call");
  if ((await asked(p)) !== null) fail("iPhone app: nothing was asked, so nothing should be remembered as asked");
  if (await card(p).count()) fail("iPhone app: no card before a first call");
  await p.context().close();

  step("iPhone app, after a first call: the same card; the phone's own question only from Turn on, once");
  p = await phone({ userAgent: APP_UA, init: fakeApp, initArg: "default", splash: true });
  let sent = p.sent;
  await card(p).waitFor({ timeout: 8000 });
  await card(p).getByText("So Ezgi can ring you next time").waitFor();
  await p.waitForTimeout(1500);
  if ((await registers(p)) !== 0) fail("iPhone app: the phone's question must not show by itself");
  await card(p).getByRole("button", { name: "Turn on" }).click();
  await card(p).waitFor({ state: "detached" });
  await p.waitForFunction(() => window.__app.registers === 1, null, { timeout: 8000 });
  if ((await p.evaluate(() => window.__app.questions)) !== 1) fail("iPhone app: Turn on should show the phone's question once");
  if ((await asked(p)) !== "1") fail("iPhone app: having asked should be remembered");
  // Allowed: on at once, nothing more to set up. The phone's token and my own call card go to the server.
  await p.waitForFunction(() => localStorage.getItem("talk.notify.token") !== null, null, { timeout: 8000 });
  if (sent.length < 1 || sent.at(-1).apns !== TOKEN) fail("iPhone app: once allowed, the phone should follow its call card straight away: " + JSON.stringify(sent).slice(0, 200));
  const rooms = Object.values(sent.at(-1).rooms ?? {});
  if (!rooms.some((r) => r.own)) fail("iPhone app: the person's own call card should be followed");
  if ((await p.evaluate(() => localStorage.getItem("talk.notify"))) === "off") fail("iPhone app: the setting stays on");
  console.log("  asked once, from the tap, allowed, following", rooms.length, "call card(s)");
  await p.context().close();

  step("iPhone app: whoever said no is not asked again by itself, on later opens");
  p = await phone({ userAgent: APP_UA, splash: false, init: () => {
    // The phone's question, answered "Don't Allow"; it keeps saying "not asked" to prove the app remembers by itself.
    window.__app = { registers: Number(sessionStorage.getItem("t.registers") ?? 0) };
    const SimpaticoNotify = {
      register: async () => (sessionStorage.setItem("t.registers", String(++window.__app.registers)), { granted: false, token: null }),
      status: async () => ({ permission: "default", token: null }),
      setLabels: async () => ({}),
      notify: async () => ({}),
      addListener: () => ({ remove: async () => {} }), // as the real bridge: not a promise
    };
    window.Capacitor = { isNativePlatform: () => true, Plugins: { SimpaticoNotify } };
    try { delete window.Notification; delete window.PushManager; } catch {}
  } });
  sent = p.sent;
  await card(p).getByRole("button", { name: "Turn on" }).click();
  await p.waitForFunction(() => window.__app.registers === 1, null, { timeout: 8000 });
  for (let i = 0; i < 2; i++) {
    await p.reload();
    await home(p);
    await absent(p, "iPhone app: after an answer the card must not come back");
  }
  if ((await registers(p)) !== 1) fail(`iPhone app: the phone's question should have been shown once, was shown ${await registers(p)} times`);
  if (sent.length) fail("iPhone app: not allowed, so nothing should be sent to the server");
  await p.context().close();

  step("iPhone app: already allowed or already blocked before this existed: nothing is asked");
  for (const was of ["denied", "granted"]) {
    p = await phone({ userAgent: APP_UA, init: fakeApp, initArg: was });
    await p.waitForTimeout(2500);
    // Already allowed: the home screen registers as it always did (that asks nothing, it only
    // refreshes the phone's token). Already blocked: it does not even do that.
    const n = await registers(p);
    if (was === "denied" && n !== 0) fail("iPhone app: someone who blocked notifications must not be asked again");
    if (was === "granted" && n < 1) fail("iPhone app: someone who already allowed should keep following their call card, as before");
    if (was === "granted" && p.sent.length < 1) fail("iPhone app: already allowed, the call card should still be sent to the server");
    if ((await p.evaluate(() => window.__app.questions)) !== 0) fail("iPhone app: the phone's question must not show for someone who already answered it");
    if ((await asked(p)) !== null) fail("iPhone app: nothing was asked here, so nothing is remembered as asked");
    if (await card(p).count()) fail("iPhone app: no card");
    await p.context().close();
  }

  console.log("\nOK: call notifications are offered once, and only where they can be turned on");
} catch (e) {
  console.error("\nFAILED:", e.message);
  process.exitCode = 1;
} finally {
  await browser.close();
}
