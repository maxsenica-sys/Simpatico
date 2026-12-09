"use client";

/**
 * The feel of a tap: a short knock from the phone's vibration motor ("haptics"), as iPhone apps
 * give. Only the iPhone app can do it (mobile/ios/App/App/AppDelegate.swift, SimpaticoHaptics);
 * in a browser buttons still press in on screen (globals.css), without the knock.
 *
 * light: a button · select: a choice (a switch, a size, a tab) · firm: something that matters
 * (send, delete) · end: ending a call or a conversation.
 */
export type Feel = "light" | "select" | "firm" | "end";

type HapticsPlugin = { tap(o: { kind: Feel }): Promise<unknown> };

function plugin(): HapticsPlugin | null {
  const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean; Plugins?: { SimpaticoHaptics?: HapticsPlugin } } }).Capacitor;
  return cap?.isNativePlatform?.() ? (cap.Plugins?.SimpaticoHaptics ?? null) : null;
}

let last = 0;

export function feel(kind: Feel = "light") {
  // One knock per tap: a tap on a label also "clicks" the switch inside it.
  const now = Date.now();
  if (now - last < 80) return;
  last = now;
  try {
    void plugin()?.tap({ kind }).catch(() => {});
  } catch {}
}

const TAPPABLE = 'button, a[href], [role="button"], [role="switch"], [role="radio"], [role="tab"], input[type="checkbox"], input[type="radio"], summary';
const ENDS = ".ctrl.danger, .pill.end, [data-feel='end']";
const CHOICES = '[role="switch"], [role="radio"], [role="tab"], input[type="checkbox"], input[type="radio"], .seg-btn, .tab, .ip-lang-item, .ip-choice';

/** Which knock a tap on `target` gives, or null for none. A `data-feel` attribute decides first ("none" for none). */
export function feelFor(target: EventTarget | null): Feel | null {
  if (!(target instanceof Element)) return null;
  const el = target.closest(TAPPABLE);
  if (!el || el.matches(':disabled, [aria-disabled="true"]')) return null;
  const set = el.closest("[data-feel]")?.getAttribute("data-feel");
  if (set === "none") return null;
  if (set === "light" || set === "select" || set === "firm" || set === "end") return set;
  if (el.matches(ENDS)) return "end";
  if (el.matches(CHOICES)) return "select";
  return "light";
}

/** Every tap in the app gets its knock. Returns the function that stops it. */
export function startTapFeel(): () => void {
  if (!plugin()) return () => {};
  const onClick = (e: MouseEvent) => {
    const kind = feelFor(e.target);
    if (kind) feel(kind);
  };
  document.addEventListener("click", onClick, true);
  return () => document.removeEventListener("click", onClick, true);
}
