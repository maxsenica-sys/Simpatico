// The end of a call fits one screen: every action visible without scrolling at every size, upright
// and on its side, with a dozen suggested names folded into one row ("Add all", chips on and off).
// Done is the main button; Call again and View conversation (the saved conversation, from the
// recovery copy when it isn't kept) sit above it. No keep checkbox, no "New call", no source question.
// Usage: BASE=... node test/e2e-end.mjs (mock run with MOCK_SONIOX_WORDS, a sentence of names).
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");
const BASE = process.env.BASE ?? "http://localhost:3000";
const wav = fileURLToPath(new URL("./speech.wav", import.meta.url));
if (!existsSync(wav)) throw new Error("run test/e2e.mjs once first (it writes test/speech.wav)");
const out = (f) => fileURLToPath(new URL(`./out/${f}`, import.meta.url));
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`, "--autoplay-policy=no-user-gesture-required"] });
const ctx = () => browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "en-AU", permissions: ["microphone", "camera"] });
const step = (s) => console.log("• " + s);
try {
  const a = await (await ctx()).newPage();
  const b = await (await ctx()).newPage();
  for (const [p, n, g] of [[a, "Max", "m"], [b, "Ayşe", "f"]]) {
    await p.goto(BASE);
    await p.evaluate(([n, g]) => { localStorage.setItem("talk.name", n); localStorage.setItem("talk.gender", g); }, [n, g]);
  }
  await a.goto(BASE);
  await a.getByRole("button", { name: "Start a call" }).click();
  await a.waitForURL(/\/r\//);
  const url = a.url();
  await a.getByRole("button", { name: /Join with video|Join audio only/ }).first().click();
  await a.getByText("Waiting for them to join").waitFor({ timeout: 10000 });
  await b.goto(url);
  await b.getByRole("button", { name: /Join with video|Join audio only/ }).first().click();
  await b.locator(".call").waitFor({ timeout: 15000 });
  step("A call with names in it, long enough for a dozen to come up");
  await a.waitForTimeout(40000);
  await a.locator(".call").dispatchEvent("mousemove");
  await a.getByRole("button", { name: "End call" }).click();
  await a.getByText("Call ended").waitFor();

  const check = async (label, W, H) => {
    await a.setViewportSize({ width: W, height: H });
    await a.waitForTimeout(350);
    const r = await a.evaluate(() => {
      const box = (el) => { const r = el.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; };
      const btns = [...document.querySelectorAll(".end-actions .tile, .end-screen input[type=checkbox], .end-row-head")].map((e) => ({ name: (e.textContent || e.getAttribute("type") || "").trim().slice(0, 30), ...box(e) }));
      return { scrollH: document.documentElement.scrollHeight, bodyH: document.body.scrollHeight, h: innerHeight, w: innerWidth, sx: document.documentElement.scrollWidth, btns, names: btns.map((b) => b.name) };
    });
    if (r.scrollH > r.h + 1 || r.bodyH > r.h + 1 || r.sx > r.w + 1) throw new Error(`${label}: the page should not scroll (${r.scrollH} tall on a ${r.h} screen)`);
    for (const need of ["Call again", "View conversation", "Done", "Names from this call"]) if (!r.names.some((n) => n.includes(need))) throw new Error(`${label}: "${need}" is missing: ${r.names}`);
    for (const gone of ["New call", "Back to home", "checkbox", "Where did you find"]) if (r.names.some((n) => n.includes(gone))) throw new Error(`${label}: "${gone}" should be gone: ${r.names}`);
    for (const x of r.btns) if (x.t < -1 || x.l < -1 || x.b > r.h + 1 || x.r > r.w + 1) throw new Error(`${label}: "${x.name}" is not fully on screen: ${JSON.stringify(x)}`);
    console.log(`  ${label} (${W}x${H}): everything on screen, nothing to scroll`);
  };
  const SIZES = [["iPhone", 390, 844], ["small iPhone", 375, 667], ["iPhone SE (1st)", 320, 568], ["large iPhone", 430, 932], ["on its side", 844, 390], ["small on its side", 667, 375], ["tablet", 820, 1180]];

  step("Everything on one screen at every size, with the extras folded");
  for (const [l, w, h] of SIZES) await check(l, w, h);
  await a.setViewportSize({ width: 390, height: 844 });
  await a.screenshot({ path: out("end-1-folded.png") });

  step("Names from this call: one row with a count; open it, Add all, turn one off and on, Remove all");
  const row = a.locator(".end-row", { hasText: "Names from this call" });
  const n = Number(await row.locator(".end-row-n").textContent());
  if (!(n >= 8)) throw new Error("expected many suggested names, got " + n);
  await row.locator(".end-row-head").click();
  const chips = row.locator(".chip");
  if ((await chips.count()) !== n) throw new Error("one chip per name");
  const words = () => a.evaluate(() => JSON.parse(localStorage.getItem("talk.profile.v1") || "{}").words?.length ?? 0);
  await row.getByRole("button", { name: "Add all" }).click();
  if ((await row.locator(".chip.on").count()) !== n || (await words()) !== n) throw new Error("Add all should save every name: " + (await words()));
  await chips.first().click();
  if ((await row.locator(".chip.on").count()) !== n - 1 || (await words()) !== n - 1) throw new Error("a chip turns off again");
  await chips.first().click();
  await a.screenshot({ path: out("end-2-names-open.png") });
  step("Still one screen with the names open, at every size");
  for (const [l, w, h] of SIZES) await check(l + ", names open", w, h);
  await a.setViewportSize({ width: 844, height: 390 });
  await a.waitForTimeout(300);
  await a.screenshot({ path: out("end-3-side-open.png") });
  await a.setViewportSize({ width: 390, height: 844 });
  await row.getByRole("button", { name: "Remove all" }).click();
  if ((await words()) !== 0) throw new Error("Remove all should take them back");
  await row.locator(".end-row-head").click();
  if (await chips.count()) throw new Error("the row folds again");

  step("Only one extra open at a time");
  const heads = a.locator(".end-row-head");
  if ((await heads.count()) > 1) {
    await heads.nth(0).click();
    await heads.nth(1).click();
    if ((await a.locator(".end-row.open").count()) !== 1) throw new Error("opening one should fold the other");
    for (const [l, w, h] of SIZES) await check(l + ", another extra open", w, h);
  }
  step("Done is the main button, and the icons are drawings (no text characters)");
  await a.setViewportSize({ width: 390, height: 844 });
  if (!(await a.locator(".end-actions .tile.primary", { hasText: "Done" }).count())) throw new Error("Done should be the main button");
  const iconText = await a.$$eval(".end-screen .tile-icon, .end-row-head", (els) => els.map((e) => [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join("")).filter((x) => /[^\p{L}\p{N}\s]/u.test(x)));
  if (iconText.length) throw new Error("text characters used as icons: " + iconText.join(" "));
  if (await a.getByText("Where did you find Simpatico?").count()) throw new Error("the source question belongs on Home now");

  step("View conversation opens this call's conversation (kept or not), Close comes back");
  await a.getByRole("button", { name: "View conversation" }).click();
  const sheet = a.getByRole("dialog");
  await sheet.waitFor({ timeout: 8000 });
  const lines = await sheet.locator(".talk-turn").count();
  if (!lines) throw new Error("the conversation should show this call's lines");
  console.log(`  conversation open: ${lines} lines`);
  await a.screenshot({ path: out("end-4-conversation.png") });
  await sheet.getByRole("button", { name: "Close" }).first().click();
  await sheet.waitFor({ state: "detached", timeout: 3000 });

  step("Done goes home");
  await a.getByRole("link", { name: "Done" }).click();
  await a.waitForURL((u) => new URL(u).pathname === "/", { timeout: 8000 });
  console.log("\nEND SCREEN E2E PASSED");
} catch (e) {
  console.log("\nEND SCREEN E2E FAILED:", e.message);
  process.exitCode = 1;
} finally {
  await browser.close();
}
