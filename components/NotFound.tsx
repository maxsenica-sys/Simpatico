"use client";
import Link from "next/link";
import { useStandaloneT } from "@/lib/i18n";
import { Logo } from "./Logo";

/**
 * An address that leads nowhere (a mistyped link, an old one): the app's own look, one line that
 * says so in the app's language, and one way on, to the home screen.
 */
export function NotFound() {
  const { code, rtl, t } = useStandaloneT();
  return (
    <main className="screen center not-found" lang={code} dir={rtl ? "rtl" : "ltr"}>
      <Logo />
      <h1>{t("notFoundTitle")}</h1>
      <Link href="/" className="btn primary big">
        {t("notFoundHome")}
      </Link>
    </main>
  );
}
