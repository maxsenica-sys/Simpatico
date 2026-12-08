"use client";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "@/lib/i18n";
import { isNativeApp } from "@/lib/env";
import { canShareLink, shareText } from "@/lib/native";
import { RECOVERY_DAYS, canContinue, clearTalks, deleteTalk, keepTalk, keepsTalks, listDrafts, listTalks, setKeepTalks, talkText, type SavedTalk } from "@/lib/saved";
import { saveTranscript } from "@/lib/transcriptFile";
import { langInfo } from "@/shared/lang";

type T = ReturnType<typeof useT>;

/** "2026-11-27-10-52" for a file name. */
const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace(/[:T]/g, "-");

const kindName = (t: T, k: SavedTalk["kind"]) => t(k === "inperson" ? "talkInPerson" : k === "group" ? "talkGroup" : "talkCall");
/** Who it was with; a conversation with no names (In person) is called by its kind. */
const titleOf = (t: T, x: SavedTalk) => (x.with.length ? x.with.join(", ") : kindName(t, x.kind));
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

/**
 * Me page: the switch for keeping conversations on this phone, and every conversation on it, the
 * newest first: the kept ones, and the recovery copies nobody has kept yet (each says when it
 * deletes itself). Tapping one opens it to read, with everything that can be done to it in one row
 * at the bottom.
 */
export function SavedTalks() {
  const t = useT();
  const [keep, setKeep] = useState(false);
  const [talks, setTalks] = useState<SavedTalk[] | null>(null);
  const [open, setOpen] = useState<SavedTalk | null>(null);
  const [all, setAll] = useState(false);
  const [askAll, setAskAll] = useState(false);
  const [native, setNative] = useState(false);
  const opener = useRef<HTMLElement | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const refresh = () => Promise.all([listTalks(), listDrafts()]).then(([kept, drafts]) => setTalks([...kept, ...drafts].sort((a, b) => b.startedAt - a.startedAt)));
  useEffect(() => {
    setKeep(keepsTalks());
    setNative(isNativeApp());
    void refresh();
  }, []);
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
    <details className="pgroup">
      <summary>
        <span>
          {t("savedTalks")}
          <small>{talks && talks.length ? `${t("savedTalksSub")} · ${talks.length}` : t("savedTalksSub")}</small>
        </span>
      </summary>
      <div className="pgroup-body" ref={body}>
        <label className="switch-row talk-switch">
          <span>{t("keepTalks")}</span>
          <input
            type="checkbox"
            role="switch"
            className="switch"
            checked={keep}
            onChange={(e) => {
              setKeep(e.target.checked);
              setKeepTalks(e.target.checked);
            }}
          />
        </label>
        <p className="muted small">{t("keepTalksHint")}</p>
        {talks && talks.length === 0 && <p className="talk-empty">{t("noSavedTalks")}</p>}
        {shown.length > 0 && (
          <ul className="talk-list">
            {shown.map((x) => (
              <li key={x.id}>
                <button
                  className={`talk-row ${x.draft ? "draft" : ""}`}
                  onClick={(e) => {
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
      </div>
    </details>
  );
}

/**
 * One conversation, opened: who it was with and when at the top, what was said in the middle (each
 * line as it was said, its translation smaller beneath), and one row of actions fixed at the
 * bottom. A recovery copy says when it deletes itself, with the button that keeps it. Deleting
 * takes two taps: Delete, then Delete for good.
 */
function TalkSheet({ talk, onClose, onKept, onDelete }: { talk: SavedTalk; onClose: () => void; onKept: () => void; onDelete: () => void }) {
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
                      {draft && (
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
                          <TickIcon /> {t("talkKeepThis")}
                        </button>
                      )}
                    </div>
                  )}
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
