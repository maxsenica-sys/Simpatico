"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { TranscriptLine } from "@/lib/call";
import { useT } from "@/lib/i18n";

/**
 * One line of the chat during a call, laid out like a saved conversation (components/SavedTalks.tsx):
 * a bubble, yours on the right in blue, theirs on the left, who and when said once where the
 * speaker changes. The main text is what you read (their words in your language, or your own
 * words); the other language, when it has come in, sits smaller beneath.
 *
 * Their finished lines have a small "⋯" beside the bubble: "Not right?". Nothing is sent from it
 * until the person says yes to "Send this sentence to help improve translations?".
 */
export function ChatLine({
  line,
  who,
  lead,
  onReport,
  children,
}: {
  line: TranscriptLine;
  /** Who said it ("You" or their name), shown only on the first line of a turn. */
  who: string;
  lead: boolean;
  /** Send this line to help improve translations (only after the person agrees). */
  onReport?: () => void;
  /** In place of the text (a photo or video). */
  children?: ReactNode;
}) {
  const t = useT();
  const [ask, setAsk] = useState(false);
  const [sent, setSent] = useState(false);
  const sendBtn = useRef<HTMLButtonElement>(null);
  const moreBtn = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  // The question opens on its button; answering it goes back to the "⋯".
  useEffect(() => {
    if (ask) sendBtn.current?.focus();
    else if (asked.current && !sent) moreBtn.current?.focus();
    asked.current = ask;
  }, [ask, sent]);
  const reportable = !!onReport && line.who === "them" && line.final && !line.media && !sent;
  const time = new Date(line.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return (
    <div className={`tline talk-turn ${line.who} ${lead ? "lead" : ""} ${line.final ? "" : "live"}`}>
      {lead && (
        <span className="talk-who who">
          <bdi>{who}</bdi>
          <span>· {time}</span>
        </span>
      )}
      <div className="chat-row">
        {children ?? (
          <div className="talk-bubble">
            <p dir="auto">{line.text}</p>
            {line.other && line.other !== line.text && (
              <p className="talk-other" dir="auto">
                {line.other}
              </p>
            )}
          </div>
        )}
        {reportable && (
          <button ref={moreBtn} type="button" className="line-more" aria-label={t("reportWrong")} title={t("reportWrong")} aria-expanded={ask} onClick={() => setAsk((v) => !v)}>
            <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
              <circle cx="5" cy="12" r="1.8" />
              <circle cx="12" cy="12" r="1.8" />
              <circle cx="19" cy="12" r="1.8" />
            </svg>
          </button>
        )}
      </div>
      {ask && !sent && (
        <div className="line-ask" role="group" aria-label={t("reportWrong")}>
          <p>{t("reportAsk")}</p>
          <div className="line-ask-actions">
            <button type="button" className="btn small" onClick={() => setAsk(false)}>
              {t("cancel")}
            </button>
            <button
              ref={sendBtn}
              type="button"
              className="btn small primary"
              onClick={() => {
                onReport?.();
                setSent(true);
                setAsk(false);
              }}
            >
              {t("typeSend")}
            </button>
          </div>
        </div>
      )}
      {sent && (
        <p className="line-sent" role="status">
          {t("reportThanks")}
        </p>
      )}
    </div>
  );
}
