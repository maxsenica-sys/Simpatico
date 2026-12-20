export {};
// Free minutes (server/usage.ts): trial, monthly allowance, grace, reset, owner's code.
process.env.DATA_DIR = process.env.DATA_DIR ?? "/tmp/simpatico-usage-test";
process.env.UNLOCK_CODE = "owner-code-123";
// This test is about the trial and the monthly minutes, whatever the live defaults are.
process.env.TRIAL_DAYS = "14";
process.env.FREE_MINUTES = "20";
const { allowance, mayStart, useSeconds, unlock, makeCode, listCodes, resetUsageForTests, FREE_MINUTES, TRIAL_DAYS, GRACE_MINUTES } = await import("../server/usage");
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
// Codes the owner makes for other people.
const other = "test-device-0000000002", third = "test-device-0000000003";
ok(makeCode(other, "month", 1) === null, "only the owner's phone can make codes");
const month = makeCode(dev, "month", 1)!;
ok(/^[ACDEFGHJKMNPQRTUVWXY34679]{6}$/.test(month), "the owner makes a short code that is easy to read out");
ok(unlock(other, month.toLowerCase(), jan) === "month" && allowance(other, jan).unlimited && allowance(other, jan).until > jan, "a month's code: unlimited for a month (any letter case)");
ok(unlock(third, month, jan) === null, "a one-person code works once");
const spaced = makeCode(dev, "unlimited", 3)!;
ok(unlock(third, ` ${spaced.slice(0, 3).toLowerCase()}-${spaced.slice(3)} `, jan) === "unlimited", "a code works typed with spaces, a dash or small letters");
ok(unlock("test-device-0000000005", "OWNER code 123", jan) === "owner", "the owner's code too: any letter case, spaces and dashes ignored");
ok(!allowance(other, jan + 31 * 86_400_000).unlimited, "after the month it's back to free minutes");
const extra = makeCode(dev, "minutes60", 5)!;
const p4 = "test-device-0000000004";
const feb = Date.UTC(2027, 1, 20);
useSeconds(p4, 1, { at: null }, feb - TRIAL_DAYS * 86_400_000 - 2 * 86_400_000);
ok(unlock(p4, extra, feb) === "minutes60" && allowance(p4, feb).minutesLeft === FREE_MINUTES + 60, "60 extra minutes on top of the month's free ones");
ok(useSeconds(p4, (FREE_MINUTES + 30) * 60, { at: null }, feb) === "ok" && allowance(p4, feb).minutesLeft === 30, "extra minutes are used after the free ones");
ok(listCodes(dev)!.length === 3 && listCodes(other) === null, "the owner sees their codes; others can't");
console.log("free minutes: all passed");
