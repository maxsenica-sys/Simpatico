// Turns on "Push Notifications" and "Associated Domains" for the iPhone app's identifier in the Apple Developer account,
// so the App Store profile Xcode makes when uploading allows notifications. Run by
// .github/workflows/ios-testflight.yml before the build; safe to run every time (already on:
// nothing changes). Uses the same App Store Connect API key as the upload:
//   KEY_ID=... ISSUER_ID=... KEY_FILE=/path/AuthKey_....p8 node scripts/ios-push-capability.mjs
// A problem here never stops the build: it is printed as a warning, and the upload step decides.
import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";

const API = process.env.ASC_API ?? "https://api.appstoreconnect.apple.com";
const BUNDLE_ID = process.env.BUNDLE_ID ?? "app.simpatico";
const keyId = (process.env.KEY_ID ?? "").trim();
const issuer = (process.env.ISSUER_ID ?? "").trim();

// Push Notifications (calls and messages) and Associated Domains (call links open the app).
const WANTED = [
  ["PUSH_NOTIFICATIONS", "Push Notifications"],
  ["ASSOCIATED_DOMAINS", "Associated Domains"],
];

const warn = (text) => {
  console.log(`::warning::App capabilities not confirmed for ${BUNDLE_ID}: ${text}`);
  process.exit(0);
};

/** A short-lived signed token for the App Store Connect API (it accepts at most 20 minutes). */
function token() {
  const key = createPrivateKey(readFileSync(process.env.KEY_FILE, "utf8"));
  const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = `${b64({ alg: "ES256", kid: keyId, typ: "JWT" })}.${b64({ iss: issuer, iat: now, exp: now + 600, aud: "appstoreconnect-v1" })}`;
  return `${head}.${sign("sha256", Buffer.from(head), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

async function call(auth, method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { authorization: `Bearer ${auth}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  // Apple's own words for what went wrong (never anything of ours).
  const why = (json.errors ?? []).map((e) => e.detail ?? e.title).filter(Boolean).join("; ");
  return { status: res.status, json, why };
}

try {
  if (!keyId || !issuer || !process.env.KEY_FILE) warn("the APPSTORE_* secrets are missing");
  const auth = token();

  const found = await call(auth, "GET", `/v1/bundleIds?filter[identifier]=${encodeURIComponent(BUNDLE_ID)}&limit=200`);
  if (found.status !== 200) warn(`looking up the identifier: HTTP ${found.status} ${found.why}`);
  // The filter also matches longer identifiers that start the same way: take the exact one.
  const bundle = (found.json.data ?? []).find((b) => b.attributes?.identifier === BUNDLE_ID);
  if (!bundle) warn("the identifier is not registered yet (Xcode registers it on the first upload; run this workflow again afterwards)");

  const caps = await call(auth, "GET", `/v1/bundleIds/${bundle.id}/bundleIdCapabilities?limit=200`);
  const have = new Set(caps.status === 200 ? (caps.json.data ?? []).map((c) => c.attributes?.capabilityType) : []);
  for (const [type, label] of WANTED) {
    if (have.has(type)) {
      console.log(`${label} is already on for ${BUNDLE_ID}.`);
      continue;
    }
    const made = await call(auth, "POST", "/v1/bundleIdCapabilities", {
      data: {
        type: "bundleIdCapabilities",
        attributes: { capabilityType: type },
        relationships: { bundleId: { data: { type: "bundleIds", id: bundle.id } } },
      },
    });
    // 409: it was on already (the list above could not be read, or someone just turned it on).
    if (made.status === 201 || made.status === 200 || made.status === 409) console.log(made.status === 409 ? `${label} is already on for ${BUNDLE_ID}.` : `${label} turned on for ${BUNDLE_ID}.`);
    else console.log(`::warning::${label} not confirmed for ${BUNDLE_ID}: turning it on: HTTP ${made.status} ${made.why}`);
  }
  process.exit(0);
} catch (err) {
  warn(err instanceof Error ? err.message : "unexpected error");
}
