import { createServer } from "node:http";
import { CODE_KINDS, allowance, isOwner, listCodes, makeCode, unlock, validDevice } from "./server/usage";
import { storeRoute } from "./server/plans";
import { parse } from "node:url";
import next from "next";
import { WebSocketServer, type WebSocket } from "ws";
import { sanitizeLang } from "./shared/lang";
import type { ClientMsg } from "./shared/protocol";
import { clientError, dashboard, feedback, source } from "./server/admin";
import { appUpdateRoute, crashRoute } from "./server/crash";
import { layoutRoute } from "./server/layout";
import { getIceServers } from "./server/ice";
import { startPhrasebookSchedule } from "./server/phrasebook";
import { blockRoute, isBlocked, reportRoute } from "./server/blocks";
import { limited, noteSeat, notifyWaiting, pushKey, pushSubscribe, pushUnsubscribe, pushVoip, readBody } from "./server/push";
import { askEnd, askFor, askReplyRoute, askRoute, type AskReply } from "./server/ask";
import { apnsConfigured, setApnsKey } from "./server/apns";
import { getRoom, wasRoom } from "./server/rooms";
import { ringFrom, ringIn } from "./server/ring";
import { callerGone, callerOf, endRing, mayAnswer, missedFor, retellCaller, ringDeliveredRoute, ringReplyRoute, ringStateRoute, startRing, tellCaller } from "./server/calling";
import { voipTestRoute, voipTestState } from "./server/ringtest";
import { saveUpload, serveMedia } from "./server/media";
import { InPersonSession } from "./server/inperson";
import type { InPersonClientMsg } from "./shared/protocol";
import { append, dataFile, device } from "./server/store";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { wwwRedirect } from "./shared/site";
import { addAppBanner, getAppRoute } from "./server/getapp";

/** The iPhone app (Team ID + bundle ID) opens these paths when one is tapped outside the app. */
const APP_SITE_ASSOCIATION = JSON.stringify({
  applinks: {
    apps: [],
    details: [
      {
        appIDs: ["P5C9YZ5CFB.app.simpatico"],
        appID: "P5C9YZ5CFB.app.simpatico",
        paths: ["/r/*"],
        components: [
          { "/": "/r/*", comment: "call links and call cards" },
          { "/": "/", "?": { code: "*" }, comment: "codes" },
        ],
      },
    ],
  },
});

/** Client events kept on disk to diagnose dropped calls: connection health only. */
const CONN_EVENTS = new Set(["native_fallback", "ice_connected", "ice_failed", "connect_timeout", "heal", "signal_failed", "offer_failed", "weak_network", "weak_network_dismissed", "weak_network_reask", "connection_drop", "socket_back", "away", "back", "reconnected", "gave_up"]);
import { log } from "./server/log";
import { refineConfigured } from "./server/refine";
import { broadcast, catchUp, claimHost, createRoom, disconnect, handOver, pageClosing, ensureRoom, info, others, relayStatus, removePeer, seat, send, reportLine, setCaptionStyle, typedText, setInRoom, setMuted, speakerAudio, stopSpeaking, type Peer, type Room } from "./server/rooms";
import { sonioxConfigured } from "./server/soniox";

const dev = process.env.NODE_ENV !== "production";
const port = Number(process.env.PORT ?? 3000);
const app = next({ dev, hostname: "0.0.0.0", port });
const handle = app.getRequestHandler();

function json(res: import("node:http").ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

await app.prepare();

/**
 * Calls live in one server's memory, so only the main server (Frankfurt) runs them. Any other
 * server (Sydney) only hands out the app's pages, so the app opens fast nearby; everything about
 * calls, accounts and saved data is passed on to the main server by Fly ("fly-replay").
 */
const MAIN_REGION = process.env.PRIMARY_REGION ?? "fra";
const isMain = !process.env.FLY_REGION || process.env.FLY_REGION === MAIN_REGION;
const toMain = { "fly-replay": `region=${MAIN_REGION}`, "Cache-Control": "no-store" };

if (isMain) startPhrasebookSchedule();

const server = createServer((req, res) => {
  const url = parse(req.url ?? "/", true);
  const path = url.pathname ?? "/";
  if (path === "/healthz") return json(res, 200, { ok: true });
  // Links that open the iPhone app (Universal Links): call links, call cards and codes. Apple
  // reads this once per install; served as is on every address (no redirect, or Apple ignores it).
  if (path === "/.well-known/apple-app-site-association" || path === "/apple-app-site-association") {
    req.resume();
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "public, max-age=3600" });
    return void res.end(APP_SITE_ASSOCIATION);
  }
  // www: one address only, so a phone keeps one set of data (pages only; never the server's own addresses).
  const to = wwwRedirect(req.headers.host, req.url ?? "/");
  if (to) {
    req.resume();
    res.writeHead(308, { Location: to, "Cache-Control": "public, max-age=86400" });
    return void res.end();
  }
  // "Please update" for old iPhone app builds (server/crash.ts): the same answer from every server.
  if (path === "/api/app/update" && req.method === "GET") return appUpdateRoute(res);
  // The app's App Store id (server/getapp.ts): answered by any server, nearby.
  if (path === "/api/get-app" && req.method === "GET") return getAppRoute(res);
  if (!isMain && (path.startsWith("/api/") || path === "/admin")) {
    req.resume();
    res.writeHead(307, toMain);
    return void res.end();
  }
  if (path === "/api/feedback" && req.method === "POST") return void feedback(req, res);
  if (path === "/api/client-error" && req.method === "POST") return void clientError(req, res);
  if (path === "/api/client-layout" && req.method === "POST") return void layoutRoute(req, res);
  if (path === "/api/diag/crash" && req.method === "POST") return void crashRoute(req, res);
  if (path === "/api/source" && req.method === "POST") return void source(req, res);
  if (path === "/admin" && req.method === "GET") return dashboard(typeof url.query.token === "string" ? url.query.token : undefined, res);
  if (path === "/api/push/key" && req.method === "GET") return pushKey(res);
  if (path === "/api/leave" && req.method === "POST") return void leaveBeacon(req, res);
  if (path === "/api/mute" && req.method === "POST") return void muteRoute(req, res);
  if (path === "/api/block" && req.method === "POST") return void blockRoute(req, res);
  if (path === "/api/report-person" && req.method === "POST") return void reportRoute(req, res);
  if (path === "/api/active" && req.method === "POST") return void markActive(req, res);
  if (path === "/api/ring/reply" && req.method === "POST") return void ringReplyRoute(req, res);
  if (path === "/api/ring/delivered" && req.method === "POST") return void ringDeliveredRoute(req, res);
  if (path === "/api/ring/state" && req.method === "GET") return ringStateRoute(url.query.room, url.query.seat, res);
  if (path === "/api/ask" && req.method === "POST") return void askRoute(req, res);
  if (path === "/api/ask/reply" && req.method === "POST") return void askReplyRoute(req, res);
  if (path === "/api/waiting" && req.method === "GET") return presence(typeof url.query.codes === "string" ? url.query.codes : "", res);
  if (path === "/api/push/subscribe" && req.method === "POST") return void pushSubscribe(req, res);
  if (path === "/api/push/unsubscribe" && req.method === "POST") return void pushUnsubscribe(req, res);
  if (path === "/api/push/voip" && req.method === "POST") return void pushVoip(req, res);
  if (path === "/api/push/voip/test" && req.method === "POST") return void voipTestRoute(req, res);
  const vt = path.match(/^\/api\/push\/voip\/test\/([\w-]{16,64})$/);
  if (vt && req.method === "GET") return voipTestState(vt[1], res);
  if (path === "/api/usage" && req.method === "GET") {
    const id = url.query.device;
    if (!validDevice(id)) return json(res, 400, { error: "bad-request" });
    return json(res, 200, allowance(id));
  }
  if (path === "/api/unlock" && req.method === "POST") return void unlockRoute(req, res);
  // Paid plans bought in the iPhone app, and Apple's messages about them (server/plans.ts).
  if (path.startsWith("/api/store/")) return void storeRoute(req, res, path);
  if (path === "/api/codes" && req.method === "POST") return void makeCodeRoute(req, res);
  if (path === "/api/codes" && req.method === "GET") {
    const list = validDevice(url.query.device) ? listCodes(url.query.device as string) : null;
    return list ? json(res, 200, { codes: list }) : json(res, 403, { error: "not-owner" });
  }
  if (path === "/api/apns/key" && req.method === "POST") return void apnsKeyRoute(req, res);
  if (path === "/api/apns/key" && req.method === "GET") {
    return isOwner(url.query.device) ? json(res, 200, { configured: apnsConfigured() }) : json(res, 403, { error: "not-owner" });
  }
  // Calls run natively in the iPhone app (lib/nativeCall.ts); NATIVE_CALLS=off turns that off for
  // every phone at its next start (calls then run in the page, as before).
  if (path === "/api/native-calls" && req.method === "GET") {
    // Asked only by the iPhone app build that has native calls (nothing about the phone is logged).
    log("native_calls_check", {});
    return json(res, 200, { on: process.env.NATIVE_CALLS !== "off" });
  }
  if (path === "/api/rooms" && req.method === "POST") {
    const kind = url.query.kind === "group" ? "group" : "pair";
    const room = createRoom(kind);
    return room ? json(res, 201, { code: room.code, kind: room.kind, max: room.max }) : json(res, 503, { error: "busy" });
  }
  // Photos and videos in a call's messages: sent by someone in the call, seen by the others.
  const up = path.match(/^\/api\/media\/([a-z0-9]{6}|[a-z0-9]{10})$/i);
  if (up && req.method === "POST") return void mediaUpload(req, res, up[1].toLowerCase());
  const dl = path.match(/^\/api\/media\/([a-z0-9]{6}|[a-z0-9]{10})\/([0-9a-f]{32})$/i);
  if (dl && (req.method === "GET" || req.method === "HEAD")) return serveMedia(req, res, dl[1].toLowerCase(), dl[2].toLowerCase());
  const m = path.match(/^\/api\/rooms\/([a-z0-9]{6}|[a-z0-9]{10})$/i);
  if (m && req.method === "GET") {
    const room = ensureRoom(m[1]);
    // Gone: "ended" if this link was real (its call is over), else "not-found" (mistyped or made up).
    if (!room) return json(res, 404, { error: wasRoom(m[1]) ? "ended" : "not-found" });
    // Whoever opens a link sees who is waiting in there: the first name they will see on joining
    // anyway (the home screen's "Waiting now" already tells it to anyone holding the code). Not to
    // a seat that person has blocked, and never more than the first name.
    const seat = typeof url.query.seat === "string" ? url.query.seat : "";
    const there = [...room.peers.values()].find((p) => p.ws && p.id !== seat);
    const host = there && !isBlocked(room.code, seat) ? there.name.split(/\s+/)[0] : undefined;
    return json(res, 200, { code: room.code, peers: room.peers.size, kind: room.kind, max: room.max, host });
  }
  // iPhone and iPad browsers, once the app is on the App Store: Safari's "Get the app" banner.
  addAppBanner(req, res, path);
  handle(req, res, url);
});

async function mediaUpload(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse, code: string) {
  const room = getRoom(code);
  const peerId = String(req.headers["x-peer"] ?? "");
  const peer = room?.peers.get(peerId);
  // Only someone in the call right now, with the key they got when they joined.
  if (!room || !peer || !peer.ws || String(req.headers["x-key"] ?? "") !== peer.mediaKey) {
    req.resume();
    return json(res, 403, { error: "not-in-call" });
  }
  const r = await saveUpload(req, room.code, peer.id);
  if (typeof r === "string") {
    req.resume();
    return json(res, r === "bad-type" ? 415 : r === "too-big" ? 413 : r === "full" ? 507 : 400, { error: r });
  }
  broadcast(room, { t: "media", id: r.id, from: peer.id, kind: r.kind, mime: r.mime, size: r.size }, peer);
  json(res, 201, { id: r.id, kind: r.kind });
}

const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
const nextUpgrade = app.getUpgradeHandler();
// In person: one phone, two people, one stream (server/inperson.ts).
const ipWss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
ipWss.on("connection", (ws, req) => {
  const session = new InPersonSession(ws, device(req.headers["user-agent"]));
  alive.add(ws);
  ws.on("pong", () => alive.add(ws));
  ws.on("message", (data, isBinary) => {
    const buf = data as Buffer;
    if (isBinary) {
      // Byte 0 is the frame's level (dBFS + 120).
      if (buf.length > 1) session.audio(buf.subarray(1), buf[0] - 120);
      return;
    }
    let msg: InPersonClientMsg;
    try {
      msg = JSON.parse(buf.toString());
    } catch {
      return;
    }
    session.message(msg);
  });
  ws.on("close", () => session.close("closed"));
});
setInterval(() => {
  for (const ws of ipWss.clients) {
    if (!alive.has(ws)) {
      ws.terminate();
      continue;
    }
    alive.delete(ws);
    ws.ping();
  }
}, 20_000).unref();

server.on("upgrade", (req, socket, head) => {
  const path = parse(req.url ?? "").pathname;
  if (!isMain && (path === "/ws" || path === "/ws/inperson")) {
    socket.end(`HTTP/1.1 307 Temporary Redirect\r\nfly-replay: region=${MAIN_REGION}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    return;
  }
  if (path === "/ws") {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  } else if (path === "/ws/inperson") {
    ipWss.handleUpgrade(req, socket, head, (ws) => ipWss.emit("connection", ws, req));
  } else {
    nextUpgrade(req, socket, head); // dev HMR
  }
});

const alive = new WeakSet<WebSocket>();
setInterval(() => {
  for (const ws of wss.clients) {
    if (!alive.has(ws)) {
      ws.terminate();
      continue;
    }
    alive.delete(ws);
    ws.ping();
  }
}, 20_000).unref();

wss.on("connection", (ws, req) => {
  alive.add(ws);
  const devName = device(req.headers["user-agent"]);
  // The iPhone app's own call engine (NativeCall.swift) connects with the phone's networking
  // (CFNetwork), not from the page: its join also says so (`engine`), from app builds that know to.
  const nativeUa = /CFNetwork\//.test(req.headers["user-agent"] ?? "");
  ws.on("pong", () => alive.add(ws));
  let room: Room | undefined;
  let peer: Peer | undefined;

  ws.on("message", async (data, isBinary) => {
    if (isBinary) {
      const buf = data as Buffer;
      if (peer && room?.peers.get(peer.id) === peer && buf.length > 1) speakerAudio(room, peer, buf[0] - 120, buf.subarray(1));
      return;
    }
    let msg: ClientMsg;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return;
    }

    if (msg.t === "ping") return send(ws, { t: "pong" });

    if (msg.t === "join") {
      const lang = sanitizeLang(msg.lang);
      if (typeof msg.room !== "string" || typeof msg.peerId !== "string" || !/^[\w-]{8,64}$/.test(msg.peerId) || !lang) {
        return send(ws, { t: "error", code: "bad-request" });
      }
      room = ensureRoom(msg.room);
      if (!room) return send(ws, { t: "error", code: "room-not-found" });
      // Blocked from this call card or private room: told only that the person isn't available.
      if (isBlocked(room.code, msg.peerId)) return send(ws, { t: "error", code: "unavailable" });
      const native = msg.engine === "native" || nativeUa;
      // This seat moved from the app's own engine to the page's (handOver): the app's engine stops.
      if (native && room.peers.get(msg.peerId)?.webOnly) {
        log("native_rejoin_refused", { room: room.code });
        return send(ws, { t: "error", code: "moved" });
      }
      // Starting the call (first in): it uses this phone's free minutes, if it has any left.
      if (!claimHost(room, msg.peerId, validDevice(msg.device) ? msg.device : undefined)) return send(ws, { t: "error", code: "limit" });
      const result = seat(room, msg.peerId, lang, ws, { name: msg.name, inRoom: msg.inRoom, device: devName, captionStyle: msg.captionStyle, gender: msg.gender, profile: msg.profile, native, muted: msg.muted });
      if (result === "room-full") return send(ws, { t: "error", code: "room-full" });
      peer = result.peer;
      const rest = others(room, peer);
      send(ws, {
        t: "joined",
        selfId: peer.id,
        fresh: result.fresh,
        kind: room.kind,
        max: room.max,
        peers: rest.map(info),
        iceServers: await getIceServers(),
        mediaKey: peer.mediaKey,
      });
      if (msg.presence) callPresenceOn(ws, msg.presence);
      catchUp(peer);
      if (!sonioxConfigured()) {
        send(ws, { t: "captions", state: "unavailable", side: "theirs" });
        send(ws, { t: "captions", state: "unavailable", side: "mine" });
      }
      // Everyone already here offers a connection to a newcomer.
      if (result.fresh) broadcast(room, { t: "peer-joined", peer: info(peer), offer: true }, peer);
      // Call cards: remember who has been here (only they may follow it), and tell the phones
      // that follow this card that someone is waiting.
      if (room.kind === "pair") noteSeat(room.code, peer.id);
      // The caller back on a new connection while it rings: where the call stands, again.
      if (!result.fresh && room.kind === "pair") retellCaller(room, peer.id);
      if (result.fresh && room.kind === "pair") {
        const present = new Set([...room.peers.values()].filter((p) => p.ws).map((p) => p.id));
        // Alone here: this is a call ringing (server/calling.ts follows it for the caller).
        // Someone was already here: the ring is answered.
        const code = room.code;
        // Back after a reload to a call that was going on (the other person has gone meanwhile):
        // not a new call, so nothing rings.
        if (present.size === 1) {
          if (msg.resume !== true) startRing(room, peer, present);
        }
        else {
          endRing(code, "answered", peer.id);
          notifyWaiting(code, peer.name, peer.id, present);
        }
        // "Are you free?": once both are here, the question is done. One of them calling instead
        // of waiting for an answer ends a question nobody has answered yet.
        askEnd(code, present.size === 1);
      }
      log("peer_joined", { room: room.code, kind: room.kind, peer: peer.label, fresh: result.fresh, speaks: lang.speaks, reads: lang.reads, auto: !!lang.auto, known: lang.known?.length ?? 0, inRoom: peer.inRoom, others: rest.length });
      return;
    }

    if (!room || !peer || room.peers.get(peer.id) !== peer || peer.ws !== ws) return;
    switch (msg.t) {
      case "need-offer": {
        const targets = msg.to ? others(room, peer).filter((o) => o.id === msg.to) : others(room, peer);
        for (const o of targets) send(o.ws, { t: "peer-joined", peer: info(peer), offer: true });
        break;
      }
      case "signal": {
        const to = typeof msg.to === "string" ? room.peers.get(msg.to) : undefined;
        if (to && to !== peer) {
          send(to.ws, { t: "signal", from: peer.id, data: msg.data });
          relayStatus(peer, to, msg.data);
        }
        break;
      }
      case "speech":
        if (!msg.on) stopSpeaking(room, peer);
        break;
      case "set-in-room":
        setInRoom(room, peer, !!msg.inRoom);
        break;
      case "set-muted":
        setMuted(room, peer, msg.muted === true);
        break;
      case "set-caption-style":
        setCaptionStyle(peer, msg.style);
        break;
      case "report":
        reportLine(room, peer, msg.id);
        break;
      case "typed":
        typedText(room, peer, msg.text);
        break;
      case "log": {
        const event = String(msg.event).slice(0, 40);
        const detail = { room: room.code, peer: peer.label, ...(msg.detail ?? {}) };
        log(`client_${event}`, detail);
        // Connection health is kept (no words, no media) to find out why calls drop.
        if (CONN_EVENTS.has(event)) append("conn", { event, device: devName, ...detail });
        // The app's own call engine had no sound: the page's engine takes this seat over (lib/soundCheck.ts).
        if (event === "native_fallback") handOver(peer, ws);
        break;
      }
      case "leave":
        callPresenceOff(ws);
        removePeer(room, peer, "left");
        callerGone(room.code, peer.id);
        break;
    }
  });

  ws.on("close", () => {
    callPresenceOff(ws);
    if (!room || !peer) return;
    disconnect(room, peer, ws);
    // The caller's connection dropped while ringing: if they haven't come back in a few seconds,
    // they've hung up (the app was closed, the phone went offline).
    const code = room.code, id = peer.id;
    if (ringFrom(code) === id) setTimeout(() => !getRoom(code)?.peers.get(id)?.ws && callerGone(code, id), 5_000).unref();
  });
});

server.listen(port, () => {
  log("listening", { port, dev, soniox: sonioxConfigured(), refine: refineConfigured() });
});

// A promise nobody was waiting for failed: by default that stops the whole server and ends every
// call on it. It is logged (where it came from, never its message: a message can quote what was
// said) and the server carries on; the one thing that failed is lost, not everybody's call.
process.on("unhandledRejection", (e) => {
  log("unhandled_rejection", { error: e instanceof Error ? e.name : typeof e, at: e instanceof Error ? (e.stack?.split("\n")[1]?.trim().slice(0, 160) ?? "") : "" });
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    log("shutdown", { sig });
    presenceDirty = true;
    savePresence();
    for (const ws of wss.clients) ws.close(1012, "restart");
    server.close();
    setTimeout(() => process.exit(0), 500).unref();
  });
}

/**
 * POST /api/leave {room, peerId}: the same as a "leave" over the socket, sent with sendBeacon
 * when someone hangs up or leaves the page, so it arrives even if the socket is dead. The seat
 * id is a random secret only that phone knows.
 */
async function leaveBeacon(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
  const b = (await readBody(req, 2048)) as { room?: unknown; peerId?: unknown; closing?: unknown } | null;
  if (typeof b?.room === "string" && typeof b.peerId === "string" && /^[\w-]{8,64}$/.test(b.peerId)) {
    const room = getRoom(b.room);
    const peer = room?.peers.get(b.peerId);
    // `closing`: the page is going away (a closed tab, or a reload that comes straight back).
    if (room && peer && b.closing === true) pageClosing(room, peer);
    else if (room && peer) {
      removePeer(room, peer, "left");
      callerGone(room.code, peer.id);
    }
  }
  res.writeHead(204);
  res.end();
}

/**
 * POST /api/mute {room, peerId, muted}: the same as "set-muted" over the socket, for calls run in
 * the iPhone app's own engine (whose connection to the server is the app's, and passes on only a
 * few kinds of message from the page). The seat id is a random secret only that phone knows.
 */
async function muteRoute(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
  const b = (await readBody(req, 1024)) as { room?: unknown; peerId?: unknown; muted?: unknown } | null;
  if (typeof b?.room === "string" && typeof b.peerId === "string" && /^[\w-]{8,64}$/.test(b.peerId) && typeof b.muted === "boolean") {
    const room = getRoom(b.room);
    const peer = room?.peers.get(b.peerId);
    if (room && peer) setMuted(room, peer, b.muted);
  }
  res.writeHead(204);
  res.end();
}

/**
 * "Active now": phones with Simpatico open on the home screen say so every 20 s, for the
 * private rooms they share with people (lib/pair.ts), and so does a phone in a call, from its
 * call connection (callPresence below), until the moment the call ends. Afterwards "Active 5 min
 * ago" to the minute for an hour, then "Active today" (worked out on the other phone, in its own
 * time zone). The last time, without any name, is kept on disk for a day and a half so a server
 * restart doesn't lose it; someone who turns it off is forgotten at once.
 */
const active = new Map<string, Map<string, { name: string; at: number; gone?: boolean }>>();
const ACTIVE_MS = 45_000;
const SEEN_MS = 36 * 60 * 60_000;
const PRESENCE_FILE = dataFile("presence.json");
let presenceDirty = false;

function savePresence() {
  if (!presenceDirty) return;
  presenceDirty = false;
  const now = Date.now();
  const out: [string, string, number][] = [];
  for (const [code, m] of active) for (const [seat, x] of m) if (now - x.at < SEEN_MS) out.push([code, seat, x.at]);
  try {
    writeFileSync(PRESENCE_FILE + ".tmp", JSON.stringify(out));
    renameSync(PRESENCE_FILE + ".tmp", PRESENCE_FILE);
  } catch {}
}
try {
  const now = Date.now();
  for (const [code, seat, at] of JSON.parse(readFileSync(PRESENCE_FILE, "utf8")) as [string, string, number][]) {
    if (typeof code !== "string" || typeof seat !== "string" || typeof at !== "number" || now - at >= SEEN_MS) continue;
    let m = active.get(code);
    if (!m) active.set(code, (m = new Map()));
    m.set(seat, { name: "", at: Math.min(at, now), gone: true });
  }
} catch {}
setInterval(savePresence, 30_000).unref();

/** Phones in a call: active for those private rooms until the call's connection closes. */
const callPresence = new Map<import("ws").WebSocket, { name: string; rooms: { code: string; seat: string }[] }>();

function setPresence(rooms: { code: string; seat: string }[], name: string, gone: boolean, now = Date.now()) {
  for (const r of rooms) {
    let m = active.get(r.code);
    if (gone) {
      const x = m?.get(r.seat);
      if (x) m!.set(r.seat, { name: x.name, at: now, gone: true });
      continue;
    }
    if (!m) active.set(r.code, (m = new Map()));
    m.set(r.seat, { name, at: now });
  }
  presenceDirty = true;
}

function callPresenceOn(ws: import("ws").WebSocket, p: unknown) {
  const b = p as { name?: unknown; rooms?: unknown } | null;
  if (!b || typeof b !== "object") return;
  const name = typeof b.name === "string" ? b.name.replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 40) : "";
  const rooms = (Array.isArray(b.rooms) ? (b.rooms as { code?: unknown; seat?: unknown }[]) : [])
    .slice(0, 50)
    .filter((r): r is { code: string; seat: string } => typeof r?.code === "string" && CODE.test(r.code) && typeof r.seat === "string" && SEAT_ID.test(r.seat));
  if (!name || !rooms.length) return;
  callPresence.set(ws, { name, rooms });
  setPresence(rooms, name, false);
}

/** The call is over here (hung up, or the connection closed): "last active" is now. */
function callPresenceOff(ws: import("ws").WebSocket) {
  const p = callPresence.get(ws);
  if (!p) return;
  callPresence.delete(ws);
  setPresence(p.rooms, p.name, true);
}

function inCall(code: string, seat: string): boolean {
  for (const [ws, p] of callPresence) if (ws.readyState === ws.OPEN && p.rooms.some((r) => r.code === code && r.seat === seat)) return true;
  return false;
}

// Still in the call: keep it "now".
setInterval(() => {
  const now = Date.now();
  for (const [ws, p] of callPresence) {
    if (ws.readyState === ws.OPEN) setPresence(p.rooms, p.name, false, now);
    else callPresenceOff(ws);
  }
}, 15_000).unref();
const CODE = /^[a-z0-9]{10}$/;
const SEAT_ID = /^[\w-]{8,64}$/;

/** POST /api/active { name, rooms: [{code, seat}], gone?: true } */
async function markActive(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
  const b = (await readBody(req, 8192)) as { name?: unknown; rooms?: unknown; gone?: unknown; forget?: unknown } | null;
  const name = typeof b?.name === "string" ? b.name.replace(/[\u0000-\u001f<>]/g, "").trim().slice(0, 40) : "";
  const rooms = Array.isArray(b?.rooms) ? (b.rooms as { code?: unknown; seat?: unknown }[]).slice(0, 50) : [];
  const now = Date.now();
  for (const r of rooms) {
    if (typeof r?.code !== "string" || !CODE.test(r.code) || typeof r.seat !== "string" || !SEAT_ID.test(r.seat)) continue;
    let m = active.get(r.code);
    // Turned off: no trace left.
    if (b?.forget === true) {
      m?.delete(r.seat);
      continue;
    }
    // Left the app: no longer "now", but "a minute ago" from here (unless it's now in a call there).
    if (b?.gone === true) {
      if (inCall(r.code, r.seat)) continue;
      const x = m?.get(r.seat);
      if (x) m!.set(r.seat, { name: x.name, at: now, gone: true });
      continue;
    }
    if (!name) continue;
    if (!m) active.set(r.code, (m = new Map()));
    m.set(r.seat, { name, at: now });
  }
  if (active.size > 50_000) for (const [c, m] of active) if (![...m.values()].some((x) => now - x.at < SEEN_MS)) active.delete(c);
  presenceDirty = true;
  res.writeHead(204);
  res.end();
}

/**
 * GET /api/waiting?codes=code:seat,... — for each room code this phone holds: who is sitting in
 * that room now ("waiting"), and who else has the app open for it ("active"). The seat says
 * which one is me, so I'm not listed. Never opens a room.
 */
function presence(codes: string, res: import("node:http").ServerResponse) {
  const waiting: Record<string, string[]> = {};
  const here: Record<string, string[]> = {};
  const seen: Record<string, number> = {};
  /** How long ago (ms) anyone else last had it open or ended a call in it, within a day and a half. */
  const seenAgo: Record<string, number> = {};
  const ringing: Record<string, number> = {};
  // "Are you free?": a question waiting for me (with the token to answer it), or my own question and its answer.
  const asks: Record<string, { name: string; token: string; at: number }> = {};
  const answers: Record<string, { at: number; reply: AskReply | null }> = {};
  // A call to this phone nobody answered (server/calling.ts): the phone keeps it as a missed call.
  const missed: Record<string, { id: number; ago: number; name: string }> = {};
  const now = Date.now();
  for (const item of codes.split(",").slice(0, 50)) {
    const [code, seat] = item.split(":");
    if (!CODE.test(code ?? "")) continue;
    const room = getRoom(code);
    const inRoom = room ? [...room.peers.values()].filter((p) => p.ws && p.id !== seat).map((p) => p.name) : [];
    if (inRoom.length) waiting[code] = inRoom;
    // Someone alone in there is calling: this phone's open app now shows its ring screen
    // (components/IncomingCall.tsx), so it is really ringing: the caller hears "Ringing".
    const ring = room && inRoom.length ? ringIn(code, callerOf(room)) : null;
    if (ring && !ring.over && mayAnswer(code, ring.from, seat ?? "")) {
      ringing[code] = ring.at;
      tellCaller(code, "ringing");
    }
    const m = seat ? missedFor(code, seat, now) : null;
    if (m) missed[code] = m;
    const a = askFor(code, seat ?? "", now);
    if (a?.answer) answers[code] = a.answer;
    if (a?.ask) asks[code] = a.ask;
    const others = [...(active.get(code)?.entries() ?? [])].filter(([s]) => s !== seat).map(([, x]) => x);
    const on = others.filter((x) => !x.gone && now - x.at < ACTIVE_MS).map((x) => x.name);
    if (on.length) here[code] = on;
    else {
      // The most recent time anyone else had it open: exactly how long ago (the other phone says
      // "N min ago" or "today" in its own time), and, for pages from before, whole minutes within the hour.
      const last = Math.max(0, ...others.map((x) => x.at));
      if (last && now - last < SEEN_MS) {
        seenAgo[code] = now - last;
        if (now - last < 60 * 60_000) seen[code] = Math.max(1, Math.floor((now - last) / 60_000));
      }
    }
  }
  return json(res, 200, { waiting, active: here, seen, seenAgo, ringing, asks, answers, missed });
}

/** The owner's code (or later a promo code): this phone has no free-minute limit. */
async function unlockRoute(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
  let body = "";
  for await (const c of req) {
    body += c;
    if (body.length > 2000) return json(res, 413, { error: "too-large" });
  }
  let b: { device?: unknown; code?: unknown } = {};
  try {
    b = JSON.parse(body || "{}");
  } catch {}
  if (!validDevice(b.device) || typeof b.code !== "string" || b.code.length > 100) return json(res, 400, { error: "bad-request" });
  const ip = String(req.headers["fly-client-ip"] ?? req.socket.remoteAddress ?? "?");
  if (wrongCodes(ip) >= WRONG_CODES_MAX || wrongCodes(b.device) >= WRONG_CODES_MAX) return json(res, 429, { error: "slow-down" });
  const kind = unlock(b.device, b.code.trim());
  if (!kind) {
    wrongCode(ip);
    wrongCode(b.device);
  }
  return json(res, kind ? 200 : 403, { ok: !!kind, kind });
}

/** Codes are short (server/usage.ts), so wrong ones are limited: 10 an hour per address and per phone. */
const WRONG_CODES_MAX = 10;
const WRONG_CODES_MS = 60 * 60_000;
const wrongTries = new Map<string, number[]>();
function wrongCodes(key: string, now = Date.now()): number {
  const recent = (wrongTries.get(key) ?? []).filter((t) => now - t < WRONG_CODES_MS);
  if (recent.length) wrongTries.set(key, recent);
  else wrongTries.delete(key);
  return recent.length;
}
function wrongCode(key: string, now = Date.now()) {
  wrongTries.set(key, [...(wrongTries.get(key) ?? []), now]);
  if (wrongTries.size > 20_000) for (const k of wrongTries.keys()) if (!wrongCodes(k, now)) wrongTries.delete(k);
}

/** The owner's phone makes a code to give someone: unlimited, a month unlimited, or 60 extra minutes. */
async function makeCodeRoute(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
  let body = "";
  for await (const c of req) {
    body += c;
    if (body.length > 2000) return json(res, 413, { error: "too-large" });
  }
  let b: { device?: unknown; kind?: unknown; uses?: unknown } = {};
  try {
    b = JSON.parse(body || "{}");
  } catch {}
  const kind = CODE_KINDS.find((k) => k === b.kind) ?? null;
  if (!validDevice(b.device) || !kind) return json(res, 400, { error: "bad-request" });
  const code = makeCode(b.device, kind, typeof b.uses === "number" ? b.uses : 1);
  return code ? json(res, 201, { code }) : json(res, 403, { error: "not-owner" });
}

/**
 * POST /api/apns/key { device, keyId, p8 }: the owner's phone adds the key that lets the server
 * send notifications to the iPhone app (server/apns.ts). The key is only ever taken in, never
 * given back: GET /api/apns/key?device= says just whether one is set, and only to the owner.
 */
async function apnsKeyRoute(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
  if (limited(req)) return json(res, 429, { error: "slow-down" });
  const b = (await readBody(req, 8192)) as { device?: unknown; keyId?: unknown; p8?: unknown } | null;
  const r = await setApnsKey(b?.device, b?.keyId, b?.p8);
  if (r === "ok" || r === "untried") return json(res, 200, { ok: true, configured: true, tried: r === "ok" });
  return json(res, r === "not-owner" ? 403 : r === "failed" ? 500 : 400, { error: r });
}
