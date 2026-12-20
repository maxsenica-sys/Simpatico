"use client";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "@/lib/i18n";
import { isNativeApp } from "@/lib/env";
import { canShareLink, shareText } from "@/lib/native";
import { keepLocked } from "@/lib/usage";
import { KeepLocked } from "./KeepLocked";
import { RECOVERY_DAYS, canContinue, clearTalks, deleteLater, deleteTalk, finishDeletes, keepTalk, keepsTalks, listDrafts, listTalks, setKeepTalks, talkText, undoDelete, type SavedTalk } from "@/lib/saved";
import { saveTranscript } from "@/lib/transcriptFile";
import { langInfo } from "@/shared/lang";

type T = ReturnType<typeof useT>;

/** "2026-11-27-10-52" for a file name. */
const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace(/[:T]/g, "-");

const kindName = (t: T, k: SavedTalk["kind"]) => t(k === "inperson" ? "talkInPerson" : k === "group" ? "talkGroup" : "talkCall");
/**
 * Who it was with; a conversation with no names is called by its kind, and In person also by the
 * other person's language ("In person · Español"), so a list of them tells one from another.
 */
export const titleOf = (t: T, x: SavedTalk) => {
  if (x.with.length) return x.with.join(", ");
  const theirs = x.kind === "inperson" && x.langs[1] ? langInfo(x.langs[1]).native : "";
  return theirs ? `${kindName(t, x.kind)} · ${theirs}` : kindName(t, x.kind);
};
const lengthOf = (t: T, x: SavedTalk) => {
  const mins = Math.round((x.endedAt - x.startedAt) / 60000);
  return mins < 1 ? t("underMinute") : t("minutesShort", { n: String(mins) });
};
/** The day and time it started, the way this phone writes dates. */
const whenOf = (x: SavedTalk, long = false) => {
  const d = new Date(x.startedAt);
  const year = d.getFullYear() === new Date().getFullYear() ? {} : ({ year: "numeric" } as const);
  return d.toLocaleString([], long ? { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" } : { day: "numeric", month: "short", ...year, hour: "numeric", minute: "2-digit" });
};
/** A recovery copy: when it deletes itself, counted in days on the calendar (today, tomorrow, in 2 days). */
const goesOf = (t: T, x: SavedTalk) => {
  const day = (ms: number) => {
    const d = new Date(ms);
    return Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000);
  };
  const n = day(x.expires ?? 0) - day(Date.now());
  return n <= 0 ? t("talkGoesToday") : n === 1 ? t("talkGoesTomorrow") : t("talkGoesDays", { n: String(n) });
};

/** How long "Conversation deleted · Undo" stays after a swipe. */
const UNDO_MS = 6000;
/** A row swiped this far across (of its width) is deleted on letting go, without tapping Delete. */
const SWIPE_AWAY = 0.6;
/** The row sliding off before it leaves the list (keep in step with .talk-item[data-gone] in globals.css). */
const SLIDE_MS = 180;

/** One finger on one row, from touching down to letting go. */
type Swipe = {
  talk: SavedTalk;
  pointer: number;
  li: HTMLElement;
  x0: number;
  y0: number;
  /** How far the row already stood open when the finger came down. */
  base: number;
  /** The width of the Delete action behind the row: how far an open row stands. */
  reveal: number;
  width: number;
  /** Which way the row slides: left (-1), or right (1) in right-to-left languages. */
  dir: 1 | -1;
  /** "wait": not yet clear which way the finger is going. "no": it is scrolling the page. */
  mode: "wait" | "drag" | "no";
  pull: number;
  /** This touch closed another row: it does nothing else. */
  quiet: boolean;
};

/**
 * Me page: the switch for keeping conversations on this phone, and every conversation on it, the
 * newest first: the kept ones, and the recovery copies nobody has kept yet (each says when it
 * deletes itself). Tapping one opens it to read, with everything that can be done to it in one row
 * at the bottom.
 *
 * A row also swipes sideways (towards the start of the line: left, or right in right-to-left
 * languages) to show a red Delete behind it; swiped most of the way across, it is deleted on
 * letting go. Either way the conversation only leaves the list: "Conversation deleted · Undo"
 * shows for a few seconds, and it is really deleted when that goes away or the page is left
 * (lib/saved.ts, deleteLater). With a keyboard or a screen reader, deleting stays where it was:
 * open the conversation, Delete.
 */
export function SavedTalks() {
  const t = useT();
  const [keep, setKeep] = useState(false);
  /** Paid plans on, and this phone has no plan: keeping is shown locked (lib/usage.ts keepLocked). */
  const [locked, setLocked] = useState(false);
  const [talks, setTalks] = useState<SavedTalk[] | null>(null);
  const [open, setOpen] = useState<SavedTalk | null>(null);
  const [all, setAll] = useState(false);
  const [askAll, setAskAll] = useState(false);
  const [native, setNative] = useState(false);
  /** The row left open with its Delete showing (one at a time). */
  const [swiped, setSwiped] = useState<string | null>(null);
  /** Just swiped away: out of the list, Undo on offer. */
  const [gone, setGone] = useState<SavedTalk | null>(null);
  const goneNow = useRef<SavedTalk | null>(null);
  const goneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const swipe = useRef<Swipe | null>(null);
  const noClickUntil = useRef(0);
  const opener = useRef<HTMLElement | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const refresh = () =>
    Promise.all([listTalks(), listDrafts()]).then(([kept, drafts]) => {
      const list = [...kept, ...drafts].sort((a, b) => b.startedAt - a.startedAt);
      setTalks(list);
      return list;
    });
  /** The Undo offer is over (its time ran out, another row was deleted, the page is being left): really delete. */
  const settle = () => {
    if (goneTimer.current) clearTimeout(goneTimer.current);
    goneTimer.current = null;
    if (!goneNow.current) return;
    goneNow.current = null;
    setGone(null);
    void finishDeletes();
  };
  useEffect(() => {
    setKeep(keepsTalks());
    setLocked(keepLocked());
    setNative(isNativeApp());
    // A page closed with Undo still showing never got to delete: do it now, before listing.
    // Opened from the home screen's "View" (?talk=<id>): that conversation opens straight away.
    void finishDeletes()
      .then(refresh)
      .then((list) => {
        const want = new URLSearchParams(location.search).get("talk");
        if (!want) return;
        const u = new URL(location.href);
        u.searchParams.delete("talk");
        history.replaceState(history.state, "", u.pathname + u.search);
        const found = list.find((x) => x.id === want);
        if (found) setOpen(found);
      });
    // Leaving (another page, the app put away, the tab closed) ends the Undo offer: nothing is
    // left half deleted. If the phone gives no time for it, the line above finishes it next time.
    const onHide = () => document.visibilityState === "hidden" && settle();
    window.addEventListener("pagehide", settle);
    document.addEventListener("visibilitychange", onHide);
    return () => {
      window.removeEventListener("pagehide", settle);
      document.removeEventListener("visibilitychange", onHide);
      settle();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // An open row closes on a touch anywhere else on the page, and on Escape.
  useEffect(() => {
    if (!swiped) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target as Element | null)?.closest?.(".talk-item")) setSwiped(null);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setSwiped(null);
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
  }, [swiped]);

  /** Out of the list at once, with Undo; deleted for real when the offer ends (see settle). */
  const remove = (x: SavedTalk) => {
    settle();
    setSwiped(null);
    // A phone that cannot write the note down gets no Undo: deleted straight away.
    if (!deleteLater(x.id)) return void deleteTalk(x.id).then(refresh);
    setTalks((list) => list?.filter((y) => y.id !== x.id) ?? list);
    goneNow.current = x;
    setGone(x);
    goneTimer.current = setTimeout(settle, UNDO_MS);
  };
  /** Back exactly where it was: the list is in time order, and nothing of it was thrown away. */
  const undo = () => {
    const x = goneNow.current;
    if (!x) return;
    if (goneTimer.current) clearTimeout(goneTimer.current);
    goneTimer.current = null;
    goneNow.current = null;
    setGone(null);
    void undoDelete(x).then(refresh);
  };
  /** The row slides off the side, then leaves the list. */
  const slideAway = (li: HTMLElement, x: SavedTalk) => {
    if (li.dataset.gone) return;
    li.dataset.gone = "1";
    const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    window.setTimeout(() => remove(x), still ? 0 : SLIDE_MS);
  };

  // Swiping. The finger's movement is followed on the row itself (no redraw per movement); only
  // where it comes to rest (open or closed) is kept as state. Up-and-down movement is left to the
  // page (touch-action: pan-y on the row), so the list scrolls as before: a swipe only begins once
  // the finger has clearly gone sideways.
  const onSwipeDown = (e: React.PointerEvent<HTMLLIElement>, x: SavedTalk) => {
    if (!e.isPrimary || (e.pointerType === "mouse" && e.button !== 0)) return;
    const li = e.currentTarget;
    if (li.dataset.gone) return;
    const quiet = !!swiped && swiped !== x.id;
    if (quiet) setSwiped(null);
    const reveal = li.querySelector<HTMLElement>(".talk-del-in")?.offsetWidth || 88;
    swipe.current = { talk: x, pointer: e.pointerId, li, x0: e.clientX, y0: e.clientY, base: swiped === x.id ? reveal : 0, reveal, width: li.offsetWidth, dir: getComputedStyle(li).direction === "rtl" ? 1 : -1, mode: "wait", pull: 0, quiet };
  };
  const onSwipeMove = (e: React.PointerEvent<HTMLLIElement>) => {
    const s = swipe.current;
    if (!s || e.pointerId !== s.pointer || s.mode === "no") return;
    // A mouse let go somewhere else: that press is over.
    if (e.pointerType === "mouse" && e.buttons === 0) return void (swipe.current = null);
    const dx = e.clientX - s.x0;
    const dy = e.clientY - s.y0;
    if (s.mode === "wait") {
      if (Math.abs(dy) > 8 && Math.abs(dy) >= Math.abs(dx)) return void (s.mode = "no");
      if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy) * 1.5) return;
      s.mode = "drag";
      try {
        s.li.setPointerCapture(s.pointer);
      } catch {}
      s.li.style.setProperty("--reveal", `${s.reveal}px`);
      s.li.dataset.drag = "1";
    }
    s.pull = Math.max(0, Math.min(s.width, s.base + dx * s.dir));
    s.li.style.setProperty("--pull", `${s.pull * s.dir}px`);
    s.li.toggleAttribute("data-full", s.pull > s.width * SWIPE_AWAY);
  };
  const onSwipeEnd = (e: React.PointerEvent<HTMLLIElement>, cancelled = false) => {
    const s = swipe.current;
    if (!s || e.pointerId !== s.pointer) return;
    swipe.current = null;
    // The tap that ends a swipe, or that closed another row, opens nothing.
    if (s.quiet || s.mode === "drag") noClickUntil.current = Date.now() + 400;
    if (s.mode !== "drag") return;
    delete s.li.dataset.drag;
    s.li.removeAttribute("data-full");
    s.li.style.removeProperty("--pull");
    // The phone took the touch back (it became a scroll): the row goes back to where it was.
    if (cancelled) return;
    if (s.pull > s.width * SWIPE_AWAY) return slideAway(s.li, s.talk);
    // Open from a short pull; an open row closes once it is pushed a little way back.
    const stays = s.pull > s.reveal * (s.base ? 0.6 : 0.4);
    setSwiped((now) => (stays ? s.talk.id : now === s.talk.id ? null : now));
  };

  /** Back to the list: to the row that was opened, or (it was deleted) to the first thing left. */
  const close = (gone = false) => {
    setOpen(null);
    requestAnimationFrame(() => {
      const row = !gone && opener.current?.isConnected ? opener.current : body.current?.querySelector<HTMLElement>(".talk-row, .switch");
      row?.focus();
    });
  };
  const shown = talks ? (all ? talks : talks.slice(0, 5)) : [];
  const anyDraft = !!talks?.some((x) => x.draft);
  return (
    // Its own page of the Me tab (Me > Saved conversations), which gives it its title.
    <div className="talks" ref={body}>
      <label className="switch-row talk-switch">
        <span>{t("keepTalks")}</span>
        <input
          type="checkbox"
          role="switch"
          className="switch"
          checked={keep}
          disabled={locked}
          aria-describedby={locked ? "keep-locked-why" : undefined}
          onChange={(e) => {
            setKeep(e.target.checked);
            setKeepTalks(e.target.checked);
          }}
        />
      </label>
      {locked ? (
        <div id="keep-locked-why">
          <KeepLocked />
        </div>
      ) : (
        <p className="muted small">{t("keepTalksHint")}</p>
      )}
      {talks && talks.length === 0 && <p className="talk-empty">{t("noSavedTalks")}</p>}
      {shown.length > 0 && (
        <ul className="talk-list">
          {shown.map((x) => (
            <li
              key={x.id}
              className={`talk-item ${swiped === x.id ? "open" : ""}`}
              onPointerDown={(e) => onSwipeDown(e, x)}
              onPointerMove={onSwipeMove}
              onPointerUp={(e) => onSwipeEnd(e)}
              onPointerCancel={(e) => onSwipeEnd(e, true)}
            >
              {/* Behind the row, seen only while it is slid aside (out of reach of the keyboard and screen readers until then). */}
              <button
                className="talk-del"
                aria-label={`${t("talkDelete")}: ${titleOf(t, x)}`}
                onClick={(e) => {
                  if (Date.now() < noClickUntil.current) return;
                  const li = e.currentTarget.closest<HTMLElement>(".talk-item");
                  if (li) slideAway(li, x);
                }}
              >
                <span className="talk-del-in">
                  <TrashIcon />
                  <span>{t("talkDelete")}</span>
                </span>
              </button>
              <button
                className={`talk-row ${x.draft ? "draft" : ""}`}
                onClick={(e) => {
                  if (Date.now() < noClickUntil.current) return;
                  // A tap on a row that stands open (or while another does) only closes it.
                  if (swiped) return setSwiped(null);
                  opener.current = e.currentTarget;
                  setOpen(x);
                }}
              >
                <span className={`talk-kind ${x.kind}`} aria-hidden="true">
                  <KindIcon kind={x.kind} />
                </span>
                <span className="talk-main">
                  <b dir="auto">{titleOf(t, x)}</b>
                  <span className="talk-facts">
                    <span>{whenOf(x)}</span>
                    {x.with.length > 0 && <span>{kindName(t, x.kind)}</span>}
                    <span>{lengthOf(t, x)}</span>
                    <span>{t("talkLines", { n: String(x.lines.length) })}</span>
                  </span>
                  {x.draft && <span className="talk-goes">{goesOf(t, x)}</span>}
                </span>
                <span className="talk-chev" aria-hidden="true">
                  ›
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {talks && talks.length > 5 && !all && (
        <button className="btn talk-more" onClick={() => setAll(true)}>
          {t("talkShowAll", { n: String(talks.length) })}
        </button>
      )}
      {anyDraft && <p className="muted small">{t("talkNotKeptHelp", { n: String(RECOVERY_DAYS) })}</p>}
      {talks && talks.length > 0 && (
        // Two steps, here on the page: the first tap only asks.
        askAll ? (
          <div className="talk-confirm" role="group" aria-label={t("talkDeleteAll")}>
            <p>{t("talkDeleteAllAsk")}</p>
            <div className="talk-confirm-actions">
              <button className="btn" autoFocus onClick={() => setAskAll(false)}>
                {t("cancel")}
              </button>
              <button
                className="btn danger"
                onClick={() => {
                  setAskAll(false);
                  // Everything goes, a conversation still on offer under Undo included.
                  if (goneTimer.current) clearTimeout(goneTimer.current);
                  goneTimer.current = null;
                  goneNow.current = null;
                  setGone(null);
                  void clearTalks().then(refresh);
                }}
              >
                {t("talkDeleteForGood")}
              </button>
            </div>
          </div>
        ) : (
          <button className="btn talk-more talk-clear" onClick={() => setAskAll(true)}>
            {t("talkDeleteAll")}
          </button>
        )
      )}
      <p className="muted small">
        {t("savedStorageNote")}
        {native ? ` ${t("savedFilesNote")}` : ""}
      </p>
      {open &&
        createPortal(
          <TalkSheet
            talk={open}
            onClose={() => close()}
            onKept={() => void refresh()}
            onDelete={() => {
              const id = open.id;
              void deleteTalk(id)
                .then(refresh)
                .then(() => close(true));
            }}
          />,
          document.body,
        )}
      {/* Above the bar at the bottom of the screen, on top of everything else on the page. */}
      {gone &&
        createPortal(
          <div className="undo-bar">
            <div className="undo-bar-in" role="status">
              <span>{t("talkDeleted")}</span>
              <button onClick={undo}>{t("undo")}</button>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}

/**
 * One conversation, opened: who it was with and when at the top, what was said in the middle (each
 * line as it was said, its translation smaller beneath), and one row of actions fixed at the
 * bottom. A recovery copy says when it deletes itself, with the button that keeps it. Deleting
 * takes two taps: Delete, then Delete for good.
 */
export function TalkSheet({ talk, onClose, onKept, onDelete }: { talk: SavedTalk; onClose: () => void; onKept: () => void; onDelete: () => void }) {
  const t = useT();
  const router = useRouter();
  const root = useRef<HTMLDivElement>(null);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const copyBtn = useRef<HTMLButtonElement>(null);
  const cancelBtn = useRef<HTMLButtonElement>(null);
  const deleteBtn = useRef<HTMLButtonElement>(null);
  const [kept, setKept] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [copied, setCopied] = useState(false);
  const [shares, setShares] = useState(false);
  const fileShare = useRef(false);
  const title = titleOf(t, talk);
  const draft = !!talk.draft && !kept;
  const resumable = canContinue(talk);
  const langs = talk.langs.filter(Boolean).map((l) => langInfo(l).native);

  // The phone's own share sheet where it can take a file (or, in the app, the words); otherwise
  // the same button saves a file.
  useEffect(() => {
    try {
      fileShare.current = !!navigator.canShare?.({ files: [new File(["x"], "x.txt", { type: "text/plain" })] });
    } catch {}
    setShares(fileShare.current || (isNativeApp() && canShareLink()));
  }, []);
  // A dialog: focus goes into it, Escape closes it (the delete question first), Tab stays inside,
  // and the page behind does not scroll.
  const state = useRef({ confirm, onClose });
  state.current = { confirm, onClose };
  useEffect(() => {
    closeBtn.current?.focus();
    const page = document.documentElement;
    const before = page.style.overflow;
    page.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      const el = root.current;
      if (!el) return;
      if (e.key === "Escape") {
        e.preventDefault();
        if (state.current.confirm) setConfirm(false);
        else state.current.onClose();
        return;
      }
      if (e.key !== "Tab") return;
      const stops = [...el.querySelectorAll<HTMLElement>("button:not([disabled]), [tabindex='0']")];
      const first = stops[0];
      const last = stops[stops.length - 1];
      const at = document.activeElement as HTMLElement | null;
      if (!at || !el.contains(at)) {
        e.preventDefault();
        first?.focus();
      } else if (e.shiftKey && at === first) {
        e.preventDefault();
        last?.focus();
      } else if (!e.shiftKey && at === last) {
        e.preventDefault();
        first?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      page.style.overflow = before;
      document.removeEventListener("keydown", onKey);
    };
  }, []);
  // The delete question opens on its safe answer; closing it goes back to the Delete button.
  const asked = useRef(false);
  useEffect(() => {
    if (confirm) cancelBtn.current?.focus();
    else if (asked.current) deleteBtn.current?.focus();
    asked.current = confirm;
  }, [confirm]);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (copiedTimer.current && clearTimeout(copiedTimer.current)), []);

  const text = () => talkText(talk, { you: t("you"), them: t("talkThem"), title: kindName(t, talk.kind) });
  const share = async () => {
    const words = text();
    if (!fileShare.current && isNativeApp()) {
      if (await shareText(words, title)) return;
      if (navigator.share) return void (await navigator.share({ text: words, title }).catch(() => {}));
    }
    await saveTranscript(words, `simpatico-${stamp(talk.startedAt)}.txt`);
  };
  const copy = async () => {
    const words = text();
    let ok = false;
    try {
      await navigator.clipboard.writeText(words);
      ok = true;
    } catch {
      // Phones that only let a page copy from a text box it has selected.
      const box = document.createElement("textarea");
      box.value = words;
      box.setAttribute("readonly", "");
      box.style.cssText = "position:fixed;top:0;left:0;opacity:0";
      document.body.appendChild(box);
      box.select();
      try {
        ok = document.execCommand("copy");
      } catch {}
      box.remove();
      copyBtn.current?.focus();
    }
    if (!ok) return;
    setCopied(true);
    if (copiedTimer.current) clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(false), 2000);
  };

  const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return (
    <div ref={root} className="talk-sheet" role="dialog" aria-modal="true" aria-labelledby="talk-sheet-title">
      <div className="talk-sheet-in">
        <header className="talk-top">
          <span className={`talk-kind ${talk.kind}`} aria-hidden="true">
            <KindIcon kind={talk.kind} />
          </span>
          <div className="talk-id">
            <h2 id="talk-sheet-title" dir="auto">
              {title}
            </h2>
            <p className="talk-facts">
              {talk.with.length > 0 && <span>{kindName(t, talk.kind)}</span>}
              <span>{lengthOf(t, talk)}</span>
              <span>{t("talkLines", { n: String(talk.lines.length) })}</span>
              {langs.map((l) => (
                <span key={l}>{l}</span>
              ))}
            </p>
            <p className="talk-date">{whenOf(talk, true)}</p>
          </div>
          <button ref={closeBtn} className="round-btn" aria-label={t("close")} title={t("close")} onClick={onClose}>
            ×
          </button>
        </header>

        <div className="talk-body" tabIndex={0}>
          {talk.lines.map((l, i) => {
            const before = talk.lines[i - 1];
            const who = l.who === "me" ? t("you") : l.name || t("talkThem");
            // Who is speaking is said once, when it changes, with the time.
            const lead = !before || before.who !== l.who || (before.name ?? "") !== (l.name ?? "");
            return (
              <div key={i} className={`talk-turn ${l.who} ${lead ? "lead" : ""}`}>
                {lead && (
                  <span className="talk-who">
                    <bdi>{who}</bdi>
                    <span>· {time(l.at)}</span>
                  </span>
                )}
                <div className="talk-bubble">
                  <p dir="auto">{l.said || l.read}</p>
                  {l.said && l.read && (
                    <p className="talk-other" dir="auto">
                      {l.read}
                    </p>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <footer className="talk-bar">
          {confirm ? (
            <div className="talk-confirm" role="group" aria-labelledby="talk-ask">
              <p id="talk-ask">{t("talkDeleteAsk")}</p>
              <div className="talk-confirm-actions">
                <button ref={cancelBtn} className="btn" onClick={() => setConfirm(false)}>
                  {t("cancel")}
                </button>
                <button className="btn danger" onClick={onDelete}>
                  {t("talkDeleteForGood")}
                </button>
              </div>
            </div>
          ) : (
            <>
              {(draft || kept || resumable) && (
                <div className="talk-keep">
                  {draft && <p className="talk-goes">{goesOf(t, talk)}</p>}
                  {kept && (
                    <p className="talk-kept" role="status">
                      <TickIcon /> {t("talkKept")}
                    </p>
                  )}
                  {(resumable || draft) && (
                    <div className="talk-keep-actions">
                      {resumable && (
                        <button className="btn primary" onClick={() => router.push(`/talk?continue=${encodeURIComponent(talk.id)}`)}>
                          {t("ipContinueTalk")}
                        </button>
                      )}
                      {draft && !keepLocked() && (
                        <button
                          className={`btn ${resumable ? "" : "primary"}`}
                          onClick={() => {
                            // Say "kept" only once it is truly written.
                            void keepTalk(talk.id).then((ok) => {
                              if (!ok) return;
                              setKept(true);
                              onKept();
                              closeBtn.current?.focus();
                            });
                          }}
                        >
                          {t("talkKeepThis")}
                        </button>
                      )}
                    </div>
                  )}
                  {/* Paid plans on, and no plan: a recovery copy can't be kept. */}
                  {draft && keepLocked() && <KeepLocked />}
                </div>
              )}
              <div className="talk-actions">
                <button className="talk-act" onClick={() => void share()}>
                  {shares ? <ShareIcon /> : <FileIcon />}
                  <span>{shares ? t("share") : t("talkSaveFile")}</span>
                </button>
                <button ref={copyBtn} className={`talk-act ${copied ? "done" : ""}`} onClick={() => void copy()}>
                  {copied ? <TickIcon size={22} /> : <CopyIcon />}
                  <span aria-live="polite">{copied ? t("copied") : t("talkCopy")}</span>
                </button>
                <i className="talk-sep" aria-hidden="true" />
                <button ref={deleteBtn} className="talk-act danger" onClick={() => setConfirm(true)}>
                  <TrashIcon />
                  <span>{t("talkDelete")}</span>
                </button>
              </div>
            </>
          )}
        </footer>
      </div>
    </div>
  );
}

const ICON = { viewBox: "0 0 24 24", width: 22, height: 22, fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };

/** The same pictures as the home screen's buttons: a camera for a call, people for a group, two speech bubbles for In person. */
function KindIcon({ kind }: { kind: SavedTalk["kind"] }) {
  if (kind === "inperson")
    return (
      <svg {...ICON}>
        <path d="M4.5 3.5h8a2 2 0 0 1 2 2V9a2 2 0 0 1-2 2H8.5l-3 2.5V11h-1a2 2 0 0 1-2-2V5.5a2 2 0 0 1 2-2z" />
        <path d="M19.5 20.5h-8a2 2 0 0 1-2-2V15a2 2 0 0 1 2-2h4l3-2.5V13h1a2 2 0 0 1 2 2v3.5a2 2 0 0 1-2 2z" />
      </svg>
    );
  if (kind === "group")
    return (
      <svg {...ICON}>
        <circle cx="9" cy="8.5" r="3.5" />
        <path d="M2.5 20c0-3.6 2.9-6 6.5-6s6.5 2.4 6.5 6" />
        <circle cx="17" cy="9" r="2.6" />
        <path d="M17.5 14c2.4.3 4 2.2 4 5" />
      </svg>
    );
  return (
    <svg {...ICON}>
      <rect x="2.5" y="6" width="13" height="12" rx="3" />
      <path d="M15.5 10.5 21 7.5v9l-5.5-3" />
    </svg>
  );
}
function ShareIcon() {
  return (
    <svg {...ICON}>
      <path d="M12 15V3.5M7.5 7.5 12 3l4.5 4.5" />
      <path d="M6 11H5a1.5 1.5 0 0 0-1.5 1.5v7A1.5 1.5 0 0 0 5 21h14a1.5 1.5 0 0 0 1.5-1.5v-7A1.5 1.5 0 0 0 19 11h-1" />
    </svg>
  );
}
function FileIcon() {
  return (
    <svg {...ICON}>
      <path d="M12 3.5V15M7.5 11 12 15.5 16.5 11" />
      <path d="M4 17.5v1A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5v-1" />
    </svg>
  );
}
function CopyIcon() {
  return (
    <svg {...ICON}>
      <rect x="8.5" y="8.5" width="12" height="12" rx="2.5" />
      <path d="M15.5 5.5v-.5A1.5 1.5 0 0 0 14 3.5H5A1.5 1.5 0 0 0 3.5 5v9A1.5 1.5 0 0 0 5 15.5h.5" />
    </svg>
  );
}
function TrashIcon() {
  return (
    <svg {...ICON}>
      <path d="M4 6.5h16M9.5 6.5V4.5h5v2M6.5 6.5l.8 12.2A1.5 1.5 0 0 0 8.8 20h6.4a1.5 1.5 0 0 0 1.5-1.3l.8-12.2M10 10.5v5.5M14 10.5v5.5" />
    </svg>
  );
}
function TickIcon({ size = 18 }: { size?: number }) {
  return (
    <svg {...ICON} width={size} height={size} strokeWidth={2.4}>
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}
