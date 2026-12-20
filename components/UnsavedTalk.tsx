"use client";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { canContinue, closeTalk, deleteTalk, keepTalk, openTalks, type SavedTalk } from "@/lib/saved";
import { langInfo } from "@/shared/lang";

/** "Today 20:29", "Yesterday 09:05", else "18 Dec 20:29": the day in words when it is that close. */
function dayAndTime(ms: number): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const midnight = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((midnight(new Date()) - midnight(d)) / 86_400_000);
  if (days === 0 || days === 1) {
    try {
      const word = new Intl.RelativeTimeFormat([], { numeric: "auto" }).format(-days, "day");
      return `${word.charAt(0).toLocaleUpperCase()}${word.slice(1)} ${time}`;
    } catch {}
  }
  return d.toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/**
 * Home screen: a conversation that closed before the person could choose (battery, crash, the
 * app swiped away, leaving In person by the back gesture) is still on the phone. Offer it once
 * here, saying whose it was and when: keep it, look at it first, or delete it. An In person
 * conversation from the last few hours can also be carried on, in the same saved conversation
 * (also when it was kept already). A plain card, not a warning: nothing has gone wrong yet.
 */
export function UnsavedTalk() {
  const t = useT();
  const router = useRouter();
  const [talk, setTalk] = useState<SavedTalk | null>(null);
  const [kept, setKept] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let live = true;
    // "Open" and quiet for a few seconds: it is not a conversation still going in another tab.
    // Reopened sooner than that (a quick relaunch after a crash): look again in a moment.
    const QUIET = 6000;
    const look = () =>
      void openTalks().then((all) => {
        if (!live) return;
        // Not kept yet (a recovery copy), or kept and still worth carrying on.
        const open = all.filter((x) => x.draft || canContinue(x));
        const ready = open.find((x) => Date.now() - x.endedAt > QUIET);
        if (ready) return setTalk(ready);
        if (open.length) timer = setTimeout(look, QUIET - (Date.now() - open[0].endedAt) + 300);
      });
    look();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, []);
  if (!talk) return null;
  const resumable = !kept && canContinue(talk);
  const draft = !!talk.draft;
  const mins = Math.round((talk.endedAt - talk.startedAt) / 60000);
  const length = mins < 1 ? t("underMinute") : t("minutesShort", { n: String(mins) });
  // In person has no names: its kind and the other person's language say which one it was.
  const theirs = talk.kind === "inperson" && talk.langs[1] ? langInfo(talk.langs[1]).native : "";
  const facts = [talk.kind === "inperson" ? t("talkInPerson") : "", theirs, dayAndTime(talk.startedAt), length].filter(Boolean).join(" · ");
  const title = kept
    ? t("talkKept")
    : !draft
      ? t("ipInterrupted")
      : talk.kind === "inperson"
        ? t("unsavedTalk")
        : talk.with.length
          ? t("unsavedCallWith", { name: talk.with.join(", ") })
          : t("unsavedCall");
  const view = () => router.push(`/profile?p=saved&talk=${encodeURIComponent(talk.id)}`);
  return (
    <section className="unsaved" role="status">
      <b dir="auto">{title}</b>
      <span>{facts}</span>
      <div className="unsaved-actions">
        {resumable && (
          <button className="btn small primary" onClick={() => router.push(`/talk?continue=${encodeURIComponent(talk.id)}`)}>
            {t("ipContinueTalk")}
          </button>
        )}
        {draft && !kept && (
          <button
            className={`btn small ${resumable ? "" : "primary"}`}
            onClick={() => {
              // Say "kept" only once it is truly written.
              void keepTalk(talk.id).then((ok) => ok && setKept(true));
            }}
          >
            {t("unsavedKeep")}
          </button>
        )}
        {(draft || kept) && (
          <button className="btn small" onClick={view}>
            {t("unsavedView")}
          </button>
        )}
        {draft && !kept && (
          <button
            className="btn small"
            onClick={() => {
              void deleteTalk(talk.id);
              setTalk(null);
            }}
          >
            {t("talkDelete")}
          </button>
        )}
        {!draft && !kept && (
          <button
            className="btn small"
            onClick={() => {
              void closeTalk(talk.id);
              setTalk(null);
            }}
          >
            {t("notNow")}
          </button>
        )}
      </div>
    </section>
  );
}
