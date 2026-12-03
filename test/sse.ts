import type { IncomingMessage, ServerResponse } from "node:http";

/** Answer a Messages API request the way the API does: plain JSON, or SSE when `stream` is set. */
export function reply(res: ServerResponse, body: { model?: string; stream?: boolean }, id: string, text: string) {
  const message = { id, type: "message", role: "assistant", model: body.model, content: [] as unknown[], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } };
  if (!body.stream) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...message, content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 10 } }));
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const ev = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev("message_start", { message });
  ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  // Two chunks, so partial replies are exercised.
  const cut = Math.ceil(text.length / 2);
  for (const part of [text.slice(0, cut), text.slice(cut)]) if (part) ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: part } });
  ev("content_block_stop", { index: 0 });
  ev("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } });
  ev("message_stop", {});
  res.end();
}

type BatchRequest = { custom_id: string; params: { model?: string; stream?: boolean; [k: string]: unknown } };
/** What a test's fake Claude answers a batch request with: the reply's text, a refusal, or an error. */
export type BatchAnswer = string | { refusal: true } | { error: string };

/**
 * The Message Batches API, for tests. A batch is "in progress" the first time it is looked at and
 * ended after that; each request then gets `answer(params)`. Returns false for other URLs.
 */
export function batchApi(answer: (params: BatchRequest["params"], customId: string) => BatchAnswer) {
  const batches = new Map<string, { requests: BatchRequest[]; polls: number; canceled: boolean }>();
  const created: BatchRequest[][] = [];
  let seq = 0;
  const handle = (req: IncomingMessage, body: string, res: ServerResponse): boolean => {
    const m = req.url?.match(/^\/v1\/messages\/batches(?:\/([\w-]+))?(?:\/(results|cancel))?(?:\?.*)?$/);
    if (!m) return false;
    const [, id, action] = m;
    const json = (status: number, data: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    const view = (bid: string) => {
      const b = batches.get(bid)!;
      const ended = b.canceled || b.polls > 1;
      return {
        id: bid,
        type: "message_batch",
        processing_status: ended ? "ended" : "in_progress",
        request_counts: { processing: ended ? 0 : b.requests.length, succeeded: 0, errored: 0, canceled: 0, expired: 0 },
        results_url: ended ? `http://${req.headers.host}/v1/messages/batches/${bid}/results` : null,
        created_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        ended_at: ended ? new Date().toISOString() : null,
        archived_at: null,
        cancel_initiated_at: null,
      };
    };
    if (!id && req.method === "POST") {
      const { requests } = JSON.parse(body) as { requests: BatchRequest[] };
      const bid = `msgbatch_${++seq}`;
      batches.set(bid, { requests, polls: 0, canceled: false });
      created.push(requests);
      json(200, view(bid));
      return true;
    }
    const b = id ? batches.get(id) : undefined;
    if (!b) {
      json(404, { type: "error", error: { type: "not_found_error", message: "no such batch" } });
      return true;
    }
    if (action === "cancel") {
      b.canceled = true;
      json(200, view(id!));
    } else if (action === "results") {
      res.writeHead(200, { "content-type": "application/binary" });
      for (const r of b.requests) {
        const a = answer(r.params, r.custom_id);
        const message = (text: string, stop: string) => ({ id: `msg_${r.custom_id}`, type: "message", role: "assistant", model: r.params.model, content: text ? [{ type: "text", text }] : [], stop_reason: stop, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } });
        const result =
          typeof a === "string"
            ? { type: "succeeded", message: message(a, "end_turn") }
            : "refusal" in a
              ? { type: "succeeded", message: message("", "refusal") }
              : { type: "errored", error: { type: "error", error: { type: "api_error", message: a.error } } };
        res.write(JSON.stringify({ custom_id: r.custom_id, result }) + "\n");
      }
      res.end();
    } else {
      b.polls++;
      json(200, view(id!));
    }
    return true;
  };
  return { handle, created };
}
