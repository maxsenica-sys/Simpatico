// Read-only: what TestFlight looks like for the iPhone app (groups, public link, testers, builds,
// beta review), and the app's Apple ID and App Store versions. Emails and phone numbers are never
// printed, only whether they are filled in.
// Run by .github/workflows/testflight-status.yml with the same App Store Connect key as the build.
import { createPrivateKey, sign } from "node:crypto";

const API = "https://api.appstoreconnect.apple.com";
const BUNDLE_ID = process.env.BUNDLE_ID ?? "app.simpatico";
const keyId = (process.env.KEY_ID ?? "").trim();
const issuer = (process.env.ISSUER_ID ?? "").trim();
const raw = (process.env.KEY_P8 ?? "").replace(/-+\s*(BEGIN|END)[A-Z ]*-+/g, "").replace(/[^A-Za-z0-9+/=]/g, "");
const pem = `-----BEGIN PRIVATE KEY-----\n${raw.match(/.{1,64}/g)?.join("\n")}\n-----END PRIVATE KEY-----\n`;

function token() {
  const key = createPrivateKey(pem);
  const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = `${b64({ alg: "ES256", kid: keyId, typ: "JWT" })}.${b64({ iss: issuer, iat: now, exp: now + 600, aud: "appstoreconnect-v1" })}`;
  return `${head}.${sign("sha256", Buffer.from(head), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}
const auth = token();
async function get(path) {
  const res = await fetch(API + path, { headers: { authorization: `Bearer ${auth}` } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) console.log(`  (${path.split("?")[0]}: ${res.status} ${(json.errors ?? []).map((e) => e.detail ?? e.title).join("; ")})`);
  return json;
}
const filled = (v) => (v ? "filled in" : "MISSING");

const app = (await get(`/v1/apps?filter[bundleId]=${BUNDLE_ID}`)).data?.[0];
if (!app) throw new Error("app not found");
console.log(`App: ${app.attributes.name}`);
// The app's Apple ID (a number, not secret: it's in the App Store link). The site's APP_STORE_ID
// takes it, which turns on "Get the app" for iPhone and iPad browsers (server/getapp.ts).
console.log(`App Apple ID: ${app.id} (APP_STORE_ID=${app.id}; App Store link https://apps.apple.com/app/id${app.id})`);

// App Store versions (not TestFlight): none until one is made in App Store Connect.
const vr = await get(`/v1/apps/${app.id}/appStoreVersions?limit=5`);
const versions = vr.data ?? [];
for (const v of versions) {
  const a = v.attributes;
  console.log(`App Store version ${a.versionString} (${a.platform ?? "?"}): ${a.appVersionState ?? a.appStoreState ?? "?"}, created ${a.createdDate?.slice(0, 10) ?? "?"}, release ${a.releaseType ?? "?"}`);
}
if (vr.data && !versions.length) console.log("App Store version: none yet (TestFlight only)");
// What people see: Apple's public lookup finds the app only once it's on sale (United States store).
try {
  const found = await (await fetch(`https://itunes.apple.com/lookup?id=${app.id}`)).json();
  const r = found.results?.[0];
  console.log(`App Store listing (public, US store): ${r ? `live, version ${r.version}` : "not live yet"}`);
} catch (err) {
  console.log(`App Store listing (public): ${err instanceof Error ? err.message : "failed"}`);
}

const loc = (await get(`/v1/apps/${app.id}/betaAppLocalizations`)).data ?? [];
for (const l of loc) console.log(`Test information (${l.attributes.locale}): description ${filled(l.attributes.description)}, feedback email ${filled(l.attributes.feedbackEmail)}, marketing URL ${l.attributes.marketingUrl ?? "MISSING"}, privacy URL ${l.attributes.privacyPolicyUrl ?? "MISSING"}`);
if (!loc.length) console.log("Test information: MISSING");
const rd = (await get(`/v1/apps/${app.id}/betaAppReviewDetail`)).data?.attributes;
if (rd) console.log(`Beta review contact: name ${filled(rd.contactFirstName && rd.contactLastName)}, phone ${filled(rd.contactPhone)}, email ${filled(rd.contactEmail)}, sign-in required ${rd.demoAccountRequired ? "yes" : "no"}, notes ${filled(rd.notes)}`);

const builds = (await get(`/v1/builds?filter[app]=${app.id}&sort=-uploadedDate&limit=3`)).data ?? [];
for (const b of builds) {
  const sub = (await get(`/v1/betaAppReviewSubmissions?filter[build]=${b.id}`)).data?.[0];
  const bd = (await get(`/v1/builds/${b.id}/buildBetaDetail`)).data?.attributes;
  console.log(`Build ${b.attributes.version} (uploaded ${b.attributes.uploadedDate?.slice(0, 16)}): ${b.attributes.processingState}, expired ${b.attributes.expired}, internal ${bd?.internalBuildState ?? "?"}, external ${bd?.externalBuildState ?? "?"}, beta review ${sub?.attributes.betaReviewState ?? "not submitted"}`);
}

const groups = (await get(`/v1/apps/${app.id}/betaGroups?limit=50`)).data ?? [];
for (const g of groups) {
  const a = g.attributes;
  const testers = (await get(`/v1/betaGroups/${g.id}/betaTesters?limit=200`)).data ?? [];
  const gb = (await get(`/v1/betaGroups/${g.id}/builds?limit=5`)).data ?? [];
  console.log(`Group "${a.name}" (${a.isInternalGroup ? "internal" : "external"}): builds [${gb.map((b) => b.attributes.version).join(", ") || "none"}]${a.isInternalGroup ? `, automatic distribution ${a.hasAccessToAllBuilds ? "on" : "off"}` : ""}`);
  if (!a.isInternalGroup) console.log(`  public link: ${a.publicLinkEnabled ? `${a.publicLink} (limit ${a.publicLinkLimit ?? "none"})` : "OFF"}`);
  for (const t of testers) console.log(`  tester: ${t.attributes.firstName ?? "(no name)"} ${t.attributes.lastName?.[0] ?? ""}. state ${t.attributes.state ?? "?"}, invite ${t.attributes.inviteType ?? "?"}`);
  if (!testers.length) console.log("  no testers");
}

const inv = (await get(`/v1/userInvitations?limit=50`)).data ?? [];
for (const i of inv) console.log(`Team invitation pending: ${i.attributes.firstName} ${i.attributes.lastName?.[0] ?? ""}. roles ${i.attributes.roles?.join(",")}, expires ${i.attributes.expirationDate?.slice(0, 10)}`);
const users = (await get(`/v1/users?limit=50`)).data ?? [];
for (const u of users) console.log(`Team member: ${u.attributes.firstName} ${u.attributes.lastName?.[0] ?? ""}. roles ${u.attributes.roles?.join(",")}`);

// ADD_MEMBERS=1: every team member who isn't a tester in the internal group "Team" yet is added to it
// (Apple then emails them the TestFlight invite). Their email goes from Apple's list straight back to Apple.
if (process.env.ADD_MEMBERS === "1") {
  const team = groups.find((g) => g.attributes.isInternalGroup && g.attributes.name === "Team");
  if (!team) throw new Error('no internal group "Team"');
  const inTeam = ((await get(`/v1/betaGroups/${team.id}/betaTesters?limit=200`)).data ?? []).map((t) => (t.attributes.email ?? "").toLowerCase());
  for (const u of users) {
    const email = (u.attributes.username ?? u.attributes.email ?? "").toLowerCase();
    if (!email || inTeam.includes(email)) continue;
    const res = await fetch(API + "/v1/betaTesters", {
      method: "POST",
      headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
      body: JSON.stringify({ data: { type: "betaTesters", attributes: { email, firstName: u.attributes.firstName, lastName: u.attributes.lastName }, relationships: { betaGroups: { data: [{ type: "betaGroups", id: team.id }] } } } }),
    });
    const json = await res.json().catch(() => ({}));
    console.log(`Added ${u.attributes.firstName} to "Team": ${res.ok ? "yes" : `no (${res.status} ${(json.errors ?? []).map((e) => e.detail ?? e.title).join("; ")})`}`);
  }
}

// Links that open the app (Universal Links): the site's file, and Apple's copy of it (what phones read).
for (const [label, url] of [
  ["Site", "https://simpaticocalls.com/.well-known/apple-app-site-association"],
  ["Apple's copy", "https://app-site-association.cdn-apple.com/a/v1/simpaticocalls.com"],
]) {
  try {
    const res = await fetch(url, { redirect: "manual" });
    const text = await res.text();
    console.log(`App links (${label}): HTTP ${res.status}, ${res.headers.get("content-type") ?? "no type"}, app listed: ${text.includes("P5C9YZ5CFB.app.simpatico") ? "yes" : "no"}`);
  } catch (err) {
    console.log(`App links (${label}): ${err instanceof Error ? err.message : "failed"}`);
  }
}
