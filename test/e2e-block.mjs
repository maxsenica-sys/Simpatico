// End-to-end: report and block. Max and Ezgi have a call; Max blocks Ezgi from More on the call
// screen (asked first: Cancel keeps the call). The call ends, she leaves his Recent, and when she
// taps him later she's told he isn't available. Max unblocks her on the Me page and she can reach him again.
// Usage: BASE=http://localhost:3000 node test/e2e-block.mjs (server wired to test/mock-soniox.ts)
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");
const BASE = process.env.BASE ?? "http://localhost:3000";
const step = (s) => console.log("•", s);
const args = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required"];
const bA = await chromium.launch({ args });
const bB = await chromium.launch({ args });
const opts = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, permissions: ["camera", "microphone"], locale: "en-AU" };
const max = await (await bA.newContext(opts)).newPage();
const ezgi = await (await bB.newContext(opts)).newPage();
const setup = ([name, g]) => {
  localStorage.setItem("talk.name", name);
  localStorage.setItem("talk.gender", g);
  localStorage.setItem("talk.mediaOk", "1");
};
const connected = (p) => p.waitForFunction(() => { const v = document.querySelector("video.remote"); return v && v.videoWidth > 0; }, null, { timeout: 20000 });
try {
  step("A call between Max and Ezgi (their shared room gets set up)");
  await max.goto(BASE); await max.evaluate(setup, ["Max", "m"]);
  await ezgi.goto(BASE); await ezgi.evaluate(setup, ["Ezgi", "f"]);
  await max.reload();
  await max.getByRole("button", { name: /start a call/i }).click();
  await max.waitForURL(/\/r\//);
  const room = max.url();
  await max.getByRole("button", { name: /join with video/i }).click();
  await ezgi.goto(room);
  await ezgi.getByRole("button", { name: /join with video/i }).click();
  await connected(max);
  await max.waitForTimeout(2500);
  const pair = await max.evaluate(() => JSON.parse(localStorage.getItem("talk.recent.v1"))[0].pair);

  step("A tap on Ezgi's name or picture never opens report or block");
  const show = () => max.evaluate(() => document.querySelector(".call")?.dispatchEvent(new MouseEvent("mousemove", { bubbles: true })));
  if (await max.getByRole("button", { name: "Report or block Ezgi" }).count()) throw new Error("report or block should only be in More");
  await max.locator(".stage-label").click({ force: true }).catch(() => {});
  await max.waitForTimeout(300);
  if (await max.getByRole("dialog", { name: "Report or block Ezgi" }).count()) throw new Error("a tap on the name opened report or block");

  step("More > Report or block Ezgi > Block Ezgi asks first; Cancel keeps the call");
  await show();
  await max.getByRole("button", { name: "More options" }).click();
  await max.getByRole("menuitem", { name: "Report or block Ezgi" }).click();
  await max.getByRole("button", { name: "Block Ezgi", exact: true }).click();
  await max.getByText("Block Ezgi? This ends the call.").waitFor();
  await max.getByRole("button", { name: "Cancel", exact: true }).click();
  await max.waitForTimeout(500);
  if (!(await max.locator("video.remote").count())) throw new Error("Cancel should keep the call going");
  if (await max.getByText("Ezgi is blocked.").count()) throw new Error("Cancel should not block");

  step("Block Ezgi, then Block: the call ends");
  await max.getByRole("button", { name: "Block Ezgi", exact: true }).click();
  await max.getByRole("button", { name: "Block", exact: true }).click();
  await max.getByText("Ezgi is blocked.").waitFor();
  await max.getByText("Call ended").waitFor({ timeout: 8000 });

  step("Ezgi is gone from Max's Recent and listed under Blocked people");
  await max.goto(BASE);
  if (await max.getByRole("button", { name: "Video call Ezgi" }).count()) throw new Error("still in Recent");
  await max.goto(BASE + "/profile");
  await max.locator('[data-open="blocked"]').click();
  await max.getByRole("heading", { name: "Blocked people" }).waitFor();
  await max.getByRole("button", { name: "Unblock Ezgi" }).waitFor();

  step("Ezgi taps Max later: told he isn't available");
  await ezgi.goto(BASE);
  await ezgi.getByRole("button", { name: "Video call Max" }).click();
  await ezgi.waitForURL(new RegExp(`/r/${pair}$`));
  // Straight from the tap (lib/joinNow.ts): no Join screen first.
  await ezgi.getByText("This person isn't available right now.").waitFor({ timeout: 10000 });

  step("Max unblocks her: she can reach their room again");
  await max.getByRole("button", { name: "Unblock" }).click();
  await max.waitForTimeout(500);
  await ezgi.goto(BASE + `/r/${pair}`);
  await ezgi.getByRole("button", { name: /join with video/i }).click();
  // In the room and ringing him: the calling screen with his name (components/Calling.tsx).
  await ezgi.getByRole("heading", { name: "Max" }).waitFor({ timeout: 10000 });
  await ezgi.getByText(/^(Calling…|Ringing…)$/).waitFor({ timeout: 10000 });
  console.log("\nBLOCK E2E PASSED");
} catch (err) {
  console.log("\nBLOCK E2E FAILED:", err.message);
  await max.screenshot({ path: "test/out/block-fail-max.png" }).catch(() => {});
  await ezgi.screenshot({ path: "test/out/block-fail-ezgi.png" }).catch(() => {});
  process.exitCode = 1;
} finally {
  await bA.close(); await bB.close();
}
