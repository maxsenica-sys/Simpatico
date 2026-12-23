"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { thumbStyle } from "./CaptionBox";
import type { TranscriptLine } from "@/lib/call";
import { useT } from "@/lib/i18n";

/** Stays open while you talk and this long after your last words. */
const SHOW_MS = 4_000;
/** Opened by touching it: stays open this long after your last touch. */
const TOUCH_MS = 6_000;

/**
 * "You": what speech recognition heard you say, so you can check it at a glance, and scroll back
 * through it if a word came out wrong. A small box under the buttons. At rest it is one faint
 * line (your last words); while you talk, or when you touch it, it grows to a few lines (no more,
 * so the other person stays in view) with a scroll bar, and you can scroll back through what you
 * said; "Latest" jumps back. Left alone, it settles to one line again. Nothing is cut off with "…".
 */
export function OwnWords({ lines, lastAt, speaking, hint }: { lines: TranscriptLine[]; lastAt: number | null; speaking: boolean; hint: boolean }) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const [atBottom, setAtBottom] = useState(true);
  const [bar, setBar] = useState<{ top: number; height: number } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [touchedAt, setTouchedAt] = useState(0);

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  /** The box's shape when last looked at, and when a finger or the wheel was last on it: to tell a scroll the reader made from the box changing under the words. */
  const shape = useRef("");
  const shapeOf = (el: HTMLElement) => `${el.scrollHeight}:${el.clientHeight}:${el.clientWidth}`;
  const handAt = useRef(0);
  const hand = () => {
    handAt.current = Date.now();
  };
  const measure = (byReader = false) => {
    const el = box.current;
    if (!el) return;
    shape.current = shapeOf(el);
    const over = el.scrollHeight - el.clientHeight;
    const end = over - el.scrollTop < 8;
    // Only the reader's own scroll takes them away from the newest words.
    if (end || byReader) setAtBottom(end);
    if (over <= 2) return setBar(null);
    // Shares of the track (which also runs beside the "You" label), not pixels of the text box.
    setBar({ height: Math.min(100, (el.clientHeight / el.scrollHeight) * 100), top: Math.min(1, Math.max(0, el.scrollTop / over)) });
  };

  const touched = now - touchedAt < TOUCH_MS;
  const talking = speaking || (lastAt !== null && now - lastAt < SHOW_MS);
  // Open: talking, just touched, or scrolled back to read. Otherwise it rests on one line.
  const open = talking || touched || !atBottom;

  // New words, or the box changing size: follow the newest words, unless you've scrolled back to read.
  const following = useRef(true);
  following.current = atBottom;
  const follow = () => {
    const el = box.current;
    if (el && following.current) el.scrollTop = el.scrollHeight;
    measure();
  };
  const text = lines.map((l) => l.text).join("\n");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(follow, [text, open]);
  // The box opens and settles back over a moment, and changes with the phone (turned, another
  // text size): at every size on the way the newest words are the ones in view. (A single check
  // a moment later could come before the box had finished closing, and left the last line cut.)
  const present = lines.length > 0;
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(follow);
    ro.observe(el);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [present]);

  if (lines.length === 0) return null;
  const touch = () => setTouchedAt(Date.now());
  return (
    <div
      className={`own-words ${open ? "open" : "rest"} ${touched || !atBottom ? "reading" : ""}`}
      dir="auto"
      onPointerDown={() => {
        hand();
        touch();
      }}
    >
      <div className="own-head">
        <span className="who">{t("you")}</span>
        {/* The first few seconds: what this box is. Beside the label, on one line, so it never pushes the box down over their face. */}
        {hint && open && <span className="own-hint">{t("captionsCheck")}</span>}
      </div>
      <div
        className={`own-box ${open && bar && box.current && box.current.scrollTop > 2 ? "faded" : ""}`}
        ref={box}
        onTouchStart={hand}
        onTouchMove={hand}
        onWheel={hand}
        onScroll={() => {
          const el = box.current;
          if (!el) return;
          // The box as it was, or a finger on it: the reader scrolled. Otherwise the box changed
          // under the words (opening, settling back, the phone turned) and this is it keeping up:
          // taken for a touch, that opened the box again, every few seconds, on a slow phone.
          if (shapeOf(el) !== shape.current && Date.now() - handAt.current > 1000) return follow();
          measure(true);
          // Scrolling it (not our own follow-the-newest) counts as a touch.
          if (el.scrollHeight - el.clientHeight - el.scrollTop >= 8) touch();
        }}
      >
        {lines.map((l, i) => (
          // (Each line in the direction of its own words: the box as a whole follows its label,
          // which is in the app's language, not always the one being spoken.)
          <p key={l.id} dir="auto" className={`${i === lines.length - 1 ? "latest" : ""} ${l.final ? "" : "live"}`}>
            {l.text}
          </p>
        ))}
      </div>
      {open && bar && (
        <div className="own-track" aria-hidden="true">
          <div className="own-thumb" style={thumbStyle(bar, 14)} />
        </div>
      )}
      {!atBottom && (
        <button
          className="own-latest"
          onClick={() => {
            // Straight to the newest words, and following them from now. (A smooth scroll aims at
            // where the end was when it set off: words arriving on the way left it a line short,
            // still reading back, the newest line under the edge.)
            const el = box.current;
            following.current = true;
            setAtBottom(true);
            if (el) el.scrollTop = el.scrollHeight;
          }}
        >
          ↓ {t("ownLatest")}
        </button>
      )}
    </div>
  );
}
