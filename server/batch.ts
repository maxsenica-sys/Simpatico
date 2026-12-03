import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { betaJSONSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import { log } from "./log";
import { dataFile } from "./store";

/**
 * Claude for the daily background jobs (the phrasebook and the self-test): one JSON answer per
 * request, from Sonnet or Opus. Nobody is waiting on these, so they go through the Message Batches
 * API, which bills every token at half price. Each request is the same as it would be asked
 * directly: same model, system prompt, user turn, effort, output schema and max_tokens.
 *
 * Anything the batch doesn't answer (an error, an expired or cancelled request, a refusal, output
 * that isn't valid JSON, or no Batches API at all) is asked again directly, exactly as before the
 * batches, with server-side fallback on a refusal (which a batch request can't carry). So the
 * worst case is the old cost and the old answer, never a missing one.
 *
 * A server restart mid-job (a deploy) doesn't pay for a batch twice: each batch's id is kept in
 * /data/batches.json under the job's key with a hash of its requests, and the same requests for
 * the same job are answered from that batch (still running, or ended: results are kept 29 days).
 * BATCH=off asks everything directly.
 */

export type Ask = {
  /** Unique within one call of askAll (the language, usually). */
  id: string;
  model: "claude-sonnet-5-5" | "claude-opus-5-5";
  effort: "low" | "medium" | "high";
  schema: Parameters<typeof betaJSONSchemaOutputFormat>[0];
  system: string;
  user: string;
};
export type Answer<T> = { ok: true; value: T | null } | { ok: false; error: string };

const MAX_TOKENS = 16000;
const num = (key: string, fallback: number) => {
  const v = Number(process.env[key]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
/** Most batches finish within minutes; checked this often. */
const POLL_MS = () => num("BATCH_POLL_MS", 60_000);
/** Given up on (cancelled, the rest asked directly) after this long. The API's own limit is 24 h. */
const MAX_WAIT_MS = () => num("BATCH_MAX_WAIT_MS", 6 * 3600_000);
/** A kept batch id older than this is not used again (a new run of the job by then). */
const RESUME_MS = 20 * 3600_000;

const errorText = (err: unknown) => (err instanceof Anthropic.APIError ? `${err.status} ${err.message}` : String(err));

/** The JSON a reply's text holds (structured output), or null. */
function parsed<T>(msg: Pick<Anthropic.Message, "content">): T | null {
  const text = msg.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  if (!text.trim()) return null;
  return JSON.parse(text) as T;
}

/** One request asked directly (no batch), with server-side fallback when the model declines. */
export async function askDirect<T>(client: Anthropic, a: Ask): Promise<T | null> {
  const res = await client.beta.messages.parse({
    model: a.model,
    max_tokens: MAX_TOKENS,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: a.effort, format: betaJSONSchemaOutputFormat(a.schema) },
    system: a.system,
    messages: [{ role: "user", content: a.user }],
  });
  if (res.stop_reason === "refusal") return null;
  return (res.parsed_output ?? null) as T | null;
}

/** The same request as a batch entry: what askDirect sends, less the fallback (not allowed in a batch). */
function batchParams(a: Ask): Anthropic.Messages.MessageCreateParamsNonStreaming {
  const { type, schema } = betaJSONSchemaOutputFormat(a.schema);
  return {
    model: a.model,
    max_tokens: MAX_TOKENS,
    output_config: { effort: a.effort, format: { type, schema } as Anthropic.Messages.JSONOutputFormat },
    system: a.system,
    messages: [{ role: "user", content: a.user }],
  };
}

type Kept = Record<string, { id: string; at: number; hash: string }>;
const KEPT = () => dataFile("batches.json");
function kept(): Kept {
  try {
    return existsSync(KEPT()) ? (JSON.parse(readFileSync(KEPT(), "utf8")) as Kept) : {};
  } catch {
    return {};
  }
}
function keep(update: (k: Kept) => void) {
  try {
    const k = kept();
    for (const [job, b] of Object.entries(k)) if (Date.now() - b.at > RESUME_MS) delete k[job];
    update(k);
    mkdirSync(dirname(KEPT()), { recursive: true });
    writeFileSync(KEPT(), JSON.stringify(k));
  } catch (err) {
    log("batch_keep_failed", { error: String(err) });
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Ask everything in `asks` through one batch (see above). `job` names the step of one run of a
 * job (e.g. "phrasebook-draft:" plus the previous run's time), so after a restart the same step
 * of the same run is answered from the batch already made for it.
 */
export async function askAll<T>(client: Anthropic, job: string, asks: Ask[]): Promise<Map<string, Answer<T>>> {
  const out = new Map<string, Answer<T>>();
  if (!asks.length) return out;
  const started = Date.now();
  let batchId: string | null = null;
  if (process.env.BATCH !== "off") {
    try {
      const requests = asks.map((a) => ({ custom_id: a.id, params: batchParams(a) }));
      const hash = createHash("sha256").update(JSON.stringify(requests)).digest("hex");
      const prev = kept()[job];
      if (prev && Date.now() - prev.at < RESUME_MS && prev.hash === hash) {
        batchId = prev.id;
        log("batch_resumed", { job, batch: batchId });
      } else {
        const batch = await client.messages.batches.create({ requests });
        batchId = batch.id;
        keep((k) => {
          k[job] = { id: batch.id, at: Date.now(), hash };
        });
      }
      let ended = false;
      while (Date.now() - started < MAX_WAIT_MS()) {
        const b = await client.messages.batches.retrieve(batchId);
        if (b.processing_status === "ended") {
          ended = true;
          break;
        }
        await sleep(POLL_MS());
      }
      if (!ended) {
        log("batch_too_slow", { job, minutes: Math.round((Date.now() - started) / 60000) });
        await client.messages.batches.cancel(batchId).catch(() => undefined);
        keep((k) => void delete k[job]);
      } else {
        for await (const r of await client.messages.batches.results(batchId)) {
          if (r.result.type !== "succeeded" || r.result.message.stop_reason === "refusal") continue;
          try {
            out.set(r.custom_id, { ok: true, value: parsed<T>(r.result.message) });
          } catch {
            // Not valid JSON (cut short?): asked again directly below.
          }
        }
      }
    } catch (err) {
      log("batch_failed", { job, error: errorText(err) });
      // Asked directly below instead: stop the batch, so nothing is paid for twice.
      if (batchId) {
        await client.messages.batches.cancel(batchId).catch(() => undefined);
        keep((k) => void delete k[job]);
      }
    }
  }
  const direct = asks.filter((a) => !out.has(a.id));
  for (const a of direct) {
    try {
      out.set(a.id, { ok: true, value: await askDirect<T>(client, a) });
    } catch (err) {
      out.set(a.id, { ok: false, error: errorText(err) });
    }
  }
  log("batch_done", { job, requests: asks.length, batched: asks.length - direct.length, direct: direct.length, minutes: Math.round(((Date.now() - started) / 60000) * 10) / 10 });
  return out;
}
