import type { CapacitorConfig } from "@capacitor/cli";

/**
 * Simpatico for iPhone and Android: a native shell around the same web app, so every
 * improvement ships to the website and both apps at once (no app-store update needed for
 * call or caption changes). The shell adds what a browser can't: the iPhone microphone-mode
 * picker (Voice Isolation), the native share sheet, links that open straight in the app,
 * and the App Store / Play Store listing.
 *
 * SERVER_URL: where the app lives (shared/site.ts). Builds before 2026-12-16 loaded the old address,
 * talk-calls.fly.dev; on its first start at the new one the app fetches its data from there once
 * (components/MoveIn.tsx), which is why that address may still be opened inside the app.
 */
const SERVER_URL = process.env.SIMPATICO_URL ?? "https://simpaticocalls.com";

const config: CapacitorConfig = {
  appId: "app.simpatico",
  appName: "Simpatico",
  webDir: "www",
  // The web app sees this and knows it is inside our app, not an in-app browser.
  appendUserAgent: "SimpaticoApp/1",
  backgroundColor: "#0b0d10",
  server: {
    url: SERVER_URL,
    cleartext: false,
    // Opened inside the app, not in Safari: the old address (once, to bring the data over).
    allowNavigation: ["talk-calls.fly.dev"],
    // Shown when the phone is offline or the server can't be reached.
    errorPath: "offline.html",
  },
  ios: {
    contentInset: "never",
    // iPad too lays the pages out at the window's own width, as on iPhone. (The iPad default,
    // desktop mode, ignores the page's width setting and can show it shrunk, in Split View too.)
    preferredContentMode: "mobile",
    // Calls run in the web view: let video play inline and audio start without a tap.
    allowsLinkPreview: false,
    // Notifications are answered by our own code (AppDelegate.swift), not by Capacitor's router,
    // which would otherwise take them over and do nothing with them.
    handleApplicationNotifications: false,
  },
  android: {
    allowMixedContent: false,
  },
};

export default config;
