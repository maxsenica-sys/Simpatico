"use client";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "@/lib/i18n";
import { codeLink, getAllowance, listCodes, makeCode, pushKeySet, resetDay, setPushKey, useCode, type Allowance, type CodeKind, type MadeCode, type PushKeyResult } from "@/lib/usage";
import { canShareLink, shareLink } from "@/lib/native";
import { Notice } from "./Notice";
import { Icon, Tile } from "./me/ui";
import { GetAppLanding } from "./GetApp";
import { offerOnCodeLink } from "@/lib/getApp";
import { PlansLink } from "./KeepLocked";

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

/** Where this phone's free minutes stand, in one line. */
export function allowanceLine(t: ReturnType<typeof useT>, a: Allowance): string {
  if (a.unlimited) return t("freeUnlimited");
  // A plan (bought in the app, or Max from a code): its hours this month (extra hours are said
  // apart, on the plans page).
  if (a.plan && a.plan !== "free" && a.monthMinutes) return t("planLeft", { left: durationText(t, monthLeft(a)), of: durationText(t, a.monthMinutes, true) });
  if (a.trialDaysLeft > 0) return t("freeTrialLeft", { n: String(a.trialDaysLeft) });
  return a.minutesLeft > 0 ? t("freeMinutesLeft", { n: String(a.minutesLeft), of: String(a.freeMinutes) }) : t("freeNoneLeft", { date: resetDay(a.resetAt) });
}

/**
 * One quiet line where a conversation is started: "Free trial · 12 days left", or "14 of 20 free
 * minutes left this month". Nothing once unlimited. Guests never see a limit.
 */
export function FreeLine({ className = "" }: { className?: string }) {
  const t = useT();
  const [a] = useAllowance();
  if (!a || a.unlimited) return null;
  return <p className={`free-line ${a.trialDaysLeft === 0 && a.minutesLeft === 0 ? "none" : ""} ${className}`}>{allowanceLine(t, a)}</p>;
}

/** Starting a conversation with no free minutes left (a call or In person). */
export function LimitNotice({ onBack }: { onBack?: () => void }) {
  const t = useT();
  const [a] = useAllowance();
  return (
    <Notice title={t("limitTitle")} body={t("limitBody", { date: a ? resetDay(a.resetAt) : "" })}>
      {/* Paid plans on: more hours (a plan, or 5 extra hours) are one step away. */}
      {a?.plans && <PlansLink className="btn">{t("seePlans")}</PlansLink>}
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

/**
 * "12 days", "1 day": the phone's own wording for the app's language, which gets every language's
 * plural right (Arabic has a different word for 2, for 3 to 10 and for 11 up). The digits stay the
 * ones the rest of the app writes. A phone too old for that uses our own two strings.
 */
function daysText(t: ReturnType<typeof useT>, n: number): string {
  try {
    return new Intl.NumberFormat(`${document.documentElement.lang || "en"}-u-nu-latn`, { style: "unit", unit: "day", unitDisplay: "long" }).format(n);
  } catch {
    return t(n === 1 ? "freeChipDay" : "freeChipDays", { n: String(n) });
  }
}

/** What is left of this month's own minutes (extra ones aside). */
export function monthLeft(a: Allowance): number {
  return Math.max(0, a.minutesLeft - (a.extraMinutes ?? 0));
}

/**
 * "10 hours", "45 minutes" (`long`) or "9 hr 40 min": the phone's own wording for the app's
 * language (plurals right, as daysText). A phone too old for that uses our own short strings.
 */
export function durationText(t: ReturnType<typeof useT>, minutes: number, long = false): string {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  try {
    const lang = `${document.documentElement.lang || "en"}-u-nu-latn`;
    const f = (unit: "hour" | "minute", n: number) => new Intl.NumberFormat(lang, { style: "unit", unit, unitDisplay: long ? "long" : "short" }).format(n);
    return h ? (m ? `${f("hour", h)} ${f("minute", m)}` : f("hour", h)) : f("minute", m);
  } catch {
    const hs = t("hoursShort", { n: String(h) });
    const ms = t("minutesShort", { n: String(m) });
    return h ? (m ? `${hs} ${ms}` : hs) : ms;
  }
}

/** What a code gave, in words ("Code added: Max, 30 hours a month."); null for no code. */
function codeAdded(t: ReturnType<typeof useT>, k: "owner" | CodeKind | null): string {
  if (k === "unlimited" || k === "owner") return t("codeAddedUnlimited");
  if (k === "max") return t("codeAddedMax");
  if (k === "month") return t("codeAddedMonth");
  return k === "minutes60" ? t("codeAddedMinutes") : t("codeNotValid");
}

/** "Max from a code" (until a date, for a month's code): said under the plan's hours. */
export function codeLine(t: ReturnType<typeof useT>, a: Allowance): string | null {
  if (a.unlimited || !a.planFromCode) return null;
  return a.until ? t("planCodeUntil", { date: resetDay(a.until) }) : t("planCodeMax");
}

/** "Free", "Plus", "Max". */
export function planName(t: ReturnType<typeof useT>, plan: Allowance["plan"]): string {
  return t(plan === "plus" ? "planPlus" : plan === "max" ? "planMax" : "planFree");
}

/** The chip's and the row's few words: "Free · 300 min", "Plus · 9 hr 40 min", "Unlimited". */
function shortValue(t: ReturnType<typeof useT>, a: Allowance): [string, string] {
  if (a.unlimited) return ["", t("freeChipUnlimited")];
  if (a.plans || a.store || (a.plan && a.plan !== "free")) return [planName(t, a.plan), durationText(t, a.minutesLeft)];
  return [t("freeChipFree"), a.trialDaysLeft > 0 ? daysText(t, a.trialDaysLeft) : t("minutesShort", { n: String(a.minutesLeft) })];
}

/**
 * Me list: "Plan and codes", with where this phone stands ("Free · 2 days", "Unlimited"). Opens the
 * same sheet as the chip, with the code box open and ready to type in.
 */
export function PlanRow({ onPlans }: { onPlans?: () => void }) {
  const t = useT();
  const [a, refresh] = useAllowance();
  const [open, setOpen] = useState(false);
  const row = useRef<HTMLButtonElement>(null);
  const value = !a ? "" : shortValue(t, a).filter(Boolean).join(" · ");
  // Paid plans on: the row opens the plans page (codes are reached from there).
  const plans = !!a?.plans && !!onPlans;
  return (
    <>
      <button ref={row} type="button" className="me-row" data-open={plans ? "plans" : "plan"} aria-haspopup={plans ? undefined : "dialog"} onClick={() => (plans ? onPlans!() : a && setOpen(true))}>
        <Tile name="key" tint="grey" />
        <span className="me-lbl">{t("planRow")}</span>
        {value ? <span className="me-val opt">{value}</span> : null}
        <Icon name="right" className="me-chev" />
      </button>
      {open &&
        a &&
        createPortal(
          <FreeSheet
            a={a}
            withCode
            refresh={refresh}
            onClose={() => {
              setOpen(false);
              row.current?.focus();
            }}
          />,
          document.body,
        )}
    </>
  );
}

/**
 * Me page, in the bar at the top beside the title: a small chip, "Free 14 min" ("Free 12 days"
 * during the trial, "Unlimited" with a code). Its two parts sit on one line where there is room and
 * one above the other where there is not (long words on the smallest phones). Tapping it opens the
 * details in a sheet from the bottom. Nothing shows until the allowance is known.
 */
export function FreeMinutesChip({ onPlans }: { onPlans?: () => void }) {
  const t = useT();
  const [a, refresh] = useAllowance();
  const [open, setOpen] = useState(false);
  const chip = useRef<HTMLButtonElement>(null);
  if (!a) return null;
  const none = !a.unlimited && a.trialDaysLeft === 0 && a.minutesLeft === 0;
  const [label, value] = shortValue(t, a);
  const plans = !!a.plans && !!onPlans;
  return (
    <>
      <button ref={chip} className={`free-chip ${none ? "none" : ""}`} aria-haspopup={plans ? undefined : "dialog"} onClick={() => (plans ? onPlans!() : setOpen(true))}>
        <span className="free-chip-in">
          {label && <span>{label}</span>}
          <b>{value}</b>
        </span>
      </button>
      {open &&
        createPortal(
          <FreeSheet
            a={a}
            refresh={refresh}
            onClose={() => {
              setOpen(false);
              chip.current?.focus();
            }}
          />,
          document.body,
        )}
    </>
  );
}

/**
 * The chip's details: the allowance in words, and a code that lifts it (the owner's phones, or a
 * promotion later). On the owner's phone, also the codes to give away and the iPhone notifications key.
 */
function FreeSheet({ a, refresh, onClose, withCode = false }: { a: Allowance; refresh: () => void; onClose: () => void; withCode?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(withCode);
  const [code, setCode] = useState("");
  const [state, setState] = useState<"idle" | "busy" | "bad" | "ok">("idle");
  const [gave, setGave] = useState("");
  const closeBtn = useRef<HTMLButtonElement>(null);
  const codeBox = useRef<HTMLInputElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (withCode) codeBox.current?.focus();
    else closeBtn.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && closeRef.current();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="bsheet-backdrop" onClick={onClose}>
      <div className="bsheet free-sheet" role="dialog" aria-modal="true" aria-label={t("freeSheetTitle")} onClick={(e) => e.stopPropagation()}>
        <div className="bsheet-handle" aria-hidden="true" />
        <button ref={closeBtn} className="round-btn bsheet-close" aria-label={t("close")} onClick={onClose}>
          ×
        </button>
        <h2>{t("freeSheetTitle")}</h2>
        <div className="free-card">
          <p className={`free-line ${!a.unlimited && a.trialDaysLeft === 0 && a.minutesLeft === 0 ? "none" : ""}`}>{allowanceLine(t, a)}</p>
          {codeLine(t, a) && <p className="muted small">{codeLine(t, a)}</p>}
          {gave && (
            <p className="push-key-ok" role="status">
              {gave}
            </p>
          )}
          {a.owner && <GiveCodes />}
          {a.owner && <PushKey />}
          {!a.unlimited &&
            (open ? (
              <form
                className="free-code"
                onSubmit={async (e) => {
                  e.preventDefault();
                  setState("busy");
                  const k = await useCode(code);
                  setState(k ? "ok" : "bad");
                  if (!k) return;
                  setGave(codeAdded(t, k));
                  setCode("");
                  refresh();
                }}
              >
                <input ref={codeBox} value={code} onChange={(e) => setCode(e.target.value)} placeholder={t("freeCode")} aria-label={t("freeCode")} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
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
      </div>
    </div>
  );
}

/**
 * The plans page (paid plans on): "Have a code?", opening the same sheet as before with the code
 * box ready (and, on the owner's phone, the owner's tools).
 */
export function CodesButton({ a, refresh }: { a: Allowance; refresh: () => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  if (a.unlimited && !a.owner) return null;
  return (
    <>
      <button ref={btn} type="button" className="link-btn plans-code" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        {a.owner ? t("planRow") : t("freeHaveCode")}
      </button>
      {open &&
        createPortal(
          <FreeSheet
            a={a}
            withCode={!a.unlimited}
            refresh={refresh}
            onClose={() => {
              setOpen(false);
              btn.current?.focus();
            }}
          />,
          document.body,
        )}
    </>
  );
}

/**
 * The owner's phone only: make a code for someone and send it as a link (Max with no end date,
 * unlimited for the people the owner chooses, a month of Max, or 60 extra minutes; for one person
 * or a few). Whoever opens the link gets it.
 */
function GiveCodes() {
  const t = useT();
  const [kind, setKind] = useState<CodeKind>("max");
  const [uses, setUses] = useState(1);
  const [made, setMade] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [list, setList] = useState<MadeCode[]>([]);
  useEffect(() => {
    void listCodes().then(setList);
  }, [made]);
  const label = (k: CodeKind) => t(k === "max" ? "codeKindMax" : k === "unlimited" ? "codeKindUnlimited" : k === "month" ? "codeKindMonth" : "codeKindMinutes");
  return (
    <div className="give-codes">
      <p className="give-title">{t("giveTitle")}</p>
      <div className="give-row" role="radiogroup" aria-label={t("giveTitle")}>
        {(["max", "unlimited", "month", "minutes60"] as CodeKind[]).map((k) => (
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

/**
 * The owner's phone only: the key that lets the server send notifications to the iPhone app.
 * It is made once in the Apple Developer account (Keys, with Apple Push Notifications service
 * ticked): a .p8 file, downloadable once, and a Key ID shown beside it. Folded away; it says
 * whether a key is set, and takes a new one. The key goes to the server and is never shown again.
 */
function PushKey() {
  const t = useT();
  const [set, setSet] = useState<boolean | null>(null);
  const [keyId, setKeyId] = useState("");
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [state, setState] = useState<"idle" | "busy" | PushKeyResult>("idle");
  useEffect(() => {
    void pushKeySet().then(setSet);
  }, []);
  const ready = /^[A-Za-z0-9]{10}$/.test(keyId.trim()) && !!file;
  return (
    <details className="push-key">
      <summary>
        {t("pushKeyTitle")}
        <small>{set === null ? "" : t(set ? "pushKeySet" : "pushKeyNotSet")}</small>
      </summary>
      <form
        className="push-key-body"
        onSubmit={async (e) => {
          e.preventDefault();
          if (!ready || !file) return;
          setState("busy");
          const r = await setPushKey(keyId, file.text);
          setState(r);
          if (r === "ok" || r === "untried") {
            setSet(true);
            setKeyId("");
            setFile(null);
          }
        }}
      >
        <p className="muted small">{t("pushKeyHint")}</p>
        <input type="text" value={keyId} onChange={(e) => setKeyId(e.target.value)} placeholder={t("pushKeyId")} aria-label={t("pushKeyId")} maxLength={12} autoCapitalize="characters" autoCorrect="off" spellCheck={false} />
        <label className="btn small">
          {file ? file.name : t("pushKeyFile")}
          <input
            type="file"
            hidden
            onChange={async (e) => {
              const f = e.target.files?.[0];
              // A key file is a few hundred characters of text; anything big isn't one.
              setFile(f && f.size < 4000 ? { name: f.name, text: await f.text() } : null);
              setState(f && f.size >= 4000 ? "bad-key" : "idle");
            }}
          />
        </label>
        <button className="btn small primary" disabled={state === "busy" || !ready}>
          {t(set ? "pushKeyReplace" : "pushKeySave")}
        </button>
        {(state === "ok" || state === "untried") && <span className="push-key-ok">{t(state === "ok" ? "pushKeySaved" : "pushKeySavedUntried")}</span>}
        {(state === "bad-key" || state === "rejected" || state === "failed") && (
          <span className="free-bad">{t(state === "bad-key" ? "pushKeyBad" : state === "rejected" ? "pushKeyRejected" : "pushKeyFailed")}</span>
        )}
      </form>
    </details>
  );
}

/** A code link opened (…/?code=…): put it on this phone and say what it gave. */
export function CodeFromLink() {
  const t = useT();
  const [msg, setMsg] = useState<string | null>(null);
  /** On an iPhone or iPad browser without the app: the App Store page, offered before the code is used here. */
  const [getApp, setGetApp] = useState<{ url: string; code: string } | null>(null);
  const add = (code: string) => {
    const url = new URL(location.href);
    url.searchParams.delete("code");
    history.replaceState(null, "", url.pathname + url.search + url.hash);
    void useCode(code).then((k) => setMsg(codeAdded(t, k)));
  };
  useEffect(() => {
    const code = new URL(location.href).searchParams.get("code");
    if (!code) return;
    // The code stays unused (and in the address) until the browser is chosen, so it can go to the app.
    void offerOnCodeLink().then((url) => (url ? setGetApp({ url, code }) : add(code)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  if (getApp)
    return createPortal(
      <div className="getapp-cover">
        <GetAppLanding
          url={getApp.url}
          kind="code"
          onContinue={() => {
            setGetApp(null);
            add(getApp.code);
          }}
        />
      </div>,
      document.body,
    );
  return msg ? (
    <p className={`code-added ${msg === t("codeNotValid") ? "bad" : ""}`} role="status">
      {msg}
    </p>
  ) : null;
}
