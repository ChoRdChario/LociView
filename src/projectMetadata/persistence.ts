import { parseJsonWithoutDuplicateMembers } from '../core/json';
import { canonical } from '../domain/projectGraphSupport';
import { cloneCanonicalValue, type JsonValue } from '../domain/values';
import type { ProjectWorkspaceFS, ProjectMutationAuthority, WorkspaceReadableFile } from '../platform/fs';
import type { MetadataStorageFactory } from './repository';
import { fail, type MetadataLimits } from './format';

export const equalBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
export const json = (v: unknown) => canonical(v as JsonValue);
export const technicalId = (v: unknown): string => typeof v === 'string' && /^[0-9a-f]{32}$/.test(v) ? v : fail('technical-id');
export const newId = () => crypto.randomUUID().replaceAll('-', '');
/** Local elapsed-time diagnostics only; no source values, evidence or authority. */
export type MetadataTiming = (stage: string, milliseconds: number) => void;
export function measureMetadata<T>(timing: MetadataTiming | undefined, stage: string, action: () => Promise<T>): Promise<T> {
  if (!timing) return action();
  const started = performance.now();
  return action().finally(() => { try { timing(stage, performance.now() - started); } catch { /* Observers cannot change the result. */ } });
}
export async function digest(bytes: Uint8Array): Promise<string> {
  return digestOwned(bytes.slice().buffer);
}
/** Private, stable bytes only. Web Crypto consumes the exact view. */
export async function digestOwned(bytes: Uint8Array<ArrayBuffer> | ArrayBuffer): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(v => v.toString(16).padStart(2, '0')).join('');
}
export const jsonDigest = (v: unknown) => digest(new TextEncoder().encode(json(v)));
export const metadataPath = (fs: ProjectWorkspaceFS, suffix: string) => `${fs.projectRoot ? `${fs.projectRoot}/` : ''}v2/metadata/${suffix}`;

// Private operation ports may consume one file per check, including a new open on readback.
// No open file is kept across calls.
const inspectionPorts = new WeakSet<ProjectWorkspaceFS>();
const inspectionOwners = new WeakMap<ProjectWorkspaceFS, ProjectWorkspaceFS>();

/** Use only a scoped reader issued for this exact workspace. Its own methods
 * enforce expiry when the enclosing operation ends. */
export function backupInspectionFS(owner: ProjectWorkspaceFS, reader: ProjectWorkspaceFS) {
  if (inspectionOwners.get(reader) !== owner) return fail('backup-inspection-owner');
  return reader;
}

/** Local receipts, not arbitrary package parsing. Bound before parsing; never log contents. */
export async function readReceipt<T>(fs: ProjectWorkspaceFS, path: string, limits: MetadataLimits): Promise<T | null> {
  const file = await fs.readStream(path);
  if (inspectionPorts.has(fs)) return readReceiptSnapshot<T>(file, limits);
  if (!file) return null;
  if (file.size > limits.maxTotalBytes) fail('receipt-budget');
  const bytes = await fs.readBytes(path);
  if (!bytes || bytes.length !== file.size) return fail('receipt-read');
  return decodeReceipt<T>(bytes, limits);
}

/** Consume exactly the declared bytes of the receipt opened for this inspection. */
export async function readReceiptSnapshot<T>(file: WorkspaceReadableFile | null, limits: MetadataLimits): Promise<T | null> {
  return (await readSizedReceiptSnapshot<T>(file, limits))?.value ?? null;
}

/** The caller has already bounded the expected size against its descriptor. */
export function readInspectedBytes(fs: ProjectWorkspaceFS, path: string, file: WorkspaceReadableFile) {
  return inspectionPorts.has(fs) ? consumeSnapshot(file) : fs.readBytes(path);
}

async function consumeSnapshot(file: WorkspaceReadableFile) {
  const size = file.size;
  if (!Number.isSafeInteger(size) || size < 0) fail('receipt-read');
  const bytes = new Uint8Array(size), reader = file.stream().getReader();
  let offset = 0, failed = false, failure: unknown;
  try {
    for (;;) {
      const part = await reader.read(); if (part.done) break;
      if (!(part.value instanceof Uint8Array) || !part.value.length || part.value.length > bytes.length - offset) fail('receipt-read');
      bytes.set(part.value, offset); offset += part.value.length;
    }
    if (offset !== size || file.size !== size) fail('receipt-read');
  } catch (error) { failed = true; failure = error; }
  finally {
    try { await reader.cancel(); } catch (error) { if (!failed) { failed = true; failure = error; } }
    try { reader.releaseLock(); } catch (error) { if (!failed) { failed = true; failure = error; } }
  }
  if (failed) throw failure;
  return bytes;
}

/** Decode once, retaining neither the input bytes nor an unchecked size. */
export async function readSizedReceiptSnapshot<T>(file: WorkspaceReadableFile | null, limits: MetadataLimits) {
  if (!file) return null;
  if (file.size > limits.maxTotalBytes) fail('receipt-budget');
  const bytes = await consumeSnapshot(file);
  const value = decodeReceipt<T>(bytes, limits);
  // The fatal UTF-8 decoder and canonical JSON check guarantee exact bytes,
  // except that TextDecoder strips a leading UTF-8 BOM.
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  return { value, canonicalSize: bytes.length - (bom ? 3 : 0) };
}

/** Pure local-receipt decoding; callers retain ownership of fresh, bounded I/O. */
export function decodeReceipt<T>(bytes: Uint8Array, limits: MetadataLimits): T {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const value = cloneCanonicalValue(parseJsonWithoutDuplicateMembers(text), limits);
    if (!value || typeof value !== 'object' || Array.isArray(value) || json(value) !== text) fail('receipt-canonical');
    return value as T;
  } catch { return fail('receipt-invalid'); }
}

/** Write-once, compare/read back. A torn file is repair state, not implicit overwrite permission. */
export async function writeReceipt(fs: ProjectWorkspaceFS, path: string, value: unknown, limits: MetadataLimits,
  firstRestoreLease?: object): Promise<void> {
  const checked = cloneCanonicalValue(value, limits), text = json(checked);
  if (new TextEncoder().encode(text).length > limits.maxTotalBytes) fail('receipt-budget');
  // A receipt write always stays outside the two independent inspections.
  const inspect = () => firstRestoreLease
    ? withFirstRestoreInput(fs, firstRestoreLease, files => readReceipt(files, path, limits))
    : readReceipt(fs, path, limits);
  const previous = await inspect();
  if (previous !== null) { if (json(previous) !== text) fail('receipt-exists'); return; }
  fs.mutationAuthority.assertWorkspaceWriteAuthorized();
  await fs.writeText(path, text, {assertOwned:()=>fs.mutationAuthority.assertWorkspaceWriteAuthorized()});
  fs.mutationAuthority.assertWorkspaceWriteAuthorized();
  if (json(await inspect()) !== text) fail('receipt-readback');
}

// Serialize all service instances sharing the same project lease, not just one UI instance.
const queues = new WeakMap<ProjectMutationAuthority, Promise<unknown>>();
type ManualSelection = () => Promise<readonly string[]>;
type WriteFence = (openingManualBackup: boolean) => Promise<void | ManualSelection>;
const writeFences = new WeakMap<ProjectWorkspaceFS, WriteFence>();
const activeLeases = new WeakMap<ProjectWorkspaceFS, { token: object; selection: ManualSelection | undefined;
  display?: { binding: string; scope: object; names?: string[] } }>();
export interface MetadataReadPorts { readonly fs: ProjectWorkspaceFS; readonly factory?: MetadataStorageFactory }
export type TextCommitPhase = 'journal' | 'repository' | 'publication' | 'readback';
export interface TextCommitPorts extends MetadataReadPorts {
  readonly factory: MetadataStorageFactory;
  advance(phase: Exclude<TextCommitPhase, 'journal'>): Promise<void>;
  assertCanAcknowledge(): void;
}
type TextCommitOperation = <T>(transaction: string, documentKey: string, action: (ports: TextCommitPorts) => Promise<T>) => Promise<T>;
const preparationOwners = new WeakMap<MetadataReadPorts, { fs: ProjectWorkspaceFS; assertLive(): void }>();
export function textPreparationFS(owner: ProjectWorkspaceFS, ports: MetadataReadPorts) {
  const binding = preparationOwners.get(ports);
  if (!binding || binding.fs !== owner) return fail('text-preparation-owner');
  binding.assertLive();
  return ports.fs;
}
/** An Origin reader has its own filesystem; only a live edit can request its single-snapshot check. */
export function assertTextPreparation(ports: MetadataReadPorts) {
  const binding = preparationOwners.get(ports);
  if (!binding) return fail('text-preparation-owner');
  binding.assertLive();
}
type TextPreparation = <T>(action: (ports: MetadataReadPorts & Pick<TextCommitPorts, 'assertCanAcknowledge'>) => Promise<T>, assertLease: () => void) => Promise<T>;
type BoundTextCommit = <T>(transaction: string, documentKey: string, action: (ports: TextCommitPorts) => Promise<T>, assertLease: () => void) => Promise<T>;
const textCommits = new WeakMap<ProjectWorkspaceFS, { factory: MetadataStorageFactory; namedGeneration: boolean; enabled(): boolean; prepare: TextPreparation; run: BoundTextCommit }>();
const liveTextDocuments = new WeakMap<ProjectWorkspaceFS, { factory: MetadataStorageFactory; key: string }>();
export function assertTextDocumentWriter(fs: ProjectWorkspaceFS, factory: MetadataStorageFactory, key: string) {
  const owner = liveTextDocuments.get(fs);
  if (!owner || owner.factory !== factory || owner.key !== key) return fail('text-commit-document');
}
export function registerTextCommit(fs: ProjectWorkspaceFS, factory: MetadataStorageFactory,
  namedGeneration: boolean, enabled: () => boolean, prepare: TextPreparation, run: BoundTextCommit): void {
  if (textCommits.has(fs)) fail('text-commit-binding');
  textCommits.set(fs, { factory, namedGeneration, enabled, prepare, run });
}
export function selectedTextCommit(fs: ProjectWorkspaceFS, factory: MetadataStorageFactory, lease: object) {
  const entry = textCommits.get(fs);
  if (entry && entry.factory !== factory) return fail('generation-storage-binding');
  if (!entry?.enabled()) return;
  if (!lease || activeLeases.get(fs)?.token !== lease) return fail('text-commit-lease');
  const assertLease = () => {
    if (activeLeases.get(fs)?.token !== lease) fail('text-commit-lease');
  };
  const write: TextCommitOperation = (transaction, key, action) => entry.run(transaction, key, async ports => {
    if (entry.namedGeneration && ports.fs !== fs) inspectionPorts.add(ports.fs);
    liveTextDocuments.set(ports.fs, { factory: ports.factory, key });
    try { return await action(ports); } finally { liveTextDocuments.delete(ports.fs); }
  }, assertLease);
  const prepare = <T>(action: (ports: MetadataReadPorts) => Promise<T>) => entry.prepare(async ports => {
    const reader = Object.freeze({ fs: ports.fs, factory: ports.factory });
    if (entry.namedGeneration && ports.fs !== fs) inspectionPorts.add(ports.fs);
    preparationOwners.set(reader, { fs, assertLive: ports.assertCanAcknowledge });
    try { return await action(reader); } finally { preparationOwners.delete(reader); }
  }, assertLease);
  return { prepare, write };
}
/** Only the issuing generation can supply a faster writer for its current lease. */
export type BackupPhase =
  | { kind: 'evidence'; entries: number }
  | { kind: 'originals'; jobId: string; entries: number; evidence: readonly string[] }
  | { kind: 'changes'; jobId: string; entries: number }
  | { kind: 'inputs'; jobId: string; entries: number }
  | { kind: 'receipt'; jobId: string; record: 'index' | 'start' | { step: string } }
  | { kind: 'archive'; jobId: string; sinkId: string };
type BackupAction<T> = (fs: ProjectWorkspaceFS, live?: () => Promise<void>) => Promise<T>;
type InputReceipts = { index: BackupAction<void>; start: BackupAction<void> };
type PhaseRunner = <T>(phase: BackupPhase, assertLease: () => void, action: BackupAction<T>, receipts?: InputReceipts) => Promise<T>;
type BackupOwner = { kind: 'first' | 'manual'; enabled(): boolean };
const backupPhases = new WeakMap<ProjectWorkspaceFS, { owner: BackupOwner; run: PhaseRunner }>();
export function registerBackupPhases(fs: ProjectWorkspaceFS, owner: BackupOwner, run: PhaseRunner) {
  if (backupPhases.has(fs)) fail('backup-phase-binding');
  backupPhases.set(fs, { owner, run });
}
export function hasBackupLease(fs: ProjectWorkspaceFS, kind: BackupOwner['kind'], lease?: object) {
  const owner = backupPhases.get(fs)?.owner;
  return !!lease && activeLeases.get(fs)?.token === lease && owner?.kind === kind && owner.enabled();
}
/** Only an issued read inside the live, selected workspace can consume the file
 * whose size was just charged. Other readers retain their independent opens. */
export function isSelectedBackupRead(reader: ProjectWorkspaceFS, lease?: object): boolean {
  const owner = inspectionOwners.get(reader);
  return !!owner && hasBackupLease(owner, 'manual', lease);
}
// §31. Only the two provider reads of one new backup can share a scope.
// The reader, binding and lease come from the live selection, never from the ZIP.
const displayReads = new WeakMap<ProjectWorkspaceFS, { scope: object; capture: boolean }>();
export function backupDisplayRead(reader: ProjectWorkspaceFS) { return displayReads.get(reader); }
export async function withBackupDisplayRead<T>(reader: ProjectWorkspaceFS, lease: object, binding: string,
  capture: boolean, action: () => Promise<T>): Promise<T> {
  const owner = inspectionOwners.get(reader);
  const active = owner && activeLeases.get(owner);
  if (!active?.selection || !isSelectedBackupRead(reader, lease)) return action();
  const scope = capture ? {} : active.display?.binding === binding ? active.display.scope : undefined;
  delete active.display;
  if (!scope) return action();
  displayReads.set(reader, { scope, capture });
  try {
    const result = await action();
    if (capture) active.display = { binding, scope };
    return result;
  } finally { displayReads.delete(reader); }
}
// §32. Reuse the closing selection inventory, never a File or its contents.
// Only the current job's input and index may appear between preflight and generation.
export async function confirmBackupInventory(fs: ProjectWorkspaceFS, lease: object, added: readonly string[]) {
  const active = activeLeases.get(fs);
  const names = active?.display?.names;
  if (!active?.selection || !names) return false;
  if (!hasBackupLease(fs, 'manual', lease)) return fail('backup-phase-lease');
  const expected = new Set([...names, ...added]);
  if (expected.size !== names.length + added.length) return fail('output-exists');
  let checked = false;
  await withMetadataRead(fs, undefined, async () => undefined, { manualPreparation: lease, verifyNames(current) {
    if (current.length !== expected.size || current.some(path => !expected.delete(path))) fail('output-stale');
    checked = true;
  } });
  if (!checked) return fail('backup-phase-lease');
  return true;
}
export function readBackupBytes(fs: ProjectWorkspaceFS, path: string, file: WorkspaceReadableFile, lease?: object) {
  return isSelectedBackupRead(fs, lease) ? readInspectedBytes(fs, path, file) : fs.readBytes(path);
}
export function withBackupPhase<T>(fs: ProjectWorkspaceFS, lease: object | undefined, phase: BackupPhase,
  action: BackupAction<T>, receipts?: InputReceipts): Promise<T> {
  if (receipts && phase.kind !== 'inputs') return Promise.reject(Error('backup-phase-binding'));
  const run = backupPhases.get(fs)?.run;
  if (!lease || !run) {
    if (!receipts) return action(fs);
    return action(fs).then(async result => {
      await receipts.index(fs);
      await receipts.start(fs);
      return result;
    });
  }
  const assertLease = () => {
    if (activeLeases.get(fs)?.token !== lease) fail('backup-phase-lease');
  };
  assertLease();
  const manualReceipt = phase.kind === 'inputs' || phase.kind === 'receipt';
  const owned = <R>(write: BackupAction<R>): BackupAction<R> => (files, live) => {
    if (manualReceipt && files !== fs) inspectionPorts.add(files);
    return write(files, live);
  };
  return run({ ...phase }, assertLease, owned(action), receipts && { index: owned(receipts.index), start: owned(receipts.start) });
}

export type ManualRead = { assertLive(): void; selection: ManualSelection | undefined };
type ReadOperation = <T>(action: (ports: MetadataReadPorts) => Promise<T>, manual?: ManualRead) => Promise<T>;
export type StagingReadConsumer = 'journal.entries' | 'journal.validateParts' | 'journal.readRestoredBases' | 'repository.read' | 'content.readonlyInspection';
type MetadataReadConsumer = StagingReadConsumer | 'localEditRecovery.inspect';
const stagingConsumers: ReadonlySet<MetadataReadConsumer> = new Set(['journal.entries', 'journal.validateParts', 'journal.readRestoredBases', 'repository.read', 'content.readonlyInspection']);
const readOperations = new WeakMap<ProjectWorkspaceFS, { factory: MetadataStorageFactory; run: ReadOperation; staging?: true }>();
/** Internal generation binding; does not grant writes or replace a root lease. */
export function registerReadOperation(fs: ProjectWorkspaceFS, factory: MetadataStorageFactory, run: ReadOperation): void {
  if (readOperations.has(fs)) fail('read-operation-already-bound');
  readOperations.set(fs, { factory, run });
}
/** Exact restore-controller binding, restricted to the accepted named pure readers. */
export function registerStagingReadOperation(fs: ProjectWorkspaceFS, factory: MetadataStorageFactory, run: ReadOperation): void {
  if (readOperations.has(fs)) fail('read-operation-already-bound');
  readOperations.set(fs, { factory, run, staging: true });
}
export function withMetadataRead<T>(fs: ProjectWorkspaceFS, factory: MetadataStorageFactory | undefined,
  action: (ports: MetadataReadPorts) => Promise<T>, consumer?: MetadataReadConsumer | { manualPreparation: object; verifyNames?(names: string[]): void } | { manualReadback: object }): Promise<T> {
  const operation = readOperations.get(fs);
  const readback = typeof consumer === 'object' && 'manualReadback' in consumer;
  const lease = typeof consumer === 'object' ? readback ? consumer.manualReadback : consumer.manualPreparation : undefined;
  if (lease && (!operation || operation.staging || !hasBackupLease(fs, 'manual', lease)))
    return Promise.reject(Error('backup-phase-lease'));
  if (operation?.staging && consumer === 'localEditRecovery.inspect') return Promise.reject(Error('local-recovery-staging'));
  if (!operation || operation.staging && (typeof consumer !== 'string' || !stagingConsumers.has(consumer))) return action({ fs, factory });
  if (factory && operation.factory !== factory) return Promise.reject(Error('generation-storage-binding'));
  const active = lease ? activeLeases.get(fs) : undefined;
  const select = active?.selection;
  const selection = select && typeof consumer === 'object' && 'manualPreparation' in consumer ? async () => {
    const files = await select();
    const display = active.display;
    if (display && (!display.names || consumer.verifyNames)) {
      const metadata = metadataPath(fs, ''), packages = fs.projectRoot + '/v2/packages/';
      const names = files.filter(path => path.startsWith(metadata) || path.startsWith(packages));
      if (consumer.verifyNames) consumer.verifyNames(names);
      else display.names = names;
    }
    return files;
  } : select;
  // A readback outside a single, fully admitted destination retains both full fences.
  const manual = lease && (!readback || selection) ? { selection, assertLive() {
    if (!hasBackupLease(fs, 'manual', lease)) fail('backup-phase-lease');
    fs.mutationAuthority.assertEditable();
    fs.mutationAuthority.assertWorkspaceWriteAuthorized();
  } } : undefined;
  return operation.run(ports => {
    if (ports.fs !== fs && consumer !== 'localEditRecovery.inspect') {
      inspectionPorts.add(ports.fs);
      if (!operation.staging) inspectionOwners.set(ports.fs, fs);
    }
    return action(ports);
  }, manual);
}
/** Inspect one stored restore input or receipt during the first initialization only. */
export async function withFirstRestoreInput<T>(fs: ProjectWorkspaceFS, lease: object,
  read: (files: ProjectWorkspaceFS) => Promise<T>): Promise<T> {
  const operation = readOperations.get(fs);
  if (!operation?.staging || !backupPhases.has(fs)) return read(fs);
  if (!hasBackupLease(fs, 'first', lease)) return fail('backup-phase-lease');
  const result = await operation.run(ports => {
    if (ports.fs !== fs) inspectionPorts.add(ports.fs);
    return read(ports.fs);
  });
  if (!hasBackupLease(fs, 'first', lease)) return fail('backup-phase-lease');
  return result;
}

/** Fresh selected-generation boundaries only; no fast FS escapes and no staging extension. */
export async function auditMetadataReadBoundary(fs: ProjectWorkspaceFS): Promise<void> {
  fs.mutationAuthority.assertEditable();
  const operation = readOperations.get(fs);
  if (operation?.staging) fail('output-integrity-staging');
  if (operation) await operation.run(async () => undefined);
  fs.mutationAuthority.assertEditable();
}
/** Internal scoped-capability hook; does not grant or replace the root lease. */
export function registerWriteFence(fs: ProjectWorkspaceFS, fence: WriteFence): void {
  if (writeFences.has(fs)) fail('write-fence-already-bound');
  writeFences.set(fs, fence);
}
export async function underWriteLease<T>(fs: ProjectWorkspaceFS, action: (lease: object) => Promise<T>, afterVerification?: () => void,
  purpose?: 'manualBackup'): Promise<T> {
  const authority = fs.mutationAuthority;
  const prior = queues.get(authority) ?? Promise.resolve();
  const run = prior.catch(() => undefined).then(async () => {
    authority.assertEditable(); const finish = authority.beginWorkspaceWrite();
    const fence = writeFences.get(fs);
    try {
      const selection = fence && await fence(purpose === 'manualBackup');
      const lease = {};
      activeLeases.set(fs, { token: lease, selection: selection || undefined });
      const result = await action(lease);
      if (fence) await fence(false);
      authority.assertWorkspaceWriteAuthorized();
      afterVerification?.(); return result;
    }
    finally { activeLeases.delete(fs); finish(); }
  });
  queues.set(authority, run);
  try { return await run; } finally { if (queues.get(authority) === run) queues.delete(authority); }
}

/** Run independent async work across at most `limit` workers; stop dispatching and drain started workers on first failure. */
export async function runBoundedWorkers<T>(items: readonly T[], limit: number, work: (item: T, index: number) => Promise<void>): Promise<void> {
  if (!items.length) return;
  let next = 0, failed = false, failure: unknown;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (!failed) {
      const index = next++;
      if (index >= items.length) return;
      try { await work(items[index]!, index); }
      catch (error) { if (!failed) { failed = true; failure = error; } return; }
    }
  });
  await Promise.all(workers);
  if (failed) throw failure;
}
