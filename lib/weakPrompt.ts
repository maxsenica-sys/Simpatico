/**
 * When to offer "Weak connection. Switch to audio only?" in a call.
 *
 * The first time the connection is weak we ask. Once someone says "Not now" we stop asking just
 * because it is weak again: we only ask once more if the call gets quite bad, i.e. the connection
 * actually drops and comes back DROPS_TO_REASK times since they said no, or it stays weak without
 * a break for SUSTAINED_WEAK_MS. Each "Not now" starts that count again, and after MAX_DISMISSALS
 * we never ask again in this call. The answer is also remembered on this phone for REMEMBER_MS so
 * the next call on the same bad connection does not ask straight away (it still asks after the
 * drops). Choosing audio only forgets it.
 *
 * Plain logic with the clock and storage passed in, so it can be tested without a browser.
 */

export const DROPS_TO_REASK = 3;
/** Drops this close to the previous one are the same outage (each person's connection and the socket go together). */
export const DROP_MERGE_MS = 10_000;
/** Weak for this long without a break, after a "Not now", is also quite bad. */
export const SUSTAINED_WEAK_MS = 5 * 60_000;
/** After a re-ask is due, it shows while the connection is weak or has just dropped. */
export const RECENT_DROP_MS = 60_000;
/** After this many "Not now"s in one call, never ask again in it. */
export const MAX_DISMISSALS = 3;
export const REMEMBER_KEY = "talk.weakNotNow";
export const REMEMBER_MS = 24 * 60 * 60_000;

export type KeyValueStore = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function store(): KeyValueStore | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

/** Said "Not now" on this phone recently? */
export function rememberedNotNow(now: number, s: KeyValueStore | null = store()): boolean {
  try {
    const at = Number(s?.getItem(REMEMBER_KEY));
    return Number.isFinite(at) && at > 0 && now - at >= 0 && now - at < REMEMBER_MS;
  } catch {
    return false;
  }
}
function rememberNotNow(now: number, s: KeyValueStore | null) {
  try {
    s?.setItem(REMEMBER_KEY, String(now));
  } catch {}
}
function forgetNotNow(s: KeyValueStore | null) {
  try {
    s?.removeItem(REMEMBER_KEY);
  } catch {}
}

export type WeakInput = {
  now: number;
  /** The health checks currently call the connection weak enough to warn. */
  weak: boolean;
  /** Since when the connection has been weak without a real break, or null. */
  weakSince: number | null;
  audioOnly: boolean;
};

export class WeakPrompt {
  /** "Not now"s so far (a remembered one from an earlier call counts as one). */
  dismissals = 0;
  /** Drops (outages) since the last "Not now". */
  drops = 0;
  private lastDropAt = 0;
  private dismissedAt = 0;
  /** A re-ask has been earned and stays due until answered. */
  private due = false;
  private dueReason: "drops" | "sustained" | null = null;
  private reaskShown = false;
  /** The banner is up (as of the last check). */
  showing = false;
  private storage: KeyValueStore | null;

  constructor(now: number, storage: KeyValueStore | null = store()) {
    this.storage = storage;
    if (rememberedNotNow(now, storage)) {
      this.dismissals = 1;
      this.dismissedAt = now;
    }
  }

  get remembered() {
    return this.dismissals > 0;
  }

  /** The connection to someone (or the server) was lost. Returns true if it counted as a new drop. */
  noteDrop(now: number): boolean {
    const merged = this.lastDropAt > 0 && now - this.lastDropAt < DROP_MERGE_MS;
    this.lastDropAt = now;
    if (merged) return false;
    this.drops++;
    return true;
  }

  /** "Not now" (or going back to video from audio only, which says the same). */
  dismiss(now: number, remember = true) {
    this.dismissals++;
    this.drops = 0;
    this.due = false;
    this.dueReason = null;
    this.reaskShown = false;
    this.showing = false;
    this.dismissedAt = now;
    if (remember) rememberNotNow(now, this.storage);
  }

  /** They chose audio only themselves: no need to remember a "Not now" any more. */
  choseAudioOnly() {
    this.due = false;
    this.dueReason = null;
    this.reaskShown = false;
    this.showing = false;
    forgetNotNow(this.storage);
  }

  /**
   * Should the banner show now? `reask` is set the moment a re-ask (after a "Not now") first
   * shows, with why, for logging.
   */
  check(i: WeakInput): { show: boolean; reask?: { drops: number; reason: "drops" | "sustained"; dismissals: number } } {
    if (i.audioOnly || this.dismissals >= MAX_DISMISSALS) return { show: (this.showing = false) };
    if (this.dismissals === 0) return { show: (this.showing = i.weak) };

    if (!this.due) {
      const weakFor = i.weakSince === null ? 0 : i.now - Math.max(i.weakSince, this.dismissedAt);
      if (this.drops >= DROPS_TO_REASK) this.dueReason = "drops";
      else if (i.weak && weakFor >= SUSTAINED_WEAK_MS) this.dueReason = "sustained";
      this.due = this.dueReason !== null;
    }
    const show = this.due && (i.weak || (this.lastDropAt > 0 && i.now - this.lastDropAt < RECENT_DROP_MS));
    const first = show && !this.reaskShown;
    if (show) this.reaskShown = true;
    this.showing = show;
    return first ? { show, reask: { drops: this.drops, reason: this.dueReason!, dismissals: this.dismissals } } : { show };
  }
}
