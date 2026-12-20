import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import webpush from "web-push";
import { apnsConfigured, sendApns } from "./apns";
import { log } from "./log";
import { dataFile } from "./store";

/**
 * "Tell me when someone's waiting": Web Push for call cards (personal links) only.
 *
 * Each phone that allows notifications registers its push address with the call cards it
 * follows: its own card (it becomes the card's owner: the first phone to claim a code owns it),
 * and cards it has joined. Who is told:
 *  - someone opens your own card -> you ("Ezgi is waiting for you");
 *  - the owner opens a card you've joined -> you ("Max is waiting for you");
 *  - nobody else: a third person opening Max's card doesn't notify Max's other callers.
 * Stored: push address, card codes, this phone's seat id per card (so it isn't told about
 * itself), the wording in its language, and when it last checked in. No names or call history.
 * Payloads are encrypted end to end to the phone.
 *
 * The iPhone app is a web view without Web Push: there the push address is the app's device
 * token for the phone maker's push service (server/apns.ts), kept as "apns:<token>". Everything
 * else is the same: the same cards, the same rules about who is told. One difference: that
 * service has no end-to-end encryption for an ordinary notification, so the short message
 * travels encrypted to the service, which can read it while delivering it (the privacy page says so).
 *
 * "Phone app calls" (every iPhone app, on by default, off if the person turns it off): the app
 * also registers a VoIP push token, kept as "voip:<token>" beside that phone's "apns:" entry. A
 * call ringing for that phone then goes as a VoIP push (the app shows the phone's own full-screen
 * call screen and the call lands in the Phone app's Recents) instead of the ringing notification,
 * and a second VoIP push stops it when the ring ends. It carries what the ringing notification
 * carries: the room, the caller's name and the one-time answer token. Nothing else changes, and
 * any phone without a VoIP token gets exactly what it got before.
 */

type Follow = { seat: string; own: boolean };
type Sub = {
  /**
   * The Web Push address, or "apns:<device token>" for the iPhone app, or "voip:<token>" for the
   * iPhone app's call screen ("Phone app calls", see below).
   */
  endpoint: string;
  /** Web Push only. */
  keys?: { p256dh: string; auth: string };
  /** The iPhone app only: its device token (lower-case hex). */
  apns?: string;
  /** "voip:" entries only: the app's VoIP push token, and the "apns:" entry (same phone) it rings for. */
  voip?: string;
  of?: string;
  rooms: Record<string, Follow>;
  text: string;
  /** The words on the notification's two quick-answer buttons, in this phone's language. */
  acts?: { busy: string; soon: string };
  /** "Are you free?" (server/ask.ts) in this phone's language: the question, how an answer reads, the three answers. */
  ask?: AskWords;
  at: number;
};
type AskWords = { text: string; answer: string; yes: string; later: string; no: string };
/** Until a phone has sent its own words (an older app), English. */
const ASK_EN: AskWords = { text: "{name}: Are you free?", answer: "{name}: {answer}", yes: "Yes, call me", later: "In 10 minutes", no: "Not now" };
type Saved = { subs: Sub[]; owners: Record<string, string>; seen?: Record<string, string[]> };

const FILE = () => dataFile("push.json");
const MAX_FOLLOWED = 50;
const MAX_SUBS = 20_000;
/** A phone that hasn't opened the app in this long is forgotten. */
const EXPIRE_MS = 120 * 24 * 60 * 60 * 1000;
/** Don't tell the same phone about the same card more often than this. */
const QUIET_MS = 3 * 60 * 1000;
/** Real push services only (the server POSTs to these addresses). */
const PUSH_HOST = /(^|\.)(fcm\.googleapis\.com|android\.googleapis\.com|push\.apple\.com|push\.services\.mozilla\.com|notify\.windows\.com)$/;

let subs: Map<string, Sub> | null = null;
let owners: Map<string, string> = new Map();
/** Seat ids that have actually been in each call card's room: only they may follow it. */
let seen: Map<string, string[]> = new Map();
const SEEN_PER_CARD = 50;

/** Someone took a seat in call card `code`. */
/** Is this code someone's call card (it has an owner), as opposed to a private room of two? */
export function isCard(code: string): boolean {
  load();
  return owners.has(code);
}

/** The seat that owns this call card, if it is one. */
export function cardOwner(code: string): string | null {
  load();
  return owners.get(code) ?? null;
}

/** Has this seat really been in this call card / private room? */
export function wasSeated(code: string, seat: string): boolean {
  load();
  return !!seen.get(code)?.includes(seat) || owners.get(code) === seat;
}

export function noteSeat(code: string, seat: string) {
  if (!ROOM.test(code) || !SEAT.test(seat)) return;
  load();
  const list = (seen.get(code) ?? []).filter((s) => s !== seat);
  list.push(seat);
  seen.set(code, list.slice(-SEEN_PER_CARD));
  if (seen.size > 100_000) seen.delete(seen.keys().next().value!);
  persist();
}
const lastSent = new Map<string, number>();
/** The ring bundled in the iPhone app (scripts/make-ring-sound.ts): played for a ringing call. */
const RING_SOUND = "ring.wav";

function load(): Map<string, Sub> {
  if (subs) return subs;
  subs = new Map();
  try {
    if (existsSync(FILE())) {
      const raw = JSON.parse(readFileSync(FILE(), "utf8")) as Saved | Sub[];
      const list = Array.isArray(raw) ? raw : raw.subs;
      owners = new Map(Object.entries(Array.isArray(raw) ? {} : (raw.owners ?? {})));
      seen = new Map(Object.entries(Array.isArray(raw) ? {} : (raw.seen ?? {})));
      const now = Date.now();
      for (const s of list) {
        if (now - (s.at ?? 0) > EXPIRE_MS) continue;
        // Older entries stored just the seat id.
        for (const [code, f] of Object.entries(s.rooms ?? {})) if (typeof f === "string") s.rooms[code] = { seat: f, own: false };
        subs.set(s.endpoint, s);
      }
    }
  } catch (err) {
    log("push_load_failed", { error: String(err) });
  }
  return subs;
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** Written in the background, at most every 2 s, so live calls never wait on the disk. */
function persist() {
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    try {
      mkdirSync(dirname(FILE()), { recursive: true });
      const data: Saved = { subs: [...load().values()], owners: Object.fromEntries(owners), seen: Object.fromEntries(seen) };
      await writeFile(FILE() + ".tmp", JSON.stringify(data));
      await rename(FILE() + ".tmp", FILE());
    } catch (err) {
      log("push_save_failed", { error: String(err) });
    }
  }, 2_000);
}

let vapidState: "unset" | "ok" | "bad" = "unset";
/** Keys present and accepted by web-push. A bad key just turns notifications off. */
export function pushConfigured(): boolean {
  if (vapidState === "unset") {
    if (!process.env.VAPID_PUBLIC_KEY || !process.env.VAPID_PRIVATE_KEY) return false;
    try {
      webpush.setVapidDetails(process.env.VAPID_SUBJECT ?? "mailto:privacy@simpatico.app", process.env.VAPID_PUBLIC_KEY, process.env.VAPID_PRIVATE_KEY);
      vapidState = "ok";
    } catch (err) {
      vapidState = "bad";
      log("push_keys_invalid", { error: String(err) });
    }
  }
  return vapidState === "ok";
}

const ROOM = /^[a-z0-9]{10}$/;
const SEAT = /^[\w-]{8,64}$/;

export function readBody(req: IncomingMessage, limit = 16_384): Promise<unknown> {
  return new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        resolve(null);
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolve(null);
      }
    });
    req.on("error", () => resolve(null));
  });
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

/** At most 20 subscribe calls a minute from one address. */
const hits = new Map<string, number[]>();
export function limited(req: IncomingMessage): boolean {
  const ip = String(req.headers["fly-client-ip"] ?? req.socket.remoteAddress ?? "?");
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 10_000) for (const [k, v] of hits) if (!v.some((t) => now - t < 60_000)) hits.delete(k);
  return recent.length > 20;
}

/** GET /api/push/key */
export function pushKey(res: ServerResponse) {
  return json(res, pushConfigured() ? 200 : 404, pushConfigured() ? { key: process.env.VAPID_PUBLIC_KEY } : { error: "off" });
}

/** The iPhone app's device token: hex, as the phone gives it. */
const APNS_TOKEN = /^[0-9a-f]{64,200}$/i;

/**
 * POST /api/push/subscribe { subscription, rooms: {code: {seat, own}}, text, acts }, or from the
 * iPhone app { apns: "<device token>", rooms, text, acts }.
 */
export async function pushSubscribe(req: IncomingMessage, res: ServerResponse) {
  if (limited(req)) return json(res, 429, { error: "slow-down" });
  const b = (await readBody(req)) as { subscription?: { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } }; apns?: unknown; rooms?: Record<string, unknown>; text?: unknown; acts?: { busy?: unknown; soon?: unknown }; ask?: Record<string, unknown> } | null;
  // The iPhone app. Its token is kept even before the owner has added the push key, so the
  // phone is told as soon as the key is there.
  const apns = typeof b?.apns === "string" && APNS_TOKEN.test(b.apns) ? b.apns.toLowerCase() : null;
  if (!apns && !pushConfigured()) return json(res, 404, { error: "off" });
  const s = b?.subscription;
  let endpoint: string | null = apns ? `apns:${apns}` : null;
  try {
    const u = !apns && typeof s?.endpoint === "string" && s.endpoint.length < 1000 ? new URL(s.endpoint) : null;
    if (u && u.protocol === "https:" && PUSH_HOST.test(u.hostname)) endpoint = u.href;
  } catch {}
  const p256dh = typeof s?.keys?.p256dh === "string" && /^[\w-]{40,200}$/.test(s.keys.p256dh) ? s.keys.p256dh : null;
  const auth = typeof s?.keys?.auth === "string" && /^[\w-]{10,100}$/.test(s.keys.auth) ? s.keys.auth : null;
  const text = typeof b?.text === "string" && b.text.includes("{name}") && b.text.length < 200 ? b.text : "{name} is waiting for you. Tap to join.";
  if (!endpoint || (!apns && (!p256dh || !auth))) return json(res, 400, { error: "bad-request" });
  const all = load();
  if (!all.has(endpoint) && all.size >= MAX_SUBS) return json(res, 503, { error: "busy" });
  const sub: Sub = all.get(endpoint) ?? { endpoint, rooms: {}, text, at: Date.now() };
  if (apns) sub.apns = apns;
  else sub.keys = { p256dh: p256dh!, auth: auth! };
  sub.text = text;
  const label = (x: unknown) => (typeof x === "string" && x.trim() && x.length <= 40 ? x.replace(/[\u0000-\u001f<>]/g, "").trim() : null);
  const busy = label(b?.acts?.busy);
  const soon = label(b?.acts?.soon);
  if (busy && soon) sub.acts = { busy, soon };
  // The question and how an answer reads are whole lines (with {name}), so a little longer.
  const line = (x: unknown) => (typeof x === "string" && x.trim() && x.length <= 100 ? x.replace(/[\u0000-\u001f<>]/g, "").trim() : null);
  const ask = { text: line(b?.ask?.text), answer: line(b?.ask?.answer), yes: label(b?.ask?.yes), later: label(b?.ask?.later), no: label(b?.ask?.no) };
  if (ask.text?.includes("{name}") && ask.answer?.includes("{name}") && ask.answer.includes("{answer}") && ask.yes && ask.later && ask.no) sub.ask = ask as AskWords;
  sub.at = Date.now();
  for (const [code, raw] of Object.entries(b?.rooms ?? {})) {
    const f = raw as { seat?: unknown; own?: unknown };
    if (!ROOM.test(code) || typeof f?.seat !== "string" || !SEAT.test(f.seat)) continue;
    let own = f.own === true;
    if (own) {
      // The first phone to claim a card owns it; nobody else can take it over.
      const owner = owners.get(code);
      if (!owner) owners.set(code, f.seat);
      else if (owner !== f.seat) own = false;
    }
    // Following someone else's card: only from a seat that has really been in that room.
    // (Rooms nobody owns are two people's private rooms: their code is known only to them.)
    if (!own && owners.has(code) && !seen.get(code)?.includes(f.seat)) continue;
    delete sub.rooms[code];
    sub.rooms[code] = { seat: f.seat, own };
  }
  // Keep the newest followed cards; your own card is never dropped.
  const followed = Object.entries(sub.rooms).filter(([, f]) => !f.own);
  for (const [code] of followed.slice(0, Math.max(0, followed.length - MAX_FOLLOWED))) delete sub.rooms[code];
  all.set(endpoint, sub);
  persist();
  return json(res, 200, { ok: true });
}

/** POST /api/push/unsubscribe { endpoint } or, from the iPhone app, { apns } — forgets this phone completely. */
export async function pushUnsubscribe(req: IncomingMessage, res: ServerResponse) {
  const b = (await readBody(req)) as { endpoint?: unknown; apns?: unknown } | null;
  const key = typeof b?.apns === "string" ? `apns:${b.apns.toLowerCase()}` : b?.endpoint;
  if (typeof key === "string" && load().delete(key)) {
    // Its call screen rings only for the cards that phone follows: nothing left to ring for.
    for (const s of load().values()) if (s.voip && s.of === key) load().delete(s.endpoint);
    persist();
  }
  return json(res, 200, { ok: true });
}

/**
 * POST /api/push/voip { device, apns, token, on } — "Phone app calls" (on by default in the
 * iPhone app): the app's VoIP push token, for the phone whose notification token is `apns`.
 * `on: false` forgets the token (whoever has it may do that).
 */
export async function pushVoip(req: IncomingMessage, res: ServerResponse) {
  if (limited(req)) return json(res, 429, { error: "slow-down" });
  const b = (await readBody(req, 2048)) as { device?: unknown; apns?: unknown; token?: unknown; on?: unknown; missing?: unknown } | null;
  // The app couldn't register yet (no VoIP token, no notification token...): only which, for the log.
  if (Array.isArray(b?.missing)) {
    const missing = b.missing.filter((m): m is string => typeof m === "string" && /^[a-z-]{1,20}$/.test(m)).slice(0, 5);
    log("voip_register", { result: "missing", missing });
    return json(res, 200, { ok: false, missing });
  }
  const token = typeof b?.token === "string" && APNS_TOKEN.test(b.token) ? b.token.toLowerCase() : null;
  if (!token) {
    log("voip_register", { result: "bad-token" });
    return json(res, 400, { error: "bad-request" });
  }
  const all = load();
  const key = `voip:${token}`;
  if (b?.on !== true) {
    if (all.delete(key)) persist();
    return json(res, 200, { ok: true, on: false });
  }
  const apns = typeof b.apns === "string" && APNS_TOKEN.test(b.apns) ? b.apns.toLowerCase() : null;
  if (!apns) {
    log("voip_register", { result: "bad-apns" });
    return json(res, 400, { error: "bad-request" });
  }
  const of = `apns:${apns}`;
  // One call screen per phone: a token the phone has since replaced is no use.
  for (const s of all.values()) if (s.voip && s.of === of && s.endpoint !== key) all.delete(s.endpoint);
  if (!all.has(key) && all.size >= MAX_SUBS) return json(res, 503, { error: "busy" });
  all.set(key, { endpoint: key, voip: token, of, rooms: {}, text: "", at: Date.now() });
  persist();
  log("voip_register", { result: "ok", linked: all.has(of) });
  // `linked`: that phone's notifications are registered, so it will ring for the cards it follows.
  return json(res, 200, { ok: true, on: true, linked: all.has(of) });
}

/** The VoIP entry that rings for this "apns:" entry, if "Phone app calls" is on for that phone. */
function voipFor(endpoint: string): Sub | null {
  for (const s of load().values()) if (s.voip && s.of === endpoint) return s;
  return null;
}

/**
 * Is this VoIP token registered, and is it linked to a phone whose notifications are registered
 * (only then does it ring for calls)? Null: not registered (never, or forgotten).
 */
export function voipRegistration(token: string): "linked" | "unlinked" | null {
  const v = load().get(`voip:${token.toLowerCase()}`);
  if (!v?.voip) return null;
  return v.of && load().has(v.of) ? "linked" : "unlinked";
}

/** The push service says this VoIP token is no longer that app's: forget it, so it can't swallow rings. */
export function forgetVoip(token: string) {
  if (load().delete(`voip:${token.toLowerCase()}`)) persist();
}

/** Rooms whose ring went to a phone as a VoIP push: VoIP entry -> that phone's seat in the room. */
const voipRung = new Map<string, Map<string, string>>();

/**
 * Following one ring as it is sent (server/calling.ts). Each phone it goes to is one push to wait
 * for (`sending`), and is answered once through `onSent`: "voip" (its call screen was sent the
 * ring), "notification" (a ringing notification was taken), or null (nothing could be sent).
 */
export type RingReach = {
  token: string;
  sending?: () => void;
  onSent: (how: "voip" | "notification" | null) => void;
};

/**
 * The phones each ring went to as a VoIP push, by ring token, for their delivery receipts: the
 * phone's notification entry and the words of its ringing notification (to ring it that way if its
 * call screen can't show the call), and what its receipt said.
 */
type Rung = { code: string; at: number; reach: RingReach; phones: Map<string, { apns: string; body: string; key: string; receipt: "shown" | "not-shown" | null }> };
const rungByToken = new Map<string, Rung>();
const RUNG_MS = 3 * 60_000;

/**
 * The ring in `code` is over: someone answered (`joinerSeat` joined), the caller left, or nobody
 * answered in time ("timeout": the app shows it as a missed call). Each
 * phone it rang full screen is told to stop ringing, except the one that answered. A phone that
 * isn't told keeps ringing until its own time runs out.
 */
export function notifyRingEnded(code: string, why: "answered" | "left" | "timeout", joinerSeat?: string) {
  try {
    for (const [token, r] of rungByToken) if (r.code === code) rungByToken.delete(token);
    const rung = voipRung.get(code);
    if (!rung) return;
    voipRung.delete(code);
    for (const [endpoint, seat] of rung) {
      if (why === "answered" && seat === joinerSeat) continue;
      const v = load().get(endpoint);
      if (!v?.voip) continue;
      void sendApns(v.voip, { kind: "end", room: code, reason: why }, { voip: true, ttl: 30 }).then((r) => {
        if (r.kind === "gone") {
          load().delete(endpoint);
          persist();
        }
        log(r.kind === "ok" ? "voip_end_sent" : "voip_end_failed", { room: code, ...(r.kind === "failed" ? { status: r.status || r.reason } : {}) });
      });
    }
  } catch (err) {
    log("voip_end_error", { error: String(err) });
  }
}

/** That phone answered the ring itself (Decline on its call screen): it needs no "stop ringing". */
export function voipAnswered(code: string, token: unknown) {
  if (typeof token !== "string" || !APNS_TOKEN.test(token)) return;
  voipRung.get(code)?.delete(`voip:${token.toLowerCase()}`);
}

/**
 * A phone's delivery receipt for ring `token` (server/calling.ts): its VoIP push `voip` arrived and
 * its call screen is showing the ring (`shown`), or isn't. Not showing it: that phone gets the
 * ringing notification instead, right away. Null: this ring wasn't sent to that phone as a VoIP
 * push (or the ring is over); a second receipt from the same phone changes nothing.
 */
export function voipReceipt(token: string, voip: string, shown: boolean): "shown" | "not-shown" | null {
  const r = rungByToken.get(token);
  const p = r?.phones.get(voip.toLowerCase());
  if (!r || !p) return null;
  if (p.receipt) return p.receipt;
  p.receipt = shown ? "shown" : "not-shown";
  if (shown) return p.receipt;
  // Nothing to stop on that phone, and the ringing notification instead.
  voipRung.get(r.code)?.delete(`voip:${voip.toLowerCase()}`);
  const sub = load().get(p.apns);
  r.reach.sending?.();
  if (!sub?.apns) {
    r.reach.onSent(null);
    return p.receipt;
  }
  void alertTo(sub, r.code, p.body, { token, key: p.key }).then((ok) => r.reach.onSent(ok ? "notification" : null));
  return p.receipt;
}

/**
 * The ringing (or "waiting") notification to one iPhone. Resolves true when the push service took
 * it. A failed one doesn't hold back the next try (see QUIET_MS), and a phone without the app any
 * more is forgotten.
 */
function alertTo(sub: Sub, code: string, body: string, ring?: { token: string; key: string }): Promise<boolean> {
  // A ringing call has its own sound and three answers on the notification ("CALL": the app holds
  // the buttons and their words); otherwise a plain one ("WAIT").
  const payload = {
    aps: { alert: { title: "Simpatico", body }, sound: ring ? RING_SOUND : "default", category: ring ? "CALL" : "WAIT", "thread-id": code, "interruption-level": "active" },
    url: `/r/${code}`,
    ...(ring ? { token: ring.token } : {}),
  };
  return sendApns(sub.apns!, payload, { collapseId: `wait-${code}`, ttl: 120 }).then((r) => {
    if (r.kind === "ok") {
      log("push_sent", { room: code });
      return true;
    }
    if (ring) lastSent.delete(ring.key);
    // Gone: the app was removed from that phone.
    if (r.kind === "gone") {
      load().delete(sub.endpoint);
      persist();
    }
    log("push_failed", { room: code, status: r.kind === "gone" ? 410 : r.status || r.reason });
    return false;
  });
}

/**
 * `joiner` (seat id `joinerSeat`) just opened call card `code`; `present` = seat ids in the
 * room now. Never throws: a notification problem must not affect calls. With `ring` (the joiner is
 * alone, so this is a call ringing): the notification carries two quick answers, and `ring` hears
 * what became of each phone's push (server/calling.ts tells the caller whether the call rang).
 */
export function notifyWaiting(code: string, name: string, joinerSeat: string, present: Set<string>, ring?: RingReach) {
  try {
    const web = pushConfigured();
    const app = apnsConfigured();
    if ((!web && !app) || !ROOM.test(code)) return;
    const owner = owners.get(code);
    const ownerOpened = !!owner && owner === joinerSeat;
    const now = Date.now();
    for (const sub of load().values()) {
      const f = sub.rooms[code];
      if (!f || present.has(f.seat)) continue;
      // Each kind of push address needs its own keys on the server.
      if (sub.apns ? !app : (!web || !sub.keys)) continue;
      const isOwner = f.own && owner === f.seat;
      // A call card: its owner is told about anyone; its callers only when the owner opens it.
      // A private room of two (no owner): the other person is told.
      if (owner && !isOwner && !ownerOpened) continue;
      const key = `${sub.endpoint}|${code}`;
      // "Phone app calls" (the iPhone app): this phone rings full screen instead. Every
      // new ring is sent (a phone call rings each time it's made), but each ring only once.
      const voip = ring && sub.apns ? voipFor(sub.endpoint) : null;
      if (voip) {
        if (lastSent.get(`${voip.endpoint}|${ring!.token}`)) continue;
        lastSent.set(`${voip.endpoint}|${ring!.token}`, now);
      } else if (now - (lastSent.get(key) ?? 0) < QUIET_MS) {
        // The same notice went to this phone a moment ago (a failed one isn't kept): for a ring,
        // that phone has been sent a notification.
        if (ring) {
          ring.sending?.();
          ring.onSent("notification");
        }
        continue;
      }
      lastSent.set(key, now);
      const body = sub.text.replace(/\{name\}/g, name);
      ring?.sending?.();
      if (sub.apns) {
        if (!voip || !ring) {
          void alertTo(sub, code, body, ring && { token: ring.token, key }).then((ok) => ring?.onSent(ok ? "notification" : null));
          continue;
        }
        // The phone's own call screen, for half a minute (a ring nobody can answer is no use later).
        // If it can't be sent, the ringing notification goes instead, as for everyone else.
        const rung = voipRung.get(code) ?? new Map<string, string>();
        rung.set(voip.endpoint, f.seat);
        voipRung.set(code, rung);
        const receipts = rungByToken.get(ring.token) ?? { code, at: now, reach: ring, phones: new Map() };
        receipts.phones.set(voip.voip!, { apns: sub.endpoint, body, key, receipt: null });
        rungByToken.set(ring.token, receipts);
        if (rungByToken.size > 5_000) for (const [t, r] of rungByToken) if (now - r.at > RUNG_MS) rungByToken.delete(t);
        void sendApns(voip.voip!, { kind: "ring", room: code, name, token: ring.token, video: true }, { voip: true, ttl: 30 }).then(async (r) => {
          if (r.kind === "ok") {
            log("voip_sent", { room: code });
            // Its receipt can come before this answer: a call screen that said it isn't showing
            // the call is already getting the ringing notification.
            ring.onSent(receipts.phones.get(voip.voip!)?.receipt === "not-shown" ? null : "voip");
            return;
          }
          rung.delete(voip.endpoint);
          receipts.phones.delete(voip.voip!);
          // Gone: that token is no longer the app's (removed, reinstalled, a new token). Forgotten
          // at once, so it can't swallow the next ring; the app sends its new one when it opens.
          if (r.kind === "gone") {
            load().delete(voip.endpoint);
            persist();
          }
          log("voip_failed", { room: code, status: r.kind === "gone" ? 410 : r.status || r.reason });
          ring.onSent((await alertTo(sub, code, body, { token: ring.token, key })) ? "notification" : null);
        });
        continue;
      }
      webpush
        .sendNotification({ endpoint: sub.endpoint, keys: sub.keys! }, JSON.stringify({ title: "Simpatico", body, url: `/r/${code}`, tag: `wait-${code}`, ...(ring && sub.acts ? { token: ring.token, acts: sub.acts } : {}) }), { TTL: 120, urgency: "high" })
        .then(() => {
          log("push_sent", { room: code });
          ring?.onSent("notification");
        })
        .catch((err: { statusCode?: number }) => {
          lastSent.delete(key);
          // Gone: the phone unsubscribed, the app was removed or permission was revoked.
          if (err?.statusCode === 404 || err?.statusCode === 410) {
            load().delete(sub.endpoint);
            persist();
          }
          log("push_failed", { room: code, status: err?.statusCode ?? String(err) });
          ring?.onSent(null);
        });
    }
    if (lastSent.size > 50_000) for (const [k, t] of lastSent) if (now - t > QUIET_MS) lastSent.delete(k);
  } catch (err) {
    log("push_notify_failed", { error: String(err) });
  }
}

/** A template's {name} and {answer}, filled in (names are taken as they are, never as patterns). */
function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (all, k: string) => vars[k] ?? all);
}

/**
 * One notification to one phone, whichever kind of push address it has. Resolves true when the
 * phone's push service took it. A phone that no longer has the app is forgotten. Logs the kind
 * and status code only.
 */
function sendTo(sub: Sub, kind: string, apns: { payload: object; collapseId: string; ttl: number }, web: { payload: object; ttl: number }): Promise<boolean> {
  const gone = () => {
    load().delete(sub.endpoint);
    persist();
  };
  if (sub.apns) {
    return sendApns(sub.apns, apns.payload, { collapseId: apns.collapseId, ttl: apns.ttl }).then((r) => {
      if (r.kind === "ok") return true;
      if (r.kind === "gone") gone();
      log("push_failed", { kind, status: r.kind === "gone" ? 410 : r.status || r.reason });
      return false;
    });
  }
  return webpush
    .sendNotification({ endpoint: sub.endpoint, keys: sub.keys! }, JSON.stringify(web.payload), { TTL: web.ttl, urgency: "high" })
    .then(() => true)
    .catch((err: { statusCode?: number }) => {
      if (err?.statusCode === 404 || err?.statusCode === 410) gone();
      log("push_failed", { kind, status: err?.statusCode ?? "error" });
      return false;
    });
}

/** The phones that follow room `code` and that `pick` chooses (by the seat they follow it from). */
function phonesIn(code: string, pick: (f: Follow, owner: string | undefined) => boolean): Sub[] {
  const web = pushConfigured();
  const app = apnsConfigured();
  if ((!web && !app) || !ROOM.test(code)) return [];
  const owner = owners.get(code);
  const out: Sub[] = [];
  for (const sub of load().values()) {
    const f = sub.rooms[code];
    // Each kind of push address needs its own keys on the server.
    if (!f || (sub.apns ? !app : !web || !sub.keys)) continue;
    if (pick(f, owner)) out.push(sub);
  }
  return out;
}

/** How long a question's notification may wait for a phone that is off (a question lasts half an hour). */
const ASK_TTL = 30 * 60;

/**
 * "Are you free?" (server/ask.ts): `name` (seat `from`) asks the other person of room `code`. A
 * private room of two: the other phone(s) that follow it. A call card: only its owner (the server
 * refuses a question from the owner, which would go to everyone who has called the card). The
 * notification carries the one-time `token` and three answers ("ASK": the iPhone app holds the
 * buttons and their words; browsers get the words with it). Returns how many phones it went to.
 * Never throws: a notification problem must not affect anything else.
 */
export function notifyAsk(code: string, from: string, name: string, token: string): number {
  try {
    const phones = phonesIn(code, (f, owner) => f.seat !== from && (!owner || (f.own && owner === f.seat)));
    for (const sub of phones) {
      const w = sub.ask ?? ASK_EN;
      const body = fill(w.text, { name });
      void sendTo(
        sub,
        "ask",
        {
          payload: { aps: { alert: { title: "Simpatico", body }, sound: "default", category: "ASK", "thread-id": `ask-${code}`, "interruption-level": "active" }, url: "/", token },
          collapseId: `ask-${code}`,
          ttl: ASK_TTL,
        },
        { payload: { title: "Simpatico", body, url: "/", tag: `ask-${code}`, kind: "ask", token, acts: { yes: w.yes, later: w.later, no: w.no } }, ttl: ASK_TTL },
      );
    }
    return phones.length;
  } catch (err) {
    log("push_notify_failed", { kind: "ask", error: String(err) });
    return 0;
  }
}

/**
 * The answer goes back to whoever asked: the phones that follow room `code` from the asker's seat
 * `from`, in their language ("Ezgi: Yes, call me", `to` being the name the asker knows them by).
 * "Yes, call me" opens that room (one tap to call); "Not now" arrives quietly, without a sound.
 * Returns how many phones it went to. Never throws.
 */
export function notifyAnswer(code: string, from: string, to: string, reply: "yes" | "later" | "no"): number {
  try {
    const phones = phonesIn(code, (f) => f.seat === from);
    for (const sub of phones) {
      const w = sub.ask ?? ASK_EN;
      const body = to ? fill(w.answer, { name: to, answer: w[reply] }) : w[reply];
      const url = reply === "yes" ? `/r/${code}` : "/";
      const quiet = reply === "no";
      void sendTo(
        sub,
        "answer",
        {
          payload: { aps: { alert: { title: "Simpatico", body }, ...(quiet ? {} : { sound: "default" }), category: "WAIT", "thread-id": `ask-${code}`, "interruption-level": quiet ? "passive" : "active" }, url },
          collapseId: `ask-${code}`,
          ttl: ASK_TTL,
        },
        { payload: { title: "Simpatico", body, url, tag: `ask-${code}`, ...(quiet ? { silent: true } : {}) }, ttl: ASK_TTL },
      );
    }
    return phones.length;
  } catch (err) {
    log("push_notify_failed", { kind: "answer", error: String(err) });
    return 0;
  }
}
