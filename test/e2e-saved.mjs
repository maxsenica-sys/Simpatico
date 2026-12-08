// Two screens, checked upright and on its side from the smallest phone up:
//  1. Saved conversations (Me page): the list, a conversation opened, and every action on it
//     (save as a file, copy, keep, delete in two steps with a way back, delete everything).
//  2. The chat during a real two-person call: the call's video stays in a small tile over the
//     messages, can be dragged, never sits on the text box, and the call itself is untouched.
// Against a running server wired to test/mock-soniox.ts.
// Usage: BASE=http://localhost:3000 node test/e2e-saved.mjs   (SHOTS=<folder> for the screenshots)
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = (process.env.BASE ?? "http://localhost:3000").replace(/\/$/, "");
const OUT = process.env.SHOTS ? process.env.SHOTS.replace(/\/?$/, "/") : fileURLToPath(new URL("./out/", import.meta.url));
mkdirSync(OUT, { recursive: true });
const wav = fileURLToPath(new URL("./speech.wav", import.meta.url));
if (!existsSync(wav)) throw new Error("run test/e2e.mjs once first (it writes test/speech.wav)");
const args = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`, "--autoplay-policy=no-user-gesture-required"];
const SIZES = [
  ["320x568", 320, 568],
  ["390x844", 390, 844],
  ["844x390", 844, 390],
];
const step = (s) => console.log("• " + s);
const fail = (m) => {
  throw new Error(m);
};
const browser = await chromium.launch({ args });
const phone = (extra = {}) =>
  browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "en-AU", acceptDownloads: true, permissions: ["microphone", "camera", "clipboard-read", "clipboard-write"], ...extra });
/** No opening animation, and no browser question boxes: the app asks on the page itself. */
const prepare = async (page, name) => {
  await page.addInitScript(() => {
    try {
      sessionStorage.setItem("talk.splash", "1");
    } catch {}
  });
  page.on("pageerror", (e) => console.log(`[${name} pageerror]`, e.message));
  page.on("dialog", (d) => {
    console.log(`[${name}] a browser dialog opened: ${d.message()}`);
    process.exitCode = 1;
    void d.dismiss();
  });
};

// ---------------------------------------------------------------------------------- the conversations
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const pairLines = (start, n, name) =>
  Array.from({ length: n }, (_, i) => {
    const me = i % 3 !== 1;
    return me
      ? { who: "me", said: `Line ${i + 1}: shall we meet by the ferry at seven, or is that too early for you?`, read: `Satır ${i + 1}: yedide vapurun orada buluşalım mı, yoksa senin için çok mu erken?`, at: start + i * 20_000 }
      : { who: "them", name, said: `Satır ${i + 1}: yedi iyi, ama yağmur yağarsa kafede bekleyelim.`, read: `Line ${i + 1}: seven is fine, but if it rains let us wait in the cafe.`, at: start + i * 20_000 };
  });
/** Written the way lib/saved.ts stores them: IndexedDB "simpatico", store "talks", keyed by id. */
const seed = (now) => {
  const talks = [];
  // A long call that was kept, three days ago.
  let s = now - 3 * DAY;
  talks.push({ id: "call-long", kind: "pair", startedAt: s, endedAt: s + 34 * MIN, with: ["Ayşe"], langs: ["en", "tr"], lines: pairLines(s, 60, "Ayşe") });
  // A short In person conversation that was kept, yesterday.
  s = now - 1 * DAY - 2 * HOUR;
  talks.push({ id: "ip-short", kind: "inperson", startedAt: s, endedAt: s + 40_000, with: [], langs: ["en", "es"], lines: [
    { who: "me", said: "Where is the pharmacy?", read: "¿Dónde está la farmacia?", at: s + 1000 },
    { who: "them", said: "Dos calles más abajo, a la izquierda.", read: "Two streets down, on the left.", at: s + 12_000 },
    { who: "me", said: "Thank you.", read: "Gracias.", at: s + 30_000 },
  ] });
  // A recovery copy of a call with a very long name, two hours ago: it deletes itself tomorrow or the day after.
  s = now - 2 * HOUR;
  talks.push({ id: "call-draft", kind: "pair", startedAt: s, endedAt: s + 6 * MIN, with: ["Maximilian Alexander von Hohenzollern-Sigmaringen"], langs: ["en", "de"], lines: pairLines(s, 6, "Maximilian Alexander von Hohenzollern-Sigmaringen"), draft: true, expires: now + 2 * DAY - 2 * HOUR });
  // An In person recovery copy that stopped without End ten minutes ago: it can be carried on.
  s = now - 25 * MIN;
  talks.push({ id: "ip-open", kind: "inperson", startedAt: s, endedAt: now - 10 * MIN, with: [], langs: ["en", "es"], lines: pairLines(s, 4, undefined).map((l) => ({ ...l, name: undefined })), draft: true, expires: now + 2 * DAY - 10 * MIN, open: true });
  // A group call from last year, and a few more so the list has to fold.
  s = now - 400 * DAY;
  talks.push({ id: "group-old", kind: "group", startedAt: s, endedAt: s + 75 * MIN, with: ["Coach Demir", "Ivan", "Ayşe"], langs: ["en", "tr", "ru"], lines: pairLines(s, 12, "Ivan") });
  for (let i = 0; i < 3; i++) {
    s = now - (10 + i) * DAY;
    talks.push({ id: `call-more-${i}`, kind: "pair", startedAt: s, endedAt: s + (3 + i) * MIN, with: [["Leyla", "Tomás", "Wei"][i]], langs: ["en", "tr"], lines: pairLines(s, 5 + i, ["Leyla", "Tomás", "Wei"][i]) });
  }
  return talks;
};
const writeTalks = (page, talks) =>
  page.evaluate(
    (talks) =>
      new Promise((res, rej) => {
        const q = indexedDB.open("simpatico", 1);
        q.onupgradeneeded = () => q.result.createObjectStore("talks", { keyPath: "id" });
        q.onerror = () => rej(new Error("no storage"));
        q.onsuccess = () => {
          const tx = q.result.transaction("talks", "readwrite");
          tx.objectStore("talks").clear();
          for (const t of talks) tx.objectStore("talks").put(t);
          tx.oncomplete = () => (q.result.close(), res(true));
          tx.onerror = () => rej(new Error("could not write"));
        };
      }),
    talks,
  );
const readTalks = (page) =>
  page.evaluate(
    () =>
      new Promise((res) => {
        const q = indexedDB.open("simpatico", 1);
        q.onsuccess = () => {
          const g = q.result.transaction("talks").objectStore("talks").getAll();
          g.onsuccess = () => (q.result.close(), res(g.result));
        };
        q.onerror = () => res([]);
      }),
  );

/**
 * Nothing wider than the screen, nothing to scroll sideways, no words cut off inside a button, and
 * every button big enough for a finger (44px). `scope` is what is being looked at.
 */
const fits = async (page, scope, label) => {
  // A sheet that has just opened slides in for a moment: measure it once it is still.
  await page.waitForTimeout(350);
  const bad = await page.evaluate((scope) => {
    const out = [];
    const W = window.innerWidth, H = window.innerHeight;
    if (document.documentElement.scrollWidth > W + 1) out.push(`the page scrolls sideways (${document.documentElement.scrollWidth} > ${W})`);
    const root = document.querySelector(scope);
    if (!root) return [`${scope} is not on screen`];
    for (const el of root.querySelectorAll("*")) {
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const name = `${el.tagName.toLowerCase()}.${String(el.className?.baseVal ?? el.className).trim().replace(/\s+/g, ".")}`;
      if (r.right > W + 1 || r.left < -1) out.push(`${name} reaches past the side of the screen (${Math.round(r.left)}..${Math.round(r.right)} of ${W})`);
      if (el.matches("button, .btn, .talk-facts > span, .talk-goes") && el.scrollWidth > el.clientWidth + 1 && !el.matches(".talk-row")) out.push(`${name} cuts its words off: "${el.textContent.trim().slice(0, 40)}"`);
      if (el.matches("button, a.btn, .switch-row") && (r.height < 43.5 || (el.matches("button") && r.width < 43.5))) out.push(`${name} "${(el.getAttribute("aria-label") ?? el.textContent).trim().slice(0, 30)}" is too small to tap (${Math.round(r.width)}x${Math.round(r.height)})`);
    }
    // A screen that covers everything keeps its top and its actions on the screen.
    if (root.matches(".talk-sheet")) {
      const bar = root.querySelector(".talk-bar").getBoundingClientRect();
      const top = root.querySelector(".talk-top").getBoundingClientRect();
      const body = root.querySelector(".talk-body").getBoundingClientRect();
      if (bar.bottom > H + 1 || top.top < -1) out.push(`the header or the actions are off the screen (${Math.round(top.top)}..${Math.round(bar.bottom)} of ${H})`);
      if (body.height < 90) out.push(`only ${Math.round(body.height)}px left for the conversation itself`);
    }
    return out;
  }, scope);
  if (bad.length) fail(`${label}:\n  - ${[...new Set(bad)].join("\n  - ")}`);
};
const inSheet = (page) => page.evaluate(() => !!document.activeElement?.closest(".talk-sheet"));
const openGroup = async (page) => {
  const group = page.locator("details.pgroup").filter({ has: page.locator(".talk-list, .talk-empty, .switch-row") }).filter({ hasText: /Saved conversations|Kayıtlı konuşmalar|المحادثات/ }).first();
  if (!(await group.evaluate((d) => d.open))) await group.locator("summary").click();
  return group;
};

try {
  // ================================================================================== 1. saved conversations
  const ctx = await phone();
  const p = await ctx.newPage();
  await prepare(p, "saved");
  await p.goto(BASE + "/profile");
  const now = Date.now();
  await writeTalks(p, seed(now));
  await p.reload();
  step("Me page: one list, the newest first, recovery copies marked in it");
  const group = await openGroup(p);
  await group.locator(".talk-row").first().waitFor();
  const rows = await group.locator(".talk-row").evaluateAll((els) => els.map((e) => ({ title: e.querySelector("b").textContent, facts: [...e.querySelectorAll(".talk-facts > span")].map((s) => s.textContent), goes: e.querySelector(".talk-goes")?.textContent ?? null, chev: !!e.querySelector(".talk-chev") })));
  console.log("  rows:", rows.map((r) => `${r.title.slice(0, 24)} | ${r.facts.join(" · ")}${r.goes ? " | " + r.goes : ""}`).join("\n        "));
  if (rows.length !== 5) fail(`the list should show the 5 newest, shows ${rows.length}`);
  const want = ["In person", "Maximilian Alexander von Hohenzollern-Sigmaringen", "In person", "Ayşe", "Leyla"];
  if (rows.map((r) => r.title).join("|") !== want.join("|")) fail("rows should be newest first: " + rows.map((r) => r.title).join(" | "));
  if (!rows[0].goes || !rows[1].goes || rows[2].goes || rows[3].goes) fail("only the two recovery copies should say Not kept");
  for (const r of rows.slice(0, 2)) if (!/^Not kept: deleted (today|tomorrow|in 2 days)$/.test(r.goes)) fail("a recovery copy should say when it deletes itself, says: " + r.goes);
  if (!rows.every((r) => r.chev)) fail("every row needs its chevron");
  if (!rows[3].facts.includes("Call") || !rows[3].facts.includes("34 min") || !rows[3].facts.includes("60 lines")) fail("the long call's row should say Call, 34 min, 60 lines: " + rows[3].facts.join(" · "));
  if (rows[2].facts.includes("In person")) fail("a row titled In person should not repeat it");
  await group.getByText("A conversation marked Not kept deletes itself after 2 days. Open it to keep it.").waitFor();
  await group.getByRole("button", { name: "Show all 8" }).click();
  if ((await group.locator(".talk-row").count()) !== 8) fail("Show all should show all 8");
  if (!(await group.getByRole("switch").isChecked())) fail("the keep switch should be on (nothing chosen yet, kept by default)");
  await group.getByRole("switch").uncheck();
  if ((await p.evaluate(() => localStorage.getItem("talk.keep"))) !== "0") fail("the keep switch should store the choice");
  await group.getByRole("switch").check();
  if ((await p.evaluate(() => localStorage.getItem("talk.keep"))) !== "1") fail("the keep switch should store the choice");
  await fits(p, "details.pgroup[open]", "the list at 390x844");
  await group.scrollIntoViewIfNeeded();
  await group.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await p.screenshot({ path: OUT + "saved-list-390x844.png" });

  step("A kept call opens to read: who, when, how long; the words as bubbles; one row of actions");
  const callRow = group.locator(".talk-row").filter({ hasText: "Ayşe" }).first();
  await callRow.click();
  const sheet = p.getByRole("dialog", { name: "Ayşe" });
  await sheet.waitFor();
  if (!(await inSheet(p))) fail("focus should go into the opened conversation");
  const head = await sheet.locator(".talk-top").innerText();
  for (const bit of ["Ayşe", "Call", "34 min", "60 lines", "English", "Türkçe"]) if (!head.includes(bit)) fail(`the header should say "${bit}": ${head.replace(/\n/g, " / ")}`);
  if (!new RegExp(String(new Date(now - 3 * DAY).getFullYear())).test(head)) fail("the header should give the full date: " + head);
  if ((await sheet.locator(".talk-bubble").count()) !== 60) fail("every line should be there");
  if ((await sheet.locator(".talk-bubble .talk-other").count()) !== 60) fail("every line should have its translation beneath");
  const labels = await sheet.locator(".talk-actions button").evaluateAll((els) => els.map((e) => e.textContent.trim()));
  if (labels.join("|") !== "Save as a file|Copy text|Delete") fail("a kept conversation's actions should be Save as a file, Copy text, Delete: " + labels.join(" | "));
  if (await sheet.getByRole("button", { name: "Keep this conversation" }).count()) fail("a kept conversation needs no Keep button");
  const scrolls = await sheet.locator(".talk-body").evaluate((el) => {
    el.scrollTop = 400;
    return el.scrollTop > 0 && el.scrollHeight > el.clientHeight;
  });
  if (!scrolls) fail("a long conversation should scroll inside the sheet");
  await sheet.locator(".talk-body").evaluate((el) => (el.scrollTop = 0));
  await fits(p, ".talk-sheet", "an opened call at 390x844");
  await p.waitForTimeout(300);
  await p.screenshot({ path: OUT + "saved-call-390x844.png" });

  step("Copy text puts the whole conversation, both languages, on the clipboard");
  await sheet.getByRole("button", { name: "Copy text" }).click();
  await sheet.getByRole("button", { name: "Copied" }).waitFor();
  const clip = await p.evaluate(() => navigator.clipboard.readText());
  if (!clip.includes("Line 1: shall we meet by the ferry") || !clip.includes("→ Satır 1: yedide vapurun orada") || !clip.includes("Ayşe: Satır 2")) fail("the clipboard should hold the conversation: " + clip.slice(0, 200));
  await sheet.getByRole("button", { name: "Copy text" }).waitFor({ timeout: 5000 });

  step("Save as a file hands over a text file (no share sheet on this computer)");
  const [download] = await Promise.all([p.waitForEvent("download"), sheet.getByRole("button", { name: "Save as a file" }).click()]);
  if (!/^simpatico-\d{4}-\d\d-\d\d-\d\d-\d\d\.txt$/.test(download.suggestedFilename())) fail("unexpected file name: " + download.suggestedFilename());
  const file = readFileSync(await download.path(), "utf8");
  if (!file.startsWith("Call · ") || !file.includes("Line 60") && !file.includes("Satır 59")) fail("the file should hold the conversation: " + file.slice(0, 120));

  step("Delete takes two taps, with a way back; Escape closes the question first, then the conversation");
  await sheet.getByRole("button", { name: "Delete", exact: true }).click();
  await sheet.getByText("Delete this conversation from this phone?").waitFor();
  if (await sheet.locator(".talk-actions").count()) fail("the question should take the place of the actions");
  if ((await p.evaluate(() => document.activeElement?.textContent)) !== "Cancel") fail("the question should open on Cancel");
  await fits(p, ".talk-sheet", "the delete question at 390x844");
  await sheet.getByRole("button", { name: "Cancel" }).click();
  await sheet.locator(".talk-actions").waitFor();
  if ((await p.evaluate(() => document.activeElement?.textContent.trim())) !== "Delete") fail("Cancel should hand focus back to Delete");
  await sheet.getByRole("button", { name: "Delete", exact: true }).click();
  await p.keyboard.press("Escape");
  await sheet.locator(".talk-actions").waitFor();
  if (!(await sheet.isVisible())) fail("the first Escape should only close the question");
  if ((await readTalks(p)).length !== 8) fail("nothing should be deleted yet");
  step("Tab stays inside the opened conversation; Escape closes it and focus returns to its row");
  for (let i = 0; i < 9; i++) {
    await p.keyboard.press("Tab");
    if (!(await inSheet(p))) fail("Tab left the opened conversation");
  }
  await p.keyboard.press("Escape");
  await sheet.waitFor({ state: "detached" });
  await p.waitForTimeout(100);
  if (!(await callRow.evaluate((el) => el === document.activeElement))) fail("focus should return to the row that was opened");

  step("A recovery copy says when it deletes itself; Keep this conversation keeps it and says so");
  const draftRow = group.locator(".talk-row").filter({ hasText: "Maximilian" });
  await draftRow.click();
  const dsheet = p.getByRole("dialog", { name: /Maximilian/ });
  await dsheet.waitFor();
  if (!/^Not kept: deleted (tomorrow|in 2 days)$/.test(await dsheet.locator(".talk-keep .talk-goes").innerText())) fail("an opened recovery copy should say when it deletes itself");
  await dsheet.getByRole("button", { name: "Keep this conversation" }).waitFor();
  await fits(p, ".talk-sheet", "a recovery copy at 390x844");
  await dsheet.getByRole("button", { name: "Delete", exact: true }).click();
  await dsheet.getByRole("button", { name: "Delete for good" }).waitFor();
  await p.screenshot({ path: OUT + "saved-recovery-confirm-390x844.png" });
  await dsheet.getByRole("button", { name: "Cancel" }).click();
  await p.screenshot({ path: OUT + "saved-recovery-390x844.png" });
  await dsheet.getByRole("button", { name: "Keep this conversation" }).click();
  await dsheet.getByText("Kept on this phone").waitFor();
  if (await dsheet.getByRole("button", { name: "Keep this conversation" }).count()) fail("once kept, the Keep button should be gone");
  if (await dsheet.locator(".talk-goes").count()) fail("once kept, it should no longer say it deletes itself");
  const keptNow = (await readTalks(p)).find((t) => t.id === "call-draft");
  if (!keptNow || keptNow.draft || keptNow.expires) fail("Keep should turn the recovery copy into a kept conversation");
  await p.screenshot({ path: OUT + "saved-kept-390x844.png" });
  await dsheet.getByRole("button", { name: "Close" }).click();
  await dsheet.waitFor({ state: "detached" });
  if (await draftRow.locator(".talk-goes").count()) fail("the kept conversation's row should no longer say Not kept");

  step("Every size, upright and on its side: the list, an opened call, a recovery copy with the delete question");
  for (const [name, W, H] of SIZES) {
    await p.setViewportSize({ width: W, height: H });
    await p.waitForTimeout(250);
    await fits(p, "details.pgroup[open]", `the list at ${name}`);
    await group.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await p.screenshot({ path: OUT + `saved-list-${name}.png` });
    await callRow.click();
    await sheet.waitFor();
    await fits(p, ".talk-sheet", `an opened call at ${name}`);
    await p.waitForTimeout(250);
    await p.screenshot({ path: OUT + `saved-call-${name}.png` });
    await p.keyboard.press("Escape");
    await sheet.waitFor({ state: "detached" });
    // The In person recovery copy that can be carried on: the most there is to fit at the bottom.
    await group.locator(".talk-row.draft").first().click();
    const ip = p.getByRole("dialog", { name: "In person" });
    await ip.waitFor();
    await ip.getByRole("button", { name: "Continue conversation" }).waitFor();
    await ip.getByRole("button", { name: "Keep this conversation" }).waitFor();
    await fits(p, ".talk-sheet", `a recovery copy at ${name}`);
    await p.waitForTimeout(250);
    await p.screenshot({ path: OUT + `saved-recovery-${name}.png` });
    await ip.getByRole("button", { name: "Delete", exact: true }).click();
    await ip.getByRole("button", { name: "Delete for good" }).waitFor();
    await fits(p, ".talk-sheet", `the delete question at ${name}`);
    await p.screenshot({ path: OUT + `saved-recovery-confirm-${name}.png` });
    await ip.getByRole("button", { name: "Cancel" }).click();
    await ip.getByRole("button", { name: "Close" }).click();
    await ip.waitFor({ state: "detached" });
  }
  await p.setViewportSize({ width: 390, height: 844 });

  step("Delete, then Delete for good: gone from the phone and from the list");
  await group.locator(".talk-row").filter({ hasText: "Leyla" }).click();
  const lsheet = p.getByRole("dialog", { name: "Leyla" });
  await lsheet.getByRole("button", { name: "Delete", exact: true }).click();
  await lsheet.getByRole("button", { name: "Delete for good" }).click();
  await lsheet.waitFor({ state: "detached" });
  await p.waitForFunction(() => ![...document.querySelectorAll(".talk-row b")].some((b) => b.textContent === "Leyla"));
  if ((await readTalks(p)).some((t) => t.id === "call-more-0")) fail("Delete for good should remove it from the phone");
  await p.waitForTimeout(100);
  if (!(await p.evaluate(() => !!document.activeElement?.closest(".pgroup")))) fail("after deleting, focus should be back in the list");

  step("Right to left (Arabic): the same screens, mirrored, nothing off the side");
  {
    const rctx = await phone({ locale: "ar-EG", viewport: { width: 320, height: 568 } });
    const r = await rctx.newPage();
    await prepare(r, "rtl");
    await r.goto(BASE + "/profile");
    await writeTalks(r, seed(Date.now()));
    await r.reload();
    const g = await openGroup(r);
    await g.locator(".talk-row").first().waitFor();
    if ((await r.evaluate(() => document.documentElement.dir)) !== "rtl") fail("an Arabic phone should read right to left");
    await fits(r, "details.pgroup[open]", "the Arabic list at 320x568");
    await g.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await r.screenshot({ path: OUT + "saved-list-rtl-320x568.png" });
    await g.locator(".talk-row.draft").nth(1).click();
    await r.getByRole("dialog").waitFor();
    await fits(r, ".talk-sheet", "an Arabic recovery copy at 320x568");
    const sides = await r.evaluate(() => {
      const me = document.querySelector(".talk-turn.me").getBoundingClientRect();
      const them = document.querySelector(".talk-turn.them").getBoundingClientRect();
      return { me: me.left, them: them.left };
    });
    if (!(sides.me < sides.them)) fail("right to left: your own lines should sit on the left");
    await r.waitForTimeout(250);
    await r.screenshot({ path: OUT + "saved-recovery-rtl-320x568.png" });
    await rctx.close();
  }

  step("Turkish, the smallest phone: the longer words still fit");
  {
    const tctx = await phone({ locale: "tr-TR", viewport: { width: 320, height: 568 } });
    const tp = await tctx.newPage();
    await prepare(tp, "tr");
    await tp.goto(BASE + "/profile");
    await writeTalks(tp, seed(Date.now()));
    await tp.reload();
    const g = await openGroup(tp);
    await g.locator(".talk-row").first().waitFor();
    await fits(tp, "details.pgroup[open]", "the Turkish list at 320x568");
    await g.locator(".talk-row.draft").first().click();
    await tp.getByRole("dialog").waitFor();
    await tp.getByRole("button", { name: "Bu konuşmayı sakla" }).waitFor();
    await fits(tp, ".talk-sheet", "a Turkish recovery copy at 320x568");
    await tp.waitForTimeout(250);
    await tp.screenshot({ path: OUT + "saved-recovery-tr-320x568.png" });
    await tp.getByRole("button", { name: "Sil", exact: true }).click();
    await tp.getByRole("button", { name: "Kalıcı olarak sil" }).waitFor();
    await fits(tp, ".talk-sheet", "the Turkish delete question at 320x568");
    await tctx.close();
  }

  step("Continue conversation takes an unfinished In person conversation back to In person");
  await group.locator(".talk-row.draft").first().click();
  await p.getByRole("dialog", { name: "In person" }).getByRole("button", { name: "Continue conversation" }).click();
  await p.waitForURL(/\/talk/);
  await p.goto(BASE + "/profile");
  const group2 = await openGroup(p);
  await group2.locator(".talk-row").first().waitFor();

  step("Delete all asks on the page (no browser box), with a way back; then the list is empty and says so");
  await group2.getByRole("button", { name: "Delete all saved conversations" }).click();
  await group2.getByText("Delete every saved conversation from this phone?").waitFor();
  await fits(p, "details.pgroup[open]", "the delete-all question");
  await group2.getByRole("button", { name: "Cancel" }).click();
  if (!(await readTalks(p)).length) fail("Cancel should delete nothing");
  await group2.getByRole("button", { name: "Delete all saved conversations" }).click();
  await group2.getByRole("button", { name: "Delete for good" }).click();
  await group2.getByText("Nothing saved yet. Your next call or In person conversation will appear here.").waitFor();
  if ((await readTalks(p)).length) fail("Delete for good should empty the phone's store");
  if (await group2.locator(".talk-row").count()) fail("the list should be empty");
  await group2.evaluate((el) => el.scrollIntoView({ block: "start" }));
  await p.screenshot({ path: OUT + "saved-empty-390x844.png" });
  await ctx.close();

  // ================================================================================== 2. the chat in a call
  step("A real call between two phones");
  const actx = await phone();
  const a = await actx.newPage();
  const b = await (await phone()).newPage();
  await prepare(a, "A");
  await prepare(b, "B");
  // Count every time the page asks for the camera or microphone: opening the chat must not.
  await a.addInitScript(() => {
    window.__asks = 0;
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (c) => (window.__asks++, real(c));
  });
  for (const [pg, n, g] of [[a, "Max", "m"], [b, "Ayşe", "f"]]) {
    await pg.goto(BASE);
    await pg.evaluate(([n, g]) => { localStorage.setItem("talk.name", n); localStorage.setItem("talk.gender", g); }, [n, g]);
  }
  await a.goto(BASE);
  await a.getByRole("button", { name: "Start a call" }).click();
  await a.waitForURL(/\/r\//);
  const url = a.url();
  await a.getByRole("button", { name: /Join with video/ }).first().click();
  await a.getByText("Waiting for them to join").waitFor({ timeout: 15000 });
  // Still alone: the chat shows your own picture; the other person joins the tile when they arrive.
  await a.locator(".self video").waitFor();
  await a.locator(".controls").getByRole("button", { name: "Open chat" }).click();
  await a.locator(".chat-pip .you video").waitFor();
  if (await a.locator(".chat-pip .them").count()) fail("alone, the tile should show only you");
  await b.goto(url);
  await b.getByRole("button", { name: /Join with video/ }).first().click();
  await b.locator(".call").waitFor({ timeout: 15000 });
  await a.locator(".chat-pip .them").waitFor({ timeout: 30000 });
  await a.waitForTimeout(300);
  const joined = await a.evaluate(() => {
    const r = document.querySelector(".chat-pip").getBoundingClientRect();
    return { right: r.right, W: window.innerWidth, visible: getComputedStyle(document.querySelector(".chat-pip")).visibility };
  });
  if (joined.visible !== "visible" || joined.right > joined.W) fail("when the other person arrives the tile should grow inwards and stay on screen");
  await a.getByRole("button", { name: "Close", exact: true }).click();
  await a.locator(".sheet").waitFor({ state: "detached" });
  const frames = (pg, sel) => pg.evaluate((sel) => document.querySelector(sel)?.getVideoPlaybackQuality?.().totalVideoFrames ?? 0, sel);
  await a.waitForFunction(() => (document.querySelector("video.remote")?.getVideoPlaybackQuality?.().totalVideoFrames ?? 0) > 5, null, { timeout: 30000 });
  await a.locator(".self video").waitFor();
  // A few things said, so the chat has lines in it.
  await a.waitForFunction(() => document.querySelectorAll(".cap").length > 0, null, { timeout: 30000 });
  await a.waitForTimeout(6000);

  /** Everything about the call that opening and closing the chat must leave alone. */
  const callState = () =>
    a.evaluate(() => {
      const self = document.querySelector(".self");
      const r = self.getBoundingClientRect();
      const remote = document.querySelector("video.remote");
      return {
        self: `${self.className.replace(/\s+/g, " ").trim()} @ ${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}x${Math.round(r.height)}`,
        remoteStream: remote.srcObject?.id,
        remoteTracks: remote.srcObject?.getTracks().map((t) => `${t.kind}:${t.id}:${t.readyState}`).join(","),
        selfStream: document.querySelector(".self video").srcObject?.id,
        asks: window.__asks,
        controls: document.querySelectorAll(".controls .ctrl").length,
      };
    });
  const before = await callState();
  const framesBefore = await frames(a, "video.remote");

  /** Where the tile is, and what is around it. */
  const pipState = () =>
    a.evaluate(() => {
      const box = (el) => {
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
      };
      const pip = document.querySelector(".chat-pip");
      if (!pip) return null;
      const r = box(pip);
      const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const vids = [...pip.querySelectorAll("video")];
      return {
        pip: r,
        visible: getComputedStyle(pip).visibility === "visible",
        onTop: !!at?.closest(".chat-pip"),
        tiles: [...pip.querySelectorAll(".chat-pip-tile")].map((t) => t.className.replace("chat-pip-tile", "").trim()),
        playing: vids.map((v) => !v.paused && v.videoWidth > 0 && v.muted),
        sameThem: pip.querySelector(".them video")?.srcObject === document.querySelector("video.remote").srcObject,
        sameSelf: pip.querySelector(".you video")?.srcObject === document.querySelector(".self video")?.srcObject,
        head: box(document.querySelector(".sheet-head")),
        foot: box(document.querySelector(".sheet-foot")),
        row: box(document.querySelector(".type-row")),
        firstLine: document.querySelector(".tline") ? box(document.querySelector(".tline")) : null,
        W: window.innerWidth,
        H: window.innerHeight,
        sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    });
  /** The tile is in view, above the sheet, between the chat's header and its text box. */
  const checkPip = async (label) => {
    const s = await pipState();
    if (!s || !s.visible) fail(`${label}: the video tile should be on screen`);
    if (!s.onTop) fail(`${label}: the video tile should be above the chat sheet`);
    if (s.pip.top < s.head.bottom - 1) fail(`${label}: the tile covers the chat's header (${Math.round(s.pip.top)} < ${Math.round(s.head.bottom)})`);
    if (s.pip.bottom > s.foot.top + 1 || s.pip.bottom > s.row.top + 1) fail(`${label}: the tile sits on the text box (${Math.round(s.pip.bottom)} > ${Math.round(s.foot.top)})`);
    if (s.pip.left < -1 || s.pip.right > s.W + 1 || s.sideways) fail(`${label}: the tile reaches past the side of the screen`);
    return s;
  };
  const dragPip = async (dx, dy) => {
    const s = await pipState();
    const x = s.pip.left + s.pip.width / 2, y = s.pip.top + s.pip.height / 2;
    await a.mouse.move(x, y);
    await a.mouse.down();
    await a.mouse.move(x + dx / 2, y + dy / 2, { steps: 6 });
    await a.mouse.move(x + dx, y + dy, { steps: 6 });
    await a.mouse.up();
    await a.waitForTimeout(150);
  };

  step("Open the chat: the other person and you stay in view in a small tile above the sheet");
  await a.locator(".controls").getByRole("button", { name: "Open chat" }).click();
  await a.getByRole("heading", { name: "Chat" }).waitFor();
  await a.locator(".chat-pip").waitFor();
  await a.waitForFunction(() => [...document.querySelectorAll(".chat-pip video")].every((v) => v.videoWidth > 0 && !v.paused), null, { timeout: 10000 });
  let s = await checkPip("chat open");
  if (s.tiles.join("|") !== "them|you") fail("the tile should show the other person, then you: " + s.tiles.join(" | "));
  if (!s.playing.every(Boolean)) fail("both pictures should be playing, silently");
  if (!s.sameThem || !s.sameSelf) fail("the tile should show the very same streams the call screen plays");
  if (s.pip.left + s.pip.width / 2 < s.W / 2) fail("the tile should start on the right");
  if (s.pip.top - s.head.bottom > 20) fail("the tile should start just under the chat's header");
  if (s.firstLine && s.firstLine.top < s.pip.bottom - 1 && (await a.locator(".sheet-body").evaluate((el) => el.scrollTop)) === 0) fail("the first message should start below the tile, not behind it");
  const pipFramesA = await frames(a, ".chat-pip .them video");
  await a.waitForTimeout(1200);
  if ((await frames(a, ".chat-pip .them video")) <= pipFramesA) fail("the other person's picture in the tile should be moving");
  if ((await callState()).asks !== before.asks) fail("opening the chat must not ask for the camera or microphone again");
  await a.waitForTimeout(300);
  await a.screenshot({ path: OUT + "chat-pip-upright.png" });

  step("Typing and scrolling still work with the tile there");
  await a.getByPlaceholder("Type a message…").fill("see you at seven");
  await a.getByRole("button", { name: "Send", exact: true }).click();
  await a.waitForFunction(() => [...document.querySelectorAll(".tline.me p")].some((e) => e.textContent.includes("see you at seven")), null, { timeout: 10000 });
  await b.waitForFunction(() => [...document.querySelectorAll(".cap")].some((e) => e.textContent.includes("see you at seven")), null, { timeout: 15000 });
  // Enough lines to scroll: wait for the call's own captions to add up, then scroll by wheel.
  for (let i = 0; i < 3; i++) {
    await a.waitForTimeout(1100);
    await a.getByPlaceholder("Type a message…").fill(`and another line ${i + 1}, long enough to take up some room in the chat`);
    await a.getByRole("button", { name: "Send", exact: true }).click();
  }
  await a.waitForFunction(() => { const el = document.querySelector(".sheet-body"); return el.scrollHeight > el.clientHeight + 40; }, null, { timeout: 40000 });
  const scrolled = await a.locator(".sheet-body").evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    const end = el.scrollTop;
    el.scrollTop = 0;
    return { end, top: el.scrollTop };
  });
  if (!(scrolled.end > 0 && scrolled.top === 0)) fail("the messages should scroll under the tile");
  await checkPip("after typing");

  step("Drag it: to the left side, lower down; it tucks against the side and stays where it is left");
  await dragPip(-260, 220);
  s = await checkPip("after dragging left and down");
  if (s.pip.left > 20) fail(`dropped on the left, it should rest against the left side (left ${Math.round(s.pip.left)})`);
  if (s.pip.top - s.head.bottom < 100) fail("it should stay at the height it was left");
  await a.screenshot({ path: OUT + "chat-pip-dragged.png" });
  step("Dragged onto the text box, it stops above it");
  await dragPip(40, 900);
  s = await checkPip("after dragging onto the text box");
  if (s.foot.top - s.pip.bottom > 20) fail("dragged to the bottom, it should rest just above the text box");
  // Resting at the bottom, the newest message stops above it instead of going behind it.
  await a.waitForTimeout(1100);
  await a.getByPlaceholder("Type a message…").fill("the newest line");
  await a.getByRole("button", { name: "Send", exact: true }).click();
  await a.waitForFunction(() => [...document.querySelectorAll(".tline.me p")].some((e) => e.textContent.includes("the newest line")), null, { timeout: 10000 });
  await a.waitForTimeout(300);
  const newest = await a.evaluate(() => {
    const lines = [...document.querySelectorAll(".tline")];
    return { line: lines[lines.length - 1].getBoundingClientRect().bottom, pip: document.querySelector(".chat-pip").getBoundingClientRect().top };
  });
  if (newest.line > newest.pip + 1) fail(`resting at the bottom, the tile hides the newest message (${Math.round(newest.line)} > ${Math.round(newest.pip)})`);
  await a.screenshot({ path: OUT + "chat-pip-bottom.png" });
  step("A tap makes it bigger, another tap small again");
  const small = s.pip;
  await a.locator(".chat-pip").click();
  await a.waitForTimeout(200);
  s = await checkPip("big");
  if (!(s.pip.height > small.height * 1.2)) fail("a tap should make the tile bigger");
  await a.locator(".chat-pip").click();
  await a.waitForTimeout(200);
  s = await checkPip("small again");
  if (Math.abs(s.pip.height - small.height) > 1) fail("a second tap should make it small again");
  step("Keyboard: the arrow keys move it");
  await a.locator(".chat-pip").focus();
  await a.keyboard.press("ArrowRight");
  await a.keyboard.press("ArrowUp");
  await a.keyboard.press("ArrowUp");
  await a.keyboard.press("ArrowUp");
  await a.keyboard.press("ArrowUp");
  await a.waitForTimeout(150);
  s = await checkPip("after the arrow keys");
  if (s.pip.left + s.pip.width / 2 < s.W / 2 || s.pip.top - s.head.bottom > 20) fail("the arrow keys should take it back to the top right");

  step("A keyboard taking half the screen: the tile stays between the header and the text box");
  await a.setViewportSize({ width: 390, height: 440 });
  await a.waitForTimeout(300);
  await checkPip("390x440 (keyboard up)");
  await dragPip(0, 500);
  await checkPip("390x440, dragged down");
  await a.setViewportSize({ width: 390, height: 844 });
  await a.waitForTimeout(300);
  step("The smallest phone, and a phone on its side");
  await a.setViewportSize({ width: 320, height: 568 });
  await a.waitForTimeout(300);
  await checkPip("320x568");
  await a.screenshot({ path: OUT + "chat-pip-320x568.png" });
  await a.setViewportSize({ width: 844, height: 390 });
  await a.waitForTimeout(400);
  await checkPip("844x390");
  await dragPip(-700, -200);
  s = await checkPip("844x390, dragged to the top left");
  if (s.pip.left > 20) fail("on its side, the tile should still drag to the left");
  await dragPip(700, -200);
  await checkPip("844x390, dragged back");
  await a.screenshot({ path: OUT + "chat-pip-landscape.png" });
  await a.setViewportSize({ width: 390, height: 844 });
  await a.waitForTimeout(300);

  step("Close the chat: the call is exactly as it was, and never stopped");
  await a.getByRole("button", { name: "Close", exact: true }).click();
  await a.locator(".sheet").waitFor({ state: "detached" });
  if (await a.locator(".chat-pip").count()) fail("the tile belongs to the chat: closed with it");
  await a.waitForTimeout(300);
  const after = await callState();
  for (const k of Object.keys(before)) if (before[k] !== after[k]) fail(`closing the chat changed the call (${k}): ${before[k]} -> ${after[k]}`);
  if ((await frames(a, "video.remote")) <= framesBefore + 20) fail("the main picture should have kept playing all along");
  await a.screenshot({ path: OUT + "chat-closed.png" });

  step("Their camera off: their picture or initials in the tile, as on the main screen");
  await a.locator(".controls").getByRole("button", { name: "Open chat" }).click();
  await a.locator(".chat-pip").waitFor();
  await b.locator(".call").dispatchEvent("mousemove");
  await b.getByRole("button", { name: "Turn camera off" }).click();
  await a.locator(".chat-pip .them .chat-pip-avatar").waitFor({ timeout: 15000 });
  if (await a.locator(".chat-pip .them video").count()) fail("with their camera off the tile should show their picture, not a frozen video");
  if ((await a.locator(".chat-pip .them .chat-pip-avatar").innerText()).trim() !== "A") fail("no photo: their initial");
  await checkPip("their camera off");
  await a.waitForTimeout(500);
  await a.screenshot({ path: OUT + "chat-pip-their-camera-off.png" });
  await b.getByRole("button", { name: "Turn camera on" }).click();
  await a.locator(".chat-pip .them video").waitFor({ timeout: 15000 });

  step("People who turn animations off: the sheet does not slide, the tile still works");
  await a.getByRole("button", { name: "Close", exact: true }).click();
  await a.locator(".sheet").waitFor({ state: "detached" });
  await a.emulateMedia({ reducedMotion: "reduce" });
  await a.locator(".controls").getByRole("button", { name: "Open chat" }).click();
  await a.locator(".chat-pip").waitFor();
  const anim = await a.evaluate(() => parseFloat(getComputedStyle(document.querySelector(".sheet")).animationDuration));
  if (anim > 0.01) fail("with animations off the sheet should not slide in");
  await checkPip("animations off");
  await a.emulateMedia({ reducedMotion: "no-preference" });
  await a.getByRole("button", { name: "Close", exact: true }).click();
  await a.locator(".sheet").waitFor({ state: "detached" });

  step("Your own camera off: only the other person in the tile");
  await a.locator(".call").dispatchEvent("mousemove");
  await a.getByRole("button", { name: "Turn camera off" }).click();
  await a.locator(".self").waitFor({ state: "detached" });
  await a.locator(".controls").getByRole("button", { name: "Open chat" }).click();
  await a.locator(".chat-pip").waitFor();
  s = await checkPip("own camera off");
  if (s.tiles.join("|") !== "them") fail("with your camera off the tile should show only the other person: " + s.tiles.join(" | "));
  await a.getByRole("button", { name: "Close", exact: true }).click();

  step("A group call: the tile shows whoever is on the main screen, by name");
  {
    const g = [];
    for (const [n, gen] of [["Coach", "m"], ["Ivan", "m"], ["Leyla", "f"]]) {
      const pg = await (await phone()).newPage();
      await prepare(pg, n);
      await pg.goto(BASE);
      await pg.evaluate(([n, gen]) => { localStorage.setItem("talk.name", n); localStorage.setItem("talk.gender", gen); }, [n, gen]);
      g.push(pg);
    }
    await g[0].goto(BASE);
    await g[0].getByRole("button", { name: /Group call/ }).click();
    await g[0].waitForURL(/\/r\//);
    const groupUrl = g[0].url();
    await g[0].getByRole("button", { name: /Join with video/ }).first().click();
    await g[0].locator(".call").waitFor({ timeout: 15000 });
    for (const pg of g.slice(1)) {
      await pg.goto(groupUrl);
      await pg.getByRole("button", { name: /Join with video/ }).first().click();
      await pg.locator(".call").waitFor({ timeout: 15000 });
    }
    await g[0].waitForFunction(() => document.querySelectorAll(".people .person:not(.invite-tile)").length === 2, null, { timeout: 30000 });
    await g[0].locator(".controls").getByRole("button", { name: "Open chat" }).click();
    await g[0].locator(".chat-pip .them").waitFor({ timeout: 15000 });
    await g[0].locator(".chat-pip .chat-pip-name").waitFor({ timeout: 15000 });
    const shown = await g[0].evaluate(() => ({ tile: document.querySelector(".chat-pip .chat-pip-name").textContent.trim(), stage: document.querySelector(".people .person.active .person-name")?.textContent.trim() }));
    if (!shown.tile || shown.tile !== shown.stage) fail(`the tile should name whoever is on the main screen (tile ${shown.tile}, main screen ${shown.stage})`);
    console.log("  on the main screen and in the tile:", shown.tile);
    await g[0].waitForFunction(() => { const v = document.querySelector(".chat-pip .you video"); return !!v && v.videoWidth > 0 && !v.paused; }, null, { timeout: 15000 });
    await g[0].waitForTimeout(600);
    await g[0].screenshot({ path: OUT + "chat-pip-group.png" });
  }

  console.log("\nOK: saved conversations and the chat's video tile");
} catch (e) {
  console.error("\nFAILED:", e.message);
  process.exitCode = 1;
} finally {
  await browser.close();
}
