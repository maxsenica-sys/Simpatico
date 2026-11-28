import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Every event is also kept on the data volume (diag.jsonl, rotated at 10 MB with one previous
 * file), because the host's own log buffer only holds the last few minutes: after a bad evening
 * the record of what went wrong was gone. Events carry timings, codes and counts only, never
 * words of a conversation (see the call sites).
 */
const DIR = process.env.DATA_DIR ?? (existsSync("/data") ? "/data" : join(process.cwd(), "data"));
const DIAG = join(DIR, "diag.jsonl");
const DIAG_MAX = 10 * 1024 * 1024;
let diagOk = process.env.DIAG_FILE !== "off";
let writes = 0;

/** One JSON object per line, so `fly logs` can be grepped and parsed. */
export function log(event: string, fields: Record<string, unknown> = {}) {
  const line = JSON.stringify({ ts: new Date().toISOString(), event, ...fields });
  console.log(line);
  if (!diagOk) return;
  try {
    // Check the size now and then, not on every line.
    if (writes++ % 500 === 0) {
      mkdirSync(DIR, { recursive: true });
      if (existsSync(DIAG) && statSync(DIAG).size > DIAG_MAX) renameSync(DIAG, `${DIAG}.1`);
    }
    appendFileSync(DIAG, line + "\n");
  } catch {
    // A full or missing disk must never break a conversation: stop trying.
    diagOk = false;
  }
}
