"use client";
import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { applyMove, collect, exportAll, hasLocalData, parseMove, type MoveBox } from "@/lib/move";
import { canShareLink } from "@/lib/native";

/**
 * Me page: move everything to another phone (or a new Home Screen icon on the same phone).
 * Old one: "Copy everything". New one: "Paste my data", and everything is in; if this one already
 * has someone's data, it asks first, as that is replaced.
 */
/** `arriving`: opened from the home screen's "Bring your data" on a new phone, so pasting comes first. */
export function MoveSection({ arriving = false }: { arriving?: boolean }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const [bad, setBad] = useState(false);
  const [manual, setManual] = useState(false);
  const [text, setText] = useState("");
  /** Pasted data waiting for "Replace" because this phone already has data of its own. */
  const [pending, setPending] = useState<MoveBox | null>(null);
  const ref = useRef<HTMLElement>(null);
  // Gathered ahead (saved conversations are read from storage, which takes a moment), so Copy
  // can write to the clipboard straight from the tap, as Safari requires.
  const [box, setBox] = useState<MoveBox | null>(null);
  useEffect(() => {
    void collect().then(setBox);
  }, []);

  // Arriving from the home screen's "Bring your data" link: show this section.
  useEffect(() => {
    if (location.hash === "#move") ref.current?.scrollIntoView({ block: "center" });
  }, []);

  const copy = async () => {
    const code = exportAll(box ?? undefined);
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      setManual(true);
      setText(code);
    }
  };
  const send = async () => {
    try {
      await navigator.share({ text: exportAll(box ?? undefined) });
    } catch {}
  };
  // Straight in, unless that would replace data already here: then one question first. Then home,
  // where their name, photo and Recent are waiting.
  const bringIn = async (d: MoveBox) => {
    await applyMove(d);
    location.assign("/");
  };
  const check = async (raw: string) => {
    const d = await parseMove(raw);
    setBad(!d);
    if (!d) return;
    if (hasLocalData() && Object.keys(d.data).length) return setPending(d);
    await bringIn(d);
  };
  const paste = async () => {
    try {
      await check(await navigator.clipboard.readText());
    } catch {
      setManual(true);
    }
  };

  const send_ = (
    <>
      <h2>{t("moveTitle")}</h2>
      <p className="muted small">{t("moveHint")}</p>
      <div className="move-row">
        <button className={`btn small ${arriving ? "" : "primary"}`} onClick={() => void copy()}>
          {t("moveCopy")}
        </button>
        {canShareLink() && (
          <button className="btn small" onClick={() => void send()}>
            {t("moveShare")}
          </button>
        )}
      </div>
      {copied && <p className="small move-ok">{t("moveCopied")}</p>}
    </>
  );
  const receive = (
    <>
      {arriving ? <h2>{t("movePasteTitle")}</h2> : <h3 className="move-sub">{t("movePasteTitle")}</h3>}
      <p className="muted small">{t("movePasteHint")}</p>
      <div className="move-row">
        <button className={`btn small ${arriving ? "primary" : ""}`} onClick={() => void paste()}>
          {t("movePaste")}
        </button>
      </div>
      {manual && (
        <div className="move-manual">
          <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder={t("movePasteBox")} rows={3} spellCheck={false} />
          <button className="btn small" onClick={() => check(text)} disabled={!text.trim()}>
            {t("moveCheck")}
          </button>
        </div>
      )}
      {bad && (
        <p className="small move-bad" role="alert">
          {t("moveBad")}
        </p>
      )}
      {pending && (
        <div className="clear-box" role="alertdialog" aria-labelledby="move-ask">
          <p className="small" id="move-ask">
            {t("movePasteAsk")}
          </p>
          <div className="clear-actions">
            <button className="btn small primary" onClick={() => void bringIn(pending)}>
              {t("moveInReplace")}
            </button>
            <button className="btn small" autoFocus onClick={() => setPending(null)}>
              {t("cancel")}
            </button>
          </div>
        </div>
      )}
    </>
  );
  // On the new phone, only pasting is shown; copying is for the old phone.
  return (
    <section className="pcard move" ref={ref} id="move">
      {arriving ? receive : send_}
      {!arriving && receive}
    </section>
  );
}
