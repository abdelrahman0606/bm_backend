# Social media publishing API

Backend for the Flutter client at `D:\projects\business_management\lib\features\social_media`.
The wire contract was taken from that client, not invented: paths come from
`lib/core/constants/api_constants.dart`, JSON shapes and enum spellings from the
models under `lib/features/social_media/domain`, and socket action names from
`websocket/social_media_event.dart`. No Flutter file was changed.

## Two ways to connect an account

Both are built, and an account row says which one it uses (`authMethod`).

**`browserSession` — what the Flutter client uses.** The user signs in to the
network in the application's own browser window, on the network's real page.
The app hands the resulting cookie jar to the server, which replays it in that
user's own persistent Chrome profile, confirms it is signed in, reads who it
belongs to, and only then saves the account. The session is sealed on the row
and refreshed from the profile after every use. This is the same arrangement
`features/whatsapp` already runs, and it exists because nobody can reach the
server's browser to sign in to it.

Two things to be clear-eyed about. A session created on the user's machine and
presented from the server's IP is the exact pattern these networks' abuse
checks look for, so one will sometimes be refused on arrival or die days later
— the account then reads `expired` and asks for a new sign-in, which is normal
here rather than a defect. And automating a signed-in session is against all
six networks' terms of service; there is no contract behind it, selectors and
in-page endpoints break without notice, and an account driven this way can be
locked.

**`oauth` — the supported route, still here.** The whole token path works and
is untouched: `/accounts/oauth/url`, `/accounts/oauth/exchange`, the refresh
machinery, and the six API publishers. A deployment that registers apps with
the networks can use it, and existing token accounts keep working.

## Publishing

Two publishers, picked by `authMethod` in `socialPublishService.runOne`:

**`oauth` → `socialNetworkPublisher`.** Six API adapters, one per network.

**`browserSession` → `socialBrowserPublisher`.** Drives the network's own
composer in that user's signed-in Chrome profile, through
`socialBrowserLoginService.withSignedInPage`. **All six networks are built**
— `canPublish(platform)` is the single answer to which, `platformStatus()`
reports it as `supportsBrowserPublishing`, and a target on a network with no
flow fails with `browser_publishing_unavailable` and is not retried. Nothing
is in that state today; the wording is kept because a seventh network's login
will land before its flow does.

Three things shape this path:

**A website publishes less than its own API.** `socialBrowserComposer`'s
`WEB_CAPABILITIES` is the map, per network and per format, and a format that
cannot be published that way carries the sentence the user is given — Facebook
Reels and Stories are made in its phone app, Instagram has no Story on the
web, and TikTok's web upload takes video only even though its API will accept
a photo post, which is the clearest case of the website being the narrower
product. YouTube is the one exception that proves the rule: Studio uploads
exactly what the API uploads, so its refusals all come from the content gate
both paths share and it has none of its own. It is checked **at the gate**, so a
Reel is refused in the composer where the format can still be changed, rather
than ten seconds after Publish.

**Selectors are data.** `socialBrowserComposer.SELECTORS` holds an *ordered
list of candidates* per step (puppeteer's `::-p-aria(…)` and `::-p-text(…)`
selectors included), so a layout change is a line in that file and not a
rewrite. A step with no match names itself in the failure. The UI is assumed
English, which is why Chrome is launched with `--lang=en-US,en`.

**A retry must never duplicate a live post.** Where the page says the post
was refused, the target is retryable (`fb_composer_open`, `ig_share_refused`,
`x_post_refused`, `li_post_refused`, `tt_post_refused`, `yt_publish_refused`).
Where it says nothing
— the composer simply still there, or gone without a word — the only honest
answer is that it is not certain, so the target fails
(`fb_composer_not_closed`, `ig_share_not_confirmed`, `x_post_not_confirmed`,
`li_post_not_confirmed`, `tt_post_not_confirmed`, `yt_publish_not_confirmed`),
is **not** retried, and
tells the user to check the account. An automatic retry of a post that did go out is a duplicate this
server cannot take back.

**There is no response to read.** A composer closes; it does not return an id.
So "did it publish?" is a question about the page afterwards, and the signal is
chosen per network to be one a failed post cannot produce — for Facebook's
feed, the composer closing, which it does not do while the post is unsent; for
Instagram, its own "Your post has been shared" screen, which the wizard only
reaches once the share went through; for X, LinkedIn, TikTok and YouTube,
either the network's own confirmation or the composer being cleared, which a
failed post does not do — one shared `outcomeAfterSubmit` watches both at
once, because a toast lives a few seconds and is easy to miss. Where no address can be read the
result carries `externalPostId: null` with a note saying so, which the worker
already handles — TikTok's API publisher returns the same.

**Three of them say where the post went.** X and LinkedIn end a published
post with a toast linking to it, so `permalinkFrom` follows that link and
reads the address out of the URL it lands on: a real `externalUrl` and
`externalPostId` — for LinkedIn, the same `urn:li:activity:…` its API
publisher reports. YouTube does it the other way round, because Studio
*shows* the new video's link instead of going to it: `composer.attributeOf`
reads the `href`, which is the only place in these flows that reads an element
rather than clicking one, and the id in it is the same id its API publisher
returns. All of it is best-effort and never allowed to fail the target: by the
time it runs the post is already out, and failing for a missing link would
retry it into a duplicate.

**Every network's composer has its own shape, and the flows do not pretend
otherwise.** Facebook is one box: the caption is typed **first**, because
attaching a file moves focus to the media tray. Instagram is a four-screen
wizard — pick, crop, filter, caption — so there the caption is typed **last**,
because its box does not exist until the files are in. Instagram's wizard is
walked by pressing Next *while there is a Next to press* rather than a counted
number of times, since it has shipped with two screens between the files and
the caption and with three; it posts as whoever is signed in (there is no
Business Suite equivalent on the web); a video shared from the web becomes a
**Reel**, which the post's notes say; and a URL in an Instagram caption is
plain text rather than a link, so a target's link is left out and the omission
is reported. X is Facebook's shape with X's own timing: it ships `data-testid`
attributes that have survived several redesigns (so those candidates come
first), and it **ignores a Post pressed while an upload is still running** —
so the flow waits for the progress bar to go rather than for a thumbnail to
appear, since a dropped click would look exactly like a post that vanished.
LinkedIn is Facebook's order again, with a screen in the middle: choosing
files opens its image editor, and the Next that closes it carries the previews
back into the composer (optional, since a video and some rollouts skip it —
the proof is a preview in the composer, not having pressed Next). Its editor
is Quill, so the caption box is `div.ql-editor`.

TikTok is not a composer at all but an upload page, and it runs the other way
round: **the video first**, because there is no caption box until a file is on
its way. Two things are TikTok's alone. Its caption arrives **pre-filled with
the file's name**, so this is the one flow that clears the box before typing
(`typeInto`'s `replace`, which exists for this and nothing else) — otherwise a
post would read "clipA caption". And a successful post there is **submitted,
not published**: TikTok answers with "Your video is being uploaded" and
processes afterwards, so the note says the video appears once it is ready, in
the same words the API publisher uses.

YouTube is the most stepped of the six: Studio's upload dialog walks details →
video elements → checks → visibility, with the file uploading behind it the
whole time. So the metadata is filled in immediately (Studio opens the details
step the moment the upload starts) and the walk happens afterwards, once the
bytes are up — and like Instagram's wizard it is walked by recognising the
last step rather than counting to it, since a Short skips one. The title is
pre-filled with the file's name, so it uses `replace` as TikTok's caption
does. Two things here are YouTube's alone. **A declaration, not a field:**
Studio will not publish until the "made for kids" question is answered and it
has no default, so the flow answers it *not* made for kids — not a guess, but
the same `selfDeclaredMadeForKids: false` the API publisher sends for the same
channel, and said in a note because it is a declaration made on the user's
behalf. And **visibility comes from `YOUTUBE_PRIVACY_STATUS`**, the setting
the API path already reads, so one channel is published to the same way
whichever way its account is connected.

Two more details that bite. Attachments are **staged as files**
(`socialMediaStorage.stageForUpload`) because a file input takes a path and
nothing else, and they are removed afterwards whatever happened — along with
the `__browser` folder they were staged in, once it is empty. And a **Page** is
posted to from its own application rather than the feed, which posts as the
person: Meta Business Suite for Facebook (`facebookComposerFor`) and the Page
admin view for LinkedIn (`linkedinComposerFor`). Those are the two branches
that cannot be exercised without a Page to post to, so when their composer
does not appear the user is told to publish as themselves or connect the Page
with an app permission rather than retried into the same wall.

A Page also has to **be** a Page, which is less obvious than it sounds.
Facebook has no endpoint for "the Pages this account administers" that
survives for long, so the list is scraped from the Pages screen — and that
screen carries Facebook's own links beside the user's Pages, including the
standing promotion for Business Suite, whose URL reads as a Page called
`latest`. A single such link becomes the only asset on offer and is therefore
selected automatically, after which every post to the account fails in a
composer that was never going to open. So `isFacebookPageId` is applied where
the list is read, and again to what was read earlier
(`socialAccountService.dropUnpublishableAssets`), and an account that still
carries one is told what to do instead of being walked into Business Suite.

## Shape of the feature

```
socialMediaRoute.js          mounted at /api/v1/social   (verifyAuthToken first)
socialPublicRoute.js         mounted at /api/v1/social-public  (no auth, signed links only)
socialMediaController.js     thin handlers, {success, data, meta, message} envelope
socialMediaValidator.js      express-validator chains + rejectServerOwnedFields
socialMediaPlatforms.js      the catalogue: oauth endpoints, scopes, limits, metrics
social*Model.js              account, oauthRequest, post, campaign, publishLog, analytics, settings
socialAccountService.js      consent, asset discovery, verify, disconnect, revoke
socialPostService.js         CRUD, duplicate, approval, media, targets
socialPublishService.js      idempotency, leases, retries, status arithmetic
socialNetworkPublisher.js    the six network adapters
socialAnalyticsService.js    sparse metric snapshots
socialScheduler.js           publish drain + analytics sweep, started from server.js
socialBrowserProfiles.js     per-network login facts: URLs, session cookies
socialBrowserSessionManager.js  one persistent Chrome profile per user+network
socialBrowserIdentity.js     who is signed in, read from inside the page
socialBrowserLoginService.js start/complete/verify/forget a browser session
socialBrowserLoginModel.js   a sign-in started but not finished
socialBrowserComposer.js     what each website can publish + the selectors
socialBrowserPublisher.js    drives the composer; all six networks built
socialMedia.test.js          100 DB-free tests (npm run test:social-media)
```

## Things worth knowing before changing it

- **Publishing is a job, not a request.** `POST /posts/:id/publish` returns the
  per-target operations immediately; outcomes arrive on the `social_media`
  socket channel. Never make the HTTP call wait for a network.
- **The client mints the ids.** `postId`, target ids and idempotency keys come
  from Flutter. A repeated idempotency key must return the *original* answer for
  a success, the current state for one in flight, and a fresh attempt on the
  same `operationId` after a failure.
- **A stale composer must not undo a publish.** `mergeTargets` keeps the
  server's `publish` block for target ids it already knows, and
  `CLIENT_SETTABLE_STATUSES` clamps what a PATCH may set.
- **Absent is not zero.** A metric a network does not report is left out of the
  snapshot; `engagementRate` is derived only when its inputs exist.
- **Instagram and TikTok photo posts fetch, they do not accept uploads.** They
  get a signed, short-lived, directory-confined link from `social-public`.
- **Route order is load-bearing.** Express 5 matches in declaration order, so
  `/accounts/oauth/...` and `/accounts/browser/...` precede `/accounts/:id`,
  and every `/posts/:id/<verb>` precedes `/posts/:id`. The tests assert this.
- **A cookie jar is as sensitive as a password**, more so than a scoped token:
  it is somebody's whole web session. It is sealed with the same AES-256-GCM
  key as the tokens, `select: false`, and the account's allow-list
  `toPublicJson` never lets it out. Only cookie *names* are kept readable, so
  a dead session can be diagnosed without anything reading a value.
- **A browser sign-in is validated before the handle is claimed.** Checking
  the jar's shape consumes nothing, so a jar that arrives one cookie short
  must not cost the user a sign-in they actually completed. Everything past
  that point does claim the handle, because every way past it ends in signing
  in again.

## Configuration

Already present in `config.env`: `GOOGLE_TOKEN_ENCRYPTION_KEY` (seals access and
refresh tokens, AES-256-GCM), `JWT_SECRET`, `BASE_URL`.

Per network, needed only for the networks you actually connect. Until a
network's pair is set, `GET /social/overview` reports it as not configured and
consent is refused with a clear message rather than a stack trace.

| Platform  | Client id                                    | Client secret                                          |
|-----------|----------------------------------------------|--------------------------------------------------------|
| facebook  | `FACEBOOK_APP_ID` / `META_APP_ID`            | `FACEBOOK_APP_SECRET` / `META_APP_SECRET`              |
| instagram | `INSTAGRAM_APP_ID` → falls back to Facebook  | `INSTAGRAM_APP_SECRET` → falls back to Facebook        |
| x         | `X_CLIENT_ID` / `TWITTER_CLIENT_ID`          | `X_CLIENT_SECRET` / `TWITTER_CLIENT_SECRET`            |
| tiktok    | `TIKTOK_CLIENT_KEY` / `TIKTOK_CLIENT_ID`     | `TIKTOK_CLIENT_SECRET`                                 |
| linkedin  | `LINKEDIN_CLIENT_ID`                         | `LINKEDIN_CLIENT_SECRET`                               |
| youtube   | `YOUTUBE_CLIENT_ID` / `GOOGLE_CLIENT_ID`     | `YOUTUBE_CLIENT_SECRET` / `GOOGLE_CLIENT_SECRET`       |

Nothing above is needed for the browser-session path: signing in to a network
in a browser needs no app registration at all. It does need Chrome, which
`puppeteer` installs, and these optional settings:

- `SOCIAL_BROWSER_PROFILES_DIR` — where the per-user Chrome profiles live.
  Defaults to `D:\ChromeProfiles` on Windows and `/tmp/ChromeProfiles`
  elsewhere, beside the WhatsApp ones. **`/tmp` is the wrong place for a
  server**: a profile wiped on reboot means every user signs in again, so set
  this to something durable in production.
- `SOCIAL_BROWSER_HEADFUL=true` — show the window. For debugging a selector on
  a developer machine; a server has no display to put it on.
- `SOCIAL_BROWSER_IDLE_MS` (120000) — how long an unused browser stays open.
- `SOCIAL_BROWSER_NAV_TIMEOUT_MS` (45000), `SOCIAL_BROWSER_LOGIN_TTL_MS`
  (900000, how long a started sign-in is good for), `SOCIAL_BROWSER_USER_AGENT`
  (only a fallback — the agent the client's webview reported is replayed).
- `SOCIAL_BROWSER_STEP_TIMEOUT_MS` (20000) — how long one composer step may
  take to appear. Every other wait in the publisher is derived from it, so
  this is the one dial for a slow server.
- `SOCIAL_BROWSER_UPLOAD_TIMEOUT_MS` (300000) — how long a video may take to
  show in the composer, and `SOCIAL_BROWSER_SUBMIT_TIMEOUT_MS` (90000) — how
  long to wait for the composer to close after submitting.

Optional, for the OAuth path:

- `SOCIAL_PUBLIC_BASE_URL` — public origin for signed media links. Falls back to
  `BASE_URL`. **Required for Instagram and TikTok photo posts**, which fetch the
  bytes themselves, so `localhost` will not do.
- `SOCIAL_OAUTH_REDIRECT_URIS` — comma-separated allow-list of non-loopback
  redirect URIs. Loopback (`127.0.0.1`, any port) is always allowed, which is
  what the desktop client uses.
- `SOCIAL_PUBLIC_MEDIA_SECRET` — signing key for media links; falls back to `JWT_SECRET`.
- `SOCIAL_SCHEDULER_DISABLED=true` — do not run the publish/analytics loop in
  this process. Set it on every instance but one if you scale out, though the
  leases make a double run safe anyway.
- `SOCIAL_SCHEDULER_INTERVAL_MS` (30000), `SOCIAL_ANALYTICS_SWEEP_MS`,
  `SOCIAL_ANALYTICS_REFRESH_HOURS`, `SOCIAL_LEASE_TTL_MS`,
  `SOCIAL_MAX_AUTO_RETRIES` (3), `SOCIAL_MAX_UPLOAD_BYTES` (512MB),
  `SOCIAL_HTTP_TIMEOUT_MS`, `SOCIAL_PROCESSING_TIMEOUT_MS`,
  `SOCIAL_CONSENT_TTL_MS`, `SOCIAL_PUBLIC_MEDIA_TTL_MS`,
  `SOCIAL_PUBLISH_LIMIT`, `SOCIAL_ANALYTICS_LIMIT`.
- `META_GRAPH_VERSION`, `LINKEDIN_REST_VERSION`, `TIKTOK_PRIVACY_LEVEL`,
  `YOUTUBE_PRIVACY_STATUS`, `YOUTUBE_CATEGORY_ID` — defaults are sensible.

## Tests

```
npm run test:social-media
```

DB-free and network-free. They exist mainly to catch drift from the Flutter
contract: every path in `ApiConstants` must be mounted, all four enums must
match the Dart spellings, and no response may ever carry a token or a cookie.

The browser-session group also asserts things about the outside world — that
Facebook's session is `c_user` plus `xs`, that X keeps cookies on two hosts,
that `twid` holds the id url-encoded. Those are written out literally rather
than read back from the catalogue, because a test that asked the catalogue
what it contained would assert nothing. They are the most likely thing here to
need updating when a network changes.
