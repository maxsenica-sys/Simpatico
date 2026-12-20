// End-to-end: "Are you free?". Max and Ezgi have one ordinary call (so they share a room of their
// own); then Max asks Ezgi "Are you free?" three times from her details sheet. Her app shows a
// small card; she answers "Not now", then "In 10 minutes", then "Yes, call me", and Max's app
// shows each answer. The yes has a Call button that starts the call.
//
// The server allows one question per room every two minutes. To ask three times in a row, start
// the test server with the test-only ASK_TEST_GAP_MS=0 (never set in production; server/ask.ts).
// Usage: BASE=http://localhost:3000 SHOTS=<dir> node test/e2e-ask.mjs (server wired to test/mock-soniox.ts)
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = process.env.BASE ?? "http://localhost:3000";
const SHOTS = process.env.SHOTS ?? "";
const step = (s) => console.log("•", s);
const args = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required"];
const bA = await chromium.launch({ args });
const bB = await chromium.launch({ args });
const opts = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, permissions: ["camera", "microphone"], deviceScaleFactor: SHOTS ? 2 : 1 };
const maxCtx = await bA.newContext({ ...opts, locale: "en-AU" });
const ezgiCtx = await bB.newContext({ ...opts, locale: "en-AU" });
const max = await maxCtx.newPage();
const ezgi = await ezgiCtx.newPage();
for (const p of [max, ezgi]) p.on("pageerror", (e) => console.log("  page error:", e.message));
const setup = ([name, g]) => {
  localStorage.setItem("talk.name", name);
  localStorage.setItem("talk.gender", g);
  localStorage.setItem("talk.mediaOk", "1");
};
const connected = (p) => p.waitForFunction(() => { const v = document.querySelector("video.remote"); return v && v.videoWidth > 0; }, null, { timeout: 20000 });
const shot = async (p, name) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await p.screenshot({ path: `${SHOTS}/${name}.png` });
};
/** Nothing on the page is wider than the screen, and nothing in the card is cut off. */
const fits = async (p, what) => {
  const bad = await p.evaluate(() => {
    const out = [];
    if (document.documentElement.scrollWidth > innerWidth + 1) out.push(`page ${document.documentElement.scrollWidth} > ${innerWidth}`);
    for (const el of document.querySelectorAll(".askcard, .askcard *, .bsheet .pc-ask, .pc-ask-sent, .pc-ask-answer")) {
      const r = el.getBoundingClientRect();
      if (r.width && (r.left < -1 || r.right > innerWidth + 1)) out.push(`${el.className || el.tagName} ${Math.round(r.left)}..${Math.round(r.right)}`);
      if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflow !== "visible") out.push(`${el.className || el.tagName} clipped`);
    }
    for (const b of document.querySelectorAll(".askcard button, .bsheet .pc-ask, .pc-ask-on")) {
      const r = b.getBoundingClientRect();
      if (r.height < 44 || r.width < 44) out.push(`${b.textContent.trim() || b.getAttribute("aria-label")} ${Math.round(r.width)}x${Math.round(r.height)} (under 44 px)`);
    }
    return out;
  });
  if (bad.length) throw new Error(`${what}: ${bad.join("; ")}`);
};

try {
  step("An ordinary call first, so the two phones share a room of their own");
  await max.goto(BASE);
  await max.evaluate(setup, ["Max", "m"]);
  await ezgi.goto(BASE);
  await ezgi.evaluate(setup, ["Ezgi", "f"]);
  await max.reload();
  await max.getByRole("button", { name: /start a call/i }).click();
  await max.waitForURL(/\/r\/[a-z0-9]{6}$/);
  const firstRoom = max.url();
  await max.getByRole("button", { name: /join with video/i }).click();
  await max.getByText("Invite someone to this call").waitFor({ timeout: 10000 });
  await ezgi.goto(firstRoom);
  await ezgi.getByRole("button", { name: /join with video/i }).click();
  await connected(max);
  await max.waitForTimeout(2500);
  const pair = await max.evaluate(() => JSON.parse(localStorage.getItem("talk.recent.v1"))[0].pair);
  if (!pair) throw new Error("no shared room");
  await max.getByRole("button", { name: "End call" }).click();
  await ezgi.waitForTimeout(1000);
  await ezgi.goto(BASE);
  await max.goto(BASE);

  const card = () => ezgi.getByRole("dialog", { name: "Max: Are you free?" });
  const row = () => max.locator(".rp", { hasText: "Ezgi" });
  const ask = async (first) => {
    // Ezgi's details: tap her in Recent (the video button beside her calls).
    await row().locator(".rp-open").click();
    const sheet = max.getByRole("dialog", { name: "Ezgi" });
    await sheet.waitFor({ timeout: 5000 });
    const btn = sheet.getByRole("button", { name: "Are you free?" });
    await btn.waitFor({ timeout: 5000 });
    if (first) {
      await max.waitForTimeout(400);
      await fits(max, "ask button");
      await shot(max, "ask-button");
    }
    await btn.click();
    const sent = sheet.getByText("Asked Ezgi. Their answer will show here.");
    const soon = sheet.getByText("You just asked. Try again in a few minutes.");
    await sent.or(soon).waitFor({ timeout: 8000 });
    if (await soon.count()) throw new Error("the server said too soon: start it with ASK_TEST_GAP_MS=0 for this test");
    // Max's notifications are off in this browser: one line says so, with the way to turn them on
    // (or, where the browser has refused them, where to turn them back on).
    if (first) {
      const off = sheet.getByText("Turn on notifications to get the answer while Simpatico is closed.");
      const blocked = sheet.getByText("Notifications are turned off for Simpatico in your phone's settings.");
      await off.or(blocked).waitFor({ timeout: 3000 });
      if (await off.count()) await sheet.getByRole("button", { name: "Turn on" }).waitFor();
      await fits(max, "asked state");
      await shot(max, "ask-asked");
    }
    await sheet.getByRole("button", { name: "Close" }).click();
    await row().getByText("Asked").waitFor({ timeout: 5000 });
    await card().waitFor({ timeout: 20000 });
  };
  const answerSeen = (text) => max.getByRole("status", { name: text });

  step("Max asks; Ezgi's app shows a small card (not over the whole screen); she says Not now");
  await ask(true);
  await ezgi.waitForTimeout(500);
  await fits(ezgi, "ask card");
  await shot(ezgi, "ask-card");
  const box = await card().boundingBox();
  if (!box || box.height > 844 * 0.4) throw new Error(`the card is not small: ${JSON.stringify(box)}`);
  if (await ezgi.getByRole("alertdialog").count()) throw new Error("an asked question rang like a call");

  // The same card in Arabic (right to left) and on a small phone: other pages of Ezgi's app.
  const lang = await ezgi.evaluate(() => localStorage.getItem("talk.lang.v1"));
  const l = JSON.parse(lang);
  await ezgi.evaluate((v) => localStorage.setItem("talk.lang.v1", v), JSON.stringify({ ...l, ui: "ar" }));
  const ar = await ezgiCtx.newPage();
  await ar.addInitScript(() => sessionStorage.setItem("talk.splash", "1"));
  await ar.goto(BASE);
  const arCard = ar.locator(".askcard");
  await arCard.waitFor({ timeout: 20000 });
  if ((await ar.evaluate(() => document.documentElement.dir)) !== "rtl") throw new Error("Arabic is not right to left");
  await arCard.getByRole("button", { name: "نعم، اتصل بي" }).waitFor();
  await ar.waitForTimeout(500);
  await fits(ar, "Arabic card");
  await shot(ar, "ask-card-ar");
  await ar.close();
  await ezgi.evaluate((v) => localStorage.setItem("talk.lang.v1", v), lang);
  const small = await ezgiCtx.newPage();
  await small.addInitScript(() => sessionStorage.setItem("talk.splash", "1"));
  await small.setViewportSize({ width: 320, height: 568 });
  await small.goto(BASE);
  await small.locator(".askcard").waitFor({ timeout: 20000 });
  await small.waitForTimeout(500);
  await fits(small, "320 px card");
  await shot(small, "ask-320");
  await small.setViewportSize({ width: 844, height: 390 });
  await small.waitForTimeout(400);
  await fits(small, "landscape card");
  await shot(small, "ask-landscape");
  await small.close();

  await card().getByRole("button", { name: "Not now" }).click();
  await card().getByText("Sent").waitFor({ timeout: 3000 });
  await card().waitFor({ state: "detached", timeout: 5000 });
  await answerSeen("Ezgi: Not now").waitFor({ timeout: 15000 });
  await row().getByText("Not now").waitFor({ timeout: 5000 });
  await max.getByRole("status", { name: "Ezgi: Not now" }).getByRole("button", { name: "Close" }).click();
  await ezgi.waitForTimeout(9000); // another check: the answered question must not come back
  if (await card().count()) throw new Error("the answered question came back");

  step("Max asks again; she answers In 10 minutes");
  await ask(false);
  await card().getByRole("button", { name: "In 10 minutes" }).click();
  await answerSeen("Ezgi: In 10 minutes").waitFor({ timeout: 15000 });
  await max.getByRole("status", { name: "Ezgi: In 10 minutes" }).getByRole("button", { name: "Close" }).click();

  step("Third time she answers Yes, call me: Max gets a Call button, and the call starts");
  await ask(false);
  await card().getByRole("button", { name: "Yes, call me" }).click();
  const yes = answerSeen("Ezgi: Yes, call me");
  await yes.waitFor({ timeout: 15000 });
  await max.waitForTimeout(500);
  await fits(max, "answer card");
  await shot(max, "ask-answer");
  await row().getByText("Yes, call me").waitFor({ timeout: 5000 });
  await yes.getByRole("button", { name: "Call Ezgi" }).click();
  await max.waitForURL(new RegExp(`/r/${pair}$`));
  await max.getByRole("button", { name: /join with video/i }).click();
  await ezgi.getByRole("alertdialog", { name: "Max is calling" }).waitFor({ timeout: 20000 });
  await ezgi.getByRole("button", { name: "Accept" }).click();
  await ezgi.waitForURL(new RegExp(`/r/${pair}$`));
  await ezgi.getByRole("button", { name: /join with video/i }).click();
  await connected(max);
  await connected(ezgi);

  step("Once they are in the call, the question is done");
  const left = await max.evaluate(async (code) => {
    const seat = localStorage.getItem(`talk.peer.${code}`);
    const r = await fetch(`/api/waiting?codes=${code}:${seat}`);
    return (await r.json()).answers;
  }, pair);
  if (left && left[pair]) throw new Error("the question is still there during the call");

  console.log("\nASK E2E PASSED");
} catch (err) {
  console.log("\nASK E2E FAILED:", err.message);
  mkdirSync("test/out", { recursive: true });
  await max.screenshot({ path: "test/out/ask-fail-max.png" }).catch(() => {});
  await ezgi.screenshot({ path: "test/out/ask-fail-ezgi.png" }).catch(() => {});
  process.exitCode = 1;
} finally {
  await bA.close();
  await bB.close();
}
