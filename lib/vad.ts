/**
 * Decides, every 100 ms chunk, whether the person at this phone is speaking, so only their
 * speech is sent for captions. Pure logic (no audio APIs) so it can be tested with recorded
 * level patterns: see test/vad.test.ts.
 *
 * Inputs per chunk: level (dBFS), zero-crossing rate (0..1: breathy/whispered sound is high,
 * voiced sound low) and whether the other person's voice is playing right now.
 *
 * Starting to speak needs one of:
 *  - a clear voice: well above the room's noise and not much quieter than this phone's own
 *    talker (voice focus: people further away are quieter);
 *  - a soft voice in reply: just after (or over) the other person, e.g. a quiet
 *    "I love you too", which is almost always the person holding the phone;
 *  - a whisper: soft but breathy (high zero-crossing rate), which a voice across the room
 *    isn't (distance strips the hiss);
 *  - a soft word right after they stopped (continuing the sentence).
 * Once speaking, anything above the low "stay" level counts, so soft or deep words, yawns
 * and trailing endings stay in the sentence.
 */
export const VAD = {
  MIN_THRESHOLD_DB: -52,
  ABOVE_FLOOR_DB: 12,
  STAY_ABOVE_FLOOR_DB: 6,
  STAY_MIN_THRESHOLD_DB: -58,
  /**
   * In person (`soft`): the person across the table is further from the phone and may speak
   * quietly, and there the gate only marks where speech starts and ends (everything is sent while
   * people talk), so it can afford to open on less: 8 dB above the room, down to -60 dB.
   */
  SOFT_MIN_THRESHOLD_DB: -60,
  SOFT_ABOVE_FLOOR_DB: 8,
  SOFT_STAY_ABOVE_FLOOR_DB: 4,
  SOFT_STAY_MIN_THRESHOLD_DB: -64,
  /** While their voice is playing: our own echo-cancelled leak stays below this extra margin. */
  DOUBLE_TALK_PENALTY_DB: 6,
  RESUME_MS: 1500,
  /** A soft voice this soon after the other person stopped is taken as a reply. */
  REPLY_WINDOW_MS: 2500,
  /**
   * Whisper: breathy for WHISPER_CHUNKS in a row. Measured on real recorded speech, ordinary
   * voiced speech has a median zero-crossing rate of 0.06 and only ever passes 0.2 for one or
   * two chunks (an "s"); 4 in a row never happened, so a distant voice can't pass as a whisper.
   */
  WHISPER_ZCR: 0.2,
  WHISPER_CHUNKS: 4,
  OPEN_OF_3: 2,
  /**
   * A short word ("No", "Yes", "OK": 150-250 ms) often fills only one 100 ms chunk at a clear
   * level, with the chunk beside it only partly filled (a few dB lower). One clear chunk next to one
   * at least halfway between the stay and start levels opens the gate too (a single chunk never
   * does: a click or a tap).
   */
  HALF_OF_3: true,
  /**
   * The noise floor is learnt from the first second of real sound (the quietest chunk of it)
   * instead of creeping up from -60 dB at 0.5 dB/s: in a café (-45 dB) the gate used to open on the
   * room's noise at the start and stay open for half a minute, sending noise and never a speech end.
   * Again after a second or more of digital silence (an iOS audio interruption, a muted mic), which
   * is not the room and no longer drags the floor down to -100 dB.
   */
  WARMUP_CHUNKS: 10,
  /** Below this a chunk is digital silence (no microphone sound at all), not the room. */
  SILENT_DB: -100,
  WARMUP_MIN_DB: -85,
  HANGOVER_CHUNKS: 7,
  /** Audio kept from before speech was detected (1 s), so a soft beginning is never cut off. */
  PREROLL_CHUNKS: 10,
  FOCUS_MARGIN_DB: 18,
  FOCUS_HISTORY: 80,
  FOCUS_MIN_HISTORY: 15,
};

export type GateEvent = "start" | "chunk" | "stop" | null;

export class VoiceGate {
  floor = -60;
  speaking = false;
  focus = true;
  /** Open on quieter voices (In person: see VAD.SOFT_*). */
  soft = false;
  private recent: boolean[] = [];
  private halfs: boolean[] = [];
  private breathy = 0;
  private below = 0;
  private endedAt = -Infinity;
  private remoteEndedAt = -Infinity;
  private remoteWas = false;
  private near: number[] = [];
  /** Real-sound chunks heard since the start or since the last long digital silence. */
  private heard = 0;
  private silent = 0;

  /** Feed one 100 ms chunk. "start": begin sending (with pre-roll); "chunk": send; "stop": end. */
  push(db: number, zcr: number, remoteTalking: boolean, now: number): GateEvent {
    // Noise floor: falls fast, rises slowly (~0.5 dB/s); in the first second of real sound, the
    // quietest chunk so far. Digital silence leaves it alone.
    if (db <= VAD.SILENT_DB) {
      if (++this.silent >= VAD.WARMUP_CHUNKS) this.heard = 0;
    } else {
      this.silent = 0;
      if (this.heard < VAD.WARMUP_CHUNKS) {
        // (Near-silent frames while the microphone starts up aren't the room either.)
        if (db > VAD.WARMUP_MIN_DB) this.floor = this.heard++ === 0 ? db : Math.min(this.floor, db);
      } else if (db < this.floor) this.floor = this.floor * 0.7 + db * 0.3;
      else this.floor = Math.min(this.floor + 0.05, db);
    }
    if (this.remoteWas && !remoteTalking) this.remoteEndedAt = now;
    this.remoteWas = remoteTalking;

    const penalty = remoteTalking ? VAD.DOUBLE_TALK_PENALTY_DB : 0;
    const start = (this.soft ? Math.max(VAD.SOFT_MIN_THRESHOLD_DB, this.floor + VAD.SOFT_ABOVE_FLOOR_DB) : Math.max(VAD.MIN_THRESHOLD_DB, this.floor + VAD.ABOVE_FLOOR_DB)) + penalty;
    const stay = this.soft ? Math.max(VAD.SOFT_STAY_MIN_THRESHOLD_DB, this.floor + VAD.SOFT_STAY_ABOVE_FLOOR_DB) : Math.max(VAD.STAY_MIN_THRESHOLD_DB, this.floor + VAD.STAY_ABOVE_FLOOR_DB);

    if (!this.speaking) {
      const clear = db > start && (!this.focus || db >= this.nearLevel() - VAD.FOCUS_MARGIN_DB);
      const reply = remoteTalking ? db > stay + penalty : now - this.remoteEndedAt < VAD.REPLY_WINDOW_MS && db > stay;
      this.breathy = zcr >= VAD.WHISPER_ZCR && db > stay ? this.breathy + 1 : 0;
      const whisper = this.breathy >= VAD.WHISPER_CHUNKS;
      const resumed = now - this.endedAt < VAD.RESUME_MS && db > stay;
      const voiced = clear || reply || whisper || resumed;
      const half = db > (start + stay) / 2 && (!this.focus || db >= this.nearLevel() - VAD.FOCUS_MARGIN_DB);
      this.recent.push(voiced);
      this.halfs.push(half);
      if (this.recent.length > 3) this.recent.shift();
      if (this.halfs.length > 3) this.halfs.shift();
      // A short word: one clear chunk with a partly filled one beside it (just before or after).
      const n = this.recent.length;
      const short = VAD.HALF_OF_3 && n >= 2 && ((this.recent[n - 1] && this.halfs[n - 2]) || (this.recent[n - 2] && this.halfs[n - 1]));
      if (resumed || whisper || short || this.recent.filter(Boolean).length >= VAD.OPEN_OF_3) {
        this.speaking = true;
        this.breathy = 0;
        this.below = 0;
        this.recent = [];
        this.halfs = [];
        return "start";
      }
      return null;
    }

    if (db > start) {
      this.near.push(db); // their clear speech sets their usual level (for voice focus)
      if (this.near.length > VAD.FOCUS_HISTORY) this.near.shift();
    }
    this.below = db > stay ? 0 : this.below + 1;
    if (this.below >= VAD.HANGOVER_CHUNKS) {
      this.speaking = false;
      this.endedAt = now;
      return "stop";
    }
    return "chunk";
  }

  /** Typical level of this phone's talker: the 70th percentile of recent clear speech. */
  nearLevel(): number {
    if (this.near.length < VAD.FOCUS_MIN_HISTORY) return -Infinity;
    const sorted = [...this.near].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length * 0.7)];
  }
}
