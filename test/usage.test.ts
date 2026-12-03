export {};
// Free minutes (server/usage.ts): trial, monthly allowance, grace, reset, owner's code.
process.env.DATA_DIR = process.env.DATA_DIR ?? "/tmp/simpatico-usage-test";
process.env.UNLOCK_CODE = "owner-code-123";
const { allowance, mayStart, useSeconds, unlock, resetUsageForTests, FREE_MINUTES, TRIAL_DAYS, GRACE_MINUTES } = await import("../server/usage");
const ok = (c: unknown, m: string) => {
  if (!c) {
    console.error("✗ " + m);
    process.exit(1);
  }
  console.log("✓ " + m);
};
const DAY = 86_400_000;
resetUsageForTests();
const t0 = Date.UTC(2026, 11, 3, 10);
const dev = "test-device-0000000001";
ok(mayStart(dev, t0) && allowance(dev, t0).trialDaysLeft === TRIAL_DAYS, "a new phone starts with the free trial");
const out = { at: null as number | null };
ok(useSeconds(dev, 3 * 3600, out, t0 + DAY) === "ok" && allowance(dev, t0 + DAY).minutesLeft === FREE_MINUTES, "during the trial nothing is counted");
const after = t0 + (TRIAL_DAYS + 1) * DAY; // still December? trial ends 18 Dec
ok(allowance(dev, after).trialDaysLeft === 0 && mayStart(dev, after), "after the trial: free minutes");
ok(useSeconds(dev, (FREE_MINUTES - 5) * 60, out, after) === "ok" && allowance(dev, after).minutesLeft === 5, "minutes are counted");
ok(useSeconds(dev, 5 * 60, out, after) === "out" && !mayStart(dev, after), "used up: the conversation may finish, the next can't start");
ok(useSeconds(dev, 60, out, after + (GRACE_MINUTES - 1) * 60_000) === "out", "within the grace it carries on");
ok(useSeconds(dev, 60, out, after + (GRACE_MINUTES + 1) * 60_000) === "stop", "past the grace it ends");
const jan = Date.UTC(2027, 0, 1, 1);
ok(mayStart(dev, jan) && allowance(dev, jan).minutesLeft === FREE_MINUTES, "a new month brings the minutes back");
ok(!unlock(dev, "wrong") && unlock(dev, "owner-code-123") && allowance(dev, jan).unlimited, "the owner's code lifts the limit, a wrong one doesn't");
ok(useSeconds(dev, 99 * 3600, { at: null }, jan) === "ok" && mayStart(dev, jan), "unlimited phones are never stopped");
ok(mayStart(undefined), "an older app without an id isn't blocked");
console.log("free minutes: all passed");
