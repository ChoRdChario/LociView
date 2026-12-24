import type { ProjectWorkspaceFS } from '../platform/fs';
import { cloneCanonicalValue, type JsonObject } from '../domain/values';
import { DestinationBodies, type OriginBlobStore } from '../projectMetadata/blobStore';
import { verifyStoredBlob } from '../projectMetadata/blobStream';
import { checkLimits, fail, type MetadataLimits } from '../projectMetadata/format';
import { openWorkspaceGeneration, type GenerationStorageOpener } from '../projectMetadata/generationScope';
import { newId, underWriteLease } from '../projectMetadata/persistence';
import { MetadataProjectSession, type MetadataSessionRead, type UnwrittenLocalEditRecovery } from '../projectMetadata/session';
import { TransactionJournal, destinationEvidence, observeJournal } from '../projectMetadata/journal';
import { MetadataRepository, type MetadataStorageFactory } from '../projectMetadata/repository';
import { assertClosedLocalOriginals, closedLocalBase } from '../projectMetadata/closedLocal';
import { recordBlobRefs } from '../domain/portableMedia';
import type { BackupRestoreInput } from '../projectMetadata/packageRemote';
import { packageByteHash } from './manifest';
import { BackupArchive } from './backupArchive';
import { PACKAGE_LIMITS as L, type EvidenceRef } from './contract';
import { WorkspaceBaseStore, workspacePackageRoot } from './workspaceBases';
import { withReceiveJobDiscovery } from './receiveJobs';
import { withOutputJobDiscovery } from './outputJobs';
import { checkAbort } from './zipChecks';
import { checkRestoreCurrent, inspectFirstRoot, readRestoreControls, assertOriginalTextWorkspace, reconcileRestoreDatabases, reserveRestoreControls, writeRestoreControl, restoreEqual, restoreJobPath, restoreRef, restoreRoot, restoreBackupProof,
  bindManualSelection, type AbsentSnapshot, type RestoreBackup, type RestoreCurrent, type RestorePrepared, type RestoreStart, type RestoreControlJob, type GenerationSelection } from './restoreControls';

/** Existing ready service, not UI-supplied heads or a filename-based Project identity. */
export interface RestoreSourcePorts {
  readonly fs: ProjectWorkspaceFS;
  readonly session: Pick<MetadataProjectSession, 'read'>;
  readonly store: Pick<OriginBlobStore, 'inspect' | 'openReadOnly'>;
  readonly factory?: MetadataStorageFactory;
  readonly readOutputArtifacts?: <T>(action: () => Promise<T>) => Promise<T>;
}
export interface RestoreDatabasePorts {
  /** Enumerate only this logical Project's dedicated generation DB IDs; failure must reject. */
  listGenerations(): Promise<string[]>;
  /** First-backup only. Successful noncreating enumeration; unknown/error must reject. */
  originalDatabasePresent?(): Promise<boolean>;
  open: GenerationStorageOpener;
}
type DestinationTiming = (stage: string, milliseconds: number) => void;
function measureRestore<T>(timing: DestinationTiming | undefined, stage: string, action: () => Promise<T>): Promise<T> {
  if (!timing) return action();
  const started = performance.now();
  return action().finally(() => { try { timing(stage, performance.now() - started); } catch { /* Diagnostics have no authority. */ } });
}
interface DestinationOptions {
  selected?: GenerationSelection;
  inspected?: VerifiedInput;
  timing?: DestinationTiming;
  reopenSelected?: boolean;
  metadataReading?: (read: MetadataSessionRead) => Promise<void>;
  localRecovery?: LocalRecoveryAdmission;
  requireStrictChecks?: () => void;
  first?: boolean;
  opening?: FirstOpening;
}
interface SelectedOpenDiagnostics {
  observeCatalogRead?: (read: MetadataSessionRead) => void;
  initialHost?: (read: MetadataSessionRead, current: () => boolean, emptyPackagePaths?: ReadonlySet<string>) => void;
  observeMetadataRead?: (read: MetadataSessionRead) => void;
  timing?: DestinationTiming;
  ordinarySession?: boolean;
  reopenTextRecovery?: boolean;
}
interface LocalRecoveryAdmission {
  inspect(): Promise<UnwrittenLocalEditRecovery | null>;
  ticket?: UnwrittenLocalEditRecovery;
}
export interface LocalEditRecoveryPorts extends RestoreSourcePorts {
  readonly session: Pick<MetadataProjectSession, 'read' | 'inspectUnwrittenLocalEdit' | 'resolveUnwrittenLocalEdit'>;
  readonly factory: MetadataStorageFactory;
}
export interface LocalEditRecoveryHandle {
  readonly projectId: string;
  readonly title?: string;
  resolve(): Promise<void>;
  dispose(): Promise<void>;
}
const evidence = ({ sha256, byteLength }: EvidenceRef): EvidenceRef => ({ sha256, byteLength });
type VerifiedInput = { prepared: RestorePrepared; backup: RestoreBackup };
type FirstOpening = { input: VerifiedInput; selection: EvidenceRef; token: string };
type FirstRoot = Awaited<ReturnType<typeof inspectFirstRoot>>;
const terminal = (job: RestoreControlJob) => job.abandoned || job.result !== null;

/** Root-owned restore. All generation changes retain the same Project identity and logical lease. */
export class BackupRestoreJob {
  private warmCreate = false;
  private scopes = new WeakMap<ProjectWorkspaceFS, { factory: MetadataStorageFactory; check: () => Promise<void>; first: boolean }>();
  private constructor(private readonly root: ProjectWorkspaceFS, readonly id: string, private readonly limits: MetadataLimits,
    readonly inspection: BackupArchive, private readonly file: Blob, private readonly readyCurrent: RestoreCurrent | null,
    readonly previousSelection: EvidenceRef | null, readonly start: RestoreStart | null, readonly absence: AbsentSnapshot | null = null) {
    this.readyCurrent = cloneCanonicalValue(readyCurrent, limits) as unknown as RestoreCurrent | null;
    this.absence = cloneCanonicalValue(absence, limits) as unknown as AbsentSnapshot | null;
    this.previousSelection = cloneCanonicalValue(previousSelection, limits) as EvidenceRef | null;
    this.start = cloneCanonicalValue(start, limits) as unknown as RestoreStart | null;
  }
  get current(): RestoreCurrent { if (!this.readyCurrent) return fail('restore-no-ready-current'); return this.readyCurrent; }
  path(name: string) { return restoreJobPath(this.root, this.id, name); }
  private descriptor(): RestorePrepared {
    const archive = this.inspection.archive, manifest = archive.control.manifest;
    if (manifest.purpose !== 'backup') return fail('restore-purpose');
    return { ...(this.absence ? { schema: 'lociview-local-restore-prepared-2' as const, absence: this.absence,
      backup: { proof: this.inspection.source.proof, heads: [...this.inspection.source.heads] } } : { schema: 'lociview-local-restore-prepared-1' as const }), jobId: this.id,
      archive: { sha256: archive.sha256, byteLength: archive.byteLength },
      manifest: evidence(archive.control.entries.find(e => e.path === 'manifest.json')!), metadata: evidence(manifest.metadata),
      protectedInventory: evidence(manifest.protectedInventory), exchangeBases: evidence(manifest.exchangeBases),
      baseEvidence: manifest.baseEvidence.map(evidence) };
  }
  private static async current(root: ProjectWorkspaceFS, ports: RestoreSourcePorts, limits: MetadataLimits,
    state: Awaited<ReturnType<typeof readRestoreControls>>, ownPending?: string): Promise<RestoreCurrent> {
    if (state.pending && state.pending.id !== ownPending || state.tail && !state.jobs.find(j => j.id === state.tail!.jobId)?.result)
      return fail('restore-pending');
    const generationId = state.tail?.jobId ?? null, expectedRoot = generationId === null ? root.projectRoot : `${restoreRoot(root)}v2/generations/${generationId}`;
    if (ports.fs.mutationAuthority !== root.mutationAuthority || ports.fs.projectRoot !== expectedRoot) fail('restore-current-scope');
    if (state.tail) {
      const job = state.jobs.find(j => j.id === state.tail!.jobId)!;
      if (!ports.factory) return fail('restore-destination-verification-required');
      await this.verifyDestination(root, ports, ports.factory, job, limits, { selected: state.tail });
    }
    const before = await ports.session.read();
    if (before.state !== 'ready' || !before.source || !before.publication || before.provider?.kind !== 'scene-provider' ||
      before.provider.token !== before.source.token) return fail('restore-current-not-ready');
    await withReceiveJobDiscovery(ports.fs, ports.store, limits, async rows => { for (const row of rows) {
      const observed = await row.read();
      if (observed.state === 'abandoned') continue;
      if (observed.state !== 'started' || !observed.kinds.some(kind => ['baseRecorded', 'contributionPublished', 'contributionAlreadyPresent', 'cleanPublished', 'cancelled'].includes(kind))) return fail('restore-receive-pending');
    } });
    await (ports.readOutputArtifacts ?? (action => action()))(() => withOutputJobDiscovery(ports.fs, limits, async rows => { for (const row of rows) {
      const observation = await row.read(), outputState = observation.state;
      if (outputState === 'abandoned') continue;
      if (outputState !== 'started') return fail('restore-output-pending');
      if (observation.state !== 'started' || !observation.kinds.some(kind => kind === 'cancelled' ||
        kind === (row.key.kind === 'workspace' ? 'baseRecorded' : 'artifactVerified'))) return fail('restore-output-pending');
    } }));
    const journal = new TransactionJournal(ports.fs, limits), publication = (await journal.entries()).find(e => e.start.transactionId === before.publication)?.publication;
    if (!publication || !restoreEqual(publication.heads, before.source.heads)) return fail('restore-current-publication');
    const bases = await new WorkspaceBaseStore(ports.fs, limits, before.source.proof).snapshot();
    const after = await ports.session.read();
    if (after.state !== 'ready' || after.publication !== before.publication || after.source?.token !== before.source.token) return fail('restore-current-changed');
    const current: RestoreCurrent = { generationId, publicationId: before.publication, publication: restoreRef(publication),
      source: { proof: before.source.proof, heads: [...before.source.heads], token: before.source.token }, bases: restoreRef(bases) };
    checkRestoreCurrent(current, limits); return current;
  }
  static async prepare(root: ProjectWorkspaceFS, ports: RestoreSourcePorts, file: Blob, limits: MetadataLimits,
    databases: RestoreDatabasePorts, signal?: AbortSignal) {
    const checked = checkLimits(limits); restoreRoot(root); checkAbort(signal);
    if (!(file instanceof Blob)) return fail('restore-file');
    const owned = file.slice(0, file.size), inspection = await BackupArchive.inspect(owned, checked, signal);
    const state = await reconcileRestoreDatabases(root, checked, () => databases.listGenerations()), current = await this.current(root, ports, checked, state);
    if (!restoreEqual(current.source.proof, inspection.source.proof)) {
      if (current.source.proof.identity.projectId !== inspection.source.proof.identity.projectId) fail('restore-foreign-backup');
      fail('restore-project-identity');
    }
    checkAbort(signal); return new BackupRestoreJob(root, newId(), checked, inspection, owned, current, state.selection, null);
  }
  static async prepareFirstOpen(root: ProjectWorkspaceFS, file: Blob, limits: MetadataLimits, databases: RestoreDatabasePorts, signal?: AbortSignal) {
    restoreRoot(root);
    const input = await this.inspectFirstInput(file, limits, signal);
    return input.prepare(root, databases);
  }
  /** One Host invocation owns this exact slice. Never accept an inspection from a caller. */
  static async inspectFirstInput(file: Blob, limits: MetadataLimits, signal?: AbortSignal) {
    const checked = checkLimits(limits); checkAbort(signal);
    if (!(file instanceof Blob)) return fail('restore-file');
    const owned = file.slice(0, file.size), inspection = await BackupArchive.inspect(owned, checked, signal);
    let consumed = false;
    const take = () => {
      if (consumed) return fail('restore-input-reused');
      consumed = true;
      return inspection;
    };
    return {
      projectId: inspection.source.proof.identity.projectId,
      archive: evidence(inspection.archive),
      takeForExisting: take,
      prepare: async (root: ProjectWorkspaceFS, databases: RestoreDatabasePorts) => {
        const validated = take();
        restoreRoot(root); checkAbort(signal);
        const absence = await this.observeAbsence(root, checked, databases, validated.source.proof);
        checkAbort(signal);
        return new BackupRestoreJob(root, newId(), checked, validated, owned, null, null, null, absence);
      },
    };
  }
  /** First-only observation. Never opens an original Repo or treats a failed probe as absence. */
  static async observeAbsence(root: ProjectWorkspaceFS, limits: MetadataLimits, databases: RestoreDatabasePorts,
    proof: BackupArchive['source']['proof'], ownJob?: string): Promise<AbsentSnapshot> {
    return (await this.observeAbsenceDirect(root, limits, databases, proof, ownJob)).absence;
  }
  private static async observeAbsenceDirect(root: ProjectWorkspaceFS, limits: MetadataLimits, databases: RestoreDatabasePorts,
    proof: BackupArchive['source']['proof'], ownJob?: string, opened?: { prepared: RestorePrepared; inspection: BackupArchive },
    inventory?: FirstRoot, prior?: VerifiedInput) {
    let verified: VerifiedInput | undefined;
    if (!databases.originalDatabasePresent || await databases.originalDatabasePresent() !== false) return fail('restore-original-not-absent');
    const { state, paths } = inventory ?? await inspectFirstRoot(root, limits, () => databases.listGenerations(), prior ? 'inspection' : 'strict');
    const prefix = restoreRoot(root);
    if (state.selection || state.pending && state.pending.id !== ownJob) return fail('restore-original-not-absent');
    const retainedByJob = new Map<string, string[]>();
    for (const path of paths) {
      const relative = path.slice(prefix.length), match = /^v2\/(?:local-restore\/(?:jobs\/([0-9a-f]{32})\/|index\/([0-9a-f]{32})\.json$)|generations\/([0-9a-f]{32})\/)/.exec(relative);
      if (!path.startsWith(prefix) || !match) return fail('restore-original-not-absent');
      const id = match[1] ?? match[2] ?? match[3]!, retained = retainedByJob.get(id) ?? []; retained.push(relative); retainedByJob.set(id, retained);
    }
    const terminalJobs: AbsentSnapshot['terminalJobs'] = [];
    for (const job of [...state.jobs].sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
      const p = job.prepared;
      if (p?.schema !== 'lociview-local-restore-prepared-2') return fail('restore-absence-provenance');
      if (!restoreEqual(p.backup.proof, proof) || job.start && job.start.schema !== 'lociview-local-restore-start-2') return fail('restore-absence-provenance');
      if (job.id === ownJob) {
        if (terminal(job) || job.start && (job.start.schema !== 'lociview-local-restore-start-2' || !restoreEqual(job.start.current.retained, restoreRef(p.absence)))) fail('restore-absence-owner');
        if (job.start) {
          const backup = opened && restoreEqual(opened.prepared, p) ? this.identity(opened.inspection) :
            await this.checkStoredInput(root, job.id, p, limits, prior);
          if (!restoreEqual(backup.proof, proof) || !restoreEqual(backup.heads, p.backup.heads)) fail('restore-project-identity');
          verified = { prepared: p, backup };
        } else if (job.indexed || job.dbOpened || job.destinationFiles.length || state.databaseIds.includes(job.id)) fail('restore-absence-owner');
        continue;
      }
      if (!job.abandoned && job.result?.detail.kind !== 'cancelled') fail('restore-absence-provenance');
      if (job.abandoned && (job.start || job.indexed || job.dbOpened || job.destinationFiles.length || state.databaseIds.includes(job.id))) fail('restore-absence-provenance');
      if (job.start) {
        const inspected = await this.inspectInput(root, job.id, p, limits);
        const check = new BackupRestoreJob(root, job.id, limits, inspected, new Blob(), null, null, job.start, p.absence);
        if (!restoreEqual(check.descriptor(), p)) fail('restore-input-descriptor');
      }
      terminalJobs.push({ jobId: job.id, prepared: restoreRef(p), start: job.start ? restoreRef(job.start) : null,
        terminal: job.abandoned ? { kind: 'abandoned', evidence: restoreRef({ schema: 'lociview-local-restore-abandoned-1', jobId: job.id, stage: 'beforeStart' }) } : { kind: 'cancelled', evidence: restoreRef(job.result) },
        dbOpened: job.dbOpened ? restoreRef({ schema: 'lociview-local-restore-db-opened-1', jobId: job.id, start: restoreRef(job.start), generationId: job.id }) : null,
        retainedPaths: (retainedByJob.get(job.id) ?? []).sort(),
        generationDatabase: state.databaseIds.includes(job.id) });
    }
    const absence = cloneCanonicalValue({ originalPaths: [], originalDatabase: false, selection: null, terminalJobs }, limits) as unknown as AbsentSnapshot;
    return { absence, verified, state, paths };
  }
  private async checkCurrent(ports: RestoreSourcePorts | null, state: Awaited<ReturnType<typeof readRestoreControls>>, ownJob?: string) {
    if (!ports || !restoreEqual(await BackupRestoreJob.current(this.root, ports, this.limits, state, ownJob), this.current)) fail('restore-confirmation-stale');
  }
  private async checkAbsence(databases: RestoreDatabasePorts, ownJob?: string, inventory?: FirstRoot, prior?: VerifiedInput) {
    const observed = await BackupRestoreJob.observeAbsenceDirect(this.root, this.limits, databases, this.inspection.source.proof, ownJob, undefined, inventory, prior);
    if (!restoreEqual(observed.absence, this.absence)) fail('restore-confirmation-stale');
    return observed;
  }
  /** Explicit confirmation. Recheck the whole captured work before the first write under its original lease. */
  async persist(ports: RestoreSourcePorts | null, databases: RestoreDatabasePorts, signal?: AbortSignal) {
    return underWriteLease(this.root, async () => {
      checkAbort(signal); if (this.start) return fail('restore-already-started');
      const first = this.absence ? await this.checkAbsence(databases) : undefined;
      const state = first?.state ?? await reconcileRestoreDatabases(this.root, this.limits, () => databases.listGenerations());
      if (state.jobs.some(job => job.id === this.id)) fail('restore-job-exists');
      if (!first) await this.checkCurrent(ports, state);
      if (!restoreEqual(state.selection, this.previousSelection)) fail('restore-confirmation-stale');
      const prepared = this.descriptor(), start: RestoreStart = this.absence ? { schema: 'lociview-local-restore-start-2', jobId: this.id,
        prepared: restoreRef(prepared), previousSelection: null, current: { kind: 'absent', retained: restoreRef(this.absence) },
        backup: { proof: this.inspection.source.proof, heads: [...this.inspection.source.heads] } } : { schema: 'lociview-local-restore-start-1', jobId: this.id,
        prepared: restoreRef(prepared), previousSelection: this.previousSelection, current: this.current };
      // Reserve control and entry budgets before writing, not after leaving a new unresumable job.
      const startRef = restoreRef(start), futureRef = { sha256: 'f'.repeat(64), byteLength: L.controlBytes };
      const index = { schema: 'lociview-local-restore-index-1', jobId: this.id, start: startRef };
      // Include later DbOpened, Selection and the largest terminal result, even though this unit cannot select.
      const reserved = [prepared, start, index, { schema: 'lociview-local-restore-db-opened-1', jobId: this.id, start: startRef, generationId: this.id },
        { schema: 'lociview-local-generation-selection-1', jobId: this.id, previous: this.previousSelection, start: startRef,
          destination: { journal: futureRef, publication: futureRef, baseBinding: futureRef } },
        { schema: 'lociview-local-restore-result-1', jobId: this.id, start: startRef, detail: { kind: 'selected', selection: futureRef } }];
      await reserveRestoreControls(this.root, reserved, 7, this.file.size, first && new Set(first.paths));
      checkAbort(signal); await this.write('prepared.json', prepared);
      await this.root.writeStream(this.path('input.zip'), this.file.stream().pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) { checkAbort(signal); controller.enqueue(chunk); }, flush() { checkAbort(signal); },
      })));
      const saved = await BackupRestoreJob.inspectInput(this.root, this.id, prepared, this.limits, signal);
      if (!restoreEqual(saved.source.proof, this.inspection.source.proof)) fail('restore-project-identity');
      const beforeStart = this.absence ? await this.checkAbsence(databases, this.id) : undefined;
      checkAbort(signal);
      await writeRestoreControl(this.root, this.path('start.json'), start, this.limits, beforeStart && new Set(beforeStart.paths));
      await writeRestoreControl(this.root, `${restoreRoot(this.root)}v2/local-restore/index/${this.id}.json`, index, this.limits);
      const job = await BackupRestoreJob.open(this.root, this.id, this.limits, databases, signal);
      job.warmCreate = true; return job;
    });
  }
  private static async inputFile(root: ProjectWorkspaceFS, id: string, prepared: RestorePrepared, signal?: AbortSignal) {
    checkAbort(signal); const file = await root.readStream(restoreJobPath(root, id, 'input.zip'));
    if (!file?.blob || file.size !== prepared.archive.byteLength || file.size > L.archiveBytes) return fail('restore-input-missing');
    const blob = await file.blob(); if (blob.size !== file.size) return fail('restore-input-size');
    return blob;
  }
  private static checkInput(inspection: BackupArchive, prepared: RestorePrepared) {
    if (!restoreEqual({ sha256: inspection.archive.sha256, byteLength: inspection.archive.byteLength }, prepared.archive)) fail('restore-input-mismatch');
  }
  private static async inspectInput(root: ProjectWorkspaceFS, id: string, prepared: RestorePrepared, limits: MetadataLimits, signal?: AbortSignal) {
    const inspection = await BackupArchive.inspect(await this.inputFile(root, id, prepared, signal), limits, signal);
    this.checkInput(inspection, prepared);
    return inspection;
  }
  private static identity(inspection: BackupArchive): RestoreBackup {
    return { proof: inspection.source.proof, heads: [...inspection.source.heads] };
  }
  // Reopen the retained file at every fence. Only the interpretation of an
  // identical, fully inspected archive can cross the first selection.
  private static async checkStoredInput(root: ProjectWorkspaceFS, id: string, prepared: RestorePrepared,
    limits: MetadataLimits, prior?: VerifiedInput): Promise<RestoreBackup> {
    if (!prior) return this.identity(await this.inspectInput(root, id, prepared, limits));
    if (!restoreEqual(prior.prepared, prepared) || prepared.schema !== 'lociview-local-restore-prepared-2' ||
        !restoreEqual(prior.backup, prepared.backup)) return fail('restore-confirmation-stale');
    const blob = await this.inputFile(root, id, prepared);
    const { byteLength, sha256 } = prepared.archive;
    try {
      await verifyStoredBlob(blob, { maxBlobBytes: L.archiveBytes, maxChunkBytes: 65_536, maxChunks: byteLength },
        { byteLength, digest: sha256 });
    } catch { return fail('restore-input-mismatch'); }
    return prior.backup;
  }
  static async open(root: ProjectWorkspaceFS, id: string, limits: MetadataLimits, databases: RestoreDatabasePorts, signal?: AbortSignal) {
    const state = await reconcileRestoreDatabases(root, limits, () => databases.listGenerations()), job = state.jobs.find(j => j.id === id);
    if (!job?.start || !job.prepared || terminal(job) || state.tail?.jobId === id) return fail('restore-not-pending');
    const inspection = await this.inspectInput(root, id, job.prepared, limits, signal);
    if (!restoreEqual(inspection.source.proof, restoreBackupProof(job.start))) fail('restore-project-identity');
    const result = new BackupRestoreJob(root, id, checkLimits(limits), inspection, inspection.archive.sourceSnapshot(),
      job.start.schema === 'lociview-local-restore-start-1' ? job.start.current : null, job.start.previousSelection, job.start,
      job.prepared.schema === 'lociview-local-restore-prepared-2' ? job.prepared.absence : null);
    if (!restoreEqual(result.descriptor(), job.prepared)) fail('restore-input-descriptor');
    if (result.absence && !restoreEqual((await this.observeAbsenceDirect(root, result.limits, databases, inspection.source.proof, id,
      { prepared: job.prepared, inspection })).absence, result.absence)) fail('restore-confirmation-stale');
    checkAbort(signal); return result;
  }
  private async pending(requireDb: boolean, additionalEntries = 0, first = false) {
    const state = await readRestoreControls(this.root, this.limits, false, first ? 'inspection' : 'strict', additionalEntries), job = state.pending;
    if (!this.start || job?.id !== this.id || !job.indexed || !restoreEqual(job.start, this.start) ||
      !restoreEqual(job.prepared, this.descriptor()) || requireDb && !job.dbOpened) return fail('restore-staging-retired');
    return job;
  }
  async openStaging(databases: RestoreDatabasePorts, signal?: AbortSignal) {
    return underWriteLease(this.root, async () => {
      const allowCreate = this.warmCreate; this.warmCreate = false;
      // Reinspect acknowledged input once at opening; lightweight per-operation checks never hash the ZIP.
      await BackupRestoreJob.open(this.root, this.id, this.limits, databases, signal);
      const job = await this.pending(false); checkAbort(signal);
      const first = allowCreate && !job.dbOpened && job.start?.schema === 'lociview-local-restore-start-2';
      let opening = true;
      const scope = await openWorkspaceGeneration(this.root, { generationId: this.id, allowCreate,
        assertSelected: async () => { await this.pending(!opening, 0, first && !opening); },
        ...(first ? {
          backupPhase: { kind: 'first' as const, enabled: () => !opening,
            audit: async (additional, kind) => {
              // Current entries are counted by the fresh scan. Only reserve the
              // upcoming files, four journal/binding receipts, selection and result.
              const originals = kind === 'evidence' ? 5 + job.prepared!.baseEvidence.length : 0;
              const changes = kind === 'changes' ? 0 : this.inspection.source.read().history.changes.length;
              const current = await this.pending(true, additional + originals + changes + 4 + 2, true);
              if (current.destinationFiles.some(path => /\/(blobsVerified|metadataDurable|published)\.json$/.test(path)))
                fail('restore-staging-acknowledged');
            } },
        } : {}),
        stagingReadOwner: { assertOwner: (fs, factory) => {
          checkAbort(signal);
          const registered = this.scopes.get(fs);
          if (!registered || registered.factory !== factory) fail('restore-staging-owner');
        } } }, databases.open);
      try {
        if (!job.dbOpened) {
          if ((await scope.factory().loadRange([])).length) fail('restore-unacknowledged-database');
          checkAbort(signal); await this.write('db-opened.json', { schema: 'lociview-local-restore-db-opened-1', jobId: this.id,
            start: restoreRef(this.start), generationId: this.id });
        }
        opening = false; checkAbort(signal); await scope.check();
        this.scopes.set(scope.fs, { factory: scope.factory, check: scope.check, first }); return scope;
      } catch (error) { await scope.dispose().catch(() => {}); throw error; }
    });
  }
  async assertStaging(fs: ProjectWorkspaceFS, factory: MetadataStorageFactory) {
    const scope = this.scopes.get(fs);
    if (!scope || scope.factory !== factory) return fail('restore-staging-owner'); await scope.check();
  }
  /** Reinspect owned disk bytes, not caller fields; binds the exact FS and DB capability pair. */
  async initialization(fs: ProjectWorkspaceFS, factory: MetadataStorageFactory) {
    await this.assertStaging(fs, factory);
    const prepared = this.descriptor(), file = await BackupRestoreJob.inputFile(this.root, this.id, prepared);
    const { inspection, bytes, protectedInventoryBytes, exchangeBasesBytes, baseEvidenceBytes } =
      await BackupArchive.inspectWithOriginals(file, this.limits);
    BackupRestoreJob.checkInput(inspection, prepared);
    const archive = inspection.archive, m = archive.control.manifest; if (m.purpose !== 'backup') return fail('restore-purpose');
    const manifestBytes = await archive.entryBytes('manifest.json', L.controlBytes), checksumBytes = await archive.entryBytes('manifest.sha256', 64);
    const input: BackupRestoreInput = { bytes, manifestBytes, checksumBytes, protectedInventoryBytes, exchangeBasesBytes, baseEvidenceBytes,
      proof: { version: 'lociview-package-backup-restore-1', source: { kind: 'fullBackup', packageId: m.packageId,
        manifest: { sha256: packageByteHash(manifestBytes), byteLength: manifestBytes.length }, checksum: { sha256: packageByteHash(checksumBytes), byteLength: 64 },
        metadata: evidence(m.metadata), protectedInventory: evidence(m.protectedInventory), exchangeBases: evidence(m.exchangeBases), baseEvidence: m.baseEvidence.map(evidence),
        metadataEnvelope: m.metadataEnvelope, remoteHeads: [...m.targetHeads] }, expectedFinalHeads: [...m.targetHeads] } };
    await this.assertStaging(fs, factory); return { inspection, input };
  }
  inventory(): JsonObject[] { return this.inspection.description.bodyRefs.map(r => ({ ...r })); }
  private static async verifyDestination(root: ProjectWorkspaceFS, ports: RestoreSourcePorts, factory: MetadataStorageFactory, job: RestoreControlJob,
    limits: MetadataLimits, options: DestinationOptions) {
    const { selected, inspected, timing, reopenSelected = false, metadataReading, localRecovery, requireStrictChecks, opening } = options;
    const direct = options.first || !!opening;
    const measure = <T>(stage: string, action: () => Promise<T>) => measureRestore(timing, stage, action);
    if (!job.prepared) return fail('restore-destination-job');
    // Selection must not acknowledge a destination whose retained recovery archive is already corrupt.
    if (inspected && (inspected.prepared.jobId !== job.id || !restoreEqual(inspected.prepared, job.prepared)))
      return fail('restore-confirmation-stale');
    const backup = inspected?.backup ?? await measure('archive', () =>
      this.checkStoredInput(root, job.id, job.prepared!, limits, opening?.input));
    if (job.start?.schema === 'lociview-local-restore-start-2' && (job.prepared.schema !== 'lociview-local-restore-prepared-2' ||
      !restoreEqual(job.start.backup, backup) || !restoreEqual(job.prepared.backup, job.start.backup)))
      fail('restore-input-backup');
    const inspectRoot = (restored: ReturnType<typeof destinationEvidence>) => {
      if (!job.prepared || !job.start || !job.dbOpened || !restored || restored.entry.start.transactionId !== job.id ||
        !restoreEqual(restored.entry.start.proof, restoreBackupProof(job.start))) return fail('restore-destination-journal');
      const original = restored.original;
      for (const key of ['manifest', 'metadata', 'protectedInventory', 'exchangeBases', 'baseEvidence'] as const)
        if (!restoreEqual(original[key], job.prepared[key])) fail('restore-destination-originals');
      const destination = { journal: restoreRef(restored.entry.prepared), publication: restoreRef(restored.entry.publication), baseBinding: restoreRef(restored.binding) };
      if (selected && !restoreEqual(destination, selected.destination)) fail('restore-destination-binding');
      return { destination, repositoryId: restored.entry.start.repositoryId,
        proof: restored.proof, bodyRefs: restored.bodyRefs };
    };
    const bodies = direct ? new DestinationBodies(ports.store) : undefined;
    const combined = localRecovery ? null : await measure('session-destination', () =>
      MetadataProjectSession.inspectDestination(ports.session, ports.fs, factory, limits, reopenSelected, inspectRoot, bodies));
    if (direct && !combined) return fail('restore-destination-not-ready');
    // An interrupted local edit does not appear in the root restore queue.
    // Re-enter strict mode before re-reading any data for recovery.
    if (!combined) requireStrictChecks?.();
    const { destination, repositoryId, proof, bodyRefs } = combined?.checked ?? await measure('journal', async () => {
      const restored = await new TransactionJournal(ports.fs, limits).readRestoredBases();
      if (!restored) return fail('restore-destination-journal');
      return inspectRoot(destinationEvidence(restored));
    });
    const read = combined?.read ?? await measure('session', () => ports.session.read(reopenSelected));
    const recovery = (reopenSelected || !!localRecovery) && !!selected && job.result?.detail.kind === 'selected' && read.state === 'pending';
    if ((!recovery && read.state !== 'ready') || !read.source || !read.publication || read.provider?.kind !== 'scene-provider' ||
      read.provider.token !== read.source.token) return fail('restore-destination-not-ready');
    if (recovery) {
      // The restore itself already finished. Permit strict recovery of one later
      // documented text edit, never a new selection or a partially restored base.
      const journal = new TransactionJournal(ports.fs, limits), entries = await journal.entries(), tail = observeJournal(entries).pending;
      const previous = observeJournal(entries.filter(entry => entry !== tail));
      if (!tail || tail.publication || tail.start.purpose !== 'localCommand' || tail.start.predecessor !== previous.terminal?.start.transactionId ||
        previous.effectivePublication?.start.transactionId !== read.publication || !restoreEqual(tail.start.baseHeads, read.source.heads))
        return fail('restore-destination-not-ready');
      if (!localRecovery) {
      if (!tail.prepared || tail.prepared.remote || tail.prepared.changes.length !== 1)
        return fail('restore-destination-not-ready');
      const parts = await journal.validateParts(tail.prepared), next = read.source.appendOriginal(parts);
      const change = next.read().history.changes.find(entry => entry.id === tail.prepared!.changes[0]!.expectedChangeHash);
      const path = change?.writes[0]?.path;
      if (path?.[0] === 'captionsById' && path[1] && !tail.prepared.stagedBlobs?.length)
        read.source.assertCaptionTextChange(parts[0]!, path[1], read.provider);
      else {
        const media = read.source.assertCaptionAttachmentIntroduction(parts[0]!, read.provider);
        if (!restoreEqual(tail.prepared.stagedBlobs ?? [], recordBlobRefs(media))) return fail('restore-destination-not-ready');
      }
      const current = await new MetadataRepository(ports.fs, factory, limits).readForUnwrittenResolution(tail.start.repositoryId, tail.start.proof);
      const expected = current?.token === next.token ? next : !tail.durable && current?.token === read.source.token ? read.source : null;
      if (!current || !expected)
        return fail('restore-destination-database');
      assertClosedLocalOriginals((await closedLocalBase(current.originalChanges(), limits)).originals,
        (await closedLocalBase(expected.originalChanges(), limits)).originals);
      }
    }
    if (direct) {
      if (read.publication !== job.id || !restoreEqual(read.source.proof, proof)) return fail('restore-destination-binding');
    } else {
      const saved = await measure('repository', () => new MetadataRepository(ports.fs, factory, limits).read(repositoryId, proof, read.source!.heads));
      if (saved?.token !== read.source.token) return fail('restore-destination-database');
    }
    if (read.state === 'ready') await metadataReading?.(read);
    await measure('bodies', async () => {
      // Includes historical originals which did not participate in the provider.
      for (const ref of bodyRefs) {
        if (bodies) await bodies.verify(ref);
        else await DestinationBodies.consume(ports.store, ref);
      }
      await bodies?.finish();
    });
    if (!direct) await measure('bases', () => new WorkspaceBaseStore(ports.fs, limits, proof).snapshot());
    if (recovery && localRecovery && !localRecovery.ticket) {
      // A retained ticket is only identity. The Session action below still
      // repeats full fresh eligibility on both sides of its write.
      const ticket = await localRecovery.inspect();
      if (!ticket) return fail('restore-destination-not-ready');
      localRecovery.ticket = ticket;
    }
    return { destination, read, combined: !!combined };
  }
  /** Resolve existing selected data only. Read permission survives a pending restore; ordinary writes do not. */
  static async openSelected(root: ProjectWorkspaceFS, limits: MetadataLimits, databases: RestoreDatabasePorts,
    createPorts: (scope: Awaited<ReturnType<typeof openWorkspaceGeneration>>) => RestoreSourcePorts,
    diagnostics?: SelectedOpenDiagnostics) {
    return this.openSelectedOwned(root, limits, databases, createPorts, diagnostics);
  }

  /** Recovery-only scope: it never returns a Session, provider, filesystem or factory. */
  static async openUnwrittenLocalEdit(root: ProjectWorkspaceFS, limits: MetadataLimits, databases: RestoreDatabasePorts,
    createPorts: (scope: Awaited<ReturnType<typeof openWorkspaceGeneration>>) => LocalEditRecoveryPorts,
    timing?: DestinationTiming): Promise<LocalEditRecoveryHandle | null> {
    let ports: LocalEditRecoveryPorts | undefined;
    const admission: LocalRecoveryAdmission = { inspect: () => ports!.session.inspectUnwrittenLocalEdit() };
    const destinationTiming = (phase: string) => timing && ((stage: string, milliseconds: number) => timing(`${phase}.destination.${stage}`, milliseconds));
    const measure = <T>(stage: string, action: () => Promise<T>) => measureRestore(timing, stage, action);
    const scope = await measure('admission.open', () => this.openSelectedOwned(root, limits, databases, selected => ports = createPorts(selected),
      { timing: destinationTiming('admission') }, admission));
    let closed = false;
    const check = async () => {
      if (closed) return fail('closed-local-scope');
      await scope.check();
      const controls = await readRestoreControls(root, limits);
      if (controls.pending || !restoreEqual(controls.selection, scope.selection) ||
        controls.tail && (controls.tail.jobId !== scope.generationId || controls.jobs.find(job => job.id === controls.tail!.jobId)?.result?.detail.kind !== 'selected'))
        return fail('closed-local-selection');
      return controls;
    };
    try {
      const controls = await measure('admission.check', check);
      if (!scope.generationId) admission.ticket = await measure('admission.inspect', admission.inspect) ?? undefined;
      const ticket = admission.ticket;
      if (!ticket) { await scope.dispose(); closed = true; return null; }
      const journal = new TransactionJournal(scope.fs, limits), pending = observeJournal(await journal.entries()).pending;
      if (!pending) return fail('closed-local-stale');
      const closurePath = journal.path(pending.start.transactionId, 'closedLocal.json');
      const controlBinding = (value: typeof controls) => ({ ...value, jobs: value.jobs.map(job => job.id === scope.generationId
        ? { ...job, destinationFiles: job.destinationFiles.filter(path => path !== closurePath) } : job) });
      const expectedControls = controlBinding(controls);
      const read = await measure('admission.read', () => ports!.session.read(true)), projectId = read.source?.proof.identity.projectId;
      if (typeof projectId !== 'string' || read.state !== 'pending' || read.provider?.kind !== 'scene-provider' || read.provider.token !== read.source?.token)
        return fail('closed-local-project');
      const field = read.provider.inspection.candidates.fields.find(field => field.path.length === 2 && field.path[0] === 'project' && field.path[1] === 'title');
      const value = field?.valid && field.candidates.length === 1 ? field.candidates[0]?.value : undefined;
      const title = value?.kind === 'value' && typeof value.value === 'string' ? value.value : undefined;
      return { projectId, ...(title === undefined ? {} : { title }), resolve: async () => {
        const fresh = await measure('resolve.before', check);
        if (!restoreEqual(controlBinding(fresh), expectedControls)) return fail('closed-local-selection');
        if (scope.generationId) {
          const job = fresh.jobs.find(job => job.id === scope.generationId);
          if (!job || !fresh.tail) return fail('closed-local-selection');
          await this.verifyDestination(root, ports!, scope.factory, job, limits,
            { selected: fresh.tail, timing: destinationTiming('resolve'), reopenSelected: true, localRecovery: admission });
        }
        await measure('resolve.session', () => ports!.session.resolveUnwrittenLocalEdit(ticket));
        const after = await measure('resolve.after', check);
        if (!restoreEqual(controlBinding(after), expectedControls)) return fail('closed-local-selection');
      }, dispose: async () => { if (!closed) { closed = true; await scope.dispose(); } } };
    } catch (error) { closed = true; await scope.dispose().catch(() => {}); throw error; }
  }

  private static async openSelectedOwned(root: ProjectWorkspaceFS, limits: MetadataLimits, databases: RestoreDatabasePorts,
    createPorts: (scope: Awaited<ReturnType<typeof openWorkspaceGeneration>>) => RestoreSourcePorts,
    diagnostics?: SelectedOpenDiagnostics, localRecovery?: LocalRecoveryAdmission, first?: FirstOpening) {
    const observeCatalogRead = diagnostics?.observeCatalogRead, timing = diagnostics?.timing;
    const state = await reconcileRestoreDatabases(root, limits, () => databases.listGenerations(), false, first ? 'inspection' : 'strict'), selected = state.selection,
      generationId = state.tail?.jobId ?? null;
    if (localRecovery && (state.pending || state.tail && state.jobs.find(job => job.id === generationId)?.result?.detail.kind !== 'selected'))
      return fail('closed-local-selection');
    // A fresh snapshot per opening audit does not enable ordinary writes.
    let checking = !localRecovery && diagnostics?.ordinarySession === true && !state.pending && generationId !== null &&
      state.jobs.some(j => j.id === generationId && j.result?.detail.kind === 'selected');
    if (first && (!checking || generationId !== first.input.prepared.jobId || !restoreEqual(selected, first.selection)))
      return fail('restore-selection-readback');
    let ordinary = false;
    const requireStrictChecks = () => { checking = false; ordinary = false; };
    const checkSelected = async (writing = false, additionalEntries = 0) => {
      const inspecting = checking && !writing;
      const singleOpen = ordinary || inspecting;
      let next = await readRestoreControls(root, limits, false, inspecting ? 'inspection' : ordinary ? 'ordinary-selected' : 'strict', additionalEntries);
      if (!restoreEqual(next.selection, selected)) fail('restore-generation-retired');
      if (singleOpen && (next.pending || next.jobs.find(j => j.id === generationId)?.result?.detail.kind !== 'selected')) {
        requireStrictChecks();
        if (writing) fail('restore-pending');
      }
      // A concurrent fence can revoke single-open use while this one awaits I/O.
      if (singleOpen && !checking && !ordinary) {
        next = await readRestoreControls(root, limits);
      }
      if (!restoreEqual(next.selection, selected)) fail('restore-generation-retired'); return next;
    };
    const checkedFiles = (next: Awaited<ReturnType<typeof checkSelected>>) =>
      (checking || ordinary) && next.tail && !next.pending
        ? next.jobs.find(job => job.id === generationId)?.destinationFiles : undefined;
    const writableState = async (additionalEntries = 0) => {
      const next = await checkSelected(true, additionalEntries);
      if (next.pending || next.tail && !next.jobs.find(j => j.id === next.tail!.jobId)?.result) fail('restore-pending');
      return next;
    };
    const checkWritable = async (additionalEntries = 0) => checkedFiles(await writableState(additionalEntries));
    const scope = await openWorkspaceGeneration(root, { generationId, allowCreate: false, auditReadOperations: true,
      assertSelected: async () => checkedFiles(await checkSelected()),
      ...(generationId === null ? { assertOriginalWritable: () => assertOriginalTextWorkspace(root, limits),
        ...(diagnostics?.ordinarySession === true ? { ordinaryTextCommit: () => true,
          assertOriginalTextWritable: () => assertOriginalTextWorkspace(root, limits) } : {}) } : { assertSelectedWritable: checkWritable,
        backupPhase: { kind: 'manual' as const, enabled: () => ordinary, audit: async additional => { await checkWritable(additional); },
          beginSelected: async () => bindManualSelection(root, limits, await writableState()) },
        ordinaryTextCommit: () => ordinary }) }, databases.open);
    try {
      const ports = createPorts(scope);
      if (ports.fs !== scope.fs || ports.factory !== scope.factory) fail('restore-selected-scope');
      let catalogRead: MetadataSessionRead | undefined, openingRead: MetadataSessionRead | undefined, fullyReady = false;
      if (state.tail) {
        const job = state.jobs.find(j => j.id === generationId)!;
        if (!job.prepared) return fail('restore-destination-job');
        const metadataReading = diagnostics?.ordinarySession && diagnostics.observeMetadataRead ? async (read: MetadataSessionRead) => {
          const current = await checkSelected();
          if (current.pending || !restoreEqual(current.tail, state.tail) ||
            current.jobs.find(next => next.id === generationId)?.result?.detail.kind !== 'selected') return;
          try { diagnostics.observeMetadataRead!(read); } catch { /* Optional text never decides destination readiness. */ }
        } : undefined;
        const verified = await this.verifyDestination(root, ports, scope.factory, job, limits, {
          selected: state.tail, timing, reopenSelected: diagnostics?.reopenTextRecovery, metadataReading, localRecovery, requireStrictChecks, opening: first,
        });
        if (first && (verified.read.state !== 'ready' || verified.read.publication !== generationId ||
            verified.read.source?.token !== first.token)) return fail('restore-destination-binding');
        fullyReady = verified.read.state === 'ready';
        if (observeCatalogRead) catalogRead = verified.read;
        if (verified.combined && job.start?.schema === 'lociview-local-restore-start-2' && !state.pending)
          openingRead = verified.read;
      }
      await scope.check();
      if (first) {
        root.mutationAuthority.assertEditable();
        if (!checking || !fullyReady) return fail('restore-selection-readback');
      }
      ordinary = checking && fullyReady;
      checking = false;
      if (catalogRead) observeCatalogRead?.(catalogRead);
      if (ordinary && openingRead && openingRead.provider?.kind === 'scene-provider' &&
          !openingRead.provider.issues.some(issue => issue.kind === 'review')) {
        // A first restore has one verified journal entry. A retained exchange
        // base or any local package file still requires normal job discovery.
        const paths = first && !first.input.prepared.baseEvidence.length
          ? state.jobs.find(j => j.id === generationId)?.destinationFiles : undefined;
        const prefix = workspacePackageRoot(scope.fs);
        const emptyPackagePaths = paths?.length && !paths.some(path => path.startsWith(prefix)) ? new Set(paths) : undefined;
        diagnostics?.initialHost?.(openingRead, () => ordinary, emptyPackagePaths);
      }
      return { ...scope, ports, selection: selected, pending: state.pending, requireStrictChecks };
    } catch (error) { await scope.dispose().catch(() => {}); throw error; }
  }
  async select(current: RestoreSourcePorts | null, destination: RestoreSourcePorts & { factory: MetadataStorageFactory }, databases: RestoreDatabasePorts,
    createSelectedPorts: Parameters<typeof BackupRestoreJob.openSelected>[3]) {
    return (await this.switchGeneration(current, destination, databases, createSelectedPorts, false)).selection;
  }

  /** The first editor gets one opening, with the same root and database owner.
   * No staged service, writer or file is part of the evidence. */
  async selectFirst(destination: RestoreSourcePorts & { factory: MetadataStorageFactory }, databases: RestoreDatabasePorts,
    createSelectedPorts: Parameters<typeof BackupRestoreJob.openSelected>[3]): Promise<typeof BackupRestoreJob.openSelected> {
    const result = await this.switchGeneration(null, destination, databases, createSelectedPorts, true);
    return BackupRestoreJob.firstOpener(this.root, this.limits, databases, result.opening);
  }

  private static firstOpener(owner: ProjectWorkspaceFS, limits: MetadataLimits, databases: RestoreDatabasePorts,
    pending?: FirstOpening): typeof BackupRestoreJob.openSelected {
    return async (root, requestedLimits, _databases, createPorts, diagnostics) => {
      const first = pending;
      pending = undefined;
      if (!first || root !== owner || !restoreEqual(requestedLimits, limits)) return fail('restore-selection-readback');
      root.mutationAuthority.assertEditable();
      return this.openSelectedOwned(root, limits, databases, createPorts, diagnostics, undefined, first);
    };
  }

  /** An already retained switch is completed, never rewritten or rolled back. */
  private switchGeneration(current: RestoreSourcePorts | null, destination: RestoreSourcePorts & { factory: MetadataStorageFactory },
    databases: RestoreDatabasePorts, createSelectedPorts: Parameters<typeof BackupRestoreJob.openSelected>[3], direct: boolean) {
    return underWriteLease(this.root, async () => {
      let opening: FirstOpening | undefined;
      const mode = direct ? 'inspection' : 'strict';
      const first = this.absence ? await inspectFirstRoot(this.root, this.limits, () => databases.listGenerations(), mode) : undefined;
      let state: Awaited<ReturnType<typeof readRestoreControls>> = first?.state ??
        await reconcileRestoreDatabases(this.root, this.limits, () => databases.listGenerations());
      const selected = state.selections.find(s => s.jobId === this.id), job = state.jobs.find(j => j.id === this.id);
      if (!this.start || !job?.start || !restoreEqual(job.start, this.start)) return fail('restore-selection-job');
      if (direct && (selected || !first || !this.scopes.get(destination.fs)?.first)) return fail('restore-staging-owner');
      if (selected) {
        if (state.tail !== selected) return fail('restore-generation-retired');
        const reopened = await BackupRestoreJob.openSelected(this.root, this.limits, databases, createSelectedPorts);
        await reopened.dispose();
      } else {
        await this.assertStaging(destination.fs, destination.factory);
        if (!restoreEqual(state.selection, this.previousSelection)) return fail('restore-confirmation-stale');
        const prior = direct ? { prepared: this.descriptor(), backup: BackupRestoreJob.identity(this.inspection) } : undefined;
        const before = first ? await this.checkAbsence(databases, this.id, first, prior) : undefined;
        if (!first) await this.checkCurrent(current, state, this.id);
        const verified = await BackupRestoreJob.verifyDestination(this.root, destination, destination.factory, job, this.limits,
          { inspected: before?.verified, first: direct });
        // Rebuild the entire observation after verification. No earlier snapshot can select a generation.
        const after = first ? await this.checkAbsence(databases, this.id, undefined, prior) : undefined;
        state = after?.state ?? await readRestoreControls(this.root, this.limits);
        if (state.pending?.id !== this.id || !state.pending.dbOpened || !restoreEqual(state.pending.start, this.start) ||
            !restoreEqual(state.pending.prepared, job.prepared) || !restoreEqual(state.selection, this.previousSelection)) fail('restore-confirmation-stale');
        if (!first) await this.checkCurrent(current, state, this.id);
        const selection: GenerationSelection = { schema: 'lociview-local-generation-selection-1', jobId: this.id,
          previous: this.previousSelection, start: restoreRef(this.start), destination: verified.destination };
        if (direct) {
          if (!after?.verified || !verified.read.source || verified.read.publication !== this.id)
            return fail('restore-destination-binding');
          opening = { input: after.verified, selection: restoreRef(selection), token: verified.read.source.token };
        }
        await writeRestoreControl(this.root, `${restoreRoot(this.root)}v2/local-restore/selections/${restoreRef(selection).sha256}.json`, selection, this.limits,
          after && new Set(after.paths));
      }
      state = await readRestoreControls(this.root, this.limits, false, mode);
      if (state.tail?.jobId !== this.id || (opening && !restoreEqual(state.selection, opening.selection))) return fail('restore-selection-readback');
      await this.write('result.json', { schema: 'lociview-local-restore-result-1', jobId: this.id, start: restoreRef(this.start),
        detail: { kind: 'selected', selection: state.selection } });
      return { selection: state.selection!, opening };
    });
  }
  static async resumeSelection(root: ProjectWorkspaceFS, limits: MetadataLimits, databases: RestoreDatabasePorts,
    createPorts: (scope: Awaited<ReturnType<typeof openWorkspaceGeneration>>) => RestoreSourcePorts) {
    return underWriteLease(root, async () => {
      const scope = await this.openSelected(root, limits, databases, createPorts);
      try {
        const state = await readRestoreControls(root, limits), job = state.jobs.find(j => j.id === state.tail?.jobId);
        if (!job?.start || !state.tail || !restoreEqual(scope.selection, state.selection)) return fail('restore-selection-readback');
        await writeRestoreControl(root, restoreJobPath(root, job.id, 'result.json'), {
          schema: 'lociview-local-restore-result-1', jobId: job.id, start: restoreRef(job.start),
          detail: { kind: 'selected', selection: state.selection } }, limits);
        return state.selection!;
      } finally { await scope.dispose(); }
    });
  }
  private write(name: string, value: unknown) { return writeRestoreControl(this.root, this.path(name), value, this.limits); }
  /** Never deletes original or generation data. Missing Index is cancellable only before all initialization. */
  static async cancel(root: ProjectWorkspaceFS, id: string, limits: MetadataLimits, databases: RestoreDatabasePorts) {
    return underWriteLease(root, async () => {
      const state = await reconcileRestoreDatabases(root, limits, () => databases.listGenerations()), job = state.jobs.find(j => j.id === id);
      if (!job?.start || job.abandoned || state.selections.some(s => s.jobId === id) || job.result?.detail.kind === 'selected') return fail('restore-cancel-denied');
      if (job.result?.detail.kind === 'cancelled') return;
      if (!job.indexed && (job.dbOpened || job.destinationFiles.length || state.databaseIds.includes(id))) fail('restore-cancel-denied');
      await writeRestoreControl(root, restoreJobPath(root, id, 'result.json'), { schema: 'lociview-local-restore-result-1', jobId: id,
        start: restoreRef(job.start), detail: { kind: 'cancelled', stage: job.indexed ? 'beforeSelection' : 'beforeInitializationWithoutIndex' } }, limits);
      await readRestoreControls(root, limits);
    });
  }
  static async abandon(root: ProjectWorkspaceFS, id: string, limits: MetadataLimits, databases: RestoreDatabasePorts) {
    return underWriteLease(root, async () => {
      const state = await reconcileRestoreDatabases(root, limits, () => databases.listGenerations()), job = state.jobs.find(j => j.id === id);
      if (!job || job.start || job.indexed || job.dbOpened || job.destinationFiles.length || state.databaseIds.includes(id) || state.selections.some(s => s.jobId === id)) fail('restore-abandon-denied');
      await writeRestoreControl(root, restoreJobPath(root, id, 'abandoned.json'), { schema: 'lociview-local-restore-abandoned-1', jobId: id, stage: 'beforeStart' }, limits);
      await readRestoreControls(root, limits);
    });
  }
}
