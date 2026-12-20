// "Scan" on the call card: the camera (here a fake one showing a QR code) reads someone's
// Simpatico code and opens it; a code that isn't ours says so and keeps looking; links to the
// app's address (old or new, with or without www) all count, anything else doesn't.
// Against a running server. Usage: BASE=http://localhost:3000 node test/e2e-scan.mjs
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const QRCode = require("qrcode");

const BASE = (process.env.BASE ?? "http://localhost:3000").replace(/\/$/, "");
const step = (s) => console.log("• " + s);
const browser = await chromium.launch();

/** A phone whose back camera sees `qrText` as a QR code. */
async function phone(qrText) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const modules = QRCode.create(qrText, { errorCorrectionLevel: "M" }).modules;
  await ctx.addInitScript(
    ({ size, bits }) => {
      try {
        sessionStorage.setItem("talk.splash", "1");
        localStorage.setItem("talk.name", "Max");
      } catch {}
      // The camera: a canvas with the code on white, as a video stream.
      navigator.mediaDevices.getUserMedia = async () => {
        const c = document.createElement("canvas");
        const cell = 10;
        const pad = 4 * cell;
        c.width = c.height = size * cell + pad * 2;
        const g = c.getContext("2d");
        const draw = () => {
          g.fillStyle = "#fff";
          g.fillRect(0, 0, c.width, c.height);
          g.fillStyle = "#000";
          for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (bits[y * size + x]) g.fillRect(pad + x * cell, pad + y * cell, cell, cell);
        };
        draw();
        setInterval(draw, 100);
        return c.captureStream(10);
      };
    },
    { size: modules.size, bits: Array.from(modules.data) },
  );
  return ctx.newPage();
}

async function openScanner(page) {
  await page.goto(BASE + "/");
  await page.locator(".card-chip").click();
  await page.getByRole("tab", { name: "Scan" }).click();
  await page.locator(".qr-scan").waitFor();
}

try {
  step("Someone's call card: opens their call here");
  const room = (await (await fetch(BASE + "/api/rooms", { method: "POST" })).json()).code;
  let p = await phone(`https://simpaticocalls.com/r/${room}`);
  await openScanner(p);
  await p.waitForURL(new RegExp(`/r/${room}$`), { timeout: 15000 });
  console.log("  opened /r/" + room);
  await p.context().close();

  step("The www address and the old address count too");
  for (const host of ["www.simpaticocalls.com", "talk-calls.fly.dev"]) {
    p = await phone(`https://${host}/r/${room}`);
    await openScanner(p);
    await p.waitForURL(new RegExp(`/r/${room}$`), { timeout: 15000 });
    console.log(`  ${host}: opened`);
    await p.context().close();
  }

  step("Someone else's QR code: says so, keeps looking, never leaves");
  p = await phone("https://example.com/r/abcdefghij");
  await openScanner(p);
  await p.getByText("That's not a Simpatico code").waitFor({ timeout: 15000 });
  if (new URL(p.url()).pathname !== "/") throw new Error("left the page for a code that isn't ours");
  console.log("  said: That's not a Simpatico code");

  step("My code: back to the call card, the camera off; Close: the sheet closes");
  await p.getByRole("tab", { name: "My code" }).click();
  await p.locator(".qr-scan").waitFor({ state: "detached" });
  await p.getByRole("button", { name: "Copy link" }).waitFor();
  await p.getByRole("tab", { name: "Scan" }).click();
  await p.locator(".qr-scan").waitFor();
  await p.getByRole("button", { name: "Close" }).first().click();
  await p.locator(".qr-scan").waitFor({ state: "detached" });
  await p.locator(".bsheet").waitFor({ state: "detached" });
  await p.context().close();

  console.log("\nSCAN E2E PASSED");
} catch (e) {
  console.error("\nSCAN E2E FAILED:", e.message);
  process.exitCode = 1;
} finally {
  await browser.close();
}
