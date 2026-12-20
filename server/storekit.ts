import { X509Certificate, verify as verifySignature } from "node:crypto";

/**
 * Apple's signed In-App Purchase records (StoreKit 2 transactions, and App Store Server
 * Notifications v2), checked here on the server without asking Apple and without any Apple key.
 *
 * Each record is a JWS (header.payload.signature) signed with ES256 by a key whose certificate
 * comes in the header (x5c): Apple's signing certificate, Apple's WWDR intermediate, and Apple
 * Root CA - G3. Trusted only if:
 *  - the chain goes up to the copy of Apple Root CA - G3 kept below (never the one in the header);
 *  - each certificate is signed by the next, the two above the signing one are CAs, and each was
 *    valid when Apple signed the record (its signedDate);
 *  - the signing certificate carries Apple's App Store receipt-signing mark, the intermediate
 *    Apple's WWDR mark (the checks Apple's own server libraries make);
 *  - the signature is the signing certificate's.
 * What the record says (bundle ID, product, expiry, refunds) is checked by server/plans.ts.
 */

/**
 * Apple Root CA - G3, from https://www.apple.com/certificateauthority/ (valid to 2039).
 * SHA-256 fingerprint 63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79.
 */
export const APPLE_ROOT_CA_G3 = `-----BEGIN CERTIFICATE-----
MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwS
QXBwbGUgUm9vdCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9u
IEF1dGhvcml0eTETMBEGA1UECgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcN
MTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2WjBnMRswGQYDVQQDDBJBcHBsZSBS
b290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmljYXRpb24gQXV0aG9y
aXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqGSM49
AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtf
TjjTuxxEtX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517
IDvYuVTZXpmkOlEKMaNCMEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySr
MA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgEGMAoGCCqGSM49BAMDA2gA
MGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3meoyhpmvOwgPUnPWTxnS4
at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkLF1vLUagM
6BgD56KyKA==
-----END CERTIFICATE-----`;
const APPLE_ROOT_FINGERPRINT = "63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79";

let appleRoot: X509Certificate | null = null;
function apple(): X509Certificate {
  if (!appleRoot) {
    appleRoot = new X509Certificate(APPLE_ROOT_CA_G3);
    if (appleRoot.fingerprint256 !== APPLE_ROOT_FINGERPRINT) throw new Error("Apple root certificate damaged");
  }
  return appleRoot;
}

/** The marks Apple puts in its certificates, as DER (OID tag, length, value). */
const RECEIPT_SIGNING_MARK = Buffer.from("060a2a864886f76364060b01", "hex"); // 1.2.840.113635.100.6.11.1
const WWDR_MARK = Buffer.from("060a2a864886f76364060201", "hex"); // 1.2.840.113635.100.6.2.1

export type Verified<T> = { ok: true; payload: T } | { ok: false; why: string };

/**
 * Checks a JWS signed by Apple and returns what it says. `root` is for tests only (a test
 * certificate authority); everywhere else it is Apple Root CA - G3.
 */
export function verifyAppleJws<T = Record<string, unknown>>(jws: unknown, root: X509Certificate = apple()): Verified<T> {
  if (typeof jws !== "string" || jws.length > 64_000) return { ok: false, why: "not-a-jws" };
  const parts = jws.split(".");
  if (parts.length !== 3) return { ok: false, why: "not-a-jws" };
  let header: { alg?: unknown; x5c?: unknown };
  let payload: T & { signedDate?: unknown };
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return { ok: false, why: "not-a-jws" };
  }
  if (header.alg !== "ES256") return { ok: false, why: "algorithm" };
  if (!Array.isArray(header.x5c) || header.x5c.length !== 3 || !header.x5c.every((c) => typeof c === "string")) return { ok: false, why: "chain" };
  let leaf: X509Certificate, middle: X509Certificate, top: X509Certificate;
  try {
    [leaf, middle, top] = (header.x5c as string[]).map((c) => new X509Certificate(Buffer.from(c, "base64")));
  } catch {
    return { ok: false, why: "chain" };
  }
  // The top of the chain must be our own copy of the root, and the chain must hang from it.
  if (top.fingerprint256 !== root.fingerprint256) return { ok: false, why: "root" };
  if (!middle.ca || !middle.checkIssued(root) || !middle.verify(root.publicKey)) return { ok: false, why: "intermediate" };
  if (leaf.ca || !leaf.checkIssued(middle) || !leaf.verify(middle.publicKey)) return { ok: false, why: "leaf" };
  if (!middle.raw.includes(WWDR_MARK) || !leaf.raw.includes(RECEIPT_SIGNING_MARK)) return { ok: false, why: "not-apple-store" };
  // Valid when Apple signed it (a record signed while the certificate was valid stays valid).
  const at = typeof payload.signedDate === "number" ? payload.signedDate : Date.now();
  for (const c of [leaf, middle, root]) {
    if (at < Date.parse(c.validFrom) || at > Date.parse(c.validTo)) return { ok: false, why: "expired-certificate" };
  }
  let good = false;
  try {
    good = verifySignature("sha256", Buffer.from(`${parts[0]}.${parts[1]}`), { key: leaf.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(parts[2], "base64url"));
  } catch {
    good = false;
  }
  if (!good) return { ok: false, why: "signature" };
  return { ok: true, payload };
}

/** What Apple's signed transaction says (the fields used here; dates are ms). */
export type StoreTransaction = {
  transactionId: string;
  originalTransactionId: string;
  bundleId: string;
  productId: string;
  purchaseDate: number;
  expiresDate?: number;
  revocationDate?: number;
  isUpgraded?: boolean;
  appAccountToken?: string;
  type?: string;
  environment?: string;
  signedDate?: number;
};

/** What Apple's signed renewal information says (the fields used here). */
export type StoreRenewal = {
  originalTransactionId: string;
  autoRenewStatus?: number;
  gracePeriodExpiresDate?: number;
  environment?: string;
};

/** An App Store Server Notification (v2), once its signedPayload is checked. */
export type StoreNotification = {
  notificationType: string;
  subtype?: string;
  notificationUUID?: string;
  data?: { bundleId?: string; environment?: string; signedTransactionInfo?: string; signedRenewalInfo?: string };
  signedDate?: number;
};
