// Crash reports and "Please update" (server/crash.ts): reports are checked field by field and cut
// to size, quoted text and codes are taken out of web errors, each phone is limited, every report
// is one `client_crash` line in the log, the app's are also kept on the data volume (the newest
// 500, 30 days) and grouped on the dashboard, and the update settings read from the environment.
// Run: npx tsx test/crash.test.ts
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

const DIR = mkdtempSync(join(tmpdir(), "crash-"));
process.env.DATA_DIR = DIR;
process.env.DIAG_FILE = "off";

const { cleanNative, cleanWeb, crashLine, crashRoute, RateLimit, appUpdateInfo, scrub, groupCrashes, storeCrash } = await import("../server/crash");
const { clientError, dashboard } = await import("../server/admin");
const { trim } = await import("../server/store");
const CRASHES = join(DIR, "crashes.jsonl");
const kept = () => (existsSync(CRASHES) ? readFileSync(CRASHES, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

type Handler = (req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse) => Promise<unknown>;
let ipN = 0;
const lines: string[] = [];
const realLog = console.log;
console.log = (...a: unknown[]) => void lines.push(a.map(String).join(" "));

async function call(fn: Handler, body: unknown, ip = `10.2.0.${ipN++}`, ua = "Mozilla/5.0 (iPhone) SimpaticoApp/1.0"): Promise<{ status: number; body: Record<string, unknown> }> {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const req = Readable.from([Buffer.from(raw)]) as unknown as import("node:http").IncomingMessage;
  (req as unknown as { headers: object }).headers = { "fly-client-ip": ip, "user-agent": ua };
  (req as unknown as { socket: object }).socket = {};
  let status = 0;
  let out = "";
  const res = {
    writeHead(s: number) {
      status = s;
      return res;
    },
    end(b?: string) {
      out = b ?? "";
    },
  } as unknown as import("node:http").ServerResponse;
  await fn(req, res);
  return { status, body: out ? JSON.parse(out) : {} };
}

const report = {
  v: 1,
  kind: "crash",
  app: "1.0",
  build: "42",
  os: "iPhone OS 18.1 (22B83)",
  model: "iPhone15,2",
  arch: "arm64e",
  tf: true,
  from: "2026-12-19T10:00:00Z",
  to: "2026-12-20T10:00:00Z",
  exc: { type: 1, code: 0, signal: 11, name: "NSRangeException", cls: "NSException" },
  reason: "Namespace SIGNAL, Code 11 Segmentation fault: 11",
  threads: 12,
  bins: [
    ["App", "9E8D7C6B-5A4F-3E2D-1C0B-A9F8E7D6C5B4"],
    ["UIKitCore", "11111111-2222-3333-4444-555555555555"],
  ],
  frames: [
    [0, 123456, 4295090000],
    [1, 99, 6800000000],
  ],
  id: "0f8fad5b-d9cb-469f-a165-70867728950e",
};

try {
  // ---- Native reports: checked field by field
  {
    const r = cleanNative(report)!;
    assert.equal(r.kind, "crash");
    assert.equal(r.platform, "ios");
    assert.equal(r.build, "42");
    assert.equal(r.model, "iPhone15,2");
    assert.deepEqual(r.exc, { type: 1, code: 0, signal: 11, name: "NSRangeException", cls: "NSException" });
    assert.equal((r.frames as unknown[]).length, 2);
    assert.equal(r.id, undefined, "the phone's random ID is for limiting only, not logged");
    // Unknown kinds, and things that aren't reports at all.
    for (const bad of [null, [], "crash", {}, { kind: "nope" }, { kind: "__proto__" }]) assert.equal(cleanNative(bad), null, JSON.stringify(bad));
    // Fields that aren't ours, or don't look right, don't ride along.
    const r2 = cleanNative({
      kind: "hang",
      secs: 3.25,
      text: "hello, this was said in a call",
      app: "1.0<script>",
      model: "x".repeat(100),
      reason: "bad\u0000\u00e9 reason",
      bins: [["App", "not-a-uuid"], ["Weird/../Name", "9E8D7C6B-5A4F-3E2D-1C0B-A9F8E7D6C5B4"]],
      frames: [[5, 1, 1], [0, -1, 1], [0, 1.5, 1], "x", [1, 10, 20], [0, 7]],
      exc: { name: "Has \"quotes\"", type: "11" },
    })!;
    assert.equal(r2.text, undefined);
    assert.equal(r2.app, undefined);
    assert.equal(r2.model, undefined);
    assert.equal(r2.reason, "bad reason");
    assert.equal(r2.secs, 3.25);
    assert.equal(r2.exc, undefined);
    assert.deepEqual(r2.bins, [["App", ""], ["?", "9E8D7C6B-5A4F-3E2D-1C0B-A9F8E7D6C5B4"]]);
    assert.deepEqual(r2.frames, [[1, 10, 20], [0, 7, 0]], "frames pointing at no binary, or not whole numbers, are dropped");
    // Too many frames: cut.
    const many = cleanNative({ kind: "crash", bins: [["App", ""]], frames: Array.from({ length: 500 }, (_, i) => [0, i, i]) })!;
    assert.equal((many.frames as unknown[]).length, 80);
  }

  // ---- Web errors: no quoted text, no codes, no query strings
  {
    assert.equal(scrub('SyntaxError: Unexpected token \'H\', "Hello my friend" is not valid JSON', 300), "SyntaxError: Unexpected token 'H', \"…\" is not valid JSON");
    assert.equal(scrub("at https://simpaticocalls.com/r/abc123?code=SECRET#x:1:2", 300), "at https://simpaticocalls.com/r/…");
    assert.equal(scrub(`'${"a".repeat(60)}'`, 300), "'…'");
    assert.equal(scrub("Cannot read properties of undefined (reading 'foo')", 300), "Cannot read properties of undefined (reading 'foo')");
    const w = cleanWeb({ message: "x".repeat(1000), stack: "s".repeat(5000), path: "/r/abc123", tapped: "btn.primary (2 s before)", extra: 1 }, "iOS Safari")!;
    assert.equal((w.message as string).length, 300);
    assert.equal((w.stack as string).length, 1500);
    assert.equal(w.path, "/r/…");
    assert.equal(w.extra, undefined);
    assert.equal(cleanWeb({ stack: "no message" }, "?"), null);
  }

  // ---- One line, never too long
  {
    const big = cleanNative({ kind: "crash", bins: [["App", "9E8D7C6B-5A4F-3E2D-1C0B-A9F8E7D6C5B4"]], frames: Array.from({ length: 80 }, () => [0, 9_007_199_254_740_991, 9_007_199_254_740_991]) })!;
    const line = crashLine({ ...big, reason: "r".repeat(300), os: "o".repeat(48) });
    assert.ok(line.startsWith("client_crash {"));
    assert.ok(!line.includes("\n"));
    assert.ok(line.length <= 12 * 1024, `line is ${line.length}`);
    const back = JSON.parse(line.slice("client_crash ".length));
    assert.equal(back.kind, "crash");
    assert.ok(back.ts);
  }

  // ---- Rate limits
  {
    const rl = new RateLimit(3, 1000);
    assert.equal(rl.over(["a"], 0), false);
    assert.equal(rl.over(["a"], 1), false);
    assert.equal(rl.over(["a"], 2), false);
    assert.equal(rl.over(["a"], 3), true, "the fourth in the window");
    assert.equal(rl.over(["b"], 3), false, "another phone is not held back");
    assert.equal(rl.over(["a"], 1001), false, "the window moves on");
    // Two keys (address and the app's ID): either one over the limit is enough.
    const two = new RateLimit(2, 1000);
    assert.equal(two.over(["ip:1", "id:x"], 0), false);
    assert.equal(two.over(["ip:2", "id:x"], 0), false);
    assert.equal(two.over(["ip:3", "id:x"], 0), true, "same app, new address");
  }

  // ---- The route: logged as one line, limited per phone, nothing written to disk
  {
    lines.length = 0;
    const ok = await call(crashRoute, report, "10.9.9.1");
    assert.equal(ok.status, 201);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^client_crash \{.*"kind":"crash".*"build":"42"/);
    assert.ok(!lines[0].includes(report.id), "the random ID isn't logged");
    assert.equal((await call(crashRoute, { kind: "nope" })).status, 400);
    assert.equal((await call(crashRoute, "not json")).status, 400);
    assert.equal((await call(crashRoute, { ...report, bins: [["App", "x".repeat(60_000)]] })).status, 413);
    // 30 an hour from one phone (by address)...
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await call(crashRoute, { ...report, id: undefined }, "10.9.9.2")).status;
    assert.equal(last, 429);
    // ...and by the app's own ID, from any address.
    const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    for (let i = 0; i < 30; i++) assert.equal((await call(crashRoute, { ...report, id }, `10.8.${i}.1`)).status, 201);
    assert.equal((await call(crashRoute, { ...report, id }, "10.8.200.1")).status, 429);
    // Every report taken is also kept on the data volume, checked and scrubbed the same way.
    const onDisk = kept();
    assert.equal(onDisk.length, 61, "1 + 30 + 30 taken");
    assert.equal(onDisk[0].kind, "crash");
    assert.equal(onDisk[0].build, "42");
    assert.ok(onDisk[0].ts);
    assert.ok(!readFileSync(CRASHES, "utf8").includes(report.id), "the random ID isn't kept either");
    assert.ok(!existsSync(join(DIR, "errors.jsonl")), "app reports don't go to the web errors list");
  }

  // ---- Web errors through /api/client-error: a line too, and the dashboard as before
  {
    lines.length = 0;
    const r = await call(clientError, { message: 'JSON.parse: "secret words" bad', stack: "at x (https://a.b/c.js?d=1:1:1)", path: "/r/zzz999" }, "10.7.0.1", "Mozilla/5.0 (iPhone) Safari/604.1");
    assert.equal(r.status, 201);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^client_crash \{.*"kind":"web"/);
    assert.ok(!lines[0].includes("secret") && !lines[0].includes("zzz999") && !lines[0].includes("d=1"), lines[0]);
    assert.ok(existsSync(join(DIR, "errors.jsonl")), "still on the dashboard");
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await call(clientError, { message: `e${i}` }, "10.7.0.2")).status;
    assert.equal(last, 429);
  }

  // ---- Kept small: the newest 500, none older than 30 days
  {
    const day = 86_400_000;
    const now = Date.now();
    const lines = Array.from({ length: 520 }, (_, i) => JSON.stringify({ ts: new Date(now - (520 - i) * 1000).toISOString(), kind: "hang", n: i }));
    lines.unshift(JSON.stringify({ ts: new Date(now - 40 * day).toISOString(), kind: "crash", old: true }));
    writeFileSync(CRASHES, lines.join("\n") + "\n");
    trim("crashes", 500, 30 * day, now);
    const left = kept();
    assert.equal(left.length, 500);
    assert.equal(left[0].n, 20, "the oldest go first");
    assert.equal(left[499].n, 519);
    assert.ok(!left.some((r) => r.old), "older than 30 days: gone");
    trim("crashes", 500, 30 * day, now + 31 * day);
    assert.equal(kept().length, 0, "all of them, a month later");
    // A new report after that: the file starts again.
    storeCrash(cleanNative(report)!);
    assert.equal(kept().length, 1);
  }

  // ---- Grouped by kind, build and top frame, with a count; on the dashboard
  {
    const now = Date.parse("2026-12-20T12:00:00Z");
    const at = (h: number) => new Date(now - h * 3_600_000).toISOString();
    const base = { kind: "crash", build: "42", app: "1.0", bins: report.bins, frames: report.frames, exc: { signal: 11 }, reason: "SIGSEGV" };
    const g = groupCrashes(
      [
        { ...base, ts: at(1), os: "iPhone OS 18.1", model: "iPhone15,2" },
        { ...base, ts: at(5), os: "iPhone OS 17.6", model: "iPhone12,1" },
        { ...base, ts: at(3), build: "43" },
        { ...base, ts: at(2), frames: [[1, 99, 1], [0, 5, 2]] },
        { kind: "webview", build: "42", ts: at(1), fg: true },
        { ...base, ts: at(24 * 40) },
      ],
      now,
    );
    assert.equal(g.length, 4, JSON.stringify(g.map((x) => [x.kind, x.build, x.top])));
    assert.equal(g[0].count, 2);
    assert.equal(g[0].top, "App +0x1e240");
    assert.equal(g[0].last, at(1));
    assert.equal(g[0].first, at(5));
    assert.deepEqual(g[0].models, ["iPhone15,2", "iPhone12,1"]);
    assert.equal(g[0].what, "signal 11 · SIGSEGV");
    const apple = g.find((x) => x.top.startsWith("UIKitCore"))!;
    assert.equal(apple.inApp, "App +0x5", "the first frame in the app's own code is shown too");
    assert.equal(g.find((x) => x.kind === "webview")!.top, "?");

    // The dashboard lists the groups kept on disk.
    for (let i = 0; i < 3; i++) storeCrash(cleanNative({ ...report, kind: "hang", secs: 4 })!);
    process.env.ADMIN_TOKEN = "test-token";
    let html = "";
    let status = 0;
    const res = {
      writeHead(s: number) {
        status = s;
      },
      end(b?: string) {
        html = b ?? "";
      },
    } as unknown as import("node:http").ServerResponse;
    dashboard("test-token", res);
    assert.equal(status, 200);
    assert.match(html, /iPhone app crash reports/);
    assert.match(html, /<td><b>3<\/b><\/td><td>hang<\/td><td>42 /, "three hangs of build 42, one row");
    assert.match(html, /<td><b>1<\/b><\/td><td>crash<\/td>/);
    assert.match(html, /App \+0x1e240/);
    assert.match(html, /client_crash \{/, "the latest report, ready to symbolicate");
    dashboard("wrong", res);
    assert.equal(status, 404);
  }

  // ---- "Please update" settings
  {
    assert.deepEqual(appUpdateInfo({}), { min: null, soft: null, store: "itms-beta://" });
    assert.deepEqual(appUpdateInfo({ MIN_APP_BUILD: "12", SOFT_APP_BUILD: " 15 ", APP_STORE_ID: "6739012345" }), { min: 12, soft: 15, store: "https://apps.apple.com/app/id6739012345" });
    assert.deepEqual(appUpdateInfo({ MIN_APP_BUILD: "twelve", SOFT_APP_BUILD: "-3", APP_STORE_ID: "id123" }), { min: null, soft: null, store: "itms-beta://" });
    assert.deepEqual(appUpdateInfo({ MIN_APP_BUILD: "" }), { min: null, soft: null, store: "itms-beta://" });
  }

  console.log = realLog;
  console.log("crash reports: all good");
} catch (e) {
  console.log = realLog;
  throw e;
}
