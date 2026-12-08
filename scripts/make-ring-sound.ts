// Makes the ring the iPhone app plays for a call that arrives as a notification
// (mobile/ios/App/App/ring.wav; server/push.ts names it in the notification). The same soft
// two-note ring as in the app itself (lib/ringtone.ts), written out as a sound file because a
// notification can only play a file that ships inside the app. Checked in; run again only to
// change the sound, then build a new app:
//   npx tsx scripts/make-ring-sound.ts
import { writeFileSync } from "node:fs";

// What the phone accepts for a notification sound: plain 16-bit samples, under 30 seconds
// (a longer file is ignored and the standard sound plays instead).
const RATE = 22_050;
const SECONDS = 27;
const RING_EVERY = 3;
/** One ring: two notes (E5, G5), twice. Seconds from the start of the ring. */
const NOTES: [number, number][] = [
  [659.25, 0],
  [783.99, 0.22],
  [659.25, 0.9],
  [783.99, 1.12],
];
const NOTE_SECONDS = 0.45;
const PEAK = 0.6;

/** A note's loudness over time: a quick soft start, then fading away. */
function envelope(t: number): number {
  if (t < 0 || t >= NOTE_SECONDS) return 0;
  if (t < 0.03) return t / 0.03;
  const fade = Math.exp((-6.9 * (t - 0.03)) / 0.39);
  // Reach silence exactly at the end, so there is no click.
  return fade * Math.min(1, (NOTE_SECONDS - t) / 0.03);
}

const samples = new Int16Array(RATE * SECONDS);
for (let i = 0; i < samples.length; i++) {
  const t = i / RATE;
  const inRing = t % RING_EVERY;
  let v = 0;
  for (const [freq, at] of NOTES) {
    const e = envelope(inRing - at);
    // A little of the octave above keeps it clear on a phone's small speaker.
    if (e) v += e * (Math.sin(2 * Math.PI * freq * (inRing - at)) + 0.12 * Math.sin(4 * Math.PI * freq * (inRing - at)));
  }
  samples[i] = Math.round(Math.max(-1, Math.min(1, v * PEAK)) * 32767);
}

const data = Buffer.from(samples.buffer);
const head = Buffer.alloc(44);
head.write("RIFF", 0);
head.writeUInt32LE(36 + data.length, 4);
head.write("WAVEfmt ", 8);
head.writeUInt32LE(16, 16); // size of the format block
head.writeUInt16LE(1, 20); // plain samples (PCM)
head.writeUInt16LE(1, 22); // one channel
head.writeUInt32LE(RATE, 24);
head.writeUInt32LE(RATE * 2, 28); // bytes a second
head.writeUInt16LE(2, 32); // bytes a sample
head.writeUInt16LE(16, 34); // bits a sample
head.write("data", 36);
head.writeUInt32LE(data.length, 40);

const out = new URL("../mobile/ios/App/App/ring.wav", import.meta.url);
writeFileSync(out, Buffer.concat([head, data]));
console.log(`ring.wav: ${SECONDS} s, ${Math.round((44 + data.length) / 1024)} KB`);
