import type { IncomingMessage, ServerResponse } from "node:http";
import type { X509Certificate } from "node:crypto";
import { log } from "./log";
import { verifyAppleJws, type StoreNotification, type StoreRenewal, type StoreTransaction } from "./storekit";
import { BUNDLE_ID, SUBSCRIPTIONS, TOP_UP, TOP_UP_MINUTES, isSubscription } from "../shared/plans";
import {
  addTopUp,
  allowance,
  deviceWithSubscription,
  deviceWithToken,
  dropSubscription,
  noteStoreToken,
  putSubscription,
  subscriptionOf,
  takeBackTopUp,
  validDevice,
  validStoreToken,
} from "./usage";

/**
 * Paid plans bought in the iPhone app (In-App Purchase). The app hands over what Apple signed for
 * each purchase (StoreKit 2 transactions); Apple also tells the server of renewals, expiries,
 * refunds and revocations (App Store Server Notifications v2, at /api/store/notifications). Both
 * are checked here (server/storekit.ts: Apple's signature, up to Apple's root certificate; then
 * this app's bundle ID and one of its products), and the plan goes on the phone's record in
 * server/usage.ts: which plan, until when, Apple's id for the subscription. Nothing about the
 * person: Apple's records name no one, and the purchase token is a random id the app made.
 *
 * Whose phone a subscription is on:
 *  - a purchase or "Restore purchases" puts it on the phone that made it (off any other: one
 *    phone at a time, like the minutes);
 *  - a renewal, or a phone that finds it among the Apple account's purchases at start, updates
 *    the phone that has it; one nobody has yet goes to the phone whose purchase token Apple gave
 *    back with it.
 *
 * The app finishes a transaction (tells Apple it was delivered) only once this server has said it
 * was done; until then StoreKit gives it again at the next start.
 */

/** Sandbox: TestFlight, and App Review (which tries purchases against the live server). */
const ENVIRONMENTS = new Set(["Production", "Sandbox"]);

export type Reason = "purchase" | "restore" | "update" | "sync" | "notification";
type Root = X509Certificate | undefined;

type Checked = { ok: true; t: StoreTransaction } | { ok: false; why: string };

/** A transaction Apple signed, for this app, for one of its products. */
export function checkTransaction(jws: unknown, root?: Root): Checked {
  const v = verifyAppleJws<StoreTransaction>(jws, root);
  if (!v.ok) return v;
  const t = v.payload;
  if (t.bundleId !== BUNDLE_ID) return { ok: false, why: "bundle" };
  if (t.environment && !ENVIRONMENTS.has(t.environment)) return { ok: false, why: "environment" };
  if (typeof t.transactionId !== "string" || typeof t.originalTransactionId !== "string" || typeof t.purchaseDate !== "number") return { ok: false, why: "fields" };
  if (t.productId !== TOP_UP && !isSubscription(t.productId)) return { ok: false, why: "product" };
  if (isSubscription(t.productId) && typeof t.expiresDate !== "number") return { ok: false, why: "fields" };
  return { ok: true, t };
}

/**
 * What a transaction changes. `device` is the phone that sent it (none for Apple's notifications).
 * Returns false only when there is nothing to do it to (a notification for a purchase no phone
 * has told the server about yet: the phone sends it itself at its next start).
 */
export function applyTransaction(device: string | null, t: StoreTransaction, reason: Reason, now = Date.now()): boolean {
  if (t.productId === TOP_UP) {
    if (t.revocationDate) {
      takeBackTopUp(t.transactionId, TOP_UP_MINUTES);
      log("plan_topup_refunded", {});
      return true;
    }
    if (!device) return false;
    if (addTopUp(device, t.transactionId, TOP_UP_MINUTES, now)) log("plan_topup", { env: t.environment });
    return true;
  }
  if (!isSubscription(t.productId)) return false;
  // Replaced by a better plan in the same group: the newer transaction says what holds.
  if (t.isUpgraded) return true;
  const otid = t.originalTransactionId;
  if (t.revocationDate) {
    dropSubscription(otid);
    log("plan_revoked", {});
    return true;
  }
  const holder = deviceWithSubscription(otid);
  let to: string | null;
  if (reason === "purchase" || reason === "restore") to = device;
  else to = holder ?? (t.appAccountToken && validStoreToken(t.appAccountToken) ? deviceWithToken(t.appAccountToken) : null) ?? device;
  if (!to) return false;
  const had = subscriptionOf(to, now);
  const same = had?.otid === otid ? had : null;
  // An older period than the one already known (Apple's messages can come out of order).
  if (same && same.bought > t.purchaseDate) return true;
  putSubscription(
    to,
    { plan: SUBSCRIPTIONS[t.productId].plan, product: t.productId, until: t.expiresDate!, otid, bought: t.purchaseDate, renews: same?.renews, env: t.environment },
    now,
  );
  if (!same) log("plan_started", { plan: SUBSCRIPTIONS[t.productId].plan, reason, env: t.environment });
  return true;
}

/** Apple's renewal information: whether it renews, and a billing grace period (the plan carries on meanwhile). */
export function applyRenewal(r: StoreRenewal, now = Date.now()) {
  const holder = deviceWithSubscription(r.originalTransactionId);
  const s = holder ? subscriptionOf(holder, now) : null;
  if (!holder || !s) return;
  const grace = typeof r.gracePeriodExpiresDate === "number" ? r.gracePeriodExpiresDate : 0;
  putSubscription(holder, { ...s, renews: r.autoRenewStatus !== 0, until: Math.max(s.until, grace) }, now);
}

/**
 * The app's transactions (a purchase, "Restore purchases", one StoreKit gave at start). Returns the
 * ids done (to be finished by the app) and the phone's allowance afterwards.
 */
export function acceptTransactions(device: string, token: string | null, list: unknown[], reason: Reason, now = Date.now(), root?: Root): { done: string[]; refused: number } {
  if (token) noteStoreToken(device, token, now);
  const done: string[] = [];
  let refused = 0;
  for (const jws of list.slice(0, 40)) {
    const c = checkTransaction(jws, root);
    if (!c.ok) {
      refused++;
      log("plan_transaction_refused", { why: c.why });
      continue;
    }
    // A purchase is always for this phone; one from the Apple account at start is applied as Apple says.
    applyTransaction(device, c.t, reason, now);
    done.push(c.t.transactionId);
  }
  return { done, refused };
}

/** An App Store Server Notification v2 (its signedPayload): what Apple says changed. */
export function acceptNotification(signedPayload: unknown, now = Date.now(), root?: Root): { ok: boolean; why?: string } {
  const v = verifyAppleJws<StoreNotification>(signedPayload, root);
  if (!v.ok) return { ok: false, why: v.why };
  const n = v.payload;
  if (n.data?.bundleId !== BUNDLE_ID) return { ok: false, why: "bundle" };
  if (n.data.environment && !ENVIRONMENTS.has(n.data.environment)) return { ok: false, why: "environment" };
  log("plan_notification", { type: n.notificationType, subtype: n.subtype, env: n.data.environment });
  if (n.data.signedTransactionInfo) {
    const c = checkTransaction(n.data.signedTransactionInfo, root);
    if (c.ok) applyTransaction(null, c.t, "notification", now);
  }
  if (n.data.signedRenewalInfo) {
    const r = verifyAppleJws<StoreRenewal>(n.data.signedRenewalInfo, root);
    if (r.ok && typeof r.payload.originalTransactionId === "string") applyRenewal(r.payload, now);
  }
  return { ok: true };
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

function body(req: IncomingMessage, limit: number): Promise<unknown> {
  return new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        resolve(null);
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolve(null);
      }
    });
    req.on("error", () => resolve(null));
  });
}

const REASONS = new Set<Reason>(["purchase", "restore", "update", "sync"]);

/** POST /api/store/transactions and POST /api/store/notifications. */
export async function storeRoute(req: IncomingMessage, res: ServerResponse, path: string) {
  if (req.method !== "POST") {
    req.resume();
    return json(res, 405, { error: "method" });
  }
  if (path === "/api/store/transactions") {
    const b = (await body(req, 400_000)) as { device?: unknown; token?: unknown; reason?: unknown; transactions?: unknown } | null;
    if (!b || !validDevice(b.device) || !Array.isArray(b.transactions) || !REASONS.has(b.reason as Reason)) return json(res, 400, { error: "bad-request" });
    const r = acceptTransactions(b.device, validStoreToken(b.token) ? b.token : null, b.transactions, b.reason as Reason);
    return json(res, 200, { ...r, allowance: allowance(b.device) });
  }
  if (path === "/api/store/notifications") {
    const b = (await body(req, 200_000)) as { signedPayload?: unknown } | null;
    const r = acceptNotification(b?.signedPayload);
    if (!r.ok) log("plan_notification_refused", { why: r.why });
    // Apple sends it again later unless it gets a 200.
    return json(res, r.ok ? 200 : 400, r.ok ? { ok: true } : { error: r.why });
  }
  req.resume();
  return json(res, 404, { error: "not-found" });
}
