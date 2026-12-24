import { describe, expect, it, vi } from 'vitest';
import { parseJsonWithoutDuplicateMembers } from '../src/core/json';
import { canonical, immutableDigest } from '../src/domain/projectGraphSupport';
import type { JsonValue } from '../src/domain/values';
import { PACKAGE_LIMITS as L, SUMMARY_FIELDS, type Entry, type PackageManifest, type PackagePurpose } from '../src/projectPackage/contract';
import { checkPackageEntryTable, packageByteHash, PackageControlError, readManifestControl } from '../src/projectPackage/manifest';
import '@automerge/automerge'; // Node-only Wasm initialization.
import * as A from '@automerge/automerge/slim';
import { ZipReader, BlobReader, Uint8ArrayWriter, configure } from '@zip.js/zip.js';
import { fixture, limits as valueLimits } from './helpers/projectRecordsFixture';
import { portablePng, fixturePngDecoder } from './helpers/portableHeicFixtures';
import { inspectValidationPng } from '../src/projectFiles/png';
import { inspectFreshValidationGlb } from '../src/projectFiles/glb';
import { ProjectMetadataSource, type MetadataLimits } from '../src/projectMetadata/source';
import { readProjectScene } from '../src/scene/projectProvider';
import { developmentContentVerifier, developmentContentBytes } from '../poc/scene-history/content-verifier';
import { WorkspaceSourceCapture } from '../src/projectPackage/workspaceSource';
import { WorkspaceArchive, writeWorkspaceArchive, workspaceInputChunks, prepareWorkspaceManifest, writeCausalArchive } from '../src/projectPackage/workspaceArchive';
import { VerifiedContributionBase, ContributionSourceCapture, ContributionArchive } from '../src/projectPackage/contributionSource';
import { prepareContributionManifest, writeContributionArchive } from '../src/projectPackage/contributionArchive';
import { CONTRIBUTION_RECONSTRUCTION, verifyContributionEvidence, verifyFrozenBase, type ContributionEvidenceInput } from '../src/projectPackage/contributionEvidence';
import { planRemoteChanges } from '../src/projectMetadata/remote';
import { PackageArchive } from '../src/projectPackage/zipArchive';
import { ZipCrc32 } from '../src/projectPackage/zipChecks';
import * as taskYield from '../src/core/taskYield';
import type { JsonObject } from '../src/domain/values';
import { OriginBlobStore } from '../src/projectMetadata/blobStore';
import { protectedWorkspaceInventory } from '../src/projectPackage/protectedInventory';
import { fixtureMedia } from '../src/harness/projectScene/mediaHistory';
import { BackupSourceCapture } from '../src/projectPackage/backupSource';
import { BackupArchive, prepareBackupManifest, writeBackupArchive } from '../src/projectPackage/backupArchive';
import { backupEncode, readBackupBases, type BackupBaseRecord } from '../src/projectPackage/backupEvidence';
import { CleanSourceCapture, inspectCleanSource } from '../src/projectPackage/cleanSource';
import { CleanArchive, writeCleanArchive } from '../src/projectPackage/cleanArchive';
import { selectCleanRecords, rebuildCleanRecords } from '../src/projectPackage/cleanRecords';
import { prepareReviewSnapshot } from '../src/projectPackage/reviewSelection';
import { inspectReviewSnapshot, readReviewSnapshot, prepareReviewEdit, reviewCapabilities, reviewSceneValues } from '../src/projectPackage/reviewSnapshot';
import { ReviewSourceCapture } from '../src/projectPackage/reviewSource';
import { planSceneAppend, validatePreparedSceneAppend, type SceneAppendInput } from '../src/projectPackage/sceneAppend';
import { createFixtureModel } from '../src/harness/projectScene/modelClosure';
import { glb, lockManager, TestFS } from './helpers/projectFileFixtures';
import { prepareValidationProject } from '../src/projectFiles/initialProject';
import { ValidationContent } from '../src/projectFiles/content';
import { validationModelFacts, validationReceivedFacts } from '../src/projectFiles/modelFacts';
import { json, newId, registerReadOperation, underWriteLease } from '../src/projectMetadata/persistence';
import { outputJobKeys, validateOutputProtection, withOutputJobDiscovery } from '../src/projectPackage/outputJobs';
import { readRestoreControls } from '../src/projectPackage/restoreControls';
import { receiveJobKeys, withReceiveJobDiscovery } from '../src/projectPackage/receiveJobs';
import { OutputIntegrityRead } from '../src/projectPackage/outputIntegrityRead';
import { assertReviewEditSlot } from '../src/projectPackage/reviewEditControls';
import { ReviewCopyInputJob } from '../src/projectPackage/reviewCopyInput';
import { BackupOutputJob } from '../src/projectPackage/backupOutputJob';
import { assertOutputSpace } from '../src/projectPackage/outputSpace';
import { WorkspaceBaseStore } from '../src/projectPackage/workspaceBases';
import { WorkspaceOutputJob } from '../src/projectPackage/outputJob';
import { ReviewArchive, writeReviewArchive } from '../src/projectPackage/reviewArchive';
import { MemoryFS } from '../src/platform/fs';

type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };
type Fixture<P extends PackagePurpose> = Mutable<PackageManifest & { purpose: P }>;
const hash = (n: number) => n.toString(16).padStart(64, '0');
const id = (prefix: string, n = 1) => `${prefix}_${n.toString(16).padStart(32, '0')}`;
const encode = (s: string) => new TextEncoder().encode(s);
const descriptor = (path: string, n: number, byteLength = 17): Entry => ({ path, sha256: hash(n), byteLength });
const metadataLimits: MetadataLimits = { ...valueLimits, maxWork: 1_000_000, maxChanges: 100,
  maxChangeBytes: 1_000_000, maxTotalBytes: 4_000_000, maxOperations: 10_000 };
function map2Records() {
  const records = fixture(); records.schema.minor = 1;
  records.assetsById[id('ast')].pinScale = 2;
  records.captionsById[id('cap')].anchor = { kind: 'unplaced', ownerAssetId: id('ast') };
  records.materialOverridesById[id('ovr')].appearance = { chroma: { enabled: false, keyColorSrgb: [0, 1, 0], tolerance: 0.2, softness: 0.5 } };
  return records;
}
async function workspaceFixture(semanticProfile: 'map1' | 'map2' = 'map1', records = semanticProfile === 'map2' ? map2Records() : fixture(), editorName?: string) {
  let source = ProjectMetadataSource.bootstrap(records.schema, records.identity, metadataLimits, { semanticProfile }).initialize(records);
  const rep = records.representationsById[id('rep')];
  let provider = await readProjectScene(source.read(), metadataLimits, developmentContentVerifier([
    { variantFamilyId: rep.variantFamilyId, representationId: rep.id, payloadDigest: rep.payloadDigest },
  ]));
  if (editorName) {
    source = source.prepareEdit(source.token, { kind: 'editCaption', captionId: id('cap'), edits: { title: 'Attributed title' } }, provider, 'a'.repeat(32), undefined, { kind: 'self-declared', name: editorName });
    provider = await readProjectScene(source.read(), metadataLimits, developmentContentVerifier([
      { variantFamilyId: rep.variantFamilyId, representationId: rep.id, payloadDigest: rep.payloadDigest },
    ]));
  }
  const bodies = new Map<string, Uint8Array>();
  for (const record of [rep, ...Object.values(records.mediaResourcesById)] as JsonObject[])
    bodies.set((record.blob as JsonObject).digest as string, (await developmentContentBytes(record))!);
  const store: Pick<OriginBlobStore, 'openReadOnly'> = { openReadOnly: async ref => {
    const bytes = bodies.get(ref.digest as string)!;
    return { size: bytes.length, stream: () => new Blob([bytes as BlobPart]).stream() };
  } };
  const capture = await WorkspaceSourceCapture.prepare({ read: async () => ({ state: 'ready', source, provider, publication: 'fixture-publication' }) },
    source.token, store, metadataLimits);
  const options = { packageId: id('pkg'), createdByVersion: '0.0.1' };
  const parts: BlobPart[] = [];
  const generated = await writeWorkspaceArchive(capture, store, new WritableStream({ write(bytes) { parts.push(bytes.slice() as BlobPart); } }), options);
  return { source, capture, store, bodies, options, generated, file: new Blob(parts) };
}

// Independent fixed ZIP32 fixture encoder: no production CRC/writer/inspector calls.
const fixtureCrc = (bytes: Uint8Array) => {
  let crc = 0xffffffff;
  for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
  return (crc ^ 0xffffffff) >>> 0;
};
function fixedZip(entries: readonly { path: string; bytes: Uint8Array }[]): Blob {
  const locals: BlobPart[] = [], directory: BlobPart[] = []; let offset = 0, centralSize = 0;
  for (const { path, bytes } of entries) {
    const name = encode(path), local = new Uint8Array(30 + name.length), central = new Uint8Array(46 + name.length), descriptor = new Uint8Array(16);
    const l = new DataView(local.buffer), c = new DataView(central.buffer), d = new DataView(descriptor.buffer), crc = fixtureCrc(bytes);
    l.setUint32(0, 0x04034b50, true); l.setUint16(4, 20, true); l.setUint16(6, 0x0808, true); l.setUint16(12, 33, true);
    l.setUint16(26, name.length, true); local.set(name, 30);
    d.setUint32(0, 0x08074b50, true); d.setUint32(4, crc, true); d.setUint32(8, bytes.length, true); d.setUint32(12, bytes.length, true);
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0808, true); c.setUint16(14, 33, true);
    c.setUint32(16, crc, true); c.setUint32(20, bytes.length, true); c.setUint32(24, bytes.length, true); c.setUint16(28, name.length, true);
    c.setUint32(42, offset, true); central.set(name, 46);
    locals.push(local, bytes as BlobPart, descriptor); directory.push(central); offset += local.length + bytes.length + 16; centralSize += central.length;
  }
  const end = new Uint8Array(22), e = new DataView(end.buffer); e.setUint32(0, 0x06054b50, true);
  e.setUint16(8, entries.length, true); e.setUint16(10, entries.length, true); e.setUint32(12, centralSize, true); e.setUint32(16, offset, true);
  return new Blob([...locals, ...directory, end]);
}
async function unpackFixture(file: Blob) {
  const bytes = new Uint8Array(await file.arrayBuffer()), v = new DataView(bytes.buffer), end = bytes.length - 22;
  let at = v.getUint32(end + 16, true); const entries: { path: string; bytes: Uint8Array }[] = [];
  for (let i = 0; i < v.getUint16(end + 8, true); i++) {
    const size = v.getUint32(at + 24, true), nameLength = v.getUint16(at + 28, true), local = v.getUint32(at + 42, true);
    entries.push({ path: new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength)), bytes: bytes.slice(local + 30 + nameLength, local + 30 + nameLength + size) });
    at += 46 + nameLength;
  }
  return entries;
}

async function blockScanFixture(length = 2 * 1_048_576 + 65_539) {
  const h = await workspaceFixture(), entries = await unpackFixture(h.file), old = entries.at(-1)!;
  const body = Uint8Array.from({ length }, (_, i) => (i * 37 + 11) % 251);
  const digest = packageByteHash(body), path = `blobs/sha256/${digest}`;
  const manifest = JSON.parse(new TextDecoder().decode(entries[0]!.bytes));
  manifest.blobs = manifest.blobs.map((e: Entry) => e.path === old.path ? { path, byteLength: body.length, sha256: digest } : e)
    .sort((a: Entry, b: Entry) => a.path < b.path ? -1 : 1);
  recount(manifest);
  const bodies = new Map(entries.slice(3).map(e => [e.path, e.bytes])); bodies.delete(old.path); bodies.set(path, body);
  const file = fixedZip([{ path: 'manifest.json', bytes: encode(canonical(manifest)) },
    { path: 'manifest.sha256', bytes: encode(packageByteHash(encode(canonical(manifest)))) }, entries[2]!,
    ...manifest.blobs.map((e: Entry) => ({ path: e.path, bytes: bodies.get(e.path)! }))]);
  return { file, body, path };
}

describe('selected-Scene review snapshot (not View activation or external saving)', () => {
  it('08b excludes only history declarations from Review/Clean while retaining literal caption names', async () => {
    const sentinel = 'PRIVATE_EDITOR_SENTINEL', f = await workspaceFixture('map1', undefined, sentinel);
    const rep = fixture().representationsById[id('rep')], provider = await readProjectScene(f.source.read(), metadataLimits, developmentContentVerifier([
      { variantFamilyId: rep.variantFamilyId, representationId: rep.id, payloadDigest: rep.payloadDigest },
    ]));
    const source = f.source.prepareEdit(f.source.token, { kind: 'editCaption', captionId: id('cap'), edits: { body: sentinel } }, provider, 'b'.repeat(32));
    const p = await readProjectScene(source.read(), metadataLimits, developmentContentVerifier([
      { variantFamilyId: rep.variantFamilyId, representationId: rep.id, payloadDigest: rep.payloadDigest },
    ]));
    const host = { read: async () => ({ state: 'ready' as const, source, provider: p, publication: 'privacy' }) };
    const clean = await CleanSourceCapture.prepare(host, source.token, f.store, metadataLimits);
    expect(clean.output.editorDeclarations()).toEqual([]); clean.output.assertFreshInitialization();
    expect(clean.output.read().history.changes).toHaveLength(2);
    const review = await ReviewSourceCapture.prepare(host, source.token, { sceneId: id('scn') }, f.store, metadataLimits);
    const parts: BlobPart[] = [];
    await writeReviewArchive(review, f.store, new WritableStream({ write(b) { parts.push(b.slice() as BlobPart); } }), f.options);
    const archive = await PackageArchive.inspect(new Blob(parts));
    expect(archive.control.manifest.requiredCapabilities).toBeUndefined();
    const snapshot = new TextDecoder().decode(await archive.entryBytes('review.json', L.snapshotBytes));
    expect(snapshot).toContain(sentinel); // Authored text is intentionally not anonymized.
    expect(snapshot).not.toContain('self-declared'); expect(snapshot).not.toContain('transaction:v2');
    const chunks: BlobPart[] = [];
    await writeCleanArchive(clean, f.store, new WritableStream({ write(b) { chunks.push(b.slice() as BlobPart); } }), f.options);
    expect((await PackageArchive.inspect(new Blob(chunks))).control.manifest.requiredCapabilities).toBeUndefined();
  });
  const make = (records: Record<string, any>) => ProjectMetadataSource.bootstrap(records.schema, records.identity, metadataLimits).initialize(records);
  const change = (source: ProjectMetadataSource, fn: (d: Record<string, any>) => void) =>
    ProjectMetadataSource.fromFullSource(A.save(A.change(A.load<Record<string, any>>(source.encodeFullSource()), fn)), source.proof, metadataLimits);
  const value = (v: JsonValue) => new A.ImmutableString(canonical(v));
  it('preserves map2 fields, ownerless and transform-free owned records through clean/review and cold capture replay', async () => {
    const records = map2Records();
    records.assetsById[id('ast', 2)] = { ...records.assetsById[id('ast')], id: id('ast', 2), assetFrameId: id('frm', 9),
      status: { kind: 'unresolved', reason: 'missingSource' } };
    delete records.assetsById[id('ast', 2)].pinScale;
    for (const n of [2, 3]) {
      records.captionsById[id('cap', n)] = { ...records.captionsById[id('cap')], id: id('cap', n), title: `Unplaced ${n}`,
        anchor: n === 2 ? { kind: 'unplaced' } : { kind: 'unplaced', ownerAssetId: id('ast', 2) } };
      records.sceneCaptionMembershipsById[id('scm', n)] = { ...records.sceneCaptionMembershipsById[id('scm')], id: id('scm', n), captionId: id('cap', n), orderKey: `a${n}` };
    }
    const f = await workspaceFixture('map2', records), original = f.source.encodeFullSource(), rep = records.representationsById[id('rep')];
    const verifier = developmentContentVerifier([{ variantFamilyId: rep.variantFamilyId, representationId: rep.id, payloadDigest: rep.payloadDigest }]);
    const provider = await readProjectScene(f.source.read(), metadataLimits, verifier);
    const host = { read: async () => ({ state: 'ready' as const, source: f.source, provider, publication: 'map2-capture' }) };
    expect((await WorkspaceArchive.inspect(f.file, metadataLimits)).source.originalChanges()).toEqual(f.source.originalChanges());
    expect(f.capture.summary.algorithm).toBe('lociview-project-summary-2');
    const clean = await CleanSourceCapture.prepare(host, f.source.token, f.store, metadataLimits);
    const inspected = await inspectCleanSource(clean.output, metadataLimits), copied = inspected.records as Record<string, any>;
    expect(clean.output.semanticProfile).toBe('map2');
    expect(Object.values<any>(copied.captionsById).find(c => c.title === 'Unplaced 2').anchor).toEqual({ kind: 'unplaced' });
    const ownerCaption = Object.values<any>(copied.captionsById).find(c => c.title === 'Unplaced 3');
    expect(copied.assetsById[ownerCaption.anchor.ownerAssetId].status).toEqual({ kind: 'unresolved', reason: 'missingSource' });
    expect(copied.assetsById[ownerCaption.anchor.ownerAssetId]).not.toHaveProperty('pinScale');
    expect(Object.values<any>(copied.assetsById).some(a => a.pinScale === 2)).toBe(true);
    expect(Object.values<any>(copied.materialOverridesById)[0].appearance).toEqual(records.materialOverridesById[id('ovr')].appearance);
    const coldClean = await CleanSourceCapture.restore({ source: original, sourceProof: f.source.proof,
      output: clean.metadataBytes(), outputProof: clean.proof, reconstruction: clean.reconstruction }, f.store, verifier, metadataLimits);
    expect(coldClean.metadataBytes()).toEqual(clean.metadataBytes());
    const review = await ReviewSourceCapture.prepare(host, f.source.token, { sceneId: id('scn') }, f.store, metadataLimits);
    const snapshot = review.review.snapshot as Record<string, any>;
    expect(snapshot.schema).toEqual({ kind: 'lociview-project-scene-review', version: '2' });
    const owner = Object.values<any>(snapshot.assetsById).find(a => a.kind === 'unplacedOwner');
    expect(Object.keys(owner).sort()).toEqual(['assetFrameId', 'id', 'kind']);
    expect(Object.values<any>(snapshot.captionsById).find(c => c.title === 'Unplaced 3').anchor.ownerAssetId).toBe(owner.id);
    const edited = await prepareReviewEdit(review.review, metadataLimits);
    expect(edited.semanticProfile).toBe('map2');
    expect(Object.values<any>((edited.records as Record<string, any>).assetsById).find(a => a.status.kind === 'unresolved').status).toEqual({ kind: 'unresolved', reason: 'missingSource' });
    const parts: BlobPart[] = [];
    await writeReviewArchive(review, f.store, new WritableStream({ write(b) { parts.push(b.slice() as BlobPart); } }), f.options);
    const file = new Blob(parts), reopened = await ReviewArchive.inspect(file, metadataLimits);
    expect(reopened.review.summary.algorithm).toBe('lociview-project-summary-2');
    const cold = await ReviewSourceCapture.restore({ source: original, sourceProof: f.source.proof,
      snapshot: review.snapshotBytes(), reconstruction: review.reconstruction }, f.store, verifier, metadataLimits);
    expect(cold.snapshotBytes()).toEqual(review.snapshotBytes());
    const entries = await unpackFixture(file), manifest = JSON.parse(new TextDecoder().decode(entries[0]!.bytes));
    manifest.summary.algorithm = 'lociview-project-summary-1'; entries[0]!.bytes = encode(canonical(manifest)); entries[1]!.bytes = encode(packageByteHash(entries[0]!.bytes));
    await expect(ReviewArchive.inspect(fixedZip(entries), metadataLimits)).rejects.toThrow(/summary-or-closure/);
    await expect(inspectReviewSnapshot({ ...snapshot, schema: { kind: 'lociview-project-scene-review', version: '1' } }, metadataLimits)).rejects.toThrow();
    expect(f.source.encodeFullSource()).toEqual(original);
  });
  it('flattens one selected scene and preserves different placements and pins of a shared record across a multi-scene restore', async () => {
    const records = fixture(); records.schema.minor = 1;
    records.project.frame.unit = { kind: 'meters', metersPerProjectUnit: 1 };
    const second = id('scn', 2), asset = id('ast'), caption = id('cap'), first = id('scn');
    records.scenesById[second] = { ...records.scenesById[first], id: second, name: '側面', orderKey: 'B' };
    delete records.scenesById[second].defaultViewId;
    const binding = structuredClone(records.assetBindingsById[id('bnd')]);
    binding.id = id('bnd', 2); binding.assetToProject.translation = [7, 8, 9];
    binding.payloadDigest = await immutableDigest('asset-binding-revision', binding); records.assetBindingsById[binding.id] = binding;
    records.sceneAssetMembershipsById[id('sam', 2)] = { ...records.sceneAssetMembershipsById[id('sam')], id: id('sam', 2), sceneId: second, bindingId: binding.id };
    records.sceneCaptionMembershipsById[id('scm', 2)] = { ...records.sceneCaptionMembershipsById[id('scm')], id: id('scm', 2), sceneId: second,
      anchor: { ...records.captionsById[caption].anchor, positionAsset: [1, 2, 3] } };
    const source = ProjectMetadataSource.bootstrap(records.schema, records.identity, metadataLimits, { semanticProfile: 'map2' }).initialize(records);
    const one = await prepareReviewSnapshot(source, metadataLimits, { sceneId: second });
    const single = one.review.snapshot as Record<string, any>;
    expect(reviewCapabilities(one.review)).toEqual([]); expect(Object.values<any>(single.assetsById)[0].assetToProject.translation).toEqual([7, 8, 9]);
    expect(Object.values<any>(single.captionsById)[0].anchor.positionAsset).toEqual([1, 2, 3]);
    const options = { sceneId: first, additionalSceneIds: [second] };
    const multiple = await prepareReviewSnapshot(source, metadataLimits, options), snapshot = multiple.review.snapshot as Record<string, any>;
    expect(reviewCapabilities(multiple.review)).toEqual(['scene-placement-v1']);
    const lookup = (raw: string) => multiple.reconstruction.rekey.idMap.find(row => row.from === raw)!.to;
    for (const [sceneId, xyz, pin] of [[first, [0, 0, 0], [0, 0, 0]], [second, [7, 8, 9], [1, 2, 3]]] as const) {
      const values = reviewSceneValues(snapshot, lookup(sceneId));
      expect((values.assets[lookup(asset)]!.assetToProject as JsonObject).translation).toEqual(xyz);
      expect((values.captions[lookup(caption)]!.anchor as JsonObject).positionAsset).toEqual(pin);
    }
    expect(Object.keys(snapshot.captionsById)).toHaveLength(1); expect(Object.keys(snapshot.mediaResourcesById)).toHaveLength(1);
    expect(Object.keys(snapshot.representationsById)).toHaveLength(1);
    expect((await prepareReviewSnapshot(source, metadataLimits, options, multiple.reconstruction)).review.token).toBe(multiple.review.token);
    const edit = await prepareReviewEdit(multiple.review, metadataLimits);
    const rebuilt = edit.records as Record<string, any>, memberships = Object.values<any>(rebuilt.sceneAssetMembershipsById);
    const override = memberships.find(m => m.bindingId)!; expect(rebuilt.assetBindingsById[override.bindingId].assetToProject.translation).toEqual([7, 8, 9]);
    expect(Object.values<any>(rebuilt.sceneCaptionMembershipsById).find(m => m.anchor)!.anchor.positionAsset).toEqual([1, 2, 3]);
    expect((await prepareReviewEdit(multiple.review, metadataLimits, edit.reconstruction)).records).toEqual(rebuilt);
    const rep = records.representationsById[id('rep')];
    const provider = await readProjectScene(source.read(), metadataLimits, developmentContentVerifier([
      { variantFamilyId: rep.variantFamilyId, representationId: rep.id, payloadDigest: rep.payloadDigest },
    ]));
    const destination = map2Records(); destination.project.frame.unit = { kind: 'meters', metersPerProjectUnit: 1 };
    const f = await workspaceFixture('map2', destination);
    const capture = await ReviewSourceCapture.prepare({ read: async () => ({ state: 'ready', source, provider, publication: 'checked' }) }, source.token, options, f.store, metadataLimits);
    const chunks: BlobPart[] = []; await writeReviewArchive(capture, f.store, new WritableStream({ write(chunk) { chunks.push(chunk.slice() as BlobPart); } }), f.options);
    const archived = await ReviewArchive.inspect(new Blob(chunks), metadataLimits);
    expect(archived.archive.control.manifest.requiredCapabilities).toEqual(['scene-placement-v1']);
    expect(archived.archive.control.manifest.blobs).toHaveLength(2);
    const op = 'a'.repeat(32), plan = await planSceneAppend(f.source, archived, metadataLimits, op);
    expect(plan.sceneIds).toHaveLength(2); expect(plan.blobs).toHaveLength(2);
    const input: SceneAppendInput = { schema: 'lociview-scene-append-2', id: op, proof: f.source.proof,
      archive: plan.archive, snapshot: plan.snapshot, predecessor: 'b'.repeat(32), baseHeads: f.source.heads, sceneId: plan.sceneId, sceneIds: plan.sceneIds,
      recipe: plan.reconstruction, records: plan.records, change: { sha256: packageByteHash(plan.bytes), byteLength: plan.bytes.byteLength }, blobs: plan.blobs, stagedBlobs: [] };
    validatePreparedSceneAppend(f.source, plan.bytes, input, metadataLimits);
    const resumed = await planSceneAppend(f.source, archived, metadataLimits, op, undefined, { input, bytes: plan.bytes });
    expect(resumed.next.heads).toEqual(plan.next.heads); expect(resumed.sceneIds).toEqual(plan.sceneIds);
    await expect(planSceneAppend(f.source, archived, metadataLimits, op, undefined, { input: { ...input, records: { ...input.records, sha256: '0'.repeat(64) } }, bytes: plan.bytes })).rejects.toThrow('scene-append-originals');
    const forged = structuredClone(snapshot); Object.values<any>(forged.sceneAssetMembershipsById).find(m => m.bindingId)!.bindingId = id('bnd', 50);
    await expect(inspectReviewSnapshot(forged, metadataLimits)).rejects.toThrow('review-foreign-scene-binding');
  });
  it('restores and appends two transforms of one GLB using the actual content verifier', async () => {
    const budget = { maxFileBytes: 1_000_000, maxJsonBytes: 100_000, maxItems: 10_000, maxValues: 100_000, maxPixels: 10_000 };
    const bytes = glb(), blob = new Blob([bytes.slice().buffer as ArrayBuffer]);
    const project = await prepareValidationProject({ run: 'a'.repeat(32), title: '2つの配置', models: [{ label: '三角形', bytes }] }, budget);
    const records = structuredClone(project.records);
    const scenes = records.scenesById as Record<string, JsonObject>, first = Object.values(scenes)[0]!, second = id('scn', 2);
    const bindings = records.assetBindingsById as Record<string, JsonObject>, original = Object.values(bindings)[0]!;
    const other = { ...original, id: id('bnd', 2), assetToProject: { ...original.assetToProject as JsonObject, translation: [7, 8, 9] } };
    bindings[other.id] = { ...other, payloadDigest: await immutableDigest('asset-binding-revision', other) };
    scenes[second] = { ...first, id: second, orderKey: 'B', name: '側面' };
    const members = records.sceneAssetMembershipsById as Record<string, JsonObject>;
    members[id('sam', 2)] = { ...Object.values(members)[0]!, id: id('sam', 2), sceneId: second, bindingId: other.id };
    const source = ProjectMetadataSource.bootstrap({ major: 2, minor: 1 }, records.identity, metadataLimits, { semanticProfile: 'map2' })
      .initialize({ ...records, schema: { major: 2, minor: 1 } });
    const fs = new TestFS(), store = new OriginBlobStore(fs, { maxBlobBytes: budget.maxFileBytes, maxChunkBytes: 1_000_000, maxChunks: 1000, metadata: metadataLimits }, lockManager());
    const content = new ValidationContent(fs, store, budget), modelFacts = validationModelFacts(content);
    const body = Object.values(records.representationsById as Record<string, JsonObject>)[0]!.blob as JsonObject;
    const restore = async (source: ProjectMetadataSource) => {
      const plan = await modelFacts.planRestored!(source, () => blob, [body]);
      await underWriteLease(fs, () => plan.stage());
      return readProjectScene(source.read(), metadataLimits, content.verifier(false));
    };
    const provider = await restore(source);
    const selection = { sceneId: first.id as string, additionalSceneIds: [second] };
    const capture = await ReviewSourceCapture.prepare({ read: async () => ({ state: 'ready', source, provider, publication: 'checked' }) }, source.token, selection, store, metadataLimits);
    const chunks: BlobPart[] = [];
    await writeReviewArchive(capture, store, new WritableStream({ write(chunk) { chunks.push(chunk.slice() as BlobPart); } }), { packageId: id('pkg'), createdByVersion: '0.0.1' });
    const archived = await ReviewArchive.inspect(new Blob(chunks), metadataLimits);
    const edit = await prepareReviewEdit(archived.review, metadataLimits);
    const copy = ProjectMetadataSource.bootstrap(edit.records.schema as JsonObject, edit.records.identity as JsonObject, metadataLimits, { semanticProfile: 'map2' }).initialize(edit.records);
    expect((await restore(copy)).kind).toBe('scene-provider');
    expect(Object.keys(edit.records.assetRevisionsById as JsonObject)).toHaveLength(1);
    expect(Object.keys(edit.records.assetBindingsById as JsonObject)).toHaveLength(2);
    const appended = await planSceneAppend(source, archived, metadataLimits, 'b'.repeat(32));
    const received = await validationReceivedFacts(content, source, appended.next, () => blob);
    await underWriteLease(fs, () => received.stage());
    expect(appended.sceneIds).toHaveLength(2);
    expect(appended.blobs).toHaveLength(1);
  });
  it('exports only the selected replacement body and its material slots, and needs no capability for equal placements', async () => {
    const records = fixture(); records.schema.minor = 1;
    const first = id('scn'), second = id('scn', 2), old = records.representationsById[id('rep')];
    const other = createFixtureModel({ asset: id('ast'), assetFrame: id('frm', 2), representationFrame: id('frm', 5), representation: id('rep', 2),
      binding: id('bnd', 2), revision: id('rev', 2), family: id('fam', 2), compatibility: id('cmp', 2), layout: id('lay', 2), slot: id('slot', 2) }, 'updated',
      { translation: [4, 0, 0], rotationXYZW: [0, 0, 0, 1], uniformScale: 1 });
    for (const [map, value] of [['assetBindingsById', other.binding], ['assetRevisionsById', other.revision], ['representationsById', other.representation]] as const) records[map][value.id] = value;
    records.scenesById[second] = { ...records.scenesById[first], id: second, name: '側面', orderKey: 'B' }; delete records.scenesById[second].defaultViewId;
    const member = records.sceneAssetMembershipsById[id('sam', 2)] = { ...records.sceneAssetMembershipsById[id('sam')], id: id('sam', 2), sceneId: second, bindingId: other.binding.id };
    const misplaced = records.materialOverridesById[id('ovr', 2)] = structuredClone(records.materialOverridesById[id('ovr')]); misplaced.id = id('ovr', 2); misplaced.routing.scope.sceneId = second;
    const source = () => ProjectMetadataSource.bootstrap(records.schema, records.identity, metadataLimits, { semanticProfile: 'map2' }).initialize(records);
    const one = (await prepareReviewSnapshot(source(), metadataLimits, { sceneId: second })).review;
    expect(one.closure.entries.map(e => e.sha256)).toEqual([other.representation.blob.digest]); expect(Object.keys(one.snapshot.materialOverridesById as JsonObject)).toHaveLength(0);
    const options = { sceneId: first, additionalSceneIds: [second] };
    const both = (await prepareReviewSnapshot(source(), metadataLimits, options)).review;
    expect(both.closure.entries.map(e => e.sha256)).toEqual([other.representation.blob.digest, old.blob.digest, fixtureMedia[0]!.record.blob.digest].sort());
    expect(Object.keys(both.snapshot.materialOverridesById as JsonObject)).toHaveLength(1);
    const equal = structuredClone(records.assetBindingsById[id('bnd')]); equal.id = id('bnd', 3); equal.payloadDigest = await immutableDigest('asset-binding-revision', equal);
    records.assetBindingsById[equal.id] = equal; member.bindingId = equal.id;
    const simple = (await prepareReviewSnapshot(source(), metadataLimits, options)).review;
    expect(reviewCapabilities(simple)).toEqual([]); expect(Object.values(simple.snapshot.assetsById as JsonObject)).toHaveLength(1);
  });
  it('exports two checked scenes with one shared record, model and photo, excluding the third scene and private photo', async () => {
    const records = fixture();
    for (const n of [2, 3]) {
      records.scenesById[id('scn', n)] = { ...records.scenesById[id('scn')], id: id('scn', n), orderKey: String(n), name: n === 2 ? '第二' : 'PRIVATE_SCENE' };
      delete records.scenesById[id('scn', n)].defaultViewId;
    }
    records.sceneAssetMembershipsById[id('sam', 2)] = { ...records.sceneAssetMembershipsById[id('sam')], id: id('sam', 2), sceneId: id('scn', 2) };
    for (const n of [2, 3]) records.sceneCaptionMembershipsById[id('scm', n)] = { ...records.sceneCaptionMembershipsById[id('scm')],
      id: id('scm', n), sceneId: id('scn', n), captionId: n === 2 ? id('cap') : id('cap', 3) };
    records.captionsById[id('cap', 3)] = { ...records.captionsById[id('cap')], id: id('cap', 3), body: 'PRIVATE_NOTE' };
    const extra = fixtureMedia[1]!.record;
    records.mediaResourcesById[String(extra.id)] = extra;
    records.captionAttachmentsById[id('att', 3)] = { ...records.captionAttachmentsById[id('att')], id: id('att', 3), captionId: id('cap', 3), mediaResourceId: extra.id };
    const source = make(records), options = { sceneId: id('scn'), additionalSceneIds: [id('scn', 2)] };
    const out = await prepareReviewSnapshot(source, metadataLimits, options), snapshot = out.review.snapshot as Record<string, any>;
    expect(Object.values(snapshot.scenesById)).toHaveLength(2);
    for (const name of ['assetsById','captionsById','captionAttachmentsById','mediaResourcesById']) expect(Object.values(snapshot[name])).toHaveLength(1);
    for (const name of ['sceneCaptionMembershipsById','sceneAssetMembershipsById']) expect(Object.values(snapshot[name])).toHaveLength(2);
    expect(out.review.closure.entries).toHaveLength(2);
    for (const excluded of ['PRIVATE_NOTE','PRIVATE_SCENE',String((extra.blob as JsonObject).digest)]) expect(canonical(snapshot)).not.toContain(excluded);
    expect((await prepareReviewSnapshot(source, metadataLimits, options, out.reconstruction)).review).toEqual(out.review);
    const rep = records.representationsById[id('rep')];
    const provider = await readProjectScene(source.read(), metadataLimits, developmentContentVerifier([
      { variantFamilyId: rep.variantFamilyId, representationId: rep.id, payloadDigest: rep.payloadDigest },
    ]));
    const { store, options: packageOptions } = await workspaceFixture('map1', records);
    const capture = await ReviewSourceCapture.prepare({ read: async () => ({state:'ready', source, provider, publication:'checked'}) }, source.token, options, store, metadataLimits);
    const parts: BlobPart[] = [];
    await writeReviewArchive(capture, store, new WritableStream({write(bytes) { parts.push(bytes.slice() as BlobPart); }}), packageOptions);
    const reopened = await ReviewArchive.inspect(new Blob(parts), metadataLimits);
    expect(reopened.archive.control.manifest.blobs.map(blob => blob.sha256).sort()).toEqual([rep.blob.digest, fixtureMedia[0]!.record.blob.digest].sort());
    expect(Object.values(reopened.review.snapshot.scenesById as JsonObject)).toHaveLength(2);
  });
  it('cuts exactly one Scene, omits old/other data, preserves missing-model owners and freezes rekeying', async () => {
    const records = fixture();
    records.scenesById[id('scn', 2)] = { ...structuredClone(records.scenesById[id('scn')]), id: id('scn', 2), name: 'PRIVATE_OTHER_SCENE' };
    delete records.scenesById[id('scn', 2)].defaultViewId;
    records.captionsById[id('cap', 2)] = { ...structuredClone(records.captionsById[id('cap')]), id: id('cap', 2), title: 'PRIVATE_OTHER_CAPTION' };
    records.sceneCaptionMembershipsById[id('scm', 2)] = { ...records.sceneCaptionMembershipsById[id('scm')], id: id('scm', 2), sceneId: id('scn', 2), captionId: id('cap', 2) };
    const first = change(make(records), d => { d.captionsById[id('cap')].body = value('PRIVATE_OLD_BODY'); });
    const source = change(first, d => { d.captionsById[id('cap')].body = value('Current body'); });
    const before = source.encodeFullSource(), output = await prepareReviewSnapshot(source, metadataLimits, { sceneId: id('scn') });
    const snapshot = output.review.snapshot as Record<string, any>, bytes = encode(canonical(snapshot));
    expect(output.review.closure.entries).toHaveLength(2); expect(Object.keys(snapshot.captionsById)).toHaveLength(1);
    expect(snapshot.project.defaultSceneId).toBe(snapshot.scene.id); expect(snapshot.scene.id).not.toBe(id('scn'));
    const raw = new TextDecoder().decode(bytes); for (const privateValue of ['PRIVATE_OTHER_SCENE', 'PRIVATE_OTHER_CAPTION', 'PRIVATE_OLD_BODY', id('prj'), id('cap'), id('ast')]) expect(raw).not.toContain(privateValue);
    expect(await readReviewSnapshot(bytes, metadataLimits)).toEqual(output.review);
    expect((await prepareReviewSnapshot(source, metadataLimits, { sceneId: id('scn') }, output.reconstruction)).review).toEqual(output.review);
    expect(source.encodeFullSource()).toEqual(before);
    const hiddenRecords = fixture(); hiddenRecords.sceneAssetMembershipsById = {};
    const hidden = await prepareReviewSnapshot(make(hiddenRecords), metadataLimits, { sceneId: id('scn') });
    const hiddenSnapshot = hidden.review.snapshot as Record<string, any>, owner = Object.values(hiddenSnapshot.assetsById)[0] as Record<string, any>;
    expect(owner.kind).toBe('nonvisualOwner'); expect(owner.label).toBeUndefined(); expect(hiddenSnapshot.representationsById).toEqual({});
    expect(hiddenSnapshot.sceneAssetMembershipsById).toEqual({}); expect(hidden.review.closure.entries).toHaveLength(1);
    expect(hidden.review.editEffect.missingModelCaptions).toBe(1);
    const edited = await prepareReviewEdit(hidden.review, metadataLimits), next = edited.records as Record<string, any>, a = Object.values(next.assetsById)[0] as Record<string, any>;
    expect(a.status).toEqual({ kind: 'unresolved', reason: 'missingSource', pendingAssetToProject: owner.assetToProject });
    expect(next.sceneAssetMembershipsById).toEqual({}); expect(next.assetRevisionsById).toEqual({});
    expect((Object.values(next.captionsById)[0] as Record<string, any>).anchor.positionAsset).toEqual([0, 0, 0]);
    expect((await prepareReviewEdit(hidden.review, metadataLimits, edited.reconstruction)).records).toEqual(edited.records);
  });
  it('keeps export compatibility separate from the exact included-family partition on explicit edit', async () => {
    const records = fixture(), rep = structuredClone(records.representationsById[id('rep')]);
    rep.id = id('rep', 2); rep.variantFamilyId = id('fam', 2); rep.purposes = ['source'];
    rep.payloadDigest = await immutableDigest('representation', rep); records.representationsById[rep.id] = rep;
    const revision = records.assetRevisionsById[id('rev')]; revision.representationIds.push(rep.id);
    revision.anchorCompatibilityClasses.push({ id: id('cmp', 2), targetVariantFamilyIds: [id('fam', 2)] });
    revision.payloadDigest = await immutableDigest('asset-revision', revision);
    records.captionsById[id('cap')].anchor.authoredAnchorCompatibilityId = id('cmp', 2);
    const result = await prepareReviewSnapshot(make(records), metadataLimits, { sceneId: id('scn') }), snapshot = result.review.snapshot as Record<string, any>;
    const a = Object.values(snapshot.assetsById)[0] as Record<string, any>, caption = Object.values(snapshot.captionsById)[0] as Record<string, any>;
    expect(a.compatibleAnchorClassIds).toContain(caption.anchor.authoredAnchorCompatibilityId);
    expect(a.anchorClassPartition).toHaveLength(1); expect(a.anchorClassPartition[0].id).not.toBe(caption.anchor.authoredAnchorCompatibilityId);
    expect(result.review.editEffect.newlyNeedsReviewCaptions).toBe(1);
    const edited = (await prepareReviewEdit(result.review, metadataLimits)).records as Record<string, any>;
    const editedCaption = Object.values(edited.captionsById)[0] as Record<string, any>, editedRevision = Object.values(edited.assetRevisionsById)[0] as Record<string, any>;
    expect(editedRevision.anchorCompatibilityClasses.map((k: any) => k.id)).not.toContain(editedCaption.anchor.authoredAnchorCompatibilityId);
    expect(editedCaption.anchor.authoredAssetRevisionId).toBeUndefined(); expect(editedCaption.colorSrgb).toEqual(caption.colorSrgb);
    expect(editedCaption.anchor.positionAsset).toEqual(caption.anchor.positionAsset);
    for (const mutate of [
      (r: any) => { Object.values<any>(r.assetsById)[0].compatibleAnchorClassIds.push(id('cmp', 99)); Object.values<any>(r.assetsById)[0].compatibleAnchorClassIds.sort(); },
      (r: any) => { Object.values<any>(r.representationsById)[0].purposes.unshift('source'); },
      (r: any) => { Object.values<any>(r.captionsById)[0].anchor.authoredAssetRevisionId = id('rev'); },
      (r: any) => { Object.values<any>(r.assetsById)[0].anchorClassPartition[0].targetVariantFamilyIds = [id('fam', 99)]; },
    ]) { const bad = structuredClone(snapshot); mutate(bad); await expect(inspectReviewSnapshot(bad, metadataLimits)).rejects.toThrow(); }
  });
  it('rejects hidden fields/extra closure and included conflicts without blocking unrelated Scene conflicts', async () => {
    const records = fixture(); records.scenesById[id('scn', 2)] = { ...structuredClone(records.scenesById[id('scn')]), id: id('scn', 2) }; delete records.scenesById[id('scn', 2)].defaultViewId;
    const base = make(records), left = change(base, d => { d.scenesById[id('scn', 2)].name = value('L'); }), right = change(base, d => { d.scenesById[id('scn', 2)].name = value('R'); });
    const result = await prepareReviewSnapshot(left.appendOriginal(right.originalChanges()), metadataLimits, { sceneId: id('scn') });
    const one = change(base, d => { d.captionsById[id('cap')].body = value('L'); }), two = change(base, d => { d.captionsById[id('cap')].body = value('R'); });
    await expect(prepareReviewSnapshot(one.appendOriginal(two.originalChanges()), metadataLimits, { sceneId: id('scn') })).rejects.toThrow('review-unresolved-field');
    for (const [map, row] of [['sceneAssetMembershipsById', id('sam')], ['sceneCaptionMembershipsById', id('scm')], ['viewsById', id('view')]]) {
      const illegalMove = change(base, d => { d[map!][row!].sceneId = value(id('scn', 2)); });
      await expect(prepareReviewSnapshot(illegalMove, metadataLimits, { sceneId: id('scn') })).rejects.toThrow();
    }
    const outside = structuredClone(records);
    for (const n of [2, 3]) outside.sceneCaptionMembershipsById[id('scm', n)] = {
      ...structuredClone(records.sceneCaptionMembershipsById[id('scm')]), id: id('scm', n), sceneId: id('scn', 2) };
    await expect(prepareReviewSnapshot(make(outside), metadataLimits, { sceneId: id('scn') })).resolves.toHaveProperty('review');
    for (const options of [{ sceneId: id('scn'), extra: 'hidden' }, { sceneId: id('scn'), omitConflictedEntryView: 'yes' }])
      await expect(prepareReviewSnapshot(base, metadataLimits, options as any)).rejects.toThrow('review-selection');
    const unknownProvenance = fixture(), revision = unknownProvenance.assetRevisionsById[id('rev')];
    revision.provenance.futurePrivateDetail = { value: 'synthetic unknown value' };
    revision.payloadDigest = await immutableDigest('asset-revision', revision);
    // Provenance would normally be omitted, but unknown nested source values must not be silently stripped.
    await expect(prepareReviewSnapshot(make(unknownProvenance), metadataLimits, { sceneId: id('scn') })).rejects.toThrow('review-unknown-field');
    for (const mutate of [
      (r: any) => { r.sourceIdentity = records.identity; },
      (r: any) => { Object.values<any>(r.representationsById)[0].formatProfile.secret = 'not classified'; },
      (r: any) => { const extra = structuredClone(Object.values<any>(r.captionsById)[0]); extra.id = id('cap', 99); r.captionsById[extra.id] = extra; },
      (r: any) => { const extra = structuredClone(Object.values<any>(r.captionTagsById)[0]); extra.id = id('tag', 99); r.captionTagsById[extra.id] = extra; },
    ]) { const bad = structuredClone(result.review.snapshot); mutate(bad); await expect(inspectReviewSnapshot(bad, metadataLimits)).rejects.toThrow(); }
    await expect(readReviewSnapshot(encode(canonical(result.review.snapshot) + '\n'), metadataLimits)).rejects.toThrow('review-canonical');
    const bad = structuredClone(result.review.snapshot) as any; Object.values<any>(bad.assetsById)[0].kind = 'nonvisualOwner';
    await expect(inspectReviewSnapshot(bad, metadataLimits)).rejects.toThrow();
    const digest = vi.spyOn(crypto.subtle, 'digest');
    try {
      for (const budget of [{ maxNodes: 2 }, { maxStringScalars: 1 }, { maxWork: 2 }, { maxTotalBytes: 16 }]) {
        await expect(readReviewSnapshot(encode(canonical(result.review.snapshot)), { ...metadataLimits, ...budget })).rejects.toThrow();
        await expect(inspectReviewSnapshot(result.review.snapshot, { ...metadataLimits, ...budget })).rejects.toThrow();
      }
      expect(digest).not.toHaveBeenCalled();
    } finally { digest.mockRestore(); }
  });
  it('streams the separate review ZIP and verifies its declared snapshot, summary and exact body closure', async () => {
    const f = await workspaceFixture(), rep = fixture().representationsById[id('rep')], verifier = developmentContentVerifier([
      { variantFamilyId: rep.variantFamilyId, representationId: rep.id, payloadDigest: rep.payloadDigest },
    ]), provider = await readProjectScene(f.source.read(), metadataLimits, verifier);
    const capture = await ReviewSourceCapture.prepare({ read: async () => ({ state: 'ready', source: f.source, provider, publication: 'review-fixture' }) },
      f.source.token, { sceneId: id('scn') }, f.store, metadataLimits);
    const parts: BlobPart[] = [], generated = await writeReviewArchive(capture, f.store, new WritableStream({ write(bytes) { parts.push(bytes.slice() as BlobPart); } }), f.options);
    expect(generated.kind).toBe('generated-review-archive');
    const file = new Blob(parts), inspected = await ReviewArchive.inspect(file, metadataLimits);
    expect(inspected.review).toEqual(capture.review); expect(inspected.archive.control.manifest.purpose).toBe('review');
    const entries = await unpackFixture(file);
    expect(entries.map(e => e.path)).toEqual(['manifest.json', 'manifest.sha256', 'review.json', ...capture.blobs.map(b => b.path)]);
    for (const entry of entries.filter(e => e.path.startsWith('blobs/'))) expect(entry.bytes).toEqual(f.bodies.get(entry.path.split('/').at(-1)!));
    const restored = await ReviewSourceCapture.restore({ source: capture.sourceBytes(), sourceProof: capture.source.proof,
      snapshot: capture.snapshotBytes(), reconstruction: capture.reconstruction }, f.store, verifier, metadataLimits);
    expect(restored.snapshotBytes()).toEqual(capture.snapshotBytes());
    const manifest = JSON.parse(new TextDecoder().decode(entries[0]!.bytes)); manifest.summary.entityClasses.find((c: any) => c.class === 'captionsById').count++;
    entries[0]!.bytes = encode(canonical(manifest)); entries[1]!.bytes = encode(packageByteHash(entries[0]!.bytes));
    await expect(ReviewArchive.inspect(fixedZip(entries), metadataLimits)).rejects.toThrow('review-summary-or-closure');
  });
});

describe('whole-Project clean output (not host activation or external saving)', () => {
  const change = (source: ProjectMetadataSource, fn: (d: Record<string, any>) => void) =>
    ProjectMetadataSource.fromFullSource(A.save(A.change(A.load<Record<string, any>>(source.encodeFullSource()), fn)), source.proof, metadataLimits);
  const value = (v: JsonValue) => new A.ImmutableString(canonical(v));
  const session = async (source: ProjectMetadataSource) => {
    const rep = fixture().representationsById[id('rep')];
    const provider = await readProjectScene(source.read(), metadataLimits, developmentContentVerifier([
      { variantFamilyId: rep.variantFamilyId, representationId: rep.id, payloadDigest: rep.payloadDigest },
    ]));
    return { read: async () => ({ state: 'ready' as const, source, provider, publication: 'clean-test-publication' }) };
  };
  it('copies all active resources, preserves needsReview, rekeys references and emits only fresh history/exact bodies', async () => {
    const f = await workspaceFixture(), originalBytes = f.source.encodeFullSource();
    const prior = change(f.source, d => {
      d.captionsById[id('cap')].body = value('PRIVATE_OLD_CAPTION');
      d.captionsById[id('cap')].futureHint = value('PRIVATE_REMOVED_EXTENSION');
      d.futureRoot = value('PRIVATE_REMOVED_ROOT');
    });
    const current = change(prior, d => {
      d.captionsById[id('cap')].body = value('Current text');
      delete d.captionsById[id('cap')].futureHint; delete d.futureRoot;
      const extra = structuredClone(fixture().captionsById[id('cap')]);
      extra.id = id('cap', 9); extra.title = 'Outside every Scene'; extra.anchor.authoredAnchorCompatibilityId = id('cmp', 9);
      delete extra.anchor.authoredAssetRevisionId;
      d.captionsById[extra.id] = Object.fromEntries(Object.entries(extra).map(([key, v]) => [key, value(v as JsonValue)]));
    });
    const capture = await CleanSourceCapture.prepare(await session(current), current.token, f.store, metadataLimits);
    expect(capture.source.proof).toEqual(current.proof); expect(capture.proof.identity).not.toEqual(current.proof.identity);
    const records = (await inspectCleanSource(capture.output, metadataLimits)).records as Record<string, any>;
    expect(Object.keys(records.captionsById)).toHaveLength(2);
    const captions = Object.values(records.captionsById) as Record<string, any>[];
    const reviewed = captions.find(c => c.title === 'Outside every Scene')!;
    expect(reviewed.anchor.authoredAssetRevisionId).toBeUndefined(); expect(reviewed.anchor.positionAsset).toEqual([0, 0, 0]);
    const asset = Object.values(records.assetsById)[0] as Record<string, any>;
    const binding = records.assetBindingsById[asset.status.activeBindingId], revision = records.assetRevisionsById[binding.assetRevisionId];
    expect(captions.find(c => c.body === 'Current text')!.anchor.authoredAssetRevisionId).toBe(revision.id);
    expect(captions.every(c => c.anchor.assetId === asset.id && c.anchor.assetFrameId === asset.assetFrameId)).toBe(true);
    const material = Object.values(records.materialOverridesById)[0] as Record<string, any>, rep = records.representationsById[revision.representationIds[0]];
    expect(material.routing.target).toEqual({ assetId: asset.id, variantFamilyId: rep.variantFamilyId,
      materialLayoutId: rep.materialCatalog.layoutId, logicalMaterialSlotId: rep.materialCatalog.slots[0].logicalMaterialSlotId });
    const encodedHistory = JSON.stringify(capture.output.originalChanges().map(b => A.decodeChange(b)));
    for (const forbidden of ['PRIVATE_OLD_CAPTION', 'PRIVATE_REMOVED_EXTENSION', 'PRIVATE_REMOVED_ROOT', id('prj'), id('cap'), id('ast'), id('fam'), id('cmp')])
      expect(encodedHistory).not.toContain(forbidden);
    expect(capture.output.originalChanges()).toHaveLength(2);
    expect(f.source.encodeFullSource()).toEqual(originalBytes);
    const parts: BlobPart[] = [], options = { packageId: id('pkg', 9), createdByVersion: '0.0.1' };
    await writeCleanArchive(capture, f.store, new WritableStream({ write(bytes) { parts.push(bytes.slice() as BlobPart); } }), options);
    const read = await CleanArchive.inspect(new Blob(parts), metadataLimits);
    expect(read.source.proof).toEqual(capture.proof); expect(read.source.originalChanges()).toEqual(capture.output.originalChanges());
    expect(read.archive.control.manifest.summary.scope).toBe('snapshot');
    expect(read.archive.control.manifest.summary.entityClasses.find(c => c.class === 'captionsById')?.count).toBe(2);
    for (const entry of capture.blobs) expect(new Uint8Array(await read.archive.entryBlob(entry.path).arrayBuffer())).toEqual(f.bodies.get(entry.sha256));
    const retry: BlobPart[] = [];
    await writeCleanArchive(capture, f.store, new WritableStream({ write(bytes) { retry.push(bytes.slice() as BlobPart); } }), options);
    expect(new Uint8Array(await new Blob(retry).arrayBuffer())).toEqual(new Uint8Array(await new Blob(parts).arrayBuffer()));
    const oldRep = fixture().representationsById[id('rep')];
    const restoreInput = { source: capture.sourceBytes(), sourceProof: capture.source.proof, output: capture.metadataBytes(), outputProof: capture.proof,
      reconstruction: structuredClone(capture.reconstruction) };
    const verifier = developmentContentVerifier([{ variantFamilyId: oldRep.variantFamilyId, representationId: oldRep.id, payloadDigest: oldRep.payloadDigest }]);
    const cold = await CleanSourceCapture.restore(restoreInput, f.store, verifier, metadataLimits);
    expect(cold.metadataBytes()).toEqual(capture.metadataBytes()); expect(cold.reconstruction).toEqual(capture.reconstruction);
    const badRecipe = { ...restoreInput, reconstruction: { ...restoreInput.reconstruction,
      idMap: restoreInput.reconstruction.idMap.map((pair, i) => i ? pair : { ...pair, to: pair.from }) } };
    await expect(CleanSourceCapture.restore(badRecipe, f.store, verifier, metadataLimits)).rejects.toThrow();
    // Two changes alone are insufficient: conceal an overwritten body in the
    // population change while retaining the same final visible scalar.
    const decoded = capture.output.originalChanges().map(b => A.decodeChange(b)), populated = decoded.find(c => c.deps.length)!;
    const at = populated.ops.findIndex(op => op.action === 'set' && op.key === 'body');
    const final = populated.ops[at]!; populated.ops[at] = { ...final, value: canonical('PRIVATE_HIDDEN_WRITE') } as typeof final;
    populated.ops.push({ ...final, pred: [`${populated.startOp + at}@${populated.actor}`] });
    const hidden = ProjectMetadataSource.reopen(decoded.map(c => A.encodeChange(c)), capture.proof, metadataLimits);
    await expect(inspectCleanSource(hidden, metadataLimits)).rejects.toThrow('clean-hidden-history');
  }, 30_000);
  it('refuses current unknown data and conflicts instead of selecting a winner; excludes resolved deleted resources', async () => {
    const f = await workspaceFixture();
    const unknown = change(f.source, d => { d.captionsById[id('cap')].futureHint = value('unknown'); });
    await expect(selectCleanRecords(unknown, metadataLimits)).rejects.toThrow('clean-unknown-field');
    const left = change(f.source, d => { d.captionsById[id('cap')].body = value('Left'); });
    const right = change(f.source, d => { d.captionsById[id('cap')].body = value('Right'); });
    await expect(selectCleanRecords(left.appendOriginal(right.originalChanges()), metadataLimits)).rejects.toThrow('clean-unresolved-field');
    const deleted = change(unknown, d => {
      for (const map of ['captionsById', 'captionAttachmentsById', 'captionTagMembershipsById', 'sceneCaptionMembershipsById'])
        for (const row of Object.values(d[map]) as Record<string, any>[]) row.lifecycle = value({ state: 'deleted', eventId: id('evt', 7), reason: 'userDelete' });
    });
    const selected = await selectCleanRecords(deleted, metadataLimits) as Record<string, any>;
    expect(selected.captionsById).toEqual({}); expect(selected.mediaResourcesById).toEqual({});
    expect(Object.keys(selected.captionTagsById)).toHaveLength(1);
  });
  it('does not retain unverified nonmanual evidence or mistake old causal history for a clean source', async () => {
    const f = await workspaceFixture(), records = structuredClone(await selectCleanRecords(f.source, metadataLimits)) as Record<string, any>;
    const a = records.captionsById[id('cap')].anchor;
    a.hitEvidence = { method: 'mesh', source: { representationId: id('rep'), surfaceRef: { kind: 'meshTriangle', nodeIndex: 0, primitiveIndex: 0, triangleIndex: 999, barycentric: [1, 0, 0] } } };
    const rebuilt = await rebuildCleanRecords(records, metadataLimits) as Record<string, any>;
    const result = Object.values(rebuilt.captionsById)[0] as Record<string, any>;
    expect(result.anchor.hitEvidence).toEqual({ method: 'mesh' }); expect(result.anchor.authoredAssetRevisionId).toBeUndefined();
    const edited = change(f.source, d => { d.captionsById[id('cap')].body = value('Edited'); });
    await expect(inspectCleanSource(edited, metadataLimits)).rejects.toThrow('not-fresh-initialization');
  });
});

describe('Contribution originals and actual ZIP (injected base/CAS ports, no durable receive or external save)', () => {
  const session = async (source: ProjectMetadataSource) => {
    const rep = fixture().representationsById[id('rep')];
    const provider = await readProjectScene(source.read(), metadataLimits, developmentContentVerifier([
      { variantFamilyId: rep.variantFamilyId, representationId: rep.id, payloadDigest: rep.payloadDigest },
    ]));
    return { read: async () => ({ state: 'ready' as const, source, provider, publication: 'fixture-publication' }) };
  };
  async function baseFor(source: ProjectMetadataSource, store: Pick<OriginBlobStore, 'openReadOnly'>) {
    const capture = await WorkspaceSourceCapture.prepare(await session(source), source.token, store, metadataLimits);
    const controls = prepareWorkspaceManifest(capture, { packageId: id('pkg'), createdByVersion: '0.0.1' });
    const ref = (b: Uint8Array) => ({ sha256: packageByteHash(b), byteLength: b.length });
    const metadata = capture.metadataBytes(), evidence = { manifest: ref(controls.manifest), metadata: ref(metadata) };
    const row = { identity: source.proof.identity, metadataEnvelope: source.proof.envelope, workspacePackageId: id('pkg'),
      workspaceManifestSha256: evidence.manifest.sha256, declaredHeads: source.heads, evidence, completions: [{ observation: 'generated' as const }] };
    const selection = { workspacePackageId: row.workspacePackageId, workspaceManifestSha256: row.workspaceManifestSha256, heads: row.declaredHeads };
    const ports = { read: async () => [row], readEvidence: async (e: { sha256: string }) => e.sha256 === evidence.manifest.sha256 ? controls.manifest : metadata };
    const bodies = { ...store, inspect: vi.fn(async () => 'verified-present' as const), openReadOnly: vi.fn(store.openReadOnly) };
    const base = await VerifiedContributionBase.select(ports, selection, bodies, metadataLimits);
    return { base, ports, selection, bodies, controls };
  }
  async function output(capture: ContributionSourceCapture, store: Pick<OriginBlobStore, 'inspect' | 'openReadOnly'>) {
    const chunks: BlobPart[] = [];
    const result = await writeContributionArchive(capture, store, new WritableStream({ write(b) { chunks.push(b.slice() as BlobPart); } }),
      { packageId: id('pkg', 2), createdByVersion: '0.0.1' });
    return { file: new Blob(chunks), result };
  }
  const change = (source: ProjectMetadataSource, fn: (draft: Record<string, any>) => void) =>
    ProjectMetadataSource.fromFullSource(A.save(A.change(A.load<Record<string, any>>(source.encodeFullSource()), fn)), source.proof, metadataLimits);
  const title = (source: ProjectMetadataSource, value: string) => change(source, d => { d.captionsById[id('cap')].title = new A.ImmutableString(JSON.stringify(value)); });
  const body = (source: ProjectMetadataSource, value: string) => change(source, d => { d.captionsById[id('cap')].body = new A.ImmutableString(JSON.stringify(value)); });
  async function rewrite(file: Blob, edit: (manifest: any, entries: { path: string; bytes: Uint8Array }[]) => void) {
    const entries = await unpackFixture(file), manifest = JSON.parse(new TextDecoder().decode(entries[0]!.bytes));
    edit(manifest, entries); entries[0]!.bytes = encode(canonical(manifest)); entries[1]!.bytes = encode(packageByteHash(entries[0]!.bytes));
    return fixedZip(entries);
  }

  it.each(['map1', 'map2'] as const)('binds one pure %s contribution inspection to its owned base without a cross-call cache', async profile => {
    const f = await workspaceFixture(profile), b = await baseFor(f.source, f.store), target = body(f.source, 'Captured target');
    const capture = await ContributionSourceCapture.prepare(await session(target), target.token, b.base, b.bodies, metadataLimits);
    const controls = prepareContributionManifest(capture, { packageId: id('pkg', 2), createdByVersion: '0.0.1' });
    const inputFor = (): ContributionEvidenceInput => {
      const derivedTargetBytes = target.encodeFullSource();
      return { manifestBytes: controls.manifest.slice(), checksumBytes: controls.checksum.slice(),
        base: structuredClone(b.base.proof()), baseManifestBytes: b.base.manifestBytes(), baseMetadataBytes: b.base.metadataBytes(),
        wireParts: capture.changes.map(c => capture.changeBytes(c.ordinal)), derivedTargetBytes,
        reconstruction: { kind: 'derivedTargetView', adapterId: CONTRIBUTION_RECONSTRUCTION,
          targetMetadata: { sha256: packageByteHash(derivedTargetBytes), byteLength: derivedTargetBytes.length } } };
    };
    const input = inputFor(), parse = vi.spyOn(ProjectMetadataSource, 'fromFullSource');
    try {
      const verified = await verifyContributionEvidence(input, metadataLimits);
      expect(parse.mock.calls.filter(([bytes]) => bytes === input.baseMetadataBytes)).toHaveLength(1);
      expect(parse.mock.calls.filter(([bytes]) => bytes === input.derivedTargetBytes)).toHaveLength(1);
      expect(verified.base.source.originalChanges()).toEqual(f.source.originalChanges());
      expect(verified.target.originalChanges()).toEqual(target.originalChanges()); expect(verified.bodyRefs).toEqual([]);
      await verifyFrozenBase(input.base, input.baseManifestBytes, input.baseMetadataBytes, metadataLimits);
      expect(parse.mock.calls.filter(([bytes]) => bytes === input.baseMetadataBytes)).toHaveLength(2);

      const inspect = ProjectMetadataSource.prototype.inspectOriginal;
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
      const delayed = vi.spyOn(ProjectMetadataSource.prototype, 'inspectOriginal').mockImplementationOnce(function (this: ProjectMetadataSource, budget) {
        entered(); return gate.then(() => inspect.call(this, budget));
      });
      try {
        const captured = inputFor(), limits = { ...metadataLimits }, pending = verifyContributionEvidence(captured, limits);
        await started;
        try {
          for (const bytes of [captured.manifestBytes, captured.checksumBytes, captured.baseManifestBytes,
            captured.baseMetadataBytes, ...captured.wireParts, captured.derivedTargetBytes]) bytes.fill(0);
          Object.assign(captured.base, { workspacePackageId: id('pkg', 9), declaredHeads: [hash(9)] });
          Object.assign(captured.base.identity, { unexpected: true }); Object.assign(captured.base.metadataEnvelope, { unexpected: true });
          Object.assign(captured.reconstruction.targetMetadata, { sha256: hash(9) }); limits.maxWork = 0;
        } finally { release(); }
        const result = await pending;
        expect(result.base.source.originalChanges()).toEqual(verified.base.source.originalChanges());
        expect(result.target.originalChanges()).toEqual(verified.target.originalChanges()); expect(result.bodyRefs).toEqual(verified.bodyRefs);
        await expect(verifyContributionEvidence(captured, metadataLimits)).rejects.toThrow();
        await expect(verifyFrozenBase(captured.base, captured.baseManifestBytes, captured.baseMetadataBytes, metadataLimits)).rejects.toThrow();
      } finally { release(); delayed.mockRestore(); }

      const forged = inputFor(), baseManifest = JSON.parse(new TextDecoder().decode(forged.baseManifestBytes));
      baseManifest.summary.entityClasses = []; baseManifest.summary.fieldClasses = [];
      forged.baseManifestBytes = encode(canonical(baseManifest)); const baseHash = packageByteHash(forged.baseManifestBytes);
      Object.assign(forged.base, { workspaceManifestSha256: baseHash });
      Object.assign(forged.base.evidence, { manifest: { sha256: baseHash, byteLength: forged.baseManifestBytes.length } });
      const manifest = JSON.parse(new TextDecoder().decode(forged.manifestBytes)); manifest.base.workspaceManifestSha256 = baseHash;
      forged.manifestBytes = encode(canonical(manifest)); forged.checksumBytes = encode(packageByteHash(forged.manifestBytes));
      await expect(verifyContributionEvidence(forged, metadataLimits)).rejects.toThrow('contribution-base-source');
      await expect(verifyFrozenBase(forged.base, forged.baseManifestBytes, forged.baseMetadataBytes, metadataLimits)).rejects.toThrow('contribution-base-source');
      await expect(verifyContributionEvidence(inputFor(), { ...metadataLimits, maxWork: 1 })).rejects.toThrow();
    } finally { parse.mockRestore(); }
  });

  it.each(['map1', 'map2'] as const)('08b retains %s named originals and distinguishes anonymous delta from its named base', async profile => {
    const name = 'PRIVATE_EDITOR_SENTINEL', f = await workspaceFixture(profile, undefined, name), b = await baseFor(f.source, f.store);
    const workspace = await WorkspaceArchive.inspect(f.file, metadataLimits);
    expect(workspace.source.editorDeclarations()).toEqual(f.source.editorDeclarations());
    expect(workspace.archive.control.manifest.requiredCapabilities).toEqual(['editor-attribution-v1']);
    await expect(WorkspaceArchive.inspect(await rewrite(f.file, m => { delete m.requiredCapabilities; }), metadataLimits)).rejects.toThrow();
    // Manifest control wraps an unsupported capability in its shape error.
    await expect(WorkspaceArchive.inspect(await rewrite(f.file, m => { m.requiredCapabilities = ['editor-attribution-v1', 'future-feature-v1']; }),
      metadataLimits)).rejects.toMatchObject({ code: 'manifest-shape' });
    const target = body(f.source, 'Anonymous delta'), capture = await ContributionSourceCapture.prepare(await session(target), target.token, b.base, b.bodies, metadataLimits);
    const built = await output(capture, b.bodies), inspected = await ContributionArchive.inspect(built.file, b.base, b.bodies, metadataLimits);
    expect(inspected.target.editorDeclarations()).toEqual(f.source.editorDeclarations());
    expect(inspected.archive.control.manifest.requiredCapabilities).toEqual(['editor-attribution-v1']);
    for (const bytes of (await unpackFixture(built.file)).filter(e => e.path.startsWith('changes/')).map(e => e.bytes))
      expect(A.decodeChange(bytes).message ?? '').not.toContain('transaction:v2');
    for (const capabilities of [undefined, [], ['unsupported']]) await expect(ContributionArchive.inspect(await rewrite(built.file, m => {
      if (capabilities === undefined) delete m.requiredCapabilities; else m.requiredCapabilities = capabilities;
    }), b.base, b.bodies, metadataLimits)).rejects.toThrow();
    const namedHashes = new Set(f.source.editorDeclarations().map(d => d.changeId));
    const older = ProjectMetadataSource.reopen(f.source.originalChanges().filter(bytes => !namedHashes.has(A.decodeChange(bytes).hash)), f.source.proof, metadataLimits);
    const olderTarget = body(older, 'Anonymous restored branch');
    const olderCapture = await ContributionSourceCapture.prepare(await session(olderTarget), olderTarget.token, b.base, b.bodies, metadataLimits);
    const olderFile = await output(olderCapture, b.bodies), olderRead = await ContributionArchive.inspect(olderFile.file, b.base, b.bodies, metadataLimits);
    expect(olderRead.target.includesDeclaredEditorNames).toBe(false);
    expect(olderRead.base.source.includesDeclaredEditorNames).toBe(true);
    expect(olderRead.archive.control.manifest.requiredCapabilities).toEqual(['editor-attribution-v1']);
    await expect(ContributionArchive.inspect(await rewrite(olderFile.file, m => { delete m.requiredCapabilities; }), b.base, b.bodies, metadataLimits)).rejects.toThrow();
    const anonymous = await workspaceFixture(profile);
    await expect(WorkspaceArchive.inspect(await rewrite(anonymous.file, m => { m.requiredCapabilities = ['editor-attribution-v1']; }), metadataLimits)).rejects.toThrow();
  });
  it.each(['map1', 'map2'] as const)('retains %s exact edit/revert originals and delta-only counts, with zero unchanged body reads', async profile => {
    const f = await workspaceFixture(profile), b = await baseFor(f.source, f.store), target = body(body(f.source, 'Temporary'), fixture().captionsById[id('cap')].body);
    const capture = await ContributionSourceCapture.prepare(await session(target), target.token, b.base, b.bodies, metadataLimits);
    expect(capture.changes).toHaveLength(2); expect(capture.blobs).toHaveLength(0);
    expect(capture.summary.algorithm).toBe(profile === 'map2' ? 'lociview-project-summary-2' : 'lociview-project-summary-1');
    expect(capture.summary.entityClasses).toEqual([{ class: 'captionsById', count: 1 }]);
    expect(capture.summary.fieldClasses).toEqual([{ class: 'captionsById.body', count: 1 }]);
    const built = await output(capture, b.bodies), inspected = await ContributionArchive.inspect(built.file, b.base, b.bodies, metadataLimits);
    expect(built.result.kind).toBe('generated-contribution-archive');
    expect(new Uint8Array(await fixedZip(await unpackFixture(built.file)).arrayBuffer())).toEqual(new Uint8Array(await built.file.arrayBuffer()));
    expect((await unpackFixture(built.file)).map(e => e.path)).toEqual(['manifest.json', 'manifest.sha256', 'changes/00000000.amchange', 'changes/00000001.amchange']);
    expect(inspected.target.originalChanges()).toEqual(target.originalChanges());
    expect(inspected.reconstruction().targetMetadata.sha256).toBe(packageByteHash(inspected.derivedTargetBytes()));
    expect(inspected.reconstruction().adapterId).toBe('lociview-automerge-3.4.1-reachable-originals-1');
    const owned = inspected.changeBytes(0); owned.fill(0); expect(inspected.changeBytes(0)).toEqual(capture.changeBytes(0));
    expect(b.bodies.openReadOnly).not.toHaveBeenCalled(); expect(b.bodies.inspect).toHaveBeenCalled();
  });
  it('restores the first derived target and owns its bytes and descriptor before asynchronous inspection', async () => {
    const f = await workspaceFixture(), b = await baseFor(f.source, f.store), target = title(f.source, 'Received');
    const capture = await ContributionSourceCapture.prepare(await session(target), target.token, b.base, b.bodies, metadataLimits);
    const built = await output(capture, b.bodies), inspected = await ContributionArchive.inspect(built.file, b.base, b.bodies, metadataLimits);
    const bytes = inspected.derivedTargetBytes(), reconstruction = { ...inspected.reconstruction(), targetMetadata: { ...inspected.reconstruction().targetMetadata } };
    const restoring = ContributionArchive.restore(built.file, b.base, bytes, reconstruction, b.bodies, metadataLimits);
    bytes.fill(0); reconstruction.targetMetadata.sha256 = hash(9);
    const restored = await restoring;
    expect(restored.derivedTargetBytes()).toEqual(inspected.derivedTargetBytes());
    expect(restored.target.originalChanges()).toEqual(target.originalChanges());
    await expect(ContributionArchive.restore(built.file, b.base, bytes, reconstruction, b.bodies, metadataLimits)).rejects.toThrow();
  });
  it('selects a non-ancestor target from base plus delta, not their union heads; M differs from D', async () => {
    const f = await workspaceFixture(), left = title(f.source, 'Left'), right = body(f.source, 'Right'), b = await baseFor(left, f.store);
    const capture = await ContributionSourceCapture.prepare(await session(right), right.token, b.base, b.bodies, metadataLimits), built = await output(capture, b.bodies);
    const inspected = await ContributionArchive.inspect(built.file, b.base, b.bodies, metadataLimits);
    expect(inspected.target.heads).toEqual(right.heads); expect(inspected.target.originalChanges()).toEqual(right.originalChanges());
    const merged = planRemoteChanges(left, inspected.target, metadataLimits).final;
    expect(merged.heads).toHaveLength(2); expect(merged.heads).not.toEqual(right.heads);
    expect(planRemoteChanges(merged, inspected.target, metadataLimits).parts).toHaveLength(0);
    expect(capture.changes).toHaveLength(1); expect(b.base.source.heads).toEqual(left.heads);
  });
  it('uses incremental lex-ready wire ordering and retains all concurrent candidates', async () => {
    const f = await workspaceFixture(), b = await baseFor(f.source, f.store);
    const find = (create: (i: number) => ProjectMetadataSource, accept: (hash: string) => boolean) => {
      for (let i = 0; i < 4096; i++) { const s = create(i); if (accept(s.heads[0]!)) return s; }
      throw new Error('could not construct lexical fixture');
    };
    const a = find(i => title(f.source, `A ${i}`), h => h < '2'), c = find(i => body(a, `Child ${i}`), h => h < '2');
    const childHash = c.heads[0]!, ancestorHash = a.heads[0]!;
    // Choose a sibling with a larger native hash so that newly-ready child outranks it.
    const sibling = find(i => body(f.source, `Sibling ${i}`), h => h > '8');
    const target = c.appendOriginal(sibling.originalChanges());
    const capture = await ContributionSourceCapture.prepare(await session(target), target.token, b.base, b.bodies, metadataLimits);
    expect(capture.changes.map(c => c.expectedChangeHash)).toEqual([ancestorHash, childHash, sibling.heads[0]!]);
    const built = await output(capture, b.bodies), inspected = await ContributionArchive.inspect(built.file, b.base, b.bodies, metadataLimits);
    expect(inspected.target.originalChanges()).toEqual(target.originalChanges()); expect(inspected.target.heads).toHaveLength(2);
  });
  it('validates only the selected target when unrelated base containers collide in a temporary union', async () => {
    const f = await workspaceFixture();
    const add = (text: string) => change(f.source, d => {
      d.captionsById[id('cap', 2)] = Object.fromEntries(Object.entries({ ...fixture().captionsById[id('cap')], id: id('cap', 2), title: text })
        .map(([key, value]) => [key, new A.ImmutableString(canonical(value as JsonValue))]));
    });
    const left = add('Left record'), right = add('Right record'), b = await baseFor(left, f.store);
    expect(() => left.appendOriginal(right.originalChanges())).toThrow(/container-replacement/);
    const capture = await ContributionSourceCapture.prepare(await session(right), right.token, b.base, b.bodies, metadataLimits);
    const built = await output(capture, b.bodies), inspected = await ContributionArchive.inspect(built.file, b.base, b.bodies, metadataLimits);
    expect(inspected.target.originalChanges()).toEqual(right.originalChanges());
  });
  it('accepts empty D and independently restages a former payload absent from the base guarantee', async () => {
    const f = await workspaceFixture();
    const removed = change(f.source, d => {
      for (const a of Object.values(d.captionAttachmentsById) as Record<string, any>[])
        a.lifecycle = new A.ImmutableString(canonical({ state: 'deleted', reason: 'userDelete', eventId: id('evt', 99) }));
    });
    const b = await baseFor(removed, f.store), capture = await ContributionSourceCapture.prepare(await session(f.source), f.source.token, b.base, b.bodies, metadataLimits);
    expect(capture.changes).toHaveLength(0); expect(capture.blobs.length).toBeGreaterThan(0);
    expect(capture.summary.entityClasses).toEqual([]);
    const built = await output(capture, b.bodies), restored = await ContributionArchive.inspect(built.file, b.base, b.bodies, metadataLimits);
    expect(restored.target.originalChanges()).toEqual(f.source.originalChanges());
    const replay = await ContributionArchive.restore(built.file, b.base, restored.derivedTargetBytes(), restored.reconstruction(), b.bodies, metadataLimits);
    expect(replay.target.originalChanges()).toEqual(f.source.originalChanges());
    expect(replay.bodyRefs).toEqual([fixture().mediaResourcesById[id('med')].blob]);
    const current = await ContributionSourceCapture.prepare(await session(removed), removed.token, b.base, b.bodies, metadataLimits);
    expect(current.changes).toHaveLength(0); expect(current.blobs).toHaveLength(0);
    const empty = await output(current, b.bodies); expect((await unpackFixture(empty.file))).toHaveLength(2);
    expect((await ContributionArchive.inspect(empty.file, b.base, b.bodies, metadataLimits)).target.heads).toEqual(removed.heads);
  });
  it('rejects forged base/target/summary, extra or missing original changes, without base updates', async () => {
    const f = await workspaceFixture(), b = await baseFor(f.source, f.store), target = body(title(f.source, 'One'), 'Two');
    const capture = await ContributionSourceCapture.prepare(await session(target), target.token, b.base, b.bodies, metadataLimits), built = await output(capture, b.bodies);
    for (const edit of [
      (m: any) => { m.base.workspaceManifestSha256 = hash(9); },
      (m: any) => { m.targetHeads = [hash(9)]; },
      (m: any) => { m.targetHeads = f.source.heads; },
      (m: any) => { m.summary.entityClasses = []; m.summary.fieldClasses = []; },
      (m: any) => { m.changes[0].expectedChangeHash = hash(9); },
    ]) await expect(ContributionArchive.inspect(await rewrite(built.file, edit), b.base, b.bodies, metadataLimits)).rejects.toThrow();
    const missing = await rewrite(built.file, (m, entries) => {
      const last = m.changes.pop(); entries.pop(); m.payloadTotals.entryCount--; m.payloadTotals.uncompressedBytes -= last.byteLength;
      m.payloadTotals.largestEntryBytes = Math.max(0, ...m.changes.map((c: any) => c.byteLength));
    });
    await expect(PackageArchive.inspect(missing)).resolves.toMatchObject({ kind: 'package-archive-integrity' });
    await expect(ContributionArchive.inspect(missing, b.base, b.bodies, metadataLimits)).rejects.toThrow();
    expect(b.base.source.token).toBe(f.source.token); expect((await b.ports.read())).toHaveLength(1);
    await expect(VerifiedContributionBase.select(b.ports, { ...b.selection, heads: target.heads }, b.bodies, metadataLimits)).rejects.toThrow(/base-unavailable/);
  });
  it('refuses lost base inventory, stale/pending source, foreign lineage, abort and sink failure', async () => {
    const f = await workspaceFixture(), b = await baseFor(f.source, f.store), target = title(f.source, 'Edit'), validSession = await session(target);
    const badStore = { ...b.bodies, inspect: async () => 'missing' as const };
    await expect(VerifiedContributionBase.select(b.ports, b.selection, badStore, metadataLimits)).rejects.toThrow(/payload-unavailable/);
    await expect(ContributionSourceCapture.prepare(validSession, target.token, b.base, badStore, metadataLimits)).rejects.toThrow(/payload-unavailable/);
    await expect(ContributionSourceCapture.prepare(validSession, f.source.token, b.base, b.bodies, metadataLimits)).rejects.toThrow(/not-ready/);
    const read = await validSession.read(); let reads = 0;
    await expect(ContributionSourceCapture.prepare({ read: async () => ({ ...read, publication: String(++reads) }) }, target.token, b.base, b.bodies, metadataLimits)).rejects.toThrow(/publication-changed/);
    await expect(ContributionSourceCapture.prepare({ read: async () => ({ ...read, state: 'pending' as const }) }, target.token, b.base, b.bodies, metadataLimits)).rejects.toThrow(/not-ready/);
    const foreign = await workspaceFixture();
    await expect(ContributionSourceCapture.prepare(await session(foreign.source), foreign.source.token, b.base, b.bodies, metadataLimits)).rejects.toThrow(/lineage/);
    const abort = new AbortController(); abort.abort();
    await expect(ContributionSourceCapture.prepare(validSession, target.token, b.base, b.bodies, metadataLimits, abort.signal)).rejects.toThrow();
    const capture = await ContributionSourceCapture.prepare(validSession, target.token, b.base, b.bodies, metadataLimits);
    await expect(writeContributionArchive(capture, b.bodies, new WritableStream({ write() { throw new Error('injected sink failure'); } }),
      { packageId: id('pkg', 2), createdByVersion: '0.0.1' })).rejects.toThrow(/injected sink failure/);
    const built = await output(capture, b.bodies);
    await expect(ContributionArchive.inspect(built.file, b.base, badStore, metadataLimits)).rejects.toThrow(/payload-unavailable/);
  });
  it('freezes output identity and cancellation signal before awaited base checks', async () => {
    const f = await workspaceFixture(), b = await baseFor(f.source, f.store), target = title(f.source, 'Edit');
    const capture = await ContributionSourceCapture.prepare(await session(target), target.token, b.base, b.bodies, metadataLimits);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; }), store = { ...b.bodies, inspect: async () => { await wait; return 'verified-present' as const; } };
    const abort = new AbortController(), swapped = new AbortController(), options = { packageId: id('pkg', 2), createdByVersion: '0.0.1', memo: 'Original', signal: abort.signal };
    const chunks: BlobPart[] = [], pending = writeContributionArchive(capture, store, new WritableStream({ write(b) { chunks.push(b.slice() as BlobPart); } }), options);
    options.packageId = id('pkg', 3); options.createdByVersion = 'changed'; options.memo = 'Changed'; options.signal = swapped.signal; swapped.abort(); release();
    const result = await pending; expect(result.manifest).toMatchObject({ packageId: id('pkg', 2), createdByVersion: '0.0.1', memo: 'Original' });
    const emptyStore = { ...b.bodies, inspect: async () => { abort.abort(); return 'verified-present' as const; } };
    await expect(writeContributionArchive(capture, emptyStore, new WritableStream(), { ...options, signal: abort.signal })).rejects.toThrow();
    await expect(ContributionSourceCapture.prepare(await session(target), target.token, b.base, b.bodies, { ...metadataLimits, maxWork: 1 })).rejects.toThrow();
  });
  it('includes only the added image body and refuses corruption or cancellation while streaming it', async () => {
    const f = await workspaceFixture(), b = await baseFor(f.source, f.store), bytes = Uint8Array.from(atob(fixtureMedia[1]!.base64), c => c.charCodeAt(0));
    const digest = packageByteHash(bytes), media = fixtureMedia[1]!.record;
    const target = change(f.source, d => {
      d.mediaResourcesById[id('med', 2)] = new A.ImmutableString(canonical(media));
      d.captionAttachmentsById[id('att', 2)] = Object.fromEntries(Object.entries({ ...fixture().captionAttachmentsById[id('att')], id: id('att', 2), mediaResourceId: id('med', 2) })
        .map(([key, value]) => [key, new A.ImmutableString(canonical(value as JsonValue))]));
    });
    f.bodies.set(digest, bytes); b.bodies.openReadOnly.mockClear();
    const capture = await ContributionSourceCapture.prepare(await session(target), target.token, b.base, b.bodies, metadataLimits);
    expect(capture.blobs.map(b => b.sha256)).toEqual([digest]); expect(b.bodies.openReadOnly.mock.calls.map(c => c[0].digest)).toEqual([digest]);
    const built = await output(capture, b.bodies); expect((await ContributionArchive.inspect(built.file, b.base, b.bodies, metadataLimits)).target.token).toBe(target.token);
    expect(b.bodies.openReadOnly.mock.calls.every(c => c[0].digest === digest)).toBe(true);
    const bad = { ...b.bodies, openReadOnly: async () => ({ size: bytes.length, stream: () => new Blob([new Uint8Array(bytes.length)]).stream() }) };
    await expect(output(capture, bad)).rejects.toThrow();
    const controller = new AbortController(); let enter!: () => void, cancelled = false;
    const started = new Promise<void>(resolve => { enter = resolve; });
    const blocked = { ...b.bodies, openReadOnly: async () => ({ size: bytes.length, stream: () => new ReadableStream<Uint8Array>({
      pull() { enter(); }, cancel() { cancelled = true; },
    }) }) };
    const pending = writeContributionArchive(capture, blocked, new WritableStream(), { packageId: id('pkg', 2), createdByVersion: '0.0.1', signal: controller.signal });
    await started; controller.abort(); await expect(pending).rejects.toThrow(); expect(cancelled).toBe(true);
  });
});

describe('complete backup originals and ZIP (not durable checkpoint or restore)', () => {
  const change = (source: ProjectMetadataSource, fn: (draft: Record<string, any>) => void) =>
    ProjectMetadataSource.fromFullSource(A.save(A.change(A.load<Record<string, any>>(source.encodeFullSource()), fn)), source.proof, metadataLimits);
  const session = async (source: ProjectMetadataSource) => {
    const rep = fixture().representationsById[id('rep')];
    const provider = await readProjectScene(source.read(), metadataLimits, developmentContentVerifier([
      { variantFamilyId: rep.variantFamilyId, representationId: rep.id, payloadDigest: rep.payloadDigest },
    ]));
    return { read: async () => ({ state: 'ready' as const, source, provider, publication: 'backup-fixture' }) };
  };
  async function backupFixture(empty = false, profile: 'map1' | 'map2' = 'map1') {
    const f = await workspaceFixture(profile), evidence = new Map<string, Uint8Array>(), rows: BackupBaseRecord[] = [];
    for (let n = 1; !empty && n <= 2; n++) {
      const controls = prepareWorkspaceManifest(f.capture, { ...f.options, packageId: id('pkg', n) });
      const metadata = f.capture.metadataBytes(), ref = (bytes: Uint8Array) => ({ sha256: packageByteHash(bytes), byteLength: bytes.length });
      evidence.set(packageByteHash(metadata), metadata); evidence.set(packageByteHash(controls.manifest), controls.manifest);
      rows.push({ identity: f.source.proof.identity, metadataEnvelope: f.source.proof.envelope, workspacePackageId: id('pkg', n),
        workspaceManifestSha256: packageByteHash(controls.manifest), declaredHeads: f.source.heads,
        evidence: { manifest: ref(controls.manifest), metadata: ref(metadata) }, label: `基準 ${n}`,
        completions: [{ observation: 'generated' }, { observation: 'imported', publishedReceiverHeads: f.source.heads }] });
    }
    const bases = { snapshot: vi.fn(async () => ({ records: structuredClone(rows) })), readEvidence: vi.fn(async (ref: { sha256: string }) => evidence.get(ref.sha256)!) };
    return { ...f, evidence, rows, bases };
  }
  async function output(capture: BackupSourceCapture, store: Pick<OriginBlobStore, 'openReadOnly'>) {
    const chunks: BlobPart[] = [];
    const result = await writeBackupArchive(capture, store, new WritableStream({ write(b) { chunks.push(b.slice() as BlobPart); } }),
      { packageId: id('pkg', 10), createdByVersion: '0.0.1' });
    return { result, file: new Blob(chunks) };
  }
  async function rewrite(file: Blob, edit: (manifest: Fixture<'backup'>, values: Map<string, Uint8Array>) => void) {
    const entries = await unpackFixture(file), m = JSON.parse(new TextDecoder().decode(entries[0]!.bytes)) as Fixture<'backup'>;
    const values = new Map(entries.slice(2).map(e => [e.path, e.bytes])); edit(m, values);
    const descriptor = (e: Entry) => ({ path: e.path, sha256: packageByteHash(values.get(e.path)!), byteLength: values.get(e.path)!.length });
    m.metadata = descriptor(m.metadata); m.exchangeBases = descriptor(m.exchangeBases); m.protectedInventory = descriptor(m.protectedInventory);
    m.baseEvidence = m.baseEvidence.map(e => { const bytes = values.get(`base-evidence/sha256/${e.sha256}`)!; return { sha256: e.sha256, byteLength: bytes.length }; });
    recount(m); const manifest = backupEncode(m);
    return fixedZip([{ path: 'manifest.json', bytes: manifest }, { path: 'manifest.sha256', bytes: encode(packageByteHash(manifest)) },
      ...payloads(m).map(e => ({ path: e.path, bytes: values.get(e.path)! }))]);
  }
  it('08b requires a compatible reader when names survive only in retained backup base evidence', async () => {
    const f = await backupFixture(), rep = fixture().representationsById[id('rep')];
    const provider = await readProjectScene(f.source.read(), metadataLimits, developmentContentVerifier([
      { variantFamilyId: rep.variantFamilyId, representationId: rep.id, payloadDigest: rep.payloadDigest },
    ]));
    const named = f.source.prepareEdit(f.source.token, { kind: 'editCaption', captionId: id('cap'), edits: { title: 'Historical named base' } }, provider, 'c'.repeat(32), undefined, { kind: 'self-declared', name: 'PRIVATE_BASE_EDITOR' });
    const capture = await WorkspaceSourceCapture.prepare(await session(named), named.token, f.store, metadataLimits);
    const controls = prepareWorkspaceManifest(capture, { ...f.options, packageId: id('pkg', 1) }), metadata = capture.metadataBytes();
    const reference = (bytes: Uint8Array) => ({ sha256: packageByteHash(bytes), byteLength: bytes.length });
    f.evidence.set(packageByteHash(metadata), metadata); f.evidence.set(packageByteHash(controls.manifest), controls.manifest);
    f.rows[0] = { ...f.rows[0]!, workspaceManifestSha256: packageByteHash(controls.manifest), declaredHeads: named.heads,
      evidence: { manifest: reference(controls.manifest), metadata: reference(metadata) }, completions: [{ observation: 'generated' }] };
    const backup = await BackupSourceCapture.prepare(await session(f.source), f.source.token, f.bases, f.store, metadataLimits);
    expect(backup.source.includesDeclaredEditorNames).toBe(false); expect(backup.description.includesDeclaredEditorNames).toBe(true);
    const built = await output(backup, f.store), reopened = await BackupArchive.inspect(built.file, metadataLimits);
    expect(reopened.source.includesDeclaredEditorNames).toBe(false);
    expect(reopened.archive.control.manifest.requiredCapabilities).toEqual(['editor-attribution-v1']);
    await expect(BackupArchive.inspect(await rewrite(built.file, m => { delete m.requiredCapabilities; }), metadataLimits)).rejects.toThrow();
  });
  it.each(['map1', 'map2'] as const)('keeps %s full original history, multiple historical observations and deduplicated evidence/bodies', async profile => {
    const f = await backupFixture(false, profile), originalRows = JSON.stringify(f.rows), host = await session(f.source);
    const capture = await BackupSourceCapture.prepare(host, f.source.token, f.bases, f.store, metadataLimits);
    const built = await output(capture, f.store), reopened = await BackupArchive.inspect(built.file, metadataLimits);
    expect(reopened.source.semanticProfile).toBe(profile);
    expect(built.result.kind).toBe('generated-backup-archive'); expect(reopened.source.originalChanges()).toEqual(f.source.originalChanges());
    expect(reopened.description.table.records).toEqual(f.rows); expect(reopened.description.baseEvidence).toHaveLength(3);
    expect(reopened.description.blobs).toEqual(f.capture.blobs); expect(JSON.stringify(f.rows)).toBe(originalRows);
    expect(await reopened.archive.entryBytes('metadata.am', L.sourceBytes)).toEqual(f.capture.metadataBytes());
    expect((await unpackFixture(built.file)).map(e => e.path)).toEqual(['manifest.json', 'manifest.sha256', ...capture.originals().map(e => e.path), ...capture.blobs.map(e => e.path)]);
    expect(new Uint8Array(await fixedZip(await unpackFixture(built.file)).arrayBuffer())).toEqual(new Uint8Array(await built.file.arrayBuffer()));
    await expect(WorkspaceArchive.inspect(built.file, metadataLimits)).rejects.toThrow('workspace-purpose');
    await expect(BackupArchive.inspect(f.file, metadataLimits)).rejects.toThrow('backup-purpose');
  });
  it('streams and includes base-only model and image after current roots are removed', async () => {
    const f = await backupFixture(), removed = change(f.source, d => {
      for (const key of ['assetsById', 'captionsById', 'captionAttachmentsById', 'sceneAssetMembershipsById', 'sceneCaptionMembershipsById', 'materialOverridesById', 'captionTagMembershipsById'])
        for (const row of Object.values(d[key]) as Record<string, any>[]) row.lifecycle = new A.ImmutableString(canonical({ state: 'deleted', reason: 'userDelete', eventId: id('evt', 99) }));
    });
    const store = { openReadOnly: vi.fn(f.store.openReadOnly) }, capture = await BackupSourceCapture.prepare(await session(removed), removed.token, f.bases, store, metadataLimits);
    expect(capture.description.inventory).toEqual({ schema: 'lociview-protected-inventory-1', blobs: f.capture.blobs.map(e => ({ sha256: e.sha256, byteLength: e.byteLength, reasons: ['exchangeBase'] })) });
    expect(store.openReadOnly.mock.calls.map(c => c[0].digest)).toEqual(f.capture.blobs.map(e => e.sha256));
    const built = await output(capture, store), reopened = await BackupArchive.inspect(built.file, metadataLimits);
    expect(reopened.source.originalChanges()).toEqual(removed.originalChanges());
    for (const e of f.capture.blobs) expect(await reopened.archive.entryBytes(e.path, L.sourceBytes)).toEqual(f.bodies.get(e.sha256));
    expect(store.openReadOnly).toHaveBeenCalledTimes(f.capture.blobs.length * 2);
  });
  it('06i owns identical manual backup inputs without touching body stream/blob getters', async () => {
    const f = await backupFixture(), host = await session(f.source);
    const strict = await BackupSourceCapture.prepare(host, f.source.token, f.bases, f.store, metadataLimits);
    const streams = vi.fn(() => { throw Error('manual preflight must not access streams'); });
    const store = { openReadOnly: vi.fn(async (ref: { byteLength: number }) => ({ size: ref.byteLength,
      get stream(): () => ReadableStream<Uint8Array> { return streams(); },
      get blob(): () => Promise<Blob> { return streams(); } })) };
    const manual = await BackupSourceCapture.prepareManualOutput(host, f.source.token, f.bases, store, metadataLimits);
    expect(streams).not.toHaveBeenCalled();
    expect(store.openReadOnly.mock.calls.map(c => c[0])).toEqual(strict.blobs.map(b => strict.bodyRefs.find(r => r.digest === b.sha256)));
    expect(manual.description).toEqual(strict.description); expect(manual.source.encodeFullSource()).toEqual(strict.source.encodeFullSource());
    expect(await Promise.all(manual.originals().map(e => e.read()))).toEqual(await Promise.all(strict.originals().map(e => e.read())));
    const abort = new AbortController();
    const interrupted = { openReadOnly: async (ref: { byteLength: number }) => { abort.abort(); return { size: ref.byteLength, get stream() { return streams(); } }; } };
    await expect(BackupSourceCapture.prepareManualOutput(host, f.source.token, f.bases, interrupted, metadataLimits, abort.signal)).rejects.toThrow();
    expect(streams).not.toHaveBeenCalled();
    for (const failure of ['missing', 'suspect', 'size']) {
      const unavailable = { openReadOnly: async (ref: { byteLength: number }) => {
        if (failure !== 'size') throw Error(failure);
        return { size: ref.byteLength + 1, get stream() { return streams(); } };
      } };
      await expect(BackupSourceCapture.prepareManualOutput(host, f.source.token, f.bases, unavailable, metadataLimits)).rejects.toThrow(failure === 'size' ? 'backup-body-size' : failure);
    }
    expect(streams).not.toHaveBeenCalled();
    const read = await host.read(), changed = { read: vi.fn().mockResolvedValueOnce(read).mockResolvedValue({ ...read, publication: 'changed' }) };
    await expect(BackupSourceCapture.prepareManualOutput(changed, f.source.token, f.bases, store, metadataLimits)).rejects.toThrow('publication-changed');
    const disappearing = { read: async () => { Reflect.deleteProperty(disappearing, 'read'); return read; } };
    await expect(BackupSourceCapture.prepareManualOutput(disappearing, f.source.token, f.bases, store, metadataLimits)).rejects.toThrow();
    const bases = { ...f.bases, snapshot: vi.fn().mockResolvedValueOnce({ records: f.rows }).mockResolvedValue({ records: [] }) };
    await expect(BackupSourceCapture.prepareManualOutput(host, f.source.token, bases, store, metadataLimits)).rejects.toThrow('bases-changed');
  });
  it.each(['current', 'conflict', 'exchangeBase'] as const)('06i rejects same-size %s corruption during generation without changing expected bodies', async role => {
    const f = await backupFixture(role !== 'exchangeBase'); let source = f.source;
    if (role === 'exchangeBase') source = change(source, d => {
      for (const key of ['assetsById', 'captionsById', 'captionAttachmentsById', 'sceneAssetMembershipsById', 'sceneCaptionMembershipsById', 'materialOverridesById', 'captionTagMembershipsById'])
        for (const row of Object.values(d[key]) as Record<string, any>[]) row.lifecycle = new A.ImmutableString(canonical({ state: 'deleted', reason: 'userDelete', eventId: id('evt', 99) }));
    });
    if (role === 'conflict') {
      const branch = (n: number) => change(source, d => { d.assetsById[id('ast')].lifecycle = new A.ImmutableString(canonical({ state: 'active', reason: 'initial', eventId: id('evt', n) })); });
      source = branch(90).appendOriginal(branch(91).originalChanges());
    }
    const host = await session(source), strict = await BackupSourceCapture.prepare(host, source.token, f.bases, f.store, metadataLimits);
    const inventory = strict.description.inventory as unknown as ReturnType<typeof protectedWorkspaceInventory>;
    const protectedBody = inventory.blobs.find(b => b.reasons.includes(role))!;
    expect(protectedBody).toBeDefined(); const bytes = f.bodies.get(protectedBody.sha256)!, corrupt = bytes.slice(); corrupt[0] = corrupt[0]! ^ 255;
    f.bodies.set(protectedBody.sha256, corrupt);
    const manual = await BackupSourceCapture.prepareManualOutput(host, source.token, f.bases, f.store, metadataLimits);
    expect(manual.blobs).toEqual(strict.blobs); expect(manual.description.inventory).toEqual(strict.description.inventory);
    await expect(output(manual, f.store)).rejects.toThrow();
    await expect(BackupSourceCapture.prepare(host, source.token, f.bases, f.store, metadataLimits)).rejects.toThrow();
    const originals = manual.originals(), table = await originals.find(e => e.path === 'exchange-bases.json')!.read();
    const evidence = await Promise.all(originals.filter(e => e.path.startsWith('base-evidence/')).map(async e => ({ reference: { sha256: e.sha256, byteLength: e.byteLength }, bytes: await e.read() })));
    await expect(BackupSourceCapture.restore(source.encodeFullSource(), source.proof, source.token, table, evidence, f.store, metadataLimits)).rejects.toThrow();
    f.bodies.set(protectedBody.sha256, bytes);
    const reopened = await BackupArchive.inspect((await output(manual, f.store)).file, metadataLimits);
    expect(reopened.description.blobs).toEqual(strict.blobs); expect(reopened.source.originalChanges()).toEqual(source.originalChanges());
  });
  it('supports empty bases and retains concurrent choices and edit/revert originals', async () => {
    const f = await backupFixture(true);
    const title = (s: ProjectMetadataSource, value: string) => change(s, d => { d.captionsById[id('cap')].title = new A.ImmutableString(canonical(value)); });
    const left = title(title(f.source, 'Intermediate'), 'Left'), right = title(f.source, 'Right'), target = left.appendOriginal(right.originalChanges());
    const capture = await BackupSourceCapture.prepare(await session(target), target.token, f.bases, f.store, metadataLimits);
    const reopened = await BackupArchive.inspect((await output(capture, f.store)).file, metadataLimits);
    expect(reopened.description.table.records).toEqual([]); expect(reopened.description.baseEvidence).toEqual([]);
    expect(reopened.source.originalChanges()).toEqual(target.originalChanges()); expect(reopened.source.heads).toHaveLength(2);
    const changes = target.originalChanges().map(bytes => A.decodeChange(bytes));
    expect(reopened.source.originalCounts).toEqual({
      operations: changes.reduce((sum, change) => sum + change.ops.length, 0),
      dependencies: changes.reduce((sum, change) => sum + change.deps.length, 0),
    });
    expect(Object.isFrozen(reopened.source.originalCounts)).toBe(true);
    expect((await reopened.source.inspectOriginal({ maxNodes: L.inspectionNodes, maxWork: L.inspectionWork })).candidates.fields.find(f => f.path.join('/') === `captionsById/${id('cap')}/title`)!.candidates).toHaveLength(2);
  });
  it('refuses stale Session/base capture, unsupported source and missing/corrupt originals or bodies', async () => {
    const f = await backupFixture(), host = await session(f.source), read = await host.read();
    const changed = { read: vi.fn().mockResolvedValueOnce(read).mockResolvedValue({ ...read, publication: 'changed' }) };
    await expect(BackupSourceCapture.prepare(changed, f.source.token, f.bases, f.store, metadataLimits)).rejects.toThrow('publication-changed');
    const bases = { ...f.bases, snapshot: vi.fn().mockResolvedValueOnce({ records: f.rows }).mockResolvedValue({ records: [] }) };
    await expect(BackupSourceCapture.prepare(host, f.source.token, bases, f.store, metadataLimits)).rejects.toThrow('bases-changed');
    await expect(BackupSourceCapture.prepare({ read: async () => ({ ...read, state: 'pending' as const }) }, f.source.token, f.bases, f.store, metadataLimits)).rejects.toThrow('not-ready');
    await expect(BackupSourceCapture.prepare(host, f.source.token, { ...f.bases, readEvidence: async () => new Uint8Array(1) }, f.store, metadataLimits)).rejects.toThrow('evidence-bytes');
    const corrupt = { openReadOnly: async (ref: { byteLength: number }) => ({ size: ref.byteLength, stream: () => new Blob([new Uint8Array(ref.byteLength)]).stream() }) };
    await expect(BackupSourceCapture.prepare(host, f.source.token, f.bases, corrupt, metadataLimits)).rejects.toThrow();
    const unknown = change(f.source, d => { d.project.future = new A.ImmutableString('true'); });
    await expect(BackupSourceCapture.restore(unknown.encodeFullSource(), unknown.proof, unknown.token, backupEncode({ records: [] }), [], f.store, metadataLimits)).rejects.toThrow('opaque-inventory-required');
  });
  it('owns frozen caller bytes and refuses invalid canonical tables or forged provenance', async () => {
    const f = await backupFixture(), table = backupEncode({ records: f.rows }), source = f.source.encodeFullSource();
    const evidence = [...f.evidence].sort(([a], [b]) => a < b ? -1 : 1).map(([sha256, bytes]) => ({ reference: { sha256, byteLength: bytes.length }, bytes: bytes.slice() }));
    const pending = BackupSourceCapture.restore(source, f.source.proof, f.source.token, table, evidence, f.store, metadataLimits);
    source.fill(0); table.fill(0); evidence.forEach(e => e.bytes.fill(0));
    const capture = await pending, built = await output(capture, f.store);
    expect((await BackupArchive.inspect(built.file, metadataLimits)).source.token).toBe(f.source.token);
    for (const edit of [ (r: any[]) => r.reverse(), (r: any[]) => r.push(r[0]), (r: any[]) => { r[0].completions.reverse(); },
      (r: any[]) => { r[0].completions = []; }, (r: any[]) => { r[0].path = 'private'; }, (r: any[]) => { r[0].identity.projectId = id('prj', 99); } ]) {
      const rows = structuredClone(f.rows); edit(rows); expect(() => readBackupBases(backupEncode({ records: rows }), f.source.proof)).toThrow();
    }
    expect(() => readBackupBases(encode('{"records":[],"records":[]}'), f.source.proof)).toThrow();
    expect(() => BackupSourceCapture.restore(new Uint8Array(L.sourceBytes + 1), f.source.proof, f.source.token, backupEncode({ records: [] }), [], f.store, metadataLimits)).toThrow('original-budget');
    expect(() => BackupSourceCapture.restore(f.source.encodeFullSource(), f.source.proof, f.source.token, new Uint8Array(L.controlBytes + 1), [], f.store, metadataLimits)).toThrow('original-budget');
    expect(() => BackupSourceCapture.restore(f.source.encodeFullSource(), f.source.proof, f.source.token, backupEncode({ records: [] }), Array(L.baseEvidenceCount + 1).fill(null), f.store, metadataLimits)).toThrow('original-budget');
    const largeControls = Array.from({ length: 5 }, (_, i) => ({ ...structuredClone(f.rows[0]!), workspacePackageId: id('pkg', i + 1),
      evidence: { ...f.rows[0]!.evidence, manifest: { sha256: hash(100 + i), byteLength: L.controlBytes } } }));
    expect(() => readBackupBases(backupEncode({ records: largeControls }), f.source.proof)).toThrow('control-budget');
    const misbound = await rewrite(built.file, (m, values) => { const rows = structuredClone(f.rows); rows[0]!.workspaceManifestSha256 = hash(80); values.set(m.exchangeBases.path, backupEncode({ records: rows })); });
    await expect(BackupArchive.inspect(misbound, metadataLimits)).rejects.toThrow();
  });
  it('rejects semantically forged inventory/summary and extra or missing evidence despite valid ZIP hashes', async () => {
    const f = await backupFixture(), capture = await BackupSourceCapture.prepare(await session(f.source), f.source.token, f.bases, f.store, metadataLimits);
    const built = await output(capture, f.store);
    const wrongReasons = await rewrite(built.file, (m, values) => {
      const inventory = JSON.parse(new TextDecoder().decode(values.get(m.protectedInventory.path)!)); inventory.blobs[0].reasons = ['current']; values.set(m.protectedInventory.path, backupEncode(inventory));
    });
    await expect(BackupArchive.inspect(wrongReasons, metadataLimits)).rejects.toThrow('protected-inventory');
    const wrongSummary = await rewrite(built.file, m => { m.summary.entityClasses[0]!.count++; });
    await expect(BackupArchive.inspect(wrongSummary, metadataLimits)).rejects.toThrow('backup-summary');
    const missing = await rewrite(built.file, m => { m.baseEvidence.pop(); });
    await expect(BackupArchive.inspect(missing, metadataLimits)).rejects.toThrow('evidence-union');
    const extra = await rewrite(built.file, (m, values) => { const bytes = encode('undeclared proof'), sha256 = packageByteHash(bytes); m.baseEvidence.push({ sha256, byteLength: bytes.length });
      m.baseEvidence.sort((a, b) => a.sha256 < b.sha256 ? -1 : 1); values.set(`base-evidence/sha256/${sha256}`, bytes); });
    await expect(BackupArchive.inspect(extra, metadataLimits)).rejects.toThrow('evidence-union');
    expect(prepareBackupManifest(capture, { packageId: id('pkg', 10), createdByVersion: '0.0.1' }).control.manifest.purpose).toBe('backup');
  });
  it('cancels blocked capture/output and refuses sink failure without completion', async () => {
    const f = await backupFixture(), capture = await BackupSourceCapture.prepare(await session(f.source), f.source.token, f.bases, f.store, metadataLimits);
    const preAbort = new AbortController(); preAbort.abort();
    await expect(BackupArchive.inspect((await output(capture, f.store)).file, metadataLimits, preAbort.signal)).rejects.toThrow();
    await expect(output(capture, { openReadOnly: async () => { throw new Error('missing body'); } })).rejects.toThrow('missing body');
    await expect(writeBackupArchive(capture, f.store, new WritableStream({ write() { throw new Error('sink failed'); } }),
      { packageId: id('pkg', 10), createdByVersion: '0.0.1' })).rejects.toThrow('sink failed');
    for (const phase of ['capture', 'output']) {
      const abort = new AbortController(); let enter!: () => void, cancelled = false;
      const started = new Promise<void>(resolve => { enter = resolve; });
      const store = { openReadOnly: async (ref: { byteLength: number }) => ({ size: ref.byteLength, stream: () => new ReadableStream<Uint8Array>({ pull() { enter(); }, cancel() { cancelled = true; } }) }) };
      const pending = phase === 'capture' ? BackupSourceCapture.prepare(await session(f.source), f.source.token, f.bases, store, metadataLimits, abort.signal) :
        writeBackupArchive(capture, store, new WritableStream(), { packageId: id('pkg', 10), createdByVersion: '0.0.1', signal: abort.signal });
      const rejected = expect(pending).rejects.toThrow(); await started; abort.abort(); await rejected; expect(cancelled).toBe(true);
    }
  });

  it('bounds backup archive-body-open to <= 4-entry groups, releases between groups, keeps non-backup serial, and drains failures/aborts in deterministic order', async () => {
    const f = await backupFixture(true);
    const capture = await BackupSourceCapture.prepareManualOutput(await session(f.source), f.source.token, f.bases, f.store, metadataLimits);
    const opts = { packageId: id('pkg', 10), createdByVersion: '0.0.1' };
    const baseManifest = JSON.parse(new TextDecoder().decode(prepareBackupManifest(capture, opts).manifest)) as Mutable<PackageManifest>;
    const originals = capture.originals();
    const extraBlobs = Array.from({ length: 9 }, (_, i) => {
      const data = Uint8Array.from({ length: 24 + i }, (__, j) => (i * 29 + j + 5) % 251);
      const sha256 = packageByteHash(data);
      return { data, entry: { path: `blobs/sha256/${sha256}`, sha256, byteLength: data.length },
        ref: { ...capture.bodyRefs[0]!, digest: sha256, byteLength: data.length } };
    }).sort((a, b) => a.entry.path < b.entry.path ? -1 : 1);
    const makeControls = (blobs: readonly Entry[]) => {
      const m = structuredClone(baseManifest);
      m.blobs = [...blobs];
      recount(m);
      const manifest = backupEncode(m);
      return { manifest, checksum: encode(packageByteHash(manifest)), capture: { blobs: m.blobs, bodyRefs: extraBlobs.filter(b => blobs.some(e => e.sha256 === b.entry.sha256)).map(b => b.ref) } };
    };
    const many = makeControls(extraBlobs.map(b => b.entry));
    const bytesBySha = new Map(extraBlobs.map(b => [b.entry.sha256, b.data]));
    const indexOfSha = new Map(extraBlobs.map((b, idx) => [b.entry.sha256, idx]));

    // 1. 9 backup blobs (4 + 4 + 1): <= 4 concurrent opens, all entries in group G stream completely before group G+1 opens.
    let activeOpens = 0, peakOpens = 0;
    const streamedDone = new Set<string>();
    const doneAtOpen = new Map<string, number>();
    // Hold the fourth open until the first entry has streamed. No sleep or
    // timing threshold distinguishes ordered consumption from a batch barrier.
    let releaseFourth!: () => void;
    const firstStreamed = new Promise<void>(resolve => { releaseFourth = resolve; });
    const groupStore: Pick<OriginBlobStore, 'openReadOnly'> = {
      openReadOnly: async ref => {
        const digestHex = String(ref.digest);
        doneAtOpen.set(digestHex, streamedDone.size);
        activeOpens++; peakOpens = Math.max(peakOpens, activeOpens);
        try {
          if (indexOfSha.get(digestHex) === 3) await firstStreamed;
          else await Promise.resolve();
          const bytes = bytesBySha.get(digestHex)!;
          return {
            size: bytes.length,
            stream: () => {
              let sent = false;
              return new ReadableStream<Uint8Array>({
                pull(c) {
                  if (!sent) { sent = true; c.enqueue(bytes); return; }
                  streamedDone.add(digestHex);
                  if (indexOfSha.get(digestHex) === 0) releaseFourth();
                  c.close();
                },
              }, { highWaterMark: 0 });
            },
          };
        } finally { activeOpens--; }
      },
    };
    const parts9: BlobPart[] = [];
    const gen9 = await writeCausalArchive(many.capture, many, originals, groupStore,
      new WritableStream({ write(b) { parts9.push(b.slice() as BlobPart); } }), opts);
    expect(peakOpens).toBeGreaterThan(1);
    expect(peakOpens).toBeLessThanOrEqual(4);
    expect(activeOpens).toBe(0);
    for (let i = 4; i < 8; i++) expect(doneAtOpen.get(extraBlobs[i]!.entry.sha256)).toBe(4);
    expect(doneAtOpen.get(extraBlobs[8]!.entry.sha256)).toBe(8);
    expect((await PackageArchive.inspect(new Blob(parts9))).sha256).toBe(gen9.sha256);

    // 2. Non-backup (teamWorkspace) stays strictly sequential (peakOpens === 1).
    const wsTemplate = (await PackageArchive.inspect(f.file)).control.manifest;
    const wsM = structuredClone(wsTemplate) as Mutable<PackageManifest>;
    wsM.blobs = extraBlobs.slice(0, 6).map(b => b.entry);
    recount(wsM);
    const wsManifest = encode(canonical(wsM as unknown as JsonValue));
    let wsActive = 0, wsPeak = 0;
    const wsParts: BlobPart[] = [];
    const wsGen = await writeCausalArchive(
      { blobs: wsM.blobs, bodyRefs: extraBlobs.slice(0, 6).map(b => b.ref) },
      { manifest: wsManifest, checksum: encode(packageByteHash(wsManifest)) },
      [{ path: 'metadata.am', bytes: f.capture.metadataBytes() }],
      {
        openReadOnly: async ref => {
          wsActive++; wsPeak = Math.max(wsPeak, wsActive);
          try {
            await new Promise(resolve => setTimeout(resolve, 8));
            const bytes = bytesBySha.get(String(ref.digest))!;
            return { size: bytes.length, stream: () => new Blob([bytes as BlobPart]).stream() };
          } finally { wsActive--; }
        },
      },
      new WritableStream({ write(b) { wsParts.push(b.slice() as BlobPart); } }),
      f.options,
    );
    expect(wsPeak).toBe(1);
    expect(wsActive).toBe(0);
    expect((await PackageArchive.inspect(new Blob(wsParts))).sha256).toBe(wsGen.sha256);

    // 3a. Case A: entry 0 open error waits for drain and wins over earlier entry 1 open failure; zero streams called; group 1 not started.
    let firstEntered!: () => void, releaseFirst!: () => void, firstReleased = false, streamCalls = 0, dispatched = 0, settled = false;
    const entered0 = new Promise<void>(resolve => { firstEntered = resolve; });
    const hold0 = new Promise<void>(resolve => { releaseFirst = resolve; });
    activeOpens = 0;
    const failOrderStore: Pick<OriginBlobStore, 'openReadOnly'> = {
      openReadOnly: async ref => {
        const idx = indexOfSha.get(String(ref.digest))!;
        dispatched++; activeOpens++;
        try {
          if (idx === 0) { firstEntered(); await hold0; firstReleased = true; throw Error('open-err-0'); }
          if (idx === 1) { await entered0; throw Error('open-err-1'); }
          await new Promise(resolve => setTimeout(resolve, 5));
          const bytes = bytesBySha.get(String(ref.digest))!;
          return { size: bytes.length, stream: () => { streamCalls++; return new Blob([bytes as BlobPart]).stream(); } };
        } finally { activeOpens--; }
      },
    };
    const failRun = writeCausalArchive(many.capture, many, originals, failOrderStore, new WritableStream(), opts).finally(() => { settled = true; });
    void failRun.catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(settled).toBe(false);
    expect(firstReleased).toBe(false);
    expect(dispatched).toBeLessThanOrEqual(4);
    expect(streamCalls).toBe(0);
    releaseFirst();
    await expect(failRun).rejects.toThrow('open-err-0');
    expect(firstReleased).toBe(true);
    expect(activeOpens).toBe(0);
    expect(streamCalls).toBe(0);
    expect(dispatched).toBeLessThanOrEqual(4);

    // 3b. Case B: entry 0 stream failure (nested-zip) wins over entry 1 open failure inside same group; entry 2/3 never streamed.
    const streamedOrder: number[] = [];
    dispatched = 0; activeOpens = 0;
    const streamVsOpenStore: Pick<OriginBlobStore, 'openReadOnly'> = {
      openReadOnly: async ref => {
        const idx = indexOfSha.get(String(ref.digest))!;
        dispatched++; activeOpens++;
        try {
          if (idx === 1) throw Error('open-err-1');
          const orig = bytesBySha.get(String(ref.digest))!.slice();
          if (idx === 0) orig.set([0x50, 0x4b, 3, 4], 0);
          return {
            size: orig.length,
            stream: () => { streamedOrder.push(idx); return new Blob([orig as BlobPart]).stream(); },
          };
        } finally { activeOpens--; }
      },
    };
    await expect(writeCausalArchive(many.capture, many, originals, streamVsOpenStore, new WritableStream(), opts)).rejects.toThrow(/nested-zip/);
    expect(streamedOrder).toEqual([0]);
    expect(dispatched).toBeLessThanOrEqual(4);
    expect(activeOpens).toBe(0);

    // 3c. Case C: size mismatch at entry 2 rejects workspace-body-size without calling entry 2/3 streams or starting group 1.
    const streamedC: number[] = [];
    dispatched = 0; activeOpens = 0;
    await expect(writeCausalArchive(many.capture, many, originals, {
      openReadOnly: async ref => {
        const idx = indexOfSha.get(String(ref.digest))!;
        dispatched++; activeOpens++;
        try {
          const bytes = bytesBySha.get(String(ref.digest))!;
          return {
            size: idx === 2 ? bytes.length + 1 : bytes.length,
            stream: () => { streamedC.push(idx); return new Blob([bytes as BlobPart]).stream(); },
          };
        } finally { activeOpens--; }
      },
    }, new WritableStream(), opts)).rejects.toThrow('workspace-body-size');
    expect(streamedC).toEqual([0, 1]);
    expect(dispatched).toBeLessThanOrEqual(4);
    expect(activeOpens).toBe(0);

    // 3d. Case D: missing bodyRef at entry 1 rejects workspace-body-ref without dispatching entries 2..8.
    dispatched = 0; activeOpens = 0;
    const streamedD: number[] = [];
    const missingRefCapture = {
      blobs: many.capture.blobs,
      bodyRefs: many.capture.bodyRefs.filter(r => r.digest !== extraBlobs[1]!.entry.sha256),
    };
    await expect(writeCausalArchive(missingRefCapture, many, originals, {
      openReadOnly: async ref => {
        const idx = indexOfSha.get(String(ref.digest))!;
        dispatched++; activeOpens++;
        try {
          const bytes = bytesBySha.get(String(ref.digest))!;
          return { size: bytes.length, stream: () => { streamedD.push(idx); return new Blob([bytes as BlobPart]).stream(); } };
        } finally { activeOpens--; }
      },
    }, new WritableStream(), opts)).rejects.toThrow('workspace-body-ref');
    expect(dispatched).toBe(1);
    expect(streamedD).toEqual([0]);
    expect(activeOpens).toBe(0);

    // 3e. Case E: abort during group 0 open drains in-flight open, leaves zero streams, and throws AbortError.
    const abortCtrl = new AbortController();
    let abortEntered!: () => void, releaseAbort!: () => void, abortReleased = false, abortSettled = false;
    const abortEnteredP = new Promise<void>(resolve => { abortEntered = resolve; });
    const abortHold = new Promise<void>(resolve => { releaseAbort = resolve; });
    dispatched = 0; activeOpens = 0; streamCalls = 0;
    const abortRun = writeCausalArchive(many.capture, many, originals, {
      openReadOnly: async ref => {
        const idx = indexOfSha.get(String(ref.digest))!;
        dispatched++; activeOpens++;
        try {
          if (idx === 0) { abortEntered(); await abortHold; abortReleased = true; }
          const bytes = bytesBySha.get(String(ref.digest))!;
          return { size: bytes.length, stream: () => { streamCalls++; return new Blob([bytes as BlobPart]).stream(); } };
        } finally { activeOpens--; }
      },
    }, new WritableStream(), { ...opts, signal: abortCtrl.signal }).finally(() => { abortSettled = true; });
    void abortRun.catch(() => {});
    await abortEnteredP;
    abortCtrl.abort();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(abortSettled).toBe(false);
    expect(abortReleased).toBe(false);
    releaseAbort();
    await expect(abortRun).rejects.toMatchObject({ name: 'AbortError' });
    expect(abortReleased).toBe(true);
    expect(streamCalls).toBe(0);
    expect(activeOpens).toBe(0);
    expect(dispatched).toBeLessThanOrEqual(4);

    const one = makeControls([extraBlobs[0]!.entry]), simultaneous = new AbortController();
    await expect(writeCausalArchive(one.capture, one, originals, {
      async openReadOnly() { simultaneous.abort(); throw Error('single-open-failed'); },
    }, new WritableStream(), { ...opts, signal: simultaneous.signal })).rejects.toThrow('single-open-failed');

    // 3f. Case F: 0-blob backup emits no archive-body-open and passes PackageArchive.inspect.
    const zero = makeControls([]);
    const zeroStages: string[] = [];
    const zeroParts: BlobPart[] = [];
    await writeCausalArchive(zero.capture, zero, originals, f.store,
      new WritableStream({ write(b) { zeroParts.push(b.slice() as BlobPart); } }),
      { ...opts, timing: stage => { zeroStages.push(stage); } });
    expect(zeroStages).not.toContain('archive-body-open');
    await expect(PackageArchive.inspect(new Blob(zeroParts))).resolves.toMatchObject({ kind: 'package-archive-integrity' });
  });
});

describe('connected Workspace ZIP generation and integrity (not admission or external saving)', () => {
  it('groups checked sink writes with exact ZIP bytes, full blocks and owned tails under backpressure', async () => {
    const f = await workspaceFixture(), block = 1_048_576;
    const template = (await PackageArchive.inspect(f.file)).control.manifest;
    for (const exact of [true, false]) {
      const make = (length: number) => {
        const bytes = Uint8Array.from({ length }, (_, i) => i % 251), sha256 = packageByteHash(bytes);
        const entry = { path: `blobs/sha256/${sha256}`, sha256, byteLength: length };
        const blobs = [...f.capture.blobs, entry].sort((a, b) => a.path < b.path ? -1 : 1);
        const m = structuredClone(template) as Mutable<PackageManifest>; m.blobs = blobs; recount(m);
        const manifest = encode(canonical(m as unknown as JsonValue)), checksum = encode(packageByteHash(manifest));
        return { bytes, entry, blobs, manifest, checksum, control: readManifestControl(manifest, checksum) };
      };
      let data = make(2 * block + 37);
      if (exact) data = make(data.bytes.length + Math.ceil(data.control.archiveByteLength / block) * block - data.control.archiveByteLength);
      const capture = { blobs: data.blobs, bodyRefs: [...f.capture.bodyRefs,
        { ...f.capture.bodyRefs[0]!, digest: data.entry.sha256, byteLength: data.entry.byteLength }] };
      const expected = new Uint8Array(await fixedZip([
        { path: 'manifest.json', bytes: data.manifest }, { path: 'manifest.sha256', bytes: data.checksum },
        { path: 'metadata.am', bytes: f.capture.metadataBytes() },
        ...data.blobs.map(e => ({ path: e.path, bytes: e.sha256 === data.entry.sha256 ? data.bytes : f.bodies.get(e.sha256)! })),
      ]).arrayBuffer());
      try {
        for (const chunkSize of [65_536, block - 1, block, block + 1, 2 * block]) {
          configure({ chunkSize });
          const parts: Uint8Array[] = [];
          const result = await writeCausalArchive(capture, data, [{ path: 'metadata.am', bytes: f.capture.metadataBytes() }], {
            openReadOnly: async (ref, limits) => ref.digest === data.entry.sha256
              ? { size: data.bytes.length, stream: () => new Blob([data.bytes]).stream() }
              : f.store.openReadOnly(ref, limits),
          }, new WritableStream({ async write(bytes) {
            // Retain actual sink blocks across later writes: reuse would corrupt them.
            parts.push(bytes); await new Promise(resolve => setTimeout(resolve, 0));
          } }), f.options);
          const actual = Buffer.concat(parts);
          expect(Buffer.compare(actual, Buffer.from(expected))).toBe(0); expect(result.sha256).toBe(packageByteHash(expected));
          expect((await PackageArchive.inspect(new Blob(parts as BlobPart[]))).byteLength).toBe(expected.length);
          if (chunkSize < block) {
            expect(parts).toHaveLength(Math.ceil(expected.length / block));
            expect(parts.slice(0, -1).every(p => p.length === block)).toBe(true);
            expect(parts.at(-1)!.length).toBe(exact ? block : expected.length % block);
          } else { expect(parts.some(p => p.length >= block)).toBe(true); expect(parts.every(p => p.length <= L.chunkBytes)).toBe(true); }
        }
      } finally { configure({ chunkSize: 65_536 }); }
    }
  });
  it.each(['map1', 'map2'] as const)('rejects %s causal summary-profile relabelling after container checksums are recomputed', async profile => {
    const f = await workspaceFixture(profile), entries = await unpackFixture(f.file);
    const manifest = JSON.parse(new TextDecoder().decode(entries[0]!.bytes));
    manifest.summary.algorithm = profile === 'map1' ? 'lociview-project-summary-2' : 'lociview-project-summary-1';
    entries[0]!.bytes = encode(canonical(manifest)); entries[1]!.bytes = encode(packageByteHash(entries[0]!.bytes));
    await expect(WorkspaceArchive.inspect(fixedZip(entries), metadataLimits)).rejects.toThrow();
  });
  it('attributes protected current, conflicting and base-only bodies without retaining weak history', async () => {
    const f = await workspaceFixture(), inspection = await f.source.inspectOriginal({ maxNodes: L.inspectionNodes, maxWork: L.inspectionWork });
    const candidates = inspection.candidates, base = { path: `blobs/sha256/${hash(99)}`, sha256: hash(99), byteLength: 17 };
    const ordinary = protectedWorkspaceInventory(candidates, [base, f.capture.blobs[0]!]);
    expect(ordinary.blobs.find(b => b.sha256 === base.sha256)!.reasons).toEqual(['exchangeBase']);
    expect(ordinary.blobs.find(b => b.sha256 === f.capture.blobs[0]!.sha256)!.reasons).toEqual(['current', 'exchangeBase']);
    expect(ordinary.blobs).toHaveLength(f.capture.blobs.length + 1);
    // Attribution-unit candidate ports: mutable equal candidates remain conflict;
    // equal whole immutable candidates remain one unambiguous value.
    const duplicate = (path: string[]) => ({ ...candidates, fields: candidates.fields.map(field => {
      if (JSON.stringify(field.path) !== JSON.stringify(path)) return field;
      const candidate = { ...field.candidates[0]!, operationId: 'fixture-second-candidate' };
      return { ...field, candidates: [...field.candidates, candidate], validOperationIds: [...field.validOperationIds, candidate.operationId] };
    }) });
    const rep = fixture().representationsById[id('rep')] as JsonObject, sha = (rep.blob as JsonObject).digest;
    expect(protectedWorkspaceInventory(duplicate(['assetsById', id('ast'), 'status']), []).blobs.find(b => b.sha256 === sha)!.reasons).toEqual(['conflict']);
    expect(protectedWorkspaceInventory(duplicate(['assetsById', id('ast'), 'lifecycle']), []).blobs.find(b => b.sha256 === sha)!.reasons).toEqual(['conflict']);
    expect(protectedWorkspaceInventory(duplicate(['representationsById', id('rep')]), []).blobs.find(b => b.sha256 === sha)!.reasons).toEqual(['current']);
  });
  it('pulls one 64 KiB view at a time from a bounded raw chunk and counts empty/raw reads', async () => {
    const raw = new Uint8Array(L.chunkBytes); raw[raw.length - 1] = 7;
    let reads = 0, charged = 0;
    const input = new ReadableStream<Uint8Array>({ pull(c) {
      reads++; if (reads === 1) c.enqueue(raw); else if (reads === 2) c.enqueue(new Uint8Array()); else c.close();
    } }, { highWaterMark: 0 });
    const reader = workspaceInputChunks(input, new AbortController().signal, () => { charged++; }).getReader();
    try {
      for (let i = 0; i < raw.length / 65_536; i++) {
        const r = await reader.read(); expect(r.done).toBe(false); expect(r.value!.length).toBe(65_536);
        expect(r.value!.buffer).toBe(raw.buffer); expect(r.value!.byteOffset).toBe(i * 65_536);
        expect(reads).toBe(1); expect(charged).toBe(1); // No next raw read or eager copy queue.
      }
      expect((await reader.read()).value).toHaveLength(0); expect(reads).toBe(2);
      expect((await reader.read()).done).toBe(true); expect(charged).toBe(3);
    } finally { reader.releaseLock(); }
    let cancelled = false;
    const oversized = workspaceInputChunks(new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(L.chunkBytes + 1)); }, cancel() { cancelled = true; } }),
      new AbortController().signal, () => {}).getReader();
    try { await expect(oversized.read()).rejects.toThrow(/zip-input-budget/); } finally { oversized.releaseLock(); }
    expect(cancelled).toBe(true);
    let zeros = 0;
    const empty = workspaceInputChunks(new ReadableStream<Uint8Array>({ pull(c) { zeros++; c.enqueue(new Uint8Array()); } }, { highWaterMark: 0 }),
      new AbortController().signal, () => {}).getReader();
    try {
      for (let i = 0; i < L.streamChunks; i++) expect((await empty.read()).value).toHaveLength(0);
      await expect(empty.read()).rejects.toThrow(/zip-stream-budget/); expect(zeros).toBe(L.streamChunks);
    } finally { empty.releaseLock(); }
  });

  it('06e §31 keeps the archive digest bound to the original input and never completes on a cancelled EOF', async () => {
    const bytes = new Uint8Array(65_537).fill(9), sha256 = packageByteHash(bytes);
    const entry = { path: 'blobs/sha256/' + sha256, sha256, byteLength: bytes.length };
    for (const cancel of [true, false]) {
      let waiting!: () => void, sent = false;
      const blocked = new Promise<void>(resolve => { waiting = resolve; });
      const input = new ReadableStream<Uint8Array>({ pull(c) {
        if (!sent) { sent = true; c.enqueue(bytes); }
        else if (cancel) waiting();
        else c.close();
      } }, { highWaterMark: 0 });
      const complete = vi.fn(), expected = { ...entry };
      const reader = workspaceInputChunks(input, new AbortController().signal, () => {}, true,
        { entry: expected, complete }).getReader();
      try {
        expected.sha256 = '0'.repeat(64);
        const first = (await reader.read()).value!;
        expect(first.buffer.byteLength).toBe(65_536);
        first.fill(0);
        expect((await reader.read()).value).toEqual(new Uint8Array([9]));
        const eof = reader.read();
        if (cancel) { await blocked; await reader.cancel(); }
        expect((await eof).done).toBe(true);
        expect(complete).toHaveBeenCalledTimes(cancel ? 0 : 1);
      } finally { reader.releaseLock(); }
    }
  });

  it.each([65_537, 1_048_576])('06e §31 verifies a whole %d byte body against the manifest even with a valid replacement CRC', async length => {
    const { file, path } = await blockScanFixture(length);
    expect((await PackageArchive.inspect(file)).sha256).toBe(packageByteHash(new Uint8Array(await file.arrayBuffer())));
    const entries = await unpackFixture(file);
    const bytes = entries.find(row => row.path === path)!.bytes;
    bytes[length - 1] = bytes[length - 1]! ^ 1;
    await expect(PackageArchive.inspect(fixedZip(entries))).rejects.toThrow(/entry/);
  });
  it('scans bounded native blocks with exact hashes and keeps buffered entry reads at64KiB', async () => {
    const f = await blockScanFixture(), expected = packageByteHash(new Uint8Array(await f.file.arrayBuffer())), reads: number[] = [];
    const original = Blob.prototype.arrayBuffer, spy = vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementation(function(this: Blob) {
      reads.push(this.size); return original.call(this);
    });
    try {
      const archive = await PackageArchive.inspect(f.file);
      expect(archive.sha256).toBe(expected); expect(reads.filter(n => n === 1_048_576)).toHaveLength(2);
      expect(Math.max(...reads)).toBe(1_048_576); reads.length = 0;
      const body = await archive.entryBytes(f.path, L.sourceBytes);
      expect(body).toBeInstanceOf(Uint8Array);
      expect(Buffer.compare(body, f.body)).toBe(0);
      expect(Math.max(...reads)).toBe(65_536);
      const crc = new ZipCrc32(); for (let at = 0; at < f.body.length; at += 31_337) crc.update(f.body.subarray(at, at + 31_337));
      expect(crc.digest()).toBe(fixtureCrc(f.body));
    } finally { spy.mockRestore(); }
  });

  it('rejects native block short reads and observes cancellation before another block', async () => {
    const f = await blockScanFixture(), original = Blob.prototype.arrayBuffer;
    for (const mode of ['short', 'abort', 'between'] as const) {
      const cancel = new AbortController(); let blocks = 0;
      const spy = vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementation(async function(this: Blob) {
        const bytes = await original.call(this);
        if (this.size === 1_048_576) {
          blocks++; if (mode === 'abort') cancel.abort(); else if (mode === 'between') setTimeout(() => cancel.abort(), 0); else return bytes.slice(0, -1);
        }
        return bytes;
      });
      try {
        await expect(PackageArchive.inspect(f.file, cancel.signal)).rejects.toThrow(mode === 'short' ? /zip-short-read/ : /abort/i);
        expect(blocks).toBe(1);
      } finally { spy.mockRestore(); }
    }
  });

  it('checks corruption on both sides of native and logical block boundaries', async () => {
    const f = await blockScanFixture(), entries = await unpackFixture(f.file), bodyIndex = entries.findIndex(e => e.path === f.path);
    const payloadAt = entries.slice(0, bodyIndex).reduce((n, e) => n + 30 + e.path.length + e.bytes.length + 16, 0) + 30 + f.path.length;
    const bytes = new Uint8Array(await f.file.arrayBuffer());
    for (const offset of [65_535, 65_536, 1_048_575, 1_048_576, f.body.length - 1]) {
      const changed = bytes.slice(); changed[payloadAt + offset] = changed[payloadAt + offset]! ^ 1;
      await expect(PackageArchive.inspect(new Blob([changed]))).rejects.toThrow(/zip-crc/);
    }
  });

  it('observes cancellation at the first internal task boundary before consuming another logical piece', async () => {
    const f = await blockScanFixture(), controller = new AbortController(), originalRead = Blob.prototype.arrayBuffer, originalCrc = ZipCrc32.prototype.update;
    let nativeBlocks = 0, pieces = 0, elapsed = 0, entered!: () => void, release!: () => void;
    const held = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
    const yielding = vi.spyOn(taskYield, 'yieldTask').mockImplementation(() => { entered(); return gate; });
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed += 9);
    const crc = vi.spyOn(ZipCrc32.prototype, 'update').mockImplementation(function(this: ZipCrc32, bytes) {
      if (nativeBlocks) pieces++; return originalCrc.call(this, bytes);
    });
    const reads = vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementation(async function(this: Blob) {
      const bytes = await originalRead.call(this);
      if (this.size === 1_048_576) nativeBlocks++;
      return bytes;
    });
    try {
      const checking = PackageArchive.inspect(f.file, controller.signal); void checking.catch(() => {});
      await Promise.race([held, checking.then(() => { throw Error('Expected internal task boundary'); })]); controller.abort(); release();
      await expect(checking).rejects.toMatchObject({ name: 'AbortError' });
      expect(nativeBlocks).toBe(1); expect(pieces).toBe(1);
    } finally { release(); reads.mockRestore(); crc.mockRestore(); clock.mockRestore(); yielding.mockRestore(); }
  });

  it('matches an independently encoded ZIP, reads with zip.js, and retains complete original metadata', async () => {
    const crc = new ZipCrc32(); crc.update(encode('1234')); crc.update(encode('56789'));
    expect(crc.digest()).toBe(0xcbf43926); expect(new ZipCrc32().digest()).toBe(0);
    const h = await workspaceFixture(), bytes = new Uint8Array(await h.file.arrayBuffer());
    expect(new Uint8Array(await fixedZip(await unpackFixture(h.file)).arrayBuffer())).toEqual(bytes);
    expect(h.generated.byteLength).toBe(bytes.length); expect(h.generated.sha256).toBe(packageByteHash(bytes));
    const reader = new ZipReader(new BlobReader(h.file), { useWebWorkers: false });
    try {
      const entries = await reader.getEntries(); expect(entries.map(e => e.filename)).toEqual((await unpackFixture(h.file)).map(e => e.path));
      const metadata = entries.find(e => e.filename === 'metadata.am')!;
      if (metadata.directory) throw Error('test metadata is a directory');
      expect(await metadata.getData(new Uint8ArrayWriter(), { checkSignature: true })).toEqual(h.capture.metadataBytes());
    } finally { await reader.close(); }
    const reopened = await WorkspaceArchive.inspect(h.file, metadataLimits);
    expect(reopened.source.originalChanges()).toEqual(h.source.originalChanges()); expect(reopened.archive.sha256).toBe(h.generated.sha256);
    expect(reopened.blobs).toEqual(h.capture.blobs);
    for (const max of [NaN, Infinity, -1, 1.5, L.sourceBytes + 1, h.capture.metadata.byteLength - 1])
      await expect(reopened.archive.entryBytes('metadata.am', max)).rejects.toThrow(/zip-buffer-budget/);
    const reading = reopened.archive.entryBytes('metadata.am', L.sourceBytes);
    await expect(reopened.archive.entryBytes('metadata.am', L.sourceBytes)).rejects.toThrow(/zip-buffer-busy/);
    expect(await reading).toEqual(h.capture.metadataBytes());
    const cancelled = new AbortController();
    const pending = reopened.archive.entryBytes('metadata.am', L.sourceBytes, cancelled.signal); cancelled.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(await reopened.archive.entryBytes('metadata.am', L.sourceBytes)).toEqual(h.capture.metadataBytes());
    const second: BlobPart[] = [];
    await writeWorkspaceArchive(h.capture, h.store, new WritableStream({ write(b) { second.push(b.slice() as BlobPart); } }), h.options);
    expect(new Uint8Array(await new Blob(second).arrayBuffer())).toEqual(bytes);
  });

  it('rejects nonexact local/central/descriptor/end records and archive prefix/suffix bytes', async () => {
    const h = await workspaceFixture(), bytes = new Uint8Array(await h.file.arrayBuffer()), v = new DataView(bytes.buffer);
    const end = bytes.length - 22, central = v.getUint32(end + 16, true), descriptor = 30 + v.getUint16(26, true) + v.getUint32(central + 24, true);
    const mutations: [number, number, number][] = [
      [0, 0, 4], [4, 21, 2], [6, 0x0800, 2], [8, 8, 2], [10, 1, 2], [12, 34, 2], [14, 1, 4], [18, 1, 4], [22, 1, 4], [28, 1, 2],
      [central + 4, 0x314, 2], [central + 6, 45, 2], [central + 8, 0x0809, 2], [central + 10, 8, 2], [central + 12, 1, 2],
      [central + 14, 34, 2], [central + 20, 0, 4], [central + 30, 1, 2], [central + 32, 1, 2], [central + 34, 1, 2],
      [central + 36, 1, 2], [central + 38, 0xa1ff0000, 4], [central + 42, 1, 4],
      [descriptor, 0, 4], [descriptor + 4, 1, 4], [descriptor + 8, 0, 4], [descriptor + 12, 0, 4],
      [end, 0, 4], [end + 4, 1, 2], [end + 6, 1, 2], [end + 8, 1, 2], [end + 12, 0, 4], [end + 16, 0, 4], [end + 20, 1, 2],
    ];
    for (const [at, value, width] of mutations) {
      const changed = bytes.slice(), data = new DataView(changed.buffer);
      if (width === 2) data.setUint16(at, value, true); else data.setUint32(at, value, true);
      await expect(PackageArchive.inspect(new Blob([changed]))).rejects.toThrow();
    }
    for (const file of [new Blob([new Uint8Array([0]), h.file]), new Blob([h.file, new Uint8Array([0])]), h.file.slice(0, -1), new Blob()])
      await expect(PackageArchive.inspect(file)).rejects.toThrow();
  });

  it('keeps header and control physical reads <= 64 KiB, coalesces non-control entries <= 64 KiB total, and separates > 64 KiB headers/controls cleanly', async () => {
    const trackReads = async <T>(archiveBlob: Blob, run: () => Promise<T>) => {
      const slices = new WeakMap<Blob, { root: Blob; start: number; end: number }>([[archiveBlob, { root: archiveBlob, start: 0, end: archiveBlob.size }]]);
      const reads: { start: number; end: number; size: number }[] = [];
      const originalSlice = Blob.prototype.slice;
      const originalArrayBuffer = Blob.prototype.arrayBuffer;
      const sliceSpy = vi.spyOn(Blob.prototype, 'slice').mockImplementation(function(this: Blob, start = 0, end = this.size, contentType?: string) {
        const sliced = originalSlice.call(this, start, end, contentType);
        const parent = slices.get(this);
        if (parent) {
          const len = parent.end - parent.start;
          const norm = (n: number) => n < 0 ? Math.max(0, len + n) : Math.min(n, len);
          const s = norm(start), e = Math.max(s, norm(end));
          slices.set(sliced, { root: parent.root, start: parent.start + s, end: parent.start + e });
        }
        return sliced;
      });
      const arraySpy = vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementation(function(this: Blob) {
        const range = slices.get(this);
        if (range) reads.push({ start: range.start, end: range.end, size: range.end - range.start });
        return originalArrayBuffer.call(this);
      });
      try { return { result: await run(), reads }; } finally { arraySpy.mockRestore(); sliceSpy.mockRestore(); }
    };
    const isControlPath = (path: string) => path === 'manifest.json' || path === 'manifest.sha256' ||
      path === 'protected-inventory.json' || path === 'exchange-bases.json' || path.startsWith('base-evidence/');
    const layoutFor = (entries: readonly { path: string; bytes: Uint8Array }[], fileSize: number) => {
      let at = 0;
      const ranges = entries.map(e => {
        const localStart = at, localEnd = localStart + 30 + e.path.length;
        const payloadStart = localEnd, payloadEnd = payloadStart + e.bytes.length;
        const descStart = payloadEnd, descEnd = descStart + 16;
        at = descEnd;
        return { path: e.path, totalBytes: descEnd - localStart, localStart, localEnd, payloadStart, payloadEnd, descStart, descEnd };
      });
      return { ranges, centralStart: at, eocdStart: fileSize - 22, fileSize };
    };
    const overlaps = (aStart: number, aEnd: number, bStart: number, bEnd: number) => aStart < bEnd && bStart < aEnd;

    const h = await workspaceFixture(), expectedSha = packageByteHash(new Uint8Array(await h.file.arrayBuffer()));
    const unpacked = await unpackFixture(h.file), smallLayout = layoutFor(unpacked, h.file.size);
    const { result: archive, reads: smallReads } = await trackReads(h.file, () => PackageArchive.inspect(h.file));
    expect(smallReads).toHaveLength(2 + 6 + (unpacked.length - 2));
    for (const r of smallReads) expect(r.size).toBeLessThanOrEqual(65_536);
    expect(archive.sha256).toBe(expectedSha);
    expect(archive.byteLength).toBe(h.file.size);
    expect(archive.sourceSnapshot().size).toBe(h.file.size);
    expect(await archive.entryBytes('metadata.am', L.sourceBytes)).toEqual(h.capture.metadataBytes());
    expect(smallLayout.fileSize).toBe(h.file.size);

    // Reject short read on central directory (2nd read) and on coalesced non-control entry (9th read).
    const originalArrayBuffer = Blob.prototype.arrayBuffer;
    for (const targetCall of [2, 9]) {
      let call = 0;
      const shortSpy = vi.spyOn(Blob.prototype, 'arrayBuffer').mockImplementation(async function(this: Blob) {
        const buf = await originalArrayBuffer.call(this);
        return ++call === targetCall ? buf.slice(0, -1) : buf;
      });
      try {
        await expect(PackageArchive.inspect(h.file)).rejects.toThrow(/zip-short-read/);
      } finally { shortSpy.mockRestore(); }
    }

    // Reject local-header and descriptor corruption on later small entries (>= 2).
    const raw = new Uint8Array(await h.file.arrayBuffer());
    const thirdStart = unpacked.slice(0, 2).reduce((sum, e) => sum + 30 + e.path.length + e.bytes.length + 16, 0);
    const badLocal = raw.slice(); badLocal[thirdStart + 30] = badLocal[thirdStart + 30]! ^ 1;
    await expect(PackageArchive.inspect(new Blob([badLocal]))).rejects.toThrow(/zip-local/);
    const badDesc = raw.slice(), descAt = thirdStart + 30 + unpacked[2]!.path.length + unpacked[2]!.bytes.length + 4;
    badDesc[descAt] = badDesc[descAt]! ^ 1;
    await expect(PackageArchive.inspect(new Blob([badDesc]))).rejects.toThrow(/zip-descriptor/);

    // Backup archive with > 64 KiB controls (protected-inventory.json, exchange-bases.json, base-evidence/*),
    // > 64 KiB non-control payloads (metadata.am, blobs/sha256/*), and <= 64 KiB coalesced small blob.
    const fill = (size: number, seed: number) => Uint8Array.from({ length: size }, (_, i) => (i * 29 + seed) % 251);
    const invBytes = fill(70_000, 1), basesBytes = fill(70_000, 2), evidenceBytes = fill(70_000, 3);
    const metaBytes = fill(80_000, 4), smallBlob = fill(512, 5), largeBlob = fill(80_000, 6);
    const invSha = packageByteHash(invBytes), basesSha = packageByteHash(basesBytes), evidenceSha = packageByteHash(evidenceBytes);
    const metaSha = packageByteHash(metaBytes), smallSha = packageByteHash(smallBlob), largeSha = packageByteHash(largeBlob);
    const m = example('backup');
    m.metadata = { path: 'metadata.am', sha256: metaSha, byteLength: metaBytes.length };
    m.protectedInventory = { path: 'protected-inventory.json', sha256: invSha, byteLength: invBytes.length };
    m.exchangeBases = { path: 'exchange-bases.json', sha256: basesSha, byteLength: basesBytes.length };
    m.baseEvidence = [{ sha256: evidenceSha, byteLength: evidenceBytes.length }];
    const blobEntries = [
      { path: `blobs/sha256/${smallSha}`, bytes: smallBlob, sha256: smallSha },
      { path: `blobs/sha256/${largeSha}`, bytes: largeBlob, sha256: largeSha },
    ].sort((a, b) => a.path < b.path ? -1 : 1);
    m.blobs = blobEntries.map(b => ({ path: b.path, sha256: b.sha256, byteLength: b.bytes.length }));
    recount(m);
    const manifestBytes = encode(serialized(m));
    const largeEntries = [
      { path: 'manifest.json', bytes: manifestBytes },
      { path: 'manifest.sha256', bytes: encode(packageByteHash(manifestBytes)) },
      { path: 'metadata.am', bytes: metaBytes },
      { path: 'protected-inventory.json', bytes: invBytes },
      { path: 'exchange-bases.json', bytes: basesBytes },
      { path: `base-evidence/sha256/${evidenceSha}`, bytes: evidenceBytes },
      ...blobEntries.map(b => ({ path: b.path, bytes: b.bytes })),
    ];
    const largeFile = fixedZip(largeEntries), expectedLargeSha = packageByteHash(new Uint8Array(await largeFile.arrayBuffer()));
    const layout = layoutFor(largeEntries, largeFile.size);
    const { result: largeArchive, reads: largeReads } = await trackReads(largeFile, () => PackageArchive.inspect(largeFile));
    expect(largeArchive.sha256).toBe(expectedLargeSha);
    // The digest is started during the payload scan. A malformed trailing
    // descriptor still wins, and a digest error on a valid ZIP is fatal.
    const fault = vi.spyOn(globalThis.crypto.subtle, 'digest').mockRejectedValue(Error('digest failed'));
    try {
      const broken = new Uint8Array(await largeFile.arrayBuffer());
      const blob = layout.ranges.find(x => x.path === `blobs/sha256/${largeSha}`)!;
      broken[blob.descStart] = 0;
      await expect(PackageArchive.inspect(new Blob([broken]))).rejects.toThrow('zip-descriptor');
      expect(fault).toHaveBeenCalledOnce();
      await expect(PackageArchive.inspect(largeFile)).rejects.toThrow('digest failed');
    } finally { fault.mockRestore(); }
    for (const r of largeReads) {
      if (overlaps(r.start, r.end, layout.centralStart, layout.fileSize)) expect(r.size).toBeLessThanOrEqual(65_536);
      for (const e of layout.ranges) {
        if (overlaps(r.start, r.end, e.localStart, e.localEnd)) expect(r.size).toBeLessThanOrEqual(65_536);
        if (overlaps(r.start, r.end, e.descStart, e.descEnd)) expect(r.size).toBeLessThanOrEqual(65_536);
        if (isControlPath(e.path) && overlaps(r.start, r.end, e.localStart, e.descEnd)) expect(r.size).toBeLessThanOrEqual(65_536);
      }
    }
    for (const controlPath of ['protected-inventory.json', 'exchange-bases.json', `base-evidence/sha256/${evidenceSha}`]) {
      const e = layout.ranges.find(x => x.path === controlPath)!;
      const touching = largeReads.filter(r => overlaps(r.start, r.end, e.localStart, e.descEnd));
      expect(touching.length).toBeGreaterThanOrEqual(4);
      for (const r of touching) expect(r.size).toBeLessThanOrEqual(65_536);
    }
    for (const bigPayloadPath of ['metadata.am', `blobs/sha256/${largeSha}`]) {
      const e = layout.ranges.find(x => x.path === bigPayloadPath)!;
      const entryReads = largeReads.filter(r => overlaps(r.start, r.end, e.localStart, e.descEnd));
      expect(entryReads).toEqual([
        { start: e.localStart, end: e.localEnd, size: e.localEnd - e.localStart },
        { start: e.payloadStart, end: e.payloadEnd, size: e.payloadEnd - e.payloadStart },
        { start: e.descStart, end: e.descEnd, size: 16 },
      ]);
    }
    const smallEntry = layout.ranges.find(x => x.path === `blobs/sha256/${smallSha}`)!;
    expect(largeReads.filter(r => overlaps(r.start, r.end, smallEntry.localStart, smallEntry.descEnd))).toEqual([
      { start: smallEntry.localStart, end: smallEntry.descEnd, size: smallEntry.totalBytes },
    ]);
  });

  it('rejects wrong entry paths/order, CRC/hash corruption and nested ZIP despite recomputed CRC', async () => {
    const h = await workspaceFixture(), entries = await unpackFixture(h.file);
    for (const altered of [entries.slice(1), [...entries].reverse(), [...entries, entries[0]!],
      entries.map((e, i) => i === 2 ? { ...e, path: '../metadata.am' } : e), entries.map((e, i) => i === 2 ? { ...e, path: 'manifest.json' } : e)])
      await expect(PackageArchive.inspect(fixedZip(altered))).rejects.toThrow();
    const badHash = entries.map(e => ({ path: e.path, bytes: e.bytes.slice() })); badHash.at(-1)!.bytes[0] = badHash.at(-1)!.bytes[0]! ^ 1;
    await expect(PackageArchive.inspect(fixedZip(badHash))).rejects.toThrow(/entry-table/);
    const corrupt = new Uint8Array(await h.file.arrayBuffer()); corrupt[43] = corrupt[43]! ^ 1;
    await expect(PackageArchive.inspect(new Blob([corrupt]))).rejects.toThrow();
    const corruptBody = new Uint8Array(await h.file.arrayBuffer());
    const payloadAt = entries.slice(0, -1).reduce((n, e) => n + 30 + e.path.length + e.bytes.length + 16, 0) + 30 + entries.at(-1)!.path.length;
    corruptBody[payloadAt] = corruptBody[payloadAt]! ^ 1;
    await expect(PackageArchive.inspect(new Blob([corruptBody]))).rejects.toThrow(/zip-crc/);
    for (const signature of [[0x50, 0x4b, 3, 4], [0x50, 0x4b, 5, 6], [0x50, 0x4b, 7, 8]]) {
      const altered = entries.map(e => ({ path: e.path, bytes: e.bytes.slice() })); altered.at(-1)!.bytes.set(signature);
      await expect(PackageArchive.inspect(fixedZip(altered))).rejects.toThrow(/nested-zip/);
    }
  });

  it('rejects a plausible but false summary/heads/closure after raw ZIP integrity passes', async () => {
    const h = await workspaceFixture(), original = await unpackFixture(h.file);
    for (const change of ['summary', 'heads', 'closure', 'purpose'] as const) {
      let entries = original.map(e => ({ path: e.path, bytes: e.bytes.slice() }));
      const manifest = JSON.parse(new TextDecoder().decode(entries[0]!.bytes));
      if (change === 'summary') manifest.summary.fieldClasses.pop();
      if (change === 'heads') manifest.targetHeads = [hash(999)];
      if (change === 'purpose') { manifest.purpose = 'clean'; manifest.summary.scope = 'snapshot'; }
      if (change === 'closure') {
        const removed = manifest.blobs.pop(); entries = entries.filter(e => e.path !== removed.path);
        recount(manifest);
      }
      entries[0]!.bytes = encode(canonical(manifest)); entries[1]!.bytes = encode(packageByteHash(entries[0]!.bytes));
      const file = fixedZip(entries); await expect(PackageArchive.inspect(file)).resolves.toMatchObject({ kind: 'package-archive-integrity' });
      await expect(WorkspaceArchive.inspect(file, metadataLimits)).rejects.toThrow(new RegExp(`workspace-${change}`));
    }
    await expect(WorkspaceArchive.inspect(h.file, { ...metadataLimits, maxChangeBytes: 1 })).rejects.toThrow();
  });

  it('does not complete a bad-body or failed/failed-close sink, and aborts before writing on invalid controls', async () => {
    const h = await workspaceFixture(), first = h.bodies.values().next().value!;
    first[first.length - 1] = first[first.length - 1]! ^ 1;
    let closed = false, aborted = false;
    await expect(writeWorkspaceArchive(h.capture, h.store, new WritableStream({ close() { closed = true; }, abort() { aborted = true; } }), h.options)).rejects.toThrow();
    expect(closed).toBe(false); expect(aborted).toBe(true);
    for (const stage of ['write', 'close'] as const) {
      const good = await workspaceFixture();
      await expect(writeWorkspaceArchive(good.capture, good.store, new WritableStream({ [stage]() { throw Error(`synthetic ${stage} failure`); } }), good.options)).rejects.toThrow(`synthetic ${stage} failure`);
    }
    let writes = 0; aborted = false;
    await expect(writeWorkspaceArchive(h.capture, h.store, new WritableStream({ write() { writes++; }, abort() { aborted = true; } }),
      { ...h.options, packageId: 'invalid' })).rejects.toThrow();
    expect(writes).toBe(0); expect(aborted).toBe(true);
  });

  it('cancels a blocked entry and a pre-aborted reader without returning completion', async () => {
    const h = await workspaceFixture(), abort = new AbortController(); let entered!: () => void, cancelled = false, closed = false;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    const result = writeWorkspaceArchive(h.capture, { openReadOnly: async ref => ({ size: ref.byteLength as number,
      stream: () => new ReadableStream<Uint8Array>({ pull() { entered(); return new Promise<void>(() => {}); }, cancel() { cancelled = true; } }, { highWaterMark: 0 }) }) },
      new WritableStream({ close() { closed = true; } }), { ...h.options, signal: abort.signal });
    const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' }); await reading; abort.abort(); await rejected;
    expect(cancelled).toBe(true); expect(closed).toBe(false);
    await expect(WorkspaceArchive.inspect(h.file, metadataLimits, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('verifies CAS archive bodies in a single pass with OriginBlobStore and rejects corrupted CAS objects and nested ZIPs', async () => {
    const h = await workspaceFixture(), casFs = new MemoryFS();
    const casStore = new OriginBlobStore(casFs, { maxBlobBytes: L.blobBytes, maxChunkBytes: L.chunkBytes, maxChunks: L.streamChunks, metadata: metadataLimits }, lockManager());
    for (const ref of h.capture.bodyRefs) {
      await casStore.put(new Blob([h.bodies.get(ref.digest)!.slice().buffer]).stream(), ref.mediaType, ref);
    }
    const parts: BlobPart[] = [];
    const generated = await writeWorkspaceArchive(h.capture, casStore, new WritableStream({ write(b) { parts.push(b.slice() as BlobPart); } }), h.options);
    const archive = await WorkspaceArchive.inspect(new Blob(parts), metadataLimits);
    expect(archive.archive.sha256).toBe(generated.sha256);

    // Corrupt a real CAS object behind openReadOnly -> single-pass checkedBlobStream must reject with BlobStoreError mismatch.
    const objectPaths = await casFs.list('v2/cas/objects/');
    const firstObj = objectPaths[0]!;
    const origBytes = new Uint8Array(await (await casFs.readBytes(firstObj))!);
    const badBytes = origBytes.slice(); badBytes[0] = badBytes[0]! ^ 1;
    await casFs.writeBytes(firstObj, badBytes);
    await expect(writeWorkspaceArchive(h.capture, casStore, new WritableStream(), h.options)).rejects.toThrow();

    // Nested ZIP payload inside OriginBlobStore must still fail with nested-zip.
    const nestedFs = new MemoryFS();
    const nestedStore = new OriginBlobStore(nestedFs, { maxBlobBytes: L.blobBytes, maxChunkBytes: L.chunkBytes, maxChunks: L.streamChunks, metadata: metadataLimits }, lockManager());
    for (const ref of h.capture.bodyRefs) {
      const bytes = h.bodies.get(ref.digest)!.slice();
      await nestedStore.put(new Blob([bytes.buffer]).stream(), ref.mediaType, ref);
    }
    const firstRef = h.capture.bodyRefs[0]!;
    const receipt = JSON.parse((await nestedFs.readText(`v2/cas/sha256/${firstRef.digest.slice(0, 2)}/${firstRef.digest.slice(2)}.json`))!);
    const zipSig = h.bodies.get(firstRef.digest)!.slice(); zipSig.set([0x50, 0x4b, 3, 4], 0);
    await nestedFs.writeBytes(`v2/cas/objects/${receipt.objectId}.bin`, zipSig);
    await expect(writeWorkspaceArchive(h.capture, nestedStore, new WritableStream(), h.options)).rejects.toThrow(/nested-zip/);
  });

  it('retains narrower CAS effective raw chunk/count limits and intrinsic AlteredView byte ownership during single-pass archive writing', async () => {
    const h = await workspaceFixture();
    class AlteredView extends Uint8Array {
      override slice() { return this; }
      override subarray(start = 0, end = this.length) { return new Uint8Array(end - start).fill(255); }
    }

    // 1. Narrower CAS maxChunkBytes (4 B) must still reject an unsplit raw CAS chunk before downstream splitting.
    const narrowFs = new MemoryFS();
    const narrowStore = new OriginBlobStore(narrowFs, { maxBlobBytes: L.blobBytes, maxChunkBytes: 4, maxChunks: L.streamChunks, metadata: metadataLimits }, lockManager());
    for (const ref of h.capture.bodyRefs) {
      const body = h.bodies.get(ref.digest)!;
      expect(body.length).toBeGreaterThan(4);
      await narrowStore.put(new ReadableStream({ start(c) { for (let at = 0; at < body.length; at += 4) c.enqueue(body.subarray(at, Math.min(at + 4, body.length))); c.close(); } }), ref.mediaType, ref);
    }
    const origNarrowRead = narrowFs.readStream.bind(narrowFs);
    narrowFs.readStream = async (path: string) => {
      const f = await origNarrowRead(path);
      if (!f || !path.startsWith('v2/cas/objects/')) return f;
      const body = new Uint8Array(await new Response(f.stream()).arrayBuffer());
      return { size: body.length, stream: () => new ReadableStream({ start(c) { c.enqueue(body); c.close(); } }) };
    };
    await expect(writeWorkspaceArchive(h.capture, narrowStore, new WritableStream(), h.options)).rejects.toMatchObject({ code: 'limit' });

    // 2. Narrower CAS maxChunks (1) must count empty raw reads before splitting.
    const tightFs = new MemoryFS();
    const tightCountStore = new OriginBlobStore(tightFs, { maxBlobBytes: L.blobBytes, maxChunkBytes: L.chunkBytes, maxChunks: 1, metadata: metadataLimits }, lockManager());
    for (const ref of h.capture.bodyRefs) {
      const body = h.bodies.get(ref.digest)!.slice();
      await tightCountStore.put(new ReadableStream({ start(c) { c.enqueue(body); c.close(); } }), ref.mediaType, ref);
    }
    const origTightRead = tightFs.readStream.bind(tightFs);
    tightFs.readStream = async (path: string) => {
      const f = await origTightRead(path);
      if (!f || !path.startsWith('v2/cas/objects/')) return f;
      const body = new Uint8Array(await new Response(f.stream()).arrayBuffer());
      return { size: body.length, stream: () => new ReadableStream({ start(c) { c.enqueue(new Uint8Array(0)); c.enqueue(body); c.close(); } }) };
    };
    await expect(writeWorkspaceArchive(h.capture, tightCountStore, new WritableStream(), h.options)).rejects.toMatchObject({ code: 'limit' });

    // 3. AlteredView subclass chunks behind real OriginBlobStore must produce exact archive digest & owned bytes.
    const alteredFs = new MemoryFS();
    const alteredStore = new OriginBlobStore(alteredFs, { maxBlobBytes: L.blobBytes, maxChunkBytes: L.chunkBytes, maxChunks: L.streamChunks, metadata: metadataLimits }, lockManager());
    for (const ref of h.capture.bodyRefs) {
      await alteredStore.put(new Blob([h.bodies.get(ref.digest)!.slice().buffer]).stream(), ref.mediaType, ref);
    }
    const origAlteredRead = alteredFs.readStream.bind(alteredFs);
    alteredFs.readStream = async (path: string) => {
      const f = await origAlteredRead(path);
      if (!f || !path.startsWith('v2/cas/objects/')) return f;
      const bytes = new Uint8Array(await new Response(f.stream()).arrayBuffer());
      return { size: bytes.length, stream: () => new ReadableStream({ start(c) { c.enqueue(new AlteredView(bytes)); c.close(); } }) };
    };
    const parts: BlobPart[] = [];
    const generated = await writeWorkspaceArchive(h.capture, alteredStore, new WritableStream({ write(b) { parts.push(b.slice() as BlobPart); } }), h.options);
    const inspected = await WorkspaceArchive.inspect(new Blob(parts), metadataLimits);
    expect(inspected.archive.sha256).toBe(generated.sha256);

    // 4. Fallback external/mock openReadOnly returning AlteredView with ZIP signature must fail nested-zip from intrinsic bytes.
    const zipAlteredStore: Pick<OriginBlobStore, 'openReadOnly'> = {
      openReadOnly: async ref => {
        const digestHex = String(ref.digest);
        const bytes = h.bodies.get(digestHex)!.slice();
        if (digestHex === h.capture.bodyRefs[0]!.digest) bytes.set([0x50, 0x4b, 3, 4], 0);
        return { size: bytes.length, stream: () => new ReadableStream({ start(c) { c.enqueue(new AlteredView(bytes)); c.close(); } }) };
      },
    };
    await expect(writeWorkspaceArchive(h.capture, zipAlteredStore, new WritableStream(), h.options)).rejects.toThrow(/nested-zip/);
  });
});
function payloads(m: Mutable<PackageManifest>): Entry[] {
  const result = m.purpose === 'review' ? [m.snapshot] : m.purpose === 'contribution'
    ? m.changes.map(c => ({ path: `changes/${String(c.ordinal).padStart(8, '0')}.amchange`, sha256: c.bytesSha256, byteLength: c.byteLength }))
    : [m.metadata];
  if (m.purpose === 'backup') result.push(m.protectedInventory, m.exchangeBases,
    ...m.baseEvidence.map(e => ({ ...e, path: `base-evidence/sha256/${e.sha256}` })));
  return [...result, ...m.blobs];
}
function recount(m: Mutable<PackageManifest>): void {
  const entries = payloads(m);
  m.payloadTotals = { entryCount: entries.length, uncompressedBytes: entries.reduce((n, e) => n + e.byteLength, 0),
    largestEntryBytes: Math.max(0, ...entries.map(e => e.byteLength)) };
  m.summary.blobEntryCount = m.blobs.length;
  m.summary.blobBytes = m.blobs.reduce((n, e) => n + e.byteLength, 0);
}
function example<P extends PackagePurpose>(purpose: P): Fixture<P> {
  const causal = { identity: { projectId: id('prj'), historyEpoch: id('hep'), lineageSeed: hash(2) },
    metadataEnvelope: { adapter: 'automerge', adapterFormatVersion: 'lociview-automerge-atomic-map-1',
      lineageProof: { kind: 'automerge-root-change-v1', rootChangeHash: hash(3) } }, targetHeads: [hash(4)] };
  const branch = purpose === 'review' ? { snapshotId: id('snp'), snapshot: descriptor('review.json', 11) }
    : purpose === 'contribution' ? { ...causal, base: { workspacePackageId: id('pkg', 2), workspaceManifestSha256: hash(12), heads: [hash(3)] },
      changes: [{ ordinal: 0, expectedChangeHash: hash(4), dependencies: [hash(3)], byteLength: 19, bytesSha256: hash(13) }] }
    : { ...causal, metadata: descriptor('metadata.am', 14), ...(purpose === 'backup' ? {
      protectedInventory: descriptor('protected-inventory.json', 15), exchangeBases: descriptor('exchange-bases.json', 16),
      baseEvidence: [{ sha256: hash(17), byteLength: 21 }, { sha256: hash(18), byteLength: 23 }],
    } : {}) };
  const m = { format: 'lociview-project-package', wireVersion: '1', packageId: id('pkg'), createdByVersion: '0.0.1', purpose,
    summary: { algorithm: 'lociview-project-summary-1', scope: purpose === 'contribution' ? 'baseDelta' :
      purpose === 'clean' || purpose === 'review' ? 'snapshot' : 'entireHistory', entityClasses: [], fieldClasses: [], blobEntryCount: 0, blobBytes: 0 },
    blobs: [descriptor(`blobs/sha256/${hash(21)}`, 21, 25)], payloadTotals: {}, ...branch } as unknown as Fixture<P>;
  recount(m); return m;
}
const serialized = (m: Mutable<PackageManifest>) => canonical(m as unknown as JsonValue);
const readBytes = (bytes: Uint8Array) => readManifestControl(bytes, encode(packageByteHash(bytes)));
const read = (m: Mutable<PackageManifest>) => readBytes(encode(serialized(m)));

describe('bounded duplicate-aware raw JSON (opt-in; legacy grammar unchanged)', () => {
  it('counts root at depth zero and each value, including empty containers', () => {
    expect(parseJsonWithoutDuplicateMembers('{"a":[0,{}]}', { maxDepth: 2, maxNodes: 4 })).toEqual({ a: [0, {}] });
    expect(() => parseJsonWithoutDuplicateMembers('{"a":[0,{}]}', { maxDepth: 1, maxNodes: 4 })).toThrow('JSON limit');
    expect(() => parseJsonWithoutDuplicateMembers('{"a":[0,{}]}', { maxDepth: 2, maxNodes: 3 })).toThrow('JSON limit');
    expect(parseJsonWithoutDuplicateMembers('[]', { maxDepth: 0, maxNodes: 1 })).toEqual([]);
    expect(() => parseJsonWithoutDuplicateMembers('[0]', { maxDepth: 0, maxNodes: 2 })).toThrow('JSON limit');
  });
  it('rejects depth/nodes at N+1 during scanning, without constructing the final document', () => {
    const nest = (n: number) => '['.repeat(n) + '0' + ']'.repeat(n);
    expect(() => parseJsonWithoutDuplicateMembers(nest(32), L)).not.toThrow();
    expect(() => parseJsonWithoutDuplicateMembers(nest(33), L)).toThrow('JSON limit');
    expect(() => parseJsonWithoutDuplicateMembers(nest(20_000), L)).toThrow('JSON limit');
    expect(() => parseJsonWithoutDuplicateMembers(`[${'0,'.repeat(L.maxNodes - 2)}0]`, L)).not.toThrow();
    expect(() => parseJsonWithoutDuplicateMembers(`[${'0,'.repeat(L.maxNodes - 1)}0]`, L)).toThrow('JSON limit');
    expect(() => parseJsonWithoutDuplicateMembers(nest(40))).not.toThrow();
    expect(() => parseJsonWithoutDuplicateMembers('0', { maxDepth: 1, maxNodes: 0 })).toThrow('invalid JSON limits');
  });
  it('retains decoded duplicate-key rejection and unbudgeted compatible JSON', () => {
    expect(() => parseJsonWithoutDuplicateMembers('{"a":1,"\\u0061":2}', L)).toThrow('duplicate JSON');
    expect(() => parseJsonWithoutDuplicateMembers('{"a":1,"a":2}')).toThrow('duplicate JSON');
    expect(parseJsonWithoutDuplicateMembers(' \r\n {"a": -0, "b":[true,null,"a\\nb"]} ')).toEqual({ a: -0, b: [true, null, 'a\nb'] });
  });
});

describe('package manifest structural preflight (not payload/DAG/ZIP admission)', () => {
  it.each<PackagePurpose>(['teamWorkspace', 'contribution', 'backup', 'clean', 'review'])('accepts closed %s and derives exact ordered entry descriptors', purpose => {
    const m = example(purpose), control = read(m);
    expect(control.manifest).toEqual(m);
    expect(control.entries.slice(2)).toEqual(payloads(m));
    expect(control.entries.slice(0, 2).map(e => e.path)).toEqual(['manifest.json', 'manifest.sha256']);
    expect(control.archiveByteLength).toBe(22 + control.entries.reduce((n, e) => n + 92 + e.path.length * 2 + e.byteLength, 0));
    expect(Object.isFrozen(control.manifest.summary.entityClasses)).toBe(true);
    expect(Object.isFrozen(control.entries[2])).toBe(true);
    checkPackageEntryTable(control, control.entries, control.archiveByteLength);
    // Deliberately fictitious payload digests: this result cannot grant import authority.
    expect(control.kind).toBe('manifest-control');
  });
  it('binds original canonical bytes independently of caller mutation', () => {
    expect(packageByteHash(encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const bytes = encode(serialized(example('teamWorkspace'))), checksum = encode(packageByteHash(bytes));
    const control = readManifestControl(bytes, checksum); bytes.fill(0); checksum.fill(0);
    expect(control.manifest.purpose).toBe('teamWorkspace');
    expect(Object.isFrozen(SUMMARY_FIELDS.assetsById)).toBe(true);
  });
  it('rejects noncanonical, duplicate, malformed Unicode and unsafe raw input', () => {
    const valid = serialized(example('teamWorkspace'));
    const cases = [valid + '\n', '\ufeff' + valid, valid.replace('{', '{ '),
      valid.replace('"wireVersion":"1"', '"wireVersion":"1","wireVersion":"1"'),
      valid.replace('"wireVersion":"1"', '"wireVersion":"1","wire\\u0056ersion":"1"'),
      valid.replace('"createdByVersion":"0.0.1"', '"createdByVersion":"\\ud800"'),
      valid.replace('"createdByVersion":"0.0.1"', '"createdByVersion":"e\\u0301"'),
      valid.replace('"blobEntryCount":1', '"blobEntryCount":1e0'),
      valid.replace('"blobEntryCount":1', '"blobEntryCount":-0'),
      valid.replace('"createdByVersion":"0.0.1"', '"__proto__":{},"createdByVersion":"0.0.1"'),
      '[]', 'null', '{', '[1,]', '"' + 'x'.repeat(L.maxStringScalars + 1) + '"'];
    for (const text of cases) expect(() => readBytes(encode(text))).toThrow(PackageControlError);
    expect(() => readBytes(new Uint8Array([0xff]))).toThrow(PackageControlError);
    expect(() => readManifestControl(encode(valid), encode(hash(999)))).toThrow('checksum');
    expect(() => readManifestControl(encode(valid), encode(packageByteHash(encode(valid)).toUpperCase()))).toThrow('checksum');
    expect(() => readManifestControl(encode(valid), encode(packageByteHash(encode(valid)) + '\n'))).toThrow('control-bytes');
    expect(() => readBytes(new Uint8Array(L.controlBytes + 1))).toThrow('control-bytes');
  });
  it('rejects unknown/missing/foreign-purpose fields and malformed identities or heads', () => {
    const original = example('teamWorkspace');
    const cases: unknown[] = [ { ...original, extra: 1 }, { ...original, memo: null }, { ...original, packageId: id('snp') },
      { ...original, createdByVersion: '日本語' }, { ...original, wireVersion: '2' }, { ...original, purpose: 'unknown' },
      { ...original, metadata: null }, { ...original, metadata: { ...original.metadata, path: '../metadata.am' } },
      { ...original, identity: { ...original.identity, extra: 1 } }, { ...original, targetHeads: [] },
      { ...original, targetHeads: [hash(2), hash(1)] }, { ...original, targetHeads: [hash(2), hash(2)] },
      { ...original, metadataEnvelope: { ...original.metadataEnvelope, adapter: 'other' } },
      { ...original, metadataEnvelope: { ...original.metadataEnvelope, lineageProof: { ...original.metadataEnvelope.lineageProof, extra: 1 } } },
      { ...example('review'), identity: original.identity }, { ...example('review'), snapshotId: id('prj') },
      { ...example('clean'), base: example('contribution').base } ];
    for (const key of ['format', 'packageId', 'summary', 'blobs', 'payloadTotals', 'identity', 'metadataEnvelope', 'targetHeads', 'metadata']) {
      const missing = { ...original } as Record<string, unknown>; delete missing[key]; cases.push(missing);
    }
    for (const m of cases) expect(() => readBytes(encode(canonical(m as JsonValue)))).toThrow(PackageControlError);
    for (const memo of ['', '記録', '😀'.repeat(256)]) { const m = example('teamWorkspace'); m.memo = memo; expect(() => read(m)).not.toThrow(); }
    for (const memo of ['😀'.repeat(257), 'a\nb']) { const m = example('teamWorkspace'); m.memo = memo; expect(() => read(m)).toThrow(); }
  });
  it('rejects invalid summary vocabulary, count ordering, scope and physical blob totals', () => {
    const m = example('teamWorkspace'); m.summary.entityClasses = [{ class: 'captionsById', count: 2 }];
    m.summary.fieldClasses = [{ class: 'captionsById.body', count: 1 }]; expect(() => read(m)).not.toThrow();
    for (const count of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, 3]) {
      const bad = structuredClone(m); bad.summary.fieldClasses[0]!.count = count; expect(() => read(bad)).toThrow();
    }
    for (const bad of [ { ...m.summary, scope: 'snapshot' }, { ...m.summary, blobBytes: 26 },
      { ...m.summary, blobEntryCount: 2 }, { ...m.summary, entityClasses: [{ class: 'unknown', count: 1 }] },
      { ...m.summary, fieldClasses: [{ class: 'captionsById.secret', count: 1 }] },
      { ...m.summary, entityClasses: [...m.summary.entityClasses, ...m.summary.entityClasses] },
      { ...m.summary, entityClasses: [{ class: 'project', count: 1 }, ...m.summary.entityClasses] } ])
      expect(() => readBytes(encode(canonical({ ...m, summary: bad } as unknown as JsonValue)))).toThrow();
    const snapshot = example('review'); snapshot.summary.entityClasses = [{ class: 'assetsById', count: 1 }];
    snapshot.summary.fieldClasses = [{ class: 'assetsById.record', count: 1 }]; expect(() => read(snapshot)).not.toThrow();
    const clean = example('clean'); clean.summary = snapshot.summary; expect(() => read(clean)).toThrow();
    snapshot.summary.entityClasses = [{ class: 'opaque', count: 1 }]; snapshot.summary.fieldClasses = [];
    expect(() => read(snapshot)).toThrow();
  });
  it('checks topology and ready-hash order, not chronological or global hash order', () => {
    const m = example('contribution');
    const change = (n: number, deps: number[], ordinal: number) => ({ ordinal, expectedChangeHash: hash(n),
      dependencies: deps.map(hash), byteLength: 17, bytesSha256: hash(n + 30) });
    // Hash 4 only becomes ready after 8, while independent 9 was ready from the start.
    m.changes = [change(8, [3], 0), change(4, [8], 1), change(9, [3], 2)]; recount(m); expect(() => read(m)).not.toThrow();
    for (const changes of [ [change(9, [3], 0), change(8, [3], 1)], [change(8, [3], 0), change(9, [3], 1), change(4, [8], 2)],
      [change(8, [9], 0), change(9, [3], 1)], [change(8, [8], 0)], [change(8, [3], 1)],
      [change(8, [3], 0), change(8, [3], 1)], [change(8, [3, 3], 0)] ]) {
      m.changes = changes; recount(m); expect(() => read(m)).toThrow();
    }
    m.changes = []; recount(m); expect(() => read(m)).not.toThrow(); // D empty does not imply no blob restaging.
  });
  it('rejects unordered/duplicate blobs and evidence, digest length conflicts and false totals', () => {
    const m = example('backup');
    for (const bad of [ { ...m, blobs: [...m.blobs, ...m.blobs] }, { ...m, baseEvidence: [...m.baseEvidence].reverse() },
      { ...m, baseEvidence: [m.baseEvidence[0]!, m.baseEvidence[0]!] },
      { ...m, metadata: { ...m.metadata, sha256: m.blobs[0]!.sha256 } },
      { ...m, payloadTotals: { ...m.payloadTotals, entryCount: 1 } },
      { ...m, payloadTotals: { ...m.payloadTotals, uncompressedBytes: m.payloadTotals.uncompressedBytes + 1 } },
      { ...m, payloadTotals: { ...m.payloadTotals, largestEntryBytes: 1 } } ]) expect(() => read(bad)).toThrow();
    expect(read(m).manifest.summary.blobEntryCount).toBe(1); // Evidence files are not blob entries.
  });
  it('checks descriptor limits at N and N+1 without allocating declared payloads', () => {
    const m = example('teamWorkspace'); m.metadata.byteLength = L.sourceBytes;
    m.blobs[0]!.byteLength = L.blobBytes; recount(m); expect(() => read(m)).not.toThrow();
    m.blobs[0]!.byteLength++; recount(m); expect(() => read(m)).toThrow();
    m.blobs[0]!.byteLength = 0; m.metadata.byteLength++; recount(m); expect(() => read(m)).toThrow();
    m.metadata.byteLength = 0; m.targetHeads = Array.from({ length: L.heads }, (_, i) => hash(i)); recount(m); expect(() => read(m)).not.toThrow();
    m.targetHeads.push(hash(L.heads)); expect(() => read(m)).toThrow();
    m.targetHeads = [hash(4)]; m.blobs = Array.from({ length: L.blobCount }, (_, i) => descriptor(`blobs/sha256/${hash(i + 100)}`, i + 100, 0));
    recount(m); expect(() => read(m)).not.toThrow();
    m.blobs.push(descriptor(`blobs/sha256/${hash(2000)}`, 2000, 0)); recount(m); expect(() => read(m)).toThrow();
    const contribution = example('contribution'); contribution.changes[0]!.byteLength = L.changeBytes; recount(contribution);
    expect(() => read(contribution)).not.toThrow(); contribution.changes[0]!.byteLength++; recount(contribution); expect(() => read(contribution)).toThrow();
    const backup = example('backup'); backup.protectedInventory.byteLength = L.controlBytes; recount(backup); expect(() => read(backup)).not.toThrow();
    backup.protectedInventory.byteLength++; recount(backup); expect(() => read(backup)).toThrow();
  });
  it('bounds aggregate changes and evidence separately from per-entry sizes and counts', () => {
    const contribution = example('contribution');
    const changes = (n: number, size: number) => Array.from({ length: n }, (_, i) => ({ ordinal: i,
      expectedChangeHash: hash(i + 10), dependencies: [hash(3)], byteLength: size, bytesSha256: hash(i + 2000) }));
    contribution.changes = changes(8, L.changeBytes); recount(contribution); expect(() => read(contribution)).not.toThrow();
    contribution.changes.push({ ...changes(9, 1)[8]! }); recount(contribution); expect(() => read(contribution)).toThrow('changes-bytes');
    contribution.changes = changes(L.changes, 1); recount(contribution); expect(() => read(contribution)).not.toThrow();
    contribution.changes = changes(L.changes + 1, 1); recount(contribution); expect(() => read(contribution)).toThrow();
    const backup = example('backup');
    backup.baseEvidence = Array.from({ length: L.baseEvidenceCount }, (_, i) => ({ sha256: hash(i + 100), byteLength: 100 }));
    recount(backup); expect(() => read(backup)).not.toThrow();
    backup.baseEvidence.push({ sha256: hash(200), byteLength: 100 }); recount(backup); expect(() => read(backup)).toThrow();
    backup.baseEvidence = [8_000_000, 8_000_000, L.baseEvidenceBytes - 16_000_000].map((byteLength, i) => ({ sha256: hash(i + 100), byteLength }));
    recount(backup); expect(() => read(backup)).not.toThrow();
    backup.baseEvidence[2]!.byteLength++; recount(backup); expect(() => read(backup)).toThrow('evidence-bytes');
    const review = example('review'); review.snapshot.byteLength = L.snapshotBytes; recount(review); expect(() => read(review)).not.toThrow();
    review.snapshot.byteLength++; recount(review); expect(() => read(review)).toThrow();
    review.snapshot.byteLength = 17; recount(review); review.createdByVersion = 'x'.repeat(128); expect(() => read(review)).not.toThrow();
    review.createdByVersion += 'x'; expect(() => read(review)).toThrow();
  });
  it('rejects extra/missing/reordered/altered measured entries without mutating them', () => {
    const control = read(example('teamWorkspace'));
    for (const entries of [control.entries.slice(1), [...control.entries, control.entries[0]!], [...control.entries].reverse(),
      control.entries.map((e, i) => i ? e : { ...e, sha256: hash(999) }),
      control.entries.map((e, i) => i ? e : { ...e, byteLength: e.byteLength + 1 }),
      control.entries.map((e, i) => i ? e : { ...e, path: '/manifest.json' })]) {
      const before = structuredClone(entries);
      expect(() => checkPackageEntryTable(control, entries, control.archiveByteLength)).toThrow('entry-table');
      expect(entries).toEqual(before);
    }
    expect(() => checkPackageEntryTable(control, control.entries, control.archiveByteLength + 1)).toThrow('entry-table');
  });
  it('bounds concurrent control JSON opens to 4, overlaps generations listing, drains failures, and skips torn pre-start prepared.json', async () => {
    const fs = new TestFS(), jobIds = Array.from({ length: 6 }, () => newId());
    for (const jid of jobIds) {
      await fs.writeText(`v2/local-restore/jobs/${jid}/abandoned.json`, json({ schema: 'lociview-local-restore-abandoned-1', jobId: jid, stage: 'beforeStart' }));
    }
    const tornId = newId(), tornPath = `v2/local-restore/jobs/${tornId}/prepared.json`;
    await fs.writeText(tornPath, '{torn-json');
    const rawReadStream = fs.readStream.bind(fs), rawList = fs.list.bind(fs);
    const statDone = new Set<string>();
    let activeJson = 0, peakJson = 0, listGenWhileJsonActive = false, jsonWhileListGenActive = false, listGenInFlight = false;
    const readStreamSpy = vi.spyOn(fs, 'readStream').mockImplementation(async path => {
      const file = await rawReadStream(path);
      if (!file) return null;
      if (!statDone.has(path)) { statDone.add(path); return file; }
      expect(path).not.toBe(tornPath);
      if (listGenInFlight) jsonWhileListGenActive = true;
      activeJson++; peakJson = Math.max(peakJson, activeJson);
      await new Promise(resolve => setTimeout(resolve, 10));
      activeJson--;
      return file;
    });
    const listSpy = vi.spyOn(fs, 'list').mockImplementation(async prefix => {
      if (prefix.endsWith('v2/generations/')) {
        listGenInFlight = true;
        await new Promise(resolve => setTimeout(resolve, 5));
        if (activeJson > 0) listGenWhileJsonActive = true;
        listGenInFlight = false;
      }
      return rawList(prefix);
    });
    const state = await readRestoreControls(fs, metadataLimits, false);
    expect(state.jobs.map(j => j.id)).toEqual([...jobIds, tornId].sort());
    expect(state.jobs.find(j => j.id === tornId)).toMatchObject({ id: tornId, start: null, prepared: null, abandoned: false });
    expect(peakJson).toBeGreaterThan(1);
    expect(peakJson).toBeLessThanOrEqual(4);
    expect(listGenWhileJsonActive && jsonWhileListGenActive).toBe(true);
    expect(readStreamSpy.mock.calls.filter(([p]) => p === tornPath)).toHaveLength(1);

    // Corruption in an earlier control rejects deterministically after draining overlapped v2/generations/ list.
    await fs.writeText(`v2/local-restore/jobs/${jobIds[0]}/abandoned.json`, json({ schema: 'lociview-local-restore-abandoned-1', jobId: jobIds[0], stage: 'beforeStart' }) + ' ');
    let genListSettled = false;
    listSpy.mockImplementation(async prefix => {
      if (prefix.endsWith('v2/generations/')) {
        await new Promise(resolve => setTimeout(resolve, 15));
        genListSettled = true;
      }
      return rawList(prefix);
    });
    statDone.clear();
    await expect(readRestoreControls(fs, metadataLimits, false)).rejects.toThrow('receipt-invalid');
    expect(genListSettled).toBe(true);

    // Rejection from v2/generations/ list propagates cleanly after draining all worker reads.
    await fs.writeText(`v2/local-restore/jobs/${jobIds[0]}/abandoned.json`, json({ schema: 'lociview-local-restore-abandoned-1', jobId: jobIds[0], stage: 'beforeStart' }));
    statDone.clear();
    listSpy.mockImplementation(async prefix => {
      if (prefix.endsWith('v2/generations/')) throw Error('generations-list-fault');
      return rawList(prefix);
    });
    await expect(readRestoreControls(fs, metadataLimits, false)).rejects.toThrow('generations-list-fault');
    expect(activeJson).toBe(0);
    readStreamSpy.mockRestore(); listSpy.mockRestore();
  });

  it('bounds concurrent stats/inspects in assertOutputSpace, BackupOutputJob.ids, prepareManualOutput, and displayFacts while draining failures', async () => {
    // 1. assertOutputSpace bounds stat concurrency to <= 4 and detects missing/oversize in path order.
    const fs = new TestFS();
    for (let i = 0; i < 6; i++) await fs.writeText(`v2/packages/item-${i}.json`, `{"n":${i}}`);
    const rawReadStream = fs.readStream.bind(fs);
    let activeSpace = 0, peakSpace = 0;
    const spaceSpy = vi.spyOn(fs, 'readStream').mockImplementation(async path => {
      activeSpace++; peakSpace = Math.max(peakSpace, activeSpace);
      await new Promise(resolve => setTimeout(resolve, 10));
      try { return await rawReadStream(path); } finally { activeSpace--; }
    });
    await assertOutputSpace(fs, 'v2/packages/', 1024);
    expect(peakSpace).toBeGreaterThan(1);
    expect(peakSpace).toBeLessThanOrEqual(4);
    expect(activeSpace).toBe(0);
    spaceSpy.mockImplementation(async path => {
      activeSpace++;
      await new Promise(resolve => setTimeout(resolve, 10));
      try { return path.endsWith('item-1.json') ? null : rawReadStream(path); } finally { activeSpace--; }
    });
    await expect(assertOutputSpace(fs, 'v2/packages/', 1024)).rejects.toThrow('output-space-read');
    expect(activeSpace).toBe(0);
    spaceSpy.mockRestore();

    // 2. BackupOutputJob.ids rejects unknown path before statting, and bounds stats <= 4 with clean failure drain.
    const backupFs = new TestFS(), bIds = Array.from({ length: 6 }, () => newId());
    for (const jid of bIds) {
      await backupFs.writeText(`v2/packages/backup-output/${jid}/abandoned.json`, json({ schema: 'lociview-backup-output-abandoned-1', jobId: jid, stage: 'beforeStart' }));
    }
    const rawBReadStream = backupFs.readStream.bind(backupFs);
    let activeB = 0, peakB = 0;
    const bSpy = vi.spyOn(backupFs, 'readStream').mockImplementation(async path => {
      activeB++; peakB = Math.max(peakB, activeB);
      await new Promise(resolve => setTimeout(resolve, 10));
      try { return await rawBReadStream(path); } finally { activeB--; }
    });
    expect((await BackupOutputJob.ids(backupFs)).sort()).toEqual([...bIds].sort());
    expect(peakB).toBeGreaterThan(1);
    expect(peakB).toBeLessThanOrEqual(4);
    expect(activeB).toBe(0);

    bSpy.mockClear();
    await backupFs.writeText(`v2/packages/backup-output/${bIds[0]}/unknown.txt`, 'bad');
    await expect(BackupOutputJob.ids(backupFs)).rejects.toThrow('output-path');
    expect(bSpy).not.toHaveBeenCalled();
    await backupFs.remove(`v2/packages/backup-output/${bIds[0]}/unknown.txt`);

    bSpy.mockImplementation(async path => {
      activeB++;
      await new Promise(resolve => setTimeout(resolve, 10));
      try { return path.includes(bIds[1]!) ? null : rawBReadStream(path); } finally { activeB--; }
    });
    await expect(BackupOutputJob.ids(backupFs)).rejects.toThrow('output-input-missing');
    expect(activeB).toBe(0);
    bSpy.mockRestore();

    // 3. BackupSourceCapture.prepareManualOutput runs bounded preflight openReadOnly and drains errors.
    const wf = await workspaceFixture(), repObj = fixture().representationsById[id('rep')];
    const provider = await readProjectScene(wf.source.read(), metadataLimits, developmentContentVerifier([
      { variantFamilyId: repObj.variantFamilyId, representationId: repObj.id, payloadDigest: repObj.payloadDigest },
    ]));
    const readyHost = { read: async () => ({ state: 'ready' as const, source: wf.source, provider, publication: 'pub-preflight' }) };
    const bases = { snapshot: async () => ({ records: [] }), readEvidence: async () => new Uint8Array() };
    let activePreflight = 0, peakPreflight = 0;
    const rawOpenReadOnly = wf.store.openReadOnly.bind(wf.store);
    const manualStore: Pick<OriginBlobStore, 'openReadOnly'> = {
      openReadOnly: async (ref, limits) => {
        activePreflight++; peakPreflight = Math.max(peakPreflight, activePreflight);
        await new Promise(resolve => setTimeout(resolve, 10));
        try { return await rawOpenReadOnly(ref, limits); } finally { activePreflight--; }
      },
    };
    const manual = await BackupSourceCapture.prepareManualOutput(readyHost, wf.source.token, bases, manualStore, metadataLimits);
    expect(manual.blobs.length).toBeGreaterThanOrEqual(2);
    expect(peakPreflight).toBeGreaterThan(1);
    expect(peakPreflight).toBeLessThanOrEqual(4);
    expect(activePreflight).toBe(0);

    const failingManualStore: Pick<OriginBlobStore, 'openReadOnly'> = {
      openReadOnly: async (ref, limits) => {
        activePreflight++;
        await new Promise(resolve => setTimeout(resolve, 10));
        try {
          if (ref.digest === manual.blobs[0]!.sha256) throw Error('preflight-open-fault');
          return await rawOpenReadOnly(ref, limits);
        } finally { activePreflight--; }
      },
    };
    await expect(BackupSourceCapture.prepareManualOutput(readyHost, wf.source.token, bases, failingManualStore, metadataLimits)).rejects.toThrow('preflight-open-fault');
    expect(activePreflight).toBe(0);

    // 4. WorkspaceBaseStore.displayFacts inspects semanticRefs concurrently (<= 4) and drains failures.
    const outFs = new TestFS();
    const casStore = new OriginBlobStore(outFs, { maxBlobBytes: L.blobBytes, maxChunkBytes: 65_536, maxChunks: 4096, metadata: metadataLimits }, lockManager());
    for (const bodyRef of wf.capture.bodyRefs) {
      const data = wf.bodies.get(bodyRef.digest)!;
      await casStore.put(new Blob([data.slice().buffer]).stream(), bodyRef.mediaType, bodyRef);
    }
    const baseStore = new WorkspaceBaseStore(outFs, metadataLimits, wf.source.proof);
    const outJob = await underWriteLease(outFs, async () => {
      const inv = protectedWorkspaceInventory((await wf.source.inspectOriginal({ maxNodes: L.inspectionNodes, maxWork: L.inspectionWork })).candidates, []);
      const j = await WorkspaceOutputJob.prepare(outFs, wf.capture, inv, { records: [] }, metadataLimits, '0.0.1').persist();
      await j.generate(casStore);
      const record = await baseStore.recordGenerated(j);
      await j.baseRecorded(record);
      return j;
    });
    void outJob;
    let activeFacts = 0, peakFacts = 0;
    const factStore: Pick<OriginBlobStore, 'inspect'> = {
      inspect: async ref => {
        activeFacts++; peakFacts = Math.max(peakFacts, activeFacts);
        await new Promise(resolve => setTimeout(resolve, 10));
        try { return await casStore.inspect(ref); } finally { activeFacts--; }
      },
    };
    const facts = await baseStore.displayFacts(factStore, []);
    expect(facts).toHaveLength(1);
    expect(peakFacts).toBeGreaterThan(1);
    expect(peakFacts).toBeLessThanOrEqual(4);
    expect(activeFacts).toBe(0);

    const brokenFactStore: Pick<OriginBlobStore, 'inspect'> = {
      inspect: async ref => {
        activeFacts++;
        await new Promise(resolve => setTimeout(resolve, 10));
        try { return (ref as JsonObject).digest === manual.blobs[0]!.sha256 ? 'missing' : await casStore.inspect(ref); }
        finally { activeFacts--; }
      },
    };
    await expect(baseStore.displayFacts(brokenFactStore, [])).rejects.toThrow('contribution-base-payload-unavailable');
    expect(activeFacts).toBe(0);
  });

  it('scopes validateOutputProtection under one read audit and collapses package discovery directory walks', async () => {
    // 1. validateOutputProtection uses readFs inside withMetadataRead, keeps outer fs on returned bases, and rejects on closing audit failure.
    const wf = await workspaceFixture(), rawFs = new TestFS();
    const cas = new OriginBlobStore(rawFs, { maxBlobBytes: L.blobBytes, maxChunkBytes: 65_536, maxChunks: 4096, metadata: metadataLimits }, lockManager());
    for (const bodyRef of wf.capture.bodyRefs) {
      const data = wf.bodies.get(bodyRef.digest)!;
      await cas.put(new Blob([data.slice().buffer]).stream(), bodyRef.mediaType, bodyRef);
    }
    const baseStore = new WorkspaceBaseStore(rawFs, metadataLimits, wf.source.proof);
    const outJob = await underWriteLease(rawFs, async () => {
      const inv = protectedWorkspaceInventory((await wf.source.inspectOriginal({ maxNodes: L.inspectionNodes, maxWork: L.inspectionWork })).candidates, []);
      const j = await WorkspaceOutputJob.prepare(rawFs, wf.capture, inv, { records: [] }, metadataLimits, '0.0.1').persist();
      return j;
    });
    let closeShouldFail = false, readRuns = 0, readFsCalls = 0;
    const readerFs = new Proxy(rawFs, {
      get: (target, prop) => {
        const value = Reflect.get(target, prop, target);
        if (typeof value !== 'function') return value;
        if (prop === 'readText' || prop === 'readStream' || prop === 'exists' || prop === 'list') {
          return (...args: unknown[]) => { readFsCalls++; return (value as (...a: unknown[]) => unknown).apply(target, args); };
        }
        return (value as (...a: unknown[]) => unknown).bind(target);
      },
    });
    const dummyFactory = (() => ({})) as unknown as Parameters<typeof registerReadOperation>[1];
    registerReadOperation(rawFs, dummyFactory, async action => {
      readRuns++;
      const res = await action({ fs: readerFs, factory: dummyFactory });
      if (closeShouldFail) throw Error('closing-audit-refused');
      return res;
    });
    const ok = await validateOutputProtection(rawFs, outJob, cas, metadataLimits);
    expect(readRuns).toBe(1);
    expect(readFsCalls).toBeGreaterThan(0);
    expect(ok.bases).toBeInstanceOf(WorkspaceBaseStore);
    closeShouldFail = true;
    await expect(validateOutputProtection(rawFs, outJob, cas, metadataLimits)).rejects.toThrow('closing-audit-refused');

    // 2. withOutputJobDiscovery and outputJobKeys share one v2/packages/ listing (+ backup-output/) and still reject invalid paths and ID collisions.
    const pkgFs = new TestFS(), jobId = 'a'.repeat(32);
    const pkgList = vi.spyOn(pkgFs, 'list');
    expect(await outputJobKeys(pkgFs)).toEqual([]);
    expect(pkgList.mock.calls.map(([p]) => p).filter(p => p.startsWith('v2/packages/'))).toEqual(['v2/packages/', 'v2/packages/backup-output/']);
    pkgList.mockClear();
    expect(await withOutputJobDiscovery(pkgFs, metadataLimits, async rows => rows.length)).toBe(0);
    expect(pkgList.mock.calls.map(([p]) => p).filter(p => p.startsWith('v2/packages/'))).toEqual(['v2/packages/', 'v2/packages/backup-output/']);

    await pkgFs.writeText('v2/packages/clean-output/bad.txt', '{}');
    await expect(outputJobKeys(pkgFs)).rejects.toThrow('output-path');
    await pkgFs.remove('v2/packages/clean-output/bad.txt');

    await pkgFs.writeText(`v2/packages/output/${jobId}/start.json`, '{}');
    await pkgFs.writeText(`v2/packages/contribution-output/${jobId}/start.json`, '{}');
    await expect(outputJobKeys(pkgFs)).rejects.toThrow('output-job-kind-collision');

    // 3. withReceiveJobDiscovery, receiveJobKeys, and ReviewCopyInputJob.ids list v2/packages/ once and still catch collisions across all 17 namespaces.
    const recFs = new TestFS(), recCas = new OriginBlobStore(recFs, { maxBlobBytes: L.blobBytes, maxChunkBytes: 65_536, maxChunks: 4096, metadata: metadataLimits }, lockManager());
    await recFs.writeText(`v2/packages/review-copy-index/${jobId}.json`, '{}');
    const recList = vi.spyOn(recFs, 'list');
    expect(await receiveJobKeys(recFs, metadataLimits)).toEqual([]);
    expect(recList.mock.calls.map(([p]) => p).filter(p => p.startsWith('v2/packages/'))).toEqual(['v2/packages/']);
    recList.mockClear();
    expect(await withReceiveJobDiscovery(recFs, recCas, metadataLimits, async rows => rows.length)).toBe(0);
    expect(recList.mock.calls.map(([p]) => p).filter(p => p.startsWith('v2/packages/'))).toEqual(['v2/packages/']);
    recList.mockClear();
    expect(await ReviewCopyInputJob.ids(recFs, metadataLimits)).toEqual([jobId]);
    expect(recList.mock.calls.map(([p]) => p).filter(p => p.startsWith('v2/packages/'))).toEqual([
      'v2/packages/review-copy/', 'v2/packages/review-copy-index/', 'v2/packages/',
    ]);

    await recFs.writeText(`v2/packages/clean-output/${jobId}/start.json`, '{}');
    await expect(ReviewCopyInputJob.ids(recFs, metadataLimits)).rejects.toThrow('review-copy-kind-collision');
  });

  it('uses only the current discovery listing for review slots and checks every separate read afresh', async () => {
    const fs = new TestFS(), store = new OriginBlobStore(fs, {
      maxBlobBytes: L.blobBytes, maxChunkBytes: 65_536, maxChunks: 4096, metadata: metadataLimits,
    }, lockManager());
    const listed = vi.spyOn(fs, 'list'), id = 'b'.repeat(32);
    let expired!: OutputIntegrityRead;
    await OutputIntegrityRead.run(fs, metadataLimits, undefined, async integrity => {
      expired = integrity;
      const check = () => withReceiveJobDiscovery(fs, store, metadataLimits, async (_rows, entries) => {
        expect(Object.isFrozen(integrity.discoveryPaths(fs, metadataLimits))).toBe(true);
        expect(() => integrity.discoveryPaths(new TestFS(), metadataLimits)).toThrow('output-integrity-owner');
        await assertReviewEditSlot(fs, metadataLimits, undefined, integrity, undefined, entries);
      }, integrity);
      await check();
      expect(listed.mock.calls.map(([p]) => p).filter(p => p.startsWith('v2/packages/'))).toEqual(['v2/packages/']);
      expect(integrity.discoveryPaths(fs, metadataLimits)).toBeUndefined();

      const orphan = `v2/packages/review-edit-index/${id}.json`;
      await fs.writeText(orphan, '{}');
      await expect(check()).rejects.toThrow('review-edit-pending');
      expect(integrity.discoveryPaths(fs, metadataLimits)).toBeUndefined();
      await expect(assertReviewEditSlot(fs, metadataLimits, undefined, integrity, undefined, [])).rejects.toThrow('review-edit-pending');
      await fs.remove(orphan);
      await fs.writeText(`v2/packages/review-copy-index/${id}.json`, '{}');
      await fs.writeText(`v2/packages/clean-output/${id}/start.json`, '{}');
      await expect(check()).rejects.toThrow('review-copy-kind-collision');
      expect(integrity.discoveryPaths(fs, metadataLimits)).toBeUndefined();
    });
    expect(() => expired.discoveryPaths(fs, metadataLimits)).toThrow('output-integrity-owner');
  });

  it('keeps PNG slice-by-8 CRC, single-pass GLB validation, and single-plan planRestored model decode intact with failure drain on stage retry', async () => {
    const budget = { maxFileBytes: 1_000_000, maxJsonBytes: 100_000, maxItems: 10_000, maxValues: 100_000, maxPixels: 100_000 };
    const pngBytes = portablePng(32, 24);
    const padded = new Uint8Array(pngBytes.length + 5); padded.set(pngBytes, 3);
    expect(await inspectValidationPng(padded.subarray(3, 3 + pngBytes.length), budget, fixturePngDecoder)).toEqual({ width: 32, height: 24 });
    for (const badAt of [24, pngBytes.length - 18, pngBytes.length - 1]) {
      const corrupted = pngBytes.slice(); corrupted[badAt] = corrupted[badAt]! ^ 1;
      await expect(inspectValidationPng(corrupted, budget, fixturePngDecoder)).rejects.toThrow(/壊れています/);
    }

    const modelBytes = glb();
    expect((await inspectFreshValidationGlb(modelBytes, budget, fixturePngDecoder)).surfaceRanges.length).toBeGreaterThan(0);

    const blob = new Blob([modelBytes.slice().buffer as ArrayBuffer]);
    const mediaInputs = [0, 1, 2, 3, 4].map(n => ({ label: `写真${n}`, bytes: portablePng(16, 16, 100 + n * 20) }));
    const project = await prepareValidationProject({ run: 'd'.repeat(32), title: '単一計画復元', models: [{ label: '三角', bytes: modelBytes }], media: mediaInputs }, budget, fixturePngDecoder, undefined, fixturePngDecoder);
    const records = structuredClone(project.records) as any;
    const scnId = Object.keys(records.scenesById)[0]!, astId = Object.keys(records.assetsById)[0]!, capId = id('cap', 1), evtId = id('evt', 1);
    const frmId = records.assetsById[astId].assetFrameId, revId = Object.keys(records.assetRevisionsById)[0]!;
    const cmpId = records.assetRevisionsById[revId].anchorCompatibilityClasses[0].id;
    records.captionsById[capId] = { id: capId, title: '記録', body: '本文', colorSrgb: [0.1, 0.2, 0.3], lifecycle: { state: 'active', eventId: evtId, reason: 'initial' },
      anchor: { kind: 'asset', assetId: astId, assetFrameId: frmId, positionAsset: [0, 0, 0], authoredAssetRevisionId: revId, authoredAnchorCompatibilityId: cmpId, hitEvidence: { method: 'manual' } } };
    records.sceneCaptionMembershipsById[id('scm', 1)] = { id: id('scm', 1), sceneId: scnId, captionId: capId, orderKey: 'A', lifecycle: { state: 'active', eventId: evtId, reason: 'initial' } };
    const mediaIds = Object.keys(records.mediaResourcesById);
    for (let i = 0; i < mediaIds.length; i++) {
      const aId = id('att', i + 10);
      records.captionAttachmentsById[aId] = { id: aId, captionId: capId, mediaResourceId: mediaIds[i]!, altText: `写真${i}`, orderKey: String(i).padStart(4, '0'), lifecycle: { state: 'active', eventId: evtId, reason: 'initial' } };
    }
    const source = ProjectMetadataSource.bootstrap(records.schema as JsonObject, records.identity, metadataLimits)
      .initialize(records);
    const fs = new TestFS(), store = new OriginBlobStore(fs, { maxBlobBytes: budget.maxFileBytes, maxChunkBytes: 1_000_000, maxChunks: 1000, metadata: metadataLimits }, lockManager());
    const content = new ValidationContent(fs, store, budget, fixturePngDecoder, undefined, fixturePngDecoder);
    const inspectModelSpy = vi.spyOn(ValidationContent.prototype as unknown as { inspectModel: (...args: unknown[]) => Promise<unknown> }, 'inspectModel');
    let capturedInspect: ((q: any, f: Blob) => Promise<unknown>) | undefined;
    const origWith = content.withImportedModelInspection.bind(content);
    vi.spyOn(content, 'withImportedModelInspection').mockImplementation(action => origWith(async fn => { capturedInspect = fn; return action(fn); }));
    const modelFacts = validationModelFacts(content);
    const allRefs = project.blobs.map(b => b.ref as unknown as JsonObject);
    const byDigest = new Map<string, Blob>(project.blobs.map(b => [b.ref.digest, new Blob([b.bytes!.slice().buffer as ArrayBuffer])] as const));
    const plan = await modelFacts.planRestored!(source, ref => byDigest.get(ref.digest as string)!, allRefs);
    expect(inspectModelSpy).toHaveBeenCalledTimes(1); // representation + family-envelope share single parse
    await expect(capturedInspect!({} as any, blob)).rejects.toThrow(/終了しています/);
    inspectModelSpy.mockRestore();

    // Unit D fault injection: fail one media fact-save during stage(), drain workers, then retry and complete.
    const failDigest = project.blobs.find(b => b.ref.mediaType === 'image/png')!.ref.digest;
    let activeMediaFacts = 0, maxConcurrentMediaFacts = 0, failOne = true;
    const origVerifier = content.verifier.bind(content);
    const vSpy = vi.spyOn(content, 'verifier').mockImplementation((allowNew, timing, prep) => {
      const base = origVerifier(allowNew, timing, prep);
      if (!allowNew) return base;
      const origVerify = base.verify.bind(base);
      return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
        verify: async (q: any) => {
          if (q.fact === 'media') {
            activeMediaFacts++;
            maxConcurrentMediaFacts = Math.max(maxConcurrentMediaFacts, activeMediaFacts);
            try {
              await new Promise(resolve => setTimeout(resolve, 10));
              if (failOne && q.records[0]?.blob?.digest === failDigest) {
                failOne = false;
                throw Error('injected-media-fact-failure');
              }
              return await origVerify(q);
            } finally { activeMediaFacts--; }
          }
          return origVerify(q);
        },
      });
    });
    await expect(underWriteLease(fs, () => plan.stage())).rejects.toThrow('injected-media-fact-failure');
    expect(activeMediaFacts).toBe(0); // All in-flight workers drained before rejection.
    expect(maxConcurrentMediaFacts).toBeGreaterThan(1);
    expect(maxConcurrentMediaFacts).toBeLessThanOrEqual(4);
    vSpy.mockRestore();
    await underWriteLease(fs, () => plan.stage());
    const ready = await readProjectScene(source.read(), metadataLimits, content.verifier(false));
    expect(ready.kind).toBe('scene-provider');
  });

  it('drains restored presence checks in order before writing historical bodies and never refills them on retry', async () => {
    const budget = { maxFileBytes: 1_000_000, maxJsonBytes: 100_000, maxItems: 10_000, maxValues: 100_000, maxPixels: 100_000 };
    const project = await prepareValidationProject({ run: 'a'.repeat(32), title: '復元', models: [{ label: '三角', bytes: glb() }] }, budget, fixturePngDecoder);
    const source = ProjectMetadataSource.bootstrap(project.records.schema as JsonObject, project.records.identity, metadataLimits).initialize(project.records);
    const fs = new TestFS(), store = new OriginBlobStore(fs, { maxBlobBytes: budget.maxFileBytes, maxChunkBytes: 1_000_000, maxChunks: 1000, metadata: metadataLimits }, lockManager());
    const content = new ValidationContent(fs, store, budget, fixturePngDecoder, undefined, fixturePngDecoder);
    const files = new Map(project.blobs.map(b => [b.ref.digest, new Blob([b.bytes!.slice().buffer])] as const));
    // Six retained bodies make one full group and a partial group before the seventh must be saved.
    const history = Array.from({ length: 7 }, (_, i) => {
      const bytes = portablePng(8, 8, 20 + i), digest = packageByteHash(bytes);
      files.set(digest, new Blob([bytes.slice().buffer]));
      return { algorithm: 'sha256', digest, byteLength: bytes.length, mediaType: 'image/png' };
    });
    for (const ref of history.slice(0, 6)) await store.put(files.get(ref.digest)!.stream(), ref.mediaType, ref);
    const refs = [...history, ...project.blobs.map(b => b.ref as unknown as JsonObject)];
    const plan = await validationModelFacts(content).planRestored!(source, ref => files.get(ref.digest as string)!, refs);
    const inspect = store.inspect.bind(store), write = content.stageReceived.bind(content);
    const seen: number[] = [];
    let active = 0, peak = 0, writes = 0, missing = 0;
    vi.spyOn(store, 'inspect').mockImplementation(async (ref, prep) => {
      const index = history.findIndex(r => r.digest === ref.digest);
      if (index < 0) return inspect(ref, prep);
      seen.push(index);
      peak = Math.max(peak, ++active);
      try {
        await Promise.resolve();
        if (missing === 0 && index === 1) throw Error('later failure');
        if (index === missing) { await Promise.resolve(); return 'missing'; }
        return await inspect(ref, prep);
      } finally { active--; }
    });
    vi.spyOn(content, 'stageReceived').mockImplementation(async (file, ref) => {
      if (ref.digest === history[6]!.digest) {
        expect(active).toBe(0);
        expect(seen).toEqual([0, 1, 2, 3, 4, 5]);
        writes++;
      }
      return write(file, ref);
    });
    const stage = () => underWriteLease(fs, () => plan.stage());
    await expect(stage()).rejects.toThrow('記録済みの本体を確認できません。');
    expect({ active, peak, seen, writes }).toEqual({ active: 0, peak: 4, seen: [0, 1, 2, 3], writes: 0 });

    missing = -1;
    seen.length = 0;
    await stage();
    expect(writes).toBe(1);

    missing = 6;
    seen.length = 0;
    await expect(stage()).rejects.toThrow('記録済みの本体を確認できません。');
    expect({ active, peak, seen, writes }).toEqual({ active: 0, peak: 4, seen: [0, 1, 2, 3, 4, 5, 6], writes: 1 });
  });
});
