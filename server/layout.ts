import type { IncomingMessage, ServerResponse } from "node:http";
import { readJson } from "./admin";
import { crashLimited } from "./crash";
import { log } from "./log";
import { device } from "./store";

/**
 * What the iPhone app's layout guard measured (lib/layoutGuard.ts): the phone told the page that
 * its status bar and home bar take up no room, or something else about the page's size was off.
 * Numbers and a few fixed words only; nothing a person typed or said can be in it, and anything
 * that isn't one of the fields below is dropped.
 */
const FLAGS = new Set(["zoom", "wide", "width", "font"]);
const num = (v: unknown, max: number) => (typeof v === "number" && Number.isFinite(v) && v >= -1 && v <= max ? Math.round(v * 100) / 100 : undefined);
const nums = (v: unknown, n: number, max: number) =>
  Array.isArray(v) && v.length === n && v.every((x) => num(x, max) !== undefined) ? v.map((x) => num(x, max)!) : undefined;
const yes = (v: unknown) => (typeof v === "boolean" ? v : undefined);

export function cleanLayout(b: Record<string, unknown> | null, ua: string | undefined): Record<string, unknown> | null {
  if (!b || typeof b.k !== "string" || !/^\d{2,4}x\d{2,4}[PL]$/.test(b.k)) return null;
  const env = nums(b.env, 4, 400);
  if (!env) return null;
  const os = ua?.match(/OS (\d{1,2}_\d{1,2})/)?.[1];
  const rec: Record<string, unknown> = {
    screen: b.k,
    env,
    used: nums(b.used, 4, 400),
    from: b.from === "memory" || b.from === "table" ? b.from : undefined,
    ok: yes(b.ok),
    healed: yes(b.healed),
    only: yes(b.only),
    after: num(b.after, 1e6),
    boot: num(b.boot, 1e7),
    good: num(b.good, 1e7),
    inner: nums(b.inner, 2, 5000),
    vv: nums(b.vv, 4, 5000),
    dpr: num(b.dpr, 10),
    font: num(b.font, 100),
    fit: yes(b.fit),
    hidden: yes(b.hidden),
    bg: yes(b.bg),
    heals: num(b.heals, 10),
    at: typeof b.at === "string" && /^[A-Za-z]{1,12}$/.test(b.at) ? b.at : undefined,
    flags: Array.isArray(b.flags) ? b.flags.filter((f): f is string => typeof f === "string" && FLAGS.has(f)) : undefined,
    device: device(ua),
    os,
  };
  for (const k of Object.keys(rec)) if (rec[k] === undefined) delete rec[k];
  return rec;
}

/** POST /api/client-layout: one note from the layout guard. */
export async function layoutRoute(req: IncomingMessage, res: ServerResponse) {
  const rec = cleanLayout(await readJson(req, 2048), req.headers["user-agent"]);
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  };
  if (!rec) return send(400, { error: "bad-request" });
  if (crashLimited(req)) return send(429, { error: "slow-down" });
  log("client_layout", rec);
  send(201, { ok: true });
}
