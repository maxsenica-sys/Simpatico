"use client";
/**
 * Calling someone, like a phone does it (components/CallScreen.tsx shows these while nobody has
 * answered yet):
 *  - CallPrep: the moment between the Call (or Accept) tap and the call starting, while the camera
 *    starts: who, and "Calling…" or "Connecting…";
 *  - Calling: their picture large in their colour, their name, "Calling…" then "Ringing…", my own
 *    camera behind, Mic, Camera and one red End. When their phone can't be reached: says so, with
 *    the link to send them and "Ask if they're free" instead;
 *  - NoAnswer: nobody answered in time (the ring stopped on their phones): a message with the
 *    link, "Ask if they're free", or back home.
 */
import { createPortal } from "react-dom";
import { useEffect, useRef, useState } from "react";
import { loadStrings } from "@/i18n";
import type { CallState } from "@/lib/call";
import { sendAsk, type AskResult } from "@/lib/ask";
import { feel } from "@/lib/haptics";
import { useT } from "@/lib/i18n";
import { canShareLink, shareLink } from "@/lib/native";
import { loadProfile } from "@/lib/profile";
import { loadRecent, type RecentPerson } from "@/lib/recent";
import { baseLang } from "@/shared/lang";
import type { JoinHow } from "@/lib/joinNow";
import { Avatar } from "./Avatar";
import { NativeVideo, isNativeStream } from "./NativeVideo";
import { colorFor } from "./Recent";

/** The person a room is with: our own room with them, or their call card. */
export function personFor(room: string): RecentPerson | null {
  return loadRecent().find((p) => p.pair === room || p.room === room) ?? null;
}

function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "?") + (parts.length > 1 ? parts.at(-1)![0] : "")).toUpperCase();
}

/** Always gets you home, and leaves this room out of the way back (Back goes home, not into it). */
function home() {
  window.location.replace("/");
}

/** Their picture, large, in the colour they have everywhere else. */
function Who({ name, photo, status, quiet }: { name: string; photo?: string | null; status: string; quiet?: boolean }) {
  return (
    <div className="calling-who">
      <Avatar className={`avatar calling-av ${quiet ? "still" : ""}`} photo={photo} fallback={initials(name)} style={{ background: colorFor(name) }} />
      <h1 dir="auto">{name}</h1>
      <p className="calling-status" role="status">
        {status}
      </p>
    </div>
  );
}

/** Between the tap and the call: who it is, while the camera starts. */
export function CallPrep({ room, how }: { room: string; how: JoinHow }) {
  const t = useT();
  const [person, setPerson] = useState<RecentPerson | null | undefined>(undefined);
  useEffect(() => setPerson(personFor(room)), [room]);
  if (person === undefined) return <div className="boot" />;
  return (
    <main className="calling prep">
      <div className="calling-shade" aria-hidden="true" />
      {person ? <Who name={person.name} photo={person.photo} status={how === "call" ? t("callingShort") : t("connecting")} /> : <div className="calling-who"><p className="calling-status" role="status">{t("connecting")}</p></div>}
      <div className="calling-actions">
        <div className="calling-row">
          <EndButton onClick={home} />
        </div>
      </div>
    </main>
  );
}

/**
 * The calling screen. `unreached`: their phone didn't ring, and whether a notification went
 * instead. `waitedLong`: no sign of it ringing for a while.
 */
export function Calling({
  room,
  s,
  name,
  photo,
  unreached,
  waitedLong,
  shareUrl,
  onMute,
  onCamera,
  onEnd,
}: {
  room: string;
  s: CallState;
  name: string;
  photo: string | null;
  unreached: "notification" | "none" | "unknown" | null;
  waitedLong: boolean;
  shareUrl: string;
  onMute: () => void;
  onCamera: () => void;
  onEnd: () => void;
}) {
  const t = useT();
  const [person, setPerson] = useState<RecentPerson | null>(null);
  useEffect(() => setPerson(personFor(room)), [room]);
  const ring = s.ring;
  // Nothing could ring their phone, and nothing was sent instead.
  const gone = s.phase === "waiting" && ring === "unreached" && unreached !== null && unreached !== "notification";
  const status =
    s.phase !== "waiting" ? t("connecting") : gone ? t("notReachable", { name }) : ring === "ringing" || ring === "seen" ? t("ringingName") : t("callingShort");
  // A hint under it, once there is something to say.
  const hint = s.phase !== "waiting" || gone ? null : ring === "unreached" && unreached === "notification" ? t("ringUnreachedSent") : !ring && waitedLong ? t("ringNoAnswer", { name }) : null;
  const offerLink = s.phase === "waiting" && (gone || !!hint);
  return (
    <div className={`calling ${gone ? "gone" : ""}`}>
      {s.camOn && s.selfVideo ? <SelfBehind stream={s.selfVideo} /> : null}
      <div className="calling-shade" aria-hidden="true" />
      <Who name={name} photo={photo ?? person?.photo} status={status} quiet={gone} />
      {hint && <p className="calling-hint">{hint}</p>}
      <div className="calling-actions">
        {offerLink && (
          <div className="calling-offers">
            <SendLink person={person} name={name} url={shareUrl} label={t("sendLinkTo", { name })} primary />
            <AskFree person={person} name={name} />
          </div>
        )}
        <div className="calling-row">
          <RoundButton label={t("lblMic")} title={s.muted ? t("unmute") : t("mute")} off={s.muted} onClick={onMute}>
            <MicGlyph off={s.muted} />
          </RoundButton>
          {!s.audioOnly && (
            <RoundButton label={t("lblCamera")} title={s.camOn ? t("cameraOff") : t("cameraOn")} off={!s.camOn} onClick={onCamera}>
              <CamGlyph off={!s.camOn} />
            </RoundButton>
          )}
          <EndButton onClick={onEnd} />
        </div>
      </div>
    </div>
  );
}

/** Nobody answered in time: the whole screen, like a phone, with what to do instead. */
export function NoAnswer({ room, name, photo, shareUrl }: { room: string; name: string; photo: string | null; shareUrl: string }) {
  const t = useT();
  const [person, setPerson] = useState<RecentPerson | null>(null);
  useEffect(() => {
    setPerson(personFor(room));
    feel("end");
  }, [room]);
  if (typeof document === "undefined") return null;
  return createPortal(
    <div className="declined-screen no-answer" role="alertdialog" aria-modal="true" aria-label={t("noAnswer")}>
      <span className="declined-tag">{t("noAnswer")}</span>
      <Avatar className="avatar declined-av" photo={photo ?? person?.photo} fallback={initials(name)} style={{ background: colorFor(name) }} />
      <h2 dir="auto">{name}</h2>
      <p>{t("noAnswerBody", { name })}</p>
      <div className="no-answer-actions">
        <SendLink person={person} name={name} url={shareUrl} label={t("sendMessage")} primary />
        <AskFree person={person} name={name} />
        <button className="btn secondary declined-home" onClick={home}>
          {t("backHome")}
        </button>
      </div>
    </div>,
    document.body,
  );
}

/**
 * The call's link to them, with a short invitation in their language (as from their card in
 * Recent), by the phone's own share sheet; where there is none, copied.
 */
function SendLink({ person, name, url, label, primary }: { person: RecentPerson | null; name: string; url: string; label: string; primary?: boolean }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const theirs = useRef<string | null>(null);
  // Loaded now, so the share sheet can open straight from the tap (phones only allow that inside a tap).
  useEffect(() => {
    if (!person) return;
    void loadStrings(baseLang(person.lang) ?? "en").then((s) => {
      const me = loadProfile().name.trim().split(/\s+/)[0];
      theirs.current = me ? s.inviteText.replace(/\{name\}/g, me) : s.inviteTextAnon;
    });
  }, [person]);
  const send = async () => {
    const me = loadProfile().name.trim().split(/\s+/)[0];
    const text = theirs.current ?? (me ? t("inviteText", { name: me }) : t("inviteTextAnon"));
    if (canShareLink()) return void (await shareLink(url, text));
    try {
      await navigator.clipboard.writeText(`${text} ${url}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {}
  };
  return (
    <button className={`btn ${primary ? "primary" : "secondary"} calling-send`} onClick={() => void send()} aria-label={label} data-to={name}>
      {copied ? t("copied") : label}
    </button>
  );
}

/** "Are you free?" (lib/ask.ts): a light question instead of ringing again. */
function AskFree({ person, name }: { person: RecentPerson | null; name: string }) {
  const t = useT();
  const [result, setResult] = useState<AskResult | "sending" | null>(null);
  if (!person?.pair || !loadProfile().name.trim()) return null;
  if (result === "ok") return <p className="calling-asked" role="status">{t("askSent", { name })}</p>;
  return (
    <>
      <button
        className="btn secondary calling-ask"
        disabled={result === "sending"}
        onClick={async () => {
          setResult("sending");
          setResult(await sendAsk(person));
        }}
      >
        {t("askIfFree")}
      </button>
      {(result === "too-soon" || result === "too-many" || result === "failed") && <p className="calling-asked">{result === "failed" ? t("askFailed") : t("askTooSoon")}</p>}
    </>
  );
}

/** My own camera, filling the screen behind, as on a phone's calling screen. */
function SelfBehind({ stream }: { stream: MediaStream }) {
  const ref = useRef<HTMLVideoElement>(null);
  const native = isNativeStream(stream);
  useEffect(() => {
    const v = ref.current;
    if (!v || native || v.srcObject === stream) return;
    v.srcObject = stream;
    v.play().catch(() => {});
  }, [stream, native]);
  const facing = native ? null : stream.getVideoTracks()[0]?.getSettings?.().facingMode;
  if (native) return <NativeVideo stream={stream} className="calling-self" />;
  return <video ref={ref} className={`calling-self ${facing === "environment" ? "" : "mirror"}`} autoPlay playsInline muted />;
}

function RoundButton({ label, title, off, onClick, children }: { label: string; title: string; off?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button className={`calling-btn ${off ? "off" : ""}`} aria-label={title} title={title} aria-pressed={off} onClick={onClick}>
      <span className="calling-ico">{children}</span>
      <span className="calling-lbl">{label}</span>
    </button>
  );
}

function EndButton({ onClick }: { onClick: () => void }) {
  const t = useT();
  return (
    <button className="calling-btn end" aria-label={t("endCall")} title={t("endCall")} onClick={onClick}>
      <span className="calling-ico">
        <svg viewBox="0 0 24 24" width="30" height="30" fill="currentColor" aria-hidden="true">
          <path d="M12 9c-3.2 0-6.2.9-8.6 2.6-.6.4-.8 1.2-.5 1.9l1.1 2.1c.3.6 1 .9 1.7.7l3-1c.5-.2.9-.7.9-1.3v-1.6a12 12 0 0 1 4.8 0V14c0 .6.4 1.1.9 1.3l3 1c.7.2 1.4-.1 1.7-.7l1.1-2.1c.3-.7.1-1.5-.5-1.9A15 15 0 0 0 12 9z" />
        </svg>
      </span>
      <span className="calling-lbl">{t("lblEnd")}</span>
    </button>
  );
}

const G = { viewBox: "0 0 24 24", width: 24, height: 24, fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
function MicGlyph({ off }: { off: boolean }) {
  return (
    <svg {...G}>
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0M12 18v3" />
      {off && <path d="M4 4l16 16" />}
    </svg>
  );
}
function CamGlyph({ off }: { off: boolean }) {
  return (
    <svg {...G}>
      <rect x="3" y="6" width="13" height="12" rx="2" />
      <path d="M16 10l5-3v10l-5-3" />
      {off && <path d="M3 3l18 18" />}
    </svg>
  );
}
