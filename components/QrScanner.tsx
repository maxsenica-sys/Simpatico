"use client";
import { useEffect, useRef, useState } from "react";
import { feel } from "@/lib/haptics";
import { useT } from "@/lib/i18n";
import { linkPath } from "@/lib/native";

type Detector = { detect(src: CanvasImageSource): Promise<{ rawValue: string }[]> };

/**
 * "Scan a code": the back camera, full screen, reading someone's Simpatico QR code (their call
 * card, or a call link shown as a code). A Simpatico code opens straight here; anything else
 * says so and keeps looking. Nothing is sent anywhere while scanning: it all happens on the phone.
 */
export function QrScanner({ onClose, onFound, top }: { onClose: () => void; onFound: (path: string) => void; top?: React.ReactNode }) {
  const t = useT();
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState(false);
  const [notOurs, setNotOurs] = useState(false);
  /** Asking for the camera again ("Try again", after allowing it in Settings). */
  const [attempt, setAttempt] = useState(0);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const foundRef = useRef(onFound);
  foundRef.current = onFound;

  useEffect(() => {
    setError(false);
    let live = true;
    let stream: MediaStream | null = null;
    let timer = 0;
    let last = "";
    let hideTimer = 0;
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });

    const stop = () => {
      live = false;
      window.clearTimeout(timer);
      window.clearTimeout(hideTimer);
      stream?.getTracks().forEach((tr) => tr.stop());
    };

    const handle = (text: string) => {
      if (!text || text === last) return false;
      last = text;
      let path: string | null = null;
      try {
        path = linkPath(new URL(text));
      } catch {}
      if (path) {
        feel("firm");
        stop();
        foundRef.current(path);
        return true;
      }
      setNotOurs(true);
      window.clearTimeout(hideTimer);
      hideTimer = window.setTimeout(() => {
        setNotOurs(false);
        last = "";
      }, 2500);
      return false;
    };

    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
      } catch {
        if (live) setError(true);
        return;
      }
      if (!live) return stream.getTracks().forEach((tr) => tr.stop());
      const v = video.current;
      if (!v) return;
      v.srcObject = stream;
      await v.play().catch(() => {});

      // The phone's own reader where there is one (Android Chrome); otherwise a small decoder,
      // loaded only now.
      const BD = (window as unknown as { BarcodeDetector?: new (o: { formats: string[] }) => Detector }).BarcodeDetector;
      let detector: Detector | null = null;
      try {
        if (BD) detector = new BD({ formats: ["qr_code"] });
      } catch {}
      const jsQR = detector ? null : (await import("jsqr")).default;

      const tick = async () => {
        if (!live) return;
        if (v.readyState >= 2 && v.videoWidth && ctx) {
          // A smaller copy is plenty for a QR code and much quicker to read.
          const scale = Math.min(1, 720 / Math.max(v.videoWidth, v.videoHeight));
          canvas.width = Math.round(v.videoWidth * scale);
          canvas.height = Math.round(v.videoHeight * scale);
          ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
          try {
            if (detector) {
              const codes = await detector.detect(canvas);
              for (const c of codes) if (handle(c.rawValue)) return;
            } else if (jsQR) {
              const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
              const code = jsQR(img.data, img.width, img.height, { inversionAttempts: "dontInvert" });
              if (code && handle(code.data)) return;
            }
          } catch {}
        }
        if (live) timer = window.setTimeout(() => void tick(), 120);
      };
      void tick();
    })();

    const onKey = (e: KeyboardEvent) => e.key === "Escape" && closeRef.current();
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      stop();
    };
  }, [attempt]);

  return (
    <div className="qr-scan" role="dialog" aria-modal="true" aria-label={t("scanCode")}>
      <video ref={video} className="qr-scan-video" autoPlay playsInline muted />
      {/* No camera: no frame to aim with, just what to do. */}
      {!error && <div className="qr-scan-frame" aria-hidden="true" />}
      {top && <div className="qr-scan-top">{top}</div>}
      <button className="round-btn qr-scan-close" aria-label={t("close")} onClick={onClose}>
        ×
      </button>
      <div className={`qr-scan-hint ${notOurs || error ? "warn" : ""} ${error ? "no-cam" : ""}`} role="status">
        <p>{error ? t("scanNoCamera") : notOurs ? t("scanNotOurs") : t("scanHint")}</p>
        {error && (
          <button className="btn primary" onClick={() => setAttempt((n) => n + 1)}>
            {t("retry")}
          </button>
        )}
      </div>
    </div>
  );
}
