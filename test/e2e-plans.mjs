// End-to-end, paid plans as the web app shows them, in a page that looks like the iPhone app with
// a stand-in for its StoreKit plugin (SimpaticoStore), and in a plain browser. Run it against a
// server started both ways; it reads which from the server itself:
//  - PAID_PLANS unset: nothing new anywhere ("Plan and codes" opens the codes sheet as before, the
//    keep switch works, no lock, StoreKit isn't asked for products);
//  - PAID_PLANS=on: Me > Plans with the App Store's prices and the trial, Buy and Restore (a
//    purchase the server can't confirm is not finished), Apple's subscription wording, the links;
//    the keep switch locked with "Included with Plus and Max" leading to the plans; before a call,
//    the lock line; on the web, no purchase at all and keeping as before.
// Usage: BASE=http://localhost:3000 node test/e2e-plans.mjs   (SHOTS=dir saves screenshots)
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = process.env.BASE ?? "http://localhost:3000";
const SHOTS = process.env.SHOTS ?? "";
if (SHOTS) mkdirSync(SHOTS, { recursive: true });
const step = (s) => console.log("•", s);
const fail = (m) => {
  throw new Error(m);
};

const usage = await (await fetch(`${BASE}/api/usage?device=e2e-plans-probe-0001`)).json();
const ON = !!usage.plans;
console.log(`Server: paid plans ${ON ? "ON" : "OFF"}`);

const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
const opts = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: "en-US", permissions: ["camera", "microphone"] };
const app = await browser.newContext({ ...opts, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 SimpaticoApp/1.0" });
const web = await browser.newContext(opts);

// The app's StoreKit, as far as the web app can tell: US prices, the trial on Plus, an Apple
// account that may still have it. A purchase "succeeds" with a record Apple never signed, so the
// server must refuse it and the page must not finish it.
await app.addInitScript(() => {
  const s = (window.__store = { calls: [], listeners: {} });
  const sub = (id, title, price, unit, trial) => ({ id, title, description: "", price, currency: "USD", period: { unit, value: 1 }, ...(trial ? { intro: { period: { unit: "week", value: 1 }, count: 1, free: true, price: "US$0.00" }, introEligible: true } : {}) });
  const products = [
    sub("app.simpatico.plus.monthly", "Plus", "US$2.99", "month", true),
    sub("app.simpatico.plus.yearly", "Plus", "US$26.99", "year", true),
    sub("app.simpatico.max.monthly", "Max", "US$7.99", "month", false),
    sub("app.simpatico.max.yearly", "Max", "US$69.99", "year", false),
    { id: "app.simpatico.topup.5h", title: "5 extra hours", description: "", price: "US$1.99", currency: "USD" },
  ];
  const fake = { jws: "eyJhbGciOiJFUzI1NiJ9.e30.c2ln", id: "9001", originalId: "9001", productId: "" };
  window.Capacitor = {
    isNativePlatform: () => true,
    Plugins: {
      SimpaticoStore: {
        products: async (o) => (s.calls.push(["products", o.ids.length]), { products: products.filter((p) => o.ids.includes(p.id)) }),
        purchase: async (o) => (s.calls.push(["purchase", o.id, o.token]), { status: "purchased", transaction: { ...fake, productId: o.id } }),
        restore: async () => (s.calls.push(["restore"]), { status: "restored", transactions: [] }),
        entitlements: async () => (s.calls.push(["entitlements"]), { transactions: [] }),
        pending: async () => (s.calls.push(["pending"]), { transactions: [] }),
        finish: async (o) => (s.calls.push(["finish", o.id]), { finished: true }),
        manage: async () => (s.calls.push(["manage"]), { shown: true }),
        addListener: (e, cb) => ((s.listeners[e] ??= []).push(cb), { remove() {} }),
      },
    },
  };
});

const shot = async (page, name, full = false) => {
  if (!SHOTS) return;
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: full });
  console.log(`  screenshot: ${SHOTS}/${name}.png`);
};
const calls = (page) => page.evaluate(() => window.__store.calls);
const noSideways = async (page, where) => {
  const w = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  if (w[0] > w[1] + 1) fail(`${where}: the page scrolls sideways (${w[0]} > ${w[1]})`);
};

const page = await app.newPage();
page.on("pageerror", (e) => fail(`page error: ${e.message}`));

step("Me: the plan row");
await page.goto(`${BASE}/profile`);
await page.locator(".me-head .free-chip").waitFor({ timeout: 10_000 });
const row = page.locator('.me-row[data-open="plan"], .me-row[data-open="plans"]');
const rowText = (await row.innerText()).replace(/\s+/g, " ").trim();
console.log(`  row: ${rowText}`);

if (!ON) {
  if (!/^Plan and codes Free · \d+ min$/.test(rowText)) fail(`plans off: the row should read as before, got "${rowText}"`);
  await row.click();
  await page.locator(".free-sheet").waitFor({ timeout: 5000 });
  if (!(await page.locator(".free-code input").isVisible())) fail("plans off: the row opens the code sheet as before");
  await page.keyboard.press("Escape");

  step("Saved conversations: keep switch as before");
  await page.goto(`${BASE}/profile?p=saved`);
  const sw = page.locator(".talk-switch input");
  await sw.waitFor({ timeout: 8000 });
  if (!(await sw.isEnabled()) || !(await sw.isChecked())) fail("plans off: keeping is on and can be changed");
  if (await page.locator(".keep-locked").count()) fail("plans off: no lock");

  step("Before a call: the green kept line, no lock");
  const room = await (await fetch(`${BASE}/api/rooms`, { method: "POST" })).json();
  await page.goto(`${BASE}/r/${room.code}`);
  await page.locator(".keep-sign").waitFor({ timeout: 10_000 });
  if (!(await page.locator(".keep-sign.on").count()) || (await page.locator(".keep-locked").count())) fail("plans off: the kept sign shows as before");

  step("Plans page by its address: only where the free minutes stand");
  await page.goto(`${BASE}/profile?p=plans`);
  await page.locator(".plans").waitFor({ timeout: 8000 });
  if (await page.locator(".plan-card, .plan-buy").count()) fail("plans off: no plans shown");
  const c = await calls(page);
  if (c.some(([n]) => n === "products" || n === "entitlements" || n === "purchase")) fail(`plans off: StoreKit asked for ${JSON.stringify(c)}`);
  if (await page.evaluate(() => localStorage.getItem("talk.keep.locked"))) fail("plans off: keeping never locked");
} else {
  if (!/^Plan and codes Free · \d+ hr/.test(rowText)) fail(`plans on: the row says the plan, got "${rowText}"`);
  if (!(await page.evaluate(() => localStorage.getItem("talk.keep.locked") === "1"))) fail("plans on, no plan: keeping locked");

  step("Plans page from the row");
  await row.click();
  await page.waitForURL(/\/profile\?p=plans$/);
  const plans = page.locator('.me-page[data-page="plans"]');
  await plans.locator(".plan-price").first().waitFor({ timeout: 8000 });
  const text = (await plans.innerText()).replace(/\s+/g, " ");
  for (const want of [
    "Plans",
    "YOUR PLAN",
    "Current plan",
    "10 hours of conversation a month",
    "30 hours of conversation a month",
    "Keep conversations on this phone",
    "US$2.99 a month",
    "Free for 7 days, then US$2.99 a month.",
    "Renews automatically until you cancel. Cancel at least 24 hours before the trial ends and you won't be charged.",
    "Start free trial",
    "US$7.99 a month",
    "Subscribe",
    "5 hours of extra time",
    "US$1.99",
    "Restore purchases",
    "Subscriptions renew automatically",
    "at least 24 hours before the end of the current period",
    "manage or cancel subscriptions",
    "Terms",
    "Privacy",
    "Have a code?",
  ])
    if (!text.includes(want)) fail(`plans page: missing "${want}" in: ${text}`);
  if (await plans.locator(".plan-card.current[data-plan='free']").count() !== 1) fail("the free plan is marked current");
  if (!(await plans.locator(".plan-card[data-plan='max'] .plan-renew").innerText()).includes("Renews automatically until you cancel.")) fail("Max says it renews, by its button");
  await noSideways(page, "plans page");
  await shot(page, "plans");
  await shot(page, "plans-monthly", true);
  await plans.getByRole("radio", { name: "Yearly" }).click();
  await plans.getByText("US$26.99 a year").first().waitFor({ timeout: 3000 });
  if (!(await plans.getByText("US$69.99 a year").count())) fail("yearly prices");
  if (!(await plans.getByText("Free for 7 days, then US$26.99 a year.").count())) fail("yearly trial line");
  await shot(page, "plans-yearly", true);

  step("Buy: a record Apple didn't sign is refused and not finished");
  await plans.getByRole("radio", { name: "Monthly" }).click();
  await plans.getByRole("button", { name: "Start free trial" }).click();
  await plans.locator(".plan-msg.bad").waitFor({ timeout: 8000 });
  if (!(await plans.locator(".plan-msg").innerText()).includes("could not be confirmed yet")) fail("unconfirmed purchase message");
  let c = await calls(page);
  const p = c.find(([n]) => n === "purchase");
  if (!p || p[1] !== "app.simpatico.plus.monthly" || !/^[0-9a-f-]{36}$/.test(p[2])) fail(`purchase with the install's token: ${JSON.stringify(p)}`);
  if (c.some(([n]) => n === "finish")) fail("a purchase the server refused must not be finished");
  if ((await plans.locator(".plan-card.current[data-plan='free']").count()) !== 1) fail("still free");

  step("Restore purchases: nothing to restore");
  await plans.getByRole("button", { name: "Restore purchases" }).click();
  await plans.getByText("No purchases to restore were found").waitFor({ timeout: 5000 });

  step("Saved conversations: keeping locked, leading to the plans");
  await page.goto(`${BASE}/profile?p=saved`);
  const sw = page.locator(".talk-switch input");
  await sw.waitFor({ timeout: 8000 });
  if (await sw.isEnabled()) fail("plans on, no plan: the keep switch is locked");
  if (await sw.isChecked()) fail("plans on, no plan: the keep switch shows off");
  const lock = page.locator(".talks .keep-locked");
  if (!(await lock.innerText()).includes("Included with Plus and Max")) fail("the lock says why");
  await shot(page, "keep-locked");
  await lock.getByText("See plans").click();
  await page.locator('.me-page[data-page="plans"] .plan-card').first().waitFor({ timeout: 8000 });
  await page.goBack();
  await page.locator(".talk-switch input").waitFor({ timeout: 8000 });

  step("Before a call: not kept, and the way to keeping");
  const room = await (await fetch(`${BASE}/api/rooms`, { method: "POST" })).json();
  await page.goto(`${BASE}/r/${room.code}`);
  await page.locator(".keep-sign .keep-locked").waitFor({ timeout: 10_000 });
  if (await page.locator(".keep-sign.on").count()) fail("not shown as kept");
  await noSideways(page, "join screen");
  await shot(page, "keep-locked-join");
  c = await calls(page);
  if (!c.some(([n]) => n === "entitlements")) fail("plans on: the Apple account's subscriptions are checked at start");

  step("Web: plans described, nothing to buy");
  const w = await web.newPage();
  await w.goto(`${BASE}/profile?p=plans`);
  await w.locator(".plan-card").first().waitFor({ timeout: 10_000 });
  if (await w.locator(".plan-buy, .plan-restore, .plan-periods").count()) fail("web: no purchase UI");
  if (!(await w.getByText("Plans can be bought in the Simpatico app for iPhone.").count())) fail("web: says where plans are bought");
  if (await w.getByText("Keep conversations on this phone").count()) fail("web: keeping isn't part of a plan here");
  await shot(w, "plans-web", true);

  step("Web: keeping works as before (nothing can be bought here)");
  await w.goto(`${BASE}/profile?p=saved`);
  const wsw = w.locator(".talk-switch input");
  await wsw.waitFor({ timeout: 8000 });
  if (!(await wsw.isEnabled()) || !(await wsw.isChecked())) fail("web, plans on: keeping is on and can be changed");
  if (await w.locator(".keep-locked").count()) fail("web, plans on: no lock");
  if (await w.evaluate(() => localStorage.getItem("talk.keep.locked"))) fail("web, plans on: keeping never locked");
  const wroom = await (await fetch(`${BASE}/api/rooms`, { method: "POST" })).json();
  await w.goto(`${BASE}/r/${wroom.code}`);
  await w.locator(".keep-sign").waitFor({ timeout: 10_000 });
  if (!(await w.locator(".keep-sign.on").count()) || (await w.locator(".keep-locked").count())) fail("web, plans on: the kept sign shows as before");
}

await browser.close();
console.log(`e2e plans (${ON ? "on" : "off"}): all passed`);
