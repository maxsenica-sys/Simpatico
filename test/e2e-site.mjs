// The site's address and the join screen basics, against a running server:
//  - every page's HTML uses the main address (og:image, twitter:image, canonical), never the old one
//  - robots.txt and sitemap.xml exist and list public pages only; call links are noindex
//  - www.<site> redirects permanently to <site>, keeping path and query; the server's own
//    addresses (/api/, /healthz) are never redirected
//  - the old address shows "We've moved" (not on call links), and "Move" carries the data over
//  - joining without choosing a gender (it's optional, "Prefer not to say")
//  - a computer says "Your browser will ask you next"; an unanswered camera request shows how to
//    allow it after about 8 seconds, with Try again and the microphone only
// Usage: BASE=http://localhost:3000 node test/e2e-site.mjs
import { createRequire } from "node:module";
import http from "node:http";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import net from "node:net";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
const { chromium } = createRequire(import.meta.url)("playwright");
const BASE = process.env.BASE ?? "http://localhost:3000";
const SITE = "https://simpaticocalls.com";
const OLD = "talk-calls.fly.dev";
const port = new URL(BASE).port || "80";
const wav = fileURLToPath(new URL("./speech.wav", import.meta.url));
if (!existsSync(wav)) throw new Error("run test/e2e.mjs once first (it writes test/speech.wav)");
const step = (s) => console.log("• " + s);
const fail = (m) => { throw new Error(m); };

/** A raw request with any Host header (fetch won't set one). */
const raw = (path, host) => new Promise((res, rej) => {
  const r = http.request({ host: "127.0.0.1", port, path, method: "GET", headers: { host } }, (x) => {
    let body = "";
    x.on("data", (d) => (body += d)).on("end", () => res({ status: x.statusCode, location: x.headers.location, body }));
  });
  r.on("error", rej);
  r.end();
});
const meta = (html, attr, name) => html.match(new RegExp(`<meta[^>]*${attr}="${name}"[^>]*content="([^"]*)"`))?.[1] ?? html.match(new RegExp(`<meta[^>]*content="([^"]*)"[^>]*${attr}="${name}"`))?.[1];
const canonical = (html) => html.match(/<link[^>]*rel="canonical"[^>]*href="([^"]*)"/)?.[1] ?? null;

// fly.dev is HSTS-preloaded, so the browser only opens the old address over HTTPS: a local TLS relay
// with a throwaway certificate stands in for it.
const certDir = mkdtempSync(join(tmpdir(), "site-e2e-"));
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${OLD}`, "-keyout", join(certDir, "k.pem"), "-out", join(certDir, "c.pem")], { stdio: "ignore" });
const relay = tls.createServer({ key: readFileSync(join(certDir, "k.pem")), cert: readFileSync(join(certDir, "c.pem")) }, (s) => {
  const up = net.connect(Number(port), "127.0.0.1");
  s.pipe(up).pipe(s);
  s.on("error", () => up.destroy());
  up.on("error", () => s.destroy());
});
await new Promise((r) => relay.listen(0, "127.0.0.1", r));
const tlsPort = relay.address().port;
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`, "--autoplay-policy=no-user-gesture-required", `--host-resolver-rules=MAP ${OLD} 127.0.0.1:${tlsPort}, MAP simpaticocalls.com 127.0.0.1:${tlsPort}`], ...(process.env.HTTPS_PROXY ? { proxy: { server: process.env.HTTPS_PROXY, bypass: `${OLD},simpaticocalls.com,localhost,127.0.0.1` } } : {}) });
try {
  step("Every page's HTML uses the main address: og:image, twitter:image, canonical on public pages; never the old one");
  const room = (await (await fetch(`${BASE}/api/rooms`, { method: "POST" })).json()).code;
  for (const [path, canon] of [["/", `${SITE}`], ["/support", `${SITE}/support`], ["/privacy", `${SITE}/privacy`], ["/terms", `${SITE}/terms`], [`/r/${room}`, null], ["/no-such-page", null]]) {
    for (const host of [`localhost:${port}`, OLD]) {
      const r = await raw(path, host);
      if (r.body.includes(OLD)) fail(`${path} on ${host}: the HTML mentions ${OLD}`);
      const og = meta(r.body, "property", "og:image");
      const tw = meta(r.body, "name", "twitter:image");
      if (og !== `${SITE}/og.png` || tw !== `${SITE}/og.png`) fail(`${path}: og:image ${og}, twitter:image ${tw}`);
      const c = canonical(r.body);
      if (canon && c?.replace(/\/$/, "") !== canon) fail(`${path}: canonical should be ${canon}, is ${c}`);
      if (!canon && path.startsWith("/r/") && c) fail(`${path}: a call link has no canonical`);
    }
    console.log(`  ${path}: og ${SITE}/og.png${canon ? `, canonical ${canon}` : ""}`);
  }
  const call = await raw(`/r/${room}`, `localhost:${port}`);
  if (!/<meta[^>]*name="robots"[^>]*content="[^"]*noindex/.test(call.body)) fail("call links should be noindex");
  if ((await fetch(`${BASE}/og.png`)).status !== 200) fail("og.png should load");

  step("robots.txt and sitemap.xml: public pages only, on the main address");
  const robots = await (await fetch(`${BASE}/robots.txt`)).text();
  if (!robots.includes(`Sitemap: ${SITE}/sitemap.xml`) || !robots.includes("Disallow: /api/")) fail("robots.txt: " + robots);
  const sm = await fetch(`${BASE}/sitemap.xml`);
  const xml = await sm.text();
  if (sm.status !== 200) fail("sitemap.xml should exist");
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  if (locs.join(" ") !== `${SITE} ${SITE}/support ${SITE}/privacy ${SITE}/terms`) fail("sitemap: " + locs);
  if (xml.includes("/r/") || xml.includes(OLD)) fail("sitemap lists a call link or the old address");
  console.log("  sitemap:", locs.join(", "));

  step("www redirects permanently to the main address, keeping path and query; the server's own addresses are not redirected");
  const w = await raw(`/r/${room}?from=sms&x=1`, "www.simpaticocalls.com");
  if (w.status !== 308 || w.location !== `${SITE}/r/${room}?from=sms&x=1`) fail(`www: ${w.status} ${w.location}`);
  const w2 = await raw("/privacy", "www.simpaticocalls.com");
  if (w2.status !== 308 || w2.location !== `${SITE}/privacy`) fail(`www /privacy: ${w2.status} ${w2.location}`);
  for (const p of ["/healthz", `/api/rooms/${room}`]) {
    const x = await raw(p, "www.simpaticocalls.com");
    if (x.status !== 200) fail(`www ${p} should be answered, not redirected: ${x.status}`);
  }
  for (const host of [`localhost:${port}`, OLD, "simpaticocalls.com"]) {
    const x = await raw("/privacy", host);
    if (x.status !== 200) fail(`${host} should serve pages (no redirect): ${x.status}`);
  }
  console.log(`  www/r/${room}?from=sms&x=1 -> 308 ${SITE}/r/${room}?from=sms&x=1; /healthz and /api/ answered`);

  // A saved conversation, as lib/saved.ts keeps it (IndexedDB "simpatico" / "talks").
  const seedTalk = (p, id) => p.evaluate((id) => new Promise((res, rej) => {
    const r = indexedDB.open("simpatico", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("talks", { keyPath: "id" });
    r.onsuccess = () => {
      const tx = r.result.transaction("talks", "readwrite");
      tx.objectStore("talks").put({ id, kind: "pair", startedAt: Date.now() - 60000, endedAt: Date.now(), with: ["Ezgi"], langs: ["en", "tr"], lines: [{ who: "me", said: "See you tomorrow", read: "Yarın görüşürüz", at: Date.now() - 30000 }] });
      tx.oncomplete = () => { r.result.close(); res(); };
      tx.onerror = () => rej(tx.error);
    };
    r.onerror = () => rej(r.error);
  }), id);
  const talkIds = (p) => p.evaluate(() => new Promise((res) => {
    const r = indexedDB.open("simpatico", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("talks", { keyPath: "id" });
    r.onsuccess = () => { const q = r.result.transaction("talks").objectStore("talks").getAll(); q.onsuccess = () => res(q.result.map((t) => t.id)); };
    r.onerror = () => res([]);
  }));

  step("The old address: \"We've moved\" on the app's pages, not on call links; Move brings everything, saved conversations too, to the new address");
  {
    const c = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "en-AU", ignoreHTTPSErrors: true });
    const p = await c.newPage();
    await p.goto(`https://${OLD}/`);
    await p.evaluate(() => localStorage.setItem("talk.name", "Max"));
    await seedTalk(p, "call-web-1");
    await p.reload();
    await p.getByText("Simpatico has moved to simpaticocalls.com").waitFor({ timeout: 8000 });
    await p.getByRole("button", { name: "Move", exact: true }).click();
    await p.waitForURL(`${SITE}/`, { timeout: 10000 });
    const name = await p.evaluate(() => localStorage.getItem("talk.name"));
    const ids = await talkIds(p);
    if (name !== "Max" || !ids.includes("call-web-1")) fail(`Move should bring the name and the saved conversation: ${name}, ${ids}`);
    if ((await p.evaluate(() => location.hash)) !== "") fail("the data should not stay in the address");
    console.log("  Move: name and saved conversation arrived at", SITE);
    // Moving again into a browser that already has data asks first.
    await p.goto(`https://${OLD}/`);
    await p.getByRole("button", { name: "Move", exact: true }).click();
    await p.getByRole("button", { name: "Keep what's here" }).waitFor({ timeout: 10000 });
    await p.getByRole("button", { name: "Keep what's here" }).click();
    await p.waitForURL(`${SITE}/`, { timeout: 10000 });
    await p.goto(`https://${OLD}/r/${room}`);
    await p.waitForTimeout(1500);
    if (await p.getByText("Simpatico has moved").count()) fail("call links on the old address should not show the banner");
    await p.goto(`https://${OLD}/`);
    await p.getByRole("button", { name: "Later" }).click();
    await p.reload();
    await p.waitForTimeout(1500);
    if (await p.getByText("Simpatico has moved").count()) fail("Later should hide it for a while");
    const n = await (await browser.newContext()).newPage();
    await n.goto(BASE);
    await n.waitForTimeout(1500);
    if (await n.getByText("Simpatico has moved").count()) fail("the main address never shows it");
    await c.close();
  }

  step("The iPhone app at the new address: on its first start it brings its data over from the old address by itself");
  {
    const c = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "en-AU", ignoreHTTPSErrors: true, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 SimpaticoApp/1" });
    const p = await c.newPage();
    await p.goto(`https://${OLD}/support`);
    await p.evaluate(() => localStorage.setItem("talk.name", "Ezgi"));
    await seedTalk(p, "call-app-1");
    if (await p.getByText("Simpatico has moved").count()) fail("the app never shows the banner");
    await p.goto(`${SITE}/r/${room}`);
    await p.waitForURL(`${SITE}/r/${room}`, { timeout: 10000 });
    await p.waitForTimeout(500);
    const name = await p.evaluate(() => localStorage.getItem("talk.name"));
    const ids = await talkIds(p);
    if (name !== "Ezgi" || !ids.includes("call-app-1")) fail(`the app should bring its data over: ${name}, ${ids}`);
    await p.goto(`${SITE}/`);
    await p.waitForTimeout(800);
    if (!p.url().startsWith(SITE)) fail("it should only go to the old address once: " + p.url());
    console.log("  app: name and saved conversation brought over once, the call link it was opened on kept");
    await c.close();
  }

  step("A computer: \"Your browser will ask you next\"; an unanswered camera request shows how to allow it, Try again and the microphone only");
  {
    const c = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: "en-AU" });
    // The browser's prompt left unanswered: the first request never settles; later ones go through.
    await c.addInitScript(() => {
      const md = navigator.mediaDevices;
      const real = md.getUserMedia.bind(md);
      let n = 0;
      window.__asks = [];
      md.getUserMedia = (c) => { window.__asks.push(JSON.stringify(c)); return n++ === 0 ? new Promise(() => {}) : real(c); };
    });
    const p = await c.newPage();
    await p.goto(BASE);
    await p.evaluate(() => localStorage.setItem("talk.name", "Lena"));
    const r2 = (await (await fetch(`${BASE}/api/rooms`, { method: "POST" })).json()).code;
    await p.goto(`${BASE}/r/${r2}`);
    await p.getByText("Your browser will ask you next").waitFor({ timeout: 8000 });
    if (await p.getByText("Your phone will ask you next").count()) fail("a computer should not mention a phone");
    await p.getByRole("button", { name: "Continue" }).click();
    await p.getByText("Starting camera").waitFor();
    const t0 = Date.now();
    await p.getByText("Waiting for camera and microphone").waitFor({ timeout: 12000 });
    const waited = Date.now() - t0;
    if (waited < 6000) fail(`the help came too early (${waited} ms)`);
    await p.getByText("Allow camera and microphone from the icon in the address bar").waitFor();
    await p.getByRole("button", { name: "Try again" }).waitFor();
    console.log(`  help shown after ${Math.round(waited / 100) / 10} s`);
    await p.getByRole("button", { name: "Use the microphone only" }).click();
    await p.getByRole("button", { name: "Join call" }).waitFor({ timeout: 8000 });
    const asks = await p.evaluate(() => window.__asks);
    if (!asks.at(-1).includes("audio") || asks.at(-1).includes("video")) fail("microphone only should ask for audio only: " + asks.at(-1));
    console.log("  microphone only: asked for audio only, Join call ready");
    await c.close();
  }

  step("Joining without choosing a gender: name only, \"Prefer not to say\" by default");
  {
    const c = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: "en-AU", permissions: ["camera", "microphone"], isMobile: true, hasTouch: true });
    const p = await c.newPage();
    const r3 = (await (await fetch(`${BASE}/api/rooms`, { method: "POST" })).json()).code;
    await p.goto(`${BASE}/r/${r3}`);
    await p.getByLabel("Your name").fill("Sam");
    if (await p.locator(".gender-select").count()) fail("gender should sit behind More options");
    await p.getByRole("button", { name: "More options" }).click();
    const g = await p.locator(".gender-select").inputValue();
    if (g !== "x") fail("gender should default to Prefer not to say, is " + g);
    if (!(await p.getByText("Gender (optional)").count())) fail("the gender field should say it's optional");
    await p.getByRole("button", { name: /Join with video/ }).click();
    await p.locator(".call").waitFor({ timeout: 10000 });
    console.log("  joined with a name only");
    await c.close();
  }
  console.log("\nSITE E2E PASSED");
} catch (e) {
  console.log("\nSITE E2E FAILED:", e.message);
  process.exitCode = 1;
} finally {
  await browser.close();
  relay.close();
}
