"use client";
import { SavedTalks } from "./SavedTalks";
import { FreeMinutesChip, PlanRow } from "./FreeMinutes";
import { clearTalks, forgetKeepChoice, listDrafts, listTalks } from "@/lib/saved";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { Avatar } from "./Avatar";
import { TabBar } from "./TabBar";
import { loadBlocked, type Blocked } from "@/lib/blocks";
import { loadPhoto } from "@/lib/photo";
import { forgetPush, notifyEnabled, openAppSettings, pushPermission, refreshPushPermission, setNotify as setNotifyPush } from "@/lib/push";
import { detectEnv, isNativeApp } from "@/lib/env";
import { phoneCallsStatus } from "@/lib/phoneCalls";
import { loadCaptionPrefs, saveCaptionPrefs, type CaptionPrefs } from "@/lib/captionPrefs";
import { useT } from "@/lib/i18n";
import { loadLearned, type LearnedStore } from "@/lib/learned";
import { clearProfile, countries, loadProfile, readTransfer, saveProfile, type Profile, type Transfer } from "@/lib/profile";
import { autoDetect, langFromChoice, setAutoDetect, withDetect } from "@/lib/prefs";
import { baseLang, langInfo } from "@/shared/lang";
import { useLang } from "./LangRoot";
import { setShowActive, showActive } from "@/lib/waiting";
import { Icon, NavRow, SubPage, Tile } from "./me/ui";
import { AboutPage } from "./me/AboutPage";
import { SpeakPage } from "./me/SpeakPage";
import { CaptionsPage } from "./me/CaptionsPage";
import { WordsPage } from "./me/WordsPage";
import { DataPage } from "./me/DataPage";
import { BlockedPage } from "./me/BlockedPage";
import { CallsPage } from "./me/CallsPage";
import { PlansPage } from "./me/PlansPage";

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return (parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : (parts[0] ?? "").slice(0, 1)).toUpperCase();
}

/** The pages a row of the list opens. Each has its own address (/profile?p=captions), so the phone's Back comes back to the list and a link can open one directly. */
const PAGES = ["about", "speak", "captions", "words", "calls", "saved", "blocked", "data", "plans"] as const;
type Page = (typeof PAGES)[number];
const pageInUrl = (): Page | null => {
  const p = new URLSearchParams(location.search).get("p");
  return (PAGES as readonly string[]).includes(p ?? "") ? (p as Page) : null;
};

/**
 * "Me": who you are, remembered on this phone (no account, nothing on our servers). Changes save
 * as you make them. Used to fill the join screen and, during a call only, to help speech
 * recognition and translation with your accent, words and usual topics.
 *
 * One screen of grouped rows, each saying where it stands ("English", "Live", "3 words"); a row
 * opens its own page, pushed in over the list with "‹ Me" to go back. Notifications is the one
 * switch right on the list; when the phone or browser stands in its way, a short line under it
 * says so, with the way forward. In the iPhone app, Incoming calls sits right under it: how a call
 * to this phone rings (full screen like a phone call, or a notification) and "Test my ringing".
 */
export function ProfileScreen() {
  const t = useT();
  const { lang, setLang } = useLang();
  const [page, setPage] = useState<Page | null>(null);
  // Opened from the home screen's "Bring your data" on a new phone (/profile#move): straight to
  // Your data, with pasting first.
  const [arriving, setArriving] = useState(false);
  const [p, setP] = useState<Profile | null>(null);
  const [learned, setLearned] = useState<LearnedStore | null>(null);
  const [prefs, setPrefs] = useState<CaptionPrefs | null>(null);
  const [saved, setSaved] = useState(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [incoming, setIncoming] = useState<Transfer | null>(null);
  const [notify, setNotify] = useState(true);
  const [showingActive, setShowingActive] = useState(true);
  const [perm, setPerm] = useState<ReturnType<typeof pushPermission>>("default");
  const [iosBrowser, setIosBrowser] = useState(false);
  /** Where notifications are allowed again once blocked: the app, an iPhone web app, Android, a computer. */
  const [where, setWhere] = useState<"app" | "ios" | "android" | "desktop">("desktop");
  /** "How to allow" was tapped: the steps show under the line. */
  const [howTo, setHowTo] = useState(false);
  const [photo, setPhoto] = useState<string | null>(null);
  const [auto, setAuto] = useState(false);
  const [talks, setTalks] = useState<number | null>(null);
  const [blocked, setBlocked] = useState<Blocked[]>([]);
  /** "Ring like a phone call" (lib/phoneCalls.ts): null where it can't be offered (a browser, an app without it, mainland China). */
  const [calls, setCalls] = useState<{ on: boolean } | null>(null);
  /** Where the list was scrolled to when a page was opened, to come back to. */
  const listY = useRef(0);
  const lastPage = useRef<Page | null>(null);
  const [returned, setReturned] = useState(false);

  const recount = () => {
    void Promise.all([listTalks(), listDrafts()]).then(([kept, drafts]) => setTalks(kept.length + drafts.length));
    setBlocked(loadBlocked());
  };

  useEffect(() => {
    setP(loadProfile());
    setPrefs(loadCaptionPrefs());
    setLearned(loadLearned());
    setPhoto(loadPhoto());
    setAuto(autoDetect());
    setIncoming(readTransfer(location.hash));
    setNotify(notifyEnabled());
    setShowingActive(showActive());
    setPerm(pushPermission());
    // The iPhone app has to ask the phone where notifications stand (a browser knows at once).
    void refreshPushPermission().then(setPerm);
    const env = detectEnv();
    setIosBrowser(env.ios && !env.standalone && !env.nativeApp);
    setWhere(env.nativeApp ? "app" : env.ios ? "ios" : env.android ? "android" : "desktop");
    recount();
    // Asked of the phone. Where it can't be offered, a link to its page shows the list instead.
    void (isNativeApp() ? phoneCallsStatus() : Promise.resolve(null)).then((s) => {
      setCalls(s);
      if (!s && pageInUrl() === "calls") {
        history.replaceState(null, "", "/profile");
        setPage(null);
      }
    });
    if (location.hash === "#move") {
      setPage("data");
      setArriving(true);
    } else setPage(pageInUrl());
    // Back and forward (the browser's, Android's, the iPhone's edge swipe) move between the list and a page.
    const onPop = () => setPage(pageInUrl());
    // Back from the phone's settings: notifications may have been allowed there meanwhile.
    const onShow = () => document.visibilityState === "visible" && void refreshPushPermission().then(setPerm);
    window.addEventListener("popstate", onPop);
    document.addEventListener("visibilitychange", onShow);
    return () => {
      window.removeEventListener("popstate", onPop);
      document.removeEventListener("visibilitychange", onShow);
      if (savedTimer.current) clearTimeout(savedTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A page opens at its top; closing it goes back to where the list was, with focus on the row
  // that opened it, and the counts on the list brought up to date.
  useEffect(() => {
    const was = lastPage.current;
    lastPage.current = page;
    if (page) {
      window.scrollTo(0, 0);
      return;
    }
    if (!was) return;
    // Left Your data: opened again, it shows everything, not only pasting.
    setArriving(false);
    setReturned(true);
    recount();
    requestAnimationFrame(() => {
      window.scrollTo(0, listY.current);
      document.querySelector<HTMLElement>(`[data-open="${was}"]`)?.focus({ preventScroll: true });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page]);

  const ui = baseLang(lang.ui) ?? "en";
  const countryList = useMemo(() => countries(ui, p?.from), [ui, p?.from]);
  if (!p || !prefs) return <div className="boot" />;

  const open = (next: Page) => {
    listY.current = window.scrollY;
    history.pushState({ meList: true }, "", `/profile?p=${next}`);
    setPage(next);
  };
  // Back to the list: the way it came if it came from the list; a page opened straight from a link
  // (or from "Bring your data") has nothing behind it here, so the list takes its place.
  const back = () => {
    if ((history.state as { meList?: boolean } | null)?.meList) return history.back();
    history.replaceState(null, "", "/profile");
    setPage(null);
  };
  const flashSaved = () => {
    setSaved(true);
    if (savedTimer.current) clearTimeout(savedTimer.current);
    savedTimer.current = setTimeout(() => setSaved(false), 1500);
  };
  const update = (next: Profile) => {
    setP(next);
    saveProfile(next);
    flashSaved();
  };
  /** Notifications on and allowed: calls can ring this phone (they ring through them). */
  const notifyOk = notify && perm === "granted";
  const turnOnNotify = () => void setNotifyPush(true, t("waitingPush", { name: "{name}" })).then(() => setPerm(pushPermission()));

  // Blocked in the phone's (or browser's) settings: the app opens its own page in Settings; a
  // browser can't, so "How to allow" shows the steps. (An app from before it could open Settings
  // shows the steps too.)
  const allowSteps = t(where === "android" ? "notifyAllowAndroid" : where === "desktop" ? "notifyAllowDesktop" : "notifyAllowIos");
  const openSettings = () =>
    void openAppSettings().then((opened) => {
      if (!opened) setHowTo(true);
    });

  // What stands in the way of notifications, if anything, in a few words under the switch.
  const notifyIssue: { text: string; action?: { label: string; onClick: () => void } } | null =
    perm === "unsupported"
      ? { text: iosBrowser ? t("notifyShortHome") : t("notifyUnsupported") }
      : perm === "denied"
        ? where === "app"
          ? { text: t("notifyBlockedSettings"), action: { label: t("openSettings"), onClick: openSettings } }
          : { text: t(where === "ios" ? "notifyBlockedSettings" : "notifyBlockedBrowser"), action: howTo ? undefined : { label: t("howToAllow"), onClick: () => setHowTo(true) } }
        : !notify
          ? null
          : perm === "default"
            ? { text: t("notifyNotYet"), action: { label: t("notifyTurnOn"), onClick: turnOnNotify } }
            : null;
  // Blocked: the switch shows off and can't be moved here (only Settings can change it).
  const notifyBlocked = perm === "denied";

  const pageTitle: Record<Page, string> = {
    about: t("openProfile"),
    speak: t("iSpeak"),
    captions: t("captionsTitle"),
    words: t("meGroupWords"),
    calls: t("callsTitle"),
    saved: t("savedTalks"),
    blocked: t("blockedTitle"),
    data: t("meGroupData"),
    plans: t("plansTitle"),
  };
  const face = initials(p.name) || <PersonGlyph />;

  const body = (pg: Page) => {
    switch (pg) {
      case "about":
        return (
          <AboutPage
            p={p}
            update={update}
            photo={photo}
            onPhoto={(url) => {
              setPhoto(url);
              flashSaved();
            }}
            countryList={countryList}
            fallback={face}
          />
        );
      case "speak":
        return (
          <SpeakPage
            speaks={baseLang(lang.speaks) ?? "en"}
            ui={ui}
            auto={auto}
            onSpeaks={(code) => {
              setLang(langFromChoice(code));
              flashSaved();
            }}
            onAuto={(on) => {
              setAutoDetect(on);
              setAuto(on);
              setLang(withDetect(lang));
              flashSaved();
            }}
          />
        );
      case "captions":
        return (
          <CaptionsPage
            prefs={prefs}
            onPrefs={(n) => {
              setPrefs(n);
              saveCaptionPrefs(n);
              flashSaved();
            }}
          />
        );
      case "words":
        return <WordsPage p={p} update={update} learned={learned} onLearned={setLearned} />;
      case "calls":
        // Known in a moment (the phone is asked); nothing until then.
        return calls ? (
          <CallsPage
            on={calls.on}
            notifyOk={notifyOk}
            onChange={(on) => {
              setCalls({ on });
              flashSaved();
            }}
          />
        ) : null;
      case "saved":
        return <SavedTalks />;
      case "blocked":
        return <BlockedPage list={blocked} onChange={() => setBlocked(loadBlocked())} />;
      case "plans":
        return <PlansPage />;
      case "data":
        return (
          <DataPage
            arriving={arriving}
            onClear={(newLink) => {
              clearProfile(newLink);
              forgetKeepChoice();
              void clearTalks().then(recount);
              void forgetPush();
              setP(loadProfile());
              setPrefs(loadCaptionPrefs());
              setAuto(autoDetect());
              setLang(withDetect(lang));
              setPhoto(null);
              setBlocked(loadBlocked());
            }}
          />
        );
    }
  };

  return (
    <main className="screen profile me-tab with-tabs">
      {page ? (
        <SubPage key={page} name={page} title={pageTitle[page]} saved={saved} onBack={back}>
          {body(page)}
        </SubPage>
      ) : (
        <div className={`me-top ${returned ? "back" : ""}`}>
          {/* The title in the very middle of the screen; the free-minutes chip at the end of the bar. */}
          <header className="profile-head me-head">
            <span aria-hidden="true" />
            <h1>{t("profileTitle")}</h1>
            <FreeMinutesChip onPlans={() => open("plans")} />
          </header>

          {/* Opened from a "copy my profile" link of another phone: asked first, above everything. */}
          {incoming && (
            <section className="pcard import" role="dialog" aria-label={t("importTitle")}>
              <h2>{t("importTitle")}</h2>
              <p className="small">{t("importBody", { name: incoming.profile.name || "?" })}</p>
              <div className="add-row">
                <button
                  className="btn primary small"
                  onClick={() => {
                    const next = { ...loadProfile(), ...incoming.profile };
                    saveProfile(next);
                    setP(next);
                    if (incoming.captions) {
                      saveCaptionPrefs({ ...loadCaptionPrefs(), ...(incoming.captions as Partial<CaptionPrefs>) });
                      setPrefs(loadCaptionPrefs());
                    }
                    if (incoming.speaks) setLang(langFromChoice(incoming.speaks));
                    history.replaceState(null, "", "/profile");
                    setIncoming(null);
                  }}
                >
                  {t("importYes")}
                </button>
                <button
                  className="btn small"
                  onClick={() => {
                    history.replaceState(null, "", "/profile");
                    setIncoming(null);
                  }}
                >
                  {t("notNow")}
                </button>
              </div>
            </section>
          )}

          <div className="me-group">
            <button type="button" className="me-row me-idrow" data-open="about" onClick={() => open("about")}>
              <Avatar className="avatar me-idav" photo={photo} fallback={face} />
              <span className="me-lbl">
                <bdi>{p.name.trim() || t("yourName")}</bdi>
                <small>{t("meAboutSub")}</small>
              </span>
              <Icon name="right" className="me-chev" />
            </button>
          </div>

          <div className="me-group">
            <NavRow icon="globe" label={t("iSpeak")} value={auto ? `${langInfo(lang.speaks).native} / ${t("autoLangShort")}` : langInfo(lang.speaks).native} page="speak" onOpen={() => open("speak")} />
            <NavRow icon="cc" label={t("captionsTitle")} value={t(prefs.style === "steady" ? "styleSteady" : "styleInstant")} page="captions" onOpen={() => open("captions")} />
            <NavRow
              icon="book"
              label={t("meGroupWords")}
              value={p.words.length === 1 ? t("meWordsOne") : p.words.length ? t("meWordsN", { n: String(p.words.length) }) : ""}
              opt
              page="words"
              onOpen={() => open("words")}
            />
          </div>

          <div className="me-group">
            <div className={`me-row me-switchrow ${notifyIssue ? "has-sub" : ""}`}>
              <label className="me-switchlbl" htmlFor="me-notify">
                <Tile name="bell" tint="mint" />
                <span className="me-lbl">{t("notifyTitle")}</span>
              </label>
              {notifyIssue && (
                <p className="me-sub" id="me-notify-issue">
                  <span>{notifyIssue.text}</span>
                  {notifyIssue.action && (
                    <button type="button" className="me-link" onClick={notifyIssue.action.onClick}>
                      {notifyIssue.action.label}
                    </button>
                  )}
                  {notifyBlocked && howTo && <span className="me-steps">{allowSteps}</span>}
                </p>
              )}
              <span className="visually-hidden" id="me-notify-hint">
                {t("notifyLabel")}. {t("notifyHint")}
              </span>
              <input
                id="me-notify"
                type="checkbox"
                role="switch"
                className="switch"
                checked={notify && !notifyBlocked}
                disabled={notifyBlocked}
                aria-describedby={notifyIssue ? "me-notify-issue me-notify-hint" : "me-notify-hint"}
                onChange={(e) => {
                  const on = e.target.checked;
                  setNotify(on);
                  void setNotifyPush(on, t("waitingPush", { name: "{name}" })).then(() => setPerm(pushPermission()));
                }}
              />
            </div>
            {/* The iPhone app only: how a call to this phone rings, and "Test my ringing". */}
            {calls && (
              <NavRow icon="call" tint="mint" label={t("callsTitle")} value={notifyOk ? t(calls.on ? "callsFullScreen" : "callsBanner") : ""} opt page="calls" onOpen={() => open("calls")} />
            )}
            <label className="me-row" htmlFor="me-active">
              <Tile name="person" tint="mint" />
              <span className="me-lbl">
                {t("showActive")}
                <small id="me-active-hint">{t("showActiveHint")}</small>
              </span>
              <input
                id="me-active"
                type="checkbox"
                role="switch"
                className="switch"
                checked={showingActive}
                aria-describedby="me-active-hint"
                onChange={(e) => {
                  setShowActive(e.target.checked);
                  setShowingActive(e.target.checked);
                }}
              />
            </label>
            <NavRow icon="talks" tint="mint" label={t("savedTalks")} value={talks ? String(talks) : ""} page="saved" onOpen={() => open("saved")} />
            {/* Only while somebody is blocked. */}
            {blocked.length > 0 && <NavRow icon="block" tint="mint" label={t("blockedTitle")} value={String(blocked.length)} page="blocked" onOpen={() => open("blocked")} />}
          </div>

          <div className="me-group">
            <PlanRow onPlans={() => open("plans")} />
            <NavRow icon="phone" tint="grey" label={t("meGroupData")} value={t("meDataValue")} opt page="data" onOpen={() => open("data")} />
          </div>

          {/* The legal pages have their own Close, which comes back here. */}
          <nav className="me-legal">
            <Link href="/privacy">{t("privacy")}</Link>
            <span aria-hidden="true">·</span>
            <Link href="/terms">{t("terms")}</Link>
            <span aria-hidden="true">·</span>
            <Link href="/support">{t("support")}</Link>
          </nav>
        </div>
      )}
      <TabBar active="me" />
    </main>
  );
}

function PersonGlyph() {
  return (
    <svg viewBox="0 0 24 24" width="44" height="44" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
      <circle cx="12" cy="8.5" r="4" />
      <path d="M4 20.5c0-4.2 3.6-7 8-7s8 2.8 8 7" />
    </svg>
  );
}
