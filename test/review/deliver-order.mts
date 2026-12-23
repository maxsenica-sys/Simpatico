// Found by the review of the caption audit: a later version of a line waiting for a reader who
// was away moved to the end of the queue, behind the sentence that followed it. On reconnecting
// mid-sentence the phone then listed (and saved) the second sentence first.
import assert from "node:assert/strict";

process.env.DIAG_FILE = "off";
const { deliver } = await import("../../server/rooms");

// The reader: connection down (ws null), as rooms.ts keeps them during the reconnect grace.
const away: any = { ws: null, missed: [] };
const cap = (id: string, stage: string, text: string) => ({ t: "caption", id, stage, text, from: "peerA" }) as any;
deliver(away, cap("1~s", "steady", "so yesterday I went to the market"));
deliver(away, cap("2~s", "steady", "it was lovely"));
// Sentence 1's closing phrase was slow: its finished line arrives after sentence 2 has begun.
deliver(away, cap("1~s", "final", "so yesterday I went to the market and bought fish."));
// The reader reconnects now, mid-sentence: what is waiting is sent in this order.
assert.deepEqual(away.missed.map((m: any) => `${m.id} ${m.stage}`), ["1~s final", "2~s steady"], "sentence 1 is still ahead of sentence 2");
deliver(away, { t: "pair", id: "1", src: "x", text: "y" } as any);
deliver(away, cap("2~s", "final", "it was lovely."));
assert.deepEqual(away.missed.filter((m: any) => m.t === "caption").map((m: any) => `${m.id} ${m.stage}`), ["1~s final", "2~s final"]);
assert.equal(away.missed.length, 3, "one message a line, and the pair");
// A passing preview is still not kept.
deliver(away, cap("3", "live", "passing"));
assert.equal(away.missed.length, 3);
console.log("✓ a reader who reconnects mid-sentence gets the lines in the order they were said");
process.exit(0);
