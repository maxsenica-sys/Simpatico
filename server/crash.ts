import type { IncomingMessage, ServerResponse } from "node:http";
import { append, recent, trim } from "./store";

/**
 * Crash reports, kept in our own server's log only (no outside crash service):
 *  - the iPhone app's: what iOS tells the app about its own crashes, hangs and heavy CPU or disk
 *    use, usually at its next start (MetricKit; mobile/ios/App/App/CrashReports.swift), and the
 *    web view's page being stopped by iOS ("webview");
 *  - the web app's: uncaught errors, unhandled promise rejections and screens that crashed
 *    (lib/errors.ts, through /api/client-error in server/admin.ts).
 * Each one becomes a single line, `client_crash {...}`, so `fly logs | grep client_crash` finds
 * them. The host keeps its log for minutes only, so the app's reports are also kept on the data
 * volume (crashes.jsonl: the newest 500, none older than 30 days) and grouped on the dashboard
 * (/admin, "iPhone app crash reports"); the web app's are on its "Client errors" list as before.
 * A report carries the app's version, the phone's model and iOS version and code addresses; never
 * anything said, typed or shown in a conversation, and the fields below are checked one by one so
 * nothing else can ride along.
 */

/** What iOS reports (MetricKit), and the web view's page process ending. */
const NATIVE_KINDS = new Set(["crash", "hang", "cpu", "disk", "launch", "webview"]);
const MAX_BODY = 48 * 1024;
const MAX_FRAMES = 80;
const MAX_BINARIES = 40;
/** A line in the log, at most (frames are dropped from the end to fit). */
const MAX_LINE = 12 * 1024;

const SAFE = /^[\w .,:()+\-]*$/;
const text = (v: unknown, max: number, re = SAFE): string | undefined => (typeof v === "string" && v.length <= max && re.test(v) && v.trim() ? v.trim() : undefined);
const int = (v: unknown, max = Number.MAX_SAFE_INTEGER): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max ? v : undefined);
const signedInt = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) ? v : undefined);
const amount = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e12 ? Math.round(v * 1000) / 1000 : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
/** Printable ASCII only, cut to size (iOS's termination reasons are plain English and codes). */
const printable = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const s = v.replace(/[^\x20-\x7e]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  return s || undefined;
};

/**
 * Lines of text that may come from a page (error messages and stacks): quoted text is replaced
 * (an error can quote the data it choked on, e.g. JSON.parse), and addresses lose their query and
 * fragment (codes and room links), so only the shape of the error is kept.
 */
export function scrub(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v
    .slice(0, max * 2)
    .replace(/"[^"\n]{0,400}"/g, '"…"')
    .replace(/'[^'\n]{41,400}'/g, "'…'")
    .replace(/((?:https?|wss?|capacitor):\/\/[^\s?#)]*)[?#][^\s)]*/g, "$1")
    .replace(/\/r\/[A-Za-z0-9]{6,12}\b/g, "/r/…")
    .slice(0, max)
    .trim();
  return s || undefined;
}

/** A report from the iPhone app, checked field by field; null if it isn't one. */
export function cleanNative(b: unknown): Record<string, unknown> | null {
  if (!b || typeof b !== "object" || Array.isArray(b)) return null;
  const r = b as Record<string, unknown>;
  const kind = typeof r.kind === "string" && NATIVE_KINDS.has(r.kind) ? r.kind : null;
  if (!kind) return null;
  const out: Record<string, unknown> = { kind, platform: "ios" };
  out.app = text(r.app, 20, /^[\w.\-]+$/);
  out.build = text(r.build, 20, /^[\w.\-]+$/);
  out.os = text(r.os, 48);
  out.model = text(r.model, 32);
  out.arch = text(r.arch, 16, /^\w+$/);
  out.tf = bool(r.tf);
  out.from = text(r.from, 32, /^[\d\-T:.Z+]+$/);
  out.to = text(r.to, 32, /^[\d\-T:.Z+]+$/);
  if (r.exc && typeof r.exc === "object" && !Array.isArray(r.exc)) {
    const e = r.exc as Record<string, unknown>;
    const exc = {
      type: signedInt(e.type),
      code: signedInt(e.code),
      signal: signedInt(e.signal),
      name: text(e.name, 80, /^[\w.:$<> \-]+$/),
      cls: text(e.cls, 80, /^[\w.:$<> \-]+$/),
    };
    if (Object.values(exc).some((x) => x !== undefined)) out.exc = exc;
  }
  out.reason = printable(r.reason, 300);
  out.secs = amount(r.secs);
  out.cpu = amount(r.cpu);
  out.writes = amount(r.writes);
  out.fg = bool(r.fg);
  out.call = bool(r.call);
  out.threads = int(r.threads, 10_000);
  // The stack: binaries once ([name, UUID]), then frames ([binary index, offset in its code, address]).
  const bins: [string, string][] = [];
  if (Array.isArray(r.bins)) {
    for (const x of r.bins.slice(0, MAX_BINARIES)) {
      const name = Array.isArray(x) ? text(x[0], 80, /^[\w.+\- ]+$/) : undefined;
      const uuid = Array.isArray(x) ? text(x[1], 36, /^[0-9A-Fa-f\-]{32,36}$/) : undefined;
      bins.push([name ?? "?", uuid ?? ""]);
    }
  }
  const frames: [number, number, number][] = [];
  if (Array.isArray(r.frames)) {
    for (const f of r.frames.slice(0, MAX_FRAMES)) {
      if (!Array.isArray(f)) continue;
      const i = int(f[0], bins.length - 1);
      const off = int(f[1]);
      const addr = int(f[2]) ?? 0;
      if (i === undefined || off === undefined) continue;
      frames.push([i, off, addr]);
    }
  }
  if (bins.length) out.bins = bins;
  if (frames.length) out.frames = frames;
  return dropEmpty(out);
}

/** An error from the web app (lib/errors.ts), checked and cut to size; null if it isn't one. */
export function cleanWeb(b: unknown, device: string): Record<string, unknown> | null {
  if (!b || typeof b !== "object" || Array.isArray(b)) return null;
  const r = b as Record<string, unknown>;
  const message = scrub(r.message, 300);
  if (!message) return null;
  return dropEmpty({
    kind: "web",
    message,
    stack: scrub(r.stack, 1500),
    path: scrub(r.path, 80),
    tapped: printable(r.tapped, 80),
    device,
  });
}

function dropEmpty(o: Record<string, unknown>): Record<string, unknown> {
  for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
  return o;
}

/** The log line, never longer than MAX_LINE (the stack's deepest frames go first). */
export function crashLine(rec: Record<string, unknown>): string {
  const full: Record<string, unknown> = { ts: new Date().toISOString(), ...rec };
  let line = `client_crash ${JSON.stringify(full)}`;
  const frames = Array.isArray(full.frames) ? [...(full.frames as unknown[])] : null;
  while (line.length > MAX_LINE && frames?.length) {
    frames.splice(Math.max(1, Math.floor(frames.length * 0.75)));
    if (frames.length === 1) frames.length = 0;
    line = `client_crash ${JSON.stringify({ ...full, frames, cut: true })}`;
  }
  if (line.length > MAX_LINE) line = `client_crash ${JSON.stringify({ ts: full.ts, kind: full.kind, cut: true })}`;
  return line;
}

/**
 * At most `max` reports per key in `windowMs`. Keys are the phone's address and, for the app,
 * the random ID it makes up for its reports (not linked to anything else).
 */
export class RateLimit {
  private hits = new Map<string, number[]>();
  constructor(
    private max: number,
    private windowMs: number,
  ) {}
  /** True if this one is over the limit (it is not counted then). */
  over(keys: string[], now = Date.now()): boolean {
    const recent = keys.map((k) => (this.hits.get(k) ?? []).filter((t) => now - t < this.windowMs));
    if (recent.some((r) => r.length >= this.max)) return true;
    keys.forEach((k, i) => this.hits.set(k, [...recent[i], now]));
    if (this.hits.size > 20_000) for (const [k, v] of this.hits) if (!v.some((t) => now - t < this.windowMs)) this.hits.delete(k);
    return false;
  }
}

/** Per phone: 30 an hour (a phone may bring several from the days it was offline). */
const perPhone = new RateLimit(30, 3_600_000);
/** All phones together: a flood never fills the log. */
const everyone = new RateLimit(600, 600_000);

export function clientIp(req: IncomingMessage): string {
  return String(req.headers["fly-client-ip"] ?? req.socket?.remoteAddress ?? "?");
}

/** Whether this phone (or everyone together) has sent too many reports lately. */
export function crashLimited(req: IncomingMessage, id?: unknown): boolean {
  const keys = [`ip:${clientIp(req)}`];
  if (typeof id === "string" && /^[0-9A-Fa-f\-]{16,40}$/.test(id)) keys.push(`id:${id.toLowerCase()}`);
  return perPhone.over(keys) || everyone.over(["all"]);
}

/** POST /api/diag/crash: one report from the iPhone app (CrashReports.swift). */
export async function crashRoute(req: IncomingMessage, res: ServerResponse) {
  const b = await readBody(req, MAX_BODY);
  if (b === "too-big") return send(res, 413, { error: "too-big" });
  const rec = cleanNative(b);
  if (!rec) return send(res, 400, { error: "bad-request" });
  // Over the limit: the app keeps the report and tries again at a later start.
  if (crashLimited(req, (b as Record<string, unknown>).id)) return send(res, 429, { error: "slow-down" });
  console.log(crashLine(rec));
  storeCrash(rec);
  send(res, 201, { ok: true });
}

/** Kept on the data volume: the newest CRASHES_KEPT, none older than CRASHES_DAYS. */
export const CRASHES_KEPT = 500;
export const CRASHES_DAYS = 30;
let stored = 0;

/** One report into crashes.jsonl; the file is cut back to size now and then (and on the first). */
export function storeCrash(rec: Record<string, unknown>) {
  const line = JSON.parse(crashLine(rec).slice("client_crash ".length)) as Record<string, unknown>;
  delete line.ts;
  append("crashes", line);
  if (stored++ % 20 === 0) trim("crashes", CRASHES_KEPT, CRASHES_DAYS * 86_400_000);
}

/** A crash report's first frame, as "binary +0xoffset" ("?" without a stack). */
function frameName(r: Record<string, unknown>, which: "top" | "app"): string | undefined {
  const bins = Array.isArray(r.bins) ? (r.bins as [string, string][]) : [];
  const frames = Array.isArray(r.frames) ? (r.frames as [number, number, number][]) : [];
  const f = which === "top" ? frames[0] : frames.find(([i]) => bins[i]?.[0] === "App");
  return f ? `${bins[f[0]]?.[0] ?? "?"} +0x${Number(f[1]).toString(16)}` : undefined;
}

export type CrashGroup = {
  kind: string;
  build: string;
  app: string;
  top: string;
  /** The first frame in the app's own code (the most telling one when the top is Apple's). */
  inApp?: string;
  what?: string;
  count: number;
  first: string;
  last: string;
  systems: string[];
  models: string[];
  /** The newest report of the group, whole (for scripts/symbolicate-crash.mjs). */
  latest: Record<string, unknown>;
};

/** Reports (newest first) grouped by kind, build and top frame, the most frequent first. */
export function groupCrashes(records: Record<string, unknown>[], now = Date.now()): CrashGroup[] {
  const groups = new Map<string, CrashGroup>();
  for (const r of records) {
    const ts = String(r.ts ?? "");
    if (now - Date.parse(ts) > CRASHES_DAYS * 86_400_000) continue;
    const kind = String(r.kind ?? "?");
    const build = String(r.build ?? "?");
    const top = frameName(r, "top") ?? "?";
    const key = `${kind}|${build}|${top}`;
    let g = groups.get(key);
    if (!g) {
      const exc = r.exc as Record<string, unknown> | undefined;
      const what = [exc?.name, exc?.signal !== undefined ? `signal ${exc.signal}` : undefined, r.reason, r.secs !== undefined ? `${r.secs} s` : undefined]
        .filter((x) => x !== undefined && x !== "")
        .join(" · ");
      g = { kind, build, app: String(r.app ?? "?"), top, inApp: frameName(r, "app"), what: what || undefined, count: 0, first: ts, last: ts, systems: [], models: [], latest: r };
      groups.set(key, g);
    }
    g.count++;
    if (ts < g.first) g.first = ts;
    if (ts > g.last) g.last = ts;
    for (const [list, v] of [[g.systems, r.os], [g.models, r.model]] as const) if (typeof v === "string" && !list.includes(v) && list.length < 6) list.push(v);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count || (a.last < b.last ? 1 : -1));
}

/** The groups the dashboard shows. */
export function crashGroups(): CrashGroup[] {
  return groupCrashes(recent("crashes", CRASHES_KEPT));
}

function readBody(req: IncomingMessage, limit: number): Promise<unknown> {
  return new Promise((resolve) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        resolve("too-big");
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolve(null);
      }
    });
    req.on("error", () => resolve(null));
  });
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(body));
}

/**
 * "Please update" (components/AppUpdate.tsx), for the iPhone app only:
 *   MIN_APP_BUILD   builds below it show a full screen "Update Simpatico" (it can't be closed);
 *   SOFT_APP_BUILD  builds below it show a small banner, at most once a day;
 *   APP_STORE_ID    the app's Apple ID (numbers): the button opens its App Store page. Without
 *                   it, the TestFlight app.
 * Unset (or not a number) means nothing is shown.
 */
export function appUpdateInfo(env: Record<string, string | undefined> = process.env): { min: number | null; soft: number | null; store: string } {
  const build = (v: string | undefined) => (v && /^\d{1,9}$/.test(v.trim()) ? Number(v.trim()) : null);
  const id = env.APP_STORE_ID?.trim();
  return { min: build(env.MIN_APP_BUILD), soft: build(env.SOFT_APP_BUILD), store: id && /^\d{5,15}$/.test(id) ? `https://apps.apple.com/app/id${id}` : "itms-beta://" };
}

/** GET /api/app/update */
export function appUpdateRoute(res: ServerResponse) {
  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" });
  res.end(JSON.stringify(appUpdateInfo()));
}
