"use client";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { isNativeApp } from "@/lib/env";
import { phoneCallsStatus, setPhoneCalls } from "@/lib/phoneCalls";
import { getAllowance } from "@/lib/usage";

/**
 * The owner's iPhone only: "Phone app calls", an experiment (lib/phoneCalls.ts). Calls are told
 * to the phone's own call system, so they show in the Phone app's Recents and ring full screen.
 * Renders nothing anywhere else: in a browser, in an app without the feature, in mainland China
 * (where it isn't allowed), or on anyone else's phone. Off until turned on here.
 */
export function PhoneCallsSwitch() {
  const t = useT();
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!isNativeApp()) return;
    let live = true;
    void Promise.all([phoneCallsStatus(), getAllowance()]).then(([s, a]) => {
      if (live && s && a?.owner) setOn(s.on);
    });
    return () => {
      live = false;
    };
  }, []);
  if (on === null) return null;
  return (
    <div className="phone-calls">
      <label className="switch-row">
        <span>{t("phoneCallsTitle")}</span>
        <input
          type="checkbox"
          role="switch"
          className="switch"
          checked={on}
          disabled={busy}
          onChange={async (e) => {
            const want = e.target.checked;
            setBusy(true);
            setOn(want);
            setOn(await setPhoneCalls(want));
            setBusy(false);
          }}
        />
      </label>
      <p className="muted small">{t("phoneCallsHint")}</p>
    </div>
  );
}
