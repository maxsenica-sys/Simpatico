"use client";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { loadProfile } from "@/lib/profile";
import { followCards, markNotifyAsked, notifyOffer } from "@/lib/push";
import { loadRecent } from "@/lib/recent";

/** How long the opening animation is on screen (components/StartSplash.tsx), with a moment to spare. */
const AFTER_SPLASH_MS = 2600;

/**
 * Home screen: notifications for calls are offered once, without anyone looking for the setting.
 *
 *  - The iPhone app shows the phone's own question, the first time the home screen opens for
 *    someone who has given their name (so not on a brand-new install's very first screen), after
 *    the opening animation.
 *  - A browser only shows its question after a tap, so there it is a small card: one line saying
 *    why, "Turn on" (the tap the browser needs) and "Not now".
 *
 * Either way it happens once per phone: after an answer, or a "Not now", it never comes back by
 * itself (the Me page's switch stays the way to change it). Nothing shows where notifications are
 * already allowed or blocked, or where the phone cannot show them at all.
 */
export function NotifyAsk() {
  const t = useT();
  const [card, setCard] = useState(false);
  const text = t("waitingPush", { name: "{name}" });
  /** My own call card, plus the rooms shared with people I have talked to (as the home screen follows them). */
  const turnOn = () => void followCards(text, { ask: true, extra: loadRecent().flatMap((r) => (r.pair ? [r.pair] : [])) });
  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    void notifyOffer().then((kind) => {
      if (!live) return;
      if (kind === "card") return setCard(true);
      if (kind !== "app" || !loadProfile().name.trim()) return;
      timer = window.setTimeout(
        () => {
          // Written down before the question shows: an app closed in the middle of it is not asked twice.
          markNotifyAsked();
          turnOn();
        },
        document.documentElement.classList.contains("splash-seen") ? 500 : AFTER_SPLASH_MS,
      );
    });
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
      <p>{t("notifyAsk")}</p>
      <div className="notify-ask-actions">
        <button
          className="btn small primary"
          onClick={() => {
            // Straight from this tap: a browser only shows its question from one.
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
