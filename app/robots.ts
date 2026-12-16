import type { MetadataRoute } from "next";
import { SITE_URL } from "@/shared/site";

/**
 * Search engines: the public pages only. Call links (/r/...) stay crawlable so their "noindex"
 * is seen (app/r/[code]/page.tsx); the server's own addresses are left out.
 */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/", disallow: ["/api/", "/admin", "/ws"] },
    sitemap: `${SITE_URL}/sitemap.xml`,
    host: SITE_URL,
  };
}
