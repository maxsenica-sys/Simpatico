"use client";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { peerIdFor } from "@/lib/prefs";
import { loadProfile } from "@/lib/profile";
import { setPushActs } from "@/lib/push";
import { loadRecent, type RecentPerson } from "@/lib/recent";
import { installPhoneCalls, ringsOnPhone, usePhoneRings } from "@/lib/phoneCalls";
import { nativeIdentity, setUpNativeCalls } from "@/lib/nativeCall";
import { useLang } from "./LangRoot";
import { startRingtone } from "@/lib/ringtone";
import { usePresence, type Waiting } from "@/lib/waiting";
import { Avatar } from "./Avatar";

const SEEN_KEY = "talk.ringsAnswered";

/** Rings already answered or put aside (this session), so the same ring isn't shown twice. */
function answered(): string[] {
  try {
    return JSON.parse(sessionStorage.getItem(SEEN_KEY) ?? "[]") as string[];
  } catch {
    return [];
  }
}
function markAnswered(key: string) {
  try {
    sessionStorage.setItem(SEEN_KEY, JSON.stringify([...answered(), key].slice(-30)));
  } catch {}
}

function initials(name: string) {
  return name.trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toLocaleUpperCase() ?? "").join("");
}

/**
 * Someone is calling while the app is open (anywhere but in a call or an In person talk): their
 * name and picture over the whole screen, like a phone call. Accept joins them; "Can't talk" and
 * "Call you back soon" tell them so without joining. Put aside, the home screen still shows
 * they're waiting.
 */
export function IncomingCall() {
  const path = usePathname() ?? "/";
  const busyHere = path.startsWith("/r/") || path.startsWith("/talk");
  const t = useT();
  useEffect(() => {
    setPushActs({ busy: t("incomingDecline"), soon: t("incomingSoon"), accept: t("incomingAccept") });
    installPhoneCalls(); // Phone app calls (lib/phoneCalls.ts): does nothing unless the owner turned it on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Calls in the iPhone app run in the app itself (lib/nativeCall.ts): tell it who this is, and
  // open a call it already has going (answered on the phone's call screen with the app closed).
  const { lang } = useLang();
  const router = useRouter();
  useEffect(() => {
    void setUpNativeCalls(() => nativeIdentity(lang)).then((active) => {
      if (active && location.pathname !== `/r/${active}`) router.push(`/r/${active}`);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return busyHere ? null : <Watch />;
}

function Watch() {
  const [people, setPeople] = useState<RecentPerson[]>([]);
  const [me, setMe] = useState("");
  const [, setTick] = useState(0);
  useEffect(() => {
    const load = () => {
      setPeople(loadRecent());
      setMe(loadProfile().name);
    };
    load();
    const onVis = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);
  const { waiting } = usePresence(people, me);
  const done = answered();
  // Phone app calls (lib/phoneCalls.ts): a ring the phone's own call screen has shown isn't shown twice.
  usePhoneRings();
  const ring = waiting.find((w) => w.ringAt && !done.includes(`${w.room}:${w.ringAt}`) && !ringsOnPhone(w.room, w.ringAt));
  return ring ? <Card key={`${ring.room}:${ring.ringAt}`} ring={ring} onDone={() => (markAnswered(`${ring.room}:${ring.ringAt}`), setTick((n) => n + 1))} /> : null;
}

function Card({ ring, onDone }: { ring: Waiting; onDone: () => void }) {
  const t = useT();
  const router = useRouter();
  useEffect(() => startRingtone(), []);
  const reply = (r: "busy" | "soon") => {
    void fetch("/api/ring/reply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ room: ring.room, seat: peerIdFor(ring.room), reply: r }),
      keepalive: true,
    }).catch(() => {});
    onDone();
  };
  return (
    <div className="incoming" role="alertdialog" aria-modal="true" aria-label={t("incomingCall", { name: ring.name })}>
      <div className="incoming-who">
        <Avatar className="avatar incoming-av" photo={ring.person?.photo} fallback={initials(ring.name)} />
        <h2>{ring.name}</h2>
        <p>{t("incomingCall", { name: ring.name })}</p>
      </div>
      <div className="incoming-actions">
        <button className="incoming-soon" onClick={() => reply("soon")}>
          {t("incomingSoon")}
        </button>
        <div className="incoming-row">
          <button className="incoming-btn decline" onClick={() => reply("busy")}>
            <span className="incoming-ico" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round">
                <path d="M6 6l12 12M18 6L6 18" />
              </svg>
            </span>
            {t("incomingDecline")}
          </button>
          <button
            className="incoming-btn accept"
            onClick={() => {
              onDone();
              router.push(`/r/${ring.room}`);
            }}
          >
            <span className="incoming-ico" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
                <path d="M5 12.5l4.5 4.5L19 7.5" />
              </svg>
            </span>
            {t("incomingAccept")}
          </button>
        </div>
      </div>
    </div>
  );
}
