"use client";
import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import type { StringKey } from "@/i18n";
import { isNativeApp } from "@/lib/env";
import { phoneCallsStatus, ringTestState, setPhoneCalls, startRingTest, type RingTest, type RingTestReason } from "@/lib/phoneCalls";
import { getAllowance } from "@/lib/usage";
import { nativeCallsChoice } from "@/lib/nativeCall";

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
      {/* Only an app that answers the test (mobile/ios/App/App/PhoneCalls.swift, kind "test"): the one with native calls. */}
      {on && nativeCallsChoice() !== null && <RingTestButton />}
    </div>
  );
}

const WHY: Record<RingTestReason, StringKey> = {
  notifications: "ringTestWhyNotifications",
  unregistered: "ringTestWhyUnregistered",
  refused: "ringTestWhyRefused",
  "not-shown": "ringTestWhyNotShown",
  "no-answer": "ringTestWhyNoAnswer",
  off: "ringTestWhyOff",
  error: "ringTestWhyError",
};
/** Asked about every second; the server gives up on a test well within this. */
const POLL_MS = 1_000;
const GIVE_UP_MS = 60_000;

/**
 * "Test my ringing": the server rings this phone a few seconds after the tap, like a real call
 * (lock the phone to see it). Then it says plainly whether the phone rang, and if not, why.
 */
function RingTestButton() {
  const t = useT();
  const [test, setTest] = useState<RingTest | null>(null);
  const live = useRef(true);
  useEffect(
    () => () => {
      live.current = false;
    },
    [],
  );
  const running = test?.state === "waiting" || test?.state === "sent";
  const run = async () => {
    setTest({ state: "waiting" });
    const started = await startRingTest(t("ringTestCallName"));
    if (!live.current) return;
    setTest({ state: started.state, reason: started.reason });
    if (!started.id || started.state === "failed" || started.state === "rang") return;
    const until = Date.now() + GIVE_UP_MS;
    // While the phone is locked this page is paused; it picks up where the test got to when it's back.
    while (live.current && Date.now() < until) {
      await new Promise((r) => setTimeout(r, POLL_MS));
      const now = await ringTestState(started.id);
      if (!live.current) return;
      if (!now) continue;
      setTest(now);
      if (now.state === "rang" || now.state === "failed") return;
    }
    if (live.current) setTest((x) => (x?.state === "waiting" || x?.state === "sent" ? { state: "failed", reason: "error" } : x));
  };
  return (
    <div className="ring-test">
      <button className="btn small" disabled={running} onClick={() => void run()}>
        {t("ringTest")}
      </button>
      {test && (
        <p className={`small ${test.state === "rang" ? "push-key-ok" : test.state === "failed" ? "free-bad" : "muted"}`} role="status">
          {test.state === "waiting"
            ? t("ringTestSoon")
            : test.state === "sent"
              ? t("ringTestSent")
              : test.state === "rang"
                ? t("ringTestRang")
                : `${t("ringTestFailed")} ${t(WHY[test.reason ?? "error"])}`}
        </p>
      )}
    </div>
  );
}
