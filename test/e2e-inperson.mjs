// End-to-end: In person. One phone, two people: Home → In person → "Let them talk first" →
// their language is worked out from what they say → each half shows the other person's words
// translated, plus your own; their half is upside down (or, phone on its side, the two halves are side
// by side, each turned to face its end, controls along the top). Flip and End.
// Usage: BASE=http://localhost:3000 node test/e2e-inperson.mjs (server wired to test/mock-soniox.ts,
// whose second, fourth… sentences are "Spanish" when language identification is on)
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = process.env.BASE ?? "http://localhost:3000";
const step = (s) => console.log("•", s);
const out = (f) => fileURLToPath(new URL(`./out/${f}`, import.meta.url));
const wav = fileURLToPath(new URL("./speech.wav", import.meta.url));
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`, "--autoplay-policy=no-user-gesture-required"] });
const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "en-AU", permissions: ["microphone"] })).newPage();
const errors = [];
page.on("pageerror", (e) => {
  errors.push(e.message);
  console.log("  page error:", e.message);
});

// The caption scroll bar, when the box shows the newest words: the thumb's bottom edge should be
// the track's bottom edge (layout positions, so an upside-down half measures the same).
const barAtNewest = (p, scope) => p.evaluate((scope) => {
  const out = [];
  for (const root of document.querySelectorAll(scope)) {
    const box = root.querySelector(".captions.cap-box-scroll");
    const track = root.querySelector(".cap-track-bar");
    const thumb = track?.querySelector(".cap-thumb");
    if (!box || !thumb) continue;
    const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 3;
    out.push({ atEnd, height: box.scrollHeight, gap: Math.round(track.clientHeight - (thumb.offsetTop + thumb.offsetHeight)), track: track.clientHeight });
  }
  return out;
}, scope);
const checkBar = async (p, scope, label) => {
  let seen = 0;
  for (let i = 0; i < 30 && seen < 3; i++) {
    // Settled at the newest words: the same in two looks a moment apart (not mid-glide).
    const first = await barAtNewest(p, scope);
    await p.waitForTimeout(250);
    const second = await barAtNewest(p, scope);
    for (const [j, b] of second.entries()) {
      if (!b.atEnd || !first[j]?.atEnd || first[j].height !== b.height) continue;
      seen++;
      if (Math.abs(b.gap) > 1) throw new Error(`${label}: at the newest words the scroll bar should reach the bottom of its track, ${b.gap}px short of ${b.track}px`);
    }
    await p.waitForTimeout(600);
  }
  if (!seen) throw new Error(`${label}: never saw a full caption box at its newest words`);
  console.log(`  ${label}: scroll bar at the bottom (${seen} checks)`);
};

try {
  step("Home: Group call and In person side by side, the call card button at the top, the round Call button in the bar");
  await page.goto(BASE);
  await page.evaluate(() => {
    localStorage.setItem("talk.name", "Max");
    localStorage.setItem("talk.gender", "m");
  });
  await page.reload();
  await page.getByRole("button", { name: /In person/ }).waitFor();
  await page.locator(".card-chip").waitFor();
  await page.locator(".tabbar .tab-call").waitFor();
  await page.screenshot({ path: out("inperson-0-home.png") });

  step("In person: 'Let them talk first' is the default; Start");
  await page.getByRole("button", { name: /In person/ }).click();
  await page.waitForURL(/\/talk$/);
  await page.getByText("Talk face to face").waitFor();
  await page.screenshot({ path: out("inperson-1-setup.png") });
  await page.getByRole("button", { name: "Start" }).click();
  await page.locator(".ip-live").waitFor({ timeout: 10000 });

  step("My words show on my half; their language is worked out (Spanish) from what they say");
  await page.waitForFunction(() => /You said/.test(document.querySelector(".ip-half.me .ip-own")?.textContent ?? "") && !!document.querySelector(".ip-half.me .ip-own-list p")?.textContent.trim(), null, { timeout: 15000 });
  await page.waitForFunction(() => /Español/.test(document.querySelector(".ip-half.them .ip-lang")?.textContent ?? ""), null, { timeout: 20000 });

  step("Each half shows the other person's words translated: theirs on mine (English), mine on theirs (Spanish)");
  await page.waitForFunction(() => document.querySelector(".ip-half.me .cap")?.textContent.includes("✨") || document.querySelector(".ip-half.me .cap")?.textContent.length > 3, null, { timeout: 20000 });
  await page.waitForFunction(() => document.querySelector(".ip-half.them .cap")?.textContent.length > 3, null, { timeout: 20000 });
  const halves = await page.evaluate(() => ({
    mine: document.querySelector(".ip-half.me .cap")?.textContent,
    theirs: document.querySelector(".ip-half.them .cap")?.textContent,
    theirOwn: document.querySelector(".ip-half.them .ip-own")?.textContent,
    theirLabel: document.querySelector(".ip-half.them .ip-head")?.textContent,
    rotated: getComputedStyle(document.querySelector(".ip-half.them")).transform,
  }));
  console.log("  my half:", halves.mine, "\n  their half:", halves.theirs, "\n  their own words:", halves.theirOwn, "\n  their label:", halves.theirLabel);
  if (!/es~/.test(halves.theirOwn ?? "")) throw new Error("their half should show their own (Spanish) words");
  if (!/Dijiste/.test(halves.theirOwn ?? "")) throw new Error("their half should be labelled in Spanish");
  if (halves.rotated === "none") throw new Error("their half should be upside down");
  await page.waitForTimeout(2500);
  await page.screenshot({ path: out("inperson-2-live.png") });

  step("Text keeps well clear of the screen edges (28 px), in a panel on each half");
  const edges = await page.evaluate(() => [...document.querySelectorAll(".ip-caps")].map((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.left), Math.round(innerWidth - r.right)]; }));
  if (edges.some(([l, r]) => l < 28 || r < 28)) throw new Error("caption panels too close to the edges: " + JSON.stringify(edges));

  step("Not right?: tapping a finished caption offers it on that half (in that half's language); tapping it sends the line");
  // The server's reports (a local server keeps them in ./data, unless DATA_DIR says otherwise).
  const reportsFile = process.env.REPORTS_FILE ?? fileURLToPath(new URL("../data/reports.jsonl", import.meta.url));
  const reportCount = () => (existsSync(reportsFile) ? readFileSync(reportsFile, "utf8").trim().split("\n").filter(Boolean).length : 0);
  const reportsBefore = reportCount();
  await page.locator(".ip-half.me .cap.done").first().waitFor({ timeout: 20000 });
  await page.locator(".ip-half.me .cap.done").last().click();
  const pill = page.locator(".ip-half.me .ip-report");
  await pill.waitFor({ timeout: 3000 });
  if ((await pill.textContent()) !== "Not right?") throw new Error("my half should offer 'Not right?', got " + (await pill.textContent()));
  await page.waitForTimeout(300);
  await page.screenshot({ path: out("inperson-2b-not-right.png") });
  await pill.click();
  await page.waitForFunction(() => document.querySelector(".ip-half.me .ip-report")?.textContent === "Thanks, sent", null, { timeout: 3000 });
  for (let i = 0; i < 20 && reportCount() === reportsBefore; i++) await page.waitForTimeout(150);
  if (existsSync(reportsFile) || reportsBefore) {
    const last = JSON.parse(readFileSync(reportsFile, "utf8").trim().split("\n").at(-1));
    console.log("  reported:", JSON.stringify({ from: last.from, to: last.to, kind: last.kind }));
    if (reportCount() !== reportsBefore + 1 || last.kind !== "inperson" || !last.source || !last.translation) throw new Error("the reported line should be saved once, with both languages");
  } else console.log("  (reports file not found here: checked on screen only)");
  await page.locator(".ip-half.me .ip-report").waitFor({ state: "detached", timeout: 4000 });
  await page.locator(".ip-half.them .cap.done").last().click();
  await page.locator(".ip-half.them .ip-report").waitFor({ timeout: 3000 });
  const theirPill = await page.locator(".ip-half.them .ip-report").textContent();
  if (theirPill === "Not right?") throw new Error("their half should offer it in their language (Spanish), got " + theirPill);
  console.log("  their half offers:", theirPill);
  await page.waitForTimeout(5300);
  if (await page.locator(".ip-report").count()) throw new Error("an unused 'Not right?' should go away by itself");

  step("Their language button: the list opens on their half, in their language; pick Türkçe");
  await page.locator(".ip-half.them .ip-lang").click();
  await page.locator(".ip-half.them .ip-langs").waitFor();
  const head = await page.locator(".ip-half.them .ip-langs-head b").textContent();
  if (head !== "Tu idioma") throw new Error("their list should be titled in Spanish, got " + head);
  await page.locator(".ip-half.them .ip-lang-item", { hasText: "Türkçe" }).first().click();
  await page.waitForFunction(() => /Türkçe/.test(document.querySelector(".ip-half.them .ip-lang")?.textContent ?? ""));
  await page.waitForFunction(() => /Senin için|Söylediğin|Kendi dilinde/.test(document.querySelector(".ip-half.them")?.textContent ?? ""), null, { timeout: 5000 }).catch(() => {});

  step("Flip, then change their language again: still works, no errors");
  await page.getByRole("button", { name: "Flip" }).click();
  await page.locator(".ip-half.them .ip-lang").click();
  await page.locator(".ip-half.them .ip-lang-item", { hasText: "Español" }).first().click();
  await page.waitForFunction(() => /Español/.test(document.querySelector(".ip-half.them .ip-lang")?.textContent ?? ""));
  await page.getByRole("button", { name: "Flip" }).click();

  step("My language button: change mine (Français), then back to English");
  await page.locator(".ip-half.me .ip-lang").click();
  await page.locator(".ip-half.me .ip-lang-item", { hasText: "Français" }).first().click();
  await page.waitForFunction(() => /Français/.test(document.querySelector(".ip-half.me .ip-lang")?.textContent ?? ""));
  await page.locator(".ip-half.me .ip-lang").click();
  await page.locator(".ip-half.me .ip-lang-item", { hasText: "English" }).first().click();
  await page.waitForTimeout(3000);
  await page.screenshot({ path: out("inperson-3-after-changes.png") });
  if (errors.length) throw new Error("page errors: " + errors.join("; "));

  step("Phone turned on its side (two people side by side): two upright columns, theirs on the left, mine on the right, the controls along the top");
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(500);
  const sideways = () =>
    page.evaluate(() => {
      const box = (s) => {
        const r = document.querySelector(s).getBoundingClientRect();
        return { l: r.left, t: r.top, r: r.right, b: r.bottom };
      };
      const turn = (s) => {
        const m = new DOMMatrix(getComputedStyle(document.querySelector(s)).transform);
        return Math.round((Math.atan2(m.b, m.a) * 180) / Math.PI);
      };
      const pills = [...document.querySelectorAll(".ip-mid .pill")].map((p) => p.getBoundingClientRect());
      return {
        bar: box(".ip-mid"),
        pills: { l: Math.min(...pills.map((p) => p.left)), r: Math.max(...pills.map((p) => p.right)), b: Math.max(...pills.map((p) => p.bottom)) },
        them: box(".ip-half.them"),
        me: box(".ip-half.me"),
        capsThem: box(".ip-half.them .ip-caps"),
        capsMe: box(".ip-half.me .ip-caps"),
        ownThem: box(".ip-half.them .ip-own"),
        ownMe: box(".ip-half.me .ip-own"),
        ownScroll: [...document.querySelectorAll(".ip-own-list")].map((e) => getComputedStyle(e).overflowY),
        caps: [...document.querySelectorAll(".ip-caps")].map((e) => { const r = e.getBoundingClientRect(); return { l: r.left, t: r.top, r: r.right, b: r.bottom }; }),
        turnThem: turn(".ip-half.them"),
        turnMe: turn(".ip-half.me"),
        w: innerWidth,
        h: innerHeight,
      };
    });
  const ls = await sideways();
  console.log("  bar:", JSON.stringify(ls.bar), "| their column:", JSON.stringify(ls.them), "turned", ls.turnThem, "| my column:", JSON.stringify(ls.me), "turned", ls.turnMe);
  if (ls.bar.t > 1 || ls.bar.b > 70) throw new Error("the controls should be a thin bar along the top edge");
  if (Math.abs((ls.pills.l + ls.pills.r) / 2 - ls.w / 2) > 4) throw new Error("the controls should be centred");
  if (ls.them.r > ls.me.l + 1) throw new Error("their column should be on the left, mine on the right");
  for (const c of [ls.them, ls.me]) if (c.t < ls.bar.b - 1 || c.b > ls.h + 1 || c.r - c.l < ls.w / 2 - 4) throw new Error("each column should fill its side below the bar: " + JSON.stringify(c));
  if (ls.turnThem !== 0 || ls.turnMe !== 0) throw new Error(`both columns should be the right way up (got ${ls.turnThem} / ${ls.turnMe})`);
  if (ls.caps.some((c) => c.l < 0 || c.r > ls.w || c.t < ls.bar.b || c.b > ls.h)) throw new Error("caption panels should stay on screen: " + JSON.stringify(ls.caps));
  const even = (x, y) => Math.abs(x.t - y.t) < 1 && Math.abs(x.b - y.b) < 1 && Math.abs((x.r - x.l) - (y.r - y.l)) < 1;
  if (!even(ls.capsThem, ls.capsMe)) throw new Error("the two caption boxes should be exactly even: " + JSON.stringify([ls.capsThem, ls.capsMe]));
  if (!even(ls.ownThem, ls.ownMe)) throw new Error("the two 'said' boxes should be exactly even: " + JSON.stringify([ls.ownThem, ls.ownMe]));
  if (ls.ownScroll.some((o) => o !== "auto")) throw new Error("what each person said should scroll back");
  await page.screenshot({ path: out("inperson-4-sideways.png") });
  await page.getByRole("button", { name: "Flip" }).click();
  const lf = await sideways();
  if (lf.me.r > lf.them.l + 1 || lf.turnMe !== 0 || lf.turnThem !== 0 || lf.bar.t > 1) throw new Error("Flip on its side should swap the two sides and keep the bar at the top");
  await page.screenshot({ path: out("inperson-4-sideways-flipped.png") });
  await page.getByRole("button", { name: "Flip" }).click();

  step("Scroll bars on its side reach the bottom at the newest words");
  await checkBar(page, ".ip-half", "In person sideways");
  step("'You said' boxes on its side: three lines, both the same, following the newest words; scrolling back shows Latest, which brings them back");
  const own = await page.evaluate(() => [...document.querySelectorAll(".ip-own")].map((e) => e.getBoundingClientRect().height));
  if (Math.abs(own[0] - own[1]) > 0.5 || own[0] < 70) throw new Error("the 'You said' boxes should be equal and a little larger on its side: " + own);
  // Words keep coming in (the fake microphone loops): the box should stay at its newest line.
  const atEnd = () => page.evaluate(() => { const el = document.querySelector(".ip-half.me .ip-own-list"); return el.scrollHeight - el.scrollTop - el.clientHeight < 8; });
  await page.waitForFunction(() => { const el = document.querySelector(".ip-half.me .ip-own-list"); return el && el.scrollHeight > el.clientHeight + 10; }, null, { timeout: 30000 });
  for (let i = 0; i < 5; i++) {
    await page.waitForTimeout(1200);
    if (!(await atEnd())) throw new Error("the 'You said' box should keep to the newest words while talking");
  }
  const ownBox = page.locator(".ip-half.me .ip-own-list");
  await ownBox.hover();
  await page.mouse.wheel(0, -400);
  await page.waitForTimeout(300);
  await page.locator(".ip-half.me .ip-own-latest").waitFor({ timeout: 3000 });
  await page.waitForTimeout(2500);
  if (await atEnd()) throw new Error("scrolled back, the box should stay where the person is reading");
  await page.screenshot({ path: out("inperson-4-sideways-scrolled.png") });
  await page.locator(".ip-half.me .ip-own-latest").click();
  await page.waitForTimeout(300);
  if (!(await atEnd()) || (await page.locator(".ip-half.me .ip-own-latest").count())) throw new Error("Latest should go back to the newest words and hide");

  step("End sits a thumb's width away from the other buttons");
  const gap = await page.evaluate(() => { const p = [...document.querySelectorAll(".ip-mid .pill")]; const end = p.find((x) => x.classList.contains("end")); const prev = p[p.indexOf(end) - 1]; return end.getBoundingClientRect().left - prev.getBoundingClientRect().right; });
  if (gap < 34) throw new Error("End should be well apart from the other buttons, gap " + gap);

  // How the In person screen is laid out and drawn right now.
  const layout = (p = page) => p.evaluate(() => {
    const live = document.querySelector(".ip-live");
    const turnOf = (el) => { const m = new DOMMatrix(getComputedStyle(el).transform); return (Math.round((Math.atan2(m.b, m.a) * 180) / Math.PI) + 360) % 360; };
    const r = live.getBoundingClientRect();
    const them = document.querySelector(".ip-half.them").getBoundingClientRect();
    const me = document.querySelector(".ip-half.me").getBoundingClientRect();
    return { side: live.classList.contains("side"), live: turnOf(live), them: turnOf(document.querySelector(".ip-half.them")), box: { l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom) }, w: innerWidth, h: innerHeight,
      themBox: { l: them.left, t: them.top, r: them.right, b: them.bottom }, meBox: { l: me.left, t: me.top, r: me.right, b: me.bottom } };
  });
  const fills = (l) => Math.abs(l.box.l) <= 1 && Math.abs(l.box.t) <= 1 && Math.abs(l.box.r - l.w) <= 1 && Math.abs(l.box.b - l.h) <= 1;
  // Gravity as the phone's sensor reports it (standard signs: upright y = +9.8, top to the left x = +9.8).
  const held = (p, x, y, z = 0) => p.evaluate(([x, y, z]) => {
    for (let i = 0; i < 3; i++) setTimeout(() => window.dispatchEvent(new DeviceMotionEvent("devicemotion", { accelerationIncludingGravity: { x, y, z }, interval: 16 })), i * 200);
  }, [x, y, z]);
  const UPRIGHT = [0, 9.8], LEFT = [9.8, 0], RIGHT = [-9.8, 0], FLAT = [0.3, 0.2, 9.8];

  step("Scroll bars upright (their half upside down) reach the bottom at the newest words");
  await checkBar(page, ".ip-half", "In person upright");
  step("Rotation free (the screen turns by itself), twelve turns with Flip pressed now and then: always exactly the matching layout, never turned by us");
  for (let i = 0; i < 12; i++) {
    const sideways = i % 2 === 0;
    await held(page, ...(sideways ? LEFT : UPRIGHT));
    await page.setViewportSize(sideways ? { width: 844, height: 390 } : { width: 390, height: 844 });
    await page.waitForTimeout(1300);
    const l = await layout();
    const ok = sideways ? l.side && l.live === 0 && l.them === 0 && l.themBox.r <= l.meBox.l + 1 : !l.side && l.live === 0 && l.them === 180 && l.themBox.b <= l.meBox.t + 1;
    if (!ok || !fills(l)) throw new Error(`turn ${i + 1}: should be plain ${sideways ? "side by side" : "face to face"}, got ${JSON.stringify(l)}`);
    if (i % 3 === 1) await page.getByRole("button", { name: "Flip" }).click();
  }
  step("Lying flat after a turn keeps the layout");
  await held(page, ...FLAT);
  await page.waitForTimeout(800);
  if ((await layout()).side) throw new Error("lying flat should keep face to face");

  step("The button, phone upright: Side by side stays through sensor jitter, tilts, lying flat and turns of the phone, eight rounds, until Face to face is pressed");
  await page.getByRole("button", { name: "Side by side" }).click();
  await page.waitForTimeout(300);
  let l = await layout();
  if (!l.side || l.live !== 90 || !fills(l)) throw new Error("Side by side while upright should be drawn a quarter turn round: " + JSON.stringify(l));
  await page.screenshot({ path: out("inperson-4-button-side.png") });
  const TILT = [3.5, 8.9], TILT2 = [-3.5, 8.9];
  for (let i = 0; i < 8; i++) {
    // Held upright, small tilts both ways, flat on the table, upright again.
    for (const g of [UPRIGHT, TILT, TILT2, FLAT, UPRIGHT]) {
      await held(page, ...g);
      await page.waitForTimeout(450);
      l = await layout();
      if (!l.side || !fills(l)) throw new Error(`round ${i + 1}: Side by side should stay while the phone is upright/tilted/flat, got ${JSON.stringify(l)}`);
    }
    // Turned sideways and back (the screen turns by itself): still side by side.
    await held(page, ...(i % 2 ? RIGHT : LEFT));
    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForTimeout(900);
    l = await layout();
    if (!l.side || l.live !== 0 || !fills(l)) throw new Error(`round ${i + 1}: turned sideways, side by side plain, got ${JSON.stringify(l)}`);
    await held(page, ...UPRIGHT);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(900);
    l = await layout();
    if (!l.side || l.live !== 90 || !fills(l)) throw new Error(`round ${i + 1}: back upright, Side by side should stay (drawn turned), got ${JSON.stringify(l)}`);
  }
  await page.getByRole("button", { name: "Face to face" }).click();
  await page.waitForTimeout(300);
  l = await layout();
  if (l.side || l.live !== 0 || l.them !== 180) throw new Error("Face to face should be the plain upright layout again: " + JSON.stringify(l));
  // That handed the layout back to the phone: turning it sideways gives side by side by itself.
  await held(page, ...LEFT);
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(1000);
  if (!(await layout()).side) throw new Error("after Face to face upright, the phone leads again: sideways should be side by side");

  step("The button, phone sideways: Face to face stays (drawn turned to fit) through turns, until Side by side is pressed");
  await page.getByRole("button", { name: "Face to face" }).click();
  await page.waitForTimeout(300);
  l = await layout();
  if (l.side || (l.live !== 90 && l.live !== 270) || !fills(l)) throw new Error("Face to face while sideways should be drawn a quarter turn round: " + JSON.stringify(l));
  await page.screenshot({ path: out("inperson-4-button-face.png") });
  for (let i = 0; i < 3; i++) {
    await held(page, ...UPRIGHT);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(900);
    l = await layout();
    if (l.side || l.live !== 0 || l.them !== 180 || !fills(l)) throw new Error(`round ${i + 1}: upright, plain face to face, got ${JSON.stringify(l)}`);
    await held(page, ...LEFT);
    await page.setViewportSize({ width: 844, height: 390 });
    await page.waitForTimeout(900);
    l = await layout();
    if (l.side || !fills(l)) throw new Error(`round ${i + 1}: sideways, Face to face should stay, got ${JSON.stringify(l)}`);
  }
  await page.getByRole("button", { name: "Side by side" }).click();
  await page.waitForTimeout(300);
  l = await layout();
  if (!l.side || l.live !== 0) throw new Error("Side by side while sideways: plain side by side, got " + JSON.stringify(l));
  await held(page, ...UPRIGHT);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(1000);
  if ((await layout()).side) throw new Error("that handed the layout back to the phone: upright should be face to face");

  step("Flip turns the whole screen round; End goes home");
  await page.getByRole("button", { name: "Flip" }).click();
  if (!(await page.locator(".ip-live.flipped").count())) throw new Error("flip should turn the screen round");
  await page.getByRole("button", { name: "End" }).click();
  step("Ending with something said: a last chance to save it, and the choice to keep conversations on this phone");
  await page.getByRole("dialog", { name: "Conversation ended" }).waitFor({ timeout: 5000 });
  // For now keeping is on unless turned off (it becomes a paid extra later), so it is already kept.
  await page.getByRole("button", { name: "Save conversation" }).waitFor();
  await page.getByText("Kept on this phone").waitFor({ timeout: 3000 });
  if (!(await page.locator(".ip-end-card input[type=checkbox]").isChecked())) throw new Error("keeping should be on by default for now");
  await page.getByRole("button", { name: "Done" }).click();
  await page.waitForURL((u) => new URL(u).pathname === "/", { timeout: 5000 });
  step("The Me page lists it, with both languages on a line, and it can be deleted");
  await page.goto(BASE + "/profile");
  await page.locator('[data-open="saved"]').click();
  await page.locator(".talk-row").first().waitFor({ timeout: 5000 });
  await page.locator(".talk-row").first().click();
  const sheet = page.locator(".talk-sheet");
  await sheet.locator(".talk-turn").first().waitFor();
  const both = await sheet.locator(".talk-bubble .talk-other").count();
  console.log("  saved lines:", await sheet.locator(".talk-turn").count(), "| with both languages:", both);
  if (!both) throw new Error("a saved line should carry both languages");
  // Delete asks once more, on the same screen.
  await sheet.getByRole("button", { name: "Delete", exact: true }).click();
  await sheet.getByRole("button", { name: "Delete for good" }).click();
  await page.locator(".talk-row").waitFor({ state: "detached", timeout: 5000 });

  step("Learned from your conversations: the phone learned from the one that ended (on the phone); the Me page lists the words, × removes one, Clear forgets them");
  const learnedRaw = await page.evaluate(() => JSON.parse(localStorage.getItem("talk.learned.v1") ?? "null"));
  if (!learnedRaw?.talks?.some((t) => /^ip-/.test(t.id))) throw new Error("the ended conversation should have been learned from, on the phone");
  // The mock's lines are ordinary words echoed back (nothing to learn): give it some, as if learned.
  await page.evaluate(() => {
    const now = Date.now();
    const s = JSON.parse(localStorage.getItem("talk.learned.v1"));
    s.langs = { en: [{ w: "Bondi", n: 3, last: now }, { w: "Ezgi", n: 1, last: now }], tr: [{ w: "Kadıköy", n: 2, last: now }] };
    localStorage.setItem("talk.learned.v1", JSON.stringify(s));
  });
  // From the Me list (a reload would stay on Saved conversations, where the last step left it).
  await page.goto(BASE + "/profile");
  await page.locator('[data-open="words"]').click();
  const learnedBox = page.locator(".learned");
  await learnedBox.getByText("Learned from your conversations").waitFor({ timeout: 5000 });
  // Folded like a drop-down: closed at first, the count shows how many.
  if ((await learnedBox.locator(".chip").count()) !== 0) throw new Error("the learned list should start folded");
  await learnedBox.getByRole("button", { name: /Learned from your conversations\s*3/ }).click();
  const chips = async () => (await learnedBox.locator(".chip").allTextContents()).map((c) => c.replace(/×$/, ""));
  console.log("  learned:", (await chips()).join(", "));
  if ((await learnedBox.locator(".chip").count()) !== 3) throw new Error("all three learned words should be listed");
  if (!/^Bondi/.test((await chips())[0])) throw new Error("the most used word should come first");
  await page.screenshot({ path: out("inperson-learned.png") });
  await learnedBox.getByRole("button", { name: "Remove Ezgi" }).click();
  await page.waitForFunction(() => document.querySelectorAll(".learned .chip").length === 2);
  const afterRemove = await page.evaluate(() => JSON.parse(localStorage.getItem("talk.learned.v1")));
  if (afterRemove.langs.en.some((x) => x.w === "Ezgi") || !afterRemove.ignored.en.includes("ezgi")) throw new Error("a removed word should be gone and not learned again");
  await learnedBox.getByRole("button", { name: "Clear", exact: true }).click();
  await page.locator(".learned").waitFor({ state: "detached", timeout: 3000 });
  if (await page.evaluate(() => localStorage.getItem("talk.learned.v1"))) throw new Error("Clear should forget everything learned");

  step("Rotation locked (the screen never turns): the motion sensor leads, six times round; lying flat keeps the layout; the button works both ways");
  {
    const lp = await (await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "en-AU", permissions: ["microphone"] })).newPage();
    await lp.goto(BASE + "/talk");
    await lp.getByRole("button", { name: "Start" }).click();
    await lp.locator(".ip-live").waitFor({ timeout: 10000 });
    await held(lp, ...UPRIGHT);
    await lp.waitForTimeout(800);
    for (let i = 0; i < 6; i++) {
      const dir = i % 2 ? RIGHT : LEFT;
      await held(lp, ...dir);
      await lp.waitForTimeout(1800);
      let k = await layout(lp);
      const want = i % 2 ? 270 : 90;
      if (!k.side || k.live !== want || !fills(k)) throw new Error(`locked, round ${i + 1}: held sideways should give side by side turned ${want}, got ${JSON.stringify(k)}`);
      if (i === 0) await lp.screenshot({ path: out("inperson-4-locked-side.png") });
      // Lying flat on the table keeps it.
      await held(lp, ...FLAT);
      await lp.waitForTimeout(800);
      if (!(await layout(lp)).side) throw new Error(`locked, round ${i + 1}: lying flat should keep side by side`);
      await held(lp, ...UPRIGHT);
      await lp.waitForTimeout(900);
      k = await layout(lp);
      if (k.side || k.live !== 0 || k.them !== 180 || !fills(k)) throw new Error(`locked, round ${i + 1}: held upright should give plain face to face, got ${JSON.stringify(k)}`);
    }
    // Held sideways, the button gives face to face (for when the phone goes upright), and back.
    await held(lp, ...LEFT);
    await lp.waitForTimeout(1800);
    await lp.getByRole("button", { name: "Face to face" }).click();
    await lp.waitForTimeout(300);
    let k = await layout(lp);
    if (k.side || k.live !== 0) throw new Error("locked, button: face to face, got " + JSON.stringify(k));
    await lp.getByRole("button", { name: "Side by side" }).click();
    await lp.waitForTimeout(300);
    k = await layout(lp);
    if (!k.side || k.live !== 90) throw new Error("locked, button: side by side again, got " + JSON.stringify(k));
    await lp.close();
  }

  step("Talk again on the end card: straight back in with the same language and the earlier lines; a small button changes the language, which starts a new conversation");
  {
    const ap = await (await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "en-AU", permissions: ["microphone"] })).newPage();
    await ap.goto(BASE + "/talk");
    await ap.getByRole("button", { name: "Start" }).click();
    await ap.locator(".ip-live").waitFor({ timeout: 10000 });
    await ap.waitForFunction(() => /Español/.test(document.querySelector(".ip-half.them .ip-lang")?.textContent ?? ""), null, { timeout: 25000 });
    await ap.waitForFunction(() => document.querySelectorAll(".ip-half.me .ip-own-list p").length >= 1, null, { timeout: 20000 });
    const linesBefore = await ap.locator(".ip-half.me .ip-own-list p").count();
    await ap.getByRole("button", { name: "End" }).click();
    const card = ap.getByRole("dialog", { name: "Conversation ended" });
    await card.waitFor({ timeout: 5000 });
    const again = card.getByRole("button", { name: "Talk again" }), save = card.getByRole("button", { name: "Save conversation" });
    const [ab, sb] = [await again.boundingBox(), await save.boundingBox()];
    if (Math.abs(ab.y - sb.y) > 2 || Math.abs(ab.width - sb.width) > 2 || ab.x >= sb.x) throw new Error("Talk again and Save should sit side by side, the same size: " + JSON.stringify([ab, sb]));
    if (!/Español/.test(await card.locator(".ip-again-lang").textContent())) throw new Error("the small language button should show the language just used");
    await ap.screenshot({ path: out("inperson-again-1-card.png") });
    await again.click();
    await card.waitFor({ state: "detached", timeout: 10000 });
    if (!/Español/.test(await ap.locator(".ip-half.them .ip-lang").textContent())) throw new Error("Talk again should keep their language");
    if ((await ap.locator(".ip-half.me .ip-own-list p").count()) < linesBefore) throw new Error("Talk again with the same language should keep the earlier lines");
    await ap.waitForFunction((n) => document.querySelectorAll(".ip-half.me .ip-own-list p").length > n, linesBefore, { timeout: 25000 });
    console.log("  carried on:", linesBefore, "lines before, more after");
    await ap.getByRole("button", { name: "End" }).click();
    await card.waitFor({ timeout: 5000 });
    await card.locator(".ip-again-lang").click();
    await ap.locator(".ip-pick-over .ip-langs").waitFor();
    await ap.screenshot({ path: out("inperson-again-2-languages.png") });
    await ap.locator(".ip-pick-over .ip-lang-item", { hasText: "Türkçe" }).first().click();
    if (!/Türkçe/.test(await card.locator(".ip-again-lang").textContent())) throw new Error("the small button should show the language picked");
    await card.getByRole("button", { name: "Talk again" }).click();
    await card.waitFor({ state: "detached", timeout: 10000 });
    if (!/Türkçe/.test(await ap.locator(".ip-half.them .ip-lang").textContent())) throw new Error("the new conversation should use the language picked");
    if (await ap.locator(".ip-half.me .ip-own-list p").count()) throw new Error("another language starts a new conversation, with no earlier lines");
    await ap.waitForFunction(() => document.querySelectorAll(".ip-half.me .ip-own-list p").length >= 1, null, { timeout: 25000 });
    await ap.getByRole("button", { name: "End" }).click();
    await card.waitFor({ timeout: 5000 });
    await card.getByRole("button", { name: "Done" }).click();
    await ap.waitForURL((u) => new URL(u).pathname === "/", { timeout: 5000 });
    await ap.goto(BASE + "/profile");
    await ap.locator('[data-open="saved"]').click();
    await ap.locator(".talk-row").first().waitFor({ timeout: 5000 });
    const kept = await ap.locator(".talk-row").count();
    if (kept !== 2) throw new Error("two saved conversations expected (the carried-on one, and the new one), got " + kept);
    await ap.close();
  }

  step("Talk again on its side: the end card and the language list fit the sideways screen; ×, a tap outside and Escape close the list; the layout comes back as it was");
  {
    const lp = await (await browser.newContext({ viewport: { width: 844, height: 390 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "en-AU", permissions: ["microphone"] })).newPage();
    const inView = async (loc, what, W, H) => {
      const b = await loc.boundingBox();
      if (!b || b.x < -1 || b.y < -1 || b.x + b.width > W + 1 || b.y + b.height > H + 1) throw new Error(`${what} should be fully on screen: ${JSON.stringify(b)}`);
    };
    const talk = async () => lp.waitForFunction(() => document.querySelectorAll(".ip-half.me .ip-own-list p").length >= 1, null, { timeout: 25000 });
    await lp.goto(BASE + "/talk");
    await lp.getByRole("button", { name: "Start" }).click();
    await lp.locator(".ip-live.side").waitFor({ timeout: 10000 });
    await talk();
    await lp.getByRole("button", { name: "End" }).click();
    const card = lp.getByRole("dialog", { name: "Conversation ended" });
    await card.waitFor({ timeout: 5000 });
    for (const [name, loc] of [["the card", lp.locator(".ip-end-card")], ["Talk again", card.getByRole("button", { name: "Talk again" })], ["Save", card.getByRole("button", { name: "Save conversation" })], ["the language button", card.locator(".ip-again-lang")], ["Done", card.getByRole("button", { name: "Done" })]]) await inView(loc, name, 844, 390);
    await lp.screenshot({ path: out("inperson-again-3-side-card.png") });
    const before = await card.locator(".ip-again-lang").textContent();
    // Open the list: ×, the languages and "Let them talk first" on screen, three columns.
    await card.locator(".ip-again-lang").click();
    const list = lp.locator(".ip-pick-over .ip-langs");
    await list.waitFor();
    await inView(list, "the language list", 844, 390);
    await inView(lp.locator(".ip-pick-over .ip-langs-x"), "the × of the language list", 844, 390);
    // The list is alphabetical now (after up to three recently used): its first language is in view.
    await inView(lp.locator(".ip-pick-over .ip-lang-item:not(.ip-lang-detect)").first(), "the first language", 844, 390);
    const names = await lp.locator(".ip-pick-over .ip-langs-label").last().evaluate((label) => {
      const out = [];
      for (let el = label.nextElementSibling; el; el = el.nextElementSibling) out.push(el.querySelector("b")?.textContent ?? "");
      return out;
    });
    const sorted = [...names].sort((x, y) => x.localeCompare(y));
    if (names.length < 50 || names.join("|") !== sorted.join("|")) throw new Error("every language should be listed in alphabetical order: " + names.slice(0, 8).join(", "));
    const recentShown = await lp.locator(".ip-pick-over .ip-langs-label").count() === 2 ? await lp.locator(".ip-pick-over .ip-langs-label").first().evaluate((label) => { let n = 0; for (let el = label.nextElementSibling; el && !el.classList.contains("ip-langs-label"); el = el.nextElementSibling) n++; return n; }) : 0;
    if (recentShown > 3) throw new Error("at most three recently used languages, got " + recentShown);
    console.log("  languages:", names.length, "in alphabetical order | recently used:", recentShown);
    await lp.locator(".ip-pick-over .ip-lang-detect").waitFor();
    const cols = await lp.evaluate(() => new Set([...document.querySelectorAll(".ip-pick-over .ip-lang-item:not(.ip-lang-detect)")].slice(0, 9).map((e) => Math.round(e.getBoundingClientRect().left))).size);
    if (cols !== 3) throw new Error("on its side the languages should be in three columns, got " + cols);
    await lp.screenshot({ path: out("inperson-again-4-side-languages.png") });
    // Three ways out without choosing: ×, a tap outside, Escape. Nothing changes.
    await lp.locator(".ip-pick-over .ip-langs-x").click();
    await list.waitFor({ state: "detached" });
    await card.locator(".ip-again-lang").click();
    await list.waitFor();
    await lp.mouse.click(4, 200);
    await list.waitFor({ state: "detached" });
    await card.locator(".ip-again-lang").click();
    await list.waitFor();
    await lp.keyboard.press("Escape");
    await list.waitFor({ state: "detached" });
    if ((await card.locator(".ip-again-lang").textContent()) !== before) throw new Error("closing the list should change nothing");
    // A wrong pick can be put right: pick one, then another.
    await card.locator(".ip-again-lang").click();
    await lp.locator(".ip-pick-over .ip-lang-item", { hasText: "Français" }).first().click();
    await card.locator(".ip-again-lang").click();
    await lp.locator(".ip-pick-over .ip-lang-item", { hasText: "Türkçe" }).first().click();
    await card.getByRole("button", { name: "Talk again" }).click();
    await card.waitFor({ state: "detached", timeout: 10000 });
    let k = await layout(lp);
    if (!k.side || k.live !== 0 || !fills(k)) throw new Error("Talk again on its side should come back side by side: " + JSON.stringify(k));
    if (!/Türkçe/.test(await lp.locator(".ip-half.them .ip-lang").textContent())) throw new Error("the last language picked should be used");

    // Rotation locked (the screen stays upright), phone held sideways: the same, drawn turned; and it
    // comes back turned straight away after Talk again, before any new sensor reading.
    await lp.setViewportSize({ width: 390, height: 844 });
    await lp.goto(BASE + "/talk");
    await lp.getByRole("button", { name: "Start" }).click();
    await lp.locator(".ip-live").waitFor({ timeout: 10000 });
    await held(lp, ...UPRIGHT);
    await lp.waitForTimeout(700);
    await held(lp, ...LEFT);
    await lp.waitForTimeout(1900);
    k = await layout(lp);
    if (!k.side || k.live !== 90) throw new Error("locked and held sideways should be side by side, turned: " + JSON.stringify(k));
    await talk();
    await lp.getByRole("button", { name: "End" }).click();
    await card.waitFor({ timeout: 5000 });
    for (const [name, loc] of [["the card", lp.locator(".ip-end-card")], ["Talk again", card.getByRole("button", { name: "Talk again" })], ["Done", card.getByRole("button", { name: "Done" })]]) await inView(loc, name + " (turned)", 390, 844);
    await card.locator(".ip-again-lang").click();
    await inView(lp.locator(".ip-pick-over .ip-langs"), "the language list (turned)", 390, 844);
    await inView(lp.locator(".ip-pick-over .ip-langs-x"), "the × (turned)", 390, 844);
    await lp.screenshot({ path: out("inperson-again-5-locked-languages.png") });
    await lp.locator(".ip-pick-over .ip-langs-x").click();
    await card.getByRole("button", { name: "Talk again" }).click();
    await card.waitFor({ state: "detached", timeout: 10000 });
    k = await layout(lp);
    if (!k.side || k.live !== 90 || !fills(k)) throw new Error("Talk again with rotation locked should come back turned side by side at once: " + JSON.stringify(k));

    // Chosen with the button (phone upright), and flipped: both come back after Talk again.
    await lp.goto(BASE + "/talk");
    await lp.getByRole("button", { name: "Start" }).click();
    await lp.locator(".ip-live").waitFor({ timeout: 10000 });
    await lp.getByRole("button", { name: "Side by side" }).click();
    await lp.getByRole("button", { name: "Flip" }).click();
    await talk();
    await lp.getByRole("button", { name: "End" }).click();
    await card.waitFor({ timeout: 5000 });
    await card.getByRole("button", { name: "Talk again" }).click();
    await card.waitFor({ state: "detached", timeout: 10000 });
    k = await layout(lp);
    if (!k.side || !(await lp.locator(".ip-live.flipped").count())) throw new Error("the Side by side choice and Flip should come back after Talk again: " + JSON.stringify(k));
    // A conversation started from the setup screen starts plain again.
    await lp.goto(BASE + "/talk");
    await lp.getByRole("button", { name: "Start" }).click();
    await lp.locator(".ip-live").waitFor({ timeout: 10000 });
    k = await layout(lp);
    if (k.side || (await lp.locator(".ip-live.flipped").count())) throw new Error("a new conversation from the setup screen should start plain: " + JSON.stringify(k));
    await lp.close();
  }

  // ---------------------------------------------------------------- nothing gets lost
  const fresh = async (init) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "en-AU", permissions: ["microphone"] });
    if (init) await ctx.addInitScript(init);
    const p = await ctx.newPage();
    await p.goto(BASE);
    await p.evaluate(() => {
      localStorage.setItem("talk.name", "Max");
      localStorage.setItem("talk.gender", "m");
      localStorage.setItem("talk.keep", "0"); // these scenarios are about people who have keeping off
      sessionStorage.setItem("talk.splash", "1");
    });
    return p;
  };
  const talkABit = async (p) => {
    await p.goto(BASE + "/talk");
    await p.getByRole("button", { name: "Start" }).click();
    await p.locator(".ip-live").waitFor({ timeout: 10000 });
    await p.waitForFunction(() => document.querySelector(".ip-half.me .cap")?.textContent.length > 3 && document.querySelector(".ip-half.them .cap")?.textContent.length > 3, null, { timeout: 30000 });
    await p.waitForTimeout(1500);
  };

  step("The app dies mid-conversation (battery, crash, swiped away), keeping never turned on: the words are still on the phone");
  const crash = await fresh();
  await talkABit(crash);
  // No End, no goodbye: the page is simply gone.
  await crash.goto("about:blank");
  await crash.goto(BASE);
  await crash.getByText("Your last conversation was not saved").waitFor({ timeout: 15000 });
  await crash.screenshot({ path: out("inperson-5-unsaved-banner.png") });
  await crash.getByRole("button", { name: "Keep it" }).click();
  await crash.getByText("Kept on this phone").waitFor({ timeout: 3000 });
  await crash.goto(BASE + "/profile");
  await crash.locator('[data-open="saved"]').click();
  await crash.locator(".talk-row:not(.draft)").first().click();
  await crash.locator(".talk-sheet .talk-turn").first().waitFor({ timeout: 5000 });
  const rescued = await crash.locator(".talk-sheet .talk-turn").count();
  console.log("  rescued lines:", rescued);
  if (rescued < 2) throw new Error("the crashed conversation should have been rescued with its lines");
  await crash.context().close();

  step("Ended, Done tapped without keeping: a recovery copy waits on the Me page for 2 days, with no nagging on the home screen");
  const declined = await fresh();
  await talkABit(declined);
  await declined.getByRole("button", { name: "End" }).click();
  await declined.getByText("A recovery copy stays on this phone for 2 days").waitFor({ timeout: 5000 });
  await declined.getByRole("button", { name: "Done" }).click();
  await declined.waitForURL((u) => new URL(u).pathname === "/", { timeout: 5000 });
  await declined.waitForTimeout(800);
  if (await declined.getByText("Your last conversation was not saved").count()) throw new Error("no banner after a deliberate Done");
  await declined.goto(BASE + "/profile");
  await declined.locator('[data-open="saved"]').click();
  await declined.locator(".talk-row.draft").first().waitFor({ timeout: 5000 });
  const exp = await declined.evaluate(() => new Promise((res) => { const q = indexedDB.open("simpatico", 1); q.onsuccess = () => { const g = q.result.transaction("talks").objectStore("talks").getAll(); g.onsuccess = () => res(g.result.map((t) => [t.draft, Math.round((t.expires - Date.now()) / 86400000)])); }; }));
  console.log("  recovery copies [draft, days left]:", JSON.stringify(exp));
  if (!exp.length || exp[0][0] !== true || exp[0][1] !== 2) throw new Error("a declined conversation should be a recovery copy that expires in 2 days");
  await declined.context().close();

  step("The phone's main storage is broken: the second store takes over, nothing is lost");
  const broken = await fresh(() => {
    indexedDB.open = () => {
      throw new Error("storage is broken");
    };
  });
  await talkABit(broken);
  await broken.getByRole("button", { name: "End" }).click();
  await broken.getByRole("dialog", { name: "Conversation ended" }).waitFor({ timeout: 5000 });
  const fb = await broken.evaluate(() => Object.values(JSON.parse(localStorage.getItem("talk.saved.fallback") ?? "{}")).map((t) => t.lines.length));
  console.log("  second store holds conversations with lines:", JSON.stringify(fb));
  if (!fb.length || fb[0] < 2) throw new Error("the second store should hold the conversation when the main one fails");
  if (await broken.getByText("This phone could not store the conversation").count()) throw new Error("no warning when the second store worked");
  await broken.context().close();

  step("No storage at all: a clear warning to save it as a file before leaving");
  const none = await fresh(() => {
    indexedDB.open = () => {
      throw new Error("storage is broken");
    };
    const real = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (k === "talk.saved.fallback") throw new Error("quota");
      return real.call(this, k, v);
    };
  });
  await talkABit(none);
  await none.getByRole("button", { name: "End" }).click();
  await none.getByText("This phone could not store the conversation").waitFor({ timeout: 5000 });
  await none.getByRole("button", { name: "Save conversation" }).waitFor();
  await none.context().close();

  // ---------------------------------------------------------------- away and back
  // The page's sockets and microphone tracks, a switch to "leave the app" (the page's visibility),
  // and a way to make getUserMedia fail (another app holding the microphone).
  const spy = () => {
    window.__sockets = [];
    const Real = window.WebSocket;
    window.WebSocket = class extends Real {
      constructor(url, ...a) {
        super(window.__wsFail ? "ws://localhost:1/" : url, ...a);
        window.__sockets.push(this);
      }
    };
    window.__tracks = [];
    window.__gumFail = false;
    const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      if (window.__gumFail) throw new DOMException("in use", "NotReadableError");
      const s = await gum(c);
      window.__tracks.push(...s.getTracks());
      return s;
    };
    let vis = "visible";
    Object.defineProperty(Document.prototype, "visibilityState", { get: () => vis, configurable: true });
    Object.defineProperty(Document.prototype, "hidden", { get: () => vis !== "visible", configurable: true });
    window.__setVisible = (on) => {
      vis = on ? "visible" : "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      if (on) window.dispatchEvent(new Event("pageshow"));
    };
  };
  const capIds = (p) => p.evaluate(() => [...document.querySelectorAll(".ip-half p.cap")].map((x) => x.dataset.id));
  const stored = (p) =>
    p.evaluate(
      () =>
        new Promise((res) => {
          const q = indexedDB.open("simpatico", 1);
          q.onsuccess = () => {
            const g = q.result.transaction("talks").objectStore("talks").getAll();
            g.onsuccess = () => res(g.result.map((t) => ({ id: t.id, lines: t.lines.length, open: !!t.open, langs: t.langs, said: t.lines.map((l) => l.said ?? "") })));
          };
        }),
    );
  /** New captions after `before`, with every one of `before` still there, in order before them. */
  const appended = (p, before, ms = 30000) =>
    p.waitForFunction(
      (old) => {
        const ids = [...document.querySelectorAll(".ip-half p.cap")].map((x) => x.dataset.id);
        const at = old.map((id) => ids.indexOf(id));
        if (at.some((i) => i < 0)) return false;
        const last = Math.max(-1, ...at);
        return ids.slice(last + 1).some((id) => !old.includes(id));
      },
      before,
      { timeout: ms },
    );

  step("Away from the app: iOS ended the microphone and left a dead connection looking open; back in the app it carries on by itself");
  const away = await fresh(spy);
  await talkABit(away);
  const before = await capIds(away);
  const socketsBefore = await away.evaluate(() => window.__sockets.length);
  await away.evaluate(() => {
    window.__setVisible(false);
    // The connection looks open but nothing gets through, either way.
    const ws = window.__sockets.at(-1);
    ws.send = () => {};
    ws.onmessage = null;
    for (const t of window.__tracks) t.stop();
  });
  await away.waitForTimeout(3000);
  await away.evaluate(() => window.__setVisible(true));
  await away.waitForFunction((n) => window.__sockets.length > n && window.__sockets.at(-1).readyState === 1, socketsBefore, { timeout: 15000 });
  await away.waitForFunction(() => window.__tracks.some((t) => t.readyState === "live"), null, { timeout: 15000 });
  await appended(away, before);
  if (await away.locator(".ip-stuck").count()) throw new Error("it came back by itself: no Continue button needed");
  await away.waitForFunction(() => !document.querySelector(".ip-reconnecting"), null, { timeout: 5000 });
  console.log("  captions before:", before.length, "| after:", (await capIds(away)).length, "| sockets:", await away.evaluate(() => window.__sockets.length));
  await away.screenshot({ path: out("inperson-6-back-in-app.png") });

  step("The microphone can't be had back on its own (another app has it): a clear Continue button, and one tap carries on");
  const before2 = await capIds(away);
  await away.evaluate(() => {
    window.__gumFail = true;
    window.__setVisible(false);
    for (const t of window.__tracks) t.stop();
  });
  await away.waitForTimeout(1000);
  await away.evaluate(() => window.__setVisible(true));
  await away.getByRole("alertdialog").getByRole("button", { name: "Continue" }).waitFor({ timeout: 15000 });
  await away.screenshot({ path: out("inperson-7-continue.png") });
  await away.evaluate(() => (window.__gumFail = false));
  await away.getByRole("alertdialog").getByRole("button", { name: "Continue" }).click();
  await away.locator(".ip-stuck").waitFor({ state: "detached", timeout: 10000 });
  await appended(away, before2);

  step("The connection stays down for a while: a small 'Reconnecting…' shows, and goes once it is back");
  const before3 = await capIds(away);
  await away.evaluate(() => {
    window.__wsFail = true;
    window.__sockets.at(-1).close();
  });
  await away.locator(".ip-reconnecting", { hasText: "Reconnecting…" }).waitFor({ timeout: 5000 });
  await away.screenshot({ path: out("inperson-9-reconnecting.png") });
  await away.evaluate(() => (window.__wsFail = false));
  await away.locator(".ip-reconnecting").waitFor({ state: "detached", timeout: 15000 });
  await appended(away, before3);
  const one = await stored(away);
  if (one.length !== 1) throw new Error("still one conversation after coming back: " + JSON.stringify(one));
  await away.context().close();

  step("The page is lost mid-conversation (iOS dropped it, the app was closed): the setup screen and the home screen offer to carry it on");
  const lost = await fresh();
  await talkABit(lost);
  const ctx = lost.context();
  const said = await lost.evaluate(() => [...document.querySelectorAll(".ip-half.me p.cap.done")].map((x) => x.textContent).filter(Boolean));
  // (Each line is written to the phone within a moment of changing.)
  await lost.waitForTimeout(1000);
  const was = await stored(lost);
  await lost.close();
  const back = await ctx.newPage();
  await back.goto(BASE + "/talk");
  await back.getByText("Your conversation was interrupted").waitFor({ timeout: 10000 });
  await back.getByRole("button", { name: "Continue conversation" }).waitFor();
  await back.screenshot({ path: out("inperson-8-setup-continue.png") });
  await back.goto(BASE);
  await back.getByRole("button", { name: "Continue conversation" }).waitFor({ timeout: 15000 });
  await back.getByRole("button", { name: "Continue conversation" }).click();
  await back.locator(".ip-live").waitFor({ timeout: 10000 });
  step("It carries on: the earlier lines are there, their language is already known, and new lines follow");
  if (!/Español/.test((await back.locator(".ip-half.them .ip-lang").textContent()) ?? "")) throw new Error("their language should be restored");
  const shownNow = (await back.locator(".ip-half.me .ip-caps").textContent()) ?? "";
  if (!said.length || !said.every((x) => shownNow.includes(x))) throw new Error("the earlier lines should be on screen: " + JSON.stringify({ said, shownNow }));
  const prevIds = await capIds(back);
  await appended(back, prevIds);
  await back.waitForTimeout(1500);
  await back.getByRole("button", { name: "End" }).click();
  await back.getByRole("dialog", { name: "Conversation ended" }).waitFor({ timeout: 5000 });
  const after = await stored(back);
  console.log("  before:", JSON.stringify(was.map((t) => [t.id, t.lines])), "| after:", JSON.stringify(after.map((t) => [t.id, t.lines, t.open])));
  if (after.length !== 1 || after[0].id !== was[0].id) throw new Error("it should stay one saved conversation, under the same id");
  if (after[0].lines <= was[0].lines) throw new Error("the new lines should be added to it");
  // (The last one may still have been growing when the page went.)
  if (!was[0].said.slice(0, -1).filter(Boolean).every((x) => after[0].said.includes(x))) throw new Error("the earlier lines should all still be in it");
  if (after[0].open) throw new Error("ended with End: no longer offered to carry on");
  await back.getByRole("button", { name: "Done" }).click();
  await back.waitForURL((u) => new URL(u).pathname === "/", { timeout: 5000 });
  await back.waitForTimeout(1000);
  if (await back.getByRole("button", { name: "Continue conversation" }).count()) throw new Error("nothing to carry on after End");
  await ctx.close();

  console.log("\nIN PERSON E2E PASSED");
  process.exit(0);
} catch (e) {
  console.error("\nIN PERSON E2E FAILED:", e.message);
  await page.screenshot({ path: out("inperson-fail.png") }).catch(() => {});
  process.exit(1);
}
