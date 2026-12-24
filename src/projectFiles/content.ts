import { validationDeclaredBodyBytes } from './bodyBudget';
import type { ProjectProviderRead } from '../scene/projectProvider';
import { inspectPhotoStructure, projectImageMime, type PhotoDecoder } from './photo';
import { inspectProjectMedia, projectMediaKind, mediaDisplayDimensions, type MediaDecoders } from './media';
import { portableDisplay, recordBlobRefs } from '../domain/portableMedia';
import { inspectPortableHeic } from './portableHeic';
import type { ProjectWorkspaceFS, WorkspaceReadableFile } from '../platform/fs';
import type { ContentRequest, ProjectContentVerifier } from '../domain/projectContentChecks';
import { checkContentFacts } from '../domain/projectContentChecks';
import { canonical, same, immutableDigest } from '../domain/projectGraphSupport';
import { checkProjectRecord } from '../domain/projectRecords';
import { cloneCanonicalValue, type JsonObject } from '../domain/values';
import { ProjectRecordFields } from '../domain/projectRecordFields';
import { PersistentContentVerifier, type ContentEvidenceTiming } from '../projectMetadata/contentEvidence';
import { blobInventory } from '../projectMetadata/blobInventory';
import type { OriginBlobStore } from '../projectMetadata/blobStore';
import type { MetadataMediaPort } from '../projectMetadata/session';
import { digestOwned, newId, runBoundedWorkers, backupInspectionFS, textPreparationFS, withBackupPhase, type MetadataReadPorts } from '../projectMetadata/persistence';
import type { StoredBlobRef } from '../projectMetadata/blobStore';
import { inspectFreshValidationGlb, inspectOwnedRestoreGlb, RestoredTextureChecks, type TextureInspection, type ValidatedGlb } from './glb';
import { inspectOccurrenceGlb, inspectOccurrenceJpegGlb } from './glbOccurrences';
import { nativePointSourceProfile, nativeProxySourceProfile, nativeSpatialModelBounds } from './nativeSpatial';
import { meshSourceDeclarations, meshSourceFormat, type MeshSourceFormat } from '../domain/meshSource';
import { classifyMeshSource, inspectMeshSource, meshSourceProfile } from './meshSource';
import { inspectPointPly, isPointPly, isPointModel, isGsModel, isGlbModel, pointSourceProfile, pointSourceMediaType, type ValidatedModel } from './pointPly';
import { gsSourceProfile, inspectGsPly, inspectGsPlyFile, captureGsBlob, gsBlobStream, hasGsPlySignature } from './gsPly';
import { inspectRestoreSource, type PngDecoder } from './png';
import type { JpegDecoder } from './jpeg';
import { fileBlob, fileError, fileObject, validationGlbProfile, occurrenceGlbProfile, jpegGlbProfile, occurrenceJpegGlbProfile, validationMetadataLimits, projectFilePolicy, type FileValidationLimits, type ProjectFilePolicy, type ProjectFilePolicyInput } from './validation';
import { identityPlacement, prepareValidationModel, prepareValidationMedia, sealValidationRecord, validationFileLabel, type ValidationFile, type ValidationModelFile, type GsModelPreparation } from './initialProject';

export async function readValidationBody(file: WorkspaceReadableFile, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > maxBytes) return fileError('保存した本体が検査の上限を超えています。');
  const bytes = new Uint8Array(file.size), reader = file.stream().getReader(); let offset = 0;
  const stopReading = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener('abort', stopReading, { once: true });
  try {
    for (;;) {
      const next = await reader.read();
      signal?.throwIfAborted();
      if (next.done) break;
      if (!(next.value instanceof Uint8Array) || next.value.length > bytes.length - offset) return fileError('保存した本体の大きさが一致しません。');
      bytes.set(next.value, offset); offset += next.value.length;
    }
    if (offset !== file.size) return fileError('保存した本体が不足しています。');
    return bytes;
  } finally {
    signal?.removeEventListener('abort', stopReading);
    try { await reader.cancel(); } finally { reader.releaseLock(); }
  }
}

/** Actual saved-content executor. A fixture/native profile cannot authorize this path. */
export class ValidationContent implements MetadataMediaPort {
  private restoredTextures?: TextureInspection;
  private firstEvidence = false;
  /** Scoped to an isolated backup destination. No authority survives initialization. */
  async withFirstRestoreTextures<T>(initialize: () => Promise<T>, mode?: 'structure'): Promise<T> {
    if (this.restoredTextures) throw Error('復元の処理が進行中です。');
    this.restoredTextures = mode ?? new RestoredTextureChecks(this.decode, this.jpeg);
    try { return await initialize(); }
    finally { this.restoredTextures = undefined; }
  }

  /** Only receipt writes use the short-lived destination. CAS and input readers keep their owners. */
  withRestoreEvidence(lease: object, count: number, action: (content: ValidationContent) => Promise<void>) {
    return withBackupPhase(this.fs, lease, { kind: 'evidence', entries: count }, (files, live) => {
      if (!live) return action(this);
      const scoped = new ValidationContent(files, this.store, this.policy, this.decode, live, this.jpeg, this.photo, this.mediaDecoders);
      scoped.restoredTextures = this.restoredTextures;
      scoped.firstEvidence = true;
      return action(scoped);
    });
  }

  get rasterResources() { return this.decode?.rasterResources; }
  displayDimensions(bytes:Uint8Array,mime:string){return mediaDisplayDimensions(bytes,mime,this.limits,this.rasterResources);}
  private readonly preparedImages = new Map<string, Awaited<ReturnType<typeof prepareValidationMedia>>>();
  private readonly preparedModels = new Map<string, Awaited<ReturnType<typeof prepareValidationModel>>>();
  private readonly textVerifiers = new WeakMap<MetadataReadPorts, PersistentContentVerifier>();
  readonly limits: FileValidationLimits;
  readonly policy: ProjectFilePolicy;
  constructor(private readonly fs: ProjectWorkspaceFS, readonly store: OriginBlobStore,
    budget: ProjectFilePolicyInput, private readonly decode?: PngDecoder,
    private readonly checkRead?: () => Promise<void>, private readonly jpeg?: JpegDecoder, private readonly photo?: PhotoDecoder, private readonly mediaDecoders?: MediaDecoders) { this.policy=projectFilePolicy(budget); this.limits=this.policy.nonGs; }
  assertIntroduction(provider:Extract<ProjectProviderRead,{kind:'scene-provider'}>,record:JsonObject):void {
    validationDeclaredBodyBytes(provider,this.policy,record);
  }
  async assertBodySize(ref:JsonObject,file:Blob):Promise<void> {
    const gs=ref.mediaType===pointSourceMediaType&&hasGsPlySignature(new Uint8Array(await file.slice(0,65536).arrayBuffer()));
    if(file.size>(gs?this.policy.gs:this.limits).maxFileBytes)return fileError('本体が容量の上限を超えています。');
  }
  /** Owned input only; no body or Project write until the existing journal stages it. */
  async prepareImage(input: ValidationFile): Promise<JsonObject> {
    this.fs.mutationAuthority.assertWorkspaceWriteAuthorized();
    const prepared = await prepareValidationMedia(input, this.limits, this.decode, this.jpeg, this.photo, this.mediaDecoders);
    this.preparedImages.set(prepared.record.id as string, prepared);
    return cloneCanonicalValue(prepared.record, validationMetadataLimits) as JsonObject;
  }
  releasePreparedImages(): void { this.preparedImages.clear(); }
  releasePreparedModels(): void { this.preparedModels.clear(); }
  releasePreparedModel(id:string):void { this.preparedModels.delete(id); }
  async prepareModel(input: ValidationModelFile, assetId: string, gsContext?: GsModelPreparation) {
    this.fs.mutationAuthority.assertWorkspaceWriteAuthorized();
    const prepared = await prepareValidationModel(input, this.policy, this.decode, assetId, this.jpeg, gsContext);
    this.preparedModels.set(prepared.representation.id as string, prepared);
    const { body: _body, ...records } = prepared;
    return cloneCanonicalValue(records, validationMetadataLimits) as typeof records;
  }
  async prepareGsProxy(input: ValidationFile, assetId: string, familyId: string): Promise<JsonObject> {
    this.fs.mutationAuthority.assertWorkspaceWriteAuthorized();
    const p=await prepareValidationModel(input,this.limits,this.decode,assetId,this.jpeg);
    if(p.representation.role!=='meshPrimary') return fileError('位置指定用の面には、面を持つ3Dモデルを選択してください。');
    const {payloadDigest:_old,...raw}=p.representation;
    const representation=await sealValidationRecord('representation',{...raw,role:'interactionProxy',purposes:['interaction'],proxyForGsVariantFamilyId:familyId});
    this.preparedModels.set(representation.id as string,{...p,representation});return cloneCanonicalValue(representation,validationMetadataLimits) as JsonObject;
  }
  preparedModelRef(record: JsonObject): JsonObject { return { ...this.preparedModel(record).body.ref }; }
  private preparedModel(record: JsonObject) {
    const p = this.preparedModels.get(record.id as string);
    if (!p || !same(record, p.representation)) return fileError('追加するモデルの入力を確認できません。');
    return p;
  }
  async inspectPreparedModel(request: ContentRequest) {
    const body=this.preparedModel(request.records[0]!).body;
    return this.execute(request, { model: body.file ? await inspectDeclaredValidationBlob(request.records[0]!,body.file,this.policy) : await this.inspectModel(request.records[0]!,body.bytes.slice()) });
  }
  async stagePreparedModel(record: JsonObject): Promise<void> {
    this.fs.mutationAuthority.assertWorkspaceWriteAuthorized();
    const { body } = this.preparedModel(record);
    await this.store.put(body.file ? gsBlobStream(body.file) : fileBlob(body.bytes).stream(), body.ref.mediaType, body.ref);
  }
  private modelDeclaration(record: JsonObject) { return validationModelDeclaration(record); }
  /** Kept GLB-specific for existing converter/decoder clients. */
  async model(record: JsonObject, readOnly = false): Promise<ValidatedGlb> {
    const result = await this.modelContent(record, readOnly); if (!isGlbModel(result)) return fileError('この経路ではGLBモデルを選択してください。'); return result;
  }
  /** Inspect-only display consequence; never stages bytes or grants command evidence. */
  async modelSelectionNotice(file:Readonly<{size:number;blob?:Blob;arrayBuffer():Promise<ArrayBuffer>}>):Promise<{externalMaterialsUnavailable:boolean}>{
    const size=file.size,blob=file.blob&&captureGsBlob(file.blob),arrayBuffer=file.arrayBuffer.bind(file);
    await this.checkRead?.();
    if(!Number.isSafeInteger(size)||size<=0||blob&&blob.size!==size)return fileError('モデルを選択してください。');
    if(size>this.limits.maxFileBytes)return{externalMaterialsUnavailable:false};
    if(blob){const prefix=new Uint8Array(await blob.slice(0,65536).arrayBuffer());
      if(isPointPly(prefix)&&hasGsPlySignature(prefix)){await this.checkRead?.();return{externalMaterialsUnavailable:false};}}
    const bytes=new Uint8Array(await (blob?blob.arrayBuffer():arrayBuffer()));if(bytes.length!==size)return fileError('選択したモデルの大きさが一致しません。');
    const model=classifyMeshSource(bytes)==='obj'?await inspectMeshSource('obj',bytes,this.limits):undefined;
    await this.checkRead?.();return{externalMaterialsUnavailable:model?.externalMaterialsUnavailable??false};
  }
  async preparedModelNotice(record:JsonObject){
    const body=this.preparedModel(record).body;
    return body.file?{externalMaterialsUnavailable:false}:this.modelSelectionNotice({size:body.bytes.length,arrayBuffer:async()=>body.bytes.slice().buffer});
  }
  async modelContent(record: JsonObject, readOnly = false, signal?: AbortSignal, photoReturnJpeg?: JpegDecoder, textures?: 'structure'): Promise<ValidatedModel> {
    signal?.throwIfAborted();
    await this.checkRead?.(); const blob = await this.modelDeclaration(record);
    signal?.throwIfAborted();
    let model: ValidatedModel;
    if (record.contentKind === 'gaussianSplat' && typeof this.store.openVerifiedBlob === 'function') {
      const opened = await this.store.openVerifiedBlob(blob, async (nativeBlob, boundedStream) => {
        const checked = await inspectDeclaredValidationBlob(record, nativeBlob, this.policy, undefined, undefined, 'saved', signal, boundedStream);
        if (!('digest' in checked)) return fileError('保存したモデルの本体の検証結果を確認できません。');
        return checked;
      }, signal, { readOnly });
      model = opened.kind === 'verified' ? opened.result :
        await inspectOwnedValidationModel(record, await readValidationBody(opened.file, this.limits.maxFileBytes, signal),
          this.policy, this.decode, this.jpeg, 'saved', signal);
    } else {
      const file = await (readOnly ? this.store.openReadOnly(blob) : this.store.open(blob));
      model = record.contentKind === 'gaussianSplat' && file.blob ? await inspectDeclaredValidationBlob(record, await file.blob(), this.policy) :
        this.restoredTextures && !readOnly && !signal
          ? await this.inspectModel(record, await readValidationBody(file, this.limits.maxFileBytes), 'stored')
          : await inspectOwnedValidationModel(record, await readValidationBody(file, this.limits.maxFileBytes, signal),
            this.policy, this.decode, this.jpeg, 'saved', signal, readOnly ? undefined : photoReturnJpeg, textures);
    }
    signal?.throwIfAborted();
    await this.checkRead?.();
    signal?.throwIfAborted();
    return model;
  }
  private imageDeclaration(record: JsonObject): JsonObject {
    const blob = fileObject(record.blob) as JsonObject;
    if (!projectMediaKind(blob.mediaType) || record.mediaKind !== projectMediaKind(blob.mediaType)) return fileError('このメディア形式にはまだ対応していません。');
    return blob;
  }
  async image(record: JsonObject, readOnly = false, use?: 'preview'): Promise<Uint8Array<ArrayBuffer>> {
    return (await this.imageBodies(record, readOnly, readOnly && use === 'preview')).source;
  }
  private async imageBodies(record: JsonObject, readOnly: boolean, forDisplay = false, inspected?: WorkspaceReadableFile) {
    await this.checkRead?.();
    const blob = this.imageDeclaration(record);
    const bytes = await readValidationBody(inspected ?? await (readOnly ? this.store.openReadOnly(blob) : this.store.open(blob)), this.limits.maxFileBytes);
    const display = portableDisplay(record);
    let raster = bytes;
    if (display) {
      raster = await readValidationBody(await (readOnly ? this.store.openReadOnly(display.blob) : this.store.open(display.blob)), this.limits.maxFileBytes);
      await inspectPortableHeic(bytes, raster, display, this.limits, this.decode);
    } else await this.inspectImage(bytes, blob, forDisplay);
    await this.checkRead?.(); return { source: bytes, display: raster };
  }
  /** Display bytes have their own MIME; original retrieval continues to return original bytes. */
  async displayImage(record: JsonObject, readOnly = false): Promise<Uint8Array<ArrayBuffer>> {
    // The preview/viewer owns the actual decode. Do not decode an original at
    // full size immediately before the same read-only selection is resized.
    if (portableDisplay(record)) return (await this.imageBodies(record, readOnly)).display;
    return readOnly ? this.image(record, true, 'preview') : this.image(record, false);
  }
  private async inspectImage(bytes: Uint8Array, blob: JsonObject, forDisplay = false) {
    if (this.restoredTextures === 'structure' || forDisplay) {
      if (projectImageMime(blob.mediaType)) {
        if (inspectPhotoStructure(bytes, this.limits) !== blob.mediaType) return fileError('メディアの本体形式が一致しません。');
        return;
      }
    }
    if ((await inspectProjectMedia(bytes, this.limits, this.decode, this.jpeg, this.photo,this.mediaDecoders)).mediaType !== blob.mediaType) return fileError('メディアの本体形式が一致しません。');
  }
  private async inspectModel(record: JsonObject, bytes: Uint8Array<ArrayBuffer>, phase?: 'input' | 'stored') {
    // Admission and persisted read-back are independent. Only stored reads can
    // reuse the existing successful dimension checks from this initialization.
    const checks = phase === 'stored' || this.restoredTextures === 'structure' ? this.restoredTextures : undefined;
    return inspectOwnedValidationModel(record, bytes, this.policy, this.decode, this.jpeg, 'saved', undefined, undefined, checks);
  }
  /** Original incoming record and immutable range, no ID allocation or storage/evidence writes. */
  async inspectReceived(input: ContentRequest, file: Blob, displayFile?: Blob) {
    const request = cloneCanonicalValue(input, validationMetadataLimits) as unknown as ContentRequest;
    if (request.records.length !== 1 || !(file instanceof Blob)) return fileError('受信する本体を確認できません。');
    const record = request.records[0]!, check = new ProjectRecordFields(); check.blob(record.blob!, []);
    if (check.unknown) return fileError('受信する本体の情報が不正です。');
    const ref = record.blob as JsonObject;
    if (file.size !== ref.byteLength || file.size <= 0 || file.size > (record.contentKind==='gaussianSplat'?this.policy.gs:this.limits).maxFileBytes) return fileError('受信する本体の大きさが不正です。');
    if (request.fact === 'media') this.imageDeclaration(record); else await this.modelDeclaration(record);
    if(request.fact!=='media'&&record.contentKind==='gaussianSplat')return this.execute(request,{model:await inspectDeclaredValidationBlob(record,file,this.policy)});
    const bytes = await readValidationBody({ size: file.size, stream: () => file.stream() }, this.limits.maxFileBytes);
    if (await digestOwned(bytes) !== ref.digest) return fileError('受信する本体が一致しません。');
    if (request.fact === 'media') {
      const display = portableDisplay(record);
      if (display) {
        if (!(displayFile instanceof Blob) || displayFile.size !== display.blob.byteLength) return fileError('表示用画像の本体が不足しています。');
        const raster = await readValidationBody({ size: displayFile.size, stream: () => displayFile.stream() }, this.limits.maxFileBytes);
        if (await digestOwned(raster) !== display.blob.digest) return fileError('表示用画像の本体が一致しません。');
        await inspectPortableHeic(bytes, raster, display, this.limits, this.decode);
      } else await this.inspectImage(bytes, ref);
      return this.execute(request, { image: bytes });
    }
    return this.execute(request, { model: await this.inspectModel(record, bytes) });
  }
  /** One import/restore-planning lifetime only. Persisted-body and recovery checks stay fresh. */
  async withImportedModelInspection<T>(action: (inspect: (request: ContentRequest, file: Blob, displayFile?: Blob) => Promise<unknown>) => Promise<T>): Promise<T> {
    const models = new Map<Blob, Map<string, Promise<ValidatedModel>>>(), policy = this.policy;
    let latestNonGs: { file: Blob; key: string; model: Promise<ValidatedModel> } | undefined;
    let active = true;
    const assertActive = () => { if (!active) fileError('モデルの検証処理は終了しています。'); };
    const inspect = async (input: ContentRequest, file: Blob, displayFile?: Blob) => {
      assertActive();
      const request = cloneCanonicalValue(input, validationMetadataLimits) as unknown as ContentRequest;
      const record = validationGsEquivalenceSource(request) ?? (request.records.length === 1 ? request.records[0] : undefined);
      const kind = record?.contentKind;
      if (request.fact === 'media' || !record || (kind !== 'gaussianSplat' && kind !== 'mesh' && kind !== 'pointCloud')) {
        const result = await this.inspectReceived(request, file, displayFile); assertActive(); return result;
      }
      if (!(file instanceof Blob)) return fileError('受信する本体を確認できません。');
      const check = new ProjectRecordFields(); check.blob(record.blob!, []);
      if (check.unknown) return fileError('受信する本体の情報が不正です。');
      const ref = await this.modelDeclaration(record); assertActive();
      const maxBytes = kind === 'gaussianSplat' ? policy.gs.maxFileBytes : this.limits.maxFileBytes;
      if (file.size !== ref.byteLength || file.size <= 0 || file.size > maxBytes)
        return fileError('受信する本体の大きさが不正です。');
      const key = canonical(record);
      let decoded: Promise<ValidatedModel> | undefined;
      if (kind === 'gaussianSplat') {
        let records = models.get(file);
        if (!records) { records = new Map(); models.set(file, records); }
        decoded = records.get(key);
        if (!decoded) { decoded = inspectDeclaredValidationBlob(record, file, policy); records.set(key, decoded); }
      } else if (latestNonGs && latestNonGs.file === file && latestNonGs.key === key) {
        decoded = latestNonGs.model;
      } else {
        // Bound non-GS retention to at most one active entry (releasing prior geometry/point arrays immediately).
        const entry: { file: Blob; key: string; model: Promise<ValidatedModel> } = { file, key, model: undefined! };
        const inspectBody = async (bytes: Uint8Array<ArrayBuffer>): Promise<ValidatedModel> => {
          if (await digestOwned(bytes) !== ref.digest) return fileError('受信する本体が一致しません。');
          const model = await this.inspectModel(record, bytes, 'input');
          return isGsModel(model)
            ? model
            : isPointModel(model)
              ? { ...model, bytes: new Uint8Array(), colors: new Float32Array() }
              : { ...model, bytes: new Uint8Array() };
        };
        const task = this.restoredTextures && record.role === 'meshPrimary' && ref.mediaType === 'model/gltf-binary'
          && file.stream === Blob.prototype.stream
          ? inspectRestoreSource(file, ref.byteLength as number, this.limits, inspectBody)
          : readValidationBody({size: ref.byteLength as number, stream: () => file.stream()}, this.limits.maxFileBytes).then(inspectBody);
        entry.model = task.catch(error => {
          if (latestNonGs === entry) latestNonGs = undefined;
          throw error;
        });
        latestNonGs = entry;
        decoded = entry.model;
      }
      const model = await decoded; assertActive();
      const result = await this.execute(request, { model }); assertActive();
      if ((result as { outcome?: string })?.outcome !== 'verified' && latestNonGs?.file === file && latestNonGs.key === key)
        latestNonGs = undefined;
      // Facts leave this scope; their arrays must not mutate the retained model.
      return cloneCanonicalValue(result, validationMetadataLimits);
    };
    try { return await action(inspect); }
    finally { active = false; models.clear(); latestNonGs = undefined; }
  }
  /** One import-planning lifetime only. Persisted-body and recovery checks stay fresh. */
  withImportedGsInspection<T>(action: (inspect: (request: ContentRequest, file: Blob, displayFile?: Blob) => Promise<unknown>) => Promise<T>): Promise<T> {
    return this.withImportedModelInspection(action);
  }
  /** Fresh facts for a new record reusing an already verified body; no receipt creation here. */
  inspectStored(request: ContentRequest) { return this.execute(request, undefined, true); }
  async inspectReceivedEquivalence(request: ContentRequest, file: Blob) {
    const gs=validationGsEquivalenceSource(request); if(!gs) return fileError('GSの同一表面を確認できません。');
    const ref=await this.modelDeclaration(gs);
    if(file.size!==ref.byteLength || file.size>this.policy.gs.maxFileBytes) return fileError('GSの原本の大きさが一致しません。');
    return this.execute(request,{model:await inspectDeclaredValidationBlob(gs,file,this.policy)});
  }
  async stageReceived(file: Blob, ref: JsonObject): Promise<void> {
    this.fs.mutationAuthority.assertWorkspaceWriteAuthorized();
    await this.store.put(file.stream(), ref.mediaType as string, ref);
  }
  async stage(record: JsonObject, token: string): Promise<void> {
    this.fs.mutationAuthority.assertWorkspaceWriteAuthorized();
    const prepared = this.preparedImages.get(record.id as string);
    if (prepared) {
      if (!same(record, prepared.record)) return fileError('追加するメディアの情報が一致しません。');
      for (const body of prepared.blobs) await this.store.put(fileBlob(body.bytes).stream(), body.ref.mediaType, body.ref);
    }
    // Existing catalog choices are already saved; new selections stage exact owned bytes.
    const result = await this.verifier(true).verify({ token, fact: 'media', records: [record], context: {} }) as { outcome: string };
    if (result.outcome !== 'verified') return fileError('追加するメディアの保存を確認できません。');
  }
  async verify(blobs: readonly JsonObject[], mediaRecords: readonly JsonObject[] = [],
    onVerified?: (store: OriginBlobStore, ref: JsonObject) => void): Promise<void> {
    const requested = new Set(blobs.map(canonical)), byRef = new Map<string, JsonObject[]>(), seen = new Set<string>(), legacyRefs = new Set<string>();
    let work = 0;
    for (const record of mediaRecords) {
      if (++work > validationMetadataLimits.maxWork) return fileError('メディアの検証が上限を超えています。');
      const key = canonical(record); if (seen.has(key)) continue; seen.add(key);
      // Legacy context never grants portable authority: keep its ref-only native
      // validation, including when a pair shares the same raw body.
      if (record.portableDisplay === undefined) {
        if (record.blob && requested.has(canonical(record.blob))) legacyRefs.add(canonical(record.blob));
        continue;
      }
      const check = new ProjectRecordFields(); checkProjectRecord(check, 'mediaResourcesById', record);
      if (check.unknown || await immutableDigest('media-resource', record) !== record.payloadDigest) return fileError('メディアの原本と表示用画像の情報を確認できません。');
      const refs = recordBlobRefs(record).filter(ref => requested.has(canonical(ref))); if (!refs.length) continue;
      for (const ref of refs) { const k = canonical(ref), records = byRef.get(k) ?? []; records.push(record); byRef.set(k, records); }
    }
    const smallMediaLimit = 4_194_304;
    const isSmallImageBlob = (b: JsonObject) => (Boolean(projectImageMime(b.mediaType)) || b.mediaType === 'image/heic') &&
      typeof b.byteLength === 'number' && b.byteLength <= smallMediaLimit;
    const verified = new Set<string>(), parallelRecords: JsonObject[] = [], serialRecords: JsonObject[] = [], parallelBlobs: JsonObject[] = [], serialBlobs: JsonObject[] = [];
    for (const blob of blobs) {
      const records = byRef.get(canonical(blob));
      if (records?.length) {
        for (const record of records) {
          const key = canonical(record);
          if (!verified.has(key)) {
            verified.add(key);
            const display = portableDisplay(record);
            if (isSmallImageBlob(record.blob as JsonObject) && (!display || isSmallImageBlob(display.blob as JsonObject)))
              parallelRecords.push(record);
            else serialRecords.push(record);
          }
        }
        if (!legacyRefs.has(canonical(blob))) continue;
      }
      if (isSmallImageBlob(blob)) parallelBlobs.push(blob);
      else serialBlobs.push(blob);
    }
    const verifyBlob = async (blob: JsonObject) => {
      const file=await this.store.open(blob);
      if(blob.mediaType===pointSourceMediaType&&file.blob){
        const snapshot=await file.blob(),prefix=new Uint8Array(await snapshot.slice(0,65536).arrayBuffer());
        if(hasGsPlySignature(prefix)){const gs=await inspectGsPlyFile(snapshot,this.policy.gs);if(gs.digest!==blob.digest||gs.byteLength!==blob.byteLength)return fileError('GSの原本が一致しません。');return;}
      }
      const bytes = await readValidationBody(file, this.limits.maxFileBytes);
      if (projectMediaKind(blob.mediaType)) await this.inspectImage(bytes, blob);
      else if (blob.mediaType === 'model/gltf-binary') {
        if (this.restoredTextures) await inspectOwnedRestoreGlb(bytes, this.limits, this.decode, this.jpeg, undefined, this.restoredTextures);
        else await inspectFreshValidationGlb(bytes, this.limits, this.decode, this.jpeg);
      }
      else if (blob.mediaType === pointSourceMediaType) await (hasGsPlySignature(bytes) ? inspectGsPly(bytes, this.policy.gs) : classifyMeshSource(bytes)==='ply'?inspectMeshSource('ply',bytes,this.limits,this.decode,this.jpeg):inspectPointPly(bytes, this.limits));
      else if(['model/stl','text/plain','model/gltf+json'].includes(blob.mediaType as string)){const format=(Object.keys(meshSourceDeclarations) as MeshSourceFormat[]).find(f=>meshSourceDeclarations[f].mediaType===blob.mediaType)!;await inspectMeshSource(format,bytes,this.limits,this.decode,this.jpeg,undefined,this.restoredTextures === 'structure' ? 'structure' : undefined);}
      else return fileError('追加する本体形式が不正です。');
    };
    await runBoundedWorkers(parallelRecords, 4, async record => { await this.image(record); });
    for (const record of serialRecords) await this.image(record);
    await runBoundedWorkers(parallelBlobs, 4, verifyBlob);
    for (const blob of serialBlobs) await verifyBlob(blob);
    if (onVerified && byRef.size === 0) for (const ref of blobs) onVerified(this.store, ref);
  }
  async inventory(blobs: readonly JsonObject[]): Promise<void> {
    await runBoundedWorkers(blobs, 4, async blob => {
      if (await this.store.inspect(blob) !== 'verified-present') return fileError('受信ファイルの本体を確認できません。');
    });
  }
  /** Project-owned fact witness. An unrelated origin's CAS body grants no media admission. */
  async retained(record: JsonObject, preparation?: MetadataReadPorts): Promise<boolean> {
    return this.verifier(false, undefined, preparation).hasEvidence({ token: 'retained-media', fact: 'media', records: [record], context: {} });
  }
  verifier(allowNewEvidence: boolean, timing?: ContentEvidenceTiming, preparation?: MetadataReadPorts, singleReceipt = false,
    presentBody?: Parameters<typeof blobInventory>[3], backupReader?: ProjectWorkspaceFS): PersistentContentVerifier {
    if (preparation && allowNewEvidence) throw Error('text-preparation-read-only');
    if (backupReader && (allowNewEvidence || preparation || !singleReceipt)) throw Error('backup-content-read-only');
    const fs = backupReader ? backupInspectionFS(this.fs, backupReader)
      : preparation ? textPreparationFS(this.fs, preparation) : this.fs;
    const existing = preparation && this.textVerifiers.get(preparation);
    if (existing) return existing;
    const mediaFiles = this.firstEvidence && allowNewEvidence && !preparation
      ? new WeakMap<ContentRequest, WorkspaceReadableFile | undefined>() : undefined;
    const executor: ProjectContentVerifier = {
      scope: 'development-validation',
      verify: request => {
        const file = mediaFiles?.get(request);
        if (file) mediaFiles!.set(request, undefined); // Never capture a second file on the independent closing check.
        return this.execute(request, undefined, false, file);
      }
    };
    const verifier = new PersistentContentVerifier(fs, validationMetadataLimits, executor, 'validation-glb-png-executor-1',
      blobInventory(this.store, validationMetadataLimits, preparation, presentBody, mediaFiles, backupReader), allowNewEvidence, timing, preparation, singleReceipt);
    if (preparation) this.textVerifiers.set(preparation, verifier);
    return verifier;
  }
  private async execute(input: ContentRequest, prepared?: { model?: ValidatedModel; image?: Uint8Array }, readOnly = false,
    inspectedMedia?: WorkspaceReadableFile) {
    const request = cloneCanonicalValue(input, validationMetadataLimits) as unknown as ContentRequest;
    const response = (outcome: string, facts?: JsonObject) => ({ request, scope: 'development-validation', outcome, ...(facts ? { facts } : {}) });
    if(request.fact==='surface-equivalence') {
      const gs=validationGsEquivalenceSource(request); if(!gs)return response('unsupported');
      const decoded=prepared?.model ?? await this.modelContent(gs,readOnly); if(!isGsModel(decoded))return response('failed');
      const facts={equivalentVariantFamilyIds:request.context.targetVariantFamilyIds!};checkContentFacts(request,facts);return response('verified',facts);
    }
    if (request.records.length !== 1) return response('unsupported'); // No inferred equivalence or multi-output proof.
    const record = request.records[0]!;
    let facts: JsonObject;
    if (request.fact === 'media') {
      const blob = this.imageDeclaration(record);
      if (!prepared?.image) await this.imageBodies(record, readOnly, false, inspectedMedia);
      facts = { mediaKind: record.mediaKind!, mediaType: blob.mediaType! };
      const display = portableDisplay(record);
      if (display) facts = { ...facts, portableDisplay: { sourceCheck: 'structure', displayCheck: 'decoded', width: display.width, height: display.height } };
    } else if (request.fact === 'representation' || request.fact === 'family-envelope' || request.fact === 'family-contribution') {
      await this.modelDeclaration(record); // Prepared decoding never bypasses declared profile/role/transform checks.
      const decoded = prepared?.model ?? await this.modelContent(record, readOnly);
      const bounds = nativeSpatialModelBounds(record, decoded);
      if (!same(record.logicalBoundsAsset, bounds)) return response('failed');
      const slots = isGsModel(decoded) && record.materialCatalog === undefined ? [] : fileObject(record.materialCatalog).slots;
      if (!Array.isArray(slots) || slots.length !== decoded.materials.length) return response('failed');
      const actual = new Set(decoded.materials.map(canonical));
      for (const slot of slots) { const s = fileObject(slot); if (!actual.delete(canonical({ sourceLocator: s.sourceLocator, sourceSemantics: s.sourceSemantics } as JsonObject))) return response('failed'); }
      if (actual.size) return response('failed');
      facts = request.fact === 'representation' ? { contentKind: isGsModel(decoded) ? 'gaussianSplat' : isPointModel(decoded) ? 'pointCloud' : 'mesh', staticPose: true, contentBoundsAsset: bounds,
        materials: [...decoded.materials], surfaceRanges: [...decoded.surfaceRanges] } : request.fact === 'family-envelope' ?
        { logicalBoundsAsset: bounds, authority: { kind: same(record.purposes, ['display']) || record.role === 'interactionProxy' ? 'first-verified-output' : 'source', representationId: record.id!, payloadDigest: record.payloadDigest! } } :
        { verifiedMembers: [{ id: record.id!, payloadDigest: record.payloadDigest! }] };
    } else return response('unsupported');
    checkContentFacts(request, facts); return response('verified', facts);
  }
}

/** Closed proof of unchanged GS identity across Proxy-only revisions. */
export function validationGsEquivalenceSource(request: ContentRequest): JsonObject | null {
  if(request.fact!=='surface-equivalence' || Object.keys(request.context).sort().join('|')!=='assetId|classId|targetVariantFamilyIds')return null;
  const gs=request.records.filter(r=>r.role==='gsPrimary'), revisions=request.records.filter(r=>r.anchorCompatibilityClasses!==undefined);
  if(gs.length!==1 || revisions.length<2 || request.records.length!==revisions.length+1)return null;
  const source=gs[0]!;
  if(source.assetId!==request.context.assetId || !same(source.formatProfile,{id:'development-validation-gs-ply-f32le-sh0-4-1',specificationSha256:'e298cbb7b7202229ddfe4c834328854fc610109ccf38dbeb6a3f8d9d50954bee'}) || !same(request.context.targetVariantFamilyIds,[source.variantFamilyId!]))return null;
  for(const r of revisions) if(r.assetId!==source.assetId || !Array.isArray(r.representationIds) || !r.representationIds.includes(source.id!) || !Array.isArray(r.anchorCompatibilityClasses) ||
    !r.anchorCompatibilityClasses.some(c=>same(c,{id:request.context.classId!,targetVariantFamilyIds:request.context.targetVariantFamilyIds!})))return null;
  return source;
}

/** Exact input tuple shared by saved content and history-free viewing. No MIME/profile fallback. */
export async function validationModelDeclaration(record: JsonObject, use: 'saved' | 'review' = 'saved'): Promise<JsonObject> {
  const mesh=meshSourceFormat(record.formatProfile);if(mesh)await meshSourceProfile(mesh);
  const nativePoint = same(record.formatProfile, await nativePointSourceProfile());
  const nativeProxy = same(record.formatProfile, await nativeProxySourceProfile());
  const point = nativePoint || same(record.formatProfile, await pointSourceProfile());
  const gs = same(record.formatProfile, await gsSourceProfile());
  const proxy = record.role === 'interactionProxy' && (!!mesh || nativeProxy || (await Promise.all([validationGlbProfile(), jpegGlbProfile()])).some(p => same(record.formatProfile,p)));
  const glb = nativeProxy || (await Promise.all([validationGlbProfile(), occurrenceGlbProfile(), jpegGlbProfile(), occurrenceJpegGlbProfile()])).some(p => same(record.formatProfile, p));
  if (nativeProxy && !proxy) return fileError('位置指定用の面の役割が一致しません。');
  if (nativePoint || nativeProxy || mesh) { const check = new ProjectRecordFields(); check.transform(record.representationToAsset!, [], true); if (check.unknown) return fileError('モデルの座標変換を確認できません。'); }
  if ((!point && !glb && !gs && !mesh) || record.contentKind !== (gs ? 'gaussianSplat' : point ? 'pointCloud' : 'mesh') || record.role !== (proxy ? 'interactionProxy' : gs ? 'gsPrimary' : point ? 'pointPrimary' : 'meshPrimary') ||
    !gs && !nativePoint && !nativeProxy && !mesh && !same(record.representationToAsset, { ...identityPlacement(), reflection: 'none' }) ||
    (proxy ? !same(record.purposes,['interaction']) : use === 'review' ? !same(record.purposes, ['display']) : !same(record.purposes, ['source', 'display']) && !same(record.purposes, ['display'])) ||
    use === 'saved' && !(nativeProxy || mesh&&proxy ? Array.isArray(record.derivedFrom) && record.derivedFrom.length <= 1 : same(record.derivedFrom, []))) return fileError('保存したモデルの形式を確認できません。');
  const blob = fileObject(record.blob) as JsonObject;
  if (blob.mediaType !== (mesh?meshSourceDeclarations[mesh].mediaType:point || gs ? pointSourceMediaType : 'model/gltf-binary')) return fileError('保存したモデルの本体形式が一致しません。');
  return blob;
}
export async function inspectDeclaredValidationModel(record: JsonObject, bytes: Uint8Array, budget: ProjectFilePolicyInput,
  png?: PngDecoder, jpeg?: JpegDecoder, use: 'saved' | 'review' = 'saved', signal?: AbortSignal, photoReturnJpeg?: JpegDecoder,
  restored?: TextureInspection): Promise<ValidatedModel> {
  if (bytes.length > projectFilePolicy(budget).nonGs.maxFileBytes) return fileError('大きなGSは元ファイルから選択してください。');
  return inspectOwnedValidationModel(record, new Uint8Array(bytes), budget, png, jpeg, use, signal, photoReturnJpeg, restored);
}

/** Internal only. The caller transfers an exclusive, freshly read byte array. */
export async function inspectOwnedValidationModel(record: JsonObject, bytes: Uint8Array<ArrayBuffer>, budget: ProjectFilePolicyInput,
  png?: PngDecoder, jpeg?: JpegDecoder, use: 'saved' | 'review' = 'saved', signal?: AbortSignal, photoReturnJpeg?: JpegDecoder,
  restored?: TextureInspection): Promise<ValidatedModel> {
  const policy=projectFilePolicy(budget), limits=policy.nonGs;
  if(bytes.length>limits.maxFileBytes)return fileError('大きなGSは元ファイルから選択してください。');
  await validationModelDeclaration(record, use);
  signal?.throwIfAborted();
  const mesh=meshSourceFormat(record.formatProfile);if(mesh)return inspectMeshSource(mesh,bytes,limits,png,jpeg,signal,restored === 'structure' ? 'structure' : undefined);
  if (same(record.formatProfile, await pointSourceProfile()) || same(record.formatProfile, await nativePointSourceProfile())) return inspectPointPly(bytes, limits);
  if (same(record.formatProfile, await gsSourceProfile())) return inspectGsPly(bytes, policy.gs, { representationToAsset: record.representationToAsset as JsonObject, logicalBoundsAsset: record.logicalBoundsAsset as JsonObject });
  if (same(record.formatProfile, await occurrenceJpegGlbProfile())) return inspectOccurrenceJpegGlb(bytes, limits, png, jpeg, signal, restored);
  if (same(record.formatProfile, await occurrenceGlbProfile())) return inspectOccurrenceGlb(bytes, limits, png, jpeg, signal, restored);
  const expectsJpeg = same(record.formatProfile, await nativeProxySourceProfile()) ? undefined : same(record.formatProfile, await jpegGlbProfile());
  const returnTexture = use === 'saved' && signal && record.role === 'meshPrimary' && expectsJpeg ? photoReturnJpeg : undefined;
  return inspectOwnedRestoreGlb(bytes, limits, png, returnTexture ?? jpeg, expectsJpeg, restored, signal);
}

/** Exact checked immutable snapshot for GS; other formats retain their byte path. */
export async function inspectDeclaredValidationBlob(input: JsonObject, inputFile: Blob, budget: ProjectFilePolicyInput,
  png?: PngDecoder, jpeg?: JpegDecoder, use: 'saved' | 'review' = 'saved', signal?: AbortSignal, boundedStream?: ReadableStream<Uint8Array>): Promise<ValidatedModel> {
  const policy=projectFilePolicy(budget), limits=policy.nonGs;
  const record=cloneCanonicalValue(input,validationMetadataLimits) as JsonObject,file=captureGsBlob(inputFile);
  const ref=await validationModelDeclaration(record,use);
  if(record.contentKind!=='gaussianSplat')return inspectOwnedValidationModel(record,await readValidationBody(file,limits.maxFileBytes,signal),limits,png,jpeg,use,signal);
  const model=await inspectGsPlyFile(file,policy.gs,{representationToAsset:record.representationToAsset as JsonObject,logicalBoundsAsset:record.logicalBoundsAsset as JsonObject},signal,boundedStream);
  if(model.digest!==ref.digest||model.byteLength!==ref.byteLength)return fileError('GSの原本が一致しません。');
  return model;
}
