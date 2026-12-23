"use client";
/**
 * Calls in the iPhone app run natively (mobile/ios/App/App/NativeCall.swift): the connection to
 * the server, the WebRTC connections, microphone, camera and loudspeaker, with the phone's own
 * call system (CallKit) in charge of the sound, like any phone call. This file is the web app's
 * side of it:
 *  - `nativeCallsOn()`: whether calls run natively here (the iPhone app with the engine, not
 *    switched off by the person or by the server);
 *  - `setUpNativeCalls()`: on every start, tells the app what a call answered on the lock screen
 *    joins with (the same name, languages and settings the web app would use), and opens a call
 *    that is already going (answered on the lock screen, or the page reloaded mid-call);
 *  - `NativeCallController`: the same shape as CallController (lib/call.ts), so the call screens
 *    don't change. It builds the call's state from the server's messages (the app forwards every
 *    one) and from what the app reports (connected, video arriving, problems);
 *  - video boxes: a `NativeVideoStream` stands in for a MediaStream; components/LiveVideo.tsx
 *    leaves a see-through box where the app draws that video.
 * Anywhere else (browsers, Android, an older app) none of this is used: lib/call.ts runs the call.
 */
import type { ParticipantLang } from "@/shared/lang";
import type { CallPresence, CaptionState, CaptionStyle, Gender, PeerInfo, RoomKind, ServerMsg, SpeakerProfile } from "@/shared/protocol";
import { callPresence } from "./waiting";
import { TYPED_MAX } from "@/shared/protocol";
import type { CallState, MediaError, MediaRef, Participant, Problem } from "./call";
import { callOver, worst } from "./call";
import { isNativeApp } from "./env";
import { loadCaptionPrefs } from "./captionPrefs";
import { CallWords, LineTimes, Waiting, clip, type Words } from "./captionState";
import { loadPhoto, validPhoto } from "./photo";
import { myKey, validKey } from "./pair";
import { noteSpoken, withDetect } from "./prefs";
import { callLang, loadProfile, speakerProfile } from "./profile";
import { deviceId } from "./usage";
import { WeakPrompt } from "./weakPrompt";
import { ScreenAwake } from "./wakeLock";
import { feel } from "./haptics";
import { SoundCheck, type Verdict } from "./soundCheck";

type Listener = { remove(): Promise<void> | void };

type PeerState = {
  id: string;
  info: PeerInfo;
  connected: boolean;
  failed: boolean;
  videoOk: boolean;
  remoteCam: boolean | null;
  partnerAudioOnly: boolean;
  away: boolean;
  bg: boolean;
  noMic: boolean;
  hasVideo: boolean;
  hasAudio: boolean;
};

type LocalState = {
  muted: boolean;
  noMic: boolean;
  camOn: boolean;
  camLive: boolean;
  facing: "user" | "environment";
  audioOnly: boolean;
  inRoom: boolean;
  canSwitchCamera: boolean;
  reconnecting: boolean;
};

type Snapshot = {
  room: string;
  peerId: string;
  selfId: string;
  kind: RoomKind;
  max: number;
  startedAt: number | null;
  joined: boolean;
  local: LocalState;
  peers: PeerState[];
  messages: string[];
};

export type JoinTemplate = {
  device?: string;
  lang: ParticipantLang;
  name?: string;
  captionStyle?: CaptionStyle;
  gender?: Gender;
  profile?: SpeakerProfile;
  presence?: CallPresence;
  engine?: "native";
};

export type Slot = { slot: string; track: string; x: number; y: number; w: number; h: number; fit: "cover" | "contain"; radius: number; mirror: boolean; over: boolean };

type Plugin = {
  info(): Promise<{ version: number; active: string | null }>;
  setUp(o: { on: boolean; identity?: Record<string, unknown> }): Promise<{ active: string | null }>;
  preview(o: { on: boolean; facing?: "user" | "environment" }): Promise<{ result: "ok" | "blocked" | "failed" | "off" }>;
  start(o: { room: string; peerId: string; join: Record<string, unknown>; audioOnly: boolean; video: boolean; photo?: string | null; key?: string; voiceFocus: boolean; relay: boolean }): Promise<{ attached: boolean; snapshot: Snapshot }>;
  attach(): Promise<{ snapshot?: Snapshot }>;
  send(o: { room: string; msg: string }): Promise<void>;
  mute(o: { room: string; muted: boolean }): Promise<void>;
  camera(o: { room: string; on: boolean }): Promise<void>;
  flip(o: { room: string }): Promise<void>;
  audioOnly(o: { room: string; on: boolean }): Promise<void>;
  inRoom(o: { room: string; on: boolean }): Promise<void>;
  focus(o: { room: string; on: boolean }): Promise<void>;
  retry(o: { room: string }): Promise<void>;
  fixVideo(o: { room: string }): Promise<void>;
  leave(o: { room: string }): Promise<void>;
  /** App builds after 17 (info().version 2): stop this call here without leaving it (the page's engine takes the seat over). */
  handOver?(o: { room: string }): Promise<void>;
  /** `vw`: the page's width in CSS pixels, so the app can match a page iOS shows zoomed out (iPad). */
  slots(o: { slots: Slot[]; bg?: string; vw?: number }): Promise<void>;
  /**
   * The app's bridge gives the listener itself, not a promise of one (Capacitor's injected
   * native-bridge.js; only its npm package, which this web app doesn't load, wraps it in a
   * promise). Take either: see `finish`.
   */
  addListener(event: string, cb: (e: Record<string, unknown>) => void): Promise<Listener> | Listener;
};

function plugin(): Plugin | null {
  const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean; Plugins?: Record<string, unknown> } }).Capacitor;
  if (!cap?.isNativePlatform?.()) return null;
  return (cap.Plugins?.SimpaticoRTC as Plugin | undefined) ?? null;
}

/** Turned off by the person (Me page) or for this phone after a problem. */
const OFF_KEY = "talk.nativeCalls.off";
/** The server can turn native calls off for everyone (an emergency switch): remembered here. */
const SERVER_OFF_KEY = "talk.nativeCalls.serverOff";
/**
 * A call in the app's own engine had no sound and moved to the page's engine (lib/soundCheck.ts):
 * calls run in the page on this phone until the app is updated. Holds the app's build of then.
 */
const FALLBACK_KEY = "talk.nativeCalls.fallback";

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {}
}

/** Calls run natively here. */
export function nativeCallsOn(): boolean {
  return typeof window !== "undefined" && isNativeApp() && !!plugin() && !read(OFF_KEY) && !read(SERVER_OFF_KEY) && !read(FALLBACK_KEY);
}

/** The app's build number (CFBundleVersion), or null if the app can't say. */
async function appBuild(): Promise<string | null> {
  const cap = (globalThis as { Capacitor?: { Plugins?: { App?: { getInfo?(): Promise<{ build?: unknown }> } } } }).Capacitor;
  try {
    const info = await cap?.Plugins?.App?.getInfo?.();
    return typeof info?.build === "string" && info.build ? info.build : null;
  } catch {
    return null;
  }
}

/**
 * A call here had no sound in the app's own engine: from now on calls on this phone run in the
 * page, also those answered on the lock screen (the app is told), until the app is updated.
 */
async function rememberFallback() {
  write(FALLBACK_KEY, "?");
  const build = await appBuild();
  if (build) write(FALLBACK_KEY, build);
  await plugin()
    ?.setUp({ on: false })
    .catch(() => {});
}

export function nativeEngine(): Plugin | null {
  return nativeCallsOn() ? plugin() : null;
}

/** The person's switch (Me page): null where native calls can't be offered. */
export function nativeCallsChoice(): boolean | null {
  if (typeof window === "undefined" || !isNativeApp() || !plugin()) return null;
  return !read(OFF_KEY);
}

export function setNativeCallsChoice(on: boolean) {
  write(OFF_KEY, on ? null : "1");
  void plugin()?.setUp({ on: nativeCallsOn() }).catch(() => {});
}

let setUpDone = false;

/** What a call answered on the phone's call screen joins with: the same as the Join screen would. */
export function nativeIdentity(lang: ParticipantLang) {
  const me = loadProfile();
  const spoken = withDetect(lang);
  const g = read("talk.gender");
  const prefs = loadCaptionPrefs();
  return {
    join: {
      lang: callLang(spoken, me),
      name: (read("talk.name") ?? "").trim() || undefined,
      captionStyle: prefs.style,
      gender: g === "m" || g === "f" ? (g as Gender) : undefined,
      profile: speakerProfile(me, [spoken.speaks, ...(spoken.known ?? [])].slice(0, 3)),
      presence: callPresence(read("talk.name") ?? undefined),
      // The server then tells this call how its sound is doing (lib/soundCheck.ts).
      engine: "native",
    } as JoinTemplate,
    photo: loadPhoto(),
    key: myKey(),
    voiceFocus: prefs.focus,
    peers: knownSeats(),
  };
}

/** This phone's seat in each room it has been in (lib/prefs.ts peerIdFor), for calls answered natively. */
export function knownSeats(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    for (let i = 0; i < localStorage.length && Object.keys(out).length < 300; i++) {
      const k = localStorage.key(i);
      const m = k && /^talk\.peer\.([a-z0-9]{6}|[a-z0-9]{10})$/.exec(k);
      const v = m && localStorage.getItem(k!);
      if (m && v && /^[\w-]{8,64}$/.test(v)) out[m[1]] = v;
    }
  } catch {}
  return out;
}

/**
 * Every start of the web app in the iPhone app: tell the app whether calls run natively and what
 * a call answered on the lock screen joins with. Returns the room of a call already going natively
 * (the web app then opens it), or null.
 */
export async function setUpNativeCalls(identity: () => { join: JoinTemplate; photo: string | null; key: string; voiceFocus: boolean; peers: Record<string, string> }): Promise<string | null> {
  const p = plugin();
  if (!p || !isNativeApp() || setUpDone) return null;
  setUpDone = true;
  // The server's emergency switch (answered quickly; if it can't be reached, the last answer holds).
  try {
    const r = await fetch("/api/native-calls", { cache: "no-store" });
    if (r.ok) {
      const { on } = (await r.json()) as { on?: boolean };
      write(SERVER_OFF_KEY, on === false ? "1" : null);
    }
  } catch {}
  // Calls moved to the page's engine after one without sound: the app's own engine is tried again
  // once the app has been updated.
  const fell = read(FALLBACK_KEY);
  if (fell) {
    const build = await appBuild();
    if (build && build !== fell) write(FALLBACK_KEY, null);
  }
  try {
    const on = nativeCallsOn();
    const id = identity();
    const raw = on ? (JSON.parse(JSON.stringify({ ...id, join: { ...id.join, device: deviceId() } })) as Record<string, unknown>) : undefined;
    const { active } = await p.setUp({ on, identity: raw });
    return active ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Video: a stand-in for a MediaStream (the picture itself is drawn by the app).

export class NativeVideoStream {
  readonly native = true;
  readonly id: string;
  constructor(
    /** "local" (my camera) or the person's id. */
    readonly key: string,
    readonly mirror = false,
    /** false: no picture (the camera is blocked or failed); the call still has sound. */
    readonly video = true,
  ) {
    this.id = `native-${key}`;
  }
  getTracks() {
    return [...this.getAudioTracks(), ...this.getVideoTracks()];
  }
  /** The microphone is the app's: it is asked for when the call starts. */
  getAudioTracks() {
    return this.key === "local" ? [{ kind: "audio", readyState: "live", enabled: true, muted: false, stop() {} }] : [];
  }
  getVideoTracks() {
    return this.video ? [{ kind: "video", readyState: "live", enabled: true, muted: false, getSettings: () => ({ facingMode: this.mirror ? "user" : "environment" }), stop() {} }] : [];
  }
}

/** The camera before the call, drawn by the app (Join screen). */
export function nativePreviewStream(video: boolean): MediaStream {
  return new NativeVideoStream("local", true, video) as unknown as MediaStream;
}

export function nativeStream(s: unknown): NativeVideoStream | null {
  return s instanceof NativeVideoStream ? s : null;
}

/** Native video boxes on the page, by id, kept in step with where the app draws them. */
type SlotEl = { el: HTMLElement; track: string; fit: "cover" | "contain"; mirror: boolean; over: boolean; onSize?: (w: number, h: number) => void };
const slotEls = new Map<string, SlotEl>();
let slotLoop = 0;
let lastSent = "";
let sizeListener = false;

export function registerSlot(id: string, s: SlotEl) {
  slotEls.set(id, s);
  const p = plugin();
  if (p && !sizeListener) {
    sizeListener = true;
    void p.addListener("video", (e) => {
      const s = slotEls.get(String(e.slot));
      if (s?.onSize && typeof e.width === "number" && typeof e.height === "number") s.onSize(e.width, e.height);
    });
  }
  if (!slotLoop) slotLoop = requestAnimationFrame(measureSlots);
}

export function unregisterSlot(id: string) {
  slotEls.delete(id);
  if (!slotEls.size) {
    if (slotLoop) cancelAnimationFrame(slotLoop);
    slotLoop = 0;
    sendSlots([]);
    clearAround(new Set());
  }
}

/** Elements made see-through (.nv-clear) because a video box drawn behind the page sits in them. */
let cleared = new Set<Element>();
function clearAround(now: Set<Element>) {
  for (const el of cleared) if (!now.has(el)) el.classList.remove("nv-clear");
  // Every time: React sets className on re-render, which drops the class.
  for (const el of now) if (!el.classList.contains("nv-clear")) el.classList.add("nv-clear");
  cleared = now;
}

/** The rounded corners the picture is shown with: its own, or those of the frame it fills. */
function cornerRadius(el: HTMLElement, r: DOMRect): number {
  let radius = parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
  let p = el.parentElement;
  for (let i = 0; i < 2 && p && !radius; i++, p = p.parentElement) {
    const pr = p.getBoundingClientRect();
    if (Math.abs(pr.width - r.width) > 3 || Math.abs(pr.height - r.height) > 3) break;
    radius = parseFloat(getComputedStyle(p).borderTopLeftRadius) || 0;
  }
  return radius;
}

function measureSlots() {
  slotLoop = 0;
  if (!slotEls.size) return;
  const list: Slot[] = [];
  const clear = new Set<Element>();
  for (const [id, s] of slotEls) {
    if (!s.el.isConnected) continue;
    const r = s.el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    const cs = getComputedStyle(s.el);
    if (cs.visibility === "hidden" || cs.display === "none" || Number(cs.opacity) === 0) continue;
    const radius = cornerRadius(s.el, r);
    list.push({ slot: id, track: s.track, x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), fit: s.fit, radius, mirror: s.mirror, over: s.over });
    if (!s.over) for (let el = s.el.parentElement; el; el = el.parentElement) clear.add(el);
  }
  clearAround(clear);
  // The app stacks them in this order, the last on top: the big picture underneath, small ones over it.
  list.sort((a, b) => b.w * b.h - a.w * a.h);
  sendSlots(list);
  slotLoop = requestAnimationFrame(measureSlots);
}

/** The colour behind the video: black on the call screen, the page's own background elsewhere. */
let probe: HTMLElement | null = null;
function backdrop(): string | undefined {
  if (typeof document === "undefined") return undefined;
  if (document.querySelector(".call")) return "rgb(0, 0, 0)";
  if (!probe) {
    probe = document.createElement("span");
    probe.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;color:var(--bg)";
    probe.setAttribute("aria-hidden", "true");
  }
  if (!probe.isConnected) document.body.appendChild(probe);
  return getComputedStyle(probe).color;
}

function sendSlots(list: Slot[]) {
  const bg = list.length ? backdrop() : undefined;
  // The boxes are in CSS pixels; the app draws in screen points. They are the same unless iOS shows
  // the page zoomed out (an iPad web view in a narrow window can): the app compares this with its width.
  const vw = list.length && typeof window !== "undefined" ? window.innerWidth : undefined;
  const key = JSON.stringify(list) + bg + vw;
  if (key === lastSent) return;
  lastSent = key;
  void plugin()?.slots({ slots: list, bg, vw }).catch(() => {});
}

/** The camera before the call (Join screen), drawn by the app; stopped when the screen goes. */
export async function startNativePreview(facing: "user" | "environment" = "user"): Promise<"ok" | "blocked" | "failed"> {
  const p = nativeEngine();
  if (!p) return "failed";
  try {
    const { result } = await p.preview({ on: true, facing });
    return result === "off" ? "failed" : result;
  } catch {
    return "failed";
  }
}
export function stopNativePreview() {
  void nativeEngine()?.preview({ on: false }).catch(() => {});
}

/** A call already going natively (answered on the call screen, or the page reloaded), if any. */
export async function activeNativeCall(): Promise<string | null> {
  const p = nativeEngine();
  if (!p) return null;
  try {
    return (await p.info()).active ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// One call, run by the app, shown here.

/** How the call stood when it moved to the page's engine (lib/soundCheck.ts), so it carries on the same. */
export type Fallback = { audioOnly: boolean; camOn: boolean; muted: boolean; inRoom: boolean; why: Verdict["why"] };

/** `resume`: back to a call this page was in before a reload (lib/joinNow.ts), as in lib/call.ts. */
export type NativeCallOptions = { audioOnly?: boolean; name?: string; inRoom?: boolean; captionStyle?: CaptionStyle; voiceFocus?: boolean; gender?: Gender; profile?: SpeakerProfile; photo?: string | null; key?: string; resume?: boolean };

export class NativeCallController {
  state: CallState;
  private listeners = new Set<() => void>();
  private subs: (Promise<Listener> | Listener)[] = [];
  private stopped = false;
  private selfId = "";
  private mediaKey = "";
  private awake = new ScreenAwake();
  private weakPrompt = new WeakPrompt(Date.now());
  private weakSince: number | null = null;
  private peers = new Map<string, PeerState>();
  private local: LocalState | null = null;
  readonly native = true;
  /**
   * The call page's way to carry this call on in the page's own engine (lib/call.ts) when this one
   * has no sound (lib/soundCheck.ts). Without it, nothing is checked.
   */
  onFallback: ((how: Fallback) => void) | null = null;
  private sound = new SoundCheck();
  private soundTimer: ReturnType<typeof setInterval> | null = null;
  /** Moving to the page's engine: the app's engine is stopping, nothing more is shown from it. */
  private moving = false;
  /** Called once the app's engine has stopped (while moving). */
  private gone: (() => void) | null = null;
  /** The captions and the messages, from the server's messages (shared with lib/call.ts). */
  private words: CallWords;
  private waiting: Waiting;

  constructor(
    private room: string,
    private peerId: string,
    private lang: ParticipantLang,
    /** The camera stand-in from the Join screen (the app has the camera itself): same shape as CallController. */
    _media: unknown = null,
    private opts: NativeCallOptions = {},
  ) {
    const audioOnly = !!opts.audioOnly;
    this.words = new CallWords(new LineTimes(room));
    this.waiting = new Waiting(this.words, () => this.state, (w) => this.setWords(w));
    this.state = {
      phase: "joining",
      kind: "pair",
      max: 2,
      peerLeft: null,
      endedBy: null,
      ring: null,
      noMic: false,
      reconnecting: false,
      participants: [],
      activeId: null,
      captions: [],
      transcript: [],
      unreadMedia: 0,
      captionStatus: "ok",
      myCaptionStatus: "ok",
      muted: false,
      camOn: !audioOnly,
      audioOnly,
      inRoom: !!opts.inRoom,
      canSwitchCamera: false,
      meSpeaking: false,
      ownLine: null,
      problems: [],
      selfVideo: null,
      names: {},
      peak: 0,
      startedAt: null,
      endedAt: null,
    };
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getState = () => this.state;
  private set(patch: Partial<CallState>) {
    // The call is over here: lines still waiting for their last words are kept as they stand (as in lib/call.ts).
    // (Never allowed to stop the call from ending: End must always reach the end screen.)
    if (patch.phase && callOver(patch.phase) && !callOver(this.state.phase)) {
      try {
        patch = { ...patch, transcript: this.words.settle({ captions: [], transcript: patch.transcript ?? this.state.transcript }).transcript };
      } catch {}
    }
    // The connection to the server is back: what was missed arrives now, so no line is given up on before it has (lib/captionState.ts Waiting).
    const back = this.state.reconnecting && patch.reconnecting === false;
    this.state = { ...this.state, ...patch };
    if (back) {
      try {
        this.waiting.back();
      } catch {}
    }
    // One listener failing (the phone's call system, say) must not keep the screen from hearing.
    for (const fn of this.listeners) {
      try {
        fn();
      } catch {}
    }
  }
  private setProblem(p: Problem, on: boolean) {
    const has = this.state.problems.includes(p);
    if (on && !has) this.set({ problems: [...this.state.problems, p] });
    if (!on && has) this.set({ problems: this.state.problems.filter((x) => x !== p) });
  }
  private participant(id: string) {
    return this.state.participants.find((p) => p.id === id);
  }
  private patchParticipant(id: string, patch: Partial<Participant>) {
    if (!this.participant(id)) return;
    this.set({ participants: this.state.participants.map((p) => (p.id === id ? { ...p, ...patch } : p)) });
  }

  get info() {
    return { room: this.room, lang: this.lang };
  }

  private get p(): Plugin {
    return plugin()!;
  }

  /** Start the call in the app (or carry on with the one already going for this room). */
  async start() {
    const p = plugin();
    if (!p) return;
    this.awake.on();
    this.listen(p);
    const join = {
      t: "join",
      room: this.room,
      peerId: this.peerId,
      device: deviceId(),
      lang: this.lang,
      name: this.opts.name,
      captionStyle: this.opts.captionStyle,
      gender: this.opts.gender,
      profile: this.opts.profile,
      inRoom: this.state.inRoom,
      presence: callPresence(this.opts.name),
      engine: "native",
      resume: this.opts.resume || undefined,
    };
    try {
      const r = await p.start({
        room: this.room,
        peerId: this.peerId,
        join: JSON.parse(JSON.stringify(join)) as Record<string, unknown>,
        audioOnly: this.state.audioOnly,
        video: !this.state.audioOnly,
        photo: this.opts.photo ?? null,
        key: this.opts.key || undefined,
        voiceFocus: this.opts.voiceFocus !== false,
        relay: new URLSearchParams(location.search).has("relay"),
      });
      this.adopt(r.snapshot);
    } catch {
      this.set({ phase: "failed" });
    }
  }

  /** Show a call the app already has going (from its snapshot). */
  async attach(): Promise<boolean> {
    const p = plugin();
    if (!p) return false;
    this.awake.on();
    this.listen(p);
    try {
      const { snapshot } = await p.attach();
      if (!snapshot || snapshot.room !== this.room) return false;
      this.adopt(snapshot);
      return true;
    } catch {
      return false;
    }
  }

  private listen(p: Plugin) {
    if (this.subs.length) return;
    const on = (event: string, fn: (e: Record<string, unknown>) => void) =>
      this.subs.push(
        p.addListener(event, (e) => {
          if (this.stopped || (e.room && e.room !== this.room)) return;
          if (this.moving) return this.whileMoving(event, e);
          fn(e);
        }),
      );
    on("server", (e) => {
      try {
        this.onServer(JSON.parse(String(e.msg)) as ServerMsg);
      } catch {}
    });
    on("peer", (e) => this.onPeer(e as unknown as PeerState));
    on("local", (e) => this.onLocal(e as unknown as LocalState));
    on("speech", (e) => this.set({ meSpeaking: !!e.on }));
    on("problem", (e) => this.setProblem(e.problem as Problem, !!e.on));
    on("hello", (e) => this.onHello(String(e.id), String(e.msg)));
    on("weak", (e) => this.onWeak(!!e.weak));
    // App builds after 17: whether the phone's call audio is running at all (recording or playing).
    on("engine", (e) => {
      this.sound.engine(Number(e.tap) > 0 || Number(e.render) > 0, this.me(), Date.now());
      this.checkSound();
    });
    on("socket", (e) => {
      if (e.state === "replaced") {
        this.finish();
        this.set({ phase: "replaced", participants: [] });
      }
    });
    on("ended", (e) => {
      if (this.state.phase === "ended") return;
      // Ended in the app (End on the phone's call screen, or they left): the call screen ends too.
      this.finish();
      this.set({ phase: "ended", participants: [], selfVideo: null, endedAt: Date.now(), endedBy: e.reason === "remote" ? (this.state.endedBy ?? this.state.peerLeft ?? "") : this.state.endedBy });
    });
  }

  private adopt(s: Snapshot) {
    this.selfId = s.selfId;
    // Answered on the phone's call screen before this page was up: the app picked this phone's
    // seat in the room; the page uses the same one from now on (lib/prefs.ts peerIdFor).
    if (s.peerId && s.peerId !== this.peerId) {
      this.peerId = s.peerId;
      write(`talk.peer.${this.room}`, s.peerId);
    }
    this.set({ kind: s.kind, max: s.max, startedAt: s.startedAt });
    this.onLocal(s.local);
    // The call so far: who is in it and what was said (captions, messages), then their states.
    // The app may have passed a message or two on already, before this record of the call arrived:
    // the messages are rebuilt from the record, and what only the page has seen goes after it.
    const live = this.state.transcript;
    this.state = { ...this.state, transcript: [] };
    for (const text of s.messages) {
      try {
        this.onServer(JSON.parse(text) as ServerMsg, true);
      } catch {}
    }
    this.set({ transcript: this.words.replayed(this.state.transcript, live) });
    this.waiting.watch();
    for (const ps of s.peers) {
      if (!this.participant(ps.id) && ps.info?.id) this.upsertParticipant(ps.info);
      this.onPeer(ps);
    }
    if (s.joined) this.recomputePhase();
  }

  // ------------------------------------------------------------ what the app reports

  private onLocal(l: LocalState) {
    // Muted or unmuted (here, or with Mute on the phone's call screen): the others see a mic-off sign by my name.
    if (this.state.muted !== l.muted && this.selfId) this.tellMuted(l.muted);
    this.local = l;
    this.set({
      muted: l.muted,
      noMic: l.noMic,
      camOn: l.camOn,
      audioOnly: l.audioOnly,
      inRoom: l.inRoom,
      canSwitchCamera: l.canSwitchCamera,
      reconnecting: l.reconnecting,
      selfVideo: l.camOn ? (this.selfStream(l) as unknown as MediaStream) : null,
    });
    if (!l.noMic) this.setProblem("mic-blocked", false);
  }

  private selfCache: NativeVideoStream | null = null;
  private selfStream(l: LocalState): NativeVideoStream {
    const mirror = l.facing !== "environment";
    if (!this.selfCache || this.selfCache.mirror !== mirror) this.selfCache = new NativeVideoStream("local", mirror);
    return this.selfCache;
  }

  private streams = new Map<string, NativeVideoStream>();
  private onPeer(ps: PeerState) {
    this.peers.set(ps.id, ps);
    this.sound.connected(ps.id, ps.connected, Date.now());
    if (!this.participant(ps.id)) {
      if (!ps.info?.id) return;
      this.upsertParticipant(ps.info);
    }
    let stream: NativeVideoStream | null = null;
    if (ps.hasVideo) {
      stream = this.streams.get(ps.id) ?? new NativeVideoStream(ps.id);
      this.streams.set(ps.id, stream);
    }
    this.patchParticipant(ps.id, {
      connected: ps.connected,
      failed: ps.failed,
      videoOk: ps.videoOk,
      remoteCam: ps.remoteCam,
      partnerAudioOnly: ps.partnerAudioOnly,
      away: ps.away,
      bg: ps.bg,
      noMic: ps.noMic,
      stream: stream as unknown as MediaStream | null,
    });
    this.recomputePhase();
  }

  private onHello(id: string, text: string) {
    try {
      const msg = JSON.parse(text) as { t?: string; photo?: unknown; key?: unknown };
      if (msg.t !== "hello") return;
      const photo = validPhoto(msg.photo) ? msg.photo : null;
      const key = validKey(msg.key) ? msg.key : null;
      const p = this.participant(id);
      if (p && (p.photo !== photo || p.key !== key)) this.patchParticipant(id, { photo, key });
    } catch {}
  }

  // ------------------------------------------------------------ is there sound? (lib/soundCheck.ts)

  private me() {
    return { muted: this.state.muted, noMic: this.state.noMic, reconnecting: this.state.reconnecting };
  }

  /** Both of us "in the room": my phone doesn't play their voice, nor theirs mine. */
  private sameRoom(id: string) {
    return this.state.inRoom && !!this.participant(id)?.inRoom;
  }

  /** What one side of a connection says arrives (the server passes it on: the app keeps these messages to itself). */
  private onLinkStatus(msg: Extract<ServerMsg, { t: "link-status" }>) {
    const now = Date.now();
    if (msg.side === "out") this.sound.heard(msg.peer, msg.audio, this.me(), !!msg.away || !!msg.bg || this.sameRoom(msg.peer), now);
    else this.sound.received(msg.peer, msg.audio, this.sameRoom(msg.peer) || !!this.peers.get(msg.peer)?.away, now);
    this.checkSound();
  }

  private checkSound() {
    if (!this.onFallback || this.moving || this.stopped) return;
    const now = Date.now();
    if (!this.sound.watching(now)) {
      if (this.soundTimer) clearInterval(this.soundTimer);
      this.soundTimer = null;
      return;
    }
    this.soundTimer ??= setInterval(() => this.checkSound(), 1000);
    const v = this.sound.check(now, this.me());
    if (v) void this.moveToPage(v);
  }

  /**
   * No sound in the app's engine: carry this call on in the page's engine, quietly, with the same
   * seat (the others see a short reconnect, never that I left). The server is told (numbers only),
   * and closes the app engine's connection to the call, which stops it without leaving; then the
   * call page starts the page's engine (Room.tsx). This phone uses the page's engine from now on.
   */
  private async moveToPage(v: Verdict) {
    if (this.moving || this.stopped || !this.onFallback) return;
    this.moving = true;
    const how: Fallback = { audioOnly: this.state.audioOnly, camOn: this.state.camOn, muted: this.state.muted, inRoom: this.state.inRoom, why: v.why };
    this.send({ t: "log", event: "native_fallback", detail: { why: v.why, ms: Math.round(v.ms / 100) * 100, people: v.people, kind: this.state.kind } });
    void rememberFallback();
    await this.engineStopped();
    this.finish();
    this.onFallback?.(how);
  }

  /** Resolves once the app's engine has stopped this call (or has had time to), and the phone has its sound back. */
  private engineStopped(): Promise<void> {
    return new Promise((resolve) => {
      const timers: ReturnType<typeof setTimeout>[] = [];
      const done = () => {
        if (!this.gone) return;
        this.gone = null;
        timers.forEach(clearTimeout);
        // A moment for the phone's call system to hand the sound back (as lib/phoneCalls.ts does).
        setTimeout(resolve, 700);
      };
      this.gone = done;
      // Still going (its connection was down when the server was told): builds that can be told to
      // stop are; an older one is replaced when the page's engine joins with the same seat.
      timers.push(
        setTimeout(() => {
          try {
            void Promise.resolve(this.p.handOver?.({ room: this.room })).then(done, () => {});
          } catch {}
        }, 2_500),
      );
      timers.push(setTimeout(done, 4_000));
    });
  }

  /**
   * While moving: whether the app's engine has stopped, and the words it still passes on until it
   * has. They belong to the call: a sentence that finished in that second or two used to be lost
   * (the server had delivered it here, so the page's engine is never sent it again).
   */
  private whileMoving(event: string, e: Record<string, unknown>) {
    let stopped = event === "ended" || (event === "socket" && e.state === "replaced");
    if (event === "server") {
      try {
        const msg = JSON.parse(String(e.msg)) as ServerMsg;
        stopped = msg.t === "error";
        if (msg.t === "caption" || msg.t === "own" || msg.t === "pair" || msg.t === "media") this.onServer(msg);
      } catch {}
    }
    if (stopped) this.gone?.();
  }

  private onWeak(weak: boolean) {
    if (!weak) this.weakSince = null;
    else this.weakSince ??= Date.now();
    const ask = this.weakPrompt.check({ now: Date.now(), weak, weakSince: this.weakSince, audioOnly: this.state.audioOnly });
    this.setProblem("weak-network", ask.show);
  }

  // ------------------------------------------------------------ the server's messages

  private newParticipant(info: PeerInfo): Participant {
    return {
      ...info,
      stream: null,
      connected: false,
      failed: false,
      remoteCam: null,
      videoOk: false,
      partnerAudioOnly: false,
      away: false,
      bg: false,
      noMic: false,
      speaking: false,
      captionStatus: "ok",
      photo: this.participant(info.id)?.photo ?? null,
      key: this.participant(info.id)?.key ?? null,
      linkDown: null,
    };
  }

  private upsertParticipant(info: PeerInfo) {
    const existing = this.participant(info.id);
    if (existing) this.patchParticipant(info.id, { name: info.name, lang: info.lang, inRoom: info.inRoom, muted: !!info.muted });
    else this.set({ participants: [...this.state.participants, this.newParticipant(info)], peerLeft: null, ring: null });
    this.set({ names: { ...this.state.names, [info.id]: info.name }, peak: Math.max(this.state.peak, this.state.participants.length) });
    if (!this.state.activeId) this.set({ activeId: info.id });
  }

  private removeParticipant(id: string, replaying: boolean) {
    const p = this.participant(id);
    this.peers.delete(id);
    this.sound.left(id);
    this.streams.delete(id);
    const participants = this.state.participants.filter((x) => x.id !== id);
    this.set({
      participants,
      captions: this.state.captions.filter((c) => c.from !== id),
      // What they were saying when they left stays in the messages, as it stood.
      transcript: this.words.settle(this.state, id).transcript,
      activeId: this.state.activeId === id ? (participants[0]?.id ?? null) : this.state.activeId,
      peerLeft: participants.length ? null : (p?.name ?? null),
    });
    if (!participants.length) this.set({ problems: this.state.problems.filter((x) => x === "camera-failed") });
    // One to one, after we'd talked: the app ends the call too (and says so with "ended").
    if (!replaying && this.state.kind === "pair" && !participants.length && this.state.startedAt !== null) {
      this.leave();
      this.set({ endedBy: p?.name ?? "" });
      return;
    }
    this.recomputePhase();
  }

  private recomputePhase() {
    if (["ended", "gone", "full", "replaced", "unavailable", "limit"].includes(this.state.phase)) return;
    const ps = this.state.participants;
    const phase = !ps.length ? "waiting" : ps.some((p) => p.connected) ? "connected" : ps.every((p) => p.failed) ? "failed" : "connecting";
    if (phase !== this.state.phase) this.set({ phase, startedAt: phase === "connected" ? (this.state.startedAt ?? Date.now()) : this.state.startedAt });
  }

  private onServer(msg: ServerMsg, replaying = false) {
    switch (msg.t) {
      case "joined": {
        this.selfId = msg.selfId;
        this.mediaKey = msg.mediaKey ?? "";
        this.set({ kind: msg.kind, max: msg.max });
        if (!replaying) {
          // The app's engine joins without saying whether the microphone is off: say it now.
          if (this.state.muted) this.tellMuted(true);
          // Back after a reload, but the call is over: the other person has gone meanwhile.
          if (this.opts.resume) {
            this.opts.resume = false;
            if (!msg.peers.length && msg.kind === "pair") {
              this.leave();
              this.set({ endedBy: "" });
              break;
            }
          }
        }
        const present = new Set(msg.peers.map((p) => p.id));
        for (const p of this.state.participants) if (!present.has(p.id)) this.removeParticipant(p.id, replaying);
        for (const info of msg.peers) this.upsertParticipant(info);
        this.recomputePhase();
        break;
      }
      case "peer-joined":
        this.upsertParticipant(msg.peer);
        this.recomputePhase();
        break;
      case "peer-left":
        this.removeParticipant(msg.peerId, replaying);
        break;
      case "peer-info":
        this.upsertParticipant(msg.peer);
        break;
      case "peer-link":
        if (!replaying) this.patchParticipant(msg.peer, { linkDown: msg.up ? null : msg.closing ? "reloading" : "paused" });
        break;
      case "ring":
        if (!this.state.participants.length) this.set({ ring: msg.state });
        break;
      case "media": {
        const media: MediaRef = { kind: msg.kind, mime: msg.mime, url: `/api/media/${this.room}/${msg.id}` };
        const w = this.words.media(this.state, { id: `m-${msg.id}`, who: "them", from: msg.from, text: "", final: true, media }, Date.now(), replaying);
        if (w) this.set({ ...w, unreadMedia: this.state.unreadMedia + (replaying ? 0 : 1) });
        break;
      }
      case "caption":
        this.setWords(this.words.caption(this.state, msg, Date.now(), replaying), replaying);
        break;
      case "pair":
        this.setWords(this.words.pair(this.state, msg), replaying);
        break;
      case "own":
        if (msg.lang && !replaying) noteSpoken(msg.lang);
        this.setWords(this.words.own(this.state, msg, Date.now(), replaying), replaying);
        if (!replaying) this.set({ ownLine: { text: msg.text, at: Date.now() } });
        break;
      case "captions":
        if (msg.side === "mine") this.set({ myCaptionStatus: msg.state });
        else if (msg.from) this.patchParticipant(msg.from, { captionStatus: msg.state });
        else this.set({ participants: this.state.participants.map((p) => ({ ...p, captionStatus: msg.state })), captionStatus: msg.state });
        this.set({ captionStatus: worst(this.state.participants.map((p) => p.captionStatus).concat(msg.from ? [] : [msg.state as CaptionState])) });
        break;
      case "speaking":
        if (msg.on && msg.peer !== this.selfId) this.set({ activeId: msg.peer });
        if (msg.peer !== this.selfId) this.patchParticipant(msg.peer, { speaking: msg.on });
        if (msg.peer !== this.selfId && !replaying) this.sound.speaking(msg.peer, msg.on, Date.now());
        break;
      case "link-status":
        if (!replaying) this.onLinkStatus(msg);
        break;
      case "error":
        this.finish();
        this.set({ phase: msg.code === "room-full" ? "full" : msg.code === "unavailable" ? "unavailable" : msg.code === "limit" ? "limit" : "gone", participants: [] });
        break;
      case "usage":
        if (msg.state === "out") this.setProblem("free-out", true);
        else {
          this.finish();
          this.set({ phase: "limit", participants: [] });
        }
        break;
    }
  }

  /** A line left waiting for its last words is kept as it stands after a while (lib/captionState.ts Waiting). */
  private setWords(w: Words, replaying = false) {
    if (w.captions !== this.state.captions || w.transcript !== this.state.transcript) this.set({ captions: w.captions, transcript: w.transcript });
    if (!replaying) this.waiting.watch();
  }

  // ------------------------------------------------------------ the call screen's buttons

  /** Tell the app to leave the call. Never throws: what follows (the end screen) must still happen. */
  private tellLeave() {
    if (this.stopped) return;
    try {
      void Promise.resolve(this.p.leave({ room: this.room })).catch(() => {});
    } catch {}
  }

  leave() {
    this.tellLeave();
    this.finish();
    this.set({ phase: "ended", participants: [], selfVideo: null, endedAt: Date.now() });
  }

  cancel() {
    this.tellLeave();
    this.finish();
  }

  /** The page is going away inside the app (back to Home): the call ends. A reload doesn't come here. */
  dispose() {
    this.tellLeave();
    this.finish();
    this.listeners.clear();
  }

  /**
   * Stop listening to the app. Never throws. It used to: the app's bridge gives each listener
   * itself, not a promise of one, so `.then` on it threw here, before the call screen was told the
   * call had ended. End then went straight Home with no end screen (the call screen's last
   * resort), and a call moving to the page's engine never got there.
   */
  private finish() {
    if (this.stopped) return;
    this.stopped = true;
    try {
      this.waiting.stop();
    } catch {}
    if (this.soundTimer) clearInterval(this.soundTimer);
    this.soundTimer = null;
    try {
      this.awake.off();
    } catch {}
    for (const s of this.subs) {
      try {
        void Promise.resolve(s)
          .then((l) => l?.remove?.())
          .catch(() => {});
      } catch {}
    }
    this.subs = [];
  }

  setMuted(muted: boolean) {
    void this.p.mute({ room: this.room, muted }).catch(() => {});
    if (!this.state.noMic) this.set({ muted });
  }

  async enableMic(): Promise<boolean> {
    this.setMuted(false);
    return true;
  }

  retry() {
    void this.p.retry({ room: this.room }).catch(() => {});
  }

  async setCamera(on: boolean) {
    if (on && this.state.audioOnly) this.set({ audioOnly: false });
    await this.p.camera({ room: this.room, on }).catch(() => {});
  }

  async setAudioOnly(on: boolean) {
    const was = this.state.audioOnly;
    this.set({ audioOnly: on });
    this.setProblem("weak-network", false);
    if (on) this.weakPrompt.choseAudioOnly();
    else if (was) this.weakPrompt.dismiss(Date.now(), false);
    await this.p.audioOnly({ room: this.room, on }).catch(() => {});
  }

  setCaptionStyle(style: CaptionStyle) {
    if (this.opts.captionStyle === style) return;
    this.opts.captionStyle = style;
    this.send({ t: "set-caption-style", style });
  }

  /** Join / leave: a firm tap (the call's sound belongs to the phone's call system: no web audio here). */
  chime(kind: "join" | "leave") {
    feel(kind === "join" ? "firm" : "end");
  }

  sendTyped(text: string): boolean {
    const t = text.trim();
    if (!t || this.state.reconnecting) return false;
    this.send({ t: "typed", text: clip(t, TYPED_MAX) });
    return true;
  }

  markMediaSeen() {
    if (this.state.unreadMedia) this.set({ unreadMedia: 0 });
  }

  /** Photos and videos go over HTTP as in the browser (lib/call.ts sendMedia). */
  async sendMedia(file: File): Promise<MediaError | null> {
    if (!this.mediaKey || !this.selfId) return "offline";
    const kind = file.type.startsWith("video/") ? "video" : file.type.startsWith("image/") ? "image" : null;
    if (!kind) return "bad-type";
    let blob: Blob = file;
    if (kind === "image" && file.type !== "image/gif") {
      const small = await shrink(file);
      if (small) blob = small;
      else if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return "bad-type";
    }
    const mime = blob.type || file.type;
    if (kind === "video" && !/^video\/(mp4|quicktime|webm)$/.test(mime)) return "bad-type";
    if (blob.size > (kind === "video" ? 100 : 15) * 1024 * 1024) return "too-big";
    const id = `m-local-${Math.random().toString(36).slice(2, 10)}`;
    const url = URL.createObjectURL(blob);
    this.set({ transcript: [...this.state.transcript, { id, who: "me", from: null, text: "", final: true, at: Date.now(), media: { kind, mime, url, progress: 0 } }] });
    const patch = (m: Partial<MediaRef>) => this.set({ transcript: this.state.transcript.map((l) => (l.id === id && l.media ? { ...l, media: { ...l.media, ...m } } : l)) });
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/media/${this.room}`);
      xhr.setRequestHeader("Content-Type", mime);
      xhr.setRequestHeader("X-Peer", this.selfId);
      xhr.setRequestHeader("X-Key", this.mediaKey);
      xhr.setRequestHeader("fly-prefer-region", "fra");
      let shownAt = 0;
      xhr.upload.onprogress = (e) => {
        if (!e.lengthComputable || Date.now() - shownAt < 150) return;
        shownAt = Date.now();
        patch({ progress: Math.min(0.99, e.loaded / e.total) });
      };
      xhr.onload = () => {
        if (xhr.status === 201) {
          patch({ progress: undefined });
          resolve(null);
        } else {
          patch({ progress: undefined, failed: true });
          resolve(xhr.status === 413 ? "too-big" : xhr.status === 415 ? "bad-type" : "failed");
        }
      };
      xhr.onerror = xhr.onabort = () => {
        patch({ progress: undefined, failed: true });
        resolve("failed");
      };
      xhr.send(blob);
    });
  }

  report(id: string) {
    this.send({ t: "report", id });
  }

  setVoiceFocus(on: boolean) {
    this.opts.voiceFocus = on;
    void this.p.focus({ room: this.room, on }).catch(() => {});
  }

  setInRoom(on: boolean) {
    this.set({ inRoom: on });
    void this.p.inRoom({ room: this.room, on }).catch(() => {});
  }

  async switchCamera() {
    await this.p.flip({ room: this.room }).catch(() => {});
  }

  dismissProblem(p: Problem) {
    if (p === "weak-network") this.weakPrompt.dismiss(Date.now());
    this.setProblem(p, false);
  }

  async fixVideo() {
    await this.p.fixVideo({ room: this.room }).catch(() => {});
  }

  audible(p: Participant) {
    return !(this.state.inRoom && p.inRoom);
  }

  private send(msg: Record<string, unknown>) {
    void this.p.send({ room: this.room, msg: JSON.stringify(msg) }).catch(() => {});
  }

  /** A line in the server's log from the call screen (facts only, never words). */
  note(event: string, detail: Record<string, unknown> = {}) {
    this.send({ t: "log", event, detail });
  }

  /**
   * My microphone is off (or on again), for the mic-off sign the others see by my name. Over HTTP
   * with this phone's seat (server.ts /api/mute): the app passes on only a few kinds of message
   * from the page, and this works with every build of it.
   */
  private tellMuted(muted: boolean) {
    void fetch("/api/mute", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ room: this.room, peerId: this.peerId, muted }), keepalive: true }).catch(() => {});
  }
}

/** A phone photo made small enough to send quickly (as lib/call.ts does). */
async function shrink(file: File): Promise<Blob | null> {
  const MAX = 1600;
  try {
    const src = await createImageBitmap(file, { imageOrientation: "from-image" } as ImageBitmapOptions);
    const scale = Math.min(1, MAX / Math.max(src.width, src.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(src.width * scale);
    canvas.height = Math.round(src.height * scale);
    canvas.getContext("2d")!.drawImage(src, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve) => canvas.toBlob((b) => resolve(b), "image/jpeg", 0.85));
  } catch {
    return null;
  }
}
