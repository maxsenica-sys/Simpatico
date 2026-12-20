import type { Metadata } from "next";
import { NotFound } from "@/components/NotFound";
import { BRAND } from "@/shared/brand";

export const metadata: Metadata = { title: BRAND.appName, robots: { index: false } };

export default function Missing() {
  return <NotFound />;
}
