import { EventEmitter } from "node:events";
import WebSocket from "ws";
import { log } from "./log";
import type { SonioxContext } from "./vocab";

export type SonioxToken = {
  text: string;
  is_final: boolean;
  translation_status?: "original" | "translation" | "none";
  language?: string;
  source_language?: string;
  start_ms?: number;
  end_ms?: number;
  confidence?: number;
};

type SonioxResponse = {
  tokens?: SonioxToken[];
  finished?: boolean;
  error_code?: number;
  error_type?: string;
  error_message?: string;
  /** Audio (ms from the start of the stream) turned into final tokens so far. */
  final_audio_proc_ms?: number;
  total_audio_proc_ms?: number;
};

export type SonioxStreamConfig = {
  /** Soniox base language code of the speaker. */
  source: string;
  /** Soniox base language code to translate into, or null to transcribe only. */
  target: string | null;
  /** Shows up in Soniox's dashboard and our logs. */
  ref: string;
  /** Names in the call and words to recognise (see vocab.ts). */
  context?: SonioxContext;
  /**
   * In person (one phone, two people): the languages that may be spoken, and per-word language
   * identification so each sentence can be given to the right side. Default: just `source`.
   * Calls with "Detect my language automatically": the speaker's likely languages, with
   * identification (non-strict, so any supported language can still be recognised).
   */
  hints?: string[];
  identify?: boolean;
  /** For the logs: "strict" (one known language), "auto" (detected per sentence) or "inperson". */
  mode?: "strict" | "auto" | "inperson";
  /**
   * Seconds of audio held while connecting (default 5). In person sends what was said while its
   * phone was offline all at once when it is back (up to 45 s, lib/outbox.ts), usually to a stream
   * that is only just connecting: with 5 s, everything but the last few seconds of it was lost.
   */
  bufferSeconds?: number;
  /**
   * At most one finalize per this many ms (default 1500). In person sets it lower: the phone asks
   * at the end of each stretch of speech (at least 0.8 s apart), and quick short replies ("Evet")
   * waited up to 1.5 s for theirs, or lost it when the other person spoke again meanwhile.
   */
  finalizeEveryMs?: number;
};

const URL = process.env.SONIOX_URL ?? "wss://stt-rt.soniox.com/transcribe-websocket";
const MODEL = process.env.SONIOX_MODEL ?? "stt-rt-v6";
const MAX_BUFFER_BYTES = 16000 * 2 * 5; // 5 s of audio while (re)connecting
const KEEPALIVE_MS = 8000;

export function sonioxConfigured(): boolean {
  return !!process.env.SONIOX_API_KEY;
}

/**
 * One upstream Soniox real-time session. Emits:
 *  - "ready" once the config has been sent
 *  - "tokens" (tokens: SonioxToken[]) for every response
 *  - "drop" ({ fatal: boolean, reason: string }) when the socket ends without us asking
 * Billing runs for as long as the socket is open, so callers must close() it promptly.
 */
export class SonioxStream extends EventEmitter {
  private ws: WebSocket | null = null;
  private open = false;
  private closed = false;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private lastSent = 0;
  private keepalive: NodeJS.Timeout | null = null;
  private lastFinalize = 0;
  /** A finalize asked for while connecting, or too soon after the last one (sent later). */
  private finalizeWanted = false;
  private finalizeTimer: NodeJS.Timeout | null = null;
  /** When audio was last sent (keepalives don't count): someone is talking. */
  lastAudioAt = 0;
  readonly startedAt = Date.now();
  /** Audio given to this stream so far, as Soniox will count it (16 kHz, 16-bit mono: 32 bytes a ms). */
  private audioBytes = 0;
  /** Finalize requests actually sent (each is answered with one "<fin>"). */
  finalizesSent = 0;

  constructor(readonly config: SonioxStreamConfig) {
    super();
  }

  start() {
    const key = process.env.SONIOX_API_KEY;
    if (!key) throw new Error("SONIOX_API_KEY not set");
    const ws = new WebSocket(URL, { headers: { Authorization: `Bearer ${key}` } });
    this.ws = ws;

    ws.on("open", () => {
      if (this.closed) return ws.close();
      const { source, target, ref } = this.config;
      ws.send(
        JSON.stringify({
          model: MODEL,
          audio_format: "pcm_s16le",
          sample_rate: 16000,
          num_channels: 1,
          // A call's stream carries one person's own mic, so the source language is usually known.
          // In person, two languages share one mic, and someone who switches languages turned on
          // detection: then each word is tagged with its language.
          language_hints: this.config.hints ?? [source],
          language_hints_strict: !this.config.identify,
          ...(this.config.identify ? { enable_language_identification: true } : {}),
          enable_endpoint_detection: true,
          max_endpoint_delay_ms: Number(process.env.SONIOX_MAX_ENDPOINT_MS ?? 1200),
          // Endpoints a little sooner (0-3, higher = sooner, slightly lower accuracy). v5/v6 models.
          endpoint_latency_adjustment_level: Number(process.env.SONIOX_ENDPOINT_LEVEL ?? 1),
          client_reference_id: ref,
          ...(this.config.context ? { context: this.config.context } : {}),
          ...(target ? { translation: { type: "one_way", target_language: target } } : {}),
        }),
      );
      this.open = true;
      for (const chunk of this.pending) ws.send(chunk);
      this.pending = [];
      this.pendingBytes = 0;
      this.lastSent = Date.now();
      // Speech ended while we were connecting (a short "evet" after the stream had gone idle):
      // without this its words would stay unfinished until someone spoke again.
      if (this.finalizeWanted) {
        this.finalizeWanted = false;
        this.finalize();
      }
      this.keepalive = setInterval(() => {
        if (this.open && Date.now() - this.lastSent > KEEPALIVE_MS) {
          ws.send(JSON.stringify({ type: "keepalive" }));
          this.lastSent = Date.now();
        }
      }, 2000);
      const mode = this.config.mode ?? (this.config.identify ? "inperson" : "strict");
      log("soniox_open", { ref, source, target, model: MODEL, mode, hints: (this.config.hints ?? [source]).length });
      this.emit("ready");
    });

    ws.on("message", (data) => {
      let msg: SonioxResponse;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.error_code) {
        const fatal = [400, 401, 402, 403].includes(msg.error_code);
        log("soniox_error", { ref: this.config.ref, code: msg.error_code, type: msg.error_type, message: msg.error_message });
        this.fail(fatal, `${msg.error_code} ${msg.error_type ?? ""} ${msg.error_message ?? ""}`.trim());
        return;
      }
      if (msg.tokens?.length) this.emit("tokens", msg.tokens);
      // How far Soniox has got (also in responses without tokens): see InPersonSession.
      if (typeof msg.final_audio_proc_ms === "number") this.emit("progress", msg.final_audio_proc_ms);
    });

    ws.on("close", (code, reason) => this.fail(false, `closed ${code} ${reason.toString()}`.trim()));
    ws.on("error", (err) => this.fail(false, `error ${err.message}`));
  }

  sendAudio(chunk: Buffer) {
    if (this.closed) return;
    this.lastAudioAt = Date.now();
    this.audioBytes += chunk.length;
    if (this.open && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(chunk);
      this.lastSent = Date.now();
      return;
    }
    this.pending.push(chunk);
    this.pendingBytes += chunk.length;
    const max = this.config.bufferSeconds ? 16000 * 2 * this.config.bufferSeconds : MAX_BUFFER_BYTES;
    while (this.pendingBytes > max && this.pending.length) {
      const dropped = this.pending.shift()!.length;
      this.pendingBytes -= dropped;
      this.audioBytes -= dropped; // never reaches Soniox, so not on its clock
    }
  }

  /**
   * Ask Soniox to finalize everything heard so far (returns a "<fin>" token). Rate-limited.
   * The phone only sends audio while someone is talking, so after speech ends Soniox never hears
   * the silence its endpoint detection needs: this is what finishes the sentence. A request that
   * comes while connecting, or within the rate limit, is therefore sent later instead of dropped
   * (dropped, the words stayed unfinished and untranslated until someone spoke again, or the
   * stream went idle 15 s later). Returns whether it was sent now.
   */
  finalize(): boolean {
    if (this.closed) return false;
    if (!this.open) {
      this.finalizeWanted = true;
      return false;
    }
    const wait = this.lastFinalize + (this.config.finalizeEveryMs ?? 1500) - Date.now();
    if (wait > 0) {
      if (!this.finalizeTimer) {
        const asked = Date.now();
        this.finalizeTimer = setTimeout(() => {
          this.finalizeTimer = null;
          // Someone started talking again meanwhile: their speech-end will finalize it.
          if (this.lastAudioAt <= asked) this.finalize();
        }, wait);
      }
      return false;
    }
    this.lastFinalize = Date.now();
    this.finalizesSent++;
    this.ws?.send(JSON.stringify({ type: "finalize" }));
    return true;
  }

  /** Where the audio given so far ends on Soniox's clock (the start_ms/end_ms of its tokens). */
  get audioMs(): number {
    return this.audioBytes / 32;
  }

  /** Close immediately. No "drop" event. */
  close() {
    if (this.closed) return;
    this.closed = true;
    this.teardown();
    log("soniox_close", { ref: this.config.ref, seconds: Math.round((Date.now() - this.startedAt) / 1000) });
  }

  private fail(fatal: boolean, reason: string) {
    if (this.closed) return;
    this.closed = true;
    this.teardown();
    this.emit("drop", { fatal, reason });
  }

  private teardown() {
    this.open = false;
    if (this.keepalive) clearInterval(this.keepalive);
    this.keepalive = null;
    if (this.finalizeTimer) clearTimeout(this.finalizeTimer);
    this.finalizeTimer = null;
    this.pending = [];
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.removeAllListeners();
      ws.on("error", () => {});
      try {
        ws.terminate();
      } catch {}
    }
  }
}
