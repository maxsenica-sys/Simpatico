"use client";
import { OLD_HOSTS, SITE_HOST } from "@/shared/site";
import { isNativeApp } from "./env";

/**
 * Bridges to the Simpatico app shells (Capacitor, see mobile/). The shell injects
 * `window.Capacitor` into this same web app; in a browser none of this exists and callers
 * fall back to web APIs.
 */
type Plugins = {
  App?: {
    addListener(event: "appUrlOpen", cb: (e: { url: string }) => void): Promise<unknown>;
    addListener(event: "resume", cb: () => void): Promise<{ remove(): Promise<void> | void }>;
    getInfo?(): Promise<{ version?: string; build?: string }>;
  };
  Share?: { share(o: { url?: string; title?: string; text?: string }): Promise<unknown> };
  VoiceFocus?: { showMicModes(): Promise<{ shown: boolean }>; status(): Promise<{ mode: string; available: boolean }> };
  SimpaticoNotify?: NativeNotify;
  SimpaticoCalls?: NativeCalls;
  Filesystem?: {
    writeFile(o: { path: string; data: string; directory: string; encoding: string; recursive?: boolean }): Promise<unknown>;
    deleteFile(o: { path: string; directory: string }): Promise<unknown>;
  };
};

/**
 * iPhone app only: notifications (mobile/ios/App/App/AppDelegate.swift). A web view has no Web
 * Push, so the app registers with the phone's own push service and hands over its device token.
 */
export type NativeNotify = {
  /** Asks the person if they haven't been asked, then registers. `token` is null if it couldn't. */
  register(): Promise<{ granted: boolean; token: string | null }>;
  /** Where things stand, without asking. */
  status(): Promise<{ permission: "granted" | "denied" | "default"; token: string | null }>;
  /** Opens Simpatico's page in the phone's Settings. Missing in app versions from before it. */
  openSettings?(): Promise<unknown>;
  /** The words on a ringing call's three answers (and on "Are you free?"'s), in this phone's language. */
  setLabels(o: { accept: string; soon: string; busy: string; askYes?: string; askLater?: string; askNo?: string }): Promise<unknown>;
  /** A notification from the app itself, now (only seen while the app isn't in front). */
  notify(o: { body: string; url: string }): Promise<unknown>;
  /** A notification was tapped (or its Accept): `url` is the page to show, `at` when (ms). */
  addListener(event: "open", cb: (e: { url: string; at?: number }) => void): Promise<unknown>;
};

/**
 * iPhone app only: "Phone app calls" (mobile/ios/App/App/PhoneCalls.swift,
 * lib/phoneCalls.ts). Calls are told to the phone's own call system, so they show in the Phone
 * app's Recents and ring full screen. `id` is the call's room code; `handle` the room that calls
 * the person back.
 */
export type NativeCalls = {
  status(): Promise<{ available: boolean; on: boolean; token: string | null }>;
  setOn(o: { on: boolean }): Promise<{ available: boolean; on: boolean; token: string | null }>;
  outgoing(o: { id: string; name: string; handle: string; video: boolean }): Promise<unknown>;
  incoming(o: { id: string; name: string; handle: string; video: boolean }): Promise<unknown>;
  connected(o: { id: string; name?: string; handle?: string }): Promise<unknown>;
  muted(o: { id: string; muted: boolean }): Promise<unknown>;
  end(o: { id: string; reason: "local" | "remote" | "answeredElsewhere" | "declinedElsewhere" | "unanswered" | "failed" }): Promise<unknown>;
  addListener(event: "answer" | "end" | "mute" | "open" | "ringing" | "ended" | "released" | "audio" | "token", cb: (e: { id?: string; muted?: boolean; declined?: boolean; at?: number; active?: boolean; token?: string | null }) => void): unknown;
};

/** The iPhone app's phone-call bridge, or null anywhere else (browsers, Android, an older app). */
export function nativeCalls(): NativeCalls | null {
  return plugins()?.SimpaticoCalls ?? null;
}

function plugins(): Plugins | null {
  const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean; Plugins?: Plugins } }).Capacitor;
  return cap?.isNativePlatform?.() ? (cap.Plugins ?? null) : null;
}

/**
 * App shells: the app's own build number (CFBundleVersion, e.g. 42), or null when it can't be told
 * (a browser, a bridge that doesn't answer within 3 s, or something that isn't a number).
 */
export async function appBuild(): Promise<number | null> {
  const app = plugins()?.App;
  if (!app?.getInfo) return null;
  try {
    const info = await Promise.race([app.getInfo(), new Promise<null>((r) => setTimeout(() => r(null), 3000))]);
    const build = String(info?.build ?? "").trim();
    return /^\d{1,9}$/.test(build) ? Number(build) : null;
  } catch {
    return null;
  }
}

/** Share a link with the phone's own share sheet (app shell or browser). */
export function canShareLink(): boolean {
  return !!plugins()?.Share || (typeof navigator !== "undefined" && !!navigator.share);
}

/** Share a link, with an optional friendly message in front of it. */
export async function shareLink(url: string, text?: string): Promise<void> {
  // The invitation and the link as one message, the link on its own line: every app (Messages,
  // WhatsApp, Mail...) then shows it as a link to tap. Given separately, some apps dropped the link
  // or showed it as plain text.
  const native = plugins()?.Share;
  if (native) return void (await native.share(text ? { text: `${text}\n\n${url}` } : { url }).catch(() => {}));
  await navigator.share?.(text ? { text: `${text}\n\n${url}` } : { url }).catch(() => {});
}

/**
 * App shells: share plain text (a whole conversation) with the phone's own share sheet, for a
 * phone whose web view cannot share it as a file. False anywhere else: the caller saves a file.
 */
export async function shareText(text: string, title?: string): Promise<boolean> {
  const native = plugins()?.Share;
  if (!native) return false;
  await native.share({ text, title }).catch(() => {});
  return true;
}

/**
 * iPhone app only: this app's page in the phone's Settings (where the microphone and camera are
 * allowed). The app's web view hands any address that isn't the app's own to the phone, and
 * "app-settings:" is the phone's address for that page (UIApplication.openSettingsURLString).
 */
export function canOpenAppSettings(): boolean {
  return isNativeApp() && /iPad|iPhone|iPod/.test(navigator.userAgent) && !!plugins();
}
export function openAppSettings(): void {
  if (canOpenAppSettings()) location.href = "app-settings:";
}

/** iPhone app only: opens iOS's microphone mode picker (Voice Isolation keeps just your voice). */
export function hasMicModes(): boolean {
  return !!plugins()?.VoiceFocus;
}

export async function showMicModes(): Promise<boolean> {
  const vf = plugins()?.VoiceFocus;
  if (!vf) return false;
  return (await vf.showMicModes().catch(() => ({ shown: false }))).shown;
}

/** The iPhone app's notifications, or null anywhere else (browsers, Android, an older app). */
export function nativeNotify(): NativeNotify | null {
  return plugins()?.SimpaticoNotify ?? null;
}

let linksInstalled = false;

/** A Simpatico link (any of its addresses) as a path to open in the app, or null. */
export function linkPath(u: URL): string | null {
  const host = u.host.replace(/^www\./, "");
  if (host !== SITE_HOST && !OLD_HOSTS.includes(host) && u.host !== location.host) return null;
  if (/^\/r\/[A-Za-z0-9]{6,12}\/?$/.test(u.pathname)) return u.pathname.replace(/\/$/, "") + u.search;
  const code = u.searchParams.get("code");
  if ((u.pathname === "/" || u.pathname === "") && code) return `/?code=${encodeURIComponent(code)}`;
  return null;
}

/**
 * App shells: a Simpatico call link tapped while the app is open loads that call, and so does a
 * tapped notification (or its Accept button) in the iPhone app.
 */
export function installNativeLinks() {
  const all = plugins();
  if (!all || linksInstalled) return;
  linksInstalled = true;
  try {
    void all.App?.addListener("appUrlOpen", ({ url }) => {
      try {
        // Call links and call cards (/r/...), and codes (/?code=...): opened here, in the app.
        const u = new URL(url);
        const to = linkPath(u);
        if (to && location.pathname + location.search !== to) location.assign(to);
      } catch {}
    });
  } catch {}
  try {
    // The app keeps a tap until this page is listening (it may have been opened by that tap).
    // One kept for long (the phone was offline) is dropped: that call is over.
    void all.SimpaticoNotify?.addListener("open", ({ url, at }) => {
      if (typeof url !== "string" || !url.startsWith("/") || url.startsWith("//")) return;
      if (typeof at === "number" && Date.now() - at > 2 * 60_000) return;
      if (location.pathname + location.search !== url) location.assign(url);
    });
  } catch {}
}

/**
 * App shells: the app came back to the front (it can do so without the page seeing a visibility
 * change, e.g. after a phone call or Control Centre). Returns a function that stops listening.
 */
export function onAppResume(cb: () => void): () => void {
  const app = plugins()?.App;
  if (!app) return () => {};
  let stopped = false;
  let handle: { remove(): Promise<void> | void } | null = null;
  const keep = (h: { remove(): Promise<void> | void } | null | undefined) => {
    if (!h) return;
    if (stopped) void Promise.resolve(h.remove?.()).catch(() => {});
    else handle = h;
  };
  // The app's plugin bridge returns the listener handle itself, not a promise of one (the
  // typings say a promise): this used to throw, which stopped In person's watchdog from starting.
  // Take either, and never let a bridge problem break the caller.
  try {
    const r = app.addListener("resume", cb) as unknown;
    if (r && typeof (r as Promise<unknown>).then === "function") (r as Promise<{ remove(): Promise<void> | void }>).then(keep, () => {});
    else keep(r as { remove(): Promise<void> | void });
  } catch {}
  return () => {
    stopped = true;
    try {
      void Promise.resolve(handle?.remove?.()).catch(() => {});
    } catch {}
  };
}

/**
 * iPhone app only: a kept conversation is also written as a plain text file in the app's own
 * Documents folder ("On My iPhone > Simpatico > Conversations" in the Files app), which the
 * phone's own backups include. So it survives the web storage being cleared. Both languages.
 */
type TalkFile = { kind: string; startedAt: number; with: string[]; lines: { who: "me" | "them"; name?: string; said?: string; read?: string; at: number }[] };
function talkFilePath(t: TalkFile): string {
  const d = new Date(t.startedAt);
  const two = (n: number) => String(n).padStart(2, "0");
  const who = (t.with.join(" ") || (t.kind === "inperson" ? "In person" : "Call")).replace(/[^\p{L}\p{N} _-]/gu, "").slice(0, 40).trim() || "Conversation";
  return `Conversations/${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}.${two(d.getMinutes())} ${who}.txt`;
}
export async function writeTalkFile(t: TalkFile): Promise<void> {
  const fs = plugins()?.Filesystem;
  if (!fs) return;
  const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const body = t.lines
    .map((l) => {
      const first = (l.said ?? "").trim() || (l.read ?? "").trim();
      const second = (l.said ?? "").trim() && (l.read ?? "").trim() ? `\n    -> ${l.read!.trim()}` : "";
      return `[${time(l.at)}] ${l.who === "me" ? "Me" : l.name || "Them"}: ${first}${second}`;
    })
    .join("\n");
  const head = `Simpatico · ${new Date(t.startedAt).toLocaleString()}${t.with.length ? ` · ${t.with.join(", ")}` : ""}`;
  await fs.writeFile({ path: talkFilePath(t), data: `${head}\n\n${body}\n`, directory: "DOCUMENTS", encoding: "utf8", recursive: true }).catch(() => {});
}
export async function removeTalkFile(t: TalkFile): Promise<void> {
  await plugins()?.Filesystem?.deleteFile({ path: talkFilePath(t), directory: "DOCUMENTS" }).catch(() => {});
}
