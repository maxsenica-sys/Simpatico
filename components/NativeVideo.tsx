"use client";
/**
 * A video box drawn by the iPhone app (lib/nativeCall.ts): the page leaves this box see-through and
 * the app draws the picture exactly behind it (or above it, `over`, where the page under it is
 * opaque). It follows the box as it moves, resizes or hides.
 */
import { useEffect, useId, useRef } from "react";
import { nativeStream, registerSlot, unregisterSlot } from "@/lib/nativeCall";

export function NativeVideo({
  stream,
  className,
  style,
  fit = "cover",
  over = false,
  onSize,
}: {
  stream: unknown;
  className?: string;
  style?: React.CSSProperties;
  fit?: "cover" | "contain";
  over?: boolean;
  onSize?: (width: number, height: number) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  const native = nativeStream(stream);
  const track = native?.key ?? "";
  const sizeRef = useRef(onSize);
  sizeRef.current = onSize;
  useEffect(() => {
    const el = ref.current;
    if (!el || !track) return;
    registerSlot(id, { el, track, fit, mirror: false, over, onSize: (w, h) => sizeRef.current?.(w, h) });
    return () => unregisterSlot(id);
  }, [id, track, fit, over]);
  return <div ref={ref} className={`native-video-box ${className ?? ""}`} style={style} data-native-video={track} />;
}

/** A stream from the app (not a real MediaStream): shown with NativeVideo, never given to <video>. */
export function isNativeStream(stream: unknown): boolean {
  return !!nativeStream(stream);
}
