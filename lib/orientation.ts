"use client";

/**
 * Which way the phone is physically held, from its motion sensor (gravity). Used by In person so
 * the layout can follow the phone even with Portrait Orientation Lock on (then the screen itself
 * never turns). iOS asks the person first: `askMotion` must be called inside a tap.
 */
export type Held = "portrait" | "landscape";

let asked: "granted" | "denied" | null = null;

/** Inside a tap: ask for the motion sensor where the browser requires it (iOS). Never throws. */
export function askMotion(): void {
  if (asked) return;
  try {
    const DM = (globalThis as { DeviceMotionEvent?: { requestPermission?: () => Promise<string> } }).DeviceMotionEvent;
    if (typeof DM?.requestPermission !== "function") {
      asked = "granted";
      return;
    }
    asked = "granted"; // asking: don't ask twice at once
    DM.requestPermission().then(
      (r) => (asked = r === "granted" ? "granted" : "denied"),
      // Not from a tap (e.g. carried on from the home screen): ask again on the next tap.
      () => (asked = null),
    );
  } catch {
    asked = null;
  }
}

/** iOS reports gravity with the opposite sign to the standard (and to Android). */
const IOS = typeof navigator !== "undefined" && (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

/**
 * Follows how the phone is held. `onHeld(held, dir)`: dir 90 = top of the phone to the left,
 * 270 = to the right (as screen.orientation.angle counts). Lying flat or in between keeps the last
 * answer. A change is only reported once it has held for HOLD_MS (no flicker while turning).
 * `calibrate(dir)`: the screen itself turned to `dir`, so the sensor's sign can be checked.
 * Returns a function that stops listening.
 */
export function watchHeld(onHeld: (held: Held, dir: 90 | 270) => void): { stop: () => void; calibrate: (screenDir: 90 | 270) => void } {
  const HOLD_MS = 350;
  // Standard: upright portrait reads y ≈ +9.8, and top-to-the-left reads x ≈ +9.8.
  let sx = IOS ? -1 : 1;
  let sy = IOS ? -1 : 1;
  let last: { held: Held; dir: 90 | 270 } | null = null;
  let cand: { held: Held; dir: 90 | 270; since: number } | null = null;
  let raw = { x: 0, y: 0 };
  const onMotion = (e: DeviceMotionEvent) => {
    const g = e.accelerationIncludingGravity;
    if (!g || g.x == null || g.y == null) return;
    raw = { x: g.x, y: g.y };
    const x = g.x * sx;
    const y = g.y * sy;
    const ax = Math.abs(x);
    const ay = Math.abs(y);
    let held: Held | null = null;
    let dir: 90 | 270 = last?.dir ?? 90;
    if (ax > 6 && ax > ay * 1.6) {
      held = "landscape";
      dir = x > 0 ? 90 : 270;
    } else if (ay > 6 && ay > ax * 1.6) held = "portrait";
    if (!held) {
      cand = null;
      return;
    }
    if (last && last.held === held && (held === "portrait" || last.dir === dir)) {
      cand = null;
      return;
    }
    const now = Date.now();
    if (!cand || cand.held !== held || cand.dir !== dir) cand = { held, dir, since: now };
    else if (now - cand.since >= HOLD_MS) {
      last = { held, dir };
      cand = null;
      onHeld(held, dir);
    }
  };
  window.addEventListener("devicemotion", onMotion);
  return {
    stop: () => window.removeEventListener("devicemotion", onMotion),
    calibrate: (screenDir) => {
      // Held sideways and the screen turned too: make the sensor agree with the screen.
      const x = raw.x * sx;
      if (Math.abs(raw.x) > 6 && (x > 0 ? 90 : 270) !== screenDir) sx = -sx;
    },
  };
}
