"use client";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { isNativeApp } from "@/lib/env";
import { exportAll } from "@/lib/move";
import { OLD_HOSTS, SITE_HOST, SITE_URL } from "@/shared/site";

/** "Later": not shown again for this long (per browser, not moved with the data: no "talk." key). */
const LATER_KEY = "simpatico.movedLater";
const LATER_MS = 3 * 86_400_000;

/**
 * On the old address only (shared/site.ts): "We've moved", with the existing move flow. "Move"
 * copies everything this browser keeps for Simpatico (lib/move.ts) and opens the new address on
 * the Me page's "Paste my data". Not in the iPhone app (it still loads from the old address until
 * a new build moves it), and not on call pages, so old call links work as before.
 */
export function MovedBanner() {
  const t = useT();
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (!OLD_HOSTS.includes(location.host) || isNativeApp() || location.pathname.startsWith("/r/")) return;
    try {
      if (Date.now() - Number(localStorage.getItem(LATER_KEY) ?? 0) < LATER_MS) return;
    } catch {}
    setShow(true);
  }, []);
  if (!show) return null;
  const move = async () => {
    try {
      await navigator.clipboard.writeText(exportAll());
      location.assign(`${SITE_URL}/profile#move`);
    } catch {
      // No clipboard here: the Me page's own "Copy everything" (and a box to copy from) takes over.
      location.assign("/profile#move");
    }
  };
  const later = () => {
    try {
      localStorage.setItem(LATER_KEY, String(Date.now()));
    } catch {}
    setShow(false);
  };
  return (
    <div className="moved" role="region" aria-label={t("movedTitle", { site: SITE_HOST })}>
      <p className="moved-title">{t("movedTitle", { site: SITE_HOST })}</p>
      <p className="moved-body">{t("movedBody")}</p>
      <div className="moved-actions">
        <button className="btn small primary" onClick={() => void move()}>
          {t("movedGo")}
        </button>
        <button className="btn small secondary" onClick={later}>
          {t("movedLater")}
        </button>
      </div>
    </div>
  );
}
