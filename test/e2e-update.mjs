// End-to-end, "Please update" (components/AppUpdate.tsx) as the iPhone app shows it: a page that
// looks like the app (its user agent, and the App plugin answering getInfo() with a build number)
// and the server's answer to /api/app/update stood in for, so any server can run this.
// Checks: a build below the minimum gets the full "Update Simpatico" screen on the home screen and
// instead of the Join screen, with nothing to close it and a button to the store; below the soft
// one, a banner on the home screen that closes and stays away for the day; a build that can't be
// read, or a server that doesn't answer, shows nothing; a browser never shows anything; the real
// endpoint answers in the expected shape. Also: web errors reach /api/client-error once each.
// Usage: BASE=http://localhost:3000 node test/e2e-update.mjs (server wired to test/mock-soniox.ts)
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = process.env.BASE ?? "http://localhost:3000";
const step = (s) => console.log("•", s);
const fail = (m) => {
  throw new Error(m);
};
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
const opts = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, permissions: ["camera", "microphone"], locale: "en-AU" };
const APP_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 SimpaticoApp/1.0";

/** A phone: the app (with this build, or a getInfo that fails) or a browser, and what the server says. */
async function phone({ app = true, build = "5", info = "ok", answer = { min: 10, soft: null, store: "https://apps.apple.com/app/id6739012345" } } = {}) {
  const ctx = await browser.newContext({ ...opts, ...(app ? { userAgent: APP_UA } : {}) });
  if (app)
    await ctx.addInitScript(
      ([build, info]) => {
        window.Capacitor = {
          isNativePlatform: () => true,
          Plugins: {
            App: {
              getInfo: info === "ok" ? async () => ({ version: "1.0", build }) : info === "hang" ? () => new Promise(() => {}) : async () => Promise.reject(new Error("no")),
              addListener: () => ({ remove: async () => {} }), // as the real bridge: not a promise
            },
          },
        };
      },
      [build, info],
    );
  await ctx.route("**/api/app/update", (r) => (answer === "down" ? r.fulfill({ status: 503, body: "" }) : r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(answer) })));
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(BASE);
  await page.evaluate(() => {
    localStorage.setItem("talk.name", "Max");
    localStorage.setItem("talk.gender", "m");
    localStorage.setItem("talk.mediaOk", "1");
  });
  await page.reload();
  await page.waitForSelector(".home2, .app-update", { timeout: 15000 });
  return { ctx, page, errors };
}

const updateShown = (page) => page.locator(".app-update").isVisible();
const settle = (page) => page.waitForTimeout(1500);

try {
  step("The server's own answer: no builds retired unless set, and a store link");
  const real = await (await fetch(`${BASE}/api/app/update`)).json();
  if (!("min" in real) || !("soft" in real) || !/^(https:\/\/apps\.apple\.com\/app\/id\d+|itms-beta:\/\/)$/.test(real.store)) fail(`/api/app/update: ${JSON.stringify(real)}`);

  step("Too old (build 5, minimum 10): the home screen is the update screen, nothing closes it");
  {
    const { ctx, page, errors } = await phone();
    await page.waitForSelector(".app-update", { timeout: 10000 });
    const text = await page.locator(".app-update").innerText();
    if (!/Update Simpatico/.test(text)) fail(`title: ${text}`);
    const href = await page.getByRole("link", { name: "Update" }).getAttribute("href");
    if (href !== "https://apps.apple.com/app/id6739012345") fail(`store link: ${href}`);
    if ((await page.locator(".app-update button").count()) !== 0) fail("nothing on the update screen may close it");
    if (await page.getByRole("button", { name: /start a call/i }).count()) fail("the home screen should be hidden");
    await page.screenshot({ path: "test/out/update-hard.png" }).catch(() => {});

    step("...and a call link shows it instead of the Join screen");
    const code = await page.evaluate(async () => (await (await fetch("/api/rooms?kind=pair", { method: "POST" })).json()).code);
    await page.goto(`${BASE}/r/${code}`);
    await page.waitForSelector(".app-update", { timeout: 10000 });
    if (await page.getByRole("button", { name: /join with video/i }).count()) fail("no Join button for a build that is too old");
    if (errors.length) fail(`page errors: ${errors.join(" | ")}`);
    await ctx.close();
  }

  step("No App Store ID yet: the button opens TestFlight");
  {
    const { ctx, page } = await phone({ answer: { min: 10, soft: null, store: "itms-beta://" } });
    await page.waitForSelector(".app-update", { timeout: 10000 });
    const href = await page.getByRole("link", { name: "Update" }).getAttribute("href");
    if (href !== "itms-beta://") fail(`TestFlight link: ${href}`);
    await ctx.close();
  }

  step("A bit old (build 5, soft 10): a banner on the home screen, closed with Not now, not back the same day");
  {
    const { ctx, page } = await phone({ answer: { min: 3, soft: 10, store: "itms-beta://" } });
    await page.waitForSelector(".update-banner", { timeout: 10000 });
    if (await updateShown(page)) fail("soft: no full screen");
    if (!(await page.getByRole("button", { name: /start a call/i }).isVisible())) fail("soft: the home screen stays usable");
    await page.screenshot({ path: "test/out/update-soft.png" }).catch(() => {});
    await page.getByRole("button", { name: "Not now" }).click();
    if (await page.locator(".update-banner").count()) fail("Not now should close the banner");
    await page.reload();
    await page.waitForSelector(".home2", { timeout: 10000 });
    await settle(page);
    if (await page.locator(".update-banner").count()) fail("the banner is shown at most once a day");
    // A day later it comes back.
    await page.evaluate(() => localStorage.setItem("simpatico.updateShown", String(Date.now() - 25 * 3600_000)));
    await page.reload();
    await page.waitForSelector(".update-banner", { timeout: 10000 });

    step("...and never on the Join screen (a soft update never stands between you and a call)");
    const code = await page.evaluate(async () => (await (await fetch("/api/rooms?kind=pair", { method: "POST" })).json()).code);
    await page.goto(`${BASE}/r/${code}`);
    await page.getByRole("button", { name: /join with video/i }).waitFor({ timeout: 10000 });
    if ((await page.locator(".update-banner").count()) || (await updateShown(page))) fail("nothing about updates on the Join screen for a soft update");
    await ctx.close();
  }

  step("Up to date (build 12): nothing");
  {
    const { ctx, page } = await phone({ build: "12", answer: { min: 10, soft: 11, store: "itms-beta://" } });
    await settle(page);
    if ((await updateShown(page)) || (await page.locator(".update-banner").count())) fail("an up-to-date build sees nothing");
    await ctx.close();
  }

  step("Unknown never blocks: no build number, a bridge that doesn't answer, a server that doesn't");
  for (const o of [{ info: "fail" }, { build: "abc" }, { info: "hang" }, { answer: "down" }, { answer: { min: null, soft: null, store: "itms-beta://" } }]) {
    const { ctx, page } = await phone(o);
    await page.waitForTimeout(o.info === "hang" ? 4000 : 1500);
    if ((await updateShown(page)) || (await page.locator(".update-banner").count())) fail(`nothing should show when unknown: ${JSON.stringify(o)}`);
    if (!(await page.getByRole("button", { name: /start a call/i }).isVisible())) fail(`the home screen should be there: ${JSON.stringify(o)}`);
    await ctx.close();
  }

  step("A browser never shows it, whatever the server says");
  {
    const { ctx, page } = await phone({ app: false });
    await settle(page);
    if ((await updateShown(page)) || (await page.locator(".update-banner").count())) fail("never in a browser");
    await ctx.close();
  }

  step("Web errors: each one is reported once, without quoted text");
  {
    const ctx = await browser.newContext(opts);
    const page = await ctx.newPage();
    const sent = [];
    await ctx.route("**/api/client-error", async (r) => {
      sent.push(JSON.parse(r.request().postData() ?? "{}"));
      await r.fulfill({ status: 201, body: "{}" });
    });
    await page.goto(BASE);
    await page.waitForSelector(".home2, .boot", { timeout: 15000 });
    await page.waitForTimeout(500);
    for (let i = 0; i < 3; i++) await page.evaluate(() => setTimeout(() => JSON.parse("hello my friend")));
    await page.waitForTimeout(3500);
    await page.evaluate(() => setTimeout(() => Promise.reject(new Error("rejected once"))));
    await page.waitForTimeout(1500);
    const msgs = sent.map((s) => s.message);
    if (msgs.filter((m) => /JSON/.test(m)).length !== 1) fail(`the same error is sent once: ${JSON.stringify(msgs)}`);
    if (msgs.some((m) => /hello|friend/.test(m))) fail(`quoted text must not be sent: ${JSON.stringify(msgs)}`);
    if (!msgs.some((m) => /rejected once/.test(m))) fail(`unhandled rejections are reported: ${JSON.stringify(msgs)}`);
    await ctx.close();
  }

  console.log("update prompt e2e: all good");
} finally {
  await browser.close();
}
