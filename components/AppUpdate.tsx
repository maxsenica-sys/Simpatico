"use client";
import { useEffect, useState, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { isNativeApp } from "@/lib/env";
import { appBuild } from "@/lib/native";
import { Notice } from "./Notice";

/**
 * "Please update", so an old iPhone app build can be retired if it ever stops working well. The
 * server says which builds are too old (MIN_APP_BUILD, SOFT_APP_BUILD; server/crash.ts) and where
 * to get the new one (the App Store page, or the TestFlight app before the app is in the store):
 *  - below the minimum: a full screen "Update Simpatico" on the home screen and before joining a
 *    call (components/Room.tsx), which can't be closed;
 *  - below the soft one: a small banner on the home screen, at most once a day.
 * Only in the iPhone app, never in a browser, and never during a call. If anything is unknown (the
 * build can't be read, the server doesn't answer), nothing is shown.
 */
export type AppUpdate = { level: "hard" | "soft"; store: string };

/** Asked once per page, again if the app has been open for a while (it can stay open for days). */
const CHECK_MS = 30 * 60_000;
let check: { at: number; p: Promise<AppUpdate | null> } | null = null;

/** The soft banner: when it was last shown (per phone). */
const SHOWN_KEY = "simpatico.updateShown";
const SOFT_EVERY_MS = 86_400_000;

export function checkAppUpdate(): Promise<AppUpdate | null> {
  if (typeof window === "undefined" || !isNativeApp()) return Promise.resolve(null);
  if (!check || Date.now() - check.at > CHECK_MS) check = { at: Date.now(), p: ask() };
  return check.p;
}

async function ask(): Promise<AppUpdate | null> {
  try {
    const build = await appBuild();
    if (build === null) return null;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    const r = await fetch("/api/app/update", { signal: ctl.signal }).finally(() => clearTimeout(timer));
    if (!r.ok) return null;
    const { min, soft, store } = (await r.json()) as { min?: unknown; soft?: unknown; store?: unknown };
    const link = typeof store === "string" && /^(https:\/\/apps\.apple\.com\/|itms-beta:\/\/)/.test(store) ? store : "itms-beta://";
    if (typeof min === "number" && build < min) return { level: "hard", store: link };
    if (typeof soft === "number" && build < soft) return { level: "soft", store: link };
    return null;
  } catch {
    return null;
  }
}

/** What this app build should be told, once known (null until then, and when nothing). */
export function useAppUpdate(): AppUpdate | null {
  const [update, setUpdate] = useState<AppUpdate | null>(null);
  useEffect(() => {
    let live = true;
    void checkAppUpdate().then((u) => live && setUpdate(u));
    return () => {
      live = false;
    };
  }, []);
  return update;
}

/** The full screen for a build that is too old. No way past it but the update itself. */
export function UpdateScreen({ store }: { store: string }) {
  const t = useT();
  return (
    <div className="app-update">
      <Notice
        title={t("updateTitle")}
        body={<p>{t("updateBody")}</p>}
        icon={
          <svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 3v12" />
            <path d="m7 10 5 5 5-5" />
            <path d="M5 21h14" />
          </svg>
        }
      >
        <a className="btn primary big" href={store}>
          {t("updateGo")}
        </a>
      </Notice>
    </div>
  );
}

/** The home screen, with the update screen in its place or the banner above it when one is due. */
export function HomeUpdate({ children }: { children: ReactNode }) {
  const update = useAppUpdate();
  if (update?.level === "hard") return <UpdateScreen store={update.store} />;
  return (
    <>
      {update?.level === "soft" && <UpdateBanner store={update.store} />}
      {children}
    </>
  );
}

function UpdateBanner({ store }: { store: string }) {
  const t = useT();
  const [show, setShow] = useState(false);
  useEffect(() => {
    try {
      if (Date.now() - Number(localStorage.getItem(SHOWN_KEY) ?? 0) < SOFT_EVERY_MS) return;
      localStorage.setItem(SHOWN_KEY, String(Date.now()));
    } catch {}
    setShow(true);
  }, []);
  if (!show) return null;
  return (
    <div className="update-banner" role="region" aria-label={t("updateSoft")}>
      <p className="update-banner-text">{t("updateSoft")}</p>
      <div className="update-banner-actions">
        <a className="btn small primary" href={store}>
          {t("updateGo")}
        </a>
        <button className="btn small secondary" onClick={() => setShow(false)}>
          {t("notNow")}
        </button>
      </div>
    </div>
  );
}
