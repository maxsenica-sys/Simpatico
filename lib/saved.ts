/**
 * Conversations on this phone. Nothing here goes to our servers: the words stay in the browser's
 * own storage on this device.
 *
 * Two kinds:
 *  - Kept: for people who turn "Keep my conversations on this phone" on. Stay until deleted.
 *  - Recovery copies: every conversation is written here line by line while it runs, whatever
 *    the setting, so a dead battery, a crash or a closed app cannot lose it. A recovery copy that
 *    nobody chose to keep is deleted by itself after RECOVERY_DAYS.
 *
 * Belt and braces, because this is the only copy that exists:
 *  - written the moment a line is finished (not on a timer), with the storage told to write it
 *    through to disk;
 *  - a second store (localStorage) takes over when the main one (IndexedDB) fails;
 *  - the phone is asked to treat this storage as permanent;
 *  - in the iPhone app, each kept conversation is also written as a text file (see lib/native.ts).
 */
import { learnFrom } from "./learned";
import { removeTalkFile, writeTalkFile } from "./native";
import { keepLocked } from "./usage";

export type SavedLine = {
  who: "me" | "them";
  /** Their name, in calls. */
  name?: string;
  /** As it was said, in the speaker's language. */
  said?: string;
  /** Its translation, as the other person read it. */
  read?: string;
  at: number;
};
export type SavedTalk = {
  id: string;
  kind: "pair" | "group" | "inperson";
  startedAt: number;
  endedAt: number;
  /** Who it was with (calls). */
  with: string[];
  /** The languages, mine first. */
  langs: string[];
  lines: SavedLine[];
  /** A recovery copy nobody has chosen to keep yet: deleted by itself after `expires`. */
  draft?: boolean;
  expires?: number;
  /** Still running, or ended without the person getting the chance to choose (crash, battery, app closed). */
  open?: boolean;
};

const KEEP = "talk.keep";
const FALLBACK = "talk.saved.fallback";
/** Conversations deleted with a way back (the Me page's swipe): gone from every list, not yet from storage. */
const GOING = "talk.saved.going";
const DB = "simpatico";
const STORE = "talks";
/** The most conversations kept; the oldest go first. */
const MAX_TALKS = 200;
/** How long a recovery copy nobody kept stays on the phone. */
export const RECOVERY_DAYS = 2;
/** The second store is small: only the newest few conversations fit. */
const FALLBACK_MAX_CHARS = 1_500_000;

/**
 * Whether conversations are kept when the person has not chosen: on. With paid plans on
 * (PAID_PLANS, docs/launch-steps.md), keeping is part of Plus and Max: on a phone with neither, new
 * conversations aren't kept (only the recovery copy), whatever the setting says, and the setting
 * is shown locked; it applies again once the phone has a plan. Conversations already kept stay.
 */
export const KEEP_BY_DEFAULT = true;
export function keepsTalks(): boolean {
  if (keepLocked()) return false;
  try {
    const v = localStorage.getItem(KEEP);
    return v === "1" || (v === null && KEEP_BY_DEFAULT);
  } catch {
    return false;
  }
}
export function setKeepTalks(on: boolean) {
  // Locked (plans on, no plan): the person's own choice is left as it was, for when they have one.
  if (keepLocked()) return;
  try {
    localStorage.setItem(KEEP, on ? "1" : "0");
  } catch {}
  if (on) askPermanent();
}
/** Back to "has not chosen" (clearing the profile). */
export function forgetKeepChoice() {
  try {
    localStorage.removeItem(KEEP);
  } catch {}
}

/** Ask the phone not to clear this storage when it is short of space. Harmless where unsupported. */
let asked = false;
function askPermanent() {
  if (asked) return;
  asked = true;
  try {
    void navigator.storage?.persist?.().catch(() => {});
  } catch {}
}

function open(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: "id" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}
/** One read or write. `ok` false: the main store is unavailable or refused. */
function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<{ ok: boolean; value?: T }> {
  return open().then(
    (db) =>
      new Promise<{ ok: boolean; value?: T }>((resolve) => {
        if (!db) return resolve({ ok: false });
        try {
          let tx: IDBTransaction;
          try {
            // "strict": on disk before it reports done, so a battery dying a moment later loses nothing.
            tx = db.transaction(STORE, mode, mode === "readwrite" ? { durability: "strict" } : undefined);
          } catch {
            tx = db.transaction(STORE, mode);
          }
          const req = fn(tx.objectStore(STORE));
          let out: T | undefined;
          if (req) req.onsuccess = () => (out = req.result);
          tx.oncomplete = () => {
            db.close();
            resolve({ ok: true, value: out });
          };
          tx.onerror = tx.onabort = () => {
            db.close();
            resolve({ ok: false });
          };
        } catch {
          db.close();
          resolve({ ok: false });
        }
      }),
  );
}

// ---- the second store
function fallbackRead(): Record<string, SavedTalk> {
  try {
    const v = JSON.parse(localStorage.getItem(FALLBACK) ?? "{}");
    return v && typeof v === "object" ? (v as Record<string, SavedTalk>) : {};
  } catch {
    return {};
  }
}
function fallbackWrite(all: Record<string, SavedTalk>): boolean {
  // Newest first until it fits.
  const ids = Object.keys(all).sort((a, b) => all[b].startedAt - all[a].startedAt);
  for (let n = ids.length; n > 0; n--) {
    const text = JSON.stringify(Object.fromEntries(ids.slice(0, n).map((id) => [id, all[id]])));
    if (text.length > FALLBACK_MAX_CHARS && n > 1) continue;
    try {
      localStorage.setItem(FALLBACK, text);
      return true;
    } catch {}
  }
  try {
    if (!ids.length) localStorage.removeItem(FALLBACK);
  } catch {}
  return !ids.length;
}

const fileAt = new Map<string, number>();
const clean = (talk: SavedTalk): SavedTalk => ({ ...talk, lines: talk.lines.filter((l) => (l.said ?? "").trim() || (l.read ?? "").trim()) });

/**
 * Add or update a conversation (safe to call on every line). Empty ones are not kept.
 * False: this phone could not store it anywhere (tell the person to save it as a file).
 */
export async function saveTalk(talk: SavedTalk): Promise<boolean> {
  const t = clean(talk);
  if (!t.lines.length) return true;
  askPermanent();
  const main = await run("readwrite", (s) => s.put(t));
  let ok = main.ok;
  if (ok) {
    // It reached the main store: a copy left in the second one from a bad moment is no longer needed.
    const fb = fallbackRead();
    if (fb[t.id]) {
      delete fb[t.id];
      fallbackWrite(fb);
    }
  } else {
    const fb = fallbackRead();
    fb[t.id] = t;
    ok = fallbackWrite(fb) && !!fallbackRead()[t.id];
  }
  // Kept conversations: also a readable file in the iPhone app's own folder (Files app, phone backups).
  // While it is still running, the file is refreshed every 20 seconds; once more when it ends.
  if (ok && !t.draft && (!t.open || Date.now() - (fileAt.get(t.id) ?? 0) > 20_000)) {
    fileAt.set(t.id, Date.now());
    void writeTalkFile(t);
  }
  return ok;
}

/**
 * The conversation as it runs: kept if they asked for that, otherwise a recovery copy. When it
 * has ended, the phone also learns the names and unusual words in it (lib/learned.ts), on the phone.
 */
export function stashTalk(talk: SavedTalk, open: boolean): Promise<boolean> {
  if (!open) learnFrom(talk);
  return saveTalk(keepsTalks() ? { ...talk, open: open || undefined, draft: undefined, expires: undefined } : { ...talk, open: open || undefined, draft: true, expires: Date.now() + RECOVERY_DAYS * 86_400_000 });
}
/** Turn a recovery copy into a kept conversation. */
export async function keepTalk(id: string): Promise<boolean> {
  if (keepLocked()) return false;
  const t = (await everything()).find((x) => x.id === id);
  if (!t) return false;
  return saveTalk({ ...t, draft: undefined, expires: undefined, open: undefined });
}

async function everything(): Promise<SavedTalk[]> {
  const main = (await run<SavedTalk[]>("readonly", (s) => s.getAll())).value ?? [];
  const fb = fallbackRead();
  const byId = new Map<string, SavedTalk>();
  for (const t of [...Object.values(fb), ...main]) {
    const had = byId.get(t.id);
    // Whichever copy has more of the conversation.
    if (!had || t.lines.length >= had.lines.length) byId.set(t.id, t);
  }
  const now = Date.now();
  const going = goingIds();
  const live: SavedTalk[] = [];
  for (const t of byId.values()) {
    if (t.draft && (t.expires ?? 0) < now) void deleteTalk(t.id);
    // Deleted with Undo still on offer: it shows nowhere, as if already gone.
    else if (!going.includes(t.id)) live.push(t);
  }
  return live.sort((a, b) => b.startedAt - a.startedAt);
}
/** Kept conversations, newest first. */
export async function listTalks(): Promise<SavedTalk[]> {
  const kept = (await everything()).filter((t) => !t.draft);
  for (const old of kept.slice(MAX_TALKS)) void deleteTalk(old.id);
  return kept.slice(0, MAX_TALKS);
}
/** Recovery copies not yet kept or deleted, newest first. */
export async function listDrafts(): Promise<SavedTalk[]> {
  return (await everything()).filter((t) => t.draft);
}
/** Conversations that stopped without being ended (still running, or the app was closed or lost), newest first. */
export async function openTalks(): Promise<SavedTalk[]> {
  return (await everything()).filter((t) => t.open && t.lines.length).sort((a, b) => b.endedAt - a.endedAt);
}
/** How long after it stopped an In person conversation can be carried on, in the same saved conversation. */
export const CONTINUE_MS = 3 * 3_600_000;
export function canContinue(t: SavedTalk, now = Date.now()): boolean {
  return t.kind === "inperson" && !!t.open && t.lines.length > 0 && now - t.endedAt < CONTINUE_MS;
}
/** The In person conversation to offer carrying on (it stopped without End in the last few hours). */
export async function unfinishedInPerson(): Promise<SavedTalk | null> {
  return (await openTalks()).find((t) => canContinue(t)) ?? null;
}
/** Not carrying it on: it stays as it is (kept, or a recovery copy), just no longer unfinished. */
export async function closeTalk(id: string): Promise<boolean> {
  const t = await getTalk(id);
  if (!t) return false;
  return saveTalk({ ...t, open: undefined });
}
/** One conversation, kept or recovery copy (for carrying on after a reload). */
export async function getTalk(id: string): Promise<SavedTalk | null> {
  return (await everything()).find((t) => t.id === id) ?? null;
}
export async function deleteTalk(id: string): Promise<void> {
  const all = await run<SavedTalk[]>("readonly", (s) => s.getAll());
  const t = all.value?.find((x) => x.id === id);
  await run("readwrite", (s) => s.delete(id));
  const fb = fallbackRead();
  if (fb[id]) {
    delete fb[id];
    fallbackWrite(fb);
  }
  if (t && !t.draft) void removeTalkFile(t);
  unmarkGoing(id);
}

/**
 * Deleting with a way back (swiping a row on the Me page, then "Undo" for a few seconds).
 * `deleteLater` only writes the id down, at once and in a way that survives the page closing: from
 * that moment no list shows the conversation, and nothing has been thrown away yet. `undoDelete`
 * crosses the id out again. `finishDeletes` really deletes whatever is written down: when the
 * Undo offer ends, when the page is left, and the next time the list is opened (for a page that
 * was closed before it got the chance).
 */
function goingIds(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(GOING) ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
function unmarkGoing(id: string) {
  try {
    const left = goingIds().filter((x) => x !== id);
    if (left.length) localStorage.setItem(GOING, JSON.stringify(left));
    else localStorage.removeItem(GOING);
  } catch {}
}
/** False: this phone could not write the id down (the caller deletes straight away instead). */
export function deleteLater(id: string): boolean {
  try {
    localStorage.setItem(GOING, JSON.stringify([...goingIds().filter((x) => x !== id), id]));
    return goingIds().includes(id);
  } catch {
    return false;
  }
}
/** Undo: the conversation is back exactly as it was (written again if it was deleted meanwhile, e.g. by another tab). */
export async function undoDelete(talk: SavedTalk): Promise<boolean> {
  unmarkGoing(talk.id);
  if (await getTalk(talk.id)) return true;
  return saveTalk(talk);
}
export async function finishDeletes(): Promise<void> {
  await Promise.all(goingIds().map((id) => deleteTalk(id)));
}
/** Everything: kept conversations and recovery copies. */
export async function clearTalks(): Promise<void> {
  for (const t of await everything()) if (!t.draft) void removeTalkFile(t);
  await run("readwrite", (s) => s.clear());
  try {
    localStorage.removeItem(FALLBACK);
    localStorage.removeItem(GOING);
  } catch {}
}

/**
 * A call that reloads (the phone reclaimed memory, a pull to refresh, the app reopened) rejoins the
 * same room: its lines must carry on in the same saved conversation, not start a second one. The
 * same room within 15 minutes is the same conversation.
 */
const CALL_ID = "talk.callid";
export function callTalkId(room: string): string {
  const now = Date.now();
  try {
    const v = JSON.parse(localStorage.getItem(CALL_ID) ?? "null") as { room: string; id: string; at: number } | null;
    const id = v && v.room === room && now - v.at < 15 * 60_000 ? v.id : `call-${room}-${now}`;
    localStorage.setItem(CALL_ID, JSON.stringify({ room, id, at: now }));
    return id;
  } catch {
    return `call-${room}-${now}`;
  }
}
/** The conversation is still going: keep its id alive for a reload. */
export function touchCallTalk(room: string, id: string) {
  try {
    localStorage.setItem(CALL_ID, JSON.stringify({ room, id, at: Date.now() }));
  } catch {}
}

/**
 * Lines from before a reload joined to the lines since, in time order, nothing twice. A line on
 * both sides (the same moment, the same speaker) is taken from `since`, the newer version of it.
 * Two lines on the same side are never the same line, even in the same millisecond (a burst caught
 * up after a reconnection): they used to count as one, and all but the last were dropped.
 */
export function mergeLines(before: SavedLine[], since: SavedLine[]): SavedLine[] {
  const key = (l: SavedLine) => `${l.at}-${l.who}`;
  const newer = new Map<string, SavedLine[]>();
  for (const l of since) newer.set(key(l), [...(newer.get(key(l)) ?? []), l]);
  const out = before.map((l) => newer.get(key(l))?.shift() ?? l);
  for (const left of newer.values()) out.push(...left);
  return out.sort((a, b) => a.at - b.at);
}

/** The whole conversation as text, both languages on every line where we have them. */
export function talkText(talk: SavedTalk, labels: { you: string; them: string; title: string }): string {
  const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const head = `${labels.title} · ${new Date(talk.startedAt).toLocaleString()}${talk.with.length ? ` · ${talk.with.join(", ")}` : ""}`;
  const body = talk.lines
    .map((l) => {
      const who = l.who === "me" ? labels.you : l.name || labels.them;
      const first = (l.said ?? "").trim() || (l.read ?? "").trim();
      const second = (l.said ?? "").trim() && (l.read ?? "").trim() ? `\n    → ${l.read!.trim()}` : "";
      return `[${time(l.at)}] ${who}: ${first}${second}`;
    })
    .join("\n");
  return `${head}\n\n${body}\n`;
}

/** Everything this install keeps (kept and recovery copies), for moving it elsewhere (lib/move.ts). */
export function allTalks(): Promise<SavedTalk[]> {
  return everything();
}
/**
 * Conversations brought from another install (lib/move.ts): each one is added, or replaces the copy
 * here when it has more of the conversation. Nothing here is removed. Returns how many came in.
 */
export async function importTalks(talks: unknown[]): Promise<number> {
  const have = new Map((await everything()).map((t) => [t.id, t]));
  let n = 0;
  for (const x of talks) {
    const t = x as SavedTalk;
    if (!t || typeof t.id !== "string" || !/^[\w.:-]{1,120}$/.test(t.id) || !Array.isArray(t.lines) || typeof t.startedAt !== "number") continue;
    if (!["pair", "group", "inperson"].includes(t.kind)) continue;
    const lines = t.lines.filter((l) => l && (l.who === "me" || l.who === "them") && typeof l.at === "number");
    const had = have.get(t.id);
    if (had && had.lines.length >= lines.length) continue;
    const talk: SavedTalk = {
      id: t.id,
      kind: t.kind,
      startedAt: t.startedAt,
      endedAt: typeof t.endedAt === "number" ? t.endedAt : t.startedAt,
      with: Array.isArray(t.with) ? t.with.filter((w) => typeof w === "string") : [],
      langs: Array.isArray(t.langs) ? t.langs.filter((w) => typeof w === "string") : [],
      lines: lines.map((l) => ({ who: l.who, at: l.at, ...(typeof l.name === "string" ? { name: l.name } : {}), ...(typeof l.said === "string" ? { said: l.said } : {}), ...(typeof l.read === "string" ? { read: l.read } : {}) })),
      ...(t.draft ? { draft: true, expires: typeof t.expires === "number" ? t.expires : Date.now() + RECOVERY_DAYS * 86_400_000 } : {}),
    };
    if (await saveTalk(talk)) n++;
  }
  return n;
}
