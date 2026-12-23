"use client";
import { createPortal } from "react-dom";
import { reportError } from "@/lib/errors";
import { callTalkId, getTalk, mergeLines, stashTalk, touchCallTalk, type SavedTalk } from "@/lib/saved";
import { LimitNotice } from "./FreeMinutes";
import { KeepLocked } from "./KeepLocked";
import { keepLocked } from "@/lib/usage";
import Link from "next/link";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { worst, type CallLike, type CallState, type Participant } from "@/lib/call";
import { NativeVideo, isNativeStream } from "./NativeVideo";
import { CAPTION_SIZES, loadCaptionPrefs, saveCaptionPrefs, type CaptionPrefs } from "@/lib/captionPrefs";
import { saveTranscript, transcriptText } from "@/lib/transcriptFile";
import { langInfo } from "@/shared/lang";
import type { RingSent, RingState } from "@/shared/protocol";
import { peerIdFor } from "@/lib/prefs";
import { useT } from "@/lib/i18n";
import { feel } from "@/lib/haptics";
import { BRAND } from "@/shared/brand";
import { Captions } from "./Captions";
import { CaptionBox } from "./CaptionBox";
import { Notice } from "./Notice";
import { SelfView, type SelfMode } from "./SelfView";
import { ShareLink } from "./ShareLink";
import { Transcript } from "./Transcript";
import { detectEnv } from "@/lib/env";
import { hasMicModes, showMicModes } from "@/lib/native";
import { myCallCode } from "@/lib/profile";
import { followCards, noteWhenHidden, pushPermission } from "@/lib/push";
import { loadRecent, noteCall, notePair, notePhoto, noteTime } from "@/lib/recent";
import { myKey, pairCode } from "@/lib/pair";
import { usePhoneCall } from "@/lib/phoneCalls";
import { Avatar } from "./Avatar";
import { ReportSheet } from "./ReportSheet";
import { OwnWords } from "./OwnWords";
import { forgetLiveCall, useResumeNote } from "@/lib/joinNow";
import { Calling, NoAnswer } from "./Calling";
import { MicOffBadge, PeerMutedLine, SameRoomPrompt } from "./CallNotes";
import { colorFor } from "./Recent";
import { EndScreen } from "./EndScreen";
import { CaptionsSheet } from "./CaptionsSheet";
import { useDismiss, useLongPress } from "@/lib/useDismiss";

const OWN_LINE_MS = 5000;
/** Groups: how long the people strip stays after it appears. */
const STRIP_MS = 5000;
const NO_VIDEO_GRACE_MS = 4000;
/** How long "can't talk right now" shows before going back home. */
const DECLINED_MS = 2500;

export function CallScreen({ call, shareUrl, onRejoin }: { call: CallLike; shareUrl: string; onRejoin: () => void }) {
  const t = useT();
  const s = useSyncExternalStore(call.subscribe, call.getState, call.getState);
  // Phone app calls (lib/phoneCalls.ts): the phone's own call system knows this call while it
  // lasts. Does nothing outside the iPhone app, or where the person turned it off.
  usePhoneCall(call);
  // A reload in the middle of the call comes straight back into it (lib/joinNow.ts).
  useResumeNote(call, s);
  // Someone joined (first connection) or left: chime, buzz, and say so in the tab title when
  // the page is in the background, so a phone left on the table tells you the call started.
  const announced = useRef(new Set<string>());
  useEffect(() => {
    const ids = new Set(s.participants.map((p) => p.id));
    for (const p of s.participants) {
      if (!p.connected || announced.current.has(p.id)) continue;
      announced.current.add(p.id);
      call.chime("join");
      if (document.visibilityState !== "visible") document.title = `● ${t("joinedTitle", { name: p.name || "?" })}`;
    }
    for (const id of [...announced.current]) {
      if (ids.has(id)) continue;
      announced.current.delete(id);
      call.chime("leave");
    }
  }, [s.participants, call, t]);
  useEffect(() => {
    const restore = () => document.visibilityState === "visible" && (document.title = BRAND.appName);
    document.addEventListener("visibilitychange", restore);
    return () => document.removeEventListener("visibilitychange", restore);
  }, []);
  const stageRef = useRef<HTMLVideoElement>(null);
  const [blocked, setBlocked] = useState<Set<string>>(new Set());
  const [selfMode, setSelfMode] = useState<SelfMode>("small");
  const [transcript, setTranscript] = useState(false);
  const [more, setMore] = useState(false);
  /** More > Captions: size, background, Live or Steady. */
  const [capsOpen, setCapsOpen] = useState(false);
  /** Group calls: the person tapped in the people strip stays on the main screen (null: whoever talks). */
  const [pinned, setPinned] = useState<string | null>(null);
  const [fit, setFit] = useState<"cover" | "contain">("cover");
  const [now, setNow] = useState(() => Date.now());
  const [connectedAt, setConnectedAt] = useState<number | null>(null);
  const [reportFor, setReportFor] = useState<{ name: string; seat: string } | null>(null);
  // The More menu closes on a touch outside it and on Escape (lib/useDismiss.ts), and whenever
  // what it offers changes underneath it (below).
  const moreMenu = useRef<HTMLDivElement>(null);
  const moreBtn = useRef<HTMLButtonElement>(null);
  useDismiss(more, () => setMore(false), [moreMenu, moreBtn]);
  // Their name over the video shows for a few seconds when they appear, then gets out of the way.
  const [labelSince, setLabelSince] = useState(() => Date.now());

  // "Recent" on the home screen: remember who we actually talked to, and for how long.
  const met = useRef(new Map<string, string>());
  const photos = useRef(new Map<string, string | null>());
  const timed = useRef(false);
  const talkedRef = useRef(false);
  const latest = useRef(s);
  latest.current = s;
  // Notifications already allowed: once really in a call card's room, follow that card too.
  // (Never ask from here: a system question while the camera and mic start can interrupt them.)
  const followed = useRef(false);
  useEffect(() => {
    if (s.phase !== "connected" || followed.current) return;
    followed.current = true;
    void followCards(t("waitingPush", { name: "{name}" }), { ask: false, extra: call.info.room });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.phase]);
  // Calling someone I know (our own room, or their call card): the wait says so by name, and how
  // it's going: ringing on their phone, or their quick answer. Away from the app meanwhile, a
  // notification says when they answer or join.
  const [callee, setCallee] = useState<string | null>(null);
  const [calleePhoto, setCalleePhoto] = useState<string | null>(null);
  const [waitedLong, setWaitedLong] = useState(false);
  useEffect(() => {
    const code = call.info.room;
    if (code !== myCallCode()) {
      const who = loadRecent().find((p) => p.pair === code || p.room === code);
      setCallee(who?.name ?? null);
      setCalleePhoto(who?.photo ?? null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    setWaitedLong(false);
    if (s.phase !== "waiting") return;
    const timer = setTimeout(() => setWaitedLong(true), 15_000);
    return () => clearTimeout(timer);
  }, [s.phase]);
  const ring: RingState | null = s.ring;
  // Their phone didn't ring: whether a notification went to them instead (the socket message says
  // so, but lib/call.ts keeps only the state, so it is asked once). "unknown": couldn't ask.
  const [unreached, setUnreached] = useState<RingSent | "unknown" | null>(null);
  useEffect(() => {
    if (ring !== "unreached") return setUnreached(null);
    let live = true;
    const code = call.info.room;
    fetch(`/api/ring/state?room=${encodeURIComponent(code)}&seat=${encodeURIComponent(peerIdFor(code))}`)
      .then((r) => (r.ok ? (r.json() as Promise<{ state: RingState | "calling" | null; sent?: RingSent }>) : null))
      .then((r) => live && setUnreached(r?.sent ?? "unknown"))
      .catch(() => live && setUnreached("unknown"));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ring]);
  useEffect(() => {
    if (!callee || s.phase !== "waiting" || (s.ring !== "busy" && s.ring !== "soon")) return;
    void noteWhenHidden(t(s.ring === "busy" ? "ringBusy" : "ringSoon", { name: callee }), `/r/${call.info.room}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.ring]);
  const joinNoted = useRef(false);
  useEffect(() => {
    if (joinNoted.current || !s.participants.length) return;
    joinNoted.current = true;
    void noteWhenHidden(t("joinedNote", { name: s.participants[0].name }), `/r/${call.info.room}`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.participants.length]);
  // Our own room with each person (lib/pair.ts): remembered in Recent, followed for "waiting".
  const paired = useRef(new Set<string>());
  useEffect(() => {
    const me = myKey();
    for (const p of s.participants) {
      if (!p.connected || !p.key || !me || paired.current.has(p.id)) continue;
      paired.current.add(p.id);
      const name = p.name;
      void pairCode(me, p.key).then((code) => {
        notePair(name, code);
        if (pushPermission() === "granted") void followCards(t("waitingPush", { name: "{name}" }), { ask: false, extra: code });
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.participants]);
  useEffect(() => {
    for (const p of s.participants)
      if (p.connected && !met.current.has(p.id)) {
        met.current.set(p.id, p.name);
        noteCall(p.name, p.lang.speaks, call.info.room);
      }
    for (const p of s.participants)
      if (met.current.has(p.id) && photos.current.get(p.id) !== p.photo && (p.photo || photos.current.has(p.id))) {
        photos.current.set(p.id, p.photo);
        notePhoto(p.name, p.photo);
      }
  }, [s.participants]);
  useEffect(() => {
    const finish = () => {
      const st = latest.current;
      if (timed.current || !st.startedAt || !met.current.size) return;
      timed.current = true;
      noteTime([...met.current.values()], ((st.endedAt ?? Date.now()) - st.startedAt) / 1000);
    };
    if (s.phase === "ended") finish();
    window.addEventListener("pagehide", finish);
    return () => window.removeEventListener("pagehide", finish);
  }, [s.phase]);
  useEffect(
    () => () => {
      const st = latest.current;
      if (!timed.current && st.startedAt && met.current.size) noteTime([...met.current.values()], (Date.now() - st.startedAt) / 1000);
    },
    [],
  );
  const [videoLostAt, setVideoLostAt] = useState<number | null>(null);
  const [firstOwnAt, setFirstOwnAt] = useState<number | null>(null);
  const [prefs, setPrefs] = useState<CaptionPrefs>({ size: "m", box: false, style: "instant", focus: true, long: "room" });
  const [invite, setInvite] = useState(false);
  const [wide, setWide] = useState(false);

  const group = s.kind === "group";
  useEffect(() => {
    setPrefs(loadCaptionPrefs());
    setWide(window.matchMedia?.("(min-width: 760px)").matches ?? false);
  }, []);
  const changePrefs = (p: CaptionPrefs) => {
    setPrefs(p);
    saveCaptionPrefs(p);
    call.setCaptionStyle(p.style);
    call.setVoiceFocus(p.focus);
  };
  // Every finished line is written to this phone as the call goes (a recovery copy, or a kept
  // conversation for people who turned that on), so a dead battery, a crash, a reload or a closed
  // app loses nothing. A reload rejoins the same room: its lines carry on in the same conversation.
  const talkId = useRef("");
  const prior = useRef<SavedTalk | null>(null);
  useEffect(() => {
    talkId.current = callTalkId(call.info.room);
    void getTalk(talkId.current).then((t) => (prior.current = t));
  }, [call]);
  const talk = (): SavedTalk => {
    const lines = s.transcript
      .filter((l) => l.final && l.text && !l.media)
      .map((l) => ({ who: l.who, name: l.from ? s.names[l.from] : undefined, said: l.who === "me" ? l.text : l.other, read: l.who === "me" ? l.other : l.text, at: l.at }));
    const before = prior.current;
    return {
      id: talkId.current || `call-${call.info.room}-${s.startedAt ?? 0}`,
      kind: s.kind === "group" ? "group" : "pair",
      startedAt: Math.min(before?.startedAt ?? Infinity, s.startedAt ?? Date.now()),
      endedAt: s.endedAt ?? Date.now(),
      with: [...new Set([...(before?.with ?? []), ...Object.values(s.names).filter(Boolean)])],
      langs: [...new Set([call.info.lang.speaks, ...s.participants.map((p) => p.lang.speaks), ...(before?.langs ?? [])])].filter(Boolean),
      lines: mergeLines(before?.lines ?? [], lines),
    };
  };
  const talkRef = useRef(talk);
  talkRef.current = talk;
  const [storeFailed, setStoreFailed] = useState(false);
  const stash = (open: boolean): Promise<boolean> => {
    const t = talkRef.current();
    if (!t.lines.length) return Promise.resolve(false);
    touchCallTalk(call.info.room, t.id);
    return stashTalk(t, open).then((ok) => {
      setStoreFailed(!ok);
      return ok;
    });
  };
  const stashRef = useRef(stash);
  stashRef.current = stash;
  const finals = s.transcript.filter((l) => l.final).length + s.transcript.filter((l) => l.other).length;
  useEffect(() => {
    if (!finals) return;
    const id = setTimeout(() => void stashRef.current(s.phase !== "ended"), s.phase === "ended" ? 0 : 600);
    return () => clearTimeout(id);
  }, [finals, s.phase]);
  useEffect(() => {
    const now = () => void stashRef.current(true);
    const hidden = () => document.visibilityState !== "visible" && now();
    document.addEventListener("visibilitychange", hidden);
    window.addEventListener("pagehide", now);
    window.addEventListener("freeze", now);
    return () => {
      document.removeEventListener("visibilitychange", hidden);
      window.removeEventListener("pagehide", now);
      window.removeEventListener("freeze", now);
    };
  }, []);
  const save = () => {
    const names = { ...s.names };
    const text = transcriptText(s.transcript, names, t("you"), t("transcriptTitle"), { image: `[${t("mediaPhoto")}]`, video: `[${t("mediaVideo")}]` });
    saveTranscript(text, `transcript-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.txt`);
  };

  // Keyboard shortcuts (laptops): M mute, V camera, T chat, Esc close.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey || el?.closest("input, textarea, select")) return;
      const k = e.key.toLowerCase();
      if (k === "escape") {
        setTranscript(false);
        setInvite(false);
        setMore(false);
      } else if (k === "m") call.setMuted(!call.getState().muted);
      else if (k === "v" && !call.getState().audioOnly) call.setCamera(!call.getState().camOn);
      else if (k === "t") setTranscript((v) => !v);
      else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [call]);
  // A person tapped in a group's people strip stays on the main screen until tapped again (or gone).
  const stage: Participant | undefined = s.participants.find((p) => p.id === pinned) ?? s.participants.find((p) => p.id === s.activeId) ?? s.participants[0];
  useEffect(() => {
    if (pinned && !s.participants.some((p) => p.id === pinned)) setPinned(null);
  }, [pinned, s.participants]);
  // What More offers changed (the call connected or dropped, audio only on either side, the camera,
  // someone came or went, the chat or captions opened): it closes rather than show the old choices.
  useEffect(() => {
    setMore(false);
  }, [s.phase, s.audioOnly, s.camOn, s.noMic, s.participants.length, stage?.partnerAudioOnly, transcript, capsOpen, reportFor]);
  // Groups: the people strip gets out of the way after a few seconds; a tap on the picture brings it back.
  const [stripAt, setStripAt] = useState(() => Date.now());
  useEffect(() => {
    setStripAt(Date.now());
  }, [s.participants.length, s.phase]);
  // The name label and "Captions on" start their few seconds again whenever the call (re)connects
  // or someone else is on the main screen.
  useEffect(() => {
    if (s.phase === "connected") setLabelSince(Date.now());
  }, [s.phase, stage?.id]);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // Photos and videos count as seen while the messages are open.
  useEffect(() => {
    if (transcript && s.unreadMedia) call.markMediaSeen();
  }, [transcript, s.unreadMedia, call]);

  // The stage only shows video; each person's audio plays through their own <audio> below.
  useEffect(() => {
    const v = stageRef.current;
    if (!v) return;
    const stream = stage?.stream && !isNativeStream(stage.stream) ? stage.stream : null;
    if (v.srcObject !== stream) {
      v.srcObject = stream;
      if (stream) v.play().catch(() => {});
    }
  }, [stage?.stream]);


  useEffect(() => {
    if (s.phase === "connected") setConnectedAt((c) => c ?? Date.now());
    else setConnectedAt(null);
  }, [s.phase]);

  const stageVideoOk = !!stage?.videoOk;
  useEffect(() => {
    setVideoLostAt(stageVideoOk ? null : (v) => v ?? Date.now());
  }, [stageVideoOk, stage?.id]);

  useEffect(() => {
    if (s.ownLine && firstOwnAt === null) setFirstOwnAt(Date.now());
  }, [s.ownLine, firstOwnAt]);


  // Portrait video on a landscape screen (or the reverse) is shown whole instead of cropped.
  const updateFit = () => {
    const v = stageRef.current;
    if (!v || !v.videoWidth) return;
    const videoLandscape = v.videoWidth >= v.videoHeight;
    const screenLandscape = window.innerWidth >= window.innerHeight;
    setFit(videoLandscape === screenLandscape ? "cover" : "contain");
  };
  useEffect(() => {
    window.addEventListener("resize", updateFit);
    return () => window.removeEventListener("resize", updateFit);
  }, []);

  const onAudioBlocked = (id: string, isBlocked: boolean) =>
    setBlocked((prev) => {
      if (prev.has(id) === isBlocked) return prev;
      const next = new Set(prev);
      if (isBlocked) next.add(id);
      else next.delete(id);
      return next;
    });

  // They declined ("can't talk right now") or will call back, before anyone answered: like a phone,
  // say so for a moment, then back home on its own.
  const declinedNow = !group && !!callee && s.phase === "waiting" && !s.peerLeft && s.startedAt === null && (s.ring === "busy" || s.ring === "soon");
  useEffect(() => {
    if (!declinedNow) return;
    feel("end");
    const id = window.setTimeout(() => {
      try {
        call.cancel();
      } catch {}
      forgetLiveCall();
      // Replaced, so Back doesn't open the abandoned call again.
      window.location.replace("/");
    }, DECLINED_MS);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [declinedNow]);
  // Nobody answered in time (server/calling.ts stopped the ring on their phones too): this side
  // stops as well, and the whole screen says so with what to do instead (components/Calling.tsx).
  // Someone calling by link alone (no name to call) keeps waiting, as before.
  const noAnswer = !group && !!callee && s.startedAt === null && ring === "no-answer" && !s.participants.length;
  useEffect(() => {
    if (!noAnswer) return;
    try {
      call.cancel();
    } catch {}
    forgetLiveCall();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noAnswer]);

  if (s.phase === "ended") return <EndScreen call={call} s={s} talkId={talkRef.current().id} onStore={() => stash(false)} onSave={save} onRejoin={onRejoin} storeFailed={storeFailed} />;
  if (s.phase === "limit")
    return <LimitNotice />;
  if (s.phase === "unavailable")
    return (
      <Notice title={t("personUnavailable")}>
        <Link className="btn primary" href="/" replace>
          {t("backHome")}
        </Link>
      </Notice>
    );
  if (s.phase === "gone" || s.phase === "full" || s.phase === "replaced")
    return (
      <Notice title={s.phase === "gone" ? t("roomGone") : s.phase === "full" ? (group ? t("groupFull") : t("roomFull")) : t("replaced")}>
        <Link className="btn primary" href="/" replace>
          {t("startNew")}
        </Link>
      </Notice>
    );

  const connected = s.phase === "connected";
  // Nobody has answered yet (e.g. a call started by accident): ending just goes back home.
  const neverConnected = s.startedAt === null;
  // Always gets you home: even if something in the call has gone wrong, the page is replaced (and
  // left out of the way back, so Back doesn't open the abandoned call again).
  const goHome = () => {
    try {
      call.cancel();
    } catch {}
    forgetLiveCall();
    window.location.replace("/");
  };
  // Whether this call ever got through, by every sign there is: once it has, End always shows the
  // end screen (Call again, the conversation, Done), never straight home.
  if (s.startedAt !== null || connected || s.participants.some((p) => p.connected) || s.transcript.some((l) => l.final && l.text)) talkedRef.current = true;
  const end = () => {
    const talked = talkedRef.current;
    try {
      call.note("hangup", { engine: call.native ? "native" : "web", started: s.startedAt !== null, talked, phase: s.phase, people: s.participants.length, to: talked ? "end" : "home" });
    } catch {}
    if (!talked) return goHome();
    try {
      call.leave();
    } catch (e) {
      // The last resort, and never a silent one: this is how End once skipped the end screen for
      // weeks without anyone being told why (the app's bridge threw inside leave).
      try {
        reportError(`end: ${e instanceof Error ? e.message : String(e)}`, e instanceof Error ? e.stack : undefined);
      } catch {}
      goHome();
    }
  };
  // Their page went away mid-call (most often a reload): their seat is kept for a moment
  // (server/rooms.ts RELOAD_GRACE_MS) while they come back.
  const returning = s.participants.find((p) => p.linkDown === "reloading");
  const status =
    s.phase === "waiting"
      ? s.peerLeft
        ? t("leftCall", { name: s.peerLeft })
        : group
          ? t("waitingGroup")
          : callee
            ? t(ring === "busy" ? "ringBusy" : ring === "soon" ? "ringSoon" : ring === "ringing" || ring === "seen" ? "ringingName" : "callingName", { name: callee })
            : t("waiting")
      : s.phase === "joining" || s.phase === "connecting"
        ? s.reconnecting
          ? t("reconnecting")
          : returning
            ? t("peerReconnecting", { name: returning.name })
            : t("connecting")
        : null;

  // Calling a person by name (not waiting with a link to send), and whether they answered "not now".
  const calling = s.phase === "waiting" && !s.peerLeft && !group && !!callee;
  const answeredAway = s.ring === "busy" || s.ring === "soon";
  // They declined ("can't talk right now") or will call back: like a phone, say so, then back home.
  const declined = calling && answeredAway && neverConnected;
  // Calling someone by name, until they answer: the calling screen, like a phone (components/Calling.tsx).
  const callingLook =
    !group && !!callee && neverConnected && !declined && !noAnswer && (s.phase === "joining" || s.phase === "connecting" || (s.phase === "waiting" && !s.peerLeft));

  // What to show instead of the stage video, if anything.
  const settled = connectedAt !== null && now - connectedAt > NO_VIDEO_GRACE_MS;
  const stageAudioOnly = s.audioOnly || !!stage?.partnerAudioOnly;
  const placeholder: string | null =
    !connected || !stage
      ? null
      : group && !stageAudioOnly
        ? stage.videoOk
          ? null
          : "" // group: their avatar and name until their video is actually arriving
        : stage.linkDown === "reloading" && !group
        ? t("peerReconnecting", { name: stage.name }) // their page went away (a reload): on their way back
        : stage.bg && !stage.away && !group
        ? t("isOnVoice", { name: stage.name }) // their picture (or initials), and why there is no video
        : stageAudioOnly
        ? s.audioOnly
          ? t("youAreAudioOnly") // said as yours, with how to get video back (it was read as theirs)
          : s.camOn
            ? "" // theirs: the line at the top says so
            : t("theyAreAudioOnly")
        : stage.remoteCam === false
          ? group
            ? ""
            : t("theirCameraOff")
          : settled && !stage.videoOk && videoLostAt !== null && now - videoLostAt > NO_VIDEO_GRACE_MS
            ? group
              ? ""
              : t("videoNotArriving")
            : null;

  // My connection to the server is coming back while the call itself carries on: no captions meanwhile.
  const ccState = connected && s.reconnecting ? "paused" : worst([s.captionStatus, s.myCaptionStatus]);
  const showOwn = connected && s.ownLine && now - s.ownLine.at < OWN_LINE_MS;
  // Your own recent sentences, for the scrollable "You" panel.
  const ownLines = s.transcript.filter((l) => l.who === "me" && l.text.trim()).slice(-80);
  const showOwnHint = showOwn && firstOwnAt !== null && now - firstOwnAt < 8000;
  const names = Object.fromEntries(s.participants.map((p) => [p.id, p.name]));
  const anySpeaking = s.participants.some((p) => p.speaking);

  const blockedSteps = (() => {
    if (!s.problems.includes("mic-blocked") && !s.problems.includes("camera-blocked")) return "";
    const env = detectEnv();
    return env.nativeApp ? t("deniedApp") : env.ios ? t("deniedIos") : env.android ? t("deniedAndroid") : t("deniedDesktop");
  })();
  const banners: { key: string; text: string; tone: "warn" | "info"; actions?: ReactNode }[] = [];
  if (connected) {
    for (const p of s.problems) {
      if (p === "free-out") banners.push({ key: p, tone: "info", text: t("freeOut") });
      if (p === "weak-network")
        banners.push({
          key: p,
          tone: "warn",
          text: t("weakNetwork"),
          actions: (
            <>
              <button className="btn small primary" onClick={() => call.setAudioOnly(true)}>
                {t("goAudioOnly")}
              </button>
              <button className="btn small" onClick={() => call.dismissProblem("weak-network")}>
                {t("notNow")}
              </button>
            </>
          ),
        });
      if (p === "they-cant-see-you")
        banners.push({
          key: p,
          tone: "warn",
          text: t("theyCantSeeYou"),
          actions: (
            <button className="btn small primary" onClick={() => call.fixVideo()}>
              {t("fixVideo")}
            </button>
          ),
        });
      if (p === "they-cant-hear-you") banners.push({ key: p, tone: "warn", text: t("theyCantHearYou") });
      if (p === "mic-blocked" || p === "camera-blocked")
        banners.push({
          key: p,
          tone: "warn",
          text: `${p === "mic-blocked" ? t("micBlocked") : t("cameraBlocked")} ${blockedSteps}`,
          actions: (
            <button className="btn small" onClick={() => call.dismissProblem(p)}>
              {t("notNow")}
            </button>
          ),
        });
      if (p === "camera-failed")
        banners.push({
          key: p,
          tone: "warn",
          text: t("cameraFailed"),
          actions: (
            <>
              <button className="btn small primary" onClick={() => call.setCamera(true)}>
                {t("retry")}
              </button>
              <button className="btn small" onClick={() => call.dismissProblem("camera-failed")}>
                {t("notNow")}
              </button>
            </>
          ),
        });
    }
    for (const p of s.participants.filter((x) => x.failed))
      banners.push({
        key: `failed-${p.id}`,
        tone: "warn",
        text: t("couldntReach", { name: p.name }),
        actions: (
          <button className="btn small primary" onClick={() => call.retry()}>
            {t("retry")}
          </button>
        ),
      });
    if (!group && stage?.partnerAudioOnly && s.camOn) banners.push({ key: "partner-audio", tone: "info", text: t("theyAreAudioOnly") });
    for (const p of s.participants) if (p.away) banners.push({ key: `away-${p.id}`, tone: "info", text: t("isAway", { name: p.name }) });
    // In another app but still on the line. One-to-one, that is said under their picture; in a group, here.
    for (const p of s.participants) if (p.bg && !p.away && (group || p.id !== stage?.id)) banners.push({ key: `bg-${p.id}`, tone: "info", text: t("isOnVoice", { name: p.name }) });
    for (const p of s.participants) if (p.noMic && !p.away) banners.push({ key: `nomic-${p.id}`, tone: "info", text: t("peerNoMic", { name: p.name }) });
    // A photo or video just arrived: say who from, with a way to see it (the Text button keeps a count).
    const lastMedia = [...s.transcript].reverse().find((l) => l.media && l.who === "them");
    if (s.unreadMedia && lastMedia && now - lastMedia.at < 8000)
      banners.push({
        key: `media-${lastMedia.id}`,
        tone: "info",
        text: t("mediaArrived", { name: (lastMedia.from && names[lastMedia.from]) || "" }),
        actions: (
          <button className="btn small primary" onClick={() => setTranscript(true)}>
            {t("mediaView")}
          </button>
        ),
      });
    if (ccState !== "ok")
      banners.push({ key: "cc", tone: "warn", text: ccState === "paused" ? t("captionsPaused") : t("captionsUnavailable") });
    // Their connection to the server is down: the video may carry on, their captions can't. (One
    // to one, "reconnecting" is said under their picture instead.)
    for (const p of s.participants)
      if (p.linkDown && (group || p.linkDown === "paused" || p.id !== stage?.id))
        banners.push({ key: `link-${p.id}`, tone: "info", text: p.linkDown === "reloading" ? t("peerReconnecting", { name: p.name }) : t("peerCaptionsPaused", { name: p.name }) });
    if (s.noMic) {
      if (!s.problems.includes("mic-blocked")) banners.push({ key: "nomic", tone: "info", text: t("micOffTap") });
    } else if (s.muted) banners.push({ key: "muted", tone: "info", text: t("muted") });
  } else {
    // Waiting or connecting: a Mic or Camera tap that the phone refuses still says why.
    for (const p of s.problems) {
      if (p === "mic-blocked" || p === "camera-blocked")
        banners.push({
          key: p,
          tone: "warn",
          text: `${p === "mic-blocked" ? t("micBlocked") : t("cameraBlocked")} ${blockedSteps}`,
          actions: (
            <button className="btn small" onClick={() => call.dismissProblem(p)}>
              {t("notNow")}
            </button>
          ),
        });
      if (p === "camera-failed")
        banners.push({
          key: p,
          tone: "warn",
          text: t("cameraFailed"),
          actions: (
            <button className="btn small" onClick={() => call.dismissProblem("camera-failed")}>
              {t("notNow")}
            </button>
          ),
        });
    }
  }
  // Groups: the people strip shows for a few seconds after anything changes, then a tap brings it back.
  const stripShown = now - stripAt < STRIP_MS;

  return (
    <main
      className={`call ${group ? "group" : ""} ${prefs.box ? "cap-box" : ""} ${callingLook ? "calling-on" : ""}`}
      // The size picked (the stylesheet keeps it smaller on a phone on its side).
      style={{ ["--cap-pick" as string]: CAPTION_SIZES[prefs.size] }}
      // A tap on the picture brings back the people strip (groups).
      onClick={() => group && setStripAt(Date.now())}
    >
      {/* They declined, or will call back: the whole screen says so, like a phone, then home. Their
          own answer is the message: no "Call ended" over a "will call you back soon". */}
      {declined && callee && typeof document !== "undefined" && createPortal(
        <div className="declined-screen" role="alertdialog" aria-modal="true" aria-label={t(s.ring === "busy" ? "ringBusy" : "ringSoon", { name: callee })}>
          <Avatar className="avatar declined-av" photo={calleePhoto} fallback={initials(callee)} style={{ background: colorFor(callee) }} />
          <h2>{callee}</h2>
          <p>{t(s.ring === "busy" ? "ringBusy" : "ringSoon", { name: callee })}</p>
          <button className="btn secondary declined-home" onClick={goHome}>
            {t("backHome")}
          </button>
        </div>,
        document.body,
      )}
      {noAnswer && callee && <NoAnswer room={call.info.room} name={callee} photo={calleePhoto} shareUrl={shareUrl} />}
      {callingLook && callee && (
        <Calling
          room={call.info.room}
          s={s}
          name={callee}
          photo={calleePhoto}
          unreached={unreached}
          waitedLong={waitedLong}
          shareUrl={shareUrl}
          onMute={() => call.setMuted(!s.muted)}
          onCamera={() => call.setCamera(!s.camOn)}
          onEnd={goHome}
        />
      )}
      {call.native ? (
        <NativeVideo
          stream={placeholder === null ? stage?.stream : null}
          className={`remote ${placeholder !== null ? "hidden-video" : ""}`}
          fit={fit}
          onSize={(w, h) => setFit((w >= h) === (window.innerWidth >= window.innerHeight) ? "cover" : "contain")}
        />
      ) : (
        <video
          ref={stageRef}
          className={`remote ${placeholder !== null ? "hidden-video" : ""}`}
          style={{ objectFit: fit }}
          autoPlay
          playsInline
          muted
          onLoadedMetadata={updateFit}
          onResize={updateFit}
        />
      )}
      {/* In the iPhone app the app itself plays the call's sound (the phone's call system). */}
      {!call.native &&
        s.participants.map((p) => <RemoteAudio key={p.id} stream={p.stream} muted={!call.audible(p)} onBlocked={(b) => onAudioBlocked(p.id, b)} />)}

      {placeholder !== null && stage && (
        <div className="no-video">
          {group || stage.photo || stage.bg || stage.linkDown ? (
            <Avatar className={`avatar big ${stage.speaking ? "speaking" : ""}`} photo={stage.photo} fallback={initials(stage.name)} />
          ) : (
            <div className="no-video-icon" aria-hidden="true">
              {stageAudioOnly ? <AudioOnlyIcon size={44} /> : <CameraIcon off size={44} />}
            </div>
          )}
          {/* Just their name: reporting or blocking them is under More, out of reach of a stray tap. */}
          {stage.name && (
            <p className="stage-name" dir="auto">
              {stage.name} {stage.muted && <MicOffBadge name={stage.name} />}
            </p>
          )}
          {placeholder && <p>{placeholder}</p>}
        </div>
      )}
      {connected && stage?.name && placeholder === null && (
        <span className={`stage-label ${now - labelSince > 5000 && !stage.muted ? "quiet" : ""}`} dir="auto">
          {stage.name} {stage.muted && <MicOffBadge name={stage.name} />}
        </span>
      )}

      {status && !declined && !callingLook && !noAnswer && (
        <div className="call-status">
          {!(calling && answeredAway) && <div className="spinner" aria-hidden="true" />}
          <p>{status}</p>
          {s.phase === "waiting" && !calling && <ShareLink url={shareUrl} qr={group || wide} />}
          {calling && !s.ring && waitedLong && (
            <>
              <p className="muted small ring-hint">{t("ringNoAnswer", { name: callee ?? "" })}</p>
              <ShareLink url={shareUrl} compact />
            </>
          )}
          {/* Nothing rang on their side: say so plainly, and what went instead. */}
          {calling && ring === "unreached" && unreached && (
            <>
              <p className="muted small ring-hint" role="status">
                {unreached === "notification" ? t("ringUnreachedSent") : unreached === "none" ? t("ringUnreachedNone") : t("ringNoAnswer", { name: callee ?? "" })}
              </p>
              {(unreached !== "notification" || waitedLong) && <ShareLink url={shareUrl} compact />}
            </>
          )}
          {s.phase === "waiting" && neverConnected && (
            <button className="btn secondary cancel-wait" onClick={goHome}>
              {t(declined ? "backHome" : "cancelCall")}
            </button>
          )}
        </div>
      )}

      {s.phase === "failed" && (
        <div className="call-status" onClick={(e) => e.stopPropagation()}>
          <h2>{t("cantConnect")}</h2>
          <p className="muted">{t("cantConnectHint")}</p>
          <button className="btn primary" onClick={() => call.retry()}>
            {t("retry")}
          </button>
          {!s.audioOnly && (
            <button
              className="btn"
              onClick={async () => {
                await call.setAudioOnly(true);
                call.retry();
              }}
            >
              {t("tryAudioOnly")}
            </button>
          )}
          <ShareLink url={shareUrl} compact />
        </div>
      )}

      {blocked.size > 0 && connected && (
        <button
          className="tap-sound"
          onClick={(e) => {
            e.stopPropagation();
            document.querySelectorAll<HTMLAudioElement>("audio.remote-audio").forEach((a) => a.play().catch(() => {}));
            setBlocked(new Set());
          }}
        >
          {t("tapForSound")}
        </button>
      )}

      <div className="top-stack">
        <div className="topbar" onClick={(e) => e.stopPropagation()}>
          <div className="pills">
            <div className="pills-l">
            {/* What the captions are doing; a tap opens their settings (as More > Captions). */}
            {(() => {
              const said = ccState === "ok" ? t("captionsOn") : ccState === "paused" ? t("captionsPaused") : t("captionsUnavailable");
              return (
                <button className={`cc-pill ${ccState} ${ccState === "ok" && now - labelSince > 6000 ? "quiet" : ""}`} onClick={() => setCapsOpen(true)} aria-label={`${said}, ${t("captionSettings")}`}>
                  <span className="dot" />
                  {said}
                </button>
              );
            })()}
            {/* "I'm in the same room" is on: always visible, in green, and a tap opens where it's changed. */}
            {s.inRoom && (
              <button className="cc-pill room-on" onClick={() => setMore(true)} aria-label={t("sameRoomQuiet")} title={t("sameRoomQuiet")}>
                <span className="dot" />
                {!group && stage && !stage.inRoom ? t("sameRoomWaiting", { name: stage.name }) : t("sameRoomPill")}
              </button>
            )}
            </div>
            {/* How long the call has run: small, faint and still, centred under the buttons. */}
            {s.startedAt !== null && (
              <span className="call-time" role="timer" aria-label={t("callLength")}>
                {clock(now - s.startedAt)}
              </span>
            )}
          </div>
          <div className="controls">
            <Ctrl label={t("lblMic")} title={s.muted ? t("unmute") : t("mute")} danger={s.muted} active={s.meSpeaking && !s.muted} onClick={() => call.setMuted(!s.muted)}>
              <MicIcon off={s.muted} />
            </Ctrl>
            {/* Second slot: the camera. On audio only it stays the camera, crossed out, and turns video back on. */}
            {!s.audioOnly ? (
              <Ctrl label={t("lblCamera")} title={s.camOn ? t("cameraOff") : t("cameraOn")} danger={!s.camOn} onClick={() => call.setCamera(!s.camOn)}>
                <CameraIcon off={!s.camOn} />
              </Ctrl>
            ) : (
              <Ctrl label={t("lblCamera")} title={t("goVideo")} danger onClick={() => call.setAudioOnly(false)}>
                <CameraIcon off />
              </Ctrl>
            )}
            <Ctrl label={t("lblText")} title={t("showTranscript")} badge={s.unreadMedia} onClick={() => setTranscript(true)}>
              <TextIcon />
            </Ctrl>
            {/* Things changed once or rarely live under More, so five buttons fit in one row
                with their labels on one line in every language. */}
            <Ctrl label={t("lblMore")} title={t("moreTitle")} green={s.inRoom} expanded={more} btnRef={moreBtn} onClick={() => setMore((v) => !v)}>
              <MoreIcon />
            </Ctrl>
            <Ctrl label={t("lblEnd")} title={t("endCall")} danger onClick={end}>
              <HangupIcon />
            </Ctrl>
          </div>
          {more && (
            <div className="more-menu" role="menu" ref={moreMenu}>
              {!s.audioOnly && (
                <button
                  role="menuitem"
                  aria-label={t("goAudioOnly")}
                  onClick={() => {
                    call.setAudioOnly(true);
                    setMore(false);
                  }}
                >
                  <AudioOnlyIcon />
                  <span>{t("lblAudioOnly")}</span>
                </button>
              )}
              <button
                role="menuitemcheckbox"
                aria-checked={s.inRoom}
                className={s.inRoom ? "on" : ""}
                onClick={() => {
                  call.setInRoom(!s.inRoom);
                  setMore(false);
                }}
              >
                <RoomIcon />
                <span>
                  {t("inRoomLabel")}
                  <small>{s.inRoom && s.participants.some((p) => p.inRoom) ? t("sameRoomQuiet") : t("inRoomHint")}</small>
                </span>
                <i className="more-check" aria-hidden="true">
                  {s.inRoom ? "✓" : ""}
                </i>
              </button>
              <button
                role="menuitem"
                onClick={() => {
                  setCapsOpen(true);
                  setMore(false);
                }}
              >
                <CaptionsIcon />
                <span>
                  {t("lblCaptions")}
                  <small>{t("captionsMenuHint")}</small>
                </span>
              </button>
              {/* The iPhone's own Mic Mode panel: it only opens while the microphone is in use, as now. */}
              {hasMicModes() && !s.noMic && (
                <button
                  role="menuitem"
                  onClick={() => {
                    void showMicModes();
                    setMore(false);
                  }}
                >
                  <IsolationIcon />
                  <span>
                    {t("voiceIsolation")}
                    <small>{t("voiceIsolationHint")}</small>
                  </span>
                </button>
              )}
              {/* Reporting or blocking: only from here (and a long press on a group's tile), never a stray tap. */}
              {(group ? s.participants : stage ? [stage] : [])
                .filter((p) => p.name)
                .map((p) => (
                  <button
                    key={p.id}
                    role="menuitem"
                    className="more-report"
                    onClick={() => {
                      setReportFor({ name: p.name, seat: p.id });
                      setMore(false);
                    }}
                  >
                    <FlagIcon />
                    <span>{t("reportBlockTitle", { name: p.name })}</span>
                  </button>
                ))}
            </div>
          )}
        </div>

        {/* Groups: who is in the call (with how many), for a few seconds; a tap on the picture brings it back.
            A tap on someone puts them on the main screen (again: back to whoever talks); a long press
            reports or blocks them. */}
        {group && s.participants.length > 0 && (
          <div className={`people ${stripShown ? "" : "tucked"}`} inert={!stripShown} onClick={(e) => e.stopPropagation()} onPointerDown={() => setStripAt(Date.now())}>
            <div className="people-count" role="status" aria-label={t("peopleCount", { n: String(s.participants.length + 1) })}>
              <b aria-hidden="true">{s.participants.length + 1}</b>
              <span aria-hidden="true">{t("inCallLabel")}</span>
            </div>
            {s.participants.map((p) => (
              <PersonTile
                key={p.id}
                p={p}
                active={p.id === stage?.id}
                pinned={p.id === pinned}
                showVideo={!s.audioOnly && p.videoOk && s.participants.length < 4}
                label={t(p.id === pinned ? "unpinPerson" : "pinPerson", { name: p.name })}
                onTap={() => setPinned((x) => (x === p.id ? null : p.id))}
                onLong={() => setReportFor({ name: p.name, seat: p.id })}
              />
            ))}
            {s.participants.length + 1 < s.max && (
              <button className="person invite-tile" onClick={() => setInvite(true)} aria-label={t("inviteMore")}>
                <span className="avatar">+</span>
                <span className="person-name">{t("lblInvite")}</span>
              </button>
            )}
          </div>
        )}

        {connected && !group && <SameRoomPrompt call={call} them={stage} mine={s.inRoom} />}

        {(banners.length > 0 || (connected && ownLines.length > 0)) && (
          <div className="banners" onClick={(e) => e.stopPropagation()}>
            {banners.map((b) => (
              <div key={b.key} className={`banner ${b.tone}`}>
                <p>{b.text}</p>
                {b.actions && <div className="banner-actions">{b.actions}</div>}
              </div>
            ))}
            {connected && (
              <OwnWords
                lines={ownLines}
                lastAt={s.ownLine?.at ?? null}
                speaking={s.meSpeaking && !s.muted}
                hint={!!showOwnHint}
              />
            )}
          </div>
        )}
      </div>

      {s.camOn && s.selfVideo && !callingLook && (
        <SelfView
          stream={s.selfVideo}
          mirror={facingMirror(s)}
          low={s.phase === "waiting"}
          mode={selfMode}
          onMode={setSelfMode}
          onFlip={s.canSwitchCamera ? () => void call.switchCamera() : undefined}
          flipLabel={t("switchCamera")}
          sizeLabel={t("selfSize")}
        />
      )}

      {connected && !group && stage?.muted && stage.name && <PeerMutedLine name={stage.name} />}
      {prefs.long === "room" ? (
        <CaptionBox captions={s.captions} names={names} lang={call.info.lang.reads} speaking={connected && anySpeaking} whole />
      ) : (
        <Captions captions={s.captions} names={names} lang={call.info.lang.reads} speaking={connected && anySpeaking} onEarlier={() => setTranscript(true)} />
      )}

      {reportFor && (
        <ReportSheet
          name={reportFor.name}
          room={call.info.room}
          seat={reportFor.seat}
          endsCall={!group}
          onClose={() => setReportFor(null)}
          onBlocked={() => {
            setReportFor(null);
            // One-to-one: blocking them ends the call. In a group you stay with the others.
            if (!group) end();
          }}
        />
      )}
      {transcript && (
        <Transcript
          lines={s.transcript}
          names={s.names}
          onSave={save}
          onClose={() => setTranscript(false)}
          onReport={(id) => call.report(id)}
          onType={(text) => call.sendTyped(text)}
          onMedia={(file) => call.sendMedia(file)}
          // The video stays in view over the chat: whoever is on the main screen (their picture when
          // there is no video, as there), and your own camera when it is on.
          pip={{
            them: connected && stage ? { stream: stage.stream, video: placeholder === null, name: stage.name, photo: stage.photo, speaking: stage.speaking, showName: group } : null,
            self: s.camOn && s.selfVideo ? { stream: s.selfVideo, mirror: facingMirror(s) } : null,
          }}
        />
      )}
      {capsOpen && <CaptionsSheet prefs={prefs} onPrefs={changePrefs} onClose={() => setCapsOpen(false)} />}
      {invite && (
        <div className="sheet invite-sheet" role="dialog" aria-modal="true" aria-label={t("inviteMore")} onClick={(e) => e.stopPropagation()}>
          <header className="sheet-head">
            <h2>{t("inviteMore")}</h2>
            <button className="btn small" autoFocus onClick={() => setInvite(false)}>
              {t("close")}
            </button>
          </header>
          <div className="sheet-body center-body">
            <ShareLink url={shareUrl} qr />
          </div>
        </div>
      )}
    </main>
  );
}

/** One person's audio. Muted (not played) when we're both in the same room. */
function RemoteAudio({ stream, muted, onBlocked }: { stream: MediaStream | null; muted: boolean; onBlocked: (blocked: boolean) => void }) {
  const ref = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const a = ref.current;
    if (!a) return;
    if (a.srcObject !== stream) a.srcObject = stream;
    a.muted = muted;
    if (stream && !muted) a.play().then(() => onBlocked(false), () => onBlocked(true));
  }, [stream, muted]);
  return <audio ref={ref} className="remote-audio" autoPlay />;
}

/** One person in a group's strip: a tap puts them on the main screen (or back), a long press reports or blocks them. */
function PersonTile({ p, active, pinned, showVideo, label, onTap, onLong }: { p: Participant; active: boolean; pinned: boolean; showVideo: boolean; label: string; onTap: () => void; onLong: () => void }) {
  const press = useLongPress(onLong, onTap);
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const v = ref.current;
    if (v && !isNativeStream(p.stream) && v.srcObject !== p.stream) {
      v.srcObject = p.stream;
      v.play().catch(() => {});
    }
  }, [p.stream, showVideo]);
  return (
    <div
      className={`person ${p.speaking ? "speaking" : ""} ${active ? "active" : ""} ${pinned ? "pinned" : ""} ${p.connected ? "" : "pending"}`}
      title={p.name}
      role="button"
      aria-label={label}
      aria-pressed={pinned}
      tabIndex={0}
      {...press}
      onKeyDown={(e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        onTap();
      }}
    >
      {showVideo && p.stream ? (
        <div className="avatar">
          {isNativeStream(p.stream) ? <NativeVideo stream={p.stream} className="avatar-video" /> : <video ref={ref} autoPlay playsInline muted />}
        </div>
      ) : (
        <Avatar photo={p.photo} fallback={initials(p.name)} />
      )}
      <span className="person-name" dir="auto">
        {p.muted && <MicOffBadge name={p.name} />}
        {p.name}
      </span>
      <span className="person-lang">{langInfo(p.lang.speaks).native}</span>
    </div>
  );
}

function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "?") + (parts.length > 1 ? parts.at(-1)![0] : "")).toUpperCase();
}

/** Mirror the front camera only, like a mirror; the back camera shows the world as it is. */
function facingMirror(s: CallState) {
  const settings = s.selfVideo?.getVideoTracks()[0]?.getSettings();
  return settings?.facingMode === "environment" ? "" : "mirror";
}

function Ctrl({
  label,
  title,
  danger,
  active,
  green,
  badge,
  expanded,
  btnRef,
  onClick,
  children,
}: {
  label: string;
  title: string;
  danger?: boolean;
  active?: boolean;
  /** Something under it is on (More: "I'm in the same room"): the button in green. */
  green?: boolean;
  /** A count on the button (new photos and videos on Text). */
  badge?: number;
  /** A button that opens a menu (More): whether it is open. */
  expanded?: boolean;
  btnRef?: RefObject<HTMLButtonElement | null>;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button ref={btnRef} className={`ctrl ${danger ? "danger" : ""} ${active ? "active" : ""} ${green ? "green" : ""}`} aria-label={title} title={title} aria-haspopup={expanded !== undefined ? "menu" : undefined} aria-expanded={expanded} onClick={onClick}>
      <span className="round">
        {children}
        {!!badge && <span className="badge">{badge}</span>}
      </span>
      <span className="ctrl-label">{label}</span>
    </button>
  );
}

const svg = { fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };

function MicIcon({ off }: { off: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" {...svg} aria-hidden="true">
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
      {off && <path d="M4 4l16 16" />}
    </svg>
  );
}
function CameraIcon({ off, size = 22 }: { off: boolean; size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} {...svg} aria-hidden="true">
      <rect x="3" y="6" width="13" height="12" rx="2" />
      <path d="M16 10l5-3v10l-5-3" />
      {off && <path d="M3 3l18 18" />}
    </svg>
  );
}
function MoreIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="2" />
      <circle cx="12" cy="12" r="2" />
      <circle cx="19" cy="12" r="2" />
    </svg>
  );
}

/** 4:07, or 1:04:07 once past the hour. */
function clock(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), ss = String(sec % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}
function AudioOnlyIcon({ size = 22 }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} {...svg} aria-hidden="true">
      <path d="M4 14v-2a8 8 0 0 1 16 0v2" />
      <rect x="3" y="14" width="4" height="6" rx="1.5" />
      <rect x="17" y="14" width="4" height="6" rx="1.5" />
    </svg>
  );
}
/** Captions: a box with two lines of words along its bottom. */
function CaptionsIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" {...svg} aria-hidden="true">
      <rect x="3" y="5" width="18" height="14" rx="3" />
      <path d="M7 12.5h3.5M13 12.5h4M7 15.5h10" />
    </svg>
  );
}
function TextIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" {...svg} aria-hidden="true">
      <rect x="3" y="5" width="18" height="14" rx="3" />
      <path d="M7 10h4M13 10h4M7 14h10" />
    </svg>
  );
}
function RoomIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" {...svg} aria-hidden="true">
      <path d="M3 10l9-6 9 6v10H3z" />
      <circle cx="9" cy="14" r="1.6" />
      <circle cx="15" cy="14" r="1.6" />
    </svg>
  );
}
function HangupIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor" aria-hidden="true">
      <path d="M12 9c-3.2 0-6.2.9-8.6 2.6-.6.4-.8 1.2-.5 1.9l1.1 2.1c.3.6 1 .9 1.7.7l3-1c.5-.2.9-.7.9-1.3v-1.6a12 12 0 0 1 4.8 0V14c0 .6.4 1.1.9 1.3l3 1c.7.2 1.4-.1 1.7-.7l1.1-2.1c.3-.7.1-1.5-.5-1.9A15 15 0 0 0 12 9z" />
    </svg>
  );
}

function FlagIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 21V4M5 4h11l-2 4 2 4H5" />
    </svg>
  );
}

/** A microphone with the noise around it cut away. */
function IsolationIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M6 11a6 6 0 0 0 12 0M12 17v3.5M3 8v6M21 8v6" />
    </svg>
  );
}
