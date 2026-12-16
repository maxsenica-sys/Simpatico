/**
 * The site's address: the one place it is written. Link previews (og:image), canonical links,
 * robots.txt, sitemap.xml, and every link people share (call links, call cards, codes) use it.
 */
export const SITE_URL = "https://simpaticocalls.com";
export const SITE_HOST = new URL(SITE_URL).host;

/** Sends people to the main address, keeping path and query (server.ts). */
export const WWW_HOST = `www.${SITE_HOST}`;

/**
 * The first address, still served for people who started there: their names, Recent and saved
 * conversations are kept by the browser per address, their Home Screen icons and notifications
 * point there, and the iPhone app loads from it (mobile/capacitor.config.ts) until a new build
 * moves it. Pages there show "We've moved" (components/MovedBanner.tsx); links made there still
 * point to SITE_URL.
 */
export const OLD_HOSTS = ["talk-calls.fly.dev"];

/**
 * The address for links people share. On the main site or the old one, the main address; on
 * anything else (a test server on localhost), wherever the page is.
 */
export function shareOrigin(): string {
  if (typeof location === "undefined") return SITE_URL;
  return location.host === SITE_HOST || location.host === WWW_HOST || OLD_HOSTS.includes(location.host) ? SITE_URL : location.origin;
}

/**
 * www.simpaticocalls.com -> simpaticocalls.com, same path and query, for pages only: the server's
 * own addresses (/api/, /ws, /admin, /healthz) answer on www as before, so nothing that calls
 * them is ever redirected. (The old address keeps serving; it shows "We've moved" instead.)
 */
export function wwwRedirect(host: string | undefined, rawUrl: string): string | null {
  if (!host || host.toLowerCase().split(":")[0] !== WWW_HOST) return null;
  const path = rawUrl.split("?")[0];
  if (path === "/healthz" || path === "/admin" || path === "/ws" || path.startsWith("/ws/") || path.startsWith("/api/")) return null;
  return `${SITE_URL}${rawUrl.startsWith("/") ? rawUrl : `/${rawUrl}`}`;
}
