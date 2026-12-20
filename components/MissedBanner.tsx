"use client";
/**
 * "Missed call from Max" on the home screen, with Call back: a call that rang while this phone
 * wasn't in the app and nobody answered (lib/missed.ts). Gone once called back, put aside, or
 * once you have talked since.
 */
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { placeCall } from "@/lib/joinNow";
import { markMissedSeen, useMissed } from "@/lib/missed";
import { myCallCode } from "@/lib/profile";
import { loadRecent, samePerson, type RecentPerson } from "@/lib/recent";
import { Avatar } from "./Avatar";
import { initials } from "./ProfileScreen";
import { colorFor, missedWhen } from "./Recent";

/** A missed call is worth a banner for this long; Recent keeps saying so after. */
const BANNER_MS = 24 * 60 * 60_000;

export function MissedBanner({ hide = [] }: { hide?: string[] }) {
  const t = useT();
  const router = useRouter();
  const list = useMissed();
  const [people, setPeople] = useState<RecentPerson[]>([]);
  useEffect(() => setPeople(loadRecent()), [list]);
  const mine = typeof window === "undefined" ? "" : myCallCode();
  const now = Date.now();
  const shown = [...list].reverse().find((m) => {
    if (m.seen || now - m.at > BANNER_MS || hide.includes(m.room)) return false;
    const p = people.find((x) => x.pair === m.room || x.room === m.room) ?? people.find((x) => samePerson(x.name, m.name));
    return !p || p.at < m.at;
  });
  if (!shown) return null;
  const person = people.find((x) => x.pair === shown.room || x.room === shown.room) ?? people.find((x) => samePerson(x.name, shown.name)) ?? null;
  const name = person?.name ?? shown.name;
  // Back to them: our own room if we have one, else their card's room (never my own card: nobody would ring).
  const back = person?.pair ?? (shown.room !== mine ? shown.room : null);
  return (
    <div className="missed-banner" role="status">
      <Avatar className="avatar missed-av" photo={person?.photo} fallback={initials(name || "?")} style={{ background: colorFor(name) }} />
      <span className="missed-text">
        <b dir="auto">{t("missedFrom", { name })}</b>
        <small>{missedWhen(shown.at)}</small>
      </span>
      {back && (
        <button
          className="btn small primary missed-back"
          onClick={() => {
            markMissedSeen(shown.room);
            placeCall(back, (path) => router.push(path));
          }}
        >
          {t("callBack")}
        </button>
      )}
      <button className="round-btn missed-close" aria-label={t("close")} onClick={() => markMissedSeen(shown.room)}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
          <path d="M6 6l12 12M18 6L6 18" />
        </svg>
      </button>
    </div>
  );
}
