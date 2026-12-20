"use client";
import { KeepSign } from "./KeepSign";
import Link from "next/link";
import { Avatar } from "./Avatar";
import { MediaCheck } from "./MediaCheck";
import { loadPhoto } from "@/lib/photo";
import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import type { Gender } from "@/shared/protocol";
import { LanguageLine } from "./LanguageLine";
import { Logo } from "./Logo";
import { initials } from "./ProfileScreen";
import { joinsFromPhone } from "@/lib/phoneCalls";
import { NativeVideo, isNativeStream } from "./NativeVideo";

const NAME_KEY = "talk.name";
const GENDER_KEY = "talk.gender";
const readName = () => {
  try {
    return localStorage.getItem(NAME_KEY) ?? "";
  } catch {
    return "";
  }
};

export type JoinChoice = {
  audioOnly: boolean;
  name: string;
  inRoom?: boolean;
  gender?: Gender;
};
type GenderChoice = Gender | "x";

export function JoinScreen({
  stream,
  refused,
  waiting,
  group,
  onJoin,
}: {
  stream: MediaStream | null;
  /** The phone said no to camera and mic: join anyway, or ask again. */
  refused?: { again: boolean; steps: string; onAllow: () => void } | null;
  /** The camera/mic request has gone unanswered for a while: how to allow it, try again, or the mic only. */
  waiting?: { steps: string; onRetry: () => void; onMicOnly: () => void } | null;
  /** Set for group calls (shows the size limit). */
  group: { max: number } | null;
  onJoin: (choice: JoinChoice) => void;
}) {
  const t = useT();
  const video = useRef<HTMLVideoElement>(null);
  const [name, setName] = useState("");
  const [photo, setPhoto] = useState<string | null>(null);
  useEffect(() => setPhoto(loadPhoto()), []);
  const [inRoom, setInRoom] = useState(false);
  const [missing, setMissing] = useState(false);
  // Languages like Russian, Arabic or Portuguese need it even for "I" and "you". Optional:
  // "x" (prefer not to say, the default) and translations use neutral wording.
  const [gender, setGender] = useState<GenderChoice>("x");
  useEffect(() => {
    try {
      const g = localStorage.getItem(GENDER_KEY);
      if (g === "m" || g === "f" || g === "x") setGender(g);
    } catch {}
  }, []);
  const pickGender = (g: GenderChoice) => {
    if (g !== "m" && g !== "f" && g !== "x") return;
    setGender(g);
    try {
      localStorage.setItem(GENDER_KEY, g);
    } catch {}
  };
  const nameRef = useRef<HTMLInputElement>(null);
  // Known from "Me" (or a previous call): show "Joining as Max · Change" instead of the form.
  const [editing, setEditing] = useState(true);
  useEffect(() => {
    const n = readName();
    setName(n);
    setEditing(!n.trim());
  }, []);
  useEffect(() => {
    if (video.current && stream && !isNativeStream(stream)) {
      video.current.srcObject = stream;
      video.current.play().catch(() => {});
    }
  }, [stream]);
  const hasVideo = !!stream?.getVideoTracks().length;

  // Everyone gives a name before joining, host included: captions and the transcript say who is talking.
  // Gender is optional (prefer not to say unless chosen).
  const join = (audioOnly: boolean) => {
    const n = name.trim();
    if (!n) {
      setEditing(true);
      setMissing(true);
      nameRef.current?.focus();
      return;
    }
    try {
      localStorage.setItem(NAME_KEY, n);
    } catch {}
    onJoin({
      audioOnly,
      name: n,
      inRoom,
      gender: gender === "x" ? undefined : gender,
    });
  };

  // Phone app calls (lib/phoneCalls.ts): Accept was pressed on the phone's own call screen, so
  // join as soon as the camera and microphone are ready (name already known).
  useEffect(() => {
    if (stream?.getAudioTracks().length && !editing && joinsFromPhone()) join(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stream, editing]);

  return (
    <main className="screen join">
      <header className="join-head">
        <Link href="/" replace className="round-btn join-back" aria-label={t("backHome")}>
          <BackIcon />
        </Link>
        <Logo small />
        {group && (
          <span className="muted small group-tag">{t("groupCall")}</span>
        )}
      </header>
      <div className="preview">
        {hasVideo ? (
          isNativeStream(stream) ? <NativeVideo stream={stream} className="preview-video" /> : <video ref={video} className="mirror" autoPlay playsInline muted />
        ) : refused ? (
          <div className="preview-empty media-off">
            <div className="media-off-icon" aria-hidden="true">
              <MicOffGlyph />
              <CamOffGlyph />
            </div>
            <h2>{t("mediaOffTitle")}</h2>
            <p className="muted small">{t("mediaOffBody")}</p>
            <button className="btn primary" onClick={refused.onAllow}>
              {t("allowMedia")}
            </button>
            {refused.again && <p className="small media-off-steps">{refused.steps}</p>}
          </div>
        ) : waiting && !stream ? (
          <div className="preview-empty media-off cam-wait" role="alert">
            <h2>{t("camWaitTitle")}</h2>
            <p className="muted small">{t("camWaitBody")}</p>
            <p className="small media-off-steps">{waiting.steps}</p>
            <div className="cam-wait-actions">
              <button className="btn primary small" onClick={waiting.onRetry}>
                {t("retry")}
              </button>
              <button className="btn secondary small" onClick={waiting.onMicOnly}>
                {t("micOnly")}
              </button>
            </div>
          </div>
        ) : (
          <div className="preview-empty">
            {stream ? "" : t("cameraStarting")}
          </div>
        )}
        {stream && !refused && !isNativeStream(stream) && <MediaCheck stream={stream} />}
      </div>
      <section className="join-panel">
        <LanguageLine />
        {/* Name and gender, side by side: a name is needed before joining; gender is optional, for
            languages that change words for "I" and "you" (Russian, Arabic, Portuguese, Hindi…). */}
        {!editing && (
          <div className="joining-as">
            <Avatar photo={photo} fallback={initials(name)} />
            <span>{t("joiningAs", { name: name.trim() })}</span>
            <button
              type="button"
              className="link"
              onClick={() => setEditing(true)}
            >
              {t("changeProfile")}
            </button>
          </div>
        )}
        {editing && (
          <div className="who-row">
            <label className={`field name-field ${missing ? "invalid" : ""}`}>
              <span>{t("yourName")}</span>
              <input
                ref={nameRef}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  if (e.target.value.trim()) setMissing(false);
                }}
                onKeyDown={(e) => e.key === "Enter" && join(!hasVideo)}
                maxLength={40}
                autoComplete="given-name"
                enterKeyHint="go"
                required
                aria-invalid={missing}
                aria-describedby={missing ? "name-error" : undefined}
              />
            </label>
            <label className="field gender-field">
              <span>{t("genderOptional")}</span>
              <select className="gender-select" value={gender} onChange={(e) => pickGender(e.target.value as GenderChoice)}>
                <option value="x">{t("genderNone")}</option>
                <option value="f">{t("genderFemale")}</option>
                <option value="m">{t("genderMale")}</option>
              </select>
            </label>
          </div>
        )}
        {editing && !missing && <p className="gender-why">{t("genderWhy")}</p>}
        {missing && (
          <span id="name-error" className="field-error" role="alert">
            {t("nameRequired")}
          </span>
        )}
        {refused ? (
          <button className="btn big secondary" onClick={() => join(false)}>
            {t("joinAnyway")}
          </button>
        ) : hasVideo ? (
          <>
            <button
              className="btn primary big"
              disabled={!stream}
              onClick={() => join(false)}
            >
              {t("joinVideo")}
            </button>
            <button
              className="link join-audio"
              disabled={!stream}
              onClick={() => join(true)}
            >
              {t("joinAudio")}
            </button>
          </>
        ) : (
          <button
            className="btn primary big"
            disabled={!stream}
            onClick={() => join(true)}
          >
            {t("join")}
          </button>
        )}
        {/* Sitting together, each on your own phone (one-to-one or group): no echo between them. */}
        <label className="check join-same">
          <input
            type="checkbox"
            checked={inRoom}
            onChange={(e) => setInRoom(e.target.checked)}
          />
          <span>
            {t("inRoomLabel")}
            {inRoom && <small className="muted">{t("inRoomHint")}</small>}
          </span>
        </label>
        <div className="join-foot">
          <KeepSign />
          {/* The reassurance only: the policy itself is on the Me page, Support and Terms. */}
          <p className="muted consent">{t("consent")}</p>
        </div>
      </section>
    </main>
  );
}

function BackIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M15 5l-7 7 7 7" />
    </svg>
  );
}

const GLYPH = { viewBox: "0 0 24 24", width: 30, height: 30, fill: "none", stroke: "currentColor", strokeWidth: 1.9, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
function MicOffGlyph() {
  return (
    <svg {...GLYPH}>
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M3 3l18 18" />
    </svg>
  );
}
function CamOffGlyph() {
  return (
    <svg {...GLYPH}>
      <rect x="2.5" y="6" width="13" height="12" rx="3" />
      <path d="M15.5 10.5 21 7.5v9l-5.5-3M3 3l18 18" />
    </svg>
  );
}
