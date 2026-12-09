import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { connect, type ClientHttp2Session } from "node:http2";
import { dirname } from "node:path";
import { log } from "./log";
import { dataFile } from "./store";
import { isOwner } from "./usage";

/**
 * Notifications for the iPhone app. The app is a web view, which can't receive Web Push, so it
 * registers with Apple's push service instead and gives us its device token (server/push.ts
 * keeps it like any other push address). This file sends to that service: one kept HTTP/2
 * connection, signed with the owner's push key.
 *
 * The key (a .p8 file and its Key ID, from the Apple Developer account) is added once from the
 * owner's phone on the Me page and kept on the data volume, readable by the server only. It is
 * never logged and never sent back to any phone.
 */
const TEAM_ID = process.env.APNS_TEAM_ID ?? "P5C9YZ5CFB";
/** The app's bundle id (mobile/capacitor.config.ts). */
const TOPIC = process.env.APNS_TOPIC ?? "app.simpatico";
/**
 * "Phone app calls" (the owner's experiment, see server/push.ts): a call ringing full screen is a
 * VoIP push, sent to the bundle id with ".voip" on the end. The same key signs it.
 */
const VOIP_TOPIC = `${TOPIC}.voip`;
/** TestFlight and App Store builds use the production service. Tests point this at a local mock. */
const host = () => process.env.APNS_HOST ?? "https://api.push.apple.com";

const FILE = () => dataFile("apns.json");
/** A signed token may be used for up to an hour and must not be remade more than every 20 minutes. */
const TOKEN_MS = 40 * 60_000;
const REQUEST_MS = 10_000;
/** The connection is closed after this long without a notification, and reopened when needed. */
const IDLE_MS = 10 * 60_000;

type Key = { keyId: string; p8: string; key: KeyObject };

/** A Key ID is 10 capital letters and digits; the .p8 is a P-256 private key. Null if either is wrong. */
function parseKey(keyId: unknown, p8: unknown): Key | null {
  if (typeof keyId !== "string" || !/^[A-Z0-9]{10}$/.test(keyId) || typeof p8 !== "string" || p8.length > 4000) return null;
  try {
    const key = createPrivateKey({ key: p8.replace(/\r/g, "").trim() + "\n", format: "pem" });
    if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") return null;
    return { keyId, key, p8: key.export({ type: "pkcs8", format: "pem" }) as string };
  } catch {
    return null;
  }
}

let loaded: Key | null | undefined;
function loadKey(): Key | null {
  if (loaded !== undefined) return loaded;
  loaded = null;
  try {
    if (existsSync(FILE())) {
      const raw = JSON.parse(readFileSync(FILE(), "utf8")) as { keyId?: unknown; p8?: unknown };
      loaded = parseKey(raw.keyId, raw.p8);
      if (!loaded) log("apns_key_invalid");
    }
  } catch (err) {
    // Only the kind of problem: the text of an error here could quote the file.
    log("apns_load_failed", { error: (err as NodeJS.ErrnoException)?.code ?? "unreadable" });
  }
  return loaded;
}

/** Has the owner added the push key? Without it the iPhone app simply gets no notifications. */
export function apnsConfigured(): boolean {
  return !!loadKey();
}

const b64 = (x: object) => Buffer.from(JSON.stringify(x)).toString("base64url");
function signToken(k: Key, now: number): string {
  const head = `${b64({ alg: "ES256", kid: k.keyId })}.${b64({ iss: TEAM_ID, iat: Math.floor(now / 1000) })}`;
  return `${head}.${sign("sha256", Buffer.from(head), { key: k.key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

let token: { value: string; at: number } | null = null;
function bearer(k: Key, now = Date.now()): string {
  if (!token || now - token.at > TOKEN_MS) token = { value: signToken(k, now), at: now };
  return token.value;
}

let session: ClientHttp2Session | null = null;
function drop(s: ClientHttp2Session) {
  if (session === s) session = null;
  if (!s.destroyed) s.destroy();
}
/** The kept connection, opened when needed. Requests made while it connects wait for it. */
function open(): ClientHttp2Session {
  if (session && !session.closed && !session.destroyed) return session;
  const s = connect(host());
  session = s;
  const forget = () => {
    if (session === s) session = null;
  };
  s.on("error", () => drop(s));
  s.on("close", forget);
  // The service is about to close this connection: let what's under way finish, start a new one next time.
  s.on("goaway", () => {
    forget();
    s.close();
  });
  s.setTimeout(IDLE_MS, () => s.close());
  // Never the reason the server stays up.
  s.unref();
  return s;
}

type Reply = { status: number; reason: string };
function post(s: ClientHttp2Session, path: string, headers: Record<string, string>, body: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = s.request({ ":method": "POST", ":path": path, ...headers });
    let status = 0;
    let text = "";
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (!status) return reject(new Error("no-answer"));
      let reason = "";
      try {
        reason = String((JSON.parse(text) as { reason?: unknown }).reason ?? "");
      } catch {}
      resolve({ status, reason: reason.slice(0, 60) });
    };
    req.setEncoding("utf8");
    req.on("response", (h) => (status = Number(h[":status"]) || 0));
    req.on("data", (c: string) => {
      if (text.length < 2000) text += c;
    });
    req.on("end", finish);
    req.on("close", finish);
    req.on("error", () => {
      if (done) return;
      done = true;
      reject(new Error("connection"));
    });
    req.setTimeout(REQUEST_MS, () => req.close());
    req.end(body);
  });
}

/** What became of one notification. "gone": that phone no longer has the app (forget its token). */
export type ApnsResult = { kind: "ok" } | { kind: "gone" } | { kind: "failed"; status: number; reason: string };

type SendOpts = { collapseId?: string; ttl?: number; voip?: boolean };

async function deliver(auth: string, deviceToken: string, payload: unknown, opts: SendOpts): Promise<ApnsResult> {
  const headers: Record<string, string> = {
    authorization: `bearer ${auth}`,
    "apns-topic": opts.voip ? VOIP_TOPIC : TOPIC,
    "apns-push-type": opts.voip ? "voip" : "alert",
    "apns-priority": "10",
    "apns-expiration": String(Math.floor(Date.now() / 1000) + (opts.ttl ?? 120)),
    "content-type": "application/json",
  };
  if (opts.collapseId) headers["apns-collapse-id"] = opts.collapseId.slice(0, 64);
  const path = `/3/device/${deviceToken}`;
  const body = JSON.stringify(payload);
  let r: Reply;
  let s = open();
  try {
    r = await post(s, path, headers, body);
  } catch {
    // A kept connection can die quietly between notifications: once more on a fresh one.
    drop(s);
    s = open();
    try {
      r = await post(s, path, headers, body);
    } catch (err) {
      drop(s);
      return { kind: "failed", status: 0, reason: err instanceof Error ? err.message : "connection" };
    }
  }
  if (r.status === 200) return { kind: "ok" };
  if (r.status === 410 || (r.status === 400 && (r.reason === "BadDeviceToken" || r.reason === "Unregistered"))) return { kind: "gone" };
  // The signed token aged out early (a clock difference): make a new one for the next notification.
  if (r.status === 403 && r.reason === "ExpiredProviderToken") token = null;
  return { kind: "failed", status: r.status, reason: r.reason };
}

/**
 * Send one notification to an iPhone. `payload` is the whole JSON body (`aps` and our own keys);
 * `collapseId` makes a newer notification replace an older one; `ttl`: seconds the service may
 * keep trying if the phone is unreachable; `voip`: a VoIP push for the app's own call screen
 * instead of a notification (its own topic and push type). Never throws: a notification problem
 * must not affect calls.
 */
export async function sendApns(deviceToken: string, payload: unknown, opts: SendOpts = {}): Promise<ApnsResult> {
  try {
    const k = loadKey();
    if (!k) return { kind: "failed", status: 0, reason: "off" };
    if (!/^[0-9a-f]{64,200}$/.test(deviceToken)) return { kind: "failed", status: 0, reason: "bad-token" };
    return await deliver(bearer(k), deviceToken, payload, opts);
  } catch {
    return { kind: "failed", status: 0, reason: "error" };
  }
}

/**
 * The owner's phone adds (or replaces) the push key. Before it is kept, it is tried once against
 * the push service with a device token that can't exist: a key the service doesn't know is turned
 * away there, and the key already in use stays. Unreachable service: the key is kept untried.
 */
export async function setApnsKey(device: unknown, keyId: unknown, p8: unknown): Promise<"ok" | "untried" | "not-owner" | "bad-key" | "rejected" | "failed"> {
  if (!isOwner(device)) return "not-owner";
  const k = parseKey(typeof keyId === "string" ? keyId.trim().toUpperCase() : keyId, p8);
  if (!k) return "bad-key";
  let tried: ApnsResult = { kind: "failed", status: 0, reason: "error" };
  try {
    tried = await deliver(signToken(k, Date.now()), "0".repeat(64), { aps: {} }, { ttl: 0 });
  } catch {}
  if (tried.kind === "failed" && tried.status === 403) return "rejected";
  try {
    mkdirSync(dirname(FILE()), { recursive: true });
    const tmp = FILE() + ".tmp";
    writeFileSync(tmp, JSON.stringify({ keyId: k.keyId, p8: k.p8 }), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, FILE());
  } catch (err) {
    log("apns_save_failed", { error: (err as NodeJS.ErrnoException)?.code ?? "unwritable" });
    return "failed";
  }
  loaded = k;
  token = null;
  log("apns_key_set");
  return tried.kind === "failed" && tried.status === 0 ? "untried" : "ok";
}

/** Tests only. */
export function resetApnsForTests() {
  loaded = undefined;
  token = null;
  if (session) drop(session);
}
