"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { getAllowance, resetDay, useCode, type Allowance } from "@/lib/usage";
import { Notice } from "./Notice";

/** Free minutes for this phone: refreshed when shown, and when told to (after a code). */
function useAllowance(): [Allowance | null, () => void] {
  const [a, setA] = useState<Allowance | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    void getAllowance().then((x) => live && setA(x));
    return () => {
      live = false;
    };
  }, [n]);
  return [a, () => setN((x) => x + 1)];
}

/**
 * One quiet line where a conversation is started: "Free trial · 12 days left", or "14 of 20 free
 * minutes left this month". Nothing once unlimited. Guests never see a limit.
 */
export function FreeLine({ className = "" }: { className?: string }) {
  const t = useT();
  const [a] = useAllowance();
  if (!a || a.unlimited) return null;
  const text =
    a.trialDaysLeft > 0
      ? t("freeTrialLeft", { n: String(a.trialDaysLeft) })
      : a.minutesLeft > 0
        ? t("freeMinutesLeft", { n: String(a.minutesLeft), of: String(a.freeMinutes) })
        : t("freeNoneLeft", { date: resetDay(a.resetAt) });
  return <p className={`free-line ${a.trialDaysLeft === 0 && a.minutesLeft === 0 ? "none" : ""} ${className}`}>{text}</p>;
}

/** Starting a conversation with no free minutes left (a call or In person). */
export function LimitNotice({ onBack }: { onBack?: () => void }) {
  const t = useT();
  const [a] = useAllowance();
  return (
    <Notice title={t("limitTitle")} body={t("limitBody", { date: a ? resetDay(a.resetAt) : "" })}>
      {onBack ? (
        <button className="btn primary" onClick={onBack}>
          {t("backHome")}
        </button>
      ) : (
        <Link className="btn primary" href="/">
          {t("backHome")}
        </Link>
      )}
    </Notice>
  );
}

/** Me page: the allowance, and a code that lifts it (the owner's phones, or a promotion later). */
export function FreeMinutesCard() {
  const t = useT();
  const [a, refresh] = useAllowance();
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [state, setState] = useState<"idle" | "busy" | "bad" | "ok">("idle");
  if (!a) return null;
  return (
    <div className="free-card">
      {a.unlimited ? <p className="free-line">{t("freeUnlimited")}</p> : <FreeLine />}
      {!a.unlimited &&
        (open ? (
          <form
            className="free-code"
            onSubmit={async (e) => {
              e.preventDefault();
              setState("busy");
              const ok = await useCode(code);
              setState(ok ? "ok" : "bad");
              if (ok) refresh();
            }}
          >
            <input value={code} onChange={(e) => setCode(e.target.value)} placeholder={t("freeCode")} aria-label={t("freeCode")} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
            <button className="btn small" disabled={state === "busy" || !code.trim()}>
              {t("freeCodeUse")}
            </button>
            {state === "bad" && <span className="free-bad">{t("freeCodeBad")}</span>}
          </form>
        ) : (
          <button className="link-btn small" onClick={() => setOpen(true)}>
            {t("freeHaveCode")}
          </button>
        ))}
    </div>
  );
}
