"use client";
import Link from "next/link";

/**
 * The one way back, the same everywhere (join screen, Contacts, In person, Me's pages): a
 * chevron, pointing the other way in right-to-left languages. Round on its own; with `text`, the
 * chevron and a word beside it ("‹ Me"), as in a bar with a title. `label` is what a screen
 * reader says (where it goes).
 */
export function BackButton({ href, onClick, label, text, className = "" }: { href?: string; onClick?: () => void; label: string; text?: string; className?: string }) {
  const cls = `back-btn ${text ? "with-text" : "round-btn"} ${className}`;
  const inner = (
    <>
      <Chevron />
      {text && (
        <>
          <span className="visually-hidden">{label}: </span>
          {text}
        </>
      )}
    </>
  );
  if (href)
    return (
      <Link href={href} className={cls} aria-label={text ? undefined : label}>
        {inner}
      </Link>
    );
  return (
    <button type="button" className={cls} aria-label={text ? undefined : label} onClick={onClick}>
      {inner}
    </button>
  );
}

function Chevron() {
  return (
    <svg className="back-chev" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M15 5l-7 7 7 7" />
    </svg>
  );
}
