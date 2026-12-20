# Launch steps and decisions

Kept in the repository so they survive beyond any one chat. Last updated 21 November 2026.

## Decisions
- Apple Developer account: **individual** (no company yet).
- Legal owner: **Max Senica** (individual; kept here only, never on public pages, which say "Simpatico"). Support email: **simpaticosupport@gmail.com**.
- Public pages name providers by role only (cloud hosting, speech recognition, AI translation, connection helpers). The real list, for a regulator on request: Fly.io (hosting: fra calls; syd, iad, lax, gru, jnb, sin, nrt pages), Soniox (speech), Anthropic (translation), Cloudflare and Google (STUN).
- Servers (24 Nov 2026): Frankfurt (calls and pages) and Sydney (pages) running. Six more page servers are set up but **parked** (stopped and cordoned, no traffic, near-zero cost: only their 1 GB disks, about US$0.15 a month each): iad, lax, gru, jnb, sin, nrt. Deploys go only to fra and syd (scripts/deploy-prebuilt.sh). To turn them on: `fly machine uncordon <id>` and `fly machine start <id>` for each, then deploy once with `DEPLOY_REGIONS=fra,syd,iad,lax,gru,jnb,sin,nrt`. Ids: iad 8111ee1b47d408, lax 874599c63427e8, gru d8d1390c507658, jnb 8303d6a72d2698, sin 48ee713cde6658, nrt e82667dc430258.

## Keeping conversations (decided 27 Nov 2026)
- Conversations are kept on the person's own phone only, never on the server. A copy on the server for a lost or destroyed phone was considered and dropped: too hard to cover.
- A recovery copy of every conversation stays on the phone for 2 days (`RECOVERY_DAYS` in `lib/saved.ts`), then deletes itself, so a crash or dead battery cannot lose one.
- "Keep my conversations on this phone" is ON by default for now, during testing (`KEEP_BY_DEFAULT` in `lib/saved.ts`).
- Keeping is part of Plus and Max in the iPhone app once paid plans are on (`PAID_PLANS=on`, see "Paid plans" below): in the iPhone app, on a phone with neither, new conversations aren't kept (only the 2-day recovery copy) and the setting shows locked, "Included with Plus and Max", leading to the plans. Conversations already kept are never deleted. While plans are off, everyone keeps them as before; on the web and Android (where nothing can be bought) keeping always works as before. With a plan, keeping is on unless the person turned it off (`KEEP_BY_DEFAULT`).
- People must be able to see, before a call or In person conversation starts, that it will be kept (a small green sign). Look chosen from options shown to Max.

## Privacy to-do (agreed 24 Nov 2026, to do soon)
Max wants nothing in the app that leads back to him personally. Done: public pages say "Simpatico", providers named only by role, no server locations. Still to do:
1. **Company:** set up a Pty Ltd (or at least register "Simpatico" as a business name under his ABN) so a business, not a person, stands behind the privacy policy and terms.
2. **Apple organisation account:** an individual account shows "Max Senica" as the seller on the App Store. Moving to an organisation account (needs the company and a free D-U-N-S number) shows the company instead. Do this before the public launch.
3. **Own domain:** talk-calls.fly.dev names the hosting company. Buy the domain, then point the app, links and bio links at it.
4. **Support email:** simpaticosupport@gmail.com is fine for now; move to support@<domain> with the domain.
(The GitHub repository stays public by choice, for easy updates.)
- Terms of use (/terms) under **Queensland** law; support page (/support); privacy (/privacy).
- App name **Simpatico**, bundle ID **app.simpatico** (no "call").
- Long-speech captions: **"Make room"** is the default (smaller text, video moves up); "Scroll" stays as an option.
- Pricing (per person: each person pays for the captions they read):
  - Free: **20 minutes** of captions a month.
  - Plus: **A$4.99 / US$2.99 a month** for 10 hours; **A$44.99 / US$26.99 a year**. **7-day free trial.**
  - Max: **A$12.99 / US$7.99 a month** for 30 hours; **A$114.99 / US$69.99 a year**.
  - Top-up: **A$2.99 / US$1.99** for 5 extra hours.
  - Built with StoreKit (plus caption-minute metering on the server) once the Apple account exists.
- Running costs (16 Nov 2026, after the cost cuts): about **US$0.20 per person per caption-hour**.
  - Soniox only transcribes; Claude writes every subtitle.
  - Soniox's own translation switches back on automatically for 5 minutes if Claude fails 4 times in a row.
  - Soniox streams open when a call or In person starts and close after 15 s without speech.
  - Live previews are requested every couple of words.
- Phrasebook daily job: drafts with Claude Sonnet 5.5, checks with Claude Opus 5.5.

## TestFlight: Max's steps
1. Enrol in the Apple Developer Program as an individual (US$99/year). **Done 21 Nov 2026.**
2. **Done 21 Nov 2026** (Team ID P5C9YZ5CFB). App Store Connect › My Apps › + › New App: name **Simpatico**, English (Australia), bundle ID **app.simpatico** (add it under Certificates, Identifiers & Profiles › Identifiers if missing), SKU **simpatico**.
3. Users and Access › Integrations › App Store Connect API › Team Keys › +, role **Admin** (needed so the build can create the signing certificate); download the key file (once only).
4. GitHub › Simpatico › Settings › Secrets and variables › Actions › New repository secret: **APPSTORE_KEY_ID**, **APPSTORE_ISSUER_ID**, **APPSTORE_KEY_P8** (the whole .p8 file text). Never in chat.
5. **First build uploaded 21 Nov 2026 (version 1.0, build 4).** GitHub › Actions › "iPhone build to TestFlight" › Run workflow (Claude can start it too); it appears under TestFlight about 30 minutes later. Encryption question: standard encryption only.
6. Install the TestFlight app on the iPhone; tap Install on Simpatico.
7. TestFlight › External Testing › + group: add Ezgi and friends by email or public link. Apple reviews the first external build (about a day).

## Paid plans (built 20 Dec 2026, OFF)
Plus, Max and 5 extra hours, bought in the iPhone app with In-App Purchase (StoreKit 2). Everything is built and switched off: nothing about plans shows anywhere until the server has `PAID_PLANS=on`. Plans are only ever offered in the iPhone app; the website describes them and says they are bought in the app.
- Products (`shared/plans.ts`): subscription group **Simpatico** with `app.simpatico.plus.monthly`, `app.simpatico.plus.yearly`, `app.simpatico.max.monthly`, `app.simpatico.max.yearly` (7-day free trial on Plus), and the consumable `app.simpatico.topup.5h`.
- Plus and Max give 10 and 30 hours a month in place of the free minutes (counted by calendar month, like the free minutes; the first time a plan starts in a month, that month's used minutes go back to 0). 5 extra hours are used after the month's hours and kept until used. Codes: the owner's own phones stay unlimited. The owner's Give codes makes "Max (30 hours a month)" (the default, no end date), "Unlimited" (for the people he chooses), "A month of Max" (30 hours that month) or "60 extra minutes". Phones made unlimited by an earlier code count as Max now. The kind of each code used is kept on the phone's record (`codes`).
- The server checks every purchase itself: Apple's signature on the transaction, up to Apple's root certificate kept in `server/storekit.ts`, then bundle ID, product, expiry and refunds (`server/plans.ts`). No Apple API key is needed. The plan is kept on the phone's record (`server/usage.ts`): plan, end date, Apple's subscription id. Nothing personal.
- One phone at a time: "Restore purchases" moves a subscription to the phone that asks.
- `PAID_PLANS=owner` shows plans only on the owner's phones (those unlocked with the owner's code), to try purchases before launch. (The owner's phone shows Max from the code; the bought plan shows on the plans page as "You also have Plus from the App Store".)

### Turning plans on
1. **Sign the Paid Apps agreement** (App Store Connect › Business): bank and tax details. Until then StoreKit returns no products.
2. **Make the products:** GitHub › Actions › "App Store products" › Run workflow, first with "apply" off (a dry run that prints what it would make), then with "apply" on. Safe to run again. Then, in App Store Connect › the app › Subscriptions and In-App Purchases: add a review screenshot to each product (a screenshot of the plans page), check the names and prices, and check the group's display name.
3. **Notifications URL:** App Store Connect › the app › App Information › App Store Server Notifications: Production and Sandbox URL both `https://simpaticocalls.com/api/store/notifications`, **Version 2**. Renewals, cancellations, refunds and expiries then reach the server. Use "Send test notification" (the server logs `plan_notification` with type TEST).
4. **Sandbox tester:** App Store Connect › Users and Access › Sandbox › Test Accounts › +, with an email address not used for an Apple account. On the test iPhone: Settings › App Store › Sandbox Account › sign in. (TestFlight builds always buy in the sandbox, free of charge, with the tester's own Apple account.)
5. **Test** with `PAID_PLANS=owner` (`fly secrets set PAID_PLANS=owner`) on the owner's phone, or briefly `PAID_PLANS=on`: Me › Plan and codes shows the plans with the prices from the App Store; buy Plus (the trial), check "Your plan"; buy 5 extra hours; cancel in Settings and see "Ends on"; delete and reinstall the app and use Restore purchases; check the keep switch locks and unlocks. Sandbox renewals come every few minutes and stop after a few, which tests expiry.
6. **Privacy policy and terms:** done. /privacy says what is kept for purchases (the plan, its end date, Apple's transaction ids and the install's random purchase token, against the phone's made-up id; no payment details). /terms has "Subscriptions and free trials" (renewal, trial conversion, Apple ID payment, managing in Settings, refunds by Apple, price changes, trial forfeit) and what top-ups do. The plans page says next to the trial and the button: "Free for 7 days, then (price) a month. Renews automatically until you cancel. Cancel at least 24 hours before the trial ends and you won't be charged."
7. **Turn on:** `fly secrets set PAID_PLANS=on`. Also lower `FREE_MINUTES` when the free launch ends (the plan is 20).
8. **Submit** the products with the next app version (App Store Connect › the version › In-App Purchases and Subscriptions › add them), with the review notes below. Add the Terms of use link (https://simpaticocalls.com/terms) to the App Store description or the EULA field.
To turn plans off again: `fly secrets unset PAID_PLANS`. Bought plans keep working; keeping goes back to everyone.

App Store listing and App Review notes for purchases: `docs/app-store-listing.md` section 13.

### App Review notes for purchases
> Simpatico gives live translated captions on video calls and face-to-face conversations. Plans add hours of captions a month for the person who starts a conversation (the people they talk to never pay), and keep conversations on the phone. To see them: Me tab › Plan and codes. Plus has a 7-day free trial; 5 extra hours is a consumable that can be bought again. Restore purchases is on the same page. Purchases are checked by our server from Apple's signed transactions; no account or sign-in is needed. Conversations already kept on a phone are never deleted when a plan ends.

## Claude's side once the account exists
- GitHub Actions build on macOS (Capacitor iOS shell in `mobile/`), signing via the App Store Connect API key, upload to TestFlight.
- Then: native push + CallKit ringing, in-app purchases (StoreKit) with the plans above, Sentry crash reporting, Sydney + Frankfurt servers.
