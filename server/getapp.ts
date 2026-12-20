import type { IncomingMessage, ServerResponse } from "node:http";

/**
 * Getting the iPhone app, for people on an iPhone or iPad who open the site in a browser: Safari's
 * own "Get / Open" banner on every page, and the app's id for the pages that offer it (a call link
 * or code link opened without the app, the end of a web call: components/GetApp.tsx).
 *
 * Off until APP_STORE_ID is set: the app's numeric Apple ID, the number in its App Store link
 * (apps.apple.com/app/id<ID>); scripts/testflight-status.mjs prints it. Read on every request, so
 * setting it needs no new build. Unset, no page changes and /api/get-app answers null.
 */
export function appStoreId(): string | null {
  const id = (process.env.APP_STORE_ID ?? "").trim();
  return /^\d{6,12}$/.test(id) ? id : null;
}

/** GET /api/get-app: { id } once the app is on the App Store, else { id: null }. */
export function getAppRoute(res: ServerResponse) {
  res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ id: appStoreId() }));
}

/** A browser on an iPhone or iPad (as its user agent says): not the app's own web view. */
export function iosBrowserAgent(ua: string | undefined): boolean {
  return !!ua && /\b(iPhone|iPad|iPod)\b/.test(ua) && !/SimpaticoApp\//.test(ua);
}

/** A page (not the server's own addresses, Next's files or a file with an extension). */
function isPage(path: string): boolean {
  if (/^\/(api|ws|admin|healthz|_next|\.well-known)(\/|$)/.test(path)) return false;
  return !/\.[a-z0-9]+$/i.test(path);
}

const attr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Safari's Smart App Banner on a page for an iPhone or iPad browser: "Get" before the app is
 * installed, "Open" after, which opens the app on this same page (app-argument, handled like a
 * tapped link: lib/native.ts). The tag is added to the page's HTML as it is sent, so the pages
 * themselves stay the same for everyone else (and still built once, not on every request).
 * These pages are asked of Next uncompressed (a compressed page can't be added to), and never
 * answered "not modified" or sent with an ETag, so a phone never reuses a copy from before the tag
 * (or one with it, once it's off).
 */
export function addAppBanner(req: IncomingMessage, res: ServerResponse, path: string): void {
  const id = appStoreId();
  if (!id || req.method !== "GET" || !isPage(path) || req.headers.rsc || !iosBrowserAgent(req.headers["user-agent"])) return;
  const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim() || "http";
  // The page's full address, for the app to open; a comma would end it early in the tag.
  const here = `${proto}://${req.headers.host ?? "localhost"}${req.url ?? "/"}`.replace(/,/g, "%2C");
  const tag = Buffer.from(`<meta name="apple-itunes-app" content="app-id=${id}, app-argument=${attr(here)}"/>`);
  delete req.headers["accept-encoding"];
  delete req.headers["if-none-match"];
  delete req.headers["if-modified-since"];

  const isHtml = () => /^text\/html/i.test(String(res.getHeader("content-type") ?? ""));
  let done = false;
  /** The page's first piece, with the tag after the charset (or right after <head>). */
  const add = (chunk: unknown, encoding: unknown): unknown => {
    if (done || chunk == null || typeof chunk === "function") return chunk;
    done = true;
    if (!isHtml()) return chunk;
    // Its length already sent (not seen from Next): leave the page as it is.
    if (res.headersSent && res.getHeader("content-length") !== undefined) return chunk;
    const buf = typeof chunk === "string" ? Buffer.from(chunk, typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8") : chunk instanceof Uint8Array ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength) : null;
    if (!buf) return chunk;
    const head = buf.indexOf("<head>");
    if (head < 0) return chunk;
    const charset = buf.indexOf("<meta charSet=");
    const close = charset > head ? buf.indexOf(">", charset) : -1;
    const at = close > 0 ? close + 1 : head + "<head>".length;
    if (!res.headersSent) {
      res.removeHeader("content-length");
      res.removeHeader("etag");
    }
    return Buffer.concat([buf.subarray(0, at), tag, buf.subarray(at)]);
  };
  const writeHead = res.writeHead;
  res.writeHead = function (this: ServerResponse, ...args: unknown[]) {
    // A page's length changes with the tag: sent in pieces instead.
    const h = args.find((a, i) => i > 0 && !!a && typeof a === "object" && !Array.isArray(a)) as Record<string, unknown> | undefined;
    const type = String((h && Object.entries(h).find(([k]) => k.toLowerCase() === "content-type")?.[1]) ?? res.getHeader("content-type") ?? "");
    if (!done && /^text\/html/i.test(type)) {
      res.removeHeader("content-length");
      res.removeHeader("etag");
      if (h) for (const k of Object.keys(h)) if (["content-length", "etag"].includes(k.toLowerCase())) delete h[k];
    }
    return (writeHead as (...a: unknown[]) => ServerResponse).apply(this, args);
  } as typeof res.writeHead;
  const write = res.write;
  res.write = function (this: ServerResponse, chunk: unknown, ...rest: unknown[]) {
    return (write as (...a: unknown[]) => boolean).call(this, add(chunk, rest[0]), ...rest);
  } as typeof res.write;
  const end = res.end;
  res.end = function (this: ServerResponse, chunk?: unknown, ...rest: unknown[]) {
    return (end as (...a: unknown[]) => ServerResponse).call(this, add(chunk, rest[0]), ...rest);
  } as typeof res.end;
}
