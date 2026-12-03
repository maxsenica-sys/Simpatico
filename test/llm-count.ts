// Counting what the server asks Claude for, by kind, for cost checks (test/mock-soniox.ts GET /stats,
// scripts/cost-bench.ts). Characters are counted per part of the request: the system prompt (sent
// with cache_control, so read from the prompt cache after the first call) and the rest (the user
// turn and any follow-up turns, billed as fresh input every time). Tokens are estimated as chars/4.

export type Kind = "preview" | "steady" | "closing" | "refine" | "retry" | "fix" | "job" | "other";
export const KINDS: Kind[] = ["preview", "steady", "closing", "refine", "retry", "fix", "job", "other"];

type Body = { model?: string; system?: unknown; messages?: { role: string; content: unknown }[]; stream?: boolean; max_tokens?: number };

const text = (c: unknown): string =>
  typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => (b && typeof b === "object" && "text" in b ? String((b as { text: unknown }).text) : "")).join("") : "";

export function classify(body: Body): Kind {
  if (/sonnet|opus/.test(body.model ?? "")) return "job";
  const msgs = body.messages ?? [];
  const last = text(msgs.at(-1)?.content);
  if (msgs.length > 1) {
    if (/^Check <new_phrase> again/.test(last)) return "retry";
    if (/<left_untranslated>|<check_gender>/.test(last)) return "fix";
    return "other";
  }
  const first = text(msgs[0]?.content);
  const phrase = first.match(/<new_phrase final="(\w+)"( preview="true")?/);
  if (phrase) return phrase[2] ? "preview" : phrase[1] === "true" ? "closing" : "steady";
  if (/<utterance\b/.test(first)) return "refine";
  return "other";
}

/** The parts of a request: cached (system) and uncached (all message turns) characters. */
export function sizes(body: Body): { cached: number; fresh: number } {
  const cached = text(body.system);
  const fresh = (body.messages ?? []).map((m) => text(m.content)).join("");
  return { cached: cached.length, fresh: fresh.length };
}

type Row = { calls: number; cachedChars: number; freshChars: number; outChars: number; maxTokens: number };

export class LlmCounter {
  rows = new Map<Kind, Row>();
  startedAt = Date.now();
  add(body: Body, out: string) {
    const kind = classify(body);
    const r = this.rows.get(kind) ?? { calls: 0, cachedChars: 0, freshChars: 0, outChars: 0, maxTokens: 0 };
    const s = sizes(body);
    r.calls++;
    r.cachedChars += s.cached;
    r.freshChars += s.fresh;
    r.outChars += out.length;
    r.maxTokens = Math.max(r.maxTokens, body.max_tokens ?? 0);
    this.rows.set(kind, r);
    return kind;
  }
  reset() {
    this.rows.clear();
    this.startedAt = Date.now();
  }
  summary() {
    const by: Record<string, Row & { avgCachedTok: number; avgFreshTok: number; avgOutTok: number }> = {};
    let calls = 0;
    for (const k of KINDS) {
      const r = this.rows.get(k);
      if (!r) continue;
      calls += r.calls;
      by[k] = { ...r, avgCachedTok: Math.round(r.cachedChars / r.calls / 4), avgFreshTok: Math.round(r.freshChars / r.calls / 4), avgOutTok: Math.round(r.outChars / r.calls / 4) };
    }
    return { seconds: Math.round((Date.now() - this.startedAt) / 1000), calls, by };
  }
}
