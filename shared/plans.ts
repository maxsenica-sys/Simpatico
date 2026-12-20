/**
 * Paid plans (iPhone app, In-App Purchase): what each product gives. Shared by the server
 * (server/plans.ts checks what Apple signed) and the app (components/me/PlansPage.tsx shows it).
 * The products themselves are made in App Store Connect by scripts/appstore-products.mjs.
 *
 * Per person, like the free minutes: whoever starts a conversation uses their own hours.
 *  - Plus: 10 hours a month, monthly or yearly, a 7-day free trial for new subscribers.
 *  - Max: 30 hours a month, monthly or yearly.
 *  - Both keep conversations on the phone ("Keep my conversations on this phone").
 *  - 5 extra hours: bought once, used after the month's hours, kept until used.
 * Plans are off until PAID_PLANS=on (server/usage.ts).
 */
export const BUNDLE_ID = "app.simpatico";

export type Plan = "free" | "plus" | "max";
export type PaidPlan = Exclude<Plan, "free">;

/** Minutes of conversation a month on each paid plan (the free amount is FREE_MINUTES). */
export const PLAN_MINUTES: Record<PaidPlan, number> = { plus: 600, max: 1800 };

export const SUBSCRIPTIONS = {
  "app.simpatico.plus.monthly": { plan: "plus", period: "month" },
  "app.simpatico.plus.yearly": { plan: "plus", period: "year" },
  "app.simpatico.max.monthly": { plan: "max", period: "month" },
  "app.simpatico.max.yearly": { plan: "max", period: "year" },
} as const satisfies Record<string, { plan: PaidPlan; period: "month" | "year" }>;
export type SubscriptionId = keyof typeof SUBSCRIPTIONS;

/** 5 extra hours (a consumable: it can be bought again). */
export const TOP_UP = "app.simpatico.topup.5h";
export const TOP_UP_MINUTES = 300;

export const PRODUCT_IDS = [...(Object.keys(SUBSCRIPTIONS) as SubscriptionId[]), TOP_UP] as const;

export function isSubscription(id: unknown): id is SubscriptionId {
  return typeof id === "string" && Object.prototype.hasOwnProperty.call(SUBSCRIPTIONS, id);
}
