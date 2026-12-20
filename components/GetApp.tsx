"use client";
import { useT } from "@/lib/i18n";
import { LogoMark } from "./Logo";
import { Notice } from "./Notice";

/**
 * A call link or a code link opened in a browser on an iPhone or iPad without the app
 * (lib/getApp.ts): getting the app comes first, the browser second, so the link still works for
 * someone who'd rather not install anything. Once the app is in, the same link opens in it.
 */
export function GetAppLanding({ url, kind, onContinue }: { url: string; kind: "call" | "code"; onContinue: () => void }) {
  const t = useT();
  return (
    <Notice
      title={kind === "call" ? t("getAppCallTitle") : t("getAppCodeTitle")}
      icon={<LogoMark size={56} />}
      body={
        <>
          <p>{kind === "call" ? t("getAppWhy") : t("getAppCodeBody")}</p>
          {kind === "call" && <p className="getapp-again">{t("getAppAgain")}</p>}
        </>
      }
    >
      <a className="btn primary big getapp-get" href={url}>
        <GetAppIcon />
        {t("getAppButton")}
      </a>
      <button className="btn big secondary" onClick={onContinue}>
        {t("getAppContinue")}
      </button>
    </Notice>
  );
}

/** A phone with an arrow coming down into it: get the app. */
export function GetAppIcon() {
  return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="6" y="2.5" width="12" height="19" rx="2.5" />
      <path d="M12 7v7M9 11l3 3 3-3M10.5 18.5h3" />
    </svg>
  );
}
