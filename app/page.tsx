import type { Metadata } from "next";
import { Home } from "@/components/Home";
import { HomeUpdate } from "@/components/AppUpdate";
import { LangRoot } from "@/components/LangRoot";
import { StartSplash } from "@/components/StartSplash";

/** The public pages name their address on the main site (shared/site.ts), whichever address served them. */
export const metadata: Metadata = { alternates: { canonical: "/" } };

export default function Page() {
  return (
    <>
      <StartSplash />
      <LangRoot>
        <HomeUpdate>
          <Home />
        </HomeUpdate>
      </LangRoot>
    </>
  );
}
