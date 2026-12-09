"use client";
import { useRouter } from "next/navigation";

/**
 * The top of the privacy, terms and support pages: the page's title and a close button, which stay
 * in view while the text scrolls beneath them, so the way out is always one tap away.
 *
 * Close goes back to where the person came from (the Me tab, which is where these pages are
 * opened from). The three pages link to each other by replacing one another, so however many of
 * them were read, one tap still lands on Me. Someone who arrived straight on the page from outside
 * (a link in the App Store, a search) has nothing to go back to: they get the home screen.
 */
export function LegalBar({ title }: { title: string }) {
  const router = useRouter();
  const close = () => {
    let first = "";
    try {
      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      first = nav ? new URL(nav.name).pathname : "";
    } catch {}
    const cameFromOutside = first === "/privacy" || first === "/terms" || first === "/support";
    if (cameFromOutside || window.history.length <= 1) router.push("/");
    else router.back();
  };
  return (
    <header className="legal-bar">
      <h1>{title}</h1>
      <button className="round-btn" aria-label="Close" title="Close" onClick={close}>
        ×
      </button>
    </header>
  );
}
