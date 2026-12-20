# App Store listing: Simpatico 1.0

Everything needed to fill in App Store Connect for the first public version, plus how updates work.
Written 20 December 2026 against the code at this commit. Text in code blocks is ready to paste.

Contents: 1 Listing text · 2 Categories · 3 Age rating · 4 URLs and copyright · 5 App Privacy · 6 App Review notes ·
7 Export compliance · 8 Availability · 9 Screenshots · 10 Click by click: version 1.0 · 11 Updates ·
12 Before you submit · 13 When paid plans arrive · 14 Localise later

Facts used: app name Simpatico, bundle ID `app.simpatico`, version 1.0, individual Apple developer account
(the seller shows as the owner's personal name, as agreed). The owner's name appears only in the Copyright and
seller fields below, never in the app or on the website. Providers are named by role only and no server
locations are given, as on the privacy page.

---

## 1. Listing text

### Name (9 of 30)
```
Simpatico
```
The owner's choice: the plain name. Search words go in the subtitle and keywords instead.

### Subtitle (29 of 30)
```
Live captions in 60 languages
```
60 is the number of spoken languages in `shared/languages.ts` (speech recognition and translation). The app's
own buttons and menus are in 12 languages; that is a different number, used in the description.

### Promotional text (162 of 170)
Can be changed at any time without a new version or review.
```
Talk with anyone in your own language. Live translated captions on video calls, plus In person mode: one phone between you, each of you reading your own language.
```

### Keywords (89 of 100)
Comma separated, no spaces. None of these words is already in the name or subtitle (Apple indexes those anyway,
so repeating them wastes room).
```
translator,interpreter,video,subtitle,speech,voice,call,translate,travel,family,talk,chat
```

### Description (about 2,850 of 4,000)
No prices or minute amounts are promised, so it stays true through the free launch and when plans arrive.
```
Simpatico lets two people who speak different languages talk naturally. Each of you speaks your own language and reads the other person in yours, as live captions under the video.

VIDEO CALLS WITH LIVE CAPTIONS
• Tap Call and send the link. The other person taps it and joins from their browser. They need no app and no account.
• Each person chooses the language they speak, and reads everyone else in it.
• Group calls for up to 12 people, each reading in their own language.
• Type a message when talking is hard. It arrives translated.
• Send photos and videos during a call.

IN PERSON
• Put one phone flat between you. You read the bottom half; the top half faces the other person, in their language.
• Nobody needs to tap to take turns. Simpatico hears who is talking.
• Let them talk first and Simpatico works out their language, or choose it yourself.

YOUR CALL CARD
• Share your call card once, as a link or a QR code. Whenever you both open it, you are in a call together.
• Scan someone's Simpatico code with the camera to call them.
• Calls ring on your iPhone like a phone call, even when it is locked. Answer, say you can't talk, or say you'll call back soon.
• "Are you free?" asks someone without ringing. They answer with one tap.
• Recent shows the people you talk to and who is active now. Tap to call again.

CAPTIONS THAT FIT YOU
• 60 languages for speech and captions.
• Switch between languages while you talk? Turn on Detect my language automatically.
• Add names and words you use often, so captions spell them right. Your phone also learns names that come up in your conversations, and keeps them on the phone.
• Live or Steady captions, four text sizes and an optional dark band behind the words.
• iPhone Voice Isolation cuts out the noise around you.
• Same room mode stops echo when two phones are close together.
• The app itself is in 12 languages: English, Arabic, Bangla, Chinese, French, Hindi, Indonesian, Portuguese, Russian, Spanish, Turkish and Urdu.

PRIVATE BY DESIGN
• No account and no sign-up. Your profile, Recent list and conversations stay on your phone.
• Calls are never recorded. Video and voice travel encrypted between your devices.
• Your speech is used only to make captions, and is not kept. The one exception is a sentence you choose to report with "Not right?", so translations can improve.
• Keep conversations on your phone to read again or save as a file, or let them delete themselves.
• Report or block anyone from a call.

FREE TO START
Simpatico is free to download and includes free caption time every month. The people you call never need minutes or an account.

Captions are machine translations and can be wrong. Please don't rely on them for medical, legal or emergency matters.

Terms of use: https://simpaticocalls.com/terms
Privacy policy: https://simpaticocalls.com/privacy
```
Checked against the code: group size (`tileGroupSub`), typed messages translated (test/e2e.mjs), photos and
videos in calls (`components/Transcript.tsx`, `server/media.ts`), In person halves and language detection
(`components/InPerson.tsx`), call card, QR and scanning (`LinkSheet.tsx`, `QrScanner.tsx`), CallKit ringing with
"Can't talk" and "Call you back soon" (`IncomingCall.tsx`, `PhoneCalls.swift`), "Are you free?" (`lib/ask.ts`),
Active now (`lib/waiting.ts`), auto-detect (`autoLang`), learned words (`lib/learned.ts`), caption styles and
sizes (`lib/captionPrefs.ts`), Voice Isolation (`micModesHint`), same room (`inRoomLabel`), keeping conversations
(`lib/saved.ts`), report and block (`ReportSheet.tsx`, `lib/blocks.ts`), guests use no minutes (`server/usage.ts`).

### What's New
App Store Connect does not ask for "What's New" on the very first version. For later versions, keep it short and
concrete, for example:
```
Calls connect faster on weak mobile networks, and captions keep up better in long conversations. Thanks for the reports: keep them coming from Me, Support.
```

---

## 2. Categories

- **Primary: Social Networking.** The main use is calling family and friends, which is where people look for
  calling apps (the big messaging and calling apps sit here). It matches the review rules for live user
  communication (report and block are already built in).
- **Secondary: Travel.** In person mode is what a traveller uses at a shop, a hotel desk or a taxi, and Travel
  is where translator apps are browsed.

Alternatives if you want less competition: Primary Utilities, Secondary Travel. Category can be changed with any
later version.

---

## 3. Age rating questionnaire

App Information › Age Rating › Edit. Answers:

| Question | Answer | Why |
|---|---|---|
| Parental controls | No | None in the app |
| Age assurance | No | No age check |
| Unrestricted web access | No | The app shows only its own pages; links to other sites open outside it |
| User-generated content | Yes | People share their own words, photos and videos in calls |
| Messaging and chat | Yes | Live calls and typed messages between people |
| Advertising | No | No ads |
| Cartoon or fantasy violence, realistic violence, prolonged graphic violence | None | |
| Profanity or crude humour | None | The app adds none (people may of course say anything in a call) |
| Mature or suggestive themes, sexual content or nudity, graphic sexual content | None | |
| Horror or fear themes | None | |
| Alcohol, tobacco or drug use or references | None | |
| Medical or treatment information | None | Captions carry a "don't rely on them for medical matters" warning; the app gives no medical information |
| Health or wellness topics | No | |
| Simulated gambling, gambling, contests | None / No | |
| Guns or other weapons | None | |

App Store Connect works out the rating from these answers. The terms of use say 16 or older (or with a parent
or guardian), so if the calculated rating is lower than 16+, use the option on the same page to choose a higher
rating and pick **16+**. Made for Kids: **No**.

---

## 4. URLs, copyright, seller

| Field | Value |
|---|---|
| Support URL | `https://simpaticocalls.com/support` |
| Marketing URL | `https://simpaticocalls.com` |
| Privacy Policy URL | `https://simpaticocalls.com/privacy` |
| Terms (in the description; App Store Connect has no separate field) | `https://simpaticocalls.com/terms` |
| License agreement | Apple's standard EULA (leave as is) |
| Copyright | `2026 Max Senica` (Apple asks for the year and the owner, with no © and no URL) |
| Seller and Developer shown on the page | Max Senica (comes from the individual developer account; cannot be edited) |
| Support email (not a listing field, but on the support page) | simpaticosupport@gmail.com |

---

## 5. App Privacy ("nutrition label")

App Store Connect › Apps › Simpatico › App Privacy (sidebar) › Get Started (or Edit).
Privacy Policy URL: `https://simpaticocalls.com/privacy`.

Apple's test for "collected": the data leaves the phone **and** is kept (by us or a provider) for longer than it
takes to answer that request in real time. Data handled only on the phone, or only in real time, is not
collected. Every answer below was checked against the code, not only the privacy page.

**Do you or your third-party partners collect data from this app? Yes.**

### Collected (all "Not linked to you", none used for tracking)

| Data type | Purposes to tick | What it is in the code |
|---|---|---|
| **User Content › Photos or Videos** | App Functionality | A photo or video sent in a call's messages is uploaded to our server and kept on its temporary disk until everyone has left the call, then deleted (`server/media.ts`). Longer than one request, so it counts. |
| **User Content › Other User Content** | App Functionality | (1) "Not right?" saves that one sentence, its translation and the two languages (`server/rooms.ts` and `server/inperson.ts`, `append("reports")`). (2) Reporting a person saves the reason, the optional note and the reported person's name (`server/blocks.ts`, `append("abuse")`). (3) Each finished sentence is sent as text to the AI translation provider, which may keep it under its own terms for a limited time. |
| **Identifiers › Device ID** | App Functionality | The random ID the phone makes up for free minutes (`lib/usage.ts`, `talk.device`), stored with first use, minutes used and unlimited flag (`server/usage.ts`). Push and VoIP tokens from Apple, stored with the call card codes and random seat IDs so calls can ring the phone (`server/push.ts`). No name or account is stored with any of them. |
| **Usage Data › Product Interaction** | Analytics, App Functionality | One record per finished call or In person conversation: length, number of people, languages, device type, caption minutes (`append("calls")`). Connection health events (`append("conn")`). The optional "Where did you find Simpatico?" answer and the tagged link someone first opened (`lib/source.ts`, `append("sources")`). |
| **Diagnostics › Crash Data** | App Functionality | Uncaught errors: message, stack, page, the label of the last button tapped (never anything said or typed), device type (`lib/errors.ts` to `/api/client-error`, `append("errors")`). Sent to our own server only. |
| **Diagnostics › Performance Data** | App Functionality | Freeze reports ("page stopped responding for N s") and connection timings (`lib/errors.ts`, `conn` events). |
| **Diagnostics › Other Diagnostic Data** | App Functionality | Server event logs: room code, languages, direct or relayed connection, timings and errors, never words (`server/log.ts`, kept a few weeks). |

For each one App Store Connect asks: linked to the user's identity? **No** (no accounts, and nothing
identifying is stored with these records; the device ID is a random number the app made up). Used for tracking?
**No.**

### Not collected (and why)

| Data type | Why not |
|---|---|
| Audio Data | Speech is streamed to our server and on to the speech recognition provider only while it is being captioned. Neither we nor that provider keeps it (privacy page; the server code that streams it writes nothing to disk). The text that comes out of it is covered by Other User Content above. If you would rather be as cautious as possible, also tick Audio Data, App Functionality, not linked, no tracking: it costs nothing but a line on the label. |
| Name | Your first name goes to the server when you join a call, when the home screen tells your contacts you are active, and with an "Are you free?" question. It is held in memory only while that is happening (Ask: 30 minutes at most) and never written to disk. A name in a report about someone else is covered by Other User Content. |
| Email address, phone number, physical address, other contact info | Never asked for. Support emails happen outside the app. |
| Contacts | No access to the address book. "Contacts" in the app is the Recent list, kept on the phone. |
| Precise or coarse location | Not used. IP addresses are used in memory only, for rate limits. |
| Health, fitness, financial info, sensitive info | None. Gender (optional) is used in memory during a call for grammar only and not kept. |
| Photos or videos (other than the call messages above), gameplay content, customer support, emails or text messages | Typed call messages are translated in real time like speech and not kept (their text sent for translation is covered by Other User Content). |
| Browsing history, search history | None. |
| User ID | No accounts. |
| Purchases | None in version 1.0 (see section 13). |
| Advertising data, other data | None. No ads, no third-party analytics or advertising SDKs, no tracking. |

### Resulting label
- Data Used to Track You: **none**
- Data Linked to You: **none**
- Data Not Linked to You: **User Content, Identifiers, Usage Data, Diagnostics**

Keep the label and the privacy page in step: if you add a crash reporting service, store purchases on the server,
or keep anything new, update both.

---

## 6. App Review notes

App Store Connect › version 1.0 page › App Review Information.

- Sign-in required: **No** (untick). No demo account is needed: the app has no accounts.
- Contact: your own first name, last name, phone and email. These are shown only to Apple's reviewers.
- Attachment (recommended): a 20 to 30 second screen recording of an incoming call ringing on the lock screen
  and being answered. Reviewers often cannot get CallKit to ring on their own, and a video avoids a rejection
  under 2.5 ("feature not working").

Notes (paste, then put the real code in place of REVIEWER_CODE):
```
Simpatico makes video calls and face-to-face conversations between people who speak different languages, with live translated captions. No account or sign-in is needed.

UNLIMITED TEST TIME
Captions are free for a number of minutes each month per phone. To remove the limit for review: Me (bottom right) > Plan and codes > enter REVIEWER_CODE > Use. The sheet then shows "Unlimited".

TESTING ALONE WITH ONE DEVICE: IN PERSON MODE
1. Home > In person > Start (leave "Let them talk first" selected). Allow the microphone.
2. Speak English. Your words show at the bottom under "You said".
3. Speak another language, or play a video in another language near the phone (for example a Spanish or Turkish news clip). Simpatico works out the language, shows it translated into English on the bottom half, and shows your English translated on the top half, which is turned to face the other person.

TESTING A VIDEO CALL
1. Tap the round Call button. Enter a name and tap Join with video. Allow the camera and microphone.
2. Tap Copy link and open the link on a second device or in a desktop browser (Safari or Chrome). The other side needs no app or account.
3. Choose a different language on the second device and speak. Each side reads the other in its own language. If the two devices are in the same room, tap More > "I'm in the same room" so they don't echo each other.

TESTING RINGING (CALLKIT)
1. On the iPhone, allow notifications when Simpatico asks (or Me > Notifications).
2. Home > Your call card > Copy link. Send the link to a second device or computer.
3. Lock the iPhone and open the call card link on the other device. The iPhone rings on the lock screen like a phone call. Accept opens the call in Simpatico.

PERMISSIONS
- Microphone: so the other person hears you, and to make the captions they read (calls and In person).
- Camera: video in calls, and scanning someone's Simpatico QR code (Your call card > Scan a code).
- Notifications: to tell you when someone is waiting for you or calling, and to show answers to "Are you free?".
- Local network: lets a call connect directly between two devices on the same Wi-Fi.

WHY CALLKIT AND VOIP PUSH
Simpatico is a calling app. When someone calls you (opens your call card or your shared private room), our server sends a VoIP push and the app reports it to CallKit at once, so the call rings full screen even when the phone is locked or the app is closed, and appears in the Phone app's Recents. Every VoIP push is a real incoming call and is always reported to CallKit. Background modes: "voip" for incoming calls, "audio" so a call keeps its sound when the screen locks. CallKit is not used in mainland China, and the app is not offered in the China mainland storefront.

NATIVE FEATURES
Besides the call screens, the app uses CallKit, PushKit, the iPhone microphone mode picker (Voice Isolation), the share sheet, Universal Links for call links, and the Files app (kept conversations are saved as text files in On My iPhone > Simpatico).

SAFETY (USER-GENERATED CONTENT)
Anyone can be reported or blocked from a call (More > Report or block, or tap the person's name on the video). Reports reach us with the reason and an optional note; blocked people can no longer reach you. Support: simpaticosupport@gmail.com. Terms: https://simpaticocalls.com/terms
```

Before pasting, make the code: on the owner's phone, Me › Plan and codes › Give someone free minutes ›
Unlimited, "How many people can use it": 3 (a reviewer may use more than one device) › Make a code. Put the code
where REVIEWER_CODE is, and nowhere public. The code can also be opened as `https://simpaticocalls.com/?code=CODE`.

---

## 7. Export compliance

`mobile/ios/App/App/Info.plist` already sets `ITSAppUsesNonExemptEncryption` to `false`, so App Store Connect
does not ask the encryption questions for each build, and no documents are needed.

Why that is right: the app only uses encryption built into iOS (HTTPS through the system web view, and WebRTC's
standard encryption for calls inside WebKit). It has no encryption of its own. If App Store Connect ever asks
(for a build without the key): "Does your app use encryption?" **Yes**, then "What type of encryption algorithms
does your app implement?" **None of the algorithms mentioned above** (it only uses or accesses the encryption
within Apple's operating system). The app is exempt, with no annual self-classification report and no French
declaration.

---

## 8. Availability and price

**All countries and regions except China mainland.** CallKit apps may not be offered in China mainland (the app
also turns CallKit off by itself on phones set to that region, `PhoneCalls.swift`).

Click path:
1. App Store Connect › Apps › Simpatico › **Pricing and Availability** (left sidebar, under General).
2. Price Schedule › **Add Pricing** (or Edit) › Base country: Australia › Price: **Free (A$0.00)** › Next › Confirm.
3. App Availability › **Set Up Availability** (or Edit) › select **all countries or regions** › untick **China mainland** › Next/Done › Confirm.
4. Tick "Make this app available in new countries or regions automatically" if offered (new storefronts then
   open by themselves, still never China mainland since it is already set).
5. iPad: under Pricing and Availability, leave "iPhone and iPad Apps on Apple Silicon Mac" **off** for now
   (the call screens were not tested on a Mac).

EU (Digital Services Act): App Store Connect › Business (or the app's App Information) asks for **trader status**
before the app can be on sale in the 27 EU countries. Paid plans are planned, so the honest answer is "trader".
**Apple then shows the trader's address, phone number and email on the EU product pages.** For an individual
account that is your personal details. Decide this before submitting: the cleanest fix is the company and
organisation account already on the privacy to-do list (docs/launch-steps.md), or a business address and phone
number you are happy to publish. Do not declare "not a trader" while planning to sell subscriptions.

---

## 9. Screenshots

Made from the running app with made-up demo content (drawn characters, invented conversation), never real
conversations. Exact sizes, no transparency, checked with `identify`:

| File | Size (px) | Shows |
|---|---|---|
| `docs/app-store/screenshots/iphone-6.9/01-call-captions.png` | 1320 x 2868 | Video call, Ayşe speaks Turkish, captions in English |
| `.../iphone-6.9/02-in-person.png` | 1320 x 2868 | In person, English and Spanish halves |
| `.../iphone-6.9/03-call-card.png` | 1320 x 2868 | Call card with QR code, Copy link, Scan a code |
| `.../iphone-6.9/04-ringing.png` | 1320 x 2868 | Incoming call screen: Can't talk, Accept, Call you back soon |
| `.../iphone-6.9/05-recent.png` | 1320 x 2868 | Home with Recent and Active now |
| `.../iphone-6.9/06-languages.png` | 1320 x 2868 | I speak: Detect my language automatically, language list |
| `docs/app-store/screenshots/ipad-13/01..06` (same six) | 2064 x 2752 | The same screens on iPad |

The ringing screenshot is the app's own incoming-call screen (shown when the app is open). The lock-screen
ring is the system's CallKit screen, which cannot be captured from the app honestly here, so it is not shown.
To use it later, take a real screenshot on a phone and frame it the same way.

Upload: version page › Previews and Screenshots › iPhone tab: drag the six iPhone files in order into
**6.9" Display**; iPad tab: the six iPad files into **13" Display**. Apple scales them down for smaller devices.

How they were made (the scripts live in the ignored `test/out` folder of the worktree they were made in:
`demo-mock.ts`, `cams.mjs`, `capture.mjs`, `slides.mjs`, `compose.mjs`; ask to have them added to the repository
if you want to re-run them for other languages): a demo version of the test
speech and translation backends that "hears" scripted sentences and returns hand-written translations, two
Chromium instances with fake cameras showing drawn characters from `content/studio`, then a headline frame in the
app's blue and mint at the exact pixel size.

---

## 10. Click by click: create version 1.0, attach the build, submit

The app record already exists (created 21 November 2026), so the version "1.0 Prepare for Submission" is
already there. Do these in order; everything saves as you go.

**A. App Information (sidebar › General › App Information)**
1. Localizable information (English (Australia)): Name `Simpatico`, Subtitle `Live captions in 60 languages`.
2. Category: Primary **Social Networking**, Secondary **Travel**.
3. Content Rights › Edit › "Does your app contain, show, or access third-party content?" **No** (people share their own content).
4. Age Rating › Edit › answers from section 3 › choose 16+ if lower › Done.
5. Save (top right).

**B. App Privacy (sidebar › General › App Privacy)**
1. Privacy Policy URL › Edit › `https://simpaticocalls.com/privacy` › Save.
2. Data Collection › Get Started › Yes, we collect data › tick the data types in section 5 › Next.
3. For each data type › Set Up › purposes from section 5 › Linked to identity: No › Tracking: No › Save.
4. **Publish** (top right). The label shows on the page only once published.

**C. Pricing and Availability**: section 8.

**D. The version page (sidebar › iOS App › 1.0 Prepare for Submission)**
1. Previews and Screenshots: iPhone 6.9" and iPad 13" (section 9).
2. Promotional Text, Description, Keywords, Support URL, Marketing URL: section 1 and 4.
3. Version: `1.0`. Copyright: `2026 Max Senica`.
4. Routing App Coverage File: leave empty.
5. **Build** › click **Add Build** (the + next to Build) › pick the latest processed TestFlight build (for example
   1.0 (N)) › Done. If it asks about encryption, see section 7 (it should not, the Info.plist answers it).
   Only builds with the same version number (1.0) are listed; the build must show "Ready to Submit" or "Complete"
   under TestFlight first.
6. Game Center: off. App Clip: none.
7. App Review Information: section 6 (sign-in not required, contact, notes, attachment).
8. Version Release: choose **Manually release this version** for 1.0, so you pick the launch moment after
   approval. (Other options: automatically as soon as approved; or automatically, no earlier than a date.)
9. Save.

**E. Submit**
1. Top right: **Add for Review**. App Store Connect checks every field and lists anything missing; fix and repeat.
2. In the draft submission that opens: **Submit to App Review**.
3. Status goes Waiting for Review › In Review › Pending Developer Release (manual release) or Ready for
   Distribution. Reviews usually take one to two days. A rejection arrives as a message in **App Review**
   (sidebar); reply there or fix and resubmit the same version.
4. With manual release: version page › **Release This Version** when you are ready. The app appears on the
   store within a few hours (search can take a day).

---

## 11. Updates

Most changes need no App Store update at all: the app loads its screens from simpaticocalls.com, so call and
caption improvements reach everyone when the website is deployed. A new App Store version is needed only for
changes to the native part (Swift code, Info.plist, icon, permissions, StoreKit) and for listing changes other
than promotional text.

For a new version:
1. Raise the version in Xcode (`MARKETING_VERSION`, for example 1.0.1 or 1.1) and build. The build number must
   be higher than any earlier one. Upload as for TestFlight.
2. App Store Connect › Apps › Simpatico › sidebar **iOS App** › **+** (or "Add Version or Platform") › iOS ›
   enter the same version number › Create. The new version starts as a copy of the current listing.
3. Fill **What's New in This Version** (required for updates). Change screenshots or text only if needed.
4. Build › Add Build › pick the new build.
5. Version Release: manual, automatic, or automatic after a date.
6. **Phased Release for Automatic Updates** (only for updates, not for 1.0): "Release update over a 7-day period
   using phased release". Recommended for anything touching calls: 1%, 2%, 5%, 10%, 20%, 50%, 100% of people with
   automatic updates over 7 days. You can pause it (up to 30 days) if something breaks, or "Release to All Users"
   early. Anyone can still update by hand from the App Store during a phased release.
7. Add for Review › Submit to App Review.

Promotional text can be edited any time on the current version's page without review. Keywords, description,
subtitle and screenshots change only with a new version (or while a version is still being prepared).

---

## 12. Before you submit (found while checking the code)

- **EU trader status** publishes contact details (section 8). Decide first.
- **Privacy page, phone app calls:** the privacy page still says the phone's own call screen is "an experimental
  setting" on "the app owner's own iPhone only". The code now rings through CallKit for everyone in the iPhone
  app by default (`lib/phoneCalls.ts`). Update that paragraph before review (and say that a VoIP push token is
  stored), because reviewers compare the privacy page with the app.
- **Privacy page, crash reports:** it describes technical logs but not the crash and freeze reports the app sends
  (`lib/errors.ts`). Add one sentence.
- **Language list on the page:** the App Store's "Languages" line comes from the app's own localisations. The
  native shell declares only English (`CFBundleDevelopmentRegion` en, no `CFBundleLocalizations`), so the page
  will show "English" although the app speaks 12 languages. Adding a `CFBundleLocalizations` array (ar, bn, en,
  es, fr, hi, id, pt, ru, tr, ur, zh-Hans) to Info.plist in the next build fixes it.
- **Push entitlement:** `App.entitlements` has `aps-environment` = `development`. App Store builds need production
  push; the signing step must use a distribution profile (which sets it to production). If TestFlight rings work,
  this is already fine.
- **Mac:** leave iPhone/iPad app on Mac off until tested.
- The free allowance is currently 300 minutes a month (`server/usage.ts`), not the planned 20. The listing
  promises no number, so either is fine.

---

## 13. When paid plans arrive

The plans are built and switched off (`PAID_PLANS`, see `docs/launch-steps.md` › Paid plans). Free: the free
minutes each month (`FREE_MINUTES`, 300 now). Plus: A$4.99 / US$2.99 a month for 10 hours, or A$44.99 / US$26.99
a year, with a 7-day free trial. Max: A$12.99 / US$7.99 a month for 30 hours, or A$114.99 / US$69.99 a year.
Top-up: A$2.99 / US$1.99 for 5 extra hours. In the iPhone app only, keeping conversations comes with Plus and Max
(on the web and Android it stays free). Before switching them on:

1. Paid Apps agreement, tax and banking in App Store Connect › Business (needed before any purchase can be sold).
2. Create the subscriptions (one subscription group, "Simpatico", with Plus and Max, monthly and yearly; the free
   trial as an introductory offer on Plus) and the top-up as a consumable in-app purchase: the "App Store
   products" workflow does this (`scripts/appstore-products.mjs`; dry run first). Each needs a review
   screenshot of the plans page. Submit them with the version that adds StoreKit.
3. Description: replace the "FREE TO START" paragraph with:
   ```
   FREE AND PAID PLANS
   Simpatico is free to download, with free caption minutes every month. Plus and Max add more caption time each month, with a 7-day free trial of Plus for new subscribers. You can buy extra hours when you need them. Only the person who starts a call uses minutes: the people you call never pay.

   Plus and Max are auto-renewing subscriptions, monthly or yearly. Payment is charged to your Apple ID when you confirm the purchase. A subscription renews automatically unless it is cancelled at least 24 hours before the end of the current period, and your account is charged for the renewal within 24 hours before that. A free trial becomes the paid plan when it ends unless you cancel at least 24 hours before it ends. Any unused part of a free trial ends when you buy a subscription. Manage or cancel in Settings > your name > Subscriptions.
   Terms of use: https://simpaticocalls.com/terms
   Privacy policy: https://simpaticocalls.com/privacy
   ```
   Apple requires the renewal wording and working links to the terms and privacy policy for subscriptions (3.1.2).
   Do not put prices in the description: the App Store shows them under In-App Purchases, in local currency.
4. Change the bullet "Keep conversations on your phone to read again or save as a file, or let them delete
   themselves." to "With Plus or Max, keep conversations on your phone to read again or save as a file.
   Otherwise they delete themselves after 2 days."
5. App Privacy: add **Purchases › Purchase History** (App Functionality, not linked, no tracking). The server
   stores the plan, its end date and Apple's transaction IDs against the phone's random ID (`server/usage.ts`).
   Update the "Purchases" row in section 5 to match.
6. Promotional text is a good place to announce the trial ("Try Plus free for 7 days.") since it needs no review.
7. Screenshots: add one showing the plans page only if it reads well; Apple rejects screenshots that show
   prices different from the store's.
8. App Review notes: add this section to the notes in section 6 (above "UNLIMITED TEST TIME"). The reviewer's
   "Unlimited" code still suits: with it the plans page still shows every plan and sandbox purchases still work.
   ```
   PURCHASES (IN-APP PURCHASE AND SUBSCRIPTIONS)
   Me (bottom right) > Plan and codes opens the plans page: Free, Plus and Max (auto-renewing, monthly or yearly, in one subscription group; Plus has a 7-day free trial for new subscribers) and 5 extra hours (consumable). Prices come from the App Store. Each plan card shows what happens after the trial and that the plan renews automatically, next to the button. Restore purchases, Manage subscription, the terms of use and the privacy policy are on the same page.
   Plus and Max add caption time each month and, in the iPhone app, keeping conversations on the phone. Without a plan the app still works with the free minutes each month. There are no accounts: a purchase belongs to the app on that phone, and Restore purchases brings subscriptions back after reinstalling. Every purchase is checked on our server against Apple's signed transaction, and App Store Server Notifications keep renewals, cancellations and refunds up to date.
   The free trial is Apple's introductory offer, so the App Store sheet confirms it and its price before anything is charged.
   ```
9. Switch on: `fly secrets set PAID_PLANS=on` only once the version with StoreKit and the products are approved.

---

## 14. Localise later

App Store Connect › App Information › the language menu at the top right › Add (for name, subtitle, privacy
URL) and each version page › same menu (description, keywords, promotional text, screenshots). Every listing
language adds its own 100 keyword characters.

Order to do it in, from the app's 12 languages:
1. **Turkish**: the demo and the app's first users are Turkish-speaking (Türkiye is named in the privacy policy).
2. **Spanish (Mexico)** and **Spanish (Spain)**: biggest pool of people calling family abroad in another language.
   Spanish (Mexico) is also indexed in the US store, so it adds US keywords.
3. **Portuguese (Brazil)**.
4. **Arabic** (right to left: check the screenshots read well; the app already supports it).
5. **Hindi**, then **Indonesian**.
6. **French**, **Russian**.
7. **Bangla** and **Urdu**, if App Store Connect offers them in the menu (Apple added several South Asian
   languages recently; check the list).
8. **Chinese (Simplified)** last: China mainland is excluded; it still helps Singapore and Malaysia. Add
   Chinese (Traditional) only if Taiwan or Hong Kong matter.

Quick wins in English: the primary language is English (Australia). Add **English (U.S.)** and **English (U.K.)**
with the same text but different keywords (for example `translation,captions app,multilingual,immigrant,expat,
abroad,grandparents,learn`), which gives two more keyword fields at no translation cost. Translate the
screenshots' headlines too: the frames are made by a script (see section 9), so each language is a re-run
with new headline text, not a redesign.
