"use client";
import Link from "next/link";
import type { ReactNode } from "react";
import { useT } from "@/lib/i18n";
import "./plans.css";

/**
 * Me > Plans (components/me/PlansPage.tsx). On the Me page it opens over the page in place (so the
 * phone's Back comes back to where it was); anywhere else it goes there.
 */
export function PlansLink({ className = "", children }: { className?: string; children: ReactNode }) {
  if (typeof window !== "undefined" && location.pathname === "/profile")
    return (
      <button
        type="button"
        className={className}
        onClick={() => {
          history.pushState({ meList: true }, "", "/profile?p=plans");
          window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
        }}
      >
        {children}
      </button>
    );
  return (
    <Link className={className} href="/profile?p=plans">
      {children}
    </Link>
  );
}

/**
 * Where the "keep this conversation" choice would be, while paid plans are on and this phone has
 * neither Plus nor Max: the reason in a few words and the way to the plans. Never shown while
 * plans are off. `compact`: one line, for before a call starts.
 */
export function KeepLocked({ compact = false }: { compact?: boolean }) {
  const t = useT();
  return (
    <p className={`keep-locked ${compact ? "compact" : ""}`}>
      <LockGlyph />
      <span>{t("keepIncluded")}</span>
      <PlansLink className="keep-locked-link">{t("seePlans")}</PlansLink>
    </p>
  );
}

function LockGlyph() {
  return (
    <svg className="keep-locked-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <rect x="5" y="10.5" width="14" height="10" rx="2.5" />
      <path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5" />
    </svg>
  );
}
