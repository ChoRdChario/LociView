import type {DesktopOfflinePort} from '../platform/desktopOfflinePorts';
import type { GsResidency } from '../viewer/gsDecodeQueue';
import type {SmoothPresentation} from '../viewer/smoothComposite';
import { OpfsFS } from '../platform/opfs';
import { ProjectMutationCoordinator } from '../platform/projectLock';
import { OriginBlobStore } from '../projectMetadata/blobStore';
import { validationMetadataLimits, projectFilePolicy, type FileValidationLimits, type ProjectFilePolicy } from '../projectFiles/validation';
import { initializeBrowserMetadata, openBrowserMetadataStorage, browserMetadataDatabaseNames, browserOriginalDatabasePresent } from './browserMetadataStorage';
import { openValidationEntry, validationArea, measureValidation, type ValidationTiming } from './validationHost';
import { listValidationProjects } from './validationCatalog';
import { createValidationWorkspace, DisplayRetirementError, type MountedEditorFactory } from './validationWorkspace';
import { decodeValidationModel, prepareValidationResidents, prepareReadonlyResidents, type SavedModelResidentPort } from './validationRender';
import { sceneViewportFactory } from './viewport';
import { projectDisplay } from './viewportModel';
import type { ProjectDisplay } from './displayTypes';
import { generationDatabaseName } from '../projectMetadata/generationScope';
import { isSavedModel } from './modelTypes';
import { createValidationUiState } from './browserUiState';
import { createRasterResources } from '../viewer/rasterResources';
import { createRasterDecoders } from '../projectFiles/rasterDecoders';
import { chooseStartupScene } from '../scene/resolve';

// Conservative execution budgets for this development lane, not measured product capacity.
export const validationBrowserLimits: FileValidationLimits = { maxFileBytes: 64 * 1024 * 1024,
  maxJsonBytes: 4 * 1024 * 1024, maxItems: 100_000, maxValues: 8_000_000, maxPixels: 16_777_216 };
export interface BrowserWorkspaceComposition { readonly offline?:DesktopOfflinePort;readonly mountEditor:MountedEditorFactory;readonly smoothDisplay?:SmoothPresentation;readonly progressivePresentation?:boolean;readonly filePolicy?:ProjectFilePolicy;readonly residency?:GsResidency;readonly introduction?:string;readonly initialFiles?:readonly File[];sampleFiles?():readonly File[];openLegacy?(file?:File):Promise<void> }
/** Own only this browser composition; preserve all teardown errors and ordering. */
export function createValidationBrowserDisposal(owners:{departure?:AbortController;detach():void;workspace():Promise<void>;raster():void|Promise<void>}) {
  let pending:Promise<void>|undefined;
  return(event?:PageTransitionEvent)=>{
    if(pending)return pending;let resolve!:()=>void,reject!:(error:unknown)=>void;
    const work=new Promise<void>((yes,no)=>{resolve=yes;reject=no;});pending=work;
    // pagehide cannot await; explicit callers still receive this rejecting work.
    void work.catch(()=>{});
    // Workspace disposal can remove the viewport before its own pagehide
    // listener runs. Retire the outgoing document synchronously, once.
    if (event?.persisted === false) owners.departure?.abort();
    const errors:unknown[]=[];try{owners.detach();}catch(error){errors.push(error);}
    void(async()=>{for(const action of [()=>owners.workspace(),()=>owners.raster()])try{await action();}catch(error){errors.push(error);}
      if(errors.length)throw new AggregateError(errors,'画面の終了処理を完了できませんでした。保存済みの記録は保持しています。');
    })().then(resolve,reject);return work;
  };
}
/** Suppress initial startup model demand when UI starts with 3D hidden (compact layout or hidden document). */
export function applyInitialStartupDemand(
  resident: Pick<SavedModelResidentPort, 'demand'>,
  initial: ProjectDisplay,
  enabled: boolean,
): void {
  if (!enabled) return;
  const startup = chooseStartupScene(initial.state);
  if (startup.sceneId) resident.demand?.(projectDisplay(initial, startup.sceneId, null, null).models.filter(isSavedModel));
}
async function failedDisplay(resident:{dispose():void;idle?():Promise<void>},error:unknown):Promise<never>{
  const errors:unknown[]=[];try{resident.dispose();}catch(failure){errors.push(failure);}
  try{await resident.idle?.();}catch(failure){errors.push(failure);}
  if(errors.length)throw new DisplayRetirementError([error,...errors]);throw error;
}
export interface BrowserStartup {
  progress(phase: 'engine' | 'storage' | 'home'): void;
  signal: AbortSignal;
}
export async function createValidationBrowserWorkspace(document: Document, composition:BrowserWorkspaceComposition, run?: string, startup?: BrowserStartup) {
  if(composition.smoothDisplay&&import.meta.env.MODE!=='project-scene-desktop'&&import.meta.env.MODE!=='project-scene-offline')throw Error('専用のPC候補ビルドで開いてください。');
  if (!import.meta.env.DEV && import.meta.env.MODE !== 'project-scene-validation' && import.meta.env.MODE !== 'project-scene-desktop' && import.meta.env.MODE !== 'project-scene-offline')
    throw Error('開発サーバーまたは専用の検証ビルドで開いてください。');
  const policy=projectFilePolicy(composition.filePolicy ?? validationBrowserLimits);
  const metrics = new Map<string, { count: number; milliseconds: number }>(); let measures = 0;
  const publish = (stage: string, milliseconds: number) => {
    if (++measures > 2000) return;
    performance.measure(`lociview.${stage}`, { start: performance.now() - milliseconds, duration: milliseconds,
      detail: { io: Object.fromEntries([...metrics].map(([key, value]) => [key, { ...value }])) } });
  };
  const timing: ValidationTiming | undefined = new URL(location.href).searchParams.get('timings') === '1' ? (stage, milliseconds) => {
    if (!stage.startsWith('io.')) { publish(stage, milliseconds); return; }
    const previous = metrics.get(stage) ?? { count: 0, milliseconds: 0 };
    metrics.set(stage, { count: previous.count + 1, milliseconds: previous.milliseconds + milliseconds });
  } : undefined;
  startup?.progress('engine');
  await measureValidation(timing, 'browser.metadata.initialize', initializeBrowserMetadata);
  startup?.signal.throwIfAborted();
  const observed = <T extends object>(target: T, label: (method: string, args: unknown[]) => string): T => !timing ? target : new Proxy(target, {
    get(object, key) {
      const value: unknown = Reflect.get(object, key, object);
      if (typeof key !== 'string' || typeof value !== 'function') return value;
      return (...args: unknown[]) => measureValidation(timing, label(key, args), () => Reflect.apply(value, object, args));
    },
  });
  startup?.progress('storage');
  const base = observed(await OpfsFS.open(), (method, args) => {
    const path = typeof args[0] === 'string' ? args[0] : '';
    const family = path.includes('/v2/local-restore/') ? 'restore-controls' : path.includes('/v2/packages/') ? 'packages' : path.includes('/v2/metadata/') ? 'metadata' : 'other';
    return `io.opfs.${family}.${method}`;
  }), locks = navigator.locks ?? null;
  startup?.signal.throwIfAborted();
  startup?.progress('home');
  const raster = policy.nonGs.maxStaticPixels === undefined ? undefined : createRasterResources();
  const rasterDecoders = raster ? createRasterDecoders(policy.nonGs, raster) : undefined;
  const snapshot=()=>publish('snapshot',0);if(timing)document.addEventListener('lociview-timing-snapshot',snapshot);
  const openStorage = async (name: string, create: boolean) => {
    const connection = await openBrowserMetadataStorage(name, create);
    return { ...connection, factory: () => observed(connection.factory(), method => `io.idb.${method}`) };
  };
  const uiState = createValidationUiState();
  const options = { base, timing, decode: rasterDecoders?.png, jpeg: rasterDecoders?.jpeg, photo:rasterDecoders?.photo,mediaDecoders:rasterDecoders?.media, editorSettings: uiState.editorSettings, lazyImages:composition.progressivePresentation, coordinator: ProjectMutationCoordinator.browser(locks), fileLimits: policy.nonGs, filePolicy:composition.filePolicy, packageLocks: locks,
    generations: (id: string) => { const original = `${validationArea}-${id}`, prefix = `${original}-generation-`;
      return { listGenerations: async () => (await browserMetadataDatabaseNames()).filter(name => name.startsWith(prefix)).map(name => name.slice(prefix.length)),
        originalDatabasePresent: () => browserOriginalDatabasePresent(original),
        open: (generation: string | null, create: boolean) => openStorage(generationDatabaseName(original, generation), create) };
    },
    store: new OriginBlobStore(base, { maxBlobBytes: Math.max(policy.nonGs.maxFileBytes,policy.gs.maxFileBytes),
      maxChunkBytes: 16 * 1024 * 1024, maxChunks: 100_000, metadata: validationMetadataLimits }, locks) };
  const storage = (id: string, create: boolean) => openStorage(`${validationArea}-${id}`, create);
  const departure = composition.smoothDisplay ? new AbortController() : undefined;
  const viewportFor = (resident: Parameters<typeof sceneViewportFactory>[0]) =>
    sceneViewportFactory(resident, composition.residency, undefined, composition.smoothDisplay, departure?.signal);
  const mountEditor: MountedEditorFactory = (host, factory, tools, candidate, navigation) => {
    const url = new URL(location.href), id = url.searchParams.get('run');
    if (!id) return composition.mountEditor(host, factory, tools, candidate, navigation);
    return composition.mountEditor(host, factory, tools, candidate, { ...navigation, entrySelection: {
      get last() {
        const hint = history.state?.record;
        return host.mode?.current === 'edit' && hint?.run === id && typeof hint.sceneId === 'string' && typeof hint.captionId === 'string'
          ? { sceneId: hint.sceneId, captionId: hint.captionId } : undefined;
      },
      remember(sceneId, captionId) {
        try {
          const previous = history.state?.record;
          if (host.mode?.current !== 'edit' || (!captionId ? !previous :
              previous?.run === id && previous.sceneId === sceneId && previous.captionId === captionId)) return;
          if (new URL(location.href).searchParams.get('run') === id)
            history.replaceState(captionId ? { record: { run: id, sceneId, captionId } } : null, '');
        } catch { /* An unavailable history hint must not affect editing. */ }
      },
    } });
  };
  const workspace = createValidationWorkspace(document, { ...options,offline:composition.offline,smoothDisplay:!!composition.smoothDisplay,progressivePresentation:composition.progressivePresentation,initialFiles:composition.initialFiles,sampleFiles:composition.sampleFiles,openLegacy:composition.openLegacy,mountEditor,introduction:composition.introduction,lastProject: uiState.lastProject,
    reviewTextureJpeg: rasterDecoders?.reviewTextureJpeg,
    storageEstimate: typeof navigator.storage?.estimate === 'function' ? () => navigator.storage.estimate() : undefined, localSettings: uiState.localSettings,
    list: (reading,onlyRun) => measureValidation(timing, 'catalog.total', () => listValidationProjects(options, storage, composition.progressivePresentation ? reading : undefined,onlyRun)),
    open: (id, initial, mode, workspaceFile, reviewEdit, firstBackup, standaloneWorkspace, reading, importReading) => measureValidation(timing, 'host.open.total', () => openValidationEntry({ ...options, run: id, initial, mode, workspaceFile, reviewEdit, firstBackup, standaloneWorkspace, reading, importReading, openStorage: create => storage(id, create) })),
    renderModelCandidate: async (host, display) => {
      const resident = await prepareReadonlyResidents(display.models, { modelContent: record => host.content.modelContent(record, true), serialTextures: true }, undefined, false, raster, timing);
      return { factory: viewportFor(resident), dispose: () => resident.dispose() };
    },
    renderReview: async view => {
      // Keep a single review GLB under the same texture budget as its editor.
      // The review still owns admission and supplies every original image.
      const sole = view.models.length === 1 ? view.models[0] : undefined;
      const serial = raster && sole?.shape === 'render-glb' && !sole.proxy;
      const resident = await prepareReadonlyResidents(view.models, serial ? { ...view.content, serialTextures: true } : view.content,
        serial ? undefined : (source, signal) => decodeValidationModel(source, signal, raster, view.isReinspectedGlb(source)), false, raster, timing, view.models);
      try {
        const display = view.display(null, null);
        for (const model of view.models) resident.validate(model, display.savedMaterials?.[model.assetId]);
        return { factory: viewportFor(resident), idle:()=>resident.idle(), dispose: () => resident.dispose() };
      } catch (error) { return failedDisplay(resident,error); }
    },
    render: async (host, renderOptions) => {
      // Keep unmeasured browsers on their current saved-texture check, including iOS Safari.
      const client = navigator as Navigator & { userAgentData?: { brands: readonly { brand: string }[] } };
      const returnJpeg = client.userAgentData?.brands.some(({ brand }) => brand === 'Chromium') ? rasterDecoders?.reviewTextureJpeg : undefined;
      const resident = await prepareValidationResidents(host.authority.read().modelVersions!, {
        serialTextures: true,
        modelContent: (record, readOnly, signal) => host.content.modelContent(record, readOnly, signal, signal ? returnJpeg : undefined,
          composition.progressivePresentation ? 'structure' : undefined),
      }, undefined, composition.progressivePresentation, raster, timing);
      try {
        const prepare = async (next: ProjectDisplay) => {
          await resident.prepare(next.modelVersions!);
          for (const scene of Object.values(next.state.scenes)) {
            if (scene.lifecycle.kind !== 'value' || scene.lifecycle.value.state !== 'active') continue;
            const display = projectDisplay(next, scene.id, null, null);
            for (const model of display.models) if (isSavedModel(model)) resident.validate(model, display.savedMaterials?.[model.binding.assetId]);
          }
        };
        const initial=host.authority.read();
        applyInitialStartupDemand(resident, initial, Boolean(raster && composition.progressivePresentation && renderOptions?.initialDisplayVisible !== false));
        const ready=resident.ready.then(()=>{for(const scene of Object.values(initial.state.scenes)){
          if(scene.lifecycle.kind!=='value'||scene.lifecycle.value.state!=='active')continue;
          const display=projectDisplay(initial,scene.id,null,null);for(const model of display.models)if(isSavedModel(model))resident.validate(model,display.savedMaterials?.[model.binding.assetId]);
        }});void ready.catch(()=>{});
        if(!composition.progressivePresentation)await ready;
        const detach = host.setDisplayPreparation(prepare);
        return { factory: viewportFor(resident), ready, idle:async()=>{await resident.idle?.();}, detachPreparation:detach, dispose: () => { detach(); resident.dispose(); } };
      } catch (error) { return failedDisplay(resident,error); }
    },
    selected: (id, mode) => {
      const url = new URL(location.href); url.searchParams.delete('create');
      if (id) url.searchParams.set('run', id); else url.searchParams.delete('run');
      if (id && mode === 'view') url.searchParams.set('access', 'view'); else url.searchParams.delete('access');
      const keep = id && mode !== 'view' && history.state?.record?.run === id;
      history.replaceState(keep ? history.state : null, '', url);
    },
  }, run, new URL(location.href).searchParams.get('access') === 'view' ? 'view' : 'edit');
  const dispose = createValidationBrowserDisposal({departure,detach(){window.removeEventListener('pagehide',dispose);document.removeEventListener('lociview-timing-snapshot',snapshot);},workspace:()=>workspace.dispose(),raster:()=>raster?.dispose()});
  window.addEventListener('pagehide', dispose);
  return { root: workspace.root,ready:workspace.ready, hasChanges: workspace.hasChanges, dispose };
}
