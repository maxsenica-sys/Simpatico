"use client";
import QRCode from "qrcode";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { canShareLink, shareLink } from "@/lib/native";
import { loadProfile } from "@/lib/profile";
import { QrScanner } from "./QrScanner";

/**
 * "My call card": a bottom sheet with the QR code and Share / Copy.
 *
 * It used to offer "Open my call room" as well. Sitting alone in your own room waits for a call
 * nobody was asked to make; when someone does use the card, their call comes up on this phone as
 * an incoming call to accept, so there is nothing to open ahead of time.
 */
export function LinkSheet({ url, onClose }: { url: string; onClose: () => void }) {
  const t = useT();
  const [svg, setSvg] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // "Scan a code": read someone else's card with the camera, right here.
  const [scanning, setScanning] = useState(false);
  const router = useRouter();
  const closeBtn = useRef<HTMLButtonElement>(null);
  const canShare = canShareLink();
  const closeRef = useRef(onClose);
  const scanningRef = useRef(false);
  closeRef.current = onClose;

  useEffect(() => {
    QRCode.toString(url, { type: "svg", margin: 1, errorCorrectionLevel: "M", color: { dark: "#0b0d10", light: "#ffffff" } }).then(setSvg).catch(() => {});
  }, [url]);
  useEffect(() => {
    closeBtn.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !scanningRef.current && closeRef.current();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
    } catch {}
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };
  const share = () => {
    const name = loadProfile().name.trim().split(/\s+/)[0];
    void shareLink(url, name ? t("inviteText", { name }) : t("inviteTextAnon"));
  };

  scanningRef.current = scanning;
  if (scanning)
    return (
      <QrScanner
        onClose={() => setScanning(false)}
        onFound={(path) => {
          onClose();
          router.push(path);
        }}
      />
    );

  return (
    <div className="bsheet-backdrop" onClick={onClose}>
      <div className="bsheet link-sheet" role="dialog" aria-modal="true" aria-label={t("myLinkTitle")} onClick={(e) => e.stopPropagation()}>
        <div className="bsheet-handle" aria-hidden="true" />
        <button ref={closeBtn} className="round-btn bsheet-close" aria-label={t("close")} onClick={onClose}>
          ×
        </button>
        <h2>{t("myLinkTitle")}</h2>
        <p className="muted">{t("myLinkShort")}</p>
        <div className="bsheet-qr" role="img" aria-label={t("scanToJoin")} dangerouslySetInnerHTML={svg ? { __html: svg } : undefined} />
        <div className="bsheet-actions">
          {canShare ? (
            <button className="btn primary big" onClick={share}>
              {t("share")}
            </button>
          ) : (
            <button className="btn primary big" onClick={() => void copy()}>
              {copied ? t("copied") : t("copyLink")}
            </button>
          )}
          {canShare && (
            <button className="btn big secondary" onClick={() => void copy()}>
              {copied ? t("copied") : t("copyLink")}
            </button>
          )}
          <button className="btn big secondary scan-btn" onClick={() => setScanning(true)}>
            <ScanGlyph />
            {t("scanCode")}
          </button>
        </div>
      </div>
    </div>
  );
}

function ScanGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 8V5.5A1.5 1.5 0 0 1 5.5 4H8M16 4h2.5A1.5 1.5 0 0 1 20 5.5V8M20 16v2.5a1.5 1.5 0 0 1-1.5 1.5H16M8 20H5.5A1.5 1.5 0 0 1 4 18.5V16M4 12h16" />
    </svg>
  );
}
