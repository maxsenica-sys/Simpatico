import type { WebSocket } from "ws";
import { mayStart, useSeconds, validDevice } from "./usage";
/** How often a running conversation uses its free minutes. */
const USAGE_TICK_MS = 15_000;
import { baseLang, langInfo, sanitizeLang } from "../shared/lang";
import type { InPersonClientMsg, InPersonServerMsg } from "../shared/protocol";
import { log } from "./log";
import { SpeakerPipeline, type ReaderMsg, type SpeakerMsg } from "./pipeline";
import type { ContextLine } from "./refine";
import { SonioxStream, sonioxConfigured, type SonioxToken } from "./soniox";
import { SWITCH_RUN, tokenWeight } from "./spokenlang";
import { append } from "./store";
import { cleanLearned, sonioxContext } from "./vocab";

/** Finished lines kept in memory for "Not right?" (as calls keep theirs: rooms.ts). Never written anywhere unless reported. */
const RECENT_LINES = 60;
/** A report sent with the phone's own copy of the line (the server no longer has it): longest kept. */
const REPORT_MAX_CHARS = 600;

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
 * end) at least this long, with at least VOICED_S of it at a speaking level, for which Soniox,
 * once it had finished with it, gave no words. Not known within MISSED_GIVEUP_MS: nothing is said.
 * At most one note every MISSED_EVERY_MS.
 */
const HEARD_MIN_S = 1.2;
const VOICED_S = 0.5;
/**
 * A speaking level: at least VOICED_DB (dBFS; the phone's voice gate opens around -52 dB at the
 * quietest) and VOICED_ABOVE_DB above the stretch's own quiet (its quietest tenth: the second
 * before the speech and the pause after it). Measured against -50 dB alone, a café's or a
 * television's noise was all "speaking", and so was the gate reopening on a cup or a laugh.
 */
const VOICED_DB = -50;
const VOICED_ABOVE_DB = 10;
const MISSED_GIVEUP_MS = 8000;
const MISSED_EVERY_MS = 15_000;
/** The most audio kept since a speech end for a stream that knows their language (chunks of 0.1 s: see `tail`). */
const TAIL_CHUNKS = 50;

/** Seconds of a stretch at a speaking level (see VOICED_DB). */
export function voicedSeconds(levels: [number, number][]): number {
  if (!levels.length) return 0;
  const sorted = levels.map((l) => l[0]).sort((a, b) => a - b);
  const bar = Math.max(VOICED_DB, sorted[Math.floor(sorted.length * 0.1)] + VOICED_ABOVE_DB);
  return levels.reduce((n, [db, bytes]) => n + (db >= bar ? bytes : 0), 0) / BYTES_PER_S;
}
/** 16 kHz, 16-bit mono. */
const BYTES_PER_S = 32_000;

/** One stretch of speech as the phone sent it: its chunks' levels (dBFS) and sizes. */
type Stretch = {
  levels: [number, number][];
  bytes: number;
  ok: boolean;
  words: boolean;
  stream: SonioxStream | null;
  /** Where it ends on the stream's clock, and which "<fin>" (counted on the stream) answers its finalize. */
  endMs?: number;
  fin?: number;
  timer?: NodeJS.Timeout;
};

type Side = "me" | "them";
/** Where the words given out so far left off (carried from one response to the next). */
export type SplitState = {
  /** Who has the floor since the last endpoint (null: nobody yet). */
  cur: Side | null;
  /** The last word given out ended a sentence, or a pause followed it: a new turn may start here. */
  ended: boolean;
  /** Where the last word given out ended (Soniox's end_ms), when known. */
  at?: number;
  /** Whose the last word given out since the last endpoint was. */
  last?: Side | null;
};
type Split = {
  out: Record<Side, SonioxToken[]>;
  /** Words at the end not yet clearly anyone's (fewer than SWITCH_RUN letters), and where they'd go. */
  run: SonioxToken[];
  runTo: Side;
  cur: Side | null;
  /** The state to carry on from next time, when the run is looked at again (as it was before the run). */
  next: SplitState;
  /** Whose line each finished "<end>" in `out` ended, in the order the lines ended. */
  order: Side[];
};
/**
 * A pause this long (by Soniox's word timings) between two words is a place a turn can change:
 * people answer each other within half a second, and a stretch of speech only ends (the phone's
 * voice gate) after 0.7 s of quiet, so a quick "Evet" with no full stop before or after it was
 * glued to the question.
 */
export const TURN_GAP_MS = 500;
/**
 * The phone's speech ended (its voice gate closed after 0.7 s of quiet): a turn boundary on the
 * stream's clock, placed this far before the audio's end, inside that quiet.
 */
export const CUT_BACK_MS = 300;
const END: SonioxToken = { text: "<end>", is_final: true };
/** Thai, Chinese, Japanese and Korean (as spokenlang.ts counts them): no spaces to tell words by. */
const UNSPACED = /[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/u;

/**
 * Who said which words. Soniox tags every word with a language, but now and then a word gets
 * the wrong one (accents), and people drop words of the other language into theirs (a Turkish
 * speaker's "party", "OK", "meeting"). Sent word by word to the side of its tag, such a word left
 * a hole in the sentence and turned up on the other half as something the other person said,
 * translated on its own. So, as in spokenlang.ts, the floor changes hands only on a run of
 * SWITCH_RUN letters in the other side's language, or where a turn can change; shorter runs inside
 * a sentence stay with the speaker. Words with no language tag, spaces and punctuation go with the
 * words around them (they used to go to my side whoever was talking).
 *
 * The run must also be more than one word. A place, a brand or a borrowed word is often long
 * ("Melbourne", "Instagram", "presentation": SWITCH_RUN letters on its own), and one such word
 * in a sentence used to take the floor: the sentence was cut in three, and the word translated
 * alone on the other half. One word, however long, is a short run like any other: it stays with
 * the speaker if it began inside their sentence, and is the other person's if it began where a
 * turn can change (a one-word reply: "Kesinlikle", "Absolutely") or more of their words follow.
 *
 * Where a turn can change: an endpoint ("<end>", "<fin>"), the end of a sentence (". ? !"), a pause
 * of TURN_GAP_MS between words, and `cuts` (where the phone's speech ended, on the stream's clock:
 * these count as an endpoint even when the finalize that would have put a "<fin>" there was never
 * sent, as in quick exchanges). A run of the other side's words between two such places is a whole
 * utterance of theirs however short ("Do you want tea?" "Evet." / "Nasılsın?" "Good."). When the
 * floor changes hands at one, the line of whoever spoke before is ended too ("<end>"), so their
 * sentence is translated now instead of after the reply.
 *
 * `until`: where the words still being recognised begin, so a cut before them ends the finished
 * words now.
 */
export function splitBySide(
  tokens: SonioxToken[],
  isMine: (lang: string) => boolean,
  start: SplitState,
  opts: { cuts?: number[]; until?: number } = {},
): Split {
  const out: Record<Side, SonioxToken[]> = { me: [], them: [] };
  const order: Side[] = [];
  const cuts = opts.cuts ?? [];
  let { cur, ended } = start;
  let last: Side | null = start.last ?? null;
  // Where the last word looked at ended (given out or in the run), and the last one given out.
  let seen = start.at;
  let givenAt = start.at;
  // The run: words not given out yet. While someone has the floor, only the other side's words
  // (and the spaces and punctuation among them); at the start of a sentence, everyone's, until
  // one side has SWITCH_RUN letters and more than the other ("Bu akşam party var mı" is theirs).
  let run: SonioxToken[] = [];
  let runSide: Side | null = null;
  let weight = { me: 0, them: 0 };
  // Words of each side in the run (Soniox's tokens are pieces of words: a new word starts with a space).
  let words = { me: 0, them: 0 };
  let runAfterEnd = false;
  let before: SplitState = { cur, ended, at: givenAt, last };
  const startRun = () => {
    runAfterEnd = ended;
    before = { cur, ended, at: givenAt, last };
  };
  const give = (side: Side, toks: SonioxToken[]) => {
    const first = toks.find((t) => t.text.trim());
    // The floor changes hands where a turn can change: the line before it is finished.
    if (first && last && last !== side && ended) {
      out[last].push({ ...END, is_final: first.is_final });
      if (first.is_final) order.push(last);
    }
    out[side].push(...toks);
    for (const t of toks) {
      if (!t.text.trim()) continue;
      ended = SENTENCE_END.test(t.text);
      last = side;
      if (tokenWeight(t.text) && t.end_ms !== undefined) givenAt = t.end_ms;
    }
  };
  // Whose the run is: whoever said most of it. (One word doesn't outweigh several, however long:
  // "Vivo en Melbourne" is theirs, with more letters tagged as my language than as theirs.)
  const lead = (): Side | null => {
    if (words.me === 1 && words.them >= 2) return "them";
    if (words.them === 1 && words.me >= 2) return "me";
    return weight.me > weight.them ? "me" : weight.them > weight.me ? "them" : runSide;
  };
  // Where the words of a run go if it ends before it is long enough to change hands.
  const runTo = (): Side => (cur && !runAfterEnd ? cur : (lead() ?? cur ?? "me"));
  const clear = () => {
    run = [];
    runSide = null;
    weight = { me: 0, them: 0 };
    words = { me: 0, them: 0 };
  };
  /** The sentence ends: a run left at its end is the other person's if it began a turn. */
  const endpoint = (tok: SonioxToken) => {
    if (run.length) give(runTo(), run);
    clear();
    out.me.push(tok);
    out.them.push(tok);
    // Both lines end here: the one of whoever spoke last, last.
    if (tok.is_final) order.push(last === "me" ? "them" : "me", last ?? "them");
    cur = null;
    ended = false;
    last = null;
  };
  const cutBetween = (from: number | undefined, to: number | undefined) =>
    from !== undefined && to !== undefined && cuts.some((c) => from <= c && to >= c);
  for (const tok of tokens) {
    if (END_TOKENS.has(tok.text)) {
      endpoint(tok);
      continue;
    }
    const lang = baseLang(tok.language ?? "");
    const side: Side | null = lang ? (isMine(lang) ? "me" : "them") : null;
    const w = tokenWeight(tok.text);
    if (w && tok.start_ms !== undefined && seen !== undefined) {
      // (Not again where an endpoint already is: Soniox's "<fin>" for that speech end came first.)
      if (cutBetween(seen, tok.start_ms)) {
        if (last || run.length) endpoint({ ...END, is_final: tok.is_final });
      }
      else if (tok.start_ms - seen >= TURN_GAP_MS) {
        // A pause. A run that began where a turn can change ends at one too: a whole utterance,
        // whoever's it is. A run that began inside a sentence stays with the speaker.
        if (run.length) {
          const whole = runAfterEnd || !cur;
          give(whole ? (lead() ?? cur ?? "me") : cur!, run);
          if (whole) cur = null;
          clear();
        }
        ended = true;
      }
    }
    if (w && tok.end_ms !== undefined) seen = tok.end_ms;
    if (!side || !w) {
      if (run.length || !cur) {
        if (!run.length) startRun();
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
    if (!run.length) startRun();
    runSide = side;
    // A new word: the side's first in the run, or one with a space before it (the other tokens are
    // more pieces of the same word: "Melb" "ourne" "'a"). Scripts written without spaces count by
    // length alone, as before.
    if (!weight[side] || /^\s/.test(tok.text) || /\s$/.test(run.at(-1)?.text ?? "")) words[side]++;
    if (UNSPACED.test(tok.text)) words[side] += 2;
    run.push(tok);
    weight[side] += w;
    const to = lead();
    if (to && weight[to] >= SWITCH_RUN && words[to] >= 2) {
      cur = to;
      give(to, run);
      clear();
    }
  }
  // The phone's speech ended before the words still being recognised: the finished ones are a turn.
  if ((last || run.length) && cutBetween(seen, opts.until)) endpoint({ ...END });
  return { out, run, runTo: runTo(), cur, next: run.length ? before : { cur, ended, at: givenAt, last }, order };
}

/**
 * "Let them talk first": their sentences among the words kept until their language is known
 * (`toks`: words, with the endpoints between them), whole: every word of a sentence that has
 * words of their language in it. Only the words tagged with it used to be kept, so their first
 * sentence lost every word Soniox tagged as a sister language (Turkish as Azerbaijani, Hindi as
 * Urdu) and every borrowed word of mine in it ("OK"). A sentence with none of their language in it
 * (a noise, a stray word heard earlier) is still left out.
 */
function sentencesIn(toks: SonioxToken[], lang: string): SonioxToken[] {
  const lines: SonioxToken[][] = [[]];
  for (const t of toks) {
    if (END_TOKENS.has(t.text)) lines.push([]);
    else lines.at(-1)!.push(t);
  }
  return lines.filter((l) => l.some((t) => baseLang(t.language ?? "") === lang)).flat();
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
  /** Names and words this phone learned from its own conversations, by base language (lib/learned.ts). */
  private learned: Record<string, string[]> = {};
  /** Finished lines, for "Not right?" (memory only, like a call's: see reportLine in rooms.ts). */
  private recent = new Map<string, { by: "me" | "them"; source: string; translation: string; from: string; to: string }>();
  /** "Detect my language automatically", and the languages I was heard speaking before. */
  private auto = false;
  private known: string[] = [];
  /** Who has the floor, and finished words not yet clearly anyone's (see splitBySide). */
  private split: SplitState = { cur: null, ended: false };
  private held: SonioxToken[] = [];
  /** The words still being recognised in the stream's last response (kept if the stream goes: settleHeld). */
  private live: SonioxToken[] = [];
  /** Where the phone's speech ended, on the current stream's clock (turn boundaries: splitBySide). */
  private cuts: number[] = [];
  /** "<fin>"s the current stream has sent (each answers one finalize). */
  private fins = 0;
  /** Their language was just worked out: listen for it too from the next pause (see route). */
  private rehint = false;
  /**
   * While the stream doesn't know their language yet: the audio given to it since the finalize
   * sent at the last speech end, which the stream that does know it starts with (see route).
   * Null: not known (no speech end yet, its finalize was held back, or too much since).
   */
  private tail: Buffer[] | null = null;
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
      learned: (lang: string) => this.learned[baseLang(lang) ?? lang] ?? [],
      settled: (id: string, source: string, translation: string, lang: string) => {
        const key = id.replace(/~s$/, "");
        const mine = side === "me";
        const from = baseLang(lang) || (baseLang(mine ? this.mine : this.theirs) ?? "");
        const to = baseLang(mine ? this.theirs : this.mine) ?? "";
        this.recent.delete(key);
        this.recent.set(key, { by: side, source, translation, from, to });
        if (this.recent.size > RECENT_LINES) this.recent.delete(this.recent.keys().next().value!);
      },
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
      // Free minutes: the phone's owner uses them (a carried-on conversation isn't stopped at the door).
      const dev = validDevice(msg.device) ? msg.device : undefined;
      if (!this.device_ && !msg.resumed && !mayStart(dev)) return this.send({ t: "error", code: "limit" });
      this.device_ ??= dev;
      this.meter ??= setInterval(() => this.useMinutes(), USAGE_TICK_MS);
      this.mine = mine;
      this.names = Array.isArray(msg.names) ? msg.names.filter((x) => typeof x === "string").slice(0, 4).map((x) => x.slice(0, 40)) : [];
      this.words = Array.isArray(msg.words) ? msg.words.filter((x) => typeof x === "string").slice(0, 30).map((x) => x.slice(0, 40)) : [];
      this.learned = cleanLearned(msg.learned) ?? {};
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
        // Picked by hand before it could be worked out: what they have said so far was being kept
        // for that moment (see detect), and is shown and translated now. It used to be thrown away.
        // (With the finished words still waiting for a side: they are in no line yet.)
        const waiting = this.theirs ? [] : sentencesIn([...this.pending, ...this.held], baseLang(t)!);
        // (Whether the two sides are given new languages, which settles their open lines: see
        // SpeakerPipeline.setLanguages.)
        const settled = baseLang(t) !== baseLang(this.theirs);
        this.setTheirs(t, true);
        if (waiting.length) this.them.feed([...waiting, END]);
        this.relisten("theirs", settled);
      }
    } else if (msg.t === "mine") {
      const m = typeof msg.lang === "string" && baseLang(msg.lang) && baseLang(msg.lang) !== baseLang(this.theirs) ? msg.lang : null;
      if (m) {
        const settled = baseLang(m) !== baseLang(this.mine) || !this.theirs;
        this.mine = m;
        this.setTheirs(this.theirs, false);
        this.relisten("mine", settled);
      }
    } else if (msg.t === "speech") {
      if (!msg.on) this.speechEnded();
    } else if (msg.t === "report") {
      this.report(msg);
    } else if (msg.t === "end") {
      this.close("ended");
    }
  }

  /**
   * "Not right?" on a caption: save that one line (what was said, its translation and the two
   * languages) so translations can be improved, exactly as a call does (rooms.ts reportLine). The
   * only words of an In person conversation ever stored, and only because someone asked.
   */
  private report(msg: Extract<InPersonClientMsg, { t: "report" }>) {
    if (typeof msg.id !== "string") return;
    let line = this.recent.get(msg.id.replace(/~s$/, ""));
    if (!line) {
      // From before a reconnection (this session never saw it): the phone's own copy of the line.
      const clean = (x: unknown) => (typeof x === "string" ? x.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, REPORT_MAX_CHARS) : "");
      const source = clean(msg.source);
      const translation = clean(msg.translation);
      const by = msg.by === "them" ? "them" : msg.by === "me" ? "me" : null;
      if (!source || !translation || !by) return;
      const from = baseLang(by === "me" ? this.mine : this.theirs) ?? "";
      const to = baseLang(by === "me" ? this.theirs : this.mine) ?? "";
      line = { by, source, translation, from, to };
    }
    this.recent.delete(msg.id.replace(/~s$/, ""));
    append("reports", { source: line.source, translation: line.translation, from: line.from, to: line.to, readerReads: line.to, kind: "inperson" });
    log("translation_reported", { room: "in-person", from: line.from, to: line.to });
  }

  /**
   * A language was changed by hand: listen for the new pair from the next word (the stream was
   * opened for the old pair, and would keep mishearing the new language until it went quiet).
   */
  private relisten(why: string, settled: boolean) {
    // The two sides were just given their new languages, which settled their open lines as they
    // were shown: the words still being recognised, and the finished ones waiting for a side, are
    // in those lines already. Given out again when the stream stops, they made a second line.
    if (settled) {
      this.held = [];
      this.live = [];
    }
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
    if (!this.mine || !sonioxConfigured() || this.usage === "stop") return;
    if (!this.stream) this.open();
    if (!this.stream) return; // Soniox refused us (key, credit): not again for every chunk of audio
    this.stream.sendAudio(chunk);
    if (this.tail && this.tail.push(chunk) > TAIL_CHUNKS) this.tail = null;
    if (this.idle) clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop("idle"), IDLE_CLOSE_MS);
    // The phone only sends audio while someone is talking: this is a stretch of speech.
    const s = (this.stretch ??= { levels: [], bytes: 0, ok: true, words: false, stream: this.stream });
    s.bytes += chunk.length;
    if (db !== undefined && s.levels.length < 6000) s.levels.push([db, chunk.length]);
    // Connecting, reconnecting or another stream meanwhile: words missed then aren't the speaker's fault.
    if (!this.streamOk || s.stream !== this.stream) s.ok = false;
  }

  /**
   * The phone's speech ended: finish the sentence (finalize), mark the turn boundary on the
   * stream's clock (see splitBySide), and if Soniox, once it has finished with this stretch, gave no
   * words at all for real speech in it, tell the phone it wasn't caught (too fast, quiet or far).
   */
  private speechEnded() {
    const stream = this.stream;
    const sent = stream?.finalize() ?? false;
    // Everything up to here is finished by the "<fin>" that answers this finalize; what the phone
    // sends from now on is kept, for a stream that knows their language (see route).
    this.tail = sent && (this.rehint || !this.theirs) ? [] : null;
    if (stream) {
      this.cuts.push(stream.audioMs - CUT_BACK_MS);
      if (this.cuts.length > 20) this.cuts.shift();
    }
    const s = this.stretch;
    this.stretch = null;
    if (!s || !s.ok || s.words || !stream || s.stream !== stream) return;
    if (s.bytes / BYTES_PER_S < HEARD_MIN_S || voicedSeconds(s.levels) < VOICED_S) return;
    // Judged once Soniox has finished with it: when the "<fin>" for its finalize comes (one held
    // back by the rate limit is sent a moment later, so it's the next one), or it reports its final
    // words reach past it. It used to be judged 2.5 s after the speech end, however far behind
    // Soniox was: the phone's backlog after a dropped connection arrives all at once, and its
    // words came later than that, so speech that was recognised was reported as not caught.
    s.endMs = stream.audioMs - CUT_BACK_MS;
    s.fin = stream.finalizesSent + (sent ? 0 : 1);
    this.ending.add(s);
    // No answer by then (Soniox far behind, the stream gone): nobody knows, so nothing is said.
    s.timer = setTimeout(() => this.ending.delete(s), MISSED_GIVEUP_MS);
  }

  /** Words came from Soniox: the speech being sent, and any just ended, were heard. */
  private heard() {
    if (this.stretch) this.stretch.words = true;
    for (const s of this.ending) s.words = true;
  }

  /** Stretches Soniox has now finished with (see speechEnded): any that gave no words are told. */
  private judge(finalMs?: number) {
    for (const s of [...this.ending]) {
      if (s.stream !== this.stream) {
        this.forget(s);
        continue;
      }
      if (this.fins < s.fin! && !(finalMs !== undefined && finalMs >= s.endMs!)) continue;
      this.forget(s);
      if (this.closed || s.words || !this.streamOk) continue;
      if (Date.now() - this.heardNoteAt < MISSED_EVERY_MS) continue;
      this.heardNoteAt = Date.now();
      log("missed", { why: "heard", ms: Math.round((s.bytes / BYTES_PER_S) * 1000), voiced: Math.round(voicedSeconds(s.levels) * 1000) });
      this.send({ t: "missed", why: "heard" });
    }
  }

  private forget(s: Stretch) {
    this.ending.delete(s);
    if (s.timer) clearTimeout(s.timer);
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
      // One stream hears both people: both languages' names and words (the budget shared fairly),
      // and the words this phone learned in each. With detection on and theirs not known yet,
      // the languages I was heard speaking before stand in.
      context: sonioxContext([source, ...(theirs ? [theirs] : this.auto ? this.known : [])], [...this.names, ...this.words], { learned: this.learned, setting: "inperson" }),
      // The phone's backlog (up to 45 s) often arrives while this stream is still connecting.
      bufferSeconds: 60,
      // One per stretch of speech, so a quick reply is finished (and translated) straight away.
      finalizeEveryMs: 600,
    });
    this.stream = stream;
    this.streamOk = false;
    // A new stream starts a new sentence (and a new clock), and is told both languages when they are known.
    this.rehint = false;
    this.tail = null;
    this.split = { cur: null, ended: false };
    this.live = [];
    this.cuts = [];
    this.fins = 0;
    stream.on("ready", () => {
      if (this.stream === stream) this.streamOk = true;
      this.send({ t: "status", state: "ok" });
    });
    stream.on("tokens", (tokens: SonioxToken[]) => {
      if (this.stream !== stream) return;
      this.failures = 0;
      if (tokens.some((t) => t.translation_status !== "translation" && !END_TOKENS.has(t.text) && t.text.trim())) this.heard();
      this.fins += tokens.filter((t) => t.text === "<fin>").length;
      this.route(tokens);
      if (this.stream === stream) this.judge();
    });
    stream.on("progress", (finalMs: number) => {
      if (this.stream === stream) this.judge(finalMs);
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

  /**
   * The stream is going: words still waiting to be given to a side go where they'd settle, and
   * the words still being recognised, which this stream will never finish, are kept as they were
   * heard (as a call keeps them: SpeakerPipeline.flushOpen). They used to be dropped whenever a
   * word was waiting: "Evet lütfen" settled as "Evet".
   */
  private settleHeld() {
    if (this.held.length || this.live.length) this.route([...this.live.map((t) => ({ ...t, is_final: true })), { text: "<fin>", is_final: true }], false);
    this.held = [];
    this.live = [];
    this.split = { cur: null, ended: false };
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
    this.live = live;
    // Where the words still being recognised begin: a speech end before them ends the finished ones.
    const until = live.find((t) => tokenWeight(t.text) && t.start_ms !== undefined)?.start_ms;
    const done = splitBySide([...this.held, ...own.filter((t) => t.is_final)], isMine, this.split, { cuts: this.cuts, until });
    this.split = done.next;
    this.held = done.run;
    const at = this.split.at;
    if (at !== undefined) this.cuts = this.cuts.filter((c) => c >= at);
    const asLive = (t: SonioxToken) => (t.is_final ? { ...t, is_final: false } : t);
    const shown = splitBySide([...done.run.map(asLive), ...live], isMine, this.split, { cuts: this.cuts });
    shown.out[shown.runTo].push(...shown.run);
    if (!this.theirs) {
      // "Let them talk first": their words go to working out their language until it is known.
      let forThem = [...done.out.them, ...shown.out.them];
      const ends = forThem.filter((t) => END_TOKENS.has(t.text));
      const heard = this.detect(forThem);
      forThem = heard ? [...heard.filter((t) => t.is_final), ...ends, ...heard.filter((t) => !t.is_final)] : ends;
      this.me.feed([...done.out.me, ...shown.out.me]);
      this.them.feed(forThem);
    } else {
      // Lines that end in this response are given to their sides in the order they ended, so each
      // is recorded, and translated, with the conversation that came before it. My side used to be
      // given all of its words first: my short reply to their question (both end at the same
      // "<fin>") was translated without the question, which was then recorded after its answer.
      const lines = (toks: SonioxToken[]) => {
        const all: SonioxToken[][] = [[]];
        for (const t of toks) {
          all.at(-1)!.push(t);
          if (t.is_final && END_TOKENS.has(t.text)) all.push([]);
        }
        return all;
      };
      const left = { me: lines(done.out.me), them: lines(done.out.them) };
      for (const side of done.order) if (left[side].length > 1) (side === "me" ? this.me : this.them).feed(left[side].shift()!);
      // Both every time: each response re-sends the words still being recognised, so a side with
      // none this time must drop the ones it showed last time.
      this.me.feed([...left.me.flat(), ...shown.out.me]);
      this.them.feed([...left.them.flat(), ...shown.out.them]);
    }
    // Their language was worked out on a stream told only mine: at a pause (a sentence ended,
    // nothing unfinished, nobody talking) carry on with one that knows theirs too, or it would
    // listen for mine alone for the rest of the conversation (it only closes after 15 s quiet).
    const stream = this.stream;
    if (fromStream && this.rehint && stream && own.some((t) => END_TOKENS.has(t.text)) && !live.length && !this.held.length) {
      // "Nobody talking" was a gap in the audio. The phone now sends everything it hears while a
      // conversation is going, so there is no gap, and the stream was never changed: it listened
      // for my language alone for as long as people kept talking. So the other moment is the
      // "<fin>" that answers the finalize of the last speech end, with no word after it: the old
      // stream has finished everything before that finalize, and the audio sent since (`tail`)
      // goes to the new stream, so nothing said meanwhile is lost and nothing is heard twice.
      const fin = own.map((t) => t.text).lastIndexOf("<fin>");
      const answered = !!this.tail && fin >= 0 && this.fins >= stream.finalizesSent && !own.slice(fin + 1).some((t) => t.text.trim());
      if (answered || Date.now() - stream.lastAudioAt > 300) {
        const again = answered ? this.tail! : [];
        this.rehint = false;
        this.streamSeconds += (Date.now() - stream.startedAt) / 1000;
        stream.close();
        this.stream = null;
        log("inperson_stream_stop", { why: "rehint" });
        this.open();
        // (None if Soniox has just refused us: see open.)
        const next = this.stream as SonioxStream | null;
        for (const chunk of again) next?.sendAudio(chunk);
      }
    }
  }

  /**
   * "Let them talk first": settle their language from their first few words, counting words as
   * they are heard (not only once confirmed), so it shows up while they're still talking. Returns
   * their words so far, to be captioned straight away, once it is settled (else null).
   */
  private detect(unsure: SonioxToken[]): SonioxToken[] | null {
    // Finished words are kept with the endpoints between them: where each of their sentences ended.
    for (const t of unsure) if (t.is_final) this.pending.push(t);
    if (this.pending.length > 80) this.pending.splice(0, this.pending.length - 80);
    const live = unsure.filter((t) => !t.is_final && !END_TOKENS.has(t.text));
    const all = [...this.pending, ...live];
    const said = all.filter((t) => !END_TOKENS.has(t.text));
    const langs = new Set(said.map((t) => baseLang(t.language ?? "")).filter((l): l is NonNullable<typeof l> => !!l));
    for (const lang of langs) {
      const heard = said.filter((t) => baseLang(t.language ?? "") === lang);
      const text = heard.map((t) => t.text).join("");
      const words = text.trim().split(/\s+/).filter(Boolean).length;
      const cjk = /[぀-ヿ㐀-鿿가-힯]/.test(text);
      if (words < DETECT_WORDS && !(cjk && heard.length >= DETECT_WORDS)) continue;
      const full = langInfo(lang).code;
      log("inperson_detected", { lang: full });
      this.setTheirs(full, true);
      if (this.stream) this.rehint = true;
      this.pending = [];
      return sentencesIn(all, lang);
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

  /** The phone whose free minutes this uses; the meter; out of minutes (see server/usage.ts). */
  private device_: string | undefined;
  private meter: NodeJS.Timeout | null = null;
  private outAt = { at: null as number | null };
  private usage: "ok" | "out" | "stop" = "ok";
  private useMinutes() {
    // Only while the speech recognition is running (what costs): a phone left quiet uses nothing.
    if (!this.stream || this.usage === "stop") return;
    const state = useSeconds(this.device_, USAGE_TICK_MS / 1000, this.outAt);
    if (state === this.usage) return;
    this.usage = state;
    if (state === "ok") return;
    log("usage_" + state, { ref: "inperson" });
    this.send({ t: "usage", state });
    if (state === "stop") this.stop("limit");
  }

  close(why: string) {
    this.closed = true;
    if (this.meter) clearInterval(this.meter);
    this.meter = null;
    for (const s of [...this.ending]) this.forget(s);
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
