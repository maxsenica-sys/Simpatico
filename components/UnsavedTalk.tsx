"use client";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { canContinue, closeTalk, deleteTalk, keepTalk, openTalks, type SavedTalk } from "@/lib/saved";

/**
 * Home screen: a conversation that closed before the person could choose (battery, crash, the
 * app swiped away, leaving In person by the back gesture) is still on the phone. Offer it once
 * here: keep it, or delete it. An In person conversation from the last few hours can also be
 * carried on, in the same saved conversation (also when it was kept already).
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
  const when = new Date(talk.startedAt).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const resumable = !kept && canContinue(talk);
  const draft = !!talk.draft;
  return (
    <section className="unsaved" role="status">
      <b>{kept ? t("talkKept") : draft ? t("unsavedTitle") : t("ipInterrupted")}</b>
      <span>
        {when} · {t("talkLines", { n: String(talk.lines.length) })}
        {kept || !draft ? "" : `. ${t("unsavedSub")}`}
      </span>
      {!kept && (
        <div className="unsaved-actions">
          {resumable && (
            <button className="btn small primary" onClick={() => router.push(`/talk?continue=${encodeURIComponent(talk.id)}`)}>
              {t("ipContinueTalk")}
            </button>
          )}
          {draft ? (
            <>
              <button
                className={`btn small ${resumable ? "" : "primary"}`}
                onClick={() => {
                  // Say "kept" only once it is truly written.
                  void keepTalk(talk.id).then((ok) => ok && setKept(true));
                }}
              >
                {t("unsavedKeep")}
              </button>
              <button
                className="btn small"
                onClick={() => {
                  void deleteTalk(talk.id);
                  setTalk(null);
                }}
              >
                {t("talkDelete")}
              </button>
            </>
          ) : (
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
      )}
    </section>
  );
}
