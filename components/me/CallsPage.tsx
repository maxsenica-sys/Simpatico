"use client";
import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import type { StringKey } from "@/i18n";
import { nativeCallsChoice } from "@/lib/nativeCall";
import { ringTestState, setPhoneCalls, startRingTest, type RingTest, type RingTestReason } from "@/lib/phoneCalls";
import { getAllowance } from "@/lib/usage";

/**
 * Me > Incoming calls (the iPhone app only; the row isn't there anywhere else: a browser, an app
 * without the feature, mainland China). "Ring like a phone call" (lib/phoneCalls.ts), on by
 * default: a call to this phone rings full screen, also locked, and is listed in the Phone app's
 * Recents. Right under it, "Test my ringing", then one line: what the test does, how it went, or
 * that calls can't ring while notifications are off.
 */
export function CallsPage({ on, notifyOk, onChange }: { on: boolean; notifyOk: boolean; onChange: (on: boolean) => void }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const ring = useRingTest();
  // Only an app that answers the test (mobile/ios/App/App/PhoneCalls.swift, kind "test"): the one with native calls.
  const testable = on && nativeCallsChoice() !== null;
  const { test } = ring;
  const line: { text: string; tone: "" | "ok" | "warn" } | null = !on
    ? null
    : !notifyOk && !test
      ? { text: t("callsNeedNotify"), tone: "warn" }
      : !testable
        ? null
        : !test
          ? { text: t("ringTestHint"), tone: "" }
          : test.state === "waiting"
            ? { text: t("ringTestSoon"), tone: "" }
            : test.state === "sent"
              ? { text: t("ringTestSent"), tone: "" }
              : test.state === "rang"
                ? { text: t("ringTestRang"), tone: "ok" }
                : { text: `${t("ringTestFailed")} ${t(why(test.reason, ring.owner))}`, tone: "warn" };
  return (
    <>
      <div className="me-group plain">
        <label className="me-row">
          <span className="me-lbl">
            {t("phoneCallsTitle")}
            <small id="me-calls-hint">{t("phoneCallsHint")}</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            className="switch"
            checked={on}
            disabled={busy}
            aria-describedby="me-calls-hint"
            onChange={async (e) => {
              const want = e.target.checked;
              setBusy(true);
              onChange(want);
              onChange(await setPhoneCalls(want));
              setBusy(false);
            }}
          />
        </label>
        {testable && (
          <button type="button" className="me-row me-action" disabled={ring.running} aria-describedby="me-calls-line" onClick={() => void ring.run(t("ringTestCallName"))}>
            <span className="me-lbl">{t("ringTest")}</span>
          </button>
        )}
      </div>
      {/* Always there (empty or not), so a screen reader hears each change of how the test is going. */}
      <p className={`me-hint ${line?.tone ?? ""}`} id="me-calls-line" role="status" hidden={!line}>
        {line?.text}
      </p>
    </>
  );
}

const WHY: Record<RingTestReason, StringKey> = {
  notifications: "ringTestWhyNotifications",
  unregistered: "ringTestWhyUnregistered",
  refused: "ringTestWhyRefused",
  "not-shown": "ringTestWhyNotShown",
  "no-answer": "ringTestWhyNoAnswer",
  off: "ringTestWhyUnavailable",
  limit: "ringTestWhyLimit",
  error: "ringTestWhyError",
};
/** "off" means the server can't send to iPhones yet: only the owner can fix that (the push key, in Plan and codes). */
const why = (reason: RingTestReason | undefined, owner: boolean): StringKey => (reason === "off" && owner ? "ringTestWhyOff" : WHY[reason ?? "error"]);

/** Asked about every second; the server gives up on a test well within this. */
const POLL_MS = 1_000;
const GIVE_UP_MS = 60_000;

/**
 * "Test my ringing": the server rings this phone a few seconds after the tap, like a real call
 * (lock the phone to see it). Then it says plainly whether the phone rang, and if not, why.
 */
function useRingTest() {
  const [test, setTest] = useState<RingTest | null>(null);
  const [owner, setOwner] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const running = test?.state === "waiting" || test?.state === "sent";
  const run = async (name: string) => {
    setTest({ state: "waiting" });
    const started = await startRingTest(name);
    if (!live.current) return;
    if (started.reason === "off") setOwner(!!(await getAllowance())?.owner);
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
  return { test, running, owner, run };
}
