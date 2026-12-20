import { existsSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { log } from "./log";
import { dataFile } from "./store";
import { PLAN_MINUTES, type PaidPlan, type Plan } from "../shared/plans";

/**
 * Free allowance, per phone (until paid plans exist): everything free for TRIAL_DAYS from the
 * first conversation (none at the free launch), then FREE_MINUTES of conversation a month (300:
 * five hours, at the free launch). Only the person who starts a
 * conversation uses minutes (the host of a call, the phone's owner In person); guests are always
 * free. A conversation that runs out of minutes is never cut off mid-sentence: it may carry on for
 * GRACE_MINUTES, and the next one waits for next month.
 *
 * Codes: the owner's own phones (unlocked with UNLOCK_CODE) are unlimited, and so are phones given
 * an "unlimited" code by the owner. Every other code gives Max (30 hours a month): for good ("max"),
 * for a month ("month"), or 60 extra minutes ("minutes60"). Phones made unlimited by a code before
 * codes said which kind they were (all but the owner's) count as Max for good.
 *
 * Paid plans (iPhone app; off until PAID_PLANS=on, see server/plans.ts): Plus or Max gives that
 * plan's hours a month in place of the free minutes, and 5 extra hours can be bought at any time.
 * A phone with both a code and a bought plan gets the better of the two. With plans on, only Plus
 * and Max keep conversations in the iPhone app (lib/usage.ts keepLocked); with them off, and on the
 * web, everyone keeps them as before.
 *
 * Kept on the data volume as one small record per phone: an id the phone made up, when it was
 * first seen, minutes used this month. Nothing about who the person is or what was said.
 */
export const FREE_MINUTES = Number(process.env.FREE_MINUTES ?? 300);
export const TRIAL_DAYS = Number(process.env.TRIAL_DAYS ?? 0);
export const GRACE_MINUTES = 15;
const DAY = 86_400_000;

/**
 * `owner`: unlocked with the owner's code (unlimited; may make codes for others). `unlimited`: set
 * by an unlimited code (also by any code before codes said which kind, see `codes`). `max`: Max
 * from a code, for good. `until`: Max from a month's code until then. `bonus`: extra minutes
 * (seconds), used after the month's own. `codes`: the kinds of code used on this phone.
 */
type Rec = {
  first: number;
  month: string;
  used: number;
  unlimited?: boolean;
  owner?: boolean;
  until?: number;
  bonus?: number;
  max?: boolean;
  codes?: CodeKind[];
  /** A plan bought in the iPhone app (server/plans.ts). */
  sub?: Subscription;
  /** This install's purchase token: a random UUID the app made, which Apple hands back with each purchase. */
  token?: string;
  /** Apple's ids of the 5-hour top-ups added to `bonus`, so none counts twice. */
  topups?: string[];
  /** The month a paid plan last started here with this month's used minutes set back to 0 (once a month). */
  fresh?: string;
};

/**
 * A plan bought in the iPhone app: which plan and product, until when (Apple's expiry, or the end
 * of a billing grace period), Apple's id for the subscription (the same through every renewal),
 * when the current period was bought, and whether it renews (false once cancelled).
 */
export type Subscription = { plan: PaidPlan; product: string; until: number; otid: string; bought: number; renews?: boolean; env?: string };
type Saved = Record<string, Rec>;

/** Codes the owner makes for other people: what they give, how many phones may use each. */
export type CodeKind = "max" | "unlimited" | "month" | "minutes60";
export const CODE_KINDS: readonly CodeKind[] = ["max", "unlimited", "month", "minutes60"];
type Code = { kind: CodeKind; max: number; used: string[]; created: number };
const CODES = () => dataFile("codes.json");
let codes: Record<string, Code> | null = null;
let codesDirty = false;
function loadCodes(): Record<string, Code> {
  if (codes) return codes;
  codes = {};
  try {
    if (existsSync(CODES())) codes = JSON.parse(readFileSync(CODES(), "utf8")) as Record<string, Code>;
  } catch (err) {
    log("codes_load_failed", { error: String(err) });
  }
  return codes;
}

const FILE = () => dataFile("usage.json");
let saved: Saved | null = null;
let dirty = false;

function load(): Saved {
  if (saved) return saved;
  saved = {};
  try {
    if (existsSync(FILE())) saved = JSON.parse(readFileSync(FILE(), "utf8")) as Saved;
  } catch (err) {
    log("usage_load_failed", { error: String(err) });
  }
  return saved;
}

async function flush() {
  if (codesDirty && codes) {
    codesDirty = false;
    try {
      await writeFile(CODES() + ".tmp", JSON.stringify(codes));
      await rename(CODES() + ".tmp", CODES());
    } catch (err) {
      codesDirty = true;
      log("codes_save_failed", { error: String(err) });
    }
  }
  if (!dirty || !saved) return;
  dirty = false;
  try {
    const tmp = FILE() + ".tmp";
    await writeFile(tmp, JSON.stringify(saved));
    await rename(tmp, FILE());
  } catch (err) {
    dirty = true;
    log("usage_save_failed", { error: String(err) });
  }
}
setInterval(() => void flush(), 15_000).unref();
process.once("beforeExit", () => void flush());

const monthOf = (t: number) => new Date(t).toISOString().slice(0, 7);
/** The first day of next month (UTC), when this month's minutes come back. */
function resetAt(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

/** A phone's id as it made it up: letters, digits, - and _ (16–64). */
export function validDevice(id: unknown): id is string {
  return typeof id === "string" && /^[\w-]{16,64}$/.test(id);
}

function rec(id: string, now = Date.now()): Rec {
  const all = load();
  let r = all[id];
  if (!r) {
    r = all[id] = { first: now, month: monthOf(now), used: 0 };
    dirty = true;
  }
  if (r.month !== monthOf(now)) {
    r.month = monthOf(now);
    r.used = 0;
    dirty = true;
  }
  return r;
}

export type Allowance = {
  unlimited: boolean;
  /** Paid plans are on for this phone (PAID_PLANS): the app may show them. */
  plans: boolean;
  /** The plan this phone has now: a code counts as Max while it lasts. */
  plan: Plan;
  /** The plan comes from a code (not bought): unlimited, or Max. */
  planFromCode: boolean;
  /** The plan bought in the iPhone app, while it lasts (also when a code covers it). */
  store: { plan: PaidPlan; product: string; until: number; renews: boolean } | null;
  /** May keep new conversations on the phone (always, while plans are off). */
  keep: boolean;
  /** Minutes this month brings: the plan's, or the free ones. */
  monthMinutes: number;
  /** Extra minutes (a top-up, a code), used after the month's and kept until used. */
  extraMinutes: number;
  /** This phone may make codes for other people. */
  owner: boolean;
  /** Max from a month's code until then, or 0. */
  until: number;
  /** Days of the free trial left (0 once it's over). */
  trialDaysLeft: number;
  freeMinutes: number;
  /** Minutes left this month (after the trial), extra ones included. */
  minutesLeft: number;
  resetAt: number;
};

/** PAID_PLANS: "on" for everyone; "owner" only on the owner's phones (to try purchases before launch); otherwise off. */
export function paidPlansFor(id: string): boolean {
  const v = (process.env.PAID_PLANS ?? "").trim().toLowerCase();
  return v === "on" || (v === "owner" && !!load()[id]?.owner);
}

/** The plan bought in the app, while it lasts. */
function storePlan(r: Rec, now: number): Subscription | null {
  return r.sub && r.sub.until > now ? r.sub : null;
}

/** Unlimited: the owner's phones, and phones given an unlimited code (said so since codes record their kind). */
function isUnlimited(r: Rec): boolean {
  return !!r.owner || (!!r.unlimited && !!r.codes?.includes("unlimited"));
}

/** Max from a code: for good, for a month, or an unlimited code from before codes said their kind. */
function codeMax(r: Rec, now: number): boolean {
  return !!r.max || (!!r.until && r.until > now) || (!!r.unlimited && !isUnlimited(r));
}

/** The best plan this phone has (unlimited aside): bought, or from a code. */
function planOf(r: Rec, now: number): Plan {
  if (codeMax(r, now)) return "max";
  return storePlan(r, now)?.plan ?? "free";
}

/** Minutes a month on this phone: the plan's, or the free ones. */
function monthMinutes(r: Rec, now: number): number {
  const p = planOf(r, now);
  return p === "free" ? FREE_MINUTES : PLAN_MINUTES[p];
}

export function allowance(id: string, now = Date.now()): Allowance {
  const r = rec(id, now);
  const trialLeft = r.first + TRIAL_DAYS * DAY - now;
  const until = r.until && r.until > now ? r.until : 0;
  const unlimited = isUnlimited(r);
  const s = storePlan(r, now);
  const month = monthMinutes(r, now);
  const plans = paidPlansFor(id);
  const plan: Plan = unlimited ? "max" : planOf(r, now);
  return {
    unlimited,
    plans,
    plan,
    planFromCode: unlimited || codeMax(r, now),
    store: s ? { plan: s.plan, product: s.product, until: s.until, renews: s.renews !== false } : null,
    keep: !plans || plan !== "free",
    monthMinutes: month,
    extraMinutes: Math.floor((r.bonus ?? 0) / 60),
    owner: !!r.owner,
    until,
    trialDaysLeft: trialLeft > 0 ? Math.ceil(trialLeft / DAY) : 0,
    freeMinutes: FREE_MINUTES,
    minutesLeft: Math.max(0, Math.floor(month + (r.bonus ?? 0) / 60 - r.used / 60)),
    resetAt: resetAt(now),
  };
}

/** May this phone start a conversation now? */
export function mayStart(id: string | undefined, now = Date.now()): boolean {
  if (!id) return true; // an older app that doesn't send an id: let it through (it updates itself)
  const a = allowance(id, now);
  return a.unlimited || a.trialDaysLeft > 0 || a.minutesLeft > 0;
}

/**
 * Seconds of conversation for a phone. Returns "ok", "out" (no minutes left: the conversation may
 * finish, up to the grace) or "stop" (past the grace).
 */
export function useSeconds(id: string | undefined, seconds: number, startedOutAt: { at: number | null }, now = Date.now()): "ok" | "out" | "stop" {
  if (!id || seconds <= 0) return "ok";
  const r = rec(id, now);
  const a = allowance(id, now);
  if (a.unlimited || a.trialDaysLeft > 0) return "ok";
  r.used += seconds;
  dirty = true;
  const month = monthMinutes(r, now);
  // Past this month's minutes, extra minutes (a code, a top-up) are used up as they go.
  if (r.used / 60 > month && (r.bonus ?? 0) > 0) {
    const over = Math.min(r.bonus!, r.used - month * 60);
    r.bonus! -= over;
    r.used -= over;
  }
  if (r.used / 60 < month || (r.bonus ?? 0) > 0) return "ok";
  startedOutAt.at ??= now;
  return now - startedOutAt.at > GRACE_MINUTES * 60_000 ? "stop" : "out";
}

/**
 * A code on this phone: the owner's code (unlimited, and may make codes), or one the owner made
 * (Max for good, unlimited, a month of Max, or 60 extra minutes), each usable by a set number of phones, once
 * per phone. Returns what it gave, or null.
 */
export function unlock(id: string, code: string, now = Date.now()): "owner" | CodeKind | null {
  const want = codeKey(process.env.UNLOCK_CODE ?? "");
  const typed = codeKey(code);
  if (want && typed.length === want.length && timingSafeEqual(Buffer.from(typed), Buffer.from(want))) {
    const r = rec(id, now);
    r.unlimited = true;
    r.owner = true;
    dirty = true;
    log("usage_unlocked", { kind: "owner" });
    return "owner";
  }
  const all = loadCodes();
  // Older codes were stored as SIMP-XXXX-XXXX: compared the same way, so they still work typed any way.
  const key = typed && (all[typed] ? typed : Object.keys(all).find((k) => codeKey(k) === typed));
  const c = key ? all[key] : undefined;
  if (!c) return null;
  if (!c.used.includes(id)) {
    if (c.used.length >= c.max) return null;
    c.used.push(id);
    codesDirty = true;
    const r = rec(id, now);
    const wasFree = !isUnlimited(r) && planOf(r, now) === "free";
    if (c.kind === "unlimited") r.unlimited = true;
    else if (c.kind === "max") r.max = true;
    else if (c.kind === "month") r.until = Math.max(r.until ?? 0, now) + 30 * DAY;
    else r.bonus = (r.bonus ?? 0) + 60 * 60;
    // Recorded, so an unlimited code is told apart from a Max one later.
    r.codes = [...new Set([...(r.codes ?? []), c.kind])];
    // Max starting on a free phone: all of this month's 30 hours (once a month, as for a bought plan).
    if (wasFree && (c.kind === "max" || c.kind === "month") && r.fresh !== r.month) {
      r.used = 0;
      r.fresh = r.month;
    }
    dirty = true;
    log("usage_code_used", { kind: c.kind });
  }
  return c.kind;
}

/**
 * Codes are made to be read out and typed easily: 6 letters and digits, none that look or sound
 * alike (no 0/O, 1/I/L, 2/Z, 5/S, 8/B). About 244 million codes; wrong guesses are limited
 * (server.ts unlockRoute).
 */
const CODE_LETTERS = "ACDEFGHJKMNPQRTUVWXY34679";
const CODE_LENGTH = 6;

/** A code as typed or stored, compared without letter case, spaces or dashes. */
export function codeKey(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Is this the owner's phone (unlocked with the owner's code)? */
export function isOwner(id: unknown): id is string {
  return validDevice(id) && !!load()[id]?.owner;
}

/** The owner makes a code for other people. Null unless this phone is the owner's. */
export function makeCode(ownerId: string, kind: CodeKind, max: number, now = Date.now()): string | null {
  if (!load()[ownerId]?.owner) return null;
  const all = loadCodes();
  let code = "";
  do {
    code = Array.from(randomBytes(CODE_LENGTH), (x) => CODE_LETTERS[x % CODE_LETTERS.length]).join("");
  } while (all[code] || Object.keys(all).some((k) => codeKey(k) === code));
  all[code] = { kind, max: Math.max(1, Math.min(1000, Math.floor(max))), used: [], created: now };
  codesDirty = true;
  log("usage_code_made", { kind, max });
  return code;
}

/** The owner's codes, newest first, with how many phones used each. */
export function listCodes(ownerId: string): { code: string; kind: CodeKind; max: number; used: number; created: number }[] | null {
  if (!load()[ownerId]?.owner) return null;
  return Object.entries(loadCodes())
    .map(([code, c]) => ({ code, kind: c.kind, max: c.max, used: c.used.length, created: c.created }))
    .sort((a, b) => b.created - a.created)
    .slice(0, 50);
}

/*
 * Plans bought in the iPhone app, kept on the phone's record (server/plans.ts decides what to
 * keep, from what Apple signed). Looked up by Apple's subscription id or by the install's purchase
 * token when Apple tells the server about a renewal, a refund or an expiry.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const validStoreToken = (t: unknown): t is string => typeof t === "string" && UUID.test(t);

/** The phone a subscription is on, if any. */
export function deviceWithSubscription(otid: string): string | null {
  for (const [id, r] of Object.entries(load())) if (r.sub?.otid === otid) return id;
  return null;
}

/** The phone that made this purchase token, if it told the server. */
export function deviceWithToken(token: string): string | null {
  const t = token.toLowerCase();
  for (const [id, r] of Object.entries(load())) if (r.token === t) return id;
  return null;
}

/** Remembers this install's purchase token (the first phone to give one keeps it). */
export function noteStoreToken(id: string, token: string, now = Date.now()) {
  const t = token.toLowerCase();
  const r = rec(id, now);
  if (r.token === t || deviceWithToken(t)) return;
  r.token = t;
  dirty = true;
}

export function subscriptionOf(id: string, now = Date.now()): Subscription | null {
  return rec(id, now).sub ?? null;
}

/**
 * Puts a subscription on this phone (taking it off any other phone it was on). The first time in a
 * month that a paid plan starts on a phone, the minutes it already used this month are set back
 * to 0, so the plan's hours are all there.
 */
export function putSubscription(id: string, sub: Subscription, now = Date.now()) {
  const r = rec(id, now);
  const had = storePlan(r, now);
  const wasFree = had === null && planOf(r, now) === "free";
  // Two subscriptions on one phone (two Apple accounts): the one that lasts longer stays.
  if (r.sub && r.sub.otid !== sub.otid && had && had.until > sub.until) return;
  for (const [other, o] of Object.entries(load())) {
    if (other !== id && o.sub?.otid === sub.otid) {
      delete o.sub;
      log("plan_moved", {});
    }
  }
  if (wasFree && sub.until > now && r.fresh !== r.month) {
    r.used = 0;
    r.fresh = r.month;
  }
  r.sub = sub;
  dirty = true;
}

/** A subscription refunded or revoked: off whichever phone has it. */
export function dropSubscription(otid: string) {
  for (const r of Object.values(load())) {
    if (r.sub?.otid === otid) {
      delete r.sub;
      dirty = true;
    }
  }
}

/** Whether these extra hours (Apple's transaction id) were already added to some phone. */
export function topUpAdded(txn: string): boolean {
  return Object.values(load()).some((r) => r.topups?.includes(txn));
}

/** Adds bought extra minutes to this phone, once per purchase. False if already added. */
export function addTopUp(id: string, txn: string, minutes: number, now = Date.now()): boolean {
  if (topUpAdded(txn)) return false;
  const r = rec(id, now);
  r.topups = [...(r.topups ?? []), txn].slice(-500);
  r.bonus = (r.bonus ?? 0) + minutes * 60;
  dirty = true;
  return true;
}

/** Extra hours refunded: taken back from what is left of them. */
export function takeBackTopUp(txn: string, minutes: number) {
  for (const r of Object.values(load())) {
    if (!r.topups?.includes(txn)) continue;
    r.topups = r.topups.filter((x) => x !== txn);
    r.bonus = Math.max(0, (r.bonus ?? 0) - minutes * 60);
    dirty = true;
  }
}

/** Tests only (optionally starting from records as an older server saved them). */
export function resetUsageForTests(records: Saved = {}) {
  saved = records;
  codes = {};
}
