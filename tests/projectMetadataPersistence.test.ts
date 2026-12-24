import { describe, expect, it, vi } from 'vitest';
import * as A from '@automerge/automerge'; // Node-only local Wasm initialization.
import { MemoryFS, type ProjectMutationAuthority, type ProjectWorkspaceFS, type WorkspaceFS, type WorkspaceTextCreation } from '../src/platform/fs';
import { MetadataProjectSession, measureMetadata, type MetadataSessionRead } from '../src/projectMetadata/session';
import { MetadataRepository, type MetadataStorageFactory, type MetadataStoragePort } from '../src/projectMetadata/repository';
import { PersistentContentVerifier, type VerifiedInventoryPort } from '../src/projectMetadata/contentEvidence';
import { TransactionJournal } from '../src/projectMetadata/journal';
import { digest, json, jsonDigest, metadataPath, selectedTextCommit, textPreparationFS, underWriteLease, hasBackupLease, withBackupPhase, withMetadataRead, writeReceipt, type MetadataReadPorts, type TextCommitPorts } from '../src/projectMetadata/persistence';
import type { ContentRequest, ProjectContentVerifier } from '../src/domain/projectContentChecks';
import { ProjectMetadataSource, type MetadataLimits } from '../src/projectMetadata/source';
import { planRemoteChanges, type FullMetadataSource } from '../src/projectMetadata/remote';
import { captureJournalRemote, type JournalRemoteInput, type PackageRemoteBatchProof } from '../src/projectMetadata/packageRemote';
import type { JsonObject } from '../src/domain/values';
import { readProjectScene } from '../src/scene/projectProvider';
import { inspectAtomicHistory } from '../src/domain/atomicHistory';
import { fixture, id, limits as valueLimits } from './helpers/projectRecordsFixture';
import { developmentContentVerifier, developmentContentBytes } from '../poc/scene-history/content-verifier';
import { planMetadataEdit, type MetadataEdit } from '../src/projectMetadata/commands';
import { captionMembershipGroups, type CaptionMembershipResolution } from '../src/projectMetadata/membership';
import { OriginBlobStore, type StoredBlobRef } from '../src/projectMetadata/blobStore';
import { blobInventory } from '../src/projectMetadata/blobInventory';
import { WorkspaceSourceCapture } from '../src/projectPackage/workspaceSource';
import { WorkspaceArchive, writeWorkspaceArchive } from '../src/projectPackage/workspaceArchive';
import { immutableDigest } from '../src/domain/projectGraphSupport';
import { createFixtureModel } from '../src/harness/projectScene/modelClosure';
import { PACKAGE_FORMAT, PACKAGE_WIRE_VERSION } from '../src/projectPackage/contract';
import { readManifestControl } from '../src/projectPackage/manifest';
import { summarizeFullHistory } from '../src/projectPackage/historySummary';
import { planWorkspaceClosure } from '../src/projectPackage/closure';
import { generationDatabaseName, openWorkspaceGeneration, type WorkspaceGenerationId } from '../src/projectMetadata/generationScope';
import { ProjectMutationCoordinator } from '../src/platform/projectLock';

const limits: MetadataLimits = { ...valueLimits, maxWork: 1_000_000, maxChanges: 100,
  maxChangeBytes: 1_000_000, maxTotalBytes: 4_000_000, maxOperations: 10_000 };
class FaultFS extends MemoryFS {
  reject: (path: string) => boolean = () => false;
  writes = 0;
  override async writeText(path: string, value: string) {
    if (this.reject(path)) throw new DOMException('synthetic quota', 'QuotaExceededError');
    this.writes++; await super.writeText(path, value);
  }
  override async writeBytes(path: string, value: Uint8Array) {
    if (this.reject(path)) throw new DOMException('synthetic quota', 'QuotaExceededError');
    this.writes++; await super.writeBytes(path, value);
  }
}
function setup(fs = new FaultFS()) {
  const rows = new Map<string, Uint8Array>();
  const fault = { save: false, writes: 0, factories: 0, bodies: 0, inventory: 0, afterSave: () => {} };
  const matches = (key: string, prefix: string[]) => prefix.every((p, i) => JSON.parse(key)[i] === p);
  const storage: MetadataStorageFactory = () => {
    fault.factories++;
    return {
      load: async key => rows.get(JSON.stringify(key))?.slice(),
      save: async (key, bytes) => {
        if (fault.save) throw new DOMException('synthetic quota', 'QuotaExceededError');
        rows.set(JSON.stringify(key), bytes.slice()); fault.writes++; fault.afterSave();
      },
      remove: async key => { rows.delete(JSON.stringify(key)); },
      loadRange: async prefix => [...rows].filter(([key]) => matches(key, prefix)).map(([key, data]) => ({ key: JSON.parse(key), data: data.slice() })),
      removeRange: async prefix => { for (const key of rows.keys()) if (matches(key, prefix)) rows.delete(key); },
    } satisfies MetadataStoragePort;
  };
  const records = fixture() as { schema: JsonObject; identity: JsonObject } & JsonObject;
  const rep = (records.representationsById as Record<string, any>)[id('rep')];
  const executor = developmentContentVerifier([{ variantFamilyId: rep.variantFamilyId, representationId: rep.id, payloadDigest: rep.payloadDigest }]);
  let presence: Awaited<ReturnType<VerifiedInventoryPort['inspect']>> = 'verified-present';
  const inventory: VerifiedInventoryPort = { inspect: async () => { fault.inventory++; return presence; } };
  const verifier = (write: boolean) => new PersistentContentVerifier(fs, limits,
    { scope: executor.scope, verify: async q => { fault.bodies++; return executor.verify(q); } }, 'synthetic-executor-1', inventory, write);
  const session = () => new MetadataProjectSession(fs, storage, limits, verifier);
  return { fs, rows, fault, records, storage, session, verifier, inventory, setPresence: (v: typeof presence) => { presence = v; } };
}
function textCandidates(source: NonNullable<Awaited<ReturnType<MetadataProjectSession['read']>>['source']>, name: string) {
  const read = inspectAtomicHistory(source.read().history, limits);
  if (read.kind !== 'atomic-history-inspection') throw Error('test history rejected');
  return read.fields.find(f => f.path.join('/') === `captionsById/${id('cap')}/${name}`)!.candidates.map(c => c.value);
}
const fullSource = (source: ProjectMetadataSource): FullMetadataSource => ({
  packageId: id('pkg'), metadataBytes: source.encodeFullSource(), proof: source.proof, remoteHeads: source.heads,
});

describe('local metadata timing has no operation authority', () => {
  it.each(['success', 'failure'] as const)('preserves the exact %s when its observer throws', async outcome => {
    const value = Object.freeze({ checked: true }), error = Error('original operation failure'), seen: unknown[] = [];
    const result = measureMetadata((stage, ms) => { seen.push([stage, ms]); throw Error('observer failure'); }, 'metadata.restore.test',
      () => outcome === 'success' ? Promise.resolve(value) : Promise.reject(error));
    if (outcome === 'success') expect(await result).toBe(value);
    else await expect(result).rejects.toBe(error);
    expect(seen).toHaveLength(1); expect(seen[0]).toEqual(['metadata.restore.test', expect.any(Number)]);
    expect((seen[0] as [string, number])[1]).toBeGreaterThanOrEqual(0);
  });
  it('adds no promise wrapper without diagnostics', async () => {
    const pending = Promise.resolve(Object.freeze({ checked: true }));
    expect(measureMetadata(undefined, 'metadata.restore.test', () => pending)).toBe(pending);
  });
  it.each(['success', 'write-failure'] as const)('fact timing preserves inventory, executor and receipt checks on %s', async outcome => {
    const h = setup(), record = Object.values(fixture().mediaResourcesById)[0]! as JsonObject;
    const request: ContentRequest = { token: 'fact-timing', fact: 'media', records: [record], context: {} };
    const facts = { mediaKind: record.mediaKind!, mediaType: (record.blob as JsonObject).mediaType! };
    const execute = vi.fn(async (input: ContentRequest) => ({ request: input, scope: 'development-fixture', outcome: 'verified', facts }));
    const inspect = vi.fn(async () => 'verified-present' as const), seen: [string, number][] = [];
    const verifier = new PersistentContentVerifier(h.fs, limits, { scope: 'development-fixture', verify: execute },
      'timed-facts-1', { inspect }, true, (stage, ms) => { seen.push([stage, ms]); throw Error('observer failure'); });
    if (outcome === 'write-failure') h.fs.reject = path => path.includes('/evidence/');
    const writing = underWriteLease(h.fs, () => verifier.verify(request));
    if (outcome === 'success') {
      expect(await writing).toEqual({ request, scope: 'development-fixture', outcome: 'verified', facts });
      expect(await verifier.hasEvidence(request)).toBe(true);
      const stages = seen.map(([stage]) => stage);
      expect(await underWriteLease(h.fs, () => verifier.verify(request))).toEqual({ request, scope: 'development-fixture', outcome: 'verified', facts });
      expect(seen.slice(stages.length).map(([stage]) => stage)).toEqual(['receipt-read', 'inventory-before']);
      expect(execute).toHaveBeenCalledOnce(); expect(inspect).toHaveBeenCalledTimes(3);
      seen.splice(stages.length);
    } else {
      await expect(writing).rejects.toMatchObject({ name: 'QuotaExceededError', message: 'synthetic quota' });
      expect(await verifier.hasEvidence(request)).toBe(false);
      expect(execute).toHaveBeenCalledOnce(); expect(inspect).toHaveBeenCalledTimes(2);
    }
    expect(seen.map(([stage]) => stage)).toEqual(['receipt-read', 'inventory-before', 'executor', 'inventory-after', 'receipt-write']);
    expect(seen.every(([, ms]) => Number.isFinite(ms) && ms >= 0)).toBe(true);
  });
});

describe('08b editor declaration transaction continuity', () => {
  it('keeps confirmed names and original bytes through cold retry, opt-out, and stripped requirement refusal', async () => {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records);
    h.fault.save = true;
    const editor = { kind: 'self-declared' as const, name: '担当A' };
    await expect(writer.edit(initial.source!.token, { kind: 'editCaption', captionId: id('cap'), edits: { title: '名前付き変更' } }, editor)).rejects.toThrow();
    editor.name = '担当B';
    const journal = new TransactionJournal(h.fs, limits), pending = (await journal.entries()).at(-1)!;
    expect(pending.start.requiredCapabilities).toEqual(['editor-attribution-v1']);
    const exact = await journal.validateParts(pending.prepared!);
    h.fault.save = false; const cold = h.session(), recovered = await cold.retry();
    expect(recovered.source!.editorDeclarations()[0]!.declaration.editor.name).toBe('担当A');
    for (const b of exact) expect(recovered.source!.originalChanges()).toContainEqual(b);
    const later = await cold.edit(recovered.source!.token, { kind: 'editCaption', captionId: id('cap'), edits: { body: '無記名の追記' } });
    expect((await journal.entries()).at(-1)!.start.requiredCapabilities).toEqual(['editor-attribution-v1']);
    expect(later.source!.editorDeclarations()).toEqual(recovered.source!.editorDeclarations());
    const tail = (await journal.entries()).at(-1)!;
    const path = journal.path(tail.start.transactionId, 'staging.json');
    const receipt = JSON.parse((await h.fs.readText(path))!); delete receipt.requiredCapabilities;
    await h.fs.writeText(path, json(receipt));
    expect((await h.session().read()).state).toBe('repair-required');
  });
});

describe('local generation capabilities (ports only, not backup restore/selection acceptance)', () => {
  const nextId = 'd'.repeat(32);
  function local() {
    const fs = new FaultFS(), original = setup(fs);
    const databases = new Map<WorkspaceGenerationId, ReturnType<typeof setup>>([[null, original]]);
    const allowed = new Set<WorkspaceGenerationId>([null]);
    const opened: { id: WorkspaceGenerationId; create: boolean }[] = [];
    let closed = 0;
    const bind = (generationId: WorkspaceGenerationId, allowCreate = false, onCheck = async () => {}, auditReadOperations = false) =>
      openWorkspaceGeneration(fs, { generationId, allowCreate, auditReadOperations, assertSelected: async () => {
        await onCheck(); if (!allowed.has(generationId)) throw Error('Retired generation');
      } }, async (id, create) => {
        opened.push({ id, create });
        if (!databases.has(id)) { if (!create) throw Error('Missing database'); databases.set(id, setup(fs)); }
        return { factory: databases.get(id)!.storage, dispose: async () => { closed++; } };
      });
    return { fs, original, databases, allowed, opened, bind, closed: () => closed };
  }
  const deferred = () => { let release!: () => void;
    const promise = new Promise<void>(resolve => { release = resolve; }); return { promise, release }; };

  const adopted = (session: MetadataProjectSession) => {
    const state = session as unknown as { last: MetadataSessionRead; acknowledgedMedia: Set<string>; acknowledgedLocalChanges: Set<string>; acknowledgmentsLoaded: boolean };
    return { read: state.last, media: state.acknowledgedMedia, local: state.acknowledgedLocalChanges, loaded: state.acknowledgmentsLoaded };
  };
  async function interruptedLocal(f: ReturnType<typeof local>) {
    const writer = f.original.session(), initial = await writer.create(f.original.records);
    f.fs.reject = path => path.endsWith('/changes/00000000.amchange');
    try { await expect(writer.editCaption(initial.source!.token, id('cap'), 'body', '未確定')).rejects.toThrow(); }
    finally { f.fs.reject = () => false; }
    return initial;
  }
  it('06l adopts eligibility and issues its ticket only after a strict closing audit', async () => {
    const f = local(); await interruptedLocal(f);
    const entered = deferred(), release = deferred(); let checks = 0, armed = false;
    const scope = await f.bind(null, false, async () => { if (armed && ++checks === 2) { entered.release(); await release.promise; } }, true);
    const session = new MetadataProjectSession(scope.fs, scope.factory, limits, f.original.verifier), before = adopted(session), writes = f.fs.writes;
    armed = true; const reading = session.inspectUnwrittenLocalEdit();
    try {
      await entered.promise; expect(adopted(session)).toEqual(before); expect(adopted(session).read).toBe(before.read);
      release.release(); expect(await reading).not.toBeNull(); expect(checks).toBe(2);
      expect(adopted(session).read.state).toBe('pending'); expect(f.fs.writes).toBe(writes);
    } finally { release.release(); await reading; await scope.dispose(); }
  });
  it.each([false, true])('06l closes a failed inspection and gives closing refusal precedence (%s)', async refuseClose => {
    const f = local(); await interruptedLocal(f);
    const body = Error('physical read failed'), closing = Error('closing selection changed'); let checks = 0, armed = false;
    const scope = await f.bind(null, false, async () => { if (armed && ++checks === 2 && refuseClose) throw closing; }, true);
    const session = new MetadataProjectSession(scope.fs, scope.factory, limits, f.original.verifier), before = adopted(session), writes = f.fs.writes;
    const failure = vi.spyOn(MetadataRepository.prototype, 'readForUnwrittenResolution').mockRejectedValue(body); armed = true;
    try {
      await expect(session.inspectUnwrittenLocalEdit()).rejects.toBe(refuseClose ? closing : body);
      expect(checks).toBe(2); expect(adopted(session)).toEqual(before); expect(f.fs.writes).toBe(writes);
    } finally { failure.mockRestore(); await scope.dispose(); }
  });
  it.each(['read-only', 'lock-lost-at-entry', 'lock-lost-at-close'] as const)('06l retains readonly inquiry and refuses lost authority (%s)', async mode => {
    const f = local(); await interruptedLocal(f); let lost = mode === 'lock-lost-at-entry', armed = false, checks = 0;
    const denied = vi.fn(() => { throw Error('readonly write denied'); });
    Object.defineProperty(f.fs, 'mutationAuthority', { value: {
      sessionMode: 'view', get accessState() { return lost ? 'lock-lost' as const : 'read-only' as const; }, accessDetail: 'test',
      assertEditable: denied, assertSourceSnapshotProtected() {}, assertWorkspaceWriteAuthorized: denied,
      beginWorkspaceWrite: denied, subscribeAccess: () => () => {},
    } satisfies ProjectMutationAuthority });
    const scope = await f.bind(null, false, async () => { if (armed && ++checks === 2 && mode === 'lock-lost-at-close') lost = true; }, true);
    const session = new MetadataProjectSession(scope.fs, scope.factory, limits, f.original.verifier), before = adopted(session), writes = f.fs.writes; armed = true;
    try {
      if (mode === 'read-only') expect(await session.inspectUnwrittenLocalEdit()).not.toBeNull();
      else { await expect(session.inspectUnwrittenLocalEdit()).rejects.toThrow('closed-local-lease'); expect(adopted(session)).toEqual(before); }
      expect(denied).not.toHaveBeenCalled(); expect(f.fs.writes).toBe(writes);
    } finally { await scope.dispose(); }
  });
  it.each(['before-close', 'after-close'] as const)('06l uses fresh physical repository proof on both sides of closure (%s)', async cut => {
    const f = local(), initial = await interruptedLocal(f), scope = await f.bind(null, false, async () => {}, true);
    const session = new MetadataProjectSession(scope.fs, scope.factory, limits, f.original.verifier), ticket = (await session.inspectUnwrittenLocalEdit())!;
    const key = JSON.stringify(['unexplained']), data = Uint8Array.of(1), write = f.fs.writeText.bind(f.fs);
    const fault = vi.spyOn(f.fs, 'writeText').mockImplementation(async (path, value) => {
      await write(path, value); if (cut === 'after-close' && path.endsWith('/closedLocal.json')) f.original.rows.set(key, data);
    });
    if (cut === 'before-close') f.original.rows.set(key, data);
    try {
      await expect(session.resolveUnwrittenLocalEdit(ticket)).rejects.toThrow('closed-local-storage-key');
      const closures = (await f.fs.list('')).filter(path => path.endsWith('/closedLocal.json'));
      expect(closures).toHaveLength(cut === 'before-close' ? 0 : 1);
      f.original.rows.delete(key); fault.mockRestore();
      const ready = await session.resolveUnwrittenLocalEdit(ticket);
      expect(ready.state).toBe('ready'); expect(ready.source!.originalChanges()).toEqual(initial.source!.originalChanges());
      expect((await f.fs.list('')).filter(path => path.endsWith('/closedLocal.json'))).toHaveLength(1);
    } finally { fault.mockRestore(); await scope.dispose(); }
  });
  it('06l never grants its pure inspection to an unfinished staging owner', async () => {
    const f = local(), entered = vi.fn();
    const scope = await openWorkspaceGeneration(f.fs, { generationId: nextId, allowCreate: true, assertSelected: async () => {},
      stagingReadOwner: { assertOwner() {} } }, async () => ({ factory: f.original.storage, dispose: async () => {} }));
    try {
      await expect(withMetadataRead(scope.fs, scope.factory, async () => { entered(); }, 'localEditRecovery.inspect')).rejects.toThrow('local-recovery-staging');
      expect(entered).not.toHaveBeenCalled();
    } finally { await scope.dispose(); }
  });
  it('adopts a public Session read and its acknowledgments only after the closing audit', async () => {
    const f = local(); await f.original.session().create(f.original.records);
    const entered = deferred(), release = deferred(); let checks = 0, armed = false;
    const scope = await f.bind(null, false, async () => { if (armed && ++checks === 2) { entered.release(); await release.promise; } }, true);
    const session = new MetadataProjectSession(scope.fs, scope.factory, limits, f.original.verifier);
    await session.read(); const before = adopted(session); armed = true;
    const reading = session.read();
    try { await entered.promise;
    expect(adopted(session)).toEqual(before); expect(adopted(session).read).toBe(before.read);
    expect(adopted(session).media).toBe(before.media); expect(adopted(session).local).toBe(before.local);
    release.release(); const result = await reading;
    expect(result.state).toBe('ready'); expect(checks).toBe(2); expect(adopted(session).read).toBe(result);
    expect(adopted(session).media).not.toBe(before.media); expect(adopted(session).local).not.toBe(before.local);
    } finally { release.release(); await reading; await scope.dispose(); }
  });
  it('refuses an opening audit and a late failed closing audit without rolling back a successful concurrent read', async () => {
    const f = local(); await f.original.session().create(f.original.records);
    const entered = deferred(), release = deferred(); let checks = 0, armed = false, refuseOpening = false;
    const scope = await f.bind(null, false, async () => {
      if (refuseOpening) throw Error('opening refusal');
      if (armed && ++checks === 2) { entered.release(); await release.promise; throw Error('closing A refusal'); }
    }, true);
    const session = new MetadataProjectSession(scope.fs, scope.factory, limits, f.original.verifier);
    const first = await session.read(), before = adopted(session); refuseOpening = true;
    expect(await session.read()).toEqual({ ...first, state: 'repair-required' });
    expect(adopted(session)).toEqual(before); expect(adopted(session).read).toBe(first);
    refuseOpening = false; armed = true;
    const a = session.read();
    try { await entered.promise;
    const b = await session.read(), afterB = adopted(session); expect(b.state).toBe('ready');
    release.release(); expect(await a).toEqual({ ...b, state: 'repair-required' });
    expect(adopted(session).read).toBe(b); expect(adopted(session).media).toBe(afterB.media);
    expect(adopted(session).local).toBe(afterB.local); expect(checks).toBe(4);
    } finally { release.release(); await a; await scope.dispose(); }
  });
  it.each(['ready', 'pending'] as const)('retains readonly public Session access to %s data without writes or edit authority', async state => {
    const f = local(), writer = f.original.session(), first = await writer.create(f.original.records);
    if (state === 'pending') {
      f.fs.reject = path => path.endsWith('/published.json');
      await expect(writer.editCaption(first.source!.token, id('cap'), 'body', '公開前の本文')).rejects.toThrow();
      f.fs.reject = () => false;
    }
    const denied = vi.fn(() => { throw Error('readonly edit denied'); });
    Object.defineProperty(f.fs, 'mutationAuthority', { value: {
      sessionMode: 'view', accessState: 'read-only', accessDetail: 'test', assertEditable: denied,
      assertSourceSnapshotProtected() {}, assertWorkspaceWriteAuthorized: denied,
      beginWorkspaceWrite: denied, subscribeAccess: () => () => {},
    } satisfies ProjectMutationAuthority });
    const scope = await f.bind(null, false, async () => {}, true), writes = f.fs.writes, dbWrites = f.original.fault.writes;
    const read = await new MetadataProjectSession(scope.fs, scope.factory, limits, f.original.verifier).read();
    expect(read.state).toBe(state); expect(read.source!.token).toBe(first.source!.token);
    expect(denied).not.toHaveBeenCalled(); expect(f.fs.writes).toBe(writes); expect(f.original.fault.writes).toBe(dbWrites);
    await scope.dispose();
  });

  async function evidence(fs: ProjectWorkspaceFS, root: FaultFS) {
    const record = Object.values(fixture().mediaResourcesById)[0]! as JsonObject;
    const request: ContentRequest = { token: 'owned-evidence', fact: 'media', records: [record], context: {} };
    const scope = 'development-fixture' as const, version = 'readonly-evidence-fixture-1';
    const key = { version, scope, fact: request.fact, records: request.records, context: request.context };
    const path = metadataPath(fs, `evidence/${await jsonDigest(key)}.json`), facts = { mediaKind: record.mediaKind!, mediaType: (record.blob as JsonObject).mediaType! };
    const write = async (value: JsonObject = facts) => root.writeText(path, json({ key, facts: value, digest: await jsonDigest({ key, facts: value }) }));
    await write();
    const state: { presence: Awaited<ReturnType<VerifiedInventoryPort['inspect']>> } = { presence: 'verified-present' };
    const inspect = vi.fn(async (_request: ContentRequest) => state.presence);
    const execute = vi.fn(async (request: ContentRequest) => ({ request, scope, outcome: 'unsupported' }));
    const verifier = (allow = false, snapshot = false) => new PersistentContentVerifier(fs, limits, { scope, verify: execute }, version, { inspect }, allow, undefined, undefined, snapshot);
    return { request, path, facts, write, state, inspect, execute, verifier };
  }

  it('opens each backup evidence receipt once per observation and rejects later changes', async () => {
    const f = local(), e = await evidence(f.fs, f.fs), verifier = e.verifier(false, true);
    expect(() => e.verifier(true, true)).toThrow('backup-content-read-only');
    const opened = vi.spyOn(f.fs, 'readStream'), reread = vi.spyOn(f.fs, 'readBytes');
    await expect(verifier.verify(e.request)).resolves.toMatchObject({ outcome: 'verified' });
    await f.fs.writeText(e.path, '{}');
    await expect(verifier.verify(e.request)).rejects.toThrow('content-evidence');
    expect(opened).toHaveBeenCalledTimes(2);
    expect(reread).not.toHaveBeenCalled();
    expect(e.execute).not.toHaveBeenCalled();
  });

  it('readonly content evidence reads a fresh owned receipt with two audits, keeping hasEvidence and new-evidence calls strict', async () => {
    const f = local(); let audits = 0;
    const scope = await f.bind(null, false, async () => { audits++; }, true), e = await evidence(scope.fs, f.fs), writes = f.fs.writes;
    audits = 0;
    const first = await e.verifier().verify(e.request);
    expect(first).toEqual({ request: e.request, scope: 'development-fixture', outcome: 'verified', facts: e.facts });
    expect(Object.keys(first as object).sort()).toEqual(['facts', 'outcome', 'request', 'scope']);
    expect(audits).toBe(2); expect(e.inspect).toHaveBeenCalledTimes(1);
    audits = 0; expect(await e.verifier().hasEvidence(e.request)).toBe(true); expect(audits).toBe(4);
    expect(e.inspect).toHaveBeenCalledTimes(1);
    audits = 0; expect(await e.verifier(true).verify(e.request)).toEqual(first); expect(audits).toBe(4);
    await f.fs.remove(e.path); audits = 0;
    expect(await e.verifier().verify(e.request)).toMatchObject({ outcome: 'failed' }); expect(audits).toBe(2);
    e.state.presence = 'missing'; expect(await e.verifier().verify(e.request)).toMatchObject({ outcome: 'missing' });
    await e.write(); e.state.presence = 'verified-present'; expect(await e.verifier().verify(e.request)).toEqual(first);
    expect(e.inspect).toHaveBeenCalledTimes(5); expect(e.execute).not.toHaveBeenCalled();
    expect(f.fs.writes).toBe(writes + 1);
  });

  it('readonly content evidence captures records, context and token before a pending entry audit', async () => {
    const f = local(), entered = deferred(), release = deferred(); let paused = false;
    const scope = await f.bind(null, false, async () => { if (paused) { entered.release(); await release.promise; } }, true);
    const e = await evidence(scope.fs, f.fs), input = structuredClone(e.request), expected = structuredClone(input);
    paused = true; const reading = e.verifier().verify(input); await entered.promise;
    Object.assign(input, { token: 'changed' }); Object.assign(input.records[0]!, { mediaKind: 'audio' }); Object.assign(input.context, { changed: true });
    release.release(); expect(await reading).toEqual({ request: expected, scope: 'development-fixture', outcome: 'verified', facts: e.facts });
    expect(e.inspect).toHaveBeenNthCalledWith(1, expected);
    expect(await e.verifier().verify(input)).toMatchObject({ request: input, outcome: 'failed' });
    expect(e.execute).not.toHaveBeenCalled();
  });

  it.each(['selected', 'unregistered', 'staging'] as const)('scoped content inspection keeps %s lifetime private and every receipt/inventory fresh', async kind => {
    const f = local(); let audits = 0, owners = 0;
    const scope = kind === 'staging' ? await openWorkspaceGeneration(f.fs,
      { generationId: nextId, allowCreate: true, assertSelected: async () => { audits++; }, stagingReadOwner: { assertOwner() { owners++; } } },
      async () => ({ factory: f.original.storage, dispose: async () => {} })) : await f.bind(null, false, async () => { audits++; }, kind === 'selected');
    const e = await evidence(scope.fs, f.fs), v = e.verifier(), writes = f.fs.writes;
    let escaped!: Pick<ProjectContentVerifier, 'scope' | 'verify'>;
    audits = 0; owners = 0;
    await v.withReadonlyContent!(async reader => {
      escaped = reader; expect(Object.keys(reader).sort()).toEqual(['scope', 'verify']);
      expect(await reader.verify(e.request)).toMatchObject({ outcome: 'verified' });
      e.state.presence = 'missing'; expect(await reader.verify(e.request)).toMatchObject({ outcome: 'missing' });
      e.state.presence = 'verified-present'; await f.fs.remove(e.path);
      expect(await reader.verify(e.request)).toMatchObject({ outcome: 'failed' });
    });
    // Two present receipts use stream+bytes, the missing receipt only its stream probe.
    expect(audits).toBe(kind === 'unregistered' ? 10 : 2);
    if (kind === 'staging') expect(owners).toBeGreaterThan(0); else expect(owners).toBe(0);
    expect(e.inspect).toHaveBeenCalledTimes(3); expect(e.execute).not.toHaveBeenCalled(); expect(f.fs.writes).toBe(writes);
    await expect(escaped.verify(e.request)).rejects.toThrow('content-read-expired'); expect(e.inspect).toHaveBeenCalledTimes(3);
    expect(e.verifier(true).withReadonlyContent).toBeUndefined(); await scope.dispose();
  });

  it('scoped content inspection refuses closing and pending late results without losing original inventory authority', async () => {
    const f = local(); let closing = false, audits = 0;
    const scope = await f.bind(null, false, async () => { audits++; if (closing) throw Error('closing owner lost'); }, true);
    const e = await evidence(scope.fs, f.fs), entered = deferred(), release = deferred();
    const pending = e.verifier().withReadonlyContent!(async reader => { await reader.verify(e.request); closing = true; });
    await expect(pending).rejects.toThrow('closing owner lost');
    closing = false; e.inspect.mockImplementation(async () => { entered.release(); await release.promise; return 'verified-present'; });
    let read!: Promise<unknown>;
    await e.verifier().withReadonlyContent!(async reader => { read = reader.verify(e.request); await entered.promise; });
    release.release(); await expect(read).rejects.toThrow('content-read-expired');
    expect(e.execute).not.toHaveBeenCalled(); await scope.dispose();
  });

  it('readonly content evidence refuses a closing selection change and never reuses an expired reader', async () => {
    const f = local(); let audits = 0;
    const scope = await f.bind(null, false, async () => { audits++; }, true), e = await evidence(scope.fs, f.fs), writes = f.fs.writes;
    e.inspect.mockImplementationOnce(async () => { f.allowed.delete(null); return 'verified-present'; }); audits = 0;
    await expect(e.verifier().verify(e.request)).rejects.toThrow('Retired'); expect(audits).toBe(2);
    f.allowed.add(null); expect(await e.verifier().verify(e.request)).toMatchObject({ outcome: 'verified' });
    await scope.dispose(); const calls = e.inspect.mock.calls.length;
    await expect(e.verifier().verify(e.request)).rejects.toThrow('generation-closed');
    expect(e.inspect).toHaveBeenCalledTimes(calls); expect(e.execute).not.toHaveBeenCalled(); expect(f.fs.writes).toBe(writes);
  });

  it('readonly content evidence preserves receipt integrity, inventory and conditional facts order', async () => {
    const f = local(), scope = await f.bind(null, false, async () => {}, true), e = await evidence(scope.fs, f.fs);
    await e.write({ ...e.facts, mediaKind: 'audio' });
    e.state.presence = 'missing'; expect(await e.verifier().verify(e.request)).toMatchObject({ outcome: 'missing' });
    e.state.presence = 'suspect'; expect(await e.verifier().verify(e.request)).toMatchObject({ outcome: 'failed' });
    e.state.presence = 'verified-present'; await expect(e.verifier().verify(e.request)).rejects.toThrow();
    const inspections = e.inspect.mock.calls.length; await expect(e.verifier().hasEvidence(e.request)).rejects.toThrow();
    expect(e.inspect).toHaveBeenCalledTimes(inspections);
    e.state.presence = 'missing'; expect(await e.verifier(true).verify(e.request)).toMatchObject({ outcome: 'missing' });
    expect(e.execute).not.toHaveBeenCalled();
    e.state.presence = 'unverified'; expect(await e.verifier(true).verify(e.request)).toMatchObject({ outcome: 'unsupported' });
    expect(e.execute).toHaveBeenCalledTimes(1);
    const invalid = JSON.parse((await f.fs.readText(e.path))!); invalid.digest = '0'.repeat(64); await f.fs.writeText(e.path, json(invalid)); e.inspect.mockClear();
    await expect(e.verifier().verify(e.request)).rejects.toThrow('content-evidence'); expect(e.inspect).not.toHaveBeenCalled();
  });

  it.each(['unregistered', 'staging'] as const)('readonly content evidence keeps %s receipt reads on their strict per-I/O path', async kind => {
    const f = local(); let audits = 0, stagingOwners = 0;
    const scope = kind === 'unregistered' ? await f.bind(null, false, async () => { audits++; }) : await openWorkspaceGeneration(f.fs,
      { generationId: nextId, allowCreate: true, assertSelected: async () => { audits++; }, stagingReadOwner: { assertOwner() { stagingOwners++; } } },
      async () => ({ factory: f.original.storage, dispose: async () => {} }));
    const e = await evidence(scope.fs, f.fs); audits = 0; stagingOwners = 0;
    expect(await e.verifier().verify(e.request)).toMatchObject({ outcome: 'verified' });
    expect(audits).toBe(4); expect(stagingOwners).toBe(0); expect(e.inspect).toHaveBeenCalledTimes(1); expect(e.execute).not.toHaveBeenCalled();
    audits = 0; expect(await e.verifier().hasEvidence(e.request)).toBe(true); expect(audits).toBe(4); expect(stagingOwners).toBe(0);
    audits = 0; expect(await e.verifier(true).verify(e.request)).toMatchObject({ outcome: 'verified' }); expect(audits).toBe(4);
    expect(stagingOwners).toBe(0); expect(e.inspect).toHaveBeenCalledTimes(2); expect(e.execute).not.toHaveBeenCalled();
  });

  it.each([undefined, 'localEditRecovery.inspect'] as const)('audits an explicit read twice, denies mutations and expires retained capabilities (%s)', async consumer => {
    const f = local(); let audits = 0;
    const scope = await f.bind(null, false, async () => { audits++; }, true);
    await f.fs.writeBytes('body', new Uint8Array([1]));
    await f.original.storage().save(['doc'], new Uint8Array([2])); audits = 0;
    const saved = await withMetadataRead(scope.fs, scope.factory, async ({ fs, factory }) => {
      const port = factory!(), key = ['doc'], loading = port.load(key); key[0] = 'other';
      expect(await loading).toEqual(new Uint8Array([2]));
      expect(await fs.readBytes('body')).toEqual(new Uint8Array([1]));
      expect(await port.loadRange([])).toHaveLength(1);
      expect(() => fs.readText('v2/local-restore/control')).toThrow('generation-path-reserved');
      const writes = f.fs.writes, dbWrites = f.original.fault.writes;
      await expect(fs.writeText('body', 'bad')).rejects.toThrow('generation-read-only');
      await expect(port.save(['doc'], new Uint8Array([9]))).rejects.toThrow('generation-read-only');
      expect(f.fs.writes).toBe(writes); expect(f.original.fault.writes).toBe(dbWrites);
      const file = (await fs.readStream('body'))!;
      return { fs, factory: factory!, port, file, blob: await file.blob!() };
    }, consumer);
    expect(audits).toBe(2);
    expect(new Uint8Array(await saved.blob.arrayBuffer())).toEqual(new Uint8Array([1]));
    await withMetadataRead(scope.fs, scope.factory, async () => {
      await expect(saved.fs.readBytes('body')).rejects.toThrow('generation-read-expired');
      await expect(saved.port.load(['doc'])).rejects.toThrow('generation-read-expired');
      expect(saved.factory).toThrow('generation-read-expired');
      await expect(saved.file.blob!()).rejects.toThrow('generation-read-expired');
      await expect(saved.file.stream().getReader().read()).rejects.toThrow('generation-read-expired');
    });
    const before = audits;
    await expect(withMetadataRead(scope.fs, f.original.storage, async () => 'wrong database', consumer)).rejects.toThrow('generation-storage-binding');
    expect(audits).toBe(before);
  });

  it('keeps concurrent public reads strict and refuses a batch result after persistent selection changes', async () => {
    const f = local(), entered = deferred(), release = deferred(); let audits = 0;
    const scope = await f.bind(null, false, async () => { audits++; }, true); audits = 0;
    const batch = withMetadataRead(scope.fs, scope.factory, async ({ fs }) => {
      await fs.list(''); entered.release(); await release.promise;
      await fs.list(''); return 'must not return';
    });
    await entered.promise; expect(audits).toBe(1);
    await scope.fs.list(''); await scope.factory().load(['doc']); expect(audits).toBe(5);
    f.allowed.delete(null);
    await expect(scope.fs.list('')).rejects.toThrow('Retired');
    release.release(); await expect(batch).rejects.toThrow('Retired');
    await expect(withMetadataRead(scope.fs, scope.factory, async () => { throw Error('must not enter'); })).rejects.toThrow('Retired');
  });

  it('retains per-I/O checks for scopes without the selected-reader opt-in', async () => {
    const f = local(); let audits = 0;
    const scope = await f.bind(null, false, async () => { audits++; }); audits = 0;
    await expect(withMetadataRead(scope.fs, scope.factory, async ({ fs }) => {
      await fs.list(''); expect(audits).toBe(2);
      f.allowed.delete(null); await fs.list('');
    })).rejects.toThrow('Retired');
  });

  it('batches journal/repository reads and captures proof, heads and descriptors before the opening audit', async () => {
    const f = local(), initial = await f.original.session().create(f.original.records);
    const entered = deferred(), release = deferred(); let paused = false, audits = 0;
    const scope = await f.bind(null, false, async () => { audits++; if (paused) { entered.release(); await release.promise; } }, true);
    const journal = new TransactionJournal(scope.fs, limits); audits = 0;
    const [entry] = await journal.entries(); expect(audits).toBe(2);
    const proof = structuredClone(initial.source!.proof), heads = [...initial.source!.heads];
    const prepared = structuredClone(entry!.prepared!); paused = true;
    const reading = new MetadataRepository(scope.fs, scope.factory, limits).read(entry!.start.repositoryId, proof, heads);
    const parts = journal.validateParts(prepared);
    await entered.promise;
    Object.assign(proof.envelope.lineageProof, { rootChangeHash: '0'.repeat(64) }); heads.length = 0; prepared.changes.length = 0;
    release.release();
    expect((await reading)!.originalChanges()).toEqual(initial.source!.originalChanges());
    expect(await parts).toEqual(initial.source!.originalChanges());
    expect(audits).toBe(6);
  });

  it('retains the original name/Repo history and isolates restored storage and package paths', async () => {
    const f = local(), old = await f.bind(null), source = ProjectMetadataSource.bootstrap(f.original.records.schema,
      f.original.records.identity, limits).initialize(f.original.records);
    const later = await source.prepareCaptionText(source.token, id('cap'), 'body', '手元の新しい記録');
    const repositoryId = 'b'.repeat(32), oldRepo = new MetadataRepository(old.fs, old.factory, limits);
    await underWriteLease(old.fs, () => oldRepo.persist(repositoryId, later));
    await old.fs.writeText('v2/packages/evidence/old', 'old base evidence');
    const originalRows = [...f.original.rows].map(([key, bytes]) => [key, [...bytes]]);
    f.allowed.add(nextId); const next = await f.bind(nextId, true);
    expect(next.fs.mutationAuthority).toBe(old.fs.mutationAuthority);
    const nextRepo = new MetadataRepository(next.fs, next.factory, limits);
    await nextRepo.assertImportNamespace();
    await underWriteLease(next.fs, () => nextRepo.persist(repositoryId, source));
    await next.fs.writeText(`${next.fs.projectRoot}/v2/packages/evidence/restored`, 'restored base evidence');
    await f.fs.writeText('v2/local-restore/job', 'root-only');
    expect(await old.fs.list('')).toEqual(['v2/packages/evidence/old']);
    expect((await oldRepo.read(repositoryId, source.proof))?.originalChanges()).toEqual(later.originalChanges());
    const cold = await f.bind(nextId);
    expect((await new MetadataRepository(cold.fs, cold.factory, limits).read(repositoryId, source.proof))?.originalChanges())
      .toEqual(source.originalChanges());
    await next.factory().removeRange([]);
    expect(await next.factory().loadRange([])).toEqual([]);
    expect([...f.original.rows].map(([key, bytes]) => [key, [...bytes]])).toEqual(originalRows);
    expect(generationDatabaseName('existing-database', null)).toBe('existing-database');
    expect(generationDatabaseName('existing-database', nextId)).toBe(`existing-database-generation-${nextId}`);
  });

  it('does not initialize a missing selected database or bypass a failed pre-open fence', async () => {
    const f = local(); f.allowed.add(nextId);
    await expect(f.bind(nextId)).rejects.toThrow('Missing database');
    expect(f.databases.has(nextId)).toBe(false);
    f.allowed.delete(nextId);
    await expect(f.bind(nextId, true)).rejects.toThrow('Retired');
    expect(f.opened).toEqual([{ id: nextId, create: false }]);
    const entered = deferred(), release = deferred(); let disposals = 0;
    const opening = openWorkspaceGeneration(f.fs, { generationId: null, allowCreate: false,
      assertSelected: async () => { if (!f.allowed.has(null)) throw Error('Retired'); } }, async () => {
        entered.release(); await release.promise;
        return { factory: f.original.storage, dispose: async () => { disposals++; } };
      });
    await entered.promise; f.allowed.delete(null); release.release();
    await expect(opening).rejects.toThrow('Retired'); expect(disposals).toBe(1);
  });

  it('rejects path escape/reserved access without changing sibling data', async () => {
    const f = local(), old = await f.bind(null); f.allowed.add(nextId); const next = await f.bind(nextId, true);
    for (const path of ['../x', '/x', 'v2//x', 'v2/../x', 'v2\\x', 'v2/generations/x', 'v2/local-restore/job']) {
      expect(() => old.fs.writeText(path, 'bad')).toThrow();
    }
    expect(() => next.fs.remove('v2/packages/evidence/old')).toThrow();
    expect(() => next.fs.list('')).toThrow();
    expect(await f.fs.list('')).toEqual([]);
    await expect(f.bind('../bad', true)).rejects.toThrow();
  });

  it('rejects every stale FS/IDB operation and even a no-I/O lease action', async () => {
    const f = local(), old = await f.bind(null), port = old.factory();
    await old.fs.writeBytes('body', new Uint8Array([1])); await port.save(['doc'], new Uint8Array([2]));
    const handle = await old.fs.readStream('body');
    f.allowed.delete(null);
    const actions = [() => old.fs.readText('body'), () => old.fs.readBytes('body'), () => old.fs.readBytesFrom('body', 0),
      () => old.fs.readStream('body'), () => old.fs.list(''), () => old.fs.exists('body'), () => old.fs.remove('body'),
      () => old.fs.writeText('body', 'bad'), () => old.fs.appendText('body', 'bad'),
      () => old.fs.writeBytes('body', new Uint8Array([3])), () => old.fs.appendBytes('body', new Uint8Array([3])),
      () => port.load(['doc']), () => port.save(['doc'], new Uint8Array([3])), () => port.remove(['doc']),
      () => port.loadRange([]), () => port.removeRange([]), () => underWriteLease(old.fs, async () => 'false success'),
      () => handle!.blob!(), () => handle!.stream().getReader().read()];
    for (const action of actions) await expect(action()).rejects.toThrow('Retired');
    let cancelled = false;
    await expect(old.fs.writeStream('body', new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } })))
      .rejects.toThrow('Retired');
    expect(cancelled).toBe(true); expect(await f.fs.readBytes('body')).toEqual(new Uint8Array([1]));
    expect(await f.original.storage().load(['doc'])).toEqual(new Uint8Array([2]));
  });

  it('serializes both generation service calls with the original root queue and rechecks queued work', async () => {
    const f = local(), old = await f.bind(null); f.allowed.add(nextId); const next = await f.bind(nextId, true);
    const entered = deferred(), release = deferred(), order: string[] = [];
    const first = underWriteLease(old.fs, async () => { order.push('old'); entered.release(); await release.promise; });
    await entered.promise;
    const second = underWriteLease(next.fs, async () => { order.push('next'); });
    await Promise.resolve(); expect(order).toEqual(['old']);
    release.release(); await Promise.all([first, second]); expect(order).toEqual(['old', 'next']);
    const held = deferred(), proceed = deferred();
    const rootAction = underWriteLease(f.fs, async () => { held.release(); await proceed.promise; f.allowed.delete(null); });
    await held.promise;
    const stale = underWriteLease(old.fs, async () => { throw Error('must never execute'); });
    proceed.release(); await rootAction; await expect(stale).rejects.toThrow('Retired');
  });

  it('owns storage keys/bytes across asynchronous checks and disposes captured ports once', async () => {
    const f = local(), entered = deferred(), release = deferred(); let pause = false;
    const old = await f.bind(null, false, async () => { if (pause) { entered.release(); await release.promise; } });
    const port = old.factory(), key = ['doc'], bytes = new Uint8Array([1]); pause = true;
    const pending = port.save(key, bytes); await entered.promise; key[0] = 'other'; bytes[0] = 9; release.release(); await pending;
    pause = false;
    expect(await port.load(['doc'])).toEqual(new Uint8Array([1])); expect(await port.load(['other'])).toBeUndefined();
    await old.dispose(); await old.dispose(); expect(f.closed()).toBe(1);
    await expect(port.load(['doc'])).rejects.toThrow('generation-closed');
    expect(() => old.factory()).toThrow('generation-closed');
  });

  it('refuses late completion and cancels a stream after the bound generation changes', async () => {
    const f = local(), entered = deferred(), release = deferred();
    let cancelled = false, selected = true;
    const base = f.fs.readStream.bind(f.fs);
    f.fs.readStream = async path => path === 'slow' ? { size: 1,
      stream: () => new ReadableStream<Uint8Array>({ async pull(controller) {
        entered.release(); await release.promise; controller.enqueue(new Uint8Array([1]));
      }, cancel() { cancelled = true; } }, { highWaterMark: 0 }) } : base(path);
    const scope = await f.bind(null, false, async () => { if (!selected) throw Error('Retired'); });
    const handle = await scope.fs.readStream('slow'), reader = handle!.stream().getReader(), pending = reader.read();
    await entered.promise; selected = false; release.release();
    await expect(pending).rejects.toThrow('Retired'); expect(cancelled).toBe(true); reader.releaseLock();
    selected = true;
    await expect(underWriteLease(scope.fs, async () => { selected = false; return 'false completion'; })).rejects.toThrow('Retired');
  });

  it('streams/reopens the scoped root under the actual local lease and denies writes after release', async () => {
    const f = local(), coordinator = ProjectMutationCoordinator.local(), root = `validation-test/${nextId}`;
    const lease = await coordinator.tryAcquire(f.fs, root, nextId); lease.activateNewProject();
    const scope = await openWorkspaceGeneration(lease.workspace, { generationId: nextId, allowCreate: true,
      assertSelected: async () => {} }, async () => ({ factory: f.original.storage, dispose: async () => {} }));
    const path = `${scope.fs.projectRoot}/v2/packages/original`, bytes = new Uint8Array([1, 2, 3]);
    await underWriteLease(scope.fs, () => scope.fs.writeStream(path, new Blob([bytes]).stream()));
    expect(await scope.fs.list(`${scope.fs.projectRoot}/`)).toEqual([path]);
    const file = await scope.fs.readStream(path);
    const blob = await file!.blob!();
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
    for (let i = 0; i < 2; i++) expect(new Uint8Array(await new Response(file!.stream()).arrayBuffer())).toEqual(bytes);
    expect(await scope.fs.readBytesFrom(path, 1)).toEqual({ size: 3, data: new Uint8Array([2, 3]) });
    const competitor = await coordinator.tryAcquire(f.fs, root, nextId);
    expect(competitor.accessState).not.toBe('editable'); competitor.release();
    lease.release();
    await expect(scope.fs.remove(path)).rejects.toThrow();
    await expect(scope.factory().save(['doc'], bytes)).rejects.toThrow();
    expect(await f.fs.readBytes(path)).toEqual(bytes);
    await scope.dispose();
  });

  it.each([null,'c'.repeat(32)])('forwards exclusive receipt acquisition through the root and generation %s without accepting a torn receipt',async generationId=>{
    const f=local(),coordinator=ProjectMutationCoordinator.local(),root=`receipt-test/${nextId}`,lease=await coordinator.tryAcquire(f.fs,root,nextId);lease.activateNewProject();
    const scope=await openWorkspaceGeneration(lease.workspace,{generationId,allowCreate:true,assertSelected:async()=>{}},async()=>({factory:f.original.storage,dispose:async()=>{}}));
    const write=f.fs.writeText.bind(f.fs),seen:WorkspaceTextCreation[]=[];
    const spy=vi.spyOn(f.fs as WorkspaceFS,'writeText').mockImplementation(async(path,text,creation)=>{expect(creation).toBeDefined();creation!.assertOwned();seen.push(creation!);await write(path,text);});
    const path=`${scope.fs.projectRoot}/receipt.json`,torn=`${scope.fs.projectRoot}/torn.json`;
    try{
      await underWriteLease(scope.fs,()=>writeReceipt(scope.fs,path,{complete:true},limits));expect(seen).toHaveLength(1);expect(await scope.fs.readText(path)).toBe('{"complete":true}');
      await write(torn,'');await expect(underWriteLease(scope.fs,()=>writeReceipt(scope.fs,torn,{complete:true},limits))).rejects.toThrow('receipt-invalid');expect(seen).toHaveLength(1);expect(await scope.fs.readText(torn)).toBe('');
      lease.release();expect(()=>seen[0]!.assertOwned()).toThrow();await expect(underWriteLease(scope.fs,()=>writeReceipt(scope.fs,path+'-later',{complete:true},limits))).rejects.toThrow();expect(spy).toHaveBeenCalledOnce();
    }finally{spy.mockRestore();lease.release();await scope.dispose();}
  });

  it.each(['fs', 'idb'] as const)('keeps one default audit on both sides of %s writes and refuses retirement', async kind => {
    const f = local(), events: string[] = [], base = f.original.storage();
    let allowed = true, retireDuringWrite = false;
    const assertSelected = async () => { events.push('audit'); if (!allowed) throw Error('Retired'); };
    const write = f.fs.writeText.bind(f.fs);
    const fsWrite = vi.spyOn(f.fs, 'writeText').mockImplementation(async (path, text) => {
      events.push('write'); await write(path, text); if (retireDuringWrite) allowed = false;
    });
    const scope = await openWorkspaceGeneration(f.fs, { generationId: nextId, allowCreate: true, assertSelected },
      async () => ({ dispose: async () => {}, factory: () => ({ ...base, save: async (key, bytes) => {
        events.push('write'); await base.save(key, bytes); if (retireDuringWrite) allowed = false;
      } }) }));
    const perform = () => kind === 'fs' ? scope.fs.writeText(`${scope.fs.projectRoot}/test`, 'saved') :
      scope.factory().save(['test'], new Uint8Array([1]));
    try {
      events.length = 0; await perform(); expect(events).toEqual(['audit', 'write', 'audit']);
      events.length = 0; await underWriteLease(scope.fs, perform);
      expect(events).toEqual(['audit', 'audit', 'write', 'audit', 'audit']);
      events.length = 0; retireDuringWrite = true;
      await expect(perform()).rejects.toThrow('Retired'); expect(events).toEqual(['audit', 'write', 'audit']);
      events.length = 0; await expect(perform()).rejects.toThrow('Retired'); expect(events).toEqual(['audit']);
    } finally { fsWrite.mockRestore(); await scope.dispose(); }
  });

  it('isolates original and change staging and rejects closing loss before acknowledgment', async () => {
    const f = local(), audit = vi.fn(async (_entries: number, _kind: string) => {});
    const scope = await openWorkspaceGeneration(f.fs, { generationId: nextId, allowCreate: true,
      assertSelected: async () => {}, stagingReadOwner: { assertOwner() {} },
      backupPhase: { kind: 'first', enabled: () => true, audit } },
      async () => ({ factory: f.original.storage, dispose: async () => {} }));
    const prefix = metadataPath(scope.fs, `journal/${nextId}/`), original = prefix + 'source-metadata.am';
    const change = prefix + 'changes/00000000.amchange', bytes = new Uint8Array([3, 4]);
    const originals = { kind: 'originals', jobId: nextId, entries: 5, evidence: [] } as const;
    const changes = { kind: 'changes', jobId: nextId, entries: 1 } as const;
    let expired!: ProjectWorkspaceFS;
    try {
      await underWriteLease(scope.fs, async lease => {
        await withBackupPhase(scope.fs, lease, originals, async files => {
          expired = files;
          expect(await files.readStream(original)).toBeNull();
          await files.writeBytes(original, bytes);
        });
        expect(audit.mock.calls).toEqual([[5, 'originals'], [0, 'originals']]);
        await expect(expired.readBytes(original)).rejects.toThrow('backup-phase-expired');
        expect(() => withBackupPhase(scope.fs, lease, { ...changes, jobId: 'a'.repeat(32) },
          async () => {})).toThrow('backup-phase-binding');
        for (const path of [change, prefix + 'published.json', prefix + 'base-evidence/' + 'a'.repeat(64)]) {
          await expect(withBackupPhase(scope.fs, lease, originals, files => files.readBytes(path))).rejects.toThrow('backup-phase-path');
        }
        for (const path of [original, prefix + 'changes/00000001.amchange', prefix + 'blobsVerified.json']) {
          await expect(withBackupPhase(scope.fs, lease, changes, files => files.readBytes(path))).rejects.toThrow('backup-phase-path');
        }
        await expect(withBackupPhase(scope.fs, lease, originals, files => files.writeBytes(original, bytes))).rejects.toThrow('backup-phase-creation');
        audit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('generation retired'));
        await expect(withBackupPhase(scope.fs, lease, changes, async files => {
          expect(await files.readBytes(change)).toBeNull();
          await files.writeBytes(change, bytes);
          expect(await files.readBytes(change)).toEqual(bytes);
        })).rejects.toThrow('generation retired');
        expect(await f.fs.readBytes(prefix + 'blobsVerified.json')).toBeNull();
      });
    } finally { await scope.dispose(); }
  });

  it('uses the checked journal listing for one read and refuses changes before returning it', async () => {
    const f = local(), selected = vi.fn(async (): Promise<string[] | undefined> => undefined);
    const scope = await openWorkspaceGeneration(f.fs, { generationId: nextId, allowCreate: false, auditReadOperations: true,
      assertSelected: selected, assertSelectedWritable: selected },
      async () => ({ factory: f.original.storage, dispose: async () => {} }));
    const prefix = `${scope.fs.projectRoot}/v2/metadata/journal/`, path = prefix + nextId + '/staging.json';
    const listing = vi.spyOn(f.fs, 'list');
    const read = () => withMetadataRead(scope.fs, scope.factory, ({ fs }) => fs.list(prefix));
    try {
      selected.mockResolvedValue([path]);
      await expect(read()).resolves.toEqual([path]);
      expect(listing).not.toHaveBeenCalled();
      selected.mockResolvedValueOnce([path]).mockResolvedValueOnce([]);
      await expect(read()).rejects.toThrow('generation-list-changed');
      selected.mockResolvedValueOnce([path]).mockResolvedValueOnce(undefined);
      await expect(read()).rejects.toThrow('generation-list-changed');
      selected.mockResolvedValue(undefined);
      await expect(read()).resolves.toEqual([]);
      expect(listing).toHaveBeenCalledWith(prefix);
    } finally { listing.mockRestore(); await scope.dispose(); }
  });

  it('reuses only covered package folders during a selected read and checks each used range on exit', async () => {
    const f = local(), selected = vi.fn(async (): Promise<string[] | undefined> => undefined);
    let ordinary = true;
    const scope = await openWorkspaceGeneration(f.fs, { generationId: nextId, allowCreate: false, auditReadOperations: true,
      assertSelected: selected, assertSelectedWritable: selected,
      backupPhase: { kind: 'manual', enabled: () => ordinary, audit: async () => {} } },
      async () => ({ factory: f.original.storage, dispose: async () => {} }));
    const root = `${scope.fs.projectRoot}/v2/packages/`;
    const used = ['receive/', 'bases/', 'scene-append/'].map(part => root + part);
    const names = used.map(prefix => prefix + 'file');
    const list = vi.spyOn(f.fs, 'list');
    const read = () => withMetadataRead(scope.fs, scope.factory, async ({ fs }) => {
      for (const [i, path] of used.entries()) {
        const entries = await fs.list(path);
        expect(entries).toEqual([names[i]]);
        entries.pop();
        expect(await fs.list(path)).toEqual([names[i]]);
      }
    });
    try {
      selected.mockResolvedValueOnce(names).mockResolvedValueOnce([...names].reverse());
      await read();
      expect(list).not.toHaveBeenCalled();
      for (const after of [[...names, used[1] + 'new'], names.slice(1), [...names, names[2]!], undefined]) {
        selected.mockResolvedValueOnce(names).mockResolvedValueOnce(after);
        await expect(read()).rejects.toThrow('generation-list-changed');
      }
      selected.mockResolvedValue(names);
      const direct = [root, root + 'backup-output/', root + 'output/', root + 'receive'];
      await withMetadataRead(scope.fs, scope.factory, async ({ fs }) => {
        for (const path of direct) await fs.list(path);
      });
      expect(list.mock.calls.map(([path]) => path)).toEqual(direct);
      ordinary = false;
      await withMetadataRead(scope.fs, scope.factory, async ({ fs }) => {
        for (const path of used) await fs.list(path);
      });
      expect(list.mock.calls.map(([path]) => path)).toEqual([...direct, ...used]);
    } finally { list.mockRestore(); await scope.dispose(); }
  });

  it('06e §26 closes every private preparation on a fresh selection and never gives it writes', async () => {
    const f = local(), selected = vi.fn(async () => [] as string[]);
    let ordinary = true;
    const scope = await openWorkspaceGeneration(f.fs, { generationId: nextId, allowCreate: false, auditReadOperations: true,
      assertSelected: selected, assertSelectedWritable: selected, backupPhase: { kind: 'manual', enabled: () => ordinary, audit: async () => {} } },
      async () => ({ factory: f.original.storage, dispose: async () => {} }));
    const prefix = `${scope.fs.projectRoot}/v2/packages/bases/`;
    let old!: object, expired!: ProjectWorkspaceFS;
    const read = (lease: object) => withMetadataRead(scope.fs, scope.factory, async ({ fs }) => {
      expired = fs;
      await expect(fs.writeBytes(prefix + 'x', new Uint8Array())).rejects.toThrow();
      const [first, second] = await Promise.all([fs.list(prefix), fs.list(prefix)]);
      first.push(prefix + 'not-on-disk');
      return second;
    }, { manualPreparation: lease });
    try {
      await underWriteLease(scope.fs, async lease => {
        old = lease;
        selected.mockClear();
        const list = vi.spyOn(f.fs, 'list');
        try {
          expect(await read(lease)).toEqual([]);
          expect(list).toHaveBeenCalledTimes(1);
        } finally { list.mockRestore(); }
        expect(selected).toHaveBeenCalledTimes(1);
        await expect(expired.list(prefix)).rejects.toThrow('generation-read-expired');
        selected.mockResolvedValueOnce([prefix + 'added']);
        await expect(read(lease)).rejects.toThrow('generation-list-changed');
        selected.mockRejectedValueOnce(Error('retired'));
        await expect(read(lease)).rejects.toThrow('retired');
        selected.mockImplementationOnce(async () => { ordinary = false; return []; });
        await expect(read(lease)).rejects.toThrow('backup-phase-lease');
        ordinary = true;
      });
      await expect(read(old)).rejects.toThrow('backup-phase-lease');
      await underWriteLease(scope.fs, async () => {
        await expect(read(old)).rejects.toThrow('backup-phase-lease');
        selected.mockClear();
        await withMetadataRead(scope.fs, undefined, ({ fs }) => fs.list(prefix));
        expect(selected).toHaveBeenCalledTimes(2);
      });
    } finally { await scope.dispose(); }
  });

  it('06e §26 uses one fresh boundary between restricted writers and stops at a failed reservation', async () => {
    const f = local(), selected = async () => {};
    let refuse = 4;
    const audit = vi.fn(async (slots: number) => { if (slots === refuse) throw Error('reservation'); });
    const scope = await openWorkspaceGeneration(f.fs, { generationId: nextId, allowCreate: false, auditReadOperations: true,
      assertSelected: selected, assertSelectedWritable: selected, backupPhase: { kind: 'manual', enabled: () => true, audit } },
      async () => ({ factory: f.original.storage, dispose: async () => {} }));
    const root = `${scope.fs.projectRoot}/v2/packages/`, prefix = root + 'backup-output/' + nextId + '/';
    const input = vi.fn(async (files: ProjectWorkspaceFS) => { await writeReceipt(files, prefix + 'prepared.json', { v: 1 }, limits); });
    const index = vi.fn(async (files: ProjectWorkspaceFS) => {
      await expect(input.mock.calls.at(-1)![0].readStream(prefix + 'prepared.json')).rejects.toThrow('backup-phase-expired');
      await writeReceipt(files, root + 'backup-output-index/' + nextId + '.json', { v: 2 }, limits);
    });
    const start = vi.fn(async (files: ProjectWorkspaceFS) => writeReceipt(files, prefix + 'start.json', { v: 3 }, limits));
    const commit = () => underWriteLease(scope.fs, lease =>
      withBackupPhase(scope.fs, lease, { kind: 'inputs', jobId: nextId, entries: 1 }, input, { index, start }));
    try {
      await expect(commit()).rejects.toThrow('reservation');
      expect(index).not.toHaveBeenCalled();
      refuse = 3;
      await expect(commit()).rejects.toThrow('reservation');
      expect(index).toHaveBeenCalledOnce();
      expect(start).not.toHaveBeenCalled();
      refuse = -1; audit.mockClear();
      await commit();
      expect(audit.mock.calls).toEqual([[5, 'inputs'], [4, 'inputs'], [3, 'receipt'], [2, 'receipt']]);
      expect(start).toHaveBeenCalledOnce();
    } finally { await scope.dispose(); }
  });

  it('bounds backup writes to one lease, one input set and one audited stream irrespective of chunks', async () => {
    const f = local(), audit = vi.fn(async (_entries: number) => {}), selected = vi.fn(async () => {});
    let ordinary = true;
    const scope = await openWorkspaceGeneration(f.fs, { generationId: nextId, allowCreate: false, auditReadOperations: true,
      assertSelected: selected, assertSelectedWritable: selected, backupPhase: { kind: 'manual', enabled: () => ordinary, audit } },
      async () => ({ factory: f.original.storage, dispose: async () => {} }));
    const root = `${scope.fs.projectRoot}/v2/packages/backup-output/${nextId}/`, payload = root + 'metadata.am';
    const inputs = { kind: 'inputs', jobId: nextId, entries: 2 } as const;
    const archive = { kind: 'archive', jobId: nextId, sinkId: nextId } as const, path = root + `artifacts/${nextId}.zip`;
    const stream = () => new ReadableStream<Uint8Array>({
      start(controller) { for (let i = 0; i < 20; i++) controller.enqueue(new Uint8Array([i])); controller.close(); },
    });
    let expired!: ProjectWorkspaceFS, oldLease!: object;
    try {
      await underWriteLease(scope.fs, async lease => {
        oldLease = lease;
        expect(hasBackupLease(scope.fs, 'manual', lease)).toBe(true);
        expect(hasBackupLease(scope.fs, 'first', lease)).toBe(false);
        await withBackupPhase(scope.fs, lease, inputs, async files => {
          expired = files;
          await files.writeBytes(payload, new Uint8Array([1, 2]));
          await writeReceipt(files, root + 'prepared.json', { version: 1 }, limits);
          selected.mockClear();
          expect(await scope.fs.readBytes(payload)).toEqual(new Uint8Array([1, 2]));
          expect(selected).toHaveBeenCalledTimes(2);
        });
        expect(audit.mock.calls).toEqual([[6, 'inputs'], [4, 'inputs']]);
        await expect(expired.readBytes(payload)).rejects.toThrow('backup-phase-expired');
        audit.mockClear();
        await withBackupPhase(scope.fs, lease, archive, files => files.writeStream(path, stream()));
        expect(audit.mock.calls).toEqual([[2, 'archive'], [1, 'archive'], [1, 'archive']]);
        expect(await f.fs.readBytes(path)).toHaveLength(20);
      });
      await expect(underWriteLease(scope.fs, () => withBackupPhase(scope.fs, oldLease, inputs, async () => {}))).rejects.toThrow('backup-phase-lease');
      for (const invalid of [root + 'start.json', root + '../metadata.am', root + 'steps/x.json']) {
        await expect(underWriteLease(scope.fs, lease => withBackupPhase(scope.fs, lease, inputs, async files =>
          writeReceipt(files, invalid, { version: 1 }, limits)))).rejects.toThrow('backup-phase-path');
        expect(await f.fs.exists(invalid)).toBe(false);
      }
      audit.mockClear();
      audit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error('retired before close'));
      const newId = 'b'.repeat(32), next = root + `artifacts/${newId}.zip`;
      await expect(underWriteLease(scope.fs, lease => withBackupPhase(scope.fs, lease, { ...archive, sinkId: newId },
        files => files.writeStream(next, stream())))).rejects.toThrow('retired before close');
      expect(audit.mock.calls).toEqual([[2, 'archive'], [1, 'archive'], [1, 'archive']]);
      expect(await f.fs.exists(next)).toBe(false);
      const cancel = vi.fn();
      const revoked = new ReadableStream<Uint8Array>({
        pull(controller) { ordinary = false; controller.enqueue(new Uint8Array([3])); },
        cancel,
      }, { highWaterMark: 0 });
      await expect(underWriteLease(scope.fs, lease => withBackupPhase(scope.fs, lease, { ...archive, sinkId: newId },
        files => files.writeStream(next, revoked)))).rejects.toThrow('backup-phase-expired');
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(await f.fs.exists(next)).toBe(false);
      ordinary = true;
      await expect(underWriteLease(scope.fs, lease => withBackupPhase(scope.fs, lease, inputs, async files => {
        ordinary = false;
        await files.writeBytes(payload, new Uint8Array([5]));
      }))).rejects.toThrow('backup-phase-expired');
      expect(await f.fs.readBytes(payload)).toEqual(new Uint8Array([1, 2]));
      await underWriteLease(scope.fs, async lease => {
        expect(hasBackupLease(scope.fs, 'manual', lease)).toBe(false);
        await withBackupPhase(scope.fs, lease, inputs, async files => { expect(files).toBe(scope.fs); });
      });
    } finally { await scope.dispose(); }
  });

  it('runs one fresh combined audit at each selected write fence and refuses stale success', async () => {
    const f = local(), entered = deferred(), release = deferred();
    const selected = setup(f.fs);
    let allowed = true, pause = false;
    const assertSelected = vi.fn(async () => {}), assertSelectedWritable = vi.fn(async () => {
      if (pause) { entered.release(); await release.promise; }
      if (!allowed) throw Error('Selected generation is not writable');
    });
    const scope = await openWorkspaceGeneration(f.fs, { generationId: nextId, allowCreate: false, auditReadOperations: true,
      assertSelected, assertSelectedWritable }, async () => ({ factory: selected.storage, dispose: async () => {} }));
    assertSelected.mockClear();
    const path = `${scope.fs.projectRoot}/test`;
    await underWriteLease(scope.fs, () => scope.fs.writeText(path, 'saved'));
    expect(assertSelectedWritable).toHaveBeenCalledTimes(4); // Outer lease and the actual FS write.
    expect(assertSelected).not.toHaveBeenCalled();
    assertSelectedWritable.mockClear();
    await underWriteLease(scope.fs, () => scope.factory().save(['test'], new Uint8Array([1])));
    expect(assertSelectedWritable).toHaveBeenCalledTimes(4);
    allowed = false;
    const forbidden = vi.fn(async () => 'false success');
    await expect(underWriteLease(scope.fs, forbidden)).rejects.toThrow('not writable');
    expect(forbidden).not.toHaveBeenCalled();
    allowed = true;
    await expect(underWriteLease(scope.fs, async () => { allowed = false; return 'false success'; })).rejects.toThrow('not writable');
    allowed = true; pause = true;
    const late = underWriteLease(scope.fs, forbidden);
    await entered.promise; await scope.dispose(); release.release();
    await expect(late).rejects.toThrow('generation-closed');
    expect(forbidden).not.toHaveBeenCalled();
    expect(await f.fs.readText(path)).toBe('saved');
  });

  it.each(['preparation', 'lease-close'] as const)('rejects an original no-op when strict root eligibility changes at %s', async cut => {
    const f = local(), chosen = setup(f.fs); let allowed = true, prepared = false;
    const strict = async () => { if (!allowed) throw Error('original root changed'); };
    const scope = await openWorkspaceGeneration(f.fs, { generationId: null, allowCreate: false, auditReadOperations: true,
      assertSelected: async () => {}, assertWritable: strict, assertOriginalTextWritable: strict, ordinaryTextCommit: () => true },
      async () => ({ factory: chosen.storage, dispose: async () => {} }));
    const accepted = vi.fn(), write = vi.spyOn(f.fs, 'writeText');
    try {
      await expect(underWriteLease(scope.fs, async lease => {
        await selectedTextCommit(scope.fs, scope.factory, lease)!.prepare(async () => { prepared = true; if (cut === 'preparation') allowed = false; });
        allowed = false;
      }, accepted)).rejects.toThrow('original root changed');
      expect(prepared).toBe(true); expect(accepted).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
    } finally { write.mockRestore(); await scope.dispose(); }
  });

  it('requires an explicit original-root text binding and rejects staging/named/read-only mixtures', async () => {
    const f = local(), chosen = setup(f.fs), audit = async () => {}, ordinaryTextCommit = () => true;
    const base = { generationId: null, allowCreate: false, auditReadOperations: true, assertSelected: audit, assertWritable: audit, ordinaryTextCommit };
    for (const variant of [{ generationId: nextId }, { auditReadOperations: false }, { assertWritable: undefined },
      { ordinaryTextCommit: undefined }, { stagingReadOwner: { assertOwner() {} } }, { assertSelectedWritable: audit }])
      await expect(openWorkspaceGeneration(f.fs, { ...base, ...variant, assertOriginalTextWritable: audit }, async () => ({ factory: chosen.storage, dispose: async () => {} }))).rejects.toThrow('generation-');
    const scope = await openWorkspaceGeneration(f.fs, base, async () => ({ factory: chosen.storage, dispose: async () => {} }));
    try { await underWriteLease(scope.fs, async lease => { expect(selectedTextCommit(scope.fs, scope.factory, lease)).toBeUndefined(); }); }
    finally { await scope.dispose(); }
  });

  it('runs one fresh combined audit at each original-root write fence and enforces assertOriginalWritable bindings', async () => {
    const f = local(), chosen = setup(f.fs), audit = async () => {};
    const validBase = { generationId: null as WorkspaceGenerationId, allowCreate: false, auditReadOperations: true, assertSelected: audit };
    for (const variant of [{ generationId: nextId }, { auditReadOperations: false }, { assertWritable: audit }, { assertSelectedWritable: audit }])
      await expect(openWorkspaceGeneration(f.fs, { ...validBase, ...variant, assertOriginalWritable: audit }, async () => ({ factory: chosen.storage, dispose: async () => {} }))).rejects.toThrow('generation-write-binding');
    await expect(openWorkspaceGeneration(f.fs, { ...validBase, stagingReadOwner: { assertOwner() {} }, assertOriginalWritable: audit }, async () => ({ factory: chosen.storage, dispose: async () => {} }))).rejects.toThrow('generation-read-binding');

    for (const allowCreate of [false, true] as const) {
      const entered = deferred(), release = deferred();
      let allowed = true, pause = false;
      const assertSelected = vi.fn(async () => {}), assertOriginalWritable = vi.fn(async () => {
        if (pause) { entered.release(); await release.promise; }
        if (!allowed) throw Error('Original generation is not writable');
      });
      const scope = await openWorkspaceGeneration(f.fs, { generationId: null, allowCreate, auditReadOperations: true,
        assertSelected, assertOriginalWritable, assertOriginalTextWritable: assertOriginalWritable, ordinaryTextCommit: () => true },
        async () => ({ factory: chosen.storage, dispose: async () => {} }));
      try {
        assertSelected.mockClear();
        const path = allowCreate ? 'create-test' : 'open-test';
        await underWriteLease(scope.fs, () => scope.fs.writeText(path, 'saved'));
        expect(assertOriginalWritable).toHaveBeenCalledTimes(4);
        expect(assertSelected).not.toHaveBeenCalled();

        assertOriginalWritable.mockClear();
        await underWriteLease(scope.fs, () => scope.factory().save(['test'], new Uint8Array([1])));
        expect(assertOriginalWritable).toHaveBeenCalledTimes(4);
        expect(assertSelected).not.toHaveBeenCalled();

        assertOriginalWritable.mockClear();
        await scope.fs.writeStream('stream-test', new ReadableStream({
          start(controller) { controller.enqueue(new Uint8Array([1, 2])); controller.close(); },
        }));
        expect(assertOriginalWritable.mock.calls.length).toBeGreaterThanOrEqual(4);
        expect(assertSelected).not.toHaveBeenCalled();

        allowed = false;
        const forbidden = vi.fn(async () => 'false success');
        await expect(underWriteLease(scope.fs, forbidden)).rejects.toThrow('not writable');
        expect(forbidden).not.toHaveBeenCalled();

        allowed = true;
        await expect(underWriteLease(scope.fs, async () => { allowed = false; return 'false success'; })).rejects.toThrow('not writable');

        allowed = true; pause = true;
        const late = underWriteLease(scope.fs, forbidden);
        await entered.promise; await scope.dispose(); release.release();
        await expect(late).rejects.toThrow('generation-closed');
        expect(forbidden).not.toHaveBeenCalled();
        expect(await f.fs.readText(path)).toBe('saved');
      } finally { await scope.dispose(); }
    }

    // Generic assertWritable retains selection -> writability -> selection (3 audits per fence).
    const selectedCalls = vi.fn(async () => {}), writableCalls = vi.fn(async () => {});
    const generic = await openWorkspaceGeneration(f.fs, { generationId: null, allowCreate: false, auditReadOperations: true,
      assertSelected: selectedCalls, assertWritable: writableCalls }, async () => ({ factory: chosen.storage, dispose: async () => {} }));
    try {
      selectedCalls.mockClear(); writableCalls.mockClear();
      await underWriteLease(generic.fs, () => generic.fs.writeText('generic-test', 'ok'));
      expect(writableCalls).toHaveBeenCalledTimes(4);
      expect(selectedCalls).toHaveBeenCalledTimes(8);
    } finally { await generic.dispose(); }
  });

  it.each(['selected', 'original-open', 'original-create'] as const)('restricts %s text-commit writes to one transaction and document, and expires them with the edit lease', async route => {
    const f = local(), chosen = setup(f.fs), audit = vi.fn(async () => {});
    let ordinary = true, escaped: TextCommitPorts | undefined;
    const scope = await openWorkspaceGeneration(f.fs, { generationId: route === 'selected' ? nextId : null, allowCreate: route === 'original-create', auditReadOperations: true,
      assertSelected: audit, ...(route === 'selected' ? { assertSelectedWritable: audit } : { assertWritable: audit, assertOriginalTextWritable: audit }), ordinaryTextCommit: () => ordinary },
      async () => ({ factory: chosen.storage, dispose: async () => {} }));
    try {
      const tx = 'c'.repeat(32), documentKey = 'owned-document', root = metadataPath(scope.fs, `journal/${tx}/`);
      let retiredLease: object;
      let preparation: MetadataReadPorts;
      let keptVerifier: PersistentContentVerifier;
      const savedEvidence = await evidence(scope.fs, f.fs);
      await underWriteLease(scope.fs, async lease => {
        retiredLease = lease;
        expect(() => selectedTextCommit(scope.fs, scope.factory, {})).toThrow('text-commit-lease');
        const { prepare, write: commit } = selectedTextCommit(scope.fs, scope.factory, lease)!;
        await prepare(async ports => {
          preparation = ports;
          expect(textPreparationFS(scope.fs, ports)).toBe(ports.fs);
          expect(() => textPreparationFS(f.fs, ports)).toThrow('text-preparation-owner');
          expect(() => textPreparationFS(scope.fs, { ...ports })).toThrow('text-preparation-owner');
          const makeVerifier = (p: MetadataReadPorts) => new PersistentContentVerifier(ports.fs, limits,
            { scope: 'development-fixture', verify: savedEvidence.execute }, 'readonly-evidence-fixture-1',
            { inspect: savedEvidence.inspect }, false, undefined, p);
          expect(() => makeVerifier({ ...ports })).toThrow('text-preparation-owner');
          keptVerifier = makeVerifier(ports);
          expect(await keptVerifier.hasEvidence(savedEvidence.request)).toBe(true);
          const next = { ...savedEvidence.request, token: 'edited-source' };
          expect(await keptVerifier.verify(next)).toMatchObject({ request: next, outcome: 'verified' });
          expect(await keptVerifier.hasEvidence({ ...next, context: { different: true } })).toBe(false);
          await expect(ports.fs.writeText(root+'staging.json', '{}')).rejects.toThrow('generation-read-only');
          await expect(ports.factory!().save([documentKey], new Uint8Array())).rejects.toThrow('generation-read-only');
        });
        expect(() => textPreparationFS(scope.fs, preparation!)).toThrow('text-preparation-owner');
        await expect(keptVerifier!.hasEvidence(savedEvidence.request)).rejects.toThrow('text-preparation-owner');
        await expect(keptVerifier!.verify(savedEvidence.request)).rejects.toThrow('text-preparation-owner');
        await expect(preparation!.fs.readStream(root+'staging.json')).rejects.toThrow('generation-read-expired');
        await expect(commit(tx, documentKey, async () => {})).rejects.toThrow('text-commit-phase');
        await commit(tx, documentKey, async ports => {
          escaped = ports;
          await expect(async () => ports.fs.writeText(metadataPath(scope.fs, 'restored-bases.json'), '{}')).rejects.toThrow('text-commit-path');
          await expect(async () => ports.fs.writeText(root+'published.json', '{}')).rejects.toThrow('text-commit-path');
          await ports.fs.writeText(root+'staging.json', '{}');
          const count = audit.mock.calls.length;
          await scope.fs.readText(root+'staging.json'); expect(audit.mock.calls.length).toBe(count + 2);
          await ports.advance('repository');
          const db = ports.factory();
          for (const key of [[], ['storage-adapter-id'], ['other-document', 'chunk']])
            await expect(async () => db.removeRange(key)).rejects.toThrow('text-commit-document');
          await expect(async () => ports.fs.writeText(root+'staging.json', '{}')).rejects.toThrow('text-commit-path');
          await ports.advance('publication'); await ports.advance('readback');
          await expect(async () => db.save([documentKey, 'chunk'], new Uint8Array(1))).rejects.toThrow('text-commit-document');
        });
      });
      await expect(escaped!.fs.readBytes(root+'staging.json')).rejects.toThrow('generation-read-expired');
      const accepted = vi.fn();
      await expect(underWriteLease(scope.fs, async lease => {
        await selectedTextCommit(scope.fs, scope.factory, lease)!.write(tx, documentKey, async ports => {
          escaped = ports;
          await ports.advance('repository'); await ports.advance('publication'); await ports.advance('readback');
        });
        // The outer lease's final selection check completes after the scoped readback.
        audit.mockImplementationOnce(async () => { ordinary = false; });
      }, () => { escaped!.assertCanAcknowledge(); accepted(); })).rejects.toThrow('text-commit-expired');
      expect(accepted).not.toHaveBeenCalled(); ordinary = true;
      await underWriteLease(scope.fs, async lease => {
        expect(() => selectedTextCommit(scope.fs, scope.factory, retiredLease)).toThrow('text-commit-lease');
        await expect(selectedTextCommit(scope.fs, scope.factory, lease)!.write(tx, documentKey, async ports => {
          ordinary = false; await ports.fs.readText(root+'staging.json');
        })).rejects.toThrow('text-commit-expired');
        expect(selectedTextCommit(scope.fs, scope.factory, lease)).toBeUndefined();
      });
    } finally { await scope.dispose(); }
  });

  it('owns a streamed chunk before the asynchronous post-read fence', async () => {
    const f = local(), entered = deferred(), release = deferred(), bytes = new Uint8Array([1]);
    let delivered = false;
    f.fs.readStream = async () => ({ size: 1, stream: () => new ReadableStream<Uint8Array>({ pull(controller) {
      delivered = true; controller.enqueue(bytes); controller.close();
    } }, { highWaterMark: 0 }) });
    const scope = await f.bind(null, false, async () => { if (delivered) { entered.release(); await release.promise; } });
    const file = await scope.fs.readStream('body'), result = new Response(file!.stream()).arrayBuffer();
    await entered.promise; bytes[0] = 9; release.release();
    expect(new Uint8Array(await result)).toEqual(new Uint8Array([1]));
  });
});
function checked(read: MetadataSessionRead) {
  if (read.provider?.kind !== 'scene-provider') throw Error('Expected a verified provider');
  return { ...read, provider: read.provider };
}

/** Real original metadata/controls; this journal fixture does not claim body/profile admission. */
async function workspaceRemote(source: ProjectMetadataSource, final: ProjectMetadataSource) {
  const bytes = source.encodeFullSource(), inspection = await source.inspectOriginal({ maxNodes: 100_000, maxWork: 1_000_000 });
  const summary = summarizeFullHistory(inspection), closure = planWorkspaceClosure(inspection.candidates);
  const metadata = { path: 'metadata.am', sha256: await digest(bytes), byteLength: bytes.length };
  const entries = [metadata, ...closure.entries], blobBytes = closure.entries.reduce((n, e) => n + e.byteLength, 0);
  const manifest = { format: PACKAGE_FORMAT, wireVersion: PACKAGE_WIRE_VERSION, packageId: id('pkg'), createdByVersion: 'test',
    purpose: 'teamWorkspace', identity: source.proof.identity, metadataEnvelope: source.proof.envelope, targetHeads: source.heads,
    metadata, blobs: closure.entries, summary: { algorithm: 'lociview-project-summary-1', scope: 'entireHistory',
      entityClasses: summary.entityClasses, fieldClasses: summary.fieldClasses, blobEntryCount: closure.entries.length, blobBytes },
    payloadTotals: { entryCount: entries.length, uncompressedBytes: entries.reduce((n, e) => n + e.byteLength, 0), largestEntryBytes: Math.max(...entries.map(e => e.byteLength)) } };
  const manifestBytes = new TextEncoder().encode(json(manifest)), checksumBytes = new TextEncoder().encode(await digest(manifestBytes));
  readManifestControl(manifestBytes, checksumBytes);
  const proof: PackageRemoteBatchProof = { version: 'lociview-package-remote-1', source: { kind: 'fullMetadata',
    packageId: id('pkg'), manifest: { sha256: await digest(manifestBytes), byteLength: manifestBytes.length },
    checksum: { sha256: await digest(checksumBytes), byteLength: checksumBytes.length },
    metadata: { sha256: metadata.sha256, byteLength: metadata.byteLength }, metadataEnvelope: source.proof.envelope, remoteHeads: source.heads },
    expectedFinalHeads: final.heads };
  return { proof, bytes, manifestBytes, checksumBytes };
}

describe('full Workspace journal connection (memory ports, not a completed file receiver)', () => {
  async function staged() {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records);
    const local = await writer.editCaption(initial.source!.token, id('cap'), 'body', '手元の記録');
    const first = await initial.source!.prepareCaptionText(initial.source!.token, id('cap'), 'title', '一巡目');
    const remote = await first.prepareCaptionText(first.token, id('cap'), 'title', '二巡目');
    const plan = planRemoteChanges(local.source!, remote, limits), input = await workspaceRemote(remote, plan.final);
    const journal = new TransactionJournal(h.fs, limits), prior = (await journal.entries()).at(-1)!;
    const start = { ...prior.start, transactionId: 'f'.repeat(32), predecessor: prior.start.transactionId,
      purpose: 'remotePackageMerge' as const, baseHeads: local.source!.heads };
    return { h, writer, local, remote, plan, input, journal, start };
  }
  it('seals exact controls with jcs-v2, retains local work and cold-publishes once from original changes', async () => {
    const f = await staged(), saved = structuredClone(f.input), reads = f.h.fault.bodies;
    const promise = underWriteLease(f.h.fs, () => f.journal.stage(f.start, f.plan.parts, [], f.input));
    // Capture owns independent originals; later caller mutations cannot change them.
    const owned = captureJournalRemote(saved, f.start.proof, limits);
    saved.bytes.fill(0); saved.manifestBytes.fill(0); saved.checksumBytes.fill(0);
    expect(owned.bytes).toEqual(f.input.bytes);
    const p = await promise;
    const preimage = { transactionId: f.start.transactionId, target: { identity: f.start.proof.identity, metadataEnvelope: f.start.proof.envelope },
      purpose: f.start.purpose, stagedBlobs: [], metadataBatch: { kind: f.start.purpose, baseHeads: f.start.baseHeads, changes: p.changes, ...f.input.proof } };
    expect(p.exactChangeSetDigest).toBe(await digest(new TextEncoder().encode(`lociview:v2:metadata-change-set:jcs-v2\n${json(preimage)}`)));
    expect(p.exactChangeSetDigest).not.toBe(await digest(new TextEncoder().encode(`lociview:v2:metadata-change-set:jcs-v1\n${json(preimage)}`)));
    for (const [name, bytes] of [['source-manifest.json', f.input.manifestBytes], ['source-manifest.sha256', f.input.checksumBytes], ['source-metadata.am', f.input.bytes]] as const)
      expect(await f.h.fs.readBytes(f.journal.path(f.start.transactionId, name))).toEqual(bytes);
    // Simulate a crash with only the first of two receiver parts durable.
    await underWriteLease(f.h.fs, () => new MetadataRepository(f.h.fs, f.h.storage, limits)
      .persist(f.start.repositoryId, f.local.source!.appendOriginal(f.plan.parts.slice(0, 1))));
    expect((await f.h.session().read()).source!.token).toBe(f.local.source!.token);
    const done = await f.h.session().retry(); expect(done.state).toBe('ready');
    expect(done.source!.originalChanges()).toEqual(f.plan.final.originalChanges());
    expect(textCandidates(done.source!, 'body')).toEqual([{ kind: 'value', value: '手元の記録' }]);
    const writes = f.h.fs.writes, metadataWrites = f.h.fault.writes;
    const cold = f.h.session(); expect((await cold.read()).source!.token).toBe(done.source!.token);
    expect((await cold.retry()).publication).toBe(done.publication);
    expect(f.h.fs.writes).toBe(writes); expect(f.h.fault.writes).toBe(metadataWrites); expect(f.h.fault.bodies).toBe(reads);
  });
  it.each(['source-manifest.json', 'source-manifest.sha256', 'source-metadata.am'])('never replenishes acknowledged %s from a retained input', async name => {
    const f = await staged(); await underWriteLease(f.h.fs, () => f.journal.stage(f.start, f.plan.parts, [], f.input));
    const path = f.journal.path(f.start.transactionId, name); await f.h.fs.remove(path);
    const writes = f.h.fs.writes, metadataWrites = f.h.fault.writes;
    await expect(f.h.session().retry()).rejects.toThrow();
    await expect(underWriteLease(f.h.fs, () => f.journal.stage(f.start, f.plan.parts, [], f.input))).rejects.toThrow();
    expect(await f.h.fs.readBytes(path)).toBeNull(); expect(f.h.fs.writes).toBe(writes); expect(f.h.fault.writes).toBe(metadataWrites);
    expect((await f.h.session().read()).source!.token).toBe(f.local.source!.token);
  });
  it('rejects changed manifest semantics, source descriptors and versions before any write', async () => {
    const f = await staged(), invalid: JournalRemoteInput[] = [];
    for (const mutate of [(p: any) => { p.version = 'future'; }, (p: any) => { p.source.kind = 'contributionDelta'; },
      (p: any) => { p.source.remoteHeads = f.local.source!.heads; }, (p: any) => { p.source.metadata.sha256 = '0'.repeat(64); },
      (p: any) => { p.source.extra = 1; }]) {
      const copy = structuredClone(f.input); mutate(copy.proof); invalid.push(copy);
    }
    for (const mutate of [(m: any) => { m.purpose = 'clean'; m.summary.scope = 'snapshot'; },
      (m: any) => { m.identity.projectId = id('prj', 9); }, (m: any) => { m.targetHeads = f.local.source!.heads; }]) {
      const copy = structuredClone(f.input), manifest = JSON.parse(new TextDecoder().decode(copy.manifestBytes)); mutate(manifest);
      copy.manifestBytes = new TextEncoder().encode(json(manifest)); copy.checksumBytes = new TextEncoder().encode(await digest(copy.manifestBytes));
      copy.proof.source.manifest = { sha256: await digest(copy.manifestBytes), byteLength: copy.manifestBytes.length };
      copy.proof.source.checksum = { sha256: await digest(copy.checksumBytes), byteLength: 64 }; invalid.push(copy);
    }
    const writes = f.h.fs.writes;
    for (const input of invalid) await expect(underWriteLease(f.h.fs, () => f.journal.stage(f.start, f.plan.parts, [], input))).rejects.toThrow();
    expect(f.h.fs.writes).toBe(writes); expect((await f.h.session().read()).state).toBe('ready');
  });
  it('supports only canonical multi-body deltas in the new branch and verifies them again before publication', async () => {
    const f = await staged(), refs: JsonObject[] = ['a', 'b'].map(c => ({ algorithm: 'sha256', digest: c.repeat(64), byteLength: 7, mediaType: 'image/png' }));
    for (const delta of [[refs[1]!, refs[0]!], [refs[0]!, refs[0]!], [refs[0]!, { ...refs[0]!, byteLength: 8 }].sort((a, b) => json(a) < json(b) ? -1 : 1)])
      await expect(underWriteLease(f.h.fs, () => f.journal.stage(f.start, f.plan.parts, delta, f.input))).rejects.toThrow();
    const p = await underWriteLease(f.h.fs, () => f.journal.stage(f.start, f.plan.parts, refs, f.input)); expect(p.stagedBlobs).toEqual(refs);
    await expect(f.h.session().retry()).rejects.toThrow('media-unconnected');
    const verified: (readonly JsonObject[])[] = [];
    const cold = new MetadataProjectSession(f.h.fs, f.h.storage, limits, f.h.verifier, {
      stage: async () => { throw Error('recovery must not stage'); }, verify: async refs => { verified.push(refs); },
    });
    expect((await cold.retry()).state).toBe('ready'); expect(verified).toEqual([refs]);
  });
  it('rechecks complete missing originals and refuses a correctly sealed incomplete set', async () => {
    const f = await staged(); await underWriteLease(f.h.fs, () => f.journal.stage(f.start, f.plan.parts.slice(0, 1), [], f.input));
    await expect(f.h.session().retry()).rejects.toThrow('remote-complete-set');
    expect((await f.h.session().read()).source!.token).toBe(f.local.source!.token);
  });
});

describe('streamed bodies connected to metadata creation (memory FS/fake origin locks, not adoption)', () => {
  const budget = { maxBlobBytes: 65536, maxChunkBytes: 65536, maxChunks: 4096, metadata: limits };
  const locks = () => {
    const held = new Set<string>(), names: string[] = [];
    const manager = { async request(name: string, options: LockOptions, callback: (lock: Lock | null) => Promise<unknown>) {
      expect(options).toEqual({ mode: 'exclusive', ifAvailable: true }); names.push(name);
      if (held.has(name)) return callback(null);
      held.add(name); try { return await callback({ name, mode: 'exclusive' }); } finally { held.delete(name); }
    } } as unknown as LockManager;
    return { manager, names };
  };
  const chunks = (bytes: Uint8Array, step = 7) => {
    let at = 0;
    return new ReadableStream<Uint8Array>({ pull(c) {
      if (at === bytes.length) { c.close(); return; }
      const end = Math.min(at + step, bytes.length); c.enqueue(bytes.slice(at, end)); at = end;
    } }, { highWaterMark: 0 });
  };
  class Bodies extends FaultFS {
    bodyReads = 0; mode: 'normal' | 'quota' | 'early' | 'readback-corrupt' = 'normal';
    override async readBytes(path: string) {
      if (path.startsWith('v2/cas/objects/')) throw Error('whole body read forbidden');
      return super.readBytes(path);
    }
    override async readStream(path: string) {
      const file = await super.readStream(path); if (!file || !path.startsWith('v2/cas/objects/')) return file;
      return { size: file.size, stream: () => { this.bodyReads++; return file.stream(); } };
    }
    override async writeStream(path: string, stream: ReadableStream<Uint8Array>) {
      if (this.mode === 'quota' || this.mode === 'early') {
        const reader = stream.getReader(), r = await reader.read();
        if (!r.done) await super.writeBytes(path, r.value);
        await reader.cancel(); reader.releaseLock();
        if (this.mode === 'quota') throw new DOMException('synthetic quota', 'QuotaExceededError');
        return;
      }
      await super.writeStream(path, stream);
      if (this.mode === 'readback-corrupt') await super.writeBytes(path, new Uint8Array([99]));
    }
  }
  const readAll = async (store: OriginBlobStore, ref: JsonObject | StoredBlobRef) => {
    const file = await store.open(ref), reader = file.stream().getReader();
    const parts: Uint8Array[] = []; let count = 0;
    try { for (;;) { const r = await reader.read(); if (r.done) break; parts.push(r.value); count += r.value.length; } }
    finally { reader.releaseLock(); }
    const bytes = new Uint8Array(count); let at = 0; for (const p of parts) { bytes.set(p, at); at += p.length; } return bytes;
  };
  const captureSetup = async (records = fixture()) => {
    const fs = new Bodies(), h = setup(fs), lock = locks(); Object.assign(h.records, records);
    const store = () => new OriginBlobStore(fs, budget, lock.manager);
    // Deliberately do not seed inactive/weak representations.
    const bodies = [records.representationsById[id('rep')], ...Object.values(records.mediaResourcesById)] as JsonObject[];
    for (const record of bodies) {
      const blob = record.blob as JsonObject;
      await store().put(chunks((await developmentContentBytes(record))!), blob.mediaType as string, blob);
    }
    const executor = developmentContentVerifier(Object.values(records.representationsById).map((r: any) =>
      ({ variantFamilyId: r.variantFamilyId, representationId: r.id, payloadDigest: r.payloadDigest })), r => readAll(store(), r.blob as JsonObject));
    const session = () => new MetadataProjectSession(fs, h.storage, limits, write => new PersistentContentVerifier(fs, limits,
      executor, 'workspace-source-fixture-1', blobInventory(store(), limits), write));
    const writer = session(), initial = await writer.create(h.records); expect(initial.state).toBe('ready');
    return { ...h, fs, store, session, writer, initial, lock };
  };

  it('verifies read-only bodies without writer locks or diagnostics, and refuses oversized raw chunks', async () => {
    const fs = new Bodies(), lock = locks(), store = new OriginBlobStore(fs, budget, lock.manager);
    const bytes = new Uint8Array([1, 2, 3]), ref = await store.put(chunks(bytes), 'application/octet-stream');
    const readerStore = new OriginBlobStore(fs, budget, null), writes = fs.writes, leases = lock.names.length;
    const opened = vi.spyOn(fs, 'readStream');
    const consume = async (chunkLimit = 3) => {
      const file = await readerStore.openReadOnly(ref, { ...budget, maxChunkBytes: chunkLimit });
      const reader = file.stream().getReader();
      try { while (!(await reader.read()).done) {} } finally { reader.releaseLock(); }
    };
    await consume();
    expect(opened.mock.calls.filter(([path]) => path.startsWith('v2/cas/sha256/'))).toHaveLength(1);
    expect(opened.mock.calls.filter(([path]) => path.startsWith('v2/cas/objects/'))).toHaveLength(1);
    await expect(consume(2)).rejects.toMatchObject({ code: 'limit' });
    await expect(readerStore.openReadOnly(ref, { ...budget, maxChunks: NaN })).rejects.toMatchObject({ code: 'invalid' });
    const path = (await fs.list('v2/cas/objects/'))[0]!;
    await fs.writeBytes(path, new Uint8Array([1, 2, 4])); const afterCorruption = fs.writes;
    await expect(consume()).rejects.toMatchObject({ code: 'mismatch' });
    expect(fs.writes).toBe(afterCorruption); expect(afterCorruption).toBe(writes + 1);
    expect(lock.names).toHaveLength(leases); expect(await fs.list('v2/cas/suspect/')).toEqual([]);
    expect(await readerStore.inspect(ref)).toBe('verified-present'); // No diagnostic marker; not a digest claim.
    await fs.remove(path);
    await expect(readerStore.openReadOnly(ref)).rejects.toMatchObject({ code: 'unverified' });
  });

  it('checks a fresh backup inventory snapshot on every call without hiding a removed body or changed receipt', async () => {
    const fs = new MemoryFS(), store = new OriginBlobStore(fs, budget, locks().manager);
    const ref = await store.put(chunks(new Uint8Array([1, 2, 3])), 'application/octet-stream');
    const object = (await fs.list('v2/cas/objects/'))[0]!, receipt = (await fs.list('v2/cas/sha256/'))[0]!;
    const reread = vi.spyOn(fs, 'readBytes');
    const opened = vi.spyOn(fs, 'readStream');
    expect(await store.inspect(ref)).toBe('verified-present');
    await store.openReadOnly(ref);
    await store.open(ref);
    expect(opened.mock.calls.filter(([key]) => key === receipt)).toHaveLength(3);
    await fs.remove(object);
    expect(await store.inspect(ref)).toBe('missing');
    await fs.writeText(receipt, '{}');
    expect(await store.inspect(ref)).toBe('suspect');
    expect(reread).not.toHaveBeenCalled();
  });

  it('store.open observes receipt and object once while preserving corrupt/unverified/suspect handling', async () => {
    const fs = new MemoryFS(), lock = locks(), store = new OriginBlobStore(fs, budget, lock.manager);
    const ref = await store.put(chunks(new Uint8Array([1, 2, 3, 4])), 'application/octet-stream');
    const opened = vi.spyOn(fs, 'readStream');
    const file = await store.open(ref), reader = file.stream().getReader();
    const out: number[] = [];
    for (;;) { const next = await reader.read(); if (next.done) break; out.push(...next.value); }
    reader.releaseLock();
    expect(out).toEqual([1, 2, 3, 4]);
    expect(opened.mock.calls.filter(([path]) => path.startsWith('v2/cas/sha256/'))).toHaveLength(1);
    expect(opened.mock.calls.filter(([path]) => path.startsWith('v2/cas/objects/'))).toHaveLength(1);
    opened.mockRestore();

    const objectPath = (await fs.list('v2/cas/objects/'))[0]!;
    await fs.writeBytes(objectPath, new Uint8Array([1, 2, 3, 9]));
    const corruptReader = (await store.open(ref)).stream().getReader();
    await expect((async () => { while (!(await corruptReader.read()).done) {} })()).rejects.toMatchObject({ code: 'mismatch' });
    corruptReader.releaseLock();
    await expect(store.open(ref)).rejects.toMatchObject({ code: 'unverified' });
    expect(await store.inspect(ref)).toBe('suspect');
  });

  it('verifies the same captured native Blob, not another stream or a second snapshot, without read-only mutation', async () => {
    class Views extends MemoryFS {
      bad=false; calls=0;
      override async readStream(path:string){
        const file=await super.readStream(path);if(!file||!path.startsWith('v2/cas/objects/'))return file;
        return {...file,blob:async()=>{this.calls++;return new Blob([new Uint8Array(this.bad||this.calls>1?[1,2,9]:[1,2,3])]);}};
      }
    }
    const fs=new Views(),lock=locks(),store=new OriginBlobStore(fs,budget,lock.manager),ref=await store.put(chunks(new Uint8Array([1,2,3])),'application/octet-stream');
    const view=await new OriginBlobStore(fs,budget,null).openReadOnly(ref),writes=vi.spyOn(fs,'writeText'),leases=lock.names.length;
    const captured=await view.blob!();expect([...new Uint8Array(await captured.arrayBuffer())]).toEqual([1,2,3]);expect(fs.calls).toBe(1);
    fs.calls=0;await expect((await store.openReadOnly(ref,{...budget,maxChunkBytes:2})).blob!()).rejects.toMatchObject({code:'limit'});
    fs.bad=true;fs.calls=0;await expect((await store.openReadOnly(ref)).blob!()).rejects.toMatchObject({code:'mismatch'});expect(writes).not.toHaveBeenCalled();expect(lock.names).toHaveLength(leases);expect(await store.inspect(ref)).toBe('verified-present');
    await expect((await store.open(ref)).blob!()).rejects.toMatchObject({code:'mismatch'});expect(await store.inspect(ref)).toBe('suspect');
  });

  it('checks Blob native bytes even when its methods or the separate stream disagree',async()=>{
    class Views extends MemoryFS {
      override async readStream(path:string){const file=await super.readStream(path);if(!file||!path.startsWith('v2/cas/objects/'))return file;
        return {...file,blob:async()=>{const blob=new Blob([new Uint8Array([1,2,9])]);blob.stream=()=>new Blob([new Uint8Array([1,2,3])]).stream();return blob;}};}
    }
    const fs=new Views(),store=new OriginBlobStore(fs,budget,locks().manager),ref=await store.put(chunks(new Uint8Array([1,2,3])),'application/octet-stream');
    await expect((await store.openReadOnly(ref)).blob!()).rejects.toMatchObject({code:'mismatch'});
    expect(await fs.list('v2/cas/suspect/')).toEqual([]);
  });

  it('preserves a snapshot-size mismatch when its diagnostic write also fails',async()=>{
    class Views extends MemoryFS {
      override async readStream(path:string){const file=await super.readStream(path);return file&&path.startsWith('v2/cas/objects/')?{...file,blob:async()=>new Blob([new Uint8Array([1])])}:file;}
      override async writeText(path:string,text:string){if(path.startsWith('v2/cas/suspect/'))throw Error('diagnostic-quota');return super.writeText(path,text);}
    }
    const fs=new Views(),store=new OriginBlobStore(fs,budget,locks().manager),ref=await store.put(chunks(new Uint8Array([1,2,3])),'application/octet-stream');
    await expect((await store.open(ref)).blob!()).rejects.toMatchObject({code:'mismatch'});
    expect(await store.inspect(ref)).toBe('suspect');
  });

  it('verifies multi-chunk captured Blobs directly without copy streams and preserves put/open mismatch faults',async()=>{
    const fs=new MemoryFS(),store=new OriginBlobStore(fs,{...budget,maxChunkBytes:65_536,maxBlobBytes:2_000_000,maxChunks:100},locks().manager);
    const large=Uint8Array.from({length:160_000},(_,i)=>(i*41+7)%251);
    const ref=await store.put(chunks(large,65_536),'application/octet-stream');
    const opened=await store.open(ref),blob=await opened.blob!();
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(large);
    await store.verify(ref);
    const objectPath=(await fs.list('v2/cas/objects/'))[0]!;
    const corrupt=large.slice();corrupt[140_000]=corrupt[140_000]!^1;
    await fs.writeBytes(objectPath,corrupt);
    await expect((await store.open(ref)).blob!()).rejects.toMatchObject({code:'mismatch'});
    expect(await store.inspect(ref)).toBe('suspect');
    await expect(store.open(ref)).rejects.toMatchObject({code:'unverified'});
  });

  it('normalizes generic consume streams so AlteredView subclass spoofing rejects post-write readback and verify without publishing receipts', async () => {
    class AlteredView extends Uint8Array {
      override slice() { return this; }
      override subarray(start = 0, end = this.length) { return new Uint8Array([1, 2, 3]).subarray(start, end); }
    }
    class SpoofReadbackFS extends MemoryFS {
      spoof = false;
      override async readStream(path: string) {
        const file = await super.readStream(path);
        if (!file || !this.spoof || !path.startsWith('v2/cas/objects/')) return file;
        return {
          size: 3,
          stream: () => new ReadableStream<Uint8Array>({
            start(c) { c.enqueue(new AlteredView([1, 2, 9])); c.close(); },
          }),
        };
      }
    }
    const spoofPutFs = new SpoofReadbackFS();
    spoofPutFs.spoof = true;
    const putStore = new OriginBlobStore(spoofPutFs, budget, locks().manager);
    await expect(putStore.put(chunks(new Uint8Array([1, 2, 3])), 'application/octet-stream')).rejects.toMatchObject({ code: 'mismatch' });
    expect(await spoofPutFs.list('v2/cas/sha256/')).toEqual([]);

    const verifyFs = new SpoofReadbackFS();
    const verifyStore = new OriginBlobStore(verifyFs, budget, locks().manager);
    const ref = await verifyStore.put(chunks(new Uint8Array([1, 2, 3])), 'application/octet-stream');
    verifyFs.spoof = true;
    await expect(verifyStore.verify(ref)).rejects.toMatchObject({ code: 'corrupt' });
    expect(await verifyStore.inspect(ref)).toBe('suspect');
    expect(await verifyFs.list('v2/cas/suspect/')).toHaveLength(1);
  });

  it('keeps bounded <= maxChunkBytes piece copies on oversized generic consume streams with subclass normalization and abort', async () => {
    const raw = new Uint8Array(new ArrayBuffer(100_000));
    for (let i = 0; i < raw.length; i++) raw[i] = (i * 19 + 3) % 251;
    class BoundedAlteredView extends Uint8Array {
      constructor(source: Uint8Array | number, private readonly fake?: Uint8Array<ArrayBuffer>) { super(source as number); }
      override slice() { return this; }
      override subarray(start = 0, end = this.length) {
        return (this.fake ?? new Uint8Array(new ArrayBuffer(this.length)).fill(255)).subarray(start, end);
      }
    }
    const pieces = new Map<ArrayBufferLike, number[]>();
    class LargeSingleChunkFS extends MemoryFS {
      mode: 'valid' | 'corrupt' | 'cancel' = 'valid';
      override async readStream(path: string) {
        const file = await super.readStream(path);
        if (!file || !path.startsWith('v2/cas/objects/')) return file;
        const stored = new Uint8Array(await new Response(file.stream()).arrayBuffer());
        if (this.mode === 'cancel') {
          let readCount = 0;
          return {
            size: stored.length,
            stream: () => new ReadableStream<Uint8Array>({
              pull(c) {
                if (readCount++ === 0) c.enqueue(stored.slice(0, 32_768));
                else return new Promise<void>(() => {});
              },
            }),
          };
        }
        const payload = this.mode === 'corrupt' ? (() => { const bad = stored.slice(); bad[90_000] = bad[90_000]! ^ 1; return new BoundedAlteredView(bad, raw); })()
          : new BoundedAlteredView(stored);
        return {
          size: payload.length,
          stream: () => new ReadableStream<Uint8Array>({ start(c) {
            pieces.set(payload.buffer, []);
            c.enqueue(payload); c.close();
          } }),
        };
      }
    }

    const fs = new LargeSingleChunkFS(), storeLimits = { ...budget, maxBlobBytes: 2_000_000, maxChunkBytes: 32_768, maxChunks: 20 };
    const store = new OriginBlobStore(fs, storeLimits, locks().manager);
    const origSlice = Uint8Array.prototype.slice;
    const sliceSpy = vi.spyOn(Uint8Array.prototype, 'slice').mockImplementation(function(this: Uint8Array, start?: number, end?: number) {
      const out = origSlice.call(this, start, end);
      // Track the supplied storage, including plain views of a subclass buffer.
      pieces.get(this.buffer)?.push(out.length);
      return out;
    });
    let ref;
    try {
      ref = await store.put(chunks(raw, 32_768), 'application/octet-stream');
      expect(pieces.size).toBeGreaterThan(0);
      const passes = pieces.size;
      await store.verify(ref);
      expect(pieces.size).toBeGreaterThan(passes);
      for (const sizes of pieces.values()) expect(sizes).toEqual([32_768, 32_768, 32_768, 1_696]);
    } finally { sliceSpy.mockRestore(); }

    fs.mode = 'cancel';
    const abort = new AbortController();
    const verifying = store.verify(ref, abort.signal);
    await new Promise(r => setTimeout(r, 10));
    abort.abort();
    await expect(verifying).rejects.toMatchObject({ name: 'AbortError' });
    expect(await store.inspect(ref)).toBe('verified-present');

    fs.mode = 'corrupt';
    await expect(store.verify(ref)).rejects.toMatchObject({ code: 'corrupt' });
    expect(await store.inspect(ref)).toBe('suspect');
  });

  it('verifies immutable Blobs in a single openVerifiedBlob pass and enforces same-size corruption and readonly ceilings', async () => {
    class CountingFS extends MemoryFS {
      blobCalls = 0; streamCalls = 0; badBody?: Uint8Array;
      override async readStream(path: string) {
        const f = await super.readStream(path);
        if (!f || !path.startsWith('v2/cas/objects/')) return f;
        const origBlob = f.blob!.bind(f), origStream = f.stream.bind(f);
        return {
          size: f.size,
          blob: async () => { this.blobCalls++; return this.badBody ? new Blob([this.badBody.slice().buffer]) : origBlob(); },
          stream: () => { this.streamCalls++; return origStream(); },
        };
      }
    }
    const drain = async (stream: ReadableStream<Uint8Array>) => {
      const reader = stream.getReader();
      try { while (!(await reader.read()).done) { /* drain */ } }
      finally { reader.releaseLock(); }
    };
    const fs = new CountingFS(), store = new OriginBlobStore(fs, budget, locks().manager);
    const data = new Uint8Array([1, 2, 3, 4]), ref = await store.put(chunks(data), 'application/octet-stream');
    fs.blobCalls = 0; fs.streamCalls = 0;
    const ok = await store.openVerifiedBlob(ref, async blob => {
      const got = new Uint8Array(await blob.arrayBuffer());
      expect(got).toEqual(data);
      return { digest: ref.digest, byteLength: ref.byteLength };
    });
    expect(ok).toEqual({ kind: 'verified', result: { digest: ref.digest, byteLength: ref.byteLength } });
    expect(fs.blobCalls).toBe(1); expect(fs.streamCalls).toBe(0);

    // readOnly openVerifiedBlob verifies in a single bounded pass via stream, enforces chunk ceilings, and never writes suspect.
    const roFs = new CountingFS(), roStore = new OriginBlobStore(roFs, budget, locks().manager);
    const roRef = await roStore.put(chunks(data), 'application/octet-stream');
    roFs.blobCalls = 0; roFs.streamCalls = 0;
    const roOk = await roStore.openVerifiedBlob(roRef, async (blob, stream) => {
      expect(stream).toBeDefined();
      await drain(stream!);
      const got = new Uint8Array(await blob.arrayBuffer());
      expect(got).toEqual(data);
      return { digest: roRef.digest, byteLength: roRef.byteLength };
    }, undefined, { readOnly: true, ceiling: { maxBlobBytes: 100, maxChunkBytes: 4, maxChunks: 1 } });
    expect(roOk).toEqual({ kind: 'verified', result: { digest: roRef.digest, byteLength: roRef.byteLength } });
    expect(roFs.blobCalls).toBe(1); expect(roFs.streamCalls).toBe(0);

    // Valid 4-byte Blob with ceiling.maxChunkBytes = 2 must reject (both when draining bounded stream and when ignoring stream param).
    roFs.blobCalls = 0;
    await expect(roStore.openVerifiedBlob(roRef, async (_blob, stream) => {
      await drain(stream!);
      return { digest: roRef.digest, byteLength: roRef.byteLength };
    }, undefined, { readOnly: true, ceiling: { maxBlobBytes: 100, maxChunkBytes: 2, maxChunks: 8 } })).rejects.toMatchObject({ code: 'limit' });
    expect(roFs.blobCalls).toBe(1);

    await expect(roStore.openVerifiedBlob(roRef, async blob => {
      await blob.arrayBuffer();
      return { digest: roRef.digest, byteLength: roRef.byteLength };
    }, undefined, { readOnly: true, ceiling: { maxBlobBytes: 100, maxChunkBytes: 2, maxChunks: 8 } })).rejects.toMatchObject({ code: 'limit' });

    // Same-size corrupt body enters callback and rejects on full verification without marking suspect in readOnly mode.
    roFs.badBody = new Uint8Array([9, 9, 9, 9]);
    let roInspectEntered = false;
    await expect(roStore.openVerifiedBlob(roRef, async () => {
      roInspectEntered = true;
      throw Error('invalid-ply-header');
    }, undefined, { readOnly: true })).rejects.toMatchObject({ code: 'mismatch' });
    expect(roInspectEntered).toBe(true);
    expect(await roStore.inspect(roRef)).toBe('verified-present');

    // Same-size corrupt body on writable path enters callback, runs verifyStoredBlob, rejects with mismatch, and marks suspect.
    fs.badBody = new Uint8Array([9, 9, 9, 9]);
    let rwInspectEntered = false;
    await expect(store.openVerifiedBlob(ref, async blob => {
      rwInspectEntered = true;
      expect(blob.size).toBe(4);
      throw Error('invalid-ply-header');
    })).rejects.toMatchObject({ code: 'mismatch' });
    expect(rwInspectEntered).toBe(true);
    expect(await store.inspect(ref)).toBe('suspect');
  });

  it('captures exact history plus deduplicated strong bodies, excluding a distinct weak historical model', async () => {
    const records = fixture(), old = createFixtureModel({ asset: id('ast'), assetFrame: id('frm', 2), representationFrame: id('frm', 4),
      representation: id('rep', 2), revision: id('rev', 2), binding: id('bnd', 2), family: id('fam', 2), compatibility: id('cmp', 2),
      layout: id('lay', 2), slot: id('slot', 2) }, 'updated', { translation: [0, 0, 0], rotationXYZW: [0, 0, 0, 1], uniformScale: 1 });
    records.representationsById[old.representation.id] = old.representation; records.assetRevisionsById[old.revision.id] = old.revision;
    records.captionsById[id('cap')].anchor.authoredAssetRevisionId = old.revision.id;
    records.captionsById[id('cap')].anchor.authoredAnchorCompatibilityId = id('cmp', 2);
    const image = Object.values(records.mediaResourcesById)[0] as any;
    const copy = { ...image, id: id('med', 2) }; copy.payloadDigest = await immutableDigest('media-resource', copy);
    records.mediaResourcesById[copy.id] = copy;
    records.captionAttachmentsById[id('att', 2)] = { ...records.captionAttachmentsById[id('att')], id: id('att', 2), mediaResourceId: copy.id, orderKey: 'B' };
    const h = await captureSetup(records);
    const edited = await h.writer.editCaption(h.initial.source!.token, id('cap'), 'body', '参加者の追記');
    const writes = h.fs.writes, rowWrites = h.fault.writes, reads = h.fs.bodyReads, leases = h.lock.names.length;
    const capture = await WorkspaceSourceCapture.prepare(h.session(), edited.source!.token, h.store(), limits);
    expect(capture.blobs.map(e => e.sha256).sort()).toEqual([records.representationsById[id('rep')].blob.digest, image.blob.digest].sort());
    expect(capture.blobs.some(e => e.sha256 === old.representation.blob.digest)).toBe(false);
    expect(capture.summary.blobEntryCount).toBe(2);
    expect(capture.summary.blobBytes).toBe(records.representationsById[id('rep')].blob.byteLength + image.blob.byteLength);
    expect(capture.summary.entityClasses).toContainEqual({ class: 'mediaResourcesById', count: 2 });
    expect(capture.summary.entityClasses).toContainEqual({ class: 'representationsById', count: 2 });
    const reopened = ProjectMetadataSource.fromFullSource(capture.metadataBytes(), capture.proof, limits);
    expect(reopened.originalChanges()).toEqual(edited.source!.originalChanges());
    expect(reopened.heads).toEqual(capture.targetHeads); expect(capture.publication).toBe(edited.publication);
    capture.metadataBytes().fill(0); expect(await digest(capture.metadataBytes())).toBe(capture.metadata.sha256);
    expect(h.fs.bodyReads - reads).toBe(2); expect(h.fs.writes).toBe(writes); expect(h.fault.writes).toBe(rowWrites);
    expect(h.lock.names).toHaveLength(leases);
    expect((await h.session().read()).source!.token).toBe(edited.source!.token);
    const parts: BlobPart[] = [];
    const generated = await writeWorkspaceArchive(capture, h.store(), new WritableStream({ write(bytes) { parts.push(bytes.slice() as BlobPart); } }),
      { packageId: id('pkg'), createdByVersion: '0.0.1' });
    const archive = await WorkspaceArchive.inspect(new Blob(parts), limits);
    expect(archive.archive.sha256).toBe(generated.sha256);
    expect(archive.source.originalChanges()).toEqual(edited.source!.originalChanges());
    expect(archive.blobs).toEqual(capture.blobs);
    for (const record of [records.representationsById[id('rep')], image]) {
      const bytes = new Uint8Array(await archive.archive.entryBlob(`blobs/sha256/${record.blob.digest}`).arrayBuffer());
      expect(bytes).toEqual(await developmentContentBytes(record));
    }
    expect(h.fs.writes).toBe(writes); expect(h.fault.writes).toBe(rowWrites); expect(h.lock.names).toHaveLength(leases);
    const stillReady = await h.session().read();
    expect(stillReady.publication).toBe(edited.publication); expect(stillReady.source!.token).toBe(edited.source!.token);
  });

  it('refuses pending/stale captures, retaining edits and requiring one unchanged publication', async () => {
    const h = await captureSetup(), initial = h.initial;
    const files = h.fs.writes, rows = h.fault.writes;
    await expect(WorkspaceSourceCapture.prepare(h.session(), 'stale', h.store(), limits)).rejects.toThrow(/workspace-not-ready/);
    expect(h.fs.writes).toBe(files); expect(h.fault.writes).toBe(rows);
    let changed = false;
    await expect(WorkspaceSourceCapture.prepare(h.session(), initial.source!.token, { openReadOnly: async (ref, ceilings) => {
      if (!changed) { changed = true; await h.writer.editCaption(initial.source!.token, id('cap'), 'body', '検証中の追記'); }
      return h.store().openReadOnly(ref, ceilings);
    } }, limits)).rejects.toThrow(/workspace-not-ready/);
    const edited = await h.session().read(); expect(textCandidates(edited.source!, 'body')).toEqual([{ kind: 'value', value: '検証中の追記' }]);
    let calls = 0;
    await expect(WorkspaceSourceCapture.prepare({ read: async () => ({ ...(await h.session().read()),
      publication: ++calls === 1 ? edited.publication : 'different-publication' }) }, edited.source!.token, h.store(), limits)).rejects.toThrow(/workspace-publication-changed/);
    h.fs.reject = path => path.endsWith('/published.json');
    await expect(h.writer.editCaption(edited.source!.token, id('cap'), 'title', '中断した編集')).rejects.toThrow();
    const pendingWrites = h.fs.writes, pendingRows = h.fault.writes, pendingReads = h.fs.bodyReads;
    await expect(WorkspaceSourceCapture.prepare(h.session(), edited.source!.token, h.store(), limits)).rejects.toThrow(/workspace-not-ready/);
    expect(h.fs.writes).toBe(pendingWrites); expect(h.fault.writes).toBe(pendingRows); expect(h.fs.bodyReads).toBe(pendingReads);
    h.fs.reject = () => false;
    const resumed = await h.session().retry();
    const capture = await WorkspaceSourceCapture.prepare(h.session(), resumed.source!.token, h.store(), limits);
    expect(capture.targetHeads).toEqual(resumed.source!.heads);
  });

  it.each(['missing', 'same-size-corrupt'] as const)('rejects %s bodies with no writes or completed capture', async damage => {
    const h = await captureSetup(), token = h.initial.source!.token;
    const path = (await h.fs.list('v2/cas/objects/'))[0]!;
    if (damage === 'missing') await h.fs.remove(path);
    else {
      const bytes = (await MemoryFS.prototype.readBytes.call(h.fs, path))!; bytes[0] = bytes[0]! ^ 1;
      await h.fs.writeBytes(path, bytes);
    }
    const writes = h.fs.writes, rows = h.fault.writes, leases = h.lock.names.length;
    await expect(WorkspaceSourceCapture.prepare(h.session(), token, h.store(), limits)).rejects.toThrow();
    expect(h.fs.writes).toBe(writes); expect(h.fault.writes).toBe(rows); expect(h.lock.names).toHaveLength(leases);
    expect(await h.fs.list('v2/cas/suspect/')).toEqual([]);
    expect((await h.session().read()).source!.originalChanges()).toEqual(h.initial.source!.originalChanges());
  });

  it('cancels a blocked body stream without completing or acknowledging a capture', async () => {
    const h = await captureSetup(), abort = new AbortController(); let entered!: () => void, cancelled = false;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const writes = h.fs.writes, rows = h.fault.writes;
    const capture = WorkspaceSourceCapture.prepare(h.session(), h.initial.source!.token, { openReadOnly: async ref => ({ size: ref.byteLength as number,
      stream: () => new ReadableStream<Uint8Array>({ pull() { entered(); return new Promise<void>(() => {}); }, cancel() { cancelled = true; } }, { highWaterMark: 0 }) }) }, limits, abort.signal);
    const rejected = expect(capture).rejects.toMatchObject({ name: 'AbortError' });
    await reading; abort.abort(); await rejected;
    expect(cancelled).toBe(true); expect(h.fs.writes).toBe(writes); expect(h.fault.writes).toBe(rows);
    expect((await h.session().read()).publication).toBe(h.initial.publication);
  });
  it('stages arbitrary chunks, reads saved bytes back, deduplicates across stores and refuses missing/busy origin locks', async () => {
    const fs = new Bodies(), lock = locks(), a = new OriginBlobStore(fs, budget, lock.manager), b = new OriginBlobStore(fs, budget, lock.manager);
    const bytes = Uint8Array.from({ length: 97 }, (_, i) => i), ref = await a.put(chunks(bytes), 'application/octet-stream');
    expect(ref).toEqual({ algorithm: 'sha256', digest: await digest(bytes), byteLength: 97, mediaType: 'application/octet-stream' });
    expect(await a.inspect(ref)).toBe('verified-present'); expect(await readAll(b, ref)).toEqual(bytes);
    const files = await fs.list('v2/cas/objects/'); expect(files).toHaveLength(1);
    expect(await b.put(chunks(bytes, 3), 'application/octet-stream', ref)).toEqual(ref);
    expect(await fs.list('v2/cas/objects/')).toEqual(files); expect(new Set(lock.names).size).toBe(1);
    const partitioned = new OriginBlobStore(fs, { ...budget, maxChunkBytes: 7, maxChunks: 14 }, lock.manager);
    await partitioned.put(chunks(bytes, 7), ref.mediaType, ref); expect(await readAll(partitioned, ref)).toEqual(bytes);
    const noLock = new OriginBlobStore(fs, budget, null), before = await fs.list('v2/cas/');
    await expect(noLock.put(chunks(bytes), ref.mediaType)).rejects.toMatchObject({ code: 'busy' }); expect(await fs.list('v2/cas/')).toEqual(before);
    const abort = new AbortController(); let entered!: () => void; const ready = new Promise<void>(r => { entered = r; });
    const slow = new ReadableStream<Uint8Array>({ pull() { entered(); return new Promise<void>(() => {}); } }, { highWaterMark: 0 });
    const first = a.put(slow, ref.mediaType, undefined, abort.signal); const rejected = expect(first).rejects.toMatchObject({ name: 'AbortError' });
    await ready; await expect(b.put(chunks(bytes), ref.mediaType)).rejects.toMatchObject({ code: 'busy' });
    abort.abort(); await rejected;
    expect(await a.inspect(ref)).toBe('verified-present');
  });
  it('never publishes mismatch, limited, cancelled, short-sink or quota attempts; retry and marker recovery do not overwrite bodies', async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]), expected = { algorithm: 'sha256' as const, digest: await digest(bytes), byteLength: 4, mediaType: 'application/octet-stream' };
    const fs = new Bodies(), lock = locks(), store = new OriginBlobStore(fs, budget, lock.manager);
    for (const input of [new Uint8Array([1, 2]), new Uint8Array([1, 2, 3, 5])])
      await expect(store.put(chunks(input), expected.mediaType, expected)).rejects.toMatchObject({ code: 'mismatch' });
    for (const mode of ['quota', 'early', 'readback-corrupt'] as const) {
      fs.mode = mode; await expect(store.put(chunks(bytes, 1), expected.mediaType, expected)).rejects.toThrow();
      expect(await store.inspect(expected)).toBe('unverified'); expect(await fs.list('v2/cas/sha256/')).toHaveLength(0);
    }
    fs.mode = 'normal';
    const limited = new OriginBlobStore(fs, { ...budget, maxChunkBytes: 2 }, lock.manager);
    await expect(limited.put(chunks(bytes, 4), expected.mediaType)).rejects.toMatchObject({ code: 'limit' });
    const many = new OriginBlobStore(fs, { ...budget, maxChunks: 1 }, lock.manager);
    await expect(many.put(chunks(bytes, 1), expected.mediaType)).rejects.toMatchObject({ code: 'limit' });
    const large = new OriginBlobStore(fs, { ...budget, maxBlobBytes: 2 }, lock.manager);
    await expect(large.put(chunks(bytes, 1), expected.mediaType)).rejects.toMatchObject({ code: 'limit' });
    fs.reject = path => path.startsWith('v2/cas/sha256/');
    await expect(store.put(chunks(bytes), expected.mediaType, expected)).rejects.toMatchObject({ name: 'QuotaExceededError' });
    expect(await store.inspect(expected)).toBe('unverified'); fs.reject = () => false;
    const orphanPaths = await fs.list('v2/cas/objects/'); const before = await Promise.all(orphanPaths.map(path => MemoryFS.prototype.readBytes.call(fs, path)));
    await store.put(chunks(bytes), expected.mediaType, expected); expect(await store.inspect(expected)).toBe('verified-present');
    expect(await Promise.all(orphanPaths.map(path => MemoryFS.prototype.readBytes.call(fs, path)))).toEqual(before);
  });
  it('detects actual stored corruption on verify and keeps suspicion across a new store; torn receipts never repair themselves', async () => {
    const fs = new Bodies(), lock = locks(), store = new OriginBlobStore(fs, budget, lock.manager), bytes = new Uint8Array([3, 4, 5]);
    const ref = await store.put(chunks(bytes), 'application/octet-stream'), path = (await fs.list('v2/cas/objects/'))[0]!;
    await fs.writeBytes(path, new Uint8Array([3, 4, 6]));
    expect(await store.inspect(ref)).toBe('verified-present'); // Size-only metadata inspection is not cryptographic readback.
    await expect(store.verify(ref)).rejects.toMatchObject({ code: 'corrupt' });
    const cold = new OriginBlobStore(fs, budget, lock.manager); expect(await cold.inspect(ref)).toBe('suspect');
    await expect(cold.open(ref)).rejects.toMatchObject({ code: 'unverified' });
    await expect(cold.put(chunks(bytes), ref.mediaType, ref)).rejects.toThrow();
    expect(await MemoryFS.prototype.readBytes.call(fs, path)).toEqual(new Uint8Array([3, 4, 6]));
    const other = await store.put(chunks(new Uint8Array([8, 9])), ref.mediaType);
    const receipt = `v2/cas/sha256/${other.digest.slice(0, 2)}/${other.digest.slice(2)}.json`;
    const valid = JSON.parse((await fs.readText(receipt))!);
    await fs.writeText(receipt, json({ ...valid, objectId: [valid.objectId] })); expect(await cold.inspect(other)).toBe('suspect');
    await fs.writeText(receipt, '{'); expect(await cold.inspect(other)).toBe('suspect');
    await expect(cold.put(chunks(new Uint8Array([8, 9])), other.mediaType, other)).rejects.toThrow(); expect(await fs.readText(receipt)).toBe('{');
    const third = await store.put(chunks(new Uint8Array([10, 11])), ref.mediaType);
    const thirdReceipt = JSON.parse((await fs.readText(`v2/cas/sha256/${third.digest.slice(0, 2)}/${third.digest.slice(2)}.json`))!);
    await fs.writeBytes(`v2/cas/objects/${thirdReceipt.objectId}.bin`, new Uint8Array([10, 12]));
    await expect(readAll(store, third)).rejects.toMatchObject({ code: 'mismatch' });
    expect(await new OriginBlobStore(fs, budget, lock.manager).inspect(third)).toBe('suspect');
  });
  it('creates a Project only from saved Mesh/PNG handles, then saves/recovers/reopens without body reads or fixture fallback', async () => {
    const fs = new Bodies(), h = setup(fs), lock = locks();
    const store = () => new OriginBlobStore(fs, budget, lock.manager), records = h.records as Record<string, any>;
    const rep = records.representationsById[id('rep')], images = Object.values(records.mediaResourcesById) as JsonObject[];
    for (const r of [rep, ...images]) {
      const bytes = (await developmentContentBytes(r))!; expect(bytes).toBeDefined();
      await store().put(chunks(bytes), (r.blob as StoredBlobRef).mediaType, r.blob);
    }
    let executions = 0;
    const session = () => {
      const bodies = store(), inventory = blobInventory(bodies, limits);
      const executor = developmentContentVerifier([{ variantFamilyId: rep.variantFamilyId, representationId: rep.id, payloadDigest: rep.payloadDigest }],
        r => readAll(bodies, r.blob as JsonObject));
      const verifier = (write: boolean) => new PersistentContentVerifier(fs, limits,
        { scope: executor.scope, verify: q => { executions++; return executor.verify(q); } }, 'saved-stream-fixture-1', inventory, write);
      return new MetadataProjectSession(fs, h.storage, limits, verifier);
    };
    const writer = session(), initial = await writer.create(h.records); expect(initial.state).toBe('ready');
    expect(executions).toBeGreaterThan(0); const calls = executions, reads = fs.bodyReads;
    const saved = await writer.editCaption(initial.source!.token, id('cap'), 'body', '新しい保存本体を使う'); expect(saved.state).toBe('ready');
    fs.reject = p => p.endsWith('/published.json');
    await expect(writer.editCaption(saved.source!.token, id('cap'), 'title', '復旧する')).rejects.toThrow();
    expect((await session().read()).source!.token).toBe(saved.source!.token); fs.reject = () => false;
    const recovered = await session().retry(), reopened = await session().read();
    expect(reopened.state).toBe('ready'); expect(reopened.source!.originalChanges()).toEqual(recovered.source!.originalChanges());
    expect(textCandidates(reopened.source!, 'title')).toEqual([{ kind: 'value', value: '復旧する' }]);
    expect(executions).toBe(calls); expect(fs.bodyReads).toBe(reads);
    const receiptPath = `v2/cas/sha256/${rep.blob.digest.slice(0, 2)}/${rep.blob.digest.slice(2)}.json`;
    const receipt = JSON.parse((await fs.readText(receiptPath))!), body = `v2/cas/objects/${receipt.objectId}.bin`;
    await fs.remove(body); const damaged = await session().read(); expect(damaged.state).toBe('repair-required');
    expect(damaged.source!.token).toBe(reopened.source!.token); await expect(session().editCaption(reopened.source!.token, id('cap'), 'body', '失敗')).rejects.toThrow();
    expect(executions).toBe(calls); expect(await fs.readText(receiptPath)).not.toBeNull();
    const empty = setup(new Bodies()), unseeded = new OriginBlobStore(empty.fs, budget, lock.manager);
    const fakeExecutor = developmentContentVerifier([{ variantFamilyId: rep.variantFamilyId, representationId: rep.id, payloadDigest: rep.payloadDigest }],
      r => readAll(unseeded, r.blob as JsonObject));
    const refused = new MetadataProjectSession(empty.fs, empty.storage, limits, write => new PersistentContentVerifier(empty.fs, limits, fakeExecutor,
      'saved-stream-fixture-1', blobInventory(unseeded, limits), write));
    await expect(refused.create(empty.records)).rejects.toThrow(); expect((await refused.read()).publication).toBeNull(); expect(empty.rows.size).toBe(0);
  });
});

async function duplicateCaptionSetup(reverse = false) {
  const h = setup(), records = h.records as Record<string, any>;
  records.scenesById[id('scn', 2)] = { id: id('scn', 2), name: '詳細', orderKey: 'B', lifecycle: records.scenesById[id('scn')].lifecycle };
  records.sceneAssetMembershipsById[id('sam', 2)] = { ...records.sceneAssetMembershipsById[id('sam')], id: id('sam', 2), sceneId: id('scn', 2) };
  delete records.captionsById[id('cap')].colorSrgb;
  delete records.captionAttachmentsById[id('att')].altText;
  records.captionAttachmentsById[id('att', 2)] = { ...records.captionAttachmentsById[id('att')], id: id('att', 2), altText: '後の添付' };
  const writer = h.session(), first = checked(await writer.create(h.records));
  const include = (n: number): MetadataEdit => ({ kind: 'include', sceneId: id('scn', 2), resourceKind: 'caption', resourceId: id('cap'),
    membershipId: id('scm', n), orderKey: 'B', eventId: id('evt', n) });
  const remote = first.source!.prepareEdit(first.source!.token, include(reverse ? 2 : 3), first.provider!, '1'.repeat(32));
  const local = await writer.edit(first.source!.token, include(reverse ? 3 : 2));
  const merged = checked(await writer.receiveFullSource(local.source!.token, fullSource(remote)));
  const command: CaptionMembershipResolution = { kind: 'resolveCaptionMembership', sceneId: id('scn', 2), captionId: id('cap'),
    observedMembershipIds: [id('scm', 2), id('scm', 3)], originalMembershipId: id('scm', 2), choice: 'both', eventId: id('evt', 8),
    copies: [{ sourceMembershipId: id('scm', 3), captionId: id('cap', 8), membershipId: id('scm', 8),
      attachments: [{ sourceId: id('att'), targetId: id('att', 9) }, { sourceId: id('att', 2), targetId: id('att', 8) }],
      tags: [{ sourceId: id('tgm'), targetId: id('tgm', 8) }] }] };
  return { ...h, writer, first, remote, merged, command };
}

describe('complete-source Caption membership resolution on the metadata service', () => {
  it.each([false, true])('keeps independent content, anchors, attachments and tags; reverse receive=%s', async reverse => {
    const h = await duplicateCaptionSetup(reverse), token = h.merged.source!.token, bodies = h.fault.bodies;
    expect(captionMembershipGroups(h.merged.provider!, limits)).toEqual([{ sceneId: id('scn', 2), captionId: id('cap'), edgeIds: [id('scm', 2), id('scm', 3)] }]);
    const done = checked(await h.writer.edit(token, h.command)), r = done.provider.details.mutable;
    expect(done.source!.originalChanges()).toHaveLength(h.merged.source!.originalChanges().length + 1);
    expect(captionMembershipGroups(done.provider!, limits)).toEqual([]);
    expect(r.captionsById[id('cap', 8)]!.body).toEqual(r.captionsById[id('cap')]!.body);
    expect(r.captionsById[id('cap', 8)]!.anchor).toEqual(r.captionsById[id('cap')]!.anchor);
    expect(r.captionsById[id('cap', 8)]!.colorSrgb).toEqual({ kind: 'value', value: undefined });
    expect(r.captionAttachmentsById[id('att', 9)]!.altText).toEqual({ kind: 'value', value: undefined });
    expect(r.captionAttachmentsById[id('att', 8)]!.orderKey).toEqual({ kind: 'value', value: '0000000000002' });
    expect(r.captionAttachmentsById[id('att', 9)]!.orderKey).toEqual({ kind: 'value', value: '0000000000001' });
    expect(r.captionTagMembershipsById[id('tgm', 8)]!.tagId).toEqual(r.captionTagMembershipsById[id('tgm')]!.tagId);
    expect(r.sceneCaptionMembershipsById[id('scm')]).toEqual(h.first.provider!.details.mutable.sceneCaptionMembershipsById[id('scm')]);
    const edit = async (command: MetadataEdit) => h.writer.edit((await h.writer.read()).source!.token, command);
    await edit({ kind: 'editCaption', captionId: id('cap', 8), edits: { body: 'コピーだけの本文' } });
    const anchor = (h.records as Record<string, any>).captionsById[id('cap')].anchor;
    await edit({ kind: 'movePin', sceneId: id('scn', 2), captionId: id('cap', 8), anchor: { ...anchor, positionAsset: [1, 2, 3] } });
    await edit({ kind: 'editAttachment', sceneId: id('scn', 2), captionId: id('cap', 8), attachmentId: id('att', 8), field: 'altText', value: 'コピーの説明' });
    const reopened = checked(await h.session().read());
    expect(reopened.provider!.details.mutable.captionsById[id('cap')]).toEqual(h.first.provider!.details.mutable.captionsById[id('cap')]);
    expect(reopened.provider!.details.mutable.captionAttachmentsById[id('att', 2)]).toEqual(h.first.provider!.details.mutable.captionAttachmentsById[id('att', 2)]);
    expect(reopened.provider!.details.mutable.captionsById[id('cap', 8)]!.body).toEqual({ kind: 'value', value: 'コピーだけの本文' });
    const files = h.fs.writes;
    expect((await h.writer.receiveFullSource(reopened.source!.token, fullSource(h.remote))).source!.token).toBe(reopened.source!.token);
    expect(h.fs.writes).toBe(files); expect(h.fault.bodies).toBe(bodies);
    const unseen = h.first.source!.prepareEdit(h.first.source!.token, { kind: 'include', sceneId: id('scn', 2), resourceKind: 'caption',
      resourceId: id('cap'), membershipId: id('scm', 4), orderKey: 'B', eventId: id('evt', 4) }, h.first.provider!, '2'.repeat(32));
    const later = checked(await h.writer.receiveFullSource(reopened.source!.token, fullSource(unseen)));
    expect(captionMembershipGroups(later.provider!, limits)[0]!.edgeIds).toEqual([id('scm', 2), id('scm', 4)]);
    expect(Object.keys(later.provider!.details.mutable.captionsById)).toHaveLength(2);
  });

  it.each([false, true])('keeps one only after the explicit observed-edge choice; reverse receive=%s', async reverse => {
    const h = await duplicateCaptionSetup(reverse);
    const done = checked(await h.writer.edit(h.merged.source!.token, { ...h.command, choice: 'one', copies: [] }));
    expect(Object.keys(done.provider!.details.mutable.captionsById)).toHaveLength(1);
    expect(done.provider!.details.mutable.captionsById).toEqual(h.first.provider!.details.mutable.captionsById);
    expect(captionMembershipGroups(done.provider!, limits)).toHaveLength(0);
    expect(done.provider!.state.captionMemberships[id('scm', 2)]!.lifecycle).toEqual(
      { kind: 'value', value: { state: 'active', reason: 'initial', eventId: id('evt', 2) } });
  });

  it('rejects stale/incomplete choices and missing/colliding child IDs without writes', async () => {
    const h = await duplicateCaptionSetup(), token = h.merged.source!.token, writes = h.fs.writes, rows = h.fault.writes;
    const copy = h.command.copies[0]!;
    for (const command of [{ ...h.command, observedMembershipIds: [id('scm', 2)] },
      { ...h.command, copies: [{ ...copy, attachments: [] }] }, { ...h.command, copies: [{ ...copy, tags: [] }] },
      { ...h.command, copies: [{ ...copy, captionId: id('cap') }] },
      { ...h.command, copies: [{ ...copy, attachments: copy.attachments.map(c => ({ ...c, targetId: id('att', 8) })) }] }])
      await expect(h.writer.edit(token, command)).rejects.toThrow();
    await expect(h.writer.edit('stale', h.command)).rejects.toThrow();
    expect((await h.writer.read()).source!.token).toBe(token); expect(h.fs.writes).toBe(writes); expect(h.fault.writes).toBe(rows);
  });

  it('cold-recovers the same copy IDs and bytes after publication failure, without a partial copy', async () => {
    const h = await duplicateCaptionSetup(); h.fs.reject = p => p.endsWith('/published.json');
    await expect(h.writer.edit(h.merged.source!.token, h.command)).rejects.toThrow();
    const journal = new TransactionJournal(h.fs, limits), entry = (await journal.entries()).at(-1)!.prepared!;
    const bytes = await journal.validateParts(entry), pending = checked(await h.session().read());
    expect(pending.state).toBe('pending'); expect(pending.source!.token).toBe(h.merged.source!.token);
    expect(Object.keys(pending.provider!.details.mutable.captionsById)).toHaveLength(1);
    h.fs.reject = () => false; const done = checked(await h.session().retry());
    expect(done.source!.originalChanges()).toEqual(h.merged.source!.appendOriginal(bytes).originalChanges());
    expect(Object.keys(done.provider!.details.mutable.captionsById)).toEqual([id('cap'), id('cap', 8)]);
    expect((await h.session().retry()).source!.token).toBe(done.source!.token);
  });

  it('does not omit a deleted attachment with a concurrent edit or hide a candidate enumeration limit', async () => {
    const h = await duplicateCaptionSetup(), first = h.first;
    const deleted = first.source!.prepareEdit(first.source!.token, { kind: 'deleteAttachment', sceneId: id('scn'), captionId: id('cap'),
      attachmentId: id('att', 2), eventId: id('evt', 7) }, first.provider, '7'.repeat(32));
    const edited = first.source!.prepareEdit(first.source!.token, { kind: 'editAttachment', sceneId: id('scn'), captionId: id('cap'),
      attachmentId: id('att', 2), field: 'altText', value: '同時編集を失わない' }, first.provider, '8'.repeat(32));
    const concurrent = deleted.appendOriginal(edited.originalChanges());
    const received = checked(await h.writer.receiveFullSource(h.merged.source!.token, fullSource(concurrent)));
    expect(received.provider.issues.some(i => i.code === 'concurrent-delete-edit' && i.path[1] === id('att', 2))).toBe(true);
    const writes = h.fs.writes, token = received.source!.token;
    await expect(h.writer.edit(token, h.command)).rejects.toThrow(/membership-resolution-delete-edit/);
    expect(h.fs.writes).toBe(writes); expect((await h.writer.read()).source!.token).toBe(token);
    expect(() => captionMembershipGroups(received.provider, { ...limits, maxWork: received.provider.inspection.candidates.fields.length + 2 }))
      .toThrow(/membership-resolution-limit/);
  });

  it('refuses unknown fields and ambiguous ownership/content from the complete candidates, not the projected DTO', async () => {
    const h = await duplicateCaptionSetup(), provider = h.merged.provider;
    for (const [map, name] of [['captionsById', 'body'], ['captionAttachmentsById', 'captionId'], ['captionTagMembershipsById', 'captionId'],
      ['sceneCaptionMembershipsById', 'captionId']] as const) {
      const changed = structuredClone(provider), field = changed.inspection.candidates.fields.find(f => f.path[0] === map && f.path[2] === name &&
        (map !== 'sceneCaptionMembershipsById' || f.path[1] === id('scm', 2)))!;
      const candidates = field.candidates as unknown as { operationId: string; value: { kind: string; value: unknown } }[];
      candidates.push({ ...candidates[0]!, operationId: '999@alternate', value: { kind: 'value', value: name === 'captionId' ? id('cap', 99) : '別の本文' } });
      expect(() => planMetadataEdit(changed, h.command, limits)).toThrow();
    }
    const changed = structuredClone(provider), fields = changed.inspection.candidates.fields as unknown as Record<string, unknown>[];
    fields.push({ ...fields.find(f => (f.path as string[]).join('/') === `captionsById/${id('cap')}/title`)!,
      path: ['captionsById', id('cap'), 'futureField'], hasUnknownFields: true });
    expect(() => planMetadataEdit(changed, h.command, limits)).toThrow(/unresolved|unknown/);
  });
});

describe('new-workspace metadata persistence service (memory ports, not device/activation evidence)', () => {
  it('receives a full remote history, retains local edits and cold-replays without a second transaction or body read', async () => {
    const h = setup(), writer = h.session(), first = await writer.create(h.records), reads = h.fault.bodies;
    const local = await writer.editCaption(first.source!.token, id('cap'), 'body', '手元の本文');
    const r1 = await first.source!.prepareCaptionText(first.source!.token, id('cap'), 'title', '配布の途中');
    const remote = await r1.prepareCaptionText(r1.token, id('cap'), 'title', '配布されたタイトル');
    const input = fullSource(remote), done = await writer.receiveFullSource(local.source!.token, input);
    const expected = local.source!.appendOriginal(remote.originalChanges());
    expect(done.state).toBe('ready'); expect(done.source!.originalChanges()).toEqual(expected.originalChanges());
    expect(textCandidates(done.source!, 'body')).toEqual([{ kind: 'value', value: '手元の本文' }]);
    expect(textCandidates(done.source!, 'title')).toEqual([{ kind: 'value', value: '配布されたタイトル' }]);
    const entries = await new TransactionJournal(h.fs, limits).entries(), p = entries.at(-1)!.prepared!;
    expect(p.start.purpose).toBe('remotePackageMerge'); expect(p.changes).toHaveLength(2);
    expect(p.remote!.expectedFinalHeads).toEqual(expected.heads);
    expect(await h.fs.readBytes(`v2/metadata/journal/${done.publication}/source-metadata.am`)).toEqual(input.metadataBytes);
    const cold = h.session(), reopened = await cold.read(), writes = h.fault.writes, files = h.fs.writes;
    expect(reopened.source!.originalChanges()).toEqual(expected.originalChanges());
    expect((await cold.receiveFullSource(reopened.source!.token, input)).publication).toBe(done.publication);
    expect(h.fault.writes).toBe(writes); expect(h.fs.writes).toBe(files); expect(h.fault.bodies).toBe(reads);
  });

  it('retains a diamond source and semantic candidates without selecting a winner or blocking an unrelated field', async () => {
    const h = setup(), writer = h.session(), first = await writer.create(h.records);
    const left = await first.source!.prepareCaptionText(first.source!.token, id('cap'), 'title', '候補A');
    const right = await first.source!.prepareCaptionText(first.source!.token, id('cap'), 'title', '候補B');
    const fork = left.appendOriginal(right.originalChanges());
    const diamond = await fork.prepareCaptionText(fork.token, id('cap'), 'body', '両分岐の後');
    expect(A.decodeChange(diamond.originalChanges().at(-1)!).deps).toHaveLength(2);
    const done = await writer.receiveFullSource(first.source!.token, fullSource(diamond));
    expect(done.state).toBe('ready'); expect(textCandidates(done.source!, 'title')).toHaveLength(2);
    await expect(writer.editCaption(done.source!.token, id('cap'), 'title', '勝手に上書き')).rejects.toThrow(/caption-unresolved/);
    const changed = await writer.editCaption(done.source!.token, id('cap'), 'body', '独立した編集');
    expect(changed.state).toBe('ready'); expect(textCandidates(changed.source!, 'title')).toHaveLength(2);
  });

  it('rejects wrong lineage, heads, truncated/dependency-incomplete source and stale input before writes', async () => {
    const h = setup(), writer = h.session(), first = await writer.create(h.records);
    const remote = await first.source!.prepareCaptionText(first.source!.token, id('cap'), 'title', '配布');
    const other = ProjectMetadataSource.bootstrap(h.records.schema, h.records.identity, limits).initialize(h.records);
    const input = fullSource(remote), writes = h.fault.writes, files = h.fs.writes;
    for (const invalid of [fullSource(other), { ...input, remoteHeads: first.source!.heads },
      { ...input, metadataBytes: input.metadataBytes.slice(0, -1) }, { ...input, metadataBytes: remote.originalChanges().at(-1)! }]) {
      await expect(writer.receiveFullSource(first.source!.token, invalid)).rejects.toThrow();
      expect((await writer.read()).source!.token).toBe(first.source!.token);
    }
    await expect(writer.receiveFullSource('stale', input)).rejects.toThrow(/receive-not-ready/);
    expect(h.fault.writes).toBe(writes); expect(h.fs.writes).toBe(files);
    expect((await new TransactionJournal(h.fs, limits).entries())).toHaveLength(1);
  });

  it('revalidates complete remote source on cold partial-apply recovery while another reader only sees the old publication', async () => {
    const h = setup(), writer = h.session(), first = await writer.create(h.records);
    const r1 = await first.source!.prepareCaptionText(first.source!.token, id('cap'), 'title', '最初');
    const remote = await r1.prepareCaptionText(r1.token, id('cap'), 'body', '最後');
    h.fault.save = true;
    await expect(writer.receiveFullSource(first.source!.token, fullSource(remote))).rejects.toThrow();
    const journal = new TransactionJournal(h.fs, limits), p = (await journal.entries()).at(-1)!.prepared!;
    const parts = await journal.validateParts(p); expect(parts).toHaveLength(2);
    h.fault.save = false;
    await underWriteLease(h.fs, () => new MetadataRepository(h.fs, h.storage, limits).persist(p.start.repositoryId, first.source!.appendOriginal(parts.slice(0, 1))));
    const reader = h.session(), pending = await reader.read();
    expect(pending.state).toBe('pending'); expect(pending.source!.token).toBe(first.source!.token);
    await expect(reader.receiveFullSource(first.source!.token, fullSource(remote))).rejects.toThrow(/receive-not-ready/);
    await expect(reader.editCaption(first.source!.token, id('cap'), 'body', '拒否')).rejects.toThrow(/command-not-ready/);
    const recovered = await h.session().retry();
    expect(recovered.source!.originalChanges()).toEqual(remote.originalChanges());
    expect((await journal.entries()).filter(e => e.publication)).toHaveLength(2);
    expect((await h.session().retry()).publication).toBe(recovered.publication);
  });

  it('retains the copied full input across a source-write failure instead of regenerating it', async () => {
    const h = setup(), writer = h.session(), first = await writer.create(h.records);
    const remote = await first.source!.prepareCaptionText(first.source!.token, id('cap'), 'title', '元の更新');
    const input = fullSource(remote), bytes = input.metadataBytes.slice();
    h.fs.reject = path => path.endsWith('/source-metadata.am');
    await expect(writer.receiveFullSource(first.source!.token, input)).rejects.toThrow();
    input.metadataBytes.fill(0);
    await expect(h.session().retry()).rejects.toThrow(/incomplete-staging-repair/);
    h.fs.reject = () => false;
    const done = await writer.retry();
    expect(done.source!.originalChanges()).toEqual(remote.originalChanges());
    expect(await h.fs.readBytes(`v2/metadata/journal/${done.publication}/source-metadata.am`)).toEqual(bytes);
  });

  it.each(['source', 'writer', 'acknowledged-loss'] as const)('refuses remote recovery after %s corruption without erasing evidence', async kind => {
    const h = setup(), writer = h.session(), first = await writer.create(h.records);
    const initialRows = new Map([...h.rows].map(([k, b]) => [k, b.slice()]));
    const remote = await first.source!.prepareCaptionText(first.source!.token, id('cap'), 'title', '配布内容');
    if (kind === 'acknowledged-loss') h.fs.reject = path => path.endsWith('/published.json');
    else h.fault.save = true;
    await expect(writer.receiveFullSource(first.source!.token, fullSource(remote))).rejects.toThrow();
    h.fs.reject = () => false; h.fault.save = false;
    const journal = new TransactionJournal(h.fs, limits), entry = (await journal.entries()).at(-1)!, p = entry.prepared!;
    if (kind === 'source') {
      const path = journal.path(p.start.transactionId, 'source-metadata.am'), bytes = (await h.fs.readBytes(path))!;
      bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1; await h.fs.writeBytes(path, bytes);
    } else if (kind === 'writer') {
      const unexpected = await first.source!.prepareCaptionText(first.source!.token, id('cap'), 'body', '不意のwriter');
      await underWriteLease(h.fs, () => new MetadataRepository(h.fs, h.storage, limits).persist(p.start.repositoryId, unexpected));
    } else {
      expect(entry.durable).not.toBeNull(); h.rows.clear(); for (const [k, bytes] of initialRows) h.rows.set(k, bytes.slice());
    }
    const writes = h.fault.writes, files = h.fs.writes;
    await expect(h.session().retry()).rejects.toThrow(kind === 'source' ? /remote-source-digest/ : kind === 'writer' ? /remote-unexpected-writer/ : /remote-acknowledged-change-missing/);
    expect(h.fault.writes).toBe(writes); expect(h.fs.writes).toBe(files);
    expect((await journal.entries()).at(-1)!.publication).toBeNull();
  });

  it.each(['source-metadata.am', 'changes/00000000.amchange'])('does not recreate missing prepared remote %s on same-writer retry', async file => {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records);
    const remote = await initial.source!.prepareCaptionText(initial.source!.token, id('cap'), 'title', '共有された変更');
    h.fs.reject = path => path.endsWith('/published.json');
    await expect(writer.receiveFullSource(initial.source!.token, fullSource(remote))).rejects.toThrow();
    const journal = new TransactionJournal(h.fs, limits), entry = (await journal.entries()).at(-1)!;
    expect(entry.durable).not.toBeNull();
    const path = journal.path(entry.start.transactionId, file);
    await h.fs.remove(path); h.fs.reject = () => false;
    const writes = h.fs.writes, metadataWrites = h.fault.writes;
    await expect(writer.retry()).rejects.toThrow();
    expect(await h.fs.readBytes(path)).toBeNull();
    expect(h.fs.writes).toBe(writes); expect(h.fault.writes).toBe(metadataWrites);
    expect((await journal.entries()).at(-1)!.publication).toBeNull();
  });

  it('rejects a correctly hashed but incomplete remote set using the retained full source', async () => {
    const h = setup(), first = await h.session().create(h.records), base = first.source!;
    const one = await base.prepareCaptionText(base.token, id('cap'), 'title', '第一変更');
    const remote = await one.prepareCaptionText(one.token, id('cap'), 'body', '第二変更');
    const journal = new TransactionJournal(h.fs, limits), prior = (await journal.entries())[0]!;
    const bytes = remote.encodeFullSource(), plan = planRemoteChanges(base, remote, limits), hash = await digest(bytes);
    await underWriteLease(h.fs, () => journal.stage({ ...prior.start, transactionId: 'e'.repeat(32),
      predecessor: prior.start.transactionId, purpose: 'remotePackageMerge', baseHeads: base.heads }, plan.parts.slice(0, 1), [],
      { bytes, proof: { source: { packageId: id('pkg'), metadataSha256: hash, metadataByteLength: bytes.length,
        metadataEnvelope: remote.proof.envelope, remoteHeads: remote.heads }, expectedFinalHeads: plan.final.heads } }));
    const writes = h.fs.writes, metadataWrites = h.fault.writes;
    await expect(h.session().retry()).rejects.toThrow(/remote-complete-set/);
    expect(h.fs.writes).toBe(writes); expect(h.fault.writes).toBe(metadataWrites);
    expect((await h.session().read()).source!.token).toBe(base.token);
  });

  it.each(['candidate', 'manual', 'equal'])('explicit %s resolution observes every candidate, preserves history and survives publication retry', async kind => {
    const h = setup(), writer = h.session(), first = await writer.create(h.records), base = first.source!;
    const local = await writer.editCaption(base.token, id('cap'), 'title', '同じ候補');
    const remote = await base.prepareCaptionText(base.token, id('cap'), 'title', kind === 'equal' ? '同じ候補' : '共有の候補');
    const merged = await writer.receiveFullSource(local.source!.token, fullSource(remote)), source = merged.source!;
    if (merged.provider!.kind !== 'scene-provider') throw Error('test provider');
    const candidates = merged.provider!.inspection.candidates.fields.find(f => f.path.join('/') === `captionsById/${id('cap')}/title`)!.candidates;
    expect(candidates).toHaveLength(2);
    const [materialized] = A.applyChanges(A.init<any>(), source.originalChanges());
    const current = JSON.parse(String(materialized.captionsById[id('cap')].title));
    const selected = candidates.find(c => c.value.kind === 'value' && c.value.value === current)!;
    const command = { kind: 'resolveCaptionText' as const, captionId: id('cap'), field: 'title' as const,
      choice: kind === 'manual' ? { kind: 'manual' as const, text: 'e\u0301' } : { kind: 'candidate' as const, operationId: selected.operationId } };
    const files = h.fs.writes, writes = h.fault.writes;
    await expect(writer.edit(source.token, { ...command, choice: { kind: 'candidate', operationId: 'absent' } })).rejects.toThrow(/resolution-choice/);
    await expect(writer.edit(base.token, command)).rejects.toThrow(/command-not-ready/);
    expect(h.fs.writes).toBe(files); expect(h.fault.writes).toBe(writes);
    h.fs.reject = path => path.endsWith('/published.json');
    await expect(writer.edit(source.token, command)).rejects.toThrow(/synthetic quota/);
    expect((await h.session().read()).source!.token).toBe(source.token);
    const journal = new TransactionJournal(h.fs, limits), p = (await journal.entries()).at(-1)!.prepared!;
    const parts = await journal.validateParts(p); expect(parts).toHaveLength(1);
    expect(A.decodeChange(parts[0]!).deps.sort()).toEqual(source.heads);
    h.fs.reject = () => false; const resolved = await h.session().retry();
    expect(textCandidates(resolved.source!, 'title')).toEqual([{ kind: 'value', value: kind === 'manual' ? 'é' : current }]);
    const hashes = new Set(resolved.source!.originalChanges().map(b => A.decodeChange(b).hash));
    expect(source.originalChanges().every(b => hashes.has(A.decodeChange(b).hash))).toBe(true);
    expect(resolved.source!.originalChanges()).toHaveLength(source.originalChanges().length + 1);
    const final = await h.session().editCaption(resolved.source!.token, id('cap'), 'title', '解消後の編集');
    const replay = await h.session().receiveFullSource(final.source!.token, fullSource(remote));
    expect(replay.source!.token).toBe(final.source!.token);
    const unseen = await base.prepareCaptionText(base.token, id('cap'), 'title', 'まだ届いていなかった編集');
    const reopened = await h.session().receiveFullSource(final.source!.token, fullSource(unseen));
    expect(textCandidates(reopened.source!, 'title')).toHaveLength(2);
  });

  it('creates later contents, saves a Caption and independently reopens exact originals with cold content hits', async () => {
    const h = setup(), writer = h.session();
    expect((await writer.read()).state).toBe('empty'); expect(h.rows.size).toBe(0);
    const first = await writer.create(h.records);
    expect(first.state).toBe('ready'); expect(first.source!.originalChanges()).toHaveLength(2);
    expect(h.fault.bodies).toBeGreaterThan(0); const bodyReads = h.fault.bodies;
    const next = await writer.editCaption(first.source!.token, id('cap'), 'body', '保存する本文');
    expect(next.state).toBe('ready');
    const cold = await h.session().read();
    expect(cold.state).toBe('ready'); expect(cold.source!.originalChanges()).toEqual(next.source!.originalChanges());
    expect(textCandidates(cold.source!, 'body')).toEqual([{ kind: 'value', value: '保存する本文' }]);
    expect(h.fault.bodies).toBe(bodyReads); expect(h.fault.inventory).toBeGreaterThan(3);
    const change = A.decodeChange(next.source!.originalChanges().at(-1)!);
    expect(change.message).toBe(`lociview:transaction:v1:${next.publication}`);
    const entries = await new TransactionJournal(h.fs, limits).entries();
    expect(entries.at(-1)!.prepared!.changes).toHaveLength(1);
    expect(change.deps.sort()).toEqual(entries.at(-1)!.start.baseHeads);
    expect(h.fault.factories).toBeGreaterThan(6);
  });

  it('retains old publication through storage rejection; cold retry uses exactly retained source and repeated retry is a no-op', async () => {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records);
    h.fault.save = true;
    await expect(writer.editCaption(initial.source!.token, id('cap'), 'title', '復旧するタイトル')).rejects.toThrow();
    const cold = h.session(), pending = await cold.read();
    expect(pending.state).toBe('pending'); expect(pending.source!.token).toBe(initial.source!.token);
    await expect(cold.editCaption(initial.source!.token, id('cap'), 'body', '禁止')).rejects.toThrow(/command-not-ready/);
    const journal = new TransactionJournal(h.fs, limits), prepared = (await journal.entries()).at(-1)!.prepared!;
    const original = await journal.validateParts(prepared), reads = h.fault.bodies;
    h.fault.save = false;
    const recovered = await cold.retry();
    expect(recovered.state).toBe('ready'); expect(recovered.source!.originalChanges().at(-1)).toEqual(original[0]);
    const writes = h.fault.writes, fileWrites = h.fs.writes;
    expect((await h.session().retry()).source!.token).toBe(recovered.source!.token);
    expect(h.fault.writes).toBe(writes); expect(h.fs.writes).toBe(fileWrites); expect(h.fault.bodies).toBe(reads);
  });

  it('does not publish after durable metadata but failed final marker; cold recovery finishes once', async () => {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records);
    h.fs.reject = path => path.endsWith('/published.json');
    await expect(writer.editCaption(initial.source!.token, id('cap'), 'body', '公開前')).rejects.toThrow();
    expect((await h.session().read()).source!.token).toBe(initial.source!.token);
    expect((await h.session().read()).state).toBe('pending');
    const writes = h.fault.writes;
    h.fs.reject = () => false;
    const final = await h.session().retry();
    expect(final.state).toBe('ready'); expect(textCandidates(final.source!, 'body')).toEqual([{ kind: 'value', value: '公開前' }]);
    expect(h.fault.writes).toBe(writes); // already durable, no metadata rewrite
  });

  it('recovers an interrupted tag assignment once while preserving the completed tag and original caption', async () => {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records);
    const tagId = id('tag', 8), membershipId = id('tgm', 8), captionId = id('cap');
    const created = await writer.edit(initial.source!.token, { kind: 'createTag', tagId, label: '天蓋', colorSrgb: [0, 0, 1],
      orderKey: 'B', eventId: id('evt', 8) });
    h.fs.reject = path => path.endsWith('/published.json');
    await expect(writer.edit(created.source!.token, { kind: 'setCaptionTag', captionId, tagId, membershipId,
      included: true, observedIds: [], eventId: id('evt', 9) })).rejects.toThrow('synthetic quota');
    const cold = h.session(), pending = checked(await cold.read());
    expect(pending.state).toBe('pending');
    expect(pending.source!.originalChanges()).toEqual(created.source!.originalChanges());
    expect(pending.provider.details.mutable.captionTagsById[tagId]!.label).toEqual({ kind: 'value', value: '天蓋' });
    expect(pending.provider.details.mutable.captionTagMembershipsById[membershipId]).toBeUndefined();
    const journal = new TransactionJournal(h.fs, limits), entry = (await journal.entries()).at(-1)!;
    const retained = await journal.validateParts(entry.prepared!);
    expect(retained).toHaveLength(1);
    h.fs.reject = () => false;
    const recovered = checked(await cold.retry());
    expect(recovered.state).toBe('ready');
    expect(recovered.source!.originalChanges()).toEqual([...created.source!.originalChanges(), ...retained]);
    expect(recovered.provider.details.mutable.captionTagMembershipsById[membershipId]).toMatchObject({
      tagId: { kind: 'value', value: tagId }, captionId: { kind: 'value', value: captionId },
    });
    const writes = [h.fault.writes, h.fs.writes];
    expect((await h.session().retry()).source!.originalChanges()).toEqual(recovered.source!.originalChanges());
    expect([h.fault.writes, h.fs.writes]).toEqual(writes);
  });

  it('keeps unpublished initialization incomplete and retries the same bootstrap, never reseeding identity', async () => {
    const h = setup(), writer = h.session(); h.fault.save = true;
    await expect(writer.create(h.records)).rejects.toThrow();
    const cold = h.session(); expect((await cold.read()).state).toBe('pending'); expect((await cold.read()).source).toBeNull();
    const prepared = (await new TransactionJournal(h.fs, limits).entries())[0]!.prepared!;
    h.fault.save = false; const done = await cold.retry();
    expect(done.state).toBe('ready'); expect(done.source!.proof).toEqual(prepared.start.proof);
    expect(done.source!.originalChanges()).toEqual(await new TransactionJournal(h.fs, limits).validateParts(prepared));
  });

  it('refuses text editing across unpublished database heads without creating a journal entry', async () => {
    const h = setup(), session = h.session(), initial = await session.create(h.records);
    const concurrent = await initial.source!.prepareCaptionText(initial.source!.token, id('cap'), 'title', '並行編集');
    const journal = new TransactionJournal(h.fs, limits), start = (await journal.entries())[0]!.start;
    await underWriteLease(h.fs, () => new MetadataRepository(h.fs, h.storage, limits).persist(start.repositoryId, concurrent));
    await expect(session.editCaption(initial.source!.token, id('cap'), 'body', '本文')).rejects.toThrow('command-base-changed');
    expect(await journal.entries()).toHaveLength(1);
    expect((await session.read()).source!.token).toBe(initial.source!.token);
  });
  it('confirms only the exact edit and current document heads from a fresh storage read', async () => {
    const h = setup(), session = h.session(), initial = (await session.create(h.records)).source!;
    const repository = new MetadataRepository(h.fs, h.storage, limits);
    const repositoryId = (await new TransactionJournal(h.fs, limits).entries())[0]!.start.repositoryId;
    const next = await initial.prepareCaptionText(initial.token, id('cap'), 'body', '保存した本文');
    const part = next.originalChanges().find(bytes => next.heads.includes(A.decodeChange(bytes).hash))!;
    await expect(underWriteLease(h.fs, () => repository.persistRecordEdit(repositoryId, initial, next, { kind: 'editCaption', captionId: id('cap'), edits: { body: '保存した本文' } }, part))).rejects.toThrow('text-commit-document');
    await expect(repository.confirmPublishedEdit(repositoryId, initial.heads, next.heads, part)).rejects.toThrow('publication-readback');
    await underWriteLease(h.fs, () => repository.persist(repositoryId, next));
    await expect(repository.confirmPublishedEdit(repositoryId, initial.heads, next.heads, part)).resolves.toBeUndefined();
    const wrongPart = part.slice();
    wrongPart[0] = wrongPart[0]! ^ 1;
    await expect(repository.confirmPublishedEdit(repositoryId, initial.heads, next.heads, wrongPart)).rejects.toThrow('publication-readback');
    const later = await next.prepareCaptionText(next.token, id('cap'), 'body', '次の変更');
    await underWriteLease(h.fs, () => repository.persist(repositoryId, later));
    await expect(repository.confirmPublishedEdit(repositoryId, initial.heads, next.heads, part)).rejects.toThrow('publication-readback');
  });
  it('retains staged pre-apply failures for same-session retry but refuses incomplete cold staging', async () => {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records);
    h.fs.reject = path => path.endsWith('/blobsVerified.json');
    await expect(writer.editCaption(initial.source!.token, id('cap'), 'body', '準備中')).rejects.toThrow();
    await expect(h.session().retry()).rejects.toThrow(/incomplete-staging-repair/);
    const partPath = (await h.fs.list('v2/metadata/journal/')).filter(p => p.endsWith('/00000000.amchange')).find(p => !p.includes(initial.publication!))!;
    const retained = await h.fs.readBytes(partPath);
    h.fs.reject = () => false;
    const done = await writer.retry(); expect(done.source!.originalChanges().at(-1)).toEqual(retained);
  });

  it('06j closes consecutive start-only edits without changing saved bytes and continues the linear history', async () => {
    const h = setup(), initial = await h.session().create(h.records);
    const snapshot = async () => new Map(await Promise.all((await h.fs.list('')).map(async path => [path, (await h.fs.readBytes(path))!.slice()] as const)));
    let current = initial, lastClosed = '';
    for (let n = 0; n < 2; n++) {
      const writer = h.session(); await writer.read();
      h.fs.reject = path => path.endsWith('/changes/00000000.amchange');
      await expect(writer.edit(current.source!.token, { kind: 'editCaption', captionId: id('cap'), edits: { body: `未保存${n}` } },
        n === 0 ? { kind: 'self-declared', name: '未保存の編集者' } : { kind: 'none' })).rejects.toThrow();
      h.fs.reject = () => false;
      await expect(writer.inspectUnwrittenLocalEdit()).rejects.toThrow('closed-local-hot-command');
      const journal = new TransactionJournal(h.fs, limits), pending = (await journal.entries()).at(-1)!;
      expect(await h.fs.list(journal.path(pending.start.transactionId, ''))).toEqual([journal.path(pending.start.transactionId, 'staging.json')]);
      const cold = h.session(), ticket = await cold.inspectUnwrittenLocalEdit(); expect(ticket).not.toBeNull();
      const before = await snapshot(), rows = structuredClone([...h.rows]), writes = h.fs.writes;
      current = await cold.resolveUnwrittenLocalEdit(ticket!);
      expect(current.state).toBe('ready'); expect(current.publication).toBe(initial.publication);
      expect(current.source!.originalChanges()).toEqual(initial.source!.originalChanges());
      expect([...h.rows]).toEqual(rows); expect(h.fs.writes).toBe(writes + 1);
      await expect(writer.retry()).rejects.toThrow('closed-local-terminal');
      const after = await snapshot(), closure = journal.path(pending.start.transactionId, 'closedLocal.json');
      expect([...after.keys()].filter(path => !before.has(path))).toEqual([closure]);
      for (const [path, bytes] of before) expect(after.get(path), path).toEqual(bytes);
      const receipt = JSON.parse(new TextDecoder().decode(after.get(closure)!));
      expect(receipt.schema).toBe('lociview-metadata-closed-local-1');
      expect(receipt.effectivePublication.transactionId).toBe(initial.publication);
      expect(receipt.start.sha256).toBe(await digest(before.get(journal.path(pending.start.transactionId, 'staging.json'))!));
      expect(receipt.baseChangeSet.count).toBe(initial.source!.originalChanges().length);
      const acknowledgedWrites = h.fs.writes;
      expect((await cold.resolveUnwrittenLocalEdit(ticket!)).state).toBe('ready');
      expect(h.fs.writes).toBe(acknowledgedWrites); expect([...h.rows]).toEqual(rows);
      lastClosed = pending.start.transactionId;
    }
    const cold = h.session(); expect((await cold.read()).state).toBe('ready');
    const saved = await cold.editCaption(current.source!.token, id('cap'), 'body', '再開して保存');
    expect((await new TransactionJournal(h.fs, limits).entries()).at(-1)!.start.predecessor).toBe(lastClosed);
    expect((await h.session().read()).source!.originalChanges()).toEqual(saved.source!.originalChanges());
    expect(textCandidates(saved.source!, 'body')).toEqual([{ kind: 'value', value: '再開して保存' }]);
    expect(saved.source!.requiredCapabilities).toEqual([]);
  });

  it.each([false, true])('06j verifies closure seals within one fresh read and loads older publications (%s)', async laterEdit => {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records);
    h.fs.reject = path => path.endsWith('/changes/00000000.amchange');
    await expect(writer.editCaption(initial.source!.token, id('cap'), 'body', '未確定')).rejects.toThrow(); h.fs.reject = () => false;
    const cold = h.session(), ticket = await cold.inspectUnwrittenLocalEdit();
    const resolved = await cold.resolveUnwrittenLocalEdit(ticket!);
    const journal = new TransactionJournal(h.fs, limits), closure = (await journal.entries()).at(-1)!;
    const expected = laterEdit ? await cold.editCaption(resolved.source!.token, id('cap'), 'body', '次の保存') : resolved;
    const reads = vi.spyOn(MetadataRepository.prototype, 'read');
    try {
      const read = await h.session().read();
      expect(read.state).toBe('ready'); expect(read.source!.originalChanges()).toEqual(expected.source!.originalChanges());
      expect(reads).toHaveBeenCalledTimes(laterEdit ? 2 : 1);
      if (laterEdit) expect(reads.mock.calls[1]![2]).toEqual(initial.source!.heads);
      const path = journal.path(closure.start.transactionId, 'closedLocal.json'), receipt = JSON.parse((await h.fs.readText(path))!);
      receipt.baseChangeSet.sha256 = receipt.baseChangeSet.sha256 === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64);
      await h.fs.writeText(path, json(receipt));
      const writes = h.fs.writes;
      expect((await h.session().read()).state).toBe('repair-required');
      expect(h.fs.writes).toBe(writes);
    } finally { reads.mockRestore(); }
  });

  it.each(['empty-part', 'partial-part', 'complete-part'] as const)('06k seals %s without modifying its bytes or the published database', async defect => {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records);
    h.fs.reject = path => path.endsWith('/changes/00000000.amchange');
    await expect(writer.editCaption(initial.source!.token, id('cap'), 'body', '未確定')).rejects.toThrow(); h.fs.reject = () => false;
    const journal = new TransactionJournal(h.fs, limits), pending = (await journal.entries()).at(-1)!;
    const path = journal.path(pending.start.transactionId, 'changes/00000000.amchange');
    const bytes = defect === 'empty-part' ? new Uint8Array() : defect === 'partial-part' ? Uint8Array.of(1, 2) : initial.source!.originalChanges()[0]!;
    await h.fs.writeBytes(path, bytes);
    const cold = h.session(), ticket = (await cold.inspectUnwrittenLocalEdit())!;
    expect(ticket).not.toBeNull();
    const rows = structuredClone([...h.rows]), files = new Map(await Promise.all((await h.fs.list('')).map(async p => [p, (await h.fs.readBytes(p))!.slice()] as const)));
    const result = await cold.resolveUnwrittenLocalEdit(ticket);
    expect(result.state).toBe('ready'); expect(result.source!.originalChanges()).toEqual(initial.source!.originalChanges());
    expect([...h.rows]).toEqual(rows);
    for (const [p, original] of files) expect(await h.fs.readBytes(p), p).toEqual(original);
    const receipt = (await journal.entries()).at(-1)!.closedLocal!;
    expect(receipt.schema).toBe('lociview-metadata-closed-local-2');
    if (receipt.schema === 'lociview-metadata-closed-local-2') expect(receipt.unpreparedParts).toEqual([{path:'changes/00000000.amchange',byteLength:bytes.length,sha256:await digest(bytes)}]);
    await cold.editCaption(result.source!.token, id('cap'), 'body', '続き');
    expect((await h.session().read()).state).toBe('ready');
    await h.fs.writeBytes(path, Uint8Array.of(9, 9));
    await expect(journal.entries()).rejects.toThrow('closed-local-part-changed');
    expect((await h.session().read()).state).toBe('repair-required');
  });

  it.each(['appear', 'disappear', 'change'] as const)('06k rejects a part that can %s after ticket inspection', async defect => {
    const h=setup(), writer=h.session(), initial=await writer.create(h.records);
    h.fs.reject=p=>p.endsWith('/changes/00000000.amchange');
    await expect(writer.editCaption(initial.source!.token,id('cap'),'body','中断')).rejects.toThrow();h.fs.reject=()=>false;
    const journal=new TransactionJournal(h.fs,limits), tail=(await journal.entries()).at(-1)!;
    const path=journal.path(tail.start.transactionId,'changes/00000000.amchange');
    if(defect!=='appear')await h.fs.writeBytes(path,Uint8Array.of(1,2));
    const cold=h.session(),ticket=(await cold.inspectUnwrittenLocalEdit())!;
    if(defect==='disappear')await h.fs.remove(path);else await h.fs.writeBytes(path,Uint8Array.of(3,4));
    const writes=h.fs.writes;
    await expect(cold.resolveUnwrittenLocalEdit(ticket)).rejects.toThrow('closed-local-stale');
    expect(h.fs.writes).toBe(writes);
    expect(await h.fs.exists(journal.path(tail.start.transactionId,'closedLocal.json'))).toBe(false);
  });

  it.each(['empty', 'duplicate', 'path', 'negative', 'fractional', 'budget', 'extra', 'hash', 'schema1'] as const)
    ('06k refuses a malformed sealed-part descriptor (%s)', async defect => {
      const h=setup(), writer=h.session(), initial=await writer.create(h.records);
      h.fs.reject=p=>p.endsWith('/changes/00000000.amchange');
      await expect(writer.editCaption(initial.source!.token,id('cap'),'body','中断')).rejects.toThrow();h.fs.reject=()=>false;
      const journal=new TransactionJournal(h.fs,limits), tail=(await journal.entries()).at(-1)!;
      const part=journal.path(tail.start.transactionId,'changes/00000000.amchange');await h.fs.writeBytes(part,Uint8Array.of(1,2));
      const cold=h.session();await cold.resolveUnwrittenLocalEdit((await cold.inspectUnwrittenLocalEdit())!);
      const path=journal.path(tail.start.transactionId,'closedLocal.json'),receipt=JSON.parse((await h.fs.readText(path))!);
      const descriptor=receipt.unpreparedParts[0];
      if(defect==='empty')receipt.unpreparedParts=[];
      if(defect==='duplicate')receipt.unpreparedParts.push({...descriptor});
      if(defect==='path')descriptor.path='changes/00000001.amchange';
      if(defect==='negative')descriptor.byteLength=-1;
      if(defect==='fractional')descriptor.byteLength=.5;
      if(defect==='budget')descriptor.byteLength=limits.maxTotalBytes+1;
      if(defect==='extra')descriptor.extra=true;
      if(defect==='hash')descriptor.sha256='A'.repeat(64);
      if(defect==='schema1')receipt.schema='lociview-metadata-closed-local-1';
      await h.fs.writeText(path,json(receipt));const writes=h.fs.writes,rows=structuredClone([...h.rows]);
      await expect(journal.entries()).rejects.toThrow(/closed-local-(part|receipt|directory)/);
      expect(h.fs.writes).toBe(writes);expect([...h.rows]).toEqual(rows);expect(await h.fs.readBytes(part)).toEqual(Uint8Array.of(1,2));
    });

  it('06k bounds an unprepared part before opening its stream', async () => {
    const h=setup(),writer=h.session(),initial=await writer.create(h.records);
    h.fs.reject=p=>p.endsWith('/changes/00000000.amchange');
    await expect(writer.editCaption(initial.source!.token,id('cap'),'body','中断')).rejects.toThrow();h.fs.reject=()=>false;
    const journal=new TransactionJournal(h.fs,limits),tail=(await journal.entries()).at(-1)!;
    const part=journal.path(tail.start.transactionId,'changes/00000000.amchange');await h.fs.writeBytes(part,Uint8Array.of(1));
    const read=h.fs.readStream.bind(h.fs),stream=vi.fn(()=>{throw Error('must not allocate');});
    const probe=vi.spyOn(h.fs,'readStream').mockImplementation(async path=>path===part?{size:limits.maxTotalBytes+1,stream}:read(path));
    const writes=h.fs.writes;await expect(h.session().inspectUnwrittenLocalEdit()).rejects.toThrow('closed-local-part-budget');
    expect(stream).not.toHaveBeenCalled();expect(h.fs.writes).toBe(writes);probe.mockRestore();
  });

  it('06k refuses a part changed while closing and never recreates a deleted historic part', async () => {
    const h=setup(),writer=h.session(),initial=await writer.create(h.records);
    h.fs.reject=p=>p.endsWith('/changes/00000000.amchange');
    await expect(writer.editCaption(initial.source!.token,id('cap'),'body','中断')).rejects.toThrow();h.fs.reject=()=>false;
    const journal=new TransactionJournal(h.fs,limits),tail=(await journal.entries()).at(-1)!;
    const part=journal.path(tail.start.transactionId,'changes/00000000.amchange');await h.fs.writeBytes(part,Uint8Array.of(1,2));
    const cold=h.session(),ticket=(await cold.inspectUnwrittenLocalEdit())!,write=h.fs.writeText.bind(h.fs);
    const race=vi.spyOn(h.fs,'writeText').mockImplementation(async(path,text)=>{
      await write(path,text);if(path.endsWith('/closedLocal.json'))await h.fs.writeBytes(part,Uint8Array.of(3,4));
    });
    await expect(cold.resolveUnwrittenLocalEdit(ticket)).rejects.toThrow('closed-local-part-changed');race.mockRestore();
    expect(await h.fs.readBytes(part)).toEqual(Uint8Array.of(3,4));
    expect(await h.fs.exists(journal.path(tail.start.transactionId,'closedLocal.json'))).toBe(true);
    // Restoring the exact retained part permits validation, not a rewritten closure.
    await h.fs.writeBytes(part,Uint8Array.of(1,2));
    const ready=await h.session().read();expect(ready.state).toBe('ready');
    await h.session().editCaption(ready.source!.token,id('cap'),'body','後続');
    await h.fs.remove(part);const writes=h.fs.writes;
    await expect(journal.entries()).rejects.toThrow('closed-local-part-changed');
    expect((await h.session().read()).state).toBe('repair-required');expect(h.fs.writes).toBe(writes);expect(await h.fs.exists(part)).toBe(false);
  });

  it.each(['extra-history', 'torn-closure', 'unknown-capability', 'corrupt-publication'] as const)
    ('06j refuses %s without erasing or rewriting any evidence', async defect => {
      const h = setup(), writer = h.session(), initial = await writer.create(h.records);
      h.fs.reject = path => path.endsWith('/changes/00000000.amchange');
      await expect(writer.editCaption(initial.source!.token, id('cap'), 'body', '中断')).rejects.toThrow(); h.fs.reject = () => false;
      const journal = new TransactionJournal(h.fs, limits), entries = await journal.entries(), pending = entries.at(-1)!;
      const part = journal.path(pending.start.transactionId, 'changes/00000000.amchange');
      if (defect === 'extra-history') {
        const other = await initial.source!.prepareCaptionText(initial.source!.token, id('cap'), 'body', '別の履歴');
        await underWriteLease(h.fs, () => new MetadataRepository(h.fs, h.storage, limits).persist(pending.start.repositoryId, other));
      }
      if (defect === 'torn-closure') await h.fs.writeText(journal.path(pending.start.transactionId, 'closedLocal.json'), '{');
      if (defect === 'unknown-capability') await h.fs.writeText(journal.path(pending.start.transactionId, 'staging.json'), json({ ...pending.start, requiredCapabilities: ['future-unknown'] }));
      if (defect === 'corrupt-publication') await h.fs.writeText(journal.path(initial.publication!, 'published.json'), json({ ...entries[0]!.publication, exactChangeSetDigest: 'f'.repeat(64) }));
      const before = new Map(await Promise.all((await h.fs.list('')).map(async path => [path, (await h.fs.readBytes(path))!.slice()] as const))), rows = structuredClone([...h.rows]), writes = h.fs.writes;
      const candidate = h.session().inspectUnwrittenLocalEdit();
      await expect(candidate).rejects.toThrow(defect === 'extra-history' ? 'closed-local-repository-changed' :
        defect === 'torn-closure' ? 'receipt-invalid' : defect === 'corrupt-publication' ? 'publication-receipt' : '対応したLociView');
      expect(h.fs.writes).toBe(writes); expect([...h.rows]).toEqual(rows);
      expect(await h.fs.list('')).toEqual([...before.keys()]);
      for (const [path, bytes] of before) expect(await h.fs.readBytes(path), path).toEqual(bytes);
    });

  it('06j rejects forged, cross-Session and stale tickets', async () => {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records);
    h.fs.reject = path => path.endsWith('/changes/00000000.amchange');
    await expect(writer.editCaption(initial.source!.token, id('cap'), 'body', '中断')).rejects.toThrow(); h.fs.reject = () => false;
    const cold = h.session(), ticket = (await cold.inspectUnwrittenLocalEdit())!;
    await expect(cold.resolveUnwrittenLocalEdit({ kind: 'unwritten-local-edit-recovery' })).rejects.toThrow('closed-local-ticket');
    await expect(h.session().resolveUnwrittenLocalEdit(ticket)).rejects.toThrow('closed-local-ticket');
    const ready = await cold.resolveUnwrittenLocalEdit(ticket);
    await cold.editCaption(ready.source!.token, id('cap'), 'body', '次の保存'); const writes = h.fs.writes;
    await expect(cold.resolveUnwrittenLocalEdit(ticket)).rejects.toThrow('closed-local-stale'); expect(h.fs.writes).toBe(writes);
  });

  it('06j never recreates a closure already acknowledged by its ticket', async () => {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records);
    h.fs.reject = path => path.endsWith('/changes/00000000.amchange');
    await expect(writer.editCaption(initial.source!.token, id('cap'), 'body', '中断')).rejects.toThrow(); h.fs.reject = () => false;
    const cold = h.session(), ticket = (await cold.inspectUnwrittenLocalEdit())!;
    await cold.resolveUnwrittenLocalEdit(ticket);
    const journal = new TransactionJournal(h.fs, limits), closed = (await journal.entries()).at(-1)!;
    await h.fs.remove(journal.path(closed.start.transactionId, 'closedLocal.json'));
    const writes = h.fs.writes;
    await expect(cold.resolveUnwrittenLocalEdit(ticket)).rejects.toThrow('closed-local-missing');
    expect(h.fs.writes).toBe(writes); expect(await h.fs.exists(journal.path(closed.start.transactionId, 'closedLocal.json'))).toBe(false);
  });

  it.each(['before-close', 'after-close'] as const)('06j freshly refuses repository data added after issuing a ticket (%s)', async cut => {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records);
    h.fs.reject = path => path.endsWith('/changes/00000000.amchange');
    await expect(writer.editCaption(initial.source!.token, id('cap'), 'body', '中断')).rejects.toThrow(); h.fs.reject = () => false;
    const cold = h.session(), ticket = (await cold.inspectUnwrittenLocalEdit())!;
    const journal = new TransactionJournal(h.fs, limits), start = (await journal.entries()).at(-1)!.start;
    const documentId = new MetadataRepository(h.fs, h.storage, limits).documentId(start.repositoryId);
    const key = JSON.stringify([documentId, 'unexplained']), data = Uint8Array.of(1), rows = structuredClone([...h.rows]), writes = h.fs.writes;
    const write = h.fs.writeText.bind(h.fs), fault = vi.spyOn(h.fs, 'writeText').mockImplementation(async (path, text) => {
      await write(path, text); if (cut === 'after-close' && path.endsWith('/closedLocal.json')) h.rows.set(key, data);
    });
    if (cut === 'before-close') h.rows.set(key, data);
    try { await expect(cold.resolveUnwrittenLocalEdit(ticket)).rejects.toThrow('closed-local-storage-key'); }
    finally { fault.mockRestore(); }
    expect([...h.rows]).toEqual([...rows, [key, data]]);
    const closed = (await journal.entries()).at(-1)!.closedLocal;
    if (cut === 'before-close') { expect(closed).toBeUndefined(); expect(h.fs.writes).toBe(writes); }
    else expect(closed?.resolution).toBe('retain-published-state');
  });

  it.each(['before-write', 'complete-write', 'torn-write'] as const)('06j preserves originals and never overwrites failed closure bytes (%s)', async cut => {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records);
    h.fs.reject = path => path.endsWith('/changes/00000000.amchange');
    await expect(writer.editCaption(initial.source!.token, id('cap'), 'body', '中断')).rejects.toThrow(); h.fs.reject = () => false;
    const cold = h.session(), ticket = (await cold.inspectUnwrittenLocalEdit())!, rows = structuredClone([...h.rows]);
    const write = h.fs.writeText.bind(h.fs);
    const fault = vi.spyOn(h.fs, 'writeText').mockImplementation(async (path, value) => {
      if (!path.endsWith('/closedLocal.json')) return write(path, value);
      if (cut !== 'before-write') await write(path, cut === 'torn-write' ? '{' : value);
      throw Error('closure interrupted');
    });
    await expect(cold.resolveUnwrittenLocalEdit(ticket)).rejects.toThrow('closure interrupted'); fault.mockRestore();
    expect([...h.rows]).toEqual(rows);
    const journal = new TransactionJournal(h.fs, limits), paths = await h.fs.list('v2/metadata/journal/');
    const closurePath = paths.find(path => path.endsWith('/closedLocal.json')), writes = h.fs.writes;
    if (cut === 'torn-write') {
      await expect(cold.resolveUnwrittenLocalEdit(ticket)).rejects.toThrow('receipt-invalid');
      expect(h.fs.writes).toBe(writes); expect(await h.fs.readText(closurePath!)).toBe('{');
    } else {
      const saved = await cold.resolveUnwrittenLocalEdit(ticket);
      expect(saved.source!.originalChanges()).toEqual(initial.source!.originalChanges());
      expect(h.fs.writes).toBe(writes + (cut === 'before-write' ? 1 : 0));
      expect((await journal.entries()).at(-1)!.closedLocal).toBeDefined();
    }
  });

  it.each(['prepared', 'before-publication', 'published'] as const)('06j keeps exact-once cold recovery after a later %s interruption', async cut => {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records);
    h.fs.reject = path => path.endsWith('/changes/00000000.amchange');
    await expect(writer.editCaption(initial.source!.token, id('cap'), 'body', '中断')).rejects.toThrow(); h.fs.reject = () => false;
    const resolved = h.session(), ready = await resolved.resolveUnwrittenLocalEdit((await resolved.inspectUnwrittenLocalEdit())!);
    const write = h.fs.writeText.bind(h.fs), marker = cut === 'prepared' ? '/blobsVerified.json' : '/published.json';
    const fault = vi.spyOn(h.fs, 'writeText').mockImplementation(async (path, value) => {
      if (path.endsWith(marker) && cut === 'before-publication') throw Error('next edit interrupted');
      await write(path, value); if (path.endsWith(marker)) throw Error('next edit interrupted');
    });
    await expect(resolved.editCaption(ready.source!.token, id('cap'), 'body', '次の編集は一度だけ')).rejects.toThrow(); fault.mockRestore();
    const cold = h.session(), result = await cold.retry();
    expect(result.state).toBe('ready'); expect(result.source!.originalChanges()).toHaveLength(initial.source!.originalChanges().length + 1);
    expect(textCandidates(result.source!, 'body')).toEqual([{ kind: 'value', value: '次の編集は一度だけ' }]);
    const writes = h.fs.writes; expect((await cold.retry()).source!.originalChanges()).toEqual(result.source!.originalChanges()); expect(h.fs.writes).toBe(writes);
  });

  it.each(['unknown-key', 'queued-change', 'snapshot-hash'] as const)('06j refuses unexplained physical repository data (%s)', async defect => {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records);
    h.fs.reject = path => path.endsWith('/changes/00000000.amchange');
    await expect(writer.editCaption(initial.source!.token, id('cap'), 'body', '中断')).rejects.toThrow(); h.fs.reject = () => false;
    const journal = new TransactionJournal(h.fs, limits), start = (await journal.entries()).at(-1)!.start;
    const documentId = new MetadataRepository(h.fs, h.storage, limits).documentId(start.repositoryId);
    if (defect === 'unknown-key') h.rows.set(JSON.stringify([documentId, 'unexplained']), Uint8Array.of(1));
    if (defect === 'queued-change') {
      const first = await initial.source!.prepareCaptionText(initial.source!.token, id('cap'), 'body', '未保存の依存'),
        later = await first.prepareCaptionText(first.token, id('cap'), 'body', '依存だけ欠損した変更');
      const doc = A.load<Record<string, any>>(later.encodeFullSource()), bytes = A.saveSince(doc, first.heads);
      h.rows.set(JSON.stringify([documentId, 'incremental', await digest(bytes)]), bytes);
      // The normal loader cannot expose the queued operation through getAllChanges.
      expect((await new MetadataRepository(h.fs, h.storage, limits).read(start.repositoryId, start.proof))!.originalChanges()).toEqual(initial.source!.originalChanges());
    }
    if (defect === 'snapshot-hash') {
      const [key, bytes] = [...h.rows].find(([key]) => JSON.parse(key)[1] === 'snapshot')!;
      h.rows.delete(key); h.rows.set(JSON.stringify([documentId, 'snapshot', 'f'.repeat(64)]), bytes);
    }
    const rows = structuredClone([...h.rows]), writes = h.fs.writes;
    await expect(h.session().inspectUnwrittenLocalEdit()).rejects.toThrow(defect === 'queued-change' ? 'closed-local-storage-dependencies' : defect === 'snapshot-hash' ? 'closed-local-storage-hash' : 'closed-local-storage-key');
    expect([...h.rows]).toEqual(rows); expect(h.fs.writes).toBe(writes);
    expect((await journal.entries()).at(-1)!.closedLocal).toBeUndefined();
  });

  it('06j accepts valid overlapping snapshots in either row order without compaction or writes', async () => {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records);
    const [old] = A.applyChanges(A.init<Record<string, any>>(), [initial.source!.originalChanges()[0]!]);
    const oldBytes = A.save(old), journal = new TransactionJournal(h.fs, limits), root = (await journal.entries())[0]!;
    const documentId = new MetadataRepository(h.fs, h.storage, limits).documentId(root.start.repositoryId);
    h.rows.set(JSON.stringify([documentId, 'snapshot', await digest(new TextEncoder().encode(A.getHeads(old).join('')))]), oldBytes);
    h.fs.reject = path => path.endsWith('/changes/00000000.amchange');
    await expect(writer.editCaption(initial.source!.token, id('cap'), 'body', '中断')).rejects.toThrow(); h.fs.reject = () => false;
    const rows = [...h.rows].reverse(); h.rows.clear(); for (const [key, bytes] of rows) h.rows.set(key, bytes);
    const cold = h.session(), ticket = await cold.inspectUnwrittenLocalEdit(); expect(ticket).not.toBeNull();
    expect((await cold.resolveUnwrittenLocalEdit(ticket!)).source!.originalChanges()).toEqual(initial.source!.originalChanges());
    expect([...h.rows]).toEqual(rows);
  });

  it.each([1, 4, -1])('06j refuses a truncated incremental with a correct storage digest (%s bytes)', async length => {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records);
    h.fs.reject = path => path.endsWith('/changes/00000000.amchange');
    await expect(writer.editCaption(initial.source!.token, id('cap'), 'body', '中断')).rejects.toThrow(); h.fs.reject = () => false;
    const journal = new TransactionJournal(h.fs, limits), start = (await journal.entries()).at(-1)!.start;
    const next = await initial.source!.prepareCaptionText(initial.source!.token, id('cap'), 'body', '未保存');
    const document = A.load<Record<string, any>>(next.encodeFullSource());
    let bytes: Uint8Array;
    try { bytes = A.saveSince(document, initial.source!.heads).slice(0, length); } finally { A.free(document); }
    const documentId = new MetadataRepository(h.fs, h.storage, limits).documentId(start.repositoryId);
    h.rows.set(JSON.stringify([documentId, 'incremental', await digest(bytes)]), bytes);
    const rows = structuredClone([...h.rows]), writes = h.fs.writes;
    await expect(h.session().inspectUnwrittenLocalEdit()).rejects.toThrow();
    expect([...h.rows]).toEqual(rows); expect(h.fs.writes).toBe(writes);
    expect((await journal.entries()).at(-1)!.closedLocal).toBeUndefined();
  });

  it('rejects corrupt retained bytes without changing the previous publication or erasing evidence', async () => {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records); h.fault.save = true;
    await expect(writer.editCaption(initial.source!.token, id('cap'), 'body', '保留')).rejects.toThrow();
    const journal = new TransactionJournal(h.fs, limits), p = (await journal.entries()).at(-1)!.prepared!;
    const path = journal.path(p.start.transactionId, 'changes/00000000.amchange'), bytes = (await h.fs.readBytes(path))!;
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1; await h.fs.writeBytes(path, bytes);
    h.fault.save = false; const writes = h.fault.writes;
    await expect(h.session().retry()).rejects.toThrow(/journal-part-digest/);
    expect((await h.session().read()).source!.token).toBe(initial.source!.token); expect(h.fault.writes).toBe(writes);
    expect(await h.fs.readBytes(path)).toEqual(bytes);
  });

  it('preserves concurrent local history on recovery and does not turn a pending title into a stale overwrite', async () => {
    const h = setup(), writer = h.session(), initial = await writer.create(h.records); h.fault.save = true;
    await expect(writer.editCaption(initial.source!.token, id('cap'), 'title', '手元')).rejects.toThrow();
    h.fault.save = false;
    const other = await initial.source!.prepareCaptionText(initial.source!.token, id('cap'), 'title', '並行変更');
    const start = (await new TransactionJournal(h.fs, limits).entries())[0]!.start;
    await underWriteLease(h.fs, () => new MetadataRepository(h.fs, h.storage, limits).persist(start.repositoryId, other));
    const final = await h.session().retry();
    expect(final.state).toBe('ready'); expect(textCandidates(final.source!, 'title')).toHaveLength(2);
    expect(textCandidates(final.source!, 'title')).toEqual(expect.arrayContaining([{ kind: 'value', value: '手元' }, { kind: 'value', value: '並行変更' }]));
    await expect(h.session().editCaption(final.source!.token, id('cap'), 'title', '自動勝者')).rejects.toThrow(/caption-unresolved/);
  });

  it('read-only missing storage cannot seed a replacement repository identity', async () => {
    const h = setup(), first = await h.session().create(h.records);
    h.rows.delete(JSON.stringify(['storage-adapter-id'])); const writes = h.fault.writes;
    expect((await h.session().read()).state).toBe('repair-required');
    expect(h.fault.writes).toBe(writes); expect(first.source).not.toBeNull();
  });

  it('missing/suspect inventory prevents cold content reuse and new Caption acknowledgment', async () => {
    const h = setup(), first = await h.session().create(h.records), reads = h.fault.bodies;
    h.setPresence('missing');
    await expect(h.session().editCaption(first.source!.token, id('cap'), 'body', '禁止')).rejects.toThrow(/provider-not-ready|command-not-ready/);
    h.setPresence('suspect');
    await expect(h.session().editCaption(first.source!.token, id('cap'), 'body', '禁止')).rejects.toThrow(/provider-not-ready|command-not-ready/);
    expect(h.fault.bodies).toBe(reads);
    expect((await h.session().read()).state).toBe('repair-required');
  });

  it('rejects valid but stale published heads that omit the acknowledged transaction', async () => {
    const h = setup(), writer = h.session(), first = await writer.create(h.records);
    const second = await writer.editCaption(first.source!.token, id('cap'), 'body', '新しい本文');
    const journal = new TransactionJournal(h.fs, limits), entries = await journal.entries();
    const path = journal.path(second.publication!, 'published.json');
    await h.fs.writeText(path, json({ ...entries[1]!.publication!, heads: entries[0]!.publication!.heads }));
    expect((await h.session().read()).state).toBe('repair-required');
  });

  it('canonical null receipts are corruption, not write-once absence', async () => {
    const fs = new FaultFS(), path = 'v2/metadata/receipt.json';
    await fs.writeText(path, 'null');
    await expect(writeReceipt(fs, path, { value: 1 }, limits)).rejects.toThrow(/receipt-invalid/);
    expect(await fs.readText(path)).toBe('null');
  });

  it('normalizes only new author input, while preserving its exact retained/reopened change bytes', async () => {
    const h = setup(), writer = h.session(), first = await writer.create(h.records);
    const edited = await writer.editCaption(first.source!.token, id('cap'), 'title', 'e\u0301');
    expect(textCandidates(edited.source!, 'title')).toEqual([{ kind: 'value', value: 'é' }]);
    expect((await h.session().read()).source!.originalChanges()).toEqual(edited.source!.originalChanges());
  });

  it.each([false, true])('retains exact concurrent originals through storage traversal reordering (right first: %s)', async rightFirst => {
    const h = setup(), first = (await h.session().create(h.records)).source!;
    const change = (source: ProjectMetadataSource, actor: string, field: string, value: string) => {
      const doc = A.load<Record<string, any>>(source.encodeFullSource(), { actor });
      const next = A.change(doc, { time: 0 }, draft => { draft.captionsById[id('cap')][field] = new A.ImmutableString(json(value)); });
      return ProjectMetadataSource.reopen(A.getAllChanges(next), source.proof, limits);
    };
    const left = change(first, '11'.repeat(16), 'title', '一巡目の題名'), right = change(first, 'ee'.repeat(16), 'body', '一巡目の本文');
    const joined = left.appendOriginal(right.originalChanges());
    const nextLeft = change(joined, '22'.repeat(16), 'title', '二巡目の題名'), nextRight = change(joined, 'dd'.repeat(16), 'body', '二巡目の本文');
    const local = rightFirst ? nextRight : nextLeft, remote = rightFirst ? nextLeft : nextRight;
    const expected = local.appendOriginal(remote.originalChanges());
    const storage: MetadataStorageFactory = () => {
      const base = h.storage();
      return { ...base, loadRange: async prefix => (await base.loadRange(prefix)).reverse() };
    };
    const repository = new MetadataRepository(h.fs, storage, limits);
    const repositoryId = (await new TransactionJournal(h.fs, limits).entries())[0]!.start.repositoryId;
    const originals = (source: ProjectMetadataSource) => source.originalChanges().map(bytes => [A.decodeChange(bytes).hash, [...bytes]]).sort(([a], [b]) => String(a).localeCompare(String(b)));
    for (const target of [rightFirst ? right : left, joined, local, expected]) {
      let failure: unknown, verified: ProjectMetadataSource | undefined;
      try { verified = await underWriteLease(h.fs, () => repository.persist(repositoryId, target)); } catch (error) { failure = error; }
      const stored = (await new MetadataRepository(h.fs, storage, limits).read(repositoryId, first.proof))!;
      expect(stored.token).toBe(target.token); expect(originals(stored)).toEqual(originals(target));
      expect(failure).toBeUndefined();
      expect(verified?.token).toBe(target.token); expect(originals(verified!)).toEqual(originals(stored));
    }
    const actual = (await new MetadataRepository(h.fs, storage, limits).read(repositoryId, first.proof))!;
    expect(textCandidates(actual, 'title')).toEqual([{ kind: 'value', value: '二巡目の題名' }]);
    expect(textCandidates(actual, 'body')).toEqual([{ kind: 'value', value: '二巡目の本文' }]);
  });

  it('receives two concurrent rounds with reordered storage chunks, cold reopens and continues without reauthoring or replay writes', async () => {
    const h = setup();
    const storage: MetadataStorageFactory = () => {
      const base = h.storage(); return { ...base, loadRange: async prefix => (await base.loadRange(prefix)).reverse() };
    };
    const session = () => new MetadataProjectSession(h.fs, storage, limits, h.verifier), writer = session(), first = await writer.create(h.records);
    const originals = (source: ProjectMetadataSource) => source.originalChanges().map(bytes => [A.decodeChange(bytes).hash, [...bytes]]).sort(([a], [b]) => String(a).localeCompare(String(b)));
    const local1 = await writer.editCaption(first.source!.token, id('cap'), 'body', '手元の一巡目');
    const remote1 = await first.source!.prepareCaptionText(first.source!.token, id('cap'), 'title', '相手の一巡目');
    const merged1 = await writer.receiveFullSource(local1.source!.token, fullSource(remote1));
    const local2 = await writer.editCaption(merged1.source!.token, id('cap'), 'body', '手元の二巡目');
    const remote2 = await merged1.source!.prepareCaptionText(merged1.source!.token, id('cap'), 'title', '相手の二巡目');
    const expected = local2.source!.appendOriginal(remote2.originalChanges()), done = await writer.receiveFullSource(local2.source!.token, fullSource(remote2));
    expect(done.state).toBe('ready'); expect(originals(done.source!)).toEqual(originals(expected));
    const cold = session(), reopened = await cold.read(), journal = new TransactionJournal(h.fs, limits), entries = await journal.entries();
    expect(reopened.state).toBe('ready'); expect(reopened.source!.heads).toEqual(expected.heads); expect(originals(reopened.source!)).toEqual(originals(expected));
    expect(textCandidates(reopened.source!, 'title')).toEqual([{ kind: 'value', value: '相手の二巡目' }]);
    expect(textCandidates(reopened.source!, 'body')).toEqual([{ kind: 'value', value: '手元の二巡目' }]);
    const writes = { metadata: h.fault.writes, files: h.fs.writes };
    expect((await cold.receiveFullSource(reopened.source!.token, fullSource(remote2))).publication).toBe(done.publication);
    expect(await journal.entries()).toEqual(entries); expect({ metadata: h.fault.writes, files: h.fs.writes }).toEqual(writes);
    const continued = await cold.editCaption(reopened.source!.token, id('cap'), 'body', '再開後の追記');
    expect(continued.state).toBe('ready'); expect(originals(continued.source!)).toEqual(expect.arrayContaining(originals(expected)));
    expect(await journal.entries()).toHaveLength(entries.length + 1);
  });

  it('valid additional local heads after metadata-durable/pre-publication interruption remain recoverable', async () => {
    const h = setup(), writer = h.session(), first = await writer.create(h.records);
    h.fs.reject = path => path.endsWith('/published.json');
    await expect(writer.editCaption(first.source!.token, id('cap'), 'body', '元の変更')).rejects.toThrow();
    const start = (await new TransactionJournal(h.fs, limits).entries())[0]!.start;
    const repository = new MetadataRepository(h.fs, h.storage, limits);
    const stored = (await repository.read(start.repositoryId, start.proof))!;
    const concurrent = await first.source!.prepareCaptionText(first.source!.token, id('cap'), 'title', '追加の変更');
    await underWriteLease(h.fs, () => repository.persist(start.repositoryId, stored.appendOriginal(concurrent.originalChanges())));
    h.fs.reject = () => false;
    const done = await h.session().retry();
    expect(done.state).toBe('ready');
    expect(textCandidates(done.source!, 'body')).toEqual([{ kind: 'value', value: '元の変更' }]);
    expect(textCandidates(done.source!, 'title')).toEqual([{ kind: 'value', value: '追加の変更' }]);
  });

  it('08b refuses an immutable anonymous recovery start when extra durable heads introduce a named change', async () => {
    const h = setup(), writer = h.session(), first = await writer.create(h.records);
    h.fs.reject = path => path.endsWith('/published.json');
    await expect(writer.editCaption(first.source!.token, id('cap'), 'body', '元の変更')).rejects.toThrow();
    const journal = new TransactionJournal(h.fs, limits), entries = await journal.entries(), start = entries[0]!.start;
    const repository = new MetadataRepository(h.fs, h.storage, limits), stored = (await repository.read(start.repositoryId, start.proof))!;
    const named = first.source!.prepareEdit(first.source!.token, { kind: 'editCaption', captionId: id('cap'), edits: { title: '追加の名前付き変更' } }, first.provider!, 'c'.repeat(32), undefined, { kind: 'self-declared', name: '別の編集者' });
    await underWriteLease(h.fs, () => repository.persist(start.repositoryId, stored.appendOriginal(named.originalChanges())));
    h.fs.reject = () => false;
    await expect(h.session().retry()).rejects.toThrow();
    const after = await journal.entries(); expect(after.at(-1)!.publication).toBeNull();
    expect(after.at(-1)!.start).toEqual(entries.at(-1)!.start);
    expect((await repository.read(start.repositoryId, start.proof))!.includesDeclaredEditorNames).toBe(true);
    expect((await h.session().read()).state).toBe('pending');
  });
  it.each(['missing', 'corrupt'] as const)('returns no durable source when adapter readback is %s', async fault => {
    const h = setup(), first = await h.session().create(h.records);
    const start = (await new TransactionJournal(h.fs, limits).entries())[0]!.start;
    const repository = new MetadataRepository(h.fs, h.storage, limits);
    const doc = A.change(A.load<Record<string, any>>(first.source!.encodeFullSource()), { time: 0 }, draft => {
      draft.captionsById[id('cap')].body = new A.ImmutableString(json('保存後照合の故障試験'));
    });
    const target = ProjectMetadataSource.reopen(A.getAllChanges(doc), first.source!.proof, limits);
    h.fault.afterSave = () => {
      if (fault === 'missing') h.rows.clear();
      else for (const key of h.rows.keys()) h.rows.set(key, new Uint8Array([1, 2, 3]));
    };
    let returned: ProjectMetadataSource | undefined;
    await expect(underWriteLease(h.fs, async () => { returned = await repository.persist(start.repositoryId, target); })).rejects.toThrow();
    expect(returned).toBeUndefined();
  });
  it('fails closed on lost authority after an adapter write; the next retry may use the already stored exact changes', async () => {
    const h = setup(), writer = h.session(), first = await writer.create(h.records);
    let lost = false, active = 0;
    const assert = () => { if (lost) throw Error('synthetic lost lease'); };
    const authority: ProjectMutationAuthority = {
      sessionMode: 'edit', accessState: 'editable', accessDetail: 'test', assertEditable: assert,
      assertSourceSnapshotProtected: assert, assertWorkspaceWriteAuthorized: assert,
      beginWorkspaceWrite: () => { assert(); active++; return () => { active--; }; }, subscribeAccess: () => () => {},
    };
    Object.defineProperty(h.fs, 'mutationAuthority', { value: authority });
    h.fault.afterSave = () => { lost = true; };
    await expect(writer.editCaption(first.source!.token, id('cap'), 'body', '失権前')).rejects.toThrow(/lost lease/);
    expect(active).toBe(0); expect((await h.session().read()).state).toBe('pending');
    h.fault.afterSave = () => {}; lost = false;
    expect((await h.session().retry()).state).toBe('ready');
  });
});


describe('scene membership inherited-value conflict recovery', () => {
  it.each(['bindingId', 'anchor'] as const)('writes a single causal absent choice even when both clients already removed %s', async field => {
    const model = field === 'bindingId', map = model ? 'sceneAssetMembershipsById' : 'sceneCaptionMembershipsById';
    const membershipId = model ? id('sam') : id('scm'), r = fixture();
    r.schema = { major: 2, minor: 1 };
    r[map][membershipId][field] = model ? id('bnd') : r.captionsById[id('cap')].anchor;
    const initial = ProjectMetadataSource.bootstrap(r.schema, r.identity, limits, {semanticProfile:'map2'}).initialize(r);
    const base = A.load<Record<string, any>>(initial.encodeFullSource());
    const remove = () => A.change(A.clone(base), doc => { delete doc[map][membershipId][field]; });
    const merged = ProjectMetadataSource.fromFullSource(A.save(A.merge(remove(), remove())), initial.proof, limits);
    const verifier = developmentContentVerifier([{variantFamilyId:id('fam'),representationId:id('rep'),payloadDigest:r.representationsById[id('rep')].payloadDigest}],developmentContentBytes);
    const p = await readProjectScene(merged.read(), limits, verifier);
    if (p.kind !== 'scene-provider') throw Error('Provider');
    const candidate = (source: ProjectMetadataSource) => {
      const inspection = inspectAtomicHistory(source.read().history, limits);
      if (inspection.kind === 'rejected') throw Error('History');
      return inspection.fields.find(f => f.path.join('/') === [map,membershipId,field].join('/'))!.candidates;
    };
    const duplicates = candidate(merged);
    expect(duplicates.map(c => c.value)).toEqual([{kind:'absent'}, {kind:'absent'}]);
    const before = merged.originalChanges();
    const resolved = merged.prepareEdit(merged.token, { kind:model?'resolveScenePlacement':'resolveScenePin',
      sceneId:id('scn'),membershipId,operationId:duplicates[0]!.operationId }, p, '1'.repeat(32));
    const cold = ProjectMetadataSource.fromFullSource(resolved.encodeFullSource(), resolved.proof, limits);
    expect(cold.originalChanges().slice(0,before.length)).toEqual(before);
    expect(candidate(cold)).toHaveLength(1);
    expect(candidate(cold)[0]!.value).toEqual({kind:'absent'});
    expect(candidate(cold)[0]!.operationId).not.toBe(duplicates[0]!.operationId);
  });
});
