"use client";
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { CallLike, CallState } from "@/lib/call";
import { useT } from "@/lib/i18n";
import { detectEnv } from "@/lib/env";
import { getTalk, type SavedTalk } from "@/lib/saved";
import { suggestNames } from "@/lib/suggest";
import { MAX_WORDS, loadProfile, saveProfile } from "@/lib/profile";
import { followCards, markNotifyAsked, notifyEnabled, pushPermission } from "@/lib/push";
import { notNowAfterCall, offerAfterCall } from "@/lib/getApp";
import { LogoMark } from "./Logo";
import { TalkSheet } from "./SavedTalks";

/**
 * After hanging up. One main button, Done (home), and two beside it: Call again, and View
 * conversation (the conversation just had, as Me > Saved conversations shows it: kept, or the
 * recovery copy with Keep and Save as a file). Where this phone could not store it, that button
 * saves it as a file instead. Keeping conversations for every call is a setting on the Me page,
 * not a question here.
 *
 * Below, folded into one-line rows (one open at a time): names from the call to save, call
 * notifications, and getting the app or adding it to the Home Screen. The whole page fits one
 * screen at every size, upright or on its side: nothing below the fold, nothing to scroll for.
 */
export function EndScreen({
  call,
  s,
  talkId,
  onStore,
  onSave,
  onRejoin,
  storeFailed,
}: {
  call: CallLike;
  s: CallState;
  /** The id this call's conversation is stored under (lib/saved.ts, callTalkId). */
  talkId: string;
  /** Write the conversation to this phone now (it usually already is); false if it could not be. */
  onStore: () => Promise<boolean>;
  /** Save it as a text file. */
  onSave: () => void;
  onRejoin: () => void;
  storeFailed?: boolean;
}) {
  const t = useT();
  /** In a browser on an iPhone or iPad, once the app is on the App Store: its page (lib/getApp.ts). */
  const [getApp, setGetApp] = useState<string | null>(null);
  useEffect(() => void offerAfterCall().then(setGetApp), []);
  const hadCall = s.startedAt !== null;
  const minutes = s.startedAt && s.endedAt ? Math.round((s.endedAt - s.startedAt) / 60000) : 0;
  const duration = minutes < 1 ? t("underMinute") : t("minutesShort", { n: String(minutes) });
  const people = Object.values(s.names).filter(Boolean);
  const hasTalk = s.transcript.some((l) => l.final && l.text && !l.media);
  // The conversation, opened over this screen; gone once deleted from there.
  const [open, setOpen] = useState<SavedTalk | null>(null);
  const [deleted, setDeleted] = useState(false);
  const [opening, setOpening] = useState(false);
  const view = async () => {
    setOpening(true);
    const stored = await onStore().catch(() => false);
    const talk = stored ? await getTalk(talkId).catch(() => null) : null;
    setOpening(false);
    // Nowhere on this phone to keep it: the words go into a file instead.
    if (!talk) return onSave();
    setOpen(talk);
  };
  const noStore = !!storeFailed;
  // The extras fold away under one-line rows (one open at a time), so the whole page fits one
  // screen whatever the phone: nothing below the fold, nothing to scroll for.
  const [openRow, setOpenRow] = useState<string | null>(null);
  const fold = (id: string) => ({ open: openRow === id, toggle: () => setOpenRow((o) => (o === id ? null : id)) });
  return (
    <main className="screen end-screen">
      <div className={`end-card ${openRow ? "has-open" : ""}`}>
        <div className="end-main">
          <header className="end-top">
            <div className="end-badge" aria-hidden="true">
              <LogoMark size={34} />
            </div>
            <div>
              <h1>{t("callEnded")}</h1>
              {s.endedBy !== null && <p className="end-by">{s.endedBy ? t("leftCall", { name: s.endedBy }) : t("peerLeft")}</p>}
              {hadCall && <p className="muted small">{people.length ? t("callSummary", { minutes: duration, names: people.join(", ") }) : t("callSummaryAlone", { minutes: duration })}</p>}
            </div>
          </header>

          <nav className="end-actions">
            <button className="tile" onClick={onRejoin}>
              <span className="tile-icon" aria-hidden="true">
                <PhoneIcon />
              </span>
              {t("callAgain")}
            </button>
            {hasTalk && !deleted && (
              <button className="tile" onClick={() => void view()} disabled={opening}>
                <span className="tile-icon" aria-hidden="true">
                  {noStore ? <FileIcon /> : <ChatIcon />}
                </span>
                {noStore ? t("talkSaveFile") : t("viewConversation")}
              </button>
            )}
            <Link className="tile primary end-done" href="/" replace>
              {t("done")}
            </Link>
          </nav>
        </div>

        <div className="end-side">
          {hasTalk && noStore && <p className="small clear-warn">{t("talkStoreFailed")}</p>}

          {hadCall && (
            <div className="end-rows">
              <LearnCard s={s} fold={fold("words")} />
              <NotifyCard room={call.info.room} fold={fold("notify")} />
              {getApp ? (
                <GetAppRow
                  url={getApp}
                  fold={fold("app")}
                  onLater={() => {
                    notNowAfterCall();
                    setGetApp(null);
                  }}
                />
              ) : (
                <AddToHome fold={fold("home")} />
              )}
            </div>
          )}
        </div>
      </div>
      {open &&
        createPortal(
          <TalkSheet
            talk={open}
            onClose={() => setOpen(null)}
            onKept={() => {}}
            onDelete={() => {
              setOpen(null);
              setDeleted(true);
            }}
          />,
          document.body,
        )}
    </main>
  );
}

type Fold = { open: boolean; toggle: () => void };
/** One folded extra on the end screen: a one-line row that opens its panel below it. */
function EndRow({ title, badge, fold, children }: { title: string; badge?: number; fold: Fold; children: ReactNode }) {
  return (
    <section className={`end-row ${fold.open ? "open" : ""}`}>
      <button type="button" className="end-row-head" aria-expanded={fold.open} onClick={fold.toggle}>
        <span>{title}</span>
        {badge ? <b className="end-row-n">{badge}</b> : null}
        <svg className="end-row-chev" viewBox="0 0 24 24" width="18" height="18" {...ICON} aria-hidden="true">
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>
      {fold.open && <div className="end-row-body">{children}</div>}
    </section>
  );
}

const ICON = { fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };

function PhoneIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" {...ICON} aria-hidden="true">
      <path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.5c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z" />
    </svg>
  );
}
/** The same picture as the call's Chat button: lines of words in a box. */
function ChatIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" {...ICON} aria-hidden="true">
      <rect x="3" y="5" width="18" height="14" rx="3" />
      <path d="M7 10h4M13 10h4M7 14h10" />
    </svg>
  );
}
/** An arrow down into a tray: save as a file. */
function FileIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" {...ICON} aria-hidden="true">
      <path d="M12 3.5V15M7.5 11 12 15.5 16.5 11" />
      <path d="M4 17.5v1A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5v-1" />
    </svg>
  );
}
function PlusIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" {...ICON} strokeWidth={2.6} aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}
function TickIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" {...ICON} strokeWidth={2.6} aria-hidden="true">
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}

const A2HS_KEY = "talk.a2hs";
const A2HS_AGAIN_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * After a real call, in a browser tab: suggest keeping Simpatico on the Home Screen. That's what
 * lets an iPhone show "someone's waiting" notifications, and it opens in one tap. "Not now" hides
 * it for a week.
 */
function AddToHome({ fold }: { fold: Fold }) {
  const t = useT();
  const [show, setShow] = useState<null | "ios" | "android" | "other">(null);
  useEffect(() => {
    const env = detectEnv();
    if (env.standalone || env.nativeApp || env.inApp) return;
    try {
      const last = Number(localStorage.getItem(A2HS_KEY) ?? 0);
      if (Date.now() - last < A2HS_AGAIN_MS) return;
    } catch {}
    setShow(env.ios ? "ios" : env.android ? "android" : "other");
  }, []);
  if (!show || show === "other") return null;
  return (
    <EndRow title={t("a2hsTitle")} fold={fold}>
      <p className="small muted">{t("a2hsBody")}</p>
      <p className="small a2hs-steps">{show === "ios" ? t("a2hsIos") : t("a2hsAndroid")}</p>
      <button
        className="link a2hs-later"
        onClick={() => {
          try {
            localStorage.setItem(A2HS_KEY, String(Date.now()));
          } catch {}
          setShow(null);
        }}
      >
        {t("notNow")}
      </button>
    </EndRow>
  );
}

/**
 * After a web call on an iPhone or iPad: the app, folded away like the other extras, in place of
 * the "Add to Home Screen" steps (the app does all that and more).
 */
function GetAppRow({ url, fold, onLater }: { url: string; fold: Fold; onLater: () => void }) {
  const t = useT();
  return (
    <EndRow title={t("getAppEndTitle")} fold={fold}>
      <p className="small muted">{t("getAppWhy")}</p>
      <div className="a2hs-buttons">
        <a className="btn small primary" href={url}>
          {t("getAppButton")}
        </a>
        <button className="link a2hs-later" onClick={onLater}>
          {t("notNow")}
        </button>
      </div>
    </EndRow>
  );
}

/**
 * After a call: one tap to be told when someone's waiting on this call card (and your own).
 * Asked here, not while a call is starting, because a system question on top of a starting
 * camera and mic can interrupt them on iPhones. Already allowed: follows this card silently.
 */
function NotifyCard({ room, fold }: { room: string; fold: Fold }) {
  const t = useT();
  const [show, setShow] = useState(false);
  const text = t("waitingPush", { name: "{name}" });
  useEffect(() => {
    if (!notifyEnabled()) return;
    const perm = pushPermission();
    if (perm === "granted") void followCards(text, { ask: false, extra: room });
    else if (perm === "default") setShow(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [room]);
  if (!show) return null;
  return (
    <EndRow title={t("notifyLabel")} fold={fold}>
      <p className="small muted">{t("notifyHint")}</p>
      <div className="a2hs-buttons">
        <button
          className="btn small primary"
          onClick={() => {
            void followCards(text, { ask: true, extra: room });
            // Answered here: the home screen does not ask the same thing again by itself.
            markNotifyAsked();
            setShow(false);
          }}
        >
          {t("notifyTurnOn")}
        </button>
        <button
          className="link a2hs-later"
          onClick={() => {
            markNotifyAsked();
            setShow(false);
          }}
        >
          {t("notNow")}
        </button>
      </div>
    </EndRow>
  );
}

/**
 * After a call: "Help it hear you next time". Names that came up in this call, picked out on
 * this phone from its captions, one tap to save each to the profile (they then help speech
 * recognition and translation for everyone in your next calls), plus a box for anything it
 * got wrong. Nothing from the call is sent or kept.
 */
function LearnCard({ s, fold }: { s: CallState; fold: Fold }) {
  const t = useT();
  const [saved, setSaved] = useState<string[]>([]);
  const [word, setWord] = useState("");
  const [suggestions] = useState(() => {
    const me = loadProfile();
    const known = [me.name, ...me.words, ...Object.values(s.names)].filter(Boolean);
    return suggestNames(
      s.transcript.filter((l) => l.final).map((l) => l.text),
      known,
      12,
    );
  });
  const clean = (w: string) => w.replace(/[<>"]/g, "").trim().slice(0, 40);
  const same = (a: string, b: string) => a.toLocaleLowerCase() === b.toLocaleLowerCase();
  /** Save words to the profile (or take back ones saved here): each chip turns on and off. */
  const set = (words: string[], on: boolean) => {
    const list = words.map(clean).filter(Boolean);
    if (!list.length) return;
    const me = loadProfile();
    const kept = on ? [...me.words, ...list.filter((w) => !me.words.some((x) => same(x, w)))].slice(-MAX_WORDS) : me.words.filter((x) => !list.some((w) => same(x, w)));
    saveProfile({ ...me, words: kept });
    setSaved((x) => (on ? [...x, ...list.filter((w) => !x.includes(w))] : x.filter((w) => !list.includes(w))));
  };
  const allOn = suggestions.length > 0 && suggestions.every((w) => saved.includes(w));
  const extra = saved.filter((w) => !suggestions.includes(w));
  return (
    <EndRow title={suggestions.length ? t("learnRow") : t("learnTitle")} badge={suggestions.length || undefined} fold={fold}>
      <p className="small muted">{suggestions.length ? t("learnHint") : t("learnHintNone")}</p>
      {suggestions.length > 1 && (
        <button type="button" className="btn small learn-all" onClick={() => set(suggestions, !allOn)}>
          {allOn ? t("learnRemoveAll") : t("learnAddAll")}
        </button>
      )}
      {suggestions.length > 0 && (
        <div className="learn-chips">
          {suggestions.map((w) => {
            const done = saved.includes(w);
            return (
              <button key={w} type="button" className={`chip ${done ? "on" : ""}`} onClick={() => set([w], !done)} aria-pressed={done}>
                {done ? <TickIcon /> : <PlusIcon />}
                {w}
              </button>
            );
          })}
        </div>
      )}
      <form
        className="learn-add"
        onSubmit={(e) => {
          e.preventDefault();
          set([word], true);
          setWord("");
        }}
      >
        <input value={word} onChange={(e) => setWord(e.target.value)} placeholder={t("learnPlaceholder")} maxLength={40} enterKeyHint="done" />
        <button className="btn small" type="submit" disabled={!word.trim()}>
          {t("learnAdd")}
        </button>
      </form>
      {extra.length > 0 && <p className="small learn-saved">
          <TickIcon /> {extra.join(", ")}
        </p>}
      <p className="small muted learn-privacy">{t("learnPrivacy")}</p>
    </EndRow>
  );
}

