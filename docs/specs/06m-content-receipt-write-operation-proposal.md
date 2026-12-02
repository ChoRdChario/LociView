# 06m: One owned write operation for one new content receipt

**EVALUATED AND WITHDRAWN 2026-12-02 — NOT ADOPTED.** The Product
Owner approved this bounded evaluation after independent review. The candidate
passed its focused safety checks, but the normal PC comparison did not establish
a benefit beyond observed run variability. Its implementation and dedicated tests
were removed; the verified default-fence repair remains. The ordinary contract
is unchanged. The proposal below is retained as evaluation evidence, not an active
permission to combine receipt-wide audits.

## 1. Observed user outcome and scope

A first Ki-84 restore on the fixed Desktop candidate spends substantially more time
creating content-verification receipts than writing its unchanged model/photo bodies.
The current diagnostic runs retain the original bytes and successfully save/reopen.
Timing evidence and the comparable 500k SH4 run belong to `tasks/todo.md`; diagnostic
elapsed time is not a device-performance promise or proof of improvement.

This proposal targets only `PersistentContentVerifier` creating one new local
content receipt, reached only inside `BackupRestoreJob.openStaging`, for both existing-project
replacement (`prepared-1`) and first restoration (`prepared-2`). Direct review-copy
initialization uses the ordinary original-root workspace and is excluded. It does not batch several receipts or alter original
input inspection, body writes, journal writes, publication or recovery.

## 2. Existing and proposed boundary

Today `writeReceipt` checks absence, writes the canonical receipt and reads it back.
The generation workspace additionally audits its owner/restore-control state around
each underlying public I/O, including the independent size and content openings.
For one absent receipt, this repeats the same management checks around four I/O
calls. Input/executor/inventory checks outside `writeReceipt` remain separate.

Proposed: bind **one expected receipt path and canonical value** to an exclusive,
non-reentrant operation. Audit the original workspace, restoration job, generation,
selection/publication state and mutation authority freshly before and after this
operation. Inside it, retain the same absence/read, write, independent size/content
readback and exact-byte comparison in the same order, with fresh file openings.
Only their repeated management audits are shared within this single operation.
The end audit must pass before any completion marker, returned witness or UI success
can consume the result. A matching existing receipt is a no-write success only
after that same closing audit; conflicts, malformed receipts and every failure
also run the closing audit before returning or throwing. Even an inner failure must drain owned writes and finish
the closing audit; closing ownership refusal takes priority.

This changes the detection time for an external modification of the management
state: it may be detected at the operation end instead of the next individual I/O.
It does not promise detection of an external change-and-revert (ABA) entirely between
audits. A rejected operation may leave the new receipt in the old unpublished
workspace; existing strict recovery decides whether it is reusable. No old file is
overwritten or deleted to conceal a failed operation.

## 3. Authority and non-expansion

- Keep the active `MetadataProjectSession` command and its existing root write lease.
  No direct UI storage, alternate Session authority or runtime dependency.
- The new internal capability exists only while a `stagingReadOwner` is active
  in `BackupRestoreJob.openStaging`, and expires on its existing dispose path.
  Never register it on `openValidationGeneration(create=true)` or a selected
  ordinary workspace. General `writeReceipt`, ordinary editing,
  sharing/output, other metadata or package receipts keep their current behavior.
- Use one closed non-reentrant write primitive, registered privately by workspace
  identity. Accept only a path, fixed canonical value and checked limits; return
  `Promise<void>`. Do not expose a callback, derived FS, stream or read/write port.
  Do not expand `StagingReadConsumer`, `withMetadataRead` or general `writeReceipt`.
- Capture the expected path and canonical bytes before the first await. Validate
  the generation namespace and exactly `metadataPath(fs, evidence/)` plus 64 lower
  hex digits and `.json`; check metadata limits and canonical UTF-8 byte budget
  synchronously. Do not accept supplied verified flags or arbitrary functions.
- Allow reads only of that exact receipt and writing only the same canonical value
  once when it is absent. Keep creation assertions; an existing conflicting or
  torn receipt is an error, never overwrite permission.
- Require the active `underWriteLease` identity, not merely an editable workspace.
  Check live staging owner (including abort), generation, lease, editable state and
  workspace write authority before and after each awaited step. Wrap the actual
  write in `beginWorkspaceWrite()` and always finish it so release/dispose waits
  remain correct.
- Always supply `creation.assertOwned()` to `writeText`; it synchronously checks
  disposed state, staging owner/abort, active lease and write authority, including
  creation and cleanup callbacks. Keep the operation live until the single owned
  write/cleanup settles, then close the audit and expire in `finally`. An in-flight
  flag rejects concurrent or nested entry; no child operations can be launched.
- Entry and exit each execute one fresh strict `pending(true)` observation plus
  owner/lease/authority checks. Do not use `checkWrite()` in a way that performs
  duplicate adjacent audits when no writable assertion intervenes. That existing
  duplication is a separate maintenance investigation, not permission for this
  wider receipt scope.
- Keep strict rather than ordinary-selected control checks for staging. There is
  no management-state cache across receipts, commands, writes or restarts.
- Keep all original bytes, full-body SHA checks, content/executor checks, receipt
  readback, Journal order, publication audits and interrupted recovery unchanged.
  Input budgets, quality and memory policy remain unchanged.

Implementation ports: `persistence.ts` owns the private workspace registration and
captures the current `activeLeases` identity for `writeContentReceipt`. The
unregistered path delegates to the unchanged `writeReceipt`. `generationScope.ts`
registers only within its existing `stagingReadOwner` branch, closing over the
unwrapped root, namespace, disposed state and owner. `contentEvidence.ts` changes
only its receipt-write call. No new package/UI port or dependency is introduced.
The receipt reader may accept its existing two-method read interface instead of
the whole filesystem; that private reader never escapes the closed operation.

Keep the registration after disposal so a retired capability cannot fall back to
the ordinary writer. Reject reentry before the operation's `try/finally`; a second
caller must not clear the first caller's active flag. The closing management audit
is attempted even if the synchronous owner/lease checks or the inner operation
fail, and completion requires both the fresh management observation and live
ownership. Scope disposal drains its owned in-flight operation before disposing
the database connection; it does not acknowledge or reuse a retired result.

## 4. Acceptance before connecting

Reuse existing persistence/content-evidence/restore/review-copy tests. Demonstrate:

1. Correct new receipt and exact matching existing receipt; reject conflicting,
   malformed, truncated, missing or mismatching readback.
2. Owner/selection/job/control changes before entry, during absence/read/write and
   before exit are refused before result adoption. No publication or unrelated
   path write is permitted. Preserve strict recovery's full reads after restart.
3. Input mutation, capability reuse/nesting/escape, write rejection, close/read
   failure and loss of mutation authority cannot acknowledge success. Drain owned
   I/O and keep original failure evidence.
4. Interrupt before writing, after writing and before closing audit. Reopen the
   same original input safely with no duplicate record, body or accepted receipt;
   corrupt management state remains a repair/refusal condition.
5. Same Ki-84 and 500k SH4, PC and touch, fixed browser/viewport/profile and input
   hashes. Include both staging restore kinds; direct GS review-copy is only an
   unchanged negative-control/regression route. Measure diagnosis separately from three normal runs each before/after.
   Freeze the before build after the existing-contract default write-fence repair
   (specification 06) has landed. Do not attribute that repair's independent
   reduction to this proposal; the receipt's remaining audit comparison is 8 to 2.
   Compare restore/copy ready and real camera operation, not only fewer calls.
   Check full output/original hashes, edits and a real browser cold restart.

Use an OPFS-equivalent test double that actually calls `creation.assertOwned()`
and refuses an existing file; MemoryFS ignoring that argument is not proof of
creation safety. Finish focused faults, independent diff review and the required
`check:checkpoint` at the connected boundary.

Adopt only if Ki-84 normal PC and touch median editing-ready and real-camera times
improve beyond the observed run variability. Overlapping ranges alone or fewer
checks do not establish a benefit. GS is a no-regression/original-integrity check,
not a claimed speed improvement. Otherwise withdraw this candidate and retain the existing implementation. Physical iPhone Safari remains
separate; no distribution, platform acceptance or numerical guarantee is added.

## 5. Decision and adoption boundary

The previous specification 06 and 06e allow scoped reads and specific text/tag
transaction phases, not this staging content-receipt write operation. On
2026-12-02 the Product Owner explicitly approved evaluation of the delayed
management-change detection above, with adoption only after measured benefit and
safety are confirmed. Independent design review preceded that decision. The
default-fence repair is the separate existing-contract baseline. Evaluation does
not authorize unrelated I/O aggregation, release or private deployment.

## 6. Evaluation decision

The independent implementation review found no blocker. Focused tests covered
new/matching/conflicting receipts, fresh independent readback, ownership and lease
loss, non-reentrancy, disposal drain, and interrupted restoration before/after the
receipt write. These safety results did not substitute for elapsed-time acceptance.

The fixed default-fence baseline and candidate were compared in alternating order
using the same Ki-84 backup and dedicated PC/touch browser profiles. All three PC
pairs favored the candidate, but their differences and the median change were
smaller than the observed between-run variation. Unchanged output/cold stages also
varied, and other host CPU activity remained present. This does not prove absence
of an effect; it fails to establish the benefit required by section 4.

The candidate was therefore withdrawn without expanding to other I/O or claiming
GS, physical Safari or distribution acceptance. Its fixed build, patch and failure
evidence are retained privately. `tasks/todo.md` owns the completed measurements
and final verification. The final product/test tree is the already verified baseline;
unchanged checks are reused only after that identity is established.
