import { createServer } from "node:http";
import { allowance, isOwner, listCodes, makeCode, unlock, validDevice } from "./server/usage";
import { parse } from "node:url";
import next from "next";
import { WebSocketServer, type WebSocket } from "ws";
import { sanitizeLang } from "./shared/lang";
import type { ClientMsg } from "./shared/protocol";
import { clientError, dashboard, feedback, source } from "./server/admin";
import { getIceServers } from "./server/ice";
import { startPhrasebookSchedule } from "./server/phrasebook";
import { blockRoute, isBlocked, reportRoute } from "./server/blocks";
import { cardOwner, limited, noteSeat, notifyRingEnded, notifyWaiting, voipAnswered, wasSeated, pushKey, pushSubscribe, pushUnsubscribe, pushVoip, readBody } from "./server/push";
import { askEnd, askFor, askReplyRoute, askRoute, type AskReply } from "./server/ask";
import { apnsConfigured, setApnsKey } from "./server/apns";
import { getRoom } from "./server/rooms";
import { ringEnd, ringFrom, ringIn, ringSeen, ringStart, roomOfToken, type RingState } from "./server/ring";
import { saveUpload, serveMedia } from "./server/media";
import { InPersonSession } from "./server/inperson";
import type { InPersonClientMsg } from "./shared/protocol";
import { append, device } from "./server/store";
import { wwwRedirect } from "./shared/site";

/** Client events kept on disk to diagnose dropped calls: connection health only. */
const CONN_EVENTS = new Set(["ice_connected", "ice_failed", "connect_timeout", "heal", "signal_failed", "offer_failed", "weak_network", "weak_network_dismissed", "weak_network_reask", "connection_drop", "socket_back", "away", "back", "reconnected", "gave_up"]);
import { log } from "./server/log";
import { refineConfigured } from "./server/refine";
import { broadcast, catchUp, claimHost, createRoom, disconnect, pageClosing, ensureRoom, info, others, removePeer, seat, send, reportLine, setCaptionStyle, typedText, setInRoom, speakerAudio, stopSpeaking, type Peer, type Room } from "./server/rooms";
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
  // www: one address only, so a phone keeps one set of data (pages only; never the server's own addresses).
  const to = wwwRedirect(req.headers.host, req.url ?? "/");
  if (to) {
    req.resume();
    res.writeHead(308, { Location: to, "Cache-Control": "public, max-age=86400" });
    return void res.end();
  }
  if (!isMain && (path.startsWith("/api/") || path === "/admin")) {
    req.resume();
    res.writeHead(307, toMain);
    return void res.end();
  }
  if (path === "/api/feedback" && req.method === "POST") return void feedback(req, res);
  if (path === "/api/client-error" && req.method === "POST") return void clientError(req, res);
  if (path === "/api/source" && req.method === "POST") return void source(req, res);
  if (path === "/admin" && req.method === "GET") return dashboard(typeof url.query.token === "string" ? url.query.token : undefined, res);
  if (path === "/api/push/key" && req.method === "GET") return pushKey(res);
  if (path === "/api/leave" && req.method === "POST") return void leaveBeacon(req, res);
  if (path === "/api/block" && req.method === "POST") return void blockRoute(req, res);
  if (path === "/api/report-person" && req.method === "POST") return void reportRoute(req, res);
  if (path === "/api/active" && req.method === "POST") return void markActive(req, res);
  if (path === "/api/ring/reply" && req.method === "POST") return void ringReply(req, res);
  if (path === "/api/ask" && req.method === "POST") return void askRoute(req, res);
  if (path === "/api/ask/reply" && req.method === "POST") return void askReplyRoute(req, res);
  if (path === "/api/waiting" && req.method === "GET") return presence(typeof url.query.codes === "string" ? url.query.codes : "", res);
  if (path === "/api/push/subscribe" && req.method === "POST") return void pushSubscribe(req, res);
  if (path === "/api/push/unsubscribe" && req.method === "POST") return void pushUnsubscribe(req, res);
  if (path === "/api/push/voip" && req.method === "POST") return void pushVoip(req, res);
  if (path === "/api/usage" && req.method === "GET") {
    const id = url.query.device;
    if (!validDevice(id)) return json(res, 400, { error: "bad-request" });
    return json(res, 200, allowance(id));
  }
  if (path === "/api/unlock" && req.method === "POST") return void unlockRoute(req, res);
  if (path === "/api/codes" && req.method === "POST") return void makeCodeRoute(req, res);
  if (path === "/api/codes" && req.method === "GET") {
    const list = validDevice(url.query.device) ? listCodes(url.query.device as string) : null;
    return list ? json(res, 200, { codes: list }) : json(res, 403, { error: "not-owner" });
  }
  if (path === "/api/apns/key" && req.method === "POST") return void apnsKeyRoute(req, res);
  if (path === "/api/apns/key" && req.method === "GET") {
    return isOwner(url.query.device) ? json(res, 200, { configured: apnsConfigured() }) : json(res, 403, { error: "not-owner" });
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
    return json(res, room ? 200 : 404, room ? { code: room.code, peers: room.peers.size, kind: room.kind, max: room.max } : { error: "not-found" });
  }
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
      // Starting the call (first in): it uses this phone's free minutes, if it has any left.
      if (!claimHost(room, msg.peerId, validDevice(msg.device) ? msg.device : undefined)) return send(ws, { t: "error", code: "limit" });
      const result = seat(room, msg.peerId, lang, ws, { name: msg.name, inRoom: msg.inRoom, device: devName, captionStyle: msg.captionStyle, gender: msg.gender, profile: msg.profile });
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
      if (result.fresh && room.kind === "pair") {
        const present = new Set([...room.peers.values()].filter((p) => p.ws).map((p) => p.id));
        // Alone here: this is a call ringing. Someone was already here: the ring is answered.
        const code = room.code;
        const ring = present.size === 1 ? ringStart(code, peer.id) : (endRing(code, "answered", peer.id), null);
        notifyWaiting(code, peer.name, peer.id, present, ring ? { token: ring.token, onSent: () => tellCaller(code, "seen") } : undefined);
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
        if (to && to !== peer) send(to.ws, { t: "signal", from: peer.id, data: msg.data });
        break;
      }
      case "speech":
        if (!msg.on) stopSpeaking(room, peer);
        break;
      case "set-in-room":
        setInRoom(room, peer, !!msg.inRoom);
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
        break;
      }
      case "leave":
        removePeer(room, peer, "left");
        callerGone(room.code, peer.id);
        break;
    }
  });

  ws.on("close", () => {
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

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    log("shutdown", { sig });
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

/** Nothing rings in this room any more (answered: `seat` joined). Phones ringing full screen stop. */
function endRing(code: string, why: "answered" | "left", seat?: string) {
  ringEnd(code);
  notifyRingEnded(code, why, seat);
}

/**
 * `seat` left room `code`: if they were the one calling, phones ringing full screen stop. (The
 * ring itself is left as it was: it ends by itself once the caller is gone, as it always has.)
 */
function callerGone(code: string, seat: string) {
  if (ringFrom(code) === seat) notifyRingEnded(code, "left");
}

/**
 * "Active now": phones with Simpatico open on the home screen say so every 20 s, for the
 * private rooms they share with people (lib/pair.ts). Afterwards, for an hour, "Active 5 min ago"
 * (whole minutes only). Kept in memory, never stored; someone who turns it off is forgotten at once.
 */
const active = new Map<string, Map<string, { name: string; at: number; gone?: boolean }>>();
const ACTIVE_MS = 45_000;
const SEEN_MS = 60 * 60_000;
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
    // Left the app: no longer "now", but "a minute ago" from here.
    if (b?.gone === true) {
      const x = m?.get(r.seat);
      if (x) m!.set(r.seat, { name: x.name, at: now, gone: true });
      continue;
    }
    if (!name) continue;
    if (!m) active.set(r.code, (m = new Map()));
    m.set(r.seat, { name, at: now });
  }
  if (active.size > 50_000) for (const [c, m] of active) if (![...m.values()].some((x) => now - x.at < SEEN_MS)) active.delete(c);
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
  const ringing: Record<string, number> = {};
  // "Are you free?": a question waiting for me (with the token to answer it), or my own question and its answer.
  const asks: Record<string, { name: string; token: string; at: number }> = {};
  const answers: Record<string, { at: number; reply: AskReply | null }> = {};
  const now = Date.now();
  for (const item of codes.split(",").slice(0, 50)) {
    const [code, seat] = item.split(":");
    if (!CODE.test(code ?? "")) continue;
    const room = getRoom(code);
    const inRoom = room ? [...room.peers.values()].filter((p) => p.ws && p.id !== seat).map((p) => p.name) : [];
    if (inRoom.length) waiting[code] = inRoom;
    // Someone alone in there is calling: this phone has now seen it, so the caller hears "ringing".
    const ring = room && inRoom.length ? ringIn(code, callerOf(room)) : null;
    if (ring && mayAnswer(code, ring.from, seat ?? "")) {
      ringing[code] = ring.at;
      tellCaller(code, "seen");
    }
    const a = askFor(code, seat ?? "", now);
    if (a?.answer) answers[code] = a.answer;
    if (a?.ask) asks[code] = a.ask;
    const others = [...(active.get(code)?.entries() ?? [])].filter(([s]) => s !== seat).map(([, x]) => x);
    const on = others.filter((x) => !x.gone && now - x.at < ACTIVE_MS).map((x) => x.name);
    if (on.length) here[code] = on;
    else {
      // The most recent time anyone else had it open, in whole minutes (1 at least), within the hour.
      const last = Math.max(0, ...others.map((x) => x.at));
      if (last && now - last < SEEN_MS) seen[code] = Math.max(1, Math.floor((now - last) / 60_000));
    }
  }
  return json(res, 200, { waiting, active: here, seen, ringing, asks, answers });
}

/** The one person connected to this room (they are calling whoever shares it), else null. */
function callerOf(room: NonNullable<ReturnType<typeof getRoom>>): string | null {
  const on = [...room.peers.values()].filter((p) => p.ws);
  return on.length === 1 ? on[0].id : null;
}

/**
 * Is `seat` someone this call is ringing for? Two people's private room: the other one. A call
 * card: its owner when a caller waits there; when the owner opens it, anyone who has been there.
 */
function mayAnswer(code: string, caller: string, seat: string): boolean {
  if (!seat || seat === caller) return false;
  const owner = cardOwner(code);
  return !owner || owner === seat || (owner === caller && wasSeated(code, seat));
}

/** Tell the person waiting alone in `code` how their call is going. "seen" is said once. */
function tellCaller(code: string, state: RingState) {
  const room = getRoom(code);
  const caller = room ? callerOf(room) : null;
  const ring = room && ringIn(code, caller);
  if (!room || !caller || !ring) return;
  if (state === "seen") {
    if (ring.reply || !ringSeen(ring)) return;
  } else ring.reply = state;
  send(room.peers.get(caller)?.ws, { t: "ring", state });
  log("ring", { room: code, state });
}

/**
 * POST /api/ring/reply { reply: "busy" | "soon", room, seat } or { reply, token }: the person
 * being called answers without joining. From the app: the room and their seat (for a call card,
 * a seat that has really been there). From a notification's buttons: the one-time token it carried.
 */
async function ringReply(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) {
  const b = (await readBody(req, 2048)) as { room?: unknown; seat?: unknown; token?: unknown; reply?: unknown; voip?: unknown } | null;
  const reply = b?.reply === "busy" || b?.reply === "soon" ? b.reply : null;
  let code: string | null = null;
  if (typeof b?.token === "string" && b.token.length < 64) code = roomOfToken(b.token);
  else if (typeof b?.room === "string" && CODE.test(b.room) && typeof b.seat === "string" && SEAT_ID.test(b.seat)) {
    const room = getRoom(b.room);
    const ring = room && ringIn(b.room, callerOf(room));
    if (ring && mayAnswer(b.room, ring.from, b.seat)) code = b.room;
  }
  if (!reply || !code) return json(res, 200, { ok: false });
  // From the iPhone app's own call screen (Decline): that phone has stopped ringing already.
  voipAnswered(code, b?.voip);
  tellCaller(code, reply);
  return json(res, 200, { ok: true });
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
  const kind = unlock(b.device, b.code.trim());
  return json(res, kind ? 200 : 403, { ok: !!kind, kind });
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
  const kind = b.kind === "unlimited" || b.kind === "month" || b.kind === "minutes60" ? b.kind : null;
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
