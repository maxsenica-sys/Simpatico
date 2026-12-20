"use client";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { loadRecent, samePerson } from "@/lib/recent";
import { Avatar } from "./Avatar";
import { colorFor } from "./Recent";
import { initials } from "./ProfileScreen";

/**
 * Opening someone's call link: who is in there waiting ("Max is waiting for you"), so the first
 * screen says whose call this is. The name comes from the server (the first name they joined
 * with); a photo only if this phone already has one for them in Recent, because photos go from
 * phone to phone during a call and never to the server.
 */
export function HostWaiting({ name, room, big = false }: { name: string; room: string; big?: boolean }) {
  const t = useT();
  const [photo, setPhoto] = useState<string | null>(null);
  useEffect(() => {
    const known = loadRecent().find((p) => (p.pair === room || p.room === room) && samePerson(p.name.split(/\s+/)[0], name));
    setPhoto(known?.photo ?? null);
  }, [name, room]);
  return (
    <div className={`host-waiting ${big ? "big" : ""}`} role="status">
      <span className="host-waiting-av">
        <Avatar photo={photo} fallback={initials(name)} style={{ background: colorFor(name) }} />
        <span className="live-dot" aria-hidden="true" />
      </span>
      <b>{t("waitingBanner", { name })}</b>
    </div>
  );
}
