"use client";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { getAllowance, noteAllowance, resetDay, type Allowance } from "@/lib/usage";
import { buy, loadProducts, manageSubscription, restore, storeBridge, type StoreProduct } from "@/lib/plans";
import { PLAN_MINUTES, TOP_UP, TOP_UP_MINUTES, type PaidPlan } from "@/shared/plans";
import { CodesButton, allowanceLine, codeLine, durationText, planName } from "../FreeMinutes";
import "../plans.css";

type T = ReturnType<typeof useT>;
type Period = "month" | "year";
const productId = (plan: PaidPlan, period: Period) => `app.simpatico.${plan}.${period === "month" ? "monthly" : "yearly"}`;

/** "7 days", "1 month": a trial's length in the app's language (weeks said in days). */
function periodText(t: T, p: NonNullable<StoreProduct["intro"]>): string {
  const week = p.period.unit === "week";
  const n = p.period.value * p.count * (week ? 7 : 1);
  try {
    return new Intl.NumberFormat(`${document.documentElement.lang || "en"}-u-nu-latn`, { style: "unit", unit: week ? "day" : p.period.unit, unitDisplay: "long" }).format(n);
  } catch {
    return t("freeChipDays", { n: String(n) });
  }
}

/** "US$2.99 a month", "US$26.99 a year". */
const priceText = (t: T, p: StoreProduct) => t(p.period?.unit === "year" ? "planPriceYear" : "planPriceMonth", { price: p.price });

/**
 * Me > Plans (paid plans on; PAID_PLANS, server/usage.ts): where this phone stands, the plans with
 * the App Store's own prices, 5 extra hours, Restore purchases, and what a subscription means
 * (Apple's rule 3.1.2). Purchases only in the iPhone app: on the web the plans are described and
 * the page says where they can be had. Nothing is ever chosen for the person: no plan is
 * preselected and nothing counts down.
 */
export function PlansPage() {
  const t = useT();
  const [a, setA] = useState<Allowance | null>(null);
  /** undefined while loading; null when the App Store can't be reached (or on the web). */
  const [products, setProducts] = useState<Record<string, StoreProduct> | null | undefined>(undefined);
  const [period, setPeriod] = useState<Period>("month");
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ text: string; bad?: boolean } | null>(null);
  const [native, setNative] = useState(false);

  const refresh = () => void getAllowance().then((x) => x && setA(x));
  useEffect(() => {
    const app = !!storeBridge();
    setNative(app);
    // The App Store is asked only once the server says plans are on for this phone.
    void getAllowance().then((x) => {
      if (x) setA(x);
      if (app && (x?.plans || x?.store)) void loadProducts().then(setProducts);
      else setProducts(null);
    });
    // Back from Apple's subscription settings: the plan may have changed meanwhile.
    const onShow = () => document.visibilityState === "visible" && refresh();
    document.addEventListener("visibilitychange", onShow);
    return () => document.removeEventListener("visibilitychange", onShow);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!a) return <div className="plans-wait" aria-busy="true" />;
  // Plans off (only reached by its address): where the free minutes stand, as before.
  if (!a.plans && !a.store)
    return (
      <div className="plans">
        <p className="plan-now-line">{allowanceLine(t, a)}</p>
        {codeLine(t, a) && <p className="plan-now-sub">{codeLine(t, a)}</p>}
        <CodesButton a={a} refresh={refresh} />
      </div>
    );

  const settled = (next?: Allowance) => {
    if (next) {
      noteAllowance(next);
      setA(next);
    }
    setBusy(null);
  };
  const onBuy = async (id: string) => {
    setBusy(id);
    setMsg(null);
    const r = await buy(id);
    settled(r.allowance);
    if (r.result === "done")
      setMsg({ text: id === TOP_UP ? t("planTopUpThanks") : t("planThanks", { plan: planName(t, r.allowance?.store?.plan ?? r.allowance?.plan ?? "free") }) });
    else if (r.result === "pending") setMsg({ text: t("planPending") });
    else if (r.result === "unconfirmed") setMsg({ text: t("planUnconfirmed"), bad: true });
    else if (r.result === "failed") setMsg({ text: t("planFailed"), bad: true });
    if (r.result === "done") void loadProducts().then(setProducts);
  };
  const onRestore = async () => {
    setBusy("restore");
    setMsg(null);
    const r = await restore();
    settled(r.allowance);
    if (r.result === "done") setMsg({ text: t("planRestored") });
    else if (r.result === "none") setMsg({ text: t("planNothingToRestore") });
    else if (r.result === "failed") setMsg({ text: t("planFailed"), bad: true });
  };

  const store = a.store ?? null;
  const shop = native && !!products;
  const extra = a.extraMinutes ?? 0;

  const card = (plan: "free" | PaidPlan) => {
    const id = plan === "free" ? "" : productId(plan, period);
    const p = plan === "free" ? null : products?.[id];
    // Max from a code with no end date counts as this phone's Max (a month's code can still subscribe).
    const current = plan === "free" ? a.plan === "free" && !store : store ? store.product === id : plan === "max" && !!a.planFromCode && !a.unlimited && !a.until;
    const minutes = plan === "free" ? a.freeMinutes : PLAN_MINUTES[plan];
    const trial = p?.intro?.free && p.introEligible && !store ? p.intro : null;
    return (
      <li key={plan} className={`plan-card ${current ? "current" : ""}`} data-plan={plan}>
        <div className="plan-head">
          <h3>{planName(t, plan)}</h3>
          {current && <span className="plan-badge">{t("planCurrent")}</span>}
        </div>
        <ul className="plan-gives">
          <li>{t("planPerMonth", { amount: durationText(t, minutes, true) })}</li>
          {/* Keeping is part of a plan only in the iPhone app (lib/usage.ts keepLocked). */}
          {plan !== "free" && native && <li>{t("planKeep")}</li>}
        </ul>
        {p && <p className="plan-price">{priceText(t, p)}</p>}
        {/* What happens after the trial, and that it renews (Apple's rule 3.1.2), beside the button. */}
        {trial && p && <p className="plan-trial">{t("planTrialLine", { period: periodText(t, trial), price: priceText(t, p) })}</p>}
        {p && !current && <p className="plan-renew">{t(trial ? "planTrialRenews" : "planAutoRenew")}</p>}
        {p && !current && (
          <button className="btn primary plan-buy" disabled={!!busy} aria-busy={busy === id} onClick={() => void onBuy(id)}>
            {busy === id ? t("planWorking") : trial ? t("planStartTrial") : store ? t("planSwitch") : t("planSubscribe")}
          </button>
        )}
      </li>
    );
  };

  const top = products?.[TOP_UP];
  return (
    <div className="plans">
      <section className="pcard plan-now" aria-labelledby="plan-now-title">
        <p className="plan-now-label">{t("planYours")}</p>
        <h2 id="plan-now-title">{planName(t, a.plan)}</h2>
        <p className="plan-now-line">{allowanceLine(t, a)}</p>
        {store && !a.unlimited && extra > 0 && <p className="plan-now-sub">{t("planExtraLeft", { amount: durationText(t, extra) })}</p>}
        {store ? (
          <p className="plan-now-sub">{t(store.renews ? "planRenews" : "planEnds", { date: resetDay(store.until) })}</p>
        ) : (
          !a.unlimited && <p className="plan-now-sub">{t("planResets", { date: resetDay(a.resetAt) })}</p>
        )}
        {codeLine(t, a) && <p className="plan-now-sub">{codeLine(t, a)}</p>}
        {a.planFromCode && store && <p className="plan-now-sub">{t("planAlsoBought", { plan: planName(t, store.plan) })}</p>}
        {store && native && (
          <button className="btn small" onClick={() => void manageSubscription()}>
            {t("planManage")}
          </button>
        )}
      </section>

      {msg && (
        <p className={`plan-msg ${msg.bad ? "bad" : ""}`} role="status">
          {msg.text}
        </p>
      )}

      {shop && (
        <div className="me-seg plan-periods" role="radiogroup" aria-label={t("planBilling")}>
          {(["month", "year"] as Period[]).map((x) => (
            <button key={x} type="button" role="radio" aria-checked={period === x} className={period === x ? "on" : ""} onClick={() => setPeriod(x)}>
              {t(x === "month" ? "planMonthly" : "planYearly")}
            </button>
          ))}
        </div>
      )}

      <ul className="plan-list">{(["free", "plus", "max"] as const).map(card)}</ul>

      <section className="pcard plan-extra" aria-labelledby="plan-extra-title">
        <div className="plan-head">
          <h3 id="plan-extra-title">{t("planTopUpTitle", { amount: durationText(t, TOP_UP_MINUTES, true) })}</h3>
          {shop && top && <span className="plan-price">{top.price}</span>}
        </div>
        <p className="plan-note">{t("planTopUpNote")}</p>
        {shop && top && (
          <button className="btn plan-buy" disabled={!!busy} aria-busy={busy === TOP_UP} onClick={() => void onBuy(TOP_UP)}>
            {busy === TOP_UP ? t("planWorking") : t("planBuy")}
          </button>
        )}
      </section>

      {native && products === null && <p className="plan-msg bad">{t("planLoadFailed")}</p>}
      {!native && <p className="plan-msg">{t("planAppOnly")}</p>}

      {native && (
        <>
          <button className="link-btn plan-restore" disabled={!!busy} onClick={() => void onRestore()}>
            {busy === "restore" ? t("planWorking") : t("planRestore")}
          </button>
          <p className="plan-legal">{t("planLegal")}</p>
        </>
      )}
      <nav className="plan-links">
        <Link href="/terms">{t("terms")}</Link>
        <span aria-hidden="true">·</span>
        <Link href="/privacy">{t("privacy")}</Link>
      </nav>
      <CodesButton a={a} refresh={refresh} />
    </div>
  );
}
