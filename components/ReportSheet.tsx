"use client";
import { useEffect, useRef, useState } from "react";
import { blockPerson, reportPerson } from "@/lib/blocks";
import { useT } from "@/lib/i18n";

const REASONS = ["harassment", "inappropriate", "spam", "other"] as const;
const REASON_KEY = { harassment: "reasonHarassment", inappropriate: "reasonInappropriate", spam: "reasonSpam", other: "reasonOther" } as const;

/**
 * "Report or block <name>": Block (which asks first: "Block Max?", and in a one-to-one call "This
 * ends the call."), or pick a reason to report (which also blocks, unless unticked).
 * `room`/`seat`: where we are with them right now, when in a call. `endsCall`: blocking them ends it.
 */
export function ReportSheet({ name, room, seat, endsCall, onClose, onBlocked }: { name: string; room?: string; seat?: string; endsCall?: boolean; onClose: () => void; onBlocked?: () => void }) {
  const t = useT();
  const [reason, setReason] = useState<(typeof REASONS)[number] | null>(null);
  const [note, setNote] = useState("");
  const [alsoBlock, setAlsoBlock] = useState(true);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  /** Block was tapped: the question is showing, nothing has happened yet. */
  const [asking, setAsking] = useState(false);
  const closeBtn = useRef<HTMLButtonElement>(null);
  const cancelBtn = useRef<HTMLButtonElement>(null);
  const blockBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => closeBtn.current?.focus(), []);
  // The question opens on its safe answer; Cancel goes back to Block.
  const wasAsking = useRef(false);
  useEffect(() => {
    if (asking) cancelBtn.current?.focus();
    else if (wasAsking.current) blockBtn.current?.focus();
    wasAsking.current = asking;
  }, [asking]);
  // Escape: the question first, then the sheet.
  const state = useRef({ asking, onClose });
  state.current = { asking, onClose };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (state.current.asking) setAsking(false);
      else state.current.onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const finish = (msg: string, blocked: boolean) => {
    setDone(msg);
    setBusy(false);
    setTimeout(() => (blocked && onBlocked ? onBlocked() : onClose()), 1400);
  };

  return (
    <div className="bsheet-backdrop" onClick={onClose}>
      <div className="bsheet report-sheet" role="dialog" aria-modal="true" aria-label={t("reportBlockTitle", { name })} onClick={(e) => e.stopPropagation()}>
        <div className="bsheet-handle" aria-hidden="true" />
        <button ref={closeBtn} className="round-btn bsheet-close" aria-label={t("close")} onClick={onClose}>
          ×
        </button>
        <h2>{t("reportBlockTitle", { name })}</h2>
        {done ? (
          <p className="report-done">{done}</p>
        ) : asking ? (
          <div className="block-ask" role="group" aria-labelledby="block-ask-q">
            <p id="block-ask-q" className="block-ask-q">
              {t(endsCall ? "blockAskCall" : "blockAsk", { name })}
            </p>
            <p className="small muted">{t("blockHint")}</p>
            <div className="block-ask-actions">
              <button
                className="btn big danger"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  await blockPerson({ name, room, seat });
                  finish(t("blockedDone", { name }), true);
                }}
              >
                {t("blockConfirm")}
              </button>
              <button ref={cancelBtn} className="btn big secondary" disabled={busy} onClick={() => setAsking(false)}>
                {t("cancel")}
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Not the red button yet: that is the answer to "Block Max?", one step on. */}
            <button ref={blockBtn} className="btn big block-first" disabled={busy} onClick={() => setAsking(true)}>
              {t("blockPerson", { name })}
            </button>
            <p className="small muted">{t("blockHint")}</p>

            <h3 className="report-or">{t("orReport")}</h3>
            <div className="chips report-reasons" role="radiogroup">
              {REASONS.map((r) => (
                <button key={r} role="radio" aria-checked={reason === r} className={`chip ${reason === r ? "on" : ""}`} onClick={() => setReason(r)}>
                  {t(REASON_KEY[r])}
                </button>
              ))}
            </div>
            {reason && (
              <>
                <textarea className="report-note" value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("reportNote")} rows={2} maxLength={500} />
                <label className="clear-opt">
                  <input type="checkbox" checked={alsoBlock} onChange={(e) => setAlsoBlock(e.target.checked)} />
                  <span>{t("alsoBlock", { name })}</span>
                </label>
                <button
                  className="btn big secondary"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    await reportPerson({ name, reason, note, room, seat, block: alsoBlock });
                    finish(t("reportSent"), alsoBlock);
                  }}
                >
                  {t("sendReport")}
                </button>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
