/**
 * The layout guard: the iPhone app checks its own layout, before the first paint and every few
 * seconds after, and puts it right.
 *
 * What it guards against (seen on a real phone, 26 Dec 2026): the phone told the page that the
 * status bar, the Dynamic Island and the home bar take up no room at all (every
 * env(safe-area-inset-*) was 0), so the call's buttons sat under the clock and the home screen's
 * name under the status bar. The page can't see why the phone said so; it can see that it is
 * wrong: an iPhone held upright always has room taken at its top.
 *
 * So every screen takes those four margins from --safe-t / --safe-r / --safe-b / --safe-l
 * (app/globals.css), which normally are the phone's own values. When the phone's values can't be
 * right, the guard sets the four itself: from what this same phone last reported for this way up
 * (kept on the phone), or else from the known margins for a screen of this size. It also asks the
 * web view to work its values out again, and takes its own away the moment the phone's are right.
 * Each time, the server is told what was measured (numbers only: server/layout.ts), so the cause
 * can be found.
 *
 * It also looks for anything else out of place (the page zoomed, wider than the screen, laid out
 * at another width, or its text size out of range) and reports that once, without changing it.
 *
 * Plain JavaScript in a string: it runs in the page's head before anything is drawn (app/layout.tsx),
 * as the text-size script beside it does. test/layout-guard.test.ts runs this exact text.
 */
export const LAYOUT_GUARD = String.raw`(function () {
  var ua = navigator.userAgent;
  if (!/SimpaticoApp\//.test(ua)) return;
  var d = document.documentElement;
  var VARS = ["--safe-t", "--safe-r", "--safe-b", "--safe-l"];
  var KEY = "simpatico.safeArea";
  // The top margin of every iPhone without a home button, by the height of its screen in points.
  var TOPS = { 956: 62, 932: 59, 926: 47, 896: 48, 874: 62, 852: 59, 844: 47, 812: 50 };
  var boot = Date.now(), goodAt = 0, sent = 0;
  // over: the guard's own margins are in use. bad: the way up it went wrong in ("" when all is well).
  var over = false, bad = "", badAt = 0, told = false, timer = 0, soonT = 0, last = null;
  // heals: times the web view was asked to work the margins out again in this spell (at most 4).
  var heals = 0, healAt = 0;
  // Started while the app was not on screen (an incoming call starts it that way).
  var bg = document.visibilityState !== "visible";

  function secs(t) { return Math.round((Date.now() - t) / 1000); }
  /** The phone's four margins as the page is given them: top, right, bottom, left. */
  function measure() {
    var e = document.createElement("div");
    e.style.cssText = "position:fixed;top:0;left:0;width:0;height:0;visibility:hidden;pointer-events:none;" +
      "padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)";
    d.appendChild(e);
    var c = getComputedStyle(e);
    var m = [c.paddingTop, c.paddingRight, c.paddingBottom, c.paddingLeft].map(function (v) { return Math.round(parseFloat(v) || 0); });
    d.removeChild(e);
    return m;
  }
  function shape() {
    var a = screen.width, b = screen.height, sw = Math.min(a, b), sh = Math.max(a, b);
    // tall: no home button (every such iPhone is more than twice as high as wide, Display Zoom or not).
    return { sw: sw, sh: sh, land: window.innerWidth > window.innerHeight, phone: /iPhone/.test(ua), tall: sw > 0 && sh / sw >= 2 };
  }
  function keyOf(s) { return s.sw + "x" + s.sh + (s.land ? "L" : "P"); }
  function keyboard() { var v = window.visualViewport; return !!v && window.innerHeight - v.height > 120; }
  function mem() { try { return JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch (e) { return {}; } }
  function keep(k, m) {
    try { var all = mem(); if (String(all[k]) === String(m)) return; all[k] = m; localStorage.setItem(KEY, JSON.stringify(all)); } catch (e) {}
  }
  function table(s) {
    var top = TOPS[s.sh] || Math.min(62, Math.max(44, Math.round(s.sh * 0.066)));
    return s.land ? [0, top, 21, top] : [top, 0, 34, 0];
  }
  /**
   * Can the phone's values be right? Upright, an iPhone always has room taken at the top (the
   * status bar at least). On its side, one without a home button has it at both ends. A phone with
   * a home button is only doubted when it has itself reported a margin before.
   */
  function wrong(s, m, was) {
    if (!s.phone) return false;
    if (!s.land) return m[0] === 0 && (s.tall || !!(was && was[0] > 0));
    if (m[1] !== 0 || m[3] !== 0) return false;
    return (s.tall && m[0] === 0 && m[2] === 0) || !!(was && (was[1] > 0 || was[3] > 0));
  }
  function set(use) {
    for (var i = 0; i < 4; i++) { if (use) d.style.setProperty(VARS[i], use[i] + "px"); else d.style.removeProperty(VARS[i]); }
    over = !!use;
  }
  /** Anything else out of place: reported, never changed. */
  function flags() {
    var f = [], v = window.visualViewport, s = shape();
    if (v && Math.abs(v.scale - 1) > 0.01) f.push("zoom");
    if (d.scrollWidth > d.clientWidth + 1) f.push("wide");
    if (s.phone && !s.land && Math.abs(window.innerWidth - s.sw) > 1) f.push("width");
    var px = parseFloat(getComputedStyle(d).fontSize) || 0;
    if (px < 13.5 || px > 19.5) f.push("font");
    return f;
  }
  function note(o) {
    if (sent >= 6) return;
    sent++;
    try {
      var v = window.visualViewport, meta = document.querySelector('meta[name="viewport"]');
      o.boot = secs(boot);
      o.good = goodAt ? secs(goodAt) : -1;
      o.inner = [window.innerWidth, window.innerHeight];
      o.vv = v ? [Math.round(v.width), Math.round(v.height), Math.round(v.scale * 100) / 100, Math.round(v.offsetTop)] : null;
      o.dpr = window.devicePixelRatio || 0;
      o.font = parseFloat(getComputedStyle(d).fontSize) || 0;
      o.fit = !!meta && /viewport-fit=cover/.test(meta.getAttribute("content") || "");
      o.hidden = document.visibilityState !== "visible";
      o.bg = bg;
      // Which kind of screen (the first word of the address), never a call's code.
      o.at = ((location.pathname.split("/")[1] || "home").replace(/[^a-z]/gi, "") || "home").slice(0, 12);
      o.flags = flags();
      var body = JSON.stringify(o);
      if (!(navigator.sendBeacon && navigator.sendBeacon("/api/client-layout", new Blob([body], { type: "application/json" }))))
        fetch("/api/client-layout", { method: "POST", body: body, headers: { "Content-Type": "application/json" }, keepalive: true }).catch(function () {});
    } catch (e) {}
  }
  /**
   * Asks the web view to work the margins out again: it does so whenever the page's "cover the
   * whole screen" setting changes, so the setting is taken away and put straight back. If the
   * setting had gone missing, it is put back for good.
   */
  function heal() {
    heals++;
    healAt = Date.now();
    try {
      var meta = document.querySelector('meta[name="viewport"]');
      if (!meta) return;
      var c = meta.getAttribute("content") || "";
      if (!/viewport-fit=cover/.test(c)) {
        meta.setAttribute("content", (c ? c + ", " : "width=device-width, initial-scale=1, ") + "viewport-fit=cover");
        return;
      }
      meta.setAttribute("content", c.replace(/,?\s*viewport-fit=cover/, ""));
      setTimeout(function () { meta.setAttribute("content", c); }, 80);
    } catch (e) {}
  }
  /** One look: right (true) or put right by the guard (false). */
  function check() {
    var s = shape(), m = measure(), k = keyOf(s), was = mem()[k];
    if (!wrong(s, m, was)) {
      if (over) set(null);
      if (m[0] + m[1] + m[2] + m[3] > 0 && !keyboard()) keep(k, m);
      // It had been wrong long enough to ask again or to say so: say how it ended, and whether
      // asking again is what put it right (it came right just after).
      if (bad && (told || heals)) note({ k: k, env: m, ok: true, healed: !!healAt && Date.now() - healAt < 2500, heals: heals, after: secs(badAt) });
      bad = ""; told = false; heals = 0; healAt = 0; clearTimeout(timer);
      goodAt = Date.now();
      return true;
    }
    var use = (was || table(s)).slice(0, 4);
    if (keyboard()) use[2] = 0;
    set(use);
    last = { k: k, env: m, used: use, from: was ? "memory" : "table" };
    if (bad !== k) {
      bad = k; badAt = Date.now(); told = false; heals = 0; healAt = 0;
      clearTimeout(timer);
      // Not said at once: while a page loads or the phone turns, the values can be 0 for a moment.
      timer = setTimeout(function () { confirm(0); }, 600);
    }
    return false;
  }
  function confirm(n) {
    if (check() || told) return;
    if (n === 0) { heal(); timer = setTimeout(function () { confirm(1); }, 600); return; }
    told = true;
    last.healed = false;
    note(last);
  }
  function soon() { clearTimeout(soonT); soonT = setTimeout(check, 60); }
  /** Still wrong after it was reported: ask again when the app comes to the front, and now and then. */
  function again() {
    if (!bad || !told || heals >= 4) return;
    heal();
    setTimeout(check, 700);
  }

  try {
    check();
    ["resize", "orientationchange", "pageshow", "focusout"].forEach(function (n) { window.addEventListener(n, soon); });
    document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") { soon(); again(); } });
    document.addEventListener("DOMContentLoaded", soon);
    if (window.visualViewport) window.visualViewport.addEventListener("resize", soon);
    setInterval(function () {
      if (document.visibilityState !== "visible") return;
      if (!check() && Date.now() - healAt > 30000) again();
    }, 3000);
    // Once the first screen is up: anything else out of place.
    setTimeout(function () {
      var f = flags();
      if (f.length && !told) note({ k: keyOf(shape()), env: measure(), only: true });
    }, 4000);
    window.__simpaticoLayout = { check: check, state: function () { return { over: over, bad: bad, told: told, heals: heals, last: last }; } };
  } catch (e) {}
})();`;
