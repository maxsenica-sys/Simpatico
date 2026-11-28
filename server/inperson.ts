import type { WebSocket } from "ws";
import { baseLang, langInfo, sanitizeLang } from "../shared/lang";
import type { InPersonClientMsg, InPersonServerMsg } from "../shared/protocol";
import { log } from "./log";
import { SpeakerPipeline, type ReaderMsg, type SpeakerMsg } from "./pipeline";
import type { ContextLine } from "./refine";
import { SonioxStream, sonioxConfigured, type SonioxToken } from "./soniox";
import { SWITCH_RUN, tokenWeight } from "./spokenlang";
import { append } from "./store";
import { sonioxContext } from "./vocab";

/** Close the stream after this long without speech (Soniox bills while it's open). */
const IDLE_CLOSE_MS = 15_000;
/** "Let them talk first": their language is settled once they've said this many words in it. */
const DETECT_WORDS = 3;
const END_TOKENS = new Set(["<end>", "<fin>"]);
const SENTENCE_END = /[.!?。！？…؟]["'”’)\]]*\s*$/u;
/** Reconnecting after Soniox dropped the stream (as calls do, see pipeline.ts). */
const BACKOFF_MS = [0, 250, 1000, 2000, 5000];
/**
 * "Nothing was caught": a stretch of speech (first audio after silence to the phone's speech
 * end) at least this long, with at least VOICED_S of it at a speaking level, after which Soniox
 * gave no words within MISSED_WAIT_MS of the finalize. At most one note every MISSED_EVERY_MS.
 */
const HEARD_MIN_S = 1.2;
const VOICED_S = 0.5;
/** dBFS: the phone's voice gate opens around -52 dB at the quietest. */
const VOICED_DB = -50;
const MISSED_WAIT_MS = 2500;
const MISSED_EVERY_MS = 15_000;
/** 16 kHz, 16-bit mono. */
const BYTES_PER_S = 32_000;

/** One stretch of speech as the phone sent it. */
type Stretch = { bytes: number; voiced: number; ok: boolean; words: boolean; stream: SonioxStream | null };

type Side = "me" | "them";
type Split = {
  out: Record<Side, SonioxToken[]>;
  /** Words at the end not yet clearly anyone's (fewer than SWITCH_RUN letters), and where they'd go. */
  run: SonioxToken[];
  runTo: Side;
  runAfterEnd: boolean;
  cur: Side | null;
  ended: boolean;
};

/**
 * Who said which words. Soniox tags every word with a language, but now and then a word gets
 * the wrong one (accents), and people drop words of the other language into theirs (a Turkish
 * speaker's "party", "OK", "meeting"). Sent word by word to the side of its tag, such a word left
 * a hole in the sentence and turned up on the other half as something the other person said,
 * translated on its own. So, as in spokenlang.ts, the floor changes hands only on a run of
 * SWITCH_RUN letters in the other side's language, or at a new sentence; shorter runs inside a
 * sentence stay with the speaker. Words with no language tag, spaces and punctuation go with the
 * words around them (they used to go to my side whoever was talking).
 *
 * `cur`: who has the floor since the last endpoint (null: nobody yet). `ended`: the last word
 * given out ended a sentence, so a short reply in the other language ("Tea? Evet") is theirs.
 */
export function splitBySide(tokens: SonioxToken[], isMine: (lang: string) => boolean, start: { cur: Side | null; ended: boolean }): Split {
  const out: Record<Side, SonioxToken[]> = { me: [], them: [] };
  let { cur, ended } = start;
  // The run: words not given out yet. While someone has the floor, only the other side's words
  // (and the spaces and punctuation among them); at the start of a sentence, everyone's, until
  // one side has SWITCH_RUN letters and more than the other ("Bu akşam party var mı" is theirs).
  let run: SonioxToken[] = [];
  let runSide: Side | null = null;
  let weight = { me: 0, them: 0 };
  let runAfterEnd = false;
  const give = (side: Side, toks: SonioxToken[]) => {
    out[side].push(...toks);
    for (const t of toks) if (t.text.trim()) ended = SENTENCE_END.test(t.text);
  };
  const lead = (): Side | null => (weight.me > weight.them ? "me" : weight.them > weight.me ? "them" : runSide);
  // Where the words of a run go if it ends before it is long enough to change hands.
  const runTo = (): Side => (cur && !runAfterEnd ? cur : (lead() ?? cur ?? "me"));
  const clear = () => {
    run = [];
    runSide = null;
    weight = { me: 0, them: 0 };
  };
  for (const tok of tokens) {
    if (END_TOKENS.has(tok.text)) {
      // The sentence ends: a run left at its end is the other person's if it began a sentence.
      if (run.length) give(runTo(), run);
      clear();
      out.me.push(tok);
      out.them.push(tok);
      cur = null;
      ended = false;
      continue;
    }
    const lang = baseLang(tok.language ?? "");
    const side: Side | null = lang ? (isMine(lang) ? "me" : "them") : null;
    const w = tokenWeight(tok.text);
    if (!side || !w) {
      if (run.length || !cur) {
        if (!run.length) runAfterEnd = ended;
        run.push(tok);
      } else give(cur, [tok]);
      continue;
    }
    if (side === cur) {
      // Back to the speaker before the run was long enough: those were stray words of theirs,
      // unless the run was a whole sentence of its own ("Tea? Evet. Great, …": "Evet." is theirs).
      const whole = runAfterEnd && SENTENCE_END.test(run.map((t) => t.text).join(""));
      if (run.length) give(whole ? (lead() ?? cur) : cur, run);
      clear();
      give(cur, [tok]);
      continue;
    }
    // At the start of a sentence: a short sentence, then another side's words ("Tea? Evet"). The
    // sentence is whoever's said most of it.
    if (!cur && run.length && runSide && runSide !== side && SENTENCE_END.test(run.map((t) => t.text).join(""))) {
      give(lead() ?? runSide, run);
      clear();
    }
    if (!run.length) runAfterEnd = ended;
    runSide = side;
    run.push(tok);
    weight[side] += w;
    const to = lead();
    if (to && weight[to] >= SWITCH_RUN) {
      cur = to;
      give(to, run);
      clear();
    }
  }
  return { out, run, runTo: runTo(), runAfterEnd, cur, ended };
}

/**
 * In person: one phone between two people. One Soniox stream hears both of them, with each word
 * tagged with its language; words in my language go to the "me" pipeline (translated for them),
 * words in theirs to the "them" pipeline (translated for me). Same caption pipelines as calls,
 * fed from the shared stream. Nothing is stored; one summary line when it ends.
 */
export class InPersonSession {
  private mine = "";
  private theirs: string | null = null;
  private stream: SonioxStream | null = null;
  private idle: NodeJS.Timeout | null = null;
  private history: ContextLine[] = [];
  private me: SpeakerPipeline;
  private them: SpeakerPipeline;
  /** Before their language is known: their finished words, kept until it is (then replayed). */
  private pending: SonioxToken[] = [];
  private startedAt = 0;
  private streamSeconds = 0;
  private words: string[] = [];
  private names: string[] = [];
  /** "Detect my language automatically", and the languages I was heard speaking before. */
  private auto = false;
  private known: string[] = [];
  /** Who has the floor, and finished words not yet clearly anyone's (see splitBySide). */
  private cur: Side | null = null;
  private ended = false;
  private held: SonioxToken[] = [];
  /** Their language was just worked out: listen for it too from the next pause (see route). */
  private rehint = false;
  private failures = 0;
  private fatalUntil = 0;
  /** The stream is connected and answering (not connecting, reconnecting or refused). */
  private streamOk = false;
  /** Speech being sent now, and stretches just ended that are waiting for their words. */
  private stretch: Stretch | null = null;
  private ending = new Set<Stretch>();
  private heardNoteAt = 0;
  private closed = false;

  constructor(private ws: WebSocket, private device: string) {
    const host = (side: "me" | "them") => ({
      ref: `inperson-${side}`,
      label: side === "me" ? "A" : "B",
      toReader: (m: ReaderMsg) => {
        if (m.t !== "caption") return this.send({ t: "status", state: m.state });
        // My words in their language go on their half; theirs in mine on my half.
        if (!this.theirs) return;
        this.send({ t: "cap", for: side === "me" ? "them" : "me", id: m.id, stage: m.stage, text: m.text, tail: m.tail });
      },
      toSpeaker: (m: SpeakerMsg) => {
        if (m.t === "own") this.send({ t: "own", by: side, id: m.id, text: m.text, final: m.final, ...(side === "me" && m.lang ? { lang: m.lang } : {}) });
      },
      context: () => this.history.slice(-6),
      record: (line: ContextLine) => {
        this.history.push(line);
        if (this.history.length > 50) this.history.splice(0, this.history.length - 50);
      },
      glossary: () => ({}),
      callNames: () => this.names,
      callWords: () => this.words,
      names: () => [...this.names, ...this.words],
      // Live reading: settled phrases plus the faint preview, as fast as it gets.
      styles: () => ({ steady: false, instant: true }),
      // Part of what this side said couldn't be translated: the phone says so, for whose words.
      missed: (why: "untranslated") => this.send({ t: "missed", why, by: side }),
    });
    this.me = new SpeakerPipeline(host("me"));
    this.them = new SpeakerPipeline(host("them"));
  }

  private send(msg: InPersonServerMsg) {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(msg));
  }

  message(msg: InPersonClientMsg) {
    if (msg.t === "ping") return this.send({ t: "pong" });
    if (msg.t === "start") {
      const mine = typeof msg.mine === "string" && baseLang(msg.mine) ? msg.mine : null;
      if (!mine) return this.send({ t: "error", code: "bad-request" });
      if (!sonioxConfigured()) return this.send({ t: "error", code: "unavailable" });
      this.mine = mine;
      this.names = Array.isArray(msg.names) ? msg.names.filter((x) => typeof x === "string").slice(0, 4).map((x) => x.slice(0, 40)) : [];
      this.words = Array.isArray(msg.words) ? msg.words.filter((x) => typeof x === "string").slice(0, 30).map((x) => x.slice(0, 40)) : [];
      const lang = sanitizeLang({ speaks: mine, auto: msg.auto, known: msg.known });
      this.auto = !!lang?.auto;
      this.known = lang?.known ?? [];
      this.startedAt ||= Date.now();
      this.setTheirs(typeof msg.theirs === "string" && baseLang(msg.theirs) && baseLang(msg.theirs) !== baseLang(mine) ? msg.theirs : null, false);
      log("inperson_start", { mine: baseLang(mine), theirs: baseLang(this.theirs), device: this.device, auto: this.auto, known: this.known.length, resumed: msg.resumed === true });
      this.send({ t: "ready" });
      // Be listening before the first word: connecting only when someone talks delays it.
      if (!this.stream) {
        this.open();
        if (this.idle) clearTimeout(this.idle);
        this.idle = setTimeout(() => this.stop("idle"), IDLE_CLOSE_MS);
      }
    } else if (msg.t === "theirs") {
      const t = typeof msg.lang === "string" && baseLang(msg.lang) && baseLang(msg.lang) !== baseLang(this.mine) ? msg.lang : null;
      if (t) {
        this.setTheirs(t, true);
        this.relisten("theirs");
      }
    } else if (msg.t === "mine") {
      const m = typeof msg.lang === "string" && baseLang(msg.lang) && baseLang(msg.lang) !== baseLang(this.theirs) ? msg.lang : null;
      if (m) {
        this.mine = m;
        this.setTheirs(this.theirs, false);
        this.relisten("mine");
      }
    } else if (msg.t === "speech") {
      if (!msg.on) this.speechEnded();
    } else if (msg.t === "end") {
      this.close("ended");
    }
  }

  /**
   * A language was changed by hand: listen for the new pair from the next word (the stream was
   * opened for the old pair, and would keep mishearing the new language until it went quiet).
   */
  private relisten(why: string) {
    if (this.stream) this.stop(`language:${why}`);
    this.pending = [];
  }

  /**
   * The languages whose words are mine: my own, and with detection on (once theirs is known) the
   * ones I was heard speaking before. Their language is always theirs.
   */
  private myLangs(): string[] {
    const mine = baseLang(this.mine)!;
    const theirs = baseLang(this.theirs);
    if (!this.auto || !theirs) return [mine];
    return [...new Set([mine, ...this.known])].filter((l) => l !== theirs);
  }

  private setTheirs(lang: string | null, tell: boolean) {
    this.theirs = lang;
    const mineAll = this.myLangs();
    this.me.setLanguages(this.mine, lang, mineAll.length > 1 ? { hints: mineAll, any: false } : null);
    this.them.setLanguages(lang ?? this.mine, lang ? this.mine : null);
    if (lang && tell) this.send({ t: "lang", theirs: lang });
  }

  /** `db`: the frame's level in dBFS (the phone's byte 0, less 120), when known. */
  audio(chunk: Buffer, db?: number) {
    if (!this.mine || !sonioxConfigured()) return;
    if (!this.stream) this.open();
    if (!this.stream) return; // Soniox refused us (key, credit): not again for every chunk of audio
    this.stream.sendAudio(chunk);
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop("idle"), IDLE_CLOSE_MS);
    // The phone only sends audio while someone is talking: this is a stretch of speech.
    const s = (this.stretch ??= { bytes: 0, voiced: 0, ok: true, words: false, stream: this.stream });
    s.bytes += chunk.length;
    if (db !== undefined && db >= VOICED_DB) s.voiced += chunk.length;
    // Connecting, reconnecting or another stream meanwhile: words missed then aren't the speaker's fault.
    if (!this.streamOk || s.stream !== this.stream) s.ok = false;
  }

  /**
   * The phone's speech ended: finish the sentence (finalize), and if Soniox gives no words at all
   * for a real stretch of speech, tell the phone it wasn't caught (too fast, quiet or far).
   */
  private speechEnded() {
    const sent = this.stream?.finalize() ?? false;
    const s = this.stretch;
    this.stretch = null;
    if (!s || !s.ok || s.words) return;
    const seconds = s.bytes / BYTES_PER_S;
    if (seconds < HEARD_MIN_S || s.voiced / BYTES_PER_S < VOICED_S) return;
    this.ending.add(s);
    // A finalize held back by its rate limit goes out up to 1.5 s later.
    setTimeout(() => {
      this.ending.delete(s);
      if (this.closed || s.words || !this.streamOk || this.stream !== s.stream) return;
      if (Date.now() - this.heardNoteAt < MISSED_EVERY_MS) return;
      this.heardNoteAt = Date.now();
      log("missed", { why: "heard", ms: Math.round(seconds * 1000) });
      this.send({ t: "missed", why: "heard" });
    }, MISSED_WAIT_MS + (sent ? 0 : 1500));
  }

  /** Words came from Soniox: the speech being sent, and any just ended, were heard. */
  private heard() {
    if (this.stretch) this.stretch.words = true;
    for (const s of this.ending) s.words = true;
  }

  private open() {
    if (Date.now() < this.fatalUntil) return;
    const source = baseLang(this.mine)!;
    const theirs = baseLang(this.theirs);
    const stream = new SonioxStream({
      source,
      target: null,
      ref: "inperson",
      // With detection on, the languages I was heard speaking before too.
      hints: [...new Set([source, ...(theirs ? [theirs] : []), ...(this.auto ? this.known : [])])],
      identify: true,
      context: sonioxContext(source, [...this.names, ...this.words]),
      // The phone's backlog (up to 45 s) often arrives while this stream is still connecting.
      bufferSeconds: 60,
    });
    this.stream = stream;
    this.streamOk = false;
    // A new stream starts a new sentence, and is told both languages when they are known.
    this.rehint = false;
    this.cur = null;
    this.ended = false;
    stream.on("ready", () => {
      if (this.stream === stream) this.streamOk = true;
      this.send({ t: "status", state: "ok" });
    });
    stream.on("tokens", (tokens: SonioxToken[]) => {
      if (this.stream !== stream) return;
      this.failures = 0;
      if (tokens.some((t) => t.translation_status !== "translation" && !END_TOKENS.has(t.text) && t.text.trim())) this.heard();
      this.route(tokens);
    });
    stream.on("drop", ({ fatal, reason }: { fatal: boolean; reason: string }) => {
      if (this.stream !== stream) return;
      this.streamSeconds += (Date.now() - stream.startedAt) / 1000;
      this.stream = null;
      this.streamOk = false;
      this.settleHeld();
      this.me.flush();
      this.them.flush();
      log("inperson_stream_drop", { fatal, reason, failures: this.failures });
      // The next audio reconnects: after repeated drops a little later each time, and after a
      // refusal (bad key, no credit) not for a minute (it used to reconnect on every audio chunk).
      if (fatal) this.fatalUntil = Date.now() + 60_000;
      else this.failures++;
      this.send({ t: "status", state: fatal ? "unavailable" : "paused" });
    });
    const delay = BACKOFF_MS[Math.min(this.failures, BACKOFF_MS.length - 1)];
    if (delay) setTimeout(() => this.stream === stream && stream.start(), delay);
    else stream.start();
  }

  /** The stream is going: words still waiting to be given to a side go where they'd settle. */
  private settleHeld() {
    if (this.held.length) this.route([{ text: "<fin>", is_final: true }], false);
    this.held = [];
    this.cur = null;
    this.ended = false;
  }

  /**
   * Each word to the side whose language it is in (see splitBySide). Soniox sends each finished
   * word once, and the words still being recognised again with every response: so finished words
   * decide who has the floor (waiting in `held` while that isn't clear yet), and the others are
   * only shown, on the side they would go to, and looked at afresh next time.
   */
  private route(tokens: SonioxToken[], fromStream = true) {
    const mine = new Set<string>(this.myLangs());
    const isMine = (l: string) => mine.has(l);
    const own = tokens.filter((t) => t.translation_status !== "translation");
    const live = own.filter((t) => !t.is_final);
    const done = splitBySide([...this.held, ...own.filter((t) => t.is_final)], isMine, { cur: this.cur, ended: this.ended });
    this.cur = done.cur;
    this.ended = done.run.length ? done.runAfterEnd : done.ended;
    this.held = done.run;
    const asLive = (t: SonioxToken) => (t.is_final ? { ...t, is_final: false } : t);
    const shown = splitBySide([...done.run.map(asLive), ...live], isMine, { cur: this.cur, ended: this.ended });
    shown.out[shown.runTo].push(...shown.run);
    const forMe = [...done.out.me, ...shown.out.me];
    let forThem = [...done.out.them, ...shown.out.them];
    if (!this.theirs) {
      // "Let them talk first": their words go to working out their language until it is known.
      const ends = forThem.filter((t) => END_TOKENS.has(t.text));
      const heard = this.detect(forThem.filter((t) => !END_TOKENS.has(t.text)));
      forThem = heard ? [...heard.filter((t) => t.is_final), ...ends, ...heard.filter((t) => !t.is_final)] : ends;
    }
    // Both every time: each response re-sends the words still being recognised, so a side with
    // none this time must drop the ones it showed last time.
    this.me.feed(forMe);
    this.them.feed(forThem);
    // Their language was worked out on a stream told only mine: at a pause (a sentence ended,
    // nothing unfinished, nobody talking) carry on with one that knows theirs too, or it would
    // listen for mine alone for the rest of the conversation (it only closes after 15 s quiet).
    const stream = this.stream;
    if (fromStream && this.rehint && stream && own.some((t) => END_TOKENS.has(t.text)) && !live.length && !this.held.length && Date.now() - stream.lastAudioAt > 300) {
      this.rehint = false;
      this.streamSeconds += (Date.now() - stream.startedAt) / 1000;
      stream.close();
      this.stream = null;
      log("inperson_stream_stop", { why: "rehint" });
      this.open();
    }
  }

  /**
   * "Let them talk first": settle their language from their first few words, counting words as
   * they are heard (not only once confirmed), so it shows up while they're still talking. Returns
   * their words so far, to be captioned straight away, once it is settled (else null).
   */
  private detect(unsure: SonioxToken[]): SonioxToken[] | null {
    for (const t of unsure) if (t.is_final) this.pending.push(t);
    if (this.pending.length > 80) this.pending.splice(0, this.pending.length - 80);
    const live = unsure.filter((t) => !t.is_final);
    const all = [...this.pending, ...live];
    const langs = new Set(all.map((t) => baseLang(t.language ?? "")).filter((l): l is NonNullable<typeof l> => !!l));
    for (const lang of langs) {
      const heard = all.filter((t) => baseLang(t.language ?? "") === lang);
      const text = heard.map((t) => t.text).join("");
      const words = text.trim().split(/\s+/).filter(Boolean).length;
      const cjk = /[぀-ヿ㐀-鿿가-힯]/.test(text);
      if (words < DETECT_WORDS && !(cjk && heard.length >= DETECT_WORDS)) continue;
      const full = langInfo(lang).code;
      log("inperson_detected", { lang: full });
      this.setTheirs(full, true);
      if (this.stream) this.rehint = true;
      this.pending = [];
      // Spaces and punctuation without a language tag go with their words.
      return all.filter((t) => !t.language || baseLang(t.language) === lang);
    }
    return null;
  }

  private stop(why: string) {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    this.settleHeld();
    this.streamOk = false;
    if (this.stream) {
      this.streamSeconds += (Date.now() - this.stream.startedAt) / 1000;
      this.stream.close();
      this.stream = null;
      log("inperson_stream_stop", { why });
    }
    this.me.flush();
    this.them.flush();
  }

  close(why: string) {
    this.closed = true;
    this.stop(why);
    this.me.stop();
    this.them.stop();
    if (this.startedAt) {
      const minutes = (Date.now() - this.startedAt) / 60000;
      append("calls", {
        room: "in-person",
        kind: "inperson",
        minutes: Math.round(minutes * 10) / 10,
        people: 2,
        langs: [baseLang(this.mine), baseLang(this.theirs)].filter(Boolean),
        devices: [this.device],
        captionMinutes: Math.round((this.streamSeconds / 60) * 10) / 10,
        estCostUsd: Math.round((this.streamSeconds / 3600) * 0.12 * 1000) / 1000,
      });
      this.startedAt = 0;
    }
  }
}
