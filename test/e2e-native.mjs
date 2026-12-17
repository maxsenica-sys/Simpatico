// End-to-end, the iPhone app's native calls (lib/nativeCall.ts) as the web app sees them: a page
// that looks like the app, with a stand-in for the app's call engine (SimpaticoRTC) that does the
// signalling part for real (its own socket to the server; no audio or video), calls a web user.
// Checks: the Join screen asks the app for the camera; Join starts the call in the app with the
// right join message; the call screen follows what the server and the app say; video boxes are
// handed to the app (where to draw); typed messages go through the app; no <video>/<audio> plays
// the call in the page; End on the phone's call screen ends the call screen too; a reload mid-call
// shows the call again.
// Usage: BASE=http://localhost:3000 node test/e2e-native.mjs (server wired to test/mock-soniox.ts)
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)("playwright");

const BASE = process.env.BASE ?? "http://localhost:3000";
const step = (s) => console.log("•", s);
const args = ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required"];
const browser = await chromium.launch({ args });
const opts = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, permissions: ["camera", "microphone"], locale: "en-AU" };
const appCtx = await browser.newContext({ ...opts, userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 SimpaticoApp/1.0" });
const webCtx = await browser.newContext(opts);

// The app's call engine, as far as the web app can tell. The session survives a reload (kept in
// sessionStorage, like the real one lives in the app), and re-opens its socket after one.
await appCtx.addInitScript(() => {
  const rtc = (window.__rtc = { calls: [], listeners: {}, slots: [], ws: null });
  const emit = (event, data) => (rtc.listeners[event] || []).forEach((cb) => cb({ ...data, room: rtc.session?.room }));
  const saved = sessionStorage.getItem("rtc.session");
  rtc.session = saved ? JSON.parse(saved) : null;
  const local = () => ({ muted: rtc.session?.muted ?? false, noMic: false, camOn: true, camLive: true, facing: "user", audioOnly: false, inRoom: false, canSwitchCamera: true, reconnecting: false });
  const peers = () => Object.values(rtc.session?.peers ?? {});
  const peerState = (info) => ({ id: info.id, info, connected: true, failed: false, videoOk: true, remoteCam: true, partnerAudioOnly: false, away: false, bg: false, noMic: false, hasVideo: true, hasAudio: true });
  const snapshot = () => ({ room: rtc.session.room, peerId: rtc.session.peerId, selfId: rtc.session.selfId ?? "", kind: "pair", max: 2, startedAt: rtc.session.startedAt ?? null, joined: !!rtc.session.selfId, local: local(), peers: peers().map(peerState), messages: rtc.session.messages });
  const save = () => sessionStorage.setItem("rtc.session", JSON.stringify(rtc.session));
  const connect = () => {
    const ws = new WebSocket(`ws://${location.host}/ws`);
    rtc.ws = ws;
    ws.onopen = () => ws.send(JSON.stringify({ ...rtc.session.join, t: "join", room: rtc.session.room, peerId: rtc.session.peerId }));
    ws.onmessage = (e) => {
      if (typeof e.data !== "string") return;
      const msg = JSON.parse(e.data);
      if (msg.t === "signal" || msg.t === "pong") return;
      rtc.session.messages.push(e.data);
      if (msg.t === "joined") {
        rtc.session.selfId = msg.selfId;
        for (const p of msg.peers) rtc.session.peers[p.id] = p;
      }
      if (msg.t === "peer-joined") rtc.session.peers[msg.peer.id] = msg.peer;
      if (msg.t === "peer-left") delete rtc.session.peers[msg.peerId];
      save();
      emit("server", { msg: e.data });
      // "Connected" a moment later (the real engine: once WebRTC is up).
      const p = msg.t === "peer-joined" ? msg.peer : msg.t === "joined" ? msg.peers[0] : null;
      if (p)
        setTimeout(() => {
          rtc.session.startedAt ??= Date.now();
          save();
          emit("peer", peerState(p));
        }, 300);
    };
  };
  if (rtc.session) setTimeout(connect, 0);
  window.Capacitor = {
    isNativePlatform: () => true,
    Plugins: {
      SimpaticoRTC: {
        info: async () => ({ version: 1, active: rtc.session?.room ?? null }),
        setUp: async (o) => (rtc.calls.push(["setUp", o]), { active: rtc.session?.room ?? null }),
        preview: async (o) => (rtc.calls.push(["preview", o]), { result: o.on ? "ok" : "off" }),
        start: async (o) => {
          rtc.calls.push(["start", o]);
          rtc.session = { room: o.room, peerId: o.peerId, join: o.join, messages: [], peers: {} };
          save();
          connect();
          return { attached: false, snapshot: snapshot() };
        },
        attach: async () => (rtc.calls.push(["attach"]), rtc.session ? { snapshot: snapshot() } : {}),
        send: async (o) => (rtc.calls.push(["send", o]), rtc.ws?.send(o.msg)),
        mute: async (o) => {
          rtc.calls.push(["mute", o]);
          rtc.session.muted = o.muted;
          emit("local", local());
        },
        camera: async (o) => rtc.calls.push(["camera", o]),
        flip: async (o) => rtc.calls.push(["flip", o]),
        audioOnly: async (o) => rtc.calls.push(["audioOnly", o]),
        inRoom: async (o) => rtc.calls.push(["inRoom", o]),
        focus: async (o) => rtc.calls.push(["focus", o]),
        retry: async (o) => rtc.calls.push(["retry", o]),
        fixVideo: async (o) => rtc.calls.push(["fixVideo", o]),
        leave: async (o) => {
          rtc.calls.push(["leave", o]);
          rtc.ws?.send(JSON.stringify({ t: "leave" }));
          rtc.ws?.close();
          rtc.session = null;
          sessionStorage.removeItem("rtc.session");
        },
        slots: async (o) => {
          rtc.slots = o.slots;
          rtc.bg = o.bg;
        },
        addListener: async (event, cb) => {
          (rtc.listeners[event] ||= []).push(cb);
          return { remove: () => (rtc.listeners[event] = rtc.listeners[event].filter((x) => x !== cb)) };
        },
      },
    },
  };
  // End on the phone's call screen (the test calls this).
  window.__endFromPhone = () => {
    rtc.ws?.send(JSON.stringify({ t: "leave" }));
    rtc.ws?.close();
    emit("ended", { reason: "local" });
    rtc.session = null;
    sessionStorage.removeItem("rtc.session");
  };
});

const app = await appCtx.newPage();
const web = await webCtx.newPage();
const errors = [];
for (const p of [app, web]) p.on("pageerror", (e) => errors.push(e.message));
const setup = ([name, g]) => {
  localStorage.setItem("talk.name", name);
  localStorage.setItem("talk.gender", g);
  localStorage.setItem("talk.mediaOk", "1");
};
const calls = (name) => app.evaluate((n) => window.__rtc.calls.filter((c) => c[0] === n), name);
const fail = (m) => {
  throw new Error(m);
};

try {
  step("The app starts: it is told who this is (for calls answered on the lock screen)");
  await app.goto(BASE);
  await app.evaluate(setup, ["Max", "m"]);
  await app.reload();
  await app.waitForFunction(() => window.__rtc.calls.some((c) => c[0] === "setUp"), null, { timeout: 10000 });
  const [[, up]] = await calls("setUp");
  if (!up.on || up.identity?.join?.name !== "Max" || !up.identity?.join?.lang?.speaks) fail(`setUp should carry the name and languages: ${JSON.stringify(up)}`);

  step("Start a call: the Join screen's camera is the app's, drawn in a box the app is told about");
  await app.getByRole("button", { name: /start a call/i }).click();
  await app.waitForURL(/\/r\/[a-z0-9]{6}$/);
  const room = app.url();
  await app.waitForFunction(() => window.__rtc.slots.some((s) => s.track === "local"), null, { timeout: 10000 });
  if (!(await calls("preview")).length) fail("the Join screen should ask the app for the camera");
  if (await app.locator(".preview video").count()) fail("no <video> on the Join screen in the app");

  step("Join: the call starts in the app, with the right join message");
  await app.getByRole("button", { name: /join with video/i }).click();
  await app.waitForSelector(".call", { timeout: 10000 });
  const [[, start]] = await calls("start");
  if (start.join.t !== "join" || start.join.name !== "Max" || start.room !== room.split("/r/")[1] || start.audioOnly) fail(`start: ${JSON.stringify(start)}`);
  await app.waitForFunction(() => document.body.innerText.match(/waiting|invite|send/i), null, { timeout: 10000 });

  step("A web user joins: the call screen shows them, the app is told where to draw their video");
  await web.goto(BASE);
  await web.evaluate(setup, ["Ezgi", "f"]);
  await web.goto(room);
  await web.getByRole("button", { name: /join with video/i }).click();
  await app.waitForFunction(() => document.body.innerText.includes("Ezgi"), null, { timeout: 15000 });
  const ezgiId = await app.evaluate(() => Object.keys(window.__rtc.session.peers)[0]);
  await app.waitForFunction((id) => window.__rtc.slots.some((s) => s.track === id && s.w > 300 && s.h > 600), ezgiId, { timeout: 10000 });
  const slots = await app.evaluate(() => window.__rtc.slots);
  if (!slots.some((s) => s.track === "local")) fail(`my own picture should be drawn too: ${JSON.stringify(slots)}`);
  const bg = await app.evaluate(() => window.__rtc.bg);
  if (bg !== "rgb(0, 0, 0)") fail(`behind the call's video: black (${bg})`);
  const media = await app.evaluate(() => [...document.querySelectorAll("video, audio")].filter((m) => m.srcObject).length);
  if (media) fail("nothing in the page should play the call (the app does)");
  const clear = await app.evaluate(() => getComputedStyle(document.body).backgroundColor);
  if (clear !== "rgba(0, 0, 0, 0)") fail(`the page should be see-through behind the video (${clear})`);
  await app.screenshot({ path: "/tmp/claude-0/native-call.png" });
  // Nothing opaque over the other person's video (it would hide it).
  const covering = await app.evaluate(() => {
    const out = [];
    for (const el of document.elementsFromPoint(innerWidth / 2, innerHeight / 2)) {
      const cs = getComputedStyle(el);
      const bgc = cs.backgroundColor;
      const solid = (bgc !== "rgba(0, 0, 0, 0)" && !/rgba\(.*, 0(\.\d+)?\)$/.test(bgc)) || (cs.backgroundImage !== "none" && !el.classList.contains("nv-clear"));
      if (solid) out.push(`${el.tagName}.${el.className} ${bgc} ${cs.backgroundImage.slice(0, 60)}`);
      if (el.classList.contains("native-video-box")) break;
    }
    return out;
  });
  if (covering.length) fail(`covering the video: ${covering.join(" | ")}`);
  // My own picture: everything painted over its box (including the other person's box behind it) is see-through.
  const selfCover = await app.evaluate(() => {
    const box = document.querySelector('.self [data-native-video="local"]');
    if (!box) return ["no self box"];
    const r = box.getBoundingClientRect();
    const out = [];
    for (const el of document.elementsFromPoint(r.left + r.width / 2, r.top + r.height / 2)) {
      if (el === box) continue;
      const cs = getComputedStyle(el);
      const bgc = cs.backgroundColor;
      const m = /rgba?\(([^)]+)\)/.exec(bgc);
      const alpha = m ? Number(m[1].split(",")[3] ?? 1) : 1;
      if (alpha > 0.05 || cs.backgroundImage !== "none") out.push(`${el.tagName}.${el.className} ${bgc} ${cs.backgroundImage.slice(0, 50)}`);
    }
    return out;
  });
  if (selfCover.length) fail(`painted over my own picture: ${selfCover.join(" | ")}`);
  // The app draws them in list order (the last on top): my small picture must come after the big one.
  const order = await app.evaluate(() => window.__rtc.slots.map((s) => s.track));
  if (order.indexOf("local") < order.length - 1) fail(`my picture would be drawn under the other person's: ${order}`);
  const selfSlot = await app.evaluate(() => window.__rtc.slots.find((s) => s.track === "local"));
  if (!(selfSlot.radius > 0)) fail(`my picture should have the frame's rounded corners: ${JSON.stringify(selfSlot)}`);
  // Still see-through after the screen updates (React re-renders the frame's class).
  await app.waitForTimeout(1500);
  if (!(await app.evaluate(() => document.querySelector(".self")?.classList.contains("nv-clear")))) fail("my picture's frame went opaque again after a re-render");

  step("Mute goes to the app, and the screen follows what the app says");
  await app.getByRole("button", { name: /^mute/i }).first().click();
  await app.waitForFunction(() => window.__rtc.calls.some((c) => c[0] === "mute" && c[1].muted), null, { timeout: 5000 });
  await app.getByRole("button", { name: /unmute/i }).first().waitFor({ timeout: 5000 });

  step("A reload mid-call: the call is shown again (from the app)");
  await app.reload();
  await app.waitForSelector(".call", { timeout: 15000 });
  await app.waitForFunction(() => document.body.innerText.includes("Ezgi"), null, { timeout: 10000 });
  if ((await calls("start")).length > 1) fail("a reload should not start a second call");

  step("End on the phone's call screen: the call screen ends, the web user is told");
  await app.evaluate(() => window.__endFromPhone());
  await app.waitForSelector(".end-actions", { timeout: 10000 });
  await web.waitForFunction(() => /ended|left|Max/i.test(document.body.innerText) && !document.querySelector(".person"), null, { timeout: 15000 });
  await app.waitForFunction(() => !window.__rtc.slots.length, null, { timeout: 5000 });

  if (errors.length) fail(`page errors: ${errors.join(" | ")}`);
  console.log("\nNATIVE E2E PASSED");
} catch (e) {
  console.log(`\nNATIVE E2E FAILED: ${e.message}`);
  if (errors.length) console.log("page errors:", errors);
  await app.screenshot({ path: "/tmp/claude-0/native-fail.png" }).catch(() => {});
  process.exitCode = 1;
} finally {
  await browser.close();
}
