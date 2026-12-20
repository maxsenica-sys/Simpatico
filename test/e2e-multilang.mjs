// "Detect my language automatically", end to end: Ayşe (Turkish phone, detection on) switches
// between Turkish and English mid-call; Max reads English. Two real Chromium instances against a
// server wired to test/mock-soniox.ts, which (with language identification on) alternates each
// sentence between the first two language hints and marks words of the second "en~word".
//   Ayşe's Turkish sentences reach Max translated ("◆ (English) …" / "✨ (English) …");
//   her English ones reach him as said ("en~so en~I …", no translation).
// Usage: BASE=http://localhost:3000 node test/e2e-multilang.mjs
import { createRequire } from "node:module";
import { existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = process.env.BASE ?? "http://localhost:3000";
const OUT = fileURLToPath(new URL("./out/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const wav = fileURLToPath(new URL("./speech.wav", import.meta.url));
if (!existsSync(wav)) throw new Error("run test/e2e.mjs once first (it writes test/speech.wav)");
const args = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`, "--autoplay-policy=no-user-gesture-required"];
const step = (s) => console.log(`• ${s}`);

const browserA = await chromium.launch({ args });
const browserB = await chromium.launch({ args });
const max = await (await browserA.newContext({ locale: "en-AU", viewport: { width: 390, height: 844 }, permissions: ["camera", "microphone"] })).newPage();
const ayse = await (await browserB.newContext({ locale: "tr-TR", viewport: { width: 390, height: 844 }, permissions: ["camera", "microphone"] })).newPage();
for (const [n, p] of [["Max", max], ["Ayşe", ayse]]) p.on("pageerror", (e) => console.log(`[${n} pageerror]`, e.message));
const caps = (p) => p.$$eval(".cap", (els) => els.map((e) => e.textContent.trim()));

try {
  step("Ayşe turns on \"Detect my language automatically\" on the Me page");
  await ayse.goto(BASE + "/profile");
  await ayse.locator('[data-open="speak"]').click();
  const sw = ayse.getByRole("switch", { name: "Dilimi otomatik algıla" });
  if (await sw.isChecked()) throw new Error("detection should be off by default");
  await sw.check();
  await ayse.getByText("İstediğin dilde konuş.", { exact: false }).waitFor();
  if ((await ayse.evaluate(() => localStorage.getItem("talk.autolang.v1"))) !== "1") throw new Error("setting not saved");

  step("Max starts a call; Ayşe joins");
  await max.goto(BASE);
  await max.getByRole("button", { name: "Start a call" }).click();
  await max.waitForURL(/\/r\/[a-z0-9]{6}$/);
  const url = max.url();
  await max.locator(".field input").fill("Max");
  await max.locator(".join-more").click();
  await max.locator(".gender-select").selectOption("m");
  await max.getByRole("button", { name: "Join with video" }).click();
  await max.getByText("Waiting for them to join").waitFor();
  await ayse.goto(url);
  await ayse.locator(".field input").fill("Ayşe");
  await ayse.locator(".join-more").click();
  await ayse.locator(".gender-select").selectOption("f");
  await ayse.getByRole("button", { name: "Görüntülü katıl" }).click();

  step("Max reads Ayşe's Turkish translated, and her English as she said it");
  await max.waitForFunction(() => [...document.querySelectorAll(".cap")].some((e) => /\((English)\)/.test(e.textContent) && !e.textContent.includes("en~")), null, { timeout: 30000 });
  await max.waitForFunction(() => [...document.querySelectorAll(".cap")].some((e) => /en~\S+ en~\S+/.test(e.textContent)), null, { timeout: 30000 });
  const lines = await caps(max);
  const english = lines.filter((t) => t.includes("en~"));
  if (english.some((t) => /[◆✨~] \(/.test(t))) throw new Error(`English words were sent for translation: ${JSON.stringify(english)}`);
  await max.screenshot({ path: OUT + "multilang-reader.png" });

  step("Ayşe still reads Max in Turkish (his phone is unchanged: strict English)");
  await ayse.waitForFunction(() => [...document.querySelectorAll(".cap")].some((e) => e.textContent.includes("(Turkish)")), null, { timeout: 20000 });

  step("Ayşe's phone learned that she speaks English");
  await ayse.waitForFunction(() => JSON.parse(localStorage.getItem("talk.knownlangs.v1") ?? "[]").includes("en"), null, { timeout: 20000 });
  console.log("✓ e2e multilang passed");
} catch (e) {
  await max.screenshot({ path: OUT + "multilang-fail-max.png" }).catch(() => {});
  await ayse.screenshot({ path: OUT + "multilang-fail-ayse.png" }).catch(() => {});
  console.error("✗", e.message);
  process.exitCode = 1;
} finally {
  await browserA.close();
  await browserB.close();
}
