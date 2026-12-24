import type { ProjectWorkspaceFS, WorkspaceReadableFile } from '../platform/fs';
import { checkedProof, fail, type MetadataLimits, type MetadataProof } from '../projectMetadata/format';
import { json, readReceipt, readSizedReceiptSnapshot, runBoundedWorkers, technicalId, writeReceipt } from '../projectMetadata/persistence';
import { checkRemoteHeads } from '../projectMetadata/remote';
import { PACKAGE_LIMITS as L, type EvidenceRef } from './contract';
import { packageByteHash } from './manifest';

export type RestoreCurrent = { generationId: string | null; publicationId: string; publication: EvidenceRef;
  source: { proof: MetadataProof; heads: string[]; token: string }; bases: EvidenceRef };
export type AbsentSnapshot = { originalPaths: []; originalDatabase: false; selection: null;
  terminalJobs: { jobId: string; prepared: EvidenceRef; start: EvidenceRef | null;
    terminal: { kind: 'abandoned' | 'cancelled'; evidence: EvidenceRef }; dbOpened: EvidenceRef | null;
    retainedPaths: string[]; generationDatabase: boolean }[] };
type RestoreDescriptor = { jobId: string;
  archive: EvidenceRef; manifest: EvidenceRef; metadata: EvidenceRef; protectedInventory: EvidenceRef;
  exchangeBases: EvidenceRef; baseEvidence: EvidenceRef[] };
export type RestoreBackup = { proof: MetadataProof; heads: string[] };
export type RestorePrepared = RestoreDescriptor & ({ schema: 'lociview-local-restore-prepared-1' } |
  { schema: 'lociview-local-restore-prepared-2'; backup: RestoreBackup; absence: AbsentSnapshot });
export type RestoreStart = { jobId: string; prepared: EvidenceRef } & (
  { schema: 'lociview-local-restore-start-1'; previousSelection: EvidenceRef | null; current: RestoreCurrent } |
  { schema: 'lociview-local-restore-start-2'; previousSelection: null; current: { kind: 'absent'; retained: EvidenceRef }; backup: RestoreBackup });
export const restoreBackupProof = (start: RestoreStart) => start.schema === 'lociview-local-restore-start-2' ? start.backup.proof : start.current.source.proof;
export type GenerationSelection = { schema: 'lociview-local-generation-selection-1'; previous: EvidenceRef | null;
  jobId: string; start: EvidenceRef; destination: { journal: EvidenceRef; publication: EvidenceRef; baseBinding: EvidenceRef } };
export type RestoreResult = { schema: 'lociview-local-restore-result-1'; jobId: string; start: EvidenceRef;
  detail: { kind: 'selected'; selection: EvidenceRef } | { kind: 'cancelled'; stage: 'beforeSelection' | 'beforeInitializationWithoutIndex' } };
export type RestoreControlJob = { id: string; prepared: RestorePrepared | null; start: RestoreStart | null;
  indexed: boolean; dbOpened: boolean; result: RestoreResult | null; abandoned: boolean; destinationFiles: string[] };

const restoreByteLength = (value: unknown) => new TextEncoder().encode(json(value)).length;
export const restoreRef = (value: unknown): EvidenceRef => {
  const bytes = new TextEncoder().encode(json(value)); return { sha256: packageByteHash(bytes), byteLength: bytes.length };
};
export const restoreEqual = (a: unknown, b: unknown) => json(a) === json(b);
export function restoreRoot(fs: ProjectWorkspaceFS) {
  const root = fs.projectRoot;
  if (root !== null && (!root || root.includes('\\') || root.includes('\0') || root.split('/').some(p => !p || p === '.' || p === '..') ||
    /(^|\/)v2\/(generations|local-restore)(\/|$)/.test(root))) fail('restore-logical-root');
  return root ? `${root}/` : '';
}
export const restoreJobPath = (fs: ProjectWorkspaceFS, id: string, name: string) =>
  `${restoreRoot(fs)}v2/local-restore/jobs/${technicalId(id)}/${name}`;
export function restoreLimits(limits: MetadataLimits): MetadataLimits {
  return { ...limits, maxTotalBytes: Math.min(limits.maxTotalBytes, L.controlBytes), maxDepth: Math.min(limits.maxDepth, L.maxDepth),
    maxNodes: Math.min(limits.maxNodes, L.maxNodes), maxStringScalars: Math.min(limits.maxStringScalars, L.maxStringScalars) };
}
/** Existing local package working-space limit; size metadata only, never load retained bodies. */
export async function reserveRestoreControls(fs: ProjectWorkspaceFS, controls: readonly unknown[], additionalEntries: number, archiveBytes = 0,
  expectedPaths?: ReadonlySet<string>) {
  const root = restoreRoot(fs), prefix = `${root}v2/local-restore/`, paths = await fs.list(root);
  if (expectedPaths && (paths.length !== expectedPaths.size || new Set(paths).size !== paths.length ||
    paths.some(path => !expectedPaths.has(path)))) fail('restore-confirmation-stale');
  const local = paths.filter(p => p.startsWith(prefix) || p.startsWith(`${root}v2/generations/`));
  if (paths.length + additionalEntries > L.entryCount || local.length + additionalEntries > L.entryCount) fail('restore-entry-budget');
  let retained = 0, controlBytes = 0;
  for (let at = 0; at < paths.length; at += 4) {
    const opened = await Promise.allSettled(paths.slice(at, at + 4).map(async path => {
      if (!path.startsWith(root)) fail('restore-space-path');
      const file = await fs.readStream(path);
      if (!file || !Number.isSafeInteger(file.size) || file.size < 0) return fail('restore-space-read');
      return { path, size: file.size };
    }));
    for (const result of opened) {
      if (result.status === 'rejected') throw result.reason;
      const { path, size } = result.value;
      retained += size;
      if (path.startsWith(prefix) && path.endsWith('.json')) controlBytes += size;
      if (retained > 2_147_483_648 - 16_777_216) fail('restore-space-budget');
    }
  }
  const lengths = controls.map(restoreByteLength);
  const added = lengths.reduce((sum, length) => sum + length, 0);
  if (lengths.some(length => length > L.controlBytes) || controlBytes + added > L.controlsBytes) fail('restore-control-budget');
  if (retained + archiveBytes + added > 2_147_483_648 - 16_777_216) fail('restore-space-budget');
}
export async function writeRestoreControl(fs: ProjectWorkspaceFS, path: string, value: unknown, limits: MetadataLimits,
  expectedPaths?: ReadonlySet<string>) {
  const prior = await fs.readStream(path);
  if (prior && expectedPaths) fail('restore-confirmation-stale');
  if (!prior) await reserveRestoreControls(fs, [value], 1, 0, expectedPaths);
  await writeReceipt(fs, path, value, restoreLimits(limits));
}
function shape(value: any, keys: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== keys) fail('restore-control-shape');
}
function reference(value: EvidenceRef, max: number = L.controlBytes) {
  shape(value, 'byteLength,sha256');
  if (typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256) || !Number.isSafeInteger(value.byteLength) ||
    value.byteLength <= 0 || value.byteLength > max) fail('restore-reference');
}
export function checkRestoreCurrent(value: RestoreCurrent, limits: MetadataLimits) {
  shape(value, 'bases,generationId,publication,publicationId,source');
  if (value.generationId !== null) technicalId(value.generationId);
  technicalId(value.publicationId); reference(value.publication); reference(value.bases, L.controlsBytes);
  shape(value.source, 'heads,proof,token'); checkedProof(value.source.proof, limits); checkRemoteHeads(value.source.heads);
  if (value.source.heads.length > L.heads || value.source.token !== `${value.source.proof.envelope.adapterFormatVersion}:${value.source.proof.envelope.lineageProof.rootChangeHash}:${value.source.heads.join(',')}`)
    fail('restore-current-source');
}
function backup(value: RestoreBackup, limits: MetadataLimits) {
  shape(value, 'heads,proof'); checkedProof(value.proof, limits); checkRemoteHeads(value.heads);
  if (value.heads.length > L.heads) fail('restore-backup-heads');
}
function absentSnapshot(value: AbsentSnapshot) {
  shape(value, 'originalDatabase,originalPaths,selection,terminalJobs');
  if (value.originalDatabase !== false || value.selection !== null || !Array.isArray(value.originalPaths) || value.originalPaths.length ||
    !Array.isArray(value.terminalJobs) || value.terminalJobs.length > L.entryCount) fail('restore-absence');
  let prior = '';
  for (const job of value.terminalJobs) {
    shape(job, 'dbOpened,generationDatabase,jobId,prepared,retainedPaths,start,terminal'); technicalId(job.jobId);
    if (job.jobId <= prior || typeof job.generationDatabase !== 'boolean') fail('restore-absence'); prior = job.jobId;
    reference(job.prepared); if (job.start !== null) reference(job.start); if (job.dbOpened !== null) reference(job.dbOpened);
    shape(job.terminal, 'evidence,kind'); reference(job.terminal.evidence);
    if (job.terminal.kind !== 'abandoned' && job.terminal.kind !== 'cancelled' || !Array.isArray(job.retainedPaths) || job.retainedPaths.length > L.entryCount) fail('restore-absence');
    let pathPrior = '';
    for (const path of job.retainedPaths) {
      if (typeof path !== 'string' || path <= pathPrior || path.includes('\\') || path.includes('\0') || path.split('/').some(p => !p || p === '.' || p === '..') ||
        !path.startsWith(`v2/local-restore/jobs/${job.jobId}/`) && path !== `v2/local-restore/index/${job.jobId}.json` && !path.startsWith(`v2/generations/${job.jobId}/`)) fail('restore-absence-path');
      pathPrior = path;
    }
  }
}
function prepared(value: RestorePrepared, id: string, limits: MetadataLimits) {
  const first = value?.schema === 'lociview-local-restore-prepared-2';
  shape(value, first ? 'absence,archive,backup,baseEvidence,exchangeBases,jobId,manifest,metadata,protectedInventory,schema' : 'archive,baseEvidence,exchangeBases,jobId,manifest,metadata,protectedInventory,schema');
  if (!first && value.schema !== 'lociview-local-restore-prepared-1' || value.jobId !== id) fail('restore-prepared');
  if (value.schema === 'lociview-local-restore-prepared-2') { backup(value.backup, limits); absentSnapshot(value.absence); }
  reference(value.archive, L.archiveBytes); reference(value.manifest); reference(value.metadata, L.sourceBytes);
  reference(value.exchangeBases); reference(value.protectedInventory);
  if (!Array.isArray(value.baseEvidence) || value.baseEvidence.length > L.baseEvidenceCount) fail('restore-evidence-budget');
  let total = 0, prior = '';
  for (const ref of value.baseEvidence) {
    reference(ref, L.sourceBytes); total += ref.byteLength;
    if (ref.sha256 <= prior || total > L.baseEvidenceBytes) fail('restore-evidence-budget'); prior = ref.sha256;
  }
}

type ControlMode = 'strict' | 'ordinary-selected' | 'inspection';
export function readRestoreControls(fs: ProjectWorkspaceFS, limits: MetadataLimits, readFirstPrepared: boolean | 'detect' = false,
  mode: ControlMode = 'strict', additionalEntries = 0) {
  return inspectControls(fs, limits, readFirstPrepared, mode, additionalEntries);
}

function generationOwner(prefix: string, path: string) {
  if (!path.startsWith(prefix)) return fail('restore-generation-path');
  const match = /^([0-9a-f]{32})\/(.+)$/.exec(path.slice(prefix.length));
  if (!match || path.includes('\\') || path.includes('\0') || path.split('/').some(p => !p || p === '.' || p === '..'))
    return fail('restore-orphan-generation');
  return match[1]!;
}

/** Only the full opening audit can bind this reader. No File, writer or
 * reservation survives the audit. The next write and lease exit recheck all controls. */
export function bindManualSelection(fs: ProjectWorkspaceFS, limits: MetadataLimits, state: Awaited<ReturnType<typeof readRestoreControls>>) {
  const { tail, selection } = state;
  if (!tail || !selection || tail.previous || state.pending || state.jobs.length !== 1 ||
      state.jobs[0]?.result?.detail.kind !== 'selected') return;
  const id = tail.jobId, root = restoreRoot(fs), prefix = root + 'v2/local-restore/', generations = root + 'v2/generations/';
  const selected = prefix + 'selections/' + selection.sha256 + '.json';
  const expected = new Set([selected, prefix + 'index/' + id + '.json',
    ...['input.zip', 'prepared.json', 'start.json', 'db-opened.json', 'result.json'].map(name => restoreJobPath(fs, id, name))]);
  const readLimits = restoreLimits(limits);
  return async () => {
    const paths = await fs.list(prefix);
    if (paths.length !== expected.size || new Set(paths).size !== paths.length || paths.some(path => !expected.has(path)))
      return fail('restore-generation-retired');
    const file = await fs.readStream(selected);
    if (!file || file.size !== selection.byteLength) return fail('restore-selection');
    const receipt = await readSizedReceiptSnapshot<GenerationSelection>(file, readLimits);
    if (!receipt || receipt.canonicalSize !== selection.byteLength || !restoreEqual(receipt.value, tail)) return fail('restore-selection');
    const files = await fs.list(generations);
    if (paths.length + files.length > L.entryCount || new Set(files).size !== files.length) return fail('restore-entry-budget');
    for (const path of files) if (generationOwner(generations, path) !== id) return fail('restore-orphan-generation');
    return files;
  };
}

// Only the full-root reader below may supply a listing. Never trust caller-provided paths.
async function inspectControls(fs: ProjectWorkspaceFS, limits: MetadataLimits, readFirstPrepared: boolean | 'detect',
  mode: ControlMode, additionalEntries: number, inventory?: string[]) {
  const prefix = `${restoreRoot(fs)}v2/local-restore/`, readLimits = restoreLimits(limits);
  const paths = inventory ? inventory.filter(path => path.startsWith(prefix)) : await fs.list(prefix);
  if (paths.length > L.entryCount || new Set(paths).size !== paths.length) fail('restore-control-budget');
  const byJob = new Map<string, Map<string, string>>(), selectionPaths: string[] = [], sizes = new Map<string, number>();
  const openedControls = mode !== 'strict' ? new Map<string, WorkspaceReadableFile>() : undefined;
  let controlBytes = 0, nodes = 0, work = 0;
  // Check the aggregate sizes before consuming any JSON, even when a normal
  // fence reads the same file snapshot. Never consume input.zip here.
  for (let at = 0; at < paths.length; at += 4) {
    const opened = await Promise.allSettled(paths.slice(at, at + 4).map(async path => {
      if (!path.startsWith(prefix)) return fail('restore-control-path');
      const local = path.slice(prefix.length), job = /^jobs\/([0-9a-f]{32})\/(input\.zip|prepared\.json|start\.json|db-opened\.json|result\.json|abandoned\.json)$/.exec(local),
        index = /^index\/([0-9a-f]{32})\.json$/.exec(local);
      if (!job && !index && !/^selections\/[0-9a-f]{64}\.json$/.test(local)) return fail('restore-control-path');
      return { path, job, index, file: await fs.readStream(path) };
    }));
    for (const result of opened) {
      if (result.status === 'rejected') throw result.reason;
      const { path, job, index, file } = result.value;
      if (job || index) {
        const id = (job ?? index)![1]!, files = byJob.get(id) ?? new Map<string, string>();
        files.set(job ? job[2]! : 'index', path); byJob.set(id, files);
      } else selectionPaths.push(path); // Namespace was checked before the open.
      if (!file || !Number.isSafeInteger(file.size) || file.size < 0 || file.size > (job?.[2] === 'input.zip' ? L.archiveBytes : readLimits.maxTotalBytes)) return fail('restore-control-size');
      sizes.set(path, file.size);
      if (job?.[2] !== 'input.zip') {
        controlBytes += file.size; if (controlBytes > L.controlsBytes) fail('restore-control-budget');
        openedControls?.set(path, file);
      }
    }
  }
  const parseAndVerifyControl = async <T>(path: string): Promise<T> => {
    const file = openedControls ? openedControls.get(path) ?? null : await fs.readStream(path);
    const receipt = await readSizedReceiptSnapshot<T>(file, readLimits);
    if (!receipt) return fail('restore-control-missing');
    if (receipt.canonicalSize !== sizes.get(path) || file?.size !== receipt.canonicalSize) fail('restore-control-changed');
    return receipt.value;
  };
  const prefetchPaths: string[] = [];
  for (const [, files] of byJob) {
    if (files.has('start.json')) {
      prefetchPaths.push(files.get('start.json')!);
      if (files.has('abandoned.json')) prefetchPaths.push(files.get('abandoned.json')!);
      if (files.has('prepared.json')) prefetchPaths.push(files.get('prepared.json')!);
      if (files.has('index')) prefetchPaths.push(files.get('index')!);
      if (files.has('db-opened.json')) prefetchPaths.push(files.get('db-opened.json')!);
      if (files.has('result.json')) prefetchPaths.push(files.get('result.json')!);
    } else {
      if (files.has('abandoned.json')) prefetchPaths.push(files.get('abandoned.json')!);
      if (readFirstPrepared === true && files.has('prepared.json')) prefetchPaths.push(files.get('prepared.json')!);
    }
  }
  prefetchPaths.push(...selectionPaths);
  const prefetched = new Map<string, { ok: true; value: unknown } | { ok: false; error: unknown }>();
  const generations = `${restoreRoot(fs)}v2/generations/`;
  const generationsDone: Promise<{ ok: true; files: string[] } | { ok: false; error: unknown }> =
    (inventory ? Promise.resolve(inventory.filter(path => path.startsWith(generations))) : fs.list(generations)).then(
    files => ({ ok: true as const, files }),
    error => ({ ok: false as const, error }),
  );
  const jobs: RestoreControlJob[] = [], jobMap = new Map<string, RestoreControlJob>(), chain: GenerationSelection[] = [];
  // All indexes are confined to this one fresh audit.
  const startRefs = new Map<string, EvidenceRef>();
  const selectedByJob = new Map<string, GenerationSelection>();
  let previous: EvidenceRef | null = null;
  let generationResult: Awaited<typeof generationsDone>;
  try {
    await runBoundedWorkers(prefetchPaths, 4, async path => {
      try { prefetched.set(path, { ok: true, value: await parseAndVerifyControl(path) }); }
      catch (error) { prefetched.set(path, { ok: false, error }); }
    });
    const read = async <T>(path: string): Promise<T> => {
      let value: T;
      const entry = prefetched.get(path);
      if (entry) {
        if (!entry.ok) throw entry.error;
        value = entry.value as T;
      } else value = await parseAndVerifyControl<T>(path);
      // Cumulative parsing/inspection budget, including all retained jobs.
      const pending: unknown[] = [value];
      while (pending.length) {
        const item = pending.pop(); if (++nodes > L.inspectionNodes || ++work > L.inspectionWork) fail('restore-inspection-budget');
        if (item && typeof item === 'object') for (const child of Object.values(item)) pending.push(child);
        else if (typeof item === 'string') { work += item.length; if (work > L.inspectionWork) fail('restore-inspection-budget'); }
      }
      return value;
    };
    for (const [id, files] of byJob) {
      const start = files.has('start.json') ? await read<RestoreStart>(files.get('start.json')!) : null;
      const abandoned = files.has('abandoned.json');
      if (abandoned && !restoreEqual(await read(files.get('abandoned.json')!), { schema: 'lociview-local-restore-abandoned-1', jobId: id, stage: 'beforeStart' })) fail('restore-abandoned');
      if (!start) {
        if (files.has('index') || files.has('db-opened.json') || files.has('result.json')) fail('restore-start-missing');
        // Pre-Start bytes may be torn; abandonment does not trust or overwrite them.
        let description: RestorePrepared | null = null;
        if (readFirstPrepared && files.has('prepared.json')) {
          if (readFirstPrepared === 'detect') {
            let candidate: RestorePrepared | undefined;
            try { candidate = await readReceipt<RestorePrepared>(fs, files.get('prepared.json')!, readLimits) ?? undefined; } catch { /* Old torn pre-Start input stays abandonable. */ }
            if (candidate?.schema === 'lociview-local-restore-prepared-2') { description = await read(files.get('prepared.json')!); prepared(description!, id, limits); }
          } else { description = await read<RestorePrepared>(files.get('prepared.json')!); prepared(description, id, limits); }
        }
        jobs.push({ id, prepared: description, start: null, indexed: false, dbOpened: false, result: null, abandoned, destinationFiles: [] }); continue;
      }
      if (abandoned) fail('restore-input-state');
      const first = start.schema === 'lociview-local-restore-start-2';
      shape(start, first ? 'backup,current,jobId,prepared,previousSelection,schema' : 'current,jobId,prepared,previousSelection,schema');
      if (!first && start.schema !== 'lociview-local-restore-start-1' || start.jobId !== id) fail('restore-start');
      reference(start.prepared); if (start.previousSelection !== null) reference(start.previousSelection);
      if (start.schema === 'lociview-local-restore-start-2') {
        shape(start.current, 'kind,retained'); reference(start.current.retained); backup(start.backup, limits);
        if (start.current.kind !== 'absent' || start.previousSelection !== null) fail('restore-start');
      } else { checkRestoreCurrent(start.current, limits); if (start.current.generationId === id) fail('restore-start'); }
      const description = files.has('prepared.json') ? await read<RestorePrepared>(files.get('prepared.json')!) : null;
      if (!description || !restoreEqual(restoreRef(description), start.prepared)) return fail('restore-prepared-missing');
      prepared(description, id, limits);
      if (start.schema === 'lociview-local-restore-start-2') {
        if (description.schema !== 'lociview-local-restore-prepared-2' || !restoreEqual(start.backup, description.backup) || !restoreEqual(start.current.retained, restoreRef(description.absence))) fail('restore-absence-binding');
      } else if (description.schema !== 'lociview-local-restore-prepared-1') fail('restore-prepared');
      if (!files.has('input.zip') || sizes.get(files.get('input.zip')!) !== description.archive.byteLength) fail('restore-input-missing');
      const indexed = files.has('index'), dbOpened = files.has('db-opened.json'), startRef = restoreRef(start);
      startRefs.set(id, startRef);
      if (indexed && !restoreEqual(await read(files.get('index')!), { schema: 'lociview-local-restore-index-1', jobId: id, start: startRef })) fail('restore-index');
      if (dbOpened && (!indexed || !restoreEqual(await read(files.get('db-opened.json')!), {
        schema: 'lociview-local-restore-db-opened-1', jobId: id, start: startRef, generationId: id }))) fail('restore-db-opened');
      const result = files.has('result.json') ? await read<RestoreResult>(files.get('result.json')!) : null;
      if (result) {
        shape(result, 'detail,jobId,schema,start');
        if (result.schema !== 'lociview-local-restore-result-1' || result.jobId !== id || !restoreEqual(result.start, startRef)) fail('restore-result');
        if (result.detail?.kind === 'selected') { shape(result.detail, 'kind,selection'); reference(result.detail.selection); if (!indexed || !dbOpened) fail('restore-selected-incomplete'); }
        else {
          shape(result.detail, 'kind,stage');
          if (result.detail.kind !== 'cancelled' || result.detail.stage !== (indexed ? 'beforeSelection' : 'beforeInitializationWithoutIndex') || !indexed && dbOpened) fail('restore-cancelled');
        }
      }
      jobs.push({ id, prepared: description, start, indexed, dbOpened, result, abandoned: false, destinationFiles: [] });
    }
    for (const job of jobs) jobMap.set(job.id, job);
    const selectionRefs = new Map<GenerationSelection, EvidenceRef>();
    const byReference = new Map<string, GenerationSelection>();
    const successors = new Map<string, GenerationSelection[]>();
    for (const path of selectionPaths) {
      const s = await read<GenerationSelection>(path), selfRef = restoreRef(s);
      shape(s, 'destination,jobId,previous,schema,start');
      if (s.schema !== 'lociview-local-generation-selection-1' || path !== `${prefix}selections/${selfRef.sha256}.json`) fail('restore-selection');
      technicalId(s.jobId); reference(s.start); if (s.previous !== null) reference(s.previous);
      shape(s.destination, 'baseBinding,journal,publication'); for (const r of Object.values(s.destination)) reference(r);
      const job = jobMap.get(s.jobId);
      if (!job?.start || !job.indexed || !job.dbOpened || job.result?.detail.kind === 'cancelled' || !restoreEqual(s.start, startRefs.get(job.id)!) ||
        !restoreEqual(s.previous, job.start.previousSelection) || selectedByJob.has(s.jobId)) fail('restore-selection-job');
      selectionRefs.set(s, selfRef);
      byReference.set(json(selfRef), s);
      selectedByJob.set(s.jobId, s);
      const key = json(s.previous), children = successors.get(key);
      if (children) children.push(s); else successors.set(key, [s]);
    }
    for (;;) {
      const next: GenerationSelection[] = successors.get(json(previous)) ?? [];
      if (next.length > 1) fail('restore-selection-fork'); if (!next.length) break;
      chain.push(next[0]!); previous = selectionRefs.get(next[0]!)!; if (chain.length > selectedByJob.size) fail('restore-selection-cycle');
    }
    if (chain.length !== selectedByJob.size) fail('restore-selection-predecessor');
    for (const job of jobs) {
      if (!job.start) continue;
      const parent = job.start.previousSelection === null ? null : byReference.get(json(job.start.previousSelection));
      if (parent === undefined || (job.start.schema === 'lociview-local-restore-start-2' ? parent !== null : job.start.current.generationId !== (parent?.jobId ?? null))) fail('restore-start-selection');
      if (job.result?.detail.kind === 'selected') {
        const selected = selectedByJob.get(job.id);
        if (!selected || !restoreEqual(selectionRefs.get(selected)!, job.result.detail.selection)) fail('restore-selected-missing');
      }
    }
    generationResult = await generationsDone;
    if (!generationResult.ok) throw generationResult.error;
    const generationFiles = generationResult.files;
    if (!Number.isSafeInteger(additionalEntries) || additionalEntries < 0 || paths.length + generationFiles.length + additionalEntries > L.entryCount) fail('restore-entry-budget');
    for (const path of generationFiles) {
      const job = jobMap.get(generationOwner(generations, path));
      if (!job?.start || !job.indexed || !job.dbOpened) return fail('restore-orphan-generation');
      job.destinationFiles.push(path);
    }
    // Historical absence is not today's absence. Its terminal references and retained ownership still bind actual records.
    const firstJobs = jobs.filter(job => job.prepared?.schema === 'lociview-local-restore-prepared-2'), inspected = new Set<string>();
    const rootLength = restoreRoot(fs).length;
    const retainedByJob = new Map<string, string[]>();
    const retainedFor = (prior: RestoreControlJob) => {
      let retained = retainedByJob.get(prior.id);
      if (!retained) {
        retained = [...byJob.get(prior.id)!.values(), ...prior.destinationFiles].map(path => path.slice(rootLength)).sort();
        retainedByJob.set(prior.id, retained);
      }
      return retained;
    };
    while (firstJobs.length) {
      const owner = firstJobs.pop()!; if (inspected.has(owner.id)) continue; inspected.add(owner.id);
      const p = owner.prepared!; if (p.schema !== 'lociview-local-restore-prepared-2') continue;
      for (const observation of p.absence.terminalJobs) {
        if (++work > L.inspectionWork) fail('restore-inspection-budget');
        const prior = jobMap.get(observation.jobId);
        if (!prior || prior === owner || !prior.abandoned && prior.result?.detail.kind !== 'cancelled') return fail('restore-absence-history');
        if (!prior.prepared) {
          prior.prepared = await read<RestorePrepared>(restoreJobPath(fs, prior.id, 'prepared.json')); prepared(prior.prepared, prior.id, limits);
        }
        if (prior.prepared.schema !== 'lociview-local-restore-prepared-2' || !restoreEqual(prior.prepared.backup.proof, p.backup.proof)) fail('restore-absence-history');
        const startRef = prior.start ? startRefs.get(prior.id)! : null;
        if (prior.start && prior.start.schema !== 'lociview-local-restore-start-2' || !restoreEqual(observation.prepared, restoreRef(prior.prepared)) ||
          !restoreEqual(observation.start, startRef) || !restoreEqual(observation.terminal, prior.abandoned ?
            { kind: 'abandoned', evidence: restoreRef({ schema: 'lociview-local-restore-abandoned-1', jobId: prior.id, stage: 'beforeStart' }) } :
            { kind: 'cancelled', evidence: restoreRef(prior.result) }) || !restoreEqual(observation.dbOpened, prior.dbOpened ?
            restoreRef({ schema: 'lociview-local-restore-db-opened-1', jobId: prior.id, start: startRef, generationId: prior.id }) : null)) fail('restore-absence-history');
        const retained = retainedFor(prior);
        if (observation.retainedPaths.length !== retained.length) fail('restore-absence-history');
        for (let i = 0; i < retained.length; i++) { work += retained[i]!.length; if (work > L.inspectionWork) fail('restore-inspection-budget');
          if (observation.retainedPaths[i] !== retained[i]) fail('restore-absence-history'); }
        firstJobs.push(prior);
      }
    }
  } finally {
    await generationsDone;
  }
  const pending = jobs.filter(job => !job.abandoned && !job.result && !selectedByJob.has(job.id));
  if (pending.length > 1 || pending.some(job => job.start && !restoreEqual(job.start.previousSelection, previous))) fail('restore-pending-chain');
  return { jobs, selections: chain, tail: chain.at(-1) ?? null, selection: previous, pending: pending[0] ?? null };
}

/** Exact original-root text transaction only; never ordinary-selected observation. */
export async function assertOriginalTextWorkspace(fs: ProjectWorkspaceFS, limits: MetadataLimits, onSelection?: () => never) {
  const state = await readRestoreControls(fs, limits, 'detect');
  if (state.selection) { onSelection?.(); fail('restore-generation-retired'); }
  if (state.tail) fail('restore-generation-retired');
  if (state.pending) fail('restore-pending');
  if (state.jobs.some(job => job.prepared?.schema === 'lociview-local-restore-prepared-2')) fail('restore-original-text-unavailable');
}

/** Host supplies successfully enumerated IDs for this logical Project's DB family. */
export async function reconcileRestoreDatabases(fs: ProjectWorkspaceFS, limits: MetadataLimits, listGenerations: () => Promise<string[]>, readFirstPrepared = false,
  mode: 'strict' | 'inspection' = 'strict') {
  const state = await readRestoreControls(fs, limits, readFirstPrepared, mode);
  return checkDatabases(state, await listGenerations());
}

/** Initial restore needs the entire logical root, including unknown entries. */
export async function inspectFirstRoot(fs: ProjectWorkspaceFS, limits: MetadataLimits, listGenerations: () => Promise<string[]>,
  mode: 'strict' | 'inspection' = 'strict') {
  const prefix = restoreRoot(fs), paths = await fs.list(prefix);
  if (paths.length > L.entryCount || new Set(paths).size !== paths.length) fail('restore-original-not-absent');
  // A selected Job may only need its Result. Never reinterpret historical pre-Start bytes on re-entry.
  const selected = paths.some(path => path.startsWith(`${prefix}v2/local-restore/selections/`));
  const controls = await inspectControls(fs, limits, !selected, selected ? 'strict' : mode, 0, paths);
  return { state: checkDatabases(controls, await listGenerations()), paths };
}

function checkDatabases(state: Awaited<ReturnType<typeof readRestoreControls>>, databaseIds: string[]) {
  const ids = [...databaseIds];
  if (ids.length > L.entryCount || new Set(ids).size !== ids.length) fail('restore-database-list');
  for (const id of ids) {
    technicalId(id); const job = state.jobs.find(job => job.id === id);
    if (!job?.start || !job.indexed || job.result?.detail.kind === 'cancelled' && job.result.detail.stage === 'beforeInitializationWithoutIndex') fail('restore-orphan-database');
  }
  for (const job of state.jobs) if (job.dbOpened && !ids.includes(job.id)) fail('restore-database-missing');
  for (const job of state.jobs) if (job.prepared?.schema === 'lociview-local-restore-prepared-2') for (const prior of job.prepared.absence.terminalJobs)
    if (prior.generationDatabase !== ids.includes(prior.jobId)) fail('restore-absence-history');
  return { ...state, databaseIds: ids };
}
