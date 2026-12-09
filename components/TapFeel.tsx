"use client";

import { useEffect } from "react";
import { startTapFeel } from "@/lib/haptics";

/** Gives every tap in the app its feel (lib/haptics.ts). Renders nothing. */
export function TapFeel() {
  useEffect(() => {
    const stop = startTapFeel();
    // iPhone only shows a button's pressed look (:active) while a touch listener is on the page.
    const none = () => {};
    document.addEventListener("touchstart", none, { passive: true });
    return () => {
      stop();
      document.removeEventListener("touchstart", none);
    };
  }, []);
  return null;
}
