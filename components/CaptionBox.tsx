"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Caption } from "@/lib/call";
import { useT } from "@/lib/i18n";
import type { StringKey } from "@/i18n";

/** Captions disappear this long after the last words, when nobody is reading back. */
const LAST_LINGER_MS = 20_000;
const FADE_MS = 600;
/** Sentences this close together (same person) are one run of speech, kept whole. */
const RUN_GAP_MS = 3000;
/** Before the current run: only the last few short lines (about two lines' worth). */
const EARLIER_MAX = 3;
/** Lines kept for reading back: the whole of a long call. */
const HISTORY = 300;
/** New words glide into view: about a line in this long... */
const GLIDE_LINE_MS = 140;
/** ...and however much arrived at once, the box is at the newest words within this long. */
const GLIDE_MAX_MS = 280;
/** Following, yet still short of the newest words this long after they came: go straight there. */
const LATE_MS = 450;
/** A finger that hasn't moved for this long no longer holds the text still (its lift can get lost). */
const HOLD_MS = 6000;

type Line = Caption & { startAt: number };

/**
 * The other person's words in a box that stays still: the text never changes size, the box
 * never changes height, and new words appear at the bottom, pushing older lines up. Left-aligned
 * in a column set slightly in from the left, so lines don't shift sideways as words arrive.
 *
 * Long speech is kept whole, so you can scroll back through it with your finger (a scroll bar
 * and "Scroll for earlier" show there's more; "Latest" jumps back). Short back-and-forth keeps
 * only the last couple of lines before the current sentence: enough to follow, no clutter.
 * While you're reading back, nothing is removed or moved under you.
 */
export function CaptionBox({
  captions,
  names,
  lang,
  speaking,
  tr,
  whole,
}: {
  /** Wording in another language than the app's (In person: the other person's half). */
  tr?: (key: StringKey, vars?: Record<string, string>) => string;
  captions: Caption[];
  /** Group calls: speaker names by id, shown before each line. */
  names: Record<string, string> | null;
  lang?: string;
  speaking: boolean;
  /** Never show half a line at the box's edges (the call; In person turns one half upside down, where screen positions run the other way). */
  whole?: boolean;
}) {
  const appT = useT();
  const t = tr ?? appT;
  const box = useRef<HTMLDivElement>(null);
  const wholeLines = useRef(!!whole);
  wholeLines.current = !!whole;
  const history = useRef<Line[]>([]);
  /** Reading back: where the current stretch of talking began when you scrolled away (kept still). */
  const frozen = useRef<string | null>(null);
  /** When you last came back to the newest words (they stay a while longer for you to read). */
  const backAt = useRef(0);
  const [atBottom, setAtBottom] = useState(true);
  const [bar, setBar] = useState<{ top: number; height: number } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // Remember every line (the call keeps settled ones for only 30 s) with when it started.
  const h = history.current;
  for (const c of captions) {
    const i = h.findIndex((x) => x.id === c.id);
    if (i < 0) h.push({ ...c, startAt: c.updatedAt });
    else if (h[i].doneAt === null) h[i] = { ...c, startAt: h[i].startAt };
  }
  // A line still open here that the call no longer has: its speaker left mid-sentence, or the
  // words were taken back (they turned out to be noise). Nothing more will come for it. Left
  // open, it held the box on its stretch of talking for the rest of the call, kept its faint
  // preview on screen, and stopped the box ever going quiet. Settled words stay as they are,
  // finished; words that never settled go.
  const inCall = new Set(captions.map((c) => c.id));
  for (let i = h.length - 1; i >= 0; i--) {
    if (h[i].doneAt !== null || inCall.has(h[i].id)) continue;
    if (!h[i].text || h[i].stage === "live") h.splice(i, 1);
    else h[i] = { ...h[i], tail: undefined, doneAt: Date.now() };
  }
  // (Never trimmed while you're reading back: nothing may move under you.)
  if (h.length > HISTORY && atBottom) h.splice(0, h.length - HISTORY);

  // Everything said stays in the box, so you can always scroll back to it. What you see while
  // following is the current stretch of talking (the run whole, plus a little of what came
  // just before); everything earlier sits one box-height further up, out of view until you
  // scroll back. `start` is where the current stretch begins.
  let start = h.length;
  let shown: Line[] = [];
  if (h.length) {
    let i = h.length - 1;
    while (i > 0) {
      const prev = h[i - 1];
      const cur = h[i];
      const sameRun = prev.from === cur.from && (prev.doneAt === null || cur.startAt - prev.doneAt < RUN_GAP_MS);
      if (!sameRun) break;
      i--;
    }
    // A line still being translated always stays (someone else may have started talking
    // after it, but its words are still arriving), with everything after it.
    const firstActive = h.findIndex((x) => x.doneAt === null);
    if (firstActive >= 0 && firstActive < i) i = firstActive;
    const run = h.slice(i);
    const earlier: Line[] = [];
    let chars = 0;
    const lineChars = Math.max(24, Math.round((box.current?.clientWidth ?? 360) / 17));
    for (let j = i - 1; j >= 0 && earlier.length < EARLIER_MAX; j--) {
      // Only recent lines: after a quiet spell the box starts afresh.
      const done = h[j].doneAt;
      if (done !== null && now - done > LAST_LINGER_MS) break;
      chars += h[j].text.length;
      if (earlier.length && chars > lineChars * 2) break;
      earlier.unshift(h[j]);
    }
    start = i - earlier.length;
  }
  // Reading back: the stretch keeps the starting point it had when you scrolled away, so
  // nothing above or around what you're reading changes; new words only add at the bottom.
  if (!atBottom && frozen.current) {
    const at = h.findIndex((x) => x.id === frozen.current);
    if (at >= 0) start = Math.min(start, at);
  } else frozen.current = h[start]?.id ?? null;
  shown = h.slice(start);
  const older = h.slice(0, start);

  // Quiet = nobody's words still arriving, and the last ones finished a while ago. (It used to
  // look only at the newest line: in a group, someone's short "ok" going stale hid the person
  // still talking.)
  const anyActive = shown.some((x) => x.doneAt === null);
  const lastDone = Math.max(0, ...shown.map((x) => x.doneAt ?? 0));
  // Coming back from reading earlier lines counts as fresh: the newest words stay for you to
  // read (they used to vanish the instant you tapped Latest after a quiet spell).
  const freshAt = Math.max(lastDone, backAt.current);
  const quiet = shown.length > 0 && !anyActive && now - freshAt > LAST_LINGER_MS;
  const fading = quiet && atBottom;
  const gone = fading && now - freshAt > LAST_LINGER_MS + FADE_MS;

  // Only a finger or a wheel moves you away from the newest words; the box's own gliding doesn't.
  // While a finger is on the box (and just after), the box never moves the text itself: it
  // used to keep gliding to the newest words during a long sentence and pull you back down.
  const touchedAt = useRef(0);
  const holding = useRef(false);
  const glide = useRef<number | null>(null);
  /** The glide's safety net: a timer, so it works even when the screen isn't being redrawn. */
  const late = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopGlide = () => {
    if (glide.current !== null) cancelAnimationFrame(glide.current);
    glide.current = null;
    if (late.current !== null) clearTimeout(late.current);
    late.current = null;
  };
  const touched = () => {
    touchedAt.current = Date.now();
    stopGlide();
  };
  // A finger counts as holding the text only while it has been heard from lately. On a phone the
  // end of a touch can go missing (the system takes the gesture, or the line under the finger is
  // redrawn): the box then believed it was held for the rest of the call, stopped following, and
  // every new sentence stayed below its edge until it was scrolled by hand.
  const hands = () => {
    const since = Date.now() - touchedAt.current;
    return since < 700 || (holding.current && since < HOLD_MS);
  };
  /**
   * Where the newest settled line sat in the box last time, so an update never moves it down.
   * Measured inside the box (offsetTop - scrollTop), not on screen: In person shows one half
   * upside down, where screen positions run the other way and the box was pushed the wrong way.
   */
  const anchor = useRef<{ id: string; top: number } | null>(null);
  const saveAnchor = (el: HTMLDivElement) => {
    const a = Array.from(el.querySelectorAll<HTMLElement>("p.cap")).at(-1);
    anchor.current = a ? { id: a.dataset.id ?? "", top: a.offsetTop - el.scrollTop } : null;
  };
  /** One line of text, in px (for the glide's speed and the "new lines" count). */
  const lineHeight = (el: HTMLElement) => {
    const cs = getComputedStyle(el.querySelector("p.cap") ?? el);
    return parseFloat(cs.lineHeight) || (parseFloat(cs.fontSize) || 24) * 1.22;
  };
  /** Reading back: how tall the text was when you scrolled away, to count what's arrived since. */
  const leftAt = useRef(0);
  const [newLines, setNewLines] = useState(0);
  /** The last scroll position seen, to tell a finger moving the text up from new words arriving. */
  const lastScroll = useRef(0);
  /** Reading back: the first line in view and where it sat, so it stays there when the box changes shape. */
  const reading = useRef<{ id: string; top: number; part: number } | null>(null);
  /** The box's shape when last measured, to tell a scroll the person made from the box changing under them. */
  const shape = useRef("");
  const measure = (fromScroll = false) => {
    const el = box.current;
    if (!el) return;
    if (wholeLines.current) snapLines(el);
    saveAnchor(el);
    const over = el.scrollHeight - el.clientHeight;
    const bottom = over - el.scrollTop < 8;
    const shapeNow = `${el.scrollHeight}:${el.clientHeight}:${el.clientWidth}`;
    const sameShape = shapeNow === shape.current;
    shape.current = shapeNow;
    let away = !following.current;
    if (bottom) {
      if (!following.current) backAt.current = Date.now();
      setAtBottom(true);
      setNewLines(0);
      away = false;
    }
    // Only a scroll the person made, towards earlier lines, stops following the newest words.
    // (New words arriving also leave the view short of the bottom for a moment; just after a
    // touch that used to be taken for scrolling back, and the box stopped following. So was
    // the box changing shape just after a touch: a taller box shows earlier lines too.)
    else if (fromScroll && sameShape && Date.now() - touchedAt.current < 1500 && el.scrollTop < lastScroll.current - 2) {
      if (following.current) leftAt.current = el.scrollHeight;
      setAtBottom(false);
      away = true;
    }
    lastScroll.current = el.scrollTop;
    const top = away ? Array.from(el.querySelectorAll<HTMLElement>("p.cap")).find((x) => x.offsetTop + x.offsetHeight > el.scrollTop + 1) : null;
    // (`part`: how far into that line's own height the view starts. The phone turned, the same
    // words take fewer lines or more: so many pixels in would land in another sentence.)
    reading.current = top ? { id: top.dataset.id ?? "", top: top.offsetTop - el.scrollTop, part: Math.max(0, el.scrollTop - top.offsetTop) / Math.max(1, top.offsetHeight) } : null;
    if (!following.current && !bottom) setNewLines(Math.max(0, Math.round((el.scrollHeight - leftAt.current) / lineHeight(el))));
    // The scroll bar: redrawn only when it actually moves, and not on every frame of a glide
    // (that was a React update per frame, too much for a phone that's also playing video).
    if (glide.current !== null && fromScroll) return;
    if (over <= 2) return setBar((b) => (b ? null : b));
    // As shares of the track, not pixels of the text box: the track also runs past the box (beside
    // the strip of words still being spoken), so pixel maths left the thumb about two thirds of
    // the way down at the newest words. In shares, the newest words put it exactly at the bottom.
    const height = Math.round(Math.min(100, (el.clientHeight / el.scrollHeight) * 100) * 10) / 10;
    const thumb = Math.round(Math.min(1, Math.max(0, el.scrollTop / over)) * 1000) / 1000;
    setBar((b) => (b && b.top === thumb && b.height === height ? b : { top: thumb, height }));
  };

  /**
   * Keep the text still while sentences are being translated:
   * - Only settled words are in the box, and they're only ever added to. The faint preview of
   *   the words still being spoken (which the translator keeps rewording until the sentence
   *   makes sense) has its own strip of fixed height under the box, so however much it changes,
   *   nothing above it moves.
   * - No line ever takes less room than it once did (an invisible spacer under each), so a line
   *   whose final wording is a little shorter doesn't pull the text around it.
   * - New lines glide in, about a line every 140 ms (faster when more arrived at once), instead
   *   of the text snapping up.
   *
   * And the newest words are never left below the edge. The glide used to move a set distance
   * per frame, slowing to a crawl at its end, and a line counts as shown only once it is whole:
   * on a phone drawing a video call (half the frames, or fewer) each new line stayed hidden for
   * a second or more, the next words were already arriving, and the end of the sentence was
   * only there for whoever scrolled down by hand. Now the glide goes by the clock, ends at the
   * box's real end, and has a timer behind it for when frames don't come at all.
   */
  const reserve = useRef(new Map<string, number>());
  /** The width and text size the lines were last measured at. */
  const laidOut = useRef("");
  const following = useRef(true);
  following.current = atBottom;
  /**
   * Straight to the newest words. The box is asked for its end, not for a position worked out
   * here: sizes are reported in whole pixels, the real end is a fraction off, and a box sent to
   * the rounded number could stay a pixel short of it (a pixel that hid the whole last line).
   */
  const toEnd = (el: HTMLDivElement) => {
    stopGlide();
    el.scrollTop = el.scrollHeight;
    if (wholeLines.current) snapLines(el);
    saveAnchor(el);
  };
  // Glide towards the newest words, chasing the bottom as it moves: translations stream in
  // several times a second, so the target keeps changing and the glide must always catch up.
  const glideTo = (el: HTMLDivElement) => {
    if (glide.current !== null) return; // already on its way; it reads the latest target each frame
    const line = lineHeight(el);
    let last = performance.now();
    let at = el.scrollTop;
    let far = 0;
    const step = () => {
      // By the clock: a phone that draws few frames (a video call, low power) takes bigger
      // steps and arrives at the same time.
      const now = performance.now();
      const dt = Math.max(1, now - last);
      last = now;
      const d = el.scrollHeight - el.clientHeight - el.scrollTop;
      if (!following.current || hands() || d <= 0.5) {
        stopGlide();
        measure();
        return;
      }
      far = Math.max(far, d);
      const by = Math.max(1, dt * Math.max(line / GLIDE_LINE_MS, far / GLIDE_MAX_MS));
      // The last step, or more than a box away (nothing worth watching go by): straight there.
      if (d > el.clientHeight || by >= d - 0.5) {
        toEnd(el);
        measure();
        return;
      }
      // Where the glide has got to is kept here, fractions and all: some phones only take whole
      // pixels, and small steps would otherwise round away to nothing.
      if (Math.abs(el.scrollTop - at) > 1.5) at = el.scrollTop;
      at += by;
      el.scrollTop = at;
      if (wholeLines.current) snapLines(el);
      saveAnchor(el);
      glide.current = requestAnimationFrame(step);
    };
    glide.current = requestAnimationFrame(step);
    late.current ??= setTimeout(() => {
      late.current = null;
      const e = box.current;
      if (!e || !following.current || hands() || e.scrollHeight - e.clientHeight - e.scrollTop <= 0.5) return;
      toEnd(e);
      measure();
    }, LATE_MS);
  };
  useEffect(() => stopGlide, []);
  // Once a finger has let go (and every second anyway), catch up with the newest words if
  // we're following and something arrived while we held still.
  const catchUp = () => {
    const el = box.current;
    if (!el) return;
    const d = el.scrollHeight - el.clientHeight - el.scrollTop;
    if (following.current && !hands() && d > 0.5) {
      // A pixel or two short (a rounding, the end of a bounce): just be there. Further: glide.
      if (d > 2) return glideTo(el);
      toEnd(el);
    }
    // And the scroll bar, whatever moved the text since it was last drawn (no update if unchanged).
    if (glide.current === null) measure();
  };
  useEffect(catchUp, [now]);
  const released = () => {
    holding.current = false;
    touched();
    setTimeout(catchUp, 750);
  };
  // The lift of a finger, heard at the window as well: when the line under the finger has been
  // redrawn meanwhile, the box itself never hears of it. No finger left on the box: let go.
  const letGo = useRef(released);
  letGo.current = released;
  useEffect(() => {
    const check = (e: TouchEvent) => {
      const el = box.current;
      if (!holding.current || !el) return;
      for (const t of Array.from(e.touches)) if (t.target instanceof Node && el.contains(t.target)) return;
      letGo.current();
    };
    const types = ["touchstart", "touchend", "touchcancel"] as const;
    for (const type of types) window.addEventListener(type, check, { capture: true, passive: true });
    return () => {
      for (const type of types) window.removeEventListener(type, check, { capture: true });
    };
  }, []);

  // The faint preview: the words still being spoken (in a group, everyone mid-sentence, the
  // most recent at the bottom so it's always in view).
  const previews = shown.filter((c) => c.doneAt === null && c.tail).sort((a, b) => a.updatedAt - b.updatedAt);
  const usesPreview = useRef(false);
  if (previews.length) usesPreview.current = true;

  /** The spacers: the gap above the current stretch, and the room each line keeps. */
  const relayout = (el: HTMLDivElement) => {
    // Earlier stretches sit one full box above the current one.
    const gapEl = el.querySelector<HTMLElement>(".cap-break");
    if (gapEl) gapEl.style.height = `${el.clientHeight}px`;
    // A new width or text size (the phone turned, another caption size): every line is set
    // afresh, and the room one took before means nothing now. Kept, it left a tall empty gap
    // under each line (after a larger size) and the newest words out of view above it.
    const first = el.querySelector<HTMLElement>("p.cap");
    const cs = first ? getComputedStyle(first) : null;
    const key = `${el.clientWidth}:${cs?.fontSize ?? ""}`;
    if (key !== laidOut.current) reserve.current = new Map();
    laidOut.current = key;
    // Under the newest line, never more room than the box can spare with that line still in
    // view: in a box of one line (a phone on its side) a kept line was all the box showed, and
    // the newest words sat out of view above it.
    const spare = Math.max(0, el.clientHeight - (cs ? parseFloat(cs.lineHeight) || 0 : 0));
    const kept = new Map<string, number>();
    const ps = Array.from(el.querySelectorAll<HTMLElement>("p.cap:not(.old)"));
    ps.forEach((p, i) => {
      const id = p.dataset.id ?? "";
      const gap = p.nextElementSibling as HTMLElement | null;
      if (!gap?.classList.contains("cap-reserve")) return;
      const h = p.offsetHeight;
      const room = Math.max(reserve.current.get(id) ?? 0, h) - h;
      const keep = i === ps.length - 1 ? Math.min(room, spare) : room;
      gap.style.height = `${keep}px`;
      kept.set(id, h + keep);
    });
    reserve.current = kept;
  };

  // (The words themselves, not their length: other wording of the same length can wrap differently.)
  const sig = `${older.length}:${gone}|` + shown.map((x) => `${x.id}:${x.text}`).join("|");
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    relayout(el);
    // Following the newest words: whatever changed (a line above finishing with slightly longer
    // wording, the box filling up), the line being read must not slip down. Put it back where it
    // was before anything is drawn; the glide below then moves it up smoothly.
    if (atBottom && !hands() && anchor.current) {
      const a = Array.from(el.querySelectorAll<HTMLElement>("p.cap")).find((x) => x.dataset.id === anchor.current!.id);
      const slipped = a ? a.offsetTop - el.scrollTop - anchor.current.top : 0;
      if (slipped > 0.5) el.scrollTop += slipped;
    }
    // Following but far from the newest words (talking resumed after a pause cleared the box, and
    // everything said before came back above): be at the newest words before anything is drawn.
    // Gliding there would scroll the whole earlier conversation past the reader.
    const brk = el.querySelector<HTMLElement>(".cap-break");
    const aboveStretch = !!brk && el.scrollTop < brk.offsetTop + brk.offsetHeight - 1;
    if (atBottom && !hands() && (aboveStretch || el.scrollHeight - el.clientHeight - el.scrollTop > el.clientHeight)) toEnd(el);
    // New words: follow them, unless you've scrolled back to read.
    if (atBottom && !hands()) glideTo(el);
    measure();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);

  // The box itself changing (the phone turned, another caption size, the strip of words still
  // being spoken appearing under it, the app's font arriving): nothing above tells the box, and
  // it used to sit wherever that left it, the newest line under its edge, until more words came.
  // Following: at the newest words at once. Reading back: the line being read stays where it was.
  const settle = () => {
    const el = box.current;
    if (!el) return;
    const was = reading.current;
    relayout(el);
    if (following.current && !hands()) toEnd(el);
    else if (!following.current && was) {
      const p = Array.from(el.querySelectorAll<HTMLElement>("p.cap")).find((x) => x.dataset.id === was.id);
      if (p) el.scrollTop = was.top >= 0 ? p.offsetTop - was.top : p.offsetTop + Math.min(was.part * p.offsetHeight, p.offsetHeight - 2);
    }
    measure();
  };
  const settled = useRef(settle);
  settled.current = settle;
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const run = () => settled.current();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(run);
    ro?.observe(el);
    window.addEventListener("resize", run);
    document.fonts?.addEventListener?.("loadingdone", run);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", run);
      document.fonts?.removeEventListener?.("loadingdone", run);
    };
  }, []);

  // "Scroll for earlier": said for a few seconds when there first is something to scroll back to.
  const hadBar = useRef(false);
  const hintAt = useRef(0);
  if (bar && !hadBar.current) hintAt.current = Date.now();
  hadBar.current = !!bar;
  const scrolledUp = !!bar && !!box.current && box.current.scrollTop > 2;
  const waiting = speaking && !shown.some((c) => c.doneAt === null && (c.stage === "live" || c.tail));
  return (
    <div className="captions-zone boxed">
      {/* Under the box, where "Latest" appears once you scroll back. */}
      {bar && !gone && atBottom && now - hintAt.current < 5000 && <span className="cap-scroll-hint">{t("ownScroll")}</span>}
      {/* "has-words": the dark background (when it is on) is one box behind all of it, the words
          still being spoken included, and only while there are words to show. */}
      <div className={`cap-frame ${bar ? "scrollable" : ""} ${usesPreview.current ? "with-preview" : ""} ${!gone && shown.some((c) => c.text || c.tail) ? "has-words" : ""} ${fading ? "fading" : ""}`}>
        <div
          className={`captions cap-box-scroll ${scrolledUp ? "faded" : ""} ${fading ? "fading" : ""}`}
          ref={box}
          onScroll={() => measure(true)}
          onTouchStart={() => {
            holding.current = true;
            touched();
          }}
          onTouchMove={touched}
          onTouchEnd={released}
          onTouchCancel={released}
          onWheel={touched}
          onPointerDown={touched}
          aria-live="polite"
          lang={lang}
        >
          <div className="cap-fill" />
          {/* Everything said before the current stretch: there when you scroll back. */}
          {!gone &&
            older.map((c, i) =>
              c.text ? (
                // (The name is set apart: the line reads in the direction of its own words, right to
                // left for Arabic, whatever letters the speaker's name is written in.)
                <p key={c.id} data-id={c.id} className="cap done old" dir="auto">
                  {names && older.slice(0, i).filter((x) => x.text).at(-1)?.from !== c.from && <span className="cap-who"><bdi>{names[c.from] ?? ""}</bdi></span>}
                  {c.text}
                </p>
              ) : null,
            )}
          {!gone && older.some((c) => c.text) && <div className="cap-break" aria-hidden="true" />}
          {!gone &&
            shown.map((c, i) => [
              c.text ? (
                <p key={c.id} data-id={c.id} className={`cap ${c.doneAt === null ? (c.stage === "steady" ? "steady" : "live") : "done"}`} dir="auto">
                  {/* Who is talking: once, where the speaker changes, not on every line. */}
                  {names && shown.slice(0, i).filter((x) => x.text).at(-1)?.from !== c.from && <span className="cap-who"><bdi>{names[c.from] ?? ""}</bdi></span>}
                  {c.text}
                </p>
              ) : null,
              c.text ? <div key={`${c.id}-gap`} className="cap-reserve" aria-hidden="true" /> : null,
            ])}
        </div>
        {bar && !gone && (
          <div className="cap-track-bar" aria-hidden="true">
            <div className="cap-thumb" style={thumbStyle(bar, 16)} />
          </div>
        )}
        {/* The words still being spoken: a fixed two-line strip, newest words always in view. */}
        {usesPreview.current && (
          <div className={`cap-preview ${fading ? "fading" : ""}`} aria-hidden="true">
            {!gone &&
              previews.map((c) => (
                <p key={c.id} dir="auto">
                  {names && <span className="cap-who"><bdi>{names[c.from] ?? ""}</bdi></span>}
                  {c.tail}
                </p>
              ))}
          </div>
        )}
      </div>
      {!atBottom && (
        <button
          className="cap-latest"
          onClick={() => {
            // Straight to the newest words, and they stay a while for you to read.
            const el = box.current;
            backAt.current = Date.now();
            following.current = true;
            setAtBottom(true);
            setNewLines(0);
            if (el) toEnd(el);
          }}
        >
          ↓ {t("ownLatest")}
          {newLines > 0 && <span className="cap-new"> · {t("capNew", { n: String(newLines) })}</span>}
        </button>
      )}
      {/* They're talking but no words have arrived yet: show that something is coming. */}
      {waiting && (
        <div className="typing" aria-hidden="true">
          <span />
          <span />
          <span />
        </div>
      )}
    </div>
  );
}

/**
 * Whole lines only: a line of words cut in half at the top or the bottom edge of a scrolling box
 * (lines are not all exactly the same height: a name, an emoji, another script) is hidden until it
 * is all in view, so the box never shows half a line. Measured from where the words really are.
 * Also tells the frame where the first shown words start (--words-top), so the dark background
 * (when it is on) covers the words and nothing above them.
 *
 * What counts is the line, not the box the font draws its letters in: the app's font stands
 * taller than the line it is set on (1.36 against a line of 1.22), so every line's letters reach a
 * pixel or two past the line above and below. Measured by the letters, the last line always read
 * as cut by the bottom edge, and whether it was hidden came down to a fraction of a pixel of
 * rounding: with the box at its very end, the newest line could be hidden for good. So: each line
 * is taken at its own height, a line shaved by a couple of pixels is still shown, and at the very
 * end of the words (or the very start) nothing is hidden at that edge at all.
 */
export function snapLines(el: HTMLElement) {
  const top = el.scrollTop;
  const height = el.clientHeight;
  const bottom = top + height;
  const box = el.getBoundingClientRect();
  let cutTop = 0;
  let cutBottom = 0;
  let first = height;
  let line = 0;
  for (const p of Array.from(el.querySelectorAll<HTMLElement>("p.cap"))) {
    const a = p.offsetTop;
    const b = a + p.offsetHeight;
    if (b > top + 0.5 && a - top < first) first = Math.max(0, a - top);
    // Wholly in view, or wholly out of it: nothing to measure.
    if (b <= top + 0.5 || a >= bottom - 0.5 || (a >= top - 0.5 && b <= bottom + 0.5)) continue;
    line ||= parseFloat(getComputedStyle(p).lineHeight) || 0;
    const r = document.createRange();
    r.selectNodeContents(p);
    for (const rect of Array.from(r.getClientRects())) {
      const tall = line ? Math.max(0, rect.height - line) / 2 : 0;
      const lt = rect.top - box.top + tall;
      const lb = rect.bottom - box.top - tall;
      const some = Math.max(2, (lb - lt) * 0.15);
      if (lt < -some && lb > some) cutTop = Math.max(cutTop, lb);
      if (lt < height - some && lb > height + some) cutBottom = Math.max(cutBottom, height - lt);
    }
  }
  if (top <= 1) cutTop = 0;
  if (el.scrollHeight - bottom <= 1) cutBottom = 0;
  const clip = cutTop || cutBottom ? `inset(${Math.ceil(cutTop)}px 0 ${Math.ceil(cutBottom)}px 0)` : "";
  if (el.style.clipPath !== clip) el.style.clipPath = clip;
  const frame = el.parentElement;
  // Nothing settled in the box yet: the words still being spoken (the strip under it) are the first.
  // (That strip shows the last two lines of them: a longer paragraph reaches up past the strip's
  // top edge, out of sight, and what is out of sight is not where the words start.)
  const pv = first >= height ? frame?.querySelector<HTMLElement>(".cap-preview p") : null;
  const pvTop = pv && frame ? Math.max(pv.getBoundingClientRect().top, (pv.parentElement ?? pv).getBoundingClientRect().top) - frame.getBoundingClientRect().top : 0;
  const at = `${Math.round(pv && frame ? pvTop : el.offsetTop + Math.max(first, cutTop))}px`;
  if (frame && frame.style.getPropertyValue("--words-top") !== at) frame.style.setProperty("--words-top", at);
}

/**
 * A scroll bar thumb inside its track: `height` in % of the track (at least `min` px), `top` the
 * share scrolled (0 = oldest, 1 = newest words). At 1 its bottom edge is the track's bottom edge.
 */
export function thumbStyle(bar: { top: number; height: number }, min: number): { top: string; height: string } {
  const h = `max(${min}px, ${bar.height}%)`;
  return { height: h, top: `calc((100% - ${h}) * ${bar.top})` };
}
