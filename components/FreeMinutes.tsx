"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { isNativeApp } from "@/lib/env";
import { codeLink, getAllowance, listCodes, makeCode, resetDay, useCode, type Allowance, type CodeKind, type MadeCode } from "@/lib/usage";
import { canShareLink, shareLink } from "@/lib/native";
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
  // In the iPhone app the code box stays out of sight (App Store rules: features are unlocked through
  // Apple's purchases): five taps on the minutes line show it, for the owner's own phones.
  const [taps, setTaps] = useState(0);
  const hidden = isNativeApp() && taps < 5;
  if (!a) return null;
  return (
    <div className="free-card">
      <div onClick={() => setTaps((n) => n + 1)}>
        {a.unlimited ? <p className="free-line">{a.until ? t("freeUnlimitedUntil", { date: resetDay(a.until) }) : t("freeUnlimited")}</p> : <FreeLine />}
      </div>
      {a.owner && <GiveCodes />}
      {!a.unlimited &&
        !hidden &&
        (open ? (
          <form
            className="free-code"
            onSubmit={async (e) => {
              e.preventDefault();
              setState("busy");
              const ok = !!(await useCode(code));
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

/**
 * The owner's phone only: make a code for someone and send it as a link (unlimited, a month
 * unlimited, or 60 extra minutes; for one person or a few). Whoever opens the link gets it.
 */
function GiveCodes() {
  const t = useT();
  const [kind, setKind] = useState<CodeKind>("month");
  const [uses, setUses] = useState(1);
  const [made, setMade] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [list, setList] = useState<MadeCode[]>([]);
  useEffect(() => {
    void listCodes().then(setList);
  }, [made]);
  const label = (k: CodeKind) => t(k === "unlimited" ? "codeKindUnlimited" : k === "month" ? "codeKindMonth" : "codeKindMinutes");
  return (
    <div className="give-codes">
      <p className="give-title">{t("giveTitle")}</p>
      <div className="give-row" role="radiogroup" aria-label={t("giveTitle")}>
        {(["month", "minutes60", "unlimited"] as CodeKind[]).map((k) => (
          <button key={k} className={`chip ${kind === k ? "on" : ""}`} role="radio" aria-checked={kind === k} onClick={() => setKind(k)}>
            {label(k)}
          </button>
        ))}
      </div>
      <div className="give-row">
        <span className="muted small">{t("giveUses")}</span>
        {[1, 5, 20].map((n) => (
          <button key={n} className={`chip ${uses === n ? "on" : ""}`} onClick={() => setUses(n)}>
            {n}
          </button>
        ))}
      </div>
      <button
        className="btn small primary"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setCopied(false);
          setMade(await makeCode(kind, uses));
          setBusy(false);
        }}
      >
        {t("giveMake")}
      </button>
      {made && (
        <div className="give-made">
          <code>{made}</code>
          <div className="give-row">
            {canShareLink() && (
              <button className="btn small primary" onClick={() => void shareLink(codeLink(made), t("giveMessage"))}>
                {t("giveSend")}
              </button>
            )}
            <button
              className="btn small"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(`${t("giveMessage")} ${codeLink(made)}`);
                  setCopied(true);
                } catch {}
              }}
            >
              {copied ? t("giveCopied") : t("giveCopy")}
            </button>
          </div>
        </div>
      )}
      {list.length > 0 && (
        <ul className="give-list">
          {list.slice(0, 8).map((c) => (
            <li key={c.code}>
              <code>{c.code}</code> {label(c.kind)} · {t("giveUsed", { n: String(c.used), of: String(c.max) })}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** A code link opened (…/?code=…): put it on this phone and say what it gave. */
export function CodeFromLink() {
  const t = useT();
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    const url = new URL(location.href);
    const code = url.searchParams.get("code");
    if (!code) return;
    url.searchParams.delete("code");
    history.replaceState(null, "", url.pathname + url.search + url.hash);
    void useCode(code).then((k) =>
      setMsg(t(k === "unlimited" || k === "owner" ? "codeAddedUnlimited" : k === "month" ? "codeAddedMonth" : k === "minutes60" ? "codeAddedMinutes" : "codeNotValid")),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return msg ? (
    <p className="code-added" role="status">
      {msg}
    </p>
  ) : null;
}
