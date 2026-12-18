# 12 — Private iPhone preview delivery

Status: ACCEPTED 2026-11-30 for the existing private Safari test site. This is
not a public release, a new product entry, or offline iPhone acceptance.

## User outcome and boundary

The Product Owner can open the same private HTTPS address in Safari after an
approved update without uploading a ZIP by hand. The app remains on
`lociview-iphone-private.netlify.app` so existing origin-owned Project data is
not moved to another site. GitHub stores the source and selects a verified
revision; Netlify builds and serves it. GitHub Pages and a cross-origin iframe
are outside this delivery path.

The existing `lociview-iphone-private` Netlify site must keep
team-login protection on **all** deploys, including immutable deploy URLs and
assets. Connecting its repository is a one-time owner action. The production
branch for this private site is `codex/iphone-preview`, not `g0-baseline` or
`main`. Only a checked, reviewed commit may advance that branch. A push to the
preview branch is authorization to update this private test site only; it does
not authorize Pages, a public site, App Store packaging, or a release.

## Build and acceptance

- Build the already-approved `project-scene-desktop` route at `/`. Preserve its
  root entry and existing save/recovery behavior. Do not add a new Vite mode,
  runtime network dependency, service worker, manifest, or separate Project
  storage origin for this preview.
- Copy only the static Desktop app files and bundled third-party notices plus
  the explicitly enabled private self-check below into
  `iphone-preview-dist`. Reject unexpected files and symbolic links. Exclude
  source maps, repository files, private fixtures, user archives, and build
  metadata from the published directory. The build fails closed if its input
  inventory changes unexpectedly.
- Before promoting a commit, run the repository's required final checks, the
  Linux CI preview build and isolation scan, and a
  browser flow against the exact filtered folder: sample open, record/photo,
  save, and independent reopen on PC and touch-sized Chromium. Inspect the
  published inventory and compare its bytes with the built Desktop files.
- After the first Git deployment, verify the Netlify deploy's source SHA and
  contents, the stable URL, team-login protection and anonymous rejection for
  the page, a JS asset and the immutable deploy URL. The Product Owner's
  physical Safari check remains separate; no Chromium result claims it.
- If the site loses protection, changes origin, serves an unreviewed source,
  includes forbidden files, or cannot be linked safely, stop promotion and keep
  the last working deploy. Do not switch to public GitHub Pages to work around
  the stop.

The public-release gates in specification 03 remain unchanged. The preview is
an access-controlled device test of the bounded Desktop route.

## Optional Safari self-check — approved 2026-12-15

The private preview packaging step may add a separate /safari-check/ page.
The app at / stays byte-identical to the filtered Desktop build. No product
entry, dependency, runtime flag, service worker or production asset imports
the check. The app-only packaging command must work with the check omitted.
No private archives, model data, scripts from outside the allowlist or remote
logging are included. The same access protection and restrictive CSP apply.

Only `npm run build:iphone-preview` opts into `--safari-check`. To remove it
from the private site, omit that option and rebuild. To verify locally, run
`npm run build:desktop` followed by `node scripts/prepare-iphone-preview.mjs`.
The packager replaces the output directory, so a previous check cannot linger.
Normal, Desktop and offline builds do not invoke this packaging step at all.

For a device check open `/safari-check/`, optionally select a backup, choose
one, three or eight photo round trips and start in a foreground tab. Use
the copy button to share the outcome intentionally. If the browser terminates,
revisit the same page to see the last saved step and remove a leftover check
copy. The report does not include the filename, project ID, pin ID or text.
Timing is per stage and includes the cost of changing views. A successful
check does not demonstrate a native Files download or measure peak memory.

- Opening the page shows the last local result. Only an explicit start may
  create a test project. Use the built-in sample or an explicitly selected
  local LociView backup with a visible pin and a photo. Never resume the
  ordinary project, overwrite the supplied file, or open another app route.
- Start the unchanged Desktop bundle only after isolating its browser storage
  in this document. Use a reserved OPFS directory, prefixed IndexedDB names,
  isolated UI preferences and an exclusive check lock. Fail closed if any
  isolation or byte-for-byte storage probe fails. Clean only reserved check
  data, including after an interrupted run. Ordinary save and recovery checks
  remain active. Never clear the site's data.
- Measure loading, 3D readiness, a pin and photo round trip, text autosave and
  verification after a real reload. Use the same project and pin for readback.
  An interrupted, hidden, incompatible or failed run must not be shown as
  passed. An intentional reload may only continue the current check once.
  Persist the last stage and timings locally without filenames, content or
  screenshots. Release any screen wake request when the check ends.
- Exercise the actual packaged page on PC and phone-sized browsers, verify
  ordinary data alongside it and repeat with failure and interruption. Results
  describe scripted in-page actions only. Native touches, iOS file dialogs,
  memory pressure and offline cold starts require separate evidence.

## One-copy check report

Check 9 can record the last observed restore substep in a foreground run that
was interrupted. Use only fixed event IDs and observed document time. Keep
the previous event IDs, row and report limits. A measurement callback is not
proof of success. No raw timing details or project fields may enter the log.
An absent observer must not change storage, navigation or the test outcome.
Test the packaged happy path, interrupted visit and report sanitization.

Copy one result from the explicit test, including after an interrupted visit.
The normal outcome and per-stage durations remain available. The copied
report adds only fixed observations from the real check controls: preparation
and restore progress, renderer/pins, photo return, save, handoff, and cleanup.
Already observed milestones are not written again by the polling loop. Optional
observations never start an action, authorize a handoff, or alter a refusal.
Summary duration is per stage. The execution trace separately records relative observed event time.
An intended, validated reload differs from a fresh page unable to resume. Missing
callbacks or an incomplete stage do not establish a browser crash or memory limit.
Copy uses only allowed labels and bounded scalars (no exact screen size, source
name, URL/query, identifiers, raw exceptions, or user content), also when clipboard
access fails and the same text is displayed for manual selection. No transmission
or second run is automatic.

Within the reserved OPFS parent, the app sees only a fresh, empty child bound
to the same nonce as its IDB names. An accepted same-run handoff must reopen that
specific child without creating it. Never mount the old shared parent or fall
back to any older child. The cleanup boundary stays the existing reserved
parent and reserved IDB prefix; a returned browser cleanup call is not a
forensic assertion that no stale handle or byte exists.

The single clipboard text contains a human summary followed by `実行ログ（JSON）`.
Schema `lociview.safari-check.trace/1` preserves the checker-emitted rows
`[document_seq, elapsed_ms, event_id, stage_id, value]`. IDs and their
dictionaries are versioned and must not be reordered. Elapsed milliseconds
accumulate observed document time; gaps between documents are not measured.
An accepted verify or cleanup handoff is different from a fresh external visit
or invalid ticket. Known failures keep only allowlisted codes from their
boundary, such as `restore-database-missing`. Old reports without a trace have
no fabricated rows or timestamps. A small local trace keeps the first eight
and newest 184 rows on overflow and reports the dropped count. The copier
revalidates fixed row shapes and scalars rather than serializing saved objects.
The same output is available for manual selection if the browser denies copy.

### Check 16 — Photo return

Record context loss as a terminal failure for the current run even if the
loading indicator clears or the browser later restores the context. During
3D waits, require an interactive pin before reporting a ready canvas. Do not
infer failure order from a list of milestone names. Retain chronological
event rows, old version identifiers, isolated cleanup and the mixed-build
guard. Verify loss during return and normal repeated photo trips.

### Check document binding

The check document must keep its storage and lock bindings in place through
asynchronous Desktop startup. Do not rely on a method override on a temporary
StorageManager wrapper. Before handing over an input, verify that Desktop
opened the per-run directory. Verify the same binding on intentional reload.
If binding or verification fails, stop the check. No fallback to the ordinary
root or filtering of restore errors is permitted. Test changing manager
references during startup, a rejected binding, preservation of ordinary data,
and the normal photo, save and reload journey.
