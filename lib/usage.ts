"use client";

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

export type Allowance = { unlimited: boolean; trialDaysLeft: number; freeMinutes: number; minutesLeft: number; resetAt: number };

export async function getAllowance(): Promise<Allowance | null> {
  const id = deviceId();
  if (!id) return null;
  try {
    const r = await fetch(`/api/usage?device=${encodeURIComponent(id)}`, { cache: "no-store" });
    return r.ok ? ((await r.json()) as Allowance) : null;
  } catch {
    return null;
  }
}

/** A code that lifts the limit on this phone (the owner's, or a promotion). */
export async function useCode(code: string): Promise<boolean> {
  const id = deviceId();
  if (!id || !code.trim()) return false;
  try {
    const r = await fetch("/api/unlock", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device: id, code: code.trim() }) });
    return r.ok;
  } catch {
    return false;
  }
}

/** "1 January": when this month's free minutes come back, in the person's language. */
export function resetDay(at: number, locale?: string): string {
  try {
    return new Date(at).toLocaleDateString(locale, { day: "numeric", month: "long" });
  } catch {
    return new Date(at).toDateString();
  }
}
