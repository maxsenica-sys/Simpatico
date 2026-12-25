"use client";
import { useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MicCapture } from "@/lib/audio";
import type { Caption } from "@/lib/call";
import { useT } from "@/lib/i18n";
import { getTableMicTrack } from "@/lib/media";
import { canOpenAppSettings, onAppResume, openAppSettings } from "@/lib/native";
import { askMotion, watchHeld, type Held } from "@/lib/orientation";
import { loadLang, noteSpoken } from "@/lib/prefs";
import { learnedFor, learnedLanguages } from "@/lib/learned";
import { loadProfile } from "@/lib/profile";
import { langNameIn, noteLanguage } from "@/lib/recentLangs";
import { RECOVERY_DAYS, closeTalk, keepsTalks, setKeepTalks, stashTalk, talkText, unfinishedInPerson, type SavedTalk } from "@/lib/saved";
import { saveTranscript } from "@/lib/transcriptFile";
import { ScreenAwake } from "@/lib/wakeLock";
import { en, loadStrings, type StringKey, type Strings } from "@/i18n";
import { baseLang, isRtl, langInfo } from "@/shared/lang";
import type { CaptionState, InPersonClientMsg, InPersonServerMsg } from "@/shared/protocol";
import { CaptionBox } from "./CaptionBox";
import { FreeLine, LimitNotice } from "./FreeMinutes";
import { LangDialog, LangSheet } from "./LangPicker";
import { deviceId, keepLocked } from "@/lib/usage";
import { KeepLocked } from "./KeepLocked";
import { LanguageLine } from "./LanguageLine";
import { BackButton } from "./BackButton";
import { useLang } from "./LangRoot";
import { Logo } from "./Logo";
import { AudioOutbox } from "@/lib/outbox";

// vmin: the width of a half, upright or (phone turned sideways) the height of a half on its side.
const SIZES = ["clamp(20px, 5.4vmin, 28px)", "clamp(25px, 6.6vmin, 34px)", "clamp(30px, 8vmin, 42px)"];
/** What Aa says the text size is now, for a screen reader ("Text size: Large"). */
const SIZE_NAMES: StringKey[] = ["sizeSmall", "sizeMedium", "sizeLarge"];
/** A half shorter than this (an iPhone SE, a small browser window): "You said" keeps to one line, the captions get the rest. */
const SHORT_PX = 720;

type Own = { id: string; text: string; final: boolean; at: number } | null;

/** Same rules as a call (lib/call.ts): settled lines never change; kept 30 s. */
function applyCaption(list: Caption[], m: Extract<InPersonServerMsg, { t: "cap" }>): Caption[] {
  const now = Date.now();
  const out = list.filter((c) => c.doneAt === null || now - c.doneAt < 30_000);
  const i = out.findIndex((c) => c.id === m.id);
  const done = m.stage === "final" || m.stage === "refined";
  if (i >= 0) {
    if (out[i].doneAt !== null) return out;
    out[i] = { ...out[i], text: m.text, tail: m.tail, stage: m.stage, updatedAt: now, doneAt: done ? now : null };
  } else if (m.text || m.tail) out.push({ id: m.id, from: "x", text: m.text, tail: m.tail, stage: m.stage, updatedAt: now, doneAt: done ? now : null });
  return out.filter((c) => c.text || c.tail);
}

/**
 * In person: one phone between two people who don't share a language. The bottom half is
 * yours, the top half is upside down for them (in their language). Nobody taps anything: one
 * microphone hears both, each sentence is recognised by its language and translated for the
 * other person while it's still being said. See server/inperson.ts.
 */
export function InPerson() {
  const t = useT();
  const router = useRouter();
  const [mine, setMine] = useState("en");
  const [theirs, setTheirs] = useState<string | null>(null);
  const [detect, setDetect] = useState(true);
  const [phase, setPhase] = useState<"setup" | "starting" | "live">("setup");
  const [error, setError] = useState<"mic" | "unavailable" | "limit" | null>(null);

  // Their language, picked from the app's one language list (components/LangPicker.tsx), in the
  // language of the screen (the one the person choosing reads).
  const { lang: uiLang } = useLang();
  const ui = baseLang(uiLang.ui) ?? "en";
  const [choosing, setChoosing] = useState(false);
  useEffect(() => {
    setMine(loadLang().speaks);
  }, []);
  // The microphone was refused: in the iPhone app it is allowed in the phone's Settings (which
  // a button opens); in a browser, in the browser's settings for this site.
  const [inApp, setInApp] = useState(false);
  useEffect(() => setInApp(canOpenAppSettings()), []);

  // An In person conversation that stopped without End (the app was closed, iOS dropped the page,
  // the back gesture) in the last few hours: offer to carry it on. From the home screen's banner
  // (?continue=id) it carries on straight away.
  const [unfinished, setUnfinished] = useState<SavedTalk | null>(null);

  /** Start listening; `prev`: carry on a conversation that stopped without End, in the same saved conversation. */
  const begin = async (prev?: SavedTalk) => {
    // Inside the tap: the motion sensor (so the layout can follow the phone with rotation locked).
    askMotion();
    forgetLayout();
    setError(null);
    setPhase("starting");
    // Whatever "change" below last set, not what it was when this screen opened; a continued
    // conversation keeps its own languages.
    const myNow = prev && baseLang(prev.langs[0]) ? prev.langs[0] : loadLang().speaks;
    const theirNow = prev ? (prev.langs[1] && baseLang(prev.langs[1]) ? prev.langs[1] : null) : detect ? null : theirs;
    setMine(myNow);
    // A new conversation instead: the unfinished one (already kept) is no longer offered.
    if (!prev && unfinished && !unfinished.draft) void closeTalk(unfinished.id);
    noteLanguage(theirNow);
    const s = new Session(myNow, theirNow, () => setPhase("live"), prev);
    session.current = s;
    const r = await s.start();
    if (r) {
      session.current = null;
      setError(r);
      setPhase("setup");
      if (prev) setUnfinished(prev);
    }
  };

  /**
   * "Talk again" on the end card: straight back into listening, from that tap. The same language
   * carries the conversation on (its lines stay, it stays one saved conversation); another
   * language starts a new one. The end card stays up until the new one is listening.
   */
  const [, setRound] = useState(0);
  const again = async (old: Session, their: string | null) => {
    askMotion();
    setError(null);
    const same = baseLang(their) === baseLang(old.theirs);
    const s = new Session(old.mine, their, () => {}, same ? old.talk() : undefined);
    // A new start, even when it carries the lines on: it needs free minutes like any other.
    s.startsAfresh();
    const r = await s.start();
    if (r) {
      session.current = null;
      setError(r);
      setPhase("setup");
      return;
    }
    session.current = s;
    setRound((n) => n + 1);
  };

  useEffect(() => {
    let live = true;
    const want = new URLSearchParams(location.search).get("continue");
    if (want) window.history.replaceState(window.history.state, "", location.pathname);
    void unfinishedInPerson().then((u) => {
      if (!live || !u) return;
      if (u.id === want) void begin(u);
      else setUnfinished(u);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (phase !== "live" || !session.current)
    return (
      <main className="screen ip-setup">
        <header className="join-head">
          <BackButton href="/" label={t("backHome")} className="join-back" />
          <Logo small />
        </header>
        <h1>{t("ipHeading")}</h1>
        <p className="muted">{t("ipIntro")}</p>
        {unfinished && phase === "setup" && (
          <ContinueTalk
            talk={unfinished}
            onContinue={() => {
              setUnfinished(null);
              void begin(unfinished);
            }}
            onDismiss={() => {
              void closeTalk(unfinished.id);
              setUnfinished(null);
            }}
          />
        )}
        <button className={`ip-choice ${detect ? "on" : ""}`} onClick={() => setDetect(true)} aria-pressed={detect}>
          <b>{t("ipDetect")}</b>
          <small>{t("ipDetectSub")}</small>
        </button>
        <button className={`ip-choice ip-pick ${!detect ? "on" : ""}`} onClick={() => setChoosing(true)} aria-pressed={!detect} aria-haspopup="dialog">
          <b>{t("ipPick")}</b>
          <span className={`ip-pick-value ${!detect && theirs ? "set" : ""}`}>
            <span>{!detect && theirs ? langNameIn(theirs, ui, langInfo(theirs).name) : t("langChoose")}</span>
            <span aria-hidden="true">▾</span>
          </span>
        </button>
        {choosing && (
          <LangDialog
            title={t("ipTheirLang")}
            label={t("ipTheirLang")}
            value={detect ? null : theirs}
            exclude={mine}
            ui={ui}
            onPick={(code) => {
              if (code) {
                setTheirs(code);
                setDetect(false);
              }
              setChoosing(false);
            }}
            onClose={() => setChoosing(false)}
          />
        )}
        {error && (
          <div className="field-error ip-error" role="alert">
            <p>{error === "limit" ? t("limitTitle") : error === "mic" ? t(inApp ? "ipMicBlockedApp" : "ipMicBlocked") : t("ipUnavailable")}</p>
            {error === "mic" && inApp && (
              <button className="btn small" onClick={openAppSettings}>
                {t("openSettings")}
              </button>
            )}
          </div>
        )}
        <button
          className="btn primary big"
          disabled={phase === "starting" || (!detect && !theirs)}
          onClick={() => void begin()}
        >
          {phase === "starting" ? t("starting") : t("ipStart")}
        </button>
        <KeepLine />
        <FreeLine />
        <LanguageLine />
      </main>
    );

  return <Live key={session.current.startedKey} session={session.current} onEnd={() => router.push("/")} onAgain={again} />;
}

/**
 * Coming back to the app (another app, the lock screen, a notification): iOS may have paused the
 * audio, ended the microphone or left a dead connection looking open. A watchdog looks every
 * TICK_MS while the screen is showing and brings back whatever stopped, keeping everything said.
 */
const TICK_MS = 2000;
/** Quiet this long: only speech is sent until someone talks again (see Session.makeMic). */
const QUIET_SEND_MS = 45_000;
/** Nothing from the server for this long: ask whether the connection is still alive. */
const PING_AFTER_MS = 15_000;
/** No answer to that within this long: it is dead, connect again. */
const PONG_WAIT_MS = 4000;
/** Still connecting after this long: try again. */
const CONNECT_WAIT_MS = 10_000;
/** No sound at all from the microphone (not even silence) for this long: it has stopped. */
const MIC_QUIET_MS = 3000;
/** Not back on its own after this long: show the Continue button (it keeps trying meanwhile). */
const STUCK_AFTER_MS = 20_000;
/** Microphone restarts tried on its own before it only waits for the Continue button. */
const MIC_TRIES = 4;

/** A microphone track, or a failure after `ms` (one that arrives later is let go at once). */
function micTrack(ms: number): Promise<MediaStreamTrack> {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      done = true;
      reject(new Error("microphone timeout"));
    }, ms);
    getTableMicTrack().then(
      (t) => {
        if (done) return t.stop();
        done = true;
        clearTimeout(timer);
        resolve(t);
      },
      (e) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** The running conversation: the connection, the microphone and what's on each half. */
class Session {
  ws: WebSocket | null = null;
  /** Mic audio waiting for a slow or dropped connection (lib/outbox.ts), and the socket that is ready. */
  private outbox = new AudioOutbox();
  private readyWs: WebSocket | null = null;
  mic: MicCapture | null = null;
  track: MediaStreamTrack | null = null;
  awake = new ScreenAwake();
  ended = false;
  retries = 0;
  listeners = new Set<() => void>();
  forMe: Caption[] = [];
  forThem: Caption[] = [];
  ownMe: Own = null;
  ownThem: Own = null;
  status: CaptionState = "ok";
  /** Free minutes: "out" — used up, this conversation may finish; "stop" — it has ended. */
  usage: "out" | "stop" | null = null;
  /** Something said wasn't caught or translated (the server says so): a short note on screen. */
  notice: { why: "heard" | "untranslated"; at: number } | null = null;
  /** Everything said, in order, in both languages: so it can be saved when the conversation ends. */
  log = new Map<string, { by: "me" | "them"; said: string; read: string; at: number }>();
  startedAt = Date.now();
  endedAt = 0;
  /** The saved conversation this is: a continued one keeps its id, so it stays one conversation. */
  readonly id: string;
  /** Carrying on a conversation that stopped (the server is told, for its logs). */
  private resumed = false;
  /** Started by a tap (Talk again), not picked up after an interruption: the server checks free minutes. */
  startsAfresh() {
    this.resumed = false;
  }
  /** Different for every session object (a carried-on conversation keeps its id): the screen starts fresh with each. */
  readonly startedKey = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  /** Counts changes to the log, so saving only happens when there is something new. */
  rev = 0;
  /**
   * `said`: the line's words as they are now; `read`: its translation as it is now. Empty takes it
   * back: the server clears a line whose words turned out to be the other person's (Soniox first
   * tagged them with the wrong language), and ends a faint preview that came to nothing with an
   * empty caption. Only non-empty text used to be noted, so such words stayed under "You said"
   * and in the saved conversation as a line of the wrong person, next to the real one, and a
   * preview never settled was kept as the line's translation.
   */
  private note(id: string, by: "me" | "them", part: { said?: string; read?: string }) {
    const key = id.replace(/~s$/, "");
    const had = this.log.get(key);
    // A line starts with its words (the server sends them before any translation of them).
    if (!had && !part.said?.trim()) return;
    const e = had ?? { by, said: "", read: "", at: Date.now() };
    if (part.said !== undefined) e.said = part.said;
    if (part.read !== undefined) e.read = part.read;
    // No words (any more): no translation of them either.
    if (!e.said.trim()) e.read = "";
    this.log.set(key, e);
    this.rev++;
  }
  /** The conversation so far, ready to keep. */
  talk(): SavedTalk {
    return {
      id: this.id,
      kind: "inperson",
      startedAt: this.startedAt,
      endedAt: this.endedAt || Date.now(),
      with: [],
      langs: [this.mine, this.theirs ?? ""].filter(Boolean),
      lines: [...this.log.values()].filter((l) => l.said.trim() || l.read.trim()).map((l) => ({ who: l.by, said: l.said.trim() || undefined, read: l.read.trim() || undefined, at: l.at })),
    };
  }

  constructor(
    public mine: string,
    public theirs: string | null,
    private onLive: () => void,
    /** A conversation that stopped without End (the app was closed or lost): carry it on. */
    prev?: SavedTalk,
  ) {
    if (!prev) {
      this.id = `ip-${this.startedAt}`;
      return;
    }
    this.id = prev.id;
    this.startedAt = prev.startedAt;
    this.resumed = true;
    prev.lines.forEach((l, i) => this.log.set(`prev-${i}`, { by: l.who, said: l.said ?? "", read: l.read ?? "", at: l.at }));
    // What was on screen: each half has the other person's words in its language, and its own last words.
    const now = Date.now();
    const caps = (who: "me" | "them") =>
      prev.lines.flatMap((l, i): Caption[] => (l.who === who && l.read?.trim() ? [{ id: `prev-${i}`, from: "x", text: l.read.trim(), stage: "refined", updatedAt: l.at, doneAt: now }] : [])).slice(-60);
    this.forMe = caps("them");
    this.forThem = caps("me");
    const own = (who: "me" | "them"): Own => {
      const l = [...prev.lines].reverse().find((x) => x.who === who && x.said?.trim());
      return l ? { id: `prev-own-${who}`, text: l.said!.trim(), final: true, at: l.at } : null;
    };
    this.ownMe = own("me");
    this.ownThem = own("them");
  }

  private changed() {
    for (const f of this.listeners) f();
  }

  private makeMic(track: MediaStreamTrack): MicCapture {
    const mic = new MicCapture(
      track,
      (pcm, db) => this.sendAudio(pcm, db),
      (on) => {
        if (on) {
          this.lastSpeechAt = Date.now();
          mic.sendAll = true;
        } else this.outbox.mark(this.ws, JSON.stringify({ t: "speech", on: false }), this.canSend());
      },
    );
    // Both people count: the one across the table is further from the mic (voice focus, on in
    // calls, would take them for someone in the background).
    mic.focus = false;
    // A quiet voice across the table opens the gate too.
    mic.soft = true;
    // Everything the microphone hears goes to the speech recognition while people are talking
    // (see MicCapture.sendAll): no short or quick word is left out by the voice gate.
    mic.sendAll = true;
    this.lastSpeechAt = Date.now();
    return mic;
  }
  /** Last time the voice gate opened: after a long quiet, only speech is sent again (see tick). */
  private lastSpeechAt = 0;

  /** The first connection, while Start waits for it. */
  private first: ((r: "unavailable" | "limit" | null) => void) | null = null;
  private settleFirst(r: "unavailable" | "limit" | null) {
    const f = this.first;
    this.first = null;
    f?.(r);
  }

  /** Inside the Start tap (iOS only lets audio start from a tap). Null when it's running. */
  async start(): Promise<"mic" | "unavailable" | "limit" | null> {
    try {
      this.track = await getTableMicTrack();
    } catch {
      return "mic";
    }
    this.mic = this.makeMic(this.track);
    try {
      await this.mic.start();
    } catch {
      this.end();
      return "mic";
    }
    this.awake.on();
    const r = await new Promise<"unavailable" | "limit" | null>((resolve) => {
      this.first = resolve;
      this.connect();
    });
    // Not started: let go of the microphone (it used to stay on behind the setup screen).
    if (r) this.end();
    else this.watch();
    return r;
  }

  /** Last message of any kind from the server. */
  private heardAt = 0;
  /** This server answers pings (an older one doesn't: then a quiet connection is not taken for dead). */
  private pongs = false;
  private pongTimer: ReturnType<typeof setTimeout> | null = null;
  /** Back from being away and not yet sure the connection is alive: audio waits on the phone meanwhile. */
  private doubtful = false;
  private wsTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the connection went (0: it is up). */
  private downSince = 0;

  private canSend() {
    return !!this.ws && this.ws === this.readyWs && !this.doubtful;
  }

  private connect() {
    if (this.wsTimer) clearTimeout(this.wsTimer);
    this.wsTimer = null;
    if (this.ended) return;
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws/inperson`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    const slow = setTimeout(() => this.ws === ws && this.readyWs !== ws && this.lost(ws, "connect-timeout"), CONNECT_WAIT_MS);
    ws.onopen = () => {
      const p = loadProfile();
      const { auto, known } = loadLang();
      // Words this phone learned in each language (lib/learned.ts). Theirs not known yet: the
      // languages I was heard speaking before, then the ones it learned most in, stand in.
      const learned = learnedFor([this.mine, ...(this.theirs ? [this.theirs] : []), ...(known ?? []), ...learnedLanguages()]);
      this.send({ t: "start", device: deviceId(), mine: this.mine, theirs: this.theirs, names: p.name ? [p.name] : [], words: p.words ?? [], learned, auto, known, resumed: this.resumed || undefined });
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      let m: InPersonServerMsg;
      try {
        m = JSON.parse(String(e.data));
      } catch {
        return;
      }
      // Anything from the server shows the connection is alive.
      this.heardAt = Date.now();
      if (this.pongTimer) clearTimeout(this.pongTimer);
      this.pongTimer = null;
      if (this.doubtful) {
        this.doubtful = false;
        this.outbox.flush(ws, this.canSend());
      }
      if (m.t === "pong") {
        this.pongs = true;
        return this.healthChanged();
      }
      if (m.t === "ready") {
        clearTimeout(slow);
        this.readyWs = ws;
        this.outbox.flush(ws);
        this.retries = 0;
        this.downSince = 0;
        // Later connections of this conversation carry it on.
        this.resumed = true;
        this.settleFirst(null);
        this.onLive();
        // Learn straight away whether this server answers pings.
        if (!this.pongs) this.ping();
      } else if (m.t === "error") {
        this.settleFirst(m.code === "limit" ? "limit" : "unavailable");
      } else if (m.t === "usage") {
        this.usage = m.state;
      } else if (m.t === "lang") {
        this.theirs = m.theirs;
        noteLanguage(m.theirs);
      }
      else if (m.t === "status") this.status = m.state;
      else if (m.t === "cap") {
        // Words are being recognised: someone is talking, however quietly. Keep sending everything.
        this.lastSpeechAt = Date.now();
        if (this.mic) this.mic.sendAll = true;
        if (m.for === "me") this.forMe = applyCaption(this.forMe, m);
        else this.forThem = applyCaption(this.forThem, m);
        // A caption on my half is their words translated, and the other way round. (An empty one
        // only when it settles the line: nothing was to be shown for it after all.)
        const shown = `${m.text}${m.tail ? ` ${m.tail}` : ""}`.trim();
        if (shown || m.stage === "final" || m.stage === "refined") this.note(m.id, m.for === "me" ? "them" : "me", { read: shown });
      } else if (m.t === "missed") {
        this.notice = { why: m.why, at: Date.now() };
      } else if (m.t === "own") {
        const line = { id: m.id, text: m.text, final: m.final, at: Date.now() };
        if (m.lang) noteSpoken(m.lang);
        if (m.by === "me") this.ownMe = line;
        else this.ownThem = line;
        this.note(m.id, m.by, { said: m.text });
      }
      this.healthChanged();
      this.changed();
    };
    ws.onclose = () => {
      clearTimeout(slow);
      this.lost(ws, "closed");
    };
  }

  /**
   * The connection is gone (tunnel, lift, bad signal, or iOS closed it while the app was away):
   * come back on our own. Mic audio waits on the phone meanwhile, and goes out once it is back.
   */
  private lost(ws: WebSocket, why: string) {
    ws.onopen = ws.onmessage = ws.onclose = null;
    // What was still waiting in its send buffer never left the phone.
    const unsent = ws.bufferedAmount;
    try {
      ws.close();
    } catch {}
    if (this.ws !== ws || this.ended) return;
    if (this.first) return this.settleFirst("unavailable");
    this.outbox.unsent(unsent);
    this.ws = null;
    this.readyWs = null;
    this.doubtful = false;
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.pongTimer = null;
    this.downSince ||= Date.now();
    this.status = "paused";
    this.settleOpenLines();
    this.changed();
    if (why !== "closed") this.retries = 0;
    this.wsTimer = setTimeout(() => this.connect(), Math.min(5000, 500 * 2 ** this.retries++));
  }

  /**
   * Lines the lost connection was still building will never be finished by it (the next
   * connection is a new server session, with new ids): settle them as they stand. Otherwise each
   * stayed "being said" for good: the "talking" sign never went off, and the caption box kept it
   * as the line still arriving (it never went quiet, and held every later line in its stretch).
   */
  private settleOpenLines() {
    const now = Date.now();
    const settle = (list: Caption[]) =>
      list.map((c) => (c.doneAt !== null ? c : { ...c, text: `${c.text}${c.tail ? ` ${c.tail}` : ""}`.trim(), tail: undefined, stage: "final" as const, doneAt: now })).filter((c) => c.text);
    this.forMe = settle(this.forMe);
    this.forThem = settle(this.forThem);
    if (this.ownMe && !this.ownMe.final) this.ownMe = { ...this.ownMe, final: true };
    if (this.ownThem && !this.ownThem.final) this.ownThem = { ...this.ownThem, final: true };
  }

  /** Is the connection alive? Reconnects now if it is plainly gone; asks the server if it looks fine. */
  private checkSocket(away = false) {
    if (this.ended || this.first) return;
    const ws = this.ws;
    if (!ws) {
      // Waiting to try again (maybe slowed down while the app was away): try now.
      this.retries = 0;
      return this.connect();
    }
    if (ws.readyState === WebSocket.CONNECTING) return;
    if (ws.readyState !== WebSocket.OPEN) return this.lost(ws, "not-open");
    if (away && this.pongs && ws === this.readyWs) this.doubtful = true;
    // Back from away with a ping still unanswered from before: its timer ran (or was frozen)
    // while away and would now call the connection dead before the answer waiting on it is even
    // read, or it kept this check from asking at all. Ask afresh, and wait from now.
    if (away && this.pongTimer) {
      clearTimeout(this.pongTimer);
      this.pongTimer = null;
    }
    this.ping();
  }

  private ping() {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.pongTimer) return;
    const buffered = ws.bufferedAmount;
    try {
      ws.send(JSON.stringify({ t: "ping" }));
    } catch {}
    this.pongTimer = setTimeout(() => {
      this.pongTimer = null;
      if (this.ws !== ws || this.ended) return;
      // Only a server that has answered before counts as gone; and a socket still sending is alive
      // (a slow uplink, with audio ahead of the ping).
      if (!this.pongs || (buffered > 0 && ws.bufferedAmount < buffered)) {
        this.doubtful = false;
        return this.outbox.flush(ws, this.canSend());
      }
      // In the background timers can run late (a frozen page): look again on coming back. Not
      // when the microphone is still delivering audio (the iPhone app listening in the
      // background): the page is running, so the silence is real.
      if (document.visibilityState !== "visible" && !this.hearing(Date.now())) return;
      this.lost(ws, "no-pong");
    }, PONG_WAIT_MS);
  }

  send(msg: InPersonClientMsg) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private sendAudio(pcm: ArrayBuffer, db: number) {
    const frame = new Uint8Array(pcm.byteLength + 1);
    frame[0] = Math.max(0, Math.min(255, Math.round(db + 120)));
    frame.set(new Uint8Array(pcm), 1);
    // A slow or dropped connection holds the audio on the phone instead of losing it.
    this.outbox.audio(this.ws, frame, db, this.canSend());
  }

  // ------------------------------------------------ coming back, and the watchdog

  private unwatch: (() => void) | null = null;
  private micBusy = false;
  private micRestartAt = 0;
  /** Microphone restarts since it last worked. */
  private micTries = 0;
  /** Watchdog looks in a row that found the microphone silent. */
  private quietTicks = 0;
  /** Automatic recovery has not worked: the Continue button shows (it keeps trying meanwhile). */
  private stuck = false;
  private lastHealth: "ok" | "reconnecting" | "stuck" = "ok";

  /** "reconnecting" while a piece is coming back on its own; "stuck" when it needs the Continue tap. */
  get health(): "ok" | "reconnecting" | "stuck" {
    if (this.ended) return "ok";
    if (this.stuck) return "stuck";
    if (this.micBusy || !this.ws || this.ws !== this.readyWs) return "reconnecting";
    return "ok";
  }
  private healthChanged() {
    if (this.stuck && this.ws && this.ws === this.readyWs && !this.micQuiet(Date.now())) this.stuck = false;
    if (this.health === this.lastHealth) return;
    this.lastHealth = this.health;
    this.changed();
  }

  private watch() {
    const back = () => this.recover();
    const shown = () => document.visibilityState === "visible" && this.recover();
    document.addEventListener("visibilitychange", shown);
    window.addEventListener("pageshow", back);
    window.addEventListener("focus", back);
    window.addEventListener("online", back);
    // Unfrozen by the browser (Page Lifecycle), and the app shells' own "back in the app".
    document.addEventListener("resume", back);
    const offApp = onAppResume(back);
    const tick = setInterval(() => this.tick(), TICK_MS);
    this.unwatch = () => {
      document.removeEventListener("visibilitychange", shown);
      window.removeEventListener("pageshow", back);
      window.removeEventListener("focus", back);
      window.removeEventListener("online", back);
      document.removeEventListener("resume", back);
      offApp();
      clearInterval(tick);
    };
  }

  /** Back on screen: wake the audio, check the connection, and let the watchdog look at the rest. */
  recover() {
    if (this.ended || document.visibilityState !== "visible") return;
    void this.mic?.resume();
    this.awake.again();
    this.checkSocket(true);
    // A microphone iOS ended is replaced at once; a paused one usually comes back by itself.
    if (this.track?.readyState === "ended") this.tick();
  }

  private micQuiet(now: number): boolean {
    const m = this.mic;
    const t = this.track;
    if (!m || !t || t.readyState === "ended" || m.contextState !== "running" || now - m.lastFrameAt > MIC_QUIET_MS) return true;
    // "Muted" only counts while no real sound comes through: iOS can leave the flag set on a
    // microphone that works again (back from the background, the app un-muting it), and each
    // needless restart cut into what someone was saying, then asked for Continue.
    return t.muted && now - m.lastSoundAt > MIC_QUIET_MS;
  }

  /** The microphone is delivering audio right now: the page is running, even if it is not on screen. */
  private hearing(now: number): boolean {
    return !!this.mic && this.mic.contextState === "running" && now - this.mic.lastFrameAt < 1000;
  }

  private tick() {
    // A long quiet (the phone left on the table): back to sending only speech, so the recognition
    // isn't kept running (and paid for) for nothing. The next word switches it straight back.
    if (this.mic?.sendAll && Date.now() - this.lastSpeechAt > QUIET_SEND_MS) this.mic.sendAll = false;
    if (this.ended) return;
    const now = Date.now();
    if (document.visibilityState !== "visible") {
      // The iPhone app keeps listening in the background (its microphone stays on): a connection
      // that dies there must be noticed there too, or everything said piles up on the phone (and
      // past 45 s is lost) until someone looks at the screen. Only the connection: a microphone
      // can't be restarted from the background. (Safari's page is frozen there: nothing runs.)
      if (this.hearing(now) && now - this.heardAt > PING_AFTER_MS) this.checkSocket();
      return;
    }
    if (now - this.heardAt > PING_AFTER_MS) this.checkSocket();
    if (this.ws && this.ws === this.readyWs) this.downSince = 0;
    else if (this.downSince && now - this.downSince > STUCK_AFTER_MS) this.stuck = true;
    if (!this.micBusy) {
      if (!this.micQuiet(now)) {
        this.quietTicks = 0;
        this.micTries = 0;
      } else {
        void this.mic?.resume();
        this.quietTicks++;
        const ended = !this.track || this.track.readyState === "ended";
        const since = now - this.micRestartAt;
        // A restart that didn't bring the sound back: say so (and keep trying for a while).
        if (this.micTries && since > MIC_QUIET_MS) this.stuck = true;
        if ((ended || this.quietTicks >= 2) && this.micTries < MIC_TRIES && (!this.micTries || since > 8000)) void this.restartMic(this.micTries >= 1);
      }
    }
    this.healthChanged();
  }

  /**
   * A new microphone, into the audio already unlocked by the Start tap when it still works (no tap
   * needed); `fresh` builds the audio again too (the Continue tap, or when that didn't help).
   */
  private async restartMic(fresh: boolean) {
    if (this.micBusy || this.ended) return;
    this.micBusy = true;
    this.micTries++;
    this.micRestartAt = Date.now();
    this.healthChanged();
    try {
      // Let go first: iOS gives the microphone to one capture at a time.
      this.track?.stop();
      const track = await micTrack(10_000);
      if (this.ended) return track.stop();
      this.track = track;
      if (!fresh && this.mic && this.mic.contextState !== "closed") {
        this.mic.replaceTrack(track);
        await this.mic.resume();
      } else {
        this.mic?.stop();
        this.mic = this.makeMic(track);
        await Promise.race([this.mic.start(), new Promise((_, no) => setTimeout(() => no(new Error("audio timeout")), 8000))]);
      }
      this.quietTicks = 0;
    } catch {
      // Not now (another app has the microphone, or it was refused): the watchdog tries again, and the Continue button shows.
    } finally {
      this.micBusy = false;
      this.micRestartAt = Date.now();
      this.healthChanged();
    }
  }

  /** The Continue button: listen again from this tap (iOS lets audio start from a tap), keeping everything said. */
  continueNow() {
    if (this.ended) return;
    void this.mic?.resume();
    this.stuck = false;
    this.micTries = 0;
    this.downSince = 0;
    const ws = this.ws;
    if (!ws || ws !== this.readyWs) {
      if (ws) this.lost(ws, "tap");
      else this.connect();
    } else this.checkSocket(true);
    if (this.micQuiet(Date.now())) void this.restartMic(true);
    this.healthChanged();
  }

  setTheirs(lang: string) {
    this.theirs = lang;
    noteLanguage(lang);
    this.send({ t: "theirs", lang });
    this.changed();
  }

  setMine(lang: string) {
    this.mine = lang;
    this.send({ t: "mine", lang });
    this.changed();
  }

  /** Lines reported with "Not right?" (each once). */
  reported = new Set<string>();
  /**
   * "Not right?" on a caption: the server saves that one line (what was said and its translation),
   * as in calls. Its own copy if it still has the line; else the copy on this phone.
   */
  report(id: string): boolean {
    const key = id.replace(/~s$/, "");
    const line = this.log.get(key);
    if (this.reported.has(key) || !line || !this.ws || this.ws !== this.readyWs) return false;
    this.reported.add(key);
    this.send({ t: "report", id: key, by: line.by, source: line.said.trim(), translation: line.read.trim() });
    return true;
  }

  end() {
    if (this.ended) return;
    this.ended = true;
    this.endedAt = Date.now();
    this.unwatch?.();
    if (this.wsTimer) clearTimeout(this.wsTimer);
    if (this.pongTimer) clearTimeout(this.pongTimer);
    this.send({ t: "end" });
    if (this.ws) this.ws.onclose = null;
    this.ws?.close();
    this.mic?.stop();
    this.track?.stop();
    this.awake.off();
  }
}

const session = { current: null as Session | null };

/**
 * Which layout In person shows, and how it is drawn.
 * - Side by side (two people next to each other, both reading the right way up) when the phone is
 *   held sideways; face to face (the upright layout, their half upside down) when it is upright.
 * - With rotation free (Portrait Orientation Lock off) it follows the screen exactly, as iOS turns
 *   it: no turning of our own, so nothing ever rotates twice.
 * - With rotation locked the screen never turns, so the motion sensor says how the phone is held
 *   and the layout is drawn turned a quarter round to match. "Locked" is known once the phone has
 *   been held sideways for a while without the screen turning (and dropped as soon as the screen
 *   turns by itself).
 * - The button switches to the other layout whichever way the phone is held, and it STAYS there,
 *   however the phone is turned or tilted, until the button is pressed again. Choosing what the
 *   phone would show anyway hands the layout back to the phone. (The sensor used to cancel the
 *   choice on its next reading, so Side by side sometimes snapped back.)
 * `turn`: the quarter turns (0, 90, 270) the layout is drawn at, to fit the screen as it is.
 */
/**
 * How the screen was laid out when a conversation ended, so Talk again comes back the same way
 * (side by side stays side by side, a Flip stays flipped) instead of starting upright and
 * working it out again. Forgotten when a conversation is started from the setup screen.
 */
const layoutMemo: { held: { held: Held; dir: 90 | 270 } | null; locked: boolean; override: boolean | null; flipped: boolean } = { held: null, locked: false, override: null, flipped: false };
function forgetLayout() {
  layoutMemo.held = null;
  layoutMemo.locked = false;
  layoutMemo.override = null;
  layoutMemo.flipped = false;
}

function useLayout() {
  const [vp, setVp] = useState(() => (typeof window === "undefined" ? { w: 390, h: 844, angle: 0 } : { w: window.innerWidth, h: window.innerHeight, angle: 0 }));
  const [held, setHeld] = useState<{ held: Held; dir: 90 | 270 } | null>(layoutMemo.held);
  const [locked, setLocked] = useState(layoutMemo.locked);
  const [override, setOverride] = useState<boolean | null>(layoutMemo.override);
  useEffect(() => {
    layoutMemo.held = held;
    layoutMemo.locked = locked;
    layoutMemo.override = override;
  }, [held, locked, override]);
  const screenTurned = useRef(false);
  const calibrate = useRef<((d: 90 | 270) => void) | null>(null);
  const vpLand = vp.w > vp.h;
  const phone = Math.min(vp.w, vp.h) <= 560;
  // The screen as it is now (after a turn, iOS may resize a moment later: read again then).
  useEffect(() => {
    let lastLand: boolean | null = null;
    const read = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      const a = (((screen.orientation?.angle ?? Number((window as { orientation?: number }).orientation ?? 0)) % 360) + 360) % 360;
      setVp((v) => (v.w === w && v.h === h && v.angle === a ? v : { w, h, angle: a }));
      const land = w > h;
      if (lastLand !== null && land !== lastLand) {
        // The screen turned by itself: rotation is free, and the phone leads again.
        screenTurned.current = true;
        setLocked(false);
        if (land && (a === 90 || a === 270)) calibrate.current?.(a);
      }
      lastLand = land;
    };
    read();
    const late = () => setTimeout(read, 300);
    window.addEventListener("resize", read);
    window.addEventListener("orientationchange", late);
    screen.orientation?.addEventListener?.("change", read);
    return () => {
      window.removeEventListener("resize", read);
      window.removeEventListener("orientationchange", late);
      screen.orientation?.removeEventListener?.("change", read);
    };
  }, []);
  // How the phone is held (motion sensor), where the browser gives it.
  useEffect(() => {
    const w = watchHeld((h, dir) => setHeld({ held: h, dir }));
    calibrate.current = w.calibrate;
    return w.stop;
  }, []);
  // Held sideways for a while and the screen hasn't turned: rotation is locked.
  useEffect(() => {
    if (held?.held !== "landscape" || vpLand || screenTurned.current) return;
    const timer = setTimeout(() => setLocked(true), 900);
    return () => clearTimeout(timer);
  }, [held, vpLand]);
  const auto = locked && held ? held.held === "landscape" : phone && vpLand;
  const side = override ?? auto;
  // Drawn turned when the layout and the screen disagree.
  let turn: 0 | 90 | 270 = 0;
  if (side && !vpLand) turn = held?.held === "landscape" ? held.dir : 90;
  else if (!side && vpLand && phone) turn = vp.angle === 270 ? 90 : 270;
  const [turns, setTurns] = useState(0);
  const was = useRef(side);
  useEffect(() => {
    if (was.current !== side) setTurns((n) => n + 1);
    was.current = side;
  }, [side]);
  return {
    side,
    turn,
    turns,
    vp,
    toggle: () => {
      askMotion();
      const next = !side;
      // What the phone would show anyway: the phone leads again. Otherwise the choice stays.
      setOverride(next === auto ? null : next);
    },
  };
}

/** The screen box and transform for a layout drawn a quarter turn round (see useLayout). */
function turnedStyle(turn: 0 | 90 | 270, side: boolean, vp: { w: number; h: number }): Record<string, string> {
  if (!turn) return {};
  const box = { position: "fixed", inset: "auto", top: "0", left: "0", width: `${vp.h}px`, height: `${vp.w}px`, transformOrigin: "0 0" };
  const transform = turn === 90 ? `translateX(${vp.w}px) rotate(90deg)` : `translateY(${vp.h}px) rotate(-90deg)`;
  // The screen's edges that end up at each side of the turned layout, for the notch and home bar.
  // The phone's margins as the page has them (app/globals.css; the layout guard can correct them).
  const T = "var(--safe-t)";
  const B = "var(--safe-b)";
  const L = "var(--safe-l)";
  const R = "var(--safe-r)";
  const insets: Record<string, string> = side
    ? turn === 90
      ? { "--sl": T, "--sr": B, "--st": "0px", "--sb": "0px" }
      : { "--sl": B, "--sr": T, "--st": "0px", "--sb": "0px" }
    : turn === 90
      ? { "--safe-t": R, "--safe-b": L }
      : { "--safe-t": L, "--safe-b": R };
  return { ...box, transform, ...insets };
}

function Live({ session: s, onEnd, onAgain }: { session: Session; onEnd: () => void; onAgain: (old: Session, their: string | null) => Promise<void> }) {
  const t = useT();
  const { lang: uiLang } = useLang();
  const [, setTick] = useState(0);
  const [flipped, setFlipped] = useState(layoutMemo.flipped);
  useEffect(() => {
    layoutMemo.flipped = flipped;
  }, [flipped]);
  const [size, setSize] = useState(1);
  const lay = useLayout();
  // "Didn't catch that": shown on both halves (each in its own language) for a few seconds.
  const NOTE_MS = 5000;
  const noteAt = s.notice?.at ?? 0;
  const note: StringKey | null = s.notice && Date.now() - noteAt < NOTE_MS ? (s.notice.why === "heard" ? "ipMissedHeard" : "ipMissedTranslate") : null;
  useEffect(() => {
    if (!noteAt) return;
    const left = NOTE_MS - (Date.now() - noteAt);
    if (left <= 0) return;
    const timer = setTimeout(() => setTick((n) => n + 1), left + 50);
    return () => clearTimeout(timer);
  }, [noteAt]);
  /** Whose language list is open (each opens inside that person's half, the right way up). */
  const [picking, setPicking] = useState<"me" | "them" | "again" | null>(null);
  // A turn of the phone starts the new layout plain: Flip is undone, any open list closes.
  // (Not when the screen first appears: Talk again comes back as the last conversation was.)
  const firstLayout = useRef(true);
  useEffect(() => {
    if (firstLayout.current) {
      firstLayout.current = false;
      return;
    }
    setFlipped(false);
    setPicking(null);
  }, [lay.turns]);
  // Escape closes an open language list.
  useEffect(() => {
    if (!picking) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && setPicking(null);
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [picking]);
  /** Their half's words, and the language they are really in (English until theirs is known, or when the app has no words in it). */
  const [them, setThem] = useState<{ code: string; strings: Strings }>({ code: "en", strings: en });
  useEffect(() => {
    const f = () => setTick((n) => n + 1);
    s.listeners.add(f);
    return () => {
      s.listeners.delete(f);
    };
  }, [s]);
  useEffect(() => () => s.end(), [s]);
  // Every line is written to this phone the moment it changes (a recovery copy, or a kept
  // conversation for people who turned that on), and again when the app is put away. So a dead
  // battery, a crash, a locked phone or a swipe away loses nothing.
  const ended = useRef(false);
  const [storeFailed, setStoreFailed] = useState(false);
  useEffect(() => {
    let saved = -1;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const save = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (s.rev === saved) return;
      saved = s.rev;
      void stashTalk(s.talk(), !ended.current).then((ok) => setStoreFailed(!ok));
    };
    const soon = () => {
      if (!timer) timer = setTimeout(save, 600);
    };
    s.listeners.add(soon);
    const hidden = () => document.visibilityState !== "visible" && save();
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", save);
    window.addEventListener("freeze", save);
    return () => {
      s.listeners.delete(soon);
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", save);
      window.removeEventListener("freeze", save);
      // Leaving without the End button (back gesture, a notification, a link): still saved, and
      // offered again on the home screen.
      saved = -1;
      save();
    };
  }, [s]);
  /** Ended with something said: a last chance to save it before leaving. */
  const [done, setDone] = useState(false);
  // Talk again: their language for the next round (the same one unless changed here), and the tap in flight.
  const [nextTheirs, setNextTheirs] = useState<string | null | undefined>(undefined);
  const [againBusy, setAgainBusy] = useState(false);
  const againLang = nextTheirs === undefined ? s.theirs : nextTheirs;
  const [keep, setKeep] = useState(false);
  useEffect(() => setKeep(keepsTalks()), []);
  const finish = () => {
    s.end();
    if (s.talk().lines.length === 0) return onEnd();
    ended.current = true;
    void stashTalk(s.talk(), false).then((ok) => setStoreFailed(!ok));
    setDone(true);
  };

  // Their half speaks their language (when the app has it; English otherwise).
  const theirUi = baseLang(s.theirs);
  useEffect(() => {
    let live = true;
    if (theirUi) loadStrings(theirUi).then((x) => live && setThem({ code: x === en ? "en" : theirUi, strings: x }));
    return () => {
      live = false;
    };
  }, [theirUi]);
  const tt = (key: StringKey, vars?: Record<string, string>) => (them.strings[key] ?? en[key]).replace(/\{(\w+)\}/g, (_, k: string) => vars?.[k] ?? "");
  // The controls stay in one row: when their words don't fit (a narrow phone, a long language),
  // Flip shows only its arrows, then everything gets a little tighter. Set on the bar itself, so
  // measuring it again never redraws the screen.
  const mid = useRef<HTMLElement>(null);
  const uiCode = baseLang(uiLang.ui) ?? "en";
  useLayoutEffect(() => {
    const el = mid.current;
    if (!el) return;
    const fit = () => {
      el.classList.remove("tight", "tighter");
      for (const step of ["tight", "tighter"]) {
        if (el.scrollWidth <= el.clientWidth + 1) break;
        el.classList.add(step);
      }
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [lay.side, uiCode]);
  // A short half: "You said" keeps to one line (the layout's height, whichever way it is drawn).
  const short = !lay.side && (lay.turn ? lay.vp.w : lay.vp.h) < SHORT_PX;

  const theyTalk = !!s.ownThem && !s.ownThem.final;
  const iTalk = !!s.ownMe && !s.ownMe.final;

  // "Not right?": a tap on a finished caption offers it, on that half, for a few seconds (as the
  // transcript does in calls). A caption on my half is their words translated, and the other way round.
  const [reporting, setReporting] = useState<ReportState | null>(null);
  useEffect(() => {
    if (!reporting) return;
    const timer = setTimeout(() => setReporting(null), reporting.sent ? 1600 : 5000);
    return () => clearTimeout(timer);
  }, [reporting]);
  const pick = (e: React.MouseEvent, half: "me" | "them") => {
    const el = (e.target as HTMLElement).closest<HTMLElement>(".cap.done[data-id]");
    const id = el?.dataset.id;
    if (!id) return;
    const key = id.replace(/~s$/, "");
    if (!s.log.get(key)?.said.trim()) return;
    setReporting({ half, id: key, sent: s.reported.has(key) });
  };
  const sendReport = () => {
    if (!reporting || reporting.sent) return;
    if (s.report(reporting.id)) setReporting({ ...reporting, sent: true });
  };

  return (
    <main
      className={`ip-live ${lay.side ? "side" : ""} ${flipped ? "flipped" : ""} ${lay.turn ? `turned turn${lay.turn}` : ""} ${short ? "short" : ""}`}
      style={{ ["--cap-size" as string]: SIZES[size], ...turnedStyle(flipped && !lay.side && lay.turn ? ((lay.turn === 90 ? 270 : 90) as 90 | 270) : lay.turn, lay.side, lay.vp) }}
    >
      {!done && <Recovery session={s} onEnd={finish} />}
      {/* Free minutes used up: this conversation may finish (a quiet note), then it ends. */}
      {s.usage === "out" && !done && <p className="ip-free-out" role="status">{t("freeOut")}</p>}
      {s.usage === "stop" && !done && (
        <div className="ip-end">
          <LimitNotice onBack={finish} />
        </div>
      )}
      {done && (
        <div className="ip-end" role="dialog" aria-modal="true" aria-label={t("talkEnded")}>
          <div className="ip-end-card">
            {/* Two parts: upright they stack; on its side they sit next to each other, so it all fits. */}
            <div className="ip-end-main">
            <h2>{t("talkEnded")}</h2>
            <p className="muted small">
              {t("talkLines", { n: String(s.talk().lines.length) })} · {t("minutesShort", { n: String(Math.max(1, Math.round((s.endedAt - s.startedAt) / 60000))) })}
            </p>
            {/* Side by side: talk again (straight back in, same language) and save. Under Talk again,
                a small button for their language, to change it first. */}
            <div className="ip-end-actions">
              <button
                className="btn primary"
                disabled={againBusy}
                onClick={() => {
                  setAgainBusy(true);
                  void onAgain(s, againLang).finally(() => setAgainBusy(false));
                }}
              >
                {againBusy ? t("starting") : t("ipAgain")}
              </button>
              {/* A file to share or keep elsewhere (the conversation itself is kept, or not, by the tick box below). */}
              <button className="btn" onClick={() => void saveTranscript(talkText(s.talk(), { you: t("you"), them: t("talkThem"), title: t("talkInPerson") }), `simpatico-${new Date(s.startedAt).toISOString().slice(0, 16).replace(/[:T]/g, "-")}.txt`)}>
                {t("talkSaveFile")}
              </button>
              <button className="ip-lang ip-again-lang" disabled={againBusy} onClick={() => setPicking("again")} aria-haspopup="dialog">
                {t("ipTheirLangIs", { lang: againLang ? langInfo(againLang).native : t("ipDetect") })} <span aria-hidden="true">▾</span>
              </button>
            </div>
            </div>
            <div className="ip-end-more">
            {/* Paid plans on, and no plan: kept only as the recovery copy. */}
            {keepLocked() ? <KeepLocked /> : (
            <label className="check">
              <input
                type="checkbox"
                checked={keep}
                onChange={(e) => {
                  setKeep(e.target.checked);
                  setKeepTalks(e.target.checked);
                  void stashTalk(s.talk(), false).then((ok) => setStoreFailed(!ok));
                }}
              />
              <span>{keep ? t("talkKept") : t("keepTalks")}</span>
            </label>
            )}
            {storeFailed && <p className="small clear-warn">{t("talkStoreFailed")}</p>}
            {!keep && !storeFailed && <p className="muted small">{t("talkRecoveryNote", { n: String(RECOVERY_DAYS) })}</p>}
            <button className="btn" onClick={onEnd}>
              {t("talkDone")}
            </button>
            </div>
          </div>
        </div>
      )}
      {/* Their language for Talk again: over the whole screen, whichever way it is held. The ×,
          a tap outside the list, or Escape closes it without changing anything. */}
      {done && picking === "again" && (
        <LangDialog
          overClass="ip-pick-over"
          title={t("ipTheirLang")}
          label={t("ipTheirLang")}
          value={againLang}
          exclude={s.mine}
          detect={t("ipDetect")}
          ui={uiCode}
          onPick={(code) => {
            setNextTheirs(code);
            setPicking(null);
          }}
          onClose={() => setPicking(null)}
        />
      )}
      {/* In the language of its words: English until theirs is known (so "You said" is not written
          the Turkish way, "YOU SAİD", on a Turkish phone), theirs once the app has words in it. */}
      <section className="ip-half them" lang={them.code} dir={isRtl(them.code) ? "rtl" : "ltr"}>
        <div className="ip-head">
          {/* New key when their language is known: the label pops in, so it's noticed. */}
          <button key={s.theirs ?? "detecting"} className={`ip-lang ${s.theirs ? "ip-lang-set" : "ip-lang-detecting"}`} onClick={() => setPicking("them")}>
            {s.theirs ? langInfo(s.theirs).native : tt("ipDetecting")} ▾
          </button>
          {iTalk ? <span className="ip-talking">{tt("ipTalking")}</span> : null}
        </div>
        <div className="ip-caps" onClick={(e) => pick(e, "them")}>
          {note && <p className="ip-note" role="status">{tt(note)}</p>}
          {s.forThem.length ? (
            <CaptionBox captions={s.forThem} names={null} lang={s.theirs ?? undefined} speaking={iTalk} tr={tt} />
          ) : (
            <p className="ip-empty">{tt("ipThemHint")}</p>
          )}
          {reporting?.half === "them" && <ReportPill state={reporting} tr={tt} onReport={sendReport} />}
        </div>
        <OwnHistory session={s} who="them" lang={s.theirs} label={tt("ipYouSaid")} latest={tt("ownLatest")} />
        {picking === "them" && (
          <LangSheet
            title={tt("ipYourLang")}
            label={tt("ipYourLang")}
            value={s.theirs}
            exclude={s.mine}
            ui={them.code}
            tr={tt}
            onPick={(code) => {
              if (code) s.setTheirs(code);
              setPicking(null);
            }}
            onClose={() => setPicking(null)}
          />
        )}
      </section>

      {/* The owner's controls, in the owner's language: between the halves, or (phone on its
          side) along the top edge, above the two columns. */}
      <nav className="ip-mid" ref={mid}>
        {/* The other layout, whichever way the phone is held (until it is next turned). */}
        <button className="pill ip-layout" onClick={lay.toggle}>
          {t(lay.side ? "ipFaceToFace" : "ipSideBySide")}
        </button>
        {/* Face to face: the whole screen turns round. Side by side: the two sides swap. */}
        <button className="pill ip-flip" onClick={() => setFlipped((f) => !f)} aria-label={t("ipFlip")}>
          <span className="ip-flip-icon" aria-hidden="true">
            ⇅
          </span>
          <span className="ip-flip-word">{t("ipFlip")}</span>
        </button>
        <button className="pill ip-size" onClick={() => setSize((n) => (n + 1) % SIZES.length)} aria-label={t("textSizeIs", { size: t(SIZE_NAMES[size]) })}>
          Aa
        </button>
        <button
          className="pill end"
          onClick={finish}
        >
          {t("ipEnd")}
        </button>
      </nav>

      <section className="ip-half me">
        <div className="ip-head">
          <button className="ip-lang" onClick={() => setPicking("me")}>
            {langInfo(s.mine).native} ▾
          </button>
          {theyTalk ? <span className="ip-talking">{t("ipTalking")}</span> : s.status !== "ok" ? <span className="ip-status">{t(s.status === "paused" ? "captionsPaused" : "captionsUnavailable")}</span> : null}
        </div>
        <div className="ip-caps" onClick={(e) => pick(e, "me")}>
          {note && <p className="ip-note" role="status">{t(note)}</p>}
          {s.forMe.length ? (
            <CaptionBox captions={s.forMe} names={null} lang={s.mine} speaking={theyTalk} />
          ) : (
            <p className="ip-empty">{s.theirs ? t("ipStartTalking") : t("ipListening")}</p>
          )}
          {reporting?.half === "me" && <ReportPill state={reporting} tr={t} onReport={sendReport} />}
        </div>
        <OwnHistory session={s} who="me" lang={s.mine} label={t("ipYouSaid")} latest={t("ownLatest")} />
        {picking === "me" && (
          <LangSheet
            title={t("ipYourLang")}
            label={t("ipYourLang")}
            value={s.mine}
            exclude={s.theirs}
            ui={uiCode}
            onPick={(code) => {
              if (code) s.setMine(code);
              setPicking(null);
            }}
            onClose={() => setPicking(null)}
          />
        )}
      </section>
    </main>
  );
}

type ReportState = { half: "me" | "them"; id: string; sent: boolean };

/** "Not right?" for the caption just tapped, in that half's language; "Thanks, sent" once sent. */
function ReportPill({ state, tr, onReport }: { state: ReportState; tr: (key: StringKey) => string; onReport: () => void }) {
  return (
    <button
      className={`ip-report ${state.sent ? "done" : ""}`}
      disabled={state.sent}
      onClick={(e) => {
        e.stopPropagation();
        onReport();
      }}
    >
      {state.sent ? tr("reportThanks") : tr("reportWrong")}
    </button>
  );
}

/**
 * What this person has said, in their own words: always there and the same size on both halves
 * (so the two sides line up), newest at the bottom, scrollable back through the whole
 * conversation. It keeps to the newest words, also while a line is still growing and when the box
 * changes size (a turn of the phone). Only the person's own finger or wheel, scrolling back, stops
 * that; then a small "Latest" button brings them back (as in the caption box).
 */
function OwnHistory({ session: s, who, lang, label, latest }: { session: Session; who: "me" | "them"; lang: string | null; label: string; latest: string }) {
  const box = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const [away, setAway] = useState(false);
  const touchedAt = useRef(0);
  const lines = [...s.log.entries()].filter(([, l]) => l.by === who && l.said.trim()).slice(-200);
  const toEnd = () => {
    const el = box.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
  };
  // Every change of words (a new line, or the current one growing).
  useEffect(toEnd);
  // A new size (the phone turned, the text size changed): back to the newest words.
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(toEnd);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const follow = (on: boolean) => {
    following.current = on;
    setAway(!on);
  };
  return (
    <div className="ip-own">
      <i>{label}</i>
      <div
        ref={box}
        className="ip-own-list"
        lang={lang ?? undefined}
        dir={lang ? (isRtl(lang) ? "rtl" : "ltr") : "auto"}
        onTouchStart={() => (touchedAt.current = Date.now())}
        onTouchMove={() => (touchedAt.current = Date.now())}
        onWheel={() => (touchedAt.current = Date.now())}
        onScroll={(e) => {
          const el = e.currentTarget;
          const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 6;
          if (atEnd) {
            if (!following.current) follow(true);
          } else if (Date.now() - touchedAt.current < 1500) {
            // Scrolled back by the person: stay where they are.
            if (following.current) follow(false);
          } else toEnd();
        }}
      >
        {lines.map(([id, l], i) => (
          <p key={id} className={i === lines.length - 1 ? "latest" : undefined}>
            {l.said.trim()}
          </p>
        ))}
      </div>
      {away && (
        <button
          className="ip-own-latest"
          onClick={() => {
            follow(true);
            const el = box.current;
            if (el) el.scrollTop = el.scrollHeight;
          }}
        >
          ↓ {latest}
        </button>
      )}
    </div>
  );
}

/**
 * Back in the app: a small "Reconnecting…" while the conversation picks itself up again (only if
 * that takes a moment), and when it can't, a clear Continue that starts listening again in one
 * tap. Everything said stays on screen either way.
 */
function Recovery({ session: s, onEnd }: { session: Session; onEnd: () => void }) {
  const t = useT();
  const health = s.health;
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (health !== "reconnecting") return;
    const id = setTimeout(() => setSlow(true), 800);
    return () => clearTimeout(id);
  }, [health]);
  if (health === "stuck")
    return (
      <div className="ip-stuck" role="alertdialog" aria-label={t("ipStopped")}>
        <div className="ip-stuck-card">
          <p>{t("ipStopped")}</p>
          <button className="btn primary big" onClick={() => s.continueNow()}>
            {t("ipResume")}
          </button>
          <button className="btn" onClick={onEnd}>
            {t("ipEnd")}
          </button>
        </div>
      </div>
    );
  if (health === "reconnecting" && slow)
    return (
      <div className="ip-reconnecting" role="status">
        {t("reconnecting")}
      </div>
    );
  return null;
}

/** The setup screen: an In person conversation that stopped without End, to carry on. */
function ContinueTalk({ talk, onContinue, onDismiss }: { talk: SavedTalk; onContinue: () => void; onDismiss: () => void }) {
  const t = useT();
  const when = new Date(talk.endedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const them = talk.langs[1] ? ` · ${langInfo(talk.langs[1]).native}` : "";
  return (
    <section className="unsaved ip-continue" role="status">
      <b>{t("ipInterrupted")}</b>
      <span>
        {when}
        {them} · {t("talkLines", { n: String(talk.lines.length) })}
      </span>
      <div className="unsaved-actions">
        <button className="btn small primary" onClick={onContinue}>
          {t("ipContinueTalk")}
        </button>
        <button className="btn small" onClick={onDismiss}>
          {t("notNow")}
        </button>
      </div>
    </section>
  );
}

/**
 * Above Start: one small line saying whether this conversation will be kept on this phone (green
 * when it will), from the same setting as "Keep my conversations on this phone" on the Me page,
 * where it is changed (and on the end card).
 */
function KeepLine() {
  const t = useT();
  const [on, setOn] = useState<boolean | null>(null);
  const [locked, setLocked] = useState(false);
  useEffect(() => {
    setOn(keepsTalks());
    setLocked(keepLocked());
  }, []);
  if (on === null) return null;
  // Paid plans on, and no plan: only the recovery copy, and the way to keeping (as KeepSign).
  if (locked)
    return (
      <div className="keep-sign locked">
        <span className="keep-line">
          <i aria-hidden="true" />
          {t("keepSignOff", { n: String(RECOVERY_DAYS) })}
        </span>
        <KeepLocked compact />
      </div>
    );
  return (
    <p className={`keep-sign ${on ? "on" : ""}`}>
      <span className="keep-line">
        <i aria-hidden="true" />
        {on ? t("keepSignOn") : t("keepSignOff", { n: String(RECOVERY_DAYS) })}
      </span>
    </p>
  );
}
