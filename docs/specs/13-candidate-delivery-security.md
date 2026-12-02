# 13 — Candidate delivery security and notices

Status: candidate implementation independently reviewed, 2026-12-02.
Executed checks and remaining acceptance are tracked in [the current task record](../../tasks/todo.md).
Distribution evidence in §5 and physical Safari acceptance remain open.
Concretizes the strict-CSP direction in [historical architecture §5](../03-architecture.md) for the existing Desktop,
PC-offline and filtered private iPhone candidates. This is not a new public
entry, license adoption, deployment or device-support decision.

## 1. Scope and boundaries

- Preserve all existing input, display, edit, save, recovery and file contracts.
- Apply the policy only to `project-scene-desktop` and `project-scene-offline`;
  the private iPhone folder is a byte-checked subset of the Desktop output.
  Normal, harness and validation builds retain their existing behavior.
- Do not ship source maps in these two candidate builds. Keep the private
  preview's exact-role allowlist, symlink rejection and copy hash checks.
- No runtime CDN, new dependency, telemetry, COOP/COEP or storage change.

## 2. Content Security Policy

Insert the following enforcing meta immediately after charset, before scripts,
styles and preloads:

```text
default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; script-src-attr 'none'; style-src 'self'; style-src-attr 'none'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' data: blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; manifest-src 'self'
```

`wasm-unsafe-eval` permits the existing Automerge/GS WASM, not JavaScript string
evaluation. Blob workers serve the existing GS runtimes. Image and fetch blob/data
URLs serve local model images, self-contained glTF data and embedded WASM; media uses local blob URLs.
No external HTTPS wildcard, inline scripts/styles or JavaScript `unsafe-eval`.
Existing CSSOM property updates remain available for pins, windows and gizmos.
Replace retained legacy UI `style` attributes with CSSOM color properties or
`hidden`, preserving their behavior without an inline-style exception.
The installed cbor-x 1.6.6 also probes eval at startup. Candidate builds use
its published `index-no-eval` entry, which selects the same non-eval decoder
fallback directly. Keep the installed version and CBOR data contract unchanged;
verify the existing real save/restore flow under this entry.

For the existing Netlify candidate configuration, set the same CSP on HTTP
responses and add `frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`
and `Referrer-Policy: no-referrer` for all response paths, including JS and
notice files. Verify MIME types when hosting is next updated. Keep authentication and deploy branches
unchanged. Configuration is not evidence of deployment.

Meta cannot enforce frame ancestors or a separately fetched Service Worker's
internal policy. Local static delivery therefore proves document policy only;
host-level framing/worker protection requires the configured HTTP responses.
Do not advertise those protections on arbitrary hosts or file URLs.

Spark's legacy PLY parser probes JavaScript eval and has a safe fallback. Keep
eval blocked; confirm that exact probe and the fallback separately from other,
unexpected violations. Do not suppress all script-policy errors.

## 3. Notices

At build time, use actual Rollup chunk module ownership to collect distributed
npm packages. Match the reviewed installed package versions and notice paths,
and fail on an unknown package/version or missing notice. Generate one
deterministic `third-party/THIRD_PARTY_NOTICES.txt` with full license texts.
Preserve the existing GSL LICENSE, NOTICE and THIRD_PARTY_LICENSES files and
include their complete contents in the combined text. Explicitly label this
as third-party material, not a license grant for LociView itself.

The separate offline worker contains Workbox core/precaching/routing/strategies
7.4.1; include and validate those notices before precache generation. Notice
files are ordinary precached app resources, with the same integrity checks.
Validate the separate worker's actual module set against this declared set;
an additional package fails its build instead of silently lacking a notice.
Expose the combined text through the existing workspace Help, without adding a
settings screen. Add exactly this notice role to the private preview allowlist.
Home and standalone Review also receive a quiet notice link; opening it in a
separate tab must preserve the current work. Resolve it against the build base.
The display-only `ui/projectScene/thirdPartyNotice` helper may be imported by
the existing ProjectWorkspace, validation home and Review composition. It has
no storage/Session ports, loads no project data and is absent from other modes.

Spark 2.1.0's embedded fflate is 0.8.2, verified against the published source
by SHA-256 `8cc1f687e0159e977addb6b85e274dbd11e622cf151f4fcb7b85d49622ea43e7`.
Its MIT text credits Arjun Barrett, 2023. It is not the independently installed
fflate version. Keep this fixed provenance and its notice locally; builds do
not fetch license data. GSL's supplied embedded notices are retained verbatim.
This establishes notices for identified bundled packages, not a legal assurance
that every internal Rust/WASM dependency has independently been enumerated.

## 4. Acceptance

1. Inspect all three final folders: meta precedes executable resources, exact
   policy, combined/full notices (including WASM owners), no maps or dangling
   app-generated sourceMappingURL/private source, preview byte identity. Keep each build's
   package set separate (Spark in Desktop, Workbox in Offline).
2. Existing PC/touch sample → text/photo → save → independent reopen, GS workers,
   media and retained legacy Desktop routes work under the policy. Monitor
   unexpected `securitypolicyviolation` events; only the Native Spark eval
   probe may be refused, followed by successful PLY fallback. Ordinary/GSL
   paths have no violations. Existing preventDefault forms still submit.
3. Deliberate inline script/event handler/eval, foreign script/fetch/worker and
   iframe, inline style/attribute and base-URL attempts are blocked. Dynamic
   CSSOM layout still works.
4. Existing offline install/update/repair and cold browser/server-off reopening
   retain precache integrity and project data, including the Help notice link
   after server/browser shutdown and at a directory base. Do not count dev-server evidence.
5. Add only the missing real-DEFLATE false-size rejection regression to the
   existing ZIP suite. Existing importer and resource budgets are unchanged.
6. Fresh dependency audit, focused checks, checkpoint/HEIC isolation and
   independent final review. Compatible dependency fixes, if justified, remain
   a separate diff; no blind audit-fix downgrade or new dependency.

Physical Safari WASM/blob-worker behavior, memory and Files handling remain
device acceptance. General release and project-license decisions remain gated.

## 5. Upstream evidence still needed before distribution approval

Known notices can be improved without declaring the entire dependency inventory
complete. Automerge npm 3.4.1's resolved Rust dependency list was not available
from the matching release build; a different Rust crate's lock does not match
the distributed WASM and must not substitute for it. Its identifiable Apache-2.0
text_diff notice is included alongside the npm package's MIT text.

Spark 2.1.0's root/npm MIT indication differs from `license = "Proprietary"`
in its matching Rust workspace metadata. Preserve the supplied notices, but do
not resolve that upstream ambiguity as a new LociView policy or declare the
Desktop/private-iPhone artifact cleared for redistribution. Offline excludes
Spark; Automerge evidence remains relevant to all three candidates.

These are bounded distribution-evidence gaps, not findings that a particular
use is unlawful. Upstream clarification or matching build/license records are
required before an aggregate notice/distribution pass.

Upstream Spark worker strings retain debug source-map labels, but those maps
are not distributed. Do not rewrite vendor code merely to remove debug labels.
