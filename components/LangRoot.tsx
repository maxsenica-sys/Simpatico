"use client";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { I18nProvider } from "@/lib/i18n";
import { CrashGuard } from "./Crash";
import { IncomingCall } from "./IncomingCall";
import { AskCard } from "./AskCard";
import { MovedBanner } from "./MovedBanner";
import { startAppMove } from "./MoveIn";
import { installErrorReporter } from "@/lib/errors";
import { captureSource } from "@/lib/source";
import { installNativeLinks } from "@/lib/native";
import { startPlans } from "@/lib/plans";
import { loadLang, saveLang, uiCode } from "@/lib/prefs";
import type { ParticipantLang } from "@/shared/lang";

type Ctx = { lang: ParticipantLang; setLang: (l: ParticipantLang) => void };
const LangCtx = createContext<Ctx | null>(null);

export function useLang() {
  const c = useContext(LangCtx);
  if (!c) throw new Error("useLang outside LangRoot");
  return c;
}

/** Reads (or detects and stores) this device's language once, then renders in it. */
export function LangRoot({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<ParticipantLang | null>(null);
  useEffect(() => {
    // The iPhone app's first start at the new address: fetch its data from the old one first.
    if (startAppMove()) return;
    installErrorReporter();
    captureSource();
    installNativeLinks();
    // Paid plans: whether keeping is part of a plan now, and purchases StoreKit still holds (lib/plans.ts).
    startPlans();
    setLangState(loadLang());
  }, []);
  if (!lang) return <div className="boot" />;
  const setLang = (l: ParticipantLang) => {
    saveLang(l);
    setLangState(l);
  };
  return (
    <LangCtx.Provider value={{ lang, setLang }}>
      <I18nProvider code={uiCode(lang)}>
        <MovedBanner />
        <CrashGuard>{children}</CrashGuard>
        <IncomingCall />
        <AskCard />
      </I18nProvider>
    </LangCtx.Provider>
  );
}
