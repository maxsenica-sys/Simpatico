"use client";
import { useEffect, useRef } from "react";
import type { CaptionPrefs, CaptionSize } from "@/lib/captionPrefs";
import { useT } from "@/lib/i18n";
import type { StringKey } from "@/i18n";

const SIZES: { size: CaptionSize; name: StringKey }[] = [
  { size: "s", name: "capSizeSmall" },
  { size: "m", name: "capSizeMedium" },
  { size: "l", name: "capSizeLarge" },
  { size: "xl", name: "capSizeXL" },
];

/**
 * In a call, More > Captions: the three things worth changing while you watch them. Size (by name,
 * each in its own size), how the words appear (Live or Steady) and the dark background, a switch.
 * Long speech and "Caption only my voice" are set once, on the Me page (Me > Captions).
 * Closes on Close, a tap outside it, and Escape; every change shows at once behind it.
 */
export function CaptionsSheet({ prefs, onPrefs, onClose }: { prefs: CaptionPrefs; onPrefs: (p: CaptionPrefs) => void; onClose: () => void }) {
  const t = useT();
  const closeBtn = useRef<HTMLButtonElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    closeBtn.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      close.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="bsheet-backdrop caps-backdrop" onClick={onClose}>
      <div className="bsheet caps-sheet" role="dialog" aria-modal="true" aria-labelledby="caps-title" onClick={(e) => e.stopPropagation()}>
        <div className="bsheet-handle" aria-hidden="true" />
        <button ref={closeBtn} className="round-btn bsheet-close" aria-label={t("close")} title={t("close")} onClick={onClose}>
          ×
        </button>
        <h2 id="caps-title">{t("lblCaptions")}</h2>

        <h3 className="caps-head" id="caps-size">
          {t("captionSize")}
        </h3>
        <div className="caps-seg sizes" role="radiogroup" aria-labelledby="caps-size">
          {SIZES.map(({ size, name }, i) => (
            <button key={size} type="button" role="radio" aria-checked={prefs.size === size} className={prefs.size === size ? "on" : ""} style={{ fontSize: `${0.78 + i * 0.12}rem` }} onClick={() => onPrefs({ ...prefs, size })}>
              {t(name)}
            </button>
          ))}
        </div>

        <h3 className="caps-head" id="caps-style">
          {t("capStyleHead")}
        </h3>
        <div className="caps-seg" role="radiogroup" aria-labelledby="caps-style">
          {(["instant", "steady"] as const).map((st) => (
            <button key={st} type="button" role="radio" aria-checked={prefs.style === st} className={prefs.style === st ? "on" : ""} onClick={() => onPrefs({ ...prefs, style: st, styleSet: true })}>
              {t(st === "steady" ? "styleSteady" : "styleInstant")}
            </button>
          ))}
        </div>
        <p className="caps-hint">{t(prefs.style === "steady" ? "styleSteadyHint" : "styleInstantHint")}</p>

        <label className="caps-switch">
          <span>
            {t("captionBox")}
            <small id="caps-box-hint">{t("captionBoxHint")}</small>
          </span>
          <input type="checkbox" role="switch" className="switch" checked={prefs.box} aria-describedby="caps-box-hint" onChange={(e) => onPrefs({ ...prefs, box: e.target.checked })} />
        </label>
        {/* Only where there is a keyboard (the stylesheet hides it on touch screens). */}
        <p className="caps-keys">{t("shortcuts")}</p>
      </div>
    </div>
  );
}
