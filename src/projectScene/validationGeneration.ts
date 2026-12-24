import type { ProjectWorkspaceFS } from '../platform/fs';
import { openWorkspaceGeneration } from '../projectMetadata/generationScope';
import { BackupRestoreJob, type RestoreDatabasePorts } from '../projectPackage/backupRestoreJob';
import { readRestoreControls, restoreEqual, assertOriginalTextWorkspace } from '../projectPackage/restoreControls';
import { validationProjectService } from '../projectFiles/creation';
import { validationMetadataLimits as limits } from '../projectFiles/validation';
import type { MetadataSessionRead, ValidationHostOptions } from './validationHost';
import { readOutputArtifacts } from '../platform/outputArtifactLock';

type Options = Pick<ValidationHostOptions, 'run' | 'openStorage' | 'generations' | 'store' | 'fileLimits' | 'filePolicy' | 'decode' | 'jpeg' | 'photo' | 'mediaDecoders' | 'timing' | 'packageLocks'>;
export function validationGenerationDatabases(options: Pick<Options, 'run' | 'openStorage' | 'generations'>): RestoreDatabasePorts {
  // Original-only injected hosts cannot activate or invent a dedicated database.
  return options.generations?.(options.run) ?? { listGenerations: async () => [], open: (id, create) => {
    if (id !== null) throw Error('復元用の保存領域に接続できません。元のデータは保持しています。');
    return options.openStorage(create);
  } };
}

export function validationGenerationService(scope: Pick<Awaited<ReturnType<typeof openWorkspaceGeneration>>, 'fs' | 'factory' | 'check'>,
  options: Pick<Options, 'store' | 'fileLimits' | 'filePolicy' | 'decode' | 'jpeg' | 'photo' | 'mediaDecoders' | 'timing' | 'packageLocks'>) {
  return { fs: scope.fs, factory: scope.factory, store: options.store,
    readOutputArtifacts: <T>(action: () => Promise<T>) => readOutputArtifacts(options.packageLocks ?? null, action),
    ...validationProjectService(scope.fs, scope.factory, options.store, options.filePolicy ?? options.fileLimits, options.decode, scope.check, options.jpeg, options.photo,options.mediaDecoders, options.timing) };
}

/** A generation-bound recovery action, without exposing its storage or Session. */
export function openValidationLocalEditRecovery(root: ProjectWorkspaceFS, options: Options) {
  return BackupRestoreJob.openUnwrittenLocalEdit(root, limits, validationGenerationDatabases(options),
    scope => validationGenerationService(scope, options),
    options.timing && ((stage, ms) => options.timing!(`recovery.local.${stage}`, ms)));
}

/** Inspect first-only controls before an original DB opener can be reached. No Session is fabricated. */
export async function inspectValidationFirstBackup(root: ProjectWorkspaceFS, options: Options) {
  const controls = await readRestoreControls(root, limits, 'detect');
  if (controls.selection || !controls.jobs.some(job => job.prepared?.schema === 'lociview-local-restore-prepared-2')) return;
  const owner = controls.pending ?? controls.jobs.find(job => job.prepared?.schema === 'lociview-local-restore-prepared-2')!;
  if (owner.prepared?.schema !== 'lociview-local-restore-prepared-2') throw Error('復元記録の出自を確認できません。');
  if (owner.prepared.backup.proof.identity.projectId !== `prj_${options.run}`) throw Error('復元記録と保存場所のプロジェクトが一致しません。');
  const databases = validationGenerationDatabases(options), absence = await BackupRestoreJob.observeAbsence(root, limits, databases, owner.prepared.backup.proof, controls.pending?.id);
  if (controls.pending && !restoreEqual(absence, owner.prepared.absence)) throw Error('復元先の状態が変わりました。記録は保持しています。');
  return { controls, owner };
}

/** Presentation only. Retry and cancellation always open the current controls again. */
export function restoreAvailability(current: Awaited<ReturnType<typeof readRestoreControls>>) {
  const handoff = !!current.tail && !current.jobs.find(j => j.id === current.tail!.jobId)?.result;
  return { restorePending: !!current.pending || handoff, cancellable: !!current.pending,
    retryable: handoff || (!!current.pending?.start && current.pending.indexed) };
}

/** Host and catalog resolve exactly the same FS/DB generation. Never recreate an existing database. */
export async function openValidationGeneration(root: ProjectWorkspaceFS, options: Options, create = false,
  diagnostics?: { firstOpening?: typeof BackupRestoreJob.openSelected; initialHost?: (read: MetadataSessionRead, current: () => boolean, emptyPackages: boolean) => void; observeRead?: (read: MetadataSessionRead) => void; observeMetadataRead?: (read: MetadataSessionRead) => void; context?: 'catalog' | 'host' }) {
  const databases = validationGenerationDatabases(options);
  let service: ReturnType<typeof validationGenerationService> | undefined;
  let openingRead: { read: MetadataSessionRead; current: () => boolean; emptyPackagePaths?: ReadonlySet<string> } | undefined;
  // First opening performs its own complete reconciliation against the bound
  // selection. The generic pre-check is only needed for unbound callers.
  if (!diagnostics?.firstOpening) {
    const controls = await readRestoreControls(root, limits);
    if (!controls.selection && controls.jobs.some(job => job.prepared?.schema === 'lociview-local-restore-prepared-2'))
      throw Error('バックアップの初回復元を再開してください。');
    if (!options.generations && controls.jobs.length) throw Error('復元用の保存領域に接続できません。');
  } else if (create || !options.generations || !diagnostics.initialHost || diagnostics.context === 'catalog') {
    throw Error('復元先を確認できません。再度開いてください。');
  }
  const scope = create ? await openWorkspaceGeneration(root, { generationId: null, allowCreate: true, auditReadOperations: true,
    ...(diagnostics?.context !== 'catalog' ? { ordinaryTextCommit: () => true,
      assertOriginalTextWritable: () => assertOriginalTextWorkspace(root, limits) } : {}),
    assertSelected: async () => { const current = await readRestoreControls(root, limits);
      if (current.selection) throw Error('プロジェクトの作成先が変わりました。'); },
    assertOriginalWritable: () => assertOriginalTextWorkspace(root, limits, () => {
      throw Error('プロジェクトの作成先が変わりました。');
    }) }, databases.open) :
    await (diagnostics?.firstOpening ?? BackupRestoreJob.openSelected.bind(BackupRestoreJob))(root, limits, databases, selected => service = validationGenerationService(selected, options), {
      ordinarySession: diagnostics?.context !== 'catalog',
      reopenTextRecovery: true,
      observeCatalogRead: diagnostics?.observeRead,
      initialHost: diagnostics?.context !== 'catalog' && diagnostics?.initialHost ? (read, current, emptyPackagePaths) => { openingRead = { read, current, emptyPackagePaths }; } : undefined,
      observeMetadataRead: diagnostics?.context !== 'catalog' ? diagnostics?.observeMetadataRead : undefined,
      timing: options.timing && ((stage, ms) => options.timing!(`${diagnostics?.context ?? 'host'}.destination.${stage}`, ms)),
    });
  try {
    service ??= validationGenerationService(scope, options);
    const emptyPaths = diagnostics?.firstOpening && openingRead?.emptyPackagePaths;
    const latest = emptyPaths
      ? await readOutputArtifacts(options.packageLocks ?? null, () => readRestoreControls(root, limits, false, 'inspection'))
      : await readRestoreControls(root, limits, false, diagnostics?.firstOpening ? 'inspection' : 'strict');
    const availability = restoreAvailability(latest);
    const requireStrictChecks = 'requireStrictChecks' in scope ? scope.requireStrictChecks as () => void : undefined;
    const sameSelection = 'selection' in scope && restoreEqual(scope.selection, latest.selection) &&
      latest.tail?.jobId === scope.generationId && root.mutationAuthority.accessState !== 'lock-lost';
    if (diagnostics?.firstOpening) {
      root.mutationAuthority.assertEditable();
      if (availability.restorePending || !sameSelection) throw Error('復元先が変わりました。再度開いてください。');
    }
    if (availability.restorePending) requireStrictChecks?.();
    else if (openingRead && sameSelection) {
      const files = emptyPaths && latest.jobs.find(job => job.id === scope.generationId)?.destinationFiles;
      const empty = !!files && files.length === emptyPaths.size && files.every(path => emptyPaths.has(path));
      diagnostics?.initialHost?.(openingRead.read, openingRead.current, empty);
    }
    return { ...scope, service, requireStrictChecks, ...availability };
  } catch (error) { await scope.dispose(); throw error; }
}
