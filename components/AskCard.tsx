"use client";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { answerAsk, isDone, markDone, REPLY_KEY, useMyAsks, type AskIn, type AskReply, type MyAsk } from "@/lib/ask";
import { useT } from "@/lib/i18n";
import { loadProfile } from "@/lib/profile";
import { setAskWords } from "@/lib/push";
import { loadRecent, type RecentPerson } from "@/lib/recent";
import { playChime } from "@/lib/ringtone";
import { usePresence } from "@/lib/waiting";
import { Avatar } from "./Avatar";
import { initials } from "./ProfileScreen";
import { colorFor } from "./Recent";
import { placeCall } from "@/lib/joinNow";

/**
 * "Are you free?" while the app is open (anywhere but in a call or an In person talk): a small
 * card at the top, not over the whole screen, and one gentle tone rather than a ring.
 *  - Someone asks me: "Max: Are you free?" with the three answers.
 *  - Someone answers my question: "Ezgi: Yes, call me", with a Call button for a yes.
 * A question answered here, or an answer seen, is not shown again.
 */
export function AskCard() {
  const path = usePathname() ?? "/";
  const busyHere = path.startsWith("/r/") || path.startsWith("/talk");
  const t = useT();
  useEffect(() => {
    setAskWords({
      text: t("askIncoming", { name: "{name}" }),
      answer: t("askAnswer", { name: "{name}", answer: "{answer}" }),
      yes: t("askYes"),
      later: t("askLater"),
      no: t("askNo"),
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
  // The home screen already says I'm here: this only listens.
  const { asks } = usePresence(people, me, { announce: false });
  const mine = useMyAsks();
  const done = () => setTick((n) => n + 1);

  const ask = asks.find((a) => !isDone(a.token));
  if (ask) return <Question key={ask.token} ask={ask} onDone={done} />;
  const answered = Object.entries(mine)
    .filter((e): e is [string, MyAsk & { reply: AskReply }] => !!e[1].reply && !isDone(`${e[0]}:${e[1].at}`))
    .sort((a, b) => b[1].at - a[1].at)[0];
  if (!answered) return null;
  const [room, a] = answered;
  return <Answer key={`${room}:${a.at}`} room={room} reply={a.reply} person={people.find((p) => p.pair === room) ?? null} onDone={() => (markDone(`${room}:${a.at}`), done())} />;
}

/** "{name}: Are you free?" with the name in bold, wherever the language puts it. */
function Line({ text, name }: { text: string; name: string }) {
  const [before, after] = text.split("\u0001");
  return (
    <>
      {before}
      <b>{name}</b>
      {after}
    </>
  );
}

function Question({ ask, onDone }: { ask: AskIn; onDone: () => void }) {
  const t = useT();
  const [sent, setSent] = useState(false);
  useEffect(() => playChime(), []);
  const answer = (r: AskReply) => {
    void answerAsk(ask.token, r);
    setSent(true);
    setTimeout(onDone, 1400);
  };
  return (
    <section className="askcard" role="dialog" aria-live="polite" aria-label={t("askIncoming", { name: ask.name })}>
      <div className="askcard-head">
        <Avatar className="askcard-av" photo={ask.person?.photo} fallback={initials(ask.name)} style={{ background: colorFor(ask.name) }} />
        <p className="askcard-text">{sent ? t("askSent") : <Line text={t("askIncoming", { name: "\u0001" })} name={ask.name} />}</p>
      </div>
      {!sent && (
        <div className="askcard-actions">
          <button className="btn primary askcard-yes" onClick={() => answer("yes")}>
            {t("askYes")}
          </button>
          <button className="btn" onClick={() => answer("later")}>
            {t("askLater")}
          </button>
          <button className="btn" onClick={() => answer("no")}>
            {t("askNo")}
          </button>
        </div>
      )}
    </section>
  );
}

function Answer({ room, reply, person, onDone }: { room: string; reply: AskReply; person: RecentPerson | null; onDone: () => void }) {
  const t = useT();
  const router = useRouter();
  useEffect(() => {
    if (reply !== "no") playChime();
  }, [reply]);
  const name = person?.name ?? "";
  const words = t(REPLY_KEY[reply]);
  return (
    <section className={`askcard answer ${reply}`} role="status" aria-label={name ? t("askAnswer", { name, answer: words }) : words}>
      <div className="askcard-head">
        <Avatar className="askcard-av" photo={person?.photo} fallback={initials(name || "?")} style={{ background: colorFor(name) }} />
        <p className="askcard-text">{name ? <Line text={t("askAnswer", { name: "\u0001", answer: words })} name={name} /> : words}</p>
        <button className="round-btn askcard-close" aria-label={t("close")} onClick={onDone}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>
      {reply === "yes" && (
        <button
          className="btn primary askcard-call"
          onClick={() => {
            onDone();
            placeCall(room, (path) => router.push(path));
          }}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="2.5" y="6" width="13" height="12" rx="3" />
            <path d="M15.5 10.5 21 7.5v9l-5.5-3" />
          </svg>
          {name ? t("callPerson", { name }) : t("callAgain")}
        </button>
      )}
    </section>
  );
}
