// The call screen's quieter parts, on real calls:
//  - More closes on a touch outside it, on Escape, and when the call changes under it;
//  - More, Captions: named sizes, Live or Sakin, the background as a switch; the captions pill
//    opens the same sheet and says what it is;
//  - your own words box says what it is on one line;
//  - audio only: a crossed camera named Camera, and the line telling you to tap it;
//  - a group: how many are in the call is part of the people strip, which tucks away after a few
//    seconds and comes back with a tap; a tap on a person puts them on the main screen, a long
//    press opens report or block (never a plain tap).
// Against a running server wired to test/mock-soniox.ts.
// Usage: BASE=http://localhost:3000 node test/e2e-callui.mjs   (SHOTS=<folder> for the screenshots)
import { createRequire } from "node:module";
import { existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = (process.env.BASE ?? "http://localhost:3000").replace(/\/$/, "");
const OUT = process.env.SHOTS ? process.env.SHOTS.replace(/\/?$/, "/") : fileURLToPath(new URL("./out/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const wav = fileURLToPath(new URL("./speech.wav", import.meta.url));
if (!existsSync(wav)) throw new Error("run test/e2e.mjs once first (it writes test/speech.wav)");
const args = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`, "--autoplay-policy=no-user-gesture-required"];
const step = (s) => console.log("• " + s);
const fail = (m) => {
  throw new Error(m);
};
const browsers = [];
const open = async (name, gender, locale, view = { width: 390, height: 844 }) => {
  const b = await chromium.launch({ args });
  browsers.push(b);
  const p = await (await b.newContext({ viewport: view, deviceScaleFactor: 2, locale, permissions: ["camera", "microphone"] })).newPage();
  p.on("pageerror", (e) => console.log(`[${name} pageerror]`, e.message));
  await p.goto(BASE);
  await p.evaluate(([n, g]) => {
    localStorage.setItem("talk.name", n);
    localStorage.setItem("talk.gender", g);
    localStorage.setItem("talk.mediaOk", "1");
  }, [name, gender]);
  return p;
};
const show = (p) => p.evaluate(() => document.querySelector(".call")?.dispatchEvent(new MouseEvent("mousemove", { bubbles: true })));
const moreOpen = (p) => p.locator(".more-menu").count();

try {
  const max = await open("Max", "m", "en-AU");
  const ayse = await open("Ayşe", "f", "tr-TR");

  step("A call between Max (English) and Ayşe (Turkish)");
  await max.goto(BASE);
  await max.getByRole("button", { name: /start a call/i }).click();
  await max.waitForURL(/\/r\//);
  const room = max.url();
  await max.getByRole("button", { name: /join with video/i }).click();
  await ayse.goto(room);
  await ayse.getByRole("button", { name: /Görüntülü katıl|join with video/i }).click();
  await max.waitForFunction(() => document.querySelector("video.remote")?.videoWidth > 0, null, { timeout: 20000 });
  await ayse.waitForFunction(() => document.querySelector("video.remote")?.videoWidth > 0, null, { timeout: 20000 });

  step("Your own words say what they are, on one line");
  const hint = ayse.locator(".own-hint");
  await hint.waitFor({ timeout: 20000 });
  if ((await hint.textContent()) !== "Senden duyulan") fail("the Turkish hint should read Senden duyulan: " + (await hint.textContent()));
  const hintLines = await hint.evaluate((el) => Math.round(el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight || "16")));
  if (hintLines > 1) fail(`the hint should stay on one line (${hintLines})`);
  await ayse.screenshot({ path: OUT + "tr-call-390.png" });

  step("More closes on a touch outside it");
  await show(max);
  const moreBtn = max.getByRole("button", { name: "More options" });
  await moreBtn.click();
  if ((await moreBtn.getAttribute("aria-expanded")) !== "true") fail("More should say it is open");
  await max.mouse.click(195, 520);
  await max.waitForTimeout(200);
  if (await moreOpen(max)) fail("a touch outside should close More");

  step("More closes on Escape");
  await show(max);
  await moreBtn.click();
  await max.locator(".more-menu").waitFor();
  await max.keyboard.press("Escape");
  await max.waitForTimeout(200);
  if (await moreOpen(max)) fail("Escape should close More");

  step("More closes when the call changes under it (Ayşe turns to audio only)");
  await show(max);
  await moreBtn.click();
  await max.locator(".more-menu").waitFor();
  await show(ayse);
  await ayse.getByRole("button", { name: "Diğer seçenekler" }).click();
  await ayse.getByRole("menuitem", { name: "Sadece sese geç" }).click();
  await max.getByText("They're on audio only").waitFor({ timeout: 10000 });
  await max.waitForTimeout(300);
  if (await moreOpen(max)) fail("More should close when the call changes");

  step("Audio only: a crossed camera named Camera, and what to do");
  await ayse.getByText("Sadece sestesin. Birbirinizi görmek için Kamera'ya dokun.").waitFor();
  await show(ayse);
  const cam = ayse.getByRole("button", { name: "Görüntüye geri dön" });
  if ((await cam.locator(".ctrl-label").textContent()) !== "Kamera") fail("the audio-only button should be labelled Kamera");
  await ayse.screenshot({ path: OUT + "tr-audio-only.png" });
  await cam.click();
  await max.waitForFunction(() => !document.querySelector(".no-video"), null, { timeout: 15000 });

  step("More, Captions: named sizes, Live or Sakin, the background as a switch");
  await show(ayse);
  await ayse.getByRole("button", { name: "Diğer seçenekler" }).click();
  await ayse.screenshot({ path: OUT + "tr-more.png" });
  await ayse.getByRole("menuitem", { name: /Altyazılar/ }).click();
  const sheet = ayse.getByRole("dialog", { name: "Altyazılar" });
  await sheet.waitFor();
  for (const n of ["Küçük", "Orta", "Büyük", "Çok büyük", "Canlı", "Sakin"]) await sheet.getByRole("radio", { name: n, exact: true }).waitFor({ timeout: 2000 });
  const sw = sheet.getByRole("switch");
  if ((await sw.count()) !== 1) fail("the background should be one switch");
  await sheet.getByRole("radio", { name: "Çok büyük", exact: true }).click();
  await sw.check();
  await ayse.screenshot({ path: OUT + "tr-captions-sheet.png" });
  const saved = await ayse.evaluate(() => JSON.parse(localStorage.getItem("talk.captions.v1") ?? "{}"));
  if (saved.size !== "xl" || saved.box !== true) fail("the choices should be remembered: " + JSON.stringify(saved));
  await ayse.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached" });

  step("Big captions with a background: one block behind the words, inside the screen");
  await ayse.waitForFunction(() => document.querySelector(".cap-frame.has-words"), null, { timeout: 20000 });
  await ayse.waitForTimeout(1500);
  const frame = await ayse.evaluate(() => {
    const f = document.querySelector(".cap-frame");
    const caps = [...f.querySelectorAll(".cap")].map((c) => getComputedStyle(c).backgroundColor);
    const bg = getComputedStyle(f, "::before");
    const scEl = f.querySelector(".cap-box-scroll");
    const sc = scEl.getBoundingClientRect();
    // A line cut by the top edge is hidden (whole lines only): the words start below it.
    const cut = parseFloat(/inset\((\d+)px/.exec(scEl.style.clipPath)?.[1] ?? "0");
    const lines = [...f.querySelectorAll(".cap-box-scroll .cap")].map((c) => c.getBoundingClientRect()).filter((r) => r.bottom > sc.top + cut + 1).map((r) => r.top);
    // Nothing settled yet: the first words are those still being spoken, in the strip under the box.
    const strip = f.querySelector(".cap-preview");
    const spoken = strip?.querySelector("p");
    const first = lines.length ? Math.max(sc.top + cut, Math.min(...lines)) : spoken ? Math.max(strip.getBoundingClientRect().top, spoken.getBoundingClientRect().top) : Infinity;
    const dbg = { cls: f.className, clip: scEl.style.clipPath, sc: [Math.round(sc.top), Math.round(sc.bottom)], scroll: [scEl.scrollTop, scEl.scrollHeight, scEl.clientHeight], caps: [...f.querySelectorAll(".cap")].map((c) => [c.className, c.parentElement.className, Math.round(c.getBoundingClientRect().top), Math.round(c.getBoundingClientRect().bottom), c.textContent.length]), kids: [...f.children].map((c) => c.className + ":" + Math.round(c.getBoundingClientRect().top) + "-" + Math.round(c.getBoundingClientRect().bottom)) };
    return { dbg, bg: bg.backgroundColor, top: f.getBoundingClientRect().top + parseFloat(bg.top), first, perLine: caps.filter((c) => c !== "rgba(0, 0, 0, 0)").length };
  });
  if (frame.perLine) fail("no background strip behind each line, one block behind them all");
  if (frame.bg === "rgba(0, 0, 0, 0)") fail("the background should be on while there are words");
  if (frame.top > frame.first + 1 || frame.top < frame.first - 12) fail(`the background should start at the first words shown (${Math.round(frame.top)}, words at ${Math.round(frame.first)}) DBG ${JSON.stringify(frame.dbg)}`);
  await ayse.screenshot({ path: OUT + "tr-captions-xl-box.png" });
  for (const [w, h, name] of [[844, 390, "landscape"], [320, 568, "320"]]) {
    await ayse.setViewportSize({ width: w, height: h });
    await ayse.waitForTimeout(800);
    const cap = await ayse.evaluate(() => parseFloat(getComputedStyle(document.querySelector(".cap") ?? document.querySelector(".call")).fontSize));
    if (name === "landscape" && cap > 0.085 * h + 1) fail(`on its side the captions should be capped (${cap}px on a ${h}px screen)`);
    const self = await ayse.evaluate(() => {
      const s = document.querySelector(".self")?.getBoundingClientRect();
      const c = document.querySelector(".controls")?.getBoundingClientRect();
      return s && c ? { selfTop: s.top, ctrlBottom: c.bottom } : null;
    });
    if (self && self.selfTop < self.ctrlBottom - 1) fail(`${name}: your picture is over the buttons (${Math.round(self.selfTop)} < ${Math.round(self.ctrlBottom)})`);
    await show(ayse);
    await ayse.screenshot({ path: OUT + `tr-call-${name}.png` });
  }
  await ayse.setViewportSize({ width: 390, height: 844 });
  await show(ayse);
  await ayse.getByRole("button", { name: "Diğer seçenekler" }).click();
  await ayse.getByRole("menuitem", { name: /Altyazılar/ }).click();
  await sheet.getByRole("radio", { name: "Orta", exact: true }).click();
  await sheet.getByRole("switch").uncheck();
  await sheet.getByRole("button", { name: "Kapat" }).click();

  step("The captions pill says what it does and opens the same settings; 44px to the finger");
  await show(max);
  const pill = max.locator(".cc-pill");
  const label = await pill.getAttribute("aria-label");
  if (!/^Captions on, Caption settings$/.test(label ?? "")) fail("the pill's name should say what it shows and what it opens: " + label);
  // It fades a few seconds into the call (captions working is the normal case): bring it back to measure.
  const hit = await pill.evaluate((el) => {
    el.classList.remove("quiet");
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const at = [r.top - 8, r.bottom + 8].map((y) => document.elementFromPoint(x, y));
    return { ok: at.every((e) => e?.closest(".cc-pill") === el), h: r.height, at: at.map((e) => e?.className) };
  });
  if (!hit.ok || hit.h + 16 < 44) fail(`the pill should take a 44px touch (${JSON.stringify(hit)})`);
  await pill.evaluate((el) => el.click());
  await max.getByRole("dialog", { name: "Captions" }).waitFor();
  await max.keyboard.press("Escape");

  step("Report or block is only in More, and asks before blocking");
  if (await max.getByRole("button", { name: /Report or block/ }).count()) fail("no report button on the call screen itself");
  await show(max);
  await moreBtn.click();
  await max.getByRole("menuitem", { name: "Report or block Ayşe" }).click();
  await max.getByRole("button", { name: "Block Ayşe", exact: true }).click();
  await max.getByText("Block Ayşe? This ends the call.").waitFor();
  await max.screenshot({ path: OUT + "en-block-ask.png" });
  await max.getByRole("button", { name: "Cancel", exact: true }).click();
  const chips = max.locator(".report-reasons .chip");
  for (let i = 0; i < (await chips.count()); i++) if ((await chips.nth(i).boundingBox()).height < 44) fail("report reasons should be 44px tall");
  await max.keyboard.press("Escape");
  await max.getByRole("dialog", { name: "Report or block Ayşe" }).waitFor({ state: "detached" });

  step("The chat: bubbles, and Not right? asks before anything is sent");
  await show(max);
  await max.locator(".controls").getByRole("button", { name: "Open chat" }).click();
  await max.getByRole("heading", { name: "Chat" }).waitFor();
  await max.locator(".talk-bubble").first().waitFor({ timeout: 15000 });
  const notRight = max.getByRole("button", { name: "Not right?" }).first();
  await notRight.waitFor({ timeout: 20000 });
  // Measured in the middle of the list, in the same breath as it is brought there: at the list's
  // very edge the room around a button is cut off by the list itself, and the chat moves as words arrive.
  const nb = await notRight.evaluate((el) => {
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    const at = [[r.left - 6, r.top + r.height / 2], [r.right + 6, r.top + r.height / 2], [r.left + r.width / 2, r.top - 6], [r.left + r.width / 2, r.bottom + 6]].map(([x, y]) => document.elementFromPoint(x, y));
    return { ok: at.every((e) => e?.closest(".line-more") === el), w: r.width, at: at.map((e) => e?.className) };
  });
  if (!nb.ok || nb.w + 12 < 42) fail(`Not right? should take a 44px touch (${JSON.stringify(nb)})`);
  await notRight.click();
  await max.getByText("Send this sentence to help improve translations?").waitFor();
  await max.screenshot({ path: OUT + "en-chat-not-right.png" });
  await max.locator(".line-ask").getByRole("button", { name: "Cancel" }).click();
  await max.getByRole("button", { name: "Close", exact: true }).click();

  step("Max hangs up: the end screen (Turkish) has Done, Call again and View conversation");
  await show(max);
  await max.getByRole("button", { name: "End call" }).click();
  await ayse.getByRole("link", { name: "Bitti" }).waitFor({ timeout: 10000 });
  await ayse.getByRole("button", { name: "Tekrar ara" }).waitFor();
  await ayse.getByRole("button", { name: "Konuşmayı gör" }).waitFor();
  if (await ayse.locator(".end-screen input[type=checkbox]").count()) fail("no keep checkbox on the end screen");
  await ayse.screenshot({ path: OUT + "tr-ended.png" });
  await ayse.setViewportSize({ width: 320, height: 568 });
  await ayse.waitForTimeout(300);
  await ayse.screenshot({ path: OUT + "tr-ended-320.png" });
  await ayse.setViewportSize({ width: 844, height: 390 });
  await ayse.waitForTimeout(300);
  await ayse.screenshot({ path: OUT + "tr-ended-landscape.png" });
  await ayse.setViewportSize({ width: 390, height: 844 });
  await ayse.getByRole("button", { name: "Konuşmayı gör" }).click();
  await ayse.locator(".talk-sheet").waitFor({ timeout: 8000 });
  await ayse.screenshot({ path: OUT + "tr-ended-conversation.png" });

  step("A group of three: the count is in the people strip, which tucks away and comes back");
  const ivan = await open("Ivan", "m", "en-AU");
  await max.goto(BASE);
  await max.getByRole("button", { name: /group call/i }).click();
  await max.waitForURL(/\/r\//);
  const groupUrl = max.url();
  await max.getByRole("button", { name: /join with video/i }).click();
  for (const p of [ayse, ivan]) {
    await p.goto(groupUrl);
    await p.getByRole("button", { name: /Görüntülü katıl|join with video/i }).click();
  }
  await max.waitForFunction(() => document.querySelectorAll(".person:not(.pending):not(.invite-tile)").length === 2, null, { timeout: 30000 });
  await max.locator(".people:not(.tucked)").waitFor({ timeout: 3000 });
  const count = await max.locator(".people-count").getAttribute("aria-label");
  if (!/3/.test(count ?? "")) fail("the strip should say three are in the call: " + count);
  if (await max.locator(".cc-pill.count").count()) fail("the count is part of the strip now, not a pill");
  await max.screenshot({ path: OUT + "en-group-strip.png" });
  await max.locator(".people.tucked").waitFor({ state: "attached", timeout: 9000 });
  await max.mouse.click(195, 600);
  await max.locator(".people:not(.tucked)").waitFor({ timeout: 2000 });

  step("A tap on a person puts them on the main screen; a long press opens report or block");
  const ivanTile = max.locator(".person", { hasText: "Ivan" });
  await ivanTile.click();
  if ((await ivanTile.getAttribute("aria-pressed")) !== "true") fail("a tap should put Ivan on the main screen");
  if (await max.getByRole("dialog").count()) fail("a tap must not open report or block");
  await ivanTile.click();
  if ((await ivanTile.getAttribute("aria-pressed")) !== "false") fail("a second tap should let whoever talks back on the main screen");
  const b = await ivanTile.boundingBox();
  await max.mouse.move(b.x + b.width / 2, b.y + 20);
  await max.mouse.down();
  await max.waitForTimeout(800);
  await max.mouse.up();
  await max.getByRole("dialog", { name: "Report or block Ivan" }).waitFor({ timeout: 3000 });
  if ((await ivanTile.getAttribute("aria-pressed")) === "true") fail("a long press should not also pin");
  await max.getByRole("button", { name: "Block Ivan", exact: true }).click();
  await max.getByText("Block Ivan?", { exact: true }).waitFor();
  await max.getByRole("button", { name: "Cancel", exact: true }).click();
  await max.keyboard.press("Escape");
  await max.setViewportSize({ width: 844, height: 390 });
  await max.mouse.click(420, 300);
  await max.waitForTimeout(400);
  await max.screenshot({ path: OUT + "en-group-landscape.png" });

  console.log("\nOK: the call screen's menus, captions settings, chat, group strip and end screen");
} catch (e) {
  console.log("\nCALL UI E2E FAILED:", e.message);
  process.exitCode = 1;
} finally {
  for (const b of browsers) await b.close();
}
