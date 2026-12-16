"use client";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { isNativeApp } from "@/lib/env";
import { applyMove, collect, hasLocalData, packForLink, parseMove, type MoveBox } from "@/lib/move";
import { OLD_HOSTS, SITE_HOST, SITE_URL } from "@/shared/site";

/** Set once the iPhone app has fetched its data from the old address (per install, not moved). */
const APP_MOVED = "simpatico.appMoved";

/** Only a path on this site, never another site or the move pages themselves. */
function safeNext(n: string | null): string {
  return n && n.startsWith("/") && !n.startsWith("//") && !n.startsWith("/move") ? n : "/";
}

/**
 * The iPhone app, first opened at the new address: its data is still stored under the old one
 * (each address has its own storage). Once per install, go to the old address's /move-out, which
 * hands everything back here in the link. True: leaving now (show nothing).
 */
export function startAppMove(): boolean {
  if (!isNativeApp() || location.host !== SITE_HOST || location.pathname.startsWith("/move")) return false;
  try {
    if (localStorage.getItem(APP_MOVED)) return false;
    localStorage.setItem(APP_MOVED, "1");
  } catch {
    return false;
  }
  location.replace(`https://${OLD_HOSTS[0]}/move-out?next=${encodeURIComponent(location.pathname + location.search)}`);
  return true;
}

/** The old address: pack everything and open the new address with it (after "#", never sent anywhere). */
export async function moveToNewAddress(next = "/") {
  let code = "";
  try {
    const box = await collect();
    if (Object.keys(box.data).length || box.talks.length) code = await packForLink(box);
  } catch {}
  location.replace(`${SITE_URL}/move?next=${encodeURIComponent(safeNext(next))}${code ? `#${code}` : ""}`);
}

/** /move-out on the old address. */
export function MoveOut() {
  const t = useT();
  useEffect(() => {
    const next = safeNext(new URLSearchParams(location.search).get("next"));
    if (!OLD_HOSTS.includes(location.host)) return void location.replace(next);
    void moveToNewAddress(next);
  }, []);
  return (
    <main className="move-in">
      <p className="muted">{t("moveInTitle")}</p>
    </main>
  );
}

/** /move on the new address: take in what the old one handed over, then carry on. */
export function MoveIn() {
  const t = useT();
  const [ask, setAsk] = useState<MoveBox | null>(null);
  const [next, setNext] = useState("/");
  useEffect(() => {
    try {
      localStorage.setItem(APP_MOVED, "1");
    } catch {}
    const code = location.hash.slice(1);
    const to = safeNext(new URLSearchParams(location.search).get("next"));
    setNext(to);
    // Out of the address bar and history straight away.
    history.replaceState(null, "", location.pathname);
    void (async () => {
      const box = code ? await parseMove(code) : null;
      if (!box) return void location.replace(to);
      if (Object.keys(box.data).length && hasLocalData()) return setAsk(box);
      await applyMove(box);
      location.replace(to);
    })();
  }, []);
  const finish = async (keepSettings: boolean) => {
    if (ask) await applyMove(ask, keepSettings);
    location.replace(next);
  };
  return (
    <main className="move-in">
      <h1>{t("moveInTitle")}</h1>
      {ask && (
        <>
          <p className="muted">{t("moveInAsk")}</p>
          <div className="move-row">
            <button className="btn primary" onClick={() => void finish(false)}>
              {t("moveInReplace")}
            </button>
            <button className="btn secondary" onClick={() => void finish(true)}>
              {t("moveInKeep")}
            </button>
          </div>
        </>
      )}
    </main>
  );
}
