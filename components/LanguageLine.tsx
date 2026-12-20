"use client";
import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { autoDetect, langFromChoice } from "@/lib/prefs";
import { loadProfile } from "@/lib/profile";
import { baseLang, langInfo } from "@/shared/lang";
import { LangDialog } from "./LangPicker";
import { useLang } from "./LangRoot";

/**
 * The language's name as written mid-sentence in the UI language ("español", "русский",
 * but "Türkçe", "English"). Falls back to the list's autonym when the browser's name
 * differs from it by more than letter case (e.g. "Indonesia" vs "Bahasa Indonesia").
 */
function inlineName(code: string, ui: string, native: string): string {
  try {
    const name = new Intl.DisplayNames([ui], { type: "language" }).of(code);
    if (name && name.toLocaleLowerCase(ui) === native.toLocaleLowerCase(ui)) return name;
  } catch {}
  return native;
}

/** "Australian English", "español de México": only when the browser has a name for the pair. */
function regionalName(code: string, region: string, ui: string): string | null {
  try {
    const name = new Intl.DisplayNames([ui], { type: "language", fallback: "none" }).of(`${code}-${region}`);
    return name && !name.includes("(") ? name : null;
  } catch {
    return null;
  }
}

/**
 * The only place language is ever surfaced: one line, with a quiet "change", which opens the app's
 * one language list (components/LangPicker.tsx) over the screen.
 */
export function LanguageLine() {
  const t = useT();
  const { lang, setLang } = useLang();
  const [open, setOpen] = useState(false);
  // Where you're from ("Me") gives the variety: "Australian English".
  const [from, setFrom] = useState<string | null>(null);
  useEffect(() => setFrom(loadProfile().from), []);
  // "Detect my language automatically" (Me): said here too, so it's clear it's on.
  const [auto, setAuto] = useState(false);
  useEffect(() => setAuto(autoDetect()), []);
  const current = baseLang(lang.speaks) ?? "en";
  const ui = baseLang(lang.ui) ?? current;
  return (
    <div className="langline">
      <span>{t("youSpeak", { lang: (from && regionalName(current, from, ui)) || inlineName(current, ui, langInfo(lang.speaks).native) })}{auto ? ` / ${t("autoLangShort")}` : ""}</span>
      <span className="dot">·</span>
      <button className="link" onClick={() => setOpen(true)} aria-haspopup="dialog">
        {t("change")}
      </button>
      {open && (
        <LangDialog
          title={t("ipYourLang")}
          label={t("ipYourLang")}
          value={current}
          ui={ui}
          onPick={(code) => {
            if (code) setLang(langFromChoice(code));
            setOpen(false);
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </div>
  );
}
