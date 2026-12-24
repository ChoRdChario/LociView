import { assertOutputSpace } from './outputSpace';
import { withJobDiscovery, type JobDiscovery, type OutputJobRead } from './jobDiscovery';
import type { ProjectWorkspaceFS, WorkspaceReadableFile } from '../platform/fs';
import type { OutputCleanupRead } from './outputCleanupRead';
import type { OriginBlobStore } from '../projectMetadata/blobStore';
import { checkRequiredCapabilities } from '../projectMetadata/requiredCapabilities';
import { fail, type MetadataLimits } from '../projectMetadata/format';
import { confirmBackupInventory, hasBackupLease, json, newId, readInspectedBytes, readReceipt, readReceiptSnapshot, runBoundedWorkers, technicalId, withBackupPhase, withMetadataRead, writeReceipt } from '../projectMetadata/persistence';
import { ProjectMetadataSource } from '../projectMetadata/source';
import { PACKAGE_LIMITS as L, type EvidenceRef } from './contract';
import { packageByteHash, readManifestControl, canonicalControl } from './manifest';
import { BackupArchive, prepareBackupEntries } from './backupArchive';
import { BackupSourceCapture } from './backupSource';
import { backupEncode, openBackupSource, type inspectBackupOriginals } from './backupEvidence';
import { packageSourceLimits } from './contributionEvidence';
import { writeCausalArchive, type WorkspaceArchiveTiming } from './workspaceArchive';
import { ProjectRecordFields } from '../domain/projectRecordFields';
import { workspacePackageRoot, encodePackageValue, evidenceReference } from './workspaceBases';
import { checkAbort } from './zipChecks';

const ref = evidenceReference, encode = encodePackageValue, reference = (v: unknown) => ref(encode(v));
const root = (fs: ProjectWorkspaceFS, id: string) => `${workspacePackageRoot(fs)}backup-output/${technicalId(id)}/`;
const indexPath = (fs: ProjectWorkspaceFS, id: string) => `${workspacePackageRoot(fs)}backup-output-index/${technicalId(id)}.json`;
const unique = (refs: EvidenceRef[]) => [...new Map(refs.map(r => [r.sha256, r])).values()].sort((a, b) => a.sha256.localeCompare(b.sha256));
type Description = Awaited<ReturnType<typeof inspectBackupOriginals>>;
/** Operation-owned snapshot from the independent post-write archive inspection. */
export interface BackupFileHandoff {
  readonly id: string; readonly token: string; readonly archive: Readonly<EvidenceRef>; readonly blob: Blob;
}
export type BackupFileObserver = (file: BackupFileHandoff) => void;
interface InputInspection {
  files: Map<string, WorkspaceReadableFile | null>;
  trailing: ReadonlySet<string>;
  remaining: number;
}
interface Original { path: string; bytes: Uint8Array; digest: EvidenceRef }
interface Inputs { manifest: Uint8Array; originals: readonly Original[]; description: Description }
type Artifact = { kind: 'artifactVerified'; archive: EvidenceRef; location: 'opfsArtifact'; sinkId: string };
type Detail = Artifact | { kind: 'externalFileVerified'; archive: EvidenceRef; sinkId: string; profile: 'reselectedFileV1' } |
  { kind: 'cancelled'; stage: 'beforeArtifact' };
interface Step { schema: 'lociview-package-job-step-1'; jobId: string; start: EvidenceRef; previous: EvidenceRef | null; detail: Detail }
const checkRef = (r: EvidenceRef) => {
  if (!r || Object.keys(r).sort().join(',') !== 'byteLength,sha256' || typeof r.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(r.sha256) ||
    !Number.isSafeInteger(r.byteLength) || r.byteLength <= 0 || r.byteLength > L.archiveBytes) fail('output-reference');
};

export type BackupOutputTiming = (stage: Parameters<WorkspaceArchiveTiming>[0] | 'ready-before' | 'slot-before' | 'protection-before' | 'ready-final' | 'ready-finish' | 'slot-finish' | 'protection-finish' | 'handoff-protection' | 'capture' | 'persist' | 'persist-slot' | 'persist-space' | 'persist-payload-write' | 'persist-payload-readback' | 'persist-capture' | 'persist-prepared' | 'persist-index' | 'persist-start' | 'finish' | 'job' | 'inputs-before' | 'space' | 'stream-close' | 'artifact-inspect' | 'inputs-after' | 'receipt', milliseconds: number) => void;
/** Optional local observations have no authority over output or recovery. */
export function measureBackupOutput<T>(observer: BackupOutputTiming | undefined, stage: Parameters<BackupOutputTiming>[0], action: () => Promise<T>): Promise<T> {
  if (!observer) return action();
  const started = performance.now();
  return action().finally(() => { try { observer(stage, performance.now() - started); } catch { /* Diagnostics have no authority. */ } });
}

/** §18.1. A completed manual save leaves only paths, charged sizes and IDs
 * in its editor. No File, lease, archive or write authority survives. */
type CompletedBackups = { paths: Set<string>; ids: Set<string>; sizes: Map<string, number> };
const observations = new WeakMap<object, BackupObservation>();

export class ManualBackupHistory {
  private saved?: CompletedBackups;
  private revision = 0;
  clear() { this.saved = undefined; this.revision++; }
  begin(fs: ProjectWorkspaceFS, lease: object) {
    const previous = this.saved;
    this.clear();
    if (!hasBackupLease(fs, 'manual', lease)) return;
    const revision = this.revision;
    const observation = new BackupObservation(fs, lease, () => revision === this.revision, previous);
    observations.set(lease, observation);
    return () => {
      const next = observation.result();
      if (this.revision === revision) this.saved = next;
      observations.delete(lease);
    };
  }
}

function observationFor(fs: ProjectWorkspaceFS, lease?: object) {
  const current = lease && observations.get(lease);
  if (current && current.owner !== fs) fail('output-owner');
  return current;
}

class BackupObservation {
  private listing?: Set<string>;
  private readonly completed = new Set<string>();
  private usedHistory = false;
  private readonly bytes = new Map<string, number>();
  private readonly measured = new Map<string, Map<string, number>>();

  constructor(readonly owner: ProjectWorkspaceFS, private readonly lease: object,
    private readonly current: () => boolean, private previous?: CompletedBackups) {}

  assertLive() {
    if (!hasBackupLease(this.owner, 'manual', this.lease)) fail('backup-phase-lease');
    if (this.usedHistory && !this.current()) fail('output-stale');
  }

  prepare<T>(read: (fs: ProjectWorkspaceFS) => Promise<T>) {
    this.assertLive();
    return withMetadataRead(this.owner, undefined, ({ fs }) => read(fs), { manualPreparation: this.lease });
  }

  /** Every slot, space and input check still obtains a fresh listing. A change
   * at entry means full inspection. During generation it invalidates the job. */
  check(paths: readonly string[]) {
    this.assertLive();
    const seen = new Set(paths);
    if (seen.size !== paths.length || paths.length > L.entryCount) fail('output-space-budget');
    const expected = this.listing ?? this.previous?.paths;
    const same = expected?.size === seen.size && paths.every(p => expected.has(p));
    if (this.listing && !same) fail('output-stale');
    if (same && this.previous) {
      for (const id of this.previous.ids) this.completed.add(id);
      for (const [path, size] of this.previous.sizes) this.bytes.set(path, size);
      // A newly verified ZIP also has measured bytes at handoff. Only
      // importing a previous save's sizes depends on that history revision.
      if (this.bytes.size) { this.usedHistory = true; this.assertLive(); }
    }
    this.previous = undefined;
    this.listing = seen;
    return this.bytes;
  }

  has(id: string) {
    if (!this.completed.has(id)) return false;
    this.usedHistory = true;
    this.assertLive();
    return true;
  }
  expect(path: string) {
    if (!this.listing || this.listing.has(path)) return fail('output-exists');
    this.listing.add(path);
  }
  measure(id: string, path: string, size: number) {
    if (this.completed.has(id)) return;
    let row = this.measured.get(id);
    if (!row) { row = new Map(); this.measured.set(id, row); }
    row.set(path, size);
  }
  complete(id: string, expected: string[]) {
    // A retried job can also contain an incomplete ZIP from an earlier attempt.
    // Only a closed inventory may contribute sizes to the next operation.
    const row = this.measured.get(id);
    if (!row || row.size !== expected.length || !expected.every(path => row.has(path))) return;
    for (const [path, size] of row) this.bytes.set(path, size);
    this.completed.add(id);
  }
  result(): CompletedBackups | undefined {
    this.assertLive();
    if (!this.listing) return;
    return { paths: this.listing, ids: this.completed, sizes: this.bytes };
  }
}

/** Frozen manual backup. No base advancement, automatic promotion or restore authority. */
export class BackupOutputJob {
  readonly source: ProjectMetadataSource;
  private constructor(private readonly fs: ProjectWorkspaceFS, readonly id: string, private readonly limits: MetadataLimits,
    private readonly inputs: Inputs, readonly label?: string, sourceFromOpen?: ProjectMetadataSource) {
    technicalId(id); checkedBackupLabel(label); const m = this.manifest();
    this.source = sourceFromOpen ?? ProjectMetadataSource.fromFullSource(this.original('metadata.am'), { identity: m.identity, envelope: m.metadataEnvelope }, packageSourceLimits(limits));
    if (json(this.source.heads) !== json(m.targetHeads)) fail('output-source');
  }
  private original(path: string) { const entry = this.inputs.originals.find(e => e.path === path); if (!entry) return fail('output-input-missing'); return entry.bytes; }
  assertOwner(fs: ProjectWorkspaceFS) { if (fs !== this.fs) fail('output-owner'); }
  path(name: string) { return `${root(this.fs, this.id)}${name}`; }
  private expectedManifest?: ReturnType<BackupOutputJob['readManifest']>;
  manifest() { return structuredClone(this.expectedManifest ??= this.readManifest()); }
  private readManifest() {
    const m = readManifestControl(this.inputs.manifest, new TextEncoder().encode(packageByteHash(this.inputs.manifest))).manifest;
    if (m.purpose !== 'backup') return fail('output-purpose'); return m;
  }
  private expectedRecords?: { id: string; label: string | undefined; value: ReturnType<BackupOutputJob['buildRecords']> };
  private records() {
    if (!this.expectedRecords || this.expectedRecords.id !== this.id || this.expectedRecords.label !== this.label)
      this.expectedRecords = { id: this.id, label: this.label, value: this.buildRecords() };
    return this.expectedRecords.value;
  }
  private buildRecords() {
    const m = this.manifest(), manifest = ref(this.inputs.manifest);
    const { originals } = this.inputs;
    const original = (path: string) => originals.find(e => e.path === path)?.digest ?? fail('output-input-missing');
    const capture = { schema: 'lociview-package-capture-1',
      source: { identity: m.identity, metadataEnvelope: m.metadataEnvelope, heads: m.targetHeads }, sourceMetadata: original('metadata.am'),
      purpose: 'backup', scope: { kind: 'wholeProject' }, protectedInventory: original('protected-inventory.json'),
      exchangeBases: original('exchange-bases.json') };
    const captureRef = reference(capture);
    const payloads = [...originals.map(e => ({ path: e.path, ...e.digest })), ...m.blobs];
    const prepared = { schema: 'lociview-package-output-1', capture: captureRef, packageId: m.packageId,
      manifest, payloads, roots: { blobs: m.blobs.map(({ sha256, byteLength }) => ({ sha256, byteLength })),
        evidence: unique([manifest, captureRef, ...originals.map(e => e.digest)]) } };
    const start = { schema: 'lociview-package-job-start-1', jobId: this.id, operation: 'manualCheckpoint',
      prepared: reference(prepared), ...(this.label !== undefined ? { label: this.label } : {}) };
    return { capture, prepared, start };
  }
  private index() { return { schema: 'lociview-backup-output-index-1', jobId: this.id, prepared: reference(this.records().prepared) }; }
  static prepare(fs: ProjectWorkspaceFS, capture: BackupSourceCapture, limits: MetadataLimits, version: string, label?: string) {
    checkedBackupLabel(label);
    const { controls, originals } = prepareBackupEntries(capture, { packageId: `pkg_${newId()}`, createdByVersion: version });
    const inputs = { manifest: controls.manifest, description: capture.description,
      originals: originals.map(({ path, read, sha256, byteLength }) => ({ path, bytes: read(), digest: { sha256, byteLength } })) };
    const m = controls.control.manifest;
    if (m.purpose !== 'backup') return fail('output-purpose');
    const source = BackupSourceCapture.takeCheckpointSource(capture, inputs.originals[0]!.bytes,
      { identity: m.identity, envelope: m.metadataEnvelope }, limits);
    return new BackupOutputJob(fs, newId(), limits, inputs, label, source);
  }
  static async ids(fs: ProjectWorkspaceFS, cleanup?: OutputCleanupRead, packagePaths?: readonly string[]) {
    return withMetadataRead(fs, undefined, ({ fs }) => this.idsDirect(fs, cleanup, packagePaths));
  }
  private static async idsDirect(fs: ProjectWorkspaceFS, cleanup?: OutputCleanupRead, packagePaths?: readonly string[], observation?: BackupObservation,
    inputs?: InputInspection) {
    cleanup?.assertOwner(fs);
    const prefix = `${workspacePackageRoot(fs)}backup-output/`, ix = `${workspacePackageRoot(fs)}backup-output-index/`;
    const paths = [...await fs.list(prefix), ...(packagePaths ? packagePaths.filter(p => p.startsWith(ix)) : await fs.list(ix))]; if (paths.length > L.entryCount) return fail('output-job-budget');
    const charged = observation && packagePaths ? observation.check(packagePaths) : undefined;
    if (charged && packagePaths) {
      const listed = new Set(paths);
      const expected = packagePaths.filter(p => p.startsWith(prefix) || p.startsWith(ix));
      if (listed.size !== paths.length || expected.length !== paths.length || expected.some(p => !listed.has(p))) fail('output-stale');
      // Only the current job's terminal bindings are charged later, on the
      // same fresh open used to verify their contents after all payloads.
      if (inputs) for (const path of inputs.trailing) if (!listed.has(path)) fail('output-input-missing');
    }
    const ids = new Set<string>(), toStat: { index: number; path: string; id: string }[] = [];
    for (const path of paths) {
      const indexed = path.startsWith(ix), tail = path.slice((indexed ? ix : prefix).length);
      if (!(indexed ? /^[0-9a-f]{32}\.json$/ : /^[0-9a-f]{32}\/(metadata\.am|manifest\.json|protected-inventory\.json|exchange-bases\.json|base-evidence\/sha256\/[0-9a-f]{64}|capture\.json|prepared\.json|start\.json|abandoned\.json|steps\/[0-9a-f]{64}\.json|artifacts\/[0-9a-f]{32}\.zip)$/).test(tail)) fail('output-path');
      const id = tail.slice(0, 32);
      ids.add(id);
      if (inputs?.trailing.has(path)) continue;
      if (!cleanup?.skipAttemptSize(fs, path)) toStat.push({ index: toStat.length, path, id });
    }
    const sizes = new Array<number | null>(toStat.length);
    await runBoundedWorkers(toStat, 4, async item => {
      const known = charged?.get(item.path);
      if (known !== undefined) { sizes[item.index] = known; return; }
      const f = await fs.readStream(item.path);
      if (inputs?.files.has(item.path)) inputs.files.set(item.path, f);
      sizes[item.index] = f && Number.isSafeInteger(f.size) && f.size >= 0 ? f.size : null;
    });
    let controls = 0;
    for (const item of toStat) {
      const size = sizes[item.index] ?? null, path = item.path;
      if (size === null) return fail('output-input-missing');
      observation?.measure(item.id, path, size);
      if (path.endsWith('.zip')) { if (size > L.archiveBytes) fail('output-space-budget'); }
      else if (path.endsWith('.am') || path.includes('/base-evidence/')) { if (size > L.sourceBytes) fail('output-space-budget'); }
      else if (size > L.controlBytes || (controls += size) > L.controlsBytes) fail('output-control-budget');
    }
    if (inputs) inputs.remaining = L.controlsBytes - controls;
    return [...ids];
  }
  static async state(fs: ProjectWorkspaceFS, id: string, limits: MetadataLimits, cleanup?: OutputCleanupRead) {
    const ownedId = technicalId(id), ownedLimits = { ...limits };
    return withMetadataRead(fs, undefined, ({ fs }) => this.stateDirect(fs, ownedId, ownedLimits, cleanup));
  }
  private static async stateDirect(fs: ProjectWorkspaceFS, id: string, limits: MetadataLimits, cleanup?: OutputCleanupRead) {
    if (!(await this.ids(fs, cleanup)).includes(technicalId(id))) return fail('output-missing');
    return this.stateKnown(fs, id, limits);
  }
  private static async stateKnown(fs: ProjectWorkspaceFS, id: string, limits: MetadataLimits) {
    const path = root(fs, id), start = await fs.readStream(`${path}start.json`), abandoned = await fs.readStream(`${path}abandoned.json`);
    const ix = await readReceipt(fs, indexPath(fs, id), limits);
    if (ix) {
      const prepared = await readReceipt(fs, `${path}prepared.json`, limits);
      if (!prepared || json(ix) !== json({ schema: 'lociview-backup-output-index-1', jobId: id, prepared: reference(prepared) })) fail('output-index');
    }
    if (start) { if (abandoned || !ix) return fail('output-state'); return 'started' as const; }
    if ((await fs.list(`${path}steps/`)).length) return fail('output-state');
    if (abandoned) {
      if (json(await readReceipt(fs, `${path}abandoned.json`, limits)) !== json(this.abandonment(id))) fail('output-state');
      return 'abandoned' as const;
    }
    return 'unstarted' as const;
  }
  /** Same owned observation only; standalone state/open remain fresh. */
  static withDiscovery<Result>(fs: ProjectWorkspaceFS, limits: MetadataLimits, action: (observation: JobDiscovery<OutputJobRead<BackupOutputJob>>) => Promise<Result>, packagePaths?: readonly string[], lease?: object) {
    const owned = { ...limits };
    const observation = lease && observations.get(lease);
    const discover = () => observation ? this.idsDirect(fs, undefined, packagePaths, observation) : this.ids(fs, undefined, packagePaths);
    return withJobDiscovery<OutputJobRead<BackupOutputJob>, Result>(discover, async id => {
      const state = await this.stateKnown(fs, id, owned);
      if (state !== 'started') return { state };
      const { job, steps } = await this.openStarted(fs, id, owned);
      await job.validateCompletionFromSteps(steps);
      if (observation) job.observeCompletion(observation, steps);
      return { state, job, kinds: Object.freeze(steps.map(step => step.detail.kind)) };
    }, action);
  }
  static previouslyCompleted(owner: ProjectWorkspaceFS, lease: object | undefined, id: string) {
    return observationFor(owner, lease)?.has(id) === true;
  }
  private static abandonment(id: string) { return { schema: 'lociview-backup-output-abandoned-1', jobId: id, stage: 'beforeStart' }; }
  static async abandon(fs: ProjectWorkspaceFS, id: string, limits: MetadataLimits) {
    fs.mutationAuthority.assertWorkspaceWriteAuthorized();
    if (await this.state(fs, id, limits) === 'started') return fail('output-abandon-denied');
    await writeReceipt(fs, `${root(fs, id)}abandoned.json`, this.abandonment(id), limits);
  }
  static async open(fs: ProjectWorkspaceFS, id: string, limits: MetadataLimits, cleanup?: OutputCleanupRead) {
    if (await this.state(fs, id, limits, cleanup) !== 'started') return fail('output-unstarted');
    return (await this.openStarted(fs, id, limits)).job;
  }
  private static async openStarted(fs: ProjectWorkspaceFS, id: string, limits: MetadataLimits) {
    const path = root(fs, id), bytes = async (name: string, max: number) => {
      const f = await fs.readStream(`${path}${name}`); if (!f || f.size > max) return fail('output-input-missing');
      const b = await fs.readBytes(`${path}${name}`); if (!b || b.length !== f.size) return fail('output-input-missing'); return b.slice();
    };
    const manifest = await bytes('manifest.json', L.controlBytes), control = readManifestControl(manifest, new TextEncoder().encode(packageByteHash(manifest)));
    const m = control.manifest; if (m.purpose !== 'backup' || m.memo !== undefined) return fail('output-purpose');
    const originals: Original[] = [];
    for (const entry of control.entries.slice(2, 5 + m.baseEvidence.length)) {
      const value = await bytes(entry.path, entry.path === 'metadata.am' || entry.path.startsWith('base-evidence/') ? L.sourceBytes : L.controlBytes);
      const digest = ref(value);
      if (json(digest) !== json({ sha256: entry.sha256, byteLength: entry.byteLength })) fail('output-input-binding');
      originals.push({ path: entry.path, bytes: value, digest });
    }
    const { source, describe } = openBackupSource(originals[0]!.bytes, { identity: m.identity, envelope: m.metadataEnvelope }, packageSourceLimits(limits));
    const evidence = m.baseEvidence.map((reference, i) => ({ reference, bytes: originals[i + 3]!.bytes }));
    const description = await describe(originals[2]!.bytes, evidence, limits);
    checkRequiredCapabilities(m.requiredCapabilities, description.requiredCapabilities);
    if (json(description.inventory) !== json(canonicalControl(originals[1]!.bytes)) || json(description.blobs) !== json(m.blobs) ||
      json(description.summary) !== json(m.summary) || manifest.length + 64 + originals[1]!.bytes.length + originals[2]!.bytes.length + description.baseControlBytes > L.controlsBytes) fail('output-source');
    const start = await readReceipt<{ label?: string }>(fs, `${path}start.json`, limits);
    const job = new BackupOutputJob(fs, id, limits, { manifest, originals, description }, start?.label, source);
    for (const [name, value] of Object.entries(job.records())) if (json(await readReceipt(fs, `${path}${name}.json`, limits)) !== json(value)) fail('output-input-binding');
    const steps = await job.steps(); return { job, steps };
  }
  frozenBases() { return structuredClone(this.inputs.description.table); }
  frozenInventory() { return structuredClone(this.inputs.description.inventory); }
  // Expectations belong to this frozen job. Physical reads are always fresh.
  private payloads(): Original[] {
    return [{ path: 'manifest.json', bytes: this.inputs.manifest, digest: this.records().prepared.manifest }, ...this.inputs.originals];
  }
  private inputPaths() {
    return [...this.payloads().map(entry => this.path(entry.path)),
      ...Object.keys(this.records()).map(name => this.path(`${name}.json`)), indexPath(this.fs, this.id)];
  }
  confirmInventory(lease: object) {
    return confirmBackupInventory(this.fs, lease, this.inputPaths());
  }
  private observeCompletion(history: BackupObservation, steps: Step[]) {
    const artifact = steps[0]?.detail;
    if (artifact?.kind !== 'artifactVerified') return;
    history.complete(this.id, [...this.inputPaths(), this.path(`artifacts/${artifact.sinkId}.zip`),
      ...steps.map(step => this.path(`steps/${reference(step).sha256}.json`))]);
  }
  async persist(timing?: BackupOutputTiming, manualLease?: object) {
    const measure = <T>(stage: Parameters<BackupOutputTiming>[0], action: () => Promise<T>) => measureBackupOutput(timing, stage, action);
    this.fs.mutationAuthority.assertWorkspaceWriteAuthorized();
    const history = observationFor(this.fs, manualLease);
    await this.preflight(history, async fs => {
      await measure('persist-slot', async () => {
        if ((await fs.list(this.path(''))).length || await fs.exists(indexPath(fs, this.id))) fail('output-exists');
      });
      await measure('persist-space', () => assertOutputSpace(fs, workspacePackageRoot(fs),
        this.inputs.manifest.length + this.inputs.originals.reduce((n, e) => n + e.bytes.length, 0), history));
    });
    const payloads = this.payloads(), { capture, prepared, start } = this.records();
    await withBackupPhase(this.fs, manualLease, { kind: 'inputs', jobId: this.id, entries: payloads.length + 2 }, async files => {
      history?.assertLive();
      for (const { path, bytes, digest } of payloads) {
        await measure('persist-payload-write', () => files.writeBytes(this.path(path), bytes));
        await measure('persist-payload-readback', async () => {
          const stored = await files.readBytes(this.path(path)); if (!stored || json(ref(stored)) !== json(digest)) fail('output-input-readback');
        });
      }
      for (const [name, value] of [['capture', capture], ['prepared', prepared]] as const)
        await measure(`persist-${name}`, () => writeReceipt(files, this.path(`${name}.json`), value, this.limits));
    }, {
      index: files => measure('persist-index', () => writeReceipt(files, indexPath(this.fs, this.id), this.index(), this.limits)),
      start: files => measure('persist-start', () => writeReceipt(files, this.path('start.json'), start, this.limits)),
    });
    // No second aggregate original copy; callers reopen independently for cold recovery.
    if (history) for (const path of this.inputPaths()) history.expect(path);
    return this;
  }
  // Only a new checkpoint holds the manual lease. A reopened job keeps independent checks.
  private preflight<T>(history: BackupObservation | undefined, read: (fs: ProjectWorkspaceFS) => Promise<T>) {
    return history ? history.prepare(read) : read(this.fs);
  }
  steps(): Promise<Step[]> { return this.readSteps(this.fs); }
  private readSteps(owner: ProjectWorkspaceFS) {
    const path = this.path(''), id = this.id, start = reference(this.records().start), limits = { ...this.limits };
    return withMetadataRead(owner, undefined, ({ fs }) => this.stepsDirect(fs, path, id, start, limits));
  }
  private async stepsDirect(fs: ProjectWorkspaceFS, prefix: string, id: string, start: EvidenceRef, limits: MetadataLimits): Promise<Step[]> {
    const paths = await fs.list(`${prefix}steps/`); if (paths.length > 2) return fail('output-step-budget');
    const rows: Step[] = [];
    for (const path of paths) {
      const s = await readReceipt<Step>(fs, path, limits);
      if (!s || Object.keys(s).sort().join(',') !== 'detail,jobId,previous,schema,start' || s.schema !== 'lociview-package-job-step-1' ||
        s.jobId !== id || path !== `${prefix}steps/${reference(s).sha256}.json` || json(s.start) !== json(start)) return fail('output-step');
      rows.push(s);
    }
    const ordered: Step[] = []; let previous: EvidenceRef | null = null;
    while (ordered.length < rows.length) {
      const next = rows.filter(s => json(s.previous) === json(previous));
      if (next.length !== 1 || ordered.includes(next[0]!)) return fail('output-step-chain');
      const s = next[0]!, d = s.detail;
      if (!d) return fail('output-step-detail');
      if (d.kind === 'artifactVerified') {
        if (ordered.length || Object.keys(d).sort().join(',') !== 'archive,kind,location,sinkId' || d.location !== 'opfsArtifact') return fail('output-step-detail');
        checkRef(d.archive); technicalId(d.sinkId);
      } else if (d.kind === 'externalFileVerified') {
        const prior = ordered[0]?.detail;
        if (ordered.length !== 1 || prior?.kind !== 'artifactVerified' || Object.keys(d).sort().join(',') !== 'archive,kind,profile,sinkId' ||
          d.profile !== 'reselectedFileV1' || json(d.archive) !== json(prior.archive)) return fail('output-step-detail');
        technicalId(d.sinkId);
      } else if (d.kind !== 'cancelled' || Object.keys(d).sort().join(',') !== 'kind,stage' || d.stage !== 'beforeArtifact' || ordered.length) return fail('output-step-detail');
      ordered.push(s); previous = reference(s);
    }
    return ordered;
  }
  private async append(detail: Detail, manualLease?: object, observed?: readonly Step[]) {
    this.fs.mutationAuthority.assertWorkspaceWriteAuthorized();
    const rows = observed ?? await this.steps(), existing = rows.find(s => s.detail.kind === detail.kind);
    if (existing) { if (json(existing.detail) !== json(detail)) return fail('output-observation'); return; }
    if (rows.some(s => s.detail.kind === 'cancelled')) return fail('output-cancelled');
    const step: Step = { schema: 'lociview-package-job-step-1', jobId: this.id, start: reference(this.records().start),
      previous: rows.length ? reference(rows.at(-1)) : null, detail };
    const digest = reference(step).sha256;
    const path = this.path(`steps/${digest}.json`);
    await withBackupPhase(this.fs, manualLease, { kind: 'receipt', jobId: this.id, record: { step: digest } },
      files => writeReceipt(files, path, step, this.limits));
    const confirmed = manualLease && observed
      ? await withMetadataRead(this.fs, undefined, ({ fs }) => this.readSteps(fs), { manualReadback: manualLease })
      : await this.steps();
    if (json(confirmed) !== json([...rows, step])) fail('output-step-readback');
    return { path, step, size: encode(step).length };
  }
  async artifactReceipt() {
    return this.readArtifactStep((await this.steps()).find(s => s.detail.kind === 'artifactVerified'));
  }
  private async readArtifactStep(step: Step | undefined) {
    if (!step || step.detail.kind !== 'artifactVerified') return fail('output-unverified');
    const d = step.detail, file = await this.fs.readStream(this.path(`artifacts/${d.sinkId}.zip`));
    if (!file?.blob || file.size !== d.archive.byteLength) return fail('output-artifact-missing');
    return { file, step, detail: d };
  }
  /** Used by output discovery inside its owning read-only observation. */
  async displayStepKinds() {
    const steps = await this.steps(), artifact = steps.find(s => s.detail.kind === 'artifactVerified');
    if (artifact) await this.readArtifactStep(artifact);
    return steps.map(s => s.detail.kind);
  }
  async artifact() {
    const { file, step, detail: d } = await this.artifactReceipt();
    const blob = await file.blob!(), inspected = await BackupArchive.inspect(blob, this.limits);
    if (json({ sha256: inspected.archive.sha256, byteLength: inspected.archive.byteLength }) !== json(d.archive) ||
      json(inspected.archive.control.manifest) !== json(this.manifest())) fail('output-artifact-mismatch');
    return { blob, step };
  }
  async validateCompletion() { return this.validateCompletionFromSteps(await this.steps()); }
  private async validateCompletionFromSteps(rows: readonly Step[]) {
    const artifact = rows.find(s => s.detail.kind === 'artifactVerified'); if (artifact) await this.readArtifactStep(artifact);
  }
  private async validateInputs(signal?: AbortSignal, history?: BackupObservation, owner = this.fs) {
    checkAbort(signal);
    // Sequential readback: the warm path must not hide loss behind its memory copy.
    const id = this.id, limits = { ...this.limits };
    const originals = this.payloads().map(entry => ({ path: this.path(entry.path), expected: entry.digest }));
    const records = Object.entries(this.records()).map(([name, value]) => ({ path: this.path(`${name}.json`), expected: json(value) }));
    await withMetadataRead(owner, undefined, async ({ fs }) => {
      const inputs: InputInspection = { files: new Map(), trailing: new Set(records.map(r => r.path)), remaining: 0 };
      if (history) {
        const index = indexPath(fs, id);
        for (const entry of originals) inputs.files.set(entry.path, null);
        inputs.files.set(index, null);
        const ids = await BackupOutputJob.idsDirect(fs, undefined, await fs.list(workspacePackageRoot(fs)), history, inputs);
        if (!ids.includes(id) || await fs.readStream(this.path('abandoned.json'))) fail('output-unstarted');
        if (json(await readReceiptSnapshot(inputs.files.get(index) ?? null, limits)) !== json(this.index())) fail('output-index');
      } else if (await BackupOutputJob.state(fs, id, limits) !== 'started') fail('output-unstarted');
      for (const entry of originals) {
        checkAbort(signal);
        const file = history ? inputs.files.get(entry.path) : await fs.readStream(entry.path);
        if (!file || file.size !== entry.expected.byteLength) fail('output-input-missing');
        const stored = history ? await readInspectedBytes(fs, entry.path, file!) : await fs.readBytes(entry.path);
        if (!stored || json(ref(stored)) !== json(entry.expected)) fail('output-input-binding');
      }
      for (const record of records) {
        if (!history) {
          if (json(await readReceipt(fs, record.path, limits)) !== record.expected) fail('output-input-binding');
          continue;
        }
        const file = await fs.readStream(record.path);
        if (!file) return fail('output-input-missing');
        const size = file.size;
        if (!Number.isSafeInteger(size) || size < 0) return fail('output-input-missing');
        if (size > L.controlBytes || size > inputs.remaining) fail('output-control-budget');
        inputs.remaining -= size;
        if (json(await readReceiptSnapshot(file, limits)) !== record.expected) fail('output-input-binding');
        history.measure(id, record.path, size);
      }
      checkAbort(signal);
    });
    // Cancellation during the closing structural audit also prevents publication.
    checkAbort(signal);
  }
  async generate(store: OriginBlobStore, signal?: AbortSignal, timing?: BackupOutputTiming, captureFile?: BackupFileObserver, manualLease?: object) {
    const measure = <T>(stage: Parameters<BackupOutputTiming>[0], action: () => Promise<T>) => measureBackupOutput(timing, stage, action);
    const history = observationFor(this.fs, manualLease);
    const controls = { manifest: this.inputs.manifest, checksum: new TextEncoder().encode(packageByteHash(this.inputs.manifest)) };
    const target = await this.preflight(history, async fs => {
      await measure('inputs-before', () => this.validateInputs(signal, history, fs));
      const steps = await this.readSteps(fs);
      if (steps.some(s => s.detail.kind === 'artifactVerified')) {
        if (manualLease) return fail('output-stale');
        return null;
      }
      if (steps.length) return fail('output-cancelled');
      const size = readManifestControl(controls.manifest, controls.checksum).archiveByteLength;
      await measure('space', () => assertOutputSpace(fs, workspacePackageRoot(fs), size, history));
      const sinkId = newId(), path = this.path(`artifacts/${sinkId}.zip`);
      if (await fs.exists(path)) return fail('output-sink-exists');
      return { sinkId, path };
    });
    checkAbort(signal);
    if (!target) { await this.artifact(); return; }
    const { sinkId, path } = target;
    const m = this.manifest(), options = { packageId: m.packageId, createdByVersion: m.createdByVersion };
    const generated = await measure('stream-close', () => withBackupPhase(this.fs, manualLease,
      { kind: 'archive', jobId: this.id, sinkId }, async files => {
        checkAbort(signal);
        history?.assertLive();
        const bridge = new TransformStream<Uint8Array, Uint8Array>(), cancel = new AbortController(), abort = () => cancel.abort(signal?.reason);
        signal?.addEventListener('abort', abort, { once: true });
        const writing = files.writeStream(path, bridge.readable); void writing.catch(e => cancel.abort(e));
        const originals = this.inputs.originals.map(e => ({ path: e.path, ...e.digest, read: () => e.bytes.slice() }));
        const generating = writeCausalArchive({ blobs: m.blobs, bodyRefs: this.inputs.description.bodyRefs }, controls, originals, store, bridge.writable, { ...options, signal: cancel.signal, timing });
        try { const [, result] = await Promise.all([writing, generating]); return result; }
        catch (error) { cancel.abort(error); await Promise.allSettled([writing, generating]); throw error; }
        finally { signal?.removeEventListener('abort', abort); }
      }));
    // No publication until the closed ZIP, its inputs and the destination
    // have all been checked. Recovery still uses the independently fenced FS.
    const verifyOutput = async (fs: ProjectWorkspaceFS) => {
      const inspected = await measure('artifact-inspect', async () => {
        const file = await fs.readStream(path);
        if (!file?.blob || file.size !== generated.byteLength) return fail('output-close-unverified');
        return BackupArchive.inspect(await file.blob(), this.limits, signal);
      });
      if (inspected.archive.sha256 !== generated.sha256 || inspected.archive.byteLength !== generated.byteLength || json(inspected.archive.control.manifest) !== json(m)) return fail('output-readback');
      history?.expect(path);
      const observed = await measure('inputs-after', async () => {
        await this.validateInputs(signal, history, fs);
        return history ? this.readSteps(fs) : undefined;
      });
      return { inspected, observed };
    };
    const { inspected, observed } = history && manualLease
      ? await withMetadataRead(this.fs, undefined, ({ fs }) => verifyOutput(fs), { manualReadback: manualLease })
      : await verifyOutput(this.fs);
    checkAbort(signal);
    history?.assertLive();
    if (observed?.length) fail('output-stale');
    const receipt = await measure('receipt', () => this.append({ kind: 'artifactVerified', archive: { sha256: generated.sha256, byteLength: generated.byteLength }, location: 'opfsArtifact', sinkId }, manualLease, observed));
    if (history && receipt) {
      history.expect(receipt.path);
      history.measure(this.id, receipt.path, receipt.size);
      this.observeCompletion(history, [receipt.step]);
    }
    if (captureFile && !signal?.aborted) captureFile(Object.freeze({ id: this.id, token: this.source.token,
      archive: Object.freeze({ sha256: inspected.archive.sha256, byteLength: inspected.archive.byteLength }), blob: inspected.archive.sourceSnapshot() }));
  }

  async verifySelected(file: Blob) {
    const { step } = await this.artifact(), observed = await BackupArchive.inspect(file.slice(), this.limits), expected = (step.detail as Artifact).archive;
    if (observed.archive.sha256 !== expected.sha256 || observed.archive.byteLength !== expected.byteLength) return fail('output-selected-mismatch');
    if (!(await this.steps()).some(s => s.detail.kind === 'externalFileVerified'))
      await this.append({ kind: 'externalFileVerified', archive: expected, sinkId: newId(), profile: 'reselectedFileV1' });
  }
  async cancel() { if ((await this.steps()).some(s => s.detail.kind !== 'cancelled')) return fail('output-cancel-denied'); await this.append({ kind: 'cancelled', stage: 'beforeArtifact' }); }
}


/** Strict local label only; no filename or Project metadata interpretation. */
export function checkedBackupLabel(label?: string) {
  if (label === undefined) return;
  const c = new ProjectRecordFields(); c.text(canonicalControl(backupEncode(label)), 256, []);
}
