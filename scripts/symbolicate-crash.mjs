// Turns an iPhone app crash report (a `client_crash` line in the server's log, server/crash.ts)
// back into function names and lines, with the debug symbols (dSYMs) of the build that crashed.
// Runs on a Mac (it uses Xcode's atos and dwarfdump).
//
// 1. Find the report:   flyctl logs -a talk-calls | grep client_crash
//    (or paste the line from the dashboard's log view into a file). Note its "build".
// 2. Get that build's dSYMs: GitHub > Actions > "iPhone build to TestFlight" > the run for that
//    build > Artifacts > dSYMs-<version>-build-<build> (kept 90 days). Unzip it.
// 3. node scripts/symbolicate-crash.mjs <unzipped dSYMs folder> <file with the line>
//    (or pipe the line in: pbpaste | node scripts/symbolicate-crash.mjs ~/Downloads/dSYMs -)
//
// Frames in the app itself (and Capacitor's code inside it) get names; frames in Apple's own code
// (UIKit, WebKit...) keep their binary name and offset, which is usually enough to see where.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const [dsymDir, input = "-"] = process.argv.slice(2);
if (!dsymDir) {
  console.error("Usage: node scripts/symbolicate-crash.mjs <dSYMs folder> [report file | -]");
  process.exit(1);
}

const raw = readFileSync(input === "-" ? 0 : input, "utf8");
const at = raw.indexOf("client_crash ");
const json = at >= 0 ? raw.slice(at + "client_crash ".length) : raw;
let report;
try {
  report = JSON.parse(json.slice(json.indexOf("{"), json.lastIndexOf("}") + 1));
} catch {
  console.error("No client_crash report found in the input.");
  process.exit(1);
}

// Every dSYM in the folder, by the UUID of the code it describes.
const byUuid = new Map();
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (name.endsWith(".dSYM")) {
      const out = execFileSync("dwarfdump", ["--uuid", p], { encoding: "utf8" });
      for (const m of out.matchAll(/UUID: ([0-9A-F-]+) \((\w+)\) (.+)$/gim)) byUuid.set(m[1].toUpperCase(), { arch: m[2], file: m[3].trim() });
    } else if (statSync(p).isDirectory()) walk(p);
  }
};
walk(dsymDir);

const { kind, app, build, os, model, exc, reason, secs, from, to } = report;
console.log(`${kind} · Simpatico ${app ?? "?"} (${build ?? "?"}) · ${os ?? "?"} · ${model ?? "?"} · ${from ?? ""}${to && to !== from ? ` to ${to}` : ""}`);
if (exc) console.log(`exception: ${JSON.stringify(exc)}`);
if (reason) console.log(`reason: ${reason}`);
if (secs) console.log(`seconds: ${secs}`);
if (!report.frames?.length) {
  console.log("(no stack in this report)");
  process.exit(0);
}

// Look the frames up, one atos run per binary. The address the binary was loaded at is the
// frame's address minus its offset into the binary's code.
const bins = report.bins ?? [];
const names = new Map();
const perBin = new Map();
report.frames.forEach(([i, off, addr], n) => {
  if (!perBin.has(i)) perBin.set(i, []);
  perBin.get(i).push({ n, off: BigInt(off), addr: BigInt(addr) });
});
for (const [i, frames] of perBin) {
  const dsym = byUuid.get(String(bins[i]?.[1] ?? "").toUpperCase());
  if (!dsym) continue;
  // An address of 0 (not given): the app's own code is loaded at 0x100000000 in its own terms.
  const base = frames[0].addr ? frames[0].addr - frames[0].off : 0x100000000n;
  const addrs = frames.map((f) => `0x${(f.addr || base + f.off).toString(16)}`);
  const out = execFileSync("atos", ["-o", dsym.file, "-arch", dsym.arch, "-l", `0x${base.toString(16)}`, ...addrs], { encoding: "utf8" }).trim().split("\n");
  frames.forEach((f, k) => names.set(f.n, out[k]));
}

report.frames.forEach(([i, off], n) => {
  const bin = bins[i]?.[0] ?? "?";
  console.log(`${String(n).padStart(3)}  ${bin.padEnd(28)} ${names.get(n) ?? `+ 0x${BigInt(off).toString(16)}`}`);
});
const missing = [...new Set([...perBin.keys()].filter((i) => !byUuid.has(String(bins[i]?.[1] ?? "").toUpperCase())).map((i) => bins[i]?.[0]))];
if (missing.length) console.log(`\nNo symbols here for: ${missing.join(", ")} (Apple's own code, or a different build's dSYMs).`);
