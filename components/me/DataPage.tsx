"use client";
import { useState } from "react";
import { useT } from "@/lib/i18n";
import { MoveSection } from "../MoveSection";

/**
 * Me > Your data: moving everything to a new icon or phone (components/MoveSection.tsx), what is
 * kept and where, and clearing this phone, which asks first (with a new call card as an option).
 * `arriving`: opened from the home screen's "Bring your data" on a new phone: only pasting shows.
 */
export function DataPage({ arriving, onClear }: { arriving: boolean; onClear: (newLink: boolean) => void }) {
  const t = useT();
  const [clearing, setClearing] = useState(false);
  const [newLink, setNewLink] = useState(false);
  return (
    <>
      <MoveSection arriving={arriving} />
      {!arriving && (
        <section className="pcard quiet">
          <p className="small">{t("profilePrivacy")}</p>
          {!clearing ? (
            <button className="btn small" onClick={() => setClearing(true)}>
              {t("clearProfile")}
            </button>
          ) : (
            <div className="clear-box" role="alertdialog" aria-label={t("clearTitle")}>
              <h3>{t("clearTitle")}</h3>
              <p className="small muted">{t("clearWhat")}</p>
              <label className="clear-opt">
                <input type="checkbox" checked={newLink} onChange={(e) => setNewLink(e.target.checked)} />
                <span>{t("clearNewLink")}</span>
              </label>
              {newLink && <p className="small clear-warn">{t("clearNewLinkWarn")}</p>}
              <div className="clear-actions">
                <button
                  className="btn small danger"
                  onClick={() => {
                    onClear(newLink);
                    setClearing(false);
                    setNewLink(false);
                  }}
                >
                  {t("clearDo")}
                </button>
                <button
                  className="btn small"
                  autoFocus
                  onClick={() => {
                    setClearing(false);
                    setNewLink(false);
                  }}
                >
                  {t("cancel")}
                </button>
              </div>
            </div>
          )}
        </section>
      )}
    </>
  );
}
