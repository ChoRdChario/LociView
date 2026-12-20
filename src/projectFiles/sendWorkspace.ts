import type { ProjectWorkspaceFS } from '../platform/fs';
import { hasEditorCapability, hasPortableMediaCapability, hasScenePlacementCapability, PORTABLE_MEDIA_CAPABILITY } from '../projectMetadata/requiredCapabilities';
import type { MetadataProjectSession, MetadataSessionRead, BackupPresentationObserver, CompletedBackupDisplay } from '../projectMetadata/session';
import type { OriginBlobStore } from '../projectMetadata/blobStore';
import type { MetadataLimits, MetadataProof } from '../projectMetadata/format';
import { json, withMetadataRead } from '../projectMetadata/persistence';
import { WorkspaceOutputJob } from '../projectPackage/outputJob';
import { ContributionOutputJob } from '../projectPackage/contributionOutputJob';
import { BackupOutputJob, type BackupOutputTiming, type BackupFileHandoff, type BackupFileObserver } from '../projectPackage/backupOutputJob';
import { CleanOutputJob } from '../projectPackage/cleanOutputJob';
import { ReviewOutputJob } from '../projectPackage/reviewOutputJob';
import type { ReviewSelectionOptions } from '../projectPackage/reviewSelection';
import { protectedWorkspaceInventory } from '../projectPackage/protectedInventory';
import { PACKAGE_LIMITS as L, type EvidenceRef } from '../projectPackage/contract';
import { outputJobKeys, openOutputJob, validateOutputProtection, withProtectedOutputJobDiscovery } from '../projectPackage/outputJobs';
import { VerifiedContributionBase, type ContributionBaseSelection } from '../projectPackage/contributionSource';
import { WorkspaceBaseStore } from '../projectPackage/workspaceBases';
import { workspaceFileOperation } from './receiveWorkspace';
import { fileError } from './validation';
import { readOutputArtifacts } from '../platform/outputArtifactLock';

export interface WorkspaceOutputState { id: string; purpose: 'teamWorkspace' | 'contribution' | 'backup' | 'clean' | 'review'; includesDeclaredEditorNames?: boolean; requiresEditorAttributionReader?: boolean; requiresScenePlacementReader?: boolean; requiresPortableMediaReader?: boolean; label?: string; stale?: boolean; token?: string; cancellable?: boolean; state: 'unstarted' | 'incomplete' | 'generated' | 'file-verified' | 'abandoned' | 'cancelled' | 'repair-required' }
export interface ContributionBaseChoice { selection: ContributionBaseSelection; label: string; includesDeclaredEditorNames?: boolean; deltaIncludesDeclaredEditorNames?: boolean; requiresScenePlacementReader?: boolean; requiresPortableMediaReader?: boolean }
const settledOutputDisplay = (rows: readonly WorkspaceOutputState[]) =>
  rows.every(row => ['generated', 'file-verified', 'abandoned', 'cancelled'].includes(row.state));
interface BackupDisplaySource { readonly source: NonNullable<MetadataSessionRead['source']>; readonly proof: MetadataProof; readonly token: string }
type ArtifactObserver = (archive: Readonly<EvidenceRef>) => void;
/** Explicit same-Project output commands. Download handoff has no completion receipt. */
export class WorkspaceSender {
  constructor(private readonly fs: ProjectWorkspaceFS, private readonly session: MetadataProjectSession,
    private readonly store: OriginBlobStore, private readonly limits: MetadataLimits, private readonly locks: LockManager | null, private readonly backupTiming?: BackupOutputTiming) {}
  cleanup(token: string) { return workspaceFileOperation(this.locks, () => this.session.cleanupOutputAttempts(token, this.store, this.locks!)); }
  generate(token: string, signal?: AbortSignal, observePresentation?: BackupPresentationObserver) {
    let read: MetadataSessionRead | undefined;
    const output = workspaceFileOperation(this.locks, () => this.session.createWorkspaceOutput(token, this.store, '0.0.1', signal,
      observePresentation ? next => { read = next; } : undefined));
    if (!observePresentation) return output;
    return output.then(id => {
      if (read && !signal?.aborted) { try { observePresentation(read); } catch { /* Display observers cannot reject a saved file. */ } }
      return id;
    });
  }
  generateClean(token: string, signal?: AbortSignal) { return workspaceFileOperation(this.locks, () => this.session.createCleanOutput(token, this.store, '0.0.1', signal)); }
  previewClean(token: string) { return this.session.previewCleanOutput(token); }
  generateReview(token: string, selection: ReviewSelectionOptions, signal?: AbortSignal) { return workspaceFileOperation(this.locks, () => this.session.createReviewOutput(token, selection, this.store, '0.0.1', signal)); }
  previewReview(token: string, selection: ReviewSelectionOptions) { return this.session.previewReviewOutput(token, selection); }
  generateBackup(token: string, label?: string, signal?: AbortSignal, observePresentation?: BackupPresentationObserver, observeFile?: BackupFileObserver) {
    let read: MetadataSessionRead | undefined;
    let completed: CompletedBackupDisplay | undefined;
    let file: BackupFileHandoff | undefined;
    const capture: BackupPresentationObserver | undefined = observePresentation ? (next, output) => { read = next; completed = output; } : undefined;
    const output = workspaceFileOperation(this.locks, () => this.session.createManualCheckpoint(token, label, this.store, '0.0.1', signal, this.backupTiming, capture,
      observeFile ? next => { file = next; } : undefined));
    if (!observePresentation && !observeFile) return output;
    return output.then(id => {
      // Package-operation success is a second boundary after the Session fence.
      if (read && !signal?.aborted) { try { observePresentation?.(read, completed); } catch { /* Display observers cannot reject a saved file. */ } }
      if (file && file.id === id && file.token === token && !signal?.aborted) {
        try { this.fs.mutationAuthority.assertEditable(); observeFile?.(file); } catch { /* Fresh history download remains available. */ }
      }
      return id;
    });
  }
  generateContribution(token: string, selection: ContributionBaseSelection, signal?: AbortSignal) {
    const owned = structuredClone(selection);
    return workspaceFileOperation(this.locks, () => this.session.createContributionOutput(token, owned, this.store, '0.0.1', signal));
  }
  private async key(id: string) {
    this.session.invalidateBackupHistory();
    const key = (await outputJobKeys(this.fs)).find(k => k.id === id);
    if (!key) return fileError('生成データを確認できません。'); return key;
  }
  retry(id: string, signal?: AbortSignal) { return workspaceFileOperation(this.locks, async () => {
    const key = await this.key(id); return key.kind === 'workspace' ? this.session.resumeWorkspaceOutput(id, this.store, signal) :
      key.kind === 'clean' ? this.session.resumeCleanOutput(id, this.store, signal) :
      key.kind === 'review' ? this.session.resumeReviewOutput(id, this.store, signal) :
      key.kind === 'backup' ? this.session.resumeBackupOutput(id, this.store, signal, this.backupTiming) : this.session.resumeContributionOutput(id, this.store, signal);
  }); }
  cancel(id: string) { return workspaceFileOperation(this.locks, async () => {
    const key = await this.key(id); return key.kind === 'workspace' ? this.session.cancelWorkspaceOutput(id) :
      key.kind === 'clean' ? this.session.cancelCleanOutput(id) :
      key.kind === 'review' ? this.session.cancelReviewOutput(id) :
      key.kind === 'backup' ? this.session.cancelBackupOutput(id) : this.session.cancelContributionOutput(id);
  }); }
  verifyFile(id: string, file: Blob) { return workspaceFileOperation(this.locks, async () => {
    const key = await this.key(id); return key.kind === 'workspace' ? this.session.verifyWorkspaceOutput(id, file) :
      key.kind === 'clean' ? this.session.verifyCleanOutput(id, file, this.store) :
      key.kind === 'review' ? this.session.verifyReviewOutput(id, file, this.store) :
      key.kind === 'backup' ? this.session.verifyBackupOutput(id, file, this.store) : this.session.verifyContributionOutput(id, file, this.store);
  }); }
  async availableBases(current?: MetadataSessionRead): Promise<ContributionBaseChoice[]> {
    // One successful command's display projection only; commands never use it.
    const proof = current?.state === 'ready' && current.source ? structuredClone(current.source.proof) : undefined;
    return withMetadataRead(this.fs, undefined, ({ fs }) =>
      new WorkspaceSender(fs, this.session, this.store, this.limits, this.locks).availableBasesDirect(proof, current?.source ?? undefined));
  }
  /** One read-only display observation; never supplies output-command authority. */
  async outputOverview(current?: MetadataSessionRead, backupDisplayRead?: MetadataSessionRead): Promise<{ jobs: WorkspaceOutputState[]; bases: ContributionBaseChoice[] }> {
    this.session.invalidateBackupHistory();
    const commandProof = current?.state === 'ready' && current.source ? structuredClone(current.source.proof) : undefined;
    const currentSource = current?.source ?? undefined;
    const backupSource: BackupDisplaySource | undefined = current && backupDisplayRead === current && current.state === 'ready' && current.source && current.publication &&
      current.provider?.kind === 'scene-provider' && current.provider.token === current.source.token ?
      { source: current.source, proof: structuredClone(current.source.proof), token: current.source.token } : undefined;
    return readOutputArtifacts(this.locks, () => this.session.withOutputOverview(this.fs, async ({ fs, read }) => {
      const sender = new WorkspaceSender(fs, this.session, this.store, this.limits, this.locks);
      let observed: MetadataProof | null | undefined, empty = false;
      const jobs = await sender.jobsDirect((proof, noBases) => { observed = proof; empty = noBases; }, backupSource, read);
      const settled = settledOutputDisplay(jobs);
      const bases = settled && observed && empty && (!commandProof || json(commandProof) === json(observed)) ? []
        : await sender.availableBasesDirect(settled && observed !== null ? observed ?? commandProof : undefined, currentSource, read);
      return { jobs, bases };
    }));
  }
  private async availableBasesDirect(observed?: MetadataProof, currentSource?: NonNullable<MetadataSessionRead['source']>, readCurrent = () => this.session.read()): Promise<ContributionBaseChoice[]> {
    let proof = observed;
    if (!proof) { const read = await readCurrent(); if (read.state !== 'ready' || !read.source) return []; proof = read.source.proof; currentSource = read.source; }
    const bases = new WorkspaceBaseStore(this.fs, this.limits, proof);
    const rows = await bases.displayFacts(this.store, currentSource && json(currentSource.proof) === json(proof) ? currentSource.editorDeclarations().map(d => d.changeId) : []);
    const choices: ContributionBaseChoice[] = [];
    for (const [i, fact] of rows.entries()) {
      const r = fact.record;
      const selection = { workspacePackageId: r.workspacePackageId, workspaceManifestSha256: r.workspaceManifestSha256, heads: [...r.declaredHeads] };
      choices.push({ selection, label: `作業一式 ${i + 1}（${r.completions.some(c => c.observation === 'imported') ? '受信' : '作成'}・変更 ${fact.changes} 件）`,
        ...(fact.named ? { includesDeclaredEditorNames: true } : {}),
        ...(fact.portable ? { requiresPortableMediaReader: true } : {}),
        ...(fact.scenePlacement ? { requiresScenePlacementReader: true } : {}),
        ...(fact.deltaNamed ? { deltaIncludesDeclaredEditorNames: true } : {}) });
    }
    return choices;
  }
  download(id: string, observeArtifact?: ArtifactObserver) {
    let archive: Readonly<EvidenceRef> | undefined;
    const output = workspaceFileOperation(this.locks, () => withMetadataRead(this.fs, undefined, ({ fs }) =>
      new WorkspaceSender(fs, this.session, this.store, this.limits, this.locks).downloadDirect(id, observeArtifact ? next => { archive = next; } : undefined)));
    if (!observeArtifact) return output;
    return output.then(blob => { if (archive) { try { observeArtifact(archive); } catch { /* Presentation has no download authority. */ } } return blob; });
  }
  private async downloadDirect(id: string, observeArtifact?: ArtifactObserver) {
      const job = await openOutputJob(this.fs, await this.key(id), this.limits);
      if (job instanceof BackupOutputJob || job instanceof CleanOutputJob || job instanceof ReviewOutputJob || job instanceof ContributionOutputJob) {
        await validateOutputProtection(this.fs, job, this.store, this.limits);
      } else {
        if (!(await job.steps()).some(s => s.detail.kind === 'baseRecorded')) return fileError('ファイル生成の続きを実行してください。');
        const records = await new WorkspaceBaseStore(this.fs, this.limits, job.source.proof).read();
        if (!records.some(r => json(r) === json(job.baseRecord()))) return fileError('受け渡しの記録を確認できません。');
      }
      const artifact = job instanceof ContributionOutputJob ? await job.artifact(this.store) : await job.artifact();
      if (artifact.step.detail.kind === 'artifactVerified') observeArtifact?.(Object.freeze({ ...artifact.step.detail.archive }));
      return artifact.blob;
  }
  async jobs(): Promise<WorkspaceOutputState[]> {
    this.session.invalidateBackupHistory();
    return readOutputArtifacts(this.locks, () => withMetadataRead(this.fs, undefined, ({ fs }) =>
      new WorkspaceSender(fs, this.session, this.store, this.limits, this.locks).jobsDirect()));
  }
  private async jobsDirect(observe?: (proof: MetadataProof | null, empty: boolean) => void, backupSource?: BackupDisplaySource, readCurrent = () => this.session.read()): Promise<WorkspaceOutputState[]> {
    return withProtectedOutputJobDiscovery(this.fs, this.limits, this.store, async rows => {
    const result: WorkspaceOutputState[] = [];
    let bases: ReturnType<WorkspaceBaseStore['read']> | undefined;
    const readCurrentBackup = async (protection: Awaited<ReturnType<typeof validateOutputProtection>>) => {
      const supplied = backupSource && json(backupSource.proof) === json(protection.proof) ? backupSource : undefined;
      const fresh = supplied ? undefined : await readCurrent(), source = supplied?.source ?? fresh?.source;
      if (!source) throw Error('output-source-missing');
      const proof = supplied?.proof ?? structuredClone(source.proof), currentBases = new WorkspaceBaseStore(this.fs, this.limits, proof);
      const snapshot = json(proof) === json(protection.proof) ? protection.snapshot : await currentBases.snapshot();
      const inspection = await source.inspectOriginal({ maxNodes: L.inspectionNodes, maxWork: L.inspectionWork });
      const inventory = protectedWorkspaceInventory(inspection.candidates, await currentBases.payloads(snapshot.records));
      return { token: supplied?.token ?? source.token, snapshot: json(snapshot), empty: !snapshot.records.length, inventory: json(inventory),
        proof: supplied || fresh?.state === 'ready' ? proof : undefined };
    };
    // Only a complete successful projection lives inside this one read callback.
    let currentBackup: Awaited<ReturnType<typeof readCurrentBackup>> | undefined;
    for (const row of rows) {
      const key = row.key;
      const { id } = key, purpose = key.kind === 'workspace' ? 'teamWorkspace' as const : key.kind;
      try {
        const { observed, protection } = await row.read(), state = observed.state;
        if (state !== 'started') { result.push({ id, purpose, state, cancellable: state === 'unstarted' }); continue; }
        if (observed.state !== 'started') throw Error('output-state');
        const job = observed.job, kinds = observed.kinds;
        if (job instanceof WorkspaceOutputJob && kinds.includes('baseRecorded')) {
          const rows = await (bases ??= new WorkspaceBaseStore(this.fs, this.limits, job.source.proof).read());
          if (!rows.some(r => json(r) === json(job.baseRecord()))) throw Error('output-base-missing');
        }
        let extra: { label?: string; stale?: boolean } = {};
        if (job instanceof BackupOutputJob) {
          if (!protection) throw Error('output-protection-missing');
          const current = currentBackup ??= await readCurrentBackup(protection);
          extra = { label: job.label, stale: current.token !== job.source.token || current.snapshot !== json(job.frozenBases()) || current.inventory !== json(job.frozenInventory()) };
        }
        const manifest = job.manifest(), requiresEditor = hasEditorCapability(manifest.requiredCapabilities);
        const includesNames = requiresEditor && (manifest.purpose !== 'contribution' ||
          job.source.editorDeclarations().some(d => manifest.changes.some(c => c.expectedChangeHash === d.changeId)));
        result.push({ id, purpose, ...extra, ...(requiresEditor ? { requiresEditorAttributionReader: true } : {}),
          ...(hasPortableMediaCapability(manifest.requiredCapabilities) ? { requiresPortableMediaReader: true } : {}),
          ...(hasScenePlacementCapability(manifest.requiredCapabilities) ? { requiresScenePlacementReader: true } : {}),
          ...(includesNames ? { includesDeclaredEditorNames: true } : {}), token: job.source.token, cancellable: kinds.length === 0, state: kinds.includes('cancelled') ? 'cancelled' : kinds.includes('externalFileVerified') ? 'file-verified' :
          kinds.includes(key.kind === 'workspace' ? 'baseRecorded' : 'artifactVerified') ? 'generated' : 'incomplete' });
      } catch { result.push({ id, purpose, state: 'repair-required' }); }
    }
    if (currentBackup && settledOutputDisplay(result)) observe?.(currentBackup.proof ? structuredClone(currentBackup.proof) : null, currentBackup.empty);
    return result;
    });
  }
}
