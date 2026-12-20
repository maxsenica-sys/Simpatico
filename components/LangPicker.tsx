"use client";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { fold, langChoices, type LangChoice } from "@/lib/langChoices";
import { recentLanguages } from "@/lib/recentLangs";
import { baseLang, isRtl } from "@/shared/lang";
import type { StringKey } from "@/i18n";

/** The words of whoever reads the list (In person, the other person's half is in their language). */
export type Translate = (key: StringKey, vars?: Record<string, string>) => string;

type PickerProps = {
  /** The language chosen now, or null (nothing yet, or "detect" when that is offered). */
  value: string | null;
  onPick: (code: string | null) => void;
  /** Never listed: the other person's language, when picking your own. */
  exclude?: string | null;
  /** "Let them talk first": a choice above the languages, picked as null. */
  detect?: string;
  /** The reader's language: the languages' names, their order and the search are in it. */
  ui: string;
  /** The reader's words; the app's own by default. */
  tr?: Translate;
  /** What the list is for, said to screen readers ("Your language"). */
  label: string;
};

/**
 * The one way to choose a language, everywhere: In person (before and during a conversation, and
 * on its end card), "change" under a screen, and Me > I speak. On top a search box, then the
 * current language with the last ones used ("Recently used"), then every language in alphabetical
 * order by its name in the reader's language, each with its own name under it ("Turkish",
 * "Türkçe"). Typing narrows the list to the languages whose names match, in any of those forms,
 * with or without accents.
 *
 * The languages are radio buttons (one is chosen); the arrow keys move between them.
 */
export function LangPicker({ value, onPick, exclude, detect, ui, tr, label }: PickerProps) {
  const appT = useT();
  const t = tr ?? appT;
  const [query, setQuery] = useState("");
  const recent = useMemo(() => recentLanguages(exclude), [exclude]);
  const { first, all } = useMemo(() => langChoices({ value, exclude, recent, ui, query }), [value, exclude, recent, ui, query]);
  const cur = baseLang(value ?? "");
  const list = useRef<HTMLDivElement>(null);
  // Up and down move along the list (and down, out of the search box into it).
  const arrows = (e: KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const items = [...(list.current?.querySelectorAll<HTMLElement>(".lang-item") ?? [])];
    if (!items.length) return;
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (at < 0 && e.key === "ArrowUp") return;
    e.preventDefault();
    const next = at < 0 ? 0 : Math.max(0, Math.min(items.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)));
    items[next].focus();
  };
  const item = (l: LangChoice, key: string): ReactNode => (
    <button key={key} type="button" role="radio" aria-checked={l.code === cur} className={`lang-item ${l.code === cur ? "on" : ""}`} onClick={() => onPick(l.code)}>
      <b>{l.name}</b>
      {fold(l.native) !== fold(l.name) && (
        <small lang={l.code} dir={isRtl(l.code) ? "rtl" : "ltr"}>
          {l.native}
        </small>
      )}
    </button>
  );
  return (
    <div className="lang-picker" onKeyDown={arrows}>
      <input
        type="search"
        className="lang-search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t("langSearch")}
        aria-label={t("langSearch")}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        enterKeyHint="done"
      />
      <div className="lang-list" ref={list} role="radiogroup" aria-label={label}>
        {detect && !query && (
          <button type="button" role="radio" aria-checked={value === null} className={`lang-item lang-detect ${value === null ? "on" : ""}`} onClick={() => onPick(null)}>
            <b>{detect}</b>
          </button>
        )}
        {first.length > 0 && <p className="lang-label">{t("langRecent")}</p>}
        {first.map((l) => item(l, `first-${l.code}`))}
        {!query && <p className="lang-label">{t("langAll")}</p>}
        {all.map((l) => item(l, l.code))}
        {query && all.length === 0 && <p className="lang-none">{t("langNone")}</p>}
      </div>
    </div>
  );
}

type SheetProps = PickerProps & { title: string; onClose: () => void; className?: string };

/**
 * The picker in a panel of its own: its title and a × at the top. Escape closes it too, without
 * changing anything. Focus moves into it when it opens (to the panel, so a phone's keyboard does
 * not pop up over the list), and back to whatever opened it when it closes.
 */
export function LangSheet({ title, onClose, className = "", ...picker }: SheetProps) {
  const appT = useT();
  const t = picker.tr ?? appT;
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    box.current?.focus({ preventScroll: true });
    const key = (e: globalThis.KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
      if (before?.isConnected) before.focus({ preventScroll: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className={`lang-sheet ${className}`} role="dialog" aria-label={title} ref={box} tabIndex={-1}>
      <div className="lang-sheet-head">
        <b>{title}</b>
        <button type="button" className="round-btn lang-x" onClick={onClose} aria-label={t("close")}>
          ×
        </button>
      </div>
      <LangPicker {...picker} />
    </div>
  );
}

/**
 * The panel over the whole screen, the screen dimmed behind it; a tap outside closes it.
 * `overClass` places it (In person: inside the conversation, which may be drawn turned).
 */
export function LangDialog({ overClass = "", ...sheet }: SheetProps & { overClass?: string }) {
  return (
    <div className={`lang-over ${overClass}`} onClick={(e) => e.target === e.currentTarget && sheet.onClose()}>
      <LangSheet {...sheet} />
    </div>
  );
}

/** The app's language as a base code ("tr"), for `ui`. */
export const uiBase = (ui: string | undefined | null) => baseLang(ui ?? "") ?? "en";
