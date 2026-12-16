import type { MetadataRoute } from "next";
import { SITE_URL } from "@/shared/site";

/** The public pages, on the main address. Call links (/r/...) are private and never listed. */
const PUBLIC_PAGES = ["/", "/support", "/privacy", "/terms"];

export default function sitemap(): MetadataRoute.Sitemap {
  return PUBLIC_PAGES.map((path) => ({ url: `${SITE_URL}${path === "/" ? "" : path}`, changeFrequency: path === "/" ? "weekly" : "monthly", priority: path === "/" ? 1 : 0.5 }));
}
