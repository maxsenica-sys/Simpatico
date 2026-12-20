"use client";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Avatar } from "./Avatar";
import { useT } from "@/lib/i18n";
import { NativeVideo, isNativeStream } from "./NativeVideo";

/** The other person, as the main screen shows them: their video, or their picture when there is none. */
export type PipThem = {
  stream: MediaStream | null;
  /** Their video is arriving and should be shown (otherwise their picture or initials). */
  video: boolean;
  name: string;
  photo: string | null;
  speaking: boolean;
  /** Group calls: say who it is (the person speaking changes). */
  showName: boolean;
};
/** Your own camera. */
export type PipSelf = { stream: MediaStream; mirror: string };
export type PipProps = { them: PipThem | null; self: PipSelf | null };

/** Which side it sits on, and whether at the top (0, just under the chat's header) or the bottom (1, just above the text box). */
type Place = { side: "l" | "r"; y: 0 | 1 };
/** The room it has inside its layer, and the layer's own height (to work out the room it takes at the bottom). */
type Band = { left: number; right: number; top: number; bottom: number; h: number };
const PLACE_KEY = "talk.chatPipPlace";
/** Less room than this between the header and the text box: nothing sensible fits, so it hides. */
const MIN_ROOM = 56;

/**
 * The call's video while the chat is open: the other person and you, side by side in one small
 * tile, so you keep seeing who you are talking to while you read and type. It rests in a corner,
 * at the top (just under the chat's header) or at the bottom (just above the text box), and the
 * messages make room for it: they scroll in the space beside it, never under it. Drag it to
 * another corner (it settles in the nearer one); tap it to make it bigger, tap again for small.
 *
 * It only shows pictures that already exist: the same streams the call screen plays, attached to
 * two more <video> elements. Nothing about the call itself changes.
 */
export function ChatPip({ them, self, onClear }: PipProps & { onClear?: (c: { top: number; bottom: number }) => void }) {
  const t = useT();
  const layer = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; id: number; moved: boolean } | null>(null);
  const [place, setPlace] = useState<Place | null>(null);
  const [big, setBig] = useState(false);
  const [band, setBand] = useState<Band | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [offset, setOffset] = useState<{ x: number; y: number } | null>(null);

  // Where it was left last time; the first time, the top corner on the side your own messages
  // are on (right, or left in right-to-left languages), away from the words you are reading.
  useEffect(() => {
    let next: Place = { side: document.documentElement.dir === "rtl" ? "l" : "r", y: 0 };
    try {
      const saved = JSON.parse(localStorage.getItem(PLACE_KEY) ?? "null") as Place | null;
      // (Saved before it settled in corners: any height. The nearer end now.)
      if (saved && (saved.side === "l" || saved.side === "r") && typeof saved.y === "number") next = { side: saved.side, y: saved.y < 0.5 ? 0 : 1 };
    } catch {}
    setPlace(next);
  }, []);

  // Someone to show (nobody yet while waiting alone with the camera off: then there is no tile,
  // and it appears, measured afresh, when there is).
  const shown = !!them || !!self;

  // The room it has: the part of the chat between the header and the text box that is really in
  // view. With a phone's keyboard up the page can be pushed upwards, so the top of the chat is off
  // the screen: the tile follows what can be seen.
  useLayoutEffect(() => {
    const el = layer.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const pad = (v: string) => parseFloat(v) || 0;
      const vv = window.visualViewport;
      const seenTop = vv ? vv.offsetTop : 0;
      const seenBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
      const top = Math.max(r.top + pad(cs.paddingTop), seenTop + 8) - r.top;
      const bottom = Math.min(r.bottom - pad(cs.paddingBottom), seenBottom - 8) - r.top;
      const next = { left: pad(cs.paddingLeft), right: r.width - pad(cs.paddingRight), top, bottom: Math.max(top, bottom), h: r.height };
      setBand((b) => (b && b.left === next.left && b.right === next.right && b.top === next.top && b.bottom === next.bottom && b.h === next.h ? b : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    window.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("resize", measure);
    window.visualViewport?.addEventListener("scroll", measure);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("resize", measure);
      window.visualViewport?.removeEventListener("scroll", measure);
    };
  }, [shown]);
  // Its own size (it changes with small and big, and with who is in it).
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const read = () => setSize((s) => (s.w === el.offsetWidth && s.h === el.offsetHeight ? s : { w: el.offsetWidth, h: el.offsetHeight }));
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [shown]);

  const room = band ? band.bottom - band.top : 0;
  const ready = shown && !!band && !!place && size.w > 0 && room >= MIN_ROOM;
  const free = Math.max(0, room - size.h);
  const restX = band && place ? (place.side === "l" ? band.left : band.right - size.w) : 0;
  const restY = band && place ? band.top + place.y * free : 0;
  // While it is dragged it stays inside its room, so it cannot be left on the text box.
  const clampX = (x: number) => (band ? Math.min(Math.max(x, band.left), Math.max(band.left, band.right - size.w)) : x);
  const clampY = (y: number) => (band ? Math.min(Math.max(y, band.top), band.top + free) : y);
  const x = offset ? clampX(restX + offset.x) : restX;
  const y = offset ? clampY(restY + offset.y) : restY;

  // The messages leave it the whole band it rests in (top or bottom), so no line is ever behind it.
  const docked = !ready || !place || !band ? null : place.y === 0 ? "top" : "bottom";
  const clearBy = !docked || !band ? 0 : Math.ceil(docked === "top" ? band.top + size.h + 6 : band.h - band.bottom + size.h + 6);
  useEffect(() => {
    onClear?.({ top: docked === "top" ? clearBy : 0, bottom: docked === "bottom" ? clearBy : 0 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [docked, clearBy]);
  useEffect(() => () => onClear?.({ top: 0, bottom: 0 }), []); // eslint-disable-line react-hooks/exhaustive-deps

  const settle = (next: Place) => {
    setPlace(next);
    try {
      localStorage.setItem(PLACE_KEY, JSON.stringify(next));
    } catch {}
  };
  const down = (e: PointerEvent<HTMLDivElement>) => {
    drag.current = { x: e.clientX, y: e.clientY, id: e.pointerId, moved: false };
    box.current?.setPointerCapture(e.pointerId);
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < 8) return;
    d.moved = true;
    setOffset({ x: dx, y: dy });
  };
  const up = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    drag.current = null;
    if (!d || d.id !== e.pointerId) return;
    setOffset(null);
    if (!d.moved) return setBig((b) => !b); // a tap: the other size
    if (!band) return;
    // Dropped: in the nearer corner.
    const dropX = clampX(restX + (e.clientX - d.x));
    const dropY = clampY(restY + (e.clientY - d.y));
    settle({ side: dropX + size.w / 2 < (band.left + band.right) / 2 ? "l" : "r", y: free > 0 && dropY - band.top > free / 2 ? 1 : 0 });
  };
  // Keyboards: Enter or Space for the other size, the arrow keys to move it to another corner.
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!place) return;
    if (e.key === "Enter" || e.key === " ") setBig((b) => !b);
    else if (e.key === "ArrowLeft") settle({ ...place, side: "l" });
    else if (e.key === "ArrowRight") settle({ ...place, side: "r" });
    else if (e.key === "ArrowUp") settle({ ...place, y: 0 });
    else if (e.key === "ArrowDown") settle({ ...place, y: 1 });
    else return;
    e.preventDefault();
  };

  if (!shown) return null;
  return (
    <div ref={layer} className="chat-pip-layer">
      <div
        ref={box}
        className={`chat-pip ${big ? "big" : ""} ${offset ? "dragging" : ""}`}
        style={{ left: x, top: y, visibility: ready ? "visible" : "hidden", ["--pip-room" as string]: `${Math.max(room, MIN_ROOM)}px` }}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={() => {
          drag.current = null;
          setOffset(null);
        }}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={key}
        role="button"
        tabIndex={0}
        aria-label={t("chatPip")}
      >
        {them && (
          <div className="chat-pip-tile them">
            {them.video && them.stream ? <PipVideo stream={them.stream} /> : <Avatar className={`avatar chat-pip-avatar ${them.speaking ? "speaking" : ""}`} photo={them.photo} fallback={initials(them.name)} />}
            {them.showName && them.name && (
              <span className="chat-pip-name" dir="auto">
                {them.name}
              </span>
            )}
          </div>
        )}
        {self && (
          <div className="chat-pip-tile you">
            <PipVideo stream={self.stream} className={self.mirror} />
          </div>
        )}
      </div>
    </div>
  );
}

/** One more place the same picture plays; always silent (people are heard through the call itself). */
function PipVideo({ stream, className }: { stream: MediaStream; className?: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const native = isNativeStream(stream);
  useEffect(() => {
    const v = ref.current;
    if (v && !native && v.srcObject !== stream) {
      v.srcObject = stream;
      v.play().catch(() => {});
    }
  }, [stream, native]);
  // Over the messages panel (opaque): the app draws this one above the page.
  if (native) return <NativeVideo stream={stream} className="pip-video" over />;
  return <video ref={ref} className={className} autoPlay playsInline muted />;
}

function initials(name: string) {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "?") + (parts.length > 1 ? parts.at(-1)![0] : "")).toUpperCase();
}
