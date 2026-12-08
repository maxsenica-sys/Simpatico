// The model sometimes "thinks out loud" in the reply; only the subtitle may reach the screen.
import assert from "node:assert/strict";
import { subtitleOnly } from "../server/refine";

assert.equal(
  subtitleOnly(`"Oh come on, Cimbom won again, it was a legendary match, I swear" — no, "oha" is an exclamation of surprise, "yok artık" is "no way", "Cimbom" is Galatasaray's nickname, so: "No way, Cimbom won again, what a legendary game, I swear."`),
  "No way, Cimbom won again, what a legendary game, I swear.",
);
assert.equal(subtitleOnly(`"kanka" is slang for mate, so the subtitle is "Mate, hang on"`), "Mate, hang on");
assert.equal(subtitleOnly(`Wait, the target is English.\nMate, hang on a sec`), "Mate, hang on a sec");
for (const ok of [`She said "no way" and left`, `"Ripper," he said, "she'll be right"`, `No way, Cimbom won again!`, `Kanka, "efsane" bir maçtı`, `"Babe, I miss you"`])
  assert.equal(subtitleOnly(ok), ok === `"Babe, I miss you"` ? "Babe, I miss you" : ok);
console.log("✓ self-talk is stripped; normal quotes are kept");

// Real sentences that open like a note to oneself were thrown away, and the line reached the
// reader untranslated ("Buna ihtiyacım var" / "I need this", four times in one call).
for (const said of [
  "I need this.",
  "I need that.",
  "I need you to translate this for me.",
  "Actually, I'm pretty cold right now.",
  "Actually, what does that mean?",
  "Wait, what?",
  "Wait for me, I'll be right there.",
  "Wait, I should check the oven.",
  "Let me know when you land.",
  "Let me check.",
  "I should go to bed.",
  "I should be there by six.",
  "Hmm, okay.",
  "Note that the shop closes at five.",
  "Translation is hard work.",
  "He is already there.",
  "I did it exactly as instructed.",
  "She already says a few words.",
  "It literally costs nothing.",
])
  assert.equal(subtitleOnly(said), said, said);
console.log("✓ sentences that start with Wait, Actually, I need, Let me, I should, Hmm, Note are subtitles");

// Notes to itself are still dropped, and markup never reaches the screen.
assert.equal(subtitleOnly("I need this.\nNote: casual register"), "I need this.");
assert.equal(subtitleOnly("Note: casual register\nI need this."), "I need this.");
assert.equal(subtitleOnly("Translation:\nI need this."), "I need this.");
assert.equal(subtitleOnly("Translation: I need this."), "I need this.");
assert.equal(subtitleOnly("Wait, the target is English.\nActually, I'm pretty cold right now."), "Actually, I'm pretty cold right now.");
assert.equal(subtitleOnly("Let me translate that again.\nI should go."), "I should go.");
assert.equal(subtitleOnly("Let me translate that again."), "");
assert.equal(subtitleOnly("I need this.</reasoning_effort>"), "I need this.");
assert.equal(subtitleOnly("<subtitle>I need this.</subtitle>"), "I need this.");
assert.equal(subtitleOnly("The phrase is already translated on screen."), "");
console.log("✓ notes and stray markup are still removed");
console.log("\nSUBTITLE TESTS PASSED");
