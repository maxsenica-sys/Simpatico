"use client";
import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { MoveSection } from "../MoveSection";

/**
 * Me > Your data: moving everything to another phone (components/MoveSection.tsx), what is kept
 * and where, and clearing this phone, which asks first (with a new call card as an option) and
 * says what goes, saved conversations included. Afterwards a short "Cleared" says it is done.
 * `arriving`: opened from the home screen's "Bring your data" on a new phone: only pasting shows.
 */
export function DataPage({ arriving, onClear }: { arriving: boolean; onClear: (newLink: boolean) => void }) {
  const t = useT();
  const [clearing, setClearing] = useState(false);
  const [newLink, setNewLink] = useState(false);
  const [cleared, setCleared] = useState(false);
  // A new Move section after clearing: what it had gathered (and its "Copied") is gone with the data.
  const [round, setRound] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  // The question opens near the bottom of the page: brought fully into view, above the tab bar.
  useEffect(() => {
    if (clearing) box.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [clearing]);
  return (
    <>
      <MoveSection key={round} arriving={arriving} />
      {!arriving && (
        <section className="pcard quiet">
          <p className="small">{t("profilePrivacy")}</p>
          {!clearing ? (
            <>
              <button
                className="btn small danger-soft"
                onClick={() => {
                  setCleared(false);
                  setClearing(true);
                }}
              >
                {t("clearProfile")}
              </button>
              {cleared && (
                <p className="small move-ok" role="status">
                  {t("clearedAll")}
                </p>
              )}
            </>
          ) : (
            <div className="clear-box" ref={box} role="alertdialog" aria-labelledby="clear-title" aria-describedby="clear-what">
              <h3 id="clear-title">{t("clearTitle")}</h3>
              <p className="small" id="clear-what">
                {t("clearWhat")}
              </p>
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
                    setCleared(true);
                    setRound((n) => n + 1);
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
