"use client";
import { useT } from "@/lib/i18n";
import { LangPicker } from "../LangPicker";

/**
 * Me > I speak: "Detect my language automatically" first (one switch, with what it costs), then
 * the app's one language list (components/LangPicker.tsx), the same as everywhere else: a search
 * box, your language and the ones used lately, then every language in alphabetical order by its
 * name in the app's language, with its own name beside it. On this page it is part of the page,
 * not a panel: the page scrolls, not the list.
 */
export function SpeakPage({ speaks, ui, auto, onSpeaks, onAuto }: { speaks: string; ui: string; auto: boolean; onSpeaks: (code: string) => void; onAuto: (on: boolean) => void }) {
  const t = useT();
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
      <div className="me-group me-langs">
        <LangPicker value={speaks} ui={ui} label={t("profileLanguage")} onPick={(code) => code && onSpeaks(code)} />
      </div>
    </>
  );
}
