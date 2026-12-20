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
import { answerCall } from "@/lib/joinNow";
import { noteRingShown } from "@/lib/missed";
import { colorFor } from "./Recent";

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
    installPhoneCalls(); // Phone app calls (lib/phoneCalls.ts): does nothing outside the iPhone app.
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
  // Seen ringing here: if it goes unanswered, it isn't news later (lib/missed.ts).
  useEffect(() => {
    if (ring.ringAt) noteRingShown(ring.room, ring.ringAt);
  }, [ring.room, ring.ringAt]);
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
        <Avatar className="avatar incoming-av" photo={ring.person?.photo} fallback={initials(ring.name)} style={{ background: colorFor(ring.name) }} />
        <h2 dir="auto">{ring.name}</h2>
        <p>{t("videoCall")}</p>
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
              // Straight into the call, as on a phone (lib/joinNow.ts): no join screen to tap through.
              answerCall(ring.room, (path) => router.push(path));
            }}
          >
            <span className="incoming-ico" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="32" height="32" fill="currentColor" aria-hidden="true">
                <rect x="2.5" y="6" width="13" height="12" rx="2.5" />
                <path d="M17 10.2l4.2-2.6c.4-.3.8 0 .8.4v8c0 .5-.4.7-.8.4L17 13.8z" />
              </svg>
            </span>
            {t("incomingAccept")}
          </button>
        </div>
      </div>
    </div>
  );
}
