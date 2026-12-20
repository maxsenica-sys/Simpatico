// Free minutes in the app: with none left, starting In person or a call says so; a code lifts it;
// a guest joins a call free. Usage: BASE=... node test/e2e-free.mjs (server run with TRIAL_DAYS=0
// FREE_MINUTES=0 UNLOCK_CODE=test-unlock-code).
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");
const BASE = process.env.BASE ?? "http://localhost:3000";
const out = (f) => fileURLToPath(new URL(`./out/${f}`, import.meta.url));
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
const ctx = () => browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "en-AU", permissions: ["microphone", "camera"] });
const step = (s) => console.log("• " + s);
/**
 * The Me page's top bar: the title in the very middle of the screen, the chip at the end side of
 * it, wholly on the screen, none of its words cut off, tall enough for a finger.
 */
const headFits = async (page, label) => {
  const bad = await page.evaluate(() => {
    const out = [];
    const W = window.innerWidth;
    const rtl = document.documentElement.dir === "rtl";
    const h1 = document.querySelector(".me-head h1").getBoundingClientRect();
    const chip = document.querySelector(".me-head .free-chip");
    const c = chip.getBoundingClientRect();
    if (Math.abs((h1.left + h1.right) / 2 - W / 2) > 1) out.push(`the title is off centre by ${Math.round((h1.left + h1.right) / 2 - W / 2)}px`);
    if (c.left < 0 || c.right > W) out.push(`the chip reaches past the side of the screen (${Math.round(c.left)}..${Math.round(c.right)} of ${W})`);
    if (rtl ? c.right > h1.left : c.left < h1.right) out.push("the chip runs into the title");
    if (rtl ? c.left > W / 4 : c.right < (W * 3) / 4) out.push("the chip should sit at the end of the bar");
    if (c.height < 44 || c.width < 44) out.push(`the chip is too small to tap (${Math.round(c.width)}x${Math.round(c.height)})`);
    for (const el of [chip, ...chip.querySelectorAll("*")]) if (el.scrollWidth > el.clientWidth + 1 && el.clientWidth) out.push(`the chip cuts its words off: "${el.textContent}"`);
    const pill = chip.querySelector(".free-chip-in").getBoundingClientRect();
    if (pill.height > 46) out.push(`the chip is more than two short lines tall (${Math.round(pill.height)}px)`);
    if (document.documentElement.scrollWidth > W + 1) out.push("the page scrolls sideways");
    return out;
  });
  if (bad.length) throw new Error(`the Me page's top bar at ${label}:\n  - ${bad.join("\n  - ")}`);
};
/** The details sheet: on the screen, nothing wider than it, every button and field a finger tall. */
const sheetFits = async (page, label) => {
  const bad = await page.evaluate(() => {
    const out = [];
    const W = window.innerWidth, H = window.innerHeight;
    const sheet = document.querySelector(".free-sheet");
    const s = sheet.getBoundingClientRect();
    if (s.left < -1 || s.right > W + 1 || s.top < -1 || s.bottom > H + 1) out.push(`the sheet is not wholly on the screen (${Math.round(s.left)},${Math.round(s.top)} .. ${Math.round(s.right)},${Math.round(s.bottom)} of ${W}x${H})`);
    if (sheet.scrollWidth > sheet.clientWidth + 1) out.push("the sheet scrolls sideways");
    for (const el of sheet.querySelectorAll("button, label.btn, summary, input[type='text'], input:not([type])")) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const name = (el.getAttribute("aria-label") ?? el.getAttribute("placeholder") ?? el.textContent).trim().slice(0, 30);
      if (r.height < 43.5 || r.width < 43.5) out.push(`"${name}" is too small to tap (${Math.round(r.width)}x${Math.round(r.height)})`);
      if (r.left < s.left - 1 || r.right > s.right + 1) out.push(`"${name}" reaches past the side of the sheet`);
      if (el.matches("button") && el.scrollWidth > el.clientWidth + 1) out.push(`"${name}" cuts its words off`);
    }
    return out;
  });
  if (bad.length) throw new Error(`the free-minutes sheet at ${label}:\n  - ${bad.join("\n  - ")}`);
};
try {
  const host = await (await ctx()).newPage();
  await host.goto(BASE);
  await host.evaluate(() => { localStorage.setItem("talk.name", "Max"); localStorage.setItem("talk.gender", "m"); });
  await host.reload();
  step("Home says the free minutes are used up");
  await host.getByText(/Free minutes used up/).waitFor({ timeout: 8000 });
  await host.screenshot({ path: out("free-1-home.png") });

  step("In person: Start says so, and nothing starts");
  await host.goto(BASE + "/talk");
  await host.getByText(/Free minutes used up/).waitFor({ timeout: 8000 });
  await host.getByRole("button", { name: "Start" }).click();
  await host.getByText("Your free minutes are used up").waitFor({ timeout: 10000 });
  if (await host.locator(".ip-live").count()) throw new Error("In person should not start without minutes");

  step("A call: the one starting it is told, plainly");
  await host.goto(BASE);
  await host.getByRole("button", { name: "Start a call" }).click();
  await host.waitForURL(/\/r\//);
  await host.getByRole("button", { name: /Join with video|Join audio only/ }).first().click();
  await host.getByText("Your free minutes are used up").waitFor({ timeout: 10000 });
  await host.screenshot({ path: out("free-2-call-limit.png") });

  step("Me page: the title in the middle of the top bar, the free minutes a small chip beside it (no card in the page)");
  await host.goto(BASE + "/profile");
  const chip = host.locator(".me-head .free-chip");
  await chip.waitFor({ timeout: 8000 });
  if ((await chip.innerText()).replace(/\s+/g, " ").trim() !== "Free 0 min") throw new Error("with none left the chip should say Free 0 min, says: " + (await chip.innerText()));
  await headFits(host, "390x844");
  if (await host.locator(".free-card, .free-line").count()) throw new Error("the free minutes should no longer take up room in the page itself");
  await host.screenshot({ path: out("free-me-chip.png") });

  step("The chip opens the details in a sheet: a wrong code doesn't work, the owner's code makes this phone unlimited");
  await chip.click();
  const sheet = host.getByRole("dialog", { name: "Free minutes" });
  await sheet.waitFor();
  await sheet.getByText(/Free minutes used up/).waitFor();
  if (!(await host.evaluate(() => !!document.activeElement?.closest(".free-sheet")))) throw new Error("focus should go into the sheet");
  await host.waitForTimeout(350);
  await sheetFits(host, "390x844");
  await host.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached" });
  if (!(await chip.evaluate((el) => el === document.activeElement))) throw new Error("closing the sheet should hand focus back to the chip");
  await chip.click();
  await sheet.getByRole("button", { name: "Have a code?" }).click();
  await sheet.getByPlaceholder("Code").fill("nope");
  await sheet.getByRole("button", { name: "Use" }).click();
  await sheet.getByText("That code didn't work").waitFor();
  await sheetFits(host, "390x844, a wrong code");
  await host.screenshot({ path: out("free-me-sheet.png") });
  await sheet.getByPlaceholder("Code").fill("test-unlock-code");
  await sheet.getByRole("button", { name: "Use" }).click();
  await sheet.getByText("Unlimited on this phone").waitFor({ timeout: 5000 });
  if ((await chip.innerText()).trim() !== "Unlimited") throw new Error("once unlimited the chip should say so: " + (await chip.innerText()));

  step("The owner's phone: codes to give away and the iPhone notifications key are in the sheet too");
  await sheet.getByText("iPhone notifications key").waitFor();
  await sheet.getByText("iPhone notifications key").click();
  await sheet.getByPlaceholder("Key ID").waitFor();
  await sheet.getByText("Choose the .p8 file").waitFor();
  await sheetFits(host, "390x844, the owner's phone");
  // The smallest phone and a phone on its side: the sheet scrolls inside itself, nothing off the side.
  for (const [w, h] of [[320, 568], [844, 390]]) {
    await host.setViewportSize({ width: w, height: h });
    await host.waitForTimeout(300);
    await sheetFits(host, `${w}x${h}, the owner's phone`);
    await headFits(host, `${w}x${h}`);
    await host.screenshot({ path: out(`free-me-sheet-owner-${w}x${h}.png`) });
  }
  await host.setViewportSize({ width: 390, height: 844 });

  step("The owner's phone makes a code (a month of Max, one person) and another phone opens the link");
  await host.getByText("Give someone free minutes").waitFor();
  if ((await host.getByRole("radio", { name: "Max (30 hours a month)" }).getAttribute("aria-checked")) !== "true") throw new Error("Max is the default kind of code");
  for (const k of ["Unlimited", "60 extra minutes"]) await host.getByRole("radio", { name: k, exact: true }).waitFor();
  await host.getByRole("radio", { name: "A month of Max" }).click();
  await host.getByRole("button", { name: "Make a code" }).click();
  const code = (await host.locator(".give-made code").textContent()).trim();
  console.log("  made", code);
  const friend = await (await ctx()).newPage();
  await friend.goto(BASE + "/?code=" + code);
  await friend.getByText("Code added: a month of Max.").waitFor({ timeout: 8000 });
  if (/code=/.test(friend.url())) throw new Error("the code should be taken out of the address");
  await friend.goto(BASE + "/profile");
  await friend.locator(".me-head .free-chip").getByText("Max", { exact: true }).waitFor({ timeout: 8000 });
  await friend.locator(".me-head .free-chip").click();
  await friend.getByRole("dialog", { name: "Free minutes" }).getByText(/Max from a code, until/).waitFor({ timeout: 8000 });
  await friend.getByRole("dialog", { name: "Free minutes" }).getByText(/30 hours/).waitFor({ timeout: 8000 });
  if (await friend.getByText("Give someone free minutes").count()) throw new Error("only the owner's phone gives codes away");
  if (await friend.getByText("iPhone notifications key").count()) throw new Error("only the owner's phone sees the notifications key");
  const late = await (await ctx()).newPage();
  await late.goto(BASE + "/?code=" + code);
  await late.getByText(/That code didn't work/).waitFor({ timeout: 8000 });
  await host.reload();
  await host.locator(".me-head .free-chip").click();
  await host.getByText(/used 1 of 1/).waitFor({ timeout: 8000 });
  await host.screenshot({ path: out("free-3-give.png") });
  await host.getByRole("dialog", { name: "Free minutes" }).getByRole("button", { name: "Close" }).click();

  step("Long words, the smallest phone, right to left: the title stays in the middle and the chip is never cut off");
  for (const [locale, title] of [["tr-TR", "Ben"], ["ru-RU", "Я"], ["ar-EG", "أنا"], ["hi-IN", "मैं"]]) {
    for (const [w, h] of [[320, 568], [390, 844]]) {
      const c = await browser.newContext({ viewport: { width: w, height: h }, isMobile: true, hasTouch: true, locale });
      const pg = await c.newPage();
      await pg.goto(BASE + "/profile");
      await pg.locator(".me-head .free-chip").waitFor({ timeout: 8000 });
      if ((await pg.locator(".me-head h1").innerText()).trim() !== title) throw new Error(`${locale}: the title should be ${title}`);
      await headFits(pg, `${locale} ${w}x${h}`);
      await pg.screenshot({ path: out(`free-me-chip-${locale.slice(0, 2)}-${w}.png`) });
      await c.close();
    }
  }

  step("Unlocked: a call starts, and a guest with no minutes of their own joins free");
  await host.goto(BASE);
  await host.getByRole("button", { name: "Start a call" }).click();
  await host.waitForURL(/\/r\//);
  const url = host.url();
  await host.getByRole("button", { name: /Join with video|Join audio only/ }).first().click();
  await host.getByText("Waiting for them to join").waitFor({ timeout: 10000 });
  const guest = await (await ctx()).newPage();
  await guest.goto(BASE);
  await guest.evaluate(() => { localStorage.setItem("talk.name", "Ayşe"); localStorage.setItem("talk.gender", "f"); });
  await guest.goto(url);
  await guest.getByRole("button", { name: /Join with video|Join audio only/ }).first().click();
  await guest.locator(".call").waitFor({ timeout: 15000 });
  if (await guest.getByText("Your free minutes are used up").count()) throw new Error("a guest should never meet the limit");

  step("Unlocked In person starts");
  await host.goto(BASE + "/talk");
  await host.getByRole("button", { name: "Start" }).click();
  await host.locator(".ip-live").waitFor({ timeout: 10000 });
  console.log("\nFREE MINUTES E2E PASSED");
} catch (e) {
  console.log("\nFREE MINUTES E2E FAILED:", e.message);
  process.exitCode = 1;
} finally {
  await browser.close();
}
