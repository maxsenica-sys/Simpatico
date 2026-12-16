"use client";
/**
 * "Phone app calls": an experiment, on the owner's iPhone only, off until the owner turns it on
 * (components/PhoneCallsSwitch.tsx). With it on, the iPhone app tells the phone's own call system
 * (CallKit, mobile/ios/App/App/PhoneCalls.swift) about each call, so:
 *  - calls show in the Phone app's Recents (incoming, outgoing, missed), with the person's name;
 *    tapping one opens the app on the room that calls them back ("open");
 *  - a call to this phone rings full screen, also with the app closed or the phone locked: the
 *    server sends a VoIP push instead of the ringing notification (server/push.ts). Accept there
 *    opens the app and joins the call ("answer"); Decline tells the caller "can't talk";
 *  - End and Mute on the phone's call screen end or mute the call in the app ("end", "mute").
 * The setting lives on the phone (the app reads it at launch); the server only learns the VoIP
 * token while it is on. Off, or anywhere but the iPhone app, nothing here does anything.
 *
 * A call's id is its room code. The handle saved in Recents is the room that calls that person
 * again: our own private room with them (lib/pair.ts) once known, else this call's room.
 */
import { useEffect, useState } from "react";
import type { CallController, CallState } from "./call";
import { isNativeApp } from "./env";
import { nativeCalls, type NativeCalls } from "./native";
import { myCallCode } from "./profile";
import { loadRecent, samePerson } from "./recent";
import { deviceId } from "./usage";

/** The phone's setting, mirrored here so a call can check it without waiting on the app. */
const ON_KEY = "talk.phoneCalls";
/** The VoIP token the server was given (to have it forgotten when this is turned off). */
const SENT_KEY = "talk.phoneCalls.token";
/** lib/push.ts: this phone's notification token (the VoIP token rings for the cards it follows). */
const APNS_KEY = "talk.notify.token";
/** sessionStorage: Accept was pressed on the phone's call screen for this room (the page reloads on the way). */
const ANSWER_KEY = "talk.phoneCalls.answer";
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
// Events from the phone's call screen, for the whole app (installed once, on every page).

/** Rooms the phone's call screen has rung for, and when (the app's own ring screen stays out of the way). */
const handled = new Map<string, number>();
const ringing = new Set<string>();
const watchers = new Set<() => void>();
const changed = () => watchers.forEach((fn) => fn());
/** The call in this page, if the phone's call system knows it. */
let current: Tracked | null = null;
let installed = false;

/** Go to a page (a full load, like a tapped notification). A phone that is locked goes once it's opened. */
function go(url: string) {
  if (location.pathname === url) return;
  if (document.visibilityState === "visible") return location.assign(url);
  const onVis = () => {
    if (document.visibilityState !== "visible") return;
    document.removeEventListener("visibilitychange", onVis);
    if (location.pathname !== url) location.assign(url);
  };
  document.addEventListener("visibilitychange", onVis);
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
  void n
    .status()
    .then((s) => {
      write(local(), ON_KEY, s.on ? "on" : null);
      if (s.on) return tellServer(s.token, true);
      if (read(local(), SENT_KEY)) return tellServer(null, false);
    })
    .catch(() => {});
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
  // Accept on the call screen: join that call.
  on("answer", ({ id, at }) => {
    if (!id || !CODE.test(id) || !fresh(at)) return;
    ringing.delete(id);
    handled.set(id, Date.now());
    changed();
    const mark = JSON.stringify({ room: id, at: Date.now() });
    write(session(), ANSWER_KEY, mark);
    write(session(), JOIN_KEY, mark);
    go(`/r/${id}`);
  });
  // End (or Decline) on the call screen: hang up that call if this page is in it.
  on("end", ({ id, at }) => {
    if (!id) return;
    ringing.delete(id);
    handled.set(id, Date.now());
    changed();
    if (current && current.room === id && fresh(at)) current.hangUp();
  });
  on("mute", ({ id, muted }) => {
    if (current && current.room === id && typeof muted === "boolean") current.mute(muted);
  });
  // CallKit was let go of for this call (its microphone couldn't be kept): it carries on in the app.
  on("released", ({ id }) => {
    if (current && current.room === id) current.released = true;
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

// ---------------------------------------------------------------------------------------------
// One call, as the phone's call system should know it (components/CallScreen.tsx).

class Tracked {
  room: string;
  released = false;
  private kind: "out" | "in" | null = null;
  private waited = false;
  private done = false;
  private connected = false;
  private name = "";
  private handle: string;
  private muted: boolean;
  private timers: ReturnType<typeof setTimeout>[] = [];

  constructor(
    private n: NativeCalls,
    private call: CallController,
  ) {
    this.room = call.info.room;
    this.handle = this.room;
    this.muted = call.getState().muted;
  }

  /** The person this room is with, if it's someone in Recent (our room, or their call card). */
  private callee(): string | null {
    if (this.room === myCallCode()) return null;
    return loadRecent().find((p) => p.pair === this.room || p.room === this.room)?.name ?? null;
  }

  /** The room that calls `name` again: our own room with them once known, else this one. */
  private handleFor(name: string): string {
    const p = loadRecent().find((r) => samePerson(r.name, name));
    return p?.pair ?? (this.room === myCallCode() ? this.room : (p?.room ?? this.room));
  }

  update(s: CallState) {
    if (this.done || this.released) return;
    if (["ended", "gone", "full", "replaced", "unavailable", "limit"].includes(s.phase)) return this.finish();
    if (s.kind !== "pair" || s.phase === "joining") return;
    const video = !s.audioOnly;
    const other = s.participants.find((p) => p.connected) ?? s.participants[0];
    if (!this.kind) {
      if (consumeAnswer(this.room)) {
        // Accepted on the phone's call screen: the phone already has this call, answered.
        this.kind = "in";
      } else if (s.phase === "waiting") {
        // Alone in the room: I'm calling. Someone known: listed now; otherwise once someone comes.
        this.waited = true;
        const name = this.callee();
        if (name) this.report("out", name, video);
        return;
      } else if (other) {
        // I waited first: my call, now with a name. Otherwise someone was already here: I'm
        // answering their call (from the app's own ring screen or a notification).
        this.report(this.waited ? "out" : "in", other.name, video);
      } else return;
    }
    if (s.phase === "connected" && other && !this.connected) {
      this.connected = true;
      this.name = other.name;
      this.handle = this.handleFor(other.name);
      void this.n.connected({ id: this.room, name: this.name, handle: this.handle }).catch(() => {});
      // Our own room with them is worked out a moment after connecting (lib/pair.ts): use it once known.
      this.timers.push(...[4_000, 12_000].map((ms) => setTimeout(() => this.refreshHandle(), ms)));
    }
    if (s.muted !== this.muted) {
      this.muted = s.muted;
      void this.n.muted({ id: this.room, muted: s.muted }).catch(() => {});
    }
  }

  private report(kind: "out" | "in", name: string, video: boolean) {
    this.kind = kind;
    this.name = name;
    this.handle = this.handleFor(name);
    const o = { id: this.room, name, handle: this.handle, video };
    void (kind === "out" ? this.n.outgoing(o) : this.n.incoming(o)).catch(() => {});
  }

  private refreshHandle() {
    if (this.done || this.released || !this.name) return;
    const handle = this.handleFor(this.name);
    if (handle === this.handle) return;
    this.handle = handle;
    void this.n.connected({ id: this.room, handle }).catch(() => {});
  }

  /** The call is over in the app (hung up, cancelled, or this page left it). */
  finish() {
    if (this.done) return;
    this.done = true;
    for (const t of this.timers) clearTimeout(t);
    if (this.kind && !this.released) void this.n.end({ id: this.room, reason: "local" }).catch(() => {});
  }

  /** End on the phone's call screen: hang up here, as the app's own End button does. */
  hangUp() {
    this.done = true;
    for (const t of this.timers) clearTimeout(t);
    try {
      if (this.call.getState().startedAt === null) {
        this.call.cancel();
        location.assign("/");
      } else this.call.leave();
    } catch {
      location.assign("/");
    }
  }

  /** Mute on the phone's call screen. */
  mute(muted: boolean) {
    this.muted = muted;
    if (this.call.getState().muted !== muted) this.call.setMuted(muted);
  }
}

function consumeAnswer(room: string): boolean {
  const raw = read(session(), ANSWER_KEY);
  if (!raw) return false;
  try {
    const { room: r, at } = JSON.parse(raw) as { room: string; at: number };
    if (r !== room) return false;
    write(session(), ANSWER_KEY, null);
    return Date.now() - at < 10 * 60_000;
  } catch {
    return false;
  }
}

/**
 * The call screen's one hook: while this call lasts, the phone's call system knows it (when the
 * switch is on, in the iPhone app; otherwise it does nothing).
 */
export function usePhoneCall(call: CallController) {
  useEffect(() => {
    const n = bridge();
    if (!n || !isOn()) return;
    installPhoneCalls();
    const t = new Tracked(n, call);
    current = t;
    t.update(call.getState());
    const stop = call.subscribe(() => t.update(call.getState()));
    // The page is going away (closed, reloaded): the call is over for the phone too.
    const gone = () => t.finish();
    window.addEventListener("pagehide", gone);
    return () => {
      stop();
      window.removeEventListener("pagehide", gone);
      t.finish();
      if (current === t) current = null;
    };
  }, [call]);
}
