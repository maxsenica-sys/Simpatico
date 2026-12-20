# Simpatico for iPhone and Android

The apps are thin native shells (Capacitor 8) around the same Simpatico web app that runs on
Fly. Calls, captions, translations and every screen come from the server, so improvements
reach the website and both apps at once, with no store update. A store update is only needed
when this native part changes (permissions, icon, the plugins below).

What the shells add over the website:

| | iPhone | Android |
|---|---|---|
| Store listing, home-screen icon, opens full screen | ✓ | ✓ |
| Voice Isolation picker ("Caption settings › iPhone voice isolation") | ✓ | – |
| Loudspeaker / headset audio routing for calls | ✓ | ✓ |
| Native share sheet for call links | ✓ | ✓ |
| Call links open straight in the app (after the domain steps below) | ✓ | ✓ |
| Notifications: a call rings, with answers on the notification | ✓ | – |
| Friendly offline screen | ✓ | ✓ |

The web app recognises the shells by the `SimpaticoApp/1` user-agent suffix, so it never
mistakes them for an in-app browser (Instagram/WhatsApp) and never shows "install the app".

## One-time accounts

- **Apple Developer Program**: US$99 / year. Needed for TestFlight and the App Store.
- **Google Play Console**: US$25 once.
- Optional, if you have no Mac: a cloud build service with macOS machines (for example
  Codemagic or Ionic Appflow) builds and uploads the iPhone app from this folder.

## Build

```bash
cd mobile
npm install
npx cap sync
```

iPhone (on a Mac with Xcode 16 or newer):

```bash
npx cap open ios
```

In Xcode: select the **App** target › Signing & Capabilities › choose your team. Then
Product › Archive › Distribute App › TestFlight. Test on a real iPhone (the simulator has no
camera).

Android (Android Studio, or `./gradlew bundleRelease` in `android/` with the Android SDK):

```bash
npx cap open android
```

Build › Generate Signed App Bundle › upload the `.aab` to Play Console (internal testing first).

## The app's address

`capacitor.config.ts` loads `https://simpaticocalls.com`. Builds before 2026-12-16 loaded
`https://talk-calls.fly.dev`; the first start of a newer build fetches the data stored under the
old address once (components/MoveIn.tsx), so `talk-calls.fly.dev` stays in `allowNavigation`.

### Links that open in the app (universal links / app links)

1. iPhone: Xcode › Signing & Capabilities › **+ Associated Domains** › add
   `applinks:simpatico.app`. The website must then serve
   `/.well-known/apple-app-site-association` naming your Team ID and `app.simpatico`.
2. Android: the intent filter is already in `AndroidManifest.xml`. The website must serve
   `/.well-known/assetlinks.json` with the SHA-256 fingerprint of the Play app-signing key
   (Play Console › Setup › App signing).

Send me the Team ID and the fingerprint and the server will serve both files.

## Notifications (iPhone)

A web view can't receive Web Push, so the iPhone app registers with Apple's push service and
the server sends to it directly (`server/apns.ts`). A call arrives as a notification with three
answers: Accept opens the app on that call; "Call you back soon" and "Can't talk" tell the
caller so without opening it. The code is in `ios/App/App/AppDelegate.swift`; the ring is
`ios/App/App/ring.wav` (made by `scripts/make-ring-sound.ts`).

Two things are needed once:

1. The build must carry the push entitlement (`ios/App/App/App.entitlements`) and the app's
   identifier must have Push Notifications turned on. The TestFlight workflow does both.
2. A push key, so the server may send: Apple Developer account › Certificates, Identifiers &
   Profiles › Keys › **+**, tick *Apple Push Notifications service (APNs)*, download the `.p8`
   file (once only) and note its Key ID. Then, on a phone unlocked with the owner's code:
   Me page › **iPhone notifications key** › enter the Key ID, choose the file, save.

## Phone app calls (iPhone, an experiment, off by default)

**What it does.** With it on, Simpatico calls are told to iOS's own call system (CallKit):

- they are listed in the Phone app's **Recents** (incoming, outgoing, missed), with the
  person's name and "Simpatico" beneath; tapping one opens the app on the room that calls that
  person back (your private room with them, or their call card), as "Call again" does;
- a call to this phone **rings full screen**, also when the app is closed or the phone is locked:
  the server sends a VoIP push instead of the ringing notification. Accept opens the app and
  joins the call; Decline tells the caller "can't talk"; it stops ringing when the caller hangs
  up or the call is answered elsewhere, and after a minute it is listed as missed;
- End and Mute on the phone's call screen end and mute the call in the app.

Code: `ios/App/App/PhoneCalls.swift` (CallKit, PushKit, the `SimpaticoCalls` plugin),
`lib/phoneCalls.ts` (the web side; one hook each in `CallScreen`, `IncomingCall`, `JoinScreen`),
`components/PhoneCallsSwitch.tsx` (the switch), `server/push.ts` (`/api/push/voip`, the VoIP
ring and "stop ringing" pushes), `server/apns.ts` (push type `voip`, topic `app.simpatico.voip`).

**Who gets it.** Only the owner's phone (unlocked with the owner's code): the switch is shown
only there, and the server accepts a VoIP token only from the owner's phone. Nothing changes for
anyone else, and nothing changes on the owner's phone until the switch is turned on. It is not
offered in mainland China (Apple does not allow CallKit there). It needs the push key above, and
notifications allowed in the app.

**The risk.** The call's sound runs in the web view; CallKit also takes over the app's audio
session when a call is answered or started. Apple's engineers say the two weren't designed to
work together, and the typical symptom is a call that connects with no sound, or a microphone
that stops. The native code keeps the audio settings the app always uses, never activates or
deactivates the session itself, switches the web view's microphone back on when CallKit takes the
session over, and, if it stays off, lets go of CallKit for that call (the Recents entry stays and
the call carries on in the app as it does with the switch off). Whether that is enough can only be
found out on a real phone.

**Turn it on.** The switch sits with the owner's tools (*Phone app calls (experiment)*). Turning
it on registers for VoIP pushes and gives the server the VoIP token.

**What to test** (a second phone or a browser as the other person):

1. Turn it on. Close the app (swipe it away). Call this phone: it rings full screen with the
   caller's name.
2. Lock the phone and call again: the lock screen rings. Accept: unlock if asked; the app opens
   and joins the call. Check you hear them and they hear you, for a few minutes, also after
   locking the phone and switching apps.
3. Call from this phone to someone in Recent: the call shows the phone's green call indicator.
   Again check sound both ways, mute from the lock screen, and End from the phone's call screen.
4. Phone app › Recents: the calls are there, named, with "Simpatico" beneath; a missed one (call
   this phone and don't answer for a minute) is red. Tap one: the app opens on that person's room.
5. Decline a call: the caller sees "can't talk". Let the caller hang up while it rings: it stops.

**Turn it off** with the same switch (or if a call has no sound). The app stops registering for
VoIP pushes and the server forgets the token, so calls ring as notifications again, exactly as
before. Entries already in Recents stay until deleted there.

**Roll back completely:** turn the switch off on the phone first (so the server forgets the VoIP
token), then revert the commit, deploy the site and ship a new build. A reverted server sends no
VoIP pushes at all (it ignores the stored token), so deploying the reverted site first is always
safe; a reverted app on a phone whose token the new server still has would be sent pushes it
can't show, which is why the switch goes off first (or turn notifications off and on again on the
Me page, which also makes the server forget the VoIP token).

## Crash reports (iPhone)

No outside crash service. iOS tells the app about its own crashes, hangs and heavy CPU or disk
use (MetricKit), usually at the next start; `ios/App/App/CrashReports.swift` sends a short
summary (version and build, iOS version, phone model, exception and signal, the stack as code
addresses) to `POST /api/diag/crash`, which writes it to the server's log as one line and keeps it. Reports
that can't be sent wait on the phone and go at a later start. When iOS stops the web view's page
(usually for memory), Capacitor loads it again and the app sends a `webview` report. Errors in the
web app itself go the same way (`lib/errors.ts`, `kind: "web"`).

- Read them: the dashboard (`/admin?token=...`, "iPhone app crash reports") groups the last 30
  days (the newest 500 are kept on the data volume, `crashes.jsonl`) by kind, build and top frame,
  with a count and each group's latest report; live, `flyctl logs -a talk-calls | grep client_crash`
  (the host keeps its log for minutes only). Web errors stay on the dashboard's "Client errors".
- Function names: the TestFlight workflow keeps each build's dSYMs as an artifact for 90 days
  (Actions > the run > Artifacts > `dSYMs-<version>-build-<build>`). On a Mac:
  `node scripts/symbolicate-crash.mjs <unzipped dSYMs folder> <file with the client_crash line>`

## Retiring an old build ("Please update")

`MIN_APP_BUILD`: app builds below it show a full screen "Update Simpatico" that can't be closed.
`SOFT_APP_BUILD`: builds below it show a small banner, at most once a day. Both are build numbers
(the "(42)" TestFlight shows), set as Fly secrets; unset means nothing is shown. The button opens
the App Store page once `APP_STORE_ID` is set, otherwise the TestFlight app. Shown only in the app,
on the home screen and before joining a call, never during one (`components/AppUpdate.tsx`).

## Store review notes

- Apple rejects apps that are only a website in a frame (guideline 4.2). This one adds the
  iPhone microphone-mode picker, loudspeaker routing, the native share sheet and app links,
  and is built for calls rather than browsing. Mention these in the review notes.
- Camera and microphone prompts use the texts in `ios/App/App/Info.plist`.
- Privacy: the App Store privacy labels should match `/privacy` (audio is processed for
  captions, nothing recorded, no tracking). Give reviewers a call link so they can test,
  and say that a second device or browser is needed to see the other side.
- Subscriptions sold inside the iPhone app must use Apple's in-app purchase (15% fee for the
  small-business programme); Android uses Google Play Billing (15%).
- Not verified here: this project was set up on Linux, where neither app can be built. The
  first build on a Mac / Android Studio may need small fixes.
