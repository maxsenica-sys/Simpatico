// The Me tab: one screen of grouped rows, each opening its own page.
//  - the whole list fits one screen above the bar at the bottom (390x844; smaller phones scroll), nothing wider than the screen, every row a finger tall;
//  - every row opens its page, and both "‹ Me" and the browser's Back come back to the list, with
//    focus on the row; Forward opens the page again; a link opens a page directly (and /profile#move
//    opens Your data with pasting first);
//  - the Notifications switch shows and changes the setting, and says what stands in its way;
//  - right to left (Arabic) is mirrored, and no menu arrow sits on its words.
// Against a running server. Usage: BASE=http://localhost:3000 node test/e2e-me.mjs   (SHOTS=<folder> for screenshots)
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
const DAY = 86_400_000;

/**
 * A phone with someone on it: a name, three words, a blocked person and three saved conversations.
 * `notif`: what the browser says about notifications ("granted", "default", "denied", or
 * "unsupported": no notifications at all). This headless browser always says "denied" by itself.
 */
const phone = async ({ w = 390, h = 844, locale = "en-AU", lang = "en", notif = "granted", store = {}, mobile = true } = {}) => {
  const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, isMobile: mobile, hasTouch: mobile, locale });
  await ctx.addInitScript((notif) => {
    try {
      sessionStorage.setItem("talk.splash", "1");
    } catch {}
    if (notif === "unsupported") {
      delete window.PushManager;
      delete window.Notification;
    } else if (notif !== "denied") Object.defineProperty(Notification, "permission", { get: () => notif });
    // The browser's own question is never really shown: count it, answer nothing.
    window.__asks = 0;
    if (window.Notification) Notification.requestPermission = async () => (window.__asks++, notif);
  }, notif);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => console.log("[pageerror]", e.message));
  await page.goto(BASE + "/icon.svg");
  await page.evaluate(
    ({ lang, store, now }) => {
      localStorage.setItem("talk.name", "Sam Carter");
      localStorage.setItem("talk.gender", "m");
      localStorage.setItem("talk.profile.v1", JSON.stringify({ from: "AU", words: ["Mila", "Coco", "Brunswick Zebras"], topics: ["family"] }));
      localStorage.setItem("talk.blocked.v1", JSON.stringify([{ name: "Jordan", at: now - 86400000, bans: [] }]));
      localStorage.setItem("talk.lang.v1", JSON.stringify({ speaks: lang, reads: lang, ui: lang }));
      localStorage.setItem("talk.notify.asked", "1");
      for (const [k, v] of Object.entries(store)) localStorage.setItem(k, v);
      const talks = ["Ayşe", "Leyla", "Tomás"].map((name, i) => ({ id: `call-${i}`, kind: "pair", startedAt: now - (i + 1) * 86400000, endedAt: now - (i + 1) * 86400000 + 600000, with: [name], langs: ["en", "tr"], lines: [{ who: "me", said: "Hello", read: "Merhaba", at: now - (i + 1) * 86400000 }] }));
      return new Promise((res, rej) => {
        const q = indexedDB.open("simpatico", 1);
        q.onupgradeneeded = () => q.result.createObjectStore("talks", { keyPath: "id" });
        q.onerror = () => rej(new Error("no storage"));
        q.onsuccess = () => {
          const tx = q.result.transaction("talks", "readwrite");
          for (const t of talks) tx.objectStore("talks").put(t);
          tx.oncomplete = () => (q.result.close(), res(true));
        };
      });
    },
    { lang, store, now: Date.now() - 0 * DAY },
  );
  return page;
};
const list = (page) => page.locator(".me-top");
const sub = (page, name) => page.locator(`.me-page[data-page="${name}"]`);
const atList = async (page) => {
  await list(page).waitFor({ timeout: 8000 });
  await page.locator(".me-head .free-chip").waitFor({ timeout: 8000 });
  await page.waitForTimeout(300);
};

/**
 * Nothing wider than the screen, no words cut off in a row, every row, button, link and switch a
 * finger tall. `below`: on the list, what must be wholly above the bar at the bottom (and its raised
 * Call button), with no scrolling.
 */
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
        if (el.matches(".me-row, .me-val, .me-lbl, .me-back, .me-seg > button, .btn") && el.scrollWidth > el.clientWidth + 1) out.push(`${name} cuts its words off`);
        const tap = el.matches(".me-row, .me-back, .me-link, .me-legal a, .me-seg > button, .btn, .switch, .topic, .free-chip, input:not(.visually-hidden), select");
        // A switch is small to look at; its label, all around it, is what a finger finds.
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
const focusedIs = (page, sel) => page.evaluate((sel) => document.activeElement?.matches(sel) ?? false, sel);
const path = (page) => {
  const u = new URL(page.url());
  return u.pathname + u.search + u.hash;
};

const ROWS = [
  ["about", /Sam Carter/, "Your profile"],
  ["speak", /I speak/, "I speak"],
  ["captions", /Captions/, "Captions"],
  ["words", /Names, words and topics/, "Names, words and topics"],
  ["saved", /Saved conversations/, "Saved conversations"],
  ["blocked", /Blocked people/, "Blocked people"],
  ["data", /Your data/, "Your data"],
];

try {
  step("The list: in the approved order, each row saying where it stands");
  let p = await phone();
  await p.goto(BASE + "/profile");
  await atList(p);
  // What the row shows: its words and value (not the picture's initials, nor what only a screen reader hears).
  const rows = await p.locator(".me-top .me-row").evaluateAll((els) =>
    els.map((e) => {
      const c = e.cloneNode(true);
      for (const x of c.querySelectorAll(".visually-hidden, .avatar, .me-tile")) x.remove();
      return c.textContent.replace(/\s+/g, " ").trim();
    }),
  );
  console.log("  rows:", rows.join(" | "));
  const want = ["Sam CarterName, photo, about you", "I speakEnglish", "CaptionsLive", "Names, words and topics3 words", "Notifications", "Show when I'm activeOthers see when you were last here, like \"Active 5 min ago\". If you turn this off, you won't see theirs either.", "Saved conversations3", "Blocked people1", "Plan and codesFree · 300 min", "Your dataMove or clear"];
  if (rows.join("|") !== want.join("|")) fail("the rows should be: " + want.join(" | "));
  await p.getByRole("link", { name: "Privacy" }).waitFor();
  await p.getByRole("link", { name: "Terms" }).waitFor();
  await p.getByRole("link", { name: "Support" }).waitFor();

  step("The whole list fits one screen, above the bar at the bottom, at 390x844; smaller phones scroll, nothing off the side");
  await fits(p, "the list at 390x844", { below: [".me-legal"], noScroll: true });
  await p.screenshot({ path: OUT + "me-top-390x844.png" });
  await p.setViewportSize({ width: 375, height: 667 });
  await fits(p, "the list at 375x667");
  await p.screenshot({ path: OUT + "me-top-375x667.png" });
  step("320x568: nothing wider than the screen");
  await p.setViewportSize({ width: 320, height: 568 });
  await fits(p, "the list at 320x568");
  await p.screenshot({ path: OUT + "me-top-320x568.png" });
  step("A phone on its side: the list scrolls, nothing off the side");
  await p.setViewportSize({ width: 844, height: 390 });
  await fits(p, "the list at 844x390");
  await p.setViewportSize({ width: 390, height: 844 });

  step("Every row opens its page (its own address, focus on its title); ‹ Me and the browser's Back both come back, focus on the row");
  for (const [name, row, title] of ROWS) {
    await p.locator(`.me-top [data-open="${name}"]`).filter({ hasText: row }).click();
    await sub(p, name).waitFor();
    if (path(p) !== `/profile?p=${name}`) fail(`${name}: the page should have its own address, is ${path(p)}`);
    if ((await sub(p, name).locator("h1").innerText()).trim() !== title) fail(`${name}: the title should be ${title}`);
    if (!(await focusedIs(p, `.me-page[data-page="${name}"] h1`))) fail(`${name}: focus should move to the page's title`);
    if (await list(p).count()) fail(`${name}: the list should give way to the page`);
    await fits(p, `the ${name} page at 390x844`);
    await sub(p, name).getByRole("button", { name: "Back: Me" }).click();
    await atList(p);
    if (path(p) !== "/profile") fail(`${name}: ‹ Me should come back to /profile, is ${path(p)}`);
    if (!(await focusedIs(p, `[data-open="${name}"]`))) fail(`${name}: focus should come back to the row`);
    await p.locator(`.me-top [data-open="${name}"]`).click();
    await sub(p, name).waitFor();
    await p.goBack();
    await atList(p);
    if (path(p) !== "/profile") fail(`${name}: Back should come back to the list`);
    await p.goForward();
    await sub(p, name).waitFor();
    await p.goBack();
    await atList(p);
  }

  step("Links open a page directly; ‹ Me then goes to the list (there is nothing behind it to go back to)");
  for (const [name] of ROWS) {
    await p.goto(BASE + `/profile?p=${name}`);
    await sub(p, name).waitFor({ timeout: 8000 });
    await p.waitForTimeout(250);
    await fits(p, `the ${name} page opened by a link`);
  }
  await sub(p, "data").getByRole("button", { name: "Back: Me" }).click();
  await atList(p);
  if (path(p) !== "/profile") fail("‹ Me from a page opened by a link should land on /profile, is " + path(p));
  await p.goto(BASE + "/profile?p=nonsense");
  await atList(p);

  step("Arriving with #move (the home screen's Bring your data): Your data, pasting first, nothing else; afterwards everything");
  await p.goto(BASE + "/profile#move");
  await sub(p, "data").waitFor({ timeout: 8000 });
  await p.getByRole("button", { name: "Paste my data" }).waitFor();
  if (await p.getByRole("button", { name: "Copy everything" }).count()) fail("arriving, only pasting should show");
  if (await p.getByRole("button", { name: "Clear everything on this phone" }).count()) fail("arriving, Clear everything should not show");
  await sub(p, "data").getByRole("button", { name: "Back: Me" }).click();
  await atList(p);
  await p.locator('[data-open="data"]').click();
  await p.getByRole("button", { name: "Copy everything" }).waitFor();
  await p.getByRole("button", { name: "Clear everything on this phone" }).click();
  const ask = p.getByRole("alertdialog", { name: "Clear everything on this phone?" });
  await ask.waitFor();
  await p.getByText("Also give me a new call card").waitFor();
  if (!/all saved conversations/.test(await ask.innerText())) fail("the question should say saved conversations go too");
  // Its buttons are brought into view, above the tab bar.
  await p.waitForTimeout(600);
  const [clearBox, bar] = [await ask.getByRole("button", { name: "Clear", exact: true }).boundingBox(), await p.locator(".tabbar").boundingBox()];
  if (!clearBox || clearBox.y + clearBox.height > bar.y) fail("the Clear button should be above the tab bar: " + JSON.stringify([clearBox, bar]));
  await p.getByRole("button", { name: "Cancel" }).click();

  step("Changes save as they are made, with Saved in the bar for a moment; the list says the new value");
  await p.goto(BASE + "/profile?p=captions");
  await sub(p, "captions").waitFor();
  await p.getByRole("radio", { name: "Steady" }).click();
  await sub(p, "captions").locator(".me-saved-now.on").getByText("Saved").waitFor();
  if (!(await p.evaluate(() => JSON.parse(localStorage.getItem("talk.captions.v1") ?? "{}").style === "steady"))) fail("Steady should be saved");
  await p.getByRole("switch", { name: "Caption only my voice" }).uncheck();
  await p.getByRole("switch", { name: "Caption background" }).check();
  if (await p.locator(".me-keys").isVisible()) fail("the keyboard line is only for phones with a keyboard");
  await sub(p, "captions").getByRole("button", { name: "Back: Me" }).click();
  await atList(p);
  if (!/Steady/.test(await p.locator('[data-open="captions"]').innerText())) fail("the Captions row should now say Steady");
  await p.locator('[data-open="speak"]').click();
  // The one language list: a search box, then the languages; typing narrows it.
  await p.getByRole("searchbox", { name: "Search languages" }).fill("turk");
  const found = await p.locator(".me-langs .lang-item").allInnerTexts();
  if (!found.some((x) => /Türkçe/.test(x)) || found.length > 3) fail("searching turk should find Turkish (and little else): " + found.join(" | "));
  await p.getByRole("searchbox", { name: "Search languages" }).fill("");
  await p.locator(".me-langs .lang-item", { hasText: "Español" }).first().click();
  if (!(await p.getByRole("radio", { name: /Español/ }).first().isChecked())) fail("a tap on the row should choose the language");
  await sub(p, "speak").locator(".me-saved-now.on").waitFor();
  await p.getByRole("switch", { name: /Detectar|automatic/i }).check();
  if ((await p.evaluate(() => localStorage.getItem("talk.autolang.v1"))) !== "1") fail("detecting the language should be saved");
  await p.locator(".me-langs .lang-item", { hasText: "English" }).first().click();
  await p.getByRole("switch", { name: "Detect my language automatically" }).uncheck();
  await p.getByText("For people who switch languages while they talk.").waitFor();
  await sub(p, "speak").getByRole("button", { name: "Back: Me" }).click();
  await atList(p);
  await p.locator('[data-open="words"]').click();
  await p.getByRole("textbox", { name: "Names and words I use" }).fill("Bondi");
  await p.getByRole("button", { name: "Add", exact: true }).click();
  // The list is folded into one row with a count; opened, the new word is there.
  await p.getByRole("button", { name: /Your names and words\s*4/ }).click();
  await p.getByRole("button", { name: "Remove Bondi" }).waitFor();
  await p.goBack();
  await atList(p);
  if (!/4 words/.test(await p.locator('[data-open="words"]').innerText())) fail("the words row should count the new word");
  await p.locator('[data-open="blocked"]').click();
  await p.getByRole("button", { name: "Unblock Jordan" }).click();
  await p.getByText("Nobody is blocked.").waitFor();
  await p.goBack();
  await atList(p);
  if (await p.locator('[data-open="blocked"]').count()) fail("with nobody blocked, the Blocked people row should go");

  step("A desktop with a keyboard sees the keyboard line on Captions");
  {
    const d = await phone({ mobile: false });
    await d.goto(BASE + "/profile?p=captions");
    await sub(d, "captions").waitFor();
    if (!(await d.locator(".me-keys").isVisible())) fail("with a keyboard, the keyboard line should show");
    await d.context().close();
  }

  step("People who turn animations off: the page does not slide");
  await p.emulateMedia({ reducedMotion: "reduce" });
  await p.locator('[data-open="captions"]').click();
  const anim = await sub(p, "captions").evaluate((el) => getComputedStyle(el).animationName);
  if (anim !== "none") fail("with animations off the page should not slide in, animation is " + anim);
  await p.emulateMedia({ reducedMotion: "no-preference" });
  await p.context().close();

  step("Notifications: the switch shows the setting and changes it");
  p = await phone({ store: { "talk.notify": "off" } });
  await p.goto(BASE + "/profile");
  await atList(p);
  const sw = p.getByRole("switch", { name: "Notifications" });
  if (await sw.isChecked()) fail("turned off before, the switch should be off");
  if (await p.locator(".me-sub").count()) fail("switched off, nothing to say under it");
  await sw.check();
  if ((await p.evaluate(() => localStorage.getItem("talk.notify"))) !== "on") fail("the switch should store the setting");
  await sw.uncheck();
  if ((await p.evaluate(() => localStorage.getItem("talk.notify"))) !== "off") fail("the switch should store the setting");
  if (!(await sw.evaluate((el) => (el.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent ?? "").join(" ").includes("Tell me when someone's waiting")))) fail("the switch should say what it does to a screen reader");
  await p.context().close();

  step("…and says what stands in its way, with the way forward");
  for (const [notif, text, turnOn] of [
    ["granted", null, false],
    ["default", "Not allowed yet", true],
    ["denied", "Blocked by browser", false],
    ["unsupported", "This browser can't show notifications.", false],
  ]) {
    p = await phone({ notif });
    await p.goto(BASE + "/profile");
    await atList(p);
    const line = (await p.locator(".me-sub").count()) ? (await p.locator(".me-sub > span").innerText()).trim() : null;
    if (line !== text) fail(`${notif}: under the switch should be ${JSON.stringify(text)}, is ${JSON.stringify(line)}`);
    if ((await p.getByRole("button", { name: "Turn on" }).count()) !== (turnOn ? 1 : 0)) fail(`${notif}: Turn on should ${turnOn ? "" : "not "}show`);
    if (turnOn) {
      await p.getByRole("button", { name: "Turn on" }).click();
      await p.waitForFunction(() => window.__asks === 1, null, { timeout: 5000 });
    }
    if (notif === "denied") {
      await fits(p, "the list with notifications blocked at 390x844", { below: [".me-legal"], noScroll: true });
      await p.setViewportSize({ width: 375, height: 667 });
      await fits(p, "the list with notifications blocked at 375x667");
      await p.screenshot({ path: OUT + "me-notify-blocked-375x667.png" });
      // Blocked: the switch shows off and can't be moved; "How to allow" gives this browser's steps.
      const sw = p.getByRole("switch", { name: "Notifications" });
      if ((await sw.isChecked()) || !(await sw.isDisabled())) fail("denied: the switch should show off and be disabled");
      await p.getByRole("button", { name: "How to allow" }).click();
      await p.locator(".me-steps").waitFor();
    }
    await p.context().close();
  }

  step("Right to left (Arabic): mirrored rows, the back button on the right, no menu arrow on its words, nothing off the side at 320");
  p = await phone({ locale: "ar-EG", lang: "ar", w: 320, h: 568 });
  await p.goto(BASE + "/profile");
  await atList(p);
  if ((await p.evaluate(() => document.documentElement.dir)) !== "rtl") fail("an Arabic phone should read right to left");
  await fits(p, "the Arabic list at 320x568");
  const mirrored = await p.evaluate(() => {
    const row = document.querySelector('[data-open="speak"]');
    const r = (sel) => row.querySelector(sel).getBoundingClientRect();
    return { tile: r(".me-tile").left, label: r(".me-lbl").left, value: r(".me-val").left, chev: r(".me-chev").left, flipped: getComputedStyle(row.querySelector(".me-chev")).transform !== "none" };
  });
  if (!(mirrored.tile > mirrored.label && mirrored.label > mirrored.value && mirrored.value > mirrored.chev && mirrored.flipped)) fail("right to left: icon, label, value and chevron should run from right to left, the chevron pointing left: " + JSON.stringify(mirrored));
  await p.screenshot({ path: OUT + "me-top-ar-320x568.png" });
  for (const [name] of ROWS) {
    await p.locator(`[data-open="${name}"]`).click();
    await sub(p, name).waitFor();
    await fits(p, `the Arabic ${name} page at 320x568`);
    const back = await sub(p, name).locator(".me-back").boundingBox();
    if (back.x + back.width / 2 < 160) fail(`right to left: ‹ Me should be on the right (${name})`);
    if (name === "about") {
      const arrows = await p.locator(".me-page select").evaluateAll((els) =>
        els.map((s) => {
          const cs = getComputedStyle(s);
          // The arrow is drawn 12 to 24px from the left; the words start from the right and must stop before it.
          return { left: parseFloat(cs.paddingLeft), pos: cs.backgroundPositionX };
        }),
      );
      if (!arrows.length || arrows.some((a) => a.left < 30 || !/^12px/.test(a.pos))) fail("right to left: a menu's arrow should be on the left with room kept for it: " + JSON.stringify(arrows));
      await p.screenshot({ path: OUT + "me-about-ar-320x568.png" });
    }
    if (name === "speak" && (await p.locator(".me-page select").count())) fail("I speak should be a list, not a menu");
    await p.goBack();
    await atList(p);
  }
  await p.context().close();

  step("Turkish and the smallest phone: the longer words fit, on the list and on every page");
  p = await phone({ locale: "tr-TR", lang: "tr", w: 320, h: 568 });
  await p.goto(BASE + "/profile");
  await atList(p);
  await fits(p, "the Turkish list at 320x568");
  for (const [name] of ROWS) {
    await p.goto(BASE + `/profile?p=${name}`);
    await sub(p, name).waitFor();
    await fits(p, `the Turkish ${name} page at 320x568`);
  }
  await p.context().close();

  console.log("\nME E2E PASSED");
} catch (e) {
  console.log("\nME E2E FAILED:", e.message);
  process.exitCode = 1;
} finally {
  await browser.close();
}
