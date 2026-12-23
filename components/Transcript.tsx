"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MediaError, MediaRef, TranscriptLine } from "@/lib/call";
import { useT } from "@/lib/i18n";
import { ChatLine } from "./ChatLine";
import { TYPED_MAX } from "@/shared/protocol";
import { ChatPip, type PipProps } from "./ChatPip";

export function Transcript({
  lines,
  names,
  onSave,
  onClose,
  onReport,
  onType,
  onMedia,
  pip,
}: {
  lines: TranscriptLine[];
  names: Record<string, string> | null;
  onSave: () => void;
  onClose: () => void;
  /** "Not right?" on a received line, once the person has agreed: send it to improve translations. */
  onReport?: (id: string) => void;
  /** Type to talk; returns false when it couldn't be sent. */
  onType?: (text: string) => boolean;
  /** Send a photo or video into the messages; resolves with what went wrong, if anything. */
  onMedia?: (file: File) => Promise<MediaError | null>;
  /** The call's video, kept in view over the messages (the other person, and you). */
  pip?: PipProps;
}) {
  const t = useT();
  const closeBtn = useRef<HTMLButtonElement>(null);
  /** The messages' own scrolling list, and whether the reader is at its end (following the newest). */
  const body = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const [draft, setDraft] = useState("");
  const [view, setView] = useState<MediaRef | null>(null);
  const [mediaError, setMediaError] = useState<MediaError | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  // The box grows with what you type or paste, up to about six lines, then scrolls.
  useEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 148)}px`;
  }, [draft]);
  const submit = () => {
    if (!draft.trim() || !onType?.(draft)) return;
    setDraft("");
    // What you just sent is what you want to see, wherever you had scrolled to.
    atEnd.current = true;
  };
  const pick = async (files: FileList | null) => {
    if (!files || !onMedia) return;
    setMediaError(null);
    for (const f of Array.from(files).slice(0, 10)) {
      const err = await onMedia(f);
      if (err) setMediaError(err);
    }
    if (picker.current) picker.current.value = "";
  };
  // The room the messages leave for the small video tile while it rests at the top or the bottom.
  const [clear, setClear] = useState({ top: 0, bottom: 0 });
  // Reading the newest messages: they stay in view, whole, whatever changes. A sentence still
  // being said grows inside its bubble, and its other language is added under it later: the list
  // used to move only when a new bubble was added, so the end of a long sentence sat below the
  // edge until it was scrolled by hand. Scrolled back to read earlier messages: nothing moves.
  /** The list's shape when last looked at, to tell a scroll the reader made from the list changing. */
  const shape = useRef("");
  const shapeOf = (el: HTMLElement) => `${el.scrollHeight}:${el.clientHeight}:${el.clientWidth}`;
  const toEnd = () => {
    const el = body.current;
    if (!el) return;
    if (atEnd.current) el.scrollTop = el.scrollHeight;
    shape.current = shapeOf(el);
  };
  const said = lines.map((l) => `${l.id}:${l.text.length}:${l.other?.length ?? 0}:${l.media ? (l.media.progress !== undefined ? "sending" : l.media.failed ? "failed" : "sent") : ""}`).join("|");
  useLayoutEffect(toEnd, [said, clear.top, clear.bottom]);
  // The list itself changing size (the keyboard, the phone turned, the box you type in growing).
  useEffect(() => {
    const el = body.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(toEnd);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // A dialog takes focus when it opens, so keyboard and screen-reader users land inside it.
  useEffect(() => {
    closeBtn.current?.focus();
  }, []);

  return (
    <div
      className="sheet"
      role="dialog"
      aria-modal="true"
      aria-label={t("transcript")}
      onClick={(e) => e.stopPropagation()}
    >
      <header className="sheet-head">
        <h2>{t("transcript")}</h2>
        <div className="sheet-actions">
          <button ref={closeBtn} className="round-btn" aria-label={t("close")} title={t("close")} onClick={onClose}>
            ×
          </button>
        </div>
      </header>
      <div className="sheet-mid" style={{ ["--pip-top" as string]: `${clear.top}px`, ["--pip-bottom" as string]: `${clear.bottom}px` }}>
      <div
        className="sheet-body"
        ref={body}
        aria-live="polite"
        // A photo or a clip takes its room once it has loaded.
        onLoadCapture={toEnd}
        onLoadedMetadataCapture={toEnd}
        onScroll={(e) => {
          const el = e.currentTarget;
          const end = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
          // Away from the end with the list as it was: the reader scrolled back. With the list
          // changed (the phone turned, words reflowed): it moved under a reader who was following.
          const same = shapeOf(el) === shape.current;
          if (end || same) atEnd.current = end;
          if (!same) toEnd();
        }}
      >
        {lines.length === 0 && <p className="muted">{t("nothingYet")}</p>}
        {lines.map((l, i) => {
          const before = lines[i - 1];
          // Who is speaking is said once, where it changes (as in a saved conversation).
          const lead = !before || before.who !== l.who || before.from !== l.from;
          const who = l.who === "me" ? t("you") : (names && l.from && names[l.from]) || "";
          return (
            <ChatLine key={l.id} line={l} who={who} lead={lead} onReport={onReport ? () => onReport(l.id) : undefined}>
              {l.media ? <MediaBubble m={l.media} onOpen={() => setView(l.media!)} /> : undefined}
            </ChatLine>
          );
        })}
      </div>
      {pip && <ChatPip {...pip} onClear={setClear} />}
      </div>
      <footer className="sheet-foot">
        {mediaError && (
          <p className="media-error" role="alert">
            {t(mediaError === "too-big" ? "mediaTooBig" : mediaError === "bad-type" ? "mediaBadType" : mediaError === "offline" ? "mediaOffline" : "mediaFailedLong")}
          </p>
        )}
        {onType && (
          <form
            className="type-row"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            {onMedia && (
              <>
                <button type="button" className="attach-btn" aria-label={t("attachMedia")} title={t("attachMedia")} onClick={() => picker.current?.click()}>
                  <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <rect x="3" y="5" width="18" height="14" rx="3" />
                    <circle cx="9" cy="10" r="1.8" />
                    <path d="M21 16l-5.5-5.5L7 19" />
                  </svg>
                </button>
                <input ref={picker} type="file" accept="image/*,video/*" multiple hidden onChange={(e) => pick(e.target.files)} />
              </>
            )}
            <div className="type-field">
              <textarea
                ref={field}
                rows={1}
                value={draft}
                onChange={(e) => setDraft(clip(e.target.value, TYPED_MAX))}
                onKeyDown={(e) => {
                  // A keyboard's Enter sends (Shift+Enter for a new line); on a phone Return makes a new line and Send sends.
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && window.matchMedia("(hover: hover) and (pointer: fine)").matches) {
                    e.preventDefault();
                    submit();
                  }
                }}
                placeholder={t("typePlaceholder")}
                aria-label={t("typePlaceholder")}
                maxLength={TYPED_MAX}
                autoComplete="off"
              />
              {draft.length > TYPED_MAX * 0.8 && (
                <span className={`type-count ${draft.length >= TYPED_MAX ? "full" : ""}`} aria-live="polite">
                  {draft.length}/{TYPED_MAX}
                </span>
              )}
            </div>
            <button className="btn primary small" type="submit" disabled={!draft.trim()}>
              {t("typeSend")}
            </button>
          </form>
        )}
        {lines.some((l) => l.final) && (
          <button className="btn small chat-save" onClick={onSave}>
            {t("talkSaveFile")}
          </button>
        )}
      </footer>
      {view && <MediaViewer m={view} onClose={() => setView(null)} />}
    </div>
  );
}

/** At most `max` long, and never ending on half of an emoji (one is two units long, and a cut between them leaves a broken character). */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}

/** A photo or video in the messages: tap to see it full size. Shows progress while it's sending. */
function MediaBubble({ m, onOpen }: { m: MediaRef; onOpen: () => void }) {
  const t = useT();
  return (
    <div className="media-bubble">
      <button className="media-thumb" onClick={onOpen} aria-label={t(m.kind === "image" ? "mediaPhoto" : "mediaVideo")}>
        {m.kind === "image" ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={m.url} alt="" loading="lazy" />
        ) : (
          <>
            <video src={`${m.url}#t=0.1`} preload="metadata" muted playsInline />
            <span className="media-play" aria-hidden="true">▶</span>
          </>
        )}
      </button>
      {m.progress !== undefined && <span className="media-status">{t("mediaSending", { pct: String(Math.round(m.progress * 100)) })}</span>}
      {m.failed && <span className="media-status failed">{t("mediaFailed")}</span>}
    </div>
  );
}

/** Full screen, with Save. */
function MediaViewer({ m, onClose }: { m: MediaRef; onClose: () => void }) {
  const t = useT();
  return (
    <div className="media-viewer" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="media-viewer-body" onClick={(e) => e.stopPropagation()}>
        {m.kind === "image" ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={m.url} alt="" />
        ) : (
          <video src={m.url} controls autoPlay playsInline />
        )}
      </div>
      <div className="media-viewer-bar" onClick={(e) => e.stopPropagation()}>
        <a className="btn small" href={m.url} download>
          {t("mediaSave")}
        </a>
        <span className="muted small">{t("mediaKept")}</span>
        <button className="round-btn" aria-label={t("close")} onClick={onClose}>
          ×
        </button>
      </div>
    </div>
  );
}
