"use client";
import { shareOrigin } from "@/shared/site";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { CallController, type CallLike } from "@/lib/call";
import { NativeCallController, activeNativeCall, nativeCallsOn, nativeIdentity, nativePreviewStream, startNativePreview, stopNativePreview, type Fallback } from "@/lib/nativeCall";
import { loadCaptionPrefs } from "@/lib/captionPrefs";
import { callLang, loadProfile, speakerProfile } from "@/lib/profile";
import type { RoomKind } from "@/shared/protocol";
import { detectEnv, systemBrowserUrl, type BrowserEnv } from "@/lib/env";
import { useT } from "@/lib/i18n";
import { getLocalMedia, type MediaFailure } from "@/lib/media";
import { peerIdFor, withDetect } from "@/lib/prefs";
import { loadPhoto } from "@/lib/photo";
import { myKey } from "@/lib/pair";
import { CallScreen } from "./CallScreen";
import { JoinScreen } from "./JoinScreen";
import { useLang } from "./LangRoot";
import { Notice } from "./Notice";
import { ShareLink } from "./ShareLink";
import { UpdateScreen, useAppUpdate } from "./AppUpdate";
import { GetAppLanding } from "./GetApp";
import { continueInBrowser, offerOnCallLink } from "@/lib/getApp";
import { placeCall, takeJoinNow } from "@/lib/joinNow";
import { loadRecent, samePerson } from "@/lib/recent";
import type { Gender } from "@/shared/protocol";
import type { JoinChoice } from "./JoinScreen";
import { CallPrep } from "./Calling";
import { HostWaiting } from "./HostWaiting";

/** `host`: the first name of whoever is waiting in there (not known for a room nobody is in). */
type RoomInfo = { peers: number; kind: RoomKind; max: number; host?: string };
/** "ended": the link was real and its call is over; "gone": no such link. */
type RoomCheck = "checking" | "gone" | "ended" | RoomInfo;

/** How long the camera/mic request may go unanswered before showing how to allow it. */
const CAMERA_WAIT_MS = 8_000;

export function Room({ code }: { code: string }) {
  const t = useT();
  const { lang } = useLang();
  const [env, setEnv] = useState<BrowserEnv | null>(null);
  const [room, setRoom] = useState<RoomCheck>("checking");
  const [media, setMedia] = useState<MediaStream | MediaFailure | null>(null);
  const [call, setCall] = useState<CallLike | null>(null);
  /** In the iPhone app, calls run in the app itself (lib/nativeCall.ts). null: not known yet. */
  const [native, setNative] = useState<boolean | null>(null);
  /** How many times the phone has said no to camera/mic (0 = not refused). */
  const [refused, setRefused] = useState(0);
  /** First visit: explain before the phone's own prompt, so "Don't Allow" isn't tapped by accident. */
  const [explain, setExplain] = useState<boolean | null>(null);
  const mediaRef = useRef<MediaStream | null>(null);
  /** The camera/mic request is still unanswered after CAMERA_WAIT_MS (the prompt was ignored or hidden). */
  const [slow, setSlow] = useState(false);
  /** Asking again (Try again, or microphone only): a new request replaces the unanswered one. */
  const [ask, setAsk] = useState({ n: 0, micOnly: false });
  const callRef = useRef<CallLike | null>(null);
  /** An iPhone app build too old to call with (components/AppUpdate.tsx): asked before joining, never in a call. */
  const update = useAppUpdate();
  const blocked = update?.level === "hard" && !call;
  /** Opened without the app on an iPhone or iPad: the App Store page, offered first. undefined: not known yet. */
  const [getApp, setGetApp] = useState<string | null | undefined>(undefined);
  /** A new call screen for each engine the call runs in (it can move from the app's to the page's). */
  const [callKey, setCallKey] = useState(0);
  /**
   * Joining at once, without the Join screen (lib/joinNow.ts): a Call or Accept tap, or back after
   * a reload in the middle of a call. undefined: not known yet; null: the Join screen as usual.
   */
  const [atOnce, setAtOnce] = useState<ReturnType<typeof takeJoinNow> | undefined>(undefined);

  /**
   * The call had no sound in the app's own engine (lib/soundCheck.ts): it carries on here, in the
   * page's engine, with the same seat and the same settings (the others see a short reconnect).
   */
  const toPage = async (how: Fallback) => {
    const m = await getLocalMedia(detectEnv().ios, how.audioOnly || !how.camOn);
    const local = m instanceof MediaStream ? m : new MediaStream();
    mediaRef.current = local;
    const me = nativeIdentity(lang).join;
    const prefs = loadCaptionPrefs();
    const c = new CallController(code, peerIdFor(code), me.lang, local, {
      audioOnly: how.audioOnly,
      name: me.name,
      inRoom: how.inRoom,
      gender: me.gender,
      profile: me.profile,
      photo: loadPhoto(),
      key: myKey(),
      captionStyle: prefs.style,
      voiceFocus: prefs.focus,
    });
    callRef.current = c;
    c.start();
    if (how.muted) c.setMuted(true);
    setCall(c);
    setCallKey((k) => k + 1);
  };
  const toPageRef = useRef(toPage);
  toPageRef.current = toPage;
  /** A call in the app's own engine, watched for sound. */
  const watched = (c: NativeCallController) => {
    c.onFallback = (how) => void toPageRef.current(how);
    return c;
  };

  useEffect(() => {
    const e = detectEnv();
    setEnv(e);
    setAtOnce(takeJoinNow(code));
    void offerOnCallLink().then(setGetApp);
    const on = nativeCallsOn();
    if (!on) setNative(false);
    else {
      // A call already going in the app for this room (answered on the phone's call screen, or
      // this page was reloaded mid-call): show it at once.
      void activeNativeCall().then(async (active) => {
        if (active === code) {
          const c = watched(new NativeCallController(code, peerIdFor(code), callLang(withDetect(lang), loadProfile()), null, { captionStyle: loadCaptionPrefs().style, voiceFocus: loadCaptionPrefs().focus }));
          if (await c.attach()) {
            callRef.current = c;
            setCall(c);
          }
        }
        setNative(true);
      });
    }
    fetch(`/api/rooms/${code}?seat=${encodeURIComponent(peerIdFor(code))}`)
      .then(async (r) => {
        if (r.ok) return setRoom((await r.json()) as RoomInfo);
        const { error } = (await r.json().catch(() => ({}))) as { error?: string };
        setRoom(error === "ended" ? "ended" : "gone");
      })
      .catch(() => setRoom("gone"));
  }, [code]);

  useEffect(() => {
    if (!env || env.inApp || !env.canCall || typeof room !== "object" || explain !== null || getApp !== null) return;
    needsExplainer().then(setExplain);
  }, [env, room, explain, getApp]);

  // Ask for camera + mic as soon as we know the room is real, so the preview is live on arrival.
  useEffect(() => {
    if (!env || env.inApp || !env.canCall || typeof room !== "object" || media || explain !== false || native === null || call || blocked || getApp !== null) return;
    if (native) {
      // The camera before the call, drawn by the app; the microphone is asked for when the call starts.
      let cancelled = false;
      void startNativePreview().then((r) => {
        if (cancelled) return;
        try {
          localStorage.setItem(MEDIA_OK_KEY, "1");
        } catch {}
        setMedia(nativePreviewStream(r === "ok"));
      });
      return () => {
        cancelled = true;
      };
    }
    let cancelled = false;
    setSlow(false);
    const waitTimer = setTimeout(() => !cancelled && setSlow(true), CAMERA_WAIT_MS);
    getLocalMedia(env.ios, ask.micOnly).then((m) => {
      clearTimeout(waitTimer);
      if (cancelled) {
        if (m instanceof MediaStream) m.getTracks().forEach((tr) => tr.stop());
        return;
      }
      if (m instanceof MediaStream) {
        mediaRef.current = m;
        try {
          localStorage.setItem(MEDIA_OK_KEY, "1");
        } catch {}
      }
      // "Don't Allow" is not an error: carry on with no camera or mic, and offer to ask again.
      if (m === "denied") {
        setRefused((n) => n + 1);
        setMedia(new MediaStream());
        return;
      }
      setMedia(m);
    });
    return () => {
      cancelled = true;
      clearTimeout(waitTimer);
    };
  }, [env, room, media, explain, ask, native, call, blocked, getApp]);

  // Told to update after the camera had started: let it go (the update screen takes its place).
  useEffect(() => {
    if (!blocked) return;
    stopNativePreview();
    mediaRef.current?.getTracks().forEach((tr) => tr.stop());
  }, [blocked]);

  /** Join this room with what the camera and microphone gave (the Join screen's button, or at once). */
  const join = ({ audioOnly, name, inRoom, gender, resume, muted }: JoinChoice & { resume?: boolean; muted?: boolean }) => {
    const me = loadProfile();
    if (!isMedia(media)) return;
    const spoken = withDetect(lang);
    const Controller = native ? NativeCallController : CallController;
    const c = new Controller(code, peerIdFor(code), callLang(spoken, me), media, {
      audioOnly,
      name,
      inRoom,
      gender,
      profile: speakerProfile(me, [spoken.speaks, ...(spoken.known ?? [])].slice(0, 3)),
      photo: loadPhoto(),
      key: myKey(),
      captionStyle: loadCaptionPrefs().style,
      voiceFocus: loadCaptionPrefs().focus,
      resume,
    });
    if (c instanceof NativeCallController) watched(c);
    callRef.current = c;
    c.start();
    if (muted) c.setMuted(true);
    setCall(c);
  };

  // A Call or Accept tap, or back after a reload: join as soon as the camera and microphone are
  // ready, as the Join screen's button would with what this phone knows. Without a name, or
  // without a microphone (refused), the Join screen takes over.
  useEffect(() => {
    if (!atOnce || call || !isMedia(media) || native === null) return;
    const name = stored("talk.name").trim();
    setAtOnce(null);
    if (!name || !media.getAudioTracks().length) return;
    const g = stored("talk.gender");
    join({ audioOnly: !!atOnce.audioOnly, name, inRoom: !!atOnce.inRoom, gender: g === "m" || g === "f" ? (g as Gender) : undefined, resume: atOnce.how === "resume", muted: atOnce.muted });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [atOnce, media, call, native]);

  /**
   * "Call again" after a call: one to one, our own room with them, ringing at once (lib/pair.ts:
   * worked out during the call), whatever room this call was in. Otherwise this room again.
   */
  const callAgain = () => {
    const s = callRef.current?.getState();
    const other = s?.kind === "pair" ? Object.values(s.names).find((n) => !!n) : undefined;
    const pair = other ? loadRecent().find((p) => samePerson(p.name, other))?.pair : undefined;
    if (pair) placeCall(pair, (path) => location.replace(path));
    else location.reload();
  };

  // The call and the camera live as long as this page does.
  useEffect(
    () => () => {
      callRef.current?.dispose();
      mediaRef.current?.getTracks().forEach((tr) => tr.stop());
      stopNativePreview();
    },
    [],
  );

  const url = typeof location !== "undefined" ? `${shareOrigin()}/r/${code}` : "";

  if (!env || room === "checking" || native === null || getApp === undefined || atOnce === undefined) return <div className="boot" />;
  if (blocked && update) return <UpdateScreen store={update.store} />;

  if (env.inApp) {
    const browser = env.android ? "Chrome" : "Safari";
    const deep = systemBrowserUrl(env, url);
    return (
      <Notice tone="warn" title={t("inAppTitle", { browser })} body={<p>{t("inAppBody")} {env.android ? t("inAppStepsAndroid") : t("inAppStepsIos")}</p>}>
        {deep && (
          <a className="btn primary" href={deep}>
            {t("openIn", { browser })}
          </a>
        )}
        <ShareLink url={url} compact />
      </Notice>
    );
  }
  if (!env.canCall) return <Notice tone="warn" title={t("unsupported")} />;
  // A link that doesn't work: most likely opened by the person it was sent to, so no "start a
  // call" here, just what happened and who can help (the sender), and a way to close it.
  if (room === "gone" || room === "ended")
    return (
      <Notice logo title={t(room === "ended" ? "linkEndedTitle" : "linkBadTitle")} body={<p>{t("linkAskNew")}</p>}>
        {env.nativeApp ? (
          <Link className="btn primary big" href="/">
            {t("ok")}
          </Link>
        ) : (
          <>
            <button className="btn primary big" onClick={leaveLink}>
              {t("ok")}
            </button>
            <Link className="btn big secondary" href="/">
              {t("openApp")}
            </Link>
          </>
        )}
      </Notice>
    );

  // Before the camera is asked for: the app first, the browser second.
  if (getApp && !call)
    return (
      <GetAppLanding
        url={getApp}
        kind="call"
        onContinue={() => {
          continueInBrowser();
          setGetApp(null);
        }}
      />
    );
  const host = room.host ? <HostWaiting name={room.host} room={code} big /> : null;

  if (explain)
    return (
      <Notice
        lead={host}
        title={t("permTitle")}
        body={
          <p>
            {/* On a computer it's the browser that asks; on a phone, the phone. */}
            {env.ios || env.android || env.nativeApp ? t("permBody") : t("permBodyDesktop")}
          </p>
        }
        icon={
          <svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <rect x="2.5" y="6" width="13" height="12" rx="3" />
            <path d="M15.5 10.5 21 7.5v9l-5.5-3" />
          </svg>
        }
      >
        <button className="btn primary big" autoFocus onClick={() => setExplain(false)}>
          {t("permContinue")}
        </button>
        {/* Not "Back to home": someone who came from a link has never seen it. */}
        <button className="link perm-later" onClick={leaveLink}>
          {t("notNow")}
        </button>
      </Notice>
    );

  if (media === "denied") {
    const steps = env.nativeApp ? t("deniedApp") : env.ios ? t("deniedIos") : env.android ? t("deniedAndroid") : t("deniedDesktop");
    return (
      <Notice tone="warn" title={t("deniedTitle")} body={<p>{steps}</p>}>
        <button className="btn primary" onClick={() => location.reload()}>
          {t("reload")}
        </button>
      </Notice>
    );
  }
  if (media === "maybe-in-app") {
    const deep = systemBrowserUrl(env, url);
    return (
      <Notice tone="warn" title={t("inAppTitle", { browser: "Safari" })} body={<p>{t("inAppBody")} {t("inAppStepsIos")}</p>}>
        {deep && (
          <a className="btn primary" href={deep}>
            {t("openIn", { browser: "Safari" })}
          </a>
        )}
        <ShareLink url={url} compact />
      </Notice>
    );
  }
  if (media === "no-device" || media === "other")
    return (
      <Notice tone="warn" title={media === "no-device" ? t("noMic") : t("mediaError")}>
        <button className="btn primary" onClick={() => setMedia(null)}>
          {t("retry")}
        </button>
      </Notice>
    );

  if (call) return <CallScreen key={callKey} call={call} shareUrl={url} onRejoin={callAgain} />;

  // Joining at once: who is being called (or answered) while the camera starts, not a Join screen
  // (also the moment between the camera starting and the call, so the Join screen doesn't flash).
  if (atOnce && !slow) return <CallPrep room={code} how={atOnce.how} />;

  return (
    <JoinScreen
      stream={isMedia(media) ? media : null}
      refused={
        refused > 0 && isMedia(media) && !media.getTracks().length
          ? {
              again: refused > 1,
              steps: env.nativeApp ? t("deniedApp") : env.ios ? t("deniedIos") : env.android ? t("deniedAndroid") : t("deniedDesktop"),
              onAllow: () => setMedia(null),
            }
          : null
      }
      waiting={
        slow && !media
          ? {
              steps: env.nativeApp ? t("deniedApp") : env.ios ? t("deniedIos") : env.android ? t("deniedAndroid") : t("deniedDesktop"),
              onRetry: () => setAsk((a) => ({ n: a.n + 1, micOnly: false })),
              onMicOnly: () => setAsk((a) => ({ n: a.n + 1, micOnly: true })),
            }
          : null
      }
      group={room.kind === "group" ? { max: room.max } : null}
      host={room.host ? <HostWaiting name={room.host} room={code} /> : null}
      onJoin={join}
    />
  );
}

const MEDIA_OK_KEY = "talk.mediaOk";

function stored(key: string): string {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

/**
 * Leave a link's page: back where it was opened from, or (a tab of its own, opened from a
 * message) closed; where a page can't close itself, the home screen.
 */
function leaveLink() {
  if (history.length > 1) return history.back();
  window.close();
  setTimeout(() => location.assign("/"), 300);
}

/** A camera/microphone stream (or the app's stand-in for one, lib/nativeCall.ts), not a failure. */
function isMedia(m: unknown): m is MediaStream {
  return !!m && typeof m === "object";
}

/** Show the "camera and microphone" explainer only before the phone has ever been asked. */
async function needsExplainer(): Promise<boolean> {
  try {
    if (localStorage.getItem(MEDIA_OK_KEY)) return false;
  } catch {}
  try {
    const q = (name: string) => navigator.permissions.query({ name } as unknown as PermissionDescriptor).then((r) => r.state);
    const [cam, mic] = await Promise.all([q("camera"), q("microphone")]);
    return cam === "prompt" || mic === "prompt";
  } catch {
    return false;
  }
}
