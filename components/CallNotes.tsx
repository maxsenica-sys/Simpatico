"use client";
/**
 * Small things the call screen says about the other person (components/CallScreen.tsx):
 *  - MicOffBadge: a mic-off sign by their name while they have muted themselves;
 *  - PeerMutedLine: "Ezgi muted their microphone", where the captions are, so silence on the
 *    captions isn't taken for a fault;
 *  - SameRoomPrompt: they said we're in the same room: turn it on here too? (One-to-one only: a
 *    question for the whole group would be noise.)
 */
import { useEffect, useState } from "react";
import type { CallLike, Participant } from "@/lib/call";
import { useT } from "@/lib/i18n";

export function MicOffBadge({ name }: { name: string }) {
  const t = useT();
  return (
    <span className="mic-off-badge" role="img" aria-label={t("peerMutedShort", { name })} title={t("peerMutedShort", { name })}>
      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="9" y="3" width="6" height="11" rx="3" />
        <path d="M5 11a7 7 0 0 0 14 0M12 18v3M4 4l16 16" />
      </svg>
    </span>
  );
}

export function PeerMutedLine({ name }: { name: string }) {
  const t = useT();
  return (
    <p className="peer-muted-line" role="status">
      <MicOffBadge name={name} />
      <span dir="auto">{t("peerMuted", { name })}</span>
    </p>
  );
}

/**
 * They turned on "I'm in the same room" and I haven't: ask once. No closes it until they turn it
 * off and on again.
 */
export function SameRoomPrompt({ call, them, mine }: { call: CallLike; them: Participant | undefined; mine: boolean }) {
  const t = useT();
  const [dismissed, setDismissed] = useState<string | null>(null);
  const theirs = !!them?.inRoom;
  // They turned it off: a later "on" asks again.
  useEffect(() => {
    if (!theirs) setDismissed(null);
  }, [theirs]);
  if (!them || !theirs || mine || dismissed === them.id) return null;
  return (
    <div className="banner info same-room-ask" role="alertdialog" aria-label={t("sameRoomAsk", { name: them.name })}>
      <p>{t("sameRoomAsk", { name: them.name })}</p>
      <div className="banner-actions">
        <button className="btn small primary" onClick={() => call.setInRoom(true)}>
          {t("sameRoomTurnOn")}
        </button>
        <button className="btn small" onClick={() => setDismissed(them.id)}>
          {t("sameRoomNo")}
        </button>
      </div>
    </div>
  );
}
