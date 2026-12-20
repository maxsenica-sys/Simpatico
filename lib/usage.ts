"use client";
import { shareOrigin } from "@/shared/site";
import { isNativeApp } from "./env";

/**
 * Free minutes (see server/usage.ts): this phone's id, how much is left, and the owner's code.
 * The id is made up on the phone and says nothing about the person.
 */
const KEY = "talk.device";

export function deviceId(): string | undefined {
  try {
    let id = localStorage.getItem(KEY);
    if (!id || !/^[\w-]{16,64}$/.test(id)) {
      id = (crypto.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`).replace(/[^\w-]/g, "");
      localStorage.setItem(KEY, id);
    }
    return id;
  } catch {
    return undefined;
  }
}

export type Allowance = {
  unlimited: boolean;
  owner: boolean;
  until: number;
  trialDaysLeft: number;
  freeMinutes: number;
  minutesLeft: number;
  resetAt: number;
  // Paid plans (server/usage.ts, lib/plans.ts); left out by an older server.
  plans?: boolean;
  plan?: "free" | "plus" | "max";
  planFromCode?: boolean;
  store?: { plan: "plus" | "max"; product: string; until: number; renews: boolean } | null;
  keep?: boolean;
  monthMinutes?: number;
  extraMinutes?: number;
};
export type CodeKind = "max" | "unlimited" | "month" | "minutes60";

/**
 * Set while paid plans are on and this phone has neither Plus nor Max: new conversations aren't
 * kept (lib/saved.ts keepsTalks). Only in the iPhone app, where a plan can be bought (its StoreKit
 * bridge, lib/plans.ts); on the web and Android keeping works as before. Remembered from the
 * server's last answer, so it holds offline. Never set while plans are off.
 */
const KEEP_LOCKED = "talk.keep.locked";
function canBuy(): boolean {
  if (typeof window === "undefined" || !isNativeApp()) return false;
  const cap = (globalThis as { Capacitor?: { isNativePlatform?: () => boolean; Plugins?: { SimpaticoStore?: unknown } } }).Capacitor;
  return !!cap?.isNativePlatform?.() && !!cap.Plugins?.SimpaticoStore;
}
export function keepLocked(): boolean {
  try {
    return localStorage.getItem(KEEP_LOCKED) === "1" && canBuy();
  } catch {
    return false;
  }
}
function noteKeep(a: Allowance) {
  try {
    if (a.keep === false && canBuy()) localStorage.setItem(KEEP_LOCKED, "1");
    else localStorage.removeItem(KEEP_LOCKED);
  } catch {}
}
/** After a purchase: the server's newest answer. */
export function noteAllowance(a: Allowance) {
  noteKeep(a);
}

export async function getAllowance(): Promise<Allowance | null> {
  const id = deviceId();
  if (!id) return null;
  try {
    const r = await fetch(`/api/usage?device=${encodeURIComponent(id)}`, { cache: "no-store" });
    if (!r.ok) return null;
    const a = (await r.json()) as Allowance;
    noteKeep(a);
    return a;
  } catch {
    return null;
  }
}

/** A code on this phone: what it gave ("owner", "max", "unlimited", "month", "minutes60"), or null. */
export async function useCode(code: string): Promise<"owner" | CodeKind | null> {
  const id = deviceId();
  if (!id || !code.trim()) return null;
  try {
    const r = await fetch("/api/unlock", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device: id, code: code.trim() }) });
    return r.ok ? ((await r.json()) as { kind: "owner" | CodeKind }).kind : null;
  } catch {
    return null;
  }
}

/** The owner's phone: make a code for someone (how many phones may use it). */
export async function makeCode(kind: CodeKind, uses: number): Promise<string | null> {
  const id = deviceId();
  if (!id) return null;
  try {
    const r = await fetch("/api/codes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device: id, kind, uses }) });
    return r.ok ? ((await r.json()) as { code: string }).code : null;
  } catch {
    return null;
  }
}

export type MadeCode = { code: string; kind: CodeKind; max: number; used: number; created: number };
export async function listCodes(): Promise<MadeCode[]> {
  const id = deviceId();
  if (!id) return [];
  try {
    const r = await fetch(`/api/codes?device=${encodeURIComponent(id)}`, { cache: "no-store" });
    return r.ok ? ((await r.json()) as { codes: MadeCode[] }).codes : [];
  } catch {
    return [];
  }
}

/**
 * The owner's phone: the key that lets the server send notifications to the iPhone app
 * (server/apns.ts). Whether one is set; null if this phone isn't the owner's or it couldn't be asked.
 */
export async function pushKeySet(): Promise<boolean | null> {
  const id = deviceId();
  if (!id) return null;
  try {
    const r = await fetch(`/api/apns/key?device=${encodeURIComponent(id)}`, { cache: "no-store" });
    return r.ok ? ((await r.json()) as { configured: boolean }).configured : null;
  } catch {
    return null;
  }
}

export type PushKeyResult = "ok" | "untried" | "bad-key" | "rejected" | "failed";
/** Add or replace that key: its Key ID and the text of the .p8 file. It can't be read back. */
export async function setPushKey(keyId: string, p8: string): Promise<PushKeyResult> {
  const id = deviceId();
  if (!id) return "failed";
  try {
    const r = await fetch("/api/apns/key", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device: id, keyId: keyId.trim().toUpperCase(), p8 }) });
    const b = (await r.json().catch(() => ({}))) as { tried?: boolean; error?: string };
    if (r.ok) return b.tried ? "ok" : "untried";
    return b.error === "bad-key" || b.error === "rejected" ? b.error : "failed";
  } catch {
    return "failed";
  }
}

/** The link that puts a code on whoever opens it. */
export const codeLink = (code: string) => `${shareOrigin()}/?code=${encodeURIComponent(code)}`;

/** "1 January": when this month's free minutes come back, in the person's language. */
export function resetDay(at: number, locale?: string): string {
  try {
    return new Date(at).toLocaleDateString(locale, { day: "numeric", month: "long" });
  } catch {
    return new Date(at).toDateString();
  }
}
