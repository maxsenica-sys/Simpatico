import { existsSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { log } from "./log";
import { dataFile } from "./store";

/**
 * Free allowance, per phone (until paid plans exist): everything free for TRIAL_DAYS from the
 * first conversation (none at the free launch), then FREE_MINUTES of conversation a month (300:
 * five hours, at the free launch). Only the person who starts a
 * conversation uses minutes (the host of a call, the phone's owner In person); guests are always
 * free. A conversation that runs out of minutes is never cut off mid-sentence: it may carry on for
 * GRACE_MINUTES, and the next one waits for next month. Phones unlocked with the owner's code
 * (UNLOCK_CODE) are unlimited.
 *
 * Kept on the data volume as one small record per phone: an id the phone made up, when it was
 * first seen, minutes used this month. Nothing about who the person is or what was said.
 */
export const FREE_MINUTES = Number(process.env.FREE_MINUTES ?? 300);
export const TRIAL_DAYS = Number(process.env.TRIAL_DAYS ?? 0);
export const GRACE_MINUTES = 15;
const DAY = 86_400_000;

/**
 * `owner`: unlocked with the owner's code (may make codes for others). `until`: unlimited until then
 * (a month's code). `bonus`: extra minutes (seconds) from a code, used after the month's free ones.
 */
type Rec = { first: number; month: string; used: number; unlimited?: boolean; owner?: boolean; until?: number; bonus?: number };
type Saved = Record<string, Rec>;

/** Codes the owner makes for other people: what they give, how many phones may use each. */
export type CodeKind = "unlimited" | "month" | "minutes60";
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
  /** This phone may make codes for other people. */
  owner: boolean;
  /** Unlimited until then (a month's code), or 0. */
  until: number;
  /** Days of the free trial left (0 once it's over). */
  trialDaysLeft: number;
  freeMinutes: number;
  /** Free minutes left this month (after the trial). */
  minutesLeft: number;
  resetAt: number;
};

export function allowance(id: string, now = Date.now()): Allowance {
  const r = rec(id, now);
  const trialLeft = r.first + TRIAL_DAYS * DAY - now;
  const until = r.until && r.until > now ? r.until : 0;
  return {
    unlimited: !!r.unlimited || until > 0,
    owner: !!r.owner,
    until,
    trialDaysLeft: trialLeft > 0 ? Math.ceil(trialLeft / DAY) : 0,
    freeMinutes: FREE_MINUTES,
    minutesLeft: Math.max(0, Math.floor(FREE_MINUTES + (r.bonus ?? 0) / 60 - r.used / 60)),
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
  // Past this month's free minutes, extra minutes from a code are used up as they go.
  if (r.used / 60 > FREE_MINUTES && (r.bonus ?? 0) > 0) {
    const over = Math.min(r.bonus!, r.used - FREE_MINUTES * 60);
    r.bonus! -= over;
    r.used -= over;
  }
  if (r.used / 60 < FREE_MINUTES || (r.bonus ?? 0) > 0) return "ok";
  startedOutAt.at ??= now;
  return now - startedOutAt.at > GRACE_MINUTES * 60_000 ? "stop" : "out";
}

/**
 * A code on this phone: the owner's code (unlimited, and may make codes), or one the owner made
 * (unlimited, a month unlimited, or 60 extra minutes), each usable by a set number of phones, once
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
    if (c.kind === "unlimited") r.unlimited = true;
    else if (c.kind === "month") r.until = Math.max(r.until ?? 0, now) + 30 * DAY;
    else r.bonus = (r.bonus ?? 0) + 60 * 60;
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

/** Tests only. */
export function resetUsageForTests() {
  saved = {};
  codes = {};
}
