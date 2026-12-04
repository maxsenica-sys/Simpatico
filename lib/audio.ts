"use client";

import { VAD, VoiceGate } from "./vad";

/** Caption audio: soft sentences are lifted towards this peak level, by at most this much. */
const CAPTION_TARGET_DB = -24;
const CAPTION_BOOST_MAX_DB = 12;
/**
 * While everything is sent (In person), a quiet voice (soft, or across the table) is lifted towards
 * the level speech recognition hears best: by the loudest sound of the last 1.5 s, up to +18 dB.
 * Without the phone's own voice processing (off In person, so it doesn't drop the far voice) a
 * quiet sentence reached recognition 20 dB or more under a normal one and came back with no words.
 */
const ALL_BOOST_MAX_DB = 18;
const ALL_BOOST_WINDOW = 15;
/** Below this the last 1.5 s held nothing but a silent room: nothing to lift. */
const ALL_BOOST_FLOOR_DB = -68;

function boost(pcm: ArrayBuffer, gainDb: number): ArrayBuffer {
  const g = Math.pow(10, gainDb / 20);
  const src = new Int16Array(pcm);
  const out = new Int16Array(src.length);
  for (let i = 0; i < src.length; i++) out[i] = Math.max(-32768, Math.min(32767, Math.round(src[i] * g)));
  return out.buffer;
}

type Level = { floor: number };
function trackFloor(l: Level, db: number) {
  if (db < l.floor) l.floor = l.floor * 0.7 + db * 0.3;
  else l.floor = Math.min(l.floor + 0.05, db); // ~0.5 dB/s upward drift
}

/**
 * Feeds the SAME mic track that is in the RTCPeerConnection into an AudioWorklet
 * (never a second getUserMedia: iOS would fight over the device), gates it on local
 * voice activity, and hands 16 kHz PCM16 chunks to `onChunk` only while speaking.
 */
export class MicCapture {
  private ctx: AudioContext;
  private node: AudioWorkletNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private sink: GainNode | null = null;
  private remote: { analyser: AnalyserNode; sources: MediaStreamAudioSourceNode[]; buf: Float32Array<ArrayBuffer> } | null = null;
  private remoteLevel: Level = { floor: -60 };
  private preroll: { pcm: ArrayBuffer; db: number }[] = [];
  /** Who is speaking at this phone, decided per 100 ms chunk (lib/vad.ts). */
  private gate = new VoiceGate();
  enabled = true;
  /**
   * Send every chunk, not only while the voice gate is open (In person, while a conversation is
   * going): the speech recognition hears everything, so a quick "no", the start of a soft word or
   * the end of fast speech can't fall outside the gate. The gate still marks where speech starts
   * and ends (`onSpeech`), which finishes sentences and marks turns.
   */
  sendAll = false;
  /** When the last ~100 ms of sound came through (silence included): 0 = never. Stops when iOS pauses the audio. */
  lastFrameAt = 0;
  /**
   * When the microphone last gave real sound (any level above digital silence; a working mic
   * always hears some room noise). A muted track still delivers frames, but only of silence.
   */
  lastSoundAt = 0;
  /** Ignore voices much quieter than the person at this phone (people further away). */
  get focus() {
    return this.gate.focus;
  }
  /** Open the gate on quieter voices (In person). */
  set soft(on: boolean) {
    this.gate.soft = on;
  }
  private levels: number[] = [];
  private allGain = 0;
  /** The lift for this chunk while everything is sent: down at once (never clips), up 3 dB a chunk. */
  private allBoost(db: number): number {
    this.levels.push(db);
    if (this.levels.length > ALL_BOOST_WINDOW) this.levels.shift();
    const peak = Math.max(...this.levels);
    const want = peak < ALL_BOOST_FLOOR_DB ? 0 : Math.min(ALL_BOOST_MAX_DB, Math.max(0, CAPTION_TARGET_DB - peak));
    this.allGain = want < this.allGain ? want : Math.min(want, this.allGain + 3);
    return this.allGain;
  }
  set focus(on: boolean) {
    this.gate.focus = on;
  }

  constructor(
    private track: MediaStreamTrack,
    /** `db` = the chunk's level in dBFS (used server-side to tell who is nearest in a shared room). */
    private onChunk: (pcm: ArrayBuffer, db: number) => void,
    private onSpeech: (on: boolean) => void,
  ) {
    // Created inside the Join tap so iOS lets it run.
    this.ctx = new AudioContext({ latencyHint: "interactive" });
  }

  async start() {
    await this.ctx.audioWorklet.addModule("/pcm-worklet.js");
    this.source = this.ctx.createMediaStreamSource(new MediaStream([this.track]));
    this.node = new AudioWorkletNode(this.ctx, "pcm-capture", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: "explicit" });
    this.sink = this.ctx.createGain();
    this.sink.gain.value = 0; // keep the node pulled by the graph without playing the mic back
    this.source.connect(this.node).connect(this.sink).connect(this.ctx.destination);
    this.node.port.onmessage = (e: MessageEvent<{ pcm: ArrayBuffer; db: number; zcr?: number }>) => this.onLevel(e.data.pcm, e.data.db, e.data.zcr ?? 0);
    await this.resume();
  }

  /**
   * A new microphone track (iOS ended the old one while the app was away), into the same audio
   * context: one the Start tap unlocked, so no new tap is needed to hear again.
   */
  replaceTrack(track: MediaStreamTrack) {
    this.track = track;
    if (!this.node) return;
    this.source?.disconnect();
    this.source = this.ctx.createMediaStreamSource(new MediaStream([track]));
    this.source.connect(this.node);
  }

  /** "running", "suspended"…: for the logs when the app is in the background. */
  get contextState(): string {
    return this.ctx.state;
  }
  /**
   * Wake the audio. Bounded: while iOS has the audio "interrupted" (a phone call, Siri, another
   * app's audio), resume() can stay unanswered until the interruption ends, and whoever waited on
   * it (Start, the microphone watchdog) used to wait with it.
   */
  async resume(ms = 3000) {
    if (this.ctx.state === "running") return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.ctx.resume().catch(() => {}), new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
    clearTimeout(timer);
  }

  /**
   * Watch the audio we play from the other people, so their voices leaking from our speaker
   * don't open the gate. Each track gets its own source (a stream source only reads one track).
   */
  setRemote(tracks: MediaStreamTrack[]) {
    for (const s of this.remote?.sources ?? []) s.disconnect();
    this.remote = null;
    if (!tracks.length) return;
    try {
      const analyser = this.ctx.createAnalyser();
      analyser.fftSize = 2048;
      const sources = tracks.map((t) => {
        const s = this.ctx.createMediaStreamSource(new MediaStream([t]));
        s.connect(analyser);
        return s;
      });
      this.remote = { sources, analyser, buf: new Float32Array(analyser.fftSize) };
    } catch {
      // Some browsers can't tap a remote WebRTC stream; the gate still works without it.
    }
  }

  private remoteTalking(): boolean {
    if (!this.remote) return false;
    this.remote.analyser.getFloatTimeDomainData(this.remote.buf);
    let e = 0;
    for (const s of this.remote.buf) e += s * s;
    const db = 10 * Math.log10(e / this.remote.buf.length + 1e-12);
    trackFloor(this.remoteLevel, db);
    return db > -50 && db > this.remoteLevel.floor + 10;
  }

  /** Loudest chunk of the sentence being sent: sets the caption-audio boost for soft speakers. */
  private sentencePeak = -120;

  private onLevel(pcm: ArrayBuffer, db: number, zcr: number) {
    this.lastFrameAt = Date.now();
    if (db > -100) this.lastSoundAt = this.lastFrameAt;
    if (!this.enabled) db = -120;
    const ev = this.gate.push(db, zcr, this.remoteTalking(), Date.now());
    if (this.sendAll) {
      if (ev === "start") {
        this.sentencePeak = db;
        this.onSpeech(true);
      }
      if (ev !== null) this.sentencePeak = Math.max(this.sentencePeak, db);
      const gain = this.allBoost(db);
      this.onChunk(gain > 0.5 ? boost(pcm, gain) : pcm, db);
      if (ev === "stop") this.onSpeech(false);
      return;
    }
    if (ev === null) {
      // Not speaking: keep the last second, so a soft beginning isn't lost.
      this.preroll.push({ pcm, db });
      if (this.preroll.length > VAD.PREROLL_CHUNKS) this.preroll.shift();
      return;
    }
    if (ev === "start") {
      this.sentencePeak = Math.max(db, ...this.preroll.map((c) => c.db));
      this.onSpeech(true);
      for (const c of this.preroll) this.send(c.pcm, c.db);
      this.preroll = [];
    }
    this.sentencePeak = Math.max(this.sentencePeak, db);
    this.send(pcm, db);
    if (ev === "stop") this.onSpeech(false);
  }

  /**
   * Whispered or soft sentences reach speech recognition very quietly: lift them (up to +12 dB,
   * by the sentence's loudest part so the level doesn't pump). Only the copy sent for captions;
   * the other person hears the real voice. `db` stays the original level (used to tell who is
   * nearest in a shared room).
   */
  private send(pcm: ArrayBuffer, db: number) {
    const gainDb = Math.min(CAPTION_BOOST_MAX_DB, Math.max(0, CAPTION_TARGET_DB - this.sentencePeak));
    this.onChunk(gainDb > 0.5 ? boost(pcm, gainDb) : pcm, db);
  }

  /**
   * A short chime when someone joins (two rising notes) or leaves (two falling, softer), so a
   * phone left on the table while waiting says when the call starts. Uses the audio context
   * the Join tap already unlocked.
   */
  chime(kind: "join" | "leave") {
    try {
      const t0 = this.ctx.currentTime + 0.02;
      const notes = kind === "join" ? [660, 880] : [587, 440];
      notes.forEach((freq, i) => {
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        osc.type = "sine";
        osc.frequency.value = freq;
        const start = t0 + i * 0.14;
        gain.gain.setValueAtTime(0, start);
        gain.gain.linearRampToValueAtTime(kind === "join" ? 0.18 : 0.1, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.22);
        osc.connect(gain).connect(this.ctx.destination);
        osc.start(start);
        osc.stop(start + 0.25);
      });
    } catch {}
  }

  stop() {
    this.node?.port.close();
    this.node?.disconnect();
    this.source?.disconnect();
    for (const s of this.remote?.sources ?? []) s.disconnect();
    this.ctx.close().catch(() => {});
  }
}
