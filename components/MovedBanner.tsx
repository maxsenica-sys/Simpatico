"use client";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { isNativeApp } from "@/lib/env";
import { moveToNewAddress } from "./MoveIn";
import { OLD_HOSTS, SITE_HOST } from "@/shared/site";

/** "Later": not shown again for this long (per browser, not moved with the data: no "talk." key). */
const LATER_KEY = "simpatico.movedLater";
const LATER_MS = 3 * 86_400_000;

/**
 * On the old address only (shared/site.ts): "We've moved". "Move" packs everything this browser
 * keeps for Simpatico, saved conversations included (lib/move.ts), and opens the new address with
 * it, which takes it in (components/MoveIn.tsx). Nothing goes through the server. Not in the iPhone app (it still loads from the old address until
 * a new build moves it), and not on call pages, so old call links work as before.
 */
export function MovedBanner() {
  const t = useT();
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!OLD_HOSTS.includes(location.host) || isNativeApp() || location.pathname.startsWith("/r/") || location.pathname.startsWith("/move")) return;
    try {
      if (Date.now() - Number(localStorage.getItem(LATER_KEY) ?? 0) < LATER_MS) return;
    } catch {}
    setShow(true);
  }, []);
  if (!show) return null;
  // Everything, saved conversations included, goes to the new address in the link itself.
  const move = () => {
    setBusy(true);
    void moveToNewAddress();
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
        <button className="btn small primary" onClick={move} disabled={busy}>
          {t("movedGo")}
        </button>
        <button className="btn small secondary" onClick={later}>
          {t("movedLater")}
        </button>
      </div>
    </div>
  );
}
