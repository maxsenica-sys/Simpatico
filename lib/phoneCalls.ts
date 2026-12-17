"use client";
/**
 * "Phone app calls": on by default in the iPhone app (the person can turn it off on the Me page,
 * components/PhoneCallsSwitch.tsx). The phone's own call system (CallKit,
 * mobile/ios/App/App/PhoneCalls.swift) is used to RING only:
 *  - a call to this phone rings full screen, also with the app closed or the phone locked: the
 *    server sends a VoIP push instead of the ringing notification (server/push.ts). Decline tells
 *    the caller "can't talk"; Accept opens the app on the call;
 *  - once the app is on screen after Accept, the phone's call system is let go of ("remote" end,
 *    the Recents entry stays) BEFORE the app turns on the microphone and camera. While the phone's
 *    call system holds the sound, iOS pauses the app's microphone and camera (no sound sent, a
 *    frozen picture), so calls themselves run in the app alone, as they do with this off.
 * Calls started or answered inside the app are not told to the phone's call system at all.
 * Off, or anywhere but the iPhone app, nothing here does anything.
 */
import { useEffect, useState } from "react";
import type { CallController } from "./call";
import { isNativeApp } from "./env";
import { nativeCalls, type NativeCalls } from "./native";
import { deviceId } from "./usage";

/** The phone's setting, mirrored here so a call can check it without waiting on the app. */
const ON_KEY = "talk.phoneCalls";
/** Set when the person turned it off themselves (otherwise it is turned on by itself). */
const OFF_KEY = "talk.phoneCalls.off";
/** The VoIP token the server was given (to have it forgotten when this is turned off). */
const SENT_KEY = "talk.phoneCalls.token";
/** lib/push.ts: this phone's notification token (the VoIP token rings for the cards it follows). */
const APNS_KEY = "talk.notify.token";
/** sessionStorage: Accept was pressed on the phone's call screen for this room (the page reloads on the way). */
const JOIN_KEY = "talk.phoneCalls.join";
/** An Accept, End or Recents tap older than this (held while the app started) is ignored. */
const STALE_MS = 2 * 60_000;
const CODE = /^[a-z0-9]{6}$|^[a-z0-9]{10}$/;

function bridge(): NativeCalls | null {
  return typeof window !== "undefined" && isNativeApp() ? nativeCalls() : null;
}

function read(store: Storage | undefined, key: string): string | null {
  try {
    return store?.getItem(key) ?? null;
  } catch {
    return null;
  }
}
function write(store: Storage | undefined, key: string, value: string | null) {
  try {
    if (value === null) store?.removeItem(key);
    else store?.setItem(key, value);
  } catch {}
}
const local = () => (typeof localStorage === "undefined" ? undefined : localStorage);
const session = () => (typeof sessionStorage === "undefined" ? undefined : sessionStorage);

/** On, as the phone last said. */
function isOn(): boolean {
  return read(local(), ON_KEY) === "on";
}

/** Where the switch stands: null where it can't be offered (not the iPhone app, an older app, mainland China). */
export async function phoneCallsStatus(): Promise<{ on: boolean } | null> {
  const n = bridge();
  if (!n) return null;
  try {
    const s = await n.status();
    write(local(), ON_KEY, s.on ? "on" : null);
    return s.available ? { on: s.on } : null;
  } catch {
    return null;
  }
}

/** The switch. Returns where it now stands. */
export async function setPhoneCalls(on: boolean): Promise<boolean> {
  const n = bridge();
  if (!n) return false;
  try {
    const s = await n.setOn({ on });
    write(local(), ON_KEY, s.on ? "on" : null);
    write(local(), OFF_KEY, on ? null : "1");
    await tellServer(s.token, s.on);
    return s.on;
  } catch {
    return isOn();
  }
}

/**
 * The server rings this phone through the VoIP token only while it's on (and only for the owner's
 * phone); off, it forgets the token, so no VoIP push is ever sent to a phone that won't show it.
 */
async function tellServer(token: string | null, on: boolean) {
  const sent = read(local(), SENT_KEY);
  try {
    if (!on) {
      for (const t of new Set([token, sent])) {
        if (!t) continue;
        await fetch("/api/push/voip", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: t, on: false }) });
      }
      write(local(), SENT_KEY, null);
      return;
    }
    const apns = read(local(), APNS_KEY);
    const device = deviceId();
    if (!token || !apns || !device) {
      // Tell the server which part is missing (for the log: nothing else is sent).
      const missing = [!token && "voip-token", !apns && "notify-token", !device && "device"].filter(Boolean);
      await fetch("/api/push/voip", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ on: true, missing }) });
      return;
    }
    const r = await fetch("/api/push/voip", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ device, apns, token, on: true }) });
    if (r.ok) write(local(), SENT_KEY, token);
  } catch {}
}

// ---------------------------------------------------------------------------------------------
// "Test my ringing" (components/PhoneCallsSwitch.tsx, server/ringtest.ts): a few seconds after the
// tap, the server rings this phone like a real call, so the person can lock it and see.

/** Why the test didn't ring (the server's reasons, see server/ringtest.ts). */
export type RingTestReason = "notifications" | "unregistered" | "refused" | "not-shown" | "no-answer" | "off" | "error";
export type RingTest = { state: "waiting" | "sent" | "rang" | "failed"; reason?: RingTestReason };

/**
 * Starts a test ring. `name`: what the call screen shows, in this phone's language. Returns the
 * test's id and where it stands; no id when it couldn't start at all.
 */
export async function startRingTest(name: string): Promise<RingTest & { id?: string }> {
  const n = bridge();
  const device = deviceId();
  if (!n || !device) return { state: "failed", reason: "unregistered" };
  try {
    const s = await n.status();
    if (!s.available || !s.on || !s.token) return { state: "failed", reason: "unregistered" };
    // The registration the server has, brought up to date first (a new token, new notifications).
    await tellServer(s.token, true);
    const r = await fetch("/api/push/voip/test", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ device, token: s.token, name: name.slice(0, 60) }) });
    if (!r.ok) return { state: "failed", reason: "error" };
    return (await r.json()) as RingTest & { id: string };
  } catch {
    return { state: "failed", reason: "error" };
  }
}

/** Where test `id` stands now; null if the server can't say (forgotten, or offline). */
export async function ringTestState(id: string): Promise<RingTest | null> {
  try {
    const r = await fetch(`/api/push/voip/test/${encodeURIComponent(id)}`, { cache: "no-store" });
    return r.ok ? ((await r.json()) as RingTest) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Events from the phone's call screen, for the whole app (installed once, on every page).

/** Rooms the phone's call screen has rung for, and when (the app's own ring screen stays out of the way). */
const handled = new Map<string, number>();
const ringing = new Set<string>();
const watchers = new Set<() => void>();
const changed = () => watchers.forEach((fn) => fn());
let installed = false;

/** Now if the app is on screen, else as soon as it is (a locked phone: once it's opened). */
function whenVisible(fn: () => void) {
  if (document.visibilityState === "visible") return fn();
  const onVis = () => {
    if (document.visibilityState !== "visible") return;
    document.removeEventListener("visibilitychange", onVis);
    fn();
  };
  document.addEventListener("visibilitychange", onVis);
}
/** Go to a page (a full load, like a tapped notification). */
function go(url: string) {
  if (location.pathname !== url) whenVisible(() => location.pathname !== url && location.assign(url));
}

const fresh = (at?: number) => typeof at !== "number" || Date.now() - at < STALE_MS;

export function installPhoneCalls() {
  const n = bridge();
  if (!n || installed) return;
  installed = true;
  const on = (event: Parameters<NativeCalls["addListener"]>[0], cb: Parameters<NativeCalls["addListener"]>[1]) => {
    try {
      void n.addListener(event, cb);
    } catch {}
  };
  // Keep the server's copy up to date (a new token, a new notification token), or have it forget.
  // On by default: turned on here unless the person turned it off themselves.
  const sync = () =>
    void n
      .status()
      .then(async (s) => {
        if (s.available && !s.on && !read(local(), OFF_KEY)) {
          const r = await n.setOn({ on: true });
          write(local(), ON_KEY, r.on ? "on" : null);
          if (r.on) return tellServer(r.token, true);
          return;
        }
        write(local(), ON_KEY, s.on ? "on" : null);
        if (s.on) return tellServer(s.token, true);
        if (read(local(), SENT_KEY)) return tellServer(null, false);
      })
      .catch(() => {});
  sync();
  // Notifications just turned on (lib/push.ts): the call screen can now be linked to them.
  window.addEventListener("simpatico:notify-token", sync);
  on("token", ({ token }) => {
    if (isOn() && token) void tellServer(token, true);
  });
  on("ringing", ({ id }) => {
    if (!id) return;
    ringing.add(id);
    handled.set(id, Date.now());
    changed();
  });
  on("ended", ({ id }) => {
    if (id) ringing.delete(id);
  });
  // Accept on the call screen: once the app is on screen, let go of the phone's call system (so
  // it doesn't hold the sound and pause the app's microphone and camera), then join that call.
  on("answer", ({ id, at }) => {
    if (!id || !CODE.test(id) || !fresh(at)) return;
    ringing.delete(id);
    handled.set(id, Date.now());
    changed();
    write(session(), JOIN_KEY, JSON.stringify({ room: id, at: Date.now() }));
    whenVisible(() => {
      void n.end({ id, reason: "remote" }).catch(() => {});
      // A moment for the phone to hand the sound back before the app asks for the microphone.
      setTimeout(() => {
        if (location.pathname !== `/r/${id}`) location.assign(`/r/${id}`);
        else location.reload();
      }, 700);
    });
  });
  // Decline on the call screen (the phone tells the caller itself).
  on("end", ({ id }) => {
    if (!id) return;
    ringing.delete(id);
    handled.set(id, Date.now());
    changed();
  });
  // A call in the Phone app's Recents was tapped: the room that calls that person again.
  on("open", ({ id, at }) => {
    if (id && CODE.test(id) && fresh(at)) go(`/r/${id}`);
  });
}

/**
 * For the app's own ring screen (components/IncomingCall.tsx): the phone's call screen is
 * ringing for this call, or already rang for it (answered or declined there). `ringAt`: when the
 * ring began (server time), so a later ring from the same room shows again.
 */
export function ringsOnPhone(room: string, ringAt?: number): boolean {
  if (ringing.has(room)) return true;
  const at = handled.get(room);
  return !!at && !!ringAt && at >= ringAt - 5_000;
}

/** Re-render when the phone's call screen starts ringing (so the app's own ring screen steps aside at once). */
export function usePhoneRings() {
  const [, setN] = useState(0);
  useEffect(() => {
    const fn = () => setN((n) => n + 1);
    watchers.add(fn);
    return () => void watchers.delete(fn);
  }, []);
}

/** Joining a room because Accept was pressed on the phone's call screen (components/JoinScreen.tsx): join at once. Asked once. */
export function joinsFromPhone(): boolean {
  const raw = read(session(), JOIN_KEY);
  if (!raw) return false;
  write(session(), JOIN_KEY, null);
  try {
    const { room, at } = JSON.parse(raw) as { room: string; at: number };
    return location.pathname === `/r/${room}` && Date.now() - at < STALE_MS;
  } catch {
    return false;
  }
}

/**
 * The call screen's hook. Calls in the app are no longer told to the phone's call system (it
 * would take the sound over and pause the app's microphone and camera): ringing only, above.
 */
export function usePhoneCall(call: CallController) {
  void call;
}
