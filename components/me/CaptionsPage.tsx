"use client";
import { CAPTION_SIZES, type CaptionPrefs, type CaptionSize } from "@/lib/captionPrefs";
import { useT } from "@/lib/i18n";
import type { StringKey } from "@/i18n";
import { hasMicModes } from "@/lib/native";
import { Hint } from "./ui";

const SIZES: CaptionSize[] = ["s", "m", "l", "xl"];
/** Each size button shows an "A" of its size; a screen reader hears its name. */
const SIZE_NAMES: Record<CaptionSize, StringKey> = { s: "sizeSmall", m: "sizeMedium", l: "sizeLarge", xl: "sizeXL" };

/**
 * Me > Captions: every caption setting (a call's More > Captions has the three worth changing
 * mid-call: components/CaptionsSheet.tsx; Long speech and "Caption only my voice" are only here),
 * laid out for a page of their own: the choices as joined buttons, each with what it does beneath,
 * then the on/off ones as a list of switches. The keyboard line only where there is a keyboard.
 * At the top, a caption as it will look (size, background, and Live's faint preview), which
 * follows every change.
 */
export function CaptionsPage({ prefs, onPrefs }: { prefs: CaptionPrefs; onPrefs: (p: CaptionPrefs) => void }) {
  const t = useT();
  return (
    <>
      <CaptionSample prefs={prefs} />
      <h2 className="me-sect" id="me-style">
        {t("captionStyle")}
      </h2>
      <div className="me-seg" role="radiogroup" aria-labelledby="me-style">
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
          <button key={s} type="button" role="radio" aria-checked={prefs.size === s} aria-label={t(SIZE_NAMES[s])} className={prefs.size === s ? "on" : ""} style={{ fontSize: `${0.8 + i * 0.18}rem` }} onClick={() => onPrefs({ ...prefs, size: s })}>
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
        {/* The iPhone's own Mic Mode panel (Voice Isolation): the phone only opens it while the
            microphone is in use, so here it is explained, and the call's More menu opens it. Called
            by the same name as there, so it is one control with one name. */}
        {hasMicModes() && (
          <div className="me-row">
            <span className="me-lbl">
              {t("voiceIsolation")}
              <small>{t("micModesHint")}</small>
            </span>
          </div>
        )}
        <label className="me-row">
          <span className="me-lbl">
            {t("captionBox")}
            <small id="me-box-hint">{t("captionBoxHint")}</small>
          </span>
          <input type="checkbox" role="switch" className="switch" checked={prefs.box} aria-describedby="me-box-hint" onChange={(e) => onPrefs({ ...prefs, box: e.target.checked })} />
        </label>
      </div>
      <p className="me-keys">{t("shortcuts")}</p>
    </>
  );
}

/**
 * A caption as it will look in a call, over a dark stand-in for the video: the chosen size, the
 * dark band when that is on, and with Live, the faint preview of words still being said. Only to
 * look at: a screen reader skips it (the settings say the same in words).
 */
function CaptionSample({ prefs }: { prefs: CaptionPrefs }) {
  const t = useT();
  return (
    <div className="cap-sample" aria-hidden="true" style={{ ["--sample-size" as string]: CAPTION_SIZES[prefs.size] }}>
      <p className={prefs.box ? "boxed" : ""}>
        {t("captionSample")}
        {prefs.style === "instant" && <span className="cap-sample-tail"> {t("captionSampleMore")}</span>}
      </p>
    </div>
  );
}
