// The other person is told the call ended, within 2 seconds, with the chat open or closed: when
// they press End; when they close the tab, at once that they're reconnecting and the end after
// the reload grace (a closed tab and a reload look the same: server/rooms.ts RELOAD_GRACE_MS);
// and (after the reconnect timeout) when their network is lost. In a group, one person leaving
// doesn't end it for the others.
// Usage: BASE=... node test/e2e-ended.mjs (after test/e2e.mjs has written test/speech.wav).
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import net from "node:net";
const { chromium } = createRequire(import.meta.url)("playwright");
const BASE = process.env.BASE ?? "http://localhost:3000";
const wav = fileURLToPath(new URL("./speech.wav", import.meta.url));
if (!existsSync(wav)) throw new Error("run test/e2e.mjs once first (it writes test/speech.wav)");
const out = (f) => fileURLToPath(new URL(`./out/${f}`, import.meta.url));
const browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`, "--autoplay-policy=no-user-gesture-required"] });
const ctx = (locale = "en-AU") => browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, locale, permissions: ["microphone", "camera"] });
const step = (s) => console.log("• " + s);
const ENDED = { "en-AU": "Call ended", "tr-TR": "Arama sona erdi" };

/**
 * A relay in front of the server, for "the network is lost": frozen, it stops passing anything on
 * but closes nothing, as when a phone loses its signal (the server only notices by its pings going
 * unanswered). Playwright's offline switch can't do this: it leaves open WebSockets working.
 */
const target = new URL(BASE);
const links = new Set();
let frozen = false;
const relay = net.createServer((client) => {
  const up = net.connect(Number(target.port || 80), target.hostname);
  const pass = (from, to) => from.on("data", (d) => { if (!frozen) to.write(d); });
  pass(client, up);
  pass(up, client);
  const end = () => { if (frozen) return; client.destroy(); up.destroy(); };
  client.on("error", end).on("close", end);
  up.on("error", end).on("close", end);
  links.add(client);
});
await new Promise((r) => relay.listen(0, "127.0.0.1", r));
const RELAY = `http://localhost:${relay.address().port}`;

/** A person on a new phone with a name (no gender: it's optional). */
async function person(name, locale = "en-AU", base = BASE) {
  const c = await ctx(locale);
  const p = await c.newPage();
  p.on("pageerror", (e) => console.log(`[${name} pageerror]`, e.message));
  await p.goto(base);
  await p.evaluate((n) => localStorage.setItem("talk.name", n), name);
  return { c, p, name, locale };
}
async function join(who, url) {
  await who.p.goto(url);
  await who.p.getByRole("button", { name: /Join with video|Görüntülü katıl|Join audio only|Join/ }).first().click();
  await who.p.locator(".call").waitFor({ timeout: 15000 });
}
async function newRoom(kind = "pair") {
  const r = await fetch(`${BASE}/api/rooms${kind === "group" ? "?kind=group" : ""}`, { method: "POST" });
  return `${BASE}/r/${(await r.json()).code}`;
}
const connected = (who) => who.p.waitForFunction(() => document.querySelector(".call") && !document.querySelector(".call-status"), null, { timeout: 25000 }).catch(() => {});

/** How long until `who` sees "Call ended" (visible, on top), or throws after `limit` ms. */
async function seesEnded(who, limit, label) {
  const t0 = Date.now();
  await who.p.getByText(ENDED[who.locale], { exact: false }).first().waitFor({ state: "visible", timeout: limit }).catch(async () => {
    await who.p.screenshot({ path: out(`ended-fail-${label.replace(/\W+/g, "-")}.png`) });
    throw new Error(`${label}: ${who.name} did not see "${ENDED[who.locale]}" within ${limit} ms`);
  });
  const ms = Date.now() - t0;
  // On top: nothing (the chat) covers it.
  const onTop = await who.p.evaluate((txt) => {
    const el = [...document.querySelectorAll("h1, h2, p, div, span")].find((e) => e.childElementCount === 0 && e.textContent?.includes(txt) && e.getBoundingClientRect().height > 0);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && (hit === el || el.contains(hit) || hit.contains(el));
  }, ENDED[who.locale]);
  if (!onTop) {
    await who.p.screenshot({ path: out(`ended-covered-${label.replace(/\W+/g, "-")}.png`) });
    throw new Error(`${label}: "${ENDED[who.locale]}" is there but covered`);
  }
  console.log(`  ${label}: ${who.name} saw "${ENDED[who.locale]}" after ${ms} ms`);
  return ms;
}

async function pairCase(label, { chat, how }) {
  frozen = false;
  const host = await person("Max", "en-AU", how === "offline" ? RELAY : BASE);
  const guest = await person("Ayşe", "tr-TR");
  const url = await newRoom();
  await join(host, how === "offline" ? url.replace(BASE, RELAY) : url);
  await join(guest, url);
  await connected(guest);
  await guest.p.waitForTimeout(1500);
  if (chat) {
    await guest.p.locator(".call").dispatchEvent("mousemove");
    await guest.p.getByRole("button", { name: /Sohbeti aç|Open chat/ }).first().click();
    await guest.p.locator(".transcript, [role=dialog]").first().waitFor({ timeout: 5000 });
  }
  if (how === "end") {
    await host.p.locator(".call").dispatchEvent("mousemove");
    await host.p.getByRole("button", { name: "End call" }).click();
  } else if (how === "close") {
    await host.p.close();
  } else if (how === "offline") {
    frozen = true;
    await host.c.setOffline(true);
  }
  // A closed tab: "Max is reconnecting…" at once, in case it was a reload, then the end.
  if (how === "close") await guest.p.getByText("Max yeniden bağlanıyor…").first().waitFor({ state: "attached", timeout: 2000 });
  // Lost network: the guest's side waits out the reconnect timeout first (RECONNECT_MS below).
  const limit = how === "offline" ? RECONNECT_MS + 2000 : how === "close" ? RELOAD_GRACE_MS + 2000 : 2000;
  const ms = await seesEnded(guest, limit, label);
  await guest.p.screenshot({ path: out(`ended-${label.replace(/\W+/g, "-")}.png`) });
  await host.c.close().catch(() => {});
  await guest.c.close();
  return ms;
}

// A lost network is noticed by the server's pings (every 20 s, so up to 40 s), then the seat waits
// out the dropped-connection grace (server/rooms.ts, SEAT_GRACE_MS, 90 s).
const RECONNECT_MS = Number(process.env.RECONNECT_MS ?? 40000 + 90000);
const RELOAD_GRACE_MS = 15000;

try {
  step("Host presses End, guest has the chat open");
  await pairCase("End, chat open", { chat: true, how: "end" });
  step("Host presses End, guest's chat closed");
  await pairCase("End, chat closed", { chat: false, how: "end" });
  step("Host closes the tab, guest has the chat open");
  await pairCase("Tab closed, chat open", { chat: true, how: "close" });
  step("Host loses the network, guest has the chat open (after the reconnect timeout)");
  await pairCase("Network lost, chat open", { chat: true, how: "offline" });

  step("Group: one person leaves, the others carry on");
  const url = await newRoom("group");
  const g = [await person("Max"), await person("Ayşe", "tr-TR"), await person("Lena")];
  for (const x of g) await join(x, url);
  await connected(g[1]);
  await g[1].p.waitForTimeout(2000);
  await g[0].p.locator(".call").dispatchEvent("mousemove");
  await g[0].p.getByRole("button", { name: "End call" }).click();
  await g[0].p.getByText("Call ended").waitFor({ timeout: 5000 });
  await g[1].p.waitForTimeout(3000);
  for (const x of g.slice(1)) {
    if (await x.p.getByText(ENDED[x.locale]).count()) throw new Error(`group: ${x.name} should still be in the call after one person left`);
    if (!(await x.p.locator(".call").count())) throw new Error(`group: ${x.name} left the call screen`);
  }
  console.log("  group: the other two are still in the call");
  for (const x of g) await x.c.close();
  console.log("\nENDED E2E PASSED");
} catch (e) {
  console.log("\nENDED E2E FAILED:", e.message);
  process.exitCode = 1;
} finally {
  await browser.close();
  relay.close();
  for (const l of links) l.destroy();
}
