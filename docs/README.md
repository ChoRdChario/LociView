# Documentation authority index

Use this index to select the contract relevant to a task. It is not an implementation
log. [Current work](../tasks/todo.md) and [feature inventory](../tasks/implementation-inventory.md)
record executed evidence and connections; do not infer those from a document title.

While LociView is pre-release, reopening current browser data in an earlier
development build is outside acceptance. Opening real legacy files, preserving
existing data in the current build, and protecting pending offline writes retain
their accepted contracts.

## Purpose-specific authority

The [scene-specific placement contract](specs/08e-scene-model-placement.md) defines how one scene can replace a model or correct a pin while its shared caption and photographs remain available in other scenes.

| Question | Read |
|---|---|
| How to work, verify and push | [AGENTS.md](../AGENTS.md) |
| Where code lives | [PROJECT_MAP.md](../PROJECT_MAP.md) |
| What currently works / remains | [todo](../tasks/todo.md), [inventory](../tasks/implementation-inventory.md), then code/tests |
| Dedicated Chromium regression setup and evidence scope | [Browser tests](browser-testing.md) |
| Current AAA-quality UI/UX review and control/function inventory | [Design review](ui-design-review.md), including the2026-10-31 R1–R10 repair groups; todo distinguishes approved repairs/executed checks from proposed quality acceptance. No aggregate quality pass |
| Approved workspace layout, states and concise wording | [Workspace design](ui-workspace-design.md), including the2026-10-31 actual-use record/camera revision. [Interactive reference](mockups/loci-workspace.html) is the earlier presentation-only proposal. Product implementation/checks are in todo; device acceptance remains separate |
| Frozen legacy-v1 wire compatibility | [02-data-format.md](02-data-format.md) and golden fixtures |
| Accepted architecture / reconsideration | [ADR-0001](adr/0001-v2-foundation.md), [ADR-0002](adr/0002-project-scenes-and-continuing-team-history.md) |
| Product, privacy and media boundaries | [specification 00](specs/00-product-contract.md) |
| Frames, revisions, picking and rendering | [specification 01](specs/01-domain-rendering.md) |
| Approved ordinary-point file workflow | [01a companion](specs/01a-point-project-scene-proposal.md); exact source/presentation package approved 2026-10-27; implementation/evidence in todo, not adopted |
| Point/GS requirements and renderer evaluation | [Revised 01b](specs/01b-gs-proxy-project-scene-proposal.md); limited GSL1.4.3 qualification observations in§7, subsequent compatible186 bridge in07j. [01c GS/Proxy contract](specs/01c-gs-sh4-proxy-workflow-proposal.md) owns the exact approved source/display companions and limited nondefault workflow. [01d](specs/01d-gs-file-backed-source.md) refines internal File/Blob ownership without changing limits/profile/publication. Current evidence is in todo; no general adoption |
| Compatible Three display transition | [Approved07j](specs/07j-three-186-compatibility-proposal.md); actual0.180 proof/math and old records remain;0.186 display is checked through neutral values. PO explicitly approved ordinary-viewer recovery in§7.1; current checks and remaining acceptance are in [todo](../tasks/todo.md). Not adopted/released |
| Storage, journal, Native package and migration boundaries | [specification 02](specs/02-storage-package-migration.md) |
| Adoption, device/performance and release gates | [specification 03](specs/03-gates-and-delivery.md), [G0 coverage](g0/g0-coverage-map.md) |
| Private iPhone Safari test delivery | [specification 12](specs/12-private-iphone-preview-delivery.md) |
| Candidate CSP and third-party notices | [13](specs/13-candidate-delivery-security.md), bounded Desktop/offline/private-preview delivery; no deployment or license adoption |
| Approved PC startup and offline preparation | [09](specs/09-desktop-offline-candidate-proposal.md), including PO-approved§9/§9.1: one PC app for connected/offline startup, initial app-only automatic preparation and safe update/repair/removal in Settings; §10 same-build/SRI boot-resource repair approved2026-11-06, bounded implementation/automated checks completed. Internal artifact/legacy boundaries and saved data retained. Evidence in todo; no origin migration, old-viewer offline or release credit |
| LociMyu → Native conversion | [specification 04](specs/04-locimyu-conversion.md) |
| Project/Scene team work and TEAM-FLOW-01 | [specification 05](specs/05-project-scene-team-workflow.md), especially §§7.5, 12.6, 13.2 |
| Approved first backup opening when the original Project is absent | [First-backup companion](specs/06a-first-backup-open-proposal.md); exact absent predecessor/P2/S2 recovery implemented and Node-verified in bounded validation; not adopted |
| Approved text preview before first restoration initialization | [06g companion](specs/06g-first-restore-caption-preview-proposal.md); implemented and automatically verified in the bounded PC candidate, including touch, first offline restoration and real Ki-84/500k SH4. Input-verified readonly text has a distinct lifetime; editing, saving, Selection and recovery fences remain. Exact evidence, performance qualifications and pending physical Safari acceptance belong in todo; no aggregate adoption or release |
| Approved frozen-v1 exact material-address conversion | [07i companion](specs/07i-frozen-v1-material-proposal.md); exact decoded address → unique base slot, disabled chroma values only in source/explanation, recipe6/IDs ratified 2026-10-16; bounded implementation/checks in todo, not adopted |
| Workspace, Contribution, backup, review, clean copy | [specification 06](specs/06-project-package-wire.md), especially §§8, 11–12 and section-local status |
| GS preparation and temporary output cleanup | [implementation supplement10](specs/10-gs-loading-and-output-attempt-cleanup.md); exact full-quality cooperative checking and unacknowledged attempts only. Evidence and remaining progressive-rendering work in todo |
| Approved restored-generation reads and save presentation | [06e](specs/06e-selected-generation-output-read-proposal.md); §§1–5 approved2026-11-08; §§7–8 approved2026-11-09 add one normal public Session read and same-command fresh-Backup history display. Adoption follows closing audit; old history is rediscovered on the next full inquiry. §9 records ordinary diagnostics, early readonly display, input and cooperative-check cleanup without adding an inspection exception. §9.1 and the PO-approved2026-11-10 §10 receipt-read evaluation did not establish elapsed benefit and were not adopted. [06f](specs/06f-opfs-parent-lookup-proposal.md) is approved2026-11-10; its bounded native parent-location hint is implemented and Windows-qualified2026-11-11. Write/readback/publication/recovery and fresh download checks remain separate. Measured scope, executed qualification and remaining work belong to todo |
| Direct Review editing-copy initialization | [Approved06h](specs/06h-direct-review-copy-proposal.md) replaces new private parent/child ZIP copies with one original and fixed actual metadata; old pending jobs retain recovery. Current implementation and measured acceptance are in todo. |
| Bounded ordinary-backup verification | [Approved06i](specs/06i-manual-backup-body-verification-proposal.md) connects ordinary Backup's named presence/size preparation after matched elapsed/fault evidence; generation, independent saved-file inspection and strict default capture/restore retain full verification. Todo owns measurements, current checks and remaining work; no aggregate adoption or release credit. |
| Streaming SHA-256 evaluation —not connected | PO2026-11-10 approved [Evaluation11](specs/11-streaming-sha256-evaluation-proposal.md). The three caller combinations were evaluated, but the real Ki-84/SH4 no-regression gate was not established. Both Native callers and the existing dependency tree remain; todo owns measurements and the next work. Full bytes/CRC/checks/fences and current formats remain required |
| One-time Native/v1/LociMyu conversion and cutover | [specification 07](specs/07-project-scene-migration.md); continued old-format updates were withdrawn by PO 2026-09-14; initial mapping/compatibility remains to be closed |
| Approved Native Point/GS/Proxy conversion | [07k companion](specs/07k-native-point-gs-proxy-conversion-proposal.md); two exact additive profiles, recipe7 and Desktop bounded original handling approved2026-10-28; implementation/checks in todo, not adoption |
| Approved fresh/Native Mesh and Proxy formats | [07l companion](specs/07l-mesh-import-conversion-proposal.md); grouped STL/Mesh PLY/OBJ/self-contained glTF profiles, recipe8 and unit/display/material decisions approved2026-10-28; implementation/checks in todo, not adoption |
| Approved opaque source-material conversion | [07m companion](specs/07m-opaque-source-material-conversion-proposal.md); originally unlit/double-sided opaque Mesh in Native/v1/LociMyu, additive recipes9/7/5 approved2026-10-28. Exact bounded workflow is implemented/verified in todo, not adopted; MASK/BLEND/active chroma and fractional opacity remain separate |
| Approved standard alpha/chroma material workflow | [07n companion](specs/07n-standard-alpha-chroma-conversion.md); PO2026-10-28 approved normalized new-format operations, source/default explanations and preserved originals/old data. New recipes10/8/6, typed edits/files/recovery and smooth-display redirect are one unit; implementation/checks in todo. G1-D smooth composition remains gated |
| Approved PC smooth-composition evaluation | [01f companion](specs/01f-desktop-smooth-composition-evaluation.md); PO2026-10-28 approved a separate read-only PC WBOIT evaluation before the base-renderer prerequisite and conditional continuation. G1-D qualification, product activation and smooth-pick rules remain separate |
| Approved PC smooth display and internal resolution | [01g companion](specs/01g-desktop-smooth-display-proposal.md); PO approved automatic internal-resolution limits, an additive viewport-local compositor policy and01e-only connection exception. Desktop-only owned Mesh/GS composition and shared target budget are connected; todo owns executed checks and remaining acceptance. Source/semantic profiles, map1 guards, picking and adoption/release gates remain |
| Proposed completed-copy validation timing | [01h proposal](specs/01h-completed-import-validation-lifetime-proposal.md); PROPOSED, not approved or implemented. Would defer same-length corruption detection inside completed private import ZIPs until full opening/recovery checks; current01e/06 fresh-inspection contracts remain authoritative |
| PC high-resolution loading and resource ownership | [Accepted01i direction](specs/01i-high-resolution-pc-workflow-proposal.md), including §7.0 coarse-pointer photo/3D residency. Sequential import, real thumbnails, active originals and hidden-resource release are connected. Executed scope, file/cold-offline evidence and physical Safari limitations are recorded in todo; no general capacity/release guarantee. |
| Approved staging readonly audit scope | [06b](specs/06b-staging-read-operations-proposal.md); §§1–5 accepted2026-11-01, implementation/checks in todo. Only named staging pure reads may use operation-owned callbacks; strict write/publication/selection/recovery checks remain. §6.1's two Review inspection changes were separately approved2026-11-04. General payload sharing in§6 remains unapproved/unimplemented; the exact single-outputReady§6.2 was separately approved2026-11-06, bounded implementation/automated checks completed. |
| Approved bounded staging content-receipt inspection | [06c](specs/06c-staging-content-inspection-proposal.md); only the existing readonly content hook is implemented in the bounded PC candidate. Exact measured scope, integrity and final checks are in todo; no general Session/model/media/write grouping, performance guarantee or release. |
| Scene ZIP addition into an existing Project | [Accepted06d](specs/06d-scene-append-proposal.md); matching units, fresh records and the local append transaction approved. Implementation evidence is in todo. |
| Approved bounded Native material conversion | [Appearance companion](specs/07a-native-appearance-conversion-proposal.md); recipe-2/profile/subset approved 2026-10-15; implementation/evidence remain in todo |
| Approved first frozen-v1 → ProjectScene conversion | [v1 companion](specs/07b-frozen-v1-conversion-proposal.md); exact bounded recipe/subset approved 2026-10-15; implementation/evidence remain in todo |
| Approved first LociMyu → ProjectScene conversion | [LociMyu companion](specs/07c-locimyu-project-scene-conversion-proposal.md); exact recipe/subset approved 2026-10-15; implementation/evidence remain in todo |
| Approved unique extension-only LociMyu image links | [07o image companion](specs/07o-locimyu-image-extension-link-proposal.md); PO2026-11-02 approved recipe7 for separate new conversions; old recipes/Projects and HEIC limits remain unchanged. Implementation/evidence in todo; not adopted |
| Approved JPEG photos and embedded textures extension | [JPEG companion](specs/07d-jpeg-project-scene-proposal.md); two additive profiles/four recipes approved 2026-10-15; bounded implementation/evidence in todo, not adopted |
| Approved WebP/GIF photo extension | [WebP/GIF companion](specs/07e-webp-gif-project-scene-proposal.md); four additive recipes and existing raw-image display approved 2026-10-15; implementation/evidence in todo, not adopted |
| Approved frozen-v1 explicit default-View extension | [Default-View companion](specs/07f-frozen-v1-default-view-proposal.md); exact recipe-4 approved 2026-10-16; bounded implementation/evidence in todo, not adopted |
| Approved frozen-v1 model placement extension | [Placement companion](specs/07g-frozen-v1-placement-proposal.md); exact additive recipe-5 and saved-offset compatibility approved 2026-10-16; implementation/evidence in todo, not adopted |
| Approved LociMyu Scene material extension | [Material companion](specs/07h-locimyu-material-proposal.md); exact recipe-4/Scene-slot identity and disabled-chroma source-only limit approved 2026-10-16; bounded implementation/evidence in todo, not adopted |
| UI intent, writing, visual tone and interaction | [UI product guidelines](ui-product-guidelines.md); [UI task mapping](../tasks/uiux-handoff.md) for historical audit evidence |
| Daily Scene/Caption organization, action Undo, tags, settings, alignment, media and ordinary Point replacement | [Specification08](specs/08-daily-authoring-workflow.md); grouped implementation/native media and the subsequent Undo/same01a replacement continuation authorized2026-10-29, independently reviewed finite commands over existing records. Exact checks and device limits are in todo |
| Caption autosave, immediate preview and interrupted saving | [08d](specs/08d-caption-autosave-workflow-proposal.md), implementation authorized2026-11-19, and separately approved [06k](specs/06k-autosave-interruption-admission-proposal.md). UI-only serial drain/preview, existing typed commands, sealed unprepared part and finite restored attachment recovery. Todo owns executed qualification; torn controls and physical iPhone remain separate. |
| Start-only local-edit interruption resolution | [Approved06j](specs/06j-interrupted-local-edit-resolution-proposal.md); PO2026-11-19 approved the exact terminal state/root binding contract. Bounded original/restored implementation is development-checkpoint verified through PC/touch crash, file, offline and full code checks. Exact evidence and device limits belong in todo. No general repair/auto-discard or release permission |
| Local-edit recovery inspection evaluation | [06l](specs/06l-local-edit-recovery-inspection-proposal.md) is PO-approved for bounded evaluation and adoption only after elapsed benefit and safety pass. Three independent pure eligibility inspections retain strict opening/closing audits and full physical data checks; closure writes, readback and normal strict reopening remain outside. Todo owns executed evidence and the connection decision; this approval alone is not a performance or release claim. |
| Staging content-receipt write evaluation | [06m](specs/06m-content-receipt-write-operation-proposal.md) was evaluated and withdrawn: focused safety checks passed, but normal elapsed-time evidence did not meet its adoption condition. No receipt-wide write-audit scope remains connected; todo owns measurements and final checks. |
| HEIC rights and alternatives without a bundled decoder | [2026-10-30 investigation](heic-rights-and-workflow-review.md); separates LGPL distribution and patent questions, external export/paste/screenshot/native-generated display images, and current versus proposed package behavior. Research only; does not lift02§29.2 or expand08 native-only admission |
| Approved GS body replacement and former Proxy relationship | [08a companion](specs/08a-gs-body-replacement-proposal.md); PO approved2026-10-29 after independent review. Exact01c new GS revisions start without a Proxy; old bodies/history remain and surfaces are explicitly reselected. Current implementation and executed evidence are in todo |
| Bounded ProjectScene editor-name workflow and old-reader boundary | [08b companion](specs/08b-shared-editor-name-policy-proposal.md); PO approved the technical design and grouped implementation2026-10-29, including explicit old-reader refusal. Connected message/capture/retry and purpose-specific privacy preserve schema/map1/map2/root/proof. Todo owns executed scope and remaining gates; existing private browser names are not silently shared |
| Local HEIC original and portable display | [08c companion](specs/08c-portable-heic-display.md); PO approved proceeding with original-plus-once-generated-display2026-10-30. Exact descriptor, dual-body validation, five-purpose closure and required-reader design passed independent review; the bounded ProjectScene/PC workflow is implemented and verified, with exact results and remaining device gates in todo. No bundled codec, external conversion or offline-shell adoption |
| Ownership, license or sponsorship | [licensing](licensing-and-ownership.md), [sponsorship](sponsorship-policy.md); direction is not adoption or a license grant |

The [approved01e Desktop candidate](specs/01e-desktop-large-gs-workflow.md) groups
large-SH4 capacity/residency/ordinary-root integration. `src/projectScene` owns the
production composition; `project-scene-desktop` selects the static candidate at
build time. Historical validation storage continues in place; default normal
builds and their PWA retain their own route. Actual implementation/evidence is in todo.
Its PO-approved§9 connects early verified Caption reading/search, progressive model
presentation and local loading/retry UI. Canonical preparation and existing
Session/file/restore fences remain separate from GPU readiness; no provisional
ZIP preview or partial-SH loading is introduced.

An accepted ADR constrains implementation immediately. A proposal is not approval;
approved direction is not technology adoption; code is not device/offline acceptance.
If code/tests and an applicable contract conflict, record the discrepancy rather
than silently changing the contract. Historical titles/anchors in specifications
may be retained intentionally: read their status amendments before inferring a wait.

## Current implementation distinction

- Ordinary legacy v1, bounded Native, synthetic Scene hosts and bounded validation
  of admitted GLB, 01a XYZ/RGB ASCII PLY,01c SH0–4 GS and photos are different evidence lanes.
  Do not transfer acceptance between them.
- Specification 02 contains implemented bounded Native sections alongside general
  v2 boundaries. Specification 04 has bounded Native conversion acceptance.
- Specification 05 has bounded core/metadata/UI and real-file validation connections.
  This is not ordinary-app adoption or the complete practical-team result.
- Specification 06 permits isolated implementation before general adoption (§11).
  Five-purpose file connections and remaining handoffs are recorded in inventory;
  exact checks/worktree status are in todo. Selected-Scene review/edit-copy policy
  is approved in §12.6. A clean writer alone does not supply omitted review
  relations or approve all profiles; inventory distinguishes explicit handoff
  connection from ordinary-home/device adoption.
- Specification 07 records the approved one-time cutover and reduced initial
  conversion plan. Its former bridge/§11 proposal is superseded, not a pending
  approval request. Earlier portable-identity or synthetic evidence is not an
  implemented converter. New-format continuing teamwork remains required.

## Legacy documents and history

`00-design-philosophy.md` gives enduring principles with v1 examples.
`01-vision-requirements.md`, `04-formats-rendering.md`, `05-ui-ux.md`,
`06-device-offline.md`, `08-ios-test-guide.md` and `09-locimyu-migration.md`
are legacy baselines/runbooks, not new team-workflow guarantees.
`03-architecture.md` contains implementation drift; `07-roadmap.md` is superseded.
Use [specification index](specs/README.md) for contracts and local section status.

Completed checkpoint details are retained in the
[October records](history/development-through-2026-10-27/README.md), which link to
earlier history. Current status and next work remain in todo.
Open only the record needed for a concrete compatibility or evidence question.

The 2026-09-14 working-guidance cleanup follows OpenAI's
[Astra skills/instructions guidance](https://learn.chatgpt.com/blog/rethinking-skills-and-prompts-for-gpt-6-astra)
and [model guidance](https://developers.openai.com/api/docs/guides/latest-model).
These inform development procedure, not LociView's product contracts or acceptance.
