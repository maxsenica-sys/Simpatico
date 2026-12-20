// The "didn't catch that" note: speech arrives but nothing is recognised, and both halves say so.
// Usage: BASE=http://localhost:3000 node test/e2e-inperson-missed.mjs (server wired to a mock run
// with MOCK_SONIOX_DEAF=1).
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");
const BASE = process.env.BASE ?? "http://localhost:3000";
const wav = fileURLToPath(new URL("./speech.wav", import.meta.url));
const out = (f) => fileURLToPath(new URL(`./out/${f}`, import.meta.url));
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`, "--autoplay-policy=no-user-gesture-required"] });
try {
  for (const size of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
    const page = await (await browser.newContext({ viewport: size, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "en-AU", permissions: ["microphone"] })).newPage();
    await page.goto(BASE);
    await page.evaluate(() => { localStorage.setItem("talk.name", "Max"); localStorage.setItem("talk.gender", "m"); });
    await page.goto(BASE + "/talk");
    await page.getByRole("button", { name: /Or pick their language/ }).click();
    await page.getByRole("dialog", { name: "Their language" }).getByRole("radio", { name: /Spanish/ }).first().click();
    await page.getByRole("button", { name: "Start" }).click();
    await page.locator(".ip-live").waitFor();
    await page.locator(".ip-half.me .ip-note").waitFor({ timeout: 30000 });
    const notes = await page.evaluate(() => [...document.querySelectorAll(".ip-note")].map((e) => e.textContent));
    console.log(`  ${size.width}x${size.height} notes:`, notes);
    if (notes.length !== 2 || !/Didn't catch that/.test(notes.join(" ")) || !/No lo entendimos/.test(notes.join(" "))) throw new Error("both halves should show the note, each in its own language");
    await page.screenshot({ path: out(`inperson-missed-${size.width}.png`) });
    await page.waitForFunction(() => !document.querySelector(".ip-note"), null, { timeout: 8000 });
    await page.close();
  }
  console.log("\nMISSED NOTE E2E PASSED");
} catch (e) {
  console.log("\nMISSED NOTE E2E FAILED:", e.message);
  process.exitCode = 1;
} finally {
  await browser.close();
}
