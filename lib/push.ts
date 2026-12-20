"use client";
/**
 * "Tell me when someone's waiting" (call cards only). On by default: the phone is asked once,
 * from the first Join tap (phones only allow the question from a tap), and the setting can be
 * turned off on the Me page. iPhones only allow this once Simpatico is on the Home Screen.
 *
 * The iPhone app is a web view without any of that: there the app itself registers with the
 * phone's push service (lib/native.ts) and the server is given its device token instead of a
 * Web Push address. Everything a browser does below is unchanged.
 *
 * Nobody has to go looking for the setting: the home screen offers it once by itself (see
 * notifyOffer below). Whoever allows it is on, with nothing more to set up.
 */
import { isNativeApp } from "./env";
import { nativeNotify, type NativeNotify } from "./native";
import { myCallCode } from "./profile";
import { peerIdFor } from "./prefs";

const OFF_KEY = "talk.notify";
/** iPhone app: what the phone last said about allowing notifications, and the token last sent. */
const APP_PERM_KEY = "talk.notify.app";
const APP_TOKEN_KEY = "talk.notify.token";

function app(): NativeNotify | null {
  return typeof window !== "undefined" && isNativeApp() ? nativeNotify() : null;
}

type Perm = "granted" | "denied" | "default";
let appPerm: Perm | null = null;
function notePerm(p: Perm): Perm {
  appPerm = p;
  try {
    localStorage.setItem(APP_PERM_KEY, p);
  } catch {}
  return p;
}
function lastPerm(): Perm {
  if (appPerm) return appPerm;
  try {
    const p = localStorage.getItem(APP_PERM_KEY);
    if (p === "granted" || p === "denied") return p;
  } catch {}
  return "default";
}

/**
 * Where notifications stand right now. A browser knows at once; the iPhone app has to ask the
 * phone, so `pushPermission()` there answers with what it last heard and this brings it up to date.
 */
export async function refreshPushPermission(): Promise<NotificationPermission | "unsupported"> {
  const n = app();
  if (!n) return pushPermission();
  try {
    return notePerm((await n.status()).permission);
  } catch {
    return lastPerm();
  }
}

async function unfollowApp(n: NativeNotify) {
  let token: string | null = null;
  try {
    token = (await n.status()).token ?? localStorage.getItem(APP_TOKEN_KEY);
    localStorage.removeItem(APP_TOKEN_KEY);
  } catch {}
  if (!token) return;
  await fetch("/api/push/unsubscribe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ apns: token }) });
}

export function notifyEnabled(): boolean {
  try {
    return localStorage.getItem(OFF_KEY) !== "off";
  } catch {
    return true;
  }
}

export function pushSupported(): boolean {
  if (app()) return true;
  return typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

export function pushPermission(): NotificationPermission | "unsupported" {
  if (app()) {
    void refreshPushPermission();
    return lastPerm();
  }
  return pushSupported() ? Notification.permission : "unsupported";
}

/**
 * Notifications are offered by the app itself once, on the home screen (components/NotifyAsk.tsx),
 * so nobody has to find the setting. After that one time, whatever the answer, only the Me page's
 * switch (or the end of a call) brings it up again.
 */
const ASKED_KEY = "talk.notify.asked";
export function notifyAsked(): boolean {
  try {
    return localStorage.getItem(ASKED_KEY) === "1";
  } catch {
    // A phone that cannot remember would be asked on every open: better never.
    return true;
  }
}
export function markNotifyAsked() {
  try {
    localStorage.setItem(ASKED_KEY, "1");
  } catch {}
}
/**
 * Whether the home screen may offer notifications by itself, right now: "card" (a small card
 * with Turn on and Not now; the browser's or the phone's own question only follows that tap), or
 * null: already answered (allowed or not), switched off on the Me page, offered before, or this
 * phone cannot notify (an iPhone browser before Simpatico is on the Home Screen).
 */
export async function notifyOffer(): Promise<"card" | null> {
  if (typeof window === "undefined" || notifyAsked() || !notifyEnabled()) return null;
  const n = app();
  if (n) {
    try {
      // The phone could not say: leave it for the next time the app is opened.
      return notePerm((await n.status()).permission) === "default" ? "card" : null;
    } catch {
      return null;
    }
  }
  return pushSupported() && Notification.permission === "default" ? "card" : null;
}

/**
 * The iPhone app's own page in the phone's Settings (to allow notifications there). False where
 * it can't be opened from here: a browser, or an app from before it could.
 */
export async function openAppSettings(): Promise<boolean> {
  const n = app();
  if (!n?.openSettings) return false;
  try {
    await n.openSettings();
    return true;
  } catch {
    return false;
  }
}

/**
 * The words for a ringing notification's quick answers, in this phone's language. The iPhone
 * app keeps them itself (its notification also has Accept); browsers get the two with each push.
 */
let acts: { busy: string; soon: string } | null = null;
export function setPushActs(a: { busy: string; soon: string; accept: string }) {
  acts = { busy: a.busy, soon: a.soon };
  accept = a.accept;
  sendLabels();
}

/**
 * "Are you free?" in this phone's language: the question ("{name}: Are you free?"), how an
 * answer reads ("{name}: {answer}") and the three answers. The server words this phone's
 * notifications with them (a question to me, an answer to my question); the iPhone app also
 * keeps the three answers for the buttons on a question's notification.
 */
export type AskWords = { text: string; answer: string; yes: string; later: string; no: string };
let askWords: AskWords | null = null;
let accept = "";
export function setAskWords(w: AskWords) {
  askWords = w;
  sendLabels();
}

function sendLabels() {
  const n = app();
  if (!n || !acts) return;
  void n.setLabels({ accept, soon: acts.soon, busy: acts.busy, askYes: askWords?.yes, askLater: askWords?.later, askNo: askWords?.no }).catch(() => {});
  void refreshPushPermission();
}

function b64ToBytes(b64: string): Uint8Array {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

/**
 * Follow call cards: always my own, plus `extra` (a call card I'm joining). With `ask`, call it
 * straight from a tap: the phone's permission question must come from one.
 */
export async function followCards(text: string, opts: { ask: boolean; extra?: string | string[] }) {
  if (!pushSupported() || !notifyEnabled()) return;
  const cards = () => {
    const rooms: Record<string, { seat: string; own: boolean }> = {};
    const mine = myCallCode();
    rooms[mine] = { seat: peerIdFor(mine), own: true };
    for (const code of [opts.extra ?? []].flat())
      if (code !== mine && /^[a-z0-9]{10}$/.test(code)) rooms[code] = { seat: peerIdFor(code), own: false };
    return rooms;
  };
  const n = app();
  if (n) {
    try {
      // Not asked yet: only from a tap, like a browser. Asked already: registering asks nothing.
      const perm = await refreshPushPermission();
      if (perm === "denied" || (perm === "default" && !opts.ask)) return;
      const r = await n.register();
      notePerm(r.granted ? "granted" : "denied");
      if (!r.granted || !r.token) return;
      const rooms = cards();
      // The phone gave the app a new token: the old one is no use to anyone.
      const last = localStorage.getItem(APP_TOKEN_KEY);
      if (last && last !== r.token) void fetch("/api/push/unsubscribe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ apns: last }) }).catch(() => {});
      await fetch("/api/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apns: r.token, rooms, text, acts: acts ?? undefined, ask: askWords ?? undefined }),
      });
      localStorage.setItem(APP_TOKEN_KEY, r.token);
      // Phone app calls (lib/phoneCalls.ts) link this phone's call screen to these notifications.
      window.dispatchEvent(new Event("simpatico:notify-token"));
    } catch {}
    return;
  }
  try {
    if (Notification.permission === "default") {
      if (!opts.ask) return;
      if ((await Notification.requestPermission()) !== "granted") return;
    }
    if (Notification.permission !== "granted") return;
    const rooms = cards();
    await navigator.serviceWorker.register("/sw.js");
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const r = await fetch("/api/push/key");
      if (!r.ok) return;
      const { key } = (await r.json()) as { key: string };
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) as BufferSource });
    }
    await fetch("/api/push/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ subscription: sub.toJSON(), rooms, text, acts: acts ?? undefined, ask: askWords ?? undefined }),
    });
  } catch {}
}

/**
 * The Me page switch. Turning it on asks the phone (from that tap) if it hasn't been asked.
 * `extra`: rooms to follow as well (the private rooms of people I've asked "Are you free?").
 */
export async function setNotify(on: boolean, text: string, extra?: string[]) {
  try {
    localStorage.setItem(OFF_KEY, on ? "on" : "off");
  } catch {}
  if (on) return followCards(text, { ask: true, extra });
  if (!pushSupported()) return;
  const n = app();
  if (n) return unfollowApp(n).catch(() => {});
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (!sub) return;
    await fetch("/api/push/unsubscribe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint }) });
    await sub.unsubscribe();
  } catch {}
}

/** "Clear my profile": the server forgets this phone's notification address and cards. */
export async function forgetPush() {
  if (!pushSupported()) return;
  const n = app();
  if (n) return unfollowApp(n).catch(() => {});
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    if (!sub) return;
    await fetch("/api/push/unsubscribe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint }) });
    await sub.unsubscribe();
  } catch {}
}

/**
 * A notification from the app itself while it isn't in front: "Ezgi joined", "Ezgi can't talk
 * right now". Only where notifications are already allowed; nothing is sent to the server.
 */
export async function noteWhenHidden(body: string, url: string) {
  if (typeof document === "undefined" || document.visibilityState !== "hidden" || !pushSupported() || !notifyEnabled()) return;
  const n = app();
  if (n) return void (await n.notify({ body, url }).catch(() => {}));
  try {
    if (Notification.permission !== "granted") return;
    const reg = await navigator.serviceWorker.getRegistration();
    await reg?.showNotification("Simpatico", { body, tag: "call-status", icon: "/icons/192", badge: "/icons/192", data: { url } });
  } catch {}
}
