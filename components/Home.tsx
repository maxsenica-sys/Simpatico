"use client";
import { shareOrigin } from "@/shared/site";
import { UnsavedTalk } from "./UnsavedTalk";
import { CodeFromLink, FreeLine } from "./FreeMinutes";
import { NotifyAsk } from "./NotifyAsk";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { detectEnv } from "@/lib/env";
import { useT } from "@/lib/i18n";
import { loadProfile, myCallCode } from "@/lib/profile";
import { Logo } from "./Logo";
import { TabBar } from "./TabBar";
import { initials } from "./ProfileScreen";
import { LinkSheet } from "./LinkSheet";
import { Avatar } from "./Avatar";
import { loadPhoto } from "@/lib/photo";
import { followCards } from "@/lib/push";
import { PersonSheet, RecentRow } from "./Recent";
import { loadRecent, type RecentPerson } from "@/lib/recent";
import { usePresence } from "@/lib/waiting";
import { samePerson } from "@/lib/recent";
import { placeCall } from "@/lib/joinNow";
import { MissedBanner } from "./MissedBanner";

type InstallEvent = Event & { prompt: () => Promise<void> };

export function Home() {
  const t = useT();
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [install, setInstall] = useState<InstallEvent | null>(null);
  const [iosHint, setIosHint] = useState(false);
  const [name, setName] = useState("");
  const [showLink, setShowLink] = useState(false);
  const [myLink, setMyLink] = useState<string | null>(null);
  const [recent, setRecent] = useState<RecentPerson[]>([]);
  const [photo, setPhoto] = useState<string | null>(null);
  const [person, setPerson] = useState<{ p: RecentPerson; color: string } | null>(null);

  useEffect(() => {
    navigator.serviceWorker?.register("/sw.js").catch(() => {});
    // The opening plays once per app open: coming back to this screen later doesn't replay it.
    const seen = setTimeout(() => document.documentElement.classList.add("splash-seen"), 2100);
    setName(loadProfile().name);
    setMyLink(`${shareOrigin()}/r/${myCallCode()}`);
    setRecent(loadRecent());
    setPhoto(loadPhoto());
    // Keep this phone following its own call card (only if notifications are already allowed).
    void followCards(t("waitingPush", { name: "{name}" }), { ask: false, extra: loadRecent().flatMap((r) => (r.pair ? [r.pair] : [])) });
    const env = detectEnv();
    if (env.ios && !env.standalone && !env.inApp && !env.nativeApp) setIosHint(true);
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setInstall(e as InstallEvent);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    return () => {
      clearTimeout(seen);
      window.removeEventListener("beforeinstallprompt", onPrompt);
    };
  }, []);

  const { waiting, active, seen } = usePresence(recent, name);
  const first = waiting[0];

  const start = async (kind: "pair" | "group") => {
    setBusy(true);
    try {
      const res = await fetch(`/api/rooms?kind=${kind}`, { method: "POST" });
      if (!res.ok) throw new Error(String(res.status));
      const { code } = (await res.json()) as { code: string };
      router.push(`/r/${code}`);
    } catch {
      setBusy(false);
    }
  };

  return (
    <main className={`screen home2 with-tabs ${recent.length ? "has-recent" : ""} ${first ? "has-waiting" : ""}`}>
      <header className="home-top">
        <Logo small />
        {/* Your call card: shared once in a while, so a small button up here (Me is in the bar below). */}
        <button className="card-chip" onClick={() => setShowLink(true)} disabled={!myLink}>
          <CardIcon />
          <span>{t("cardRowTitle")}</span>
        </button>
      </header>

      {/* Two panes on a wide screen (tablet on its side, desktop): what you can start on one side,
          your people on the other. On a phone or an upright tablet the two wrappers take no part
          in the layout (display: contents) and everything is one column. */}
      <div className="home-main">
        {first && (
          <button className="waiting-banner" onClick={() => placeCall(first.room, (path) => router.push(path))}>
            <span className="waiting-av">
              <Avatar photo={first.person?.photo} fallback={initials(first.name)} />
              <span className="live-dot" aria-hidden="true" />
            </span>
            <span className="waiting-text">
              <b>{waiting.length > 1 ? t("waitingMany", { name: first.name, n: String(waiting.length - 1) }) : t("waitingBanner", { name: first.name })}</b>
              <small>{t("waitingNow")}</small>
            </span>
            <span className="waiting-join">{t("joinNow")}</span>
          </button>
        )}

        {/* A call that rang here while I wasn't in the app (lib/missed.ts). */}
        <MissedBanner hide={waiting.map((w) => w.room)} />
        <UnsavedTalk />
        <CodeFromLink />
        {/* Once per phone: call notifications offered here, so nobody has to find the setting. */}
        <NotifyAsk />
        <FreeLine className="home-free" />

        <nav className="home-actions">
          <div className="htile-row">
            <button className="htile" onClick={() => start("group")} disabled={busy}>
              <span className="htile-icon" aria-hidden="true">
                <PeopleIcon />
              </span>
              <span className="htile-text">
                <b>{t("startGroup")}</b>
                <small>{t("tileGroupSub")}</small>
              </span>
            </button>
            <button className="htile" onClick={() => router.push("/talk")}>
              <span className="htile-icon mint" aria-hidden="true">
                <FaceIcon />
              </span>
              <span className="htile-text">
                <b>{t("ipTile")}</b>
                <small>{t("ipTileSub")}</small>
              </span>
            </button>
          </div>
        </nav>
      </div>

      <div className="home-side">
        {recent.length > 0 && (
          <RecentRow
            people={recent}
            waiting={waiting}
            active={active}
            seen={seen}
            onPick={(p, color) => {
              // Straight into a call with them: their waiting room, else our own room. Only people
              // from before this existed (no shared room yet) get the card with an invite.
              const w = waiting.find((x) => x.person && samePerson(x.person.name, p.name));
              // Ringing from this tap, as on a phone, once this phone has made a call (lib/joinNow.ts).
              if (w) placeCall(w.room, (path) => router.push(path));
              else if (p.pair) placeCall(p.pair, (path) => router.push(path));
              else setPerson({ p, color });
            }}
            onDetails={(p, color) => setPerson({ p, color })}
            headRight={
              <Link href="/contacts" className="all-contacts">
                {t("allContacts")} ›
              </Link>
            }
          />
        )}

        {/* First time here (nobody in Recent yet): what the app does, in three plain lines. */}
        {recent.length === 0 && !first && (
          <section className="how" aria-label={t("howTitle")}>
            <p className="how-title">{t("howTitle")}</p>
            <div className="how-step">
              <VideoIcon />
              <div>
                <b>{t("how1")}</b>
                <small>{t("how1Sub")}</small>
              </div>
            </div>
            <div className="how-step">
              <LinkIcon />
              <div>
                <b>{t("how2")}</b>
                <small>{t("how2Sub")}</small>
              </div>
            </div>
            <div className="how-step">
              <CaptionIcon />
              <div>
                <b>{t("how3")}</b>
                <small>{t("how3Sub")}</small>
              </div>
            </div>
          </section>
        )}
      </div>

      <footer className="home-foot">
        {install ? (
          <button
            className="link"
            onClick={() => {
              install.prompt();
              setInstall(null);
            }}
          >
            {t("install")}
          </button>
        ) : iosHint ? (
          <span className="muted small">{t("installIos")}</span>
        ) : null}
        {!name && !recent.length && (
          <Link className="small move-link" href="/profile#move">
            {t("moveNew")}
          </Link>
        )}
      </footer>

      {person && myLink && (
        <PersonSheet
          person={person.p}
          color={person.color}
          link={myLink}
          onClose={() => setPerson(null)}
          onCalling={() => (person.p.pair ? placeCall(person.p.pair, (path) => router.push(path)) : router.push(new URL(myLink).pathname))}
          onRemoved={() => {
            setPerson(null);
            setRecent(loadRecent());
          }}
        />
      )}
      <TabBar active="home" />
      {showLink && myLink && <LinkSheet url={myLink} onClose={() => setShowLink(false)} />}
    </main>
  );
}

const ICON = { viewBox: "0 0 24 24", width: 26, height: 26, fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };

function VideoIcon() {
  return (
    <svg {...ICON}>
      <rect x="2.5" y="6" width="13" height="12" rx="3" />
      <path d="M15.5 10.5 21 7.5v9l-5.5-3" />
    </svg>
  );
}

function PeopleIcon() {
  return (
    <svg {...ICON}>
      <circle cx="9" cy="8.5" r="3.5" />
      <path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6" />
      <circle cx="17" cy="9" r="2.6" />
      <path d="M17.5 14c2.4.3 4 2.2 4 5" />
    </svg>
  );
}

function CardIcon() {
  return (
    <svg {...ICON}>
      <rect x="2.5" y="5" width="19" height="14" rx="3" />
      <circle cx="8.5" cy="11" r="2.2" />
      <path d="M5.5 16c.6-1.5 1.7-2.3 3-2.3s2.4.8 3 2.3M14 10h4.5M14 13.5h3" />
    </svg>
  );
}

/** Two speech bubbles facing each other: a conversation across one phone. */
function FaceIcon() {
  return (
    <svg {...ICON}>
      <path d="M4.5 3.5h8a2 2 0 0 1 2 2V9a2 2 0 0 1-2 2H8.5l-3 2.5V11h-1a2 2 0 0 1-2-2V5.5a2 2 0 0 1 2-2z" />
      <path d="M19.5 20.5h-8a2 2 0 0 1-2-2V15a2 2 0 0 1 2-2h4l3-2.5V13h1a2 2 0 0 1 2 2v3.5a2 2 0 0 1-2 2z" />
    </svg>
  );
}

function LinkIcon() {
  return (
    <svg {...ICON}>
      <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" />
      <path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" />
    </svg>
  );
}

function CaptionIcon() {
  return (
    <svg {...ICON}>
      <rect x="3" y="5" width="18" height="14" rx="3" />
      <path d="M7 12h4M7 15.5h7M14 12h3" />
    </svg>
  );
}

