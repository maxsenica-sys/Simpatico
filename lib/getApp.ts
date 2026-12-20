"use client";
import { detectEnv } from "./env";

/**
 * The iPhone app on the App Store, offered in a browser on an iPhone or iPad: first when a call
 * link or a code link is opened there (components/GetApp.tsx), and quietly after a web call. Off
 * until the server has the app's App Store id (APP_STORE_ID, server/getapp.ts); never in the app
 * itself, inside another app's browser, on Android or on a computer.
 */

let asked: Promise<string | null> | null = null;

/** Safari (or another browser) on an iPhone or iPad: not the app, not another app's browser. */
export function iosBrowser(): boolean {
  if (typeof window === "undefined") return false;
  const e = detectEnv();
  return e.ios && !e.nativeApp && !e.inApp;
}

/** The app's App Store page, or null: not an iPhone/iPad browser, or the app isn't listed yet. */
export function appStoreUrl(): Promise<string | null> {
  if (!iosBrowser()) return Promise.resolve(null);
  asked ??= fetch("/api/get-app", { cache: "no-store" })
    .then((r) => (r.ok ? (r.json() as Promise<{ id?: unknown }>) : null))
    .then((j) => (typeof j?.id === "string" && /^\d+$/.test(j.id) ? `https://apps.apple.com/app/id${j.id}` : null))
    .catch(() => null);
  return asked;
}

/** This tab has been on a call link already (sessionStorage: a new tab starts without it). */
const TAB_KEY = "talk.getAppSeen";
/** When "Continue in the browser" was last chosen. */
const SKIP_KEY = "talk.getAppSkip";
/** When "Not now" was last chosen on the card after a call. */
const LATER_KEY = "talk.getAppLater";
const AGAIN_MS = 30 * 24 * 60 * 60 * 1000;

function lately(key: string): boolean {
  try {
    return Date.now() - Number(localStorage.getItem(key) ?? 0) < AGAIN_MS;
  } catch {
    return false;
  }
}
function remember(key: string) {
  try {
    localStorage.setItem(key, String(Date.now()));
  } catch {}
}

/**
 * A call link just opened from outside (a message, a QR code): the page this tab loaded, in a tab
 * that hasn't been on a call link yet. Not a call started on the site, a reload, or Back.
 */
function openedFromOutside(): boolean {
  try {
    if (sessionStorage.getItem(TAB_KEY)) return false;
    sessionStorage.setItem(TAB_KEY, "1");
  } catch {}
  const nav = performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined;
  if (!nav) return true;
  if (nav.type !== "navigate") return false;
  try {
    return new URL(nav.name).pathname === location.pathname;
  } catch {
    return true;
  }
}

let callOffer: { path: string; url: Promise<string | null> } | null = null;

/**
 * A call link opened without the app: the App Store page to offer first, or null to go straight
 * on (not an iPhone/iPad browser, no listing yet, on the Home Screen, or the browser was chosen
 * in the last 30 days).
 */
export function offerOnCallLink(): Promise<string | null> {
  if (!iosBrowser()) return Promise.resolve(null);
  // Decided once per page (asked again by the same page, the answer is the same).
  if (callOffer?.path !== location.pathname) {
    const fresh = openedFromOutside();
    callOffer = { path: location.pathname, url: !fresh || detectEnv().standalone ? Promise.resolve(null) : appStoreUrl() };
  }
  return callOffer.url.then((url) => (lately(SKIP_KEY) ? null : url));
}

/** A code link opened without the app: the App Store page to offer before the code is used. */
export async function offerOnCodeLink(): Promise<string | null> {
  if (!iosBrowser() || detectEnv().standalone) return null;
  return appStoreUrl();
}

/** "Continue in the browser": call links go straight on for the next 30 days. */
export function continueInBrowser() {
  remember(SKIP_KEY);
}

/** The card after a web call: shown unless "Not now" was chosen in the last 30 days. */
export async function offerAfterCall(): Promise<string | null> {
  if (!iosBrowser() || lately(LATER_KEY)) return null;
  return appStoreUrl();
}

export function notNowAfterCall() {
  remember(LATER_KEY);
}
