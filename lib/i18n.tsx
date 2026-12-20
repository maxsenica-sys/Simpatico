"use client";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { en, loadStrings, type StringKey, type Strings } from "@/i18n";
import { isRtl } from "@/shared/lang";
import { loadLang, uiCode } from "./prefs";

const Ctx = createContext<Strings>(en);

export function I18nProvider({ code, children }: { code: string; children: ReactNode }) {
  const [strings, setStrings] = useState<Strings | null>(code === "en" ? en : null);
  useEffect(() => {
    let live = true;
    loadStrings(code).then((s) => live && setStrings(s));
    document.documentElement.lang = code;
    document.documentElement.dir = isRtl(code) ? "rtl" : "ltr";
    return () => {
      live = false;
    };
  }, [code]);
  // Render nothing until the bundle is in, so a Turkish phone never flashes English.
  if (!strings) return null;
  return <Ctx.Provider value={strings}>{children}</Ctx.Provider>;
}

export function useT() {
  const s = useContext(Ctx);
  return (key: StringKey, vars?: Record<string, string>) =>
    (s[key] ?? en[key]).replace(/\{(\w+)\}/g, (_, k: string) => vars?.[k] ?? "");
}

/**
 * Pages outside the app's own frame (the legal pages, a missing page): the language this phone
 * chose for the app, read here, with its words. English until that is known, on the server, and
 * for a language the app has no words in (then `code` stays "en" too).
 */
export function useStandaloneT() {
  const [got, setGot] = useState<{ code: string; strings: Strings }>({ code: "en", strings: en });
  useEffect(() => {
    let live = true;
    const code = uiCode(loadLang());
    if (code !== "en") void loadStrings(code).then((strings) => live && strings !== en && setGot({ code, strings }));
    return () => {
      live = false;
    };
  }, []);
  const t = (key: StringKey, vars?: Record<string, string>) => (got.strings[key] ?? en[key]).replace(/\{(\w+)\}/g, (_, k: string) => vars?.[k] ?? "");
  return { code: got.code, rtl: isRtl(got.code), t };
}
