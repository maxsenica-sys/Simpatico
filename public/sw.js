// Service worker: makes the app installable and shows "someone's waiting" notifications for
// call cards. Calls are live by nature, so nothing is cached: every request goes to the network.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("fetch", () => {});

/** The answers to "Are you free?" (server/ask.ts), as the notification's buttons name them. */
const ASK_REPLIES = ["yes", "later", "no"];

self.addEventListener("push", (e) => {
  let d = {};
  try {
    d = e.data ? e.data.json() : {};
  } catch {}
  const url = typeof d.url === "string" && d.url.startsWith("/r/") ? d.url : "/";
  const ask = d.kind === "ask" && typeof d.token === "string" && !!d.acts;
  e.waitUntil(
    self.registration.showNotification(d.title || "Simpatico", {
      body: d.body || "",
      tag: d.tag || "simpatico",
      renotify: true,
      icon: "/icons/192",
      badge: "/icons/192",
      // "Not now" in answer to "Are you free?" arrives without a sound.
      silent: d.silent === true,
      data: { url, token: typeof d.token === "string" ? d.token : null, kind: ask ? "ask" : "call" },
      // A call ringing: two quick answers that don't open the app (where the phone shows buttons).
      // "Are you free?": three answers. A phone that shows fewer buttons (Chrome shows two) keeps
      // the first ones; a tap on the notification itself opens the app, where all three are.
      actions: ask
        ? ASK_REPLIES.map((r) => ({ action: r, title: String(d.acts[r] || "").slice(0, 40) })).filter((a) => a.title)
        : d.token && d.acts
          ? [{ action: "soon", title: String(d.acts.soon).slice(0, 40) }, { action: "busy", title: String(d.acts.busy).slice(0, 40) }]
          : [],
    }),
  );
});

// Tap the notification: go to that call card. A window already there is focused; any other
// window (it may be in another call) is left alone and the card opens fresh.
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const data = e.notification.data || {};
  // An answer button: sent without opening the app, with the one-time token the notification carried.
  const answer = (path) =>
    e.waitUntil(fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: data.token, reply: e.action }) }).catch(() => {}));
  if (data.kind === "ask" && ASK_REPLIES.includes(e.action) && data.token) return answer("/api/ask/reply");
  if ((e.action === "busy" || e.action === "soon") && data.token) return answer("/api/ring/reply");
  const url = new URL((e.notification.data && e.notification.data.url) || "/", self.location.origin).href;
  e.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((wins) => {
      for (const w of wins) if (w.url.split("?")[0] === url && "focus" in w) return w.focus();
      return self.clients.openWindow(url);
    }),
  );
});
