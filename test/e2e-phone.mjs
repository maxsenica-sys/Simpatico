// End-to-end: calls that feel like a phone's. Max (English) and Ezgi (Turkish) have one ordinary
// call, so they share a room of their own. Then:
//  - Max taps Call Ezgi: it rings straight from the tap, on a calling screen with her name; her
//    phone says "Görüntülü arama" and Accept joins at once (no Join screen on either side);
//  - in the call: a mute shows a mic-off sign and a line on the other side; "I'm in the same room"
//    on one side asks the other, and the pill says who it's waiting for;
//  - Ezgi's page reloads mid-call: Max sees "Ezgi is reconnecting…", and she is back in the call
//    by herself, still muted;
//  - Ezgi away from the app, Max calls: "isn't reachable right now", then "No answer" after the
//    ring time; Back to home leaves no way back into the room. Ezgi opens the app: "Missed call
//    from Max" (and in Recent), and Call back rings Max.
// Usage: BASE=http://localhost:3000 [SHOTS=dir] node test/e2e-phone.mjs (server wired to test/mock-soniox.ts)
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
const max = await (await bA.newContext({ ...opts, locale: "en-AU" })).newPage();
const ezgi = await (await bB.newContext({ ...opts, locale: "tr-TR" })).newPage();
for (const p of [max, ezgi]) p.on("pageerror", (e) => console.log("  page error:", e.message));
const setup = ([name, g]) => {
  localStorage.setItem("talk.name", name);
  localStorage.setItem("talk.gender", g);
  localStorage.setItem("talk.mediaOk", "1");
};
const connected = (p) => p.waitForFunction(() => { const v = document.querySelector("video.remote"); return v && v.videoWidth > 0; }, null, { timeout: 20000 });
const shot = async (p, name, settle = 400) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await p.waitForTimeout(settle);
  await p.screenshot({ path: `${SHOTS}/${name}.png` });
};
const noJoinScreen = async (p, who) => {
  if (await p.getByRole("button", { name: /join with video|görüntülü katıl/i }).count()) throw new Error(`a Join screen for ${who}`);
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
  await ezgi.goto(firstRoom);
  await ezgi.getByRole("button", { name: /görüntülü katıl/i }).click();
  await connected(max);
  await max.waitForTimeout(2500);
  const pair = await max.evaluate(() => JSON.parse(localStorage.getItem("talk.recent.v1"))[0].pair);
  if (!pair) throw new Error("no shared room");
  await max.getByRole("button", { name: "End call" }).click();
  await ezgi.waitForTimeout(1000);
  await ezgi.goto(BASE);
  await max.goto(BASE);

  step("Max taps Call Ezgi: ringing from the tap, on the calling screen");
  await max.getByRole("button", { name: "Call Ezgi" }).click();
  await max.waitForURL(new RegExp(`/r/${pair}$`));
  await max.getByRole("heading", { name: "Ezgi" }).waitFor({ timeout: 10000 });
  await max.getByText(/^(Calling…|Ringing…)$/).waitFor({ timeout: 10000 });
  await noJoinScreen(max, "Max");
  if (await max.getByRole("button", { name: "More options" }).isVisible()) throw new Error("the in-call bar shows while calling");
  const incoming = ezgi.getByRole("alertdialog", { name: "Max arıyor" });
  await incoming.waitFor({ timeout: 20000 });
  await incoming.getByText("Görüntülü arama").waitFor({ timeout: 3000 });
  await max.getByText("Ringing…").waitFor({ timeout: 10000 });
  await shot(max, "01-calling-ringing-en");
  await shot(ezgi, "02-incoming-tr");

  step("Ezgi taps Accept: in the call at once");
  await ezgi.getByRole("button", { name: "Kabul et" }).click();
  await ezgi.waitForURL(new RegExp(`/r/${pair}$`));
  await connected(max);
  await connected(ezgi);
  await noJoinScreen(ezgi, "Ezgi");
  if (await max.locator(".calling").count()) throw new Error("the calling screen stayed up after she answered");

  step("Ezgi mutes: Max sees a mic-off sign by her name and a line where her captions go");
  await ezgi.getByRole("button", { name: "Mikrofonu kapat" }).click();
  await max.getByText("Ezgi muted their microphone").waitFor({ timeout: 8000 });
  await max.getByRole("img", { name: "Ezgi's microphone is off" }).first().waitFor({ timeout: 3000 });
  await shot(max, "03-peer-muted-en");
  await max.getByRole("button", { name: "Mute microphone" }).click();
  await ezgi.getByText("Max mikrofonunu kapattı").waitFor({ timeout: 8000 });
  await shot(ezgi, "04-peer-muted-tr");
  await ezgi.getByRole("button", { name: "Mikrofonu aç" }).click();
  await max.getByRole("button", { name: "Unmute microphone" }).click();
  await max.getByText("Ezgi muted their microphone").waitFor({ state: "detached", timeout: 8000 });
  await ezgi.getByText("Max mikrofonunu kapattı").waitFor({ state: "detached", timeout: 8000 });

  step("Max turns on Same room: Ezgi is asked; his pill waits for her until she turns it on");
  await max.getByRole("button", { name: "More options" }).click();
  await max.getByRole("menuitemcheckbox", { name: /I'm in the same room/ }).click();
  await max.getByText("Same room: waiting for Ezgi").waitFor({ timeout: 8000 });
  const ask = ezgi.getByRole("alertdialog", { name: /Max aynı odada olduğunuzu söylüyor/ });
  await ask.waitFor({ timeout: 8000 });
  await shot(ezgi, "05-same-room-ask-tr");
  await shot(max, "06-same-room-waiting-en");
  await ask.getByRole("button", { name: "Aç", exact: true }).click();
  await max.getByText("Same room", { exact: true }).waitFor({ timeout: 8000 });
  if (await ask.count()) throw new Error("the question stayed after turning it on");

  step("Ezgi (muted) reloads mid-call: Max sees her reconnecting; she's back by herself, still muted");
  await ezgi.getByRole("button", { name: "Mikrofonu kapat" }).click();
  await max.getByText("Ezgi muted their microphone").waitFor({ timeout: 8000 });
  await ezgi.reload();
  await max.getByText("Ezgi is reconnecting…").first().waitFor({ timeout: 8000 });
  await shot(max, "07-peer-reconnecting-en", 0);
  await connected(ezgi);
  await noJoinScreen(ezgi, "Ezgi after the reload");
  await connected(max);
  await ezgi.getByRole("button", { name: "Mikrofonu aç" }).waitFor({ timeout: 5000 });
  await max.getByText("Ezgi muted their microphone").waitFor({ timeout: 8000 });
  await max.getByText("Ezgi is reconnecting…").waitFor({ state: "detached", timeout: 8000 });
  await max.getByRole("button", { name: "End call" }).click();
  await ezgi.waitForTimeout(1000);

  step("Ezgi away from the app; Max calls: not reachable, then No answer");
  await ezgi.goto("about:blank");
  await max.goto(BASE);
  await max.getByRole("button", { name: "Call Ezgi" }).click();
  await max.waitForURL(new RegExp(`/r/${pair}$`));
  const ringFrom = Date.now();
  await max.getByText("Ezgi isn't reachable right now").waitFor({ timeout: 20000 });
  await max.getByRole("button", { name: "Send Ezgi the link" }).waitFor({ timeout: 3000 });
  await max.getByRole("button", { name: "Ask if they're free" }).waitFor({ timeout: 3000 });
  await shot(max, "08-not-reachable-en");
  const none = max.getByRole("alertdialog", { name: "No answer" });
  await none.waitFor({ timeout: 60000 });
  console.log(`  no answer after ${Math.round((Date.now() - ringFrom) / 1000)} s`);
  await none.getByRole("button", { name: "Send a message" }).waitFor({ timeout: 3000 });
  await none.getByRole("button", { name: "Ask if they're free" }).waitFor({ timeout: 3000 });
  await shot(max, "09-no-answer-en");
  await none.getByRole("button", { name: "Back to home" }).click();
  await max.waitForURL(BASE + "/", { timeout: 8000 });
  await max.goBack();
  await max.waitForTimeout(800);
  if (max.url().includes("/r/")) throw new Error("Back went into the abandoned call");

  step("Ezgi opens the app: a missed call from Max (banner and Recent); Call back rings him");
  await ezgi.goto(BASE);
  const banner = ezgi.locator(".missed-banner");
  await banner.getByText("Cevapsız arama: Max").waitFor({ timeout: 20000 });
  await ezgi.getByText(/^Cevapsız arama · /).waitFor({ timeout: 5000 });
  await shot(ezgi, "10-missed-call-tr");
  await max.goto(BASE);
  await banner.getByRole("button", { name: "Geri ara" }).click();
  await ezgi.waitForURL(new RegExp(`/r/${pair}$`));
  await noJoinScreen(ezgi, "Ezgi calling back");
  await max.getByRole("alertdialog", { name: "Ezgi is calling" }).waitFor({ timeout: 20000 });
  await shot(max, "11-incoming-en");
  await max.getByRole("button", { name: "Accept" }).click();
  await connected(max);
  await connected(ezgi);
  await ezgi.goto(BASE);
  if (await ezgi.locator(".missed-banner").count()) throw new Error("the missed call banner is still up after calling back");

  console.log("\nPHONE E2E PASSED");
} catch (err) {
  console.log("\nPHONE E2E FAILED:", err.message);
  mkdirSync("test/out", { recursive: true });
  await max.screenshot({ path: "test/out/phone-fail-max.png" }).catch(() => {});
  await ezgi.screenshot({ path: "test/out/phone-fail-ezgi.png" }).catch(() => {});
  process.exitCode = 1;
} finally {
  await bA.close();
  await bB.close();
}
