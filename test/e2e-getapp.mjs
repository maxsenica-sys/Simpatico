// Getting the iPhone app (server/getapp.ts, lib/getApp.ts), against a running server. Run it twice:
// once with the server started with APP_STORE_ID=<id> (and the same APP_STORE_ID given here), once
// with it unset on both (everything below must then be exactly as before):
//  - Safari's Smart App Banner tag, with the page's own address, on every page for an iPhone or
//    iPad browser; never for a computer, Android or the app itself (its "SimpaticoApp/" agent)
//  - a call link opened on an iPhone without the app: "Get the app" first (the App Store page),
//    "Continue in the browser" second, and the camera isn't asked for until then; a reload, a
//    call started on the site, and links opened after choosing the browser go straight on
//  - a code link: the app offered before the code is used, the code used only once the browser
//    is chosen
//  - after a web call on an iPhone: a folded "Get the Simpatico app" row instead of "Add to Home
//    Screen"; "Not now" puts it away
// Usage: [APP_STORE_ID=1234567890] BASE=http://localhost:3000 node test/e2e-getapp.mjs
// Screenshots: test/out/getapp-*.png, or SHOTS=<dir>.
import { createRequire } from "node:module";
import http from "node:http";
import zlib from "node:zlib";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
const { chromium } = createRequire(import.meta.url)("playwright");
const BASE = process.env.BASE ?? "http://localhost:3000";
const ID = process.env.APP_STORE_ID ?? "";
const ON = !!ID;
const STORE = `https://apps.apple.com/app/id${ID}`;
const SHOTS = process.env.SHOTS ?? fileURLToPath(new URL("./out/", import.meta.url));
mkdirSync(SHOTS, { recursive: true });
const shot = (f) => join(SHOTS, f);
const step = (s) => console.log("• " + s);
const fail = (m) => {
  throw new Error(m);
};

const UA = {
  iphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  ipad: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
  iphoneChrome: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
  app: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 SimpaticoApp/1",
  desktop: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  android: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
};

/** A page as a phone asks for it (compressed if the server compresses it). */
const get = (path, headers) =>
  new Promise((res, rej) => {
    const u = new URL(path, BASE);
    const r = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, headers: { "accept-encoding": "gzip", ...headers } }, (x) => {
      const parts = [];
      x.on("data", (d) => parts.push(d)).on("end", () => {
        const buf = Buffer.concat(parts);
        res({ status: x.statusCode, headers: x.headers, body: (x.headers["content-encoding"] === "gzip" ? zlib.gunzipSync(buf) : buf).toString() });
      });
    });
    r.on("error", rej);
    r.end();
  });
const banner = (html) => html.match(/<meta name="apple-itunes-app" content="([^"]*)"/)?.[1] ?? null;
const newRoom = async (kind = "pair") => (await (await fetch(`${BASE}/api/rooms${kind === "group" ? "?kind=group" : ""}`, { method: "POST" })).json()).code;

const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required"] });
/** A phone (or computer) with its own data; counts its camera/microphone requests and code uses. */
async function device(ua, name) {
  const c = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: ua !== UA.desktop, hasTouch: ua !== UA.desktop, userAgent: ua, locale: "en-US", permissions: ["microphone", "camera"] });
  await c.addInitScript(() => {
    window.__media = 0;
    const md = navigator.mediaDevices;
    if (md?.getUserMedia) {
      const real = md.getUserMedia.bind(md);
      md.getUserMedia = (...a) => {
        window.__media++;
        return real(...a);
      };
    }
  });
  const p = await c.newPage();
  p.on("pageerror", (e) => console.log(`[${name} pageerror]`, e.message));
  const unlocks = [];
  p.on("request", (r) => r.url().endsWith("/api/unlock") && unlocks.push(r.postData()));
  return { c, p, unlocks };
}
const landing = (p) => p.getByRole("heading", { name: "Join in the Simpatico app" });
const joinBtn = (p) => p.getByRole("button", { name: /Join with video|Join audio only|^Join/ }).first();

try {
  step(`/api/get-app says ${ON ? ID : "null"}`);
  const api = await (await fetch(`${BASE}/api/get-app`)).json();
  if (api.id !== (ON ? ID : null)) fail(`/api/get-app: ${JSON.stringify(api)}`);

  step(`Smart App Banner tag: ${ON ? "iPhone and iPad browsers only, with the page's address" : "on no page for anyone"}`);
  const code = await newRoom();
  for (const path of ["/", `/r/${code}`, "/?code=TEST-AB12", "/support", "/contacts"]) {
    for (const [who, ua] of Object.entries(UA)) {
      const r = await get(path, { "user-agent": ua });
      if (r.status !== 200) fail(`${path} for ${who}: HTTP ${r.status}`);
      if (!r.body.trimEnd().endsWith("</html>")) fail(`${path} for ${who}: page cut short`);
      const want = ON && ["iphone", "ipad", "iphoneChrome"].includes(who) ? `app-id=${ID}, app-argument=${BASE}${path}` : null;
      if (banner(r.body) !== want) fail(`${path} for ${who}: banner ${JSON.stringify(banner(r.body))}, wanted ${JSON.stringify(want)}`);
      // The tag sits in <head>, early (before the viewport), and appears once.
      if (want && !/^<!DOCTYPE html>(<!--[^>]*-->)?<html[^>]*><head><meta charSet="utf-8"\/><meta name="apple-itunes-app"/.test(r.body)) fail(`${path} for ${who}: tag not at the top of <head>`);
      if ((r.body.match(/apple-itunes-app/g) ?? []).length > (want ? 1 : 0)) fail(`${path} for ${who}: tag more than once`);
      // Everyone else's pages are as before: compressed, with an ETag on built pages.
      if (!want && r.headers["content-encoding"] !== "gzip") fail(`${path} for ${who}: no longer compressed`);
    }
  }
  // The pages' data for moving between them in the app (not HTML) is never touched.
  const rsc = await get("/", { "user-agent": UA.iphone, rsc: "1" });
  if (rsc.body.includes("apple-itunes-app") || !/text\/x-component/.test(rsc.headers["content-type"] ?? "")) fail("RSC request changed");
  // A copy from before the tag is never reused ("not modified").
  const etag = (await get("/support", { "user-agent": UA.desktop })).headers.etag;
  if (!etag) fail("built page has no ETag for a computer");
  const again = await get("/support", { "user-agent": UA.iphone, "if-none-match": etag });
  if (ON && (again.status !== 200 || !banner(again.body))) fail(`iPhone with an old copy: HTTP ${again.status}, banner ${banner(again.body)}`);
  if (!ON && again.status !== 304) fail(`iPhone with a current copy, nothing on: HTTP ${again.status} (expected 304, as before)`);

  step(`Call link opened on an iPhone: ${ON ? "the app first, the browser second, the camera not asked for yet" : "straight to the join screen, as before"}`);
  {
    const d = await device(UA.iphone, "iPhone");
    const room = await newRoom();
    await d.p.goto(`${BASE}/r/${room}`);
    if (ON) {
      await landing(d.p).waitFor({ timeout: 10000 });
      const get = d.p.getByRole("link", { name: "Get the app" });
      if ((await get.getAttribute("href")) !== STORE) fail(`Get the app goes to ${await get.getAttribute("href")}`);
      await d.p.getByText("After you install it, open this link again to join the call in the app.").waitFor();
      await d.p.waitForTimeout(1200);
      if (await d.p.evaluate(() => window.__media)) fail("camera asked for while the app is offered");
      await d.p.screenshot({ path: shot("getapp-call-link.png") });
      // "Get the app" comes first, above "Continue in the browser".
      const [a, b] = await Promise.all([get.boundingBox(), d.p.getByRole("button", { name: "Continue in the browser" }).boundingBox()]);
      if (!(a && b && a.y < b.y)) fail("Get the app should be above Continue in the browser");
      await d.p.getByRole("button", { name: "Continue in the browser" }).click();
    }
    await joinBtn(d.p).waitFor({ timeout: 15000 });
    if (await landing(d.p).count()) fail("landing still shown on the join screen");
    if (!(await d.p.evaluate(() => window.__media))) fail("camera never asked for after Continue in the browser");

    step("Reload: straight to the join screen");
    await d.p.reload();
    await joinBtn(d.p).waitFor({ timeout: 15000 });
    if (await landing(d.p).count()) fail("landing shown again on reload");

    step("Another call link, in a new tab, after choosing the browser: straight on");
    const p2 = await d.c.newPage();
    await p2.goto(`${BASE}/r/${await newRoom()}`);
    await joinBtn(p2).waitFor({ timeout: 15000 });
    if (await landing(p2).count()) fail("landing shown again after Continue in the browser");
    await d.c.close();
  }

  step("A call started on the site (iPhone): no landing");
  {
    const d = await device(UA.iphone, "iPhone site");
    await d.p.goto(BASE);
    await d.p.evaluate(() => document.documentElement.classList.add("splash-seen"));
    await d.p.getByRole("button", { name: /Group call/ }).click();
    await d.p.waitForURL(/\/r\//);
    await joinBtn(d.p).waitFor({ timeout: 15000 });
    if (await landing(d.p).count()) fail("landing shown for a call started on the site");
    await d.c.close();
  }

  for (const who of ["desktop", "android", "app"]) {
    step(`Call link on ${who}: no landing`);
    const d = await device(UA[who], who);
    await d.p.goto(`${BASE}/r/${await newRoom()}`);
    await joinBtn(d.p).waitFor({ timeout: 15000 });
    if (await landing(d.p).count()) fail(`landing shown on ${who}`);
    await d.c.close();
  }

  step(`Code link on an iPhone: ${ON ? "the app offered first, the code used only after Continue in the browser" : "the code used straight away"}`);
  {
    const d = await device(UA.iphone, "iPhone code");
    await d.p.goto(`${BASE}/?code=TEST-NOPE-1234`);
    if (ON) {
      await d.p.getByRole("heading", { name: "Add this code in the app" }).waitFor({ timeout: 10000 });
      if ((await d.p.getByRole("link", { name: "Get the app" }).getAttribute("href")) !== STORE) fail("code: wrong App Store link");
      await d.p.waitForTimeout(2500);
      if (d.unlocks.length) fail("code used before the browser was chosen");
      if (!d.p.url().includes("code=TEST-NOPE-1234")) fail("code taken out of the address before the browser was chosen");
      await d.p.screenshot({ path: shot("getapp-code-link.png") });
      await d.p.getByRole("button", { name: "Continue in the browser" }).click();
    }
    await d.p.getByText("That code didn't work").waitFor({ timeout: 10000 });
    if (d.unlocks.length !== 1) fail(`code used ${d.unlocks.length} times`);
    if (d.p.url().includes("code=")) fail("code left in the address");
    await d.c.close();
  }
  for (const who of ["desktop", "app"]) {
    step(`Code link on ${who}: used straight away`);
    const d = await device(UA[who], who);
    await d.p.goto(`${BASE}/?code=TEST-NOPE-1234`);
    await d.p.getByText("That code didn't work").waitFor({ timeout: 10000 });
    if (await d.p.getByRole("heading", { name: "Add this code in the app" }).count()) fail(`code offer shown on ${who}`);
    await d.c.close();
  }

  step(`After a web call on an iPhone: ${ON ? "a folded Get the app row instead of Add to Home Screen" : "Add to Home Screen as before, no app row"}`);
  {
    const host = await device(UA.desktop, "host");
    const guest = await device(UA.iphone, "guest");
    const room = await newRoom();
    for (const d of [host, guest]) {
      await d.p.goto(BASE);
      await d.p.evaluate(() => localStorage.setItem("talk.name", "Sam"));
    }
    await host.p.goto(`${BASE}/r/${room}`);
    await joinBtn(host.p).click();
    // The guest arrived from outside, in a fresh tab: the landing first (when on), then the browser.
    const g = await guest.c.newPage();
    g.on("pageerror", (e) => console.log("[guest pageerror]", e.message));
    await guest.p.close();
    await g.goto(`${BASE}/r/${room}`);
    if (ON) {
      await landing(g).waitFor({ timeout: 10000 });
      await g.getByRole("button", { name: "Continue in the browser" }).click();
    }
    await joinBtn(g).click();
    await g.waitForFunction(() => document.querySelector(".call") && !document.querySelector(".call-status"), null, { timeout: 25000 });
    await g.waitForTimeout(1500);
    await host.p.locator(".call").dispatchEvent("mousemove");
    await host.p.getByRole("button", { name: "End call" }).click();
    await g.getByRole("heading", { name: "Call ended" }).waitFor({ timeout: 10000 });
    await g.waitForTimeout(800);
    const appRow = g.getByRole("button", { name: "Get the Simpatico app" });
    const homeRow = g.getByRole("button", { name: "Put Simpatico on your Home Screen" });
    if (ON) {
      await appRow.waitFor({ timeout: 5000 });
      if (await homeRow.count()) fail("both the app and Add to Home Screen on the end screen");
      if ((await appRow.getAttribute("aria-expanded")) !== "false") fail("app row should start folded");
      await g.screenshot({ path: shot("getapp-ended-folded.png") });
      await appRow.click();
      await g.getByText("Calls ring on your lock screen, and call links open straight in the app.").waitFor();
      if ((await g.getByRole("link", { name: "Get the app" }).getAttribute("href")) !== STORE) fail("end screen: wrong App Store link");
      await g.screenshot({ path: shot("getapp-ended-open.png") });
      await g.getByRole("button", { name: "Not now" }).click();
      if (await appRow.count()) fail("app row still there after Not now");
    } else {
      await homeRow.waitFor({ timeout: 5000 });
      if (await appRow.count()) fail("app row shown while APP_STORE_ID is unset");
    }
    // The computer that hung up never sees it.
    await host.p.getByRole("heading", { name: "Call ended" }).waitFor({ timeout: 10000 });
    if (await host.p.getByRole("button", { name: "Get the Simpatico app" }).count()) fail("app row shown on a computer");
    await host.c.close();
    await guest.c.close();
  }
  console.log(`\nAll getapp checks passed (APP_STORE_ID ${ON ? ID : "unset"}).`);
} finally {
  await browser.close();
}
