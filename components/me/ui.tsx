"use client";
import { useEffect, useRef, type ReactNode } from "react";
import { useT } from "@/lib/i18n";

/**
 * The pieces the Me tab is built from: small line icons, the rows of the grouped list, and the
 * frame of a page opened from a row (a bar with "‹ Me" at the start, the title in the middle and
 * "Saved" at the end).
 */

const PATHS = {
  globe: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17M12 3.5c2.5 2.6 3.6 5.4 3.6 8.5s-1.1 5.9-3.6 8.5c-2.5-2.6-3.6-5.4-3.6-8.5s1.1-5.9 3.6-8.5z" />
    </>
  ),
  cc: (
    <>
      <rect x="2.5" y="5" width="19" height="14" rx="3" />
      <path d="M6.5 11h5M14.5 11h3M6.5 15h3M12.5 15h5" />
    </>
  ),
  book: <path d="M5 4.5h11.5a2 2 0 0 1 2 2V20H7a2 2 0 0 1-2-2zM5 17.5a2 2 0 0 1 2-2h11.5M9 8.5h5.5" />,
  bell: <path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15zM10 20.5a2.2 2.2 0 0 0 4 0" />,
  talks: (
    <path d="M4.5 3.5h8a2 2 0 0 1 2 2V9a2 2 0 0 1-2 2H8.5l-3 2.5V11h-1a2 2 0 0 1-2-2V5.5a2 2 0 0 1 2-2zM19.5 20.5h-8a2 2 0 0 1-2-2V15a2 2 0 0 1 2-2h4l3-2.5V13h1a2 2 0 0 1 2 2v3.5a2 2 0 0 1-2 2z" />
  ),
  block: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M6 6l12 12" />
    </>
  ),
  phone: (
    <>
      <rect x="6.5" y="2.5" width="11" height="19" rx="2.5" />
      <path d="M10.5 18h3" />
    </>
  ),
  call: <path d="M8.2 3.5H5.6a2 2 0 0 0-2 2.2c.9 8 6.5 13.6 14.5 14.5a2 2 0 0 0 2.2-2v-2.6a1.5 1.5 0 0 0-1.2-1.5l-3-.7a1.5 1.5 0 0 0-1.4.4l-1.4 1.4a12.5 12.5 0 0 1-5.3-5.3l1.4-1.4a1.5 1.5 0 0 0 .4-1.4l-.7-3a1.5 1.5 0 0 0-1.5-1.2z" />,
  person: (
    <>
      <circle cx="12" cy="8.5" r="4" />
      <path d="M4 20.5c0-4.2 3.6-7 8-7s8 2.8 8 7" />
    </>
  ),
  camera: (
    <>
      <path d="M4 8h3l2-2.5h6L17 8h3v11H4z" />
      <circle cx="12" cy="13" r="3.5" />
    </>
  ),
  key: <path d="M14.5 9.5a4 4 0 1 1-1.2-2.8 4 4 0 0 1 1.2 2.8zM13.3 12.3 20 19M17.5 16.5l2-2M15.5 14.5l1.5-1.5" />,
  right: <path d="M9 5.5l6.5 6.5L9 18.5" />,
  left: <path d="M15 5.5 8.5 12l6.5 6.5" />,
  tick: <path d="M5 12.5l4.5 4.5L19 7.5" />,
};
export type IconName = keyof typeof PATHS;

/** A line icon drawn in the text colour. Never read out: the words beside it say what it is. */
export function Icon({ name, className = "" }: { name: IconName; className?: string }) {
  return (
    <svg className={`me-svg ${className}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {PATHS[name]}
    </svg>
  );
}

/** The small tinted square an icon sits in at the start of a row: blue, mint or grey. */
export function Tile({ name, tint = "" }: { name: IconName; tint?: "" | "mint" | "grey" }) {
  return (
    <span className={`me-tile ${tint}`} aria-hidden="true">
      <Icon name={name} />
    </span>
  );
}

/**
 * A row that opens a page: icon, label, the current value (muted), and a chevron (pointing the
 * other way in right-to-left languages). `opt`: the value is a nicety, left out on the narrowest
 * phones so the label never has to squeeze. `page` names the page, so focus can come back to this
 * row when that page is closed.
 */
export function NavRow({ icon, tint, label, value, opt, page, onOpen }: { icon: IconName; tint?: "" | "mint" | "grey"; label: string; value?: string; opt?: boolean; page: string; onOpen: () => void }) {
  return (
    <button type="button" className="me-row" data-open={page} onClick={onOpen}>
      <Tile name={icon} tint={tint} />
      <span className="me-lbl">{label}</span>
      {value ? <span className={`me-val ${opt ? "opt" : ""}`}>{value}</span> : null}
      <Icon name="right" className="me-chev" />
    </button>
  );
}

/** "✓ Saved" for a moment after a change. Its room is always kept, so the title beside it never moves. */
export function SavedTick({ on }: { on: boolean }) {
  const t = useT();
  return (
    <span className="me-saved">
      <span className="me-saved-room" aria-hidden="true">
        <Icon name="tick" />
        {t("saved")}
      </span>
      <span className={`me-saved-now ${on ? "on" : ""}`} role="status">
        {on ? (
          <>
            <Icon name="tick" />
            {t("saved")}
          </>
        ) : null}
      </span>
    </span>
  );
}

/**
 * A page opened from a row of the list: pushed in from the end side (still, for people who turn
 * animations off), with its own bar. Focus moves to its title, so a screen reader starts there.
 */
export function SubPage({ name, title, saved, onBack, children }: { name: string; title: string; saved: boolean; onBack: () => void; children: ReactNode }) {
  const t = useT();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, []);
  return (
    <section className="me-page" data-page={name} aria-labelledby={`me-title-${name}`}>
      <header className="me-bar">
        <button type="button" className="me-back" onClick={onBack}>
          <Icon name="left" />
          <span className="visually-hidden">{t("meBack")}: </span>
          {t("profileTitle")}
        </button>
        <h1 id={`me-title-${name}`} ref={heading} tabIndex={-1}>
          {title}
        </h1>
        <SavedTick on={saved} />
      </header>
      <div className="me-page-body">{children}</div>
    </section>
  );
}

/** Words that come after a section of a page: muted, smaller. */
export function Hint({ children, id }: { children: ReactNode; id?: string }) {
  return (
    <p className="me-hint" id={id}>
      {children}
    </p>
  );
}
