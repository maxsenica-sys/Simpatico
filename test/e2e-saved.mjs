// Two screens, checked upright and on its side from the smallest phone up:
//  1. Saved conversations (Me page): the list, a conversation opened, and every action on it
//     (save as a file, copy, keep, delete in two steps with a way back, delete everything); and
//     swiping a row to delete it, with real touches: the red Delete behind the row, Undo, a long
//     swipe, the page still scrolling up and down, right to left the other way.
//  2. The chat during a real two-person call: the call's video stays in a small tile in a corner
//     of the messages (top or bottom), can be dragged to another corner, never sits on the text
//     box or on a message, and the call itself is untouched.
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

/**
 * A finger on the screen: real touches sent through the browser, so its own scrolling and the
 * page's touch-action take part (a mouse drag would prove nothing about either).
 */
const finger = async (page) => {
  const cdp = await page.context().newCDPSession(page);
  const send = (type, x, y) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x: Math.round(x), y: Math.round(y), id: 1 }] });
  return {
    /** Down at one point, across to another in small movements, and (unless `hold`) up. */
    async drag(x0, y0, x1, y1, { hold = false, steps = 12 } = {}) {
      await send("touchStart", x0, y0);
      for (let i = 1; i <= steps; i++) {
        await page.waitForTimeout(16);
        await send("touchMove", x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps);
      }
      if (!hold) await send("touchEnd");
    },
    up: () => send("touchEnd"),
    async tap(x, y) {
      await send("touchStart", x, y);
      await page.waitForTimeout(40);
      await send("touchEnd");
    },
  };
};
/** A row of the list, brought to the middle of the screen: where it is, to put a finger on it. */
const rowBox = async (page, item) => {
  await item.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(120);
  const b = await item.boundingBox();
  return { ...b, midY: b.y + b.height / 2 };
};
/** How one row stands: slid aside or not, and where its Delete is. Distances are from the row's own edges. */
const itemState = (item) =>
  item.evaluate((li) => {
    const box = li.getBoundingClientRect();
    const row = li.querySelector(".talk-row").getBoundingClientRect();
    const del = li.querySelector(".talk-del");
    const word = li.querySelector(".talk-del-in").getBoundingClientRect();
    return {
      open: li.classList.contains("open"),
      full: li.hasAttribute("data-full"),
      shift: Math.round(row.left - box.left),
      delShown: getComputedStyle(del).visibility === "visible",
      red: getComputedStyle(del).backgroundColor,
      width: box.width,
      word: { fromLeft: word.left - box.left, fromRight: box.right - word.right, width: word.width, height: word.height, x: word.left + word.width / 2, y: word.top + word.height / 2 },
      rowLeft: row.left,
      rowRight: row.right,
      wordLeft: word.left,
      wordRight: word.right,
      still: parseFloat(getComputedStyle(li.querySelector(".talk-row")).transitionDuration) < 0.01,
    };
  });
/** Swipe a row a short way towards the start of the line (left, or right when `rtl`) and let go: it should stay open. */
const swipeOpen = async (page, touch, item, rtl = false) => {
  const b = await rowBox(page, item);
  if (rtl) await touch.drag(b.x + 30, b.midY, b.x + 150, b.midY);
  else await touch.drag(b.x + b.width - 30, b.midY, b.x + b.width - 150, b.midY);
  await page.waitForTimeout(350);
  return itemState(item);
};
const waitUntil = async (what, check, ms = 4000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  fail(what);
};
/** The Saved conversations page of Me: opened from its row on the list, unless it is open already (a reload keeps it open). */
const openGroup = async (page) => {
  const group = page.locator('.me-page[data-page="saved"]');
  await page.locator('.me-top [data-open="saved"], .me-page[data-page="saved"]').first().waitFor({ timeout: 8000 });
  if (!(await group.count())) await page.locator('.me-top [data-open="saved"]').click();
  await group.waitFor();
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
  const want = ["In person · Español", "Maximilian Alexander von Hohenzollern-Sigmaringen", "In person · Español", "Ayşe", "Leyla"];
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
  await fits(p, '.me-page[data-page="saved"]', "the list at 390x844");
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
    await fits(p, '.me-page[data-page="saved"]', `the list at ${name}`);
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
  if (!(await p.evaluate(() => !!document.activeElement?.closest(".talks")))) fail("after deleting, focus should be back in the list");

  // ---------------------------------------------------------------------------------- swipe to delete
  {
  const touch = await finger(p);
  const item = (text) => group.locator(".talk-item").filter({ hasText: text }).first();
  const order = () => group.locator(".talk-row b").evaluateAll((els) => els.map((e) => e.textContent));
  const stored = async (id) => (await readTalks(p)).find((t) => t.id === id);
  const noSheet = async (why) => {
    if (await p.locator(".talk-sheet").count()) fail(why);
  };
  const going = () => p.evaluate(() => localStorage.getItem("talk.saved.going"));

  step("A plain tap with a finger still opens the conversation; the Delete behind a row is out of reach until it is swiped");
  if (await group.locator(".talk-del").evaluateAll((els) => els.some((e) => getComputedStyle(e).visibility !== "hidden"))) fail("at rest no Delete should be showing, or reachable with Tab or a screen reader");
  let b = await rowBox(p, item("Tomás"));
  await touch.tap(b.x + b.width / 2, b.midY);
  const tsheet = p.getByRole("dialog", { name: "Tomás" });
  await tsheet.waitFor();
  await tsheet.getByRole("button", { name: "Close" }).tap();
  await tsheet.waitFor({ state: "detached" });

  step("Swiping a row left slides it with the finger and shows a red Delete behind it; let go and it stays open");
  b = await rowBox(p, item("Tomás"));
  await touch.drag(b.x + b.width - 30, b.midY, b.x + b.width - 150, b.midY, { hold: true });
  let st = await itemState(item("Tomás"));
  if (Math.abs(st.shift + 120) > 12) fail(`the row should follow the finger (moved 120 to the left), is at ${st.shift}`);
  if (!st.delShown) fail("Delete should show behind the row while it is being swiped");
  await touch.up();
  await p.waitForTimeout(350);
  st = await itemState(item("Tomás"));
  if (!st.open) fail("let go past a short way, the row should stay open");
  if (Math.abs(st.shift + st.word.width) > 1) fail(`an open row should stand aside by the width of Delete (${Math.round(st.word.width)}), stands at ${st.shift}`);
  if (st.rowRight > st.wordLeft + 1 || st.word.fromRight < -1) fail("Delete should be wholly in view beside the open row");
  if (st.word.width < 44 || st.word.height < 44) fail(`Delete is too small to tap (${Math.round(st.word.width)}x${Math.round(st.word.height)})`);
  if (!/^rgb\((2[0-9]{2}), (\d{1,2}), (\d{1,2})\)$/.test(st.red)) fail("Delete should be red: " + st.red);
  if ((await group.getByRole("button", { name: "Delete: Tomás" }).count()) !== 1) fail("the open row's Delete should be a button that says what it deletes");
  await noSheet("a swipe should not open the conversation");
  if (await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) fail("an open row should not make the page scroll sideways");
  await p.screenshot({ path: OUT + "swipe-open.png" });

  step("Only one row open at a time; a tap on another row, on the row itself or anywhere else closes it, and so does swiping back");
  st = await swipeOpen(p, touch, item("Wei"));
  if (!st.open) fail("the second row should open");
  if ((await itemState(item("Tomás"))).open) fail("opening a second row should close the first");
  if ((await group.locator(".talk-item.open").count()) !== 1) fail("only one row may be open");
  // A tap on another row only closes the open one: it opens nothing.
  b = await rowBox(p, item("Tomás"));
  await touch.tap(b.x + b.width / 2, b.midY);
  await p.waitForTimeout(350);
  if (await group.locator(".talk-item.open").count()) fail("a tap on another row should close the open one");
  await noSheet("the tap that closes an open row should not open a conversation");
  // A tap on the open row's own visible part.
  st = await swipeOpen(p, touch, item("Wei"));
  b = await rowBox(p, item("Wei"));
  await touch.tap(b.x + 40, b.midY);
  await p.waitForTimeout(350);
  if ((await itemState(item("Wei"))).open) fail("a tap on the open row should close it");
  await noSheet("closing a row with a tap should not open it");
  // Anywhere else on the page.
  await swipeOpen(p, touch, item("Wei"));
  const hint = group.locator("p.muted").first();
  const hb = await rowBox(p, hint);
  if (!(await itemState(item("Wei"))).open) fail("scrolling the page by itself should leave the row as it is");
  await touch.tap(hb.x + hb.width / 2, hb.midY);
  await p.waitForTimeout(350);
  if ((await itemState(item("Wei"))).open) fail("a tap elsewhere on the page should close the open row");
  // Swiping it back.
  await swipeOpen(p, touch, item("Wei"));
  b = await rowBox(p, item("Wei"));
  await touch.drag(b.x + 40, b.midY, b.x + 150, b.midY);
  await p.waitForTimeout(350);
  st = await itemState(item("Wei"));
  if (st.open || st.shift !== 0) fail("swiping an open row back should close it");
  // The other way does nothing on a closed row.
  await touch.drag(b.x + 40, b.midY, b.x + 180, b.midY);
  await p.waitForTimeout(350);
  st = await itemState(item("Wei"));
  if (st.open || st.shift !== 0) fail("swiping a closed row to the right should do nothing");
  await noSheet("a swipe the wrong way should open nothing");

  step("Up and down still scrolls the page: a finger moving vertically never grabs a row");
  // The Saved conversations page is short on a tall phone: give it room below to scroll into.
  await group.evaluate((el) => (el.style.paddingBottom = "900px"));
  for (const [dx, name] of [[8, "straight"], [-70, "slanted"]]) {
    b = await rowBox(p, item("Ayşe"));
    const from = await p.evaluate(() => ({ y: window.scrollY, room: document.documentElement.scrollHeight - window.innerHeight - window.scrollY }));
    // Whichever way the page has room to move.
    const dy = from.room > 220 ? -200 : 200;
    await touch.drag(b.x + b.width / 2, b.midY, b.x + b.width / 2 + dx, b.midY + dy, { steps: 14 });
    await p.waitForTimeout(500);
    const moved = (await p.evaluate(() => window.scrollY)) - from.y;
    console.log(`  a ${name} drag of ${dy}px over a row scrolled the page by ${Math.round(moved)}px`);
    if (!(Math.abs(moved) > 100 && Math.sign(moved) === -Math.sign(dy))) fail(`a ${name} vertical drag over a row should scroll the page (scrolled ${Math.round(moved)})`);
    st = await itemState(item("Ayşe"));
    if (st.open || st.shift !== 0 || (await group.locator(".talk-item.open, .talk-item[data-drag]").count())) fail(`a ${name} vertical drag should not move a row`);
    await noSheet("scrolling should not open a conversation");
  }
  await group.evaluate((el) => (el.style.paddingBottom = ""));

  step("Tapping Delete takes the row out of the list at once, with Undo; nothing is thrown away yet");
  const before = await order();
  const tomas = JSON.stringify(await stored("call-more-1"));
  st = await swipeOpen(p, touch, item("Tomás"));
  await touch.tap(st.word.x, st.word.y);
  const undoBar = p.locator(".undo-bar");
  await undoBar.getByText("Conversation deleted").waitFor();
  await waitUntil("the deleted row should leave the list", async () => !(await order()).includes("Tomás"));
  if ((await order()).join("|") !== before.filter((x) => x !== "Tomás").join("|")) fail("only the deleted row should leave the list: " + (await order()).join(" | "));
  if (JSON.stringify(await stored("call-more-1")) !== tomas) fail("while Undo is on offer the conversation must still be on the phone, untouched");
  if ((await going()) !== '["call-more-1"]') fail("the pending delete should be written down so a closed page cannot forget it: " + (await going()));
  await noSheet("Delete from a swipe should not open the conversation");
  const place = await p.evaluate(() => {
    const r = (sel) => document.querySelector(sel).getBoundingClientRect();
    const bar = r(".undo-bar-in"), tab = r(".tabbar"), call = r(".tab-call-circle"), btn = r(".undo-bar-in button");
    const at = document.elementFromPoint(bar.left + 20, bar.top + bar.height / 2);
    return { top: bar.top, bottom: bar.bottom, left: bar.left, right: bar.right, tabTop: Math.min(tab.top, call.top), btn: [btn.width, btn.height], onTop: !!at?.closest(".undo-bar-in"), W: window.innerWidth, live: document.querySelector(".undo-bar-in").getAttribute("role") };
  });
  if (place.bottom > place.tabTop) fail(`the Undo bar should sit above the bar at the bottom, not on it (${Math.round(place.bottom)} > ${Math.round(place.tabTop)})`);
  if (place.tabTop - place.bottom > 60) fail("the Undo bar should sit just above the bar at the bottom");
  if (place.left < 0 || place.right > place.W || !place.onTop) fail("the Undo bar should be wholly on the screen, on top");
  if (place.btn[0] < 44 || place.btn[1] < 44) fail("Undo is too small to tap: " + place.btn.join("x"));
  if (place.live !== "status") fail("the Undo bar should be announced to a screen reader");
  await p.waitForTimeout(300);
  await p.screenshot({ path: OUT + "swipe-undo.png" });

  step("Undo puts it back exactly where it was");
  await undoBar.getByRole("button", { name: "Undo" }).click();
  await undoBar.waitFor({ state: "detached" });
  await waitUntil("Undo should bring the row back", async () => (await order()).includes("Tomás"));
  if ((await order()).join("|") !== before.join("|")) fail("Undo should put the row back in the same place: " + (await order()).join(" | "));
  if (JSON.stringify(await stored("call-more-1")) !== tomas) fail("Undo should leave the conversation exactly as it was");
  if ((await going()) !== null) fail("after Undo nothing should be waiting to be deleted");
  if ((await itemState(item("Tomás"))).open) fail("the row should come back closed");

  step("Left alone, the Undo offer goes after about 6 seconds and only then is the conversation deleted");
  st = await swipeOpen(p, touch, item("Tomás"));
  await touch.tap(st.word.x, st.word.y);
  await undoBar.waitFor();
  const shownAt = Date.now();
  await p.waitForTimeout(4000);
  if (!(await undoBar.count()) || !(await stored("call-more-1"))) fail("after 4 seconds Undo should still be on offer and nothing deleted");
  await undoBar.waitFor({ state: "detached", timeout: 6000 });
  const stayed = (Date.now() - shownAt) / 1000;
  console.log(`  the Undo bar stayed ${stayed.toFixed(1)}s`);
  if (stayed < 5 || stayed > 8.5) fail(`the Undo bar should stay about 6 seconds, stayed ${stayed.toFixed(1)}`);
  await waitUntil("once the Undo offer is over the conversation should be deleted from the phone", async () => !(await stored("call-more-1")));
  if ((await going()) !== null) fail("nothing should be left waiting to be deleted");
  if ((await order()).includes("Tomás")) fail("the deleted row should stay gone");

  step("A long swipe deletes without a tap on Delete; closing the page at once still carries the delete out");
  b = await rowBox(p, item("Wei"));
  await touch.drag(b.x + b.width - 20, b.midY, b.x + b.width * 0.22, b.midY, { hold: true, steps: 16 });
  // The word takes a moment to catch up with the row's edge.
  await p.waitForTimeout(300);
  st = await itemState(item("Wei"));
  if (!st.full) fail("swiped most of the way across, the row should show it will be deleted on letting go");
  if (st.wordLeft < st.rowRight - 1 || st.wordLeft - st.rowRight > 24) fail("on a long swipe the word Delete should follow the row's edge");
  await p.screenshot({ path: OUT + "swipe-long.png" });
  await touch.up();
  await undoBar.getByText("Conversation deleted").waitFor();
  await waitUntil("a long swipe should take the row out of the list", async () => !(await order()).includes("Wei"));
  if (!(await stored("call-more-2"))) fail("a long swipe also keeps the conversation until Undo is over");
  await noSheet("a long swipe should not open the conversation");
  await p.reload();
  await openGroup(p);
  await group.locator(".talk-row").first().waitFor();
  await waitUntil("a page closed with Undo still showing should finish the delete", async () => !(await stored("call-more-2")));
  if (await undoBar.count()) fail("a reopened page should not offer Undo for what is gone");
  if ((await going()) !== null) fail("the reopened page should have nothing left waiting to be deleted");
  if (await group.locator(".talk-row").filter({ hasText: "Wei" }).count()) fail("the deleted conversation should not come back after a reload");

  step("Going to another tab of the app also carries the delete out");
  b = await rowBox(p, item("Coach Demir"));
  await touch.drag(b.x + b.width - 20, b.midY, b.x + b.width * 0.22, b.midY, { steps: 16 });
  await undoBar.waitFor();
  if (!(await stored("group-old"))) fail("still on the phone while Undo shows");
  await p.locator(".tabbar").getByRole("link", { name: "Home" }).click();
  await p.locator(".home2").waitFor();
  await undoBar.waitFor({ state: "detached" });
  await waitUntil("leaving the Me tab should finish the delete", async () => !(await stored("group-old")));
  await p.goto(BASE + "/profile");
  await openGroup(p);
  await group.locator(".talk-row").first().waitFor();
  if (await group.locator(".talk-row").filter({ hasText: "Coach Demir" }).count()) fail("the conversation deleted before leaving should be gone");

  step("The smallest phone and a phone on its side: the swipe opens with Delete wholly on the screen");
  for (const [name, W, H] of [SIZES[0], SIZES[2]]) {
    await p.setViewportSize({ width: W, height: H });
    await p.waitForTimeout(250);
    st = await swipeOpen(p, touch, item("Ayşe"));
    if (!st.open || st.rowRight > st.wordLeft + 1 || st.wordRight > W + 1) fail(`at ${name} the open row should show Delete wholly on the screen`);
    if (await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)) fail(`at ${name} an open row should not make the page scroll sideways`);
    await p.screenshot({ path: OUT + `swipe-open-${name}.png` });
    await touch.tap(st.word.x, st.word.y);
    await undoBar.waitFor();
    await p.waitForTimeout(300);
    const fit = await p.evaluate(() => {
      const r = (sel) => document.querySelector(sel).getBoundingClientRect();
      const bar = r(".undo-bar-in");
      return { left: bar.left, right: bar.right, bottom: bar.bottom, top: bar.top, tabTop: Math.min(r(".tabbar").top, r(".tab-call-circle").top), W: window.innerWidth };
    });
    if (fit.left < 0 || fit.right > fit.W || fit.top < 0 || fit.bottom > fit.tabTop) fail(`at ${name} the Undo bar should be on the screen, above the bar at the bottom`);
    await p.screenshot({ path: OUT + `swipe-undo-${name}.png` });
    await undoBar.getByRole("button", { name: "Undo" }).click();
    await undoBar.waitFor({ state: "detached" });
    await waitUntil(`at ${name} Undo should bring the row back`, async () => (await order()).includes("Ayşe"));
  }
  await p.setViewportSize({ width: 390, height: 844 });
  await p.waitForTimeout(250);

  step("People who turn animations off: nothing slides, the swipe and Undo still work");
  await p.emulateMedia({ reducedMotion: "reduce" });
  st = await swipeOpen(p, touch, item("Ayşe"));
  if (!st.open || !st.still) fail("with animations off the row should open without sliding");
  await touch.tap(st.word.x, st.word.y);
  await undoBar.waitFor();
  await undoBar.getByRole("button", { name: "Undo" }).click();
  await waitUntil("with animations off Undo should bring the row back", async () => (await order()).includes("Ayşe"));
  await p.emulateMedia({ reducedMotion: "no-preference" });
  if ((await readTalks(p)).length !== 4) fail("four conversations should be left on the phone, there are " + (await readTalks(p)).length);
  }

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
    await fits(r, '.me-page[data-page="saved"]', "the Arabic list at 320x568");
    await g.evaluate((el) => el.scrollIntoView({ block: "start" }));
    await r.screenshot({ path: OUT + "saved-list-rtl-320x568.png" });
    // Swiping is mirrored too: the row slides right, Delete shows on the left; a swipe left does nothing.
    const rt = await finger(r);
    const ri = g.locator(".talk-item").nth(2);
    let rb = await rowBox(r, ri);
    await rt.drag(rb.x + rb.width - 30, rb.midY, rb.x + rb.width - 150, rb.midY);
    await r.waitForTimeout(350);
    let rs = await itemState(ri);
    if (rs.open || rs.shift !== 0) fail("right to left: a swipe to the left should do nothing");
    rs = await swipeOpen(r, rt, ri, true);
    if (!rs.open || rs.shift <= 0) fail("right to left: a swipe to the right should open the row");
    if (Math.abs(rs.shift - rs.word.width) > 1 || rs.word.fromLeft < -1 || rs.wordRight > rs.rowLeft + 1) fail("right to left: Delete should show wholly on the left of the open row");
    if (await r.locator(".talk-sheet").count()) fail("right to left: a swipe should not open the conversation");
    await r.screenshot({ path: OUT + "swipe-open-rtl-320x568.png" });
    const rtlBefore = await g.locator(".talk-row b").evaluateAll((els) => els.map((e) => e.textContent));
    await rt.tap(rs.word.x, rs.word.y);
    const rbar = r.locator(".undo-bar");
    await rbar.getByText("تم حذف المحادثة").waitFor();
    const rfit = await r.evaluate(() => {
      const bar = document.querySelector(".undo-bar-in").getBoundingClientRect();
      const btn = document.querySelector(".undo-bar-in button").getBoundingClientRect();
      return { left: bar.left, right: bar.right, W: window.innerWidth, btnFirst: btn.left < bar.left + bar.width / 2 };
    });
    if (rfit.left < 0 || rfit.right > rfit.W) fail("right to left: the Undo bar should fit the smallest screen");
    if (!rfit.btnFirst) fail("right to left: Undo should sit at the left end of its bar");
    await r.waitForTimeout(300);
    await r.screenshot({ path: OUT + "swipe-undo-rtl-320x568.png" });
    await rbar.getByRole("button", { name: "تراجع" }).click();
    await rbar.waitFor({ state: "detached" });
    await waitUntil("right to left: Undo should bring the row back in place", async () => (await g.locator(".talk-row b").evaluateAll((els) => els.map((e) => e.textContent))).join("|") === rtlBefore.join("|"));
    // A long swipe to the right deletes.
    rb = await rowBox(r, ri);
    await rt.drag(rb.x + 20, rb.midY, rb.x + rb.width * 0.78, rb.midY, { steps: 16 });
    await rbar.waitFor();
    await rbar.getByRole("button", { name: "تراجع" }).click();
    await rbar.waitFor({ state: "detached" });
    await g.evaluate((el) => el.scrollIntoView({ block: "start" }));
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
    await fits(tp, '.me-page[data-page="saved"]', "the Turkish list at 320x568");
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
  await fits(p, '.me-page[data-page="saved"]', "the delete-all question");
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
        body: box(document.querySelector(".sheet-body")),
        W: window.innerWidth,
        H: window.innerHeight,
        sideways: document.documentElement.scrollWidth > window.innerWidth + 1,
      };
    });
  /** The tile is in view, above the sheet, between the chat's header and its text box. */
  const checkPip = async (label) => {
    let s = await pipState();
    // Just opened, the tile measures itself and takes its place within a frame or two: let it
    // (seen on a fast production build, right after its width changed with a camera going off).
    for (let i = 0; i < 10 && s?.visible && (s.pip.left < -1 || s.pip.right > s.W + 1); i++) {
      await a.waitForTimeout(100);
      s = await pipState();
    }
    if (!s || !s.visible) fail(`${label}: the video tile should be on screen`);
    if (!s.onTop) fail(`${label}: the video tile should be above the chat sheet`);
    if (s.pip.top < s.head.bottom - 1) fail(`${label}: the tile covers the chat's header (${Math.round(s.pip.top)} < ${Math.round(s.head.bottom)})`);
    if (s.pip.bottom > s.foot.top + 1 || s.pip.bottom > s.row.top + 1) fail(`${label}: the tile sits on the text box (${Math.round(s.pip.bottom)} > ${Math.round(s.foot.top)})`);
    if (s.pip.left < -1 || s.pip.right > s.W + 1 || s.sideways) fail(`${label}: the tile reaches past the side of the screen (${Math.round(s.pip.left)}..${Math.round(s.pip.right)} of ${s.W}${s.sideways ? ", and the page scrolls sideways" : ""})`);
    // In a corner, and the messages keep clear of it: they scroll beside it, never under it.
    const atTop = s.pip.top - s.head.bottom <= 20, atBottom = s.foot.top - s.pip.bottom <= 20;
    if (!atTop && !atBottom) fail(`${label}: the tile should rest in a corner, at the top or the bottom (${Math.round(s.pip.top)}..${Math.round(s.pip.bottom)})`);
    if (atTop && s.body.top < s.pip.bottom - 1) fail(`${label}: messages go under the tile at the top (${Math.round(s.body.top)} < ${Math.round(s.pip.bottom)})`);
    if (!atTop && s.body.bottom > s.pip.top + 1) fail(`${label}: messages go under the tile at the bottom (${Math.round(s.body.bottom)} > ${Math.round(s.pip.top)})`);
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
  if (!(scrolled.end > 0 && scrolled.top === 0)) fail("the messages should scroll beside the tile");
  await checkPip("after typing");

  step("Drag it: to the left side, a little lower; it settles in the nearer corner (top left)");
  await dragPip(-260, 120);
  s = await checkPip("after dragging left and a little down");
  if (s.pip.left > 20) fail(`dropped on the left, it should rest against the left side (left ${Math.round(s.pip.left)})`);
  if (s.pip.top - s.head.bottom > 20) fail("dropped in the upper half, it should settle at the top");
  await a.screenshot({ path: OUT + "chat-pip-dragged.png" });
  step("Dragged onto the text box, it settles in the bottom corner just above it");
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
