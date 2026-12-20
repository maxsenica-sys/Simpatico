"use client";
import { PRODUCT_IDS } from "@/shared/plans";
import { isNativeApp } from "./env";
import { deviceId, getAllowance, noteAllowance, type Allowance } from "./usage";

/**
 * Paid plans in the iPhone app (shared/plans.ts): the bridge to StoreKit
 * (mobile/ios/App/App/Plans.swift) and the server (server/plans.ts). Off unless the server says
 * plans are on (the allowance's `plans`). Purchases are only ever offered in the iPhone app.
 *
 * Every transaction StoreKit hands over (a purchase, a restore, one waiting from before, a
 * renewal) goes to the server as Apple signed it; only once the server has accepted it is it
 * finished. Nothing about the person or their conversations is sent: the phone's made-up id, the
 * install's purchase token (a random UUID) and Apple's signed records of what was bought.
 */

type StoreTransaction = { jws: string; id: string; originalId: string; productId: string };
type Period = { unit: "day" | "week" | "month" | "year"; value: number };
export type StoreProduct = {
  id: string;
  title: string;
  description: string;
  /** The App Store's price, in the person's currency ("US$6.99"). */
  price: string;
  currency: string;
  period?: Period;
  intro?: { period: Period; count: number; free: boolean; price: string };
  /** This Apple account may still have the free trial. */
  introEligible?: boolean;
};
type NativeStore = {
  products(o: { ids: string[] }): Promise<{ products: StoreProduct[] }>;
  purchase(o: { id: string; token: string }): Promise<{ status: "purchased" | "pending" | "cancelled"; transaction?: StoreTransaction }>;
  restore(): Promise<{ status: "restored" | "cancelled"; transactions: StoreTransaction[] }>;
  entitlements(): Promise<{ transactions: StoreTransaction[] }>;
  pending(): Promise<{ transactions: StoreTransaction[] }>;
  finish(o: { id: string }): Promise<{ finished: boolean }>;
  manage(): Promise<{ shown: boolean }>;
  addListener(event: "transaction", cb: (t: StoreTransaction) => void): unknown;
};

/** The iPhone app's StoreKit bridge; null anywhere else (browsers, Android, an older app). */
export function storeBridge(): NativeStore | null {
  if (typeof window === "undefined" || !isNativeApp()) return null;
  const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean; Plugins?: { SimpaticoStore?: NativeStore } } }).Capacitor;
  return cap?.isNativePlatform?.() ? (cap.Plugins?.SimpaticoStore ?? null) : null;
}

/**
 * This install's purchase token: a random UUID, made once and kept with the phone's id. Apple hands
 * it back with every purchase made here, which is how the server knows which phone a renewal or a
 * refund is for. Gone with "Clear everything" like the phone's id (Restore purchases brings plans back).
 */
const TOKEN = "talk.store.token";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function storeToken(): string {
  try {
    const had = localStorage.getItem(TOKEN);
    if (had && UUID.test(had)) return had;
  } catch {}
  let id = crypto.randomUUID?.();
  if (!id) {
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
    id = `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
  try {
    localStorage.setItem(TOKEN, id);
  } catch {}
  return id;
}

type Reason = "purchase" | "restore" | "update" | "sync";

/** Hands transactions to the server; finishes those it accepted. The server's answer, or null. */
async function send(list: StoreTransaction[], reason: Reason): Promise<{ done: string[]; allowance: Allowance } | null> {
  const store = storeBridge();
  const device = deviceId();
  if (!store || !device || !list.length) return null;
  try {
    const r = await fetch("/api/store/transactions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device, token: storeToken(), reason, transactions: list.map((t) => t.jws) }),
    });
    if (!r.ok) return null;
    const b = (await r.json()) as { done: string[]; allowance: Allowance };
    noteAllowance(b.allowance);
    for (const id of b.done) await store.finish({ id }).catch(() => {});
    return b;
  } catch {
    return null;
  }
}

let started = false;
/**
 * Once per start of the app (components/LangRoot.tsx): the allowance is fetched (it says whether
 * keeping is part of a plan now), and in the iPhone app anything StoreKit holds that the server
 * hasn't accepted yet goes to it, with new ones as they arrive. With plans on, the Apple account's
 * subscriptions are also checked, so a renewal or a purchase on another device shows.
 */
export function startPlans() {
  if (started || typeof window === "undefined") return;
  started = true;
  void getAllowance().then((a) => {
    const store = storeBridge();
    if (!store) return;
    try {
      void store.addListener("transaction", (t) => void send([t], "update"));
    } catch {}
    void store
      .pending()
      .then((r) => send(r.transactions, "update"))
      .catch(() => {});
    if (a?.plans)
      void store
        .entitlements()
        .then((r) => send(r.transactions, "sync"))
        .catch(() => {});
  });
}

let products: Promise<Record<string, StoreProduct> | null> | null = null;
/** The products as the App Store has them (names, prices in the person's currency, the trial). Null if they can't be had. */
export function loadProducts(): Promise<Record<string, StoreProduct> | null> {
  const store = storeBridge();
  if (!store) return Promise.resolve(null);
  products ??= store
    .products({ ids: [...PRODUCT_IDS] })
    .then((r) => (r.products.length ? Object.fromEntries(r.products.map((p) => [p.id, p])) : null))
    .catch(() => null);
  const mine = products;
  // Not kept when it failed, so opening the page again tries again.
  void mine.then((r) => {
    if (!r && products === mine) products = null;
  });
  return mine;
}

export type BuyResult = "done" | "pending" | "cancelled" | "unconfirmed" | "failed";
/**
 * Buys a product: Apple's own sheet, then the server. "unconfirmed": Apple took the payment but the
 * server couldn't be told yet; StoreKit keeps it unfinished and it is handed over at the next start.
 */
export async function buy(id: string): Promise<{ result: BuyResult; allowance?: Allowance }> {
  const store = storeBridge();
  if (!store) return { result: "failed" };
  let r: Awaited<ReturnType<NativeStore["purchase"]>>;
  try {
    r = await store.purchase({ id, token: storeToken() });
  } catch {
    return { result: "failed" };
  }
  if (r.status !== "purchased" || !r.transaction) return { result: r.status === "pending" ? "pending" : "cancelled" };
  const sent = await send([r.transaction], "purchase");
  if (sent?.done.includes(r.transaction.id)) {
    // A trial used up, a price now paid: the App Store's details change after a purchase.
    products = null;
    return { result: "done", allowance: sent.allowance };
  }
  return { result: "unconfirmed" };
}

export type RestoreResult = "done" | "none" | "cancelled" | "failed";
/** "Restore purchases": the Apple account's subscriptions (after signing in, if asked) put on this phone. */
export async function restore(): Promise<{ result: RestoreResult; allowance?: Allowance }> {
  const store = storeBridge();
  if (!store) return { result: "failed" };
  try {
    const r = await store.restore();
    if (r.status === "cancelled") return { result: "cancelled" };
    if (!r.transactions.length) return { result: "none" };
    const sent = await send(r.transactions, "restore");
    if (!sent) return { result: "failed" };
    return { result: sent.done.length ? "done" : "none", allowance: sent.allowance };
  } catch {
    return { result: "failed" };
  }
}

/** Apple's own page to change or cancel a subscription (or the App Store's, if it can't be shown in the app). */
export async function manageSubscription() {
  const store = storeBridge();
  const r = await store?.manage().catch(() => ({ shown: false }));
  if (!r?.shown) window.open("https://apps.apple.com/account/subscriptions", "_blank");
}
