/**
 * What a phone makes of the server's caption messages: the captions on screen and the lines of
 * the messages (which are also what gets saved, lib/saved.ts). One place for both call engines
 * (lib/call.ts in the page, lib/nativeCall.ts for the iPhone app's own), so the same messages
 * always give the same words. Nothing here leaves the phone.
 *
 * What the server sends (server/pipeline.ts, server/rooms.ts), and what is relied on:
 *  - a caption is sent whole each time: `text` (settled words) replaces what was shown, it is never
 *    added to it. Usually it is longer than before; when a sentence's last phrase could not be
 *    translated, the whole sentence's translation takes its place (other words altogether);
 *  - `tail` is the faint preview after the settled words: replaced each time, gone when absent,
 *    never part of the messages;
 *  - "final" or "refined" comes once per line. With no words it means the line was taken back;
 *  - both languages of a line (the "pair") come just BEFORE its finished caption, so for a short
 *    sentence before the line exists here;
 *  - a line whose speaker left, or whose connection dropped, may never be marked finished at all.
 */
import type { Caption, TranscriptLine } from "./call";
import type { CaptionStage } from "@/shared/protocol";

/** A finished caption stays in the call's list this long (the call screen keeps its own history). */
const SETTLED_KEEP_MS = 30_000;
/**
 * A line that has heard nothing more for this long is kept as it stands. Longer than the server
 * can take to finish a sentence: it closes one after 15 s of silence at most, and then gives its
 * last phrase three tries and the whole sentence one (about 20 s at worst).
 */
export const STALE_MS = 45_000;
/** A timer that fires this much later than it was set for: the page was asleep meanwhile. */
const SLEPT_MS = 5000;
/** Pairs waiting for their line: a few at most (in a group, also those of languages I don't read). */
const PAIRS_MAX = 40;

export type Words = { captions: Caption[]; transcript: TranscriptLine[] };
type CaptionMsg = { id: string; from: string; stage: CaptionStage; text: string; tail?: string };
type NewLine = Omit<TranscriptLine, "at" | "seen" | "kept">;

const finished = (stage: CaptionStage) => stage === "final" || stage === "refined";
/** A line's id without the reading style's mark: the pair of a line is sent under either. */
const base = (id: string) => id.replace(/~s$/, "");

/**
 * When each line of a call first appeared on this phone, by its id: ids and times only, never
 * words. A page that comes back mid-call (the phone took its memory back, a reload) replays the
 * app's record of the call, which has no times in it: without these every line would be dated
 * "now", and the saved conversation, which tells lines apart by their time (lib/saved.ts
 * mergeLines), would hold each of them twice.
 */
export class LineTimes {
  private static KEY = "talk.lineAt";
  private static MAX = 1000;
  private at = new Map<string, number>();
  private writing = false;

  constructor(private room: string) {
    try {
      const v = JSON.parse(localStorage.getItem(LineTimes.KEY) ?? "null") as { room?: unknown; at?: unknown } | null;
      if (v && v.room === room && v.at && typeof v.at === "object") for (const [id, t] of Object.entries(v.at)) if (typeof t === "number") this.at.set(id, t);
    } catch {}
  }

  get(id: string): number | undefined {
    return this.at.get(id);
  }

  set(id: string, at: number) {
    this.at.set(id, at);
    if (this.at.size > LineTimes.MAX) this.at.delete(this.at.keys().next().value!);
    // Written once per burst (a replay names hundreds of lines at once).
    if (this.writing) return;
    this.writing = true;
    queueMicrotask(() => {
      this.writing = false;
      try {
        localStorage.setItem(LineTimes.KEY, JSON.stringify({ room: this.room, at: Object.fromEntries(this.at) }));
      } catch {}
    });
  }
}

export class CallWords {
  /** Both languages of a line that is not in the messages yet. */
  private pairs = new Map<string, { source: string; translation: string }>();
  /** The latest time given to a line. */
  private last = 0;
  /** Since when this phone has been able to hear the server (see `back`). */
  private since = 0;

  /** `times`: where a replayed line finds the time it first had (the app's engine only). */
  constructor(private times: LineTimes | null = null) {}

  /** A caption of what someone said. `replaying`: from the app's record of the call so far, not to be shown as live. */
  caption(s: Words, m: CaptionMsg, now: number, replaying = false): Words {
    const done = finished(m.stage);
    const had = s.transcript.find((l) => l.id === m.id);
    // A finished line never changes again: a repeated or late message for it is dropped. (It used
    // to be dropped only while the finished caption was still listed: after that a late passing
    // message put the line back to "still being said", and it was no longer saved.)
    if (had?.final && !had.kept) return s;
    let captions = s.captions;
    if (!replaying) {
      captions = s.captions.filter((c) => c.doneAt === null || now - c.doneAt < SETTLED_KEEP_MS);
      const i = captions.findIndex((c) => c.id === m.id);
      if (i >= 0) {
        if (captions[i].doneAt !== null && finished(captions[i].stage)) return s;
        captions[i] = { ...captions[i], text: m.text, tail: m.tail, stage: m.stage, updatedAt: now, doneAt: done ? now : null };
      } else if (m.text || m.tail) captions.push({ id: m.id, from: m.from, text: m.text, tail: m.tail, stage: m.stage, updatedAt: now, doneAt: done ? now : null });
      captions = captions.filter((c) => c.text || c.tail);
    }
    // The messages keep settled words only, never the preview. A line that ends with no words was
    // taken back (the recogniser dropped them): it leaves the messages too.
    if (!m.text && !done) return { captions, transcript: s.transcript };
    return { captions, transcript: this.upsert(s.transcript, { id: m.id, who: "them", from: m.from, text: m.text, final: done }, now, replaying) };
  }

  /** My own words, as the server recognised them. */
  own(s: Words, m: { id: string; text: string; final: boolean }, now: number, replaying = false): Words {
    return { captions: s.captions, transcript: this.upsert(s.transcript, { id: m.id, who: "me", from: null, text: m.text, final: m.final }, now, replaying) };
  }

  /**
   * Both languages of a line. The server sends them just before the line's finished caption: for
   * a short sentence (nothing shown until it is finished) the line is not here yet, so they wait
   * for it. (They used to be dropped: short sentences were saved in one language only.)
   */
  pair(s: Words, m: { id: string; source: string; translation: string }): Words {
    const b = base(m.id);
    if (!s.transcript.some((l) => base(l.id) === b)) {
      this.pairs.set(b, { source: m.source, translation: m.translation });
      if (this.pairs.size > PAIRS_MAX) this.pairs.delete(this.pairs.keys().next().value!);
      return s;
    }
    return { captions: s.captions, transcript: s.transcript.map((l) => (base(l.id) === b ? { ...l, other: l.who === "me" ? m.translation : m.source } : l)) };
  }

  /** A line that is not words (a photo or video someone sent). Null: it is in the messages already. */
  media(s: Words, line: NewLine, now: number, replaying = false): Words | null {
    if (s.transcript.some((l) => l.id === line.id)) return null;
    return { captions: s.captions, transcript: [...s.transcript, { ...line, at: this.stamp(line.id, now, replaying) }] };
  }

  /**
   * Lines still waiting for their last words are kept as they stand: those of `from`, who left the
   * call, or all of them (the call is over here). The server stops a speaker's captions when they
   * go, and never marks the sentence in flight finished: it used to stay "still being said" for
   * good, and the last thing someone said before hanging up was missing from the saved conversation.
   */
  settle(s: Words, from?: string): Words {
    const waiting = (l: TranscriptLine) => !l.final && !l.media && !!l.text && (from === undefined || l.from === from);
    if (!s.transcript.some(waiting)) return s;
    return { captions: s.captions, transcript: s.transcript.map((l) => (waiting(l) ? { ...l, final: true, kept: true } : l)) };
  }

  /**
   * This phone can hear the server again (its connection was down, or the page was asleep): what
   * it missed arrives in one go now, so every waiting line's wait starts afresh. Silence while
   * nothing could be heard says nothing about a line.
   */
  back(now: number) {
    this.since = now;
  }

  /** When each waiting line was last heard from: its caption (a preview counts: they are still talking) or its words. */
  private heard(s: Words): { captions: Map<string, number>; lines: Map<string, number> } {
    const captions = new Map(s.captions.filter((c) => c.doneAt === null).map((c) => [c.id, Math.max(c.updatedAt, this.since)]));
    const lines = new Map(s.transcript.filter((l) => !l.final && !l.media).map((l) => [l.id, Math.max(l.seen ?? l.at, captions.get(l.id) ?? 0, this.since)]));
    return { captions, lines };
  }

  /** When the line that has waited longest will have waited STALE_MS (null: none is waiting). */
  staleAt(s: Words): number | null {
    const h = this.heard(s);
    const all = [...h.captions.values(), ...h.lines.values()];
    return all.length ? Math.min(...all) + STALE_MS : null;
  }

  /**
   * Lines that have heard nothing for STALE_MS are kept as they stand: their last words got lost (a
   * connection that dropped: mine, or the speaker's) or will never come. On screen the line counts as
   * finished (it used to stay "still being said" for the rest of the call), in the messages too, so
   * it is saved. Should the server speak of it again after all, the line follows the server.
   */
  stale(s: Words, now: number): Words {
    const h = this.heard(s);
    const quiet = (t: number | undefined) => t !== undefined && now - t >= STALE_MS;
    if (![...h.captions.values(), ...h.lines.values()].some(quiet)) return s;
    return {
      // A preview alone is not words to keep.
      captions: s.captions.filter((c) => !quiet(h.captions.get(c.id)) || c.text).map((c) => (quiet(h.captions.get(c.id)) ? { ...c, tail: undefined, doneAt: now } : c)),
      transcript: s.transcript.map((l) => (quiet(h.lines.get(l.id)) ? { ...l, final: true, kept: true } : l)),
    };
  }

  /**
   * The page attached to a call the app already had going. `rebuilt`: the call so far, replayed
   * from the app's record. `live`: what the app passed on in the moment before its record arrived.
   * The record comes first, in the order things were said; a line only the page has seen (words
   * still being spoken: the app records finished captions only) follows it. (Such a line used to
   * stay above everything said before it.)
   */
  replayed(rebuilt: TranscriptLine[], live: TranscriptLine[]): TranscriptLine[] {
    const out = [...rebuilt].sort((a, b) => a.at - b.at);
    for (const l of live) {
      if (out.some((x) => x.id === l.id)) continue;
      const at = l.at > (out.at(-1)?.at ?? 0) ? l.at : this.last + 1;
      this.last = Math.max(this.last, at);
      if (at !== l.at) this.times?.set(l.id, at);
      out.push({ ...l, at });
    }
    return out;
  }

  private upsert(transcript: TranscriptLine[], line: NewLine, now: number, replaying: boolean): TranscriptLine[] {
    const out = [...transcript];
    const i = out.findIndex((l) => l.id === line.id);
    if (i >= 0) {
      if (!line.text) out.splice(i, 1);
      else {
        // The server speaks of it (again): it is no longer a line kept as it stood.
        const { kept: _kept, ...old } = out[i];
        out[i] = { ...old, ...line, seen: now };
      }
    } else if (line.text) {
      const both = this.pairs.get(base(line.id));
      if (both) this.pairs.delete(base(line.id));
      out.push({ ...line, ...(both ? { other: line.who === "me" ? both.translation : both.source } : {}), at: this.stamp(line.id, now, replaying), seen: now });
    }
    return out;
  }

  /**
   * When a new line starts: now, but never the same moment as the line before it. The saved
   * conversation tells lines apart by their time (lib/saved.ts mergeLines), and lines caught up
   * after a reconnection arrive in the same millisecond: all but one were lost from it.
   * A replayed line has the time it first had.
   */
  private stamp(id: string, now: number, replaying: boolean): number {
    const was = replaying ? this.times?.get(id) : undefined;
    const at = was ?? Math.max(now, this.last + 1);
    this.last = Math.max(this.last, at);
    if (was === undefined) this.times?.set(id, at);
    return at;
  }
}

/**
 * Watches the lines that wait for their last words, for both engines: after STALE_MS of silence
 * they are kept as they stand (CallWords.stale). Only silence this phone could have heard through
 * counts: not while its connection to the server is down, and not while the page was asleep (its
 * timers then fire before the messages that waited with them). Otherwise a line would be given up
 * on just before the rest of it arrives.
 */
export class Waiting {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private words: CallWords,
    private state: () => Words & { reconnecting: boolean },
    private put: (w: Words) => void,
  ) {}

  /** After anything that may have left a line waiting. */
  watch() {
    if (this.timer || this.stopped || this.state().reconnecting) return;
    const due = this.words.staleAt(this.state());
    if (due === null) return;
    const at = Math.max(Date.now() + 1000, due);
    this.timer = setTimeout(() => {
      this.timer = null;
      const now = Date.now();
      if (this.stopped || this.state().reconnecting) return;
      if (now - at > SLEPT_MS) this.words.back(now);
      const s = this.state();
      const w = this.words.stale(s, now);
      if (w !== s) this.put(w);
      this.watch();
    }, at - Date.now());
  }

  /** The connection to the server is back. */
  back() {
    this.words.back(Date.now());
    this.watch();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

/**
 * A typed message cut to `max` UTF-16 units, never through a character: an emoji is two units,
 * and half of one reaches the others as a broken character at the end of the message.
 */
export function clip(text: string, max: number): string {
  const cut = text.slice(0, max);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}
