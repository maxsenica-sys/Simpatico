"use client";
/**
 * A soft two-note ring for an incoming call while the app is open. Made on the phone (no sound
 * file), quiet, and it stops by itself after half a minute. Where the browser won't play sound
 * without a tap, it simply stays silent. Returns the function that stops it.
 */
export function startRingtone(): () => void {
  let ctx: AudioContext | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopTimer: ReturnType<typeof setTimeout> | null = null;
  const stop = () => {
    if (timer) clearInterval(timer);
    if (stopTimer) clearTimeout(stopTimer);
    timer = stopTimer = null;
    void ctx?.close().catch(() => {});
    ctx = null;
  };
  try {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return stop;
    const ac = (ctx = new AC());
    const note = (freq: number, at: number) => {
      const osc = ac.createOscillator();
      const gain = ac.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(0.12, at + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, at + 0.42);
      osc.connect(gain).connect(ac.destination);
      osc.start(at);
      osc.stop(at + 0.45);
    };
    const ring = () => {
      if (ac.state !== "running") return;
      const now = ac.currentTime + 0.02;
      note(659.25, now);
      note(783.99, now + 0.22);
      note(659.25, now + 0.9);
      note(783.99, now + 1.12);
    };
    void ac.resume().then(ring).catch(() => {});
    timer = setInterval(ring, 3000);
    stopTimer = setTimeout(stop, 30_000);
  } catch {
    stop();
  }
  return stop;
}

/**
 * One gentle tone, once: "Are you free?" arrived while the app is open. Not a ring. Silent where
 * the browser won't play sound without a tap.
 */
export function playChime() {
  try {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    const ac = new AC();
    void ac
      .resume()
      .then(() => {
        if (ac.state !== "running") return void ac.close();
        const at = ac.currentTime + 0.02;
        const osc = ac.createOscillator();
        const gain = ac.createGain();
        osc.type = "sine";
        osc.frequency.value = 880;
        gain.gain.setValueAtTime(0, at);
        gain.gain.linearRampToValueAtTime(0.06, at + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, at + 0.6);
        osc.connect(gain).connect(ac.destination);
        osc.start(at);
        osc.stop(at + 0.62);
        osc.onended = () => void ac.close().catch(() => {});
      })
      .catch(() => void ac.close().catch(() => {}));
  } catch {}
}
