"use client";

let installed = false;
let sent = 0;
/** Errors already sent from this page: each is sent once (a render loop repeats the same one). */
const seen = new Set<string>();
/** Per tab, across reloads too: a page that crashes on every load stops reporting after this many. */
const TAB_KEY = "simpatico.errorsSent";
const TAB_MAX = 15;
/** No more than one report every few seconds (a burst of different errors is usually one problem). */
const GAP_MS = 3000;
let lastAt = 0;

/**
 * Uncaught errors, unhandled promise rejections, screens that crashed (components/Crash.tsx) and
 * freezes go to the dashboard and the server's log (server/admin.ts, server/crash.ts). Max 5 per
 * page, each one once.
 */
export function reportError(message: string, stack?: string) {
  report(message, stack);
}

/**
 * What was last tapped, so a report says "after tapping .flip" rather than just "froze". Only the
 * button's class names (the app's own code), never its label: labels can carry a name or a word.
 */
let lastTap = "";
let lastTapAt = 0;

/**
 * An error's text without anything a person typed or said: quoted text is replaced (an error can
 * quote what it choked on, e.g. JSON.parse), addresses lose their query (codes), and room links
 * their code. The server does the same again.
 */
export function scrubError(s: string | undefined, max: number): string | undefined {
  if (!s) return undefined;
  return s
    .slice(0, max * 2)
    .replace(/"[^"\n]{0,400}"/g, '"…"')
    .replace(/'[^'\n]{41,400}'/g, "'…'")
    .replace(/((?:https?|wss?|capacitor):\/\/[^\s?#)]*)[?#][^\s)]*/g, "$1")
    .replace(/\/r\/[A-Za-z0-9]{6,12}\b/g, "/r/…")
    .slice(0, max);
}

function tabCount(add: number): number {
  try {
    const n = Number(sessionStorage.getItem(TAB_KEY) ?? 0) + add;
    if (add) sessionStorage.setItem(TAB_KEY, String(n));
    return n;
  } catch {
    return 0;
  }
}

function report(message: string, stack?: string) {
  const msg = scrubError(message, 300) || "error";
  const st = scrubError(stack, 1500);
  // The same error is one report, wherever it was thrown from again.
  const key = `${msg}\n${st?.split("\n").find((l) => l.includes("at ") || l.includes("@")) ?? ""}`;
  if (seen.has(key)) return;
  const now = Date.now();
  if (sent >= 5 || now - lastAt < GAP_MS || tabCount(0) >= TAB_MAX) return;
  seen.add(key);
  sent++;
  lastAt = now;
  tabCount(1);
  const tapped = lastTap ? `${lastTap} (${Math.round((now - lastTapAt) / 1000)} s before)` : undefined;
  const body = JSON.stringify({ message: msg, stack: st, path: scrubError(location.pathname, 80), tapped });
  try {
    if (!navigator.sendBeacon?.("/api/client-error", new Blob([body], { type: "application/json" })))
      fetch("/api/client-error", { method: "POST", body, headers: { "Content-Type": "application/json" }, keepalive: true }).catch(() => {});
  } catch {}
}

export function installErrorReporter() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("error", (e) => {
    // A picture or script that didn't load fires here too, with no message: not a crash.
    if (!e.message && !e.error) return;
    report(e.message || "error", e.error?.stack);
  });
  document.addEventListener(
    "pointerdown",
    (e) => {
      const el = (e.target as Element | null)?.closest?.("button, a, [role=button], select, input");
      if (!el) return;
      const label = [...el.classList].slice(0, 2).join(".") || el.tagName.toLowerCase();
      lastTap = label.replace(/[^\w.\-]/g, "").slice(0, 60);
      lastTapAt = Date.now();
    },
    { capture: true, passive: true },
  );
  // Freezes throw no error: notice when the page stopped responding for 3 s or more while it
  // was on screen (a hidden or locked page is paused on purpose), and say what was last tapped.
  let tick = Date.now();
  let shown = document.visibilityState === "visible";
  setInterval(() => {
    const now = Date.now();
    const visible = document.visibilityState === "visible";
    if (visible && shown && now - tick > 3000) report(`freeze: page stopped responding for ${Math.round((now - tick) / 1000)} s`);
    tick = now;
    shown = visible;
  }, 1000);
  document.addEventListener("visibilitychange", () => {
    shown = false;
    tick = Date.now();
  });
  window.addEventListener("unhandledrejection", (e) => {
    const r = e.reason as { message?: string; stack?: string } | string | undefined;
    report(typeof r === "string" ? r : r?.message || "unhandled rejection", typeof r === "object" ? r?.stack : undefined);
  });
}
