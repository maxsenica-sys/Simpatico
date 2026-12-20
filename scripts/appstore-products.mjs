// Makes the paid plans in App Store Connect (shared/plans.ts), safe to run again: anything already
// there is left as it is. Needs the Paid Apps agreement signed first (docs/launch-steps.md, "Paid
// plans"). Run by .github/workflows/appstore-products.yml with the same App Store Connect key as the
// iPhone build. Without APPLY=1 it only reads and prints what it would do.
//
//  - Subscription group "Simpatico" with Plus and Max, monthly and yearly (Max ranked above Plus,
//    so moving up is an upgrade): prices in US dollars and Australian dollars on Apple's own price
//    points; every other country gets Apple's equivalent of the US price.
//  - A 7-day free trial (introductory offer) on Plus, monthly and yearly, in every country.
//  - 5 extra hours, a consumable: US and Australian prices, the rest filled in by Apple.
//  - English names and descriptions; available in every country, and in new ones as they come.
// Still done by hand in App Store Connect: a review screenshot for each product, and submitting
// them with the next app version (Apple reviews the first In-App Purchases with an app version).
//
//   KEY_ID=... ISSUER_ID=... KEY_P8="$(cat AuthKey_....p8)" [APPLY=1] node scripts/appstore-products.mjs
import { createPrivateKey, sign } from "node:crypto";

const API = "https://api.appstoreconnect.apple.com";
const BUNDLE_ID = process.env.BUNDLE_ID ?? "app.simpatico";
const APPLY = process.env.APPLY === "1";
const keyId = (process.env.KEY_ID ?? "").trim();
const issuer = (process.env.ISSUER_ID ?? "").trim();
const raw = (process.env.KEY_P8 ?? "").replace(/-+\s*(BEGIN|END)[A-Z ]*-+/g, "").replace(/[^A-Za-z0-9+/=]/g, "");
const pem = `-----BEGIN PRIVATE KEY-----\n${raw.match(/.{1,64}/g)?.join("\n")}\n-----END PRIVATE KEY-----\n`;

const GROUP = "Simpatico";
const REVIEW_NOTE =
  "Simpatico gives live translated captions on calls. Plans add hours of captions a month for the person who starts a conversation, and keep conversations on the phone. Buy from Me > Plan and codes in the app.";
/** Product ID, name, period, rank in the group (1 is the highest), prices, trial, English text. */
const SUBSCRIPTIONS = [
  { id: "app.simpatico.max.yearly", name: "Max yearly", period: "ONE_YEAR", level: 1, usd: "69.99", aud: "114.99", trial: false, title: "Max", text: "30 hours of conversation a month, kept on your phone" },
  { id: "app.simpatico.max.monthly", name: "Max monthly", period: "ONE_MONTH", level: 2, usd: "7.99", aud: "12.99", trial: false, title: "Max", text: "30 hours of conversation a month, kept on your phone" },
  { id: "app.simpatico.plus.yearly", name: "Plus yearly", period: "ONE_YEAR", level: 3, usd: "26.99", aud: "44.99", trial: true, title: "Plus", text: "10 hours of conversation a month, kept on your phone" },
  { id: "app.simpatico.plus.monthly", name: "Plus monthly", period: "ONE_MONTH", level: 4, usd: "2.99", aud: "4.99", trial: true, title: "Plus", text: "10 hours of conversation a month, kept on your phone" },
];
const TOP_UP = { id: "app.simpatico.topup.5h", name: "5 extra hours", usd: "1.99", aud: "2.99", title: "5 extra hours", text: "5 more hours of conversation, kept until used" };

function token() {
  const key = createPrivateKey(pem);
  const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const head = `${b64({ alg: "ES256", kid: keyId, typ: "JWT" })}.${b64({ iss: issuer, iat: now, exp: now + 1100, aud: "appstoreconnect-v1" })}`;
  return `${head}.${sign("sha256", Buffer.from(head), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}
// Tokens last 20 minutes at most: a new one every 15 (setting every price takes a while).
let auth = token();
let authAt = Date.now();

async function call(method, path, body) {
  if (Date.now() - authAt > 15 * 60_000) {
    auth = token();
    authAt = Date.now();
  }
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(API + path, {
      method,
      headers: { authorization: `Bearer ${auth}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    // Too many requests: wait and try again.
    if (res.status === 429 && attempt < 5) {
      await new Promise((r) => setTimeout(r, 20_000 * (attempt + 1)));
      continue;
    }
    const json = res.status === 204 ? {} : await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${method} ${path.split("?")[0]}: ${res.status} ${(json.errors ?? []).map((e) => e.detail ?? e.title).join("; ")}`);
    return json;
  }
}
const get = (path) => call("GET", path);
/** Every page of a list. */
async function all(path) {
  const out = [];
  let next = path;
  while (next) {
    const page = await get(next);
    out.push(...(page.data ?? []));
    next = page.links?.next ? page.links.next.replace(API, "") : null;
  }
  return out;
}
const rel = (type, id) => ({ data: { type, id } });
/** Creates something, or (without APPLY) says it would. */
async function make(what, type, attributes, relationships, included) {
  if (!APPLY) {
    console.log(`  would make ${what}`);
    return null;
  }
  const r = await call("POST", `/v1/${type}`, { data: { type, attributes, relationships }, ...(included ? { included } : {}) });
  console.log(`  made ${what}`);
  return r.data;
}

if (!keyId || !issuer || !raw) throw new Error("KEY_ID, ISSUER_ID and KEY_P8 are needed (the APPSTORE_* secrets)");
console.log(APPLY ? "Making the products (APPLY=1)." : "Dry run: nothing is changed (APPLY=1 to make them).");

const app = (await get(`/v1/apps?filter[bundleId]=${BUNDLE_ID}`)).data?.find((a) => a.attributes.bundleId === BUNDLE_ID);
if (!app) throw new Error(`no app with bundle ID ${BUNDLE_ID}`);
console.log(`App: ${app.attributes.name}`);
const territories = (await all("/v1/territories?limit=200")).map((t) => t.id);
console.log(`${territories.length} countries and regions`);

// ---- Subscriptions ----

let group = (await all(`/v1/apps/${app.id}/subscriptionGroups?limit=200`)).find((g) => g.attributes.referenceName === GROUP);
console.log(`Subscription group "${GROUP}": ${group ? "there" : "missing"}`);
if (!group) group = await make(`group "${GROUP}"`, "subscriptionGroups", { referenceName: GROUP }, { app: rel("apps", app.id) });
if (group) {
  const names = await all(`/v1/subscriptionGroups/${group.id}/subscriptionGroupLocalizations?limit=200`);
  if (!names.some((l) => l.attributes.locale === "en-US")) await make("the group's English name", "subscriptionGroupLocalizations", { locale: "en-US", name: GROUP }, { subscriptionGroup: rel("subscriptionGroups", group.id) });
}
const have = group ? await all(`/v1/subscriptionGroups/${group.id}/subscriptions?limit=200`) : [];

/** The price point for a price in one country (e.g. "2.99" in USA). */
async function pricePoint(kind, id, territory, price) {
  const path = kind === "subscription" ? `/v1/subscriptions/${id}/pricePoints?filter[territory]=${territory}&limit=8000` : `/v2/inAppPurchases/${id}/pricePoints?filter[territory]=${territory}&limit=8000`;
  const points = await all(path);
  if (!points.length) throw new Error(`no ${territory} price points for ${id}`);
  // The exact price if Apple has it, else the nearest one (and say so).
  const gap = (x) => Math.abs(Number(x.attributes.customerPrice) - Number(price));
  const p = points.reduce((a, b) => (gap(b) < gap(a) ? b : a));
  if (gap(p) > 0.001) console.log(`  NOTE: no ${territory} price point of ${price} for ${id}; using ${p.attributes.customerPrice}`);
  return p;
}

for (const s of SUBSCRIPTIONS) {
  let sub = have.find((x) => x.attributes.productId === s.id);
  console.log(`${s.id}: ${sub ? `there (${sub.attributes.state})` : "missing"}`);
  if (!sub && group)
    sub = await make(s.id, "subscriptions", { name: s.name, productId: s.id, subscriptionPeriod: s.period, groupLevel: s.level, familySharable: false, reviewNote: REVIEW_NOTE }, { group: rel("subscriptionGroups", group.id) });
  if (!sub) continue;

  const locs = await all(`/v1/subscriptions/${sub.id}/subscriptionLocalizations?limit=200`);
  if (!locs.some((l) => l.attributes.locale === "en-US")) await make(`${s.id} English name`, "subscriptionLocalizations", { locale: "en-US", name: s.title, description: s.text }, { subscription: rel("subscriptions", sub.id) });

  const avail = await get(`/v1/subscriptions/${sub.id}/subscriptionAvailability`).catch(() => null);
  if (!avail?.data)
    await make(`${s.id} in every country`, "subscriptionAvailabilities", { availableInNewTerritories: true }, { subscription: rel("subscriptions", sub.id), availableTerritories: { data: territories.map((id) => ({ type: "territories", id })) } });

  // Prices: the US and Australia as chosen; every other country Apple's equivalent of the US price.
  const prices = await all(`/v1/subscriptions/${sub.id}/prices?include=territory&limit=200`);
  const priced = new Set(prices.map((p) => p.relationships?.territory?.data?.id).filter(Boolean));
  const usd = await pricePoint("subscription", sub.id, "USA", s.usd);
  const aud = await pricePoint("subscription", sub.id, "AUS", s.aud);
  const wanted = new Map([["USA", usd.id], ["AUS", aud.id]]);
  if (territories.some((t) => !priced.has(t) && !wanted.has(t))) {
    for (const e of await all(`/v1/subscriptionPricePoints/${usd.id}/equalizations?include=territory&limit=8000`)) {
      const t = e.relationships?.territory?.data?.id;
      if (t && !wanted.has(t)) wanted.set(t, e.id);
    }
  }
  const missing = [...wanted].filter(([t]) => !priced.has(t));
  console.log(`  prices: ${priced.size} set, ${missing.length} to set`);
  for (const [t, point] of missing) {
    if (!APPLY) continue;
    await call("POST", "/v1/subscriptionPrices", {
      data: { type: "subscriptionPrices", attributes: { preserveCurrentPrice: false }, relationships: { subscription: rel("subscriptions", sub.id), subscriptionPricePoint: rel("subscriptionPricePoints", point), territory: rel("territories", t) } },
    });
  }
  if (APPLY && missing.length) console.log(`  set ${missing.length} prices`);

  // The 7-day free trial (Plus), in every country.
  if (s.trial) {
    const offers = await all(`/v1/subscriptions/${sub.id}/introductoryOffers?include=territory&limit=200`);
    const offered = new Set(offers.map((o) => o.relationships?.territory?.data?.id).filter(Boolean));
    const todo = territories.filter((t) => !offered.has(t));
    console.log(`  free trial: in ${offered.size} countries, ${todo.length} to add`);
    for (const t of todo) {
      if (!APPLY) continue;
      await call("POST", "/v1/subscriptionIntroductoryOffers", {
        data: { type: "subscriptionIntroductoryOffers", attributes: { duration: "ONE_WEEK", offerMode: "FREE_TRIAL", numberOfPeriods: 1 }, relationships: { subscription: rel("subscriptions", sub.id), territory: rel("territories", t) } },
      });
    }
    if (APPLY && todo.length) console.log(`  added the free trial in ${todo.length} countries`);
  }
}

// ---- 5 extra hours (consumable) ----

let top = (await all(`/v1/apps/${app.id}/inAppPurchasesV2?limit=200`)).find((p) => p.attributes.productId === TOP_UP.id);
console.log(`${TOP_UP.id}: ${top ? `there (${top.attributes.state})` : "missing"}`);
if (!top) {
  if (APPLY) {
    top = (await call("POST", "/v2/inAppPurchases", { data: { type: "inAppPurchases", attributes: { name: TOP_UP.name, productId: TOP_UP.id, inAppPurchaseType: "CONSUMABLE", familySharable: false, reviewNote: REVIEW_NOTE }, relationships: { app: rel("apps", app.id) } } })).data;
    console.log(`  made ${TOP_UP.id}`);
  } else console.log(`  would make ${TOP_UP.id}`);
}
if (top) {
  const locs = await all(`/v2/inAppPurchases/${top.id}/inAppPurchaseLocalizations?limit=200`);
  if (!locs.some((l) => l.attributes.locale === "en-US")) await make(`${TOP_UP.id} English name`, "inAppPurchaseLocalizations", { locale: "en-US", name: TOP_UP.title, description: TOP_UP.text }, { inAppPurchaseV2: rel("inAppPurchases", top.id) });

  const avail = await get(`/v2/inAppPurchases/${top.id}/inAppPurchaseAvailability`).catch(() => null);
  if (!avail?.data)
    await make(`${TOP_UP.id} in every country`, "inAppPurchaseAvailabilities", { availableInNewTerritories: true }, { inAppPurchase: rel("inAppPurchases", top.id), availableTerritories: { data: territories.map((id) => ({ type: "territories", id })) } });

  // One price schedule: the US price as the base (Apple fills in the other countries) and Australia's own.
  const schedule = await get(`/v2/inAppPurchases/${top.id}/iapPriceSchedule?include=manualPrices&limit[manualPrices]=50`).catch(() => null);
  if (schedule?.data && (schedule.included ?? []).length) console.log("  prices: set");
  else {
    const usd = await pricePoint("iap", top.id, "USA", TOP_UP.usd);
    const aud = await pricePoint("iap", top.id, "AUS", TOP_UP.aud);
    await make(
      `${TOP_UP.id} prices (US$${TOP_UP.usd}, A$${TOP_UP.aud}, other countries from the US price)`,
      "inAppPurchasePriceSchedules",
      {},
      {
        inAppPurchase: rel("inAppPurchases", top.id),
        baseTerritory: rel("territories", "USA"),
        manualPrices: { data: [{ type: "inAppPurchasePrices", id: "${usd}" }, { type: "inAppPurchasePrices", id: "${aud}" }] },
      },
      [
        { type: "inAppPurchasePrices", id: "${usd}", attributes: { startDate: null }, relationships: { inAppPurchasePricePoint: rel("inAppPurchasePricePoints", usd.id) } },
        { type: "inAppPurchasePrices", id: "${aud}", attributes: { startDate: null }, relationships: { inAppPurchasePricePoint: rel("inAppPurchasePricePoints", aud.id) } },
      ],
    );
  }
}

console.log(APPLY ? "Done. Next: a review screenshot for each product in App Store Connect, then submit them with the next app version." : "Dry run done.");
