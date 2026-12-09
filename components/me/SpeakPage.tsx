"use client";
import { useMemo } from "react";
import { useT } from "@/lib/i18n";
import { LANGUAGES } from "@/shared/languages";
import { Icon } from "./ui";

const SORTED = [...LANGUAGES].sort((a, b) => a.native.localeCompare(b.native));

/**
 * Me > I speak: "Detect my language automatically" first (one switch, with what it costs), then
 * every language as a list to pick from, each by its own name with the name in the app's language
 * beside it. A list rather than a menu: nothing to open, and no arrow to sit on top of the words in
 * right-to-left languages. They are real radio buttons, so the arrow keys move between them.
 */
export function SpeakPage({ speaks, ui, auto, onSpeaks, onAuto }: { speaks: string; ui: string; auto: boolean; onSpeaks: (code: string) => void; onAuto: (on: boolean) => void }) {
  const t = useT();
  // "Deutsch · German": the name people know their language by, and the one this screen is in.
  const names = useMemo(() => {
    try {
      const d = new Intl.DisplayNames([ui], { type: "language" });
      return (code: string) => d.of(code) ?? "";
    } catch {
      return () => "";
    }
  }, [ui]);
  return (
    <>
      <div className="me-group plain">
        <label className="me-row">
          <span className="me-lbl">
            {t("autoLang")}
            <small id="me-auto-hint">{t(auto ? "autoLangOn" : "autoLangOff")}</small>
          </span>
          <input type="checkbox" role="switch" className="switch" checked={auto} aria-describedby="me-auto-hint" onChange={(e) => onAuto(e.target.checked)} />
        </label>
      </div>
      <h2 className="me-sect" id="me-langs">
        {t("profileLanguage")}
      </h2>
      <div className="me-group plain me-langs" role="radiogroup" aria-labelledby="me-langs">
        {SORTED.map((l) => {
          const local = names(l.code);
          const on = l.code === speaks;
          return (
            <label key={l.code} className={`me-row me-radio ${on ? "on" : ""}`}>
              <input className="visually-hidden" type="radio" name="me-speaks" value={l.code} checked={on} onChange={() => onSpeaks(l.code)} />
              <span className="me-lbl">
                <bdi lang={l.code}>{l.native}</bdi>
              </span>
              {local && local.toLocaleLowerCase() !== l.native.toLocaleLowerCase() ? <span className="me-val opt">{local}</span> : null}
              <span className="me-check" aria-hidden="true">
                {on ? <Icon name="tick" /> : null}
              </span>
            </label>
          );
        })}
      </div>
    </>
  );
}
