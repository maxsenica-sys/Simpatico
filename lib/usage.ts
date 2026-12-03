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

export type Allowance = { unlimited: boolean; owner: boolean; until: number; trialDaysLeft: number; freeMinutes: number; minutesLeft: number; resetAt: number };
export type CodeKind = "unlimited" | "month" | "minutes60";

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

/** A code on this phone: what it gave ("owner", "unlimited", "month", "minutes60"), or null. */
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

/** The link that puts a code on whoever opens it. */
export const codeLink = (code: string) => `${location.origin}/?code=${encodeURIComponent(code)}`;

/** "1 January": when this month's free minutes come back, in the person's language. */
export function resetDay(at: number, locale?: string): string {
  try {
    return new Date(at).toLocaleDateString(locale, { day: "numeric", month: "long" });
  } catch {
    return new Date(at).toDateString();
  }
}
