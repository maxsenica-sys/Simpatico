// The joining of a call's lines across a reload: nothing twice, nothing lost, in time order.
import assert from "node:assert/strict";
import { CONTINUE_MS, canContinue, mergeLines, type SavedLine, type SavedTalk } from "../lib/saved";

const l = (at: number, who: "me" | "them", said: string, read?: string): SavedLine => ({ at, who, said, read });
const before = [l(1000, "me", "Hello", "Merhaba"), l(2000, "them", "Nasılsın", "How are you")];
const since = [l(2000, "them", "Nasılsın", "How are you?"), l(3000, "me", "Good", "İyi")];
const merged = mergeLines(before, since);
assert.equal(merged.length, 3, "a line present on both sides appears once");
assert.deepEqual(merged.map((x) => x.at), [1000, 2000, 3000], "in time order");
assert.equal(merged[1].read, "How are you?", "the newer version of a line wins");
assert.equal(mergeLines([], since).length, 2);
assert.equal(mergeLines(before, []).length, 2, "lines from before the reload survive when nothing new has arrived yet");
// Two people speaking in the same millisecond are both kept.
assert.equal(mergeLines([l(5000, "me", "a")], [l(5000, "them", "b")]).length, 2);
console.log("✓ a reloaded call keeps its earlier lines: nothing twice, nothing lost");

// An In person conversation that stopped without End is offered to carry on for a few hours only.
{
  const now = 10 * 3_600_000;
  const t = (p: Partial<SavedTalk>): SavedTalk => ({ id: "ip-1", kind: "inperson", startedAt: 0, endedAt: now - 60_000, with: [], langs: ["en", "es"], lines: [l(1, "me", "hi")], open: true, ...p });
  assert.ok(canContinue(t({}), now), "stopped a minute ago: carry it on");
  assert.ok(!canContinue(t({ endedAt: now - CONTINUE_MS - 1 }), now), "too long ago");
  assert.ok(!canContinue(t({ open: undefined }), now), "ended with End");
  assert.ok(!canContinue(t({ kind: "pair" }), now), "calls rejoin their room instead");
  assert.ok(!canContinue(t({ lines: [] }), now), "nothing said");
  console.log("✓ an unfinished In person conversation can be carried on for a few hours");
}
