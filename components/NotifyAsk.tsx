"use client";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { followCards, markNotifyAsked, notifyOffer } from "@/lib/push";
import { loadRecent } from "@/lib/recent";

/**
 * Home screen: notifications for calls are offered once, without anyone looking for the setting,
 * and only once there is a reason: after the first call with someone (the home screen shows this
 * only when Recent has someone in it). A small card says why in their terms ("So Ezgi can ring
 * you next time"), with "Turn on" and "Not now". The same card in a browser and in the iPhone
 * app: the phone's own question shows only from the Turn on tap, never by itself.
 *
 * Either way it happens once per phone: after an answer, or a "Not now", it never comes back by
 * itself (the Me page's switch stays the way to change it). Nothing shows where notifications are
 * already allowed or blocked, or where the phone cannot show them at all.
 */
export function NotifyAsk({ name }: { name: string }) {
  const t = useT();
  const [card, setCard] = useState(false);
  const text = t("waitingPush", { name: "{name}" });
  /** My own call card, plus the rooms shared with people I have talked to (as the home screen follows them). */
  const turnOn = () => void followCards(text, { ask: true, extra: loadRecent().flatMap((r) => (r.pair ? [r.pair] : [])) });
  useEffect(() => {
    let live = true;
    void notifyOffer().then((kind) => live && setCard(kind === "card"));
    return () => {
      live = false;
    };
  }, []);
  if (!card) return null;
  const done = () => {
    markNotifyAsked();
    setCard(false);
  };
  return (
    <section className="notify-ask" aria-label={t("notifyTitle")}>
      <span className="notify-ask-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z" />
          <path d="M10 20.5a2 2 0 0 0 4 0" />
        </svg>
      </span>
      <p>{t("notifyAskAfter", { name })}</p>
      <div className="notify-ask-actions">
        <button
          className="btn small primary"
          onClick={() => {
            // Straight from this tap: a browser only shows its question from one, and the app's
            // question shows only when asked for.
            turnOn();
            done();
          }}
        >
          {t("notifyTurnOn")}
        </button>
        <button className="btn small" onClick={done}>
          {t("notNow")}
        </button>
      </div>
    </section>
  );
}
