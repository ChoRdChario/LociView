import { issuePointAnchorProof, type PointAnchorProof } from './pointAnchorProof';
import { recordBlobRefs } from '../domain/portableMedia';
import { captureEditor, type LocalEditorContext } from './editorAttribution';
import { capabilityFields, capabilityUnion, readRequiredCapabilities, checkRequiredCapabilities, EDITOR_CAPABILITY, PORTABLE_MEDIA_CAPABILITY, SCENE_PLACEMENT_CAPABILITY, hasEditorCapability, hasPortableMediaCapability, hasScenePlacementCapability, type ReaderCapabilities } from './requiredCapabilities';
import { reactivatedCaptionMedia } from './captionReactivation';
import type { Anchor } from '../scene/types';
import * as A from '@automerge/automerge/slim';
import type { ProjectWorkspaceFS } from '../platform/fs';
import { cloneCanonicalValue, type JsonObject } from '../domain/values';
import type { ProjectContentVerifier } from '../domain/projectContentChecks';
import { normalizeCaptionText } from '../domain/captionText';
import { readProjectScene, type ProjectProviderRead } from '../scene/projectProvider';
import { checkLimits, fail, MetadataSourceError, type MetadataLimits } from './format';
import { ProjectMetadataSource } from './source';
import { MetadataRepository, type MetadataStorageFactory } from './repository';
import { TransactionJournal, destinationEvidence, observeJournal, journalCommandBase, type JournalCommandBase, type JournalStart, type PreparedJournal, type JournalEntry, type PublishedJournalEntry } from './journal';
import { assertClosedLocalOriginals, closedLocalBase, readUnpreparedLocalPart } from './closedLocal';
import { digest, equalBytes, json, newId, hasBackupLease, underWriteLease, withMetadataRead, withBackupDisplayRead, metadataPath, selectedTextCommit, measureMetadata, type MetadataTiming, type MetadataReadPorts, type TextCommitPorts } from './persistence';
import { canonicalMetadataEdit, isLiveRecordEdit, planMetadataEdit, type LiveRecordEdit, type MetadataEdit } from './commands';
import { checkRemoteStored, copyFullSource, initialWorkspaceChanges, planRemoteChanges, type FullMetadataSource, type RemoteBatchProof } from './remote';
import { WorkspaceReceiveJob, type ReceiverProof } from '../projectPackage/receiveJob';
import { isContributionRemote, type JournalRemoteInput } from './packageRemote';
import { ContributionReceiveJob } from '../projectPackage/contributionReceiveJob';
import { assertContributionBaseInReceiver } from '../projectPackage/contributionEvidence';
import { withReceiveJobDiscovery, type ReceiveJob } from '../projectPackage/receiveJobs';
import { packageByteHash } from '../projectPackage/manifest';
import type { DestinationBodies, OriginBlobStore, PresentBodyObserver, StoredBlobRef } from './blobStore';
import { WorkspaceOutputJob } from '../projectPackage/outputJob';
import { ContributionOutputJob } from '../projectPackage/contributionOutputJob';
import { BackupOutputJob, ManualBackupHistory, checkedBackupLabel, measureBackupOutput, type BackupOutputTiming, type BackupFileHandoff, type BackupFileObserver } from '../projectPackage/backupOutputJob';
import { BackupSourceCapture } from '../projectPackage/backupSource';
import { CleanOutputJob } from '../projectPackage/cleanOutputJob';
import { CleanInputJob } from '../projectPackage/cleanInputJob';
import { ReviewCopyInputJob } from '../projectPackage/reviewCopyInput';
import { assertReviewEditSlot } from '../projectPackage/reviewEditControls';
import { OutputIntegrityRead } from '../projectPackage/outputIntegrityRead';
import { CleanSourceCapture, cleanProtectedInventory } from '../projectPackage/cleanSource';
import { selectCleanRecords } from '../projectPackage/cleanRecords';
import { ReviewOutputJob } from '../projectPackage/reviewOutputJob';
import { ReviewSourceCapture } from '../projectPackage/reviewSource';
import { prepareReviewSnapshot, type ReviewSelectionOptions } from '../projectPackage/reviewSelection';
import { reviewCapabilities, reviewScenes } from '../projectPackage/reviewSnapshot';
import { ContributionSourceCapture, VerifiedContributionBase, type ContributionBaseSelection } from '../projectPackage/contributionSource';
import { withOutputJobDiscovery, validateOutputProtection, validateArchiveCoverage } from '../projectPackage/outputJobs';
import { removeOutputAttempts } from '../projectPackage/outputAttempts';
import { cleanOutputArtifacts } from '../platform/outputArtifactLock';
import { WorkspaceBaseStore, workspacePackageRoot } from '../projectPackage/workspaceBases';
import { WorkspaceSourceCapture } from '../projectPackage/workspaceSource';
import { protectedWorkspaceInventory } from '../projectPackage/protectedInventory';
import { PACKAGE_LIMITS } from '../projectPackage/contract';
import type { BackupRestoreJob } from '../projectPackage/backupRestoreJob';
import { ReviewArchive } from '../projectPackage/reviewArchive';
import { PackageArchive } from '../projectPackage/zipArchive';
import { abandonSceneAppend, planSceneAppend, readSceneAppend, sceneAppendIds, validatePreparedSceneAppend, writeSceneAppend,
  type SceneAppendInput, type SceneAppendState } from '../projectPackage/sceneAppend';

/** Owned finite content boundary. Stage may introduce bytes; recovery may only verify saved bytes. */
export interface MetadataMediaPort {
  /** Route admission before retaining/staging a new media command; no writes. */
  assertIntroduction?(provider: Extract<ProjectProviderRead,{kind:'scene-provider'}>,record:JsonObject):void;
  stage(record: JsonObject, token: string): Promise<void>;
  verify(blobs: readonly JsonObject[], mediaRecords?: readonly JsonObject[],
    onVerified?: (store: OriginBlobStore, ref: JsonObject) => void): Promise<void>;
  inventory?(blobs: readonly JsonObject[]): Promise<void>;
  /** Owned evidence/presence witness; never accepts an incoming verified bit. */
  retained?(record: JsonObject, preparation?: MetadataReadPorts): Promise<boolean>;
}
export interface MetadataModelFactPlan { readonly baseToken: string | null; readonly finalToken: string; readonly stagedBlobs?: readonly JsonObject[]; stage(firstRestoreLease?: object): Promise<void> }
export interface MetadataModelFactPort { preparePointAnchor?(source: ProjectMetadataSource, provider: Extract<ProjectProviderRead, { kind: 'scene-provider' }>, command: Extract<MetadataEdit, { kind: 'addPin' | 'movePin' }>): Promise<Anchor>;
  /** Route-owned read-only admission at existing planning/read/recovery fences. */
  assertProvider?(provider: Extract<ProjectProviderRead, {kind:'scene-provider'}>): void;
  plan(base: ProjectMetadataSource, next: ProjectMetadataSource): Promise<MetadataModelFactPlan | null>;
  planRestored?(next: ProjectMetadataSource, bodyFor: (ref: JsonObject) => Blob, refs: readonly JsonObject[]): Promise<MetadataModelFactPlan>;
  planImported?(next: ProjectMetadataSource, bodyFor: (ref: JsonObject) => Blob, hasIncoming?: (ref: JsonObject) => boolean): Promise<MetadataModelFactPlan>;
  planReceived?(base: ProjectMetadataSource, next: ProjectMetadataSource, bodyFor: (ref: JsonObject) => Blob, hasIncoming?: (ref: JsonObject) => boolean): Promise<MetadataModelFactPlan> }

type CheckpointProtection = Awaited<ReturnType<WorkspaceBaseStore['checkpointProtection']>>;
type RestoreRoot = Awaited<ReturnType<TransactionJournal['readRestoredBases']>>;

export type MetadataSessionRead = Readonly<{
  state: 'empty' | 'ready' | 'pending' | 'repair-required';
  source: ProjectMetadataSource | null;
  provider: ProjectProviderRead | null;
  /** Internal technical receipt, never an end-user label. */
  publication: string | null;
}>;
/** Opaque, same-Session recovery intent; it carries no provider or write port. */
export interface UnwrittenLocalEditRecovery { readonly kind: 'unwritten-local-edit-recovery' }
/** Synchronous presentation observation; never grants output/recovery authority. */
export type BackupPresentationObserver = (read: MetadataSessionRead, output?: CompletedBackupDisplay) => void;
/** One actual completed Backup, for same-command display only. No persisted capability. */
export interface CompletedBackupDisplay {
  readonly id: string; readonly purpose: 'backup'; readonly state: 'generated'; readonly token: string; readonly label?: string;
  readonly includesDeclaredEditorNames?: boolean; readonly requiresEditorAttributionReader?: boolean; readonly requiresPortableMediaReader?: boolean; readonly requiresScenePlacementReader?: boolean;
}

export { measureMetadata, type MetadataTiming } from './persistence';

function weakContent(provider: Extract<ProjectProviderRead, { kind: 'scene-provider' }>, limits: MetadataLimits) {
  const candidates = provider.inspection.candidates, active = new Set(candidates.knownActiveRoots), queue = [...active];
  const outgoing = new Map<string, string[]>(); let work = provider.inspection.workUsed;
  const charge = () => { if (++work > limits.maxWork) fail('provider-readiness-limit'); };
  for (const edge of candidates.knownReferences) {
    charge(); if (edge.strength !== 'strong') continue;
    const targets = outgoing.get(edge.from) ?? []; targets.push(edge.to); outgoing.set(edge.from, targets);
  }
  for (let i = 0; i < queue.length; i++) for (const id of outgoing.get(queue[i]!) ?? []) {
    charge(); if (!active.has(id)) { active.add(id); queue.push(id); }
  }
  const checkedMedia = new Set(provider.inspection.checks.filter(c => c.request.fact === 'media').flatMap(c => c.request.records.map(r => r.id as string)));
  const media = new Set(provider.issues.filter(issue => {
    charge(); return issue.kind === 'unverified' && issue.code === 'verified-media-bytes-required' && issue.path.length === 3 &&
      issue.path[0] === 'mediaResourcesById' && issue.path[2] === 'blob' && !active.has(issue.path[1]!) && !checkedMedia.has(issue.path[1]!);
  }).map(issue => issue.path[1]!));
  return { active, media, charge };
}
/** Exact unrequested weak records; unavailable, never successful content checks. */
export function unreceivedWeakMedia(provider: Extract<ProjectProviderRead, { kind: 'scene-provider' }>, limits: MetadataLimits): ReadonlySet<string> {
  return weakContent(provider, limits).media;
}
/** Readiness of the whole Project; inactive weak records retain their diagnostics. */
export function metadataProviderReady(provider: ProjectProviderRead, limits: MetadataLimits): boolean {
  if (provider.kind !== 'scene-provider' || provider.inspection.checks.some(c => c.outcome !== 'verified')) return false;
  const { active, media, charge } = weakContent(provider, limits);
  return !provider.issues.some(issue => {
    charge();
    if (issue.kind === 'unverified' && issue.code === 'verified-profile-content-bounds-catalog-required' && issue.path.length === 3 &&
      issue.path[0] === 'representationsById' && issue.path[2] === 'formatProfile' && !active.has(issue.path[1]!)) return false;
    if (issue.kind === 'unverified' && issue.code === 'verified-media-bytes-required' && issue.path.length === 3 &&
      issue.path[0] === 'mediaResourcesById' && issue.path[2] === 'blob' && media.has(issue.path[1]!)) return false;
    if (issue.kind === 'unverified' && issue.path.length === 3 && (issue.path[0] === 'captionsById' || issue.path[0] === 'sceneCaptionMembershipsById') && issue.path[2] === 'anchor' &&
      ['source-index-unverified', 'verified-source-index-range-required'].includes(issue.code)) {
      const anchor = issue.path[0] === 'captionsById' ? provider.resources.captions[issue.path[1]!]?.anchor : provider.state.captionMemberships[issue.path[1]!]?.anchor;
      if (anchor?.kind === 'value' && anchor.value.kind === 'asset' && anchor.value.hitEvidence?.source?.surfaceRef &&
        !active.has(anchor.value.hitEvidence.source.representationId)) return false;
    }
    return ['invalid', 'unverified'].includes(issue.kind) || issue.code === 'opaque-data-protection-required';
  });
}

const blobKey = (ref: JsonObject) => `${ref.digest}:${ref.byteLength}`;
function incomingBlobs(blobs: readonly { sha256: string; byteLength: number }[]) {
  const available = new Set(blobs.map(b => `${b.sha256}:${b.byteLength}`));
  return (ref: JsonObject) => ref.algorithm === 'sha256' && available.has(blobKey(ref));
}

function matchesPublishedBase(chain: readonly JournalEntry[], base: readonly JournalEntry[], added: number): boolean {
  return chain.length === base.length + added && base.every((entry, i) =>
    json(chain[i]!.start) === json(entry.start) && json(chain[i]!.publication) === json(entry.publication) &&
    json(chain[i]!.closedLocal ?? null) === json(entry.closedLocal ?? null));
}

/** New synthetic-workspace service; ordinary ProjectStore/UI and old saved runs do not import it. */
export class MetadataProjectSession {
  private readonly limits: MetadataLimits;
  private readonly repository: MetadataRepository;
  private readonly journal: TransactionJournal;
  private acknowledgedMedia = new Set<string>();
  private acknowledgedLocalChanges = new Set<string>();
  private acknowledgmentsLoaded = false;
  private verifiedPublications: readonly JournalEntry[] | undefined;
  private confirmedEdits?: { chain: readonly JournalEntry[]; entries: Map<string, PublishedJournalEntry> };
  private verifiedWitnessWork: number | undefined;
  private retained: { start: JournalStart; parts: Uint8Array[]; stagedBlobs?: JsonObject[];
    liveRecord?: true;
    modelFacts?: { plan: MetadataModelFactPlan; next: ProjectMetadataSource };
    remote?: JournalRemoteInput;
    introduction?: { source: ProjectMetadataSource; command: Extract<MetadataEdit, { kind: 'createAttachment' }>; editor: LocalEditorContext } } | null = null;
  private last: MetadataSessionRead = { state: 'empty', source: null, provider: null, publication: null };
  private readonly unwrittenLocalTickets = new WeakMap<UnwrittenLocalEditRecovery, { transactionId: string; fingerprint: string; observedClosure: boolean }>();
  constructor(private readonly fs: ProjectWorkspaceFS, private readonly storage: MetadataStorageFactory, limits: MetadataLimits,
    /** Owned verifier, fresh durable inventory/evidence per request. Boolean permits initial fact creation only. */
    private readonly verifier: (allowNewEvidence: boolean, preparation?: MetadataReadPorts, singleReceipt?: boolean, presentBody?: PresentBodyObserver, backupReader?: ProjectWorkspaceFS) => ProjectContentVerifier,
    private readonly media?: MetadataMediaPort, private readonly modelFacts?: MetadataModelFactPort, private readonly timing?: MetadataTiming) {
    this.limits = checkLimits(limits); this.repository = new MetadataRepository(fs, storage, this.limits);
    this.journal = new TransactionJournal(fs, this.limits);
  }

  private measure<T>(stage: string, action: () => Promise<T>): Promise<T> { return measureMetadata(this.timing, `metadata.${stage}`, action); }

  /** Share only the journal proof from this particular read. A wrapper, another
   * generation or different validation limits must perform independent checks. */
  static async inspectDestination<T extends { destination: unknown }>(session: Pick<MetadataProjectSession, 'read'>,
    owner: ProjectWorkspaceFS, factory: MetadataStorageFactory, limits: MetadataLimits,
    requireReady: boolean, inspect: (root: ReturnType<typeof destinationEvidence>) => T, bodies?: DestinationBodies) {
    if (!(session instanceof MetadataProjectSession) || session.read !== MetadataProjectSession.prototype.read ||
        session.fs !== owner || session.storage !== factory || json(session.limits) !== json(limits)) return null;
    session.confirmedEdits = undefined;
    try {
      const candidate = await withMetadataRead(owner, factory, ports =>
        session.readCandidate(undefined, ports, false, requireReady, undefined, undefined, 'destination', bodies));
      if (candidate.read.state === 'pending') return null;
      if (candidate.read.state !== 'ready' || !candidate.destination) return fail('restore-destination-not-ready');
      const checked = inspect(candidate.destination);
      return { read: session.adoptRead(candidate), checked };
    } catch (error) {
      session.verifiedPublications = undefined;
      throw error;
    }
  }

  async read(requireReadyPublished = false): Promise<MetadataSessionRead> {
    this.confirmedEdits = undefined;
    try {
      const candidate = await withMetadataRead(this.fs, this.storage, ports => this.readCandidate(undefined, ports, false, requireReadyPublished));
      return this.adoptRead(candidate);
    } catch {
      // Closing failure must not publish an unaudited candidate or roll back a
      // concurrent successful read's source/acknowledgments.
      this.verifiedPublications = undefined;
      return Object.freeze({ ...this.last, state: 'repair-required' });
    }
  }
  private adoptRead(candidate: { read: MetadataSessionRead; acknowledged?: Set<string>; localChanges?: Set<string>; priorPublications?: readonly JournalEntry[]; witnessWork?: number }) {
    if (candidate.acknowledged && candidate.localChanges) {
      this.acknowledgedMedia = candidate.acknowledged;
      this.acknowledgedLocalChanges = candidate.localChanges;
      this.acknowledgmentsLoaded = true;
    }
    this.verifiedPublications = candidate.read.state === 'ready' ? candidate.priorPublications : undefined;
    this.verifiedWitnessWork = candidate.witnessWork;
    return this.last = candidate.read;
  }
  /** Internal06e display port. It cannot rebind a public Session read or adopt state. */
  withOutputOverview<T>(owner: ProjectWorkspaceFS, action: (ports: MetadataReadPorts & { read(): Promise<MetadataSessionRead> }) => Promise<T>): Promise<T> {
    if (owner !== this.fs) return Promise.reject(Error('output-read-owner'));
    return withMetadataRead(this.fs, this.storage, async ports => {
      let active = true;
      const pending = new Set<Promise<MetadataSessionRead>>();
      const read = () => {
        if (!active) return Promise.reject(Error('output-read-expired'));
        const work = (async () => {
          const candidate = await this.readCandidate(undefined, ports);
          if (!active) return fail('output-read-expired');
          return candidate.read;
        })();
        pending.add(work); void work.then(() => pending.delete(work), () => pending.delete(work)); return work;
      };
      try {
        const result = await action({ ...ports, read });
        if (pending.size) { active = false; await Promise.allSettled([...pending]); return fail('output-read-unfinished'); }
        return result;
      } finally { active = false; await Promise.allSettled([...pending]); }
    });
  }
  private async readCandidate(integrity?: OutputIntegrityRead, ports?: MetadataReadPorts, editingText = false, requireReadyPublished = false, preparation?: MetadataReadPorts, observedJournal?: readonly JournalEntry[], mode: 'ordinary' | 'backup' | 'localEditRecovery.inspect' | 'destination' = 'ordinary', presentBody?: PresentBodyObserver,
    display?: { lease: object; capture: boolean }): Promise<{
    backupRoot?: RestoreRoot; destination?: ReturnType<typeof destinationEvidence>; read: MetadataSessionRead; acknowledged?: Set<string>; localChanges?: Set<string>; commandBase?: JournalCommandBase; priorPublications?: JournalEntry[]; witnessWork?: number
  }> {
    try {
      if (ports && !ports.factory) return fail('generation-storage-binding');
      const fs = ports?.fs ?? this.fs, journal = ports ? new TransactionJournal(fs, this.limits) : this.journal;
      const repository = ports ? new MetadataRepository(fs, ports.factory!, this.limits) : this.repository;
      if (observedJournal) { if (!integrity) return fail('output-journal-owner'); integrity.assertOwner(fs, this.limits); }
      const entries = observedJournal ?? await journal.entries(), observation = observeJournal(entries), published = observation.effectivePublication;
      const root = await journal.readRestoredBases(entries, !!ports && mode === 'backup');
      if (ports && root && mode === 'destination' && typeof presentBody === 'object' && 'verify' in presentBody) {
        // Only the newly initialized journal can supply both the repository
        // read below and its historical bases within this single inspection.
        if (entries.length !== 1 || !published || published.start.transactionId !== root.entry.start.transactionId ||
            published.start.repositoryId !== root.entry.start.repositoryId) return fail('restore-destination-binding');
        await new WorkspaceBaseStore(fs, this.limits, root.source.proof).verifyInitialBases(root);
      }
      const restored = ports && root ? {
        destination: mode === 'destination' ? destinationEvidence(root) : undefined,
        id: root.entry.start.transactionId, parts: root.checkedParts ?? root.source.originalChanges(),
        checkedChanges: root.checkedParts && root.entry.prepared!.changes,
        blobs: root.description.blobs, requiredCapabilities: root.description.requiredCapabilities,
      } : null;
      const pending = !!observation.pending || !!this.retained || (await this.readSceneAppendStates(fs, journal, entries)).length > 0;
      if (!published) return { read: Object.freeze({ state: pending ? 'pending' : 'empty', source: null, provider: null, publication: null }) };
      const heads = published.publication!.heads;
      const checkAllHeads = editingText && !pending;
      const source = await repository.read(published.start.repositoryId, published.start.proof, checkAllHeads ? undefined : heads);
      if (!source) fail('published-source-missing');
      if (checkAllHeads && json(source!.heads) !== json(heads)) fail('command-base-changed');
      const originals = new Map(source!.originalChanges().map(b => [A.decodeChange(b).hash, b]));
      await this.validateClosedSources(entries, repository, { published: published!, source: source! });
      const acknowledged = new Set<string>(), localChanges = new Set<string>();
      let witnessWork = 0;
      const witness = () => { if (++witnessWork > this.limits.maxWork) fail('retained-media-limit'); };
      let inheritedCapabilities: ReaderCapabilities = [];
      for (const entry of entries.filter(e => e.publication)) {
        const partHashes = new Set<string>();
        witness();
        for (const head of entry.publication!.heads) if (!originals.has(head)) fail('published-history-missing');
        // readRestoredBases already matched every restored part byte-for-byte
        // and validated this manifest against its independently derived inventory.
        const prepared = entry.prepared!;
        const readBase = async () => (await repository.read(entry.start.repositoryId, entry.start.proof, entry.start.baseHeads))
          ?? fail('remote-base-missing');
        const merge = mode === 'backup' && entry.start.purpose === 'remotePackageMerge'
          ? await journal.readBackupMerge(prepared, await readBase()) : null;
        const restoration = restored?.id === entry.start.transactionId ? restored : null;
        const checked = restoration ?? merge;
        const parts = checked?.parts ?? await journal.validateParts(prepared);
        for (const [ordinal, bytes] of parts.entries()) {
          // The repository may enumerate a branched history in a different
          // order. Use the journal's own certified order only with its bytes.
          const hash = restoration?.checkedChanges?.[ordinal]?.expectedChangeHash ?? A.decodeChange(bytes).hash;
          partHashes.add(hash);
          const included = originals.get(hash);
          if (!included || !equalBytes(included, bytes)) fail('published-transaction-missing');
          if (['initialize', 'localCommand', 'importClean', 'copyReview', 'appendScene'].includes(entry.start.purpose)) localChanges.add(hash);
        }
        if (entry.start.purpose === 'importWorkspace') await journal.validateImport(entry.prepared!);
        else if (entry.start.purpose === 'importClean') await CleanInputJob.validateJournalFresh(fs, entry.start.transactionId, this.limits, entry.prepared!, integrity);
        else if (entry.start.purpose === 'copyReview') await ReviewCopyInputJob.validateJournalFresh(fs, entry.start.transactionId, this.limits, entry.prepared!, integrity, observedJournal);
        else if (entry.start.purpose === 'restoreBackup') { /* Original history and binding checked together above. */ }
        else if (prepared.remote && !merge) await journal.validateRemote(prepared, await readBase());
        for (const ref of entry.prepared!.stagedBlobs ?? []) { witness(); acknowledged.add(blobKey(ref)); }
        const incoming = checked ?? await journal.receivedInfo(prepared);
        checkRequiredCapabilities(entry.start.requiredCapabilities, capabilityUnion(inheritedCapabilities, source!.requiredCapabilitiesForChanges(partHashes), incoming.requiredCapabilities));
        inheritedCapabilities = readRequiredCapabilities(entry.start.requiredCapabilities);
        for (const ref of incoming.blobs) { witness(); acknowledged.add(`${ref.sha256}:${ref.byteLength}`); }
      }
      checkRequiredCapabilities(published.start.requiredCapabilities, capabilityUnion(inheritedCapabilities, source!.requiredCapabilities));
      const backup = mode === 'backup';
      const verifier = this.verifier(false, preparation, backup, presentBody, backup && fs !== this.fs ? fs : undefined);
      const readScene = () => readProjectScene(source!.read(), this.limits, verifier,
        { verifyRetainedMedia: this.retainedSelection(source!, acknowledged, localChanges, preparation) });
      const provider = backup && display && !pending
        ? await withBackupDisplayRead(fs, display.lease, json({ publication: published.start.transactionId,
          token: source!.token, proof: source!.proof }), display.capture, readScene)
        : await readScene();
      const ready = this.providerReady(provider);
      if (mode !== 'localEditRecovery.inspect' && (pending || !ready)) this.verifiedPublications = undefined;
      if (pending && requireReadyPublished && !ready) fail('provider-not-ready');
      return { read: Object.freeze({ state: pending ? 'pending' : ready ? 'ready' : 'repair-required',
        source: source!, provider, publication: published.start.transactionId }), acknowledged, localChanges, commandBase: journalCommandBase(observation),
        priorPublications: !pending ? [...entries] : undefined, witnessWork, destination: restored?.destination, backupRoot: mode === 'backup' ? root : undefined };
    } catch (error) {
      if (mode !== 'localEditRecovery.inspect') this.verifiedPublications = undefined;
      if (editingText && error instanceof MetadataSourceError && error.code === 'command-base-changed') throw error;
      return { read: Object.freeze({ ...this.last, state: 'repair-required' }) };
    }
  }

  private async readRecordCandidate(ports: MetadataReadPorts, command: LiveRecordEdit, confirmedEdits?: ReadonlyMap<string, PublishedJournalEntry>) {
    const read = this.last, chain = this.verifiedPublications;
    if (!chain || read.state !== 'ready' || !read.source || read.provider?.kind !== 'scene-provider' ||
      !this.acknowledgmentsLoaded || this.retained) return this.readCandidate(undefined, ports, true, false, ports);
    const journal = new TransactionJournal(ports.fs, this.limits), entries = await journal.entries(confirmedEdits);
    if (json(entries) !== json(chain) || observeJournal(entries).pending ||
      (await this.readSceneAppendStates(ports.fs, journal, entries)).length) return fail('command-base-changed');
    await journal.checkRestoredBinding(entries);
    const published = observeJournal(entries).effectivePublication!;
    await new MetadataRepository(ports.fs, ports.factory!, this.limits).confirmRecordSource(published.start.repositoryId, read.source, command);
    return { read, acknowledged: this.acknowledgedMedia, localChanges: this.acknowledgedLocalChanges,
      commandBase: journalCommandBase(observeJournal(entries)), priorPublications: entries, witnessWork: this.verifiedWitnessWork };
  }

  private async validateClosedSources(entries: readonly JournalEntry[], repository: MetadataRepository,
    current: { published: PublishedJournalEntry; source: ProjectMetadataSource }) {
    const bases = new Map<string, Promise<Awaited<ReturnType<typeof closedLocalBase>>>>();
    for (const entry of entries) {
      if (!entry.closedLocal) continue;
      const receipt = entry.closedLocal, id = receipt.effectivePublication.transactionId;
      let base = bases.get(id);
      if (!base) {
        base = (async () => {
          // Reuse only this read's fresh exact publication; historical closures still load their own heads.
          const samePublication = id === current.published.start.transactionId && entry.start.repositoryId === current.published.start.repositoryId &&
            json(entry.start.proof) === json(current.published.start.proof) && json(entry.start.proof) === json(current.source.proof) &&
            json(current.source.heads) === json(current.published.publication.heads) && json(current.source.heads) === json(receipt.effectivePublication.heads);
          const source = samePublication ? current.source : await repository.read(entry.start.repositoryId, entry.start.proof, receipt.effectivePublication.heads);
          if (!source) return fail('closed-local-source');
          return closedLocalBase(source.originalChanges(), this.limits);
        })();
        bases.set(id, base);
      }
      if (json((await base).seal) !== json(receipt.baseChangeSet)) return fail('closed-local-base');
    }
  }

  private async inspectUnwrittenLocal(expectedTransaction?: string) {
    const assertCurrentLease = () => { if (this.fs.mutationAuthority.accessState === 'lock-lost') fail('closed-local-lease'); };
    assertCurrentLease();
    try {
      // Returning a private failure lets this consumer finish its strict closing
      // audit. A closing refusal wins; no Session state or ticket changes inside.
      const outcome = await withMetadataRead(this.fs, this.storage, async ports => {
        try { return { ok: true as const, value: await this.inspectUnwrittenLocalCandidate(ports, expectedTransaction) }; }
        catch (error) { return { ok: false as const, error }; }
      }, 'localEditRecovery.inspect');
      assertCurrentLease();
      if (!outcome.ok) throw outcome.error;
      if (!outcome.value) return null;
      const { adoption, ...candidate } = outcome.value;
      const read = this.adoptRead(adoption);
      return { ...candidate, read };
    } catch (error) { this.verifiedPublications = undefined; throw error; }
  }

  private async inspectUnwrittenLocalCandidate(ports: MetadataReadPorts, expectedTransaction?: string) {
    if (!ports.factory) return fail('generation-storage-binding');
    const { fs, factory } = ports, journal = new TransactionJournal(fs, this.limits), repository = new MetadataRepository(fs, factory, this.limits);
    if (this.retained) return fail('closed-local-hot-command');
    const entries = await journal.entries(), observation = observeJournal(entries), entry = entries.at(-1), effective = observation.effectivePublication;
    if (!entry || !effective || entry.start.purpose !== 'localCommand' || entry.prepared || entry.durable || entry.publication ||
      (expectedTransaction ? entry.start.transactionId !== expectedTransaction : !!entry.closedLocal)) return null;
    if (entry.closedLocal ? observation.terminal !== entry || observation.pending : observation.pending !== entry) return null;
    const allowed = new Set([journal.path(entry.start.transactionId, 'staging.json'),
      ...(entry.closedLocal ? [journal.path(entry.start.transactionId, 'closedLocal.json')] : [])]);
    const paths = await fs.list(journal.path(entry.start.transactionId, ''));
    const partPath = journal.path(entry.start.transactionId, 'changes/00000000.amchange');
    const part = paths.includes(partPath) ? await readUnpreparedLocalPart(fs, partPath, this.limits) : null;
    if (part) allowed.add(partPath);
    if (paths.length !== allowed.size || paths.some(path => !allowed.has(path))) return null;
    if (json(entry.start.baseHeads) !== json(effective.publication.heads) || entry.start.repositoryId !== effective.start.repositoryId ||
      json(entry.start.proof) !== json(effective.start.proof)) return fail('closed-local-binding');
    await this.assertReceiveSlot(undefined, fs);
    await this.assertOutputSlot(undefined, fs);
    const adoption = await this.readCandidate(undefined, ports, false, true, undefined, undefined, 'localEditRecovery.inspect'), read = adoption.read;
    if (read.state !== (entry.closedLocal ? 'ready' : 'pending') || !read.source || read.provider?.kind !== 'scene-provider' ||
      !this.providerReady(read.provider) || read.publication !== effective.start.transactionId ||
      json(read.source.heads) !== json(entry.start.baseHeads)) return fail('closed-local-source');
    const published = await closedLocalBase(read.source.originalChanges(), this.limits);
    const whole = await repository.readForUnwrittenResolution(entry.start.repositoryId, entry.start.proof);
    if (!whole || json(whole.heads) !== json(read.source.heads)) return fail('closed-local-repository-changed');
    assertClosedLocalOriginals((await closedLocalBase(whole.originalChanges(), this.limits)).originals, published.originals);
    if (entry.closedLocal && json(entry.closedLocal.baseChangeSet) !== json(published.seal)) return fail('closed-local-base');
    const fingerprint = json({ start: entry.start, effectivePublication: effective.start.transactionId,
      publication: effective.publication, baseChangeSet: published.seal, unpreparedParts: part ? [part] : [] });
    return { start: entry.start, baseChangeSet: published.seal, unpreparedParts: part ? [part] : [], fingerprint, closed: !!entry.closedLocal, adoption };
  }

  /** Cold unprepared-edit admission; never ignore a pending transaction. */
  async inspectUnwrittenLocalEdit(): Promise<UnwrittenLocalEditRecovery | null> {
    if (this.retained) return fail('closed-local-hot-command');
    if (this.last.state === 'ready') return null;
    const candidate = await this.inspectUnwrittenLocal();
    if (!candidate) return null;
    const ticket = Object.freeze({ kind: 'unwritten-local-edit-recovery' as const });
    this.unwrittenLocalTickets.set(ticket, { transactionId: candidate.start.transactionId, fingerprint: candidate.fingerprint, observedClosure: false });
    return ticket;
  }

  /** One append-only closure, with fresh complete DB proof and normal readback. */
  async resolveUnwrittenLocalEdit(ticket: UnwrittenLocalEditRecovery): Promise<MetadataSessionRead> {
    return underWriteLease(this.fs, async () => {
      const binding = this.unwrittenLocalTickets.get(ticket);
      if (!binding) return fail('closed-local-ticket');
      const candidate = await this.measure('recovery.inspect-before', () => this.inspectUnwrittenLocal(binding.transactionId));
      if (!candidate || candidate.fingerprint !== binding.fingerprint) return fail('closed-local-stale');
      if (binding.observedClosure && !candidate.closed) return fail('closed-local-missing');
      if (candidate.closed) binding.observedClosure = true;
      await this.measure('recovery.close-readback', () => this.journal.closeLocal(candidate.start, candidate.baseChangeSet, candidate.unpreparedParts));
      binding.observedClosure = true;
      const confirmed = await this.measure('recovery.inspect-after', () => this.inspectUnwrittenLocal(binding.transactionId));
      if (!confirmed?.closed || confirmed.fingerprint !== binding.fingerprint) return fail('closed-local-readback');
      const ready = confirmed.read;
      if (ready.state !== 'ready' || !ready.source || !ready.provider || !this.providerReady(ready.provider)) return fail('closed-local-not-ready');
      return ready;
    });
  }

  /** Recheck the edited graph against the unchanged media and model requests of its live base. */
  private async projectRecordEdit(source: ProjectMetadataSource, base: Extract<ProjectProviderRead, { kind: 'scene-provider' }>) {
    const checks = base.inspection.checks;
    const media = new Set(checks.filter(c => c.outcome === 'verified' && c.request.fact === 'media').flatMap(c => c.request.records.map(json)));
    let index = 0;
    const provider = await readProjectScene(source.read(), this.limits, { scope: base.scope, verify: async request => {
      const prior = checks[index++];
      if (!prior || prior.outcome !== 'verified' || prior.request.token !== base.token || request.token !== source.token ||
        prior.request.fact !== request.fact || json(prior.request.records) !== json(request.records) ||
        json(prior.request.context) !== json(request.context)) return fail('text-content-changed');
      return { request, scope: base.scope, outcome: 'verified', facts: prior.facts };
    } }, { verifyRetainedMedia: async record => media.has(json(record)) });
    if (index !== checks.length || !this.providerReady(provider) || provider.kind !== 'scene-provider' ||
      provider.token !== source.token || provider.inspection.checks.some((check, i) => json(check.path) !== json(checks[i]!.path)))
      return fail('provider-not-ready');
    return provider;
  }

  /** Full current provider/content closure, never only a materialized Caption record. */
  private async checked(source: ProjectMetadataSource, allowNewEvidence: boolean, firstLease?: object,
    presentBody?: PresentBodyObserver): Promise<ProjectProviderRead> {
    const provider = await readProjectScene(source.read(), this.limits, this.verifier(allowNewEvidence, undefined, hasBackupLease(this.fs, 'first', firstLease), presentBody), {
      verifyRetainedMedia: allowNewEvidence && !!this.media ? true : this.retainedSelection(source) });
    if (!this.providerReady(provider) || provider.kind !== 'scene-provider' || provider.token !== source.token) fail('provider-not-ready');
    return provider;
  }
  private retainedSelection(source: ProjectMetadataSource, media = this.acknowledgedMedia, local = this.acknowledgedLocalChanges, preparation?: MetadataReadPorts) {
    const acknowledged = new Set(media); let work = 0;
    for (const change of source.read().history.changes) {
      if (++work > this.limits.maxWork) fail('retained-media-limit');
      if (!local.has(change.id)) continue;
      for (const w of change.writes) {
        if (++work > this.limits.maxWork) fail('retained-media-limit');
        if (w.path[0] === 'mediaResourcesById' && w.path.length === 2 && w.value.kind === 'value') {
          const record = w.value.value as JsonObject;
          if (record && typeof record === 'object' && record.blob && typeof record.blob === 'object')
            for (const ref of recordBlobRefs(record)) acknowledged.add(blobKey(ref));
        }
      }
    }
    return async (record: JsonObject): Promise<boolean> => !!this.media &&
      (recordBlobRefs(record).every(ref=>acknowledged.has(blobKey(ref))) || (this.media.retained ? await this.media.retained(record, preparation) : true));
  }
  private providerReady(provider: ProjectProviderRead): boolean {
    if(!metadataProviderReady(provider,this.limits))return false;
    if(provider.kind==='scene-provider')this.modelFacts?.assertProvider?.(provider);
    return true;
  }

  async create(records: { schema: JsonObject; identity: JsonObject } & JsonObject): Promise<MetadataSessionRead> {
    return this.createFromSource(ProjectMetadataSource.bootstrap(records.schema, records.identity, this.limits).initialize(records));
  }
  /** Host-retained initialization originals; never a package importer. */
  async createFromSource(source: ProjectMetadataSource): Promise<MetadataSessionRead> {
    return underWriteLease(this.fs, async () => {
      await assertReviewEditSlot(this.fs, this.limits);
      if ((await this.read()).state !== 'empty') fail('workspace-not-empty');
      const initialChanges = source.originalChanges();
      if (initialChanges.length !== 2) fail('initialization-source');
      const transactionId = newId();
      this.retained = { start: { transactionId, repositoryId: transactionId, predecessor: null,
        purpose: 'initialize', proof: source.proof, baseHeads: [], ...capabilityFields(source.requiredCapabilities) }, parts: initialChanges };
      await this.checked(source, true);
      return this.resume();
    });
  }

  async editCaption(expectedToken: string, captionId: string, field: 'title' | 'body', text: string): Promise<MetadataSessionRead> {
    return this.editCaptionTexts(expectedToken, captionId, { [field]: text });
  }
  async editCaptionTexts(expectedToken: string, captionId: string, edits: Readonly<Partial<Record<'title' | 'body', string>>>): Promise<MetadataSessionRead> {
    const normalized: Partial<Record<'title' | 'body', string>> = {};
    for (const [field, text] of Object.entries(edits)) {
      if ((field !== 'title' && field !== 'body') || typeof text !== 'string') return fail('caption-field');
      normalized[field] = normalizeCaptionText(field, text);
    }
    return this.edit(expectedToken, { kind: 'editCaption', captionId, edits: normalized });
  }

  async edit(expectedToken: string, command: MetadataEdit, editor?: LocalEditorContext): Promise<MetadataSessionRead> {
    editor = captureEditor(editor);
    command = canonicalMetadataEdit(command, this.limits);
    let acceptRecord: (() => void) | undefined;
    return underWriteLease(this.fs, async lease => {
      const live = isLiveRecordEdit(command) ? command : undefined;
      const ready = this.last.state === 'ready' && this.acknowledgmentsLoaded && !!this.verifiedPublications && !this.retained;
      const chain = this.verifiedPublications;
      const confirmedEdits = ready && live && this.confirmedEdits?.chain === chain ? this.confirmedEdits?.entries : undefined;
      // Only a completed and read-back record edit can carry these entries to the next command.
      this.confirmedEdits = undefined;
      const commit = live && ready ? selectedTextCommit(this.fs, this.storage, lease) : undefined;
      if (commit && live) {
        const timing = live.kind === 'editCaption' ? 'text' : live.kind === 'createTag' ? 'tag.create' : 'tag.assign';
        const { candidate, transaction, prepared, projected } = await commit.prepare(async ports => {
          const textChain = this.last.state === 'ready' && this.acknowledgmentsLoaded && !this.retained ? this.verifiedPublications : undefined;
          await this.measure(`${timing}.slot`, () => assertReviewEditSlot(ports.fs, this.limits, undefined, undefined, textChain));
          const candidate = await this.measure(`${timing}.base`, () => this.readRecordCandidate(ports, live,
            this.verifiedPublications === chain ? confirmedEdits : undefined));
          const { state, source, provider } = candidate.read;
          if (state !== 'ready' || !source || !provider || source.token !== expectedToken || !candidate.commandBase) return fail('command-not-ready');
          if (provider.kind !== 'scene-provider' || provider.token !== source.token) return fail('provider-not-ready');
          const transactionId = newId(), prepared = await this.measure(`${timing}.plan`, async () =>
            source.prepareEdit(expectedToken, live, provider, transactionId, undefined, editor));
          const parts = source.changesForPreparedEdit(prepared);
          if (!parts.length) return { candidate, transaction: null, prepared, projected: provider };
          if (parts.length !== 1) return fail('text-commit-state');
          if (live.kind === 'editCaption') source.assertCaptionTextChange(parts[0]!, live.captionId, provider);
          else source.assertTagAddition(parts[0]!, live, provider);
          const projected = await this.measure(`${timing}.project`, () => this.projectRecordEdit(prepared, provider));
          const transaction = { liveRecord: true as const, start: { transactionId, repositoryId: candidate.commandBase.repositoryId,
            predecessor: candidate.commandBase.transactionId, purpose: 'localCommand' as const, proof: source.proof, baseHeads: source.heads,
            ...capabilityFields(capabilityUnion(readRequiredCapabilities(candidate.commandBase.requiredCapabilities), prepared.requiredCapabilities)) }, parts };
          return { candidate, transaction, prepared, projected };
        });
        if (!transaction) {
          acceptRecord = () => { this.adoptRead(candidate); };
          return candidate.read;
        }
        const { priorPublications, localChanges, acknowledged } = candidate;
        if (transaction.parts.length !== 1 || !priorPublications || !localChanges || !acknowledged) return fail('text-commit-state');
        if (candidate.witnessWork === undefined || candidate.witnessWork + 1 > this.limits.maxWork) return fail('retained-media-limit');
        const { transactionId, repositoryId } = transaction.start;
        return commit.write(transactionId, this.repository.documentId(repositoryId), async ports => {
          if (confirmedEdits && this.verifiedPublications !== chain) return fail('command-base-changed');
          const entries = await this.measure(`${timing}.write-base`, () => new TransactionJournal(ports.fs, this.limits).entries(confirmedEdits));
          if ((confirmedEdits && this.verifiedPublications !== chain) || this.retained ||
            !matchesPublishedBase(entries, priorPublications, 0)) return fail('command-base-changed');
          // Claim the edit only after the fresh on-disk base check succeeds.
          this.adoptRead(candidate);
          this.retained = transaction;
          const assertConfirmedEdits = () => {
            if (confirmedEdits && this.verifiedPublications !== priorPublications) return fail('publication-readback');
          };
          const completed = await this.commitLiveRecord(ports, entries, candidate.read.source!, prepared, projected, live, transaction,
            confirmedEdits, assertConfirmedEdits);
          const nextLocal = new Set(localChanges).add(completed.hash);
          acceptRecord = () => {
            ports.assertCanAcknowledge();
            if (this.retained !== transaction) return fail('text-commit-state');
            assertConfirmedEdits();
            this.retained = null;
            this.adoptRead({ read: completed.read, priorPublications: completed.chain, witnessWork: candidate.witnessWork! + 1, acknowledged, localChanges: nextLocal });
            const entries = confirmedEdits ?? new Map<string, PublishedJournalEntry>();
            this.confirmedEdits = { chain: completed.chain, entries: entries.set(transactionId, completed.tip) };
          };
          return completed.read;
        });
      }
      await assertReviewEditSlot(this.fs, this.limits);
      const candidate = live?.kind === 'editCaption'
        ? await withMetadataRead(this.fs, this.storage, ports => this.readCandidate(undefined, ports, true))
        : undefined;
      const read = candidate ? this.adoptRead(candidate) : await this.read();
      if (read.state !== 'ready' || !read.source || !read.provider || read.source.token !== expectedToken) return fail('command-not-ready');
      const prior = candidate?.commandBase ?? journalCommandBase(observeJournal(await this.journal.entries()));
      const durable = candidate ? read.source : await this.repository.read(prior.repositoryId, prior.proof);
      if (!durable || durable.token !== read.source.token) return fail('command-base-changed');
      const provider = candidate ? read.provider : await this.checked(durable, false);
      if (candidate && (provider.kind !== 'scene-provider' || provider.token !== durable.token)) fail('provider-not-ready');
      const transactionId = newId();
      if (command.kind === 'createAttachment') {
        if (!this.media || provider.kind !== 'scene-provider') fail('media-unconnected');
        planMetadataEdit(provider as Extract<ProjectProviderRead, { kind: 'scene-provider' }>, command, this.limits);
        this.media!.assertIntroduction?.(provider as Extract<ProjectProviderRead,{kind:'scene-provider'}>,command.media);
        this.retained = { start: { transactionId, repositoryId: prior.repositoryId, predecessor: prior.transactionId,
          purpose: 'localCommand', proof: durable.proof, baseHeads: durable.heads,
          ...capabilityFields(capabilityUnion(readRequiredCapabilities(prior.requiredCapabilities), editor.kind === 'self-declared' ? [EDITOR_CAPABILITY] : [], command.media.portableDisplay ? [PORTABLE_MEDIA_CAPABILITY] : [])) }, parts: [],
          stagedBlobs: [...recordBlobRefs(command.media)], introduction: { source: durable, command, editor } };
        return this.resume();
      }
      let pointProof;
      if ((command.kind === 'addPin' || command.kind === 'movePin') && command.anchor.kind === 'asset' && command.anchor.hitEvidence?.method === 'point-cloud') {
        if (!this.modelFacts?.preparePointAnchor || provider.kind !== 'scene-provider') fail('point-anchor-unconnected');
        const owned = await this.modelFacts!.preparePointAnchor!(durable, provider as Extract<ProjectProviderRead, { kind: 'scene-provider' }>, command);
        if (json(owned) !== json(command.anchor)) fail('point-anchor-position');
        pointProof = issuePointAnchorProof(durable, command, transactionId);
      }
      const transaction = await this.prepareEditTransaction(durable, provider, prior, command, expectedToken, transactionId, editor, pointProof);
      if (!transaction) return read;
      this.retained = transaction;
      return this.resume();
    }, () => acceptRecord?.());
  }

  private async prepareEditTransaction(durable: ProjectMetadataSource, provider: ProjectProviderRead, prior: JournalCommandBase,
    command: MetadataEdit, expectedToken: string, transactionId: string, editor: LocalEditorContext | undefined, pointProof?: PointAnchorProof): Promise<MetadataProjectSession['retained']> {
    const prepared = durable.prepareEdit(expectedToken, command, provider, transactionId, pointProof, editor);
    const parts = durable.changesForPreparedEdit(prepared);
    if (!parts.length) return null;
    const facts = await this.prepareModelFacts(durable, prepared);
    if (!facts) await this.checked(prepared, false);
    await this.verifyDelta(await reactivatedCaptionMedia(durable, prepared, this.limits), prepared.requiredCapabilities.includes(PORTABLE_MEDIA_CAPABILITY) ? prepared.mediaRecords() : undefined);
    return { start: { transactionId, repositoryId: prior.repositoryId, predecessor: prior.transactionId,
      purpose: 'localCommand', proof: durable.proof, baseHeads: durable.heads,
      ...capabilityFields(capabilityUnion(readRequiredCapabilities(prior.requiredCapabilities), prepared.requiredCapabilities)) }, parts,
      ...(facts ? { modelFacts: { plan: facts, next: prepared }, stagedBlobs: facts.stagedBlobs?.map(b => JSON.parse(json(b)) as JsonObject) } : {}) };
  }

  /** Accepted full-source receive only. No package wire, new body staging or exchange-base update. */
  async receiveFullSource(expectedToken: string, input: FullMetadataSource): Promise<MetadataSessionRead> {
    const captured = copyFullSource(input, this.limits);
    const remote = ProjectMetadataSource.fromFullSource(captured.metadataBytes, captured.proof, this.limits);
    if (json(remote.heads) !== json(captured.remoteHeads)) fail('remote-source-heads');
    const metadataSha256 = await digest(captured.metadataBytes);
    return underWriteLease(this.fs, async () => {
      await assertReviewEditSlot(this.fs, this.limits);
      const read = await this.read();
      if (read.state !== 'ready' || !read.source || read.source.token !== expectedToken) return fail('receive-not-ready');
      const prior = journalCommandBase(observeJournal(await this.journal.entries()));
      const base = await this.repository.read(prior.repositoryId, prior.proof);
      if (!base || base.token !== read.source.token) return fail('receive-base-changed');
      const { parts, final } = planRemoteChanges(base, remote, this.limits);
      // Validate the final required content/candidates without observing a transient prefix.
      const facts = await this.prepareModelFacts(base, final);
      if (facts?.stagedBlobs?.length) fail('receive-new-body-unconnected');
      if (!facts) await this.checked(final, false);
      if (!parts.length) return read;
      this.retained = { start: { transactionId: newId(), repositoryId: prior.repositoryId,
        predecessor: prior.transactionId, purpose: 'remotePackageMerge', proof: base.proof, baseHeads: base.heads,
        ...capabilityFields(capabilityUnion(readRequiredCapabilities(prior.requiredCapabilities), final.requiredCapabilities)) },
        parts, ...(facts ? { modelFacts: { plan: facts, next: final } } : {}), remote: { bytes: captured.metadataBytes, proof: {
          source: { packageId: captured.packageId, metadataSha256, metadataByteLength: captured.metadataBytes.length,
            metadataEnvelope: captured.proof.envelope, remoteHeads: remote.heads }, expectedFinalHeads: final.heads } } };
      return this.resume();
    });
  }

  async retry(): Promise<MetadataSessionRead> { return underWriteLease(this.fs, async () => {
    this.confirmedEdits = undefined;
    await assertReviewEditSlot(this.fs, this.limits);
    if ((await this.sceneAppendStates()).length) return fail('scene-append-recovery-required');
    if (this.retained?.liveRecord) {
      const { start, parts } = this.retained;
      const published = await this.read(true);
      if (published.state !== 'pending' || !published.source || published.provider?.kind !== 'scene-provider')
        return fail('published-source-missing');
      if (published.publication === start.transactionId) {
        // A published view can omit an unexpected head from the actual document.
        await this.repository.confirmPublishedEdit(start.repositoryId, start.baseHeads, published.source.heads, parts[0]!);
      }
    }
    return this.resume();
  }); }

  async sceneAppendStates(entries?: Awaited<ReturnType<TransactionJournal['entries']>>): Promise<SceneAppendState[]> {
    return this.readSceneAppendStates(this.fs, this.journal, entries);
  }
  private async readSceneAppendStates(fs: ProjectWorkspaceFS, journal: TransactionJournal, entries?: readonly JournalEntry[]): Promise<SceneAppendState[]> {
    const ids = await sceneAppendIds(fs, this.limits);
    if (!ids.length) return [];
    try { entries ??= await journal.entries(); }
    catch { return ids.map(id => ({ id, state: 'repair-required' })); }
    const result: SceneAppendState[] = [];
    for (const id of ids) {
      const entry = entries.find(e => e.start.transactionId === id);
      if (entry?.publication && entry.start.purpose === 'appendScene') continue;
      try {
        const read = await readSceneAppend(fs, id, this.limits);
        if (!read.abandoned) result.push({ id, state: entry?.prepared ? 'prepared' : read.binding ? 'input-required' : 'unbound', cancellable: !entry });
      } catch { result.push({ id, state: 'repair-required' }); }
    }
    return result;
  }

  async appendScene(id: string, expectedPublication: string, expectedToken: string, review: ReviewArchive, editor?: LocalEditorContext) {
    editor = captureEditor(editor);
    return underWriteLease(this.fs, async () => {
      await this.assertReceiveSlot(id);
      await this.assertOutputSlot();
      const current = await this.read();
      if (current.state !== 'ready' || current.publication !== expectedPublication || current.source?.token !== expectedToken)
        throw Error('追加先が更新されました。選び直して内容を確認してください。');
      const entries = await this.journal.entries(), prior = journalCommandBase(observeJournal(entries));
      const base = await this.repository.read(prior.repositoryId, prior.proof);
      if (!base || base.token !== expectedToken) return fail('scene-append-base');
      const plan = await planSceneAppend(base, review, this.limits, id, editor);
      const facts = await this.sceneAppendFacts(base, plan.next, review);
      const input: SceneAppendInput = { ...(plan.sceneIds.length === 1 ? { schema: 'lociview-scene-append-1' as const } :
        { schema: 'lociview-scene-append-2' as const, sceneIds: plan.sceneIds }), id, archive: plan.archive, snapshot: plan.snapshot,
        proof: base.proof, predecessor: prior.transactionId, baseHeads: base.heads, sceneId: plan.sceneId, recipe: plan.reconstruction, records: plan.records,
        change: { sha256: await digest(plan.bytes), byteLength: plan.bytes.length }, blobs: plan.blobs, stagedBlobs: [...(facts.stagedBlobs ?? [])] };
      const job = await writeSceneAppend(this.fs, input, plan.bytes, this.limits);
      const start = this.sceneAppendStart(input, job.binding!, prior, plan.next);
      this.retained = { start, parts: [plan.bytes], stagedBlobs: input.stagedBlobs, modelFacts: { plan: facts, next: plan.next } };
      return { read: await this.resume(), sceneId: input.sceneId };
    });
  }

  async completedSceneAppend(id: string) {
    const entry = (await this.journal.entries()).find(item => item.start.transactionId === id);
    if (!entry?.publication || entry.start.purpose !== 'appendScene') return undefined;
    const { input } = await readSceneAppend(this.fs, id, this.limits);
    const read = await this.read();
    if (!read.source || read.state === 'repair-required') return fail('scene-append-publication');
    return { read, sceneId: input.sceneId };
  }

  private async sceneAppendFacts(base: ProjectMetadataSource, next: ProjectMetadataSource, review: ReviewArchive) {
    if (!this.modelFacts?.planReceived || !this.media) return fail('scene-append-unconnected');
    const facts = await this.modelFacts.planReceived(base, next, ref => review.archive.entryBlob(`blobs/sha256/${ref.digest}`),
      incomingBlobs(review.archive.control.manifest.blobs));
    if (facts.baseToken !== base.token || facts.finalToken !== next.token) return fail('scene-append-facts');
    return facts;
  }

  private sceneAppendStart(input: SceneAppendInput, binding: NonNullable<JournalStart['sceneAppend']>, prior: JournalCommandBase, next: ProjectMetadataSource): JournalStart {
    return { transactionId: input.id, predecessor: prior.transactionId, repositoryId: prior.repositoryId, purpose: 'appendScene',
      sceneAppend: binding, proof: input.proof, baseHeads: [...input.baseHeads],
      ...capabilityFields(capabilityUnion(readRequiredCapabilities(prior.requiredCapabilities), next.requiredCapabilities)) };
  }

  async retrySceneAppend(id: string, file?: Blob) {
    return underWriteLease(this.fs, async () => {
      const entries = await this.journal.entries(), own = entries.find(e => e.start.transactionId === id);
      const job = await readSceneAppend(this.fs, id, this.limits), { input, bytes, binding } = job;
      if (job.abandoned || !bytes || !binding || own && own.start.purpose !== 'appendScene') return fail('scene-append-unbound');
      if (own?.publication) return (await this.completedSceneAppend(id)) ?? fail('scene-append-publication');
      await this.assertReceiveSlot(id);
      if (own?.prepared) {
        this.retained = null;
        return { read: await this.resume(), sceneId: input.sceneId };
      }
      if (!file) throw Error('続けるには元のシーンZIPを選んでください。');
      const observation = observeJournal(entries), prior = observation.effectivePublication;
      if (!prior || input.predecessor !== observation.terminal?.start.transactionId || json(input.proof) !== json(prior.start.proof) ||
        json(input.baseHeads) !== json(prior.publication!.heads)) throw Error('追加先が更新されました。この追加を取りやめてから選び直してください。');
      const base = await this.repository.read(prior.start.repositoryId, prior.start.proof);
      if (!base || json(base.heads) !== json(input.baseHeads)) return fail('scene-append-base');
      const selected = await PackageArchive.inspect(file).catch(() => { throw Error('元のシーンZIPを確認できません。選び直してください。'); });
      if (selected.sha256 !== input.archive.sha256 || selected.byteLength !== input.archive.byteLength)
        throw Error('選んだファイルは元のシーンZIPと異なります。');
      const review = await ReviewArchive.fromSelectedArchive(selected, this.limits);
      const plan = await planSceneAppend(base, review, this.limits, id, undefined, { input, bytes });
      const facts = await this.sceneAppendFacts(base, plan.next, review);
      const start = this.sceneAppendStart(input, binding, journalCommandBase(observation), plan.next);
      this.retained = { start, parts: [bytes], stagedBlobs: input.stagedBlobs, modelFacts: { plan: facts, next: plan.next } };
      return { read: await this.resume(), sceneId: input.sceneId };
    });
  }

  async cancelSceneAppend(id: string) {
    return underWriteLease(this.fs, async () => {
      if ((await this.journal.entries()).some(entry => entry.start.transactionId === id)) return fail('scene-append-started');
      await abandonSceneAppend(this.fs, id, this.limits);
      if (this.retained?.start.transactionId === id) this.retained = null;
      return this.read();
    });
  }

  cleanupOutputAttempts(expectedToken: string, store: OriginBlobStore, locks: LockManager) {
    this.invalidateBackupHistory();
    return underWriteLease(this.fs, () => cleanOutputArtifacts(locks, async () => {
      const before = await this.outputReady();
      if (before.source!.token !== expectedToken) return fail('output-stale');
      const result = await removeOutputAttempts(this.fs, store, this.limits);
      const after = await this.outputReady();
      if (after.source!.token !== before.source!.token || after.publication !== before.publication ||
          json(after.source!.proof) !== json(before.source!.proof)) return fail('output-cleanup-changed');
      return result;
    }));
  }
  // One readiness check and its immediate read-only consumer. Never keep a
  // decoded image, a File, or permission to skip a check on the Session.
  private async confirmBackupPlan(plan: Awaited<ReturnType<typeof BackupSourceCapture.prepareCheckpointInput>>,
    store: OriginBlobStore, lease: object, signal?: AbortSignal, timing?: BackupOutputTiming) {
    const sizes = new Map<string, number>();
    const active = () => {
      signal?.throwIfAborted();
      this.fs.mutationAuthority.assertWorkspaceWriteAuthorized();
      if (!hasBackupLease(this.fs, 'manual', lease)) fail('backup-phase-lease');
    };
    let input: CheckpointProtection['input'];
    let expired = false;
    const present = (owner: Pick<OriginBlobStore, 'openReadOnly'>, ref: JsonObject | StoredBlobRef) => {
      if (expired || owner !== store) return false;
      active();
      return ref.algorithm === 'sha256' && typeof ref.digest === 'string' && typeof ref.byteLength === 'number' &&
        sizes.get(ref.digest) === ref.byteLength;
    };
    try {
      const candidate = await this.outputCandidate(signal, lease, (observed, ref) => {
        if (observed === store && ref.algorithm === 'sha256' && typeof ref.digest === 'string' &&
            typeof ref.byteLength === 'number') sizes.set(ref.digest, ref.byteLength);
      }, { captureEvidence: true, timing, inspect: async current => { input = current.input; } });
      active();
      if (!input) return fail('backup-input-missing');
      const capture = await plan.confirm(present, input);
      active();
      return { capture, read: candidate.read, bases: input.table };
    } finally {
      expired = true;
      sizes.clear();
    }
  }

  private async outputReady(signal?: AbortSignal, manualLease?: object) {
    return this.adoptRead(await this.outputCandidate(signal, manualLease));
  }

  private async outputCandidate(signal?: AbortSignal, manualLease?: object, presentBody?: PresentBodyObserver,
    checkpoint?: { captureEvidence: boolean; timing?: BackupOutputTiming; ownId?: string; inspect(current: CheckpointProtection): Promise<void> }) {
    this.confirmedEdits = undefined;
    let candidate: Awaited<ReturnType<MetadataProjectSession['readCandidate']>> | undefined;
    await withMetadataRead(this.fs, this.storage, async ports => {
      const { fs } = ports;
      await OutputIntegrityRead.run(fs, this.limits, signal, async integrity => {
        await withReceiveJobDiscovery(fs, this.receiveStore(), this.limits, async (rows, entries) => {
          await assertReviewEditSlot(fs, this.limits, undefined, integrity, undefined, entries);
          candidate = await this.readCandidate(integrity, ports, false, false, undefined, entries,
            hasBackupLease(this.fs, 'manual', manualLease) ? 'backup' : 'ordinary', presentBody,
            checkpoint && manualLease ? { lease: manualLease, capture: checkpoint.captureEvidence } : undefined);
          integrity.assertOwner(fs, this.limits);
          const read = candidate.read; if (read.state !== 'ready' || !read.source || !read.publication) return fail('output-not-ready');
          for (const row of rows) {
            const observed = await row.read();
            if (observed.state === 'abandoned') continue;
            if (observed.state !== 'started' || !observed.kinds.some(kind => ['baseRecorded', 'contributionPublished', 'contributionAlreadyPresent', 'cleanPublished', 'cancelled'].includes(kind))) return fail('output-receive-pending');
            integrity.assertOwner(fs, this.limits);
          }
          if (checkpoint) {
            if (!hasBackupLease(this.fs, 'manual', manualLease) || candidate.backupRoot === undefined) return fail('backup-phase-lease');
            const proof = structuredClone(read.source.proof), bases = new WorkspaceBaseStore(fs, this.limits, proof, manualLease);
            // The exclusive slot scan already admits every workspace, including
            // its completion proof. Use that observation only in this same read.
            const outputs = await measureBackupOutput(checkpoint.timing, checkpoint.captureEvidence ? 'slot-before' : 'slot-finish',
              () => this.assertOutputSlot(checkpoint.ownId, fs, manualLease));
            await checkpoint.inspect(await bases.checkpointProtection(entries, candidate.backupRoot, checkpoint.captureEvidence, outputs));
            integrity.assertOwner(fs, this.limits);
          }
        }, integrity);
      }, this.timing && (milliseconds => { try { this.timing?.('metadata.output.archive-inspect', milliseconds); } catch { /* Diagnostics have no authority. */ } }));
    }, checkpoint && manualLease ? { manualPreparation: manualLease } : undefined);
    if (!candidate) return fail('output-not-ready');
    signal?.throwIfAborted(); this.fs.mutationAuthority.assertEditable();
    // Keep only the state used by adoptRead. In particular the restored
    // source and evidence bytes must not live through archive creation.
    const { read, acknowledged, localChanges, priorPublications, witnessWork } = candidate;
    return { read, acknowledged, localChanges, priorPublications, witnessWork };
  }
  private async captureBackup(lease: object, read: MetadataSessionRead, expectedToken: string, store: OriginBlobStore, signal?: AbortSignal, timing?: BackupOutputTiming) {
    this.confirmedEdits = undefined;
    const source = read.source!;
    if (hasBackupLease(this.fs, 'manual', lease)) {
      const assertOwner = () => {
        this.fs.mutationAuthority.assertWorkspaceWriteAuthorized();
        if (!hasBackupLease(this.fs, 'manual', lease)) fail('backup-phase-lease');
      };
      const capture = await BackupSourceCapture.prepareCheckpointInput(read, expectedToken, store, this.limits, assertOwner, signal);
      signal?.throwIfAborted(); assertOwner();
      return capture;
    }
    await measureBackupOutput(timing, 'slot-before', () => this.assertOutputSlot(undefined, this.fs, lease));
    const observed = await withMetadataRead(this.fs, this.storage, async ports => {
      let candidate: Awaited<ReturnType<MetadataProjectSession['readCandidate']>> | undefined;
      const capture = await BackupSourceCapture.prepareManualOutput({ read: async () => {
        candidate = await this.readCandidate(undefined, ports);
        return candidate.read;
      } }, expectedToken, new WorkspaceBaseStore(ports.fs, this.limits, source.proof), store, this.limits, signal);
      if (!candidate) return fail('output-not-ready');
      return { capture, candidate };
    });
    signal?.throwIfAborted(); this.fs.mutationAuthority.assertEditable();
    this.adoptRead(observed.candidate); return observed.capture;
  }
  private async finishWorkspaceOutput(job: WorkspaceOutputJob, store: OriginBlobStore, signal?: AbortSignal) {
    job.assertOwner(this.fs); const current = await this.outputReady(signal);
    if (json(current.source!.proof) !== json(job.source.proof)) return fail('output-lineage');
    await this.assertOutputSlot(job.id);
    const { bases } = await validateOutputProtection(this.fs, job, store, this.limits);
    await bases.preflightRecord(job.baseRecord(), job.originalEvidence()); await job.generate(store, signal);
    await job.baseRecorded(await bases.recordGenerated(job)); return { id: job.id, read: current };
  }
  async createWorkspaceOutput(expectedToken: string, store: OriginBlobStore, version: string, signal?: AbortSignal, observePresentation?: BackupPresentationObserver) {
    const result = await underWriteLease(this.fs, async () => {
      const read = await this.outputReady(signal); if (read.source!.token !== expectedToken) return fail('output-stale');
      await this.assertOutputSlot();
      const bases = new WorkspaceBaseStore(this.fs, this.limits, read.source!.proof), snapshot = await bases.snapshot();
      const capture = await WorkspaceSourceCapture.prepare(this, expectedToken, store, this.limits, signal);
      const inspection = await read.source!.inspectOriginal({ maxWork: PACKAGE_LIMITS.inspectionWork, maxNodes: PACKAGE_LIMITS.inspectionNodes });
      const inventory = protectedWorkspaceInventory(inspection.candidates, await bases.payloads(snapshot.records));
      for (const b of inventory.blobs) if (await store.inspect({ algorithm: 'sha256', digest: b.sha256, byteLength: b.byteLength, mediaType: 'application/octet-stream' }) !== 'verified-present') return fail('output-protected-body-missing');
      const job = WorkspaceOutputJob.prepare(this.fs, capture, inventory, snapshot, this.limits, version);
      await bases.preflightRecord(job.baseRecord(), job.originalEvidence()); await job.persist(); return this.finishWorkspaceOutput(job, store, signal);
    });
    if (!signal?.aborted) { try { observePresentation?.(result.read); } catch { /* Presentation cannot reject a completed output. */ } }
    return result.id;
  }
  async resumeWorkspaceOutput(id: string, store: OriginBlobStore, signal?: AbortSignal) {
    return (await underWriteLease(this.fs, async () => this.finishWorkspaceOutput(await WorkspaceOutputJob.open(this.fs, id, this.limits), store, signal))).id;
  }
  async verifyWorkspaceOutput(id: string, file: Blob) {
    return underWriteLease(this.fs, async () => {
      await this.outputReady(); const job = await WorkspaceOutputJob.open(this.fs, id, this.limits);
      await new WorkspaceBaseStore(this.fs, this.limits, job.source.proof).read(); await job.verifySelected(file);
    });
  }
  async cancelWorkspaceOutput(id: string) {
    return underWriteLease(this.fs, async () => {
      if (await WorkspaceOutputJob.state(this.fs, id, this.limits) === 'started') await (await WorkspaceOutputJob.open(this.fs, id, this.limits)).cancel();
      else await WorkspaceOutputJob.abandon(this.fs, id, this.limits);
    });
  }
  private readonly backupHistory = new ManualBackupHistory();
  invalidateBackupHistory() { this.backupHistory.clear(); }
  private async assertOutputSlot(ownId?: string, owner = this.fs, manualLease?: object) {
    if (!manualLease) this.invalidateBackupHistory();
    const excluded = ownId, limits = { ...this.limits };
    const outputs: { job: WorkspaceOutputJob; kinds: readonly string[] }[] = [];
    return withMetadataRead(owner, undefined, ({ fs }) => withOutputJobDiscovery(fs, limits, async rows => {
      for (const row of rows) {
        if (row.key.id === excluded && (!manualLease || row.key.kind === 'backup')) continue;
        if (row.key.kind === 'backup' && BackupOutputJob.previouslyCompleted(this.fs, manualLease, row.key.id)) continue;
        const observation = await row.read(), state = observation.state;
        if (state === 'abandoned') continue;
        if (state !== 'started') return fail('output-pending');
        if (observation.state !== 'started' || !observation.kinds.some(kind => kind === 'cancelled' ||
          kind === (row.key.kind === 'workspace' ? 'baseRecorded' : 'artifactVerified'))) return fail('output-pending');
        if (manualLease && observation.job instanceof WorkspaceOutputJob)
          outputs.push({ job: observation.job, kinds: observation.kinds });
      }
      return outputs;
    }, manualLease));
  }
  private async finishContributionOutput(job: ContributionOutputJob, store: OriginBlobStore, signal?: AbortSignal) {
    job.assertOwner(this.fs); const current = await this.outputReady(signal);
    if (json(current.source!.proof) !== json(job.source.proof)) return fail('output-lineage');
    await this.assertOutputSlot(job.id);
    await validateOutputProtection(this.fs, job, store, this.limits);
    await job.generate(store, signal); return job.id;
  }
  async createContributionOutput(expectedToken: string, selection: ContributionBaseSelection, store: OriginBlobStore, version: string, signal?: AbortSignal) {
    selection = structuredClone(selection);
    return underWriteLease(this.fs, async () => {
      const read = await this.outputReady(signal); if (read.source!.token !== expectedToken) return fail('output-stale');
      await this.assertOutputSlot();
      const bases = new WorkspaceBaseStore(this.fs, this.limits, read.source!.proof), snapshot = await bases.snapshot();
      const base = await VerifiedContributionBase.select(bases, selection, store, this.limits, signal);
      const capture = await ContributionSourceCapture.prepare(this, expectedToken, base, store, this.limits, signal);
      const inspection = await read.source!.inspectOriginal({ maxWork: PACKAGE_LIMITS.inspectionWork, maxNodes: PACKAGE_LIMITS.inspectionNodes });
      const inventory = protectedWorkspaceInventory(inspection.candidates, await bases.payloads(snapshot.records));
      const job = ContributionOutputJob.prepare(this.fs, capture, inventory, snapshot, this.limits, version);
      await validateOutputProtection(this.fs, job, store, this.limits);
      const current = await this.outputReady(signal);
      if (current.source!.token !== expectedToken || current.publication !== capture.publication) return fail('output-stale');
      await job.persist(); return this.finishContributionOutput(job, store, signal);
    });
  }
  async resumeContributionOutput(id: string, store: OriginBlobStore, signal?: AbortSignal) {
    return underWriteLease(this.fs, async () => this.finishContributionOutput(await ContributionOutputJob.open(this.fs, id, this.limits), store, signal));
  }
  async verifyContributionOutput(id: string, file: Blob, store: OriginBlobStore) {
    return underWriteLease(this.fs, async () => {
      const current = await this.outputReady(), job = await ContributionOutputJob.open(this.fs, id, this.limits);
      if (json(current.source!.proof) !== json(job.source.proof)) return fail('output-lineage');
      await validateOutputProtection(this.fs, job, store, this.limits); await job.verifySelected(file, store);
    });
  }
  async cancelContributionOutput(id: string) {
    return underWriteLease(this.fs, async () => {
      if (await ContributionOutputJob.state(this.fs, id, this.limits) === 'started') await (await ContributionOutputJob.open(this.fs, id, this.limits)).cancel();
      else await ContributionOutputJob.abandon(this.fs, id, this.limits);
    });
  }

  /** This job has just confirmed the full inventory before persisting inputs.
   * Keep its next display candidate private until the writer reopens every
   * matching body and the closed archive is independently verified. */
  private async archiveCandidate(job: BackupOutputJob, store: OriginBlobStore, lease: object, publication: string,
    signal?: AbortSignal, timing?: BackupOutputTiming) {
    const sizes = new Map(job.manifest().blobs.map(b => [b.sha256, b.byteLength]));
    const active = () => {
      signal?.throwIfAborted();
      this.fs.mutationAuthority.assertWorkspaceWriteAuthorized();
      if (!hasBackupLease(this.fs, 'manual', lease)) fail('backup-phase-lease');
    };
    active();
    try {
      const candidate = await this.outputCandidate(signal, lease, {
        hasVerified: (owner, ref) => {
          if (owner !== store || ref.algorithm !== 'sha256' || typeof ref.digest !== 'string' ||
            typeof ref.byteLength !== 'number' || sizes.get(ref.digest) !== ref.byteLength) return false;
          active();
          store.assertReadSize(ref, { maxBlobBytes: PACKAGE_LIMITS.blobBytes,
            maxChunkBytes: PACKAGE_LIMITS.chunkBytes, maxChunks: PACKAGE_LIMITS.streamChunks });
          return true;
        },
      }, {
        captureEvidence: false, timing, ownId: job.id,
        inspect: async basis => {
          await measureBackupOutput(timing, 'protection-finish', () => validateArchiveCoverage(this.fs, job, this.limits, basis));
        },
      });
      active();
      if (candidate.read.publication !== publication || candidate.read.source?.token !== job.source.token ||
          json(candidate.read.source.proof) !== json(job.source.proof)) return fail('output-stale');
      return candidate;
    } finally { sizes.clear(); }
  }

  private async finishBackupOutput(job: BackupOutputJob, store: OriginBlobStore, signal?: AbortSignal, timing?: BackupOutputTiming,
    immediateFile = false, checkpoint?: { lease: object; publication: string }) {
    job.assertOwner(this.fs);
    const manualLease = checkpoint?.lease;
    // §32. When delivering immediately from a single selected destination,
    // inspect the live history again at handoff. Generate only from fixed inputs.
    const prepared = await measureBackupOutput(timing, 'ready-finish', async () => {
      if (!checkpoint) {
        const candidate = await this.outputCandidate(signal);
        const current = this.adoptRead(candidate);
        if (json(current.source!.proof) !== json(job.source.proof)) return fail('output-lineage');
        await measureBackupOutput(timing, 'slot-finish', () => this.assertOutputSlot(job.id));
        await measureBackupOutput(timing, 'protection-finish', () => validateOutputProtection(this.fs, job, store, this.limits));
        return candidate;
      }
      signal?.throwIfAborted();
      if (immediateFile && await job.confirmInventory(checkpoint.lease)) return;
      return this.archiveCandidate(job, store, checkpoint.lease, checkpoint.publication, signal, timing);
    });
    let file: BackupFileHandoff | undefined;
    await measureBackupOutput(timing, 'job', () => job.generate(store, signal, timing, immediateFile ? next => { file = next; } : undefined, manualLease));
    const verified = file;
    const candidate = verified ? await measureBackupOutput(timing, 'handoff-protection', async () => {
      if (!checkpoint) {
        await validateOutputProtection(this.fs, job, store, this.limits);
        return prepared;
      }
      // This invocation just verified the closed ZIP and its receipt. Reopen
      // the protected history, not the device copies already inside that ZIP.
      if (verified.id !== job.id || verified.token !== job.source.token || verified.blob.size !== verified.archive.byteLength)
        return fail('output-readback');
      if (!prepared) return this.archiveCandidate(job, store, checkpoint.lease, checkpoint.publication, signal, timing);
      await withMetadataRead(this.fs, undefined, async ({ fs }) => {
        const bases = new WorkspaceBaseStore(fs, this.limits, structuredClone(job.source.proof), checkpoint.lease);
        await validateArchiveCoverage(this.fs, job, this.limits, await bases.freshCheckpointProtection());
      }, { manualReadback: checkpoint.lease });
      return prepared;
    }) : prepared;
    if (!candidate) {
      signal?.throwIfAborted();
      return fail('output-readback');
    }
    // The manifest includes retained base evidence; source flags alone are not
    // enough to describe the actual file's reader/privacy requirements.
    const manifest = job.manifest(), names = hasEditorCapability(manifest.requiredCapabilities);
    const output: CompletedBackupDisplay = Object.freeze({ id: job.id, purpose: 'backup', state: 'generated', token: job.source.token,
      ...(job.label !== undefined ? { label: job.label } : {}),
      ...(names ? { includesDeclaredEditorNames: true, requiresEditorAttributionReader: true } : {}),
      ...(hasPortableMediaCapability(manifest.requiredCapabilities) ? { requiresPortableMediaReader: true } : {}),
      ...(hasScenePlacementCapability(manifest.requiredCapabilities) ? { requiresScenePlacementReader: true } : {}) });
    const adopt = checkpoint && (() => this.adoptRead(candidate));
    return { id: job.id, read: candidate.read, output, file, adopt };
  }
  async createManualCheckpoint(expectedToken: string, label: string | undefined, store: OriginBlobStore, version: string, signal?: AbortSignal, timing?: BackupOutputTiming,
    observePresentation?: BackupPresentationObserver, observeFile?: BackupFileObserver) {
    checkedBackupLabel(label);
    let commitHistory: (() => void) | undefined;
    let adopt: (() => void) | undefined;
    const result = await underWriteLease(this.fs, async lease => {
      commitHistory = this.backupHistory.begin(this.fs, lease);
      const manual = hasBackupLease(this.fs, 'manual', lease);
      const read = await measureBackupOutput(timing, 'ready-before', async () => {
        signal?.throwIfAborted();
        const last = this.last;
        if (manual && !this.retained && this.acknowledgmentsLoaded && this.verifiedPublications &&
            last.state === 'ready' && last.publication && last.source?.token === expectedToken &&
            last.provider?.kind === 'scene-provider' && last.provider.token === expectedToken) return last;
        if (manual) return (await this.outputCandidate(signal, lease)).read;
        return this.outputReady(signal, lease);
      });
      if (read.source!.token !== expectedToken) return fail('output-stale');
      const plan = await measureBackupOutput(timing, 'capture', () => this.captureBackup(lease, read, expectedToken, store, signal, timing));
      const prepare = async (capture: BackupSourceCapture) => {
        const job = BackupOutputJob.prepare(this.fs, capture, this.limits, version, label);
        await measureBackupOutput(timing, 'protection-before', async () => {
          if (!manual) return validateOutputProtection(this.fs, job, store, this.limits);
          job.assertOwner(this.fs);
          if (job.source.token !== capture.token || json(job.source.proof) !== json(capture.proof) ||
              json(job.manifest().blobs) !== json(capture.blobs)) fail('output-frozen-inventory');
        });
        return job;
      };
      // Only a new leased checkpoint can bind the plan to the body observations
      // of this final read. Standalone captures keep their own preflight.
      const standalone = plan instanceof BackupSourceCapture ? await prepare(plan) : undefined;
      const job = await measureBackupOutput(timing, 'ready-final', async () => {
        const { read: current, capture, bases } = plan instanceof BackupSourceCapture
          ? { read: await this.outputReady(signal, lease), capture: plan,
              bases: await new WorkspaceBaseStore(this.fs, this.limits, read.source!.proof).snapshot() }
          : await this.confirmBackupPlan(plan, store, lease, signal, timing);
        if (current.source!.token !== expectedToken || capture.token !== expectedToken || current.publication !== capture.publication ||
            json(current.source!.proof) !== json(capture.proof)) return fail('output-stale');
        const candidate = standalone ?? await prepare(capture);
        if (json(bases) !== json(candidate.frozenBases())) return fail('output-stale');
        return candidate;
      });
      signal?.throwIfAborted(); this.fs.mutationAuthority.assertWorkspaceWriteAuthorized();
      const checkpointLease = manual ? lease : undefined;
      await measureBackupOutput(timing, 'persist', () => job.persist(timing, checkpointLease));
      const checkpoint = checkpointLease && { lease: checkpointLease, publication: read.publication! };
      const finished = await measureBackupOutput(timing, 'finish', () => this.finishBackupOutput(job, store, signal, timing, !!observeFile, checkpoint));
      adopt = finished.adopt;
      return finished;
    }, () => {
      if (signal?.aborted) return;
      commitHistory?.();
      adopt?.();
    }, 'manualBackup').catch(error => {
      // A failed attempt cannot seed the next preflight or editor shortcut.
      this.verifiedPublications = undefined;
      this.confirmedEdits = undefined;
      throw error;
    });
    // The actual final ready read is observed only after the outer write fence
    // succeeds. A failed/closing command cannot seed its display successor.
    if (!signal?.aborted) { try { observePresentation?.(result.read, result.output); } catch { /* Presentation has no authority over the completed output. */ } }
    if (result.file && !signal?.aborted) { try { this.fs.mutationAuthority.assertEditable(); observeFile?.(result.file); } catch { /* The durable file remains available for a fresh download. */ } }
    return result.id;
  }
  async resumeBackupOutput(id: string, store: OriginBlobStore, signal?: AbortSignal, timing?: BackupOutputTiming) {
    this.invalidateBackupHistory();
    return (await underWriteLease(this.fs, async () => this.finishBackupOutput(await BackupOutputJob.open(this.fs, id, this.limits), store, signal, timing))).id;
  }
  async verifyBackupOutput(id: string, file: Blob, store: OriginBlobStore) {
    this.invalidateBackupHistory();
    return underWriteLease(this.fs, async () => {
      const current = await this.outputReady(), job = await BackupOutputJob.open(this.fs, id, this.limits);
      if (json(current.source!.proof) !== json(job.source.proof)) return fail('output-lineage');
      await validateOutputProtection(this.fs, job, store, this.limits); await job.verifySelected(file);
    });
  }
  async cancelBackupOutput(id: string) {
    this.invalidateBackupHistory();
    return underWriteLease(this.fs, async () => {
      if (await BackupOutputJob.state(this.fs, id, this.limits) === 'started') await (await BackupOutputJob.open(this.fs, id, this.limits)).cancel();
      else await BackupOutputJob.abandon(this.fs, id, this.limits);
    });
  }

  private async finishCleanOutput(job: CleanOutputJob, store: OriginBlobStore, signal?: AbortSignal) {
    job.assertOwner(this.fs); const current = await this.outputReady(signal);
    if (json(current.source!.proof) !== json(job.source.proof)) return fail('output-lineage');
    await this.assertOutputSlot(job.id); await validateOutputProtection(this.fs, job, store, this.limits);
    await job.generate(store, this.verifier(false), signal); return job.id;
  }
  async previewCleanOutput(expectedToken: string) {
    const read = await this.outputReady(); if (read.source!.token !== expectedToken) return fail('output-stale');
    const records = await selectCleanRecords(read.source!, this.limits);
    const count = (name: string) => Object.keys(records[name] as JsonObject).length;
    return { token: expectedToken, scenes: count('scenesById'), models: count('assetsById'), captions: count('captionsById'), media: count('mediaResourcesById') };
  }
  async createCleanOutput(expectedToken: string, store: OriginBlobStore, version: string, signal?: AbortSignal) {
    return underWriteLease(this.fs, async () => {
      const read = await this.outputReady(signal); if (read.source!.token !== expectedToken) return fail('output-stale');
      await this.assertOutputSlot();
      const bases = new WorkspaceBaseStore(this.fs, this.limits, read.source!.proof), snapshot = await bases.snapshot();
      const capture = await CleanSourceCapture.prepare(this, expectedToken, store, this.limits, signal);
      const inventory = await cleanProtectedInventory(read.source!, await bases.payloads(snapshot.records), this.limits);
      const job = CleanOutputJob.prepare(this.fs, capture, inventory, snapshot, this.limits, version);
      await validateOutputProtection(this.fs, job, store, this.limits);
      const current = await this.outputReady(signal);
      if (current.source!.token !== expectedToken || current.publication !== capture.publication || json(await bases.snapshot()) !== json(snapshot)) return fail('output-stale');
      await job.persist(); return this.finishCleanOutput(job, store, signal);
    });
  }
  async resumeCleanOutput(id: string, store: OriginBlobStore, signal?: AbortSignal) {
    return underWriteLease(this.fs, async () => this.finishCleanOutput(await CleanOutputJob.open(this.fs, id, this.limits), store, signal));
  }
  async verifyCleanOutput(id: string, file: Blob, store: OriginBlobStore) {
    return underWriteLease(this.fs, async () => {
      const current = await this.outputReady(), job = await CleanOutputJob.open(this.fs, id, this.limits);
      if (json(current.source!.proof) !== json(job.source.proof)) return fail('output-lineage');
      await validateOutputProtection(this.fs, job, store, this.limits); await job.verifySelected(file);
    });
  }
  async cancelCleanOutput(id: string) {
    return underWriteLease(this.fs, async () => {
      if (await CleanOutputJob.state(this.fs, id, this.limits) === 'started') await (await CleanOutputJob.open(this.fs, id, this.limits)).cancel();
      else await CleanOutputJob.abandon(this.fs, id, this.limits);
    });
  }

  private async finishReviewOutput(job: ReviewOutputJob, store: OriginBlobStore, signal?: AbortSignal) {
    job.assertOwner(this.fs); const current = await this.outputReady(signal);
    if (json(current.source!.proof) !== json(job.source.proof)) return fail('output-lineage');
    await this.assertOutputSlot(job.id); await validateOutputProtection(this.fs, job, store, this.limits);
    await job.generate(store, this.verifier(false), signal); return job.id;
  }
  async previewReviewOutput(expectedToken: string, selection: ReviewSelectionOptions) {
    selection = structuredClone(selection);
    const read = await this.outputReady(); if (read.source!.token !== expectedToken) return fail('output-stale');
    const { review, omittedEntryView } = await prepareReviewSnapshot(read.source!, this.limits, selection);
    const capabilities = reviewCapabilities(review);
    const count = (name: string) => Object.keys(review.snapshot[name] as JsonObject).length;
    const scenes = reviewScenes(review.snapshot);
    // Display names come from this exact validated selection, never a second UI read.
    const contents = {
      models: Object.entries(review.snapshot.assetsById as JsonObject).flatMap(([id, raw]) => {
        const asset = raw as JsonObject;
        return asset.kind === 'visual' ? [{ id, label: asset.label as string }] : [];
      }),
      media: Object.entries(review.snapshot.mediaResourcesById as JsonObject).map(([id, raw]) => {
        const media = raw as JsonObject;
        return { id, label: typeof media.label === 'string' ? media.label : '', kind: media.mediaKind as string };
      }),
    };
    return { contents, token: expectedToken, sceneId: selection.sceneId, selectionKey: json(selection), name: scenes.length === 1 ? scenes[0]!.name as string : `シーン ${scenes.length}件`,
      models: Object.values(review.snapshot.assetsById as JsonObject).filter(a => (a as JsonObject).kind === 'visual').length,
      captions: count('captionsById'), media: count('mediaResourcesById'), ...review.editEffect, omittedEntryView,
      ...(capabilities.includes(PORTABLE_MEDIA_CAPABILITY) ? { requiresPortableMediaReader: true } : {}),
      ...(capabilities.includes(SCENE_PLACEMENT_CAPABILITY) ? { requiresScenePlacementReader: true } : {}) };
  }
  async createReviewOutput(expectedToken: string, selection: ReviewSelectionOptions, store: OriginBlobStore, version: string, signal?: AbortSignal) {
    const owned = structuredClone(selection);
    return underWriteLease(this.fs, async () => {
      const read = await this.outputReady(signal); if (read.source!.token !== expectedToken) return fail('output-stale');
      await this.assertOutputSlot();
      const bases = new WorkspaceBaseStore(this.fs, this.limits, read.source!.proof), snapshot = await bases.snapshot();
      const capture = await ReviewSourceCapture.prepare(this, expectedToken, owned, store, this.limits, signal);
      const inventory = await cleanProtectedInventory(read.source!, await bases.payloads(snapshot.records), this.limits);
      const job = ReviewOutputJob.prepare(this.fs, capture, inventory, snapshot, this.limits, version);
      await validateOutputProtection(this.fs, job, store, this.limits);
      const current = await this.outputReady(signal);
      if (current.source!.token !== expectedToken || current.publication !== capture.publication || json(await bases.snapshot()) !== json(snapshot)) return fail('output-stale');
      await job.persist(); return this.finishReviewOutput(job, store, signal);
    });
  }
  async resumeReviewOutput(id: string, store: OriginBlobStore, signal?: AbortSignal) {
    return underWriteLease(this.fs, async () => this.finishReviewOutput(await ReviewOutputJob.open(this.fs, id, this.limits), store, signal));
  }
  async verifyReviewOutput(id: string, file: Blob, store: OriginBlobStore) {
    return underWriteLease(this.fs, async () => {
      const current = await this.outputReady(), job = await ReviewOutputJob.open(this.fs, id, this.limits);
      if (json(current.source!.proof) !== json(job.source.proof)) return fail('output-lineage');
      await validateOutputProtection(this.fs, job, store, this.limits); await job.verifySelected(file);
    });
  }
  async cancelReviewOutput(id: string) {
    return underWriteLease(this.fs, async () => {
      if (await ReviewOutputJob.state(this.fs, id, this.limits) === 'started') await (await ReviewOutputJob.open(this.fs, id, this.limits)).cancel();
      else await ReviewOutputJob.abandon(this.fs, id, this.limits);
    });
  }

  /** Exact history-free input, admitted as a new independent Project only. */
  async initializeClean(input: CleanInputJob): Promise<MetadataSessionRead> {
    return this.initializeIndependent(input);
  }
  /** Fixed Review originals and metadata, without a generated intermediate container. */
  async initializeReviewCopy(input: ReviewCopyInputJob): Promise<MetadataSessionRead> {
    return this.initializeIndependent(input);
  }
  private async initializeIndependent(input: CleanInputJob | ReviewCopyInputJob): Promise<MetadataSessionRead> {
    input.assertOwner(this.fs);
    return underWriteLease(this.fs, async () => {
      await this.assertReceiveSlot(input.id);
      if (!this.modelFacts?.planImported || !this.media?.inventory) return fail('clean-import-unconnected');
      let job = input.start ? input instanceof ReviewCopyInputJob ? await ReviewCopyInputJob.open(this.fs, input.id, this.limits) : await CleanInputJob.open(this.fs, input.id, this.limits) : input;
      const entries = await this.journal.entries(), own = entries.find(e => e.start.transactionId === job.id), source = job.source;
      if (own && (own.start.purpose !== job.purpose || json(own.start.proof) !== json(source.proof)) || entries.length && !own ||
        this.retained && this.retained.start.transactionId !== job.id) return fail('clean-import-not-empty');
      if (own && job instanceof ReviewCopyInputJob) job.assertJournalStart(own.start);
      if (!own && (await this.fs.list(metadataPath(this.fs, ''))).length) return fail('clean-import-not-empty');
      await this.repository.assertImportNamespace(own?.start.repositoryId);
      const inventory = await job.inventory();
      if (own?.publication) {
        await job.validateJournal(own.prepared!); await this.checked(source, false); await this.media.inventory(inventory);
        this.retained = null; const current = await this.read();
        if (current.state !== 'ready') return fail('clean-import-replay-not-ready');
        await job.complete(); return current;
      }
      if (entries.some(e => e !== own)) return fail('clean-import-other-transaction');
      if (!own?.prepared) {
        const facts = await this.modelFacts.planImported(source, ref => job.bodyBlob(ref), incomingBlobs(job.blobEntries));
        if (facts.baseToken !== null || facts.finalToken !== source.token) return fail('model-facts-token');
        const introduced = new Set((facts.stagedBlobs ?? []).map(b => b.digest));
        await this.media.inventory(inventory.filter(b => !introduced.has(b.digest)));
        const parts = source.originalChanges();
        if (!job.start) job = await job.persist((facts.stagedBlobs ?? []).reduce((n, b) => n + (b.byteLength as number), 0) + parts.reduce((n, b) => n + b.length * 4, 0));
        this.retained = { start: own?.start ?? { transactionId: job.id, repositoryId: job.id, predecessor: null,
          purpose: job.purpose, proof: source.proof, baseHeads: [], ...capabilityFields(source.requiredCapabilities),
          ...(job instanceof ReviewCopyInputJob ? { reviewCopy: job.binding() } : {}) }, parts,
          ...(facts.stagedBlobs?.length ? { stagedBlobs: [...facts.stagedBlobs] } : {}),
          modelFacts: { next: source, plan: { ...facts, stage: async () => { await facts.stage(); await this.media!.inventory!(inventory); } } } };
      } else { this.retained = null; await job.validateJournal(own.prepared); await this.media.inventory(inventory); }
      const current = await this.resume(job instanceof CleanInputJob ? job : undefined, undefined, job instanceof ReviewCopyInputJob ? job : undefined);
      await job.complete(); return current;
    });
  }
  async abandonCleanInput(id: string) {
    return underWriteLease(this.fs, () => CleanInputJob.abandon(this.fs, id, this.limits));
  }

  /** Owned pending restore generation only. Publication is not root selection or restoration completion. */
  async initializeBackup(job: BackupRestoreJob): Promise<MetadataSessionRead> {
    await job.assertStaging(this.fs, this.storage);
    return underWriteLease(this.fs, async lease => {
      if (!this.modelFacts?.planRestored || !this.media) return fail('backup-restore-unconnected');
      const { inspection, input } = await this.measure('restore.input', () => job.initialization(this.fs, this.storage)), source = inspection.source;
      const inventory = inspection.description.bodyRefs.map(r => ({ ...r }));
      const entries = await this.measure('restore.journal', () => this.journal.entries()), own = entries.find(e => e.start.transactionId === job.id);
      if (own && (own.start.purpose !== 'restoreBackup' || json(own.start.proof) !== json(source.proof)) ||
        entries.length && !own || this.retained && this.retained.start.transactionId !== job.id) return fail('restore-not-empty');
      if (!own && (await this.fs.list(metadataPath(this.fs, ''))).length) return fail('restore-not-empty');
      await this.measure('restore.namespace', () => this.repository.assertImportNamespace(own?.start.repositoryId));
      if (own?.prepared && json(own.prepared.remote) !== json(input.proof)) return fail('restore-journal-originals');
      if (own?.publication) {
        await this.journal.validateRestore(own.prepared!); await this.media.verify(inventory, inspection.description.mediaRecords);
        this.retained = null;
        const current = await this.read();
        if (current.state !== 'ready' || !current.source) return fail('restore-replay-not-ready');
        return current; // Preserve all legitimate later originals, not just backup heads.
      }
      if (entries.some(e => e !== own)) return fail('restore-other-transaction');
      const firstLease = !own && !this.retained && hasBackupLease(this.fs, 'first', lease) ? lease : undefined;
      if (!own?.prepared) {
        const facts = await this.measure('restore.model-plan', () => this.modelFacts!.planRestored!(source, ref => inspection.archive.entryBlob(`blobs/sha256/${ref.digest}`), inventory));
        if (facts.baseToken !== null || facts.finalToken !== source.token) return fail('model-facts-token');
        this.retained = { start: own?.start ?? { transactionId: job.id, repositoryId: job.id, predecessor: null,
          purpose: 'restoreBackup', proof: source.proof, baseHeads: [], ...capabilityFields(readRequiredCapabilities(inspection.archive.control.manifest.requiredCapabilities)) }, parts: initialWorkspaceChanges(source, this.limits), remote: input,
          ...(facts.stagedBlobs?.length ? { stagedBlobs: [...facts.stagedBlobs] } : {}), modelFacts: { next: source, plan: facts } };
      } else this.retained = null;
      // resume returns its fresh post-publication readback under this same lease.
      const current = await this.measure('restore.resume', () => this.resume(undefined, job, undefined, firstLease));
      if (current.state !== 'ready' || current.publication !== job.id || current.source?.token !== source.token) return fail('restore-publication-readback');
      return current;
    });
  }

  /** First Workspace introduction: original history, never a reconstructed local initialization. */
  async importWorkspace(input: WorkspaceReceiveJob): Promise<MetadataSessionRead> {
    input.assertOwner(this.fs);
    return underWriteLease(this.fs, async () => {
      await this.assertReceiveSlot(input.id);
      if (!this.modelFacts?.planImported || !this.media?.inventory || input.start && !input.importing) return fail('workspace-import-unconnected');
      let job = input;
      const entries = await this.journal.entries(), own = entries.find(e => e.start.transactionId === job.id);
      if (own && (own.start.purpose !== 'importWorkspace' || json(own.start.proof) !== json(job.inspection.source.proof)) ||
        entries.length && !own || this.retained && this.retained.start.transactionId !== job.id) return fail('import-not-empty');
      if (!own && (await this.fs.list(metadataPath(this.fs, ''))).length) return fail('import-not-empty');
      await this.repository.assertImportNamespace(own?.start.repositoryId);
      const source = job.inspection.source;
      await job.preflightBase({ identity: source.proof.identity, metadataEnvelope: source.proof.envelope, heads: source.heads });
      const inventory = await job.inventory(), remote = await job.journalInput(source.heads);
      if (own?.prepared && json(own.prepared.remote) !== json(remote.proof)) return fail('receive-journal-originals');
      if (own?.publication) {
        await this.journal.validateImport(own.prepared!);
        const current = await this.read();
        if (current.state !== 'ready' || !current.source) return fail('import-replay-not-ready');
        await this.checked(source, false);
        await this.media.inventory(inventory);
        await job.finish(own, { identity: source.proof.identity, metadataEnvelope: source.proof.envelope, heads: source.heads }, false);
        return current; // Later local originals/heads are never replaced by the imported snapshot.
      }
      if (entries.some(e => e !== own)) return fail('import-other-transaction');
      if (!own?.prepared) {
        const parts = initialWorkspaceChanges(source, this.limits);
        const facts = await this.measure('import.model-plan', () => this.modelFacts!.planImported!(source,
          ref => job.inspection.archive.entryBlob(`blobs/sha256/${ref.digest}`), incomingBlobs(job.inspection.archive.control.manifest.blobs)));
        if (facts.baseToken !== null || facts.finalToken !== source.token) return fail('model-facts-token');
        const introduced = new Set((facts.stagedBlobs ?? []).map(b => b.digest));
        await this.media.inventory(inventory.filter(b => !introduced.has(b.digest)));
        if (!job.start) job = await job.persist(null, (facts.stagedBlobs ?? []).reduce((n, b) => n + (b.byteLength as number), 0) +
          parts.reduce((n, b) => n + b.length * 2, 0) + source.encodeFullSource().length * 3 + 4_194_304);
        this.retained = { start: own?.start ?? { transactionId: job.id, repositoryId: job.id, predecessor: null,
          purpose: 'importWorkspace', proof: source.proof, baseHeads: [], ...capabilityFields(source.requiredCapabilities) }, parts, remote,
          ...(facts.stagedBlobs?.length ? { stagedBlobs: [...facts.stagedBlobs] } : {}),
          modelFacts: { next: source, plan: { ...facts, stage: async () => { await facts.stage(); await this.media!.inventory!(inventory); } } } };
      } else { this.retained = null; await this.media.inventory(inventory); }
      await this.resume(job);
      const receipt = (await this.journal.entries()).find(e => e.start.transactionId === job.id);
      if (!receipt?.publication || json(receipt.publication.heads) !== json(source.heads)) return fail('import-final-publication');
      await job.finish(receipt, { identity: source.proof.identity, metadataEnvelope: source.proof.envelope, heads: source.heads }, false);
      return this.read();
    });
  }

  /** Isolated actual Workspace receive. Job spool/base remain separate from metadata publication. */
  async receiveWorkspace(expectedToken: string | null, input: WorkspaceReceiveJob): Promise<MetadataSessionRead> {
    input.assertOwner(this.fs);
    return underWriteLease(this.fs, async () => {
      await this.assertReceiveSlot(input.id);
      if (!this.modelFacts?.planReceived || !this.media?.inventory || input.importing) return fail('workspace-receive-unconnected');
      let job = input;
      await job.preflightBase(); // Reject an incompatible/corrupt retained base before any Project write.
      const entries = await this.journal.entries(), observation = observeJournal(entries), prior = observation.effectivePublication;
      if (!prior?.publication) return fail('receive-not-ready');
      const current = await this.read();
      if (!current.source || current.state === 'repair-required' || expectedToken !== null && current.source.token !== expectedToken ||
        !job.start && current.state !== 'ready') return fail('receive-not-ready');
      const own = entries.find(e => e.start.transactionId === job.id), observed = await job.publicationReference();
      if (own?.prepared && json(own.prepared.remote) !== json((await job.journalInput(own.prepared.remote?.expectedFinalHeads ?? [])).proof)) return fail('receive-journal-originals');
      if (observed) {
        const receipt = entries.find(e => e.publication && packageByteHash(new TextEncoder().encode(json(e.publication))) === observed.publication.sha256);
        if (!receipt?.publication || observed.kind === 'workspacePublished' && receipt.start.transactionId !== job.id ||
          observed.kind === 'workspaceAlreadyPresent' && own) return fail('receive-observation-missing');
        const frozen = await this.repository.read(receipt.start.repositoryId, receipt.start.proof, observed.receiver.heads);
        if (!frozen || planRemoteChanges(frozen, job.inspection.source, this.limits).parts.length) return fail('receive-inclusion');
        await this.checked(frozen, false); await this.media.inventory(await job.inventory());
        await job.finish(receipt, observed.receiver, observed.kind === 'workspaceAlreadyPresent');
        return this.read();
      }
      const receiver = job.start?.operation === 'receiveWorkspace' ? job.start.receiver :
        { identity: current.source.proof.identity, metadataEnvelope: current.source.proof.envelope, heads: current.source.heads };
      const base = await this.repository.read(prior.start.repositoryId, { identity: receiver.identity, envelope: receiver.metadataEnvelope }, receiver.heads);
      if (!base) return fail('receive-base-missing');
      if (!own && base.token !== current.source.token) return fail('receive-stale');
      if (!!observeJournal(entries).pending && observeJournal(entries).pending !== own) return fail('receive-other-transaction');
      const { parts, final } = planRemoteChanges(base, job.inspection.source, this.limits);
      await job.preflightBase({ identity: final.proof.identity, metadataEnvelope: final.proof.envelope, heads: final.heads });
      const inventory = await job.inventory();
      if (!parts.length) await this.media.inventory(inventory);
      if (own && (json(own.start.proof) !== json(base.proof) || json(own.start.baseHeads) !== json(base.heads))) return fail('receive-job-journal');
      if (!own?.prepared) {
        const facts = await this.modelFacts.planReceived(base, final, ref => job.inspection.archive.entryBlob(`blobs/sha256/${ref.digest}`), incomingBlobs(job.inspection.archive.control.manifest.blobs));
        const introduced = new Set((facts.stagedBlobs ?? []).map(b => b.digest));
        await this.media.inventory(inventory.filter(b => !introduced.has(b.digest)));
        if (!job.start) {
          const additional = (facts.stagedBlobs ?? []).reduce((n, b) => n + (b.byteLength as number), 0) +
            parts.reduce((n, b) => n + b.length * 2, 0) + job.inspection.source.encodeFullSource().length * 3 + 4_194_304;
          job = await job.persist(receiver, additional);
        }
        if (parts.length) {
          this.retained = { start: own?.start ?? { transactionId: job.id, repositoryId: prior.start.repositoryId,
            predecessor: observation.terminal!.start.transactionId, purpose: 'remotePackageMerge', proof: base.proof, baseHeads: base.heads,
            ...capabilityFields(capabilityUnion(readRequiredCapabilities(prior.start.requiredCapabilities), final.requiredCapabilities)) },
            parts, ...(facts.stagedBlobs?.length ? { stagedBlobs: [...facts.stagedBlobs] } : {}), modelFacts: { plan: {
              ...facts, stage: async () => { await facts.stage(); await this.media!.inventory!(inventory); },
            }, next: final },
            remote: await job.journalInput(final.heads) };
        }
      } else { this.retained = null; await this.media.inventory(inventory); } // Prepared recovery verifies the complete guaranteed inventory too.
      if (parts.length && !own?.publication) await this.resume(job);
      const receipt = parts.length ? (await this.journal.entries()).find(e => e.start.transactionId === job.id) : prior;
      if (!receipt?.publication || json(receipt.publication.heads) !== json(final.heads)) return fail('receive-final-publication');
      await this.checked(final, false); await this.media.inventory(await job.inventory());
      const published: ReceiverProof = { identity: final.proof.identity, metadataEnvelope: final.proof.envelope, heads: final.heads };
      await job.finish(receipt, published, !parts.length);
      return this.read();
    });
  }
  async cancelWorkspaceReceive(job: WorkspaceReceiveJob): Promise<void> {
    job.assertOwner(this.fs);
    return underWriteLease(this.fs, async () => {
      if (job.start?.operation !== 'receiveWorkspace' || (await this.journal.entries()).some(e => e.start.transactionId === job.id) || (await job.steps()).length) return fail('receive-cancel-denied');
      const current = await this.read();
      if (current.state !== 'ready' || !current.source || json(current.source.heads) === json(job.start.receiver.heads)) fail('receive-not-stale');
      await job.cancelStale();
    });
  }
  async abandonWorkspaceInput(id: string): Promise<void> {
    return underWriteLease(this.fs, async () => {
      const read = await this.read();
      if (this.retained || read.state !== 'ready' && (read.state !== 'empty' || (await this.fs.list(metadataPath(this.fs, ''))).length)) return fail('receive-abandon-not-ready');
      await WorkspaceReceiveJob.abandon(this.fs, id, this.limits);
    });
  }

  private receiveStore() {
    return { inspect: async (ref: import('./blobStore').StoredBlobRef) => {
      if (!this.media?.inventory) return fail('media-unconnected'); await this.media.inventory([{ ...ref }]); return 'verified-present' as const;
    } };
  }
  private async assertReceiveSlot(ownId?: string, fs = this.fs) {
    await assertReviewEditSlot(fs, this.limits, ownId);
    if ((await this.readSceneAppendStates(fs, new TransactionJournal(fs, this.limits))).some(state => state.id !== ownId)) return fail('scene-append-recovery-required');
    await withReceiveJobDiscovery(fs, this.receiveStore(), this.limits, async rows => { for (const row of rows) {
      if (row.key.id === ownId) continue;
      const observed = await row.read();
      if (observed.state === 'abandoned') continue;
      if (observed.state !== 'started' || !observed.kinds.some(kind => ['baseRecorded', 'contributionPublished', 'contributionAlreadyPresent', 'cleanPublished', 'cancelled'].includes(kind))) fail('receive-job-unfinished');
    } });
  }
  /** Actual delta input; wire D is retained separately from receiver M. No base advancement. */
  async receiveContribution(expectedToken: string | null, input: ContributionReceiveJob): Promise<MetadataSessionRead> {
    input.assertOwner(this.fs);
    return underWriteLease(this.fs, async () => {
      await this.assertReceiveSlot(input.id);
      if (!this.modelFacts?.planReceived || !this.media?.inventory) return fail('contribution-receive-unconnected');
      let job = input; await job.preflightBase();
      const entries = await this.journal.entries(), observation = observeJournal(entries), prior = observation.effectivePublication, own = entries.find(e => e.start.transactionId === job.id);
      if (!prior?.publication || this.retained && this.retained.start.transactionId !== job.id) return fail('receive-not-ready');
      const current = await this.read();
      if (!current.source || current.state === 'repair-required' || expectedToken !== null && current.source.token !== expectedToken ||
        !job.start && current.state !== 'ready') return fail('receive-not-ready');
      if (own?.prepared && json(own.prepared.remote) !== json((await job.journalInput(own.prepared.remote?.expectedFinalHeads ?? [])).proof)) fail('receive-journal-originals');
      const observed = await job.publicationReference();
      if (observed) {
        await job.validateCompletion();
        const receipt = entries.find(e => e.publication && packageByteHash(new TextEncoder().encode(json(e.publication))) === observed.publication.sha256);
        if (!receipt?.publication || observed.kind === 'contributionPublished' && receipt.start.transactionId !== job.id ||
          observed.kind === 'contributionAlreadyPresent' && own) return fail('receive-observation-missing');
        const frozen = await this.repository.read(receipt.start.repositoryId, receipt.start.proof, observed.receiver.heads);
        if (!frozen) return fail('receive-base-missing');
        assertContributionBaseInReceiver(job.inspection.base.source, frozen);
        if (planRemoteChanges(frozen, job.inspection.target, this.limits).parts.length) fail('receive-inclusion');
        await this.checked(frozen, false); await this.media.inventory(await job.inventory()); return this.read();
      }
      const receiver = job.start?.receiver ?? { identity: current.source.proof.identity, metadataEnvelope: current.source.proof.envelope, heads: current.source.heads };
      const base = await this.repository.read(prior.start.repositoryId, { identity: receiver.identity, envelope: receiver.metadataEnvelope }, receiver.heads);
      if (!base) return fail('receive-base-missing');
      if (!own && base.token !== current.source.token) fail('receive-stale');
      if (!!observeJournal(entries).pending && observeJournal(entries).pending !== own) fail('receive-other-transaction');
      assertContributionBaseInReceiver(job.inspection.base.source, base);
      const { parts, final } = planRemoteChanges(base, job.inspection.target, this.limits), inventory = await job.inventory();
      if (own && (json(own.start.proof) !== json(base.proof) || json(own.start.baseHeads) !== json(base.heads))) fail('receive-job-journal');
      if (!own?.prepared) {
        const facts = parts.length ? await this.modelFacts.planReceived(base, final, r => job.inspection.archive.entryBlob(`blobs/sha256/${r.digest}`), incomingBlobs(job.inspection.archive.control.manifest.blobs)) : null;
        const introduced = new Set((facts?.stagedBlobs ?? []).map(b => b.digest));
        await this.media.inventory(inventory.filter(b => !introduced.has(b.digest)));
        if (!job.start) {
          const proof = await job.journalInput(final.heads);
          const evidenceBytes = proof.manifestBytes.length + proof.checksumBytes.length + proof.baseManifestBytes.length + proof.baseMetadataBytes.length +
            proof.derivedTargetBytes.length + proof.wireParts.reduce((n, b) => n + b.length, 0);
          job = await job.persist(receiver, evidenceBytes + parts.reduce((n, b) => n + b.length * 2, 0) +
            final.encodeFullSource().length * 2 + (facts?.stagedBlobs ?? []).reduce((n, b) => n + (b.byteLength as number), 0) + 4_194_304);
        }
        if (parts.length && facts) this.retained = { start: own?.start ?? { transactionId: job.id, repositoryId: prior.start.repositoryId,
          predecessor: observation.terminal!.start.transactionId, purpose: 'remotePackageMerge', proof: base.proof, baseHeads: base.heads,
          ...capabilityFields(capabilityUnion(readRequiredCapabilities(prior.start.requiredCapabilities), final.requiredCapabilities)) }, parts,
          remote: await job.journalInput(final.heads), ...(facts.stagedBlobs?.length ? { stagedBlobs: [...facts.stagedBlobs] } : {}),
          modelFacts: { next: final, plan: { ...facts, stage: async () => { await facts.stage(); await this.media!.inventory!(inventory); } } } };
      } else { this.retained = null; await this.media.inventory(inventory); }
      if (parts.length && !own?.publication) await this.resume(job);
      const receipt = parts.length ? (await this.journal.entries()).find(e => e.start.transactionId === job.id) : prior;
      if (!receipt?.publication || json(receipt.publication.heads) !== json(final.heads)) return fail('receive-final-publication');
      await this.checked(final, false); await this.media.inventory(await job.inventory());
      await job.finish(receipt, { identity: final.proof.identity, metadataEnvelope: final.proof.envelope, heads: final.heads }, !parts.length);
      return this.read();
    });
  }
  async cancelContributionReceive(job: ContributionReceiveJob) {
    job.assertOwner(this.fs);
    return underWriteLease(this.fs, async () => {
      if (!job.start || (await this.journal.entries()).some(e => e.start.transactionId === job.id) || (await job.steps()).length) fail('receive-cancel-denied');
      const read = await this.read();
      if (read.state !== 'ready' || !read.source || json(read.source.heads) === json(job.start!.receiver.heads)) fail('receive-not-stale');
      await job.cancelStale();
    });
  }
  async abandonContributionInput(id: string) {
    return underWriteLease(this.fs, async () => {
      if (this.retained || (await this.read()).state !== 'ready') fail('receive-abandon-not-ready');
      await ContributionReceiveJob.abandon(this.fs, id, this.limits);
    });
  }

  /** Owned initial-source receipt only. Complete an unprepared first initialization, never a merge. */
  async recoverInitialization(source: ProjectMetadataSource): Promise<MetadataSessionRead> {
    return underWriteLease(this.fs, async () => {
      const entries = await this.journal.entries(), pending = observeJournal(entries).pending;
      if (!pending || pending.prepared) return this.resume();
      const start = pending.start, parts = source.originalChanges();
      if (entries.length !== 1 || start.purpose !== 'initialize' || start.predecessor !== null || start.baseHeads.length ||
        json(start.proof) !== json(source.proof) || parts.length !== 2 ||
        this.retained && json(this.retained.start) !== json(start)) return fail('initial-recovery-source');
      const expected = parts.map((_, i) => this.journal.path(start.transactionId, `changes/${String(i).padStart(8, '0')}.amchange`));
      const paths = await this.fs.list(this.journal.path(start.transactionId, 'changes/'));
      if (paths.some(path => !expected.includes(path))) return fail('initial-recovery-extra-part');
      for (const [i, path] of expected.entries()) {
        const existing = await this.fs.readStream(path);
        if (existing) {
          if (existing.size !== parts[i]!.length) return fail('initial-recovery-part');
          const bytes = await this.fs.readBytes(path);
          if (!bytes || !equalBytes(bytes, parts[i]!)) return fail('initial-recovery-part');
        }
      }
      await this.checked(source, true);
      this.retained = { start, parts }; return this.resume();
    });
  }

  private async commitLiveRecord(ports: TextCommitPorts, entries: JournalEntry[], base: ProjectMetadataSource,
    next: ProjectMetadataSource, provider: Extract<ProjectProviderRead, { kind: 'scene-provider' }>,
    command: LiveRecordEdit, transaction: { start: JournalStart; parts: Uint8Array[] },
    confirmedEdits: ReadonlyMap<string, PublishedJournalEntry> | undefined, assertConfirmedEdits: () => void) {
    const { fs, factory } = ports, { start, parts } = transaction;
    const journal = new TransactionJournal(fs, this.limits), repository = new MetadataRepository(fs, factory, this.limits);
    const observation = observeJournal(entries), prior = journalCommandBase(observation);
    if (this.retained !== transaction || parts.length !== 1 || observation.pending || prior.transactionId !== start.predecessor ||
      start.purpose !== 'localCommand' || json(base.heads) !== json(start.baseHeads) || provider.token !== next.token ||
      (await ContributionReceiveJob.ids(fs)).includes(start.transactionId) || (await WorkspaceReceiveJob.ids(fs)).includes(start.transactionId))
      return fail('text-commit-state');
    checkRequiredCapabilities(start.requiredCapabilities, capabilityUnion(readRequiredCapabilities(prior.requiredCapabilities), next.requiredCapabilities));
    const prepared = await this.measure('resume.journal-stage', () => journal.stage(start, parts));
    const [storedPart] = await journal.validateParts(prepared);
    if (!storedPart || !equalBytes(storedPart, parts[0]!)) return fail('journal-part-source');
    await ports.advance('repository');
    await this.measure('resume.persist-readback', () => repository.persistRecordEdit(start.repositoryId, base, next, command, storedPart, this.timing));
    await ports.advance('publication');
    await this.measure('resume.publish', () => journal.publish(prepared, next));
    await ports.advance('readback');
    const { chain, tip } = await this.measure('resume.published-readback', async () => {
      assertConfirmedEdits();
      const chain = await journal.entries(confirmedEdits), tip = chain.at(-1);
      if (!matchesPublishedBase(chain, entries, 1) || !tip?.publication || !tip.prepared ||
        json(tip.start) !== json(start) ||
        tip.publication.exactChangeSetDigest !== prepared.exactChangeSetDigest || json(tip.publication.heads) !== json(next.heads) ||
        (await this.readSceneAppendStates(fs, journal, chain)).length) return fail('publication-readback');
      await journal.checkRestoredBinding(chain);
      const [savedPart] = await journal.validateParts(tip.prepared);
      if (!savedPart || !equalBytes(savedPart, storedPart)) return fail('publication-readback');
      await repository.confirmPublishedEdit(start.repositoryId, start.baseHeads, next.heads, savedPart);
      assertConfirmedEdits();
      return { chain, tip: tip as PublishedJournalEntry };
    });
    const read = Object.freeze({ state: 'ready' as const, source: next, provider, publication: start.transactionId });
    return { read, chain, tip, hash: prepared.changes[0]!.expectedChangeHash };
  }

  private async resume(receiveJob?: ReceiveJob, restoreJob?: BackupRestoreJob, reviewCopy?: ReviewCopyInputJob, firstRestoreLease?: object): Promise<MetadataSessionRead> {
    this.confirmedEdits = undefined;
    const fs = this.fs, repository = this.repository;
    const journal = firstRestoreLease ? new TransactionJournal(fs, this.limits, firstRestoreLease) : this.journal;
    const entries = await journal.entries(), pending = observeJournal(entries).pending;
    if (firstRestoreLease && (entries.length || !hasBackupLease(fs, 'first', firstRestoreLease))) fail('restore-not-empty');
    if (!this.acknowledgmentsLoaded && entries.some(e => e.publication)) {
      await this.read();
      if (!this.acknowledgmentsLoaded) return fail('retained-media-witness');
    }
    const transactionId = pending?.start.transactionId ?? this.retained?.start.transactionId;
    if ((pending?.start ?? this.retained?.start)?.purpose === 'copyReview') {
      if (!reviewCopy || reviewCopy.id !== transactionId || !this.media?.inventory) return fail('review-copy-recovery-required');
      reviewCopy.assertOwner(this.fs);
      reviewCopy.assertJournalStart((pending?.start ?? this.retained!.start));
    }
    if ((pending?.start ?? this.retained?.start)?.purpose === 'restoreBackup') {
      if (!restoreJob || restoreJob.id !== transactionId || !this.media) return fail('restore-job-recovery-required');
      await restoreJob.assertStaging(this.fs, this.storage);
    }
    const newRestore = !!firstRestoreLease && this.retained?.start.purpose === 'restoreBackup';
    // Both collision checks see the same fresh listing of this empty destination.
    const packages = newRestore ? Object.freeze(await fs.list(workspacePackageRoot(fs))) : undefined;
    if (transactionId && ((pending?.start ?? this.retained?.start)?.purpose === 'importWorkspace' ||
      (pending?.start ?? this.retained?.start)?.purpose === 'importClean' ||
      !!pending?.prepared?.remote && isContributionRemote(pending.prepared.remote) ||
      !!this.retained?.remote && isContributionRemote(this.retained.remote.proof) ||
      (await ContributionReceiveJob.ids(fs, packages)).includes(transactionId) ||
      (await WorkspaceReceiveJob.ids(fs, packages)).includes(transactionId))) {
      if (!receiveJob || receiveJob.id !== transactionId || !this.media?.inventory) return fail('receive-job-recovery-required');
      receiveJob.assertOwner(this.fs);
    }
    let prepared: PreparedJournal;
    if (this.retained) {
      if (pending && json(pending.start) !== json(this.retained.start)) fail('retry-other-transaction');
      if (!pending && entries.at(-1)?.start.transactionId === this.retained.start.transactionId) {
        if (!entries.at(-1)!.publication) return fail('closed-local-terminal');
        this.retained = null; return this.read(); // Marker persisted but its acknowledgment was interrupted.
      }
      const predecessor = observeJournal(entries).terminal?.start.transactionId ?? null;
      if (predecessor !== this.retained.start.predecessor) fail('retry-predecessor');
      let stagedSource: ProjectMetadataSource | undefined;
      if (this.retained.modelFacts) {
        const { plan, next } = this.retained.modelFacts;
        await journal.begin(this.retained.start);
        if (pending?.prepared) fail('model-facts-after-prepared');
        if (['importWorkspace', 'restoreBackup', 'importClean', 'copyReview'].includes(this.retained.start.purpose)) {
          if (plan.baseToken !== null || next.token !== plan.finalToken) fail('model-facts-base');
        } else {
          const base = await this.repository.read(this.retained.start.repositoryId, this.retained.start.proof, this.retained.start.baseHeads);
          if (!base || base.token !== plan.baseToken || next.token !== plan.finalToken) fail('model-facts-base');
        }
        await this.measure('resume.model-stage', () => plan.stage(firstRestoreLease));
        // Fresh restores already have to inspect these exact originals immediately
        // after verifying the staged bodies. Keep that later, stricter check.
        if (newRestore && this.retained.stagedBlobs?.length) stagedSource = next;
        else await this.measure('resume.staged-content', () => this.checked(next, false, firstRestoreLease));
        delete this.retained.modelFacts; // Prepared/cold recovery can only verify already stored facts.
      }
      if (this.retained.introduction) {
        const { source, command, editor } = this.retained.introduction;
        await this.journal.begin(this.retained.start);
        await this.media!.stage(command.media, source.token);
        const durable = await this.repository.read(this.retained.start.repositoryId, source.proof);
        if (!durable || durable.token !== source.token) return fail('media-base-changed');
        const next = durable.prepareEdit(source.token, command, await this.checked(durable, false), this.retained.start.transactionId, undefined, editor);
        this.retained.parts = durable.changesForPreparedEdit(next);
        delete this.retained.introduction; // From here, retry can only replay these originals.
      }
      const { start: retainedStart, stagedBlobs, parts: retainedParts } = this.retained;
      const archivedMedia = restoreJob?.inspection.description.mediaRecords;
      const combineBeforeJournal = stagedSource && firstRestoreLease && stagedBlobs?.length &&
        !hasPortableMediaCapability(retainedStart.requiredCapabilities) &&
        archivedMedia?.every(record => record.portableDisplay === undefined);
      if (!combineBeforeJournal) {
        await this.measure('resume.before-journal-bodies', async () => this.verifyDelta(stagedBlobs,
          stagedBlobs?.length ? await this.mediaVerificationContext(retainedStart, retainedParts, archivedMedia) : undefined));
      }
      if (stagedBlobs?.length) {
        if (['importWorkspace', 'restoreBackup', 'importClean', 'copyReview'].includes(this.retained.start.purpose)) {
          const reopened = ProjectMetadataSource.reopen(this.retained.parts, this.retained.start.proof, this.limits);
          if (stagedSource && (reopened.token !== stagedSource.token || json(reopened.proof) !== json(stagedSource.proof) ||
            !hasBackupLease(fs, 'first', firstRestoreLease))) fail('restore-inventory-changed');
          if (combineBeforeJournal) {
            await this.checkRestoreContent(reopened, stagedBlobs, undefined, firstRestoreLease,
              'resume.before-journal-bodies', 'resume.before-journal-content');
          } else await this.measure('resume.before-journal-content', () => this.checked(reopened, false, firstRestoreLease));
        } else {
          const stored = await this.repository.read(this.retained.start.repositoryId, this.retained.start.proof);
          if (!stored) return fail('journal-base-missing');
          await this.checked(stored.appendOriginal(this.retained.parts), false);
        }
      }
      // Once prepared, disk is the recovery source. Never conceal loss of an
      // acknowledged source/part by recreating it from this writer's memory.
      prepared = pending?.prepared ??
        await this.measure('resume.journal-stage', () => journal.stage(this.retained!.start, this.retained!.parts, this.retained!.stagedBlobs, this.retained!.remote));
    } else if (pending?.prepared) prepared = pending.prepared;
    else if (pending) return fail('incomplete-staging-repair');
    else return this.read(); // Already published: no mutation or second publication.

    // Portable records need their complete original metadata before body verification.
    // Legacy transactions keep the original early ref-only check.
    const portable = !!prepared.stagedBlobs?.length && hasPortableMediaCapability(prepared.start.requiredCapabilities);
    const start = prepared.start;
    const first = start.purpose === 'restoreBackup' && !entries.length && restoreJob?.id === start.transactionId &&
      hasBackupLease(this.fs, 'first', firstRestoreLease)
      ? await this.measure('resume.restore-journal', () => journal.validateRestoreWithInventory(prepared)) : undefined;
    const checkedParts = first?.parts ?? (portable ? await this.journal.validateParts(prepared) : undefined);
    // The final full verification must cover the precise reference, including
    // media type. Portable media keep their separate context-sensitive check.
    const covered = first && !portable && first.mediaRecords.every(r => r.portableDisplay === undefined)
      ? new Set(first.bodyRefs.map(r => json(r))) : undefined;
    if (!covered || !prepared.stagedBlobs?.every(ref => covered.has(json(ref)))) {
      await this.measure('resume.prepared-bodies', async () => this.verifyDelta(prepared.stagedBlobs,
        portable && checkedParts ? await this.mediaVerificationContext(start, checkedParts, restoreJob?.inspection.description.mediaRecords) : undefined));
    }
    const parts = checkedParts ?? await journal.validateParts(prepared);
    const initial = ['initialize', 'importWorkspace', 'restoreBackup', 'importClean', 'copyReview'].includes(start.purpose);
    let stored = await repository.read(start.repositoryId, start.proof, undefined, initial);
    let base: ProjectMetadataSource | null = null;
    if (!initial) {
      if (!stored) fail('journal-base-missing');
      base = json(stored!.heads) === json(start.baseHeads) ? stored : await repository.read(start.repositoryId, start.proof, start.baseHeads);
      if (!base) fail('journal-base-missing');
    }
    let next: ProjectMetadataSource;
    let restoredInventory: Awaited<ReturnType<TransactionJournal['receivedInfo']>> | undefined;
    if (start.purpose === 'appendScene') {
      if (!stored || !base) return fail('scene-append-base');
      next = base.appendOriginal(parts);
      checkRemoteStored(stored, base, next, !!pending?.durable);
      const { input } = await readSceneAppend(this.fs, start.transactionId, this.limits);
      validatePreparedSceneAppend(base, parts[0]!, input, this.limits);
      await this.verifyDelta(input.blobs, next.mediaRecords());
    } else if (start.purpose === 'remotePackageMerge') {
      if (!stored || !base) return fail('remote-base-missing');
      next = await this.journal.validateRemote(prepared, base);
      checkRemoteStored(stored, base, next, !!pending?.durable);
    } else if (['importWorkspace', 'restoreBackup', 'importClean', 'copyReview'].includes(start.purpose)) {
      if (start.purpose === 'importClean' && !(receiveJob instanceof CleanInputJob)) return fail('clean-input-recovery-required');
      if (start.purpose === 'restoreBackup' && firstRestoreLease) {
        const verified = first ?? await this.measure('resume.restore-journal', () => journal.validateRestoreWithInventory(prepared));
        next = verified.source;
        restoredInventory = verified;
      } else if (start.purpose === 'restoreBackup') next = await this.measure('resume.restore-journal', () => journal.validateRestore(prepared));
      else if (start.purpose === 'copyReview') next = await reviewCopy!.validateJournal(prepared);
      else if (start.purpose === 'importClean') next = await (receiveJob as CleanInputJob).validateJournal(prepared);
      else next = await this.journal.validateImport(prepared);
      const allowed = new Map(next.originalChanges().map(b => [A.decodeChange(b).hash, b]));
      for (const bytes of stored?.originalChanges() ?? []) {
        const original = allowed.get(A.decodeChange(bytes).hash);
        if (!original || !equalBytes(original, bytes)) fail('import-unexpected-writer');
      }
      if (pending?.durable && (!stored || stored.token !== next.token)) fail('import-acknowledged-change-missing');
    } else next = stored ? stored.appendOriginal(parts) : ProjectMetadataSource.reopen(parts, start.proof, this.limits);
    // Prepared recovery is verify-only too, including an initial weak PNG whose
    // two local receipts disappeared before publication. The originals above are validated.
    let witnessWork = 0;
    const witness = () => { if (++witnessWork > this.limits.maxWork) fail('retained-media-limit'); };
    for (const ref of prepared.stagedBlobs ?? []) { witness(); this.acknowledgedMedia.add(blobKey(ref)); }
    const incoming = restoredInventory ?? await journal.receivedInfo(prepared);
    const predecessor = observeJournal(entries.filter(e => e.start.transactionId !== start.transactionId)).effectivePublication;
    checkRequiredCapabilities(start.requiredCapabilities, capabilityUnion(readRequiredCapabilities(predecessor?.start.requiredCapabilities), next.requiredCapabilities, incoming.requiredCapabilities));
    for (const ref of incoming.blobs) { witness(); this.acknowledgedMedia.add(`${ref.sha256}:${ref.byteLength}`); }
    if (['initialize', 'localCommand', 'importClean', 'copyReview', 'appendScene'].includes(start.purpose))
      for (const part of prepared.changes) { witness(); this.acknowledgedLocalChanges.add(part.expectedChangeHash); }
    // Exact pending changes can coexist with legitimate extra local heads; never rebase or choose a winner.
    const assertFirstInventory = () => {
      if (!first || !restoreJob || !hasBackupLease(this.fs, 'first', firstRestoreLease) ||
        json(first.bodyRefs) !== json(restoreJob.inventory()) ||
        json(first.mediaRecords) !== json(restoreJob.inspection.description.mediaRecords)) fail('restore-inventory-changed');
    };
    const combineBeforePersist = first && covered && firstRestoreLease && restoreJob && !hasPortableMediaCapability(start.requiredCapabilities);
    if (combineBeforePersist) {
      assertFirstInventory();
      await this.checkRestoreContent(next, first.bodyRefs.map(ref => ({ ...ref })), first.mediaRecords, firstRestoreLease,
        'resume.restore-bodies', 'resume.final-content');
      assertFirstInventory();
    } else await this.measure('resume.final-content', () => this.checked(next, false, firstRestoreLease));
    if (base && start.purpose === 'localCommand') {
      // With the checked base as the loaded document, next is exactly this
      // append. A recovery with other loaded heads still needs its own base.
      const restored = base === stored ? next : base.appendOriginal(parts);
      await this.verifyDelta(await reactivatedCaptionMedia(base, restored, this.limits), restored.requiredCapabilities.includes(PORTABLE_MEDIA_CAPABILITY) ? restored.mediaRecords() : undefined);
    }
    if (receiveJob) await this.media!.inventory!(await receiveJob.inventory());
    if (reviewCopy) await this.media!.inventory!(await reviewCopy.inventory());
    if (restoreJob && !combineBeforePersist) await this.measure('resume.restore-bodies', async () => {
      if (first) {
        assertFirstInventory();
        await this.media!.verify(first.bodyRefs.map(ref => ({ ...ref })), first.mediaRecords);
      } else await this.media!.verify(restoreJob.inventory(), restoreJob.inspection.description.mediaRecords);
    });
    stored = await this.measure('resume.persist-readback', () => repository.persist(start.repositoryId, next));
    if (!stored) fail('durable-source-missing');
    checkRequiredCapabilities(start.requiredCapabilities, capabilityUnion(readRequiredCapabilities(predecessor?.start.requiredCapabilities), stored!.requiredCapabilities, incoming.requiredCapabilities));
    const actual = new Map(stored!.originalChanges().map(b => [A.decodeChange(b).hash, b]));
    for (const bytes of parts) {
      const saved = actual.get(A.decodeChange(bytes).hash);
      if (!saved || !equalBytes(saved, bytes)) fail('durable-change-missing');
    }
    await this.measure('resume.saved-content', () => this.checked(stored!, false, firstRestoreLease));
    if (['importClean', 'copyReview', 'appendScene'].includes(start.purpose) && stored!.token !== next.token) fail('journal-final-heads');
    if (prepared.remote && json(stored!.heads) !== json(prepared.remote.expectedFinalHeads)) fail('remote-final-heads');
    this.fs.mutationAuthority.assertWorkspaceWriteAuthorized();
    await this.measure('resume.publish', () => journal.publish(prepared, stored!));
    this.fs.mutationAuthority.assertWorkspaceWriteAuthorized();
    this.retained = null;
    const read = await this.measure('resume.published-readback', () => this.read());
    if (read.state !== 'ready' || read.source?.token !== stored!.token) fail('publication-readback');
    return read;
  }
  /** A successful full read covers presence only until this inspection ends, never across a write. */
  private async checkRestoreContent(source: ProjectMetadataSource, refs: readonly JsonObject[],
    media: readonly JsonObject[] | undefined, lease: object, bodiesStage: string, contentStage: string) {
    const assertLive = () => {
      if (!hasBackupLease(this.fs, 'first', lease)) fail('restore-inventory-changed');
    };
    assertLive();
    const verified = new Set<string>();
    let owner: OriginBlobStore | undefined;
    try {
      await this.measure(bodiesStage, () => this.media!.verify(refs, media, (store, ref) => {
        if (owner && owner !== store) fail('restore-inventory-changed');
        owner = store;
        verified.add(json(ref));
      }));
      assertLive();
      await this.measure(contentStage, () => this.checked(source, false, lease, {
        hasVerified: (store, ref) => owner === store && verified.has(json(ref))
      }));
      assertLive();
    } finally {
      verified.clear();
      owner = undefined;
    }
  }
  private async mediaVerificationContext(start: JournalStart, parts: readonly Uint8Array[], archived: readonly JsonObject[] = []) {
    if (!hasPortableMediaCapability(start.requiredCapabilities)) return undefined;
    const initial = ['initialize', 'importWorkspace', 'restoreBackup', 'importClean', 'copyReview'].includes(start.purpose);
    const base = initial ? null : await this.repository.read(start.repositoryId, start.proof, start.baseHeads);
    if (!initial && !base) return fail('journal-base-missing');
    const candidate = initial ? ProjectMetadataSource.reopen(parts, start.proof, this.limits) : base!.appendOriginal(parts);
    return [...candidate.mediaRecords(), ...archived];
  }
  private async verifyDelta(blobs: readonly JsonObject[] = [], mediaRecords?: readonly JsonObject[]): Promise<void> {
    if (!blobs.length) return;
    if (!this.media) fail('media-unconnected');
    await this.media!.verify(blobs, mediaRecords);
  }
  private async prepareModelFacts(base: ProjectMetadataSource, next: ProjectMetadataSource) {
    const plan = await this.modelFacts?.plan(base, next);
    if (plan && (plan.baseToken !== base.token || plan.finalToken !== next.token)) fail('model-facts-token');
    return plan ?? null;
  }
}
