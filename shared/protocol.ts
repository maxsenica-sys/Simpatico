// Wire protocol between browser and server over the single /ws socket.
// Text frames are JSON messages below. Binary frames (client -> server only) are the sender's
// own microphone: byte 0 = the chunk's level (dBFS + 120, clamped 0..255), then 16 kHz mono PCM16LE.

import type { ParticipantLang } from "./lang";

/** "pair" = a 1:1 call (the default). "group" = up to `max` people, each with their own language. */
export type RoomKind = "pair" | "group";

export type PeerInfo = {
  id: string;
  /** Shown to others in group calls. Never empty: the server fills in a default. */
  name: string;
  lang: ParticipantLang;
  /** Physically in the same room as the other in-room people: their audio isn't played to each other. */
  inRoom: boolean;
  /** They turned their microphone off (Mic on the call screen, or Mute on the phone's call screen). */
  muted?: boolean;
};

/**
 * What each side of a connection tells the other every couple of seconds, so either can tell
 * when media isn't actually arriving (e.g. an iPhone camera that stopped in the background).
 */
export type PeerStatus = {
  /** I'm sending camera video to you right now. */
  cam: boolean;
  /** I want to receive video (false = I chose audio only). */
  wantVideo: boolean;
  /** Your video frames are arriving and decoding here (null = not measurable yet). */
  recvVideo: boolean | null;
  /** Your audio packets are arriving here. */
  recvAudio: boolean | null;
  /** I switched to another app: my phone has paused my camera and mic, and I can't hear you. */
  away?: boolean;
  /** I switched to another app but my microphone is still live: voice only until I'm back. */
  bg?: boolean;
  /** My phone hasn't let me use my microphone yet (I can still hear you and read captions). */
  noMic?: boolean;
};

export type SignalData =
  | { kind: "offer"; session: string; sdp: string }
  | { kind: "answer"; session: string; sdp: string }
  | { kind: "candidate"; session: string; candidate: RTCIceCandidateInit }
  | { kind: "restart-request" }
  | ({ kind: "status" } & PeerStatus);

export type ClientMsg =
  /** `device`: the id this phone made up for itself (free minutes are counted per phone, for whoever starts the call). */
  /** `engine`: "native" when the call runs in the iPhone app's own call engine (lib/nativeCall.ts). */
  /** `muted`: the microphone is off as this connection starts. `resume`: the page came back to a call it was in (a reload): never rings anyone. */
  | { t: "join"; room: string; peerId: string; device?: string; lang: ParticipantLang; name?: string; inRoom?: boolean; captionStyle?: CaptionStyle; gender?: Gender; profile?: SpeakerProfile; presence?: CallPresence; engine?: "native"; muted?: boolean; resume?: boolean }
  /** Ask one peer (or every peer) to send a fresh offer: our connection to them is gone. */
  | { t: "need-offer"; to?: string }
  | { t: "signal"; to: string; data: SignalData }
  | { t: "speech"; on: boolean }
  | { t: "set-in-room"; inRoom: boolean }
  /** My microphone is off (or on again): the others see a small mic-off sign by my name. */
  | { t: "set-muted"; muted: boolean }
  | { t: "set-caption-style"; style: CaptionStyle }
  /** Type to talk: shown to the others as a caption, translated into their language. */
  | { t: "typed"; text: string }
  /** "Not right?" on a caption line: the server saves that one line to improve translations. */
  | { t: "report"; id: string }
  | { t: "log"; event: string; detail?: Record<string, unknown> }
  | { t: "leave" }
  /** App-level heartbeat: iOS can keep a dead socket "open" after the app was in the background. */
  | { t: "ping" };

/**
 * How a person likes to read captions. Both show settled phrases that are never rewritten.
 * "instant" (shown as "Live", the default) also draws a faint preview of the words being spoken
 * after them; "steady" shows the settled phrases only.
 */
export type CaptionStyle = "steady" | "instant";
/** "Active now" while in this call, for the private rooms this phone shares with people (server.ts callPresence). */
export type CallPresence = { name: string; rooms: { code: string; seat: string }[] };

/**
 * Optional: how translations should refer to this person, for languages that mark gender even
 * for "I" and "you" (Russian "я устал/устала", Portuguese "obrigado/obrigada", Arabic "أنتَ/أنتِ").
 */
export type Gender = "m" | "f";

export type Topic = "sport" | "family" | "work" | "school" | "travel" | "food" | "gaming" | "music" | "health" | "faith";

/**
 * Optional "Me" profile sent with a call (kept on the phone; the server holds it in memory for
 * the call only): where you're from (accent, slang), names and words you use, usual topics.
 */
export type SpeakerProfile = {
  from?: string;
  words?: string[];
  topics?: Topic[];
  /** Names and words this phone learned from its own conversations (lib/learned.ts), by base language. */
  learned?: Record<string, string[]>;
};

/** Stages of a caption line, in the order they can occur. */
export type CaptionStage =
  | "live" // pass 1, still changing (60% opacity)
  | "steady" // steady reading style: settled text that may still grow at the end, never rewritten
  | "final" // settled on the pass-1 text (no refinement, or refinement was trivial / late)
  | "refined"; // pass 2 replaced it (100% opacity)

export type CaptionState = "ok" | "paused" | "unavailable";

/**
 * How a call is going, told to the one waiting alone in the room (the caller):
 *  - "ringing": it is really ringing on at least one of their phones: that phone's call screen said
 *    it is showing the ring (a delivery receipt), or their open app has picked the call up;
 *  - "unreached": nothing like that within a few seconds, and no phone could be rung full screen.
 *    `sent` says whether a notification went to them instead ("notification") or nothing could be
 *    sent at all ("none");
 *  - "busy" / "soon": they answered without joining;
 *  - "no-answer": nobody answered within RING_TIMEOUT_MS (server/ring.ts): the ring has stopped on
 *    every phone, and the caller's call screen says "No answer";
 *  - "seen": what older servers said once a notification had gone out (no longer sent).
 */
export type RingState = "ringing" | "unreached" | "busy" | "soon" | "no-answer" | "seen";
export type RingSent = "notification" | "none";
/** The ring message as the server sends it (server/calling.ts). */
export type RingMsg = { t: "ring"; state: RingState; sent?: RingSent };

export type ServerMsg =
  | { t: "pong" }
  /** To someone waiting alone: how their call is going. */
  | RingMsg
  | { t: "joined"; selfId: string; fresh: boolean; kind: RoomKind; max: number; peers: PeerInfo[]; iceServers: RTCIceServer[]; mediaKey?: string }
  /** A photo or video someone sent into the call's messages (kept only while the call is on). */
  | { t: "media"; id: string; from: string; kind: "image" | "video"; mime: string; size: number }
  | { t: "peer-joined"; peer: PeerInfo; offer: boolean }
  | { t: "peer-left"; peerId: string }
  | { t: "peer-info"; peer: PeerInfo }
  /**
   * `peer`'s connection to the server dropped (`up` false) or is back. While it is down their
   * captions can't reach anyone (their voice goes to the server over it), even if the call itself
   * is still up. `closing`: their page went away (a reload, most often): they are on their way back.
   */
  | { t: "peer-link"; peer: string; up: boolean; closing?: boolean }
  | { t: "signal"; from: string; data: SignalData }
  /** A caption of what `from` said, in this reader's language. */
  /** `tail`: Live reading style only, a faint preview of the words after `text` (may still change). */
  | { t: "caption"; id: string; from: string; stage: CaptionStage; text: string; tail?: string }
  /** What this participant themself said (source language), for the transcript. `lang`: as in In person. */
  | { t: "own"; id: string; text: string; final: boolean; lang?: string }
  /** Both languages of a finished line: to the speaker (what the others read) and to its readers (what was said). */
  | { t: "pair"; id: string; source: string; translation: string }
  /** Caption service health: "theirs" = captions of `from` reaching me, "mine" = captions of my speech. */
  | { t: "captions"; state: CaptionState; side: "theirs" | "mine"; from?: string }
  /** Someone's speech is being captioned right now (sent to everyone, the speaker included). */
  | { t: "speaking"; peer: string; on: boolean }
  /** Free minutes: "out" — used up, this conversation may finish; "stop" — it has ended. */
  | { t: "usage"; state: "out" | "stop" }
  /**
   * Only to a call run in the iPhone app's own engine (which keeps connection messages to itself):
   * whether sound and picture arrive on its connection with `peer`. "in": what it receives from
   * them (its own report); "out": what they receive from it (theirs, with whether they are in
   * another app or have no microphone). For lib/soundCheck.ts.
   */
  | { t: "link-status"; peer: string; side: "in" | "out"; audio: boolean | null; video: boolean | null; away?: boolean; bg?: boolean; noMic?: boolean }
  /** "limit": the free minutes of the one starting the call are used up (see server/usage.ts). */
  /** "moved": the app's own call engine may not take back a seat it handed to the page (server/rooms.ts handOver). */
  | { t: "error"; code: "room-not-found" | "room-full" | "bad-request" | "unavailable" | "limit" | "moved" };

/** In person (one phone, two people): the phone to the server. Audio goes as binary frames. */
export type InPersonClientMsg =
  /** `auto`, `known`: "Detect my language automatically" and the languages I was heard speaking before (see ParticipantLang).
   *  `resumed`: the same conversation carrying on (after the app was away, or the page was lost). */
  | { t: "start"; device?: string; mine: string; theirs: string | null; names?: string[]; words?: string[]; learned?: Record<string, string[]>; auto?: boolean; known?: string[]; resumed?: boolean }
  /** Is this connection still alive? (iOS can leave a dead one looking open after the app was away.) */
  | { t: "ping" }
  /**
   * "Not right?" on a caption: `id` is the line (the server still has it in memory, as in calls).
   * A line from before a reconnection is gone from the server: then the phone's copy of what was
   * said (`source`) and what was shown (`translation`) is used, and `by` says whose words they were.
   */
  | { t: "report"; id: string; by?: "me" | "them"; source?: string; translation?: string }
  /** Their language, picked after starting (or corrected). */
  | { t: "theirs"; lang: string }
  /** My language, changed during the conversation. */
  | { t: "mine"; lang: string }
  | { t: "speech"; on: boolean }
  | { t: "end" };

/** In person: the server to the phone. `for`: whose half a caption goes on; `by`: who said it. */
export type InPersonServerMsg =
  | { t: "ready" }
  | { t: "pong" }
  | { t: "lang"; theirs: string }
  | { t: "cap"; for: "me" | "them"; id: string; stage: CaptionStage; text: string; tail?: string }
  /** `lang`: with detection on, the language a finished line of mine was surely said in (the phone learns it). */
  | { t: "own"; by: "me" | "them"; id: string; text: string; final: boolean; lang?: string }
  | { t: "status"; state: CaptionState }
  /**
   * Something was said but couldn't be used: `heard` — speech came in but no words were recognised
   * (too fast, too quiet, too far, noise); `untranslated` — words were recognised but part of the
   * translation couldn't be made. `by`: whose words, when known. The phone shows a short, quiet
   * note (say it again, a little slower).
   */
  | { t: "missed"; why: "heard" | "untranslated"; by?: "me" | "them" }
  | { t: "usage"; state: "out" | "stop" }
  | { t: "error"; code: "bad-request" | "unavailable" | "limit" };

/** The longest message you can type or paste into a call's chat (about what Instagram allows in a direct message). */
export const TYPED_MAX = 1000;
