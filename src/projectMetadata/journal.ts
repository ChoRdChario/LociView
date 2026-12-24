import * as A from '@automerge/automerge/slim';
import { localEditorMessageMatches, inspectEditorMessage } from './editorAttribution';
import { readRequiredCapabilities, checkRequiredCapabilities, capabilityUnion, hasPortableMediaCapability, EDITOR_CAPABILITY, type ReaderCapabilities } from './requiredCapabilities';
import type { ProjectWorkspaceFS } from '../platform/fs';
import { cloneCanonicalValue, type JsonObject } from '../domain/values';
import { ProjectRecordFields } from '../domain/projectRecordFields';
import { checkedChanges, checkedProof, checkLimits, fail, type MetadataLimits, type MetadataProof } from './format';
import { ProjectMetadataSource } from './source';
import { digest, equalBytes, json, metadataPath, readInspectedBytes, readReceipt, technicalId, withBackupPhase, withFirstRestoreInput, withMetadataRead, writeReceipt } from './persistence';
import { initialWorkspaceChanges, planRemoteChanges } from './remote';
import { captureJournalRemote, checkJournalRemote, isPackageRemote, isContributionRemote, isBackupRestore, isBackupRestoreInput, validateJournalRemote, validateBackupRestore,
  remoteEvidenceBytes, remoteEvidenceDescriptors, remoteInputFromEvidence,
  type JournalRemoteProof, type JournalRemoteInput, type BackupRestoreInput } from './packageRemote';
import { assertContributionBaseInReceiver, frozenBaseSource } from '../projectPackage/contributionEvidence';
import { readManifestControl } from '../projectPackage/manifest';
import type { EvidenceRef } from '../projectPackage/contract';
import { readSceneAppend } from '../projectPackage/sceneAppend';
import { closedLocalReference, readUnpreparedLocalPart, validateClosedLocal, type ClosedLocalReceipt, type UnpreparedLocalPart } from './closedLocal';

export interface JournalStart {
  requiredCapabilities?: ReaderCapabilities;
  transactionId: string;
  predecessor: string | null;
  repositoryId: string;
  purpose: 'initialize' | 'localCommand' | 'remotePackageMerge' | 'importWorkspace' | 'restoreBackup' | 'importClean' | 'copyReview' | 'appendScene';
  sceneAppend?: EvidenceRef;
  reviewCopy?: EvidenceRef;
  proof: MetadataProof;
  baseHeads: string[];
}
interface Part { ordinal: number; expectedChangeHash: string; dependencies: string[]; byteLength: number; bytesSha256: string }
export interface PreparedJournal { start: JournalStart; changes: Part[]; exactChangeSetDigest: string; stagedBlobs?: JsonObject[]; remote?: JournalRemoteProof }
interface Durable { transactionId: string; exactChangeSetDigest: string }
export interface Publication extends Durable { heads: string[] }
export interface JournalEntry { start: JournalStart; prepared: PreparedJournal | null; durable: Durable | null; publication: Publication | null; closedLocal?: ClosedLocalReceipt }
export type PublishedJournalEntry = JournalEntry & { prepared: PreparedJournal; publication: Publication };
const editTransactionFiles = ['staging.json', 'blobsVerified.json', 'metadataDurable.json', 'published.json', 'changes/00000000.amchange'];
export type JournalCommandBase = Pick<JournalStart, 'transactionId' | 'repositoryId' | 'proof' | 'requiredCapabilities'>;
export interface JournalObservation {
  readonly entries: readonly JournalEntry[];
  readonly terminal: JournalEntry | undefined;
  readonly effectivePublication: PublishedJournalEntry | undefined;
  readonly pending: JournalEntry | undefined;
}
/** Consume the validated linear chain without confusing a closure with saved data. */
export function observeJournal(entries: readonly JournalEntry[]): JournalObservation {
  let terminal: JournalEntry | undefined, effectivePublication: PublishedJournalEntry | undefined, pending: JournalEntry | undefined;
  for (const entry of entries) {
    if (entry.publication) { terminal = entry; effectivePublication = entry as PublishedJournalEntry; }
    else if (entry.closedLocal) terminal = entry;
    else pending = entry;
  }
  return { entries, terminal, effectivePublication, pending };
}
/** Structural predecessor from the terminal, data capabilities from the publication. */
export function journalCommandBase(observation: JournalObservation): JournalCommandBase {
  const { terminal, effectivePublication } = observation;
  if (!terminal || !effectivePublication) return fail('journal-command-base');
  return { transactionId: terminal.start.transactionId, repositoryId: effectivePublication.start.repositoryId,
    proof: effectivePublication.start.proof, ...(effectivePublication.start.requiredCapabilities ? { requiredCapabilities: effectivePublication.start.requiredCapabilities } : {}) };
}
interface RestoredBasesBinding {
  schema: 'lociview-workspace-restored-bases-1'; transactionId: string;
  journal: { sha256: string; byteLength: number }; publication: { sha256: string; byteLength: number };
  exchangeBases: { sha256: string; byteLength: number };
}
const sorted = (s: readonly string[]) => [...s].sort();
async function seal(start: JournalStart, changes: Part[], stagedBlobs: readonly JsonObject[] = [], remote?: JournalRemoteProof): Promise<string> {
  if (start.purpose === 'initialize') return digest(new TextEncoder().encode(`lociview:private-initialization:jcs-v1\n${json({ start, changes })}`));
  // Exact 02 §8 local-command digest. Old receipts retain the empty-list digest.
  const value = { transactionId: start.transactionId,
    target: { identity: start.proof.identity, metadataEnvelope: start.proof.envelope }, purpose: start.purpose, stagedBlobs,
    metadataBatch: { kind: start.purpose, baseHeads: start.baseHeads, changes, ...(start.sceneAppend ? { sceneAppend: start.sceneAppend } : {}),
      ...(start.reviewCopy ? { reviewCopy: start.reviewCopy } : {}), ...(remote ?? {}) } };
  const version = remote && isPackageRemote(remote) ? 'v2' : 'v1';
  if (start.purpose === 'restoreBackup') return digest(new TextEncoder().encode(`lociview:v2:backup-restore:jcs-v1\n${json(value)}`));
  if (start.purpose === 'importClean') return digest(new TextEncoder().encode(`lociview:v2:clean-import:jcs-v1\n${json(value)}`));
  if (start.purpose === 'copyReview') return digest(new TextEncoder().encode(`lociview:v2:review-copy:jcs-v1\n${json(value)}`));
  return digest(new TextEncoder().encode(`lociview:v2:metadata-change-set:jcs-${version}\n${json(value)}`));
}
function heads(value: unknown): asserts value is string[] {
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string' || !/^[0-9a-f]{64}$/.test(v)) ||
    json(value) !== json(sorted([...new Set(value)]))) fail('journal-heads');
}
function validateStart(s: JournalStart, limits: MetadataLimits): void {
  if (!s || Object.keys(s).filter(k => k !== 'requiredCapabilities').sort().join(',') !==
    `baseHeads,predecessor,proof,purpose,repositoryId,${s.purpose === 'copyReview' ? 'reviewCopy,' : ''}${s.purpose === 'appendScene' ? 'sceneAppend,' : ''}transactionId`) fail('journal-start');
  if (s.purpose === 'appendScene' && (!s.sceneAppend || Object.keys(s.sceneAppend).sort().join(',') !== 'byteLength,sha256' ||
    !Number.isSafeInteger(s.sceneAppend.byteLength) || s.sceneAppend.byteLength <= 0 || s.sceneAppend.byteLength > limits.maxTotalBytes ||
    !/^[0-9a-f]{64}$/.test(s.sceneAppend.sha256))) fail('journal-scene-append');
  readRequiredCapabilities(s.requiredCapabilities);
  if (s.purpose === 'copyReview' && (!s.reviewCopy || Object.keys(s.reviewCopy).sort().join(',') !== 'byteLength,sha256' ||
    !Number.isSafeInteger(s.reviewCopy.byteLength) || s.reviewCopy.byteLength <= 0 || s.reviewCopy.byteLength > limits.maxTotalBytes ||
    !/^[0-9a-f]{64}$/.test(s.reviewCopy.sha256))) fail('journal-review-copy');
  technicalId(s.transactionId); technicalId(s.repositoryId); if (s.predecessor !== null) technicalId(s.predecessor);
  checkedProof(s.proof, limits); heads(s.baseHeads);
  if (s.purpose === 'initialize' || s.purpose === 'importWorkspace' || s.purpose === 'restoreBackup' || s.purpose === 'importClean' || s.purpose === 'copyReview') {
    if (s.predecessor !== null || s.baseHeads.length || s.repositoryId !== s.transactionId) fail('journal-initialize');
  } else if (!['localCommand', 'remotePackageMerge', 'appendScene'].includes(s.purpose) || s.predecessor === null || !s.baseHeads.length) fail('journal-purpose');
}

/** Only metadata leaves an inspection. In particular do not keep the archive
 * buffers or share mutable references with a candidate Session. */
export function destinationEvidence(restored: NonNullable<Awaited<ReturnType<TransactionJournal['readRestoredBases']>>>) {
  return structuredClone({
    entry: restored.entry, binding: restored.binding, original: restored.input.proof.source,
    proof: restored.source.proof, bodyRefs: restored.description.bodyRefs,
  });
}

/** Append-only private receipts. Incomplete receipt bytes are repair state, never rewritten silently. */
export class TransactionJournal {
  constructor(private readonly fs: ProjectWorkspaceFS, private readonly limits: MetadataLimits,
    private readonly firstRestoreLease?: object) {}
  path(tx: string, name: string) { return metadataPath(this.fs, `journal/${technicalId(tx)}/${name}`); }
  /** Confirmed tags are supplied only by the live Session that wrote and verified them. */
  async entries(confirmedEdits?: ReadonlyMap<string, PublishedJournalEntry>): Promise<JournalEntry[]> {
    const limits = checkLimits(this.limits);
    return withMetadataRead(this.fs, undefined, ({ fs }) => new TransactionJournal(fs, limits).entriesDirect(confirmedEdits), 'journal.entries');
  }

  private async entriesDirect(confirmedEdits?: ReadonlyMap<string, PublishedJournalEntry>): Promise<JournalEntry[]> {
    const prefix = metadataPath(this.fs, 'journal/'), paths = await this.fs.list(prefix);
    const filesByTransaction = new Map<string, string[]>();
    for (const path of paths) {
      const tail = path.slice(prefix.length);
      if (!/^[0-9a-f]{32}\/(staging\.json|blobsVerified\.json|metadataDurable\.json|published\.json|closedLocal\.json|source-metadata\.am|source-manifest\.(json|sha256)|source-protected-inventory\.json|source-exchange-bases\.json|changes\/[0-9]{8}\.amchange|wire-changes\/[0-9]{8}\.amchange|derived-target-metadata\.am|base-evidence\/[0-9a-f]{64})$/.test(tail)) fail('journal-path');
      const id = tail.slice(0, 32);
      const files = filesByTransaction.get(id);
      if (files) files.push(path);
      else filesByTransaction.set(id, [path]);
    }
    if (filesByTransaction.size > this.limits.maxChanges) fail('journal-count');
    for (const id of confirmedEdits?.keys() ?? []) if (!filesByTransaction.has(id)) fail('journal-tag-files-changed');
    const entries: JournalEntry[] = [];
    for (const [id, files] of filesByTransaction) {
      const known = confirmedEdits?.get(id);
      if (known) {
        if (files.length !== editTransactionFiles.length ||
          editTransactionFiles.some(name => !files.includes(this.path(id, name)))) fail('journal-tag-files-changed');
        entries.push(known);
        continue;
      }
      const start = await readReceipt<JournalStart>(this.fs, this.path(id, 'staging.json'), this.limits);
      if (!start || start.transactionId !== id) fail('journal-start-missing');
      validateStart(start!, this.limits);
      const prepared = await readReceipt<PreparedJournal>(this.fs, this.path(id, 'blobsVerified.json'), this.limits);
      if (prepared) await this.validatePrepared(start!, prepared);
      if (start!.purpose === 'appendScene') await this.validateSceneAppend(start!, prepared);
      if (prepared && (!prepared.remote || !isPackageRemote(prepared.remote)) &&
        files.some(path => path.startsWith(this.path(id, 'source-manifest.')))) fail('journal-source-kind');
      if (prepared) {
        const allowed = new Set(prepared.remote ? remoteEvidenceDescriptors(prepared.remote).map(([name]) => this.path(id, name)) : []);
        for (const path of files)
          if (/\/(source-|wire-changes\/|base-evidence\/|derived-target-)/.test(path) && !allowed.has(path)) fail('journal-source-kind');
      }
      const durable = await readReceipt<Durable>(this.fs, this.path(id, 'metadataDurable.json'), this.limits);
      const publication = await readReceipt<Publication>(this.fs, this.path(id, 'published.json'), this.limits);
      for (const receipt of [durable, publication]) if (receipt) {
        const keys = receipt === publication ? 'exactChangeSetDigest,heads,transactionId' : 'exactChangeSetDigest,transactionId';
        if (Object.keys(receipt).sort().join(',') !== keys || !prepared ||
          receipt.transactionId !== id || receipt.exactChangeSetDigest !== prepared.exactChangeSetDigest) fail('publication-receipt');
      }
      if (publication) {
        heads(publication.heads); if (!publication.heads.length || !durable) fail('publication-before-durable');
        if (prepared?.remote && json(publication.heads) !== json(prepared.remote.expectedFinalHeads)) fail('remote-publication-heads');
      }
      const closedLocal = files.includes(this.path(id, 'closedLocal.json'))
        ? await readReceipt<ClosedLocalReceipt>(this.fs, this.path(id, 'closedLocal.json'), this.limits) : null;
      if (closedLocal && (prepared || durable || publication || start!.purpose !== 'localCommand' ||
        files.some(path => path !== this.path(id, 'staging.json') && path !== this.path(id, 'closedLocal.json') &&
          !(closedLocal.schema === 'lociview-metadata-closed-local-2' && path === this.path(id, 'changes/00000000.amchange')))))
        fail('closed-local-directory');
      entries.push({ start: start!, prepared, durable, publication, ...(closedLocal ? { closedLocal } : {}) });
    }
    const successor = new Map<string | null, JournalEntry | null>();
    for (const entry of entries) {
      const key = entry.start.predecessor;
      successor.set(key, successor.has(key) ? null : entry);
    }
    const chain: JournalEntry[] = []; let predecessor: string | null = null;
    let publication: PublishedJournalEntry | undefined;
    while (chain.length < entries.length) {
      const child: JournalEntry = successor.get(predecessor) ?? fail('journal-chain');
      if (chain.length) checkRequiredCapabilities(child.start.requiredCapabilities,
        capabilityUnion(readRequiredCapabilities(child.start.requiredCapabilities), readRequiredCapabilities(publication?.start.requiredCapabilities)));
      const previous = chain.at(-1);
      if (previous && ((!previous.publication && !previous.closedLocal) || child.start.repositoryId !== chain[0]!.start.repositoryId ||
        json(child.start.proof) !== json(chain[0]!.start.proof))) fail('journal-chain');
      if (child.closedLocal) {
        if (!publication) return fail('closed-local-publication');
        await validateClosedLocal(child.closedLocal, child.start, publication, this.limits);
        if (child.closedLocal.schema === 'lociview-metadata-closed-local-2') {
          const part = await readUnpreparedLocalPart(this.fs, this.path(child.start.transactionId, 'changes/00000000.amchange'), this.limits);
          if (json(part) !== json(child.closedLocal.unpreparedParts[0])) return fail('closed-local-part-changed');
        }
      }
      if (child.publication) publication = child as PublishedJournalEntry;
      chain.push(child); predecessor = child.start.transactionId;
    }
    return chain;
  }

  async begin(start: JournalStart): Promise<void> {
    validateStart(start, this.limits);
    if (await readReceipt(this.fs, this.path(start.transactionId, 'closedLocal.json'), this.limits)) fail('closed-local-terminal');
    if (start.purpose === 'appendScene') await this.validateSceneAppend(start, null);
    await writeReceipt(this.fs, this.path(start.transactionId, 'staging.json'), start, this.limits, this.firstRestoreLease);
  }
  /** Only the caller's fresh whole-repository proof can authorize this terminal. */
  async closeLocal(start: JournalStart, baseChangeSet: ClosedLocalReceipt['baseChangeSet'], unpreparedParts: readonly UnpreparedLocalPart[] = []): Promise<ClosedLocalReceipt> {
    const entries = await this.entries(), observation = observeJournal(entries), entry = entries.at(-1), effective = observation.effectivePublication;
    if (!entry || !effective || json(entry.start) !== json(start) || start.purpose !== 'localCommand' || entry.prepared || entry.durable || entry.publication)
      return fail('closed-local-state');
    if (unpreparedParts.length > 1) return fail('closed-local-part');
    const receipt: ClosedLocalReceipt = { ...(unpreparedParts.length ? { schema: 'lociview-metadata-closed-local-2' as const,
      unpreparedParts: [{ ...unpreparedParts[0]! }] as [UnpreparedLocalPart] } : { schema: 'lociview-metadata-closed-local-1' as const }), transactionId: start.transactionId,
      repositoryId: start.repositoryId, start: await closedLocalReference(start),
      effectivePublication: { transactionId: effective.start.transactionId, receipt: await closedLocalReference(effective.publication), heads: [...effective.publication.heads] },
      baseChangeSet: { ...baseChangeSet }, resolution: 'retain-published-state' };
    await validateClosedLocal(receipt, start, effective, this.limits);
    const paths = await this.fs.list(this.path(start.transactionId, ''));
    const allowed = new Set([this.path(start.transactionId, 'staging.json'), ...(entry.closedLocal ? [this.path(start.transactionId, 'closedLocal.json')] : []),
      ...(unpreparedParts.length ? [this.path(start.transactionId, 'changes/00000000.amchange')] : [])]);
    if (paths.length !== allowed.size || paths.some(path => !allowed.has(path))) return fail('closed-local-directory');
    if (unpreparedParts.length && json(await readUnpreparedLocalPart(this.fs, this.path(start.transactionId, 'changes/00000000.amchange'), this.limits)) !== json(unpreparedParts[0]))
      return fail('closed-local-part-changed');
    if (entry.closedLocal) {
      if (json(entry.closedLocal) !== json(receipt)) return fail('closed-local-conflict');
      return entry.closedLocal;
    }
    await writeReceipt(this.fs, this.path(start.transactionId, 'closedLocal.json'), receipt, this.limits);
    return receipt;
  }
  async stage(start: JournalStart, parts: readonly Uint8Array[], stagedBlobs: readonly JsonObject[] = [],
    remote?: JournalRemoteInput): Promise<PreparedJournal> {
    validateStart(start, this.limits);
    if (await readReceipt(this.fs, this.path(start.transactionId, 'closedLocal.json'), this.limits)) fail('closed-local-terminal');
    parts = checkedChanges(parts, this.limits);
    if (remote) { remote = captureJournalRemote(remote, start.proof, this.limits); await validateJournalRemote(remote, start.proof, this.limits); }
    const changes: Part[] = [];
    for (const [ordinal, bytes] of parts.entries()) {
      const c = A.decodeChange(bytes);
      changes.push({ ordinal, expectedChangeHash: c.hash, dependencies: sorted(c.deps),
        byteLength: bytes.length, bytesSha256: await digest(bytes) });
    }
    const prepared = { start, changes, ...(stagedBlobs.length ? { stagedBlobs: [...stagedBlobs] } : {}),
      ...(remote ? { remote: remote.proof } : {}), exactChangeSetDigest: await seal(start, changes, stagedBlobs, remote?.proof) };
    await this.validatePrepared(start, prepared);
    if (start.purpose === 'appendScene') await this.validateSceneAppend(start, prepared);
    const acknowledged = await readReceipt<PreparedJournal>(this.fs, this.path(start.transactionId, 'blobsVerified.json'), this.limits);
    if (acknowledged) {
      if (json(acknowledged) !== json(prepared)) fail('journal-prepared-exists');
      await this.validateParts(acknowledged);
      if (acknowledged.start.purpose === 'importWorkspace') await this.validateImport(acknowledged);
      else if (acknowledged.start.purpose === 'restoreBackup') await this.validateRestore(acknowledged);
      else if (acknowledged.remote) await this.readRemoteSource(acknowledged);
      return acknowledged; // Never refill a missing acknowledged original, even through direct staging.
    }
    await writeReceipt(this.fs, this.path(start.transactionId, 'staging.json'), start, this.limits, this.firstRestoreLease);
    const lease = start.purpose === 'restoreBackup' ? this.firstRestoreLease : undefined;
    if (remote) {
      const originals = remoteEvidenceBytes(remote);
      const evidence = lease && isBackupRestoreInput(remote) ? remote.proof.source.baseEvidence.map(ref => ref.sha256) : [];
      await withBackupPhase(this.fs, lease, { kind: 'originals', jobId: start.transactionId, entries: originals.length, evidence }, async fs => {
        for (const [name, original] of originals) {
          const path = this.path(start.transactionId, name), prior = await fs.readStream(path);
          if (prior) {
            if (prior.size !== original.length) fail('remote-source-size');
            const bytes = await fs.readBytes(path);
            if (!bytes || !equalBytes(bytes, original)) fail('remote-source-exists');
          } else await fs.writeBytes(path, original);
        }
      });
      await this.readRemoteSource(prepared);
    }
    await withBackupPhase(this.fs, lease, { kind: 'changes', jobId: start.transactionId, entries: parts.length }, async fs => {
      for (const [ordinal, bytes] of parts.entries()) {
        const path = this.path(start.transactionId, `changes/${String(ordinal).padStart(8, '0')}.amchange`);
        const prior = await fs.readBytes(path);
        if (prior) { if (!equalBytes(prior, bytes)) fail('journal-part-exists'); }
        else await fs.writeBytes(path, bytes);
        const read = await fs.readBytes(path); if (!read || !equalBytes(read, bytes)) fail('journal-part-write');
      }
    });
    // New full restores validate the exact stored parts against every original
    // in validateRestore below, before writing the acknowledgement.
    if (!lease) await this.validateParts(prepared);
    if (start.purpose === 'importWorkspace') await this.validateImport(prepared);
    if (start.purpose === 'restoreBackup') await this.validateRestore(prepared);
    await writeReceipt(this.fs, this.path(start.transactionId, 'blobsVerified.json'), prepared, this.limits, lease);
    return prepared;
  }

  private async validatePrepared(start: JournalStart, p: PreparedJournal): Promise<void> {
    const imported = start.purpose === 'importWorkspace', restored = start.purpose === 'restoreBackup', remote = start.purpose === 'remotePackageMerge' || imported || restored;
    const packageSource = !!p?.remote && isPackageRemote(p.remote);
    const keys = remote ? ['changes,exactChangeSetDigest,remote,start', ...(packageSource ? ['changes,exactChangeSetDigest,remote,stagedBlobs,start'] : [])]
      : ['changes,exactChangeSetDigest,start', 'changes,exactChangeSetDigest,stagedBlobs,start'];
    if (!p || !keys.includes(Object.keys(p).sort().join(',')) || json(start) !== json(p.start) ||
      !Array.isArray(p.changes) || (remote ? !p.changes.length || p.changes.length > this.limits.maxChanges : p.changes.length !== (start.purpose === 'initialize' || start.purpose === 'importClean' || start.purpose === 'copyReview' ? 2 : 1))) fail('journal-descriptors');
    if (remote) checkJournalRemote(p.remote!, start.proof, this.limits);
    if (imported && (!packageSource || isContributionRemote(p.remote!) || isBackupRestore(p.remote!) || json(p.remote!.source.remoteHeads) !== json(p.remote!.expectedFinalHeads))) fail('import-source');
    if (restored ? !p.remote || !isBackupRestore(p.remote) : p.remote && isBackupRestore(p.remote)) fail('restore-source-purpose');
    if (p.exactChangeSetDigest !== await seal(start, p.changes, p.stagedBlobs, p.remote)) fail('journal-descriptors');
    if (p.stagedBlobs !== undefined) {
      const batch = packageSource || start.purpose === 'importClean' || start.purpose === 'copyReview' || start.purpose === 'appendScene';
      if (!Array.isArray(p.stagedBlobs) || (batch ? !p.stagedBlobs.length || p.stagedBlobs.length > this.limits.maxNodes :
        start.purpose !== 'localCommand' || !(p.stagedBlobs.length === 1 || hasPortableMediaCapability(start.requiredCapabilities) && p.stagedBlobs.length === 2))) fail('journal-blob-delta');
      const lengths = new Map<string, number>(); let previous = '';
      for (const blob of p.stagedBlobs) {
        const check = new ProjectRecordFields(); check.blob(blob, []);
        if (check.unknown) fail('journal-blob-delta');
        if (batch) {
          const key = json(blob), before = lengths.get(blob.digest as string);
          if (key <= previous || before !== undefined && before !== blob.byteLength) fail('journal-blob-delta');
          previous = key; lengths.set(blob.digest as string, blob.byteLength as number);
        }
      }
    }
    let total = 0; const seen = new Set<string>();
    for (const [ordinal, part] of p.changes.entries()) {
      if (Object.keys(part).sort().join(',') !== 'byteLength,bytesSha256,dependencies,expectedChangeHash,ordinal' ||
        part.ordinal !== ordinal || !Number.isSafeInteger(part.byteLength) || part.byteLength <= 0 ||
        part.byteLength > this.limits.maxChangeBytes || !/^[0-9a-f]{64}$/.test(part.bytesSha256) ||
        !/^[0-9a-f]{64}$/.test(part.expectedChangeHash) || seen.has(part.expectedChangeHash)) fail('journal-descriptor');
      seen.add(part.expectedChangeHash); total += part.byteLength; heads(part.dependencies);
      const expected = start.purpose === 'localCommand' || start.purpose === 'appendScene' ? start.baseHeads : ordinal === 0 ? [] : [p.changes[0]!.expectedChangeHash];
      if (!remote && json(part.dependencies) !== json(expected)) fail('journal-dependencies');
    }
    if (total > this.limits.maxTotalBytes) fail('journal-budget');
  }

  private async validateSceneAppend(start: JournalStart, prepared: PreparedJournal | null) {
    const { input, binding, abandoned } = await readSceneAppend(this.fs, start.transactionId, this.limits);
    if (!binding || abandoned || json(binding) !== json(start.sceneAppend) || input.predecessor !== start.predecessor ||
      json(input.proof) !== json(start.proof) || json(input.baseHeads) !== json(start.baseHeads)) fail('journal-scene-append');
    if (prepared && (json(input.stagedBlobs) !== json(prepared.stagedBlobs ?? []) ||
      prepared.changes[0]!.bytesSha256 !== input.change.sha256 || prepared.changes[0]!.byteLength !== input.change.byteLength)) fail('journal-scene-append-part');
  }

  async validateParts(p: PreparedJournal): Promise<Uint8Array[]> {
    const limits = checkLimits(this.limits), owned = cloneCanonicalValue(p, limits) as unknown as PreparedJournal;
    return withMetadataRead(this.fs, undefined, ({ fs }) => new TransactionJournal(fs, limits).validatePartsDirect(owned), 'journal.validateParts');
  }

  private async validatePartsDirect(p: PreparedJournal): Promise<Uint8Array[]> {
    validateStart(p.start, this.limits); await this.validatePrepared(p.start, p);
    const parts: Uint8Array[] = [];
    for (const part of p.changes) {
      const path = this.path(p.start.transactionId, `changes/${String(part.ordinal).padStart(8, '0')}.amchange`);
      const file = await this.fs.readStream(path);
      if (!file || file.size !== part.byteLength) fail('journal-part-size');
      const bytes = await readInspectedBytes(this.fs, path, file!);
      if (!bytes || bytes.length !== part.byteLength || await digest(bytes) !== part.bytesSha256) fail('journal-part-digest');
      const decoded = A.decodeChange(bytes!);
      if (decoded.hash !== part.expectedChangeHash || json(sorted(decoded.deps)) !== json(part.dependencies) ||
        ((p.start.purpose === 'localCommand' || p.start.purpose === 'appendScene') && !localEditorMessageMatches(decoded.message, p.start.transactionId, this.limits))) fail('journal-part-source');
      if (inspectEditorMessage(decoded.message, this.limits)) checkRequiredCapabilities(p.start.requiredCapabilities,
        capabilityUnion(readRequiredCapabilities(p.start.requiredCapabilities), [EDITOR_CAPABILITY]));
      parts.push(bytes!);
    }
    if (p.start.purpose === 'initialize') ProjectMetadataSource.reopen(parts, p.start.proof, this.limits);
    if (p.start.purpose === 'importClean' || p.start.purpose === 'copyReview') ProjectMetadataSource.reopen(parts, p.start.proof, this.limits).assertFreshInitialization();
    return parts;
  }

  private async readRemoteInput(p: PreparedJournal): Promise<JournalRemoteInput> {
    if (!p.remote) return fail('remote-descriptor');
    if (this.firstRestoreLease && p.start.purpose === 'restoreBackup') {
      const owned = cloneCanonicalValue(p, this.limits) as unknown as PreparedJournal;
      return withFirstRestoreInput(this.fs, this.firstRestoreLease,
        files => new TransactionJournal(files, this.limits).readRemoteInput(owned));
    }
    const originals = new Map<string, Uint8Array>();
    for (const [name, ref] of remoteEvidenceDescriptors(p.remote)) {
      const path = this.path(p.start.transactionId, name), file = await this.fs.readStream(path);
      if (!file || file.size !== ref.byteLength) fail('remote-source-size');
      const bytes = await readInspectedBytes(this.fs, path, file!);
      if (!bytes || bytes.length !== ref.byteLength || await digest(bytes) !== ref.sha256) return fail('remote-source-digest');
      originals.set(name, bytes);
    }
    return remoteInputFromEvidence(p.remote, originals);
  }
  /** Physical incoming inventory only, after the caller validates the published journal.
   * Base guarantees are not evidence that a Contribution supplied those bodies. */
  async receivedInfo(p: PreparedJournal): Promise<{ blobs: readonly { sha256: string; byteLength: number }[]; requiredCapabilities: ReaderCapabilities }> {
    if (!p.remote || !isPackageRemote(p.remote)) return { blobs: [], requiredCapabilities: [] };
    const read = async (name: string, ref: { sha256: string; byteLength: number }) => {
      const path = this.path(p.start.transactionId, name), file = await this.fs.readStream(path);
      if (!file || file.size !== ref.byteLength) return fail('remote-source-size');
      const bytes = await this.fs.readBytes(path);
      if (!bytes || bytes.length !== ref.byteLength || await digest(bytes) !== ref.sha256) return fail('remote-source-digest');
      return bytes;
    };
    return this.physicalInventory(await read('source-manifest.json', p.remote.source.manifest),
      await read('source-manifest.sha256', p.remote.source.checksum));
  }
  private physicalInventory(bytes: Uint8Array, checksum: Uint8Array) {
    const manifest = readManifestControl(bytes, checksum).manifest;
    return { blobs: manifest.blobs, requiredCapabilities: readRequiredCapabilities(manifest.requiredCapabilities) };
  }
  async receivedBlobs(p: PreparedJournal) { return (await this.receivedInfo(p)).blobs; }
  private async readRemoteSource(p: PreparedJournal): Promise<ProjectMetadataSource> {
    return validateJournalRemote(await this.readRemoteInput(p), p.start.proof, this.limits);
  }

  /** Recovery re-derives completeness from the retained full source and exact durable base. */
  async validateRemote(p: PreparedJournal, base: ProjectMetadataSource): Promise<ProjectMetadataSource> {
    return (await this.inspectRemote(p, base)).final;
  }

  /** Only the bytes from the validated incoming package can witness received
   * bodies. A contribution's reconstructed target also includes base bodies. */
  async readBackupMerge(p: PreparedJournal, base: ProjectMetadataSource) {
    const { parts, input } = await this.inspectRemote(p, base);
    if (!isPackageRemote(input.proof)) return { parts, blobs: [], requiredCapabilities: [] };
    if (!input.manifestBytes || !input.checksumBytes) return fail('remote-source-digest');
    return { parts, ...this.physicalInventory(input.manifestBytes, input.checksumBytes) };
  }

  private async inspectRemote(p: PreparedJournal, base: ProjectMetadataSource) {
    const parts = await this.validateParts(p);
    if (p.start.purpose !== 'remotePackageMerge' || !p.remote || isBackupRestore(p.remote) || json(base.heads) !== json(p.start.baseHeads)) fail('remote-base-heads');
    const input = await this.readRemoteInput(p), target = await validateJournalRemote(input, p.start.proof, this.limits);
    if ('wireParts' in input) assertContributionBaseInReceiver(frozenBaseSource(input.proof.source.base,
      input.baseManifestBytes, input.baseMetadataBytes, this.limits).source, base);
    const expected = planRemoteChanges(base, target, this.limits);
    if (parts.length !== expected.parts.length || parts.some((b, i) => !equalBytes(b, expected.parts[i]!)) ||
      json(expected.final.heads) !== json(p.remote!.expectedFinalHeads)) fail('remote-complete-set');
    return { parts, input, final: expected.final };
  }

  /** Initial import proves the entire original history without fabricating a receiver base. */
  async validateImport(p: PreparedJournal): Promise<ProjectMetadataSource> {
    if (p.start.purpose !== 'importWorkspace' || !p.remote || !isPackageRemote(p.remote) || p.remote.version !== 'lociview-package-remote-1') return fail('import-journal');
    const parts = await this.validateParts(p), source = await this.readRemoteSource(p), expected = initialWorkspaceChanges(source, this.limits);
    if (parts.length !== expected.length || parts.some((b, i) => !equalBytes(b, expected[i]!)) ||
      json(source.heads) !== json(p.remote.expectedFinalHeads)) fail('import-complete-set');
    return source;
  }

  async readRestoreInput(p: PreparedJournal): Promise<BackupRestoreInput> {
    if (p.start.purpose !== 'restoreBackup' || !p.remote || !isBackupRestore(p.remote)) return fail('restore-journal');
    await this.validatePrepared(p.start, p);
    const input = await this.readRemoteInput(p); if (!isBackupRestoreInput(input)) return fail('restore-journal'); return input;
  }
  /** Restoration initializes every original; neither a receiver union nor a current-value snapshot. */
  async validateRestore(p: PreparedJournal): Promise<ProjectMetadataSource> {
    return (await this.restoreOriginals(p)).source;
  }
  /** Inventory and capabilities were matched to this exact manifest by validateBackupRestore. */
  async validateRestoreWithInventory(p: PreparedJournal) {
    const { source, description, parts } = await this.restoreOriginals(p);
    return { source, parts, bodyRefs: description.bodyRefs, mediaRecords: description.mediaRecords,
      blobs: description.blobs, requiredCapabilities: description.requiredCapabilities };
  }
  private async readRestorePieces(p: PreparedJournal) {
    const input = await this.readRestoreInput(p), parts = await this.validateParts(p);
    return { input, parts };
  }

  private async restoreOriginals(p: PreparedJournal) {
    const lease = p.start.purpose === 'restoreBackup' && this.firstRestoreLease;
    if (lease) p = cloneCanonicalValue(p, this.limits) as unknown as PreparedJournal;
    // Close the read operation before interpreting the backup or publishing anything.
    const { input, parts } = lease
      ? await withFirstRestoreInput(this.fs, lease, files => new TransactionJournal(files, this.limits).readRestorePieces(p))
      : await this.readRestorePieces(p);
    const result = await validateBackupRestore(input, p.start.proof, this.limits), { source } = result, expected = initialWorkspaceChanges(source, this.limits);
    if (parts.length !== expected.length || parts.some((b, i) => !equalBytes(b, expected[i]!)) ||
      json(source.heads) !== json(input.proof.expectedFinalHeads)) fail('restore-complete-set');
    return { ...result, input, parts };
  }

  private async restoredBinding(p: PreparedJournal, publication: Publication): Promise<RestoredBasesBinding> {
    if (!p.remote || !isBackupRestore(p.remote) || p.start.purpose !== 'restoreBackup') return fail('restore-base-journal');
    const ref = async (value: unknown) => { const bytes = new TextEncoder().encode(json(value)); return { sha256: await digest(bytes), byteLength: bytes.length }; };
    return { schema: 'lociview-workspace-restored-bases-1', transactionId: p.start.transactionId,
      journal: await ref(p), publication: await ref(publication), exchangeBases: p.remote.source.exchangeBases };
  }
  /** Historical authority comes from this published initialization, never from fabricated local receipts. */
  async readRestoredBases(entries?: readonly JournalEntry[], retainCheckedParts = false) {
    const limits = checkLimits(this.limits), owned = entries === undefined ? undefined : structuredClone(entries);
    return withMetadataRead(this.fs, undefined, ({ fs }) => new TransactionJournal(fs, limits).readRestoredBasesDirect(owned, retainCheckedParts), 'journal.readRestoredBases');
  }

  private async readRestoredBasesDirect(entries: readonly JournalEntry[] | undefined, retainCheckedParts: boolean) {
    const root = await this.checkRestoredBinding(entries ?? await this.entries());
    if (!root) return null;
    const { parts, ...originals } = await this.restoreOriginals(root.entry.prepared!);
    // validateParts checked the hash and dependencies at each ordinal, then
    // restoreOriginals matched this exact sequence to the complete backup.
    return { ...root, ...originals, ...(retainCheckedParts ? { checkedParts: parts } : {}) };
  }

  /** Check the root's small binding independently of the original backup contents. */
  async checkRestoredBinding(chain: readonly JournalEntry[]) {
    const entry = chain.find(e => e.start.purpose === 'restoreBackup');
    const binding = await readReceipt<RestoredBasesBinding>(this.fs, metadataPath(this.fs, 'restored-bases.json'), this.limits);
    if (!entry) { if (binding) fail('restore-base-orphan'); return null; }
    if (chain[0] !== entry) return fail('restore-base-root');
    if (!entry.publication) return null; // A prepared binding is not a completed base observation.
    if (!entry.prepared || json(binding) !== json(await this.restoredBinding(entry.prepared, entry.publication))) return fail('restore-base-binding');
    return { binding: binding!, entry };
  }

  async publish(p: PreparedJournal, source: ProjectMetadataSource): Promise<void> {
    if (await readReceipt(this.fs, this.path(p.start.transactionId, 'closedLocal.json'), this.limits)) fail('closed-local-terminal');
    const receipt: Publication = { transactionId: p.start.transactionId, exactChangeSetDigest: p.exactChangeSetDigest, heads: source.heads };
    if (p.remote && json(receipt.heads) !== json(p.remote.expectedFinalHeads)) fail('remote-final-heads');
    if (p.start.purpose === 'restoreBackup') {
      await this.validateRestore(p);
      const path = metadataPath(this.fs, 'restored-bases.json'), binding = await this.restoredBinding(p, receipt);
      if (await readReceipt(this.fs, this.path(p.start.transactionId, 'published.json'), this.limits)) {
        if (json(await readReceipt(this.fs, path, this.limits)) !== json(binding)) fail('restore-base-binding');
      } else await writeReceipt(this.fs, path, binding, this.limits, this.firstRestoreLease);
    }
    await writeReceipt(this.fs, this.path(p.start.transactionId, 'metadataDurable.json'),
      { transactionId: receipt.transactionId, exactChangeSetDigest: receipt.exactChangeSetDigest }, this.limits, this.firstRestoreLease);
    await writeReceipt(this.fs, this.path(p.start.transactionId, 'published.json'), receipt, this.limits, this.firstRestoreLease);
  }
}
