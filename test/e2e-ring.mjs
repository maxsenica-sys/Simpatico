// End-to-end: calling someone you know rings on their phone. Max and Ezgi have one ordinary call
// (so they share a room of their own); then Max calls her three times: she answers "Can't talk",
// then "Call you back soon" (Max is told each time, without her joining), then accepts.
// Usage: BASE=http://localhost:3000 node test/e2e-ring.mjs (server wired to test/mock-soniox.ts)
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
const ezgi = await (await bB.newContext({ ...opts, locale: "en-AU" })).newPage();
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
  if (await max.getByText(/talk-calls|localhost:\d+\/r\//).count()) throw new Error("the raw link is printed on the waiting screen");
  await shot(max, "waiting-invite");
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

  const call = async () => {
    await max.getByRole("button", { name: "Video call Ezgi" }).click();
    await max.waitForURL(new RegExp(`/r/${pair}$`));
    // Ringing from the tap, the calling screen with Ezgi's name (lib/joinNow.ts, components/Calling.tsx).
    await max.getByText(/Calling…|Ringing…/).waitFor({ timeout: 10000 });
    await max.getByRole("heading", { name: "Ezgi" }).waitFor({ timeout: 3000 });
    if (await max.getByText(/Invite someone|Send invite|Copy link/).count()) throw new Error("an invite box is shown while calling a contact");
  };
  const incoming = () => ezgi.getByRole("alertdialog", { name: "Max is calling" });

  step("Max calls: his screen says Calling, then Ringing once her phone shows it");
  await call();
  await incoming().waitFor({ timeout: 20000 });
  await ezgi.waitForTimeout(600);
  await shot(ezgi, "incoming-call");
  await max.getByText("Ringing…").waitFor({ timeout: 10000 });
  await shot(max, "caller-ringing");

  step("She taps Can't talk: Max is told, then taken back home on his own, like a phone");
  await ezgi.getByRole("button", { name: "Can't talk" }).click();
  await max.getByRole("alertdialog", { name: "Ezgi can't talk right now" }).waitFor({ timeout: 8000 });
  await max.waitForTimeout(300);
  await shot(max, "caller-busy");
  await max.getByRole("button", { name: "Back to home" }).waitFor({ timeout: 3000 });
  if (await incoming().count()) throw new Error("the incoming call is still up after answering");
  await max.waitForURL(BASE + "/", { timeout: 8000 });
  await ezgi.waitForTimeout(9000); // another check of who's waiting: the same ring must not come back
  if (await incoming().count()) throw new Error("the same ring came back");

  step("Max calls again: a new ring; she answers Call you back soon");
  await max.waitForTimeout(1500);
  await call();
  await incoming().waitFor({ timeout: 20000 });
  await ezgi.getByRole("button", { name: "Call you back soon" }).click();
  await max.getByRole("alertdialog", { name: "Ezgi will call you back soon" }).waitFor({ timeout: 8000 });

  step("Third time she accepts: straight into the call");
  await max.waitForURL(BASE + "/", { timeout: 8000 });
  await max.waitForTimeout(1500);
  await call();
  await incoming().waitFor({ timeout: 20000 });
  await ezgi.getByRole("button", { name: "Accept" }).click();
  await ezgi.waitForURL(new RegExp(`/r/${pair}$`));
  await connected(max);
  await connected(ezgi);

  console.log("\nRING E2E PASSED");
} catch (err) {
  console.log("\nRING E2E FAILED:", err.message);
  await max.screenshot({ path: "test/out/ring-fail-max.png" }).catch(() => {});
  await ezgi.screenshot({ path: "test/out/ring-fail-ezgi.png" }).catch(() => {});
  process.exitCode = 1;
} finally {
  await bA.close();
  await bB.close();
}
