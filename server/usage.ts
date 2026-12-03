import { existsSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import { log } from "./log";
import { dataFile } from "./store";

/**
 * Free allowance, per phone (until paid plans exist): everything free for TRIAL_DAYS from the
 * first conversation, then FREE_MINUTES of conversation a month. Only the person who starts a
 * conversation uses minutes (the host of a call, the phone's owner In person); guests are always
 * free. A conversation that runs out of minutes is never cut off mid-sentence: it may carry on for
 * GRACE_MINUTES, and the next one waits for next month. Phones unlocked with the owner's code
 * (UNLOCK_CODE) are unlimited.
 *
 * Kept on the data volume as one small record per phone: an id the phone made up, when it was
 * first seen, minutes used this month. Nothing about who the person is or what was said.
 */
export const FREE_MINUTES = Number(process.env.FREE_MINUTES ?? 20);
export const TRIAL_DAYS = Number(process.env.TRIAL_DAYS ?? 14);
export const GRACE_MINUTES = 15;
const DAY = 86_400_000;

type Rec = { first: number; month: string; used: number; unlimited?: boolean };
type Saved = Record<string, Rec>;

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
  return {
    unlimited: !!r.unlimited,
    trialDaysLeft: trialLeft > 0 ? Math.ceil(trialLeft / DAY) : 0,
    freeMinutes: FREE_MINUTES,
    minutesLeft: Math.max(0, Math.floor(FREE_MINUTES - r.used / 60)),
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
  if (r.used / 60 < FREE_MINUTES) return "ok";
  startedOutAt.at ??= now;
  return now - startedOutAt.at > GRACE_MINUTES * 60_000 ? "stop" : "out";
}

/** The owner's code: this phone has no limit. */
export function unlock(id: string, code: string): boolean {
  const want = process.env.UNLOCK_CODE ?? "";
  if (!want || code.length !== want.length || !timingSafeEqual(Buffer.from(code), Buffer.from(want))) return false;
  rec(id).unlimited = true;
  dirty = true;
  log("usage_unlocked", {});
  return true;
}

/** Tests only. */
export function resetUsageForTests() {
  saved = {};
}
