export {};
// Paid plans: Apple's signed records checked on the server (server/storekit.ts) and what they do
// to a phone's plan and minutes (server/plans.ts, server/usage.ts). Test certificates stand in for
// Apple's (test/fixtures/storekit); they are passed in where a test says so and trusted nowhere else.
import { X509Certificate, createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
process.env.DATA_DIR = process.env.DATA_DIR ?? "/tmp/simpatico-storekit-test";
process.env.UNLOCK_CODE = "owner-code-123";
process.env.TRIAL_DAYS = "0";
process.env.FREE_MINUTES = "20";
const { verifyAppleJws } = await import("../server/storekit");
const { acceptNotification, acceptTransactions, checkTransaction } = await import("../server/plans");
const { allowance, makeCode, mayStart, resetUsageForTests, unlock, useSeconds } = await import("../server/usage");

const ok = (c: unknown, m: string) => {
  if (!c) {
    console.error("✗ " + m);
    process.exit(1);
  }
  console.log("✓ " + m);
};

const dir = join(import.meta.dirname, "fixtures/storekit");
const file = (n: string) => readFileSync(join(dir, n), "utf8");
const der = (pem: string) => new X509Certificate(pem).raw.toString("base64");
const root = new X509Certificate(file("root.pem"));
const chain = [der(file("leaf.pem")), der(file("mid.pem")), der(file("root.pem"))];
const leafKey = createPrivateKey(file("leaf.key"));
const b64 = (x: unknown) => Buffer.from(JSON.stringify(x)).toString("base64url");

/** A JWS signed like Apple's, with the test certificates (or others, to see them refused). */
function jws(payload: object, o: { x5c?: string[]; key?: ReturnType<typeof createPrivateKey>; alg?: string } = {}) {
  const head = `${b64({ alg: o.alg ?? "ES256", x5c: o.x5c ?? chain })}.${b64(payload)}`;
  return `${head}.${sign("sha256", Buffer.from(head), { key: o.key ?? leafKey, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

// ---- The signature and the certificate chain ----

const real = file("apple-sandbox-transaction.jws").trim();
const r1 = verifyAppleJws<{ bundleId: string }>(real);
ok(r1.ok && r1.payload.bundleId === "Com.VoiceRecording.Telephone", "a real record signed by Apple checks out against the Apple root kept on the server");
const c1 = checkTransaction(real);
ok(!c1.ok && c1.why === "bundle", "but it is another app's: refused");
const [h, p, s] = real.split(".");
const forged = JSON.parse(Buffer.from(p, "base64url").toString());
forged.expiresDate = Date.now() + 365 * 86_400_000;
const r2 = verifyAppleJws(`${h}.${b64(forged)}.${s}`);
ok(!r2.ok && r2.why === "signature", "a real record with a changed expiry is refused (signature)");

const now = Date.now();
const DAY = 86_400_000;
const base = { bundleId: "app.simpatico", environment: "Sandbox", signedDate: now, type: "Auto-Renewable Subscription" };
const plusTxn = (o: Record<string, unknown> = {}) => ({ ...base, transactionId: "1001", originalTransactionId: "1001", productId: "app.simpatico.plus.monthly", purchaseDate: now, expiresDate: now + 30 * DAY, appAccountToken: TOKEN_A, ...o });
const TOKEN_A = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";
const TOKEN_B = "6fa459ea-ee8a-3ca4-894e-db77e160355e";

ok(verifyAppleJws(jws(plusTxn()), root).ok, "a record signed with the test chain checks out against the test root");
const r3 = verifyAppleJws(jws(plusTxn()));
ok(!r3.ok && r3.why === "root", "the same record is refused by the server's own check (only Apple's root is trusted)");
const r3b = checkTransaction(jws(plusTxn()));
ok(!r3b.ok, "and by the transaction check the routes use");
const appleRootDer = new X509Certificate((await import("../server/storekit")).APPLE_ROOT_CA_G3).raw.toString("base64");
const r4 = verifyAppleJws(jws(plusTxn(), { x5c: [chain[0], chain[1], appleRootDer] }));
ok(!r4.ok && r4.why === "intermediate", "Apple's root put on top of a chain it didn't sign is refused");
const r5 = verifyAppleJws(jws(plusTxn(), { x5c: [chain[0], chain[1], der(file("other-root.pem"))] }), root);
ok(!r5.ok && r5.why === "root", "a chain to another root is refused");
const r6 = verifyAppleJws(jws(plusTxn(), { x5c: [der(file("plain-leaf.pem")), chain[1], chain[2]], key: createPrivateKey(file("plain-leaf.key")) }), root);
ok(!r6.ok && r6.why === "not-apple-store", "a signing certificate without the App Store mark is refused");
const r7 = verifyAppleJws(jws(plusTxn(), { x5c: [chain[1], chain[1], chain[2]] }), root);
ok(!r7.ok && (r7.why === "leaf" || r7.why === "not-apple-store"), "a CA certificate as the signer is refused");
const r8 = verifyAppleJws(jws(plusTxn(), { key: createPrivateKey(file("mid.key")) }), root);
ok(!r8.ok && r8.why === "signature", "signed with a key that isn't the certificate's: refused");
const r9 = verifyAppleJws(jws(plusTxn(), { alg: "HS256" }), root);
ok(!r9.ok && r9.why === "algorithm", "another algorithm is refused");
const r10 = verifyAppleJws(jws(plusTxn(), { x5c: [chain[0], chain[2]] }), root);
ok(!r10.ok && r10.why === "chain", "a short chain is refused");
const r11 = verifyAppleJws(jws(plusTxn({ signedDate: Date.parse("2080-01-01") })), root);
ok(!r11.ok && r11.why === "expired-certificate", "signed when the certificate wasn't valid: refused");
ok(!verifyAppleJws("nonsense", root).ok && !verifyAppleJws(undefined, root).ok && !verifyAppleJws("a.b.c", root).ok, "anything else is refused");

// ---- What the app's products may be ----

const bad1 = checkTransaction(jws(plusTxn({ bundleId: "com.other.app" })), root);
ok(!bad1.ok && bad1.why === "bundle", "another bundle ID is refused");
const bad2 = checkTransaction(jws(plusTxn({ productId: "app.simpatico.gold" })), root);
ok(!bad2.ok && bad2.why === "product", "a product the app doesn't sell is refused");
const bad3 = checkTransaction(jws(plusTxn({ environment: "Xcode" })), root);
ok(!bad3.ok && bad3.why === "environment", "Xcode's local test purchases are refused");
ok(checkTransaction(jws(plusTxn({ environment: "Production" })), root).ok, "live purchases are taken");

// ---- Plans on a phone ----

resetUsageForTests();
const A = "test-device-plans-00001";
const B = "test-device-plans-00002";
const C = "test-device-plans-00003";
delete process.env.PAID_PLANS;
let a = allowance(A, now);
ok(!a.plans && a.plan === "free" && a.keep && a.monthMinutes === 20, "plans off: free, and conversations may be kept as before");
process.env.PAID_PLANS = "on";
a = allowance(A, now);
ok(a.plans && a.plan === "free" && !a.keep, "plans on: a free phone may not keep new conversations");
useSeconds(A, 15 * 60, { at: null }, now);
ok(allowance(A, now).minutesLeft === 5, "15 of 20 free minutes used");

const buy = acceptTransactions(A, TOKEN_A, [jws(plusTxn())], "purchase", now, root);
a = allowance(A, now);
ok(buy.done.join() === "1001" && buy.refused === 0, "a purchase is done (the app may finish it)");
ok(a.plan === "plus" && a.keep && a.monthMinutes === 600 && a.minutesLeft === 600 && a.store?.product === "app.simpatico.plus.monthly", "Plus: 10 hours a month, all of them (this month's free use set back), keeping on");
useSeconds(A, 60 * 60, { at: null }, now);
ok(allowance(A, now).minutesLeft === 540, "Plus hours are counted");
const refused = acceptTransactions(A, TOKEN_A, ["nonsense", jws(plusTxn())], "purchase", now);
ok(refused.done.length === 0 && refused.refused === 2, "without Apple's signature nothing is done (and nothing is finished)");

// The same subscription seen by another phone.
acceptTransactions(B, TOKEN_B, [jws(plusTxn())], "sync", now, root);
ok(allowance(B, now).plan === "free" && allowance(A, now).plan === "plus", "another phone finding it at start doesn't take it");
acceptTransactions(B, TOKEN_B, [jws(plusTxn())], "restore", now, root);
ok(allowance(B, now).plan === "plus" && allowance(A, now).plan === "free", "Restore purchases moves it to that phone (one phone at a time)");
acceptTransactions(A, TOKEN_A, [jws(plusTxn())], "restore", now, root);
ok(allowance(A, now).plan === "plus" && allowance(B, now).plan === "free", "and back");
ok(allowance(A, now).minutesLeft === 540, "moving back doesn't hand out the month's hours again");

// Renewals, upgrades, expiry, refunds (Apple's notifications).
const note = (type: string, txn: object | null, extra: Record<string, unknown> = {}, renewal?: object) =>
  jws({ notificationType: type, notificationUUID: "n-" + Math.random(), signedDate: now, data: { bundleId: "app.simpatico", environment: "Sandbox", signedTransactionInfo: txn ? jws(txn) : undefined, signedRenewalInfo: renewal ? jws(renewal) : undefined }, ...extra });
const renewed = plusTxn({ transactionId: "1002", purchaseDate: now + 30 * DAY, expiresDate: now + 60 * DAY });
ok(acceptNotification(note("DID_RENEW", renewed), now, root).ok && allowance(A, now).store?.until === now + 60 * DAY, "a renewal moves the end date on");
ok(!acceptNotification(note("DID_RENEW", renewed)).ok, "a notification not signed by Apple is refused");
const wrongApp = jws({ notificationType: "DID_RENEW", signedDate: now, data: { bundleId: "com.other.app", signedTransactionInfo: jws(renewed) } });
ok(!acceptNotification(wrongApp, now, root).ok, "a notification for another app is refused");
acceptNotification(note("DID_RENEW", plusTxn()), now, root);
ok(allowance(A, now).store?.until === now + 60 * DAY, "an older period arriving late changes nothing");
acceptNotification(note("DID_CHANGE_RENEWAL_STATUS", null, { subtype: "AUTO_RENEW_DISABLED" }, { originalTransactionId: "1001", autoRenewStatus: 0 }), now, root);
ok(allowance(A, now).store?.renews === false && allowance(A, now).plan === "plus", "cancelled: still Plus until the end, then it ends");
const U = now + 31 * DAY;
const upgraded = plusTxn({ transactionId: "1003", productId: "app.simpatico.max.monthly", purchaseDate: U, expiresDate: U + 30 * DAY });
acceptNotification(note("DID_CHANGE_RENEWAL_PREF", { ...renewed, isUpgraded: true }), U, root);
acceptTransactions(A, TOKEN_A, [jws(upgraded)], "purchase", U, root);
useSeconds(A, 60 * 60, { at: null }, U);
a = allowance(A, U);
ok(a.plan === "max" && a.monthMinutes === 1800 && a.minutesLeft === 1740, "upgraded to Max: 30 hours a month");
const E = U + 31 * DAY;
acceptNotification(note("EXPIRED", { ...upgraded, transactionId: "1004" }), E, root);
ok(allowance(A, E).plan === "free" && !allowance(A, E).keep, "expired: back to free, keeping off");
acceptNotification(note("DID_FAIL_TO_RENEW", null, { subtype: "GRACE_PERIOD" }, { originalTransactionId: "1001", autoRenewStatus: 1, gracePeriodExpiresDate: E + 9 * DAY }), E, root);
ok(allowance(A, E).plan === "max", "a billing grace period keeps the plan meanwhile");
acceptNotification(note("REFUND", { ...upgraded, revocationDate: E + DAY }), E + DAY, root);
ok(allowance(A, E + DAY).plan === "free" && allowance(A, E + DAY).store === null, "refunded: the plan is gone");

// A purchase Apple tells the server about before the phone does: found by the purchase token.
const maxYear = { ...base, transactionId: "2001", originalTransactionId: "2001", productId: "app.simpatico.max.yearly", purchaseDate: now, expiresDate: now + 365 * DAY, appAccountToken: TOKEN_B };
ok(acceptNotification(note("SUBSCRIBED", maxYear), now, root).ok && allowance(B, now).plan === "max", "a new subscription from Apple goes to the phone whose token it carries");
ok(allowance(C, now).plan === "free", "and to no other");

// 5 extra hours.
const topUp = { ...base, type: "Consumable", transactionId: "3001", originalTransactionId: "3001", productId: "app.simpatico.topup.5h", purchaseDate: now };
delete (topUp as { expiresDate?: number }).expiresDate;
useSeconds(C, 20 * 60, { at: null }, now);
ok(!mayStart(C, now), "a free phone out of minutes can't start");
ok(acceptTransactions(C, null, [jws(topUp)], "purchase", now, root).done.join() === "3001" && allowance(C, now).minutesLeft === 300 && mayStart(C, now), "5 extra hours are added");
acceptTransactions(C, null, [jws(topUp)], "update", now, root);
acceptTransactions(B, null, [jws(topUp)], "purchase", now, root);
ok(allowance(C, now).minutesLeft === 300 && allowance(B, now).minutesLeft === 1800, "the same purchase never counts twice, on any phone");
useSeconds(C, 60 * 60, { at: null }, now);
ok(allowance(C, now).minutesLeft === 240, "extra hours are used after the month's minutes");
acceptNotification(note("REFUND", { ...topUp, revocationDate: now }), now, root);
ok(allowance(C, now).minutesLeft === 0, "refunded extra hours are taken back");

// Codes count as Max; the owner's switch.
const D = "test-device-plans-00004";
unlock(D, "owner-code-123", now);
a = allowance(D, now);
ok(a.plan === "max" && a.planFromCode && a.unlimited && a.keep, "the owner's phone counts as Max (and stays unlimited)");
const F = "test-device-plans-00005";
ok(unlock(F, makeCode(D, "max", 1)!, now) === "max", "a Max code works");
a = allowance(F, now);
ok(a.plan === "max" && a.planFromCode && !a.unlimited && a.keep && a.monthMinutes === 1800, "a Max code: Max with keeping, 30 hours a month, not unlimited");
process.env.PAID_PLANS = "owner";
ok(allowance(D, now).plans && !allowance(C, now).plans && allowance(C, now).keep, "PAID_PLANS=owner: plans only on the owner's phones, everyone else as before");
delete process.env.PAID_PLANS;
console.log("paid plans: all passed");
