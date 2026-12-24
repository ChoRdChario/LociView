import type { ProjectWorkspaceFS, WorkspaceReadableFile, WorkspaceTextCreation } from '../platform/fs';
import { fail } from './format';
import { metadataPath, registerBackupPhases, type BackupPhase, registerReadOperation, registerStagingReadOperation, registerTextCommit, registerWriteFence, technicalId, type ManualRead, type MetadataReadPorts, type TextCommitPhase, type TextCommitPorts } from './persistence';
import type { MetadataStorageFactory, MetadataStoragePort } from './repository';

/** Local storage identity only; Project identity and its logical-root lease do not change. */
export type WorkspaceGenerationId = string | null;
type SelectionAudit = () => Promise<void | readonly string[]>;
export interface GenerationStorageConnection {
  readonly factory: MetadataStorageFactory;
  dispose(): Promise<void>;
}
export type GenerationStorageOpener = (generationId: WorkspaceGenerationId,
  allowCreate: boolean) => Promise<GenerationStorageConnection>;
/** Internal exact-Job binding; does not enable ordinary staging bulk reads. */
export interface StagingReadOwner { assertOwner(fs: ProjectWorkspaceFS, factory: MetadataStorageFactory): void }

const reserved = ['v2/generations', 'v2/local-restore'];
const within = (path: string, root: string) => path === root || path.startsWith(`${root}/`);
function checkedId(id: WorkspaceGenerationId): WorkspaceGenerationId { return id === null ? null : technicalId(id); }

/** Both old names and old Repo keys remain byte-for-byte unchanged. */
export function generationDatabaseName(original: string, id: WorkspaceGenerationId): string {
  const checked = checkedId(id);
  if (!original) return fail('generation-database-name');
  return checked === null ? original : `${original}-generation-${checked}`;
}

function canonicalPath(path: string, prefix: boolean): string {
  const value = prefix && path.endsWith('/') ? path.slice(0, -1) : path;
  if ((!value && !prefix) || value.includes('\\') || value.includes('\0') || value.startsWith('/') ||
    (value && value.split('/').some(p => !p || p === '.' || p === '..'))) return fail('generation-path');
  return value;
}

/** No read starts before the fence; an already opened lazy handle is fenced again. */
function fencedStream(open: () => ReadableStream<Uint8Array>, check: () => Promise<void>,
  cancelUnused?: (reason: unknown) => Promise<void>, beforeEnd?: () => Promise<void>): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined, closed = false;
  const release = () => { reader?.releaseLock(); reader = undefined; };
  const cancel = async (reason: unknown) => {
    if (closed) return;
    closed = true;
    try { if (reader) await reader.cancel(reason); else await cancelUnused?.(reason); }
    finally { release(); }
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        await check(); if (closed) return;
        reader ??= open().getReader();
        const part = await reader.read();
        const bytes = part.done ? undefined : part.value.slice();
        await check(); if (closed) return;
        if (part.done && beforeEnd) { await beforeEnd(); if (closed) return; }
        if (part.done) { closed = true; release(); controller.close(); }
        else controller.enqueue(bytes!);
      } catch (error) {
        if (closed) return;
        try { await cancel(error); } catch { /* Preserve the refusal, not a cleanup error. */ }
        controller.error(error);
      }
    },
    cancel,
  }, { highWaterMark: 0 });
}

/** Only a dedicated one-record phase may write its named output receipt.
 * No phase may write a Journal receipt or database.
 * Root selection is audited at both boundaries. Each operation still checks
 * the live lease and is restricted to this phase's uncommitted files. */
async function runBackupPhase<T>(root: ProjectWorkspaceFS, fs: ProjectWorkspaceFS, phase: BackupPhase,
  assertOwner: () => void, audit: (additional: number) => Promise<void>,
  action: (files: ProjectWorkspaceFS, live: () => Promise<void>) => Promise<T>, reserved?: number): Promise<{ result: T; remaining: number }> {
  const { projectRoot, mutationAuthority } = fs;
  const entries = phase.kind === 'archive' || phase.kind === 'receipt' ? 1 : phase.entries;
  if (!Number.isSafeInteger(entries) || entries < 1) return fail('backup-phase-budget');
  const prefix = phase.kind === 'evidence' ? metadataPath(fs, 'evidence/')
    : phase.kind === 'originals' || phase.kind === 'changes' ? metadataPath(fs, `journal/${technicalId(phase.jobId)}/`)
    : `${projectRoot}/v2/packages/backup-output/${technicalId(phase.jobId)}/`;
  const evidence = phase.kind === 'originals' ? new Set(phase.evidence) : undefined;
  const artifact = phase.kind === 'archive' ? `artifacts/${technicalId(phase.sinkId)}.zip` : undefined;
  const record = phase.kind === 'receipt' ? phase.record : undefined;
  let receiptPath: string | undefined;
  if (phase.kind === 'receipt') {
    if (record === 'index') receiptPath = `${projectRoot}/v2/packages/backup-output-index/${technicalId(phase.jobId)}.json`;
    else if (record === 'start') receiptPath = prefix + 'start.json';
    else if (record && typeof record.step === 'string' && /^[0-9a-f]{64}$/.test(record.step))
      receiptPath = prefix + 'steps/' + record.step + '.json';
    else return fail('backup-phase-path');
  }
  const allowed = (path: string, type: 'text' | 'bytes' | 'stream') => {
    if (phase.kind === 'receipt') return type === 'text' && path === receiptPath;
    if (!path.startsWith(prefix)) return false;
    const name = path.slice(prefix.length);
    if (phase.kind === 'archive') return type === 'stream' && name === artifact;
    if (phase.kind === 'evidence') return type === 'text' && /^[0-9a-f]{64}\.json$/.test(name);
    if (phase.kind === 'originals') return type === 'bytes' && (
      /^(source-manifest\.(json|sha256)|source-metadata\.am|source-protected-inventory\.json|source-exchange-bases\.json)$/.test(name) ||
      /^base-evidence\/[0-9a-f]{64}$/.test(name) && !!evidence?.has(name.slice('base-evidence/'.length)));
    if (phase.kind === 'changes') return type === 'bytes' && /^changes\/[0-9]{8}\.amchange$/.test(name) &&
      Number(name.slice(8, 16)) < entries;
    if (type === 'text') return name === 'capture.json' || name === 'prepared.json';
    return type === 'bytes' && /^(manifest\.json|metadata\.am|protected-inventory\.json|exchange-bases\.json|base-evidence\/sha256\/[0-9a-f]{64})$/.test(name);
  };
  let active = true, reachedEnd = false;
  const check = () => {
    if (!active) fail('backup-phase-expired');
    assertOwner();
    mutationAuthority.assertEditable();
    mutationAuthority.assertWorkspaceWriteAuthorized();
  };
  const live = async () => check();
  const pendingInputs = phase.kind === 'originals' || phase.kind === 'changes' || phase.kind === 'receipt' ? new Set<string>() : undefined;
  const written = new Set<string>(), pending = new Set<Promise<unknown>>();
  let failure: { error: unknown } | undefined;
  const perform = <R>(path: string, write: 'text' | 'bytes' | 'stream' | undefined, work: () => Promise<R>) => {
    const task = (async () => {
      check();
      if (write) {
        if (!allowed(path, write) || written.has(path) || written.size >= entries) return fail('backup-phase-path');
        if (pendingInputs && !pendingInputs.delete(path)) return fail('backup-phase-creation');
        written.add(path);
      } else if (!allowed(path, 'text') && !allowed(path, 'bytes')) return fail('backup-phase-path');
      const result = await work(); check();
      if (!write && pendingInputs) {
        if (result === null) pendingInputs.add(path); else pendingInputs.delete(path);
      }
      return result;
    })();
    pending.add(task);
    void task.then(() => pending.delete(task), error => { failure ??= { error }; pending.delete(task); });
    return task;
  };
  const deny = async (): Promise<never> => fail('backup-phase-path');
  const files: ProjectWorkspaceFS = Object.freeze({
    projectRoot, mutationAuthority,
    readText: deny, readBytesFrom: deny, list: deny, exists: deny, remove: deny, appendBytes: deny, appendText: deny,
    readBytes: (path: string) => perform(path, undefined, async () => (await root.readBytes(path))?.slice() ?? null),
    readStream: (path: string) => perform(path, undefined, async () => {
      const file = await root.readStream(path);
      return file && { size: file.size, stream: () => fencedStream(() => file.stream(), live) };
    }),
    writeText: (path: string, value: string, creation?: WorkspaceTextCreation) => perform(path, 'text', () => {
      if (!creation) return fail('backup-phase-creation');
      return root.writeText(path, value, { assertOwned() { check(); creation.assertOwned(); } });
    }),
    writeBytes: (path: string, bytes: Uint8Array) => perform(path, 'bytes', () => root.writeBytes(path, bytes.slice())),
    writeStream: (path: string, stream: ReadableStream<Uint8Array>) => perform(path, 'stream', async () => {
      const guarded = fencedStream(() => stream, live, reason => stream.cancel(reason), async () => {
        await audit(1); check(); reachedEnd = true;
      });
      try { await root.writeStream(path, guarded); }
      finally { if (!guarded.locked) await guarded.cancel().catch(() => undefined); }
    }),
  });
  // Inputs still need index, start, ZIP and its receipt. The stream still
  // needs its receipt. These slots never increase this writer's capability.
  const later = phase.kind === 'inputs' ? 4 : phase.kind === 'archive' ? 1
    : record === 'index' ? 3 : record === 'start' ? 2 : 0;
  check();
  if (reserved === undefined) await audit(entries + later);
  else if (phase.kind !== 'receipt' || reserved !== entries + later) fail('backup-phase-budget');
  check();
  let result!: T;
  try { result = await action(files, live); }
  catch (error) { failure ??= { error }; }
  active = false;
  if (pending.size) {
    failure ??= { error: Error('backup-phase-unfinished') };
    await Promise.allSettled([...pending]);
  }
  await audit(later);
  assertOwner();
  mutationAuthority.assertEditable();
  mutationAuthority.assertWorkspaceWriteAuthorized();
  if (failure) throw failure.error;
  if (phase.kind === 'archive' && !reachedEnd) fail('backup-phase-incomplete');
  return { result, remaining: later };
}

/**
 * Internal preparation boundary, not a selector or permission to restore.
 * The root controller supplies an exact selection/staging-job fence reading the
 * unwrapped root. The opener MUST isolate each generation in its own database.
 */
export async function openWorkspaceGeneration(root: ProjectWorkspaceFS,
  input: Readonly<{ generationId: WorkspaceGenerationId; allowCreate: boolean; assertSelected: SelectionAudit;
    assertWritable?: () => Promise<void>; assertOriginalWritable?: () => Promise<void>; assertSelectedWritable?: SelectionAudit;
    auditReadOperations?: boolean; stagingReadOwner?: StagingReadOwner; ordinaryTextCommit?: () => boolean;
    assertOriginalTextWritable?: () => Promise<void>;
    backupPhase?: { kind: 'first' | 'manual'; enabled(): boolean; audit(additional: number, kind: BackupPhase['kind']): Promise<void>;
      beginSelected?(): Promise<ManualRead['selection']> } }>,
  openStorage: GenerationStorageOpener) {
  const generationId = checkedId(input.generationId), allowCreate = input.allowCreate,
    assertSelected = input.assertSelected, assertWritable = input.assertWritable,
    assertOriginalWritable = input.assertOriginalWritable, assertSelectedWritable = input.assertSelectedWritable,
    auditReadOperations = input.auditReadOperations === true,
    stagingReadOwner = input.stagingReadOwner?.assertOwner.bind(input.stagingReadOwner), originalTextWritable = input.assertOriginalTextWritable;
  if (auditReadOperations && stagingReadOwner || stagingReadOwner && generationId === null) fail('generation-read-binding');
  if (assertSelectedWritable && (!auditReadOperations || stagingReadOwner || assertWritable || assertOriginalWritable || allowCreate || generationId === null)) fail('generation-write-binding');
  if (assertOriginalWritable && (!auditReadOperations || stagingReadOwner || assertWritable || assertSelectedWritable || generationId !== null)) fail('generation-write-binding');
  if (originalTextWritable && (generationId !== null || !auditReadOperations || stagingReadOwner || !(assertWritable || assertOriginalWritable) || assertSelectedWritable || !input.ordinaryTextCommit)) fail('generation-text-binding');
  const logicalRoot = root.projectRoot === null ? '' : canonicalPath(root.projectRoot, false);
  const prefix = logicalRoot ? `${logicalRoot}/` : '';
  const projectRoot = generationId === null ? root.projectRoot : `${prefix}v2/generations/${generationId}`;
  const namespace = projectRoot ?? '';
  let disposed = false;
  const checkState = async <T>(assertState: () => Promise<T>) => {
    if (disposed) fail('generation-closed');
    const result = await assertState();
    if (disposed) fail('generation-closed');
    return result;
  };
  const check = async () => { await checkState(assertSelected); };
  const checkWrite = async () => {
    if (assertSelectedWritable) { await checkState(assertSelectedWritable); return; }
    if (assertOriginalWritable) return checkState(assertOriginalWritable);
    if (!assertWritable) return check();
    await check(); await assertWritable(); await check();
  };
  const ownPath = (path: string, listing = false) => {
    const canonical = canonicalPath(path, listing);
    if (namespace && !within(canonical, namespace)) fail('generation-path-outside');
    if (generationId === null && reserved.some(p => within(canonical, `${prefix}${p}`))) fail('generation-path-reserved');
    return path;
  };
  const isReserved = (path: string) => generationId === null && reserved.some(p => within(path, `${prefix}${p}`));
  const read = async <T>(action: () => Promise<T>): Promise<T> => {
    await check(); const result = await action(); await check(); return result;
  };
  const write = async (action: () => Promise<void>) => {
    root.mutationAuthority.assertWorkspaceWriteAuthorized();
    const finish = root.mutationAuthority.beginWorkspaceWrite();
    try { await checkWrite(); await action(); await checkWrite(); root.mutationAuthority.assertWorkspaceWriteAuthorized(); }
    finally { finish(); }
  };
  const fs: ProjectWorkspaceFS = Object.freeze({
    projectRoot, mutationAuthority: root.mutationAuthority,
    readText: (path: string) => { ownPath(path); return read(() => root.readText(path)); },
    readBytes: (path: string) => { ownPath(path); return read(async () => (await root.readBytes(path))?.slice() ?? null); },
    readBytesFrom: (path: string, offset: number) => {
      ownPath(path);
      if (!Number.isSafeInteger(offset) || offset < 0) return Promise.reject(Error('Invalid byte offset'));
      return read(async () => { const result = await root.readBytesFrom(path, offset);
        return result ? { size: result.size, data: result.data.slice() } : null; });
    },
    readStream: (path: string) => {
      ownPath(path);
      return read(async (): Promise<WorkspaceReadableFile | null> => {
        const file = await root.readStream(path); if (!file) return null;
        return Object.freeze({ size: file.size,
          stream: () => fencedStream(() => file.stream(), check),
          ...(file.blob ? { blob: () => read(() => file.blob!()) } : {}),
        });
      });
    },
    exists: (path: string) => { ownPath(path); return read(() => root.exists(path)); },
    list: (path: string) => {
      ownPath(path, true);
      return read(async () => {
        const paths = await root.list(path);
        for (const item of paths) {
          canonicalPath(item, false);
          if (!item.startsWith(path) || namespace && !within(item, namespace)) fail('generation-list-outside');
        }
        return paths.filter(item => !isReserved(item));
      });
    },
    writeText: (path: string, text: string, creation?:import('../platform/fs').WorkspaceTextCreation) => { ownPath(path); return write(() => root.writeText(path, text, creation)); },
    appendText: (path: string, text: string) => { ownPath(path); return write(() => root.appendText(path, text)); },
    writeBytes: (path: string, bytes: Uint8Array) => {
      ownPath(path); const owned = bytes.slice(); return write(() => root.writeBytes(path, owned));
    },
    appendBytes: (path: string, bytes: Uint8Array) => {
      ownPath(path); const owned = bytes.slice(); return write(() => root.appendBytes(path, owned));
    },
    writeStream: async (path: string, stream: ReadableStream<Uint8Array>) => {
      const guarded = fencedStream(() => stream, checkWrite, reason => stream.cancel(reason));
      try { ownPath(path); await write(() => root.writeStream(path, guarded)); }
      finally { if (!guarded.locked) await guarded.cancel().catch(() => undefined); }
    },
    remove: (path: string) => { ownPath(path); return write(() => root.remove(path)); },
  });
  registerWriteFence(fs, opening => {
    const backup = input.backupPhase;
    return opening && assertSelectedWritable && backup?.kind === 'manual' && backup.enabled() && backup.beginSelected
      ? checkState(backup.beginSelected) : checkWrite();
  });
  await check();
  const connection = await openStorage(generationId, allowCreate);
  try { await check(); } catch (error) { disposed = true; await connection.dispose().catch(() => undefined); throw error; }
  const keyCopy = (key: string[]) => {
    if (!Array.isArray(key) || key.some(k => typeof k !== 'string')) fail('generation-storage-key');
    return [...key];
  };
  const factory: MetadataStorageFactory = () => {
    if (disposed) fail('generation-closed');
    const base = connection.factory();
    return {
      load: key => { const owned = keyCopy(key); return read(async () => (await base.load(owned))?.slice()); },
      save: (key, bytes) => { const owned = keyCopy(key), data = bytes.slice(); return write(() => base.save(owned, data)); },
      remove: key => { const owned = keyCopy(key); return write(() => base.remove(owned)); },
      loadRange: key => { const owned = keyCopy(key); return read(async () => {
        const rows = await base.loadRange(owned);
        return rows.map(row => {
          const key = keyCopy(row.key);
          if (!owned.every((part, i) => key[i] === part)) fail('generation-storage-range');
          return { key, data: row.data?.slice() };
        });
      }); },
      removeRange: key => { const owned = keyCopy(key); return write(() => base.removeRange(owned)); },
    } satisfies MetadataStoragePort;
  };
  // Public ports always retain per-I/O audits. The exact restore controller can
  // bind named pure readers only; no shared active-operation switch is used.
  const scopedOperation = async <T>(action: (ports: TextCommitPorts) => Promise<T>, text?: {
    transaction: string; documentKey: string; assertLease(): void
  }, preparing?: () => void, manual?: ManualRead): Promise<T> => {
    let active = true;
    let phase: TextCommitPhase = 'journal';
    const reachedReadback = () => phase === 'readback';
    const journalRoot = text && metadataPath(fs, `journal/${technicalId(text.transaction)}/`);
    if (text && (!text.documentKey || text.documentKey === 'storage-adapter-id')) return fail('text-commit-document');
    // Use the opening inventory when available. A leased preparation lists
    // only the subtrees it needs. Both compare used names on exit.
    const journalPrefix = metadataPath(fs, 'journal/');
    const packages = `${namespace}/v2/packages/`;
    const listed = new Map<string, Promise<string[]>>();
    let inventory: readonly string[] | undefined;
    const canUseListing = (path: string) => {
      if (path === journalPrefix) return !text || reachedReadback();
      if (text || preparing || input.backupPhase?.kind !== 'manual' || !input.backupPhase.enabled()) return false;
      return path === packages + 'receive/' || path === packages + 'bases/' || path === packages + 'scene-append/';
    };
    const listVisible = async (path: string) => {
      const paths = await root.list(path);
      for (const item of paths) {
        canonicalPath(item, false);
        if (!item.startsWith(path) || namespace && !within(item, namespace)) fail('generation-list-outside');
      }
      return paths.filter(item => !isReserved(item));
    };
    const compareNames = (path: string, names: readonly string[], files: readonly string[]) => {
      const remaining = new Set(names);
      if (remaining.size !== names.length) fail('generation-list-changed');
      for (const file of files) if (file.startsWith(path) && !remaining.delete(file)) fail('generation-list-changed');
      if (remaining.size) fail('generation-list-changed');
    };
    const audit = async () => {
      if ((text || preparing) && originalTextWritable) return checkState(originalTextWritable);
      if (!assertSelectedWritable || preparing) return text ? checkWrite() : check();
      const files = await checkState(manual?.selection ?? (text || manual ? assertSelectedWritable : assertSelected));
      for (const [path, pending] of listed) {
        if (!files) return fail('generation-list-changed');
        compareNames(path, await pending, files);
      }
      inventory = files || undefined;
    };
    const assertTextOwner = () => {
      const assertLease = text?.assertLease ?? preparing;
      if (!assertLease || disposed || !input.ordinaryTextCommit?.()) return fail('text-commit-expired');
      assertLease();
      root.mutationAuthority.assertEditable();
      root.mutationAuthority.assertWorkspaceWriteAuthorized();
    };
    const assertLive = () => {
      if (!active || disposed) fail('generation-read-expired');
      if (stagingReadOwner) { root.mutationAuthority.assertEditable(); stagingReadOwner(fs, factory); }
      manual?.assertLive();
      if (text || preparing) assertTextOwner();
    };
    const live = async () => { assertLive(); };
    const perform = async <T>(work: () => Promise<T>): Promise<T> => {
      assertLive(); const result = await work(); assertLive(); return result;
    };
    const denied = async () => fail('generation-read-only');
    const writes = new Set<Promise<void>>();
    let writeError: { error: unknown } | undefined;
    let advancing = false;
    const mutate = (work: () => Promise<void>) => {
      assertLive();
      if (advancing) return fail('text-commit-phase');
      const task = perform(work);
      writes.add(task);
      void task.then(() => writes.delete(task), error => { writeError ??= { error }; writes.delete(task); });
      return task;
    };
    const checkFile = (path: string, names: string[], expectedPhase: TextCommitPhase) => {
      ownPath(path);
      if (!journalRoot || phase !== expectedPhase || !names.some(name => path === journalRoot + name)) fail('text-commit-path');
    };
    // Public ports remain independently fenced while this operation owns its ports.
    const readFs: ProjectWorkspaceFS = Object.freeze({
      projectRoot, mutationAuthority: root.mutationAuthority,
      readText: (path: string) => { ownPath(path); return perform(() => root.readText(path)); },
      readBytes: (path: string) => { ownPath(path); return perform(async () => (await root.readBytes(path))?.slice() ?? null); },
      readBytesFrom: (path: string, offset: number) => {
        ownPath(path);
        if (!Number.isSafeInteger(offset) || offset < 0) return Promise.reject(Error('Invalid byte offset'));
        return perform(async () => { const r = await root.readBytesFrom(path, offset); return r ? { size: r.size, data: r.data.slice() } : null; });
      },
      readStream: (path: string) => {
        ownPath(path); return perform(async () => {
          const file = await root.readStream(path); if (!file) return null;
          return Object.freeze({ size: file.size, stream: () => fencedStream(() => file.stream(), live),
            ...(file.blob ? { blob: () => perform(() => file.blob!()) } : {}) });
        });
      },
      exists: (path: string) => { ownPath(path); return perform(() => root.exists(path)); },
      list: (path: string) => {
        ownPath(path, true); return perform(async () => {
          if (!(inventory || manual) || !canUseListing(path)) {
            const fresh = await listVisible(path);
            // Output slot, capacity and receipt checks need independent listings.
            // Keep names for comparison, never serve them from the earlier read.
            if (manual?.selection) {
              const prior = listed.get(path);
              if (prior) compareNames(path, await prior, fresh);
              else listed.set(path, Promise.resolve(fresh.slice()));
            }
            return fresh;
          }
          let names = listed.get(path);
          if (!names) {
            names = inventory ? Promise.resolve(inventory.filter(item => item.startsWith(path))) : listVisible(path);
            listed.set(path, names);
          }
          return (await names).slice();
        });
      },
      writeText: text ? (path: string, value: string, creation?: WorkspaceTextCreation) => {
        if (phase === 'journal') checkFile(path, ['staging.json', 'blobsVerified.json'], 'journal');
        else checkFile(path, ['metadataDurable.json', 'published.json'], 'publication');
        return mutate(() => root.writeText(path, value, creation && { assertOwned() { assertLive(); creation.assertOwned(); } }));
      } : denied,
      writeBytes: text ? (path: string, bytes: Uint8Array) => {
        checkFile(path, ['changes/00000000.amchange'], 'journal');
        const copy = bytes.slice(); return mutate(() => root.writeBytes(path, copy));
      } : denied,
      appendText: denied, appendBytes: denied, remove: denied,
      writeStream: async (_path: string, stream: ReadableStream<Uint8Array>) => {
        await stream.cancel().catch(() => undefined); return denied();
      },
    });
    const readFactory: MetadataStorageFactory = () => {
      assertLive();
      const base = connection.factory();
      const documentWrite = (key: string[], work: (owned: string[]) => Promise<void>) => {
        const owned = keyCopy(key);
        if (!text || phase !== 'repository' || owned[0] !== text.documentKey) return fail('text-commit-document');
        return mutate(() => work(owned));
      };
      return {
        load: key => { const owned = keyCopy(key); return perform(async () => (await base.load(owned))?.slice()); },
        loadRange: key => {
          const owned = keyCopy(key); return perform(async () => (await base.loadRange(owned)).map(row => {
            const key = keyCopy(row.key);
            if (!owned.every((part, i) => key[i] === part)) fail('generation-storage-range');
            return { key, data: row.data?.slice() };
          }));
        },
        save: text ? (key, bytes) => { const copy = bytes.slice(); return documentWrite(key, owned => base.save(owned, copy)); } : denied,
        remove: text ? key => documentWrite(key, owned => base.remove(owned)) : denied,
        removeRange: text ? key => documentWrite(key, owned => base.removeRange(owned)) : denied,
      };
    };
    const advance: TextCommitPorts['advance'] = async next => {
      const phases = ['journal', 'repository', 'publication', 'readback'];
      if (!text || advancing || writes.size || phases.indexOf(next) !== phases.indexOf(phase) + 1) return fail('text-commit-phase');
      advancing = true;
      try {
        assertLive(); await audit(); assertLive();
        if (writeError) throw writeError.error;
        phase = next;
      } finally { advancing = false; }
    };
    const ports = { fs: readFs, factory: readFactory, advance, assertCanAcknowledge: assertTextOwner };
    try {
      if (preparing) {
        // The lease checked the selection at entry. Only the subsequent write
        // or no-change lease exit may accept this private read result.
        assertLive();
        if (originalTextWritable) { await audit(); assertLive(); }
        const result = await action(ports);
        assertLive();
        if (originalTextWritable) { await audit(); assertLive(); }
        return result;
      }
      // The exclusive command already selected the destination. These private
      // reads grant no writes and release no result before their own fresh audit.
      if (manual) assertLive();
      else {
        if (stagingReadOwner || text) assertLive();
        await audit();
        if (stagingReadOwner || text) assertLive();
      }
      if (!stagingReadOwner && !text) { const result = await action(ports); await audit(); await live(); return result; }
      let result: T | undefined, failure: unknown, failed = false;
      try { result = await action(ports); }
      catch (error) { failed = true; failure = error; }
      if (text) {
        active = false;
        await Promise.allSettled([...writes]);
        if (writeError && !failed) { failed = true; failure = writeError.error; }
      }
      // Closing refusal takes precedence even when the reader itself failed.
      // No owned result is accepted before this root-backed audit completes.
      await audit();
      if (text) {
        assertTextOwner();
        if (!failed && (advancing || !reachedReadback())) fail('text-commit-phase');
      }
      else await live();
      if (failed) throw failure;
      return result as T;
    }
    finally { active = false; }
  };
  if (auditReadOperations) registerReadOperation(fs, factory, (action, manual) =>
    scopedOperation(action, undefined, undefined, manual));
  else if (stagingReadOwner) registerStagingReadOperation(fs, factory, action => scopedOperation(action));
  const backup = input.backupPhase;
  if (backup && generationId !== null) {
    registerBackupPhases(fs, backup, (phase, assertLease, action, receipts) => {
      if (!backup.enabled()) {
        if (receipts) return fail('backup-phase-expired');
        return action(fs);
      }
      const staging = phase.kind === 'originals' || phase.kind === 'changes';
      if (staging && phase.jobId !== generationId) return fail('backup-phase-binding');
      if (backup.kind === 'first'
        ? !stagingReadOwner || !allowCreate || !(staging || phase.kind === 'evidence')
        : !assertSelectedWritable || staging || phase.kind === 'evidence') return fail('backup-phase-binding');
      const assertOwner = () => {
        assertLease();
        if (disposed || !backup.enabled()) fail('backup-phase-expired');
        stagingReadOwner?.(fs, factory);
      };
      const audit = (kind: BackupPhase['kind']) => (additional: number) => checkState(() => backup.audit(additional, kind));
      return runBackupPhase(root, fs, phase, assertOwner, audit(phase.kind), action).then(async ({ result, remaining }) => {
        if (!receipts) return result;
        if (phase.kind !== 'inputs') return fail('backup-phase-binding');
        // Only the fixed sequence can consume a closing reservation. The
        // previous writer has expired and the next port is path-restricted.
        const { jobId } = phase;
        const index = await runBackupPhase(root, fs, { kind: 'receipt', jobId, record: 'index' },
          assertOwner, audit('receipt'), receipts.index, remaining);
        await runBackupPhase(root, fs, { kind: 'receipt', jobId, record: 'start' },
          assertOwner, audit('receipt'), receipts.start, index.remaining);
        return result;
      });
    });
  }
  if (input.ordinaryTextCommit && (originalTextWritable || assertSelectedWritable && generationId !== null))
    registerTextCommit(fs, factory, generationId !== null, input.ordinaryTextCommit, (action, assertLease) =>
      scopedOperation(action, undefined, assertLease), (transaction, documentKey, action, assertLease) =>
      scopedOperation(action, { transaction, documentKey, assertLease }));
  return Object.freeze({ generationId, fs, factory, check,
    async dispose() { if (disposed) return; disposed = true; await connection.dispose(); },
  });
}
