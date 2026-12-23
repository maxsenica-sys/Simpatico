"use client";
import { callPresence } from "./waiting";
import { AudioOutbox } from "./outbox";
import { deviceId } from "./usage";
import type { ParticipantLang } from "@/shared/lang";
import { validPhoto } from "./photo";
import { validKey } from "./pair";
import { noteSpoken } from "./prefs";
import type { CaptionStage, CaptionState, CaptionStyle, Gender, SpeakerProfile, ClientMsg, PeerInfo, PeerStatus, RingState, RoomKind, ServerMsg, SignalData } from "@/shared/protocol";
import { TYPED_MAX } from "@/shared/protocol";
import { MicCapture } from "./audio";
import { CallWords, Waiting, clip, type Words } from "./captionState";
import { WeakPrompt } from "./weakPrompt";
import { ScreenAwake } from "./wakeLock";
import { getCameraTrack, getMicTrack, hasMultipleCameras, isMobileDevice } from "./media";

/** "This phone is in a call in room X", refreshed every few seconds (Call.noteRestart). */
const LIVE_KEY = "talk.liveCall";

export type Phase =
  | "joining" // socket connecting / join in flight
  | "waiting" // alone in the room
  | "connecting" // others present, WebRTC negotiating with all of them
  | "connected" // connected to at least one person
  | "failed" // couldn't connect to anyone: show a plain error, never a black screen
  | "ended" // we hung up
  | "gone" // room expired / not found
  | "full"
  | "replaced"
  | "unavailable" // blocked by the person whose call card / room this is
  | "limit"; // the free minutes of the one who started the call are used up

export type Caption = { id: string; from: string; text: string; tail?: string; stage: CaptionStage; updatedAt: number; doneAt: number | null };
/** A photo or video in the messages. `progress` (0–1) while it's still being sent. */
export type MediaRef = { kind: "image" | "video"; url: string; mime: string; progress?: number; failed?: boolean };
/**
 * `other`: the same line in the other language (my words as they read them; their words as they said them), once known.
 * `seen`: when its words last changed. `kept`: finished here, as it stood, because its last words never came (lib/captionState.ts).
 */
export type TranscriptLine = { id: string; who: "me" | "them"; from: string | null; text: string; final: boolean; at: number; media?: MediaRef; other?: string; seen?: number; kept?: boolean };
/** What sending a photo or video can run into (shown to the person in their language). */
export type MediaError = "too-big" | "bad-type" | "offline" | "failed";

/** A problem one side can see about the call, shown as a banner with an action where one helps. */
export type Problem =
  | "they-cant-see-you" // my camera is on but my video isn't arriving at someone's end
  | "they-cant-hear-you" // my audio isn't arriving at someone's end
  | "camera-failed" // couldn't (re)start my camera
  | "camera-blocked" // the phone won't let us use the camera (permission refused)
  | "mic-blocked" // the phone won't let us use the microphone (permission refused)
  | "weak-network" // suggest audio only
  | "free-out"; // I started this call and my free minutes are used up: it may finish

export type Participant = PeerInfo & {
  stream: MediaStream | null;
  connected: boolean;
  failed: boolean;
  /** They say they're sending me camera video (null until they report). */
  remoteCam: boolean | null;
  /** Their video frames are actually arriving and decoding here. */
  videoOk: boolean;
  /** They chose audio only, so I'm not sending them video. */
  partnerAudioOnly: boolean;
  /** They switched to another app (their phone paused their camera and mic). */
  away: boolean;
  /** They switched to another app but can still be heard (and hear): voice only until they're back. */
  bg: boolean;
  /** Their phone hasn't let them use their microphone yet. */
  noMic: boolean;
  /** Their speech is being captioned right now. */
  speaking: boolean;
  captionStatus: CaptionState;
  /** Their profile photo, sent straight from their phone over our connection (data URL). */
  photo: string | null;
  /** Their phone's private key (for our shared "call again" room); never sent to the server. */
  key: string | null;
  /**
   * Their connection to the server is down: "paused" (their captions can't reach anyone, though
   * the call may still be up), or "reloading" (their page went away, most often a reload: they
   * are on their way back). Null while it's up.
   */
  linkDown: "paused" | "reloading" | null;
};

export type CallState = {
  phase: Phase;
  kind: RoomKind;
  max: number;
  /** Name of the last person to leave while we're now alone. */
  peerLeft: string | null;
  /** One-to-one: the call ended because the other person left (their name), not because I hung up. */
  endedBy: string | null;
  /**
   * While I wait alone: how the call is going (shared/protocol.ts RingState): really ringing on
   * their side, nothing rang, their quick answer, or no answer in time.
   */
  ring: RingState | null;
  /** I joined without a microphone (permission refused): tapping Mic asks again. */
  noMic: boolean;
  reconnecting: boolean;
  participants: Participant[];
  /** Who is on the main stage: the last person to speak. */
  activeId: string | null;
  captions: Caption[];
  transcript: TranscriptLine[];
  /** Photos and videos from others not yet seen in the messages. */
  unreadMedia: number;
  /** Worst caption health of anyone's speech reaching me. */
  captionStatus: CaptionState;
  /** Captions of my speech reaching the others. */
  myCaptionStatus: CaptionState;
  muted: boolean;
  /** My camera is on (it may still be paused for someone who chose audio only). */
  camOn: boolean;
  /** I chose audio only: no video sent or received. */
  audioOnly: boolean;
  /** I'm in the same room as the other in-room people (group calls): their audio isn't played here. */
  inRoom: boolean;
  canSwitchCamera: boolean;
  /** My voice is being picked up right now (the mic gate is open). */
  meSpeaking: boolean;
  /** My latest recognised words, so I can see captions of me are working. */
  ownLine: { text: string; at: number } | null;
  problems: Problem[];
  /** What my own self-view shows (a fresh stream whenever the camera track changes). */
  selfVideo: MediaStream | null;
  /** Everyone who has been in the call, by id (kept after they leave, for the transcript). */
  names: Record<string, string>;
  /** Most other people connected at once. */
  peak: number;
  /** When we first connected to someone, and when we hung up. */
  startedAt: number | null;
  endedAt: number | null;
};

/** The call is over on this phone (it ended, or never could be). */
export const callOver = (phase: Phase) => ["ended", "gone", "full", "replaced", "unavailable", "limit"].includes(phase);

const CONNECT_TIMEOUT_MS = 20_000;
/** After a drop, keep trying to bring a call back this long (ICE restart every RETRY_EVERY_MS). */
const RECONNECT_FOR_MS = 2 * 60_000;
/** Video steps when the phone's processor limits encoding: size divisor and frame rate. */
const CPU_STEPS = [
  { scale: 1, fps: 30 },
  { scale: 1.5, fps: 20 },
  { scale: 2, fps: 15 },
];

/**
 * Voice settings in the SDP: in-band forward error correction (recovers lost voice packets
 * instead of crackling) and DTX (near-silent packets during pauses: less radio, less battery).
 */
export function tuneOpus(sdp: string): string {
  const pt = sdp.match(/a=rtpmap:(\d+) opus\/48000/i)?.[1];
  if (!pt) return sdp;
  const want = ["useinbandfec=1", "usedtx=1"];
  const fmtp = new RegExp(`^a=fmtp:${pt} (.*)$`, "m");
  if (fmtp.test(sdp)) {
    return sdp.replace(fmtp, (line, params: string) => {
      const have = params.split(";").map((x) => x.trim().split("=")[0]);
      const add = want.filter((w) => !have.includes(w.split("=")[0]));
      return add.length ? `${line};${add.join(";")}` : line;
    });
  }
  return sdp.replace(new RegExp(`^(a=rtpmap:${pt} opus/48000.*)$`, "mi"), `$1\r\na=fmtp:${pt} ${want.join(";")}`);
}
const RETRY_EVERY_MS = 8_000;
const DISCONNECT_GRACE_MS = 4_000;
const STATUS_EVERY_MS = 2_000;
/** Consecutive bad reports (x 2 s) before we act on "they can't see / hear you". */
const BAD_REPORTS_TO_ACT = 3;
const WEAK_CHECKS_TO_WARN = 4;
/** Group calls above this size send video only from whoever spoke last (mesh bandwidth). */
const ALL_VIDEO_UP_TO = 4;

type MediaCounters = { framesDecoded: number; audioPackets: number; lost: number; received: number; framesSent: number };

/** One WebRTC connection to one other person. */
type Link = {
  id: string;
  pc: RTCPeerConnection | null;
  session: string;
  offerer: boolean;
  pending: RTCIceCandidateInit[];
  connectTimer: ReturnType<typeof setTimeout> | null;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
  videoSender: RTCRtpSender | null;
  audioSender: RTCRtpSender | null;
  remoteTracks: Map<string, MediaStreamTrack>;
  last: MediaCounters | null;
  noVideoReports: number;
  noAudioReports: number;
  localVideoBad: number;
  /** Has been connected at least once: a drop is retried quietly instead of reported as failed. */
  wasConnected: boolean;
  /** When the connection dropped, while it is down. */
  lostAt: number | null;
  /** Phone-to-phone side channel on this connection (profile photo). */
  dc: RTCDataChannel | null;
};

/**
 * Owns one call with any number of people: the signalling socket (which also carries our mic
 * audio and everyone's captions), one RTCPeerConnection per person, the mic tap, camera state
 * and the media health checks. UI subscribes to state snapshots.
 */
export class CallController {
  state: CallState;
  private listeners = new Set<() => void>();
  private ws: WebSocket | null = null;
  /** Mic audio waiting for a slow or dropped connection (lib/outbox.ts), and the socket that has joined. */
  private outbox = new AudioOutbox();
  private joinedWs: WebSocket | null = null;
  private wsRetry = 0;
  private wsTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private iceServers: RTCIceServer[] = [];
  private selfId = "";
  /** Lets us send photos and videos into this call's messages (from the server, on joining). */
  private mediaKey = "";
  private links = new Map<string, Link>();
  /** Whoever spoke last, me included: in big groups only their video is sent. */
  private lastSpeaker: string | null = null;

  private mic: MicCapture | null = null;
  /** The screen stays on while in a call: people read captions without touching the phone. */
  private awake = new ScreenAwake();
  private facing: "user" | "environment" = "user";
  private cameraBusy = false;

  private statusTimer: ReturnType<typeof setInterval> | null = null;
  private weakChecks = 0;
  private goodChecks = 0;
  private degraded = false;
  /** Steps of video reduction because the phone's processor is struggling (heat, charging). */
  private cpuLevel = 0;
  private cpuChecks = 0;
  private cpuOkChecks = 0;
  private lastHeal = 0;
  /** Whether to offer audio only on a weak connection, remembering "Not now" (lib/weakPrompt.ts). */
  private weakPrompt = new WeakPrompt(Date.now());
  /** Since when the connection has been weak without a real break. */
  private weakSince: number | null = null;
  /** When the app last came back to the foreground (iOS drops sockets in the background). */
  private backAt = 0;
  private cameraBlocked = false;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  private micBusy = false;
  /** The captions and the messages, from the server's messages (shared with lib/nativeCall.ts). */
  private words = new CallWords();
  private waiting = new Waiting(this.words, () => this.state, (w) => this.setWords(w));

  constructor(
    private room: string,
    private peerId: string,
    private lang: ParticipantLang,
    /** Our local stream. Its tracks change as the camera turns on/off or is recovered. */
    readonly local: MediaStream,
    /** `resume`: back to a call this page was in before a reload (lib/joinNow.ts): if nobody is there any more, it has ended. */
    private opts: { audioOnly?: boolean; name?: string; inRoom?: boolean; captionStyle?: CaptionStyle; voiceFocus?: boolean; gender?: Gender; profile?: SpeakerProfile; photo?: string | null; key?: string; resume?: boolean } = {},
  ) {
    const hasVideo = local.getVideoTracks().some((t) => t.readyState === "live");
    const audioOnly = !!opts.audioOnly;
    if (audioOnly) this.dropLocalVideo();
    this.state = {
      phase: "joining",
      kind: "pair",
      max: 2,
      peerLeft: null,
      endedBy: null,
      ring: null,
      noMic: !local.getAudioTracks().length,
      reconnecting: false,
      participants: [],
      activeId: null,
      captions: [],
      transcript: [],
      unreadMedia: 0,
      captionStatus: "ok",
      myCaptionStatus: "ok",
      muted: !local.getAudioTracks().length,
      camOn: hasVideo && !audioOnly,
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
    this.state.selfVideo = this.makeSelfStream();
    // Support aid: open the call with ?debug to inspect it from the browser console as window.__call.
    if (typeof location !== "undefined" && new URLSearchParams(location.search).has("debug")) (window as unknown as { __call: unknown }).__call = this;
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getState = () => this.state;
  private set(patch: Partial<CallState>) {
    // The call is over here: lines still waiting for their last words are kept as they stand, so
    // they are in the conversation that is saved now (lib/captionState.ts settle).
    if (patch.phase && callOver(patch.phase) && !callOver(this.state.phase)) patch = { ...patch, transcript: this.words.settle({ captions: [], transcript: patch.transcript ?? this.state.transcript }).transcript };
    // The connection to the server is back: what was missed arrives now, so no line is given up on before it has (lib/captionState.ts Waiting).
    const back = this.state.reconnecting && patch.reconnecting === false;
    this.state = { ...this.state, ...patch };
    if (back) this.waiting.back();
    for (const fn of this.listeners) fn();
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

  // ------------------------------------------------------------ public API

  /** Must be called from the Join tap (user gesture) so iOS allows audio. */
  async start() {
    this.noteRestart();
    this.awake.on();
    window.addEventListener("online", this.onNetwork);
    (navigator as { connection?: EventTarget }).connection?.addEventListener?.("change", this.onNetwork);
    this.startMic(this.local.getAudioTracks()[0]);
    this.watchLocalTracks();
    document.addEventListener("visibilitychange", this.onVisible);
    window.addEventListener("pageshow", this.onReturn);
    window.addEventListener("pagehide", this.onPageHide);
    window.addEventListener("focus", this.onReturn);
    this.connectSocket();
    hasMultipleCameras().then((m) => this.set({ canSwitchCamera: m }));
  }

  leave() {
    this.sendLeave();
    this.shutdown();
    this.releaseDevices();
    this.set({ phase: "ended", participants: [], selfVideo: null, endedAt: Date.now() });
  }

  /** Leave before anyone answered: same as leave() for the server, but no end-of-call screen. */
  cancel() {
    this.sendLeave();
    this.shutdown();
    this.releaseDevices();
  }

  /** Room code and my languages, for the end-of-call feedback. */
  get info() {
    return { room: this.room, lang: this.lang };
  }

  setMuted(muted: boolean): void {
    if (!muted && this.state.noMic) return void this.enableMic();
    for (const t of this.local.getAudioTracks()) t.enabled = !muted;
    if (this.mic) this.mic.enabled = !muted;
    const was = this.state.muted;
    this.set({ muted });
    // The others see a small mic-off sign by my name (a new connection says it as it joins).
    if (was !== muted) this.send({ t: "set-muted", muted });
  }

  /**
   * Joined without a microphone (they tapped Don't Allow): ask the phone again. If it says yes,
   * the mic goes live in the call straight away, captions included, with no reconnecting.
   */
  async enableMic(): Promise<boolean> {
    if (this.micBusy) return false;
    this.micBusy = true;
    try {
      const track = await withTimeout(getMicTrack(), 15_000);
      if (this.stopped) {
        track.stop();
        return false;
      }
      this.local.addTrack(track);
      for (const l of this.links.values()) await l.audioSender?.replaceTrack(track).catch(() => {});
      this.startMic(track);
      this.watchLocalTracks();
      this.set({ noMic: false, muted: false });
      this.send({ t: "set-muted", muted: false });
      this.setProblem("mic-blocked", false);
      this.sendAllStatus();
      this.log("mic_enabled_late");
      return true;
    } catch (err) {
      this.log("mic_still_blocked", { error: String(err) });
      this.setProblem("mic-blocked", true);
      return false;
    } finally {
      this.micBusy = false;
    }
  }

  /** Reconnect to everyone we aren't connected to. */
  retry() {
    for (const p of this.state.participants) {
      if (p.connected) continue;
      this.closeLink(p.id);
      this.patchParticipant(p.id, { failed: false });
      this.send({ t: "need-offer", to: p.id });
      this.armConnectTimeout(this.ensureLink(p.id));
    }
    this.recomputePhase();
  }

  /** Turn my camera on or off. Captions and audio are unaffected. */
  async setCamera(on: boolean) {
    if (on) {
      if (this.state.audioOnly) this.set({ audioOnly: false });
      this.cameraBlocked = false;
      const ok = await this.ensureCamera();
      this.set({ camOn: ok });
      this.setProblem("camera-blocked", !ok && this.cameraBlocked);
      this.setProblem("camera-failed", !ok && !this.cameraBlocked);
    } else {
      this.dropLocalVideo();
      this.set({ camOn: false });
      this.setProblem("camera-failed", false);
      this.setProblem("they-cant-see-you", false);
    }
    await this.applyAllVideo();
    this.sendAllStatus();
  }

  /** Audio only: stop my camera and ask the others to stop sending video. Captions keep working. */
  async setAudioOnly(on: boolean) {
    const was = this.state.audioOnly;
    this.set({ audioOnly: on });
    this.setProblem("weak-network", false);
    if (on) {
      this.weakPrompt.choseAudioOnly();
      await this.setCamera(false);
      this.set({ audioOnly: true });
    } else {
      // Back to video by choice: as good as "Not now" for this call (not remembered for the next).
      if (was) this.weakPrompt.dismiss(Date.now(), false);
      await this.setCamera(true);
    }
    this.sendAllStatus();
  }

  /** Same physical room as the other in-room people: don't play their audio here (they're audible anyway). */
  /** Steady (phrase by phrase, never rewritten) or instant (word by word) captions of others. */
  setCaptionStyle(style: CaptionStyle) {
    if (this.opts.captionStyle === style) return;
    this.opts.captionStyle = style;
    this.send({ t: "set-caption-style", style });
  }

  /** Join / leave chime, plus a buzz on phones that can (Android). */
  chime(kind: "join" | "leave") {
    this.mic?.chime(kind);
    if (kind === "join") navigator.vibrate?.(180);
  }

  /** Type to talk: the others see it as a caption in their language. */
  sendTyped(text: string): boolean {
    const t = text.trim();
    if (!t || this.ws?.readyState !== WebSocket.OPEN) return false;
    this.send({ t: "typed", text: clip(t, TYPED_MAX) });
    return true;
  }

  /** The messages were opened: photos and videos there have been seen. */
  markMediaSeen() {
    if (this.state.unreadMedia) this.set({ unreadMedia: 0 });
  }

  /**
   * Send a photo or video into the call's messages. Photos are made smaller first (1600 px,
   * JPEG) so they arrive in a second or two; videos go as they are, up to 100 MB. It shows in
   * your messages straight away, with progress, and in the others' when it has arrived.
   */
  async sendMedia(file: File): Promise<MediaError | null> {
    if (this.ws?.readyState !== WebSocket.OPEN || !this.mediaKey) return "offline";
    const kind = file.type.startsWith("video/") ? "video" : file.type.startsWith("image/") ? "image" : null;
    if (!kind) return "bad-type";
    let blob: Blob = file;
    if (kind === "image" && file.type !== "image/gif") {
      const small = await shrinkPhoto(file);
      if (small) blob = small;
      else if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return "bad-type";
    }
    const mime = blob.type || file.type;
    if (kind === "video" && !/^video\/(mp4|quicktime|webm)$/.test(mime)) return "bad-type";
    if (blob.size > (kind === "video" ? 100 : 15) * 1024 * 1024) return "too-big";

    const id = `m-local-${Math.random().toString(36).slice(2, 10)}`;
    const url = URL.createObjectURL(blob);
    this.set({ transcript: [...this.state.transcript, { id, who: "me", from: null, text: "", final: true, at: Date.now(), media: { kind, mime, url, progress: 0 } }] });
    const patch = (m: Partial<MediaRef>) =>
      this.set({ transcript: this.state.transcript.map((l) => (l.id === id && l.media ? { ...l, media: { ...l.media, ...m } } : l)) });

    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", `/api/media/${this.room}`);
      xhr.setRequestHeader("Content-Type", mime);
      xhr.setRequestHeader("X-Peer", this.selfId);
      xhr.setRequestHeader("X-Key", this.mediaKey);
      // Calls run on the main server; a file is too big to be passed on from a nearer one, so go straight there.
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

  /** "Not right?" on a caption line: the server saves that line so translations can be improved. */
  report(id: string) {
    this.send({ t: "report", id });
  }

  /** Only caption the voice closest to this phone, not people talking further away. */
  setVoiceFocus(on: boolean) {
    this.opts.voiceFocus = on;
    if (this.mic) this.mic.focus = on;
  }

  setInRoom(on: boolean) {
    this.set({ inRoom: on });
    this.send({ t: "set-in-room", inRoom: on });
    this.updateMicRemote();
  }

  async switchCamera() {
    if (!this.state.camOn || this.cameraBusy) return;
    this.facing = this.facing === "user" ? "environment" : "user";
    // Stop the old one first: some phones can't open two cameras at once.
    this.dropLocalVideo();
    const ok = await this.ensureCamera();
    if (!ok) {
      this.facing = this.facing === "user" ? "environment" : "user";
      await this.ensureCamera();
    }
    await this.applyAllVideo();
  }

  dismissProblem(p: Problem) {
    if (p === "weak-network") {
      this.weakPrompt.dismiss(Date.now());
      this.log("weak_network_dismissed", { dismissals: this.weakPrompt.dismissals });
    }
    this.setProblem(p, false);
  }

  /** Manual "fix video" from the banner: fresh camera track, then fresh connection paths. */
  async fixVideo() {
    this.lastHeal = 0;
    await this.heal("video", true);
  }

  /** Should this person's audio play here? Not if we're both in the same room. */
  audible(p: Participant) {
    return !(this.state.inRoom && p.inRoom);
  }

  /** The page is going away (back swipe, Back button): leave properly and free the camera. */
  dispose() {
    if (!this.stopped) {
      this.sendLeave();
      this.shutdown();
    }
    this.releaseDevices();
    this.listeners.clear();
  }

  // --------------------------------------------------------- local media

  /** This page is in the background (another app, or the screen locked). */
  private hidden = false;
  /** In another app with the microphone still running (the iPhone and Android apps; a browser tab pauses it). */
  private bgAudio = false;
  private bgTimers: ReturnType<typeof setTimeout>[] = [];

  /** Is my microphone really delivering sound right now? */
  private micLive(): boolean {
    const a = this.local.getAudioTracks()[0];
    return !!a && a.readyState === "live" && !a.muted;
  }
  /** While in another app: keep the others told whether they can still hear me. */
  private checkBackgroundMic = (why: string) => {
    if (!this.hidden) return;
    const live = this.micLive();
    if (live !== this.bgAudio) {
      this.bgAudio = live;
      this.sendAllStatus();
    }
    this.log("bg_mic", { why, live, ctx: this.mic?.contextState ?? null });
  };

  private onVisible = () => {
    const mic = this.local.getAudioTracks()[0];
    if (document.visibilityState !== "visible") {
      // Tell the others straight away: the phone pauses our camera, and (in a browser) our mic.
      // Inside the app the mic keeps running, so the call carries on as voice only.
      if (!this.hidden) {
        this.hidden = true;
        // Safari on iPhone pauses the mic a moment after you leave it, so there we assume the worst
        // until a later look says otherwise; our own app, and other browsers, keep it running.
        const iosBrowser = /iP(hone|ad|od)/.test(navigator.userAgent) && !/SimpaticoApp\//.test(navigator.userAgent);
        this.bgAudio = !iosBrowser && this.micLive();
        this.sendAllStatus();
        void this.applyAllVideo();
        this.log("away", { micLive: this.bgAudio });
        if (mic) {
          mic.onmute = () => this.checkBackgroundMic("mute");
          mic.onunmute = () => this.checkBackgroundMic("unmute");
        }
        // The phone decides a moment after we leave; look again then.
        this.bgTimers = [1500, 5000, 15000].map((ms) => setTimeout(() => this.checkBackgroundMic(`after ${ms}`), ms));
      }
      return;
    }
    for (const id of this.bgTimers) clearTimeout(id);
    this.bgTimers = [];
    if (mic) mic.onmute = mic.onunmute = null;
    if (this.hidden) {
      this.hidden = false;
      this.bgAudio = false;
      this.sendAllStatus();
      this.log("back", { micLive: this.micLive() });
      this.backAt = Date.now();
    }
    this.mic?.resume();
    this.checkSocket();
    // iOS pauses or ends the camera and mic while Safari is in the background (e.g. switching to
    // WhatsApp to send the link). Bring them back as soon as we're visible again.
    setTimeout(() => this.recoverLocalTracks(), 800);
  };

  /** Back in the app without a visibility change (iOS system alert, Siri, a phone call). */
  private onReturn = () => {
    if (this.stopped || document.visibilityState !== "visible") return;
    this.checkSocket();
    setTimeout(() => this.recoverLocalTracks(), 300);
  };

  // ------------------------------------------------------------ was the call cut off?
  // While a call is on, the phone notes "still on" every few seconds. A Leave clears it. If a
  // call starts in the same room while the note is still there, the last one ended without a
  // Leave: the page crashed or iOS closed the app. Reported once, with timings only.
  private liveTimer: ReturnType<typeof setInterval> | null = null;
  private restarted: { ms: number; away: boolean } | null = null;

  private noteRestart() {
    try {
      const prev = JSON.parse(localStorage.getItem(LIVE_KEY) ?? "null") as { room?: string; at?: number; away?: boolean } | null;
      if (prev?.room === this.room && typeof prev.at === "number" && Date.now() - prev.at < 15 * 60_000) {
        this.restarted = { ms: Date.now() - prev.at, away: !!prev.away };
      }
    } catch {}
    const mark = () => {
      try {
        localStorage.setItem(LIVE_KEY, JSON.stringify({ room: this.room, at: Date.now(), away: document.hidden }));
      } catch {}
    };
    mark();
    this.liveTimer = setInterval(mark, 4000);
  }

  private shutdown() {
    if (this.liveTimer) clearInterval(this.liveTimer);
    this.liveTimer = null;
    try {
      localStorage.removeItem(LIVE_KEY);
    } catch {}
    this.stopped = true;
    this.awake.off();
    this.waiting.stop();
    if (this.pingTimer) clearInterval(this.pingTimer);
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.pingTimer = this.pongTimer = null;
    window.removeEventListener("pageshow", this.onReturn);
    window.removeEventListener("pagehide", this.onPageHide);
    window.removeEventListener("focus", this.onReturn);
    window.removeEventListener("online", this.onNetwork);
    (navigator as { connection?: EventTarget }).connection?.removeEventListener?.("change", this.onNetwork);
    document.removeEventListener("visibilitychange", this.onVisible);
    if (this.wsTimer) clearTimeout(this.wsTimer);
    for (const id of [...this.links.keys()]) this.closeLink(id);
    this.stopStatusLoop();
    this.mic?.stop();
    this.mic = null;
    this.ws?.close();
    this.ws = null;
  }

  /** Turn the camera light and mic off as soon as the call is over. */
  private releaseDevices() {
    for (const t of this.local.getTracks()) {
      t.onended = null;
      t.stop();
    }
  }

  private makeSelfStream(): MediaStream | null {
    const v = this.liveVideo();
    return v ? new MediaStream([v]) : null;
  }
  private refreshSelf() {
    this.set({ selfVideo: this.makeSelfStream() });
  }

  private startMic(track: MediaStreamTrack | undefined) {
    this.mic?.stop();
    this.mic = null;
    if (!track) return;
    this.mic = new MicCapture(
      track,
      (pcm, db) => this.sendAudio(pcm, db),
      (on) => {
        this.outbox.mark(this.ws, JSON.stringify({ t: "speech", on } satisfies ClientMsg), !!this.ws && this.ws === this.joinedWs);
        this.set({ meSpeaking: on });
      },
    );
    this.mic.enabled = !this.state?.muted;
    this.mic.focus = this.opts.voiceFocus !== false;
    this.mic.start().catch((err) => this.log("mic_tap_failed", { error: String(err) }));
    this.updateMicRemote();
  }

  /** The mic gate ignores voices we're playing out loud; tell it which ones those are. */
  private updateMicRemote() {
    if (!this.mic) return;
    const tracks = this.state.participants
      .filter((p) => this.audible(p))
      .flatMap((p) => p.stream?.getAudioTracks() ?? []);
    this.mic.setRemote(tracks);
  }

  private watchLocalTracks() {
    for (const t of this.local.getTracks()) {
      t.onended = () => {
        this.log("local_track_ended", { kind: t.kind, visible: document.visibilityState });
        if (document.visibilityState === "visible") this.recoverLocalTracks();
      };
    }
  }

  private liveVideo(): MediaStreamTrack | null {
    return this.local.getVideoTracks().find((t) => t.readyState === "live") ?? null;
  }

  private dropLocalVideo() {
    for (const t of this.local.getVideoTracks()) {
      t.onended = null;
      t.stop();
      this.local.removeTrack(t);
    }
    if (this.state) this.refreshSelf();
  }

  /** Make sure there's a live camera track in `local`. Returns false if the camera can't start. */
  private async ensureCamera(): Promise<boolean> {
    const live = this.liveVideo();
    if (live && !live.muted) return true;
    if (this.cameraBusy) return !!live;
    // Phones refuse the camera to a page in the background (NotAllowedError); asking then only
    // fails. Coming back to the app brings it back (onVisible -> recoverLocalTracks).
    if (document.visibilityState !== "visible") return !!live;
    this.cameraBusy = true;
    try {
      this.dropLocalVideo();
      const track = await withTimeout(getCameraTrack(this.facing), 15_000);
      if (this.stopped) {
        track.stop();
        return false;
      }
      this.local.addTrack(track);
      this.watchLocalTracks();
      this.set({ camOn: true });
      this.refreshSelf();
      return true;
    } catch (err) {
      this.log("camera_start_failed", { error: String(err) });
      const name = (err as DOMException)?.name;
      if (name === "NotAllowedError" || name === "SecurityError") this.cameraBlocked = true;
      return false;
    } finally {
      this.cameraBusy = false;
    }
  }

  private async recoverLocalTracks() {
    if (this.stopped || document.visibilityState !== "visible") return;
    const audio = this.local.getAudioTracks()[0];
    // No mic because they refused it: only a tap on Mic asks again, never a surprise prompt.
    if (!this.state.noMic && (!audio || audio.readyState === "ended")) {
      try {
        const track = await withTimeout(getMicTrack(), 15_000);
        if (this.stopped) {
          track.stop();
          return;
        }
        if (audio) this.local.removeTrack(audio);
        this.local.addTrack(track);
        track.enabled = !this.state.muted;
        for (const l of this.links.values()) await l.audioSender?.replaceTrack(track);
        this.startMic(track);
        this.watchLocalTracks();
        this.log("mic_recovered");
      } catch (err) {
        this.log("mic_recover_failed", { error: String(err) });
      }
    }
    if (this.state.camOn) {
      const v = this.local.getVideoTracks()[0];
      if (!v || v.readyState === "ended" || v.muted) {
        const ok = await this.ensureCamera();
        this.setProblem("camera-failed", !ok);
        if (ok) this.log("camera_recovered");
        await this.applyAllVideo();
      }
    }
    this.sendAllStatus();
  }

  /** Small calls: everyone's video. Big groups: only whoever spoke last sends video (mesh bandwidth). */
  private mayShowVideo(): boolean {
    return this.state.kind === "pair" || this.state.participants.length < ALL_VIDEO_UP_TO || this.lastSpeaker === this.selfId;
  }

  /** I mean to be sending video to this person, whether or not it's working. */
  private sendingVideo(id: string): boolean {
    const p = this.participant(id);
    // In another app the phone has paused the camera: say so, so they see "camera off", not a frozen picture.
    return this.state.camOn && !this.hidden && !!p && !p.partnerAudioOnly && this.mayShowVideo();
  }

  /** What actually goes out on each video sender: my camera, unless off, paused, or not my turn. */
  private async applyVideoSender(link: Link) {
    if (!link.videoSender) return;
    const track = this.sendingVideo(link.id) ? this.liveVideo() : null;
    if (link.videoSender.track === track) return;
    try {
      await link.videoSender.replaceTrack(track);
    } catch (err) {
      this.log("replace_track_failed", { error: String(err) });
    }
  }
  private async applyAllVideo() {
    for (const l of this.links.values()) await this.applyVideoSender(l);
  }

  // ------------------------------------------------------------ signalling

  private connectSocket() {
    if (this.stopped) return;
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onopen = () => {
      this.wsRetry = 0;
      this.startHeartbeat();
      ws.send(
        JSON.stringify({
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
          muted: this.state.muted,
          resume: this.opts.resume || undefined,
        } satisfies ClientMsg),
      );
    };
    ws.onmessage = (e) => {
      if (typeof e.data === "string") this.onServer(JSON.parse(e.data) as ServerMsg);
    };
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.stopped) return;
      if (e.code === 4000) {
        this.shutdown();
        this.set({ phase: "replaced", participants: [] });
        return;
      }
      // Signalling dropped; the WebRTC calls may well still be up. Reconnect quietly.
      if (!this.state.reconnecting) this.noteDrop("socket");
      this.set({ reconnecting: true });
      const delay = Math.min(5000, 500 * 2 ** this.wsRetry++);
      this.wsTimer = setTimeout(() => this.connectSocket(), delay);
    };
  }

  private send(msg: ClientMsg) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  /**
   * iOS can leave a WebSocket looking "open" after the app was in the background while it's
   * actually dead, so nothing sent arrives. Every 20 s, and on coming back to the app, ask the
   * server for a pong; no answer within 4 s = drop it and reconnect straight away.
   */
  private startHeartbeat() {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => this.checkSocket(), 20_000);
  }

  private checkSocket() {
    const ws = this.ws;
    if (this.stopped || !ws || ws.readyState !== WebSocket.OPEN || this.pongTimer) return;
    try {
      ws.send(JSON.stringify({ t: "ping" } satisfies ClientMsg));
    } catch {}
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      if (this.ws !== ws || this.stopped) return;
      this.log("socket_dead", {});
      ws.onclose = ws.onmessage = ws.onopen = null;
      try {
        ws.close();
      } catch {}
      this.ws = null;
      if (!this.state.reconnecting) this.noteDrop("socket");
      this.set({ reconnecting: true });
      this.connectSocket();
    }, 4_000);
  }

  /**
   * The page is going away (tab or window closed, or a reload): tell the server, so the others
   * hear the person left in a second or two instead of after the dropped-connection grace. A
   * reload comes back in time to keep the seat (server/rooms.ts, CLOSED_GRACE_MS). Kept in the
   * browser's back/forward cache ("persisted"), the page may come back as it was: nothing sent.
   */
  private onPageHide = (e: PageTransitionEvent) => {
    if (e.persisted || this.stopped) return;
    try {
      const body = JSON.stringify({ room: this.room, peerId: this.peerId, closing: true });
      if (!navigator.sendBeacon?.("/api/leave", new Blob([body], { type: "application/json" })))
        void fetch("/api/leave", { method: "POST", body, headers: { "Content-Type": "application/json" }, keepalive: true }).catch(() => {});
    } catch {}
  };

  /** "leave" over the socket and, in case the socket is dead, as a beacon over HTTP. */
  private sendLeave() {
    this.send({ t: "leave" });
    try {
      const body = JSON.stringify({ room: this.room, peerId: this.peerId });
      if (!navigator.sendBeacon?.("/api/leave", new Blob([body], { type: "application/json" })))
        void fetch("/api/leave", { method: "POST", body, headers: { "Content-Type": "application/json" }, keepalive: true }).catch(() => {});
    } catch {}
  }

  /** Mic audio for captions, only while someone is there to read them. Byte 0 = level (dBFS + 120). */
  private sendAudio(pcm: ArrayBuffer, db: number) {
    if (!this.state.participants.length) return;
    const frame = new Uint8Array(pcm.byteLength + 1);
    frame[0] = Math.max(0, Math.min(255, Math.round(db + 120)));
    frame.set(new Uint8Array(pcm), 1);
    // A slow or dropped connection holds the audio on the phone instead of losing it.
    this.outbox.audio(this.ws, frame, db, !!this.ws && this.ws === this.joinedWs);
  }

  private log(event: string, detail: Record<string, unknown> = {}) {
    this.send({ t: "log", event, detail });
  }

  /** A line in the server's log from the call screen (facts only, never words). */
  note(event: string, detail: Record<string, unknown> = {}) {
    this.log(event, detail);
  }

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
    this.updateMicRemote();
  }

  private removeParticipant(id: string) {
    const p = this.participant(id);
    this.closeLink(id);
    const participants = this.state.participants.filter((x) => x.id !== id);
    this.set({
      participants,
      captions: this.state.captions.filter((c) => c.from !== id),
      // What they were saying when they left stays in the messages, as it stood.
      transcript: this.words.settle(this.state, id).transcript,
      activeId: this.state.activeId === id ? (participants[0]?.id ?? null) : this.state.activeId,
      peerLeft: participants.length ? null : (p?.name ?? null),
    });
    if (!participants.length) {
      this.set({ problems: this.state.problems.filter((x) => x === "camera-failed") });
      this.stopStatusLoop();
    }
    // One-to-one, after we'd talked: the other person left for good (End, a closed tab, or their
    // connection gone past the server's grace), so the call is over here too, whatever is open on
    // top (the chat). The server only says "left" for those: a reload or a short drop keeps the
    // seat. A group carries on with whoever is still there.
    if (this.state.kind === "pair" && !participants.length && this.state.startedAt !== null) {
      this.leave();
      this.set({ endedBy: p?.name ?? "" });
      return;
    }
    this.updateMicRemote();
    this.recomputePhase();
    this.applyAllVideo();
  }

  private recomputePhase() {
    if (["ended", "gone", "full", "replaced"].includes(this.state.phase)) return;
    const ps = this.state.participants;
    const phase: Phase = !ps.length
      ? "waiting"
      : ps.some((p) => p.connected)
        ? "connected"
        : ps.every((p) => p.failed)
          ? "failed"
          : "connecting";
    if (phase !== this.state.phase) this.set({ phase, startedAt: phase === "connected" ? (this.state.startedAt ?? Date.now()) : this.state.startedAt });
  }

  private onServer(msg: ServerMsg) {
    switch (msg.t) {
      case "pong":
        if (this.pongTimer) clearTimeout(this.pongTimer);
        this.pongTimer = null;
        break;
      case "joined": {
        this.joinedWs = this.ws;
        this.outbox.flush(this.ws);
        this.selfId = msg.selfId;
        this.iceServers = msg.iceServers;
        this.mediaKey = msg.mediaKey ?? "";
        if (!msg.fresh && this.state.reconnecting) this.log("socket_back", { tries: this.wsRetry });
        if (this.restarted) {
          this.log("restart_mid_call", { lastSeenMs: this.restarted.ms, wasAway: this.restarted.away });
          this.restarted = null;
        }
        this.set({ reconnecting: false, kind: msg.kind, max: msg.max });
        // Back after a reload, but the call is over: the other person has gone meanwhile.
        if (this.opts.resume) {
          this.opts.resume = false;
          if (!msg.peers.length && msg.kind === "pair") {
            this.leave();
            this.set({ endedBy: "" });
            break;
          }
        }
        const present = new Set(msg.peers.map((p) => p.id));
        for (const p of this.state.participants) if (!present.has(p.id)) this.removeParticipant(p.id);
        for (const info of msg.peers) {
          this.upsertParticipant(info);
          const link = this.links.get(info.id);
          if (link?.pc && ["connected", "connecting", "new"].includes(link.pc.connectionState)) continue; // signalling blip only
          // A brand-new seat waits: the server has told everyone else to offer.
          // A returning seat asks each person to offer again.
          if (!msg.fresh) this.send({ t: "need-offer", to: info.id });
          this.armConnectTimeout(this.ensureLink(info.id));
        }
        this.recomputePhase();
        // Coming back from the background is when iOS cameras need reviving.
        this.recoverLocalTracks();
        break;
      }
      case "peer-joined":
        this.upsertParticipant(msg.peer);
        this.patchParticipant(msg.peer.id, { failed: false });
        if (msg.offer) this.makeOffer(msg.peer.id);
        this.recomputePhase();
        this.applyAllVideo(); // the group may have grown past the all-video size
        break;
      case "peer-left":
        this.removeParticipant(msg.peerId);
        break;
      case "ring":
        if (!this.state.participants.length) this.set({ ring: msg.state });
        break;
      case "peer-info":
        this.upsertParticipant(msg.peer);
        break;
      case "peer-link":
        this.patchParticipant(msg.peer, { linkDown: msg.up ? null : msg.closing ? "reloading" : "paused" });
        break;
      case "signal":
        this.onSignal(msg.from, msg.data);
        break;
      case "media": {
        const media: MediaRef = { kind: msg.kind, mime: msg.mime, url: `/api/media/${this.room}/${msg.id}` };
        const w = this.words.media(this.state, { id: `m-${msg.id}`, who: "them", from: msg.from, text: "", final: true, media }, Date.now());
        if (w) this.set({ ...w, unreadMedia: this.state.unreadMedia + 1 });
        break;
      }
      case "caption":
        this.setWords(this.words.caption(this.state, msg, Date.now()));
        break;
      case "pair":
        // The other language of a line (ids differ only by the reading style's "~s").
        this.setWords(this.words.pair(this.state, msg));
        break;
      case "own":
        if (msg.lang) noteSpoken(msg.lang);
        this.setWords(this.words.own(this.state, msg, Date.now()));
        this.set({ ownLine: { text: msg.text, at: Date.now() } });
        break;
      case "captions":
        if (msg.side === "mine") this.set({ myCaptionStatus: msg.state });
        else if (msg.from) this.patchParticipant(msg.from, { captionStatus: msg.state });
        else this.set({ participants: this.state.participants.map((p) => ({ ...p, captionStatus: msg.state })), captionStatus: msg.state });
        this.set({ captionStatus: worst(this.state.participants.map((p) => p.captionStatus).concat(msg.from ? [] : [msg.state])) });
        break;
      case "speaking":
        if (msg.on) {
          this.lastSpeaker = msg.peer;
          if (msg.peer !== this.selfId) this.set({ activeId: msg.peer });
          this.applyAllVideo();
        }
        if (msg.peer !== this.selfId) this.patchParticipant(msg.peer, { speaking: msg.on });
        break;
      case "error":
        this.shutdown();
        this.releaseDevices();
        this.set({ phase: msg.code === "room-full" ? "full" : msg.code === "unavailable" ? "unavailable" : msg.code === "limit" ? "limit" : "gone", participants: [] });
        break;
      case "usage":
        if (msg.state === "out") this.setProblem("free-out", true);
        else {
          this.shutdown();
          this.releaseDevices();
          this.set({ phase: "limit", participants: [] });
        }
        break;
    }
  }

  // --------------------------------------------------------------- WebRTC

  private ensureLink(id: string): Link {
    let link = this.links.get(id);
    if (!link) {
      link = {
        id,
        pc: null,
        session: "",
        offerer: false,
        pending: [],
        connectTimer: null,
        disconnectTimer: null,
        videoSender: null,
        audioSender: null,
        remoteTracks: new Map(),
        last: null,
        noVideoReports: 0,
        noAudioReports: 0,
        localVideoBad: 0,
        wasConnected: false,
        lostAt: null,
        dc: null,
      };
      this.links.set(id, link);
    }
    return link;
  }

  private newPc(id: string, session: string, offerer: boolean): Link {
    this.closeLink(id);
    const link = this.ensureLink(id);
    link.session = session;
    link.offerer = offerer;
    // `?relay` on the call link forces every connection through the TURN relay (for testing it).
    const relayOnly = new URLSearchParams(location.search).has("relay");
    const pc = new RTCPeerConnection({ iceServers: this.iceServers, iceTransportPolicy: relayOnly ? "relay" : "all" });
    link.pc = pc;
    const audio = this.local.getAudioTracks()[0];
    if (audio) link.audioSender = pc.addTrack(audio, this.local);
    // No mic yet: still negotiate a two-way audio slot so the mic can be added later.
    else if (offerer) link.audioSender = pc.addTransceiver("audio", { direction: "sendrecv", streams: [this.local] }).sender;
    if (offerer) {
      // Always negotiate a two-way video slot, even with the camera off, so the camera can be
      // turned on later (or recovered) with replaceTrack and no renegotiation.
      const vt = pc.addTransceiver("video", { direction: "sendrecv", streams: [this.local] });
      preferHardwareVideo(vt);
      link.videoSender = vt.sender;
    }
    pc.onicecandidate = (e) => {
      if (e.candidate) this.send({ t: "signal", to: id, data: { kind: "candidate", session, candidate: e.candidate.toJSON() } });
    };
    pc.ontrack = (e) => {
      // Build our own stream per person so audio and video always end up together, whatever
      // stream ids the other browser attached.
      link.remoteTracks.set(e.track.kind, e.track);
      this.patchParticipant(id, { stream: new MediaStream([...link.remoteTracks.values()]) });
      this.updateMicRemote();
    };
    pc.onconnectionstatechange = () => this.onPcState(link, pc);
    this.openSideChannel(link, pc);
    pc.oniceconnectionstatechange = () => {
      // Safari reports some transitions only on the ICE state.
      if (pc.iceConnectionState === "failed") this.onPcState(link, pc, "failed");
    };
    this.patchParticipant(id, { connected: false, failed: false, videoOk: false });
    this.armConnectTimeout(link);
    this.recomputePhase();
    return link;
  }

  /**
   * A data channel both sides create with the same fixed id (no extra negotiation), used to
   * hand over each person's profile photo directly, phone to phone, encrypted like the call.
   */
  private openSideChannel(link: Link, pc: RTCPeerConnection) {
    try {
      const dc = pc.createDataChannel("hello", { negotiated: true, id: 0, ordered: true });
      link.dc = dc;
      dc.onopen = () => this.sendHello(dc);
      dc.onmessage = (e) => {
        try {
          const msg = JSON.parse(String(e.data)) as { t?: string; photo?: unknown; key?: unknown };
          if (msg.t !== "hello") return;
          const photo = validPhoto(msg.photo) ? msg.photo : null;
          const key = validKey(msg.key) ? msg.key : null;
          const p = this.participant(link.id);
          if (p && (p.photo !== photo || p.key !== key)) this.patchParticipant(link.id, { photo, key });
        } catch {}
      };
    } catch {
      link.dc = null;
    }
  }

  private sendHello(dc: RTCDataChannel) {
    if (dc.readyState !== "open") return;
    try {
      dc.send(JSON.stringify({ t: "hello", photo: this.opts.photo ?? null, key: this.opts.key || undefined }));
    } catch {}
  }

  private async makeOffer(id: string, iceRestart = false) {
    try {
      const existing = this.links.get(id);
      const link = iceRestart && existing?.pc && existing.offerer ? existing : this.newPc(id, crypto.randomUUID(), true);
      const pc = link.pc!;
      if (!iceRestart) await this.applyVideoSender(link);
      const offer = await pc.createOffer({ iceRestart });
      await pc.setLocalDescription({ type: "offer", sdp: tuneOpus(offer.sdp ?? "") });
      this.send({ t: "signal", to: id, data: { kind: "offer", session: link.session, sdp: pc.localDescription!.sdp } });
    } catch (err) {
      this.log("offer_failed", { error: String(err) });
    }
  }

  private async onSignal(from: string, data: SignalData) {
    try {
      let link = this.links.get(from);
      if (data.kind === "offer") {
        const fresh = !(link?.pc && data.session === link.session);
        if (fresh) link = this.newPc(from, data.session, false);
        const pc = link!.pc!;
        await pc.setRemoteDescription({ type: "offer", sdp: data.sdp });
        if (fresh) {
          // Answerer: open our side of the offered video slot so we can send now or later.
          if (!link!.audioSender) {
            const a = pc.getTransceivers().find((x) => x.receiver.track.kind === "audio");
            if (a) {
              a.direction = "sendrecv";
              link!.audioSender = a.sender;
            }
          }
          const t = pc.getTransceivers().find((x) => x.receiver.track.kind === "video");
          if (t) {
            t.direction = "sendrecv";
            preferHardwareVideo(t);
            link!.videoSender = t.sender;
            await this.applyVideoSender(link!);
          }
        }
        await this.flushCandidates(link!);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription({ type: "answer", sdp: tuneOpus(answer.sdp ?? "") });
        this.send({ t: "signal", to: from, data: { kind: "answer", session: link!.session, sdp: pc.localDescription!.sdp } });
      } else if (data.kind === "answer") {
        if (!link?.pc || data.session !== link.session || link.pc.signalingState !== "have-local-offer") return;
        await link.pc.setRemoteDescription({ type: "answer", sdp: data.sdp });
        await this.flushCandidates(link);
      } else if (data.kind === "candidate") {
        if (!link || data.session !== link.session) return;
        if (link.pc?.remoteDescription) await link.pc.addIceCandidate(data.candidate).catch(() => {});
        else link.pending.push(data.candidate);
      } else if (data.kind === "restart-request") {
        if (link?.offerer) this.makeOffer(from, true);
      } else if (data.kind === "status") {
        this.onPeerStatus(from, data);
      }
    } catch (err) {
      this.log("signal_failed", { kind: data.kind, error: String(err) });
    }
  }

  private async flushCandidates(link: Link) {
    const list = link.pending;
    link.pending = [];
    for (const c of list) await link.pc?.addIceCandidate(c).catch(() => {});
  }

  private onPcState(link: Link, pc: RTCPeerConnection, override?: RTCPeerConnectionState) {
    if (pc !== link.pc) return;
    const s = override ?? pc.connectionState;
    if (s === "connected") {
      this.clearTimers(link);
      if (link.lostAt !== null) this.log("reconnected", { downMs: Date.now() - link.lostAt });
      link.lostAt = null;
      link.wasConnected = true;
      this.patchParticipant(link.id, { connected: true, failed: false });
      this.recomputePhase();
      // Tell them straight away whether to expect video from us, rather than after the first health check.
      this.sendStatus(link);
      this.logPath(link);
      this.prioritiseAudio(pc);
      this.startStatusLoop();
    } else if (s === "disconnected") {
      if (link.wasConnected && link.lostAt === null) this.noteDrop("ice");
      if (link.wasConnected) link.lostAt ??= Date.now();
      // Often transient (network switch). Give it a moment, then restart ICE.
      if (link.disconnectTimer) clearTimeout(link.disconnectTimer);
      link.disconnectTimer = setTimeout(() => {
        if (link.pc === pc && pc.connectionState !== "connected") this.restartIce(link);
      }, DISCONNECT_GRACE_MS);
    } else if (s === "failed") {
      if (link.wasConnected && link.lostAt === null) this.noteDrop("ice");
      if (link.wasConnected) link.lostAt ??= Date.now();
      this.log("ice_failed", { offerer: link.offerer, servers: this.iceServers.length });
      this.restartIce(link);
    }
  }

  private restartIce(link: Link) {
    // An ICE restart on a connection that is still up never fires a state change, so only
    // show "connecting" (and arm the failure timeout) when the connection is actually down.
    if (link.pc?.connectionState !== "connected") {
      this.patchParticipant(link.id, { connected: false });
      this.recomputePhase();
      this.armConnectTimeout(link);
    }
    if (link.offerer) this.makeOffer(link.id, true);
    else this.send({ t: "signal", to: link.id, data: { kind: "restart-request" } });
  }

  private armConnectTimeout(link: Link) {
    if (link.connectTimer) clearTimeout(link.connectTimer);
    link.connectTimer = setTimeout(
      () => {
        const p = this.participant(link.id);
        if (!p || p.connected) return;
        // A call that was working: keep trying quietly ("Reconnecting…") for a couple of minutes.
        if (link.wasConnected && link.lostAt !== null && Date.now() - link.lostAt < RECONNECT_FOR_MS) {
          this.restartIce(link);
          return;
        }
        this.log(link.wasConnected ? "gave_up" : "connect_timeout", { pcState: link.pc?.connectionState, ice: link.pc?.iceConnectionState, relay: this.iceServers.length > 1 });
        this.patchParticipant(link.id, { failed: true });
        this.recomputePhase();
      },
      link.wasConnected ? RETRY_EVERY_MS : CONNECT_TIMEOUT_MS,
    );
  }

  /**
   * The phone changed network (Wi-Fi ↔ mobile data) or came back online: reconnect signalling at
   * once and restart ICE, rather than waiting for the old network path to time out.
   */
  private onNetwork = (e: Event) => {
    if (this.stopped) return;
    if (!this.ws || this.ws.readyState > WebSocket.OPEN) {
      if (this.wsTimer) clearTimeout(this.wsTimer);
      this.wsRetry = 0;
      this.connectSocket();
    }
    for (const link of this.links.values()) {
      if (!link.pc) continue;
      if (e.type === "change" || link.pc.connectionState !== "connected") this.restartIce(link);
    }
  };

  private clearTimers(link: Link) {
    if (link.connectTimer) clearTimeout(link.connectTimer);
    if (link.disconnectTimer) clearTimeout(link.disconnectTimer);
    link.connectTimer = link.disconnectTimer = null;
  }

  private closeLink(id: string) {
    const link = this.links.get(id);
    if (!link) return;
    this.clearTimers(link);
    link.pending = [];
    if (link.pc) {
      link.pc.onicecandidate = link.pc.ontrack = link.pc.onconnectionstatechange = link.pc.oniceconnectionstatechange = null;
      if (link.dc) link.dc.onopen = link.dc.onmessage = null;
      link.dc = null;
      link.pc.close();
    }
    this.links.delete(id);
    this.patchParticipant(id, { stream: null, connected: false, videoOk: false });
  }

  /** Voice matters more than picture: when bandwidth is short, the browser should starve video first. */
  private async prioritiseAudio(pc: RTCPeerConnection) {
    for (const sender of pc.getSenders()) {
      if (sender.track?.kind !== "audio") continue;
      try {
        const p = sender.getParameters();
        if (!p.encodings?.length) continue;
        p.encodings = p.encodings.map((e) => ({ ...e, priority: "high", networkPriority: "high" }) as RTCRtpEncodingParameters);
        await sender.setParameters(p);
      } catch {}
    }
  }

  // ----------------------------------------------------- health checks

  private startStatusLoop() {
    if (this.statusTimer) return;
    this.weakChecks = this.goodChecks = 0;
    this.statusTimer = setInterval(() => this.checkHealth(), STATUS_EVERY_MS);
  }

  private stopStatusLoop() {
    if (this.statusTimer) clearInterval(this.statusTimer);
    this.statusTimer = null;
  }

  private sendStatus(link: Link, recv?: { video: boolean | null; audio: boolean | null }) {
    if (!link.pc) return;
    const p = this.participant(link.id);
    this.send({
      t: "signal",
      to: link.id,
      data: {
        kind: "status",
        cam: this.sendingVideo(link.id),
        wantVideo: !this.state.audioOnly,
        recvVideo: recv?.video ?? (p?.videoOk || null),
        recvAudio: recv?.audio ?? null,
        away: this.hidden && !this.bgAudio,
        bg: (this.hidden && this.bgAudio) || undefined,
        noMic: this.state.noMic || undefined,
      },
    });
  }
  private sendAllStatus() {
    for (const l of this.links.values()) this.sendStatus(l);
  }

  /** Every 2 s, per person: measure what's arriving, tell them, and watch for a weak connection. */
  private async checkHealth() {
    if (this.stopped) return;
    let anyWeak = false;
    let heal = false;
    let cpuLimited = false;
    for (const link of [...this.links.values()]) {
      const pc = link.pc;
      if (!pc || pc.connectionState !== "connected") continue;
      let stats: RTCStatsReport;
      try {
        stats = await pc.getStats();
      } catch {
        continue;
      }
      const c: MediaCounters = { framesDecoded: 0, audioPackets: 0, lost: 0, received: 0, framesSent: 0 };
      let rtt: number | null = null;
      let outBitrate: number | null = null;
      stats.forEach((r) => {
        if (r.type === "inbound-rtp") {
          if (r.kind === "video") c.framesDecoded += r.framesDecoded ?? 0;
          if (r.kind === "audio") c.audioPackets += r.packetsReceived ?? 0;
          c.lost += Math.max(0, r.packetsLost ?? 0);
          c.received += r.packetsReceived ?? 0;
        }
        if (r.type === "outbound-rtp" && r.kind === "video") {
          c.framesSent += r.framesSent ?? r.framesEncoded ?? 0;
          if (r.qualityLimitationReason === "cpu") cpuLimited = true;
        }
        if (r.type === "candidate-pair" && r.nominated && r.state === "succeeded") {
          if (r.currentRoundTripTime != null) rtt = r.currentRoundTripTime * 1000;
          if (r.availableOutgoingBitrate != null) outBitrate = r.availableOutgoingBitrate;
        }
      });
      const prev = link.last;
      link.last = c;
      if (!prev || pc !== link.pc) continue;

      // Local check: my camera is meant to be on for them but the track died or nothing is sent.
      if (this.sendingVideo(link.id)) {
        const v = this.liveVideo();
        const stalled = c.framesSent > 0 && c.framesSent <= prev.framesSent; // 0 = not started yet, not stalled
        link.localVideoBad = !v || v.muted || stalled ? link.localVideoBad + 1 : 0;
        if (link.localVideoBad >= 2) {
          link.localVideoBad = 0;
          heal = true;
        }
      } else link.localVideoBad = 0;

      const recvVideo = c.framesDecoded > prev.framesDecoded;
      const recvAudio = c.audioPackets > prev.audioPackets;
      const p = this.participant(link.id);
      if (p && recvVideo !== p.videoOk) this.patchParticipant(link.id, { videoOk: recvVideo });
      this.sendStatus(link, { video: recvVideo, audio: recvAudio });

      const dRecv = c.received - prev.received;
      const dLost = c.lost - prev.lost;
      const loss = dRecv + dLost > 0 ? dLost / (dRecv + dLost) : 0;
      if (loss > 0.08 || (rtt !== null && rtt > 700) || (this.sendingVideo(link.id) && outBitrate !== null && outBitrate < 200_000)) {
        anyWeak = true;
        if (this.weakChecks + 1 === WEAK_CHECKS_TO_WARN) {
          this.log("weak_network", { loss: Math.round(loss * 100), rtt: rtt ?? undefined, outKbps: outBitrate ? Math.round(outBitrate / 1000) : undefined });
        }
      }
    }
    if (heal) this.heal("video", false);

    if (anyWeak) {
      this.weakChecks++;
      this.goodChecks = 0;
    } else {
      this.goodChecks++;
      if (this.goodChecks >= 5) this.weakChecks = 0;
    }
    if (this.weakChecks === 0) this.weakSince = null;
    else this.weakSince ??= Date.now();
    // First step is automatic and invisible: lower video quality. Then suggest audio only.
    if (this.weakChecks >= 2 && !this.degraded) await this.setVideoQuality(true);
    if (this.goodChecks >= 8 && this.degraded) await this.setVideoQuality(false);

    // The phone can't keep up encoding video (hot, charging, low power mode): lighten the video
    // a step at a time so the call and its audio stay smooth; go back up after a minute of calm.
    if (cpuLimited) {
      this.cpuOkChecks = 0;
      if (++this.cpuChecks >= 2 && this.cpuLevel < CPU_STEPS.length - 1) {
        this.cpuLevel++;
        this.cpuChecks = 0;
        this.log("cpu_limited", { level: this.cpuLevel });
        await this.applyVideoEncoding();
      }
    } else {
      this.cpuChecks = 0;
      if (this.cpuLevel > 0 && ++this.cpuOkChecks >= 30) {
        this.cpuLevel--;
        this.cpuOkChecks = 0;
        await this.applyVideoEncoding();
      }
    }
    // Offer audio only; after a "Not now", only again if the call gets quite bad (lib/weakPrompt.ts).
    const ask = this.weakPrompt.check({ now: Date.now(), weak: this.weakChecks >= WEAK_CHECKS_TO_WARN, weakSince: this.weakSince, audioOnly: this.state.audioOnly });
    if (ask.reask) this.log("weak_network_reask", ask.reask);
    this.setProblem("weak-network", ask.show);
  }

  /**
   * The connection to someone, or to the server, was lost. Several at once are one drop; losing
   * the socket while in another app, or just after coming back, is the phone's doing, not the network's.
   */
  private noteDrop(why: "ice" | "socket" | "heal") {
    const now = Date.now();
    if (this.stopped || this.hidden || now - this.backAt < 8_000) return;
    if (this.weakPrompt.noteDrop(now)) this.log("connection_drop", { why, drops: this.weakPrompt.drops, dismissals: this.weakPrompt.dismissals });
  }

  private async setVideoQuality(low: boolean) {
    this.degraded = low;
    await this.applyVideoEncoding();
  }

  /** Video sending settings from network quality (degraded) and processor load (cpuLevel). */
  private async applyVideoEncoding() {
    const step = CPU_STEPS[this.cpuLevel];
    const scale = Math.max(this.degraded ? 2 : 1, step.scale);
    const maxBitrate = this.degraded ? 250_000 : Math.round((isMobileDevice() ? 900_000 : 1_200_000) / (step.scale * step.scale) + 150_000);
    for (const link of this.links.values()) {
      const sender = link.videoSender;
      if (!sender) continue;
      try {
        const p = sender.getParameters();
        if (!p.encodings?.length) continue;
        p.encodings = p.encodings.map((e) => ({ ...e, maxBitrate, scaleResolutionDownBy: scale, maxFramerate: step.fps }));
        await sender.setParameters(p);
      } catch {}
    }
  }

  /** What one person says they are receiving from me. */
  private onPeerStatus(from: string, s: PeerStatus) {
    const p = this.participant(from);
    const link = this.links.get(from);
    if (!p || !link) return;
    const partnerAudioOnly = !s.wantVideo;
    if (partnerAudioOnly !== p.partnerAudioOnly) {
      this.patchParticipant(from, { partnerAudioOnly });
      this.applyVideoSender(link);
    }
    if (s.cam !== p.remoteCam) this.patchParticipant(from, { remoteCam: s.cam });
    if (!!s.away !== p.away) this.patchParticipant(from, { away: !!s.away });
    if (!!s.bg !== p.bg) this.patchParticipant(from, { bg: !!s.bg });
    if (!!s.noMic !== p.noMic) this.patchParticipant(from, { noMic: !!s.noMic });
    if (s.away) return; // their phone isn't measuring anything while they're in another app

    // "They can't see you": I'm sending them video but frames aren't arriving there.
    link.noVideoReports = this.sendingVideo(from) && s.recvVideo === false ? link.noVideoReports + 1 : 0;
    // "They can't hear you". Not while muted: some browsers stop sending packets for a muted track.
    link.noAudioReports = s.recvAudio === false && !this.state.muted ? link.noAudioReports + 1 : 0;

    const links = [...this.links.values()];
    const cantSee = links.some((l) => l.noVideoReports >= BAD_REPORTS_TO_ACT);
    const cantHear = links.some((l) => l.noAudioReports >= BAD_REPORTS_TO_ACT);
    this.setProblem("they-cant-see-you", cantSee);
    this.setProblem("they-cant-hear-you", cantHear);
    if (link.noVideoReports >= BAD_REPORTS_TO_ACT) this.heal("video", false);
    if (link.noAudioReports >= BAD_REPORTS_TO_ACT) this.heal("audio", false);
  }

  /**
   * Try to get media flowing again without the user doing anything: first a fresh local
   * camera/mic track, and if that doesn't help, fresh network paths (ICE restart) to the
   * people still reporting a problem.
   */
  private async heal(kind: "video" | "audio", force: boolean) {
    const now = Date.now();
    if (!force && now - this.lastHeal < 15_000) return;
    const escalate = !force && this.lastHeal > 0 && now - this.lastHeal < 40_000;
    this.lastHeal = now;
    this.log("heal", { kind, escalate, people: this.links.size });
    // Media stopped twice in quick succession: as bad as a drop.
    if (escalate) this.noteDrop("heal");
    if (kind === "video" && this.state.camOn) {
      // Replace the camera track even if it looks live: iOS can leave a "live" track that sends nothing.
      this.dropLocalVideo();
      const ok = await this.ensureCamera();
      this.setProblem("camera-failed", !ok);
      for (const l of this.links.values()) await l.videoSender?.replaceTrack(null).catch(() => {});
      await this.applyAllVideo();
    }
    await this.recoverLocalTracks();
    if (escalate || force) {
      for (const l of this.links.values()) {
        if (force || l.noVideoReports >= BAD_REPORTS_TO_ACT || l.noAudioReports >= BAD_REPORTS_TO_ACT) this.restartIce(l);
      }
    }
  }

  /** Log whether ICE resolved direct (host/srflx/prflx) or via TURN relay. */
  private async logPath(link: Link) {
    try {
      const stats = await link.pc!.getStats();
      let pair: RTCIceCandidatePairStats | undefined;
      stats.forEach((r) => {
        if (r.type === "transport" && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId);
      });
      if (!pair) stats.forEach((r) => r.type === "candidate-pair" && r.nominated && r.state === "succeeded" && (pair = r));
      if (!pair) return;
      const local = stats.get(pair.localCandidateId);
      const remote = stats.get(pair.remoteCandidateId);
      this.log("ice_connected", {
        path: local?.candidateType === "relay" || remote?.candidateType === "relay" ? "relay" : "direct",
        local: local?.candidateType,
        remote: remote?.candidateType,
        protocol: local?.protocol,
        rttMs: pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : undefined,
        people: this.state.participants.length + 1,
        camOn: this.state.camOn,
        audioOnly: this.state.audioOnly,
        inRoom: this.state.inRoom,
      });
    } catch {}
  }

  // -------------------------------------------------------------- captions

  /** A line left waiting for its last words is kept as it stands after a while (lib/captionState.ts Waiting). */
  private setWords(w: Words) {
    if (w.captions !== this.state.captions || w.transcript !== this.state.transcript) this.set({ captions: w.captions, transcript: w.transcript });
    this.waiting.watch();
  }
}

export function worst(states: CaptionState[]): CaptionState {
  return states.includes("unavailable") ? "unavailable" : states.includes("paused") ? "paused" : "ok";
}

/** A getUserMedia that never answers (it happens) mustn't leave the camera or mic stuck. */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let late = false;
    const t = setTimeout(() => {
      late = true;
      reject(new Error("timeout"));
    }, ms);
    p.then(
      (v) => {
        clearTimeout(t);
        // Answered after we gave up: switch that camera/mic straight off again.
        if (late) (v as { stop?: () => void })?.stop?.();
        else resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/**
 * Video codec order: H.264 first. iPhones and most Android phones encode and decode it on a
 * dedicated video chip; VP8 runs on the main processor, which drains the battery and heats the
 * phone on a long call. The other codecs stay as fallbacks, so a browser without H.264 still
 * connects as before.
 */
export function preferHardwareVideo(t: RTCRtpTransceiver) {
  try {
    const caps = typeof RTCRtpReceiver !== "undefined" ? RTCRtpReceiver.getCapabilities?.("video") : null;
    if (!caps || typeof t.setCodecPreferences !== "function") return;
    const isH264 = (c: RTCRtpCodec) => /\/h264$/i.test(c.mimeType);
    const h264 = caps.codecs.filter(isH264);
    if (!h264.length) return;
    // Packetization mode 1, constrained baseline first: the most widely hardware-accelerated.
    const rank = (c: RTCRtpCodec) => (/packetization-mode=1/.test(c.sdpFmtpLine ?? "") ? 2 : 0) + (/profile-level-id=42e0/i.test(c.sdpFmtpLine ?? "") ? 1 : 0);
    h264.sort((a, b) => rank(b) - rank(a));
    t.setCodecPreferences([...h264, ...caps.codecs.filter((c) => !isH264(c))]);
  } catch {
    // Not supported here: the browser's own order applies.
  }
}

/** A phone photo made small enough to send quickly: longest side 1600 px, JPEG. Null if it can't be read here. */
async function shrinkPhoto(file: File): Promise<Blob | null> {
  const MAX = 1600;
  try {
    let src: CanvasImageSource & { width: number; height: number };
    if (typeof createImageBitmap === "function") {
      src = await createImageBitmap(file, { imageOrientation: "from-image" } as ImageBitmapOptions);
    } else {
      const img = new Image();
      img.src = URL.createObjectURL(file);
      await img.decode();
      src = img;
    }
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

/**
 * What the call screens use: a call run here (CallController) or by the iPhone app
 * (NativeCallController, lib/nativeCall.ts). `native`: the app plays the sound and draws the video.
 */
export type CallLike = Pick<
  CallController,
  | "getState"
  | "subscribe"
  | "info"
  | "leave"
  | "cancel"
  | "dispose"
  | "setMuted"
  | "enableMic"
  | "setCamera"
  | "setAudioOnly"
  | "switchCamera"
  | "retry"
  | "fixVideo"
  | "dismissProblem"
  | "audible"
  | "sendTyped"
  | "sendMedia"
  | "markMediaSeen"
  | "report"
  | "setVoiceFocus"
  | "setInRoom"
  | "setCaptionStyle"
  | "chime"
  | "note"
> & { readonly native?: boolean };
