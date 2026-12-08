import { withJobDiscovery, type JobDiscovery, type ReceiveJobRead } from './jobDiscovery';
import type { ProjectWorkspaceFS } from '../platform/fs';
import { equalBytes, json, newId, readReceipt, technicalId, writeReceipt } from '../projectMetadata/persistence';
import { fail, type MetadataLimits } from '../projectMetadata/format';
import { TransactionJournal, type JournalEntry, type PreparedJournal } from '../projectMetadata/journal';
import { CleanArchive } from './cleanArchive';
import { PackageArchive } from './zipArchive';
import { PACKAGE_LIMITS as L } from './contract';
import { cleanInputDescriptor, packageReference as reference } from './cleanInputDescriptor';
import { reviewCleanMarker, reviewEditChildBinding, reviewEditPublication, validateReviewEditChild, type ReviewEditBinding } from './reviewEditControls';
import { workspacePackageRoot } from './workspaceBases';
import type { OutputIntegrityRead } from './outputIntegrityRead';

const root = (fs: ProjectWorkspaceFS, id: string) => `${workspacePackageRoot(fs)}clean-input/${technicalId(id)}/`;
const index = (fs: ProjectWorkspaceFS, id: string) => `${workspacePackageRoot(fs)}clean-input-index/${technicalId(id)}.json`;

/** Independent input authority, never a Workspace base or a merge into existing work. */
export class CleanInputJob {
  private constructor(private readonly fs: ProjectWorkspaceFS, readonly id: string, private readonly limits: MetadataLimits,
    readonly inspection: CleanArchive, private readonly input: Blob, readonly start: { operation: 'importClean' } | null, private readonly reselected = false,
    private readonly reviewEdit?: ReviewEditBinding, private readonly integrity?: OutputIntegrityRead) {}
  assertOwner(fs: ProjectWorkspaceFS) { if (fs !== this.fs) fail('clean-input-owner'); }
  readonly purpose = 'importClean' as const;
  get source() { return this.inspection.source; }
  get blobEntries() { return this.inspection.archive.control.manifest.blobs; }
  bodyBlob(ref: { digest?: unknown }) { return this.inspection.archive.entryBlob(`blobs/sha256/${ref.digest}`); }
  path(name: string) { return `${root(this.fs, this.id)}${name}`; }
  private descriptor() { return cleanInputDescriptor(this.id, this.inspection); }
  private marker(kind: 'index' | 'start') { return this.reviewEdit ? reviewCleanMarker(kind, this.id, reference(this.descriptor()), this.reviewEdit) :
    { schema: `lociview-clean-input-${kind}-1`, jobId: this.id, input: reference(this.descriptor()) }; }
  private startRecord() { return this.marker('start'); }
  static async prepare(fs: ProjectWorkspaceFS, file: Blob, limits: MetadataLimits) {
    if (!(file instanceof Blob)) return fail('clean-input-file');
    const input = file.slice(); return new CleanInputJob(fs, newId(), limits, await CleanArchive.inspect(input, limits), input, null);
  }
  static async fromSelectedArchive(fs: ProjectWorkspaceFS, selected: PackageArchive, limits: MetadataLimits) {
    const inspection = await CleanArchive.fromSelectedArchive(selected, limits);
    return new CleanInputJob(fs, newId(), limits, inspection, inspection.archive.sourceSnapshot(), null);
  }
  /** Fixed private child; never expose its ZIP as a file-reselection choice. */
  static async prepareReview(fs: ProjectWorkspaceFS, expected: ReturnType<typeof cleanInputDescriptor>, binding: ReviewEditBinding, limits: MetadataLimits) {
    const descriptor = structuredClone(expected), id = technicalId(descriptor.jobId);
    const parent = await validateReviewEditChild(fs, id, descriptor, binding, limits);
    const inspection = parent.prepared.clean, input = inspection.archive.sourceSnapshot();
    if (await fs.exists(`${root(fs, id)}start.json`) || await fs.exists(`${root(fs, id)}published.json`) ||
      (await new TransactionJournal(fs, limits).entries()).some(e => e.start.transactionId === id)) return this.open(fs, id, limits);
    const exists = (await fs.list(root(fs, id))).length > 0 || await fs.exists(index(fs, id));
    const job = new CleanInputJob(fs, id, limits, inspection, input, null, !!exists, binding);
    // A torn descriptor/index is evidence loss; an absent unacknowledged ZIP alone can be resumed.
    if (exists) await job.checkBinding(); return job;
  }
  static async ids(fs: ProjectWorkspaceFS, packagePaths?: readonly string[]) {
    const prefix = `${workspacePackageRoot(fs)}clean-input/`, ix = `${workspacePackageRoot(fs)}clean-input-index/`;
    const paths = packagePaths ? packagePaths.filter(p => p.startsWith(prefix)) : await fs.list(prefix);
    const indices = packagePaths ? packagePaths.filter(p => p.startsWith(ix)) : await fs.list(ix); let controls = 0;
    if (paths.length + indices.length > L.entryCount) fail('clean-input-budget');
    for (const path of [...paths, ...indices]) {
      if (!(path.startsWith(prefix) ? /^[0-9a-f]{32}\/(input\.zip|input\.json|start\.json|published\.json|abandoned\.json)$/.test(path.slice(prefix.length)) : /^[0-9a-f]{32}\.json$/.test(path.slice(ix.length)))) fail('clean-input-path');
      const file = await fs.readStream(path); if (!file || !Number.isSafeInteger(file.size) || file.size < 0) return fail('clean-input-missing');
      if (path.endsWith('.zip') ? file.size > L.archiveBytes : file.size > L.controlBytes || (controls += file.size) > L.controlsBytes) fail('clean-input-budget');
    }
    return [...new Set([...paths.map(p => p.slice(prefix.length, prefix.length + 32)), ...indices.map(p => p.slice(ix.length, ix.length + 32))])];
  }
  private static abandonment(id: string) { return { schema: 'lociview-clean-input-abandoned-1', jobId: id, stage: 'beforeStart' }; }
  static async inputState(fs: ProjectWorkspaceFS, id: string, limits: MetadataLimits) {
    if (!(await this.ids(fs)).includes(technicalId(id))) return fail('clean-input-missing');
    return this.inputStateKnown(fs, id, limits);
  }
  private static async inputStateKnown(fs: ProjectWorkspaceFS, id: string, limits: MetadataLimits) {
    const path = root(fs, id), start = await fs.readStream(`${path}start.json`), abandoned = await fs.readStream(`${path}abandoned.json`);
    if (start) { if (abandoned) fail('clean-input-state'); return 'started' as const; }
    if ((await new TransactionJournal(fs, limits).entries()).some(e => e.start.transactionId === id) || await fs.exists(`${path}published.json`)) fail('clean-input-state');
    if (abandoned) { if (json(await readReceipt(fs, `${path}abandoned.json`, limits)) !== json(this.abandonment(id))) fail('clean-input-state'); return 'abandoned' as const; }
    return 'input-required' as const;
  }
  static async reselect(fs: ProjectWorkspaceFS, id: string, file: Blob, limits: MetadataLimits) {
    if (await reviewEditChildBinding(fs, id, limits)) return fail('review-edit-private-child');
    if (await this.inputState(fs, id, limits) !== 'input-required') return fail('clean-input-reselect-denied');
    const candidate = await this.prepare(fs, file, limits), job = new CleanInputJob(fs, id, limits, candidate.inspection, candidate.input, null, true);
    await job.checkBinding(); return job;
  }
  private async checkBinding() {
    if (json(await readReceipt(this.fs, this.path('input.json'), this.limits)) !== json(this.descriptor()) ||
      json(await readReceipt(this.fs, index(this.fs, this.id), this.limits)) !== json(this.marker('index'))) fail('clean-input-binding');
    if (this.reviewEdit) return validateReviewEditChild(this.fs, this.id, this.descriptor(), this.reviewEdit, this.limits, this.integrity);
  }
  static withDiscovery<Result>(fs: ProjectWorkspaceFS, limits: MetadataLimits, action: (scope: JobDiscovery<ReceiveJobRead<CleanInputJob>>) => Promise<Result>, integrity?: OutputIntegrityRead, packagePaths?: readonly string[]) {
    const owned = { ...limits };
    let entries: ReturnType<TransactionJournal['entries']> | undefined;
    return withJobDiscovery(() => this.ids(fs, packagePaths), async id => {
      const state = await this.inputStateKnown(fs, id, owned);
      if (state !== 'started') return { state };
      const { job } = await this.openStarted(fs, id, owned, integrity);
      const receipt = await readReceipt(fs, job.path('published.json'), owned);
      const kinds: string[] = [];
      if (receipt) {
        const found = (await (entries ??= new TransactionJournal(fs, owned).entries())).find(e => e.start.transactionId === id);
        if (!found?.prepared || !found.publication) return fail('clean-input-unpublished');
        const entry = { prepared: found.prepared, publication: found.publication };
        const source = await job.validateOpenedJournal(entry.prepared);
        if (json(receipt) !== json(job.publicationRecord(entry, source.heads))) fail('clean-input-completion');
        kinds.push('cleanPublished');
      }
      return { state, job, kinds: Object.freeze(kinds) };
    }, action);
  }
  static async open(fs: ProjectWorkspaceFS, id: string, limits: MetadataLimits, integrity?: OutputIntegrityRead) {
    return (await this.openVerified(fs, id, limits, integrity)).job;
  }
  private static async openVerified(fs: ProjectWorkspaceFS, id: string, limits: MetadataLimits, integrity?: OutputIntegrityRead) {
    if (await this.inputState(fs, id, limits) !== 'started') return fail('clean-input-incomplete');
    return this.openStarted(fs, id, limits, integrity);
  }
  private static async openStarted(fs: ProjectWorkspaceFS, id: string, limits: MetadataLimits, integrity?: OutputIntegrityRead) {
    const binding = await reviewEditChildBinding(fs, id, limits);
    let blob: Blob, inspection: CleanArchive;
    if (binding && integrity) {
      const input = await readReceipt<ReturnType<typeof cleanInputDescriptor>>(fs, `${root(fs, id)}input.json`, limits);
      if (!input) return fail('clean-input-binding');
      const start = await readReceipt(fs, `${root(fs, id)}start.json`, limits);
      const archive = await integrity.archive(fs, `${root(fs, id)}input.zip`, input.archive, { input, binding, start }, limits);
      blob = archive.sourceSnapshot(); inspection = await CleanArchive.fromSelectedArchive(archive, limits);
    } else {
      const f = await fs.readStream(`${root(fs, id)}input.zip`); if (!f?.blob || f.size > L.archiveBytes) return fail('clean-input-missing');
      blob = await f.blob(); if (blob.size !== f.size) fail('clean-input-size');
      inspection = await CleanArchive.inspect(blob, limits);
    }
    const job = new CleanInputJob(fs, id, limits, inspection, blob, { operation: 'importClean' }, false, binding, integrity);
    const parent = await job.checkBinding();
    if (json(await readReceipt(fs, job.path('start.json'), limits)) !== json(job.startRecord())) fail('clean-input-start');
    return { job, parent };
  }
  async persist(additionalBytes: number) {
    this.fs.mutationAuthority.assertWorkspaceWriteAuthorized();
    if (this.reviewEdit) await validateReviewEditChild(this.fs, this.id, this.descriptor(), this.reviewEdit, this.limits);
    if (this.start) return fail('clean-input-exists');
    if (this.reselected) {
      if (await CleanInputJob.inputState(this.fs, this.id, this.limits) !== 'input-required') return fail('clean-input-reselect-denied');
      await this.checkBinding();
    } else if ((await this.fs.list(this.path(''))).length) fail('clean-input-exists');
    let size = 0; const paths = await this.fs.list(workspacePackageRoot(this.fs)); if (paths.length > L.entryCount) fail('clean-input-budget');
    for (const path of paths) { const f = await this.fs.readStream(path); if (!f || !Number.isSafeInteger(f.size) || f.size < 0) return fail('clean-input-size'); size += f.size; }
    if (!Number.isSafeInteger(additionalBytes) || additionalBytes < 0 || size + this.input.size + additionalBytes + 4 * L.controlBytes > 2_147_483_648 - 16_777_216) fail('clean-input-budget');
    await writeReceipt(this.fs, this.path('input.json'), this.descriptor(), this.limits);
    await writeReceipt(this.fs, index(this.fs, this.id), this.marker('index'), this.limits);
    await this.fs.writeStream(this.path('input.zip'), this.input.stream());
    const f = await this.fs.readStream(this.path('input.zip')); if (!f?.blob || f.size !== this.input.size) return fail('clean-input-spool');
    const saved = await CleanArchive.inspect(await f.blob(), this.limits);
    if (saved.archive.sha256 !== this.inspection.archive.sha256) fail('clean-input-spool');
    await writeReceipt(this.fs, this.path('start.json'), this.startRecord(), this.limits);
    return CleanInputJob.open(this.fs, this.id, this.limits);
  }
  async inventory() { return this.inspection.description.closure.semanticRefs.map(r => ({ ...r })); }
  async validateJournal(prepared: PreparedJournal) {
    return CleanInputJob.validateJournalFresh(this.fs, this.id, this.limits, prepared, this.integrity);
  }
  /** Opens current acknowledged bytes itself; a retained Job never supplies validation evidence. */
  static async validateJournalFresh(fs: ProjectWorkspaceFS, id: string, limits: MetadataLimits, prepared: PreparedJournal, integrity?: OutputIntegrityRead) {
    const saved = await CleanInputJob.open(fs, id, limits, integrity);
    return saved.validateOpenedJournal(prepared);
  }
  private async validateOpenedJournal(prepared: PreparedJournal) {
    const source = this.inspection.source, s = prepared.start;
    if (s.purpose !== 'importClean' || s.transactionId !== this.id || s.repositoryId !== this.id || s.predecessor !== null || s.baseHeads.length ||
      prepared.remote || json(s.proof) !== json(source.proof)) return fail('clean-input-journal');
    const parts = await new TransactionJournal(this.fs, this.limits).validateParts(prepared), original = source.originalChanges();
    if (parts.length !== original.length || parts.some((p, i) => !equalBytes(p, original[i]!))) fail('clean-input-originals');
    return source;
  }
  private async publicationEntry() {
    const entry = (await new TransactionJournal(this.fs, this.limits).entries()).find(e => e.start.transactionId === this.id);
    if (!entry?.prepared || !entry.publication) return fail('clean-input-unpublished');
    return { prepared: entry.prepared, publication: entry.publication };
  }
  private publicationRecord(entry: { prepared: PreparedJournal; publication: NonNullable<JournalEntry['publication']> }, heads: readonly string[]) {
    if (json(entry.publication.heads) !== json(heads)) fail('clean-input-publication');
    return { schema: 'lociview-clean-input-published-1', jobId: this.id, start: reference(this.startRecord()),
      journal: reference(entry.prepared), publication: reference(entry.publication) };
  }
  private async publication() {
    const entry = await this.publicationEntry(), source = await this.validateJournal(entry.prepared);
    return this.publicationRecord(entry, source.heads);
  }
  /** Parent receipt derivation inside the caller's write lease. No archive proof escapes. */
  async reviewParentPublication(expected: ReviewEditBinding) {
    this.fs.mutationAuthority.assertWorkspaceWriteAuthorized();
    const binding = structuredClone(expected);
    const receipt = await readReceipt(this.fs, this.path('published.json'), this.limits);
    if (!receipt) return fail('clean-input-completion');
    const entry = await this.publicationEntry();
    const { job, parent } = await CleanInputJob.openVerified(this.fs, this.id, this.limits);
    if (!parent || json(parent.binding) !== json(binding)) return fail('review-edit-child-binding');
    const source = await job.validateOpenedJournal(entry.prepared);
    if (json(receipt) !== json(this.publicationRecord(entry, source.heads))) fail('clean-input-completion');
    return reviewEditPublication(this.fs, parent, this.limits);
  }
  async complete() { await writeReceipt(this.fs, this.path('published.json'), await this.publication(), this.limits); }
  async steps() {
    const p = await readReceipt(this.fs, this.path('published.json'), this.limits);
    if (!p) return [];
    if (json(p) !== json(await this.publication())) fail('clean-input-completion');
    return [{ detail: { kind: 'cleanPublished' as const } }];
  }
  async validateCompletion() { await this.steps(); }
  /** One strict completion traversal, used only by the output readiness check. */
  async validateTerminalCompletion() { return (await this.steps()).some(step => step.detail.kind === 'cleanPublished'); }
  static async abandon(fs: ProjectWorkspaceFS, id: string, limits: MetadataLimits) {
    if (await reviewEditChildBinding(fs, id, limits)) return fail('review-edit-private-child');
    if (await this.inputState(fs, id, limits) === 'started') return fail('clean-input-abandon-denied');
    await writeReceipt(fs, `${root(fs, id)}abandoned.json`, this.abandonment(id), limits);
  }
}
