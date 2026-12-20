"use client";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { notifyOffer } from "@/lib/push";
import { loadRecent } from "@/lib/recent";
import { answerSource, sourceAsked } from "@/lib/source";

const SHOWN_KEY = "talk.srcShown";
/** Home screen visits it is offered on before it stops asking by itself. */
const MAX_SHOWS = 3;

/**
 * Home screen, after the first call: where they found Simpatico (lib/source.ts), one tap or
 * close it. It used to be on the end of a call, where there are better things to do; here it
 * waits its turn behind the notifications card, and stops asking after a few visits unanswered.
 */
export function SourceAsk() {
  const t = useT();
  const [state, setState] = useState<"ask" | "thanks" | "gone">("gone");
  useEffect(() => {
    if (sourceAsked() || !loadRecent().length) return;
    let live = true;
    void notifyOffer().then((kind) => {
      // One card at a time: the notifications one first.
      if (!live || kind === "card") return;
      let shown = 0;
      try {
        shown = Number(localStorage.getItem(SHOWN_KEY) ?? 0) + 1;
        localStorage.setItem(SHOWN_KEY, String(shown));
      } catch {}
      if (shown > MAX_SHOWS) return answerSource(null);
      setState("ask");
    });
    return () => {
      live = false;
    };
  }, []);
  if (state === "gone") return null;
  if (state === "thanks") return <p className="small muted source-thanks home-source-thanks">{t("sourceThanks")}</p>;
  const pick = (a: "tiktok" | "instagram" | "friend" | "other" | null) => {
    answerSource(a);
    setState(a ? "thanks" : "gone");
  };
  return (
    <section className="home-source" aria-labelledby="home-source-q">
      <div className="home-source-head">
        <p id="home-source-q">{t("sourceTitle")}</p>
        <button className="home-source-x" aria-label={t("notNow")} title={t("notNow")} onClick={() => pick(null)}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
      </div>
      <div className="source-opts">
        <button className="btn small" onClick={() => pick("tiktok")}>
          TikTok
        </button>
        <button className="btn small" onClick={() => pick("instagram")}>
          Instagram
        </button>
        <button className="btn small" onClick={() => pick("friend")}>
          {t("sourceFriend")}
        </button>
        <button className="btn small" onClick={() => pick("other")}>
          {t("sourceOther")}
        </button>
      </div>
    </section>
  );
}
