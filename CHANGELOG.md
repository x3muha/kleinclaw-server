# Changelog

## Unreleased

## 1.0.0 - 2026-12-20

First release of the KleinClaw Server fork (x3muha/kleinclaw-server), based on
KleinClaw 0.3.0. Server use with an attached browser, verified live on
kleinanzeigen.de: download, publish, update, delete, extend, messages.

- own logo with "SERVER" lettering (`assets/repo_logo_server.png`), based on
  the upstream KleinClaw artwork
- CI on GitHub-hosted runners and tag-driven releases with an installable
  `kleinclaw-server-X.Y.Z.tgz` plugin package

- download: the owner view prefixes the title with a status label
  (`<span>Reserviert •</span>…`, "Gelöscht •"); downloads now read only the
  heading's own text and strip known labels, so saved titles are the real
  ones (live 2026-12-20: "Reserviert •APC …" with 77 instead of 65 chars)
- delete: explicit IDs also delete ads that are inactive locally (paused or
  reserved ads), and an ID without a local ad file fails the run instead of
  ending as a silent `no_op` (live 2026-12-20)
- messages/send-message: credentials mode now binds the message session to
  the configured `login.username` e-mail, using the same exact page check as
  `expected_account_sha256` (only a boolean leaves the page, no credentials
  are submitted). Before, credentials mode always returned `needs_login`
  although the browser was logged in (owner decision 2026-12-20)
- invalid ads no longer block a run (owner decision 2026-12-13, deliberate
  departure from the Python parity of "validate everything first"): an ad
  file that fails validation is skipped with `[warning] <path>: skipped,
  <reason>` and a progress notice; length limits apply only to selected ads.
  `verify` keeps failing on such files and now names the file
- own ads overview: paging no longer depends on the first "Nächste" check.
  While the list hydrates the button can still be disabled, so ads on later
  pages were never reached (live 2026-12-13: an ad on page 2 expiring the
  next day was reported "not extended"). The next button is looked up again
  after each page
- extend/delete: title and description length limits no longer apply. Both
  never submit ad content; a downloaded 77-char title stopped
  `extend --ads=all` before anything ran (live 2026-12-13). Publish and update
  still reject ads over the limits
- delete: the tool schema no longer has a top-level `oneOf`. OpenClaw's tool
  bridge dropped the whole schema, so every delete call arrived without
  arguments and failed with "confirm must be true" (live 2026-12-13). The
  runner still rejects calls without `adIds`/`internalIds` and mixed IDs; a
  test now forbids top-level combinators in all tool schemas
- update: the confirmation page reached by updates
  (`/p-anzeige-aufgeben-bestaetigung.html?adId=<id>&uuid=...&edited=true`,
  live 2026-12-13) confirms an update when the ID matches the submitted ad;
  the previous fix only accepted the no longer shown `EditAdSuccess` page and
  left successful updates `uncertain`
- update: the own ads list no longer confirms an update by itself (an
  existing ad is always listed). An update counts as saved on the
  `EditAdSuccess` page reached from the edit page of the submitted ad, a
  navigation to that ad's page or to "Meine Anzeigen", or when the own ads
  list shows the submitted title in place of a different previous title.
  Publish pages and generic success texts no longer confirm an update.
  Otherwise the item is `uncertain` with "possibly updated ... the changes
  may be saved, check the ad before any retry, do not retry blindly"
  (live 2026-12-13: a text-only update was confirmed only by the list)
- publish/update confirm the result on the current pages: confirmation URL
  with the submitted ID, the "Geschafft!" success page, success texts, the
  ad page, a redirect to "Meine Anzeigen" or the older `#checking-done` /
  `#not-completed` status; otherwise the submitted ID is looked up in the own
  ads list (after ~15 s, again at the timeout) and confirmed with a warning.
  Live run of 2026-12-13 waited 300 s for `#checking-done`, which the current
  success page no longer shows
- a submitted but unconfirmed ad is reported as `uncertain` (miniclaw status
  `uncertain`, `counts.uncertain`, progress item `uncertain`) instead of
  `succeeded` + a failed progress item; such ads are never republished, old
  ads are not deleted, and the resume hint asks to check the own ads first
  (duplicate risk) instead of "Rerun with the same scope"
- an error after the submit (for example deleting the old ad) never triggers
  a second publish of the same ad
- shipping dialog: carriers are read from the live `checked` state and the
  final carrier set is verified (`DHL_5` = Mittel + only `DHL_002`), so a
  wrong carrier set fails before the submit

- plugin reloads no longer block unrelated tools in running turns: with
  `approvalMode: none` no `before_tool_call` hook is registered; otherwise the
  hook is limited to the gated `kleinanzeigen_*` tools via `matcher`, never
  throws, and keeps no runtime handles
- live publish/update/delete/download/extend results carry a `progress`
  summary (done IDs, failed IDs with reason, skipped, duration, interrupted
  ad, resume hint) that survives timeouts and kills (miniclaw
  `--progress-file`)
- `timeoutMs` is the idle budget per step for those live runs; the whole run
  is bounded by the new `maxRunMs` (default 2 hours)
- leftover `.tmp-`/`.bak-` folders of interrupted downloads are reported,
  never deleted automatically
- readable errors: config-relative path names (`adRoots[0] "listings"`)
  instead of `[redacted-path]`, failure reasons in `outcome.summary`/`error`;
  `list_ads` skips missing adRoots with a warning
- `browser_status` recognizes attach mode (`--remote-debugging-port`) and
  reports whether the running browser is reachable
- downloads save online ads whose title (or description) breaks today's
  publish limits and report `<adId>: title has N chars; publishing/update
  would require <= 65` in `warnings` instead of failing the ad; publish,
  update and verify still validate strictly
- failure reasons come from failed items (`download finished with 1 failed of
  63: <adId> – <reason>`), never from informational stderr lines
- the CDP attach sandbox notice is reported once per run as a labeled
  `[warning]` / `warnings` entry instead of looking like the error
- resume hints after an abort name interrupted and not-started ad IDs;
  `progress.notStartedIds` lists the IDs the run never reached
- leftover `.tmp-`/`.bak-` download folders are detected before the browser
  starts, so a resumed run reports them (`replaced_by_this_run`)
- helper skill: retry once after `Plugin "kleinclaw" tool runtime is no
  longer active.` (plugin reloaded during the call)

- save new ads as Kleinanzeigen site drafts without publishing:
  `kleinanzeigen_publish` `saveDraft: true` / miniclaw `publish --save-draft`
  fills the form, clicks "Entwurf speichern", and leaves the ad YAML
  unpublished (no ID, timestamps, or hash); requires an explicit ad file
  scope, includes inactive ads of that scope, and rejects ads with an ID;
  structured output reports `savedDrafts`

## 0.3.0

Adapts KleinClaw and miniclaw to Kleinanzeigen's redesigned (Astro) pages,
verified live on 2026-11-27 (login with SMS code, publish, update, download).

- miniclaw: when the SMS step follows the password, request the code once
  ("Code senden") so it is texted to your phone, then wait for you to type it
  in the browser instead of failing the login as inconclusive
- miniclaw: package links point at its own public repository,
  `ilyaZar/miniclaw`
- miniclaw: ads are due for republication on the day the interval is reached,
  `update-content-hash` stores the hash the change detection computes, image
  uploads that reuse slots of not-quite-removed images are counted, and the
  browser opens desktop-sized unless you set its window size
- miniclaw: download redesigned (Astro) ad pages from their embedded island
  data (images, price, shipping, seller name, creation date, attributes), read
  missing category dimensions from the anonymous ad page, drop the
  `seller_badges_s` tracking attribute, and keep a download batch going when
  one ad cannot be read
- give you time to solve a captcha or a device verification during live runs:
  without a terminal, miniclaw now polls the browser for up to
  `manualActionTimeoutSeconds` (default 300, new plugin setting and
  `--manual-action-timeout`) instead of stopping at once; live runs get that
  wait on top of `timeoutMs`
- miniclaw: recognize both SMS verification screens (code request and code
  sent) and a captcha after the password step; the code is always typed by
  you in the browser
- miniclaw: click the visible Auth0 submit, wait for an identifier-step captcha
  token before submitting, read the login marker even when the redesigned
  header is hidden on narrow windows, and treat stale page nodes as a miss
- miniclaw: after submit, decline either upsell ("Ohne Top-Anzeige weiter" or
  "Ohne Hochschieben weiter"), accept the update success page for the
  submitted ad, recover the ID when the publish success page shows none, and
  stop without retry on form validation errors
- miniclaw: shipping dialog variants (size pane shown directly, behind
  "Andere Versandmethoden", or nested), tick wanted carriers before unticking
  defaults, PRO "Versand" combobox; individual shipping (`shipping_costs`
  without `shipping_options`) now fails clearly because the site dropped it
- miniclaw: select button-combobox attributes on the redesigned form (pointer
  open, portal listboxes, React/attribute/text matching), fall back from hidden
  `attributeMap` inputs to their combobox, and find the condition dialog
  trigger by its label
- miniclaw: select categories in the redesigned "Kategorie wählen" dialog,
  using the site's own category labels with bundled names as fallback; the
  classic picker no longer reloads the category page
- ci: keep the `miniclaw/` subtree and `ilyaZar/miniclaw` in sync in both
  directions
- miniclaw: build, test, and CI on its own (own tsconfig, scripts, lockfile,
  and tests under `miniclaw/`) so it can live as a standalone repository
- miniclaw: extend handles the redesigned choice dialog, selects only the free
  "Nur verlängern" option, and reports success only after the page confirms it
- miniclaw: delete removes exactly the ad's own ID; title matching applies only
  to ads without an ID and skips ambiguous titles
- miniclaw: read the CSRF token from the redesigned manage-ads page, open the
  overview on its first unfiltered page, keep paging when an ad is not on the
  current page, and raise the overview and published-ads page caps to 200
- build against OpenClaw 2026.11.10 and document its capability consent step
  for linked installs
- persist an explicit **Always allow** choice in the existing `approvalMode`
- keep approval descriptions within the supported OpenClaw request limit
- package miniclaw as the standalone `@ilyazar/miniclaw` CLI package with
  complete license, attribution, source, and installed-bin checks
- narrow miniclaw 0.2's programmatic API to the non-injectable CLI runner
- build and test the generated host and miniclaw artifacts before packaging
- remove KleinClaw and miniclaw's inert language settings and verbosity options,
  and remove the local-only update checker
- document miniclaw's repeatable ad-file option
- remove unreachable browser, diagnostics, and host YAML rendering helpers

## 0.2.2

- make the readme easier to follow for first-time KleinClaw users
- explain where OpenClaw plugin config and tool policy snippets belong
- document common config fields and allowed values near their examples
- publish a matching GitHub and Clawhub release after the 0.2.1 Clawhub-only
  release drift

## 0.2.1

- make live listing and browser automation impact explicit in published metadata
  and helper guidance
- require plugin approval routing by removing the no-approval mode
- restrict persistent browser configuration to supported browser/profile choices
- keep publish-error diagnostics sparse and avoid storing ad payloads or page
  captures

## 0.2.0

### Changed

- replace the external `kleinanzeigen-bot` command dependency with the embedded
  TypeScript `miniclaw` runtime
- keep the browser automation model inside the package with CDP-style Chromium
  control, local browser profile handling, and the existing KleinClaw approval
  gates
- make embedded miniclaw defaults use miniclaw app names and local schema hints
- switch package metadata to AGPL-3.0-or-later for the embedded derived code

### Removed

- remove the old `cliPath`/external executable configuration surface from the
  OpenClaw plugin config
- remove unused embedded miniclaw resource files from the published package
- avoid Python, Playwright, and upstream bot package dependencies in the
  ClawHub package

### Verified

- package checks assert that the npm lockfile, packed runtime files, generated
  default config, and plugin config schema no longer expose the stale external
  runtime surface
- VM release testing proved the packaged branch can run, publish, and delete
  through embedded miniclaw from an isolated Omarchy guest

## 0.1.6

- add a concise troubleshooting section for sandboxed routed agents
- align package and OpenClaw plugin metadata for the next ClawHub release

## 0.1.5

- document sandbox tool-policy exposure for routed agents
- align package and OpenClaw plugin metadata for the next ClawHub release

## 0.1.4

- render readme images on package pages
- keep unused image assets out of the package

## 0.1.3

- ship the helper skill inside the plugin package
- verify packaged files before publishing

## 0.1.2

- delegate local command execution to the OpenClaw runtime command helper

## 0.1.1

- require OpenClaw 2026.5.3 beta or newer for ClawHub npm-pack installs

## 0.1.0

Initial KleinClaw package.

- registers typed OpenClaw tools for a local Kleinanzeigen helper workflow
- keeps credentials and full config contents outside the plugin
- scopes ad reads, drafts, and operations to configured ad roots
- defaults drafts to inactive and blocks scoped publish for inactive ads
- adds approval prompts, confirm flags, output caps, and redaction
- includes browser status/config/check helpers for browser settings
