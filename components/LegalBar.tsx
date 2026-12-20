"use client";
import { useRouter } from "next/navigation";
import { useStandaloneT } from "@/lib/i18n";

/**
 * The top of the privacy, terms and support pages: the page's title and a close button, which stay
 * in view while the text scrolls beneath them, so the way out is always one tap away.
 *
 * Close goes back to where the person came from (the Me tab, which is where these pages are
 * opened from). The three pages link to each other by replacing one another, so however many of
 * them were read, one tap still lands on Me. Someone who arrived straight on the page from outside
 * (a link in the App Store, a search) has nothing to go back to: they get the home screen.
 *
 * The pages themselves are in English. Someone whose app is in another language is told so in
 * their language, in one line under the bar, and Close is named in it too.
 */
export function LegalBar({ title }: { title: string }) {
  const router = useRouter();
  const { code, rtl, t } = useStandaloneT();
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
    <>
      <header className="legal-bar">
        <h1>{title}</h1>
        <button className="round-btn" aria-label={t("close")} title={t("close")} onClick={close}>
          ×
        </button>
      </header>
      {code !== "en" && (
        <p className="legal-lang" lang={code} dir={rtl ? "rtl" : "ltr"}>
          {t("legalInEnglish")}
        </p>
      )}
    </>
  );
}
