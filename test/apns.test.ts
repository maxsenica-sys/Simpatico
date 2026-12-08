// Notifications to the iPhone app (server/apns.ts): the owner's key, what is sent, a phone that
// is gone, a lost connection. Run: npx tsx test/apns.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMockApns } from "./mock-apns";

const DIR = mkdtempSync(join(tmpdir(), "apns-"));
process.env.DATA_DIR = DIR;
process.env.UNLOCK_CODE = "owner-code-123";
const mock = await startMockApns();
process.env.APNS_HOST = mock.url;

const { apnsConfigured, sendApns, setApnsKey, resetApnsForTests } = await import("../server/apns");
const { unlock } = await import("../server/usage");

const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const P8 = pair.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const KEY_ID = "ABCDE12345";
const OWNER = "owner-device-0000001", OTHER = "other-device-0000001";
const PHONE = "ab12".repeat(16);
const FILE = join(DIR, "apns.json");

// No key yet: nothing is sent, nothing breaks.
assert.equal(apnsConfigured(), false);
assert.deepEqual(await sendApns(PHONE, { aps: {} }), { kind: "failed", status: 0, reason: "off" });
assert.equal(mock.got.length, 0);
console.log("✓ without a key nothing is sent");

// Only the owner's phone may add the key, and only a real one.
assert.equal(await setApnsKey(OTHER, KEY_ID, P8), "not-owner");
assert.equal(await setApnsKey(undefined, KEY_ID, P8), "not-owner");
assert.equal(unlock(OWNER, "owner-code-123"), "owner");
assert.equal(await setApnsKey(OWNER, "short", P8), "bad-key");
assert.equal(await setApnsKey(OWNER, KEY_ID, "not a key"), "bad-key");
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
assert.equal(await setApnsKey(OWNER, KEY_ID, rsa), "bad-key");
const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
assert.equal(await setApnsKey(OWNER, KEY_ID, p384), "bad-key");
assert.equal(mock.got.length, 0, "a key that isn't one is never tried");
assert.equal(apnsConfigured(), false);
console.log("✓ only the owner's phone can add the key; anything that isn't a P-256 key is refused");

// A key the push service doesn't know is turned away and not kept.
mock.answerWith(() => ({ status: 403, reason: "InvalidProviderToken" }));
assert.equal(await setApnsKey(OWNER, KEY_ID, P8), "rejected");
assert.equal(apnsConfigured(), false);
assert.equal(existsSync(FILE), false);
console.log("✓ a key the service turns away is not kept");

// A good key: tried with a token that can't exist ("bad device token" means the key was accepted).
mock.got.length = 0;
mock.answerWith((g) => (g.path === `/3/device/${"0".repeat(64)}` ? { status: 400, reason: "BadDeviceToken" } : { status: 200 }));
assert.equal(await setApnsKey(OWNER, ` ${KEY_ID.toLowerCase()} `, P8.replace(/\n/g, "\r\n")), "ok");
assert.equal(apnsConfigured(), true);
assert.equal(statSync(FILE).mode & 0o777, 0o600, "readable by the server only");
assert.equal((JSON.parse(readFileSync(FILE, "utf8")) as { keyId: string }).keyId, KEY_ID);
const secret = P8.split("\n")[1];
const diag = existsSync(join(DIR, "diag.jsonl")) ? readFileSync(join(DIR, "diag.jsonl"), "utf8") : "";
assert.ok(diag.includes("apns_key_set") && !diag.includes(secret) && !diag.includes(KEY_ID), "the log says a key was set, not what it is");
console.log("✓ the owner's key is kept (owner-only file) and never logged");

// One notification: where it goes, how it is signed, what it carries.
mock.got.length = 0;
const payload = { aps: { alert: { title: "Simpatico", body: "Ezgi is waiting for you. Tap to join." }, sound: "default", category: "WAIT" }, url: "/r/maxcard222" };
const before = Math.floor(Date.now() / 1000);
assert.deepEqual(await sendApns(PHONE, payload, { collapseId: "wait-maxcard222", ttl: 120 }), { kind: "ok" });
assert.equal(mock.got.length, 1);
const g = mock.got[0];
assert.equal(g.headers[":method"], "POST");
assert.equal(g.path, `/3/device/${PHONE}`);
assert.equal(g.headers["apns-topic"], "app.simpatico");
assert.equal(g.headers["apns-push-type"], "alert");
assert.equal(g.headers["apns-priority"], "10");
assert.equal(g.headers["apns-collapse-id"], "wait-maxcard222");
const expires = Number(g.headers["apns-expiration"]);
assert.ok(expires >= before + 120 && expires <= before + 125, "given up after about two minutes");
assert.deepEqual(g.body, payload);
const [, jwt] = g.headers.authorization.match(/^bearer (.+)$/) ?? [];
const [h, c, sig] = jwt.split(".");
assert.deepEqual(JSON.parse(Buffer.from(h, "base64url").toString()), { alg: "ES256", kid: KEY_ID });
const claims = JSON.parse(Buffer.from(c, "base64url").toString()) as { iss: string; iat: number };
assert.equal(claims.iss, "P5C9YZ5CFB");
assert.ok(Math.abs(claims.iat - before) <= 5 && Object.keys(claims).length === 2);
assert.ok(verify("sha256", Buffer.from(`${h}.${c}`), { key: pair.publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url")), "signed with the owner's key");
console.log("✓ a notification: right address, headers and payload, signed with the key");

// The next ones reuse the same signed token and the same connection.
const opened = mock.connections();
assert.deepEqual(await sendApns(PHONE, payload), { kind: "ok" });
assert.deepEqual(await Promise.all([sendApns(PHONE, payload), sendApns(PHONE, payload)]), [{ kind: "ok" }, { kind: "ok" }]);
assert.ok(mock.got.every((x) => x.headers.authorization === g.headers.authorization));
assert.equal(mock.connections(), opened);
assert.equal(mock.got[1].headers["apns-collapse-id"], undefined);
console.log("✓ one signed token and one connection are kept and reused");

// A phone that no longer has the app, and other refusals.
mock.answerWith(() => ({ status: 410, reason: "Unregistered" }));
assert.deepEqual(await sendApns(PHONE, payload), { kind: "gone" });
mock.answerWith(() => ({ status: 400, reason: "BadDeviceToken" }));
assert.deepEqual(await sendApns(PHONE, payload), { kind: "gone" });
mock.answerWith(() => ({ status: 400, reason: "PayloadEmpty" }));
assert.deepEqual(await sendApns(PHONE, payload), { kind: "failed", status: 400, reason: "PayloadEmpty" });
mock.answerWith(() => ({ status: 429, reason: "TooManyRequests" }));
assert.deepEqual(await sendApns(PHONE, payload), { kind: "failed", status: 429, reason: "TooManyRequests" });
const n = mock.got.length;
assert.deepEqual(await sendApns("not-a-token", payload), { kind: "failed", status: 0, reason: "bad-token" });
assert.equal(mock.got.length, n);
console.log("✓ gone phones are told apart from other refusals");

// An expired signed token is replaced for the next notification.
mock.answerWith(() => ({ status: 403, reason: "ExpiredProviderToken" }));
assert.deepEqual(await sendApns(PHONE, payload), { kind: "failed", status: 403, reason: "ExpiredProviderToken" });
mock.answerWith(() => ({ status: 200 }));
await new Promise((r) => setTimeout(r, 1100));
assert.deepEqual(await sendApns(PHONE, payload), { kind: "ok" });
assert.notEqual(mock.got.at(-1)!.headers.authorization, g.headers.authorization);
console.log("✓ a signed token the service calls expired is remade");

// The connection is cut: the next notification opens a new one.
mock.cut();
await new Promise((r) => setTimeout(r, 50));
assert.deepEqual(await sendApns(PHONE, payload), { kind: "ok" });
assert.equal(mock.connections(), opened + 1);
console.log("✓ a lost connection is reopened");

// After a restart the key is read back from the data volume.
resetApnsForTests();
assert.equal(apnsConfigured(), true);
assert.deepEqual(await sendApns(PHONE, payload), { kind: "ok" });
console.log("✓ the key survives a restart");

// The service can't be reached: a result, never an exception.
await mock.stop();
const down = await sendApns(PHONE, payload);
assert.ok(down.kind === "failed" && down.status === 0);
console.log("✓ an unreachable service is a failed result, not a crash");

// The owner adds a key while the service can't be reached: kept, to be used when it can.
assert.equal(await setApnsKey(OWNER, "ZZZZZ99999", P8), "untried");
assert.equal((JSON.parse(readFileSync(FILE, "utf8")) as { keyId: string }).keyId, "ZZZZZ99999");
console.log("✓ a key added while the service is unreachable is kept untried");

console.log("\nAPNS TESTS PASSED");
process.exit(0);
