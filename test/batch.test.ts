// The background jobs' Claude requests through the Message Batches API (server/batch.ts): each
// batch request is the same request as asked directly (less the refusal fallback a batch can't
// carry), and anything the batch doesn't answer is asked directly, so nothing is ever missing.
// Run: npx tsx test/batch.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { batchApi, reply, type BatchAnswer } from "./sse";

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "batch-"));
process.env.ANTHROPIC_API_KEY = "x";
process.env.ANTHROPIC_BASE_URL = "http://localhost:3987";
process.env.BATCH_POLL_MS = "20";

/** How the fake Claude answers request `id` (the user turn names it). */
let plan: Record<string, BatchAnswer> = {};
let batchesDown = false;
const direct: { user: string; body: Record<string, unknown> }[] = [];
const userOf = (p: { messages?: { content: unknown }[] }) => String(p.messages?.[0]?.content ?? "");
/** The phrasebook's two steps: Sonnet drafts an entry, Opus keeps what it is given. */
const ALL = ["en", "tr", "es", "pt", "fr", "ru", "ar", "hi", "ur", "bn", "zh", "id"];
function phrasebook(p: { system?: unknown; messages?: { content: unknown }[] }): string | null {
  const system = String(p.system ?? "");
  const user = userOf(p);
  const lang = user.match(/<language>(\w+)/)?.[1] ?? "";
  if (/^You add to the phrasebook/.test(system)) {
    const phrase = { en: "go troppo", tr: "gözü yolda kalmak" }[lang];
    return JSON.stringify({ entries: phrase ? [{ phrase, match: [phrase], meaning: "a test", eq: Object.fromEntries(ALL.map((l) => [l, phrase])) }] : [] });
  }
  if (/^You check entries/.test(system)) return JSON.stringify({ entries: JSON.parse(user.match(/<entries_to_check>([\s\S]*)<\/entries_to_check>/)![1]) });
  return null;
}
const api = batchApi((params) => phrasebook(params as Parameters<typeof phrasebook>[0]) ?? plan[userOf(params as { messages?: { content: unknown }[] })] ?? { error: "unplanned" });
const llm = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.url?.startsWith("/v1/messages/batches")) {
      if (batchesDown) {
        res.writeHead(404, { "content-type": "application/json" });
        return res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "no batches here" } }));
      }
      if (api.handle(req, body, res)) return;
    }
    const j = JSON.parse(body);
    direct.push({ user: userOf(j), body: j });
    reply(res, j, "d", JSON.stringify({ n: `direct ${userOf(j)}` }));
  });
}).listen(3987);

const Anthropic = (await import("@anthropic-ai/sdk")).default;
const { askAll } = await import("../server/batch");
const client = new Anthropic();
const schema = { type: "object", additionalProperties: false, required: ["n"], properties: { n: { type: "string" } } } as const;
const ask = (id: string, model: "claude-sonnet-5-5" | "claude-opus-5-5" = "claude-opus-5-5") => ({ id, model, effort: "medium" as const, schema, system: `system ${id}`, user: id });
const value = (m: Map<string, { ok: boolean; value?: unknown }>, id: string) => {
  const a = m.get(id);
  assert.ok(a?.ok, `${id} answered`);
  return (a as { value: { n: string } | null }).value?.n;
};

// Everything answered by the batch: nothing asked directly, and each batch request is the direct one.
{
  plan = { a: JSON.stringify({ n: "batch a" }), b: JSON.stringify({ n: "batch b" }) };
  const out = await askAll(client, "job-1", [ask("a"), ask("b", "claude-sonnet-5-5")]);
  assert.equal(value(out, "a"), "batch a");
  assert.equal(value(out, "b"), "batch b");
  assert.equal(direct.length, 0, "nothing asked twice");
  const [req] = api.created.at(-1)!;
  assert.equal(req.custom_id, "a");
  const p = req.params as Record<string, unknown>;
  assert.equal(p.model, "claude-opus-5-5");
  assert.equal(p.max_tokens, 16000);
  assert.deepEqual(p.system, "system a");
  assert.deepEqual(p.messages, [{ role: "user", content: "a" }]);
  const oc = p.output_config as { effort: string; format: { type: string; schema: { required: string[] } } };
  assert.equal(oc.effort, "medium");
  assert.equal(oc.format.type, "json_schema");
  assert.deepEqual(oc.format.schema.required, ["n"]);
  assert.equal(p.fallbacks, undefined, "a batch request carries no fallback");
  assert.equal(p.stream, undefined);
  console.log("✓ batch: the same requests, half price, nothing asked twice");
}

// What the batch didn't answer is asked directly, the way it was before (with the refusal fallback).
{
  plan = { ok: JSON.stringify({ n: "batch ok" }), err: { error: "overloaded" }, refused: { refusal: true }, broken: "{not json" };
  const out = await askAll(client, "job-2", ["ok", "err", "refused", "broken"].map((id) => ask(id)));
  assert.equal(value(out, "ok"), "batch ok");
  for (const id of ["err", "refused", "broken"]) assert.equal(value(out, id), `direct ${id}`);
  assert.deepEqual(direct.map((d) => d.user).sort(), ["broken", "err", "refused"]);
  const d = direct[0].body;
  assert.equal(d.fallbacks, "default", "asked directly with the server-side fallback, as before");
  assert.equal(d.model, "claude-opus-5-5");
  assert.equal(d.max_tokens, 16000);
  // Otherwise the very same request: system, user turn, effort and output schema.
  const sent = (api.created.at(-1)!.find((r) => r.custom_id === direct[0].user)!.params ?? {}) as Record<string, unknown>;
  for (const k of ["system", "messages", "output_config", "model", "max_tokens"]) assert.deepEqual(d[k], sent[k], k);
  assert.deepEqual(Object.keys(d).filter((k) => !(k in sent)).sort(), ["fallbacks"], "only the fallback differs");
  console.log("✓ batch: errors, refusals and unreadable answers are asked again directly");
}

// No Batches API at all: everything directly.
{
  direct.length = 0;
  batchesDown = true;
  const out = await askAll(client, "job-3", [ask("x"), ask("y")]);
  assert.equal(value(out, "x"), "direct x");
  assert.equal(value(out, "y"), "direct y");
  assert.equal(direct.length, 2);
  batchesDown = false;
  console.log("✓ batch: without the Batches API, everything is asked directly");
}

// A restart mid-job: the same step with the same requests is answered from the batch already made.
{
  direct.length = 0;
  plan = { r: JSON.stringify({ n: "batch r" }) };
  const made = api.created.length;
  assert.equal(value(await askAll(client, "job-4", [ask("r")]), "r"), "batch r");
  assert.equal(api.created.length, made + 1);
  const kept = JSON.parse(readFileSync(join(process.env.DATA_DIR!, "batches.json"), "utf8"));
  assert.ok(kept["job-4"]?.id, "the batch id is kept");
  assert.equal(value(await askAll(client, "job-4", [ask("r")]), "r"), "batch r");
  assert.equal(api.created.length, made + 1, "no second batch for the same requests");
  // Different requests for that step (a new run): a new batch.
  plan.s = JSON.stringify({ n: "batch s" });
  assert.equal(value(await askAll(client, "job-4", [ask("s")]), "s"), "batch s");
  assert.equal(api.created.length, made + 2);
  assert.equal(direct.length, 0);
  console.log("✓ batch: after a restart the batch already made is used, not paid for again");
}

// BATCH=off: the old way.
{
  process.env.BATCH = "off";
  const made = api.created.length;
  const out = await askAll(client, "job-5", [ask("z")]);
  assert.equal(value(out, "z"), "direct z");
  assert.equal(api.created.length, made);
  delete process.env.BATCH;
  console.log("✓ batch: BATCH=off asks directly");
}

// The phrasebook's daily job: every language's drafts in one batch, then every check in another.
{
  direct.length = 0;
  const made = api.created.length;
  const { growPhrasebook, phrasesIn } = await import("../server/phrasebook");
  const added = await growPhrasebook();
  assert.equal(added, 2);
  const [drafts, checks] = api.created.slice(made);
  assert.equal(api.created.length, made + 2);
  assert.equal(drafts.length, 12, "a draft for every language");
  assert.ok(drafts.every((r) => (r.params as { model: string }).model === "claude-sonnet-5-5"));
  assert.deepEqual(checks.map((r) => r.custom_id), ["en", "tr"], "only languages with drafts are checked");
  assert.ok(checks.every((r) => (r.params as { model: string }).model === "claude-opus-5-5"));
  assert.equal(direct.length, 0);
  assert.deepEqual(phrasesIn("annem gözü yolda kalmak üzere", "tr").map((p) => p.phrase), ["gözü yolda kalmak"]);
  console.log("✓ phrasebook: drafted and checked in two batches, entries added");
}

llm.close();
console.log("\nBATCH TESTS PASSED");
process.exit(0);
