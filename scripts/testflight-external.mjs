// Gives a TestFlight build to every external group (Family and any others): fills in "What to
// Test", answers export compliance if Apple still asks, adds the build to each group and sends it
// to Beta App Review (Apple reviews external builds; once approved, testers get it automatically).
// Run by .github/workflows/testflight-external.yml with the same App Store Connect key as the build.
// Prints no emails or phone numbers.
import { createPrivateKey, sign } from "node:crypto";

const API = "https://api.appstoreconnect.apple.com";
const BUNDLE_ID = process.env.BUNDLE_ID ?? "app.simpatico";
const keyId = (process.env.KEY_ID ?? "").trim();
const issuer = (process.env.ISSUER_ID ?? "").trim();
const raw = (process.env.KEY_P8 ?? "").replace(/-+\s*(BEGIN|END)[A-Z ]*-+/g, "").replace(/[^A-Za-z0-9+/=]/g, "");
const pem = `-----BEGIN PRIVATE KEY-----\n${raw.match(/.{1,64}/g)?.join("\n")}\n-----END PRIVATE KEY-----\n`;
const WANT = (process.env.BUILD ?? "").trim();
const NOTES = (process.env.NOTES ?? "").trim();

function token() {
  const key = createPrivateKey(pem);
  const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = `${b64({ alg: "ES256", kid: keyId, typ: "JWT" })}.${b64({ iss: issuer, iat: now, exp: now + 1200, aud: "appstoreconnect-v1" })}`;
  return `${head}.${sign("sha256", Buffer.from(head), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}
const auth = token();
async function call(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { authorization: `Bearer ${auth}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = res.status === 204 ? {} : await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, json, why: (json.errors ?? []).map((e) => e.detail ?? e.title).join("; ") };
}
const get = async (path) => {
  const r = await call("GET", path);
  if (!r.ok) throw new Error(`${path.split("?")[0]}: ${r.status} ${r.why}`);
  return r.json;
};

const app = (await get(`/v1/apps?filter[bundleId]=${BUNDLE_ID}`)).data?.[0];
if (!app) throw new Error("app not found");

// The build: the number asked for, else the newest one Apple has finished processing.
const builds = (await get(`/v1/builds?filter[app]=${app.id}&sort=-uploadedDate&limit=10${WANT ? `&filter[version]=${encodeURIComponent(WANT)}` : ""}`)).data ?? [];
const build = builds.find((b) => b.attributes.processingState === "VALID" && !b.attributes.expired);
if (!build) throw new Error(WANT ? `build ${WANT} not found or not processed yet` : "no processed build found");
const number = build.attributes.version;
console.log(`Build ${number}: ${build.attributes.processingState}`);

// Export compliance (only standard HTTPS encryption): Apple holds a build until it's answered.
if (build.attributes.usesNonExemptEncryption == null) {
  const r = await call("PATCH", `/v1/builds/${build.id}`, { data: { type: "builds", id: build.id, attributes: { usesNonExemptEncryption: false } } });
  console.log(`Export compliance: ${r.ok ? "answered (standard encryption only)" : `failed ${r.status} ${r.why}`}`);
} else console.log(`Export compliance: already answered`);

// "What to Test", in every language the app's test information is in.
if (NOTES) {
  const locales = ((await get(`/v1/apps/${app.id}/betaAppLocalizations`)).data ?? []).map((l) => l.attributes.locale);
  if (!locales.length) locales.push("en-US");
  const have = (await get(`/v1/builds/${build.id}/betaBuildLocalizations`)).data ?? [];
  for (const locale of locales) {
    const old = have.find((l) => l.attributes.locale === locale);
    const r = old
      ? await call("PATCH", `/v1/betaBuildLocalizations/${old.id}`, { data: { type: "betaBuildLocalizations", id: old.id, attributes: { whatsNew: NOTES } } })
      : await call("POST", `/v1/betaBuildLocalizations`, { data: { type: "betaBuildLocalizations", attributes: { locale, whatsNew: NOTES }, relationships: { build: { data: { type: "builds", id: build.id } } } } });
    console.log(`What to Test (${locale}): ${r.ok ? "set" : `failed ${r.status} ${r.why}`}`);
  }
}

// Every external group gets the build.
const groups = ((await get(`/v1/apps/${app.id}/betaGroups?limit=50`)).data ?? []).filter((g) => !g.attributes.isInternalGroup);
if (!groups.length) console.log("No external groups");
for (const g of groups) {
  const r = await call("POST", `/v1/betaGroups/${g.id}/relationships/builds`, { data: [{ type: "builds", id: build.id }] });
  console.log(`Group "${g.attributes.name}": ${r.ok ? `build ${number} added` : `failed ${r.status} ${r.why}`}`);
}

// Beta App Review: once per build.
const sub = await call("GET", `/v1/builds/${build.id}/betaAppReviewSubmission`);
const state = sub.ok ? sub.json.data?.attributes?.betaReviewState : null;
if (state) console.log(`Beta review: already ${state}`);
else {
  const r = await call("POST", `/v1/betaAppReviewSubmissions`, { data: { type: "betaAppReviewSubmissions", relationships: { build: { data: { type: "builds", id: build.id } } } } });
  console.log(`Beta review: ${r.ok ? `submitted (${r.json.data?.attributes?.betaReviewState ?? "waiting"})` : `failed ${r.status} ${r.why}`}`);
  if (!r.ok) process.exitCode = 1;
}
