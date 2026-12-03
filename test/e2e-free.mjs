// Free minutes in the app: with none left, starting In person or a call says so; a code lifts it;
// a guest joins a call free. Usage: BASE=... node test/e2e-free.mjs (server run with TRIAL_DAYS=0
// FREE_MINUTES=0 UNLOCK_CODE=test-unlock-code).
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");
const BASE = process.env.BASE ?? "http://localhost:3000";
const out = (f) => fileURLToPath(new URL(`./out/${f}`, import.meta.url));
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
const ctx = () => browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale: "en-AU", permissions: ["microphone", "camera"] });
const step = (s) => console.log("• " + s);
try {
  const host = await (await ctx()).newPage();
  await host.goto(BASE);
  await host.evaluate(() => { localStorage.setItem("talk.name", "Max"); localStorage.setItem("talk.gender", "m"); });
  await host.reload();
  step("Home says the free minutes are used up");
  await host.getByText(/Free minutes used up/).waitFor({ timeout: 8000 });
  await host.screenshot({ path: out("free-1-home.png") });

  step("In person: Start says so, and nothing starts");
  await host.goto(BASE + "/talk");
  await host.getByText(/Free minutes used up/).waitFor({ timeout: 8000 });
  await host.getByRole("button", { name: "Start" }).click();
  await host.getByText("Your free minutes are used up").waitFor({ timeout: 10000 });
  if (await host.locator(".ip-live").count()) throw new Error("In person should not start without minutes");

  step("A call: the one starting it is told, plainly");
  await host.goto(BASE);
  await host.getByRole("button", { name: "Start a call" }).click();
  await host.waitForURL(/\/r\//);
  await host.getByRole("button", { name: /Join with video|Join audio only/ }).first().click();
  await host.getByText("Your free minutes are used up").waitFor({ timeout: 10000 });
  await host.screenshot({ path: out("free-2-call-limit.png") });

  step("Me page: a wrong code doesn't work, the owner's code makes this phone unlimited");
  await host.goto(BASE + "/profile");
  await host.getByRole("button", { name: "Have a code?" }).click();
  await host.getByPlaceholder("Code").fill("nope");
  await host.getByRole("button", { name: "Use" }).click();
  await host.getByText("That code didn't work").waitFor();
  await host.getByPlaceholder("Code").fill("test-unlock-code");
  await host.getByRole("button", { name: "Use" }).click();
  await host.getByText("Unlimited on this phone").waitFor({ timeout: 5000 });

  step("The owner's phone makes a code (a month, one person) and another phone opens the link");
  await host.getByText("Give someone free minutes").waitFor();
  await host.getByRole("radio", { name: "Unlimited for a month" }).click();
  await host.getByRole("button", { name: "Make a code" }).click();
  const code = (await host.locator(".give-made code").textContent()).trim();
  console.log("  made", code);
  const friend = await (await ctx()).newPage();
  await friend.goto(BASE + "/?code=" + code);
  await friend.getByText("Code added: unlimited for a month.").waitFor({ timeout: 8000 });
  if (/code=/.test(friend.url())) throw new Error("the code should be taken out of the address");
  await friend.goto(BASE + "/profile");
  await friend.getByText(/Unlimited until/).waitFor({ timeout: 8000 });
  const late = await (await ctx()).newPage();
  await late.goto(BASE + "/?code=" + code);
  await late.getByText(/That code didn't work/).waitFor({ timeout: 8000 });
  await host.reload();
  await host.getByText(/used 1 of 1/).waitFor({ timeout: 8000 });
  await host.screenshot({ path: out("free-3-give.png"), fullPage: true });

  step("Unlocked: a call starts, and a guest with no minutes of their own joins free");
  await host.goto(BASE);
  await host.getByRole("button", { name: "Start a call" }).click();
  await host.waitForURL(/\/r\//);
  const url = host.url();
  await host.getByRole("button", { name: /Join with video|Join audio only/ }).first().click();
  await host.getByText("Waiting for them to join").waitFor({ timeout: 10000 });
  const guest = await (await ctx()).newPage();
  await guest.goto(BASE);
  await guest.evaluate(() => { localStorage.setItem("talk.name", "Ayşe"); localStorage.setItem("talk.gender", "f"); });
  await guest.goto(url);
  await guest.getByRole("button", { name: /Join with video|Join audio only/ }).first().click();
  await guest.locator(".call").waitFor({ timeout: 15000 });
  if (await guest.getByText("Your free minutes are used up").count()) throw new Error("a guest should never meet the limit");

  step("Unlocked In person starts");
  await host.goto(BASE + "/talk");
  await host.getByRole("button", { name: "Start" }).click();
  await host.locator(".ip-live").waitFor({ timeout: 10000 });
  console.log("\nFREE MINUTES E2E PASSED");
} catch (e) {
  console.log("\nFREE MINUTES E2E FAILED:", e.message);
  process.exitCode = 1;
} finally {
  await browser.close();
}
