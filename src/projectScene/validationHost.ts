import { displayBlobRef } from '../domain/portableMedia';
import type { ResumeReading, ResumeReadingRequest } from './validationCatalog';
import { createGsProxyWorkflow } from './gsProxyWorkflow';
import { captureEditor } from '../projectMetadata/editorAttribution';
import { PORTABLE_MEDIA_CAPABILITY, SCENE_PLACEMENT_CAPABILITY } from '../projectMetadata/requiredCapabilities';
import { assertValidationBodyAllocation } from '../projectFiles/bodyBudget';
import type { PhotoDecoder } from '../projectFiles/photo';
import type { MediaDecoders } from '../projectFiles/media';
import type { WorkspaceFS } from '../platform/fs';
import { ProjectMutationCoordinator, type ProjectMutationSession } from '../platform/projectLock';
import { technicalId, newId, metadataPath, json, withMetadataRead } from '../projectMetadata/persistence';
import { TransactionJournal } from '../projectMetadata/journal';
import type { MetadataStorageFactory } from '../projectMetadata/repository';
import type { OriginBlobStore } from '../projectMetadata/blobStore';
import { BlobStoreError } from '../projectMetadata/blobStream';
import { unreceivedWeakMedia, type MetadataSessionRead, type CompletedBackupDisplay } from '../projectMetadata/session';
import type { BackupFileHandoff, BackupFileObserver } from '../projectPackage/backupOutputJob';
import type { MetadataEdit } from '../projectMetadata/commands';
import { captionDeletionImpact } from '../projectMetadata/captionDeletion';
import { assetDeletionImpact } from '../projectMetadata/assetDeletion';
import { prepareValidationCreation, resumeValidationCreation, validationProjectService } from '../projectFiles/creation';
import { hasNativeConversion, resumeNativeConversion } from '../projectFiles/nativeConversion';
import { nativeSpatialConversionSourceRequired } from '../projectFiles/nativeSpatialConversion';
import { hasFrozenV1Conversion, resumeFrozenV1Conversion, hasFrozenV1MaterialReport, readFrozenV1MaterialReport } from '../projectFiles/frozenV1Conversion';
import { hasLociMyuConversion, resumeLociMyuConversion, readLociMyuConversionReport } from '../projectFiles/lociMyuConversion';
import { validationMetadataLimits as limits, type FileValidationLimits, type ProjectFilePolicy } from '../projectFiles/validation';
import type { PngDecoder } from '../projectFiles/png';
import type { JpegDecoder } from '../projectFiles/jpeg';
import { sealValidationRecord, validationModelFile } from '../projectFiles/initialProject';
import { captureGsBlob } from '../projectFiles/gsPly';
import { cloneCanonicalValue, type JsonObject } from '../domain/values';
import { metadataProjectView } from './providerProjection';
import { validationModelVersions } from './validationProjection';
import type { ProjectDisplay } from './displayTypes';
import type { ProjectAuthority } from './hostPorts';
import type { SavedWorkspaceHost, LocalOpenMode } from './hostPorts';
import type { MediaImage, MediaFileAddition } from './mediaDisplay';
import type { ModelPlacementCommand, ModelFileAddition, ModelFileReplacement } from './modelTypes';
import { isSavedModel, isSavedMesh, isOrdinaryPoint, isOrdinaryGs } from './modelTypes';
import { classifyMeshSource } from '../projectFiles/meshSource';
import { orderBetween } from './viewDisplay';
import { chooseStartupScene, resolveScene } from '../scene/resolve';
import { projectCaptionText, type ProjectCaptionText } from '../scene/projectProvider';
import { validationMaterialSlots, validationMaterialIssue } from './validationMaterials';
import { same } from '../domain/projectGraphSupport';
import type { MaterialIntent } from '../domain/materialIntent';
import { selectedMaterialResolution } from '../projectMetadata/materialResolution';
import { UpdateFilePurposeError, WorkspaceReceiver, workspaceFileOperation, type WorkspaceReceiveState } from '../projectFiles/receiveWorkspace';
import type { PreparedReviewEdit } from '../projectPackage/reviewEdit';
import type { PreparedReviewCopy } from '../projectPackage/reviewCopyInput';
import type { ReviewArchive } from '../projectPackage/reviewArchive';
import type { SceneAppendState } from '../projectPackage/sceneAppend';
import { ReviewEditJob } from '../projectPackage/reviewEditJob';
import { reviewEditChildBinding, type ReviewEditState, type ReviewEditBinding } from '../projectPackage/reviewEditControls';
import { WorkspaceSender, type WorkspaceOutputState, type ContributionBaseChoice } from '../projectFiles/sendWorkspace';
import { readOutputArtifacts } from '../platform/outputArtifactLock';
import { WorkspaceArchive } from '../projectPackage/workspaceArchive';
import { CleanArchive } from '../projectPackage/cleanArchive';
import { PackageArchive } from '../projectPackage/zipArchive';
import { BackupRestoreJob, type RestoreDatabasePorts, type LocalEditRecoveryHandle } from '../projectPackage/backupRestoreJob';
import { MetadataSourceError } from '../projectMetadata/format';
import { readRestoreControls } from '../projectPackage/restoreControls';
import { PACKAGE_LIMITS, type EvidenceRef } from '../projectPackage/contract';
import { BackupArchive } from '../projectPackage/backupArchive';
import { openValidationGeneration, restoreAvailability, openValidationLocalEditRecovery, validationGenerationDatabases, validationGenerationService, inspectValidationFirstBackup } from './validationGeneration';

export const validationArea = 'lociview-development-validation-1';
export type { MetadataSessionRead };
export type ValidationTiming = (stage: string, milliseconds: number) => void;
/** Optional local diagnostics; observers never change an operation's outcome. */
export function measureValidation<T>(observer: ValidationTiming | undefined, stage: string, action: () => Promise<T>): Promise<T> {
  if (!observer) return action();
  const started = performance.now();
  return action().finally(() => { try { observer(stage, performance.now() - started); } catch { /* Diagnostics have no authority. */ } });
}
/** Owned text only, after the caller's saved-content checks; never command authority. */
export function validatedResumeReading(read: MetadataSessionRead, run: string, title?: string): ResumeReading | null {
  const provider = read.provider;
  if (read.state !== 'ready' || read.source?.proof.identity.projectId !== `prj_${run}` || provider?.kind !== 'scene-provider') return null;
  if (provider.token !== read.source.token) return null;
  const { sceneId } = chooseStartupScene(provider.state); if (!sceneId) return null;
  const scene = resolveScene(provider.state, provider.resources, sceneId); if (scene.kind !== 'ready') return null;
  const records = scene.composition.captions.flatMap(c => c.title.kind === 'value' && c.body.kind === 'value'
    ? [Object.freeze({ id: c.captionId, title: c.title.value, body: c.body.value })] : []);
  if (!records.length) return null;
  const field = provider.inspection.candidates.fields.find(f => f.path.length === 2 && f.path[0] === 'project' && f.path[1] === 'title');
  const candidate = field?.valid && field.candidates.length === 1 ? field.candidates[0]?.value : undefined;
  return Object.freeze({ token: provider.token, sceneId, title: title ?? (candidate?.kind === 'value' && typeof candidate.value === 'string' ? candidate.value : '名前を確認できないプロジェクト'),
    records: Object.freeze(records), ...(scene.composition.name.kind === 'value' ? { sceneName: scene.composition.name.value } : {}) });
}
export interface ValidationHostOptions {
  editorSettings?: {
    read(proof: import('../projectMetadata/source').MetadataProof): Readonly<{ enabled: boolean; name: string }>;
    save(proof: import('../projectMetadata/source').MetadataProof, value: Readonly<{ enabled: boolean; name: string }>): boolean;
  };
  timing?: ValidationTiming;
  reading?: ResumeReadingRequest;
  importReading?: (value: ProjectCaptionText | null) => void | Promise<void>;
  /** Typed UI reads images through its scoped per-resource port. Legacy projection stays eager. */
  lazyImages?: boolean;
  mode?: LocalOpenMode;
  run: string; base: WorkspaceFS; coordinator: ProjectMutationCoordinator; store: OriginBlobStore;
  fileLimits: FileValidationLimits; filePolicy?: ProjectFilePolicy; decode?: PngDecoder; jpeg?: JpegDecoder; photo?: PhotoDecoder; mediaDecoders?:MediaDecoders; initial?: ReturnType<typeof prepareValidationCreation>;
  workspaceFile?: Blob | PackageArchive;
  standaloneWorkspace?: boolean;
  reviewEdit?: PreparedReviewEdit | PreparedReviewCopy;
  firstBackup?: Readonly<{ file: Blob; archive: EvidenceRef }>;
  packageLocks?: LockManager | null;
  generations?: (run: string) => RestoreDatabasePorts;
  openStorage(allowCreate: boolean): Promise<{ factory: MetadataStorageFactory; dispose(): Promise<void> }>;
}

export type ValidationNormalHost = Awaited<ReturnType<typeof openValidationHost>>;
interface OpeningLeaseOwner {
  claimLease?: () => void;
  recovery?: Omit<LocalEditRecoveryHandle, 'dispose'>;
}
export interface InterruptedLocalEditRecovery {
  readonly kind: 'interrupted-local-edit-recovery';
  readonly run: string;
  readonly readOnly: false;
  continueSaved(): Promise<ValidationNormalHost>;
  dispose(): Promise<void>;
}

function localEditRecoveryEntry(run: string, lease: ProjectMutationSession, scope: LocalEditRecoveryHandle,
  reopen: () => Promise<ValidationNormalHost>): InterruptedLocalEditRecovery {
  let closed = false, transferred = false, resolved = false, operation: Promise<ValidationNormalHost> | undefined;
  return { kind: 'interrupted-local-edit-recovery', run, readOnly: false,
    continueSaved() {
      if (closed || transferred || operation) return Promise.reject(Error('復旧処理の完了をお待ちください。'));
      const work = (async () => {
        if (!resolved) { await scope.resolve(); resolved = true; }
        if (closed) throw Error('画面を閉じました。保存済みの内容から開き直してください。');
        await scope.dispose();
        const opened = await reopen(); transferred = true;
        if (closed) { await opened.dispose(); throw Error('画面を閉じました。保存済みの内容から開き直してください。'); }
        return opened;
      })();
      operation = work;
      void work.finally(() => { if (operation === work) operation = undefined; }).catch(() => {});
      return work;
    },
    async dispose() {
      if (closed) return; closed = true;
      try { await operation; } catch { /* Closure and all original evidence remain on disk. */ }
      try { await scope.dispose(); }
      finally { if (!transferred) { lease.beginClose(); await lease.waitForWorkspaceIdle(); lease.sealWorkspaceWritesForRelease(); lease.release(); } }
    } };
}
type FirstRestoreDisplay = (next: ProjectDisplay, content: ValidationNormalHost['content']) => Promise<void>;
/** Text only: this reference is never a Session token or storage authority. */
export interface FirstRestoreCaptionPreview extends ProjectCaptionText {
  readonly kind: 'first-restore-caption-preview'; readonly reference: object;
}
export type FirstRestorePreviewObserver = (value: FirstRestoreCaptionPreview | null) => void | Promise<void>;
export type FirstRestoreStage = 'persist' | 'open-staging' | 'initialize' | 'projection' | 'display' | 'select' | 'adopt' | 'restore-existing' | 'inspect-recovery';
export type FirstRestoreProgress = (stage: FirstRestoreStage) => void | Promise<void>;
export interface FirstBackupRecovery {
  readonly kind: 'first-backup-recovery'; readonly run: string; readonly readOnly: boolean;
  state(): Readonly<{ phase: 'preview' | 'beforeStart' | 'pending' | 'terminal'; title: string; fileName: string | null; memo: string | null; error: string; replacing: boolean; cancellable: boolean; retryable: boolean }>;
  confirm(prepare: FirstRestoreDisplay, preview?: FirstRestorePreviewObserver, progress?: FirstRestoreProgress): Promise<ValidationNormalHost>;
  retry(prepare: FirstRestoreDisplay, preview?: FirstRestorePreviewObserver, progress?: FirstRestoreProgress): Promise<ValidationNormalHost>;
  takePreview(preview: FirstRestoreCaptionPreview, host: ValidationNormalHost): ResumeReading | null;
  edit(): Promise<ValidationNormalHost | FirstBackupRecovery | InterruptedLocalEditRecovery>;
  cancel(): Promise<void>; abandon(): Promise<void>; dispose(): Promise<void>;
}

/** First-only recovery owns the root lease until a real selected Host accepts it once. */
export async function openValidationEntry(options: ValidationHostOptions): Promise<ValidationNormalHost | FirstBackupRecovery | InterruptedLocalEditRecovery> {
  const run = technicalId(options.run), root = `${validationArea}/${run}`;
  if (options.firstBackup && (options.initial || options.workspaceFile || options.reviewEdit || options.mode === 'view'))
    throw Error('バックアップを一つ選択し、編集で復元してください。');
  const input = options.firstBackup ? { file: options.firstBackup.file.slice(0), archive: { ...options.firstBackup.archive } } : undefined;
  const archive = input ? await measureValidation(options.timing, 'restore.first.inspect-input', () => BackupRestoreJob.inspectFirstInput(input.file, limits)) : undefined;
  const inputName = options.firstBackup && 'name' in options.firstBackup.file && typeof options.firstBackup.file.name === 'string' ? options.firstBackup.file.name.slice(0, 256) : null;
  if (archive && (archive.projectId !== `prj_${run}` || archive.archive.sha256 !== input!.archive.sha256 || archive.archive.byteLength !== input!.archive.byteLength))
    throw Error('バックアップと開く場所が一致しません。');
  const lease = options.mode === 'view' ? options.coordinator.openView(options.base, root, `${validationArea}:${run}`) :
    await options.coordinator.tryAcquire(options.base, root, `${validationArea}:${run}`);
  const ordinary = { ...options, firstBackup: undefined }, databases = validationGenerationDatabases(options);
  let progress: FirstRestoreProgress | undefined;
  const notifyProgress = (stage: FirstRestoreStage) => {
    try { void Promise.resolve(progress?.(stage)).catch(() => {}); } catch { /* Presentation has no authority. */ }
  };
  const measure = <T>(stage: FirstRestoreStage, action: () => Promise<T>): Promise<T> => {
    notifyProgress(stage);
    try { options.timing?.(`restore.first.${stage}.start`, 0); } catch { /* Diagnostics cannot change restoration. */ }
    return measureValidation(options.timing, `restore.first.${stage}`, action);
  };
  let handedOff = false, closed = false, busy = false, operation: Promise<unknown> | undefined, failure = '', selectedRecovery = false;
  let prepared: BackupRestoreJob | undefined, existing: ValidationNormalHost | undefined;
  let title = '名前を確認できないプロジェクト', memo: string | null = null;
  let control: Awaited<ReturnType<typeof inspectValidationFirstBackup>>;
  type PreviewSeed = { text: ProjectCaptionText; proof: BackupArchive['source']['proof']; sourceToken: string; heads: readonly string[]; archive: EvidenceRef; job: string };
  let previewSeed: PreviewSeed | undefined;
  let witness: (PreviewSeed & { value: FirstRestoreCaptionPreview; producing: boolean; notify?: FirstRestorePreviewObserver;
    ready?: { host: ValidationNormalHost; token: string } }) | undefined;
  const revokePreview = () => {
    const previous = witness; witness = undefined;
    if (previous?.notify) {
      try { void Promise.resolve(previous.notify(null)).catch(() => {}); } catch { /* Optional display only. */ }
    }
  };
  const seedPreview = (archive: BackupArchive, inspected: Awaited<ReturnType<BackupArchive['source']['inspectOriginal']>>, job: string): PreviewSeed | undefined => {
    const text = projectCaptionText(inspected.candidates, inspected.workUsed, { maxWork: PACKAGE_LIMITS.inspectionWork });
    return text ? { text, proof: cloneCanonicalValue(archive.source.proof, limits) as unknown as BackupArchive['source']['proof'],
      sourceToken: archive.source.token, heads: [...archive.source.heads], archive: { sha256: archive.archive.sha256, byteLength: archive.archive.byteLength }, job } : undefined;
  };
  const publishPreview = (seed: PreviewSeed | undefined, notify: FirstRestorePreviewObserver | undefined) => {
    if (!seed || !notify || closed || !busy || existing || !lease.holdsWriteLock) return;
    const current = { ...seed, value: Object.freeze({ ...seed.text, kind: 'first-restore-caption-preview' as const, reference: Object.freeze({}) }), producing: true, notify };
    witness = current;
    const failed = () => { if (witness === current && current.producing) revokePreview(); };
    try { void Promise.resolve(notify(current.value)).catch(failed); } catch { failed(); }
  };
  const matchesPreview = (current: NonNullable<typeof witness>, opened: ValidationNormalHost) => {
    const read = opened.read();
    return !closed && lease.holdsWriteLock && read.state === 'ready' && read.source && read.provider?.kind === 'scene-provider' &&
      read.provider.token === read.source.token && read.source.token === current.sourceToken &&
      same({ ...read.source.proof }, { ...current.proof }) && same([...read.source.heads], current.heads);
  };

  const stopPreviewAccess = lease.subscribeAccess(state => { if (state !== 'editable') revokePreview(); });
  const release = async () => { stopPreviewAccess(); lease.beginClose(); await lease.waitForWorkspaceIdle(); lease.sealWorkspaceWritesForRelease(); lease.release(); };
  try {
    control = await inspectValidationFirstBackup(lease.workspace, options);
    if (!input && !control) {
      stopPreviewAccess();
      const opening: OpeningLeaseOwner = {};
      let recovery: LocalEditRecoveryHandle | undefined;
      try {
        const opened = await openNormalValidationHost(ordinary, lease, opening);
        if (!opening.recovery) { opening.claimLease!(); handedOff = true; return opened; }
        recovery = { ...opening.recovery, dispose: () => opened.dispose() };
      } catch (error) {
        if (!(error instanceof MetadataSourceError) || error.code !== 'restore-destination-not-ready' || !lease.holdsWriteLock ||
          options.mode === 'view' || options.initial || options.workspaceFile || options.reviewEdit) throw error;
        recovery = await openValidationLocalEditRecovery(lease.workspace, ordinary) ?? undefined;
        if (!recovery) throw error;
        try {
          if (recovery.projectId !== `prj_${run}`) throw Error('保存領域とプロジェクトが一致しません。');
          lease.activateAfterDurableReload();
        } catch (failure) { await recovery.dispose(); throw failure; }
      }
      handedOff = true;
      const selectedRecovery = recovery;
      return localEditRecoveryEntry(run, lease, { ...selectedRecovery,
        resolve: () => measureValidation(options.timing, 'recovery.local.resolve', () => selectedRecovery.resolve()) },
        () => measureValidation(options.timing, 'recovery.local.reopen', () => openNormalValidationHost(ordinary, lease)));
    }
    // Recovery owns its dedicated reader; stripping firstBackup must not enable normal-resume notices.
    ordinary.reading = undefined;
    if (input && !control) {
      const controls = await readRestoreControls(lease.workspace, limits);
      const rootPaths = await lease.workspace.list(`${root}/`);
      if (controls.selection || rootPaths.some(path => !path.startsWith(`${root}/v2/local-restore/`)) || await databases.originalDatabasePresent?.() === true) {
        existing = await openNormalValidationHost(ordinary, lease); await existing.backupRestore.prepare(input.file);
      } else prepared = await archive!.prepare(lease.workspace, databases);
    } else if (input && control) {
      if (control.controls.pending) throw Error('先に中断したバックアップの復元を確認してください。');
      prepared = await archive!.prepare(lease.workspace, databases);
    }
    const knownArchive = prepared?.inspection ?? archive?.takeForExisting() ?? (control?.controls.pending?.start ? (await BackupRestoreJob.open(lease.workspace, control.owner.id, limits, databases)).inspection : undefined);
    if (knownArchive) {
      const inspected = await knownArchive.source.inspectOriginal({ maxNodes: PACKAGE_LIMITS.inspectionNodes, maxWork: PACKAGE_LIMITS.inspectionWork });
      if (prepared && !existing) {
        try { previewSeed = seedPreview(knownArchive, inspected, prepared.id); } catch { /* Optional text cannot reject restoration. */ }
      }
      const fields = inspected.candidates.fields,
        field = fields.find(f => f.path.length === 2 && f.path[0] === 'project' && f.path[1] === 'title'), candidate = field?.valid && field.candidates.length === 1 ? field.candidates[0]?.value : undefined;
      if (candidate?.kind === 'value' && typeof candidate.value === 'string' && candidate.value.trim()) title = candidate.value;
      memo = knownArchive.archive.control.manifest.memo ?? null;
    }
  } catch (error) { stopPreviewAccess(); if (existing) await existing.dispose(); else if (!handedOff) await release(); throw error; }
  const reload = async () => { const records = await readRestoreControls(lease.workspace, limits); selectedRecovery = !!records.selection;
    control = await inspectValidationFirstBackup(lease.workspace, options); if (control?.controls.pending || selectedRecovery) prepared = undefined; };
  const activate = () => { if (!lease.holdsWriteLock || options.mode === 'view') throw Error('編集を開始して復元してください。');
    if (lease.accessState !== 'editable') lease.activateNewProject(); };
  const execute = async <T>(action: () => Promise<T>): Promise<T> => {
    if (closed || busy || handedOff) throw Error('復元の処理を確認してください。'); revokePreview(); busy = true; failure = '';
    const work = action(); operation = work;
    try { return await work; } catch (error) { revokePreview(); failure = error instanceof Error ? error.message : '復元を完了できません。';
      try { await reload(); } catch { /* Keep the first failure and retained bytes. */ } throw error;
    } finally { progress = undefined; busy = false; if (operation === work) operation = undefined; }
  };
  const adopt = async (firstOpening?: typeof BackupRestoreJob.openSelected) => {
    if (closed) throw Error('画面を閉じました。復元先は再度開いて確認してください。');
    const opened = await measure('adopt', () => openNormalValidationHost(ordinary, lease, undefined, firstOpening)); handedOff = true;
    if (witness) {
      witness.producing = false;
      if (matchesPreview(witness, opened)) witness.ready = { host: opened, token: opened.read().source!.token };
      else revokePreview();
    }
    return opened;
  };
  const runJob = async (job: BackupRestoreJob, prepare: FirstRestoreDisplay, attempt: 'fresh' | 'retry') => {
    const staging = await measure('open-staging', () => job.openStaging(databases)), service = validationGenerationService(staging, options);
    let firstOpening: typeof BackupRestoreJob.openSelected | undefined;
    try {
      const initialize = () => service.session.initializeBackup(job);
      const read = await measure('initialize', () => options.lazyImages || attempt === 'fresh'
        ? service.content.withFirstRestoreTextures(initialize, options.lazyImages ? 'structure' : undefined) : initialize());
      const next = await measure('projection', () => validationProjectFrom(read, service.content, undefined, options.lazyImages));
      if (!next) throw Error('復元先の表示を確認できません。');
      await measure('display', () => prepare(next, service.content));
      if (closed) throw Error('画面を閉じました。復元記録は保持しています。');
      const create = (scope: typeof staging) => validationGenerationService(scope, options);
      if (attempt === 'fresh') firstOpening = await measure('select', () => job.selectFirst(service, databases, create));
      else await measure('select', () => job.select(null, service, databases, create));
    } finally { service.content.releasePreparedImages(); service.content.releasePreparedModels(); await staging.dispose(); }
    return adopt(firstOpening);
  };
  return {
    kind: 'first-backup-recovery', run, get readOnly() { return options.mode === 'view' || !lease.holdsWriteLock; },
    state: () => ({ phase: selectedRecovery || existing && (existing.backupRestore.pending || existing.backupRestore.needsDisplay) ? 'pending' : prepared || existing ? 'preview' : control?.controls.pending ? control.owner.start ? 'pending' : 'beforeStart' : 'terminal',
      title, fileName: inputName, memo, error: failure, replacing: !!existing,
      cancellable: !selectedRecovery && (existing ? existing.backupRestore.cancellable || !existing.backupRestore.pending : !!prepared || !!control?.controls.pending),
      retryable: !!existing?.backupRestore.retryable || selectedRecovery || !!control?.controls.pending?.indexed }),
    confirm: (prepare, preview, observer) => execute(async () => {
      progress = observer;
      if (existing) { notifyProgress('restore-existing'); await existing.backupRestore.confirm(prepare); handedOff = true; return existing; }
      if (!prepared) throw Error('復元するファイルを確認してください。');
      activate();
      let seed = previewSeed?.job === prepared.id ? previewSeed : undefined; previewSeed = undefined;
      if (!seed && preview) try {
        const inspected = await prepared.inspection.source.inspectOriginal({ maxNodes: PACKAGE_LIMITS.inspectionNodes, maxWork: PACKAGE_LIMITS.inspectionWork });
        seed = seedPreview(prepared.inspection, inspected, prepared.id);
      } catch { /* A second attempt derives fresh optional text. */ }
      publishPreview(seed, preview);
      const job = await measure('persist', () => prepared!.persist(null, databases)); prepared = undefined; return runJob(job, prepare, 'fresh');
    }),
    retry: (prepare, preview, observer) => execute(async () => {
      progress = observer;
      if (existing) { notifyProgress('restore-existing'); await existing.backupRestore.retry(prepare); handedOff = true; return existing; }
      notifyProgress('inspect-recovery');
      activate(); await reload();
      const controls = await readRestoreControls(lease.workspace, limits);
      if (controls.selection) { await BackupRestoreJob.resumeSelection(lease.workspace, limits, databases, scope => validationGenerationService(scope, options)); return adopt(); }
      if (!control?.controls.pending?.start) throw Error('開始前の復元記録を取りやめ、ファイルを選び直してください。');
      const job = await BackupRestoreJob.open(lease.workspace, control.owner.id, limits, databases);
      if (preview) try {
        const inspected = await job.inspection.source.inspectOriginal({ maxNodes: PACKAGE_LIMITS.inspectionNodes, maxWork: PACKAGE_LIMITS.inspectionWork });
        publishPreview(seedPreview(job.inspection, inspected, job.id), preview);
      } catch { /* Fresh optional text only; all restore checks still run. */ }
      return runJob(job, prepare, 'retry');
    }),
    takePreview(value, opened) {
      const current = witness;
      if (!current || current.value !== value || current.producing || current.ready?.host !== opened) return null;
      witness = undefined; stopPreviewAccess();
      try {
        if (!matchesPreview(current, opened) || opened.read().source?.token !== current.ready.token) return null;
        const actual = validatedResumeReading(opened.read(), run);
        return actual?.sceneId === value.sceneId ? actual : null;
      } catch { return null; }
    },
    edit: () => execute(async () => {
      if (lease.holdsWriteLock && options.mode !== 'view') throw Error('すでに編集用の復元を開いています。');
      lease.release();
      const candidate = await openValidationEntry({ ...options, mode: 'edit', firstBackup: input ? { ...input, file: inputName ? new File([input.file], inputName) : input.file } : undefined });
      if ('kind' in candidate ? candidate.readOnly : candidate.authority.readOnly) { await candidate.dispose(); throw Error('別のタブで編集中です。この確認画面から再試行できます。'); }
      handedOff = true; return candidate;
    }),
    cancel: () => execute(async () => {
      if (existing) { if (existing.backupRestore.pending) await existing.backupRestore.cancel(); else existing.backupRestore.clearPreparation(); return; }
      if (prepared) { prepared = undefined; previewSeed = undefined; return; }
      activate(); await reload(); if (!control?.controls.pending?.start) throw Error('取りやめる復元を確認してください。');
      await BackupRestoreJob.cancel(lease.workspace, control.owner.id, limits, databases); await reload();
    }),
    abandon: () => execute(async () => { activate(); await reload(); if (!control?.controls.pending || control.owner.start) throw Error('開始前の復元記録を確認してください。');
      await BackupRestoreJob.abandon(lease.workspace, control.owner.id, limits, databases); await reload(); }),
    async dispose() { if (closed) return; closed = true; stopPreviewAccess(); revokePreview(); previewSeed = undefined; try { await operation; } catch { /* Retain failed input. */ }
      if (!handedOff) { if (existing) await existing.dispose(); else await release(); } },
  };
}
const base64 = (bytes: Uint8Array) => { let text = ''; for (let n = 0; n < bytes.length; n += 8192)
  text += String.fromCharCode(...bytes.subarray(n, n + 8192)); return btoa(text); };

async function validationProjectFrom(read: MetadataSessionRead, sourceContent: ReturnType<typeof validationProjectService>['content'], cache: Record<string, MediaImage> = {}, lazyImages = false) {
  if (read.provider?.kind !== 'scene-provider') return;
  const versions = await validationModelVersions(read.provider), unavailable = unreceivedWeakMedia(read.provider, limits), available: Record<string, MediaImage> = {};
  for (const [id, field] of Object.entries(read.provider.details.immutable.mediaResourcesById)) {
    if (unavailable.has(id)) continue;
    if (field.kind !== 'value') throw Error('保存したメディアの情報を確認できません。');
    if (lazyImages) continue;
    if (!cache[id]) cache[id] = { record: field.value as unknown as MediaImage['record'], base64: base64(await sourceContent.displayImage(field.value)), displayMediaType: displayBlobRef(field.value).mediaType as MediaImage['record']['blob']['mediaType'] };
    available[id] = cache[id]!;
  }
  return { ...metadataProjectView(read.provider, available, versions), mediaChoices: lazyImages ? Object.entries(read.provider.details.immutable.mediaResourcesById)
    .flatMap(([id, field]) => !unavailable.has(id) && field.kind === 'value' ? [field.value as unknown as MediaImage['record']] : []) : Object.values(available).map(i => i.record), validationFiles: true };
}

/** New validation namespace only; no synthetic seed, guessed Project or old-store fallback. */
export async function openValidationHost(options: ValidationHostOptions) {
  if (options.firstBackup) throw Error('バックアップの初回復元用の入口を使ってください。');
  return openNormalValidationHost(options);
}
async function openNormalValidationHost(options: ValidationHostOptions, inheritedLease?: ProjectMutationSession, opening?: OpeningLeaseOwner,
  firstOpening?: typeof BackupRestoreJob.openSelected) {
  const run = technicalId(options.run), root = `${validationArea}/${run}`;
  if (options.mode === 'view' && options.initial) throw Error('閲覧ではプロジェクトを作成できません。');
  if (options.mode === 'view' && options.workspaceFile) throw Error('閲覧では作業一式を取り込めません。');
  if (options.mode === 'view' && options.reviewEdit) throw Error('閲覧中は編集コピーを作成できません。');
  if ([options.initial, options.workspaceFile, options.reviewEdit].filter(Boolean).length > 1) throw Error('作成元を一つ選択してください。');
  if (options.reviewEdit && options.reviewEdit.run !== run) throw Error('編集コピーの作成先を確認してください。');
  const open = (reviewBootstrap?: ReviewBootstrapOperation) => openValidationHostOwned(options, run, root, inheritedLease, firstOpening, reviewBootstrap, opening);
  if (!options.reviewEdit) return open();
  // Admit the complete initial copy before activating its Project or creating a DB.
  // Only this immediate bootstrap borrows the lease; later Host actions acquire anew.
  return workspaceFileOperation(options.packageLocks ?? null, async () => {
    let active = true;
    const bootstrap: ReviewBootstrapOperation = async action => {
      if (!active) throw Error('編集コピーの開始処理は終了しています。');
      const result = await action();
      if (!active) throw Error('編集コピーの開始処理は終了しています。');
      return result;
    };
    try { return await open(bootstrap); } finally { active = false; }
  });
}
type ReviewBootstrapOperation = <T>(action: () => Promise<T>) => Promise<T>;
async function openValidationHostOwned(options: ValidationHostOptions, run: string, root: string,
  inheritedLease: ProjectMutationSession | undefined, firstOpening?: typeof BackupRestoreJob.openSelected, reviewBootstrap?: ReviewBootstrapOperation, opening?: OpeningLeaseOwner) {
  const measure = <T>(stage: string, action: () => Promise<T>) => measureValidation(options.timing, stage, action);
  const inspectInput = async (file: Blob | PackageArchive, observe?: Parameters<typeof WorkspaceArchive.fromSelectedArchive>[3]) => {
    const selected = file instanceof PackageArchive ? await file.reopenCapturedControl() : await PackageArchive.inspect(file);
    return selected.control.manifest.purpose === 'clean' ? CleanArchive.fromSelectedArchive(selected, limits) : WorkspaceArchive.fromSelectedArchive(selected, limits, undefined, observe);
  };
  let importText: ProjectCaptionText | null = null;
  const incoming = options.workspaceFile ? await inspectInput(options.workspaceFile, options.standaloneWorkspace && options.importReading
    ? (candidates, used) => { importText = projectCaptionText(candidates, used, { maxWork: PACKAGE_LIMITS.inspectionWork }); } : undefined) : undefined;
  if (incoming && incoming.source.proof.identity.projectId !== `prj_${run}`) throw Error('ファイルのプロジェクトと開く場所が一致しません。');
  if (options.initial && options.initial.source.proof.identity.projectId !== `prj_${run}`) throw Error('作成先を確認してください。');
  const lease = inheritedLease ?? (options.mode === 'view' ? options.coordinator.openView(options.base, root, `${validationArea}:${run}`) :
    await options.coordinator.tryAcquire(options.base, root, `${validationArea}:${run}`));
  let connection: Awaited<ReturnType<typeof openValidationGeneration>> | undefined, operation: Promise<unknown> | undefined;
  let closed = false, busy = false, failure = '', ownsLease = !inheritedLease;
  let withdrawReading: (() => void) | undefined;
  let importObserver: ValidationHostOptions['importReading'], stopImportAccess: (() => void) | undefined;
  const endImportPreview = (withdraw: boolean) => {
    const previous = importObserver; importObserver = undefined; importText = null;
    stopImportAccess?.(); stopImportAccess = undefined;
    if (withdraw && previous) try { void Promise.resolve(previous(null)).catch(() => {}); } catch { /* Display only. */ }
  };
  const dispose = async () => { if (closed) return; closed = true; endImportPreview(true); if (ownsLease) lease.beginClose();
    try { await operation; } catch { /* Stored journal/initial input remain authoritative, never silently discarded. */ }
    await lease.waitForWorkspaceIdle(); if (ownsLease) { lease.sealWorkspaceWritesForRelease(); lease.release(); } await connection?.dispose(); };
  try {
    const fresh = !(await options.base.list(`${root}/`)).length;
    if (options.standaloneWorkspace && !fresh)
      throw Error('同じプロジェクトのデータがあります。一覧を更新し、ファイルを選び直してください。');
    if (fresh && (!(options.initial || incoming || options.reviewEdit) || !lease.holdsWriteLock)) throw Error('保存データがありません。プロジェクトを選び直してください。');
    if (!fresh && options.initial) throw Error('作成先に保存データがあります。既存データは変更していません。');
    if (fresh) lease.activateNewProject();
    const reading = options.reading?.run === run && !options.initial && !options.workspaceFile && !options.reviewEdit && !options.firstBackup ? options.reading : undefined;
    let openingText: ResumeReading | null = null, readingShown = false;
    const showReading = (value: ResumeReading | null) => {
      if (!reading || !value || readingShown || closed) return;
      readingShown = true;
      try { reading.show(value); } catch { /* Reading never decides Host or recovery readiness. */ }
    };
    withdrawReading = () => {
      if (!reading || !readingShown) return;
      readingShown = false;
      try { reading.show(null); } catch { /* Withdrawing optional text cannot affect storage. */ }
    };
    // Only the normal opening and the successful first restore can consume
    // this connection's verified destination. Preview text never supplies it.
    let openingRead: { read: MetadataSessionRead; current: () => boolean; emptyPackages: boolean } | undefined;
    const initialHost = (!inheritedLease || opening || firstOpening) && !fresh && !options.initial && !incoming && !options.reviewEdit &&
      lease.holdsWriteLock && options.mode !== 'view' ? (read: MetadataSessionRead, current: () => boolean, emptyPackages: boolean) => {
        openingRead = { read, current, emptyPackages };
      } : undefined;
    connection = await measure('host.open.generation', () => openValidationGeneration(lease.workspace, options,
      fresh && !!(options.initial || incoming || options.reviewEdit) && lease.holdsWriteLock,
      { initialHost, firstOpening, ...(reading && { observeRead: read => {
        try { openingText = validatedResumeReading(read, run); } catch { /* Keep only optional owned display text. */ }
      }, observeMetadataRead: read => {
        try { showReading(validatedResumeReading(read, run)); } catch { /* Text formatting has no Project authority. */ }
      } }) }));
    if (connection.restorePending) withdrawReading();
    if (openingText && !connection.restorePending) await measure('host.open.reading', async () => {
      await connection!.check(); showReading(openingText);
    });
    openingText = null;
    let { fs, content, session } = connection.service;
    let receiver = new WorkspaceReceiver(options.base, fs, session, limits, options.packageLocks ?? null);
    let sender = new WorkspaceSender(fs, session, options.store, limits, options.packageLocks ?? null, options.timing ? (stage, ms) => options.timing!(`host.backup.${stage}`, ms) : undefined);
    const databases = validationGenerationDatabases(options), rootFs = lease.workspace;
    let restoreFailure = '', restoreRetired = false,
      restoreDisplayPending = false, restoreEpoch = 0, preparedRestore: BackupRestoreJob | undefined;
    const reloadRestore = async () => {
      const current = await readRestoreControls(rootFs, limits);
      Object.assign(connection!, restoreAvailability(current));
      return current;
    };
    let outputJobs: WorkspaceOutputState[] = [], outputFailure = '';
    let outputBases: ContributionBaseChoice[] = [], outputDiscoveryFailure = '';
    const reloadOutput = async (current?: MetadataSessionRead, backupDisplayRead?: MetadataSessionRead) => {
      try {
        if (unfinishedReceive()) {
          outputJobs = await measure('host.output.jobs', () => sender.jobs());
          outputBases = await measure('host.output.bases', () => sender.availableBases());
        } else {
          const overview = await measure('host.output.overview', () => current ? backupDisplayRead ? sender.outputOverview(current, backupDisplayRead) : sender.outputOverview(current) : sender.outputOverview());
          outputJobs = overview.jobs; outputBases = overview.bases;
        }
        outputDiscoveryFailure = '';
      }
      catch (error) { outputBases = []; outputDiscoveryFailure = error instanceof Error ? error.message : '受け渡しの記録を確認できません。'; }
    };
    const unfinishedOutput = () => outputJobs.some(j => ['unstarted', 'incomplete', 'repair-required'].includes(j.state));
    let receiveJobs: WorkspaceReceiveState[] = [], receiveFailure = '', receiveDisplayPending = false;
    let reviewCopies: ReviewEditState[] = [], reviewCopyError = '';
    let sceneAppends: SceneAppendState[] = [], sceneAppendError = '';
    const reviewPending = () => !!reviewCopyError || reviewCopies.some(j => !['completed', 'abandoned'].includes(j.state));
    const sceneAppendPending = () => !!sceneAppendError || sceneAppends.length > 0;
    const unfinishedReceive = () => sceneAppendPending() || reviewPending() || receiveJobs.some(j => !['completed', 'cancelled', 'abandoned'].includes(j.state));
    const canUseOpening = () => !closed && lease.holdsWriteLock && !connection?.restorePending && openingRead?.current();
    const reloadReceive = async (current?: MetadataSessionRead) => {
      try { sceneAppends = await session.sceneAppendStates(); sceneAppendError = ''; }
      catch { sceneAppendError = 'シーン追加の再開用データを確認できません。'; }
      const completed = new Map<string, Readonly<ReviewEditBinding>>();
      try { reviewCopies = await measure('host.receive.review-copies', () => new ReviewEditJob(fs, session, limits).states(child => completed.set(child.childId, child.binding))); reviewCopyError = ''; }
      catch { completed.clear(); reviewCopyError = '編集コピーの元データを確認できません。修復が必要です。'; }
      const jobs = await measure('host.receive.jobs', () => receiver.jobs({ completedReviewChildren: completed })); receiveJobs = [];
      const children = new Set(reviewCopies.flatMap(j => j.childId ? [j.childId] : []));
      for (const job of jobs) {
        if (children.has(job.id) || await reviewEditChildBinding(fs, job.id, limits).catch(() => true)) continue;
        receiveJobs.push(job);
      }
      const ready = !unfinishedReceive() && current?.state === 'ready' ? current : undefined;
      await reloadOutput(ready, ready && ready === openingRead?.read && canUseOpening() ? ready : undefined);
    };
    const readSession = () => measure('host.open.session', () => session.read());
    const reused = canUseOpening();
    let last = reused ? openingRead!.read : await readSession();
    let project: ProjectDisplay | undefined;
    const checkOpening = () => {
      if (last.state === 'pending' || last.state === 'repair-required') connection?.requireStrictChecks?.();
      if (incoming instanceof CleanArchive && last.source) throw Error('この独立コピーの再開用データがあります。ファイルを取り込まず、プロジェクト一覧から再開してください。');
      if (last.source && (last.source.proof.identity.projectId !== `prj_${run}` || incoming && json(last.source.proof) !== json(incoming.source.proof)))
        throw Error('ファイルと再開用データのプロジェクトが一致しません。既存データは変更していません。');
    };
    checkOpening();
    if (reading && !readingShown && !connection?.restorePending) {
      try { showReading(validatedResumeReading(last, run)); } catch { /* Optional display formatting has no authority. */ }
    }
    if (!reused || !openingRead?.emptyPackages) await reloadReceive(last);
    if (reused && (!canUseOpening() || unfinishedReceive() || unfinishedOutput() || outputDiscoveryFailure)) {
      connection.requireStrictChecks?.();
      openingRead = undefined;
      last = await readSession();
      checkOpening();
      await reloadReceive(last);
    }
    openingRead = undefined;
    // Restored ready generations never carry originating-device conversion or initial-import artifacts.
    let localInitial = connection.generationId !== null && last.state === 'ready' && !!last.source && !options.initial && !connection.restorePending ? false :
      await withMetadataRead(fs, undefined, async ({ fs: readFs }) =>
        !!options.initial || await hasNativeConversion(readFs, false) || await hasLociMyuConversion(readFs, false) || await hasFrozenV1Conversion(readFs, false) ||
        !!await readFs.readStream(metadataPath(readFs, 'validation-initial.json')) || (await new TransactionJournal(readFs, limits).entries()).some(e => e.start.purpose === 'initialize'));
    let prepareDisplay: ((next: ProjectDisplay) => Promise<void>) | undefined;
    let images: Record<string, MediaImage> = {};
    const projectFrom = async (read: MetadataSessionRead, sourceContent = content, cache = images) => {
      if (read.source && read.source.proof.identity.projectId !== `prj_${run}`) throw Error('保存領域とプロジェクトが一致しません。');
      return validationProjectFrom(read, sourceContent, cache, options.lazyImages);
    };
    const projectView = async (read: MetadataSessionRead) => {
      const next = await measure('host.display.data', () => projectFrom(read)); if (!next) return;
      await measure('host.display.prepare', async () => { await prepareDisplay?.(next); });
      if (closed) throw Error('画面を閉じました。保存内容は再度開いて確認してください。');
      project = next;
    };
    try { await projectView(last); }
    catch (error) { receiveDisplayPending = true; receiveFailure = error instanceof Error ? error.message : '表示を準備できません。再開用データは保持しています。'; }
    if (opening && !fresh && lease.holdsWriteLock && last.state === 'pending' && !connection.restorePending &&
      !options.initial && !incoming && !options.reviewEdit && !receiveDisplayPending && !unfinishedReceive() && !unfinishedOutput()) {
      try {
        const ticket = await session.inspectUnwrittenLocalEdit();
        if (ticket && last.source?.proof.identity.projectId === `prj_${run}`) opening.recovery = {
          projectId: `prj_${run}`, resolve: async () => { await session.resolveUnwrittenLocalEdit(ticket); } };
      } catch { /* Keep the existing strict refusal and byte-preserving exit. */ }
    }
    if (!fresh && lease.holdsWriteLock && last.state !== 'repair-required') lease.activateAfterDurableReload();
    const ready = async (read: MetadataSessionRead) => { last = read; await projectView(read);
      if (read.state !== 'ready' || !project) throw Error('保存が未完了です。元の変更から再試行してください。'); return project; };
    const execute = async <T>(action: () => Promise<T>, inputCommand = false): Promise<T> => {
      if (closed || busy) throw Error('処理の完了をお待ちください。'); busy = true; failure = '';
      const before = last.source?.token;
      const work = action(); operation = work;
      try { const result = await work; if (closed) throw Error('画面を閉じました。保存結果は再度開いて確認してください。'); return result; }
      catch (error) {
        if (!restoreRetired) { try { last = await session.read(); } catch { /* Preserve the operation's failure; do not replace selected data with old state. */ } }
        if (inputCommand && last.state === 'ready' && last.source?.token === before) throw error;
        failure = error instanceof BlobStoreError && error.code === 'mismatch' ?
          '保存するデータを照合できません。再試行してください。元のファイルは変更していません。' :
          error instanceof Error ? error.message : '保存できません。入力は保持しています。';
        throw error;
      }
      finally { busy = false; if (operation === work) operation = undefined; }
    };
    let gsProxy:ReturnType<typeof createGsProxyWorkflow>|undefined;
    const resume = async (reselected?: Blob) => {
      connection?.requireStrictChecks?.();
      if (unfinishedReceive()) throw Error('「更新ファイル」の中断した受信を確認してください。');
      if (receiveDisplayPending && last.state === 'ready') {
        const result = await ready(await session.read()); receiveFailure = ''; receiveDisplayPending = false; return result;
      }
      const before = await session.read(), entries = await new TransactionJournal(fs, limits).entries();
      if (before.state === 'empty' && !localInitial) throw Error('作業一式を選択するか、プロジェクト一覧へ戻ってください。');
      const initializing = before.state === 'empty' || entries.length === 1 && entries[0]!.start.purpose === 'initialize' && !entries[0]!.publication && before.state !== 'ready';
      const result = await ready(initializing && await hasNativeConversion(fs) ? await resumeNativeConversion(fs, options.store, session, options.filePolicy ?? options.fileLimits, `prj_${run}`, options.decode, options.jpeg, options.photo, reselected) :
        before.state === 'empty' && options.initial ? await options.initial.persist(fs, options.store, session) :
        initializing && await hasLociMyuConversion(fs) ? await resumeLociMyuConversion(fs, options.store, session, options.fileLimits, `prj_${run}`, options.decode, options.jpeg, options.photo) :
        initializing && await hasFrozenV1Conversion(fs) ? await resumeFrozenV1Conversion(fs, options.store, session, options.fileLimits, `prj_${run}`, options.decode, options.jpeg, options.photo) :
        initializing ? await resumeValidationCreation(fs, session, `prj_${run}`) : await session.retry());
      gsProxy?.completed();content.releasePreparedImages(); content.releasePreparedModels(); return result;
    };
    if (fresh && options.initial) { try { await execute(resume); } catch { /* Keep exact creation input for retry. */ } }
    const editable = (recovery = false) => {
      if (closed || fs.mutationAuthority.accessState !== 'editable') throw Error('このタブは閲覧専用です。');
      if (connection?.restorePending || restoreRetired || restoreDisplayPending) throw Error('バックアップの復元が未完了です。復元を再開するか、取りやめてください。');
      if (reviewPending()) throw Error('編集コピーの作成を再開するか、開始前の作成を取りやめてください。');
      if (!recovery && unfinishedReceive()) throw Error('中断した受信を確認してから編集してください。');
    };
    const receiveAction = (action: () => Promise<MetadataSessionRead | void>) => execute(async () => {
      editable(true); receiveFailure = '';
      if (unfinishedReceive()) connection?.requireStrictChecks?.();
      try {
        const result = await action(); await reloadReceive(result || undefined);
        if (!result && !last.source) { last = await session.read(); receiveDisplayPending = false; return; }
        receiveDisplayPending = true;
        const project = await ready(result ?? await session.read()); receiveDisplayPending = false; return project;
      } catch (error) {
        endImportPreview(true);
        receiveFailure = error instanceof Error ? error.message : '受信できません。元のデータは保持しています。';
        await reloadReceive();
        if (error instanceof UpdateFilePurposeError && !unfinishedReceive() && !receiveDisplayPending) receiveFailure = '';
        throw error;
      }
    }, true);
    const reviewAction = (action: (job: ReviewEditJob) => Promise<MetadataSessionRead | void>, bootstrap?: ReviewBootstrapOperation) => execute(async () => {
      if (closed || fs.mutationAuthority.accessState !== 'editable' || connection?.restorePending || restoreRetired || restoreDisplayPending)
        throw Error('編集を開始してからコピー作成を再開してください。');
      connection?.requireStrictChecks?.();
      try {
        const perform = () => action(new ReviewEditJob(fs, session, limits));
        const result = await measure('host.review-copy.command', () => bootstrap ? bootstrap(perform) : workspaceFileOperation(options.packageLocks ?? null, perform));
        await reloadReceive(result || undefined); last = result ?? await session.read();
        if (last.state === 'ready' && !reviewPending()) { receiveDisplayPending = true; await ready(last); receiveDisplayPending = false; }
      } catch (error) { await reloadReceive(); throw error; }
    }, true);
    const workspaceFiles = {
      get jobs() { return receiveJobs; }, get error() { return receiveFailure; },
      get initialImport() { return !last.source && !localInitial && !reviewPending(); },
      get reviewCopies() { return reviewCopies; }, get reviewCopyError() { return reviewCopyError; },
      retryReviewCopy: (id: string) => reviewAction(job => job.retry(id)),
      reselectReviewCopy: (id: string, file: Blob) => reviewAction(job => job.reselect(id, file)),
      abandonReviewCopy: (id: string) => reviewAction(job => job.abandon(id)),
      refresh: () => execute(reloadReceive, true),
      receive: (token: string, file: Blob | PackageArchive) => receiveAction(async () => {
        if (last.state !== 'ready' || token !== last.source?.token) throw Error('入力・更新を確定してから受信してください。');
        return receiver.receive(token, file);
      }),
      importWorkspace: (file: Blob | PackageArchive) => receiveAction(async () => {
        const inspected = await inspectInput(file);
        if (inspected.source.proof.identity.projectId !== `prj_${run}`)
          throw Error('別のプロジェクトです。プロジェクト一覧から開いてください。');
        return receiver.importWorkspace(inspected.archive);
      }),
      retry: (id: string) => receiveAction(() => receiver.retry(id)),
      reselectInput: (token: string, id: string, file: Blob) => receiveAction(() => receiver.reselectInput(token, id, file)),
      reselectImportedInput: (id: string, file: Blob) => receiveAction(() => receiver.reselectImportedInput(id, file)),
      abandonInput: (id: string) => receiveAction(() => receiver.abandonInput(id)),
      cancelStale: (id: string) => receiveAction(() => receiver.cancelStale(id)),
    };
    if (options.reviewEdit) {
      try {
        const existing = reviewCopies.find(j => j.id === options.reviewEdit!.id);
        await reviewAction(job => existing ? job.retry(existing.id) : job.start(options.reviewEdit!), reviewBootstrap);
      } catch (error) {
        // Before any parent evidence exists, only the caller still owns the exact attempt and View.
        if (!reviewCopies.some(j => j.id === options.reviewEdit!.id) && !reviewCopyError) throw error;
        // Otherwise retain the dedicated recovery Host, never silently return to a fresh destination.
      }
    }
    if (incoming) {
      if (importText && incoming instanceof WorkspaceArchive && fresh && options.standaloneWorkspace && lease.holdsWriteLock &&
          last.state === 'empty' && !connection.restorePending && !unfinishedReceive() && !outputDiscoveryFailure && !unfinishedOutput()) {
        importObserver = options.importReading;
        stopImportAccess = lease.subscribeAccess(state => { if (state !== 'editable') endImportPreview(true); });
        const notify = importObserver;
        const failed = () => { if (notify && importObserver === notify) endImportPreview(true); };
        try { void Promise.resolve(notify?.(importText)).catch(failed); } catch { failed(); }
      }
      try {
        if (last.state === 'ready' && last.source) await workspaceFiles.receive(last.source.token, incoming.archive);
        else if (fresh && options.standaloneWorkspace && incoming instanceof WorkspaceArchive) {
          // The Host already matched this selection to the new Project. The receiver
          // reopens it under its operation lock before it can persist anything.
          await receiveAction(() => receiver.importWorkspace(incoming.archive));
        } else await workspaceFiles.importWorkspace(incoming.archive);
      }
      catch { endImportPreview(true); /* File and incomplete originals stay available through the same recovery controls. */ }
    }
    const outputAction = <T>(action: () => Promise<T>, recovery = false, presentation?: () => MetadataSessionRead | undefined,
      retainReadonlyHistory?: (result: T) => void | boolean) => execute(async () => {
      editable(); if (!recovery && (outputDiscoveryFailure || unfinishedOutput() || last.state !== 'ready')) throw Error('中断したファイル生成を確認してください。');
      if (recovery && (outputDiscoveryFailure || unfinishedOutput())) connection?.requireStrictChecks?.();
      outputFailure = '';
      let succeeded = false, retainedHistory = false;
      try {
        const result = await action();
        if (retainReadonlyHistory) retainedHistory = retainReadonlyHistory(result) !== false;
        succeeded = true; return result;
      }
      catch (error) { outputFailure = error instanceof Error ? error.message : 'ファイル処理を完了できません。'; throw error; }
      finally {
        let read: MetadataSessionRead | undefined;
        if (succeeded) { try { read = presentation?.(); } catch { /* Fall back to fresh display discovery. */ } }
        if (!retainedHistory) await reloadOutput(read, read);
      }
    }, true);
    const previewOutput = <T extends { token: string; sceneId?: string; omittedEntryView?: boolean; selectionKey?: string }>(token: string,
      action: (sender: WorkspaceSender, selection?: Parameters<typeof sender.previewReview>[1]) => Promise<T>,
      selection?: Parameters<typeof sender.previewReview>[1]) => {
      const owner = connection, ownedFs = fs, ownedSession = session, ownedSender = sender, read = last;
      const source = read.source, provider = read.provider, publication = read.publication, proof = source && json(source.proof);
      const ownedSelection = selection && structuredClone(selection), sceneId = ownedSelection?.sceneId,
        omittedEntryView = !!ownedSelection?.omitConflictedEntryView;
      return outputAction(() => action(ownedSender, ownedSelection), false, undefined, result => {
        editable(); ownedFs.mutationAuthority.assertEditable();
        if (connection !== owner || fs !== ownedFs || session !== ownedSession || sender !== ownedSender || last !== read ||
          last.state !== 'ready' || last.source !== source || last.provider !== provider || last.publication !== publication ||
          !source || source.token !== token || json(source.proof) !== proof || provider?.kind !== 'scene-provider' || provider.token !== token ||
          !publication || result.token !== token || selection && (result.sceneId !== sceneId || result.omittedEntryView !== omittedEntryView || result.selectionKey !== json(ownedSelection)) ||
          outputDiscoveryFailure || unfinishedOutput()) throw Error('表示内容が変わりました。内容を確認し直してください。');
      });
    };
    const workspaceOutput = {
      cleanup: (token: string) => outputAction(() => sender.cleanup(token), true),
      get privacy() { const sourceIncludesNames = last.source?.includesDeclaredEditorNames ?? false;
        const sourceRequiresPortableMediaReader = !!last.source?.requiredCapabilities.includes(PORTABLE_MEDIA_CAPABILITY);
        const sourceRequiresScenePlacementReader = !!last.source?.requiredCapabilities.includes(SCENE_PLACEMENT_CAPABILITY);
        return { sourceRequiresScenePlacementReader, backupRequiresScenePlacementReader: sourceRequiresScenePlacementReader || outputBases.some(b => b.requiresScenePlacementReader),
          sourceIncludesNames, backupIncludesNames: sourceIncludesNames || outputBases.some(b => b.includesDeclaredEditorNames),
          sourceRequiresPortableMediaReader, backupRequiresPortableMediaReader: sourceRequiresPortableMediaReader || outputBases.some(b => b.requiresPortableMediaReader) }; },
      get jobs() { return outputJobs; }, get error() { return outputFailure || outputDiscoveryFailure; },
      get bases() { return outputBases; },
      generate: (token: string) => {
        const owner = connection, ownedFs = fs, ownedSession = session, ownedSender = sender, publication = last.publication;
        let read: MetadataSessionRead | undefined;
        return measure('host.workspace.total', () => outputAction(() => measure('host.workspace.generate', () => ownedSender.generate(token, undefined, next => { read = next; })), false, () => {
          if (closed || restoreRetired || connection?.restorePending || restoreDisplayPending || connection !== owner || fs !== ownedFs ||
            session !== ownedSession || sender !== ownedSender || fs.mutationAuthority.accessState !== 'editable' ||
            last.state !== 'ready' || last.source?.token !== token || last.publication !== publication || read?.state !== 'ready' ||
            read.source?.token !== token || read.publication !== publication || read.provider?.kind !== 'scene-provider' || read.provider.token !== token ||
            json(read.source.proof) !== json(last.source.proof)) return undefined;
          try { ownedFs.mutationAuthority.assertEditable(); } catch { return undefined; }
          // Its source is current, but Workspace has since recorded a new base.
          // The overview still freshly reads every base/protection/inventory.
          return read;
        }));
      },
      generateClean: (token: string) => outputAction(() => sender.generateClean(token)),
      previewClean: (token: string) => previewOutput(token, owned => owned.previewClean(token)),
      previewReview: (token: string, selection: Parameters<typeof sender.previewReview>[1]) => previewOutput(token, (owned, choice) => owned.previewReview(token, choice!), selection),
      generateReview: (token: string, selection: Parameters<typeof sender.generateReview>[1]) => outputAction(() => sender.generateReview(token, selection)),
      generateBackup: (token: string, label?: string, observeFile?: BackupFileObserver) => {
        const owner = connection, ownedFs = fs, ownedSession = session, ownedSender = sender, view = last;
        const source = view.source, provider = view.provider, publication = view.publication, proof = source && json(source.proof);
        let read: MetadataSessionRead | undefined;
        let completed: CompletedBackupDisplay | undefined;
        let file: BackupFileHandoff | undefined;
        const presentation = () => {
          if (closed || restoreRetired || connection?.restorePending || restoreDisplayPending || receiveDisplayPending || unfinishedReceive() ||
            connection !== owner || fs !== ownedFs || session !== ownedSession || sender !== ownedSender ||
            fs.mutationAuthority.accessState !== 'editable' || last !== view || last.source !== source || last.provider !== provider ||
            last.state !== 'ready' || last.source?.token !== token || last.publication !== publication ||
            provider?.kind !== 'scene-provider' || provider.token !== token || !publication || read?.state !== 'ready' ||
            read.source?.token !== token || read.publication !== publication || read.provider?.kind !== 'scene-provider' || read.provider.token !== token ||
            json(read.source.proof) !== proof || json(last.source.proof) !== proof || outputDiscoveryFailure || unfinishedOutput()) return undefined;
          try { ownedFs.mutationAuthority.assertEditable(); } catch { return undefined; }
          return read;
        };
        return measure('host.backup.total', () => outputAction(() => measure('host.backup.generate', () =>
          ownedSender.generateBackup(token, label, undefined, (next, output) => { read = next; completed = output; }, observeFile ? next => { file = next; } : undefined)), false, presentation, id => {
          // Display-only exceptions cannot turn a durable success into failure.
          try {
            if (!presentation() || !completed || completed.id !== id || completed.token !== token ||
              completed.purpose !== 'backup' || completed.state !== 'generated' || outputJobs.some(j => j.id === id)) return false;
            const row = { ...completed }, next = [...outputJobs];
            const index = next.findIndex(j => j.purpose === 'clean' || j.purpose === 'review' || j.purpose === 'backup' && j.id > id);
            next.splice(index < 0 ? next.length : index, 0, row); outputJobs = next;
            return true;
          } catch { return false; }
        })).then(id => {
          if (file && file.id === id && file.token === token && presentation()) {
            try { ownedFs.mutationAuthority.assertEditable(); observeFile?.(file); } catch { /* Saved output remains available for explicit download. */ }
          }
          return id;
        });
      },
      generateContribution: (token: string, selection: ContributionBaseChoice['selection']) => measure('host.contribution.total', () => outputAction(() => measure('host.contribution.generate', () => sender.generateContribution(token, selection)))),
      retry: (id: string) => outputAction(() => sender.retry(id), true),
      cancel: (id: string) => outputAction(() => sender.cancel(id), true),
      verifyFile: (id: string, file: Blob) => measure('host.file.verify.total', () => outputAction(() => measure('host.file.verify', () => sender.verifyFile(id, file)), true)),
      download: (id: string, observeArtifact?: (archive: Readonly<EvidenceRef>) => void) => measure('host.download', () => execute(() => {
        if (reviewPending()) throw Error('編集コピーの作成を完了してください。');
        if (connection?.restorePending || restoreRetired || restoreDisplayPending) throw Error('復元を完了してからファイルを渡してください。');
        return sender.download(id, observeArtifact);
      }, true)),
    };
    type PrepareRestoreDisplay = (next: ProjectDisplay, source: typeof content) => Promise<void>;
    const restorePorts = () => {
      connection!.requireStrictChecks?.();
      return { fs, factory: connection!.factory, session, store: options.store,
        readOutputArtifacts: <T>(action: () => Promise<T>) => readOutputArtifacts(options.packageLocks ?? null, action) };
    };
    const adoptSelected = async () => {
      // From this point even an opening/display failure must never expose the retired editor as editable.
      restoreRetired = true; restoreDisplayPending = true; restoreEpoch++;
      const previous = connection!, next = await openValidationGeneration(rootFs, options);
      connection = next; ({ fs, content, session } = next.service);
      receiver = new WorkspaceReceiver(options.base, fs, session, limits, options.packageLocks ?? null);
      sender = new WorkspaceSender(fs, session, options.store, limits, options.packageLocks ?? null, options.timing ? (stage, ms) => options.timing!(`host.backup.${stage}`, ms) : undefined);
      project = undefined; images = {}; localInitial = false;
      try {
        last = await session.read(); project = await projectFrom(last);
        if (last.state !== 'ready' || !project) throw Error('復元先の表示を再開してください。');
        await reloadReceive(last); await reloadRestore(); receiveDisplayPending = false; receiveFailure = ''; restoreRetired = false;
      } finally {
        previous.service.content.releasePreparedImages(); previous.service.content.releasePreparedModels(); await previous.dispose();
      }
    };
    const restoreAction = <T>(action: () => Promise<T>) => execute(async () => {
      connection?.requireStrictChecks?.();
      if (reviewPending()) throw Error('編集コピーの作成を完了してください。');
      if (!options.generations) throw Error('この画面では復元用の保存領域に接続できません。');
      if (closed || !lease.holdsWriteLock) throw Error('復元するには編集を開始してください。');
      restoreFailure = '';
      try { return await action(); }
      catch (error) { restoreFailure = error instanceof Error ? error.message : '復元を完了できません。元のデータは保持しています。'; throw error; }
      finally { await reloadRestore(); }
    }, true);
    const runRestore = async (job: BackupRestoreJob, prepare: PrepareRestoreDisplay) => {
      const staging = await job.openStaging(databases), destination = validationGenerationService(staging, options);
      try {
        const initialize = () => destination.session.initializeBackup(job);
        const initialized = options.lazyImages
          ? await destination.content.withFirstRestoreTextures(initialize, 'structure') : await initialize();
        const next = await projectFrom(initialized, destination.content, {});
        if (!next) throw Error('復元するシーンを確認できません。');
        await prepare(next, destination.content);
        if (closed) throw Error('画面を閉じました。復元は未完了です。');
        await job.select(restorePorts(), destination, databases, scope => validationGenerationService(scope, options));
        await adoptSelected(); preparedRestore = undefined;
      } catch (error) {
        const control = await readRestoreControls(rootFs, limits);
        if (control.tail?.jobId === job.id && connection?.generationId !== job.id) {
          try { await adoptSelected(); } catch { /* Selected-data recovery stays visible; no old-generation fallback. */ }
        }
        throw error;
      } finally { destination.content.releasePreparedImages(); destination.content.releasePreparedModels(); await staging.dispose(); }
    };
    const backupRestore = {
      get enabled() { return !!options.generations; }, get error() { return restoreFailure; },
      get pending() { return !!connection?.restorePending || restoreRetired; }, get needsDisplay() { return restoreDisplayPending; },
      get epoch() { return restoreEpoch; },
      get cancellable() { return !!connection?.cancellable; },
      get retryable() { return restoreRetired || restoreDisplayPending || !!connection?.retryable; },
      prepare: (file: Blob) => restoreAction(async () => {
        editable(); if (last.state !== 'ready' || receiveDisplayPending || unfinishedReceive() || unfinishedOutput() || outputDiscoveryFailure)
          throw Error('未完了の更新を確認してください。');
        preparedRestore = await BackupRestoreJob.prepare(rootFs, restorePorts(), file, limits, databases);
      }),
      clearPreparation: () => { if (busy) throw Error('処理の完了をお待ちください。'); preparedRestore = undefined; },
      confirm: (prepare: PrepareRestoreDisplay) => restoreAction(async () => {
        if (!preparedRestore) throw Error('復元するファイルを選び直してください。');
        const job = await preparedRestore.persist(restorePorts(), databases); await reloadRestore(); await runRestore(job, prepare);
      }),
      retry: (prepare: PrepareRestoreDisplay) => restoreAction(async () => {
        const restoreControls = await reloadRestore();
        if (restoreControls.pending) {
          const job = await BackupRestoreJob.open(rootFs, restoreControls.pending.id, limits, databases); await runRestore(job, prepare);
        } else {
          if (!restoreControls.tail) throw Error('再開する復元がありません。');
          await BackupRestoreJob.resumeSelection(rootFs, limits, databases, scope => validationGenerationService(scope, options));
          await adoptSelected(); await prepare(project!, content);
        }
      }),
      cancel: () => restoreAction(async () => {
        const job = (await reloadRestore()).pending;
        if (!job) throw Error('切替済みの復元は取り消せません。');
        if (job.start) await BackupRestoreJob.cancel(rootFs, job.id, limits, databases);
        else await BackupRestoreJob.abandon(rootFs, job.id, limits, databases);
        preparedRestore = undefined;
      }),
      displayReady(token: string) {
        if (restoreRetired || connection?.restorePending || last.state !== 'ready' || token !== last.source?.token) throw Error('復元先を再確認してください。');
        restoreDisplayPending = false; restoreFailure = ''; failure = '';
      },
    };
    const editorSettings = options.editorSettings ? {
      read: () => { if (!last.source) throw Error('プロジェクトを確認してください。'); return options.editorSettings!.read(last.source.proof); },
      save: (value: Readonly<{ enabled: boolean; name: string }>) => {
        if (closed || busy || restoreRetired || !last.source) return false;
        try { return options.editorSettings!.save(last.source.proof, value); } catch { return false; }
      },
    } : undefined;
    const captureLocalEditor = () => { const preference = editorSettings?.read();
      return captureEditor(preference?.enabled ? { kind: 'self-declared', name: preference.name } : { kind: 'none' }); };
    const runSceneAppend = (action: () => Promise<{ read: MetadataSessionRead; sceneId?: string }>, recovery: boolean, id?: string) => execute(async () => {
      if (recovery) connection?.requireStrictChecks?.();
      if (closed || fs.mutationAuthority.accessState !== 'editable') throw Error('このプロジェクトの編集を開始できません。別のタブで開いている場合は閉じてください。');
      if (connection?.restorePending || restoreRetired || restoreDisplayPending || unfinishedOutput() || outputDiscoveryFailure || !recovery && unfinishedReceive())
        throw Error('追加先で中断した作業を先に確認してください。');
      const result = await workspaceFileOperation(options.packageLocks ?? null, action).catch(async error => {
        const completed = id ? await session.completedSceneAppend(id).catch(() => undefined) : undefined;
        if (completed) return completed;
        await reloadReceive(); throw error;
      });
      last = result.read;
      await reloadReceive(last);
      if (last.state === 'ready') {
        try { await ready(last); }
        catch (error) { receiveDisplayPending = true; receiveFailure = error instanceof Error ? error.message : '追加したシーンの表示を再試行してください。'; }
      }
      return result.sceneId;
    }, true);
    const sceneAppend = {
      get jobs() { return sceneAppends; }, get error() { return sceneAppendError; },
      start: (id: string, publication: string, token: string, archive: ReviewArchive) =>
        runSceneAppend(() => session.appendScene(id, publication, token, archive, captureLocalEditor()), false, id),
      retry: (id: string, file?: Blob) => runSceneAppend(() => session.retrySceneAppend(id, file), true, id),
      cancel: (id: string) => runSceneAppend(async () => ({ read: await session.cancelSceneAppend(id) }), true),
    };
    const addMediaFile = (token: string, input: MediaFileAddition) => {
      const selected = input.file, target = { sceneId: input.sceneId, captionId: input.captionId, attachmentId: input.attachmentId,
        orderKey: input.orderKey, eventId: input.eventId };
      const file = { name: selected.name, size: selected.size, arrayBuffer: selected.arrayBuffer.bind(selected) };
      return execute(async () => {
      editable(); const editor = captureLocalEditor();
      const before = await session.read();
      if (before.state !== 'ready' || before.provider?.kind !== 'scene-provider' || before.source?.token !== token)
        throw Error('対象が更新されています。キャプションを選び直してください。');
      // Enforce the same total validation budget before allocating the selected body.
      if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > content.limits.maxFileBytes)
        throw Error('メディアを含む合計がこの検証の上限を超えています。');
      assertValidationBodyAllocation(before.provider,content.policy,file.size);
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.length !== file.size) throw Error('選択したメディアの大きさが一致しません。');
      const media = await content.prepareImage({ label: file.name, bytes });
      try { const result = await ready(await session.edit(token, { kind: 'createAttachment', ...target, media, altText: '' }, editor));
        content.releasePreparedImages(); return result;
      } catch (error) { if ((await session.read()).state === 'ready') content.releasePreparedImages(); throw error; }
      }, true);
    };
    // Both UI compositions share the same command, profile and publication boundary.
    const commitCommand = (token: string, input: MetadataEdit | (() => MetadataEdit)) => execute(async () => {
      editable(); const editor = captureLocalEditor();
      const command = typeof input === 'function' ? input() : input;
      if (command.kind === 'createMaterial' || command.kind === 'editMaterial') {
        const current = command.kind === 'editMaterial' ? project?.materialData?.records[command.overrideId] : undefined;
        const routing = command.kind === 'createMaterial' ? command.routing : current?.routing.kind === 'value' ? current.routing.value : null;
        const compositing = command.compositing ?? (current?.compositing.kind === 'value' ? current.compositing.value : null);
        const scene = project && resolveScene(project.state, project.resources, command.sceneId);
        const visible = new Set(scene?.kind === 'ready' ? scene.composition.assets.map(a => a.projection.bindingId) : []);
        const slots = project?.modelVersions?.flatMap(v => visible.has(v.projection.bindingId) && isSavedMesh(v.closure) ? validationMaterialSlots(v.closure) : []) ?? [];
        const slot = slots.find(s => same(s.target as unknown as JsonObject, routing?.target as JsonObject | undefined));
        if (!slot || !compositing) throw Error('設定するモデルと材質を確認してください。');
        const issue = validationMaterialIssue(slot, { appearance: command.appearance ?? (current?.appearance.kind === 'value' ? current.appearance.value : undefined), compositing } as MaterialIntent, project?.semanticProfile);
        if (issue) throw Error(issue);
      }
      if (command.kind === 'resolveMaterialIntent' || command.kind === 'resolveMaterialDuplicates') {
        const before = await session.read();
        if (before.state !== 'ready' || before.provider?.kind !== 'scene-provider' || before.source?.token !== token) throw Error('材質が更新されています。選び直してください。');
        const selected = (()=>{try{return selectedMaterialResolution(before.provider, command, limits);}catch(error){
          if(error instanceof Error&&'code' in error&&error.code==='material-unsupported')throw Error('選択した見え方は、このモデルでは使用できません。別の設定を選択してください。');
          throw error;
        }})();
        const versions = await validationModelVersions(before.provider);
        const scene = resolveScene(before.provider.state, before.provider.resources, command.sceneId);
        const visible = new Set(scene.kind === 'ready' ? scene.composition.assets.map(a => a.projection.bindingId) : []);
        const slots = versions.flatMap(v => visible.has(v.projection.bindingId) && isSavedMesh(v.closure) ? validationMaterialSlots(v.closure) : []);
        const slot = slots.find(s => same(s.target as unknown as JsonObject, selected.routing.target));
        if (!slot) throw Error('設定するモデルと材質を確認してください。');
        for (const [id,intent] of selected.intents) {
          if(command.kind==='resolveMaterialDuplicates'&&id!==command.overrideId)continue;
          const issue = validationMaterialIssue(slot, intent, before.provider.semanticProfile); if (issue) throw Error(issue);
        }
      }
      const display = await ready(await measure('host.edit', () => session.edit(token, command, editor)));
      return { display, read: last };
    }, true);
    const dispatch = async (token: string, command: MetadataEdit) => (await commitCommand(token, command)).read;
    gsProxy=createGsProxyWorkflow(content,async()=>{editable();const r=await session.read();if(r.state!=='ready'||!r.provider)throw Error('更新を完了してください。');return r.provider;},(token,command,editor)=>execute(async()=>{editable();return ready(await session.edit(token,command,editor));},true),captureLocalEditor);
    const authority: ProjectAuthority = {
      prepareGsProxy: gsProxy.prepare, commitGsProxy: gsProxy.commit, cancelGsProxy: gsProxy.cancel,
      storage: 'saved-development', writeScope: 'caption-text',
      capabilities: { pins: true, membership: true, color: true, views: true, media: true, materials: true, sceneAuthoring: true, placement: true, transform: true },
      get readOnly() { return closed || fs.mutationAuthority.accessState !== 'editable'; },
      read: () => { if (restoreRetired || !project) throw Error('再開用データの表示が未完了です。'); return project; },
      status: () => ({ kind: busy ? 'checking' : failure || connection?.restorePending || restoreRetired || restoreDisplayPending || receiveDisplayPending || unfinishedReceive() || last.state !== 'ready' ? 'failed' : 'idle',
        retryable: !(connection?.restorePending || restoreRetired || restoreDisplayPending),
        error: restoreFailure || failure || (connection?.restorePending || restoreRetired || restoreDisplayPending ? 'バックアップの復元が未完了です。' : '') || (receiveDisplayPending ? receiveFailure : '') || (unfinishedReceive() ? '「更新ファイル」の中断した受信を確認してください。' : '更新が未完了です。') }),
      authorScene: (token, command) => execute(async () => { editable(); const editor = captureLocalEditor(); return ready(await session.edit(token, command, editor)); }, true),
      reparentPin: (token, command) => execute(async () => { editable(); const editor = captureLocalEditor(); return ready(await session.edit(token, command, editor)); }, true),
      captionDeletionImpact: (token, id) => { if (last.provider?.kind !== 'scene-provider' || token !== last.provider.token) throw Error('内容が更新されています。'); return captionDeletionImpact(last.provider, id, limits); },
      deleteCaption: (token, command) => execute(async () => { editable(); const editor = captureLocalEditor(); return ready(await session.edit(token, command, editor)); }, true),
      assetDeletionImpact: (token, id) => { if (last.provider?.kind !== 'scene-provider' || token !== last.provider.token) throw Error('内容が更新されています。'); return assetDeletionImpact(last.provider, id, limits); },
      deleteAsset: (token, command) => execute(async () => { editable(); const editor = captureLocalEditor(); return ready(await session.edit(token, command, editor)); }, true),
      addMediaFile,
      addModelFile: (token, input: ModelFileAddition) => {
        const target = { sceneId: input.sceneId, assetId: input.assetId }, selected = input.file;
        const file = { name: selected.name, size: selected.size, blob: selected.blob?.slice(), arrayBuffer: selected.arrayBuffer.bind(selected) };
        return execute(async () => {
          editable(); const editor = captureLocalEditor(); const before = await session.read();
          if (before.state !== 'ready' || before.source?.token !== token || before.provider?.kind !== 'scene-provider')
            throw Error('対象が更新されています。シーンを選び直してください。');
          const view = authority.read(), scene = resolveScene(view.state, view.resources, target.sceneId);
          if (scene.kind !== 'ready') throw Error('追加先のシーンを確認してください。');
          const edges = Object.values(view.state.assetMemberships).filter(e => e.sceneId === target.sceneId);
          if (edges.some(e => e.lifecycle.kind !== 'value' || e.orderKey.kind !== 'value')) throw Error('モデル一覧の未解決の状態を確認してください。');
          const orders = edges.filter(e => e.lifecycle.kind === 'value' && e.lifecycle.value.state === 'active')
            .map(e => (e.orderKey as { value: string }).value).sort();
          const orderKey = orderBetween(orders.at(-1) ?? null, null);
          if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > content.policy.gs.maxFileBytes || !file.blob&&file.size>content.limits.maxFileBytes)
            throw Error('モデルを含む合計がこの検証の上限を超えています。');
          assertValidationBodyAllocation(before.provider,content.policy,file.size);
          const input = file.blob ? await validationModelFile({label:file.name,file:file.blob},content.policy) : {label:file.name,bytes:new Uint8Array(await file.arrayBuffer())};
          if ((input.file ? input.file.size : input.bytes.length) !== file.size) throw Error('選択したモデルの大きさが一致しません。');
          const records = await content.prepareModel(input, target.assetId);
          try {
            const result = await ready(await session.edit(token, { kind: records.representation.role==='gsPrimary' ? 'addGsAsset' : 'addAsset', sceneId: target.sceneId, ...records,
              membership: { id: `sam_${newId()}`, sceneId: target.sceneId, assetId: target.assetId, orderKey,
                lifecycle: { state: 'active', reason: 'initial', eventId: `evt_${newId()}` } } }, editor));
            content.releasePreparedModels(); return result;
          } catch (error) { if ((await session.read()).state === 'ready') content.releasePreparedModels(); throw error; }
        }, true);
      },
      replaceModelFile: (token, input: ModelFileReplacement) => {
        const target = { sceneId: input.sceneId, assetId: input.assetId, expectedBindingId: input.expectedBindingId, ...(input.scope ? { scope: input.scope } : {}) }, selected = input.file;
        const file = { name: selected.name, size: selected.size, blob: selected.blob && captureGsBlob(selected.blob), arrayBuffer: selected.arrayBuffer.bind(selected) };
        return execute(async () => {
          editable(); const editor = captureLocalEditor(); const before = await session.read();
          if (before.state !== 'ready' || before.source?.token !== token || before.provider?.kind !== 'scene-provider')
            throw Error('対象が更新されています。差し替えるモデルを確認してください。');
          const versions = await validationModelVersions(before.provider);
          const source = versions.find(v => v.assetId === target.assetId && v.projection.bindingId === target.expectedBindingId)?.closure;
          const view = authority.read(), scene = resolveScene(view.state, view.resources, target.sceneId);
          if (!source || !(isSavedMesh(source) || isOrdinaryPoint(source) || isOrdinaryGs(source)) || scene.kind !== 'ready' || !scene.composition.assets.some(a => a.assetId === target.assetId && a.projection.bindingId === target.expectedBindingId))
            throw Error('差し替えるモデルを確認してください。');
          const gs = isOrdinaryGs(source), point = isOrdinaryPoint(source);
          if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > (gs && file.blob ? content.policy.gs.maxFileBytes : content.limits.maxFileBytes) || file.blob && file.blob.size !== file.size)
            throw Error('モデルを含む合計がこの検証の上限を超えています。');
          assertValidationBodyAllocation(before.provider,content.policy,file.size);
          const chosen = file.blob ? await validationModelFile({ label: file.name, file: file.blob }, content.policy) : { label: file.name, bytes: new Uint8Array(await file.arrayBuffer()) };
          if (chosen.bytes && chosen.bytes.length !== file.size) throw Error('選択したモデルの大きさが一致しません。');
          if (!gs && !point && chosen.bytes && !(chosen.bytes.length>=4&&new DataView(chosen.bytes.buffer,chosen.bytes.byteOffset,chosen.bytes.byteLength).getUint32(0,true)===0x46546c67)&&!classifyMeshSource(chosen.bytes)) throw Error('差し替えには面を持つ3Dモデルを選択してください。');
          const prepared = await content.prepareModel(chosen, target.assetId, gs ? { representationToAsset: source.representation.representationToAsset as unknown as JsonObject } : undefined);
          try {
            if (prepared.representation.role !== (gs ? 'gsPrimary' : point ? 'pointPrimary' : 'meshPrimary') ||
              (gs || point) && !same(prepared.representation.formatProfile, source.representation.formatProfile))
              throw Error(gs ? '差し替えにはGSファイルを選択してください。' : point ? '差し替えには同じ形式のXYZ・RGB点群を選択してください。' : '差し替えには面を持つ3Dモデルを選択してください。');
            const binding = await sealValidationRecord('asset-binding-revision', { id: prepared.binding.id!, assetId: target.assetId,
              assetRevisionId: prepared.revision.id!, parentBindingId: source.binding.id, method: 'manual', assetToProject: source.binding.assetToProject as unknown as JsonObject });
            const result = await ready(await session.edit(token, { kind: 'replaceAssetModel', ...target,
              revision: prepared.revision, representation: prepared.representation, binding }, editor));
            content.releasePreparedModels(); return result;
          } catch (error) { if ((await session.read()).state === 'ready') content.releasePreparedModels(); throw error; }
        }, true);
      },
      transformModel: (token, input: ModelPlacementCommand) => {
        const captured = cloneCanonicalValue(input as unknown as JsonObject, limits) as unknown as ModelPlacementCommand;
        return execute(async () => {
          editable(); const editor = captureLocalEditor(); const before = await session.read();
          if (before.state !== 'ready' || before.source?.token !== token || before.provider?.kind !== 'scene-provider')
            throw Error('モデルが更新されています。配置の入力を保持しています。');
          const versions = await validationModelVersions(before.provider);
          const source = versions.find(v => v.assetId === captured.assetId && v.projection.bindingId === captured.expectedBindingId)?.closure;
          const selected = resolveScene(before.provider.state, before.provider.resources, captured.sceneId);
          if (!source || !isSavedModel(source) || selected.kind !== 'ready' ||
              !selected.composition.assets.some(asset => asset.assetId === captured.assetId && asset.projection.bindingId === captured.expectedBindingId))
            throw Error('配置するモデルを確認してください。');
          const binding = await sealValidationRecord('asset-binding-revision', { id: captured.bindingId, assetId: captured.assetId,
            assetRevisionId: source.revision.id, parentBindingId: source.binding.id, method: captured.fitReference ? 'bounds' : 'manual',
            assetToProject: captured.placement as unknown as JsonObject });
          return ready(await session.edit(token, captured.fitReference ? { kind: 'fitAssetBounds', ...(captured.scope ? { scope: captured.scope } : {}), sceneId: captured.sceneId, assetId: captured.assetId,
            expectedBindingId: captured.expectedBindingId, binding, referenceAssetId: captured.fitReference.assetId, expectedReferenceBindingId: captured.fitReference.bindingId } :
            { kind: 'transformAsset', ...(captured.scope ? { scope: captured.scope } : {}), sceneId: captured.sceneId, assetId: captured.assetId, expectedBindingId: captured.expectedBindingId, binding }, editor));
        }, true);
      },
      retry: () => execute(async () => { editable(true); return resume(); }),
      nativeConversionRecovery: {sourceRequired: () => nativeSpatialConversionSourceRequired(fs,options.store),
        reselect: file => execute(async () => {editable(true); return resume(file);})},
    };
    const emptyImport = () => !localInitial && last.state === 'empty' && !outputDiscoveryFailure && !unfinishedReceive() && !unfinishedOutput();
    const host: SavedWorkspaceHost = { authority, limits, read: () => last, hasPending: () => busy || !!connection?.restorePending || restoreRetired || restoreDisplayPending || receiveDisplayPending || unfinishedReceive() ||
      !emptyImport() && (!!failure || last.state !== 'ready'),
      refresh: () => execute(async () => { last = await session.read(); await reloadReceive(last); await projectView(last); return last; }),
      resolve: async (token, command) => (await commitCommand(token, command)).display,
      dispose: async () => { await dispose(); content.releasePreparedImages(); content.releasePreparedModels(); prepareDisplay = undefined; } };
    if (opening) opening.claimLease = () => { if (closed) throw Error('画面を閉じました。'); ownsLease = true; };
    else ownsLease = true;
    // The receiver has already inspected these jobs and this publication. Handoff reads no files.
    const imported = importObserver && incoming ? { token: incoming.source.token, proof: json(incoming.source.proof), heads: [...incoming.source.heads] } : undefined;
    const matchesImport = () => !!importObserver && !!imported && !closed && lease.holdsWriteLock && !host.hasPending() &&
      !outputDiscoveryFailure && !unfinishedOutput() &&
      last.state === 'ready' && last.source?.token === imported.token && json(last.source.proof) === imported.proof &&
      same([...last.source.heads], imported.heads) && receiveJobs.some(job => job.id === last.publication && job.state === 'completed');
    if (importObserver && !matchesImport()) endImportPreview(true);
    const takeImportReading = (value: ProjectCaptionText): ResumeReading | null => {
      try {
        if (value !== importText || !matchesImport()) return null;
        const actual = validatedResumeReading(last, run);
        return actual?.sceneId === value.sceneId ? actual : null;
      } catch { return null; } finally { endImportPreview(false); }
    };
    return { ...host, ...(importObserver ? { takeImportReading } : {}), dispatch, editorSettings, get content() { return content; }, workspaceFiles, workspaceOutput, backupRestore, sceneAppend, display: () => restoreRetired ? undefined : project,
      conversionReportAvailable: async () => {
        // Backup restores do not carry the originating device's conversion report.
        if (connection?.generationId != null && !localInitial && !connection.restorePending &&
          !restoreRetired && !restoreDisplayPending && last.state === 'ready') return false;
        return await hasLociMyuConversion(fs, false) || await hasFrozenV1MaterialReport(fs);
      },
      conversionReport: () => execute(async () => await readLociMyuConversionReport(fs, options.fileLimits, `prj_${run}`, options.decode, options.jpeg, options.photo) ??
        await readFrozenV1MaterialReport(fs, options.fileLimits, `prj_${run}`, options.decode, options.jpeg, options.photo), true),
      get accessDetail() { return options.mode === 'view' ? '閲覧専用です。' : lease.accessDetail; },
      setDisplayPreparation(callback: (next: ProjectDisplay) => Promise<void>) {
      if (closed || prepareDisplay) throw Error('モデル表示の接続を確認してください。');
      prepareDisplay = callback; return () => { if (prepareDisplay === callback) prepareDisplay = undefined; };
    } };
  } catch (error) { withdrawReading?.(); await dispose(); throw error; }
}
