import type { Metadata } from "next";
import { LangRoot } from "@/components/LangRoot";
import { MoveOut } from "@/components/MoveIn";

export const metadata: Metadata = { robots: { index: false } };

export default function Page() {
  return (
    <LangRoot>
      <MoveOut />
    </LangRoot>
  );
}
