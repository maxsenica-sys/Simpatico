"use client";
import { shareOrigin } from "@/shared/site";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { loadProfile, myCallCode } from "@/lib/profile";
import { loadRecent, samePerson, type RecentPerson } from "@/lib/recent";
import { usePresence, useStillWaiting } from "@/lib/waiting";
import { BackButton } from "./BackButton";
import { LinkSheet } from "./LinkSheet";
import { PersonSheet, RecentRow } from "./Recent";
import { placeCall } from "@/lib/joinNow";
import { TabBar } from "./TabBar";

/**
 * Contacts: everyone you've had a call with (kept on this phone only), A to Z, with search.
 * Tap someone for their sheet; the video button beside them calls. "Add someone" opens the call
 * card on Scan (their code adds them, by calling them); whoever opens your card and talks to you
 * appears here too. Part of Home, so the bar stays at the bottom.
 */
export function Contacts() {
  const t = useT();
  const router = useRouter();
  const [people, setPeople] = useState<RecentPerson[]>([]);
  const [name, setName] = useState("");
  const [q, setQ] = useState("");
  const [myLink, setMyLink] = useState<string | null>(null);
  const [sheet, setSheet] = useState<"code" | "scan" | null>(null);
  const [person, setPerson] = useState<{ p: RecentPerson; color: string } | null>(null);
  useEffect(() => {
    setPeople(loadRecent());
    setName(loadProfile().name);
    setMyLink(`${shareOrigin()}/r/${myCallCode()}`);
  }, []);
  const presence = usePresence(people, name);
  const { active, seen } = presence;
  const waiting = useStillWaiting(presence.waiting);
  const query = q.trim();
  const shown = people.filter((p) => p.name.toLocaleLowerCase().includes(query.toLocaleLowerCase())).sort((a, b) => a.name.localeCompare(b.name));
  /** Straight into a call with them: their waiting room, else our own private room; null if neither. */
  const callRoom = (p: RecentPerson) => waiting.find((x) => x.person && samePerson(x.person.name, p.name))?.room ?? p.pair ?? null;

  return (
    <main className="screen contacts with-tabs">
      <header className="profile-head contacts-head">
        <BackButton href="/" label={t("backHome")} />
        <h1>{t("contactsTitle")}</h1>
        <button className="link contacts-add" onClick={() => setSheet("scan")} disabled={!myLink}>
          {t("contactsAdd")}
        </button>
      </header>
      {people.length > 5 && <input className="contacts-search" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("contactsSearch")} aria-label={t("contactsSearch")} autoComplete="off" />}
      {people.length === 0 ? (
        <div className="contacts-empty">
          <p className="muted">{t("contactsEmpty")}</p>
          <button className="btn primary" onClick={() => setSheet("code")} disabled={!myLink}>
            {t("contactsShareCard")}
          </button>
        </div>
      ) : (
        <>
          <RecentRow
            people={shown}
            waiting={waiting}
            active={active}
            seen={seen}
            title={people.length === 1 ? t("contactsCountOne") : t("contactsCount", { n: String(people.length) })}
            max={Infinity}
            showLang
            onOpen={(p, color) => setPerson({ p, color })}
            onCall={(p, color) => {
              const room = callRoom(p);
              if (room) placeCall(room, (path) => router.push(path));
              else setPerson({ p, color });
            }}
          />
          {shown.length === 0 && (
            <p className="muted contacts-none" role="status">
              {t("contactsNoMatch", { q: query })}
            </p>
          )}
        </>
      )}
      {person && myLink && (
        <PersonSheet
          person={person.p}
          color={person.color}
          link={myLink}
          onClose={() => setPerson(null)}
          onCalling={() => {
            const room = callRoom(person.p);
            if (room) placeCall(room, (path) => router.push(path));
            else router.push(new URL(myLink).pathname);
          }}
          onRemoved={() => {
            setPerson(null);
            setPeople(loadRecent());
          }}
        />
      )}
      <TabBar active="home" />
      {sheet && myLink && <LinkSheet url={myLink} start={sheet} onClose={() => setSheet(null)} />}
    </main>
  );
}
