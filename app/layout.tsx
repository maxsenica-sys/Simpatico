import type { Metadata, Viewport } from "next";
import { BRAND } from "@/shared/brand";
import "./globals.css";
import { TapFeel } from "@/components/TapFeel";
import { LAYOUT_GUARD } from "@/lib/layoutGuard";
import { SITE_URL } from "@/shared/site";

const DESCRIPTION = `${BRAND.tagline} Live translated captions on video calls. No app, no account.`;

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: BRAND.appName,
  description: DESCRIPTION,
  // What WhatsApp, iMessage and others show when a link is shared: a picture, a title, a line.
  openGraph: { type: "website", siteName: BRAND.appName, title: `${BRAND.appName}: ${BRAND.tagline}`, description: DESCRIPTION, images: [{ url: "/og.png", width: 1200, height: 630, alt: `${BRAND.appName}: ${BRAND.tagline}` }] },
  twitter: { card: "summary_large_image", title: `${BRAND.appName}: ${BRAND.tagline}`, description: DESCRIPTION, images: ["/og.png"] },
  applicationName: BRAND.appName,
  appleWebApp: { capable: true, title: BRAND.appName, statusBarStyle: "black-translucent" },
  formatDetection: { telephone: false },
  // Plain image files at the standard addresses: iPhones are fussy about Home Screen icons and
  // fall back to a screenshot of the page when the icon isn't a simple .png they can fetch.
  icons: {
    icon: [{ url: "/icon.svg", type: "image/svg+xml" }, { url: "/icon-192.png", sizes: "192x192", type: "image/png" }],
    apple: [
      { url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" },
      { url: "/apple-touch-icon-167.png", sizes: "167x167", type: "image/png" },
      { url: "/apple-touch-icon-152.png", sizes: "152x152", type: "image/png" },
    ],
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: "#0b0d10",
};

/**
 * The iPhone app only: the text follows the size chosen in the phone's settings (Display & Text
 * Size), as other apps' text does. The phone's body text size is read once before the first paint
 * (and again on coming back to the app) and the whole page scales with it, from the 16px it is
 * designed at: 17px is the phone's standard size. Kept between 14px and 19px, so every screen still
 * fits; a browser (which has its own zoom) and anything that isn't an Apple web view stay as they are.
 */
const TEXT_SIZE = `(function(){if(!/SimpaticoApp\\//.test(navigator.userAgent))return;var d=document.documentElement;
function fit(){var e=document.createElement("span");e.style.cssText="position:absolute;visibility:hidden;font-size:1px";e.style.font="-apple-system-body";
d.appendChild(e);var px=parseFloat(getComputedStyle(e).fontSize);d.removeChild(e);if(!(px>1))return;
d.style.fontSize=Math.min(19,Math.max(14,Math.round(16*px/17*2)/2))+"px"}
try{fit();document.addEventListener("visibilitychange",function(){if(document.visibilityState==="visible")fit()})}catch(e){}})();`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* The app font's common weights, fetched with the page so text never jumps from one font to another. */}
        {[400, 700, 800].map((w) => (
          <link key={w} rel="preload" href={`/fonts/nunito-latin-${w}-normal.woff2`} as="font" type="font/woff2" crossOrigin="anonymous" />
        ))}
        <script dangerouslySetInnerHTML={{ __html: TEXT_SIZE }} />
        {/* The iPhone app checks its own layout before anything is drawn, and keeps checking (lib/layoutGuard.ts). */}
        <script dangerouslySetInnerHTML={{ __html: LAYOUT_GUARD }} />
      </head>
      <body>
        <TapFeel />
        {children}
      </body>
    </html>
  );
}
