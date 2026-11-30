# Implementation notes

Platform facts and gotchas gathered while designing Drop, which neither the code nor the config
will tell you. Behaviour is decided in [`design.md`](design.md) and the [ADRs](adr); this file only
records how the platforms around Drop behave. Facts marked *unverified* were not tested.

## Cloudflare

- Workers on the free and $5 plans reject request bodies over 100 MB, so APKs never pass through
  the Worker: it returns a presigned R2 URL (S3-compatible API, signed with `aws4fetch`) and the
  Action `PUT`s the file directly. A single `PUT` can be up to 5 GB.
- Free-plan Workers get about 10 ms of CPU per request. Keep heavy work, such as parsing APKs, out of
  the Worker; that is why the Action reads APK metadata.
- Presigned `PUT`s sign `x-amz-checksum-sha256` (base64 of the digest), so the uploader must send
  it unchanged. R2 enforces it: a body that doesn't match is refused with HTTP 400, and the stored
  object keeps the checksum (checked 2026-10-16 with `npm run smoke:r2-checksum` in `server/`, which
  re-checks it against any bucket). The completion check still compares `checksums.sha256` where the
  Worker binding's `head()` reports one, and the size alone otherwise; the Worker can't hash an APK
  inside its CPU limit. The SDK's SHA-256 check before install stays as the last line.
- R2 has no egress fees, which is the reason for the whole platform choice
  ([ADR 0001](adr/0001-cloudflare-workers-r2-d1.md)). Serve downloads from R2 with
  `Content-Type: application/vnd.android.package-archive` and a `Content-Disposition` filename.
- With `secrets.required` in `wrangler.jsonc`, `wrangler deploy` fails until every listed secret is
  set on the Worker; `wrangler dev` only warns, and loads only the listed keys from `.dev.vars`.
  `wrangler deploy --secrets-file <file>` uploads secrets with the deploy (additively), which is how
  a Worker's first deploy gets them. `wrangler secret bulk` reads JSON from stdin. What
  `wrangler secret put`/`bulk` do for a Worker that was never deployed isn't documented; setup
  treats `wrangler secret list` failing with code 10007 (*unverified*) as "not deployed yet".
- `.dev.vars` is parsed as dotenv: a double-quoted value expands `\n`, so setup stores the PEM on one
  line; the Worker's key parser accepts literal `\n` too.
- `wrangler dev` reads `.dev.vars` next to its config unless given `--env-file`, which replaces that
  lookup (wrangler 4.151's source). `./drop dev` passes the Deployment's own `.dev.vars` this way.
- Wrangler's `alias` resolves each target with Node's resolution from the config file's directory,
  so `wrangler.jsonc` can use relative paths and a generated config absolute ones (wrangler's
  source, and a dry-run bundle checked to contain a Deployment's config). Vitest needs the same
  aliases in `resolve.alias`; TypeScript gets them from `paths`.
- `wrangler whoami --json` prints `{ loggedIn, email, accounts: [{ id, name }] }` and exits non-zero
  when signed out; `wrangler d1 list --json` lists databases with `uuid` and `name` (wrangler
  4.151's source). Setup lists again after `wrangler d1 create` rather than parsing its human
  output. `wrangler d1 migrations apply --remote` skips its confirmation when not interactive
  (wrangler's help), so the deploy Action can run it.
- A Custom Domain is a route with `custom_domain: true`; deploying creates its DNS record and
  certificate. The hostname's zone must be active on Cloudflare, and the hostname must not already
  have a CNAME record (Cloudflare's docs). Setup's first deploy runs with the operator's own
  `wrangler login`, which creates the domain. Whether a CI token without DNS permissions can create
  one is *unverified*, so CI only redeploys an existing one.
- Cloudflare's *Edit Cloudflare Workers* token template grants Workers Scripts, KV, R2, Tail and
  Workers Routes, but no D1 permission (Cloudflare's template table), so the CI token needs D1 Edit
  added for the migrations every deploy applies. That this is enough to redeploy a Custom Domain is
  *unverified*.
- R2 must be enabled in the dashboard before `wrangler r2 bucket create` works; setup recognises the
  failure by code 10042 or the words "enable R2" (*unverified*), and enabling asks for a payment
  method even on the free tier (*unverified*). Setup checks an R2 token by listing its bucket
  (ListObjectsV2), which an *Object Read & Write* token scoped to that bucket allows; whether such a
  token may also call HeadBucket is *unverified*, so setup doesn't rely on it.
- Retention runs from a Cron Trigger. Deleted Builds and ended Channels keep their D1 rows (without
  the file) so expired Build pages and ended-Channel answers keep working.

## GitHub Actions OIDC

- A job can request a token only with `permissions: id-token: write`; the runner then sets
  `ACTIONS_ID_TOKEN_REQUEST_URL` and `ACTIONS_ID_TOKEN_REQUEST_TOKEN`. When they are missing, fail
  with a message naming that permission rather than letting the server answer 401.
- `ACTIONS_ID_TOKEN_REQUEST_URL` already carries a query string: append
  `&audience=<url-encoded deployment URL>`. The response JSON's `value` is the token; mask it in
  logs with `::add-mask::`.
- Verify against issuer `https://token.actions.githubusercontent.com` and its key set at
  `https://token.actions.githubusercontent.com/.well-known/jwks`.
- Claims Drop uses: `aud`, `repository`, `repository_id`, `repository_owner_id`,
  `repository_visibility`, `event_name`, `ref`, `sha`, `run_id`, `run_attempt`, `run_number`,
  `workflow`. Match accounts and repositories by the numeric IDs.
- On `pull_request` runs `sha` (like `GITHUB_SHA`) is the temporary merge commit, not the commit the
  author pushed. The Action sends `pull_request.head.sha` from the event payload for display, along
  with the pull request title and the head commit message; the token carries none of these.
- The `pull_request` payload has no commit messages, and the default shallow checkout of the merge
  commit lacks the head commit, so the Action fetches it alone (`git fetch --depth=1 origin <sha>`)
  before `git log -1`. GitHub serves fetches of any reachable commit by SHA.
- Pull requests from forks never receive `id-token: write`. `pull_request_target` and
  `workflow_run` do, while handling fork content, which is why Drop rejects them by default.

## GitHub App

- Permissions: *Metadata: read*, *Contents: read* and *Pull requests: read and write*. GitHub
  delivers pull request webhooks only to Apps with the Pull requests permission.
- Commit comments (`POST /repos/{owner}/{repo}/commits/{sha}/comments`) need *Contents: read* to
  create, but *Contents: write* to edit or delete (GitHub's "Permissions required for GitHub Apps"
  page), so Drop's are post-only. Adding a permission to an existing App takes effect per
  installation only once its Owner accepts it; until then the post answers 403 "Resource not
  accessible by integration".
- Events: the App subscribes to *Pull request*. `installation` and `installation_repositories`
  reach every App without a subscription.
- The pull request comment is an issue comment (`/repos/{owner}/{repo}/issues/{n}/comments`), which
  *Pull requests: write* covers. Drop finds its own by the hidden marker
  `<!-- drop:pull-request-comment -->` on a comment by a Bot whose `performed_via_github_app` is the
  App; comments made with an installation token carry that field (*unverified*), and one without
  it is still accepted. Two uploads finishing together can both post; the later one deletes the
  newer comment and keeps the oldest.
- Created per deployment through the manifest flow; its private key and webhook secret are Worker
  secrets. Verify webhooks with the `X-Hub-Signature-256` HMAC.
- Manifest flow: POST a `manifest` form field to `https://github.com/settings/apps/new?state=…`
  (`/organizations/<org>/settings/apps/new` for an org); GitHub redirects to the manifest's
  `redirect_url` with `code` and `state`, and `POST /app-manifests/{code}/conversions`, which needs no
  authentication, answers 201 with the App (`id`, `slug`, `client_id`, `html_url`, `owner`) plus
  `client_secret`, `webhook_secret` and `pem`. The whole flow must finish within an hour. GitHub's
  docs don't say whether a loopback `redirect_url` such as `http://127.0.0.1:<port>/callback` is
  accepted; Probot's setup uses `localhost` the same way (*unverified* for 127.0.0.1). App names are
  limited to 34 characters (*unverified*; the docs give no limit). A manifest has no logo field and
  the REST API can't set one, so the logo is uploaded by hand under *Display information* on the
  App's settings page; GitHub rounds it in comments and circles it in some lists.
- It must be installable by other accounts so a deployment can list several, which lets strangers
  install it too; ignore installations and webhooks from accounts whose ID isn't a locked Owner.
- Drop learns which repositories an installation covers from `installation` and
  `installation_repositories` webhooks, and from a resync that lists `GET /app/installations` and,
  for *Only select repositories*, `GET /installation/repositories`. Webhooks alone fall short:
  switching from all to selected reports only the repositories removed (*unverified*), and a missed
  delivery leaves D1 stale. The resync runs hourly from the Cron Trigger and when an upload is denied
  for a missing installation or repository, at most once a minute. With *All repositories* selected
  Drop needs no list, so it doesn't depend on whether `installation.created` includes one
  (*unverified*).
- A suspended installation can't get an access token, so the resync keeps its last known
  repositories and the allow-list refuses its uploads until it is unsuspended.
- GitHub issues the App's private key as PKCS#1 (`BEGIN RSA PRIVATE KEY`), which WebCrypto can't
  import; the Worker wraps it in PKCS#8. App JWTs are backdated 60 seconds and live 9 minutes;
  installation tokens last an hour and are reused until 5 minutes before they expire.
- `GET https://api.github.com/users/<login>` returns the numeric `id` for organizations as well as
  users; unauthenticated calls are limited to 60 an hour, so setup uses `GITHUB_TOKEN` or
  `gh auth token` when it can.
- Signing Testers in uses the App's user access tokens. Web flow: send the browser to
  `https://github.com/login/oauth/authorize?client_id&redirect_uri&state`; the `redirect_uri` must
  be one of the App's callback URLs, which a manifest sets with `callback_urls` and an existing App
  only in its settings. Exchange the code at `POST https://github.com/login/oauth/access_token`
  (`client_id`, `client_secret`, `code`, `redirect_uri`, `Accept: application/json`). A denied
  authorisation returns to the callback with `error=access_denied`.
- Device flow: `POST https://github.com/login/device/code` with only `client_id` (no secret, no
  scopes for an App) answers `device_code`, `user_code`, `verification_uri`, `expires_in` (900) and
  `interval` (5); poll the token endpoint with `grant_type=urn:ietf:params:oauth:grant-type:device_code`
  until it stops answering `authorization_pending`. `slow_down` adds 5 seconds and sends a new
  `interval`; the others are `access_denied`, `expired_token` and `device_flow_disabled`. The App's
  *Enable Device Flow* checkbox isn't among the manifest's parameters, so setup can only check it
  (*unverified* that no manifest key sets it).
- From a Worker, `github.com/login/device/code` answers `429` to about one request in eight (seen
  on a live deployment, November 2026), with no sign it counts the App's own requests: GitHub's
  OAuth endpoints limit by IP, and Workers share Cloudflare's. Drop retries a 429 or 5xx from
  them twice (0.4 s, then 1.2 s), then answers `503 github_unavailable`, and the SDK starts again
  twice more, 3 s apart.
- With *Expire user authorization tokens* on (the default), user tokens last 8 hours
  (`expires_in`) and come with a refresh token for 6 months (`refresh_token_expires_in`); refreshing
  (`grant_type=refresh_token`, with the client secret) returns a new pair and retires the old.
- A user token sees only repositories both the user and the App can access. Drop asks
  `GET /repositories/{id}` with it: 200 means they can read it, 404 that they can't or it is outside
  the App's installations, and 401 that the token was revoked (*unverified*: the 404 for a private
  repository the user can read but the App isn't installed on).
- Pull request comments show images through GitHub's image proxy, so the QR code in a comment has
  to be an image URL the Worker serves for each Build. SVG should work; switch to PNG if the proxy
  rejects it (*unverified*).

## The deploy Action

- For `uses: owner/repo/path@ref`, the runner downloads the whole repository at that ref and
  `github.action_path` (`$GITHUB_ACTION_PATH`) is the action's directory inside it, so the deploy
  Action reaches the server at `$GITHUB_ACTION_PATH/../server`. This is how the runner behaves, but
  GitHub's metadata docs don't say so (*unverified* against the docs; CI runs the Action as
  `uses: ./deploy`, which exercises the same layout).
- `actions/setup-node`'s `node-version-file` is joined to the workspace even when absolute, so from
  another repository it looks for `<workspace>/home/runner/work/_actions/…/.nvmrc` and fails. The
  Action reads `$GITHUB_ACTION_PATH/../server/.nvmrc` in a step and passes `node-version` instead.
  It skips setup-node's npm cache, whose dependency path would sit outside the workspace.

## The upload Action

- `aapt2 dump badging <apk>` gives the package name, `versionCode`, `versionName`,
  `application-label` and `application-icon-<density>` paths; `apksigner verify --print-certs`
  gives the signer's SHA-256 digest. Both live in `$ANDROID_HOME/build-tools/<version>/` on
  GitHub's Ubuntu images, and the Action uses the newest version there.
- apksigner prints only the newest signature scheme's signers, and build-tools 37 changed the line
  format from `Signer #1 certificate SHA-256 digest:` to `V2 Signer: certificate SHA-256 digest:`
  (`V3.0`, `V3.1`, and `V2 Signer #1:` for several signers). A key rotated with a v3.1 lineage
  prints one signer per SDK range; the Action records the current key, the one whose range ends
  highest.
- Apps whose launcher icon exists only as adaptive-icon XML (min SDK 26+) have no bitmap to extract:
  every density in `aapt2 dump badging` points at the XML, often under a shortened name such as
  `res/BW.xml` in release builds. The Action draws it instead: `aapt2 dump xmltree --file` gives the
  `<adaptive-icon>` and its vector drawables with attribute values as `@0x7f…` references,
  `aapt2 dump resources` resolves those to colours and file paths per configuration, and the layers
  are drawn over 108dp and cropped to the inner 72dp every launcher mask shows. Colours, bitmaps and
  vector paths, groups and clip paths are drawn; gradients, colour state lists, theme attributes,
  framework resources and other drawable types fall back to the `icon` input.
- resvg-wasm 2.6 ignores WebP images in an SVG, so WebP layers are decoded with `@jsquash/webp` and
  re-encoded as PNG first. Both modules' `.wasm` files are copied into `action/dist/` by the build.
- A watch APK's badging lists `  uses-feature: name='android.hardware.type.watch'` under its
  `feature-group`; a feature declared with `required="false"` prints as
  `uses-feature-not-required` instead, and such an APK is a mobile one. The Action sends
  `formFactor` only for a watch APK, so mobile uploads still work against a Deployment that
  predates Form factors (an older server refuses unknown fields).
- Default Channel: runs on the default branch (push, `workflow_dispatch`, `schedule`) go to `main`,
  `pull_request` runs to `pr/<number>`; any other run must pass `channel`.

## Android

- Android installs an update with an equal version code and refuses a lower one
  (`INSTALL_FAILED_VERSION_DOWNGRADE`; only debuggable apps can downgrade, through adb). A different
  signer fails with `INSTALL_FAILED_UPDATE_INCOMPATIBLE`.
- CI runners generate a fresh debug keystore on every run, so debug-signed CI Builds can never update
  each other. Drop leaves signing to the app ([ADR 0006](adr/0006-signing-out-of-scope.md)) but its
  docs must say this prominently.
- `REQUEST_INSTALL_PACKAGES` is restricted on Google Play: it lives only in `drop-android`, which
  the plugin adds to internal variants; store variants get `drop-noop`.
- Before installing, check `PackageManager.canRequestPackageInstalls()`; if false, send the user to
  `Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES` with the app's `package:` URI.
- A backgrounded app cannot start the install confirmation. A `PackageInstaller` session's
  `STATUS_PENDING_USER_ACTION` intent has to be launched while the app is in the foreground, hence
  the persisted ready-to-install state.
- Google Play Protect checks every PackageInstaller install on devices with Play services. For a
  signing key it hasn't seen it shows "App blocked to protect your device… Play Protect hasn't seen
  an app from this developer before" after Android's own confirmation; the Tester must open *More
  details* and tap *Install anyway*. Dismissing it fails the session as
  `INSTALL_FAILED_VERIFICATION_FAILURE` ("User selected REJECT"), reported to the app as
  `STATUS_FAILURE_ABORTED`. Seen on an emulator with Play services (2026-10-15), and again on a
  later install signed with the same key, so choosing *Install anyway* once doesn't stop it; the
  Update sheet prepares Testers for it before every install.
- *Install unknown apps* is granted in Settings, outside the app, so read
  `canRequestPackageInstalls()` again when the app resumes. On Wear OS (Pixel Watch 3, API 37)
  `ACTION_MANAGE_UNKNOWN_APP_SOURCES` opens only the top of Settings; the switch is under the app's
  App info › Advanced, so on a watch the SDK opens `ACTION_APPLICATION_DETAILS_SETTINGS` instead.
  With Settings already open, a plain `FLAG_ACTIVITY_NEW_TASK` only brings its task back where it
  last was ("Activity not started, its current task has been brought to the front"); adding
  `FLAG_ACTIVITY_CLEAR_TASK` opens the requested page.
- An app updating itself may skip Android's install confirmation (Android 12+): the session sets
  `setRequireUserAction(USER_ACTION_NOT_REQUIRED)`, the app declares
  `UPDATE_PACKAGES_WITHOUT_USER_ACTION` and has *Install unknown apps*, and it targets a recent
  enough SDK (29+ on Android 12, 30+ on 13, 31+ on 14, 33+ on 15, 34+ on 16, 35+ on 17). Being the
  installer of record isn't needed: "updating itself" qualifies on its own. Where any condition
  fails, Android still answers `STATUS_PENDING_USER_ACTION` and shows its confirmation.
  `setAppPackageName` makes an APK of any other package fail the session. Seen on an API 37 phone
  emulator with Play services (2026-10-17), with the app installed from Chrome: no confirmation,
  but Play Protect still showed its "App blocked" dialog for the unseen key (above), and the
  install finished once the Tester chose *Install anyway*; the app then became its own installer
  of record. The SDK skips the confirmation only on a watch and asks for it (`USER_ACTION_REQUIRED`)
  on phones. On Wear OS (a Wear OS 6 emulator and a Pixel Watch 3, API 37) Play Protect skips
  verification ("Skipping verification. Wear device"), so the update goes in with no prompt at
  all, from the foreground or the background.
- Installing an update kills the app's process, so the session's result never reaches it. The SDK
  learns the update went in from `lastUpdateTime` on the next launch.
- Chrome on Android turns a tapped
  `intent://<rest>#Intent;scheme=<scheme>;package=<package>;S.browser_fallback_url=<encoded URL>;end`
  into a `VIEW` intent for `<scheme>://<rest>` that only `<package>` may handle; an opaque link
  (`scheme:rest`) is written `intent:rest#Intent;…`. Chrome adds `CATEGORY_BROWSABLE`, so the
  activity's filter must declare `BROWSABLE` (and `DEFAULT`). When no activity in the package
  matches, it loads the fallback URL; without one it opens Google Play at the package, which would
  offer a store build. It needs a user gesture, so only a tap opens it, never a redirect
  (Chrome's "Android Intents with Chrome" page). Seen on an Android phone with the sample
  (2026-10-25): with a Build that declares the filter installed, a tap opened the app and its Update
  sheet offered the Build; with none installed, the browser loaded the fallback Build page. An
  installed Build without the filter, Google Play without a fallback, and Firefox and Samsung
  Internet (which also document `intent:` URLs) are *unverified*.
- A browser's `intent:` launch starts the activity in a new task but can't ask for `SINGLE_TOP` or
  `CLEAR_TOP`. With the default `launchMode`, a repeat of the link that started the app's task
  only brings the task forward, with no `onNewIntent`, and another Build's link stacks a second
  activity. `launchMode="singleTop"` with the link read in `onNewIntent` opens it again with one
  activity (seen on an emulator while adding Open in App to an app, 2026-10-25).

## SDK

- The Kotlin client comes from OpenAPI Generator's `kotlin` generator with
  `library=multiplatform` (pinned in `android/gradle/libs.versions.toml`), generated into
  `drop-core/build/` on every build and filtered to the operations apps call (`FILTER`
  normalizer), since its webhook operation doesn't compile. `int64` fields become `Long`; GitHub
  run IDs need it.
- `enumUnknownDefaultCase` adds an `unknown_default_open_api` case to each enum but no serializer
  that falls back to it, so an unknown value still fails to decode. `drop-core` decodes with
  `coerceInputValues`, which turns an unknown optional value (`requiresReinstall`) into null, and
  reports an unknown required one (`status`) as a failed check. Ktor wraps decode failures in
  `ContentConvertException`, not `SerializationException`.
- With AGP 9's built-in Kotlin, a library's classes compile to
  `build/intermediates/built_in_kotlinc/<variant>/compile<Variant>Kotlin/classes`, which
  `android/scripts/check-noop-api.sh` reads to compare `drop-noop`'s `Drop` with `drop-android`'s.
- Robolectric 4.17 can't start on API 37, so unit tests pin `sdk=35` in `robolectric.properties`.
- The sample signs every build with its committed `sample.keystore`, so CI builds can update each
  other; real apps must keep their key secret (ADR 0006).

## Gradle plugin

- The plugin is an included build (`android/plugin`), applied by the sample through
  `pluginManagement { includeBuild("plugin") }`. It adds `com.r0adkll.drop:drop-android` or
  `drop-noop` at its own version; inside this repository the sample substitutes the projects.
- aapt2 compiles a meta-data value that fits an int as an int and a larger one, such as a GitHub run
  ID, as a string, so the SDK reads every value with `toString()`.
- The CI environment reaches the manifest task as inputs (`providers.environmentVariable`), which
  keeps the configuration cache correct when they change.
- `drop-core`'s generated client sits at `build/generated/openapi/src/commonMain/kotlin`, and AGP
  looks for a `baselineProfiles` directory beside it, so `prepareAndroidMainArtProfile` must depend
  on the generator.

- Stamp values come from the CI environment: `GITHUB_RUN_ID`; `GITHUB_EVENT_NAME`; the pull request
  number from `GITHUB_REF` (`refs/pull/<n>/merge`); the default branch from the event payload at
  `GITHUB_EVENT_PATH` (`repository.default_branch`), compared with `GITHUB_REF_NAME`.
- Commit-count version codes need `actions/checkout` with `fetch-depth: 0`. On `pull_request`
  events Actions checks out the merge commit, so the count is at least the base branch's.

## Godot

- A Godot 4 ("v2") Android plugin is an AAR whose manifest names its `GodotPlugin` class in
  `<meta-data android:name="org.godotengine.plugin.v2.<Name>">`. An `EditorExportPlugin` adds it with
  `_get_android_dependencies` (Maven coordinates) or `_get_android_libraries` (local AARs), plus
  `_get_android_dependencies_maven_repos` and `_get_android_manifest_application_element_contents`.
  Dependencies reach the APK only with the preset's *Use Gradle Build* on. Per-preset settings come
  from `_get_export_options` and are read with `get_option`, which also reads Godot's own options
  (`gradle_build/use_gradle_build`, `gradle_build/min_sdk`, empty for the default of 24).
- Godot calls a plugin's `@UsedByGodot` methods on its render thread. `emitSignal` is safe from any
  thread (it queues onto the render thread). Signal and method types are Java's boxed primitives,
  `String` and `org.godotengine.godot.Dictionary` (a `HashMap<String, Object>`). A null value can't
  cross, so Drop leaves the key out. GDScript reaches the plugin with
  `Engine.get_singleton("<Name>")` and its signals with `connect("<signal>", …)`. The singleton's name
  can't also be an autoload's, so the plugin is `DropAndroid` and the autoload `Drop`.
- Godot 4.7's `GodotActivity` is a `FragmentActivity`, so `showDropUpdateSheet` can host the Compose
  sheet over the game in `android.R.id.content`.
- Godot's Android build template (`android_source.zip`, installed into the project's `android/build`)
  uses AGP 8.6.1 on Godot 4.5 to 4.7 and compiles against API 35 (4.5, 4.6) or 36 (4.7). Its
  `checkAarMetadata` refuses any AAR whose `minCompileSdk` or `minAndroidGradlePluginVersion` is
  higher. AGP 9 writes a library's own `compileSdk` as its `minCompileSdk` unless
  `aarMetadata { minCompileSdk }` says otherwise, so every SDK module sets 35. Compose UI 1.12 needs
  API 37 and AGP 9.1, and Activity 1.11 needs API 36 and AGP 8.9.1, so the SDK depends on Compose UI
  1.11, Activity 1.10 and Material3 1.4 (API 35, AGP 8.6). The app module of the template compiles
  only Java, so the SDK's newer Kotlin standard library doesn't trouble it.
- Exporting headless: `godot --headless --path <project> --install-android-build-template
  --export-debug <preset> <apk>`. The editor settings need `export/android/java_sdk_path` (JDK 17)
  and `export/android/android_sdk_path`; Godot doesn't fall back to `JAVA_HOME`. Export templates
  live under `export_templates/<version>.stable` (`4.7.2.stable` for 4.7.2). A preset's debug
  keystore can come from `GODOT_ANDROID_KEYSTORE_DEBUG_PATH`, `_USER` and `_PASSWORD`.
- A GDScript test is a script that `extends SceneTree` and calls `quit(code)` from `_init`, run with
  `--headless --script`. If a script it loads fails to compile, Godot prints the error but doesn't
  quit, so CI runs it under a timeout.
