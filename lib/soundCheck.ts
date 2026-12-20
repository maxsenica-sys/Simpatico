/**
 * A safety net for calls run in the iPhone app's own call engine (lib/nativeCall.ts): shortly after
 * the call connects, is this phone's voice reaching the others, and theirs reaching this phone? If
 * it plainly isn't, the call moves to the page's own engine (lib/call.ts), which is known to work,
 * and this phone keeps using that until the app is updated (lib/nativeCall.ts rememberFallback).
 *
 * What it goes on (numbers only; never sound or words):
 *  - "send": what each other person says they receive from me, every 2 s (their "status", which the
 *    server passes on as "link-status", server/rooms.ts relayStatus). Voice packets keep flowing
 *    through silence (Opus DTX), so a connected person who gets none while I'm unmuted and have a
 *    microphone isn't hearing me. Only if nobody I'm connected to hears anything.
 *  - "receive": what this phone says it receives from someone while they are talking (the server's
 *    "speaking", which comes from their microphone only, never from typed words). Waits longer than
 *    "send", so that if it is their phone that sends nothing, their own check moves their call first
 *    (which resets this one). Never once anyone's voice has arrived here.
 *  - "engine" (app builds that report it): the phone's call audio isn't running at all (neither
 *    recording nor playing).
 * Never: while I'm muted or have no microphone (for "send"); about someone in another app, or in the
 * same room as me; before we've been connected MIN_CONNECTED_MS; once the sound has been seen to
 * work in that direction (later trouble is the network's, which the call's own healing deals with);
 * later than WATCH_MS after the call first connected; more than once.
 *
 * Plain logic with the clock passed in, so it can be tested without a phone (test/soundcheck.test.ts).
 */

/** Decide only this long after the call first connected (it is a check of the start of a call). */
export const WATCH_MS = 45_000;
/** Someone counts once connected to them this long (their first reports come a few seconds in). */
export const MIN_CONNECTED_MS = 6_000;
/** "send": this many reports in a row (one per 2 s) that nothing of mine arrives, spanning SEND_MS. */
export const SEND_REPORTS = 3;
export const SEND_MS = 4_000;
/** "receive": this many reports in a row that nothing of theirs arrives here, spanning RECEIVE_MS... */
export const RECEIVE_REPORTS = 5;
export const RECEIVE_MS = 9_000;
/** ...while they were talking during it, and still were this recently. */
export const SPOKE_WITHIN_MS = 4_000;
/** "engine": this many reports in a row (one per 2 s) that the phone's call audio isn't running. */
export const ENGINE_REPORTS = 3;

export type Why = "send" | "receive" | "engine";
export type Verdict = { why: Why; /** Since the call first connected. */ ms: number; /** People connected. */ people: number };
/** This phone's side, as the call screen has it. */
export type Me = { muted: boolean; noMic: boolean; reconnecting: boolean };

type Watch = {
  connectedAt: number | null;
  sendBad: number;
  sendSince: number | null;
  receiveBad: number;
  receiveSince: number | null;
  speaking: boolean;
  spokeAt: number | null;
};

export class SoundCheck {
  private peers = new Map<string, Watch>();
  private firstAt: number | null = null;
  private sendOk = false;
  private receiveOk = false;
  private engineBad = 0;
  private engineOk = false;
  private done = false;

  private watch(id: string): Watch {
    let w = this.peers.get(id);
    if (!w) this.peers.set(id, (w = { connectedAt: null, sendBad: 0, sendSince: null, receiveBad: 0, receiveSince: null, speaking: false, spokeAt: null }));
    return w;
  }

  /** Connected to them, or not (any more). A drop starts their counts again. */
  connected(id: string, on: boolean, now: number) {
    const w = this.watch(id);
    if (on) {
      w.connectedAt ??= now;
      this.firstAt ??= now;
      return;
    }
    w.connectedAt = null;
    w.sendBad = w.receiveBad = 0;
    w.sendSince = w.receiveSince = null;
  }

  /** They left the call. */
  left(id: string) {
    this.peers.delete(id);
  }

  /**
   * Their report: does my sound arrive there? `quiet`: no telling (they're in another app, or we're
   * both in the same room, where their phone doesn't play my voice).
   */
  heard(id: string, audio: boolean | null, me: Me, quiet: boolean, now: number) {
    const w = this.peers.get(id);
    if (!w || w.connectedAt === null || audio === null || quiet) return;
    if (audio) {
      this.sendOk = true;
      w.sendBad = 0;
      w.sendSince = null;
      return;
    }
    // Muted (some phones send nothing then), no microphone, or my connection to the server is down.
    if (me.muted || me.noMic || me.reconnecting) {
      w.sendBad = 0;
      w.sendSince = null;
      return;
    }
    w.sendBad++;
    w.sendSince ??= now;
  }

  /** My report: does their sound arrive here? `quiet`: no telling (they're in another app, or we're both in the same room). */
  received(id: string, audio: boolean | null, quiet: boolean, now: number) {
    const w = this.peers.get(id);
    if (!w || w.connectedAt === null || audio === null || quiet) return;
    if (audio) {
      this.receiveOk = true;
      w.receiveBad = 0;
      w.receiveSince = null;
      return;
    }
    w.receiveBad++;
    w.receiveSince ??= now;
  }

  /** The server says they are talking (their microphone's words are being captioned), or stopped. */
  speaking(id: string, on: boolean, now: number) {
    const w = this.watch(id);
    // Talking until now (a stop), or from now.
    w.spokeAt = now;
    w.speaking = on;
  }

  /** The app's report (builds that send it): is the phone's call audio running (recording or playing)? */
  engine(running: boolean, me: Me, now: number) {
    if (running) {
      this.engineOk = true;
      this.engineBad = 0;
      return;
    }
    if (this.firstAt === null || now - this.firstAt < MIN_CONNECTED_MS || me.noMic) return;
    this.engineBad++;
  }

  /** Is it time to move the call to the page's engine? Once only. */
  check(now: number, me: Me): Verdict | null {
    if (this.done || this.firstAt === null || now - this.firstAt > WATCH_MS || me.reconnecting) return null;
    const connected = [...this.peers.values()].filter((w) => w.connectedAt !== null);
    const live = connected.filter((w) => now - w.connectedAt! >= MIN_CONNECTED_MS);
    const verdict = (why: Why): Verdict => {
      this.done = true;
      return { why, ms: now - this.firstAt!, people: connected.length };
    };
    if (!this.engineOk && this.engineBad >= ENGINE_REPORTS && !me.noMic) return verdict("engine");
    if (!live.length) return null;
    // Nobody I'm connected to hears anything from me (someone connected only just now may yet).
    if (!this.sendOk && !me.muted && !me.noMic && live.length === connected.length && live.every((w) => w.sendBad >= SEND_REPORTS && w.sendSince !== null && now - w.sendSince >= SEND_MS)) return verdict("send");
    // Someone has been talking all along and none of it arrives here (and nobody's voice ever has).
    const silent = (w: Watch) => {
      const spoke = w.speaking ? now : w.spokeAt;
      return w.receiveBad >= RECEIVE_REPORTS && w.receiveSince !== null && now - w.receiveSince >= RECEIVE_MS && spoke !== null && spoke >= w.receiveSince && now - spoke <= SPOKE_WITHIN_MS;
    };
    if (!this.receiveOk && live.some(silent)) return verdict("receive");
    return null;
  }

  /** Still worth watching (not decided, not past the first WATCH_MS of the call). */
  watching(now: number): boolean {
    return !this.done && (this.firstAt === null || now - this.firstAt <= WATCH_MS);
  }
}
