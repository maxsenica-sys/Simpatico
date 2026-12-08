"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { isNativeApp } from "@/lib/env";
import { codeLink, getAllowance, listCodes, makeCode, pushKeySet, resetDay, setPushKey, useCode, type Allowance, type CodeKind, type MadeCode, type PushKeyResult } from "@/lib/usage";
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
      {a.owner && <PushKey />}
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
