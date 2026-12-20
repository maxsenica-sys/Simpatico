"use client";
import { useEffect, useRef, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

/**
 * Something that pops open (the call's More menu): while it is open, a touch anywhere outside it
 * and Escape close it. `inside`: the menu itself, and the button that opens it (that button
 * toggles it on its own, so touching it must not close and reopen it).
 */
export function useDismiss(open: boolean, close: () => void, inside: RefObject<HTMLElement | null>[]) {
  const fn = useRef(close);
  fn.current = close;
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const at = e.target as Node | null;
      if (at && inside.some((r) => r.current?.contains(at))) return;
      fn.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      fn.current();
    };
    // Capture: a touch on the video, which stops its clicks from going further, still counts.
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
}

/** How long a finger rests on something before it counts as a long press. */
const LONG_MS = 550;

/**
 * A long press (a finger held still about half a second, or a right click) as well as the tap.
 * The tap that ends a long press does nothing else. Spread the result on the element.
 */
export function useLongPress(onLong: () => void, onTap: () => void) {
  const timer = useRef<number | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const cb = useRef({ onLong, onTap });
  cb.current = { onLong, onTap };
  const stop = () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    start.current = null;
  };
  useEffect(() => stop, []);
  return {
    onPointerDown: (e: ReactPointerEvent) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      fired.current = false;
      start.current = { x: e.clientX, y: e.clientY };
      timer.current = window.setTimeout(() => {
        fired.current = true;
        stop();
        cb.current.onLong();
      }, LONG_MS);
    },
    onPointerMove: (e: ReactPointerEvent) => {
      const s = start.current;
      if (s && Math.hypot(e.clientX - s.x, e.clientY - s.y) > 10) stop();
    },
    onPointerUp: stop,
    onPointerCancel: stop,
    onPointerLeave: stop,
    onContextMenu: (e: ReactMouseEvent) => {
      e.preventDefault();
      stop();
      fired.current = true;
      cb.current.onLong();
    },
    onClick: () => {
      if (fired.current) {
        fired.current = false;
        return;
      }
      cb.current.onTap();
    },
  };
}
