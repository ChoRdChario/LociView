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
- Copy only the static Desktop app files and bundled third-party notices into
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
