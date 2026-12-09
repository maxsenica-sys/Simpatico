"use client";
import type { CaptionPrefs, CaptionSize } from "@/lib/captionPrefs";
import { useT } from "@/lib/i18n";
import { hasMicModes, showMicModes } from "@/lib/native";
import { Hint, Icon } from "./ui";

const SIZES: CaptionSize[] = ["s", "m", "l", "xl"];

/**
 * Me > Captions: the same settings as the call's transcript panel (components/CaptionSettings.tsx),
 * laid out for a page of their own: the choices as joined buttons, each with what it does beneath,
 * then the on/off ones as a list of switches. The keyboard line only where there is a keyboard.
 */
export function CaptionsPage({ prefs, onPrefs }: { prefs: CaptionPrefs; onPrefs: (p: CaptionPrefs) => void }) {
  const t = useT();
  return (
    <>
      <div className="me-seg" role="radiogroup" aria-label={t("captionStyle")}>
        {(["instant", "steady"] as const).map((st) => (
          <button key={st} type="button" role="radio" aria-checked={prefs.style === st} className={prefs.style === st ? "on" : ""} onClick={() => onPrefs({ ...prefs, style: st, styleSet: true })}>
            {t(st === "steady" ? "styleSteady" : "styleInstant")}
          </button>
        ))}
      </div>
      <Hint>{t(prefs.style === "steady" ? "styleSteadyHint" : "styleInstantHint")}</Hint>

      <h2 className="me-sect" id="me-long">
        {t("longSpeech")}
      </h2>
      <div className="me-seg" role="radiogroup" aria-labelledby="me-long">
        {(["room", "scroll"] as const).map((l) => (
          <button key={l} type="button" role="radio" aria-checked={prefs.long === l} className={prefs.long === l ? "on" : ""} onClick={() => onPrefs({ ...prefs, long: l })}>
            {t(l === "scroll" ? "longScroll" : "longRoom")}
          </button>
        ))}
      </div>
      <Hint>{t(prefs.long === "scroll" ? "longScrollHint" : "longRoomHint")}</Hint>

      <h2 className="me-sect" id="me-size">
        {t("captionSize")}
      </h2>
      <div className="me-seg sizes" role="radiogroup" aria-labelledby="me-size">
        {SIZES.map((s, i) => (
          <button key={s} type="button" role="radio" aria-checked={prefs.size === s} className={prefs.size === s ? "on" : ""} style={{ fontSize: `${0.8 + i * 0.18}rem` }} onClick={() => onPrefs({ ...prefs, size: s })}>
            A
          </button>
        ))}
      </div>

      <div className="me-group plain">
        <label className="me-row">
          <span className="me-lbl">
            {t("voiceFocus")}
            <small id="me-focus-hint">{t("voiceFocusHint")}</small>
          </span>
          <input type="checkbox" role="switch" className="switch" checked={prefs.focus} aria-describedby="me-focus-hint" onChange={(e) => onPrefs({ ...prefs, focus: e.target.checked })} />
        </label>
        {/* The iPhone's own Mic Mode panel (Voice Isolation), only in the app on a phone that has it. */}
        {hasMicModes() && (
          <button type="button" className="me-row" onClick={() => void showMicModes()}>
            <span className="me-lbl">{t("micModes")}</span>
            <Icon name="right" className="me-chev" />
          </button>
        )}
        <label className="me-row">
          <span className="me-lbl">{t("captionBox")}</span>
          <input type="checkbox" role="switch" className="switch" checked={prefs.box} onChange={(e) => onPrefs({ ...prefs, box: e.target.checked })} />
        </label>
      </div>
      <p className="me-keys">{t("shortcuts")}</p>
    </>
  );
}
