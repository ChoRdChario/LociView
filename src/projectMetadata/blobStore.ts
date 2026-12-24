import type { ProjectWorkspaceFS, WorkspaceFS, WorkspaceReadableFile } from '../platform/fs';
import { ProjectMutationCoordinator } from '../platform/projectLock';
import { ProjectRecordFields } from '../domain/projectRecordFields';
import { cloneCanonicalValue, type JsonObject } from '../domain/values';
import { checkLimits, type MetadataLimits } from './format';
import { assertTextPreparation, json, newId, readReceipt, readReceiptSnapshot, underWriteLease, writeReceipt, type MetadataReadPorts } from './persistence';
import { BlobStoreError, checkedBlobStream, ownedBoundedBlobStream, storedBlobStream, verifyStoredBlob, type BlobDigest, type BlobStreamLimits } from './blobStream';

export interface StoredBlobRef extends BlobDigest { readonly algorithm: 'sha256'; readonly mediaType: string }
export type BlobPresence = 'verified-present' | 'missing' | 'suspect' | 'unverified';
type BlobObservation = { presence: 'verified-present'; file: WorkspaceReadableFile } |
  { presence: Exclude<BlobPresence, 'verified-present'> };
export interface BlobStoreLimits extends BlobStreamLimits { readonly metadata: MetadataLimits }
interface Receipt extends BlobDigest { version: 'cas-object-1'; objectId: string }
const root = 'v2/cas', lockId = 'v2-cas';
const receiptPath = (hash: string) => `${root}/sha256/${hash.slice(0, 2)}/${hash.slice(2)}.json`;
const objectPath = (id: string) => `${root}/objects/${id}.bin`;
const suspectPath = (hash: string) => `${root}/suspect/${hash}.json`;
const readOnlyRawSources = new WeakMap<WorkspaceReadableFile, { file: WorkspaceReadableFile; ref: StoredBlobRef; limits: BlobStreamLimits }>();

/** Internal archive builder handoff; verifies raw CAS bytes once instead of twice while retaining effective limits and ownership. */
export function readOnlyArchiveRawStream(file: WorkspaceReadableFile, expected: BlobDigest, signal?: AbortSignal): ReadableStream<Uint8Array> | null {
  const entry = readOnlyRawSources.get(file);
  if (!entry || entry.ref.digest !== expected.digest || entry.ref.byteLength !== expected.byteLength || entry.file.size !== expected.byteLength) return null;
  const input = entry.file.size <= entry.limits.maxChunkBytes ? entry.file.stream('small-snapshot') : entry.file.stream();
  return ownedBoundedBlobStream(input, entry.limits, expected, signal);
}

/** Origin-scoped body service. Fixed namespace/lock, never a Project's writer. */
export class OriginBlobStore {
  private readonly limits: BlobStoreLimits;
  private readonly coordinator: ProjectMutationCoordinator;
  private readonly readFS: ProjectWorkspaceFS;
  private readonly suspect = new Set<string>();
  constructor(private readonly base: WorkspaceFS, limits: BlobStoreLimits, locks: LockManager | null) {
    for (const n of [limits.maxBlobBytes, limits.maxChunkBytes, limits.maxChunks])
      if (!Number.isSafeInteger(n) || n <= 0) throw new BlobStoreError('invalid');
    this.limits = Object.freeze({ ...limits, metadata: checkLimits(limits.metadata) });
    // Browser backend only; a missing LockManager cannot become local memory authority.
    this.coordinator = ProjectMutationCoordinator.browser(locks);
    this.readFS = this.coordinator.openView(base, root, lockId).workspace;
  }
  private ref(input: JsonObject | StoredBlobRef): StoredBlobRef {
    const value = cloneCanonicalValue(input, this.limits.metadata), c = new ProjectRecordFields(); c.blob(value, []);
    if (c.unknown) throw new BlobStoreError('invalid');
    return Object.freeze(value as unknown as StoredBlobRef);
  }
  private async receipt(fs: ProjectWorkspaceFS, ref: StoredBlobRef, singleSnapshot = false): Promise<Receipt | null> {
    const path = receiptPath(ref.digest);
    const r = singleSnapshot ? await readReceiptSnapshot<Receipt>(await fs.readStream(path), this.limits.metadata)
      : await readReceipt<Receipt>(fs, path, this.limits.metadata);
    if (r && (Object.keys(r).sort().join(',') !== 'byteLength,digest,objectId,version' || r.version !== 'cas-object-1' ||
      r.digest !== ref.digest || r.byteLength !== ref.byteLength || typeof r.objectId !== 'string' || !/^[0-9a-f]{32}$/.test(r.objectId))) throw new BlobStoreError('corrupt');
    return r;
  }
  private async writer<T>(action: (fs: ProjectWorkspaceFS) => Promise<T>): Promise<T> {
    const lease = await this.coordinator.tryAcquire(this.base, root, lockId);
    try {
      if (!lease.holdsWriteLock) throw new BlobStoreError('busy');
      // No cached index: every operation below reloads its exact receipt/body under this lock.
      lease.activateAfterDurableReload();
      return await underWriteLease(lease.workspace, () => action(lease.workspace));
    } finally { lease.release(); }
  }
  private async consume(file: WorkspaceReadableFile, expected: BlobDigest, signal?: AbortSignal): Promise<void> {
    if (file.size !== expected.byteLength) throw new BlobStoreError('mismatch');
    let done = false;
    const reader = storedBlobStream(file.stream(), this.limits, expected, () => { done = true; }, signal).getReader();
    try { while (!(await reader.read()).done) { /* bounded verification, no body accumulation */ } }
    finally { try { await reader.cancel(); } finally { reader.releaseLock(); } }
    if (!done) throw new BlobStoreError('incomplete');
  }
  private async verifyReceipt(fs: ProjectWorkspaceFS, ref: StoredBlobRef, r: Receipt, signal?: AbortSignal) {
    if (this.suspect.has(ref.digest) || await fs.exists(suspectPath(ref.digest))) throw new BlobStoreError('corrupt');
    const file = await fs.readStream(objectPath(r.objectId));
    try { if (!file) throw new BlobStoreError('mismatch'); await this.consume(file, ref, signal); }
    catch (error) {
      if (error instanceof BlobStoreError && error.code === 'mismatch') {
        this.suspect.add(ref.digest);
        await writeReceipt(fs, suspectPath(ref.digest), { version: 'cas-suspect-1' }, this.limits.metadata);
        throw new BlobStoreError('corrupt');
      }
      throw error;
    }
  }
  async put(input: ReadableStream<Uint8Array>, mediaType: string, expected?: JsonObject | StoredBlobRef, signal?: AbortSignal): Promise<StoredBlobRef> {
    const c = new ProjectRecordFields(); c.mime(mediaType, []);
    const expectedRef = expected && this.ref(expected);
    if (expectedRef && (expectedRef.mediaType !== mediaType || expectedRef.byteLength > this.limits.maxBlobBytes)) throw new BlobStoreError('invalid');
    return this.writer(async fs => {
      if (signal?.aborted) throw signal.reason ?? new DOMException('Operation aborted', 'AbortError');
      const id = newId(), path = objectPath(id);
      if (await fs.exists(path)) throw new BlobStoreError('corrupt');
      let saved: BlobDigest | null = null;
      const stream = checkedBlobStream(input, this.limits, result => { saved = result; }, expectedRef, signal);
      try { await fs.writeStream(path, stream); }
      finally { try { await stream.cancel(); } catch { /* Sink owns the original failure. */ } }
      if (!saved) throw new BlobStoreError('incomplete');
      const ref: StoredBlobRef = Object.freeze({ algorithm: 'sha256', ...(saved as BlobDigest), mediaType });
      const file = await fs.readStream(path); if (!file) throw new BlobStoreError('incomplete');
      await this.consume(file, ref, signal);
      const prior = await this.receipt(fs, ref);
      if (prior) {
        await this.verifyReceipt(fs, ref, prior, signal);
        // Only this fresh redundant attempt is removed; published/orphan history is never collected here.
        await fs.remove(path);
      } else {
        if (this.suspect.has(ref.digest) || await fs.exists(suspectPath(ref.digest))) throw new BlobStoreError('corrupt');
        if (signal?.aborted) throw signal.reason ?? new DOMException('Operation aborted', 'AbortError');
        await writeReceipt(fs, receiptPath(ref.digest), { version: 'cas-object-1', digest: ref.digest, byteLength: ref.byteLength, objectId: id }, this.limits.metadata);
      }
      return ref;
    });
  }
  async inspect(input: JsonObject | StoredBlobRef, preparation?: MetadataReadPorts, singleReceipt = true,
    onPresent?: (file: WorkspaceReadableFile) => void): Promise<BlobPresence> {
    if (preparation) assertTextPreparation(preparation);
    const ref = this.ref(input), observation = await this.observe(ref, singleReceipt || !!preparation);
    if (preparation) assertTextPreparation(preparation);
    if (onPresent && !preparation && observation.presence === 'verified-present')
      onPresent(this.verifiedFile(ref, observation.file));
    return observation.presence;
  }
  private async observe(ref: StoredBlobRef, singleSnapshot = true): Promise<BlobObservation> {
    try {
      if (this.suspect.has(ref.digest) || await this.readFS.exists(suspectPath(ref.digest))) return { presence: 'suspect' };
      const r = await this.receipt(this.readFS, ref, singleSnapshot); if (!r) return { presence: 'unverified' };
      const file = await this.readFS.readStream(objectPath(r.objectId));
      if (!file) return { presence: 'missing' };
      if (file.size !== ref.byteLength) return { presence: 'suspect' };
      return { presence: 'verified-present', file };
    } catch { return { presence: 'suspect' }; }
  }
  private async readStored(input: JsonObject | StoredBlobRef) {
    const ref = this.ref(input), observation = await this.observe(ref);
    if (observation.presence !== 'verified-present') throw new BlobStoreError('unverified');
    return { ref, file: observation.file };
  }
  /** Verified stream without diagnostic writes or lock acquisition, including on corruption. */
  private blobView(file: WorkspaceReadableFile, ref: StoredBlobRef,
    checked: (input: ReadableStream<Uint8Array>, complete: () => void) => ReadableStream<Uint8Array>,
    failed?: (error: unknown) => Promise<void>, direct = false): Pick<WorkspaceReadableFile, 'blob'> {
    if (!file.blob) return {};
    return { blob: async () => {
      // Verify the captured snapshot itself, never a different stream or later open.
      const provided = await file.blob!();
      const blob = provided instanceof Blob ? Blob.prototype.slice.call(provided) : undefined;
      if (!blob || blob.size !== ref.byteLength) {
        const error = new BlobStoreError('mismatch');
        try { await failed?.(error); } catch { /* Original mismatch remains authoritative. */ }
        throw error;
      }
      if (direct) {
        await verifyStoredBlob(blob, this.limits, ref, undefined, failed);
        return blob;
      }
      let complete = false;
      const reader = checked(blob.stream(), () => { complete = true; }).getReader();
      try {
        while (!(await reader.read()).done) { /* bounded verification */ }
        if (!complete) throw new BlobStoreError('incomplete');
        return blob;
      } finally {
        try { await reader.cancel(); } catch { /* Preserve original verification failure. */ }
        reader.releaseLock();
      }
    } };
  }
  private readLimits(ceiling: BlobStreamLimits) {
    for (const n of [ceiling.maxBlobBytes, ceiling.maxChunkBytes, ceiling.maxChunks])
      if (!Number.isSafeInteger(n) || n <= 0) throw new BlobStoreError('invalid');
    return Object.freeze({ maxBlobBytes: Math.min(ceiling.maxBlobBytes, this.limits.maxBlobBytes),
      maxChunkBytes: Math.min(ceiling.maxChunkBytes, this.limits.maxChunkBytes), maxChunks: Math.min(ceiling.maxChunks, this.limits.maxChunks) });
  }
  /** Preflight only. This checks limits and reference shape, never presence. */
  assertReadSize(input: JsonObject | StoredBlobRef, ceiling: BlobStreamLimits) {
    if (this.ref(input).byteLength > this.readLimits(ceiling).maxBlobBytes) throw new BlobStoreError('limit');
  }
  async openReadOnly(input: JsonObject | StoredBlobRef, ceiling: BlobStreamLimits = this.limits): Promise<WorkspaceReadableFile> {
    const limits = this.readLimits(ceiling);
    const ref = this.ref(input), observation = await this.observe(ref);
    if (observation.presence !== 'verified-present') throw new BlobStoreError('unverified');
    const { file } = observation;
    if (file.size > limits.maxBlobBytes) throw new BlobStoreError('limit');
    const checked = (input: ReadableStream<Uint8Array>, complete: () => void) => checkedBlobStream(input, limits, complete, ref);
    const view: WorkspaceReadableFile = { size: file.size, stream: () => checked(file.stream(), () => {}), ...this.blobView(file, ref, checked) };
    readOnlyRawSources.set(view, { file, ref, limits });
    return view;
  }
  async open(input: JsonObject | StoredBlobRef): Promise<WorkspaceReadableFile> {
    const { ref, file } = await this.readStored(input);
    return this.verifiedFile(ref, file);
  }
  private verifiedFile(ref: StoredBlobRef, file: WorkspaceReadableFile): WorkspaceReadableFile {
    const failed = this.suspectRecorder(ref);
    const checked = (input: ReadableStream<Uint8Array>, complete: () => void) => storedBlobStream(input, this.limits, ref, complete, undefined, failed);
    return { size: file.size, stream: () => checked(file.stream(), () => {}), ...this.blobView(file, ref, checked, failed, true) };
  }
  private suspectRecorder(ref: StoredBlobRef) {
    return async (error: unknown) => {
      if (error instanceof BlobStoreError && error.code === 'mismatch') {
        this.suspect.add(ref.digest);
        // Readers never gain a per-Project CAS writer. Busy/quota still rejects the original read.
        await this.writer(fs => writeReceipt(fs, suspectPath(ref.digest), { version: 'cas-suspect-1' }, this.limits.metadata));
      }
    };
  }
  /** Single-pass native Blob inspection + digest verification; writable reads mark suspect on corruption, readOnly enforces ceiling without writing. */
  async openVerifiedBlob<T extends { readonly digest: string; readonly byteLength: number }>(
    input: JsonObject | StoredBlobRef, inspect: (blob: Blob, stream?: ReadableStream<Uint8Array>) => Promise<T>, signal?: AbortSignal,
    options?: { readonly readOnly?: boolean; readonly ceiling?: BlobStreamLimits }): Promise<{ kind: 'verified'; result: T } | { kind: 'stream'; file: WorkspaceReadableFile }> {
    signal?.throwIfAborted();
    const readOnly = options?.readOnly === true;
    const ceiling = options?.ceiling ?? this.limits;
    if (readOnly) {
      for (const n of [ceiling.maxBlobBytes, ceiling.maxChunkBytes, ceiling.maxChunks])
        if (!Number.isSafeInteger(n) || n <= 0) throw new BlobStoreError('invalid');
    }
    const limits: BlobStreamLimits = readOnly ? Object.freeze({
      maxBlobBytes: Math.min(ceiling.maxBlobBytes, this.limits.maxBlobBytes),
      maxChunkBytes: Math.min(ceiling.maxChunkBytes, this.limits.maxChunkBytes),
      maxChunks: Math.min(ceiling.maxChunks, this.limits.maxChunks),
    }) : this.limits;
    const { ref, file } = await this.readStored(input);
    if (file.size > limits.maxBlobBytes) throw new BlobStoreError('limit');
    const failed = readOnly ? undefined : this.suspectRecorder(ref);
    if (!file.blob) {
      const checked = readOnly
        ? (stream: ReadableStream<Uint8Array>, complete: () => void) => checkedBlobStream(stream, limits, complete, ref, signal)
        : (stream: ReadableStream<Uint8Array>, complete: () => void) => storedBlobStream(stream, this.limits, ref, complete, signal, failed);
      return { kind: 'stream', file: { size: file.size, stream: () => checked(file.stream(), () => {}) } };
    }
    const provided = await file.blob();
    const nativeBlob = provided instanceof Blob ? Blob.prototype.slice.call(provided) : undefined;
    if (!nativeBlob || nativeBlob.size !== ref.byteLength) {
      const error = new BlobStoreError('mismatch');
      if (failed) { try { await failed(error); } catch { /* Original mismatch remains authoritative. */ } }
      throw error;
    }
    if (nativeBlob.size > limits.maxBlobBytes) throw new BlobStoreError('limit');
    const verifyReadOnlyChecked = async () => {
      let complete = false;
      const reader = checkedBlobStream(Blob.prototype.stream.call(nativeBlob), limits, () => { complete = true; }, ref, signal).getReader();
      try {
        while (!(await reader.read()).done) { /* bounded verification */ }
        if (!complete) throw new BlobStoreError('incomplete');
      } finally {
        try { await reader.cancel(); } catch { /* Preserve original verification failure. */ }
        reader.releaseLock();
      }
    };
    let boundedCompleted = false;
    const boundedStream = readOnly
      ? ownedBoundedBlobStream(Blob.prototype.stream.call(nativeBlob), limits, ref, signal, () => { boundedCompleted = true; })
      : undefined;
    try {
      const result = await inspect(nativeBlob, boundedStream);
      if (boundedStream && !boundedCompleted) {
        if (boundedStream.locked) throw new BlobStoreError('incomplete');
        await boundedStream.cancel().catch(() => {});
        await verifyReadOnlyChecked();
      }
      if (result.digest !== ref.digest || result.byteLength !== ref.byteLength) {
        const error = new BlobStoreError('mismatch');
        if (failed) { try { await failed(error); } catch { /* Original mismatch remains authoritative. */ } }
        throw error;
      }
      return { kind: 'verified', result };
    } catch (error) {
      if (boundedStream && !boundedCompleted && !boundedStream.locked) await boundedStream.cancel().catch(() => {});
      if (error instanceof BlobStoreError || signal?.aborted) throw error;
      if (readOnly) await verifyReadOnlyChecked();
      else await verifyStoredBlob(nativeBlob, this.limits, ref, signal, failed);
      throw error;
    }
  }
  /** Export/suspected corruption requires a complete byte verification, unlike metadata-only inspection. */
  async verify(input: JsonObject | StoredBlobRef, signal?: AbortSignal): Promise<void> {
    const ref = this.ref(input);
    await this.writer(async fs => {
      const r = await this.receipt(fs, ref); if (!r) throw new BlobStoreError('unverified');
      await this.verifyReceipt(fs, ref, r, signal);
    });
  }
}

export type PresentBodyObserver = DestinationBodies | ((store: OriginBlobStore, ref: JsonObject) => void)
  | { hasVerified(store: OriginBlobStore, ref: JsonObject): boolean };

/** One destination inspection. Never retain a File or a stream between checks. */
export class DestinationBodies {
  private readonly checked = new Map<string, Promise<void>>();
  private tail = Promise.resolve();
  constructor(readonly store: Pick<OriginBlobStore, 'openReadOnly'>) {}

  verify(ref: JsonObject | StoredBlobRef): Promise<void> {
    const key = json(ref), existing = this.checked.get(key);
    if (existing) return existing;
    // Parallel provider requests must still drain one body at a time. A failed
    // read rejects every later request in this inspection, including finalization.
    const work = this.tail.then(() => DestinationBodies.consume(this.store, ref));
    this.checked.set(key, work);
    this.tail = work;
    return work;
  }
  finish() { return this.tail; }
  static async consume(store: Pick<OriginBlobStore, 'openReadOnly'>, ref: JsonObject | StoredBlobRef) {
    const file = await store.openReadOnly(ref), reader = file.stream().getReader();
    try { while (!(await reader.read()).done) { /* bounded verified stream */ } }
    finally { try { await reader.cancel(); } finally { reader.releaseLock(); } }
  }
}
