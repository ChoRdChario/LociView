import type { GsResidency,GsViewIntent } from '../viewer/gsDecodeQueue';
import { pointVisibility } from './validationPointCoverage';
import { pickPointAwareCreation } from './viewportPointPicking';
import * as THREE from 'three';
import { createTextureDetail } from './textureDetail';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { defaultPose, fittedPose, placementMatrix, projectBounds, switchProjection, type CameraPose, type RenderDisplay, type EditableDisplay } from './viewportModel';
import { renderOwner, renderPlacement, isReadonlyModel, isSavedModel } from './modelTypes';
import type { PhotoPinTarget, ViewportFactory, ViewportObservation, ViewportPresentationFrame } from './viewportPorts';
import { PROJECT_SCENE_STANDARD_BACKGROUND_HEX, readProjectCamera, readSolidBackground, type SolidBackground } from './viewDisplay';
import type { DisplayCapture } from './displayCapture';
import { pickResidentCreation, pickResidentSurface, type PinSurfaceTarget, type ResidentSurface } from './viewportPicking';
import { createPinGizmo, type ModelPlacementTarget } from './pinGizmo';
import { proposedPlacement } from './modelTransform';
import type { SavedModelResidentPort } from './validationRender';
import { hasBinaryCoverage } from '../viewer/hardChroma';
import { resolvePointPresentation, pointRegistrySnapshot, defaultPointProfile } from '../domain/pointPresentation';
import { createValidationCoverage, coveragePixel } from './validationCoverage';
import type { GsRenderPort,GsFrame } from '../viewer/gsRender';
import type {SmoothComposite,SmoothPresentation,SmoothMesh} from '../viewer/smoothComposite';
import type {TargetLayout} from '../viewer/targetBudget';
import {smoothCoverage} from '../viewer/smoothMaterial';
import { rasterBytes, type RasterLease } from '../viewer/rasterResources';

// Orbit still owns pointer capture, two-finger tracking and motion start/end.
// Only replace rotation after the second touch commits to a vertical drag.
function bindTouchZoom(surface: HTMLElement, orbit: OrbitControls) {
  const listeners = new AbortController(), options = { signal: listeners.signal };
  let tap: { x: number; y: number; time: number } | undefined;
  let contact: { id: number; x: number; y: number; time: number; second: boolean } | undefined;
  let zoom: { x: number; y: number; lastY: number } | undefined;
  const reset = () => {
    if (zoom) orbit.enableRotate = true;
    contact = zoom = undefined;
  };
  surface.addEventListener('pointerdown', event => {
    const previous = tap;
    reset(); tap = undefined;
    if (!orbit.enabled || !orbit.enableZoom || !orbit.enableRotate || event.pointerType !== 'touch' || !event.isPrimary) return;
    const { clientX: x, clientY: y, timeStamp: time } = event;
    const second = !!previous && time - previous.time <= 320 && Math.hypot(x - previous.x, y - previous.y) <= 32;
    contact = { id: event.pointerId, x, y, time, second };
  }, options);
  surface.addEventListener('pointermove', event => {
    if (!contact || contact.id !== event.pointerId) return;
    if (!orbit.enabled) { reset(); return; }
    if (!zoom) {
      const dx = event.clientX - contact.x, dy = event.clientY - contact.y;
      if (Math.hypot(dx, dy) <= 8) {
        if (contact.second) event.stopPropagation();
        return;
      }
      if (!contact.second || Math.abs(dx) >= Math.abs(dy)) { reset(); return; }
      const rect = surface.getBoundingClientRect();
      zoom = { x: contact.x - rect.left - rect.width / 2, y: contact.y - rect.top - rect.height / 2, lastY: contact.y };
      orbit.enableRotate = false;
    }
    // Keep the point on the target plane under the original tap. Scale in
    // CSS pixels so reversing the drag recovers the previous magnification.
    const factor = 2 ** ((event.clientY - zoom.lastY) / 160);
    zoom.lastY = event.clientY;
    if (factor === 1) return;
    orbit.dollyIn(1 / factor);
    orbit.pan(zoom.x * (1 - factor), zoom.y * (1 - factor));
  }, options);
  const finish = (event: PointerEvent) => {
    if (!contact || contact.id !== event.pointerId) return;
    if (event.type === 'pointerup' && !zoom && event.timeStamp - contact.time <= 300 &&
        Math.hypot(event.clientX - contact.x, event.clientY - contact.y) <= 8) {
      tap = { x: contact.x, y: contact.y, time: event.timeStamp };
    }
    reset();
  };
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) surface.addEventListener(type, finish, options);
  return () => { reset(); listeners.abort(); };
}

/** Application viewport. Actual saved residents are required; geometry adapters own any non-file preview. */
export const sceneViewportFactory = (saved: SavedModelResidentPort, residency?: GsResidency, geometry?: (model:RenderDisplay['models'][number],appearance:NonNullable<EditableDisplay['materials']>[string]|undefined)=>ResidentSurface,presentation?:SmoothPresentation, departure?: AbortSignal): ViewportFactory => (canvas, changed, proposePin, proposeModel) => {
  let renderer: THREE.WebGLRenderer | null = null, controls: OrbitControls | null = null;
  let detachTouchZoom: (() => void) | undefined;
  let camera: THREE.PerspectiveCamera | THREE.OrthographicCamera | null = null;
  const scene = new THREE.Scene(), models = new THREE.Group(); scene.add(models); scene.background = new THREE.Color(PROJECT_SCENE_STANDARD_BACKGROUND_HEX);
  const resident = new Map<string, ResidentSurface>();
  const residentKeys = new Map<string,string>();
  const residentModelKeys = new Map<string,string>();
  const residentModelKey = (model: RenderDisplay['models'][number]) => JSON.stringify(model);
  const rendererTextures=new Set<THREE.Texture>();
  const textureLeases = new Map<THREE.Texture, RasterLease>();
  const modelFailures = new Map<string, { key: string; issue: string }>();
  const forgetUnusedTextures = () => {
    if (!saved.rasterResources) return;
    const used = new Set([...resident.values()].flatMap(surface => surface.gpuTextures ?? []));
    // Rebuilding a surface can temporarily leave its template unreferenced.
    // GPU-only sources are retired by that template, never by a material swap.
    for (const texture of [...rendererTextures]) if (!used.has(texture) && !saved.isGpuOnly?.(texture)) texture.dispose();
  };
  let rendererTarget: RasterLease | undefined;
  let detail: ReturnType<typeof createTextureDetail> | undefined;
  let detachUpload: (() => void) | undefined;
  const fileModels=(rows:readonly RenderDisplay['models'][number][])=>rows.flatMap(m=>isReadonlyModel(m)||isSavedModel(m)?[m]:[]);
  const wantedModels = (next: RenderDisplay) => fileModels(saved.demand ? next.models.filter(m => !next.hiddenAssetIds?.includes(renderOwner(m))) : next.models);
  let painted: RenderDisplay | null = null;
  let paintedModelKey: string | undefined;
  let photoWitness: { target: PhotoPinTarget; modelKey: string } | undefined;
  let photoPaused = false;
  let photoRequest: AbortController | undefined;
  const forgetPhoto = () => { photoWitness = undefined; photoRequest?.abort(); photoRequest = undefined; };
  const samePin = (a: PhotoPinTarget, b?: PhotoPinTarget) => a.token === b?.token && a.sceneId === b.sceneId &&
    a.captionId === b.captionId && a.assetId === b.assetId && a.assetFrameId === b.assetFrameId && a.reviewKey === b.reviewKey;
  function photoModel(view: RenderDisplay | null, target: PhotoPinTarget) {
    if (!view || view.materialPreview || view.preview || view.pinEdit || view.modelEdit || view.token !== target.token || view.sceneId !== target.sceneId ||
      view.models.length !== 1 || view.hiddenAssetIds?.includes(target.assetId) || !view.pins.some(p => p.id === target.captionId && p.status === 'normal')) return;
    const model = view.models[0];
    if (view.readOnly && model?.shape === 'render-glb' && !model.proxy && model.assetId === target.assetId && model.key === target.reviewKey) return model;
    if (model?.shape === 'saved-glb' && !model.proxy && model.binding.assetId === target.assetId && model.assetFrame.id === target.assetFrameId) return model;
  }
  const requestModels = (next: RenderDisplay | null, photo?: { representationId: string; signal: AbortSignal }) => {
    if (next && active && !contextLost && !cleanupFailure) { released = false; saved.demand?.(wantedModels(next), photo); }
  };
  const trackTexture = (texture: THREE.Texture) => {
    if (texture instanceof THREE.ExternalTexture) return;
    if (!renderer || !saved.rasterResources) { rendererTextures.add(texture); return; }
    if (rendererTextures.has(texture)) return;
    const image = texture.source.data as { width?: number; height?: number } | null;
    if (!image || !image.width || !image.height || image.width > renderer.capabilities.maxTextureSize || image.height > renderer.capabilities.maxTextureSize)
      throw Error('この端末ではモデルの原寸テクスチャを表示できません。原本と記録は保持しています。');
    const lease = saved.rasterResources.reserve({ cpuBytes: 0, gpuBytes: rasterBytes(image.width, image.height, true) }, 'モデルのテクスチャ');
    textureLeases.set(texture, lease); rendererTextures.add(texture);
    const freed = () => { texture.removeEventListener('dispose', freed); rendererTextures.delete(texture); textureLeases.delete(texture); lease.release(); };
    texture.addEventListener('dispose', freed);
  };
  const loadState=(m:RenderDisplay['models'][number])=>isReadonlyModel(m)||isSavedModel(m)?saved.state?.(m):undefined;
  scene.add(new THREE.HemisphereLight(0xffffff, 0x77736e, 2));
  const light = new THREE.DirectionalLight(0xffffff, 2); light.position.set(3, 5, 4); scene.add(light);
  const poses = new Map<string, CameraPose>();
  const backgrounds = new Map<string, SolidBackground>();
  let background: SolidBackground = { kind: 'solid', colorSrgb: [232 / 255, 230 / 255, 226 / 255] };
  let blockedNext:RenderDisplay|null=null,pendingGsTarget=false,capacityIssue:string|null=null,gsIntent:GsViewIntent|null=null,gsIntentKey='',retryScheduled=false;
  let entryPending = false, notice: string | null = null;
  let pose = defaultPose(), display: RenderDisplay | null = null, modelKey = '', modelStructureKey = '', active = false, disposed = false, applying = false;
  let released = false;
  let issue: string | null = null, contextLost = false, dragging = false, axis: ViewportObservation['axis'] = null, serial = 0, raf = 0;
  let lastObsSerial = -1, lastObsWidth = -1, lastObsHeight = -1, lastObsPose: CameraPose | null = null, lastObsBackground: SolidBackground | null = null;
  let displayObservation = '', lastDisplayObservation = '';
  let lastDrawSerial = -1, overlaySerial = -1, visualDirty = true;
  let semanticRevision = 0, observedSemanticRevision = -1, frameGeneration = 0;
  const presentationListeners = new Set<(frame: ViewportPresentationFrame) => boolean>();
  const projectedScratch = new THREE.Vector3();
  const drawingSizeScratch = new THREE.Vector2();
  const clipMinScratch = new THREE.Vector3(), clipMaxScratch = new THREE.Vector3();
  const clipExtMinScratch = new THREE.Vector3(), clipExtMaxScratch = new THREE.Vector3();
  const clipDeltaScratch = new THREE.Vector3(), clipCenterScratch = new THREE.Vector3();
  function notify(motion?: 'moving' | 'stopped') { semanticRevision++; changed(motion); }
  let poseTimer: ReturnType<typeof setTimeout> | undefined;
  // Live navigation never edits the shared starting view. Remember only a
  // settled view in this viewport, or transfer the live pose on scene exit.
  function rememberPose() {
    clearTimeout(poseTimer);
    if (display && !disposed && !entryPending) poses.set(display.sceneId, pose);
  }
  function cameraMotion(moving: boolean, silent = false) {
    clearTimeout(poseTimer);
    if (disposed) return;
    if (moving) detail?.pause(false);
    else {
      checkMotionFrame();
      poseTimer = setTimeout(rememberPose, 3000);
    }
    const motion = moving ? 'moving' : 'stopped';
    if (silent) changed(motion);
    else notify(motion);
  }
  function projectPosition(position: readonly [number, number, number]) {
    const p = projectedScratch.set(position[0], position[1], position[2]); if (camera) p.project(camera);
    const depthVisible = Boolean(camera && p.z >= -1 && p.z <= 1);
    return { x: (p.x + 1) * width / 2, y: (1 - p.y) * height / 2, depthVisible,
      visible: depthVisible && Math.abs(p.x) <= 1 && Math.abs(p.y) <= 1 };
  }
  // Presentation and synchronous UI reads can observe the same camera many times.
  // Cache only screen coordinates, never picking permissions or renderer resources.
  const lastView = new THREE.Matrix4(), lastProjection = new THREE.Matrix4();
  let projected: { sceneId: string; observation: string; width: number; height: number; pins: ViewportObservation['pins'] } | undefined;
  function projectedPins(): ViewportObservation['pins'] {
    if (!display) return [];
    camera?.updateMatrixWorld(true);
    if (camera && projected && projected.width === width && projected.height === height &&
        projected.sceneId === display.sceneId && projected.observation === displayObservation &&
        lastView.equals(camera.matrixWorldInverse) && lastProjection.equals(camera.projectionMatrix)) return projected.pins;
    const pins = Object.freeze(display.pins.map(pin => Object.freeze({ id: pin.id, ...projectPosition(pin.position) })));
    if (camera) {
      lastView.copy(camera.matrixWorldInverse); lastProjection.copy(camera.projectionMatrix);
      projected = { sceneId: display.sceneId, observation: displayObservation, width, height, pins };
    }
    return pins;
  }
  function presentFrame() {
    if (!presentationListeners.size || !display || !camera) return false;
    const frame: ViewportPresentationFrame = Object.freeze({ display, generation: ++frameGeneration, width, height,
      camera: Object.freeze({ position: Object.freeze([...pose.position]), target: Object.freeze([...pose.target]), up: Object.freeze([...pose.up]) }),
      projection: pose.projection.kind, axis, navigating: !!navigation,
      pins: projectedPins() });
    const beforeSerial=serial, beforeSemantic=semanticRevision;
    let handled = true;
    for (const listener of presentationListeners) { try { if (listener(frame) !== true) handled = false; } catch { handled = false; } }
    return handled && active && !disposed && display===frame.display && frameGeneration===frame.generation && serial===beforeSerial && semanticRevision===beforeSemantic;
  }
  let width = 1, height = 1, rawPixelRatio = 0; let pointDiameterNotice: string | null = null; const pointDiameters = new Map<string, number>();
  function sizeDrawingBuffer(w: number, h: number) {
    if (!renderer) return;
    // Reassigning even identical canvas dimensions clears and reallocates the drawing buffer.
    if (canvas.width === w && canvas.height === h && renderer.getPixelRatio() === 1) {
      const size = renderer.getSize(drawingSizeScratch);
      if (size.x === w && size.y === h) { renderer.setViewport(0, 0, w, h); return; }
    }
    renderer.setDrawingBufferSize(w, h, 1);
  }
  let pickEpoch = 0, textureSwap = false;
  let coverageProbe: ReturnType<typeof createValidationCoverage> | null = null, coverageIssue: string | null = null;
  let gsRender:GsRenderPort|null=null,gsGeneration=0,gsPreparing=false,gsIssue:string|null=null,gsPreparationAbort:AbortController|null=null;
  let gizmo: ReturnType<typeof createPinGizmo<PinSurfaceTarget | ModelPlacementTarget>> | null = null;
  let pinPointerActive = false;
  let navigation:{id:string;kind:'orbit'|'pan';controls:OrbitControls;display:RenderDisplay}|null=null;
  let composite:SmoothComposite|null=null,smoothLayout:TargetLayout|null=null,smoothGeneration=0,smoothPending=false,smoothIssue:string|null=null,smoothPresented=false,waitingBudget=false,refusedAvailable=0,smoothAbort:AbortController|null=null;
  const overlayScene=new THREE.Scene();
  function syncOrbit(manipulating = Boolean(gizmo?.dragging)) {
    if (controls) controls.enabled = !photoPaused && !pinPointerActive && !manipulating && !navigation;
  }
  function endNavigation(id?:string,shouldNotify=true){
    if(!navigation||id!==undefined&&navigation.id!==id)return false;
    observePose(); navigation = null; syncOrbit();
    if (shouldNotify) serial++;
    cameraMotion(false, !shouldNotify);
    return true;
  }
  const mouseNavigation = (event: PointerEvent) => {
    if (!controls || event.pointerType === 'touch' || event.button !== 1) return;
    // Configure before Orbit's down handler. Shift+ROTATE is its screen-space pan.
    controls.mouseButtons.MIDDLE = event.altKey || event.metaKey || (event.ctrlKey && event.shiftKey)
      ? undefined : event.ctrlKey ? THREE.MOUSE.DOLLY : THREE.MOUSE.ROTATE;
    event.preventDefault(); // Do not start the browser's middle-button autoscroll.
  };
  canvas.addEventListener('pointerdown', mouseNavigation, true);
  const errorText = (e: unknown) => e instanceof Error ? e.message : '3D表示を開始できません。';
  const poseTuple = (v: THREE.Vector3): [number, number, number] => [v.x || 0, v.y || 0, v.z || 0];
  function observePose() {
    if (!camera || !controls) return;
    pose = { position: poseTuple(camera.position), target: poseTuple(controls.target),
      up: poseTuple(camera.up), projection: camera instanceof THREE.PerspectiveCamera
        ? { kind: 'perspective', verticalFov: THREE.MathUtils.degToRad(camera.fov) }
        : { kind: 'orthographic', verticalSpan: (camera.top - camera.bottom) / camera.zoom } };
  }
  function cameraChanged() {
    if (applying) return;
    axis = null;
    observePose();
    updateClipping();
    serial++; pickEpoch++;
  }
  function syncFinePan() {
    // OrbitControls suppresses small world-space changes. At close range a
    // single such step can move the model several visible pixels.
    const target = controls?.target;
    if (target && (target.x !== pose.target[0] || target.y !== pose.target[1] || target.z !== pose.target[2])) cameraChanged();
  }
  function useCapture(input: DisplayCapture) {
    const c = readProjectCamera(input.camera), b = readSolidBackground(input.background);
    pose = { position: c.position, target: c.target, up: c.up, projection: c.projection.kind === 'perspective'
      ? { kind: 'perspective', verticalFov: c.projection.verticalFovRadians } : c.projection };
    background = b; axis = null;
  }
  function enterScene() {
    if (!display || !entryPending) return;
    const entry = display.entry;
    notice = entry?.kind === 'blocked' ? entry.reason : null;
    if (entry?.kind === 'ready') useCapture(entry.payload);
    else if (entry?.kind !== 'blocked') {
      pose = poses.get(display.sceneId) ?? (display.bounds ? fittedPose(display.bounds, defaultPose(), width / height) : defaultPose());
      background = backgrounds.get(display.sceneId) ?? { kind: 'solid', colorSrgb: [232 / 255, 230 / 255, 226 / 255] };
    }
    poses.set(display.sceneId, pose); backgrounds.set(display.sceneId, background); entryPending = false; axis = null;
  }
  function forgetComposition() {
    delete canvas.dataset.compositionMode;
    delete canvas.dataset.compositionBytes;
    delete canvas.dataset.renderScale;
  }
  function clearSmooth() {
    if (!presentation) return;
    smoothGeneration++;
    smoothAbort?.abort();
    smoothAbort = null;
    const previous = composite;
    composite = null;
    smoothPending = false;
    smoothLayout = null;
    smoothIssue = null;
    smoothPresented = false;
    waitingBudget = false;
    forgetComposition();
    previous?.dispose();
  }
  const retiring = new Set<Promise<void>>(); let cleanupFailure: unknown;
  function trackRetirement(work: Promise<void>) {
    const owned = work.catch(error => { cleanupFailure ??= error; }).finally(() => retiring.delete(owned)); retiring.add(owned);
  }
  function retireGs(port: GsRenderPort) {
    try { port.dispose(); } catch (error) { cleanupFailure ??= error; throw error; }
    finally { trackRetirement(port.idle?.() ?? Promise.resolve()); }
  }
  function cleanup(steps: readonly (() => void)[]) {
    const errors: unknown[] = []; for (const step of steps) try { step(); } catch (error) { errors.push(error); }
    if (errors.length) { const failure = new AggregateError(errors, '表示資源の解放を確認できません。画面を閉じて開き直してください。'); cleanupFailure ??= failure; throw failure; }
  }
  function clearGs(preserve?:GsViewIntent|null) {
    const oldIntent=gsIntent,previous=gsRender;gsRender=null;
    gsIntent=preserve??null;if(!preserve)gsIntentKey='';
    coverageIssue=null;
    gsGeneration++;gsPreparationAbort?.abort();gsPreparationAbort=null;gsPreparing=false;gsIssue=null;
    for(const surface of resident.values())if(surface.gs){surface.gs.ready=false;surface.gs.issue=null;}
    cleanup([clearSmooth,()=>{if(oldIntent!==preserve)oldIntent?.cancel();},()=>{if(previous)retireGs(previous);}]);
  }
  function clearModels(preserve?:GsViewIntent|null) {
    const surfaces=[...resident.values()],children=[...models.children],owned=new Set<THREE.Object3D>(surfaces.filter(surface=>surface.dispose).map(surface=>surface.asset)),probe=coverageProbe;coverageProbe=null;coverageIssue=null;
    resident.clear();residentKeys.clear();residentModelKeys.clear();modelStructureKey='';
    cleanup([()=>clearGs(preserve),()=>probe?.dispose(),...surfaces.map(surface=>()=>surface.dispose?.()),...children.map(child=>()=>{
      try { if (!owned.has(child)) child.traverse(node => { if (node instanceof THREE.Mesh) cleanup([()=>node.geometry.dispose(),()=>{for(const material of Array.isArray(node.material)?node.material:[node.material])material.dispose();}]); }); }
      finally { models.remove(child); }
    })]);
  }
  // Eviction hints for one settled viewport, never source admission limits.
  function pauseForRecord() {
    const resources = saved.rasterResources;
    if (!renderer || !camera || !controls || !resources || !modelKey || !detail ||
        textureSwap || cleanupFailure || blockedNext || capacityIssue || retiring.size ||
        dragging || navigation || gizmo?.dragging || renderer.getContext().isContextLost()) return 'busy';
    const usage = resources.snapshot();
    // The renderer reserves the whole composition pool. Its lease stays live,
    // but only count the current layout against the pause threshold.
    const targetBytes = (rendererTarget?.intent.gpuBytes ?? 0) - (smoothLayout?.bytes ?? 0);
    const limit = 64 * 1024 * 1024;
    if (usage.closed || (usage.active && !detail.decoding) || usage.queued) return 'busy';
    if (canvas.width * canvas.height > 2_073_600) return 'budget';
    let geometryBytes = 0;
    const seen = new Set<THREE.BufferGeometry>();
    models.traverse(node => {
      if (!(node instanceof THREE.Mesh) || seen.has(node.geometry)) return;
      const geometry: THREE.BufferGeometry = node.geometry;
      seen.add(geometry);
      geometryBytes += geometry.index?.array.byteLength ?? 0;
      for (const attribute of Object.values(geometry.attributes)) geometryBytes += attribute.array.byteLength;
    });
    if (geometryBytes > limit) return 'budget';
    const trim = usage.gpuBytes - targetBytes > limit;
    const ending = detail.pause(trim);
    if (ending) trackRetirement(ending);
    if (resources.snapshot().gpuBytes - targetBytes > limit) return 'budget';
    return trim ? 'overview' : 'kept';
  }
  function matchesPausedPhoto(next: RenderDisplay) {
    if (!photoWitness || !display || !modelKey || !renderer || renderer.getContext().isContextLost()) return false;
    const target = photoWitness.target;
    const model = photoModel(next, target);
    if (!model || next.selectedId !== target.captionId || display.projectFrameId !== next.projectFrameId ||
        loadState(model)?.phase !== 'ready' || residentModelKey(model) !== photoWitness.modelKey) return false;
    const key = (view: RenderDisplay) => JSON.stringify([view.materials, view.savedMaterials, view.bounds,
      view.pins.find(p => p.id === target.captionId)?.position]);
    return key(display) === key(next);
  }
  function retirePhoto() {
    forgetPhoto();
    canvas.dataset.recordView = 'released';
    try { release(); return true; }
    catch (error) { cleanupFailure ??= error; active = false; issue = errorText(error); return false; }
  }
  function release() {
    projected = undefined;
    if (photoPaused) canvas.dataset.recordView = 'released';
    photoPaused = false;
    if (released) return;
    frameGeneration++;
    pickEpoch++;
    pinPointerActive = false;
    const oldGizmo=gizmo,oldControls=controls,oldRenderer=renderer,oldTarget=rendererTarget;
    detachTouchZoom?.(); detachTouchZoom = undefined;
    if (dragging) cameraMotion(false, true);
    observePose();cancelAnimationFrame(raf);raf=0;gizmo=null;controls=null;camera=null;renderer=null;rendererTarget=undefined;modelKey='';dragging=false;modelFailures.clear();
    // Retire demand and surfaces before disposing their renderer. A new
    // renderer obtains fresh images from the checked source.
    detachUpload?.(); detachUpload = undefined;
    textureSwap = false;
    if (detail) { trackRetirement(detail.dispose()); detail = undefined; }
    const textures=[...rendererTextures],leases=[...textureLeases.values()];rendererTextures.clear();textureLeases.clear();
    cleanup([()=>saved.demand?.([]),()=>endNavigation(undefined,false),()=>oldGizmo?.dispose(),()=>oldControls?.dispose(),clearModels,
      ...textures.map(texture=>()=>texture.dispose()),...leases.map(lease=>()=>lease.release()),()=>oldRenderer?.dispose(),()=>oldTarget?.release()]);
    released = true;
  }
  function fail(e: unknown) { painted = null; forgetPhoto(); issue = `3D表示を停止しました。${errorText(e)} 編集内容は保持しています。`;
    try { release(); } catch (cleanup) { active=false;issue+=` ${errorText(cleanup)}`; } serial++; notify(); }
  function buildModels() {
    if (!display || !renderer) return;
    const structure=JSON.stringify([display.sceneId,display.readOnly,display.models.map(m=>[residentModelKey(m),loadState(m)]),display.hiddenAssetIds]);
    const key = JSON.stringify([structure, display.materials, display.savedMaterials]); if (key === modelKey) return;
    pickEpoch++;
    coverageProbe?.dispose();coverageProbe=null;coverageIssue=null;
    const target=new Map<string,string>();
    const pendingGs=saved.gsPending?.(wantedModels(display))??false;
    for(const model of display.models){const id=renderOwner(model),state=loadState(model);
      if (saved.demand && display.hiddenAssetIds?.includes(id)) continue;
      if(state&&state.phase!=='ready'||pendingGs&&model.representation.contentKind==='gaussianSplat'||display.materials?.[id]&&'issue' in display.materials[id]!)continue;
      target.set(id,JSON.stringify([residentModelKey(model),display.materials?.[id],display.savedMaterials?.[id]]));}
    const materialOnly=!!modelKey&&structure===modelStructureKey&&resident.size===target.size&&[...resident].every(([id,surface])=>{
      const model=display!.models.find(m=>renderOwner(m)===id);
      return target.has(id)&&model&&residentModelKeys.get(id)===residentModelKey(model)&&
        !surface.gs&&!surface.points&&!!surface.setMaterialEffects&&!!surface.materialFrameSeen;
    });
    if(!materialOnly)clearSmooth();
    const gsChanged=[...resident].some(([id,surface])=>surface.gs&&target.get(id)!==residentKeys.get(id))||display.models.some(m=>target.has(renderOwner(m))&&!resident.has(renderOwner(m))&&m.representation.contentKind==='gaussianSplat');
    if(gsChanged)clearGs(gsIntent);
    for (const [id, failure] of modelFailures) if (target.get(id) !== failure.key) modelFailures.delete(id);
    for(const [id,surface]of resident)if(target.get(id)!==residentKeys.get(id)){
      const model = display.models.find(m=>renderOwner(m)===id), nextKey = target.get(id);
      if (model && nextKey && surface.setMaterialEffects && residentModelKeys.get(id) === residentModelKey(model)) {
        if (modelFailures.get(id)?.key === nextKey) continue;
        const newlyTracked: THREE.Texture[] = [];
        try {
          surface.setMaterialEffects(display.savedMaterials?.[id] ?? {},textures=>{
            for(const texture of textures)if(!(texture instanceof THREE.ExternalTexture)&&!rendererTextures.has(texture)){trackTexture(texture);newlyTracked.push(texture);}
          });
          residentKeys.set(id,nextKey);
        } catch (error) {
          for(const texture of newlyTracked)texture.dispose();
          modelFailures.set(id,{key:nextKey,issue:`${errorText(error)} 前の見え方を保持しています。`});
        }
        continue;
      }
      surface.asset.removeFromParent();
      if(surface.dispose)surface.dispose();else {surface.asset.removeFromParent();surface.asset.traverse(node=>{if(node instanceof THREE.Mesh){node.geometry.dispose();for(const material of Array.isArray(node.material)?node.material:[node.material])material.dispose();}});}
      resident.delete(id);residentKeys.delete(id);residentModelKeys.delete(id);
    }
    forgetUnusedTextures();
    try {
      for (const model of display.models) {
        const assetId = renderOwner(model), appearance = display.materials?.[assetId];
        if (!target.has(assetId)||resident.has(assetId)||modelFailures.has(assetId)) continue;
        const surface = !isReadonlyModel(model)&&!isSavedModel(model)
          ? geometry ? geometry(model,appearance) : (()=>{throw Error('保存したモデルの表示本体を確認してください。');})()
          : saved.create(model, display.savedMaterials?.[assetId],!!presentation);
        try { for(const texture of surface.gpuTextures??[])trackTexture(texture); } catch (error) {
          surface.dispose?.(); forgetUnusedTextures();
          modelFailures.set(assetId, { key: target.get(assetId)!, issue: errorText(error) }); continue;
        }
        models.add(surface.asset);resident.set(assetId,surface);residentKeys.set(assetId,target.get(assetId)!);
        residentModelKeys.set(assetId,residentModelKey(model));
      }
      for(const model of display.models){const surface=resident.get(renderOwner(model));if(surface)models.add(surface.asset);}
      modelKey = key;modelStructureKey=structure;
    } catch (e) { clearModels(); throw e; }
  }
  function configurePoints() {
    const rawDpr = globalThis.devicePixelRatio || 1;
    const view = smoothLayout??{ cssWidth: width, cssHeight: height, devicePixelRatio: rawDpr, renderScale: Math.min(rawDpr,2)/rawDpr };
    for (const [assetId, surface] of resident) surface.points?.configure(view, pointDiameters.get(assetId) ?? 3);
  }
  function previewModels() {
    if (!display) return;
    for (const model of display.models) {
      const assetId = renderOwner(model), surface = resident.get(assetId); if (!surface) continue;
      surface.asset.visible = !display.hiddenAssetIds?.includes(assetId);
      const edit = display.modelEdit;
      const placement = edit?.target.assetId === assetId
        ? proposedPlacement(renderPlacement(model), edit) : renderPlacement(model);
      surface.asset.matrix.copy(placementMatrix(placement)); surface.asset.updateMatrixWorld(true);
    }
    configurePoints(); updateClipping();
  }
  function installPose() {
    if (!renderer) return;
    endNavigation(undefined,false);
    pickEpoch++;
    const input = canvas.parentElement?.className === 'lv-pin-camera-surface' ? canvas.parentElement : canvas;
    const previousCamera = camera, previousControls = controls, previousGizmo = gizmo, previousBackground = scene.background, previousTouchAction = input.style.touchAction;
    applying = true;
    try {
      const target = new THREE.Vector3(...pose.target), position = new THREE.Vector3(...pose.position);
      const extent = display?.bounds ? new THREE.Vector3(...display.bounds.max).sub(new THREE.Vector3(...display.bounds.min)).length() : 1;
      const center = display?.bounds ? new THREE.Vector3(...display.bounds.min).add(new THREE.Vector3(...display.bounds.max)).multiplyScalar(0.5) : target;
      const distance = position.distanceTo(center), far = Math.max(10, distance + extent * 10);
      if (!Number.isFinite(far)) throw new Error('表示範囲を確認してください。');
      if (pose.projection.kind === 'perspective') camera = new THREE.PerspectiveCamera(THREE.MathUtils.radToDeg(pose.projection.verticalFov), width / height, Math.max(1e-6, far / 1e7), far);
      else { const half = pose.projection.verticalSpan / 2; camera = new THREE.OrthographicCamera(-half * width / height, half * width / height, half, -half, -far, far); }
      camera.position.copy(position); camera.up.set(...pose.up); camera.lookAt(target); camera.updateMatrixWorld(true);
      // Match camera/model updates before the first Point projection or depth pass.
      updateClipping();
      if (![...camera.projectionMatrix.elements, ...camera.matrixWorld.elements].every(Number.isFinite)) throw new Error('表示範囲を確認してください。');
      // Register TransformControls before OrbitControls: handle-down disables orbit
      // before its listener sees that same event (including touch).
      gizmo = !display?.readOnly && (proposePin || proposeModel) ? createPinGizmo<PinSurfaceTarget | ModelPlacementTarget>(canvas, scene, camera, (target, world, manipulation, phase) => {
        if ('kind' in target) return !!proposeModel && !!display?.modelEdit?.enabled &&
          JSON.stringify(target) === JSON.stringify(display.modelEdit.target) && proposeModel(target, world, manipulation);
        const surface = resident.get(target.assetId);
        if (!proposePin || !surface || JSON.stringify(target) !== JSON.stringify(display?.pinEdit?.target) || !display?.pinEdit?.enabled) return false;
        surface.asset.updateMatrixWorld(true);
        const p = surface.asset.worldToLocal(new THREE.Vector3(...world));
        return [p.x, p.y, p.z].every(Number.isFinite) && proposePin(target, [p.x || 0, p.y || 0, p.z || 0], phase);
      }, busy => { syncOrbit(busy); serial++; if (!applying) notify(); }, () => { visualDirty = true; }) : null;
      controls = new OrbitControls(camera, input); controls.enableDamping = false; controls.target.copy(target);
      controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.ROTATE, RIGHT: THREE.MOUSE.PAN };
      controls.addEventListener('start', () => { dragging = true; serial++; cameraMotion(true); });
      controls.addEventListener('end', () => { dragging = false; observePose(); serial++; cameraMotion(false); });
      controls.addEventListener('change', () => {
        try { cameraChanged(); } catch (e) { fail(e); }
      });
      controls.update();
      scene.background = new THREE.Color().setRGB(...background.colorSrgb, THREE.SRGBColorSpace);
      if (dragging) { dragging = false; cameraMotion(false, true); }
      previousControls?.dispose();
      previousGizmo?.dispose(); gizmo?.update(display?.modelEdit ?? display?.pinEdit); syncOrbit();
      // The old OrbitControls.disconnect resets this shared element to auto.
      input.style.touchAction = 'none';
      detachTouchZoom?.();
      detachTouchZoom = bindTouchZoom(input, controls);
    } catch (e) {
      if (controls !== previousControls) controls?.dispose();
      if (gizmo !== previousGizmo) gizmo?.dispose(); gizmo = previousGizmo;
      camera = previousCamera; controls = previousControls; scene.background = previousBackground;
      input.style.touchAction = previousTouchAction;
      throw e;
    } finally { applying = false; }
  }
  function updateClipping() {
    if (!camera || !display?.bounds) return;
    const min = clipMinScratch.set(display.bounds.min[0], display.bounds.min[1], display.bounds.min[2]);
    const max = clipMaxScratch.set(display.bounds.max[0], display.bounds.max[1], display.bounds.max[2]);
    const edit = display.modelEdit, model = edit && display.models.find(m => renderOwner(m) === edit.target.assetId);
    if (edit && model) {
      const bounds = projectBounds(model.representation.logicalBoundsAsset, proposedPlacement(renderPlacement(model), edit));
      min.min(clipExtMinScratch.set(bounds.min[0], bounds.min[1], bounds.min[2]));
      max.max(clipExtMaxScratch.set(bounds.max[0], bounds.max[1], bounds.max[2]));
    }
    const radius = clipDeltaScratch.copy(max).sub(min).length() / 2;
    const distance = camera.position.distanceTo(clipCenterScratch.copy(min).add(max).multiplyScalar(0.5));
    const far = Math.max(10, distance + radius * 4);
    if (!Number.isFinite(far)) throw new Error('表示範囲を確認してください。');
    camera.near = camera instanceof THREE.PerspectiveCamera ? Math.max(1e-6, (distance - radius) / 1000) : -far;
    camera.far = far; camera.updateProjectionMatrix();
  }
  function smoothMeshes():SmoothMesh[]{
    const result:SmoothMesh[]=[];
    for(const surface of resident.values())if(surface.asset.visible)surface.mesh.traverse(object=>{
      if(!(object instanceof THREE.Mesh))return;for(let node:THREE.Object3D|null=object;node;node=node.parent)if(!node.visible)return;
      if((Array.isArray(object.material)?object.material:[object.material]).some(m=>m.visible&&smoothCoverage(m)))result.push({object});
    });return result;
  }
  function hideSmooth<T>(meshes:readonly SmoothMesh[],draw:()=>T):T{
    const previous=new Map<THREE.Material,boolean>();for(const {object}of meshes)for(const m of Array.isArray(object.material)?object.material:[object.material])if(smoothCoverage(m)&&!previous.has(m)){previous.set(m,m.visible);m.visible=false;}
    try{return draw();}finally{for(const [m,visible]of previous)m.visible=visible;}
  }
  function syncSmoothLayout(meshes:readonly SmoothMesh[]){
    if(!renderer||!presentation)return;
    if(!meshes.length||smoothIssue){const hadLayout=!!smoothLayout;smoothPresented=false;if(!meshes.length)clearSmooth();else{composite?.dispose();composite=null;smoothLayout=null;forgetComposition();}
      if(hadLayout){const ratio=Math.min(rawPixelRatio||1,2);sizeDrawingBuffer(Math.max(1,Math.floor(width*ratio+.5)),Math.max(1,Math.floor(height*ratio+.5)));configurePoints();pickEpoch++;}return;}
    if(smoothLayout&&smoothLayout.cssWidth===width&&smoothLayout.cssHeight===height&&smoothLayout.devicePixelRatio===rawPixelRatio)return;
    try{const gl=renderer.getContext(),available=presentation.budget.available+(composite?.leaseBytes??0)+(gsRender?.targetBytes??0);
      const next=presentation.plan(width,height,rawPixelRatio,available,Math.min(renderer.capabilities.maxTextureSize,gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as number));
      if(smoothLayout)clearSmooth();
      smoothLayout=next;sizeDrawingBuffer(next.width,next.height);configurePoints();coverageProbe?.dispose();coverageProbe=null;pickEpoch++;serial++;
    }catch(error){smoothIssue=errorText(error);waitingBudget=true;refusedAvailable=presentation.budget.available;serial++;notify();}
  }
  function rejectComposite(error: unknown, fallback?: () => void) {
    smoothIssue = errorText(error);
    const failed = composite;
    composite = null;
    failed?.dispose();
    forgetComposition();
    smoothPresented = false;
    fallback?.();
    serial++;
    notify();
  }
  function checkMotionFrame() {
    try { composite?.checkMotion?.(); }
    catch (error) { rejectComposite(error); }
  }
  function drawSmooth(meshes:readonly SmoothMesh[],before:()=>void,frame?:GsFrame){
    if(!renderer||!camera||!presentation)return;
    const fallback=()=>hideSmooth(meshes,()=>{if(frame)frame.renderBase();else{before();renderer!.render(scene,camera!);}});
    if(!smoothLayout||smoothIssue){smoothPresented=false;fallback();return;}
    if(!composite&&!smoothPending){smoothPending=true;smoothAbort=new AbortController();const generation=smoothGeneration,current=renderer,layout=smoothLayout;
      void presentation.create(current,presentation.budget,layout,frame,smoothAbort.signal).then(created=>{
        if(disposed||renderer!==current||generation!==smoothGeneration){created.dispose();return;}composite=created;smoothLayout=created.layout;smoothPending=false;smoothAbort=null;serial++;notify();
      },error=>{if(generation!==smoothGeneration||disposed)return;smoothIssue=errorText(error);waitingBudget=smoothIssue.includes('空き容量');refusedAvailable=presentation.budget.available;smoothPending=false;serial++;notify();});
    }
    if(!composite){fallback();return;}
    const helper=gizmo?.helper,wasVisible=helper?.visible;
    try{
      if(helper)helper.visible=false;
      before();
      // A second model may still be uploading on the same GL context.
      const moving = smoothPresented && display?.models.length === 1 &&
        (dragging || !!navigation) && !textureSwap && !wasVisible;
      composite.render(scene,camera,meshes,frame,moving);
      if (!smoothPresented) {
        canvas.dataset.compositionMode=composite.mode;
        canvas.dataset.compositionBytes=String(composite.layout.bytes);canvas.dataset.renderScale=String(smoothLayout.renderScale);
      }
      smoothPresented=true;
    }catch(error){rejectComposite(error, fallback);}
    finally{if(helper)helper.visible=wasVisible!;}
    if(smoothPresented&&helper&&wasVisible){const parent=helper.parent,auto=renderer.autoClear;try{overlayScene.add(helper);renderer.autoClear=false;renderer.clearDepth();renderer.render(overlayScene,camera);}finally{helper.removeFromParent();parent?.add(helper);renderer.autoClear=auto;}}
  }
  function renderFrame() {
    if (!renderer || !camera) return;
    const smooth=presentation?smoothMeshes():[];syncSmoothLayout(smooth);
    const sources: NonNullable<ResidentSurface['gs']>[] = [];
    for (const s of resident.values()) if (s.gs && s.asset.visible) sources.push(s.gs);
    if((import.meta.env.DEV||import.meta.env.MODE==='project-scene-validation'||import.meta.env.MODE==='project-scene-desktop'||import.meta.env.MODE==='project-scene-offline')&&sources.length&&!gsRender&&!gsPreparing&&!gsIssue){gsPreparing=true;const generation=gsGeneration,currentRenderer=renderer,intent=gsIntent,abort=new AbortController();gsPreparationAbort=abort;
      trackRetirement(import('../viewer/gsRender').then(m=>{abort.signal.throwIfAborted();if(generation!==gsGeneration||renderer!==currentRenderer)throw new DOMException('表示準備を取り消しました。','AbortError');
        const invalidate=(visualOnly=false)=>{if(abort.signal.aborted||generation!==gsGeneration)return;pickEpoch++;serial++;
          // Gesture start already disabled capture/picking. Keep draw-owned pin
          // projection current; gesture end publishes a fresh full observation.
          if(!visualOnly||!dragging&&!navigation&&!gizmo?.dragging)notify();};
        return m.createGsRender(currentRenderer,sources,()=>invalidate(),abort.signal,residency,intent??undefined,presentation?.budget,()=>invalidate(true));}).then(port=>{
        if(generation!==gsGeneration||renderer!==currentRenderer){retireGs(port);return;}clearSmooth();gsRender=port;gsPreparing=false;serial++;notify();
      },e=>{if(generation===gsGeneration){gsIssue=errorText(e);gsPreparing=false;for(const source of sources){source.ready=false;source.issue=gsIssue;}serial++;notify();}}));}
    // Upload new projected attributes before Three traverses/uploads geometry, never in onBeforeRender.
    const before=()=>{for (const surface of resident.values()) if (surface.points) { const gl=renderer!.getContext(); surface.points.project(camera!,gsRender?.depthBits??gl.getParameter(gl.DEPTH_BITS) as number); }};
    if(gsRender){try{if(presentation&&smooth.length&&smoothLayout&&!smoothIssue)gsRender.render(scene,camera,before,frame=>drawSmooth(smooth,before,frame));else hideSmooth(smooth,()=>gsRender!.render(scene,camera!,before));}catch(e){gsIssue=errorText(e);clearSmooth();const failed=gsRender;gsRender=null;try{retireGs(failed);}catch(cleanup){gsIssue+=` ${errorText(cleanup)}`;}for(const s of sources){s.ready=false;s.issue=gsIssue;}pickEpoch++;serial++;notify();hideSmooth(smooth,()=>{before();renderer!.render(scene,camera!);});}}
    else if(presentation&&smooth.length)drawSmooth(smooth,before);else{before();renderer.render(scene,camera);}
    textureSwap = false;
    detail?.frame(models, camera, modelKey, dragging || !!navigation);
    if(presentation && canvas.dataset.compositionDocumentBytes!==String(presentation.budget.used))
      canvas.dataset.compositionDocumentBytes=String(presentation.budget.used);
    // New draw owners have acquired their program refs before the old source table retires.
    for(const surface of resident.values())surface.materialFrameSeen?.();
  }
  function draw() {
    if (!active || disposed || !renderer || !camera) return;
    try {
      // Reserve before notification: ready -> host render -> ensure may reenter synchronously.
      raf = requestAnimationFrame(draw);
      // Also runs on idle ticks if the pointer has stopped moving but is still down.
      checkMotionFrame();
      if (!active || disposed || !renderer || !camera) return;
      if (rawPixelRatio !== (globalThis.devicePixelRatio || 1)) ensure();
      if (dragging || navigation) syncFinePan();
      const owner = { display, generation: frameGeneration, renderer, camera, serial };
      const frameChanged = visualDirty || lastDrawSerial !== serial;
      const overlayOnly = !visualDirty && overlaySerial === serial;
      if (frameChanged) {
        // Clear before drawing: decoder/sort callbacks may invalidate this frame.
        visualDirty = false; lastDrawSerial = serial;
        if (!overlayOnly) renderFrame();
      }
      if (serial !== lastObsSerial || width !== lastObsWidth || height !== lastObsHeight || pose !== lastObsPose || background !== lastObsBackground || displayObservation !== lastDisplayObservation) {
        lastObsSerial = serial; lastObsWidth = width; lastObsHeight = height; lastObsPose = pose; lastObsBackground = background; lastDisplayObservation = displayObservation;
        const semanticChange = observedSemanticRevision !== semanticRevision;
        observedSemanticRevision = semanticRevision;
        const current = active && !disposed && !issue && !contextLost && display === owner.display && frameGeneration === owner.generation &&
          renderer === owner.renderer && camera === owner.camera && serial === owner.serial;
        // A resource callback may reenter/update during renderFrame. It must not publish the old frame.
        if (frameChanged && current) {
          painted = owner.display;
          const model = painted?.models.length === 1 ? painted.models[0] : undefined;
          paintedModelKey = (model?.shape === 'saved-glb' || model?.shape === 'render-glb') && !modelFailures.has(renderOwner(model)) &&
            !smoothIssue && !smoothPending && !waitingBudget ? residentModelKeys.get(renderOwner(model)) : undefined;
          if (photoRequest && paintedModelKey === photoWitness?.modelKey && paintedModelKey) {
            photoRequest = undefined; photoWitness = undefined;
          }
        }
        const handled = !semanticChange && frameChanged && !overlayOnly && current && presentFrame();
        if (!handled) changed();
      }
    } catch (e) { fail(e); }
  }
  function admitDisplay(next:RenderDisplay):boolean {
    if(!residency)return true;
    // Mesh/Point may display while GS sources are checked. Unknown GS is never zero demand.
    if(saved.gsPending?.(wantedModels(next))){
      if(gsIntent?.active){blockedNext=next;pendingGsTarget=true;capacityIssue=null;serial++;notify();return false;}
      blockedNext=null;pendingGsTarget=false;capacityIssue=null;return true;}
    const key=JSON.stringify([next.models.map(m=>isReadonlyModel(m)?m.key:m.binding.id),next.materials,next.savedMaterials,next.hiddenAssetIds]);
    if(gsIntent?.active&&gsIntentKey===key){blockedNext=null;pendingGsTarget=false;capacityIssue=null;return true;}
    try {
      const demands=next.models.flatMap(model=>{const id=renderOwner(model),appearance=next.materials?.[id];
        if(next.hiddenAssetIds?.includes(id)||appearance&&'issue' in appearance||!isReadonlyModel(model)&&!isSavedModel(model)||model.representation.contentKind!=='gaussianSplat')return [];
        const demand=saved.gsDemand?.(model);return demand?[demand]:[];});
      const nextIntent=demands.length?residency.admit(demands,gsIntent??undefined):null;
      if(!nextIntent)gsIntent?.cancel();gsIntent=nextIntent;gsIntentKey=key;blockedNext=null;pendingGsTarget=false;capacityIssue=null;return true;
    }catch(error){blockedNext=next;pendingGsTarget=false;capacityIssue=`${errorText(error)} ${display?'前の表示を保持しています。':'原本と記録は保持しています。'}`;serial++;notify();return false;}
  }
  function ensure() {
    if (!active || disposed || issue || !display) return;
    if(!renderer&&!gsIntent?.active){const target=blockedNext??display;if(!admitDisplay(target))return;if(target!==display)viewport.update(target);}
    const rect = canvas.getBoundingClientRect(); if (rect.width <= 0 || rect.height <= 0) return;
    const resized = width !== rect.width || height !== rect.height || rawPixelRatio !== (globalThis.devicePixelRatio || 1); width = rect.width; height = rect.height; rawPixelRatio = globalThis.devicePixelRatio || 1;
    if(resized){frameGeneration++;semanticRevision++;}
    if (resized) pickEpoch++;
    try {
      if (!renderer) {
        released = false;
        if (presentation && saved.rasterResources) rendererTarget = saved.rasterResources.reserve({ cpuBytes: 0,
          gpuBytes: presentation.budget.available + presentation.budget.used + 1 }, '透過表示の資源');
        renderer = new THREE.WebGLRenderer({ canvas, antialias: true }); renderer.outputColorSpace = THREE.SRGBColorSpace;renderer.toneMapping=THREE.NoToneMapping;
        const owner = renderer;
        if (departure) drawingContext = owner.getContext();
        if (saved.rasterResources && saved.bindTextureUpload) {
          detail = createTextureDetail(owner, saved.rasterResources, (swapped, statusChanged) => {
            if (swapped) { pickEpoch++; textureSwap = true; }
            if (statusChanged) { serial++; semanticRevision++; }
            visualDirty = true;
          }, fail);
        }
        detachUpload = saved.bindTextureUpload?.(Object.assign((texture: THREE.Texture) => {
          if (renderer !== owner || owner.getContext().isContextLost()) throw Error('描画環境の復旧後に再試行してください。');
          trackTexture(texture);
          owner.initTexture(texture);
          const gl = owner.getContext();
          if (gl.isContextLost() || gl.getError() !== gl.NO_ERROR)
            throw Error('モデルの原寸画像を転送できません。3D表示を再試行してください。');
        }, detail ? { install: detail.install } : {}));
        if (entryPending) enterScene();
        installPose(); buildModels(); previewModels();
      }
      if (resized || !raf) {
        const ratio = Math.min(globalThis.devicePixelRatio || 1, 2);
        if(presentation)syncSmoothLayout(smoothMeshes());
        if(!smoothLayout)sizeDrawingBuffer(Math.max(1, Math.floor(width * ratio + .5)), Math.max(1, Math.floor(height * ratio + .5)));
        configurePoints();
        if (camera instanceof THREE.PerspectiveCamera) camera.aspect = width / height;
        else if (camera) { const half = (camera.top - camera.bottom) / 2; camera.left = -half * width / height; camera.right = half * width / height; }
        camera?.updateProjectionMatrix(); serial++;
      }
      if (!raf) draw();
    } catch (e) { fail(e); }
  }
  const resize = new ResizeObserver(ensure); resize.observe(canvas);
  const lost = (event: Event) => { if (departing) return; event.preventDefault(); contextLost = true; fail(new Error('描画環境の復旧を待って再試行してください。')); };
  const restored = () => { if (departing) return; contextLost = false; issue = '描画環境が復旧しました。3D表示を再試行してください。'; serial++; notify(); };
  function pickSample(x: number, y: number) {
    if(presentation)renderFrame();
    const ndc = new THREE.Vector2(x * 2 / width - 1, 1 - y * 2 / height);
    let needed = false;
    for (const surface of resident.values()) surface.mesh.traverse(node => {
      if (node instanceof THREE.Mesh && (Array.isArray(node.material) ? node.material : [node.material]).some(m => hasBinaryCoverage(m))) needed = true;
    });
    if (!needed) return { ndc, coverage: undefined };
    if (!renderer || !camera) throw Error('3D表示を確認してください。');
    const pixel = coveragePixel(x, y, width, height, renderer.getDrawingBufferSize(new THREE.Vector2()));
    if (!pixel) return null;
    coverageProbe ??= createValidationCoverage(renderer); coverageIssue = null;
    return { ndc: pixel.ndc, coverage: coverageProbe.begin(camera, pixel, error => { coverageIssue = errorText(error); }) };
  }
  function pointPick(targets: readonly PinSurfaceTarget[], x: number, y: number) {
    if (!renderer || !camera || !display || display.readOnly) return null;
    coverageIssue=null;
    const gs=targets.length===1?resident.get(targets[0]!.assetId):undefined;
    if(gs?.gs){const position=pickResidentSurface(display,targets[0]!,resident,camera,new THREE.Vector2(x*2/width-1,1-y*2/height));if(!position)coverageIssue=gs.interactionIssue??gs.gs.issue;return position?{target:targets[0]!,position}:null;}
    renderFrame();if(!renderer||!camera||!display||display.readOnly)return null;const currentRenderer=renderer,currentCamera=camera,currentDisplay=display;
    return presentedPick(()=>{const drawing = currentRenderer.getDrawingBufferSize(new THREE.Vector2()), dpr = globalThis.devicePixelRatio || 1;
    const view = smoothLayout??{ cssWidth: width, cssHeight: height, devicePixelRatio: dpr, renderScale: Math.min(dpr, 2) / dpr };
    coverageIssue = null;
    const visible=pointVisibility(currentRenderer,currentCamera,resident,width,height,error=>{coverageIssue=errorText(error);});
    const gsOverlap=[...resident.values()].some(s=>s.gs?.ready&&s.asset.visible);
    const checkedVisibility={...visible,point(surface:ResidentSurface,index:number,ndc:THREE.Vector2){
      const proof=visible.point(surface,index,ndc);
      if(gsOverlap&&proof==='visible'){coverageIssue='GSと点の前後関係を確認できません。GSを非表示にして点を選択してください。';return 'unknown' as const;}
      return proof;
    }};
    try { return pickPointAwareCreation(currentDisplay, targets, resident, currentCamera, view, x, y, ndc => {
      const pixel = coveragePixel((ndc.x+1)*width/2, (1-ndc.y)*height/2, width, height, drawing); if (!pixel) throw Error('点の表示位置を確認できません。');
      coverageProbe ??= createValidationCoverage(renderer!);
      return coverageProbe.begin(camera!, pixel, error => { coverageIssue = errorText(error); });
    }, gsRender?.depthBits??currentRenderer.getContext().getParameter(currentRenderer.getContext().DEPTH_BITS) as number,checkedVisibility); } finally { visible.dispose(); }
    });
  }
  function reportPickIssue() { if (coverageIssue) { serial++; notify(); } }
  function presentedPick<T>(action:()=>T):T{return presentation&&!smoothPresented?hideSmooth(smoothMeshes(),action):action();}
  // Workspace shutdown may await file operations. A departing document cannot
  // wait for those before the replacement page starts allocating GPU storage.
  let drawingContext: WebGLRenderingContext | WebGL2RenderingContext | undefined;
  let departing = false;
  const retireDrawing = () => {
    if (disposed || departing) return;
    departing = true;
    active = false;
    forgetPhoto();
    try { release(); }
    catch (error) { cleanupFailure ??= error; }
    // Only a permanently departing document can relinquish its context.
    // visibilitychange may already have disposed the renderer.
    if (canvas.width > 1) canvas.width = 1;
    if (canvas.height > 1) canvas.height = 1;
    const gl = drawingContext;
    drawingContext = undefined;
    try {
      if (gl && !gl.isContextLost()) {
        gl.flush();
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      }
    } catch (error) { cleanupFailure ??= error; }
  };
  departure?.addEventListener('abort', retireDrawing, { once: true });
  canvas.addEventListener('webglcontextlost', lost);
  canvas.addEventListener('webglcontextrestored', restored);
  const unsubscribeTargets=presentation?.budget.subscribe(()=>{if(!waitingBudget||disposed||!active||presentation.budget.available<=refusedAvailable)return;waitingBudget=false;smoothIssue=null;smoothLayout=null;serial++;notify();});
  const unsubscribeAdmission=residency?.subscribe(()=>{if(!blockedNext||disposed||!active||retryScheduled)return;retryScheduled=true;
    queueMicrotask(()=>{retryScheduled=false;if(blockedNext&&!disposed&&active){viewport.update(blockedNext);ensure();}});});
  const isDragging = () => dragging || !!navigation || !!gizmo?.dragging;
  // Markers and record windows are DOM overlays. Reuse only a settled GLB
  // frame. The model key includes geometry, placement, visibility and materials.
  const staticView = (view: RenderDisplay) => !view.readOnly && !view.materialPreview && !view.modelEdit &&
    !view.pinEdit && !view.preview && view.models.length === 1 && view.models[0]?.shape === 'saved-glb';
  const viewport:ReturnType<ViewportFactory>={
    isDragging,
    observePresentation(listener) { if(disposed)return()=>{};presentationListeners.add(listener);return()=>{presentationListeners.delete(listener);}; },
    update(next) {
      if (departing) return;
      if (photoPaused && !matchesPausedPhoto(next) && !retirePhoto()) return;
      requestModels(next);
      if(!admitDisplay(next))return;
      const moving = isDragging();
      if(next!==display){frameGeneration++;semanticRevision++;endNavigation(undefined,false);}
      const sceneChanged = display?.sceneId !== next.sceneId;
      const boundsChanged = JSON.stringify(display?.bounds) !== JSON.stringify(next.bounds);
      const visibilityChanged = JSON.stringify(display?.hiddenAssetIds) !== JSON.stringify(next.hiddenAssetIds);
      if (Boolean(display?.materialPreview) !== Boolean(next.materialPreview)) pickEpoch++;
      if (visibilityChanged) {pickEpoch++;if([...resident.values()].some(s=>s.gs))clearGs(gsIntent);}
      if (sceneChanged && !entryPending) { observePose(); rememberPose(); }
      const previousKey = modelKey;
      const reuse = active && !sceneChanged && !boundsChanged && !visibilityChanged && !visualDirty &&
        !moving && !issue && !contextLost && !textureSwap && !photoRequest && !smoothPending &&
        !waitingBudget && !smoothIssue && paintedModelKey && painted === display && display &&
        staticView(display) && staticView(next) && lastDrawSerial === serial && lastObsSerial === serial;
      const observation = JSON.stringify([next.token, next.pins, next.preview]);
      display = next; displayObservation = observation;
      if (sceneChanged) { entryPending = true; if (renderer) { enterScene(); installPose(); } }
      else if (boundsChanged) { observePose(); installPose(); }
      buildModels();
      if (reuse && modelKey === previousKey && lastDrawSerial === serial) {
        // Still publish the new token and projected pins on the next frame.
        // Any subsequent camera, resource or size invalidation wins.
        overlaySerial = ++serial;
      } else {
        previewModels(); gizmo?.update(next.modelEdit ?? next.pinEdit); serial++;
      }
    },
    async idle() {
      if (cleanupFailure) throw cleanupFailure;
      try { await saved.idle?.(); } catch (error) { cleanupFailure ??= error; throw error; }
      while (retiring.size) await Promise.all([...retiring]); if (cleanupFailure) throw cleanupFailure;
    },
    pointDiameter(assetId) { return pointDiameters.get(assetId) ?? 3; },
    setPointDiameter(assetId, input) { const resolved = resolvePointPresentation(pointRegistrySnapshot, defaultPointProfile, input), diameter = resolved.diameterCssPixels; pointDiameterNotice = resolved.diagnosedDefault ? '点の大きさを既定の3pxに戻しました。' : null;
      if (diameter === (pointDiameters.get(assetId) ?? 3)) return;
      pointDiameters.set(assetId, diameter); configurePoints(); pickEpoch++; serial++; notify(); },
    setActive(next, photo) {
      if (departing) return;
      if (cleanupFailure) {
        if (photoPaused) retirePhoto();
        active = false; issue = errorText(cleanupFailure); return;
      }
      if (photoWitness && !samePin(photoWitness.target, photo)) {
        // Only the hidden, already-paused owner can cross a successful edit.
        // update() still compares the new scene, model, position and materials.
        if (photoPaused && !active && !next && photo?.previousToken === photoWitness.target.token &&
            samePin(photoWitness.target, { ...photo, token: photo.previousToken })) {
          photoWitness.target = photo;
        } else forgetPhoto();
      }
      if (photoRequest && photoWitness && active && next) {
        const model = photoModel(display, photoWitness.target);
        if (!model || display?.selectedId !== photoWitness.target.captionId || residentModelKey(model) !== photoWitness.modelKey) forgetPhoto();
      }
      let inspection: { representationId: string; signal: AbortSignal } | undefined;
      if (active && !next) {
        forgetPhoto();
        canvas.dataset.recordView = photo ? 'changed' : 'released';
        const model = photo && photoModel(painted, photo);
        const modelKey = model && residentModelKeys.get(renderOwner(model));
        const pin = photo && painted?.pins.find(row => row.id === photo.captionId);
        if (photo && modelKey && modelKey === paintedModelKey && pin && projectPosition(pin.position).visible && !issue && !contextLost &&
          !modelFailures.has(photo.assetId) && !smoothIssue && !smoothPending && !waitingBudget) {
          photoWitness = { target: photo, modelKey };
          const decision = display && matchesPausedPhoto(display) ? pauseForRecord() : 'changed';
          canvas.dataset.recordView = decision;
          if (decision === 'kept' || decision === 'overview') {
            photoPaused = true;
            frameGeneration++; pickEpoch++;
            observePose();
            cancelAnimationFrame(raf); raf = 0;
            syncOrbit();
          }
        }
        painted = null;
      } else if (!active && next) {
        if (photoPaused && photoWitness && display && matchesPausedPhoto(display)) {
          photoPaused = false;
          forgetPhoto();
          active = true;
          syncOrbit();
          visualDirty = true;
          ensure();
          return;
        }
        if (photoPaused && !retirePhoto()) return;
        const model = photo?.returning && photoModel(display, photo);
        if (photoWitness && model && display?.selectedId === photo?.captionId && residentModelKey(model) === photoWitness.modelKey) {
          photoRequest = new AbortController();
          inspection = { representationId: model.representation.id, signal: photoRequest.signal };
        } else forgetPhoto();
      }
      const activating=next&&!active,retained=Boolean(next&&active&&renderer&&camera&&!issue);
      active = next;
      if (!next && photoPaused && photoWitness) return;
      if (!next) try { release(); } catch(error) { cleanupFailure??=error;issue=errorText(error);return; }
      requestModels(blockedNext ?? display, inspection);
      if(activating&&blockedNext)viewport.update(blockedNext);
      // Unchanged active state is common after camera/sort observations. Actual
      // size/DPR changes still enter ensure through ResizeObserver/the draw loop.
      if(!retained)ensure();
    },
    setPinPointerActive(next) { pinPointerActive = next; syncOrbit(); },
    cancelTouch() {
      if (disposed) return;
      gizmo?.cancelTouch();
      // Reconnect only on a broken gesture. disconnect clears OrbitControls'
      // private pointer list and document listeners without replacing the pose.
      const input = controls?.domElement;
      if (controls && input instanceof HTMLElement) {
        detachTouchZoom?.();
        controls.connect(input);
        detachTouchZoom = bindTouchZoom(input, controls);
      }
      syncOrbit();
      if (dragging) { dragging = false; observePose(); serial++; cameraMotion(false); }
    },
    copyStill(target) {
      if (!active || disposed || !renderer || !camera || issue || contextLost || isDragging()) return false;
      const context = target.getContext('2d');
      if (!context) return false;
      // WebGL uses a transient drawing buffer. Copy in the same task as the draw.
      renderFrame();
      context.drawImage(canvas, 0, 0, target.width, target.height);
      return !renderer.getContext().isContextLost();
    },
    pick(target, x, y) {
      if (textureSwap || !active || disposed || !renderer || !camera || issue || contextLost || dragging || navigation || gizmo?.dragging || !display || display.readOnly || display.materialPreview) return null;
      try { if ([...resident.values()].some(s => s.points&&s.asset.visible&&s.points.object.visible)) { const hit = pointPick([target], x, y); reportPickIssue(); return coverageIssue ? null : hit?.position ?? null; }
        const sample = pickSample(x, y); if (!sample) return null;
        const current=display,currentCamera=camera;const result = presentedPick(()=>pickResidentSurface(current, target, resident, currentCamera, sample.ndc, sample.coverage)); reportPickIssue(); return coverageIssue ? null : result;
      } catch (error) { coverageIssue = errorText(error); reportPickIssue(); return null; }
    },
    pickCreation(targets, x, y) {
      if (textureSwap || !active || disposed || !renderer || !camera || issue || contextLost || dragging || navigation || gizmo?.dragging || !display || display.readOnly || display.materialPreview) return null;
      try { if ([...resident.values()].some(s => s.points&&s.asset.visible&&s.points.object.visible)) { const hit = pointPick(targets, x, y); reportPickIssue(); return coverageIssue ? null : hit; }
        const sample = pickSample(x, y); if (!sample) return null;
        const current=display,currentCamera=camera;const result = presentedPick(()=>pickResidentCreation(current, targets, resident, currentCamera, sample.ndc, sample.coverage)); reportPickIssue(); return coverageIssue ? null : result;
      } catch (error) { coverageIssue = errorText(error); reportPickIssue(); return null; }
    },
    read() {
      const pins = projectedPins();
      let alphaPicking = false;
      for (const surface of resident.values()) if (surface.asset.visible && surface.dispose) surface.mesh.traverseVisible(node => {
        if (node instanceof THREE.Mesh && (Array.isArray(node.material) ? node.material : [node.material])
          .some(m => m.visible&&!hasBinaryCoverage(m)&&(m.transparent || m.alphaTest > 0 || m.opacity < 1))) alphaPicking = true;
      });
      let failedResident = false;
      const pending=display?.models.flatMap((model,i)=>{if(saved.demand&&display?.hiddenAssetIds?.includes(renderOwner(model)))return[];const state=loadState(model); if (state?.phase === 'failed') failedResident = true;
        const local=modelFailures.get(renderOwner(model)),label=(isReadonlyModel(model)||isSavedModel(model))?saved.label?.(model):undefined;return local?[`${label??`モデル ${i+1}`}: ${local.issue}`]:state&&state.phase!=='ready'?[`${label??`モデル ${i+1}`}: ${state.issue??'読み込み中'}`]:[];})??[];
      const blockedFailures=blockedNext?.models.flatMap((model,i)=>{if(saved.demand&&blockedNext?.hiddenAssetIds?.includes(renderOwner(model)))return[];const state=loadState(model),label=(isReadonlyModel(model)||isSavedModel(model))?saved.label?.(model):undefined;return state?.phase==='failed'?[`${label??`モデル ${i+1}`}: ${state.issue??'モデルを読み込めません。'}`]:[];})??[];
      const materialNotices=[...resident.entries()].flatMap(([id,s])=>{if(!s.asset.visible)return[];const model=display?.models.find(m=>renderOwner(m)===id),label=model&&(isReadonlyModel(model)||isSavedModel(model))?saved.label?.(model):undefined;return(s.materialNotices??[]).map(n=>`${label??'モデル'} / ${n}`);});
      const loading=Boolean(smoothPending||pendingGsTarget&&!blockedFailures.length||!issue&&(!renderer||!camera)||pending.length&&display?.models.some(model=>loadState(model)?.phase==='loading')||gsPreparing||[...resident.values()].some(s=>s.asset.visible&&s.gs&&!s.gs.ready&&(!s.gs.issue||s.gs.preparing||s.gs.issue==='GSの表示を準備しています。')));
      return { token: JSON.stringify([serial, display?.sceneId, display?.projectFrameId, display?.bounds, width, height, pose, background]),
        display: display ?? undefined,
        pickToken: textureSwap || display?.materialPreview ? undefined : String(pickEpoch),
        placementNotice: alphaPicking && !display?.readOnly ? presentation ? '透過の面は位置指定に使えません。座標で調整できます。' : '半透明・切り抜きの面は位置指定に使えません。座標で調整できます。' : null,
        ready: Boolean(active && renderer && camera && !issue&&!capacityIssue&&!pendingGsTarget&&!pending.length), cameraReady:Boolean(active&&renderer&&camera&&controls&&!issue&&!contextLost&&display), loading, issue,retryAvailable:detail?.limited||failedResident||!!blockedFailures.length||!!modelFailures.size||!!capacityIssue||!!gsIssue||!!smoothIssue||[...resident.values()].some(s=>s.gs?.issue!==null&&s.gs?.issue!==undefined&&!s.gs.preparing&&s.gs.issue!=='GSの表示を準備しています。'),
        drawingNotice: smoothPresented ? (smoothLayout && smoothLayout.renderScale < Math.min(1, 2 / (rawPixelRatio || 1))
          ? '透過表示（近似）　3D表示の細かさを自動調整しています。元データと記録は変わりません。'
          : '透過表示（近似）') : null,
        notice: [smoothPending?'透過表示を準備しています。':null,smoothIssue?`${smoothIssue} 透過の面は非表示です。設定と記録は保持しています。`:null,pendingGsTarget&&(blockedFailures.length?'次の表示を準備できません。前の表示と記録は保持しています。':'モデルを準備しています。前の表示を保持しています。'),blockedFailures.join(' / '),pending.join(' / '),capacityIssue, notice, coverageIssue, gsIssue, pointDiameterNotice, ...new Set([...resident.values()].flatMap(s => [s.points?.issue,s.asset.visible && s.gs ? s.gs.issue ?? (!s.gs.ready && !gsIssue ? 'GSの表示を準備しています。' : null) : null].filter(Boolean))),
          detail?.limited && '細部を読み込めませんでした。今の表示で3Dを操作できます。',
          ...new Set(materialNotices),
          ...new Set(display?.pins.flatMap(p => p.notice ? [p.notice] : []) ?? []),
          ...(display?.materialNotices ?? []), ...Object.values(display?.materials ?? {}).flatMap(m => 'issue' in m ? [m.issue] : []),
          ...Object.values(display?.savedMaterials ?? {}).flatMap(rows => Object.values(rows).flatMap(m => 'issue' in m ? [m.issue] : []))].filter(Boolean).join(' ') || null,
        dragging: isDragging(), navigating:!!navigation, camera:{position:[...pose.position],target:[...pose.target],up:[...pose.up]}, manipulating: !!gizmo?.dragging,
        projection: pose.projection.kind, axis, pins, preview: display?.preview ? projectPosition(display.preview) : undefined };
    },
    revealPin(expected, captionId, destination) {
      if (disposed || !active || !renderer || !camera || !controls || issue || contextLost || dragging || navigation || gizmo?.dragging ||
        display !== expected || display.selectedId !== captionId || !(width > 0 && height > 0) ||
        !Number.isFinite(destination.x) || !Number.isFinite(destination.y) || destination.x < 0 || destination.x > width || destination.y < 0 || destination.y > height) return false;
      const pin = display.pins.find(p => p.id === captionId);
      if (!pin) return false;
      camera.updateMatrixWorld(true);
      const position = new THREE.Vector3(...pin.position), projected = position.clone().project(camera);
      if (!Number.isFinite(projected.z) || projected.z < -1 || projected.z > 1) return false;
      // Unproject at the pin's depth so a perspective view keeps its magnification.
      const atDestination = new THREE.Vector3(destination.x / width * 2 - 1, 1 - destination.y / height * 2, projected.z).unproject(camera);
      const translation = position.sub(atDestination);
      if (!translation.toArray().every(Number.isFinite)) return false;
      const previousAxis = axis;
      camera.position.add(translation); controls.target.add(translation); controls.update();
      axis = previousAxis; cameraMotion(false); return true;
    },
    navigateCamera(event){
      if(event.phase==='end')return endNavigation(event.id);
      if(event.phase==='begin'){
        if(disposed||!active||!renderer||!camera||!controls||issue||contextLost||!display||dragging||navigation||gizmo?.dragging)return false;
        navigation={id:event.id,kind:event.kind,controls,display};syncOrbit();serial++;cameraMotion(true);return true;
      }
      const owner=navigation;
      if(!owner||owner.id!==event.id)return false;
      if(disposed||!active||!renderer||!camera||!controls||issue||contextLost||display!==owner.display||controls!==owner.controls||dragging||gizmo?.dragging){endNavigation(event.id);return false;}
      if(!Number.isFinite(event.dx)||!Number.isFinite(event.dy))return false;
      if(owner.kind==='pan')controls.pan(event.dx,event.dy);
      else{controls.rotateLeft(2*Math.PI*event.dx/Math.max(1,height));controls.rotateUp(2*Math.PI*event.dy/Math.max(1,height));}
      if(!presentationListeners.size)notify();return true;
    },
    camera(intent) {
      if (!active || !renderer || issue || !display || dragging || navigation || gizmo?.dragging) throw new Error('3D表示を確認してください。');
      observePose();
      if (intent.kind === 'recall') throw new Error('保存した視点は未接続です。');
      if (intent.kind === 'projection') pose = switchProjection(pose, intent.projection);
      else { if (!display.bounds) throw new Error('表示するモデルがありません。'); pose = fittedPose(display.bounds, pose, width / height, intent.kind === 'axis' ? intent.axis : undefined); }
      axis = intent.kind === 'axis' ? intent.axis : null; installPose(); observePose(); serial++; cameraMotion(false);
    },
    capture() {
      if (!active || !renderer || issue || !display || dragging || navigation || gizmo?.dragging) throw new Error('3D表示を確認してください。');
      return { camera: readProjectCamera({ position: pose.position, target: pose.target, up: pose.up,
        projection: pose.projection.kind === 'perspective' ? { kind: 'perspective', verticalFovRadians: pose.projection.verticalFov } : pose.projection }), background: readSolidBackground(background) };
    },
    setBackground(input, verify) {
      if (!active || disposed || !renderer || !camera || issue || contextLost || !display || dragging || navigation || gizmo?.dragging) throw new Error('3D表示を確認してください。');
      const next = readSolidBackground(input), previous = scene.background, previousValue = background;
      // No camera/Orbit/gizmo replacement, fitting, model I/O or rounded readback.
      scene.background = new THREE.Color().setRGB(...next.colorSrgb, THREE.SRGBColorSpace);
      try {
        renderFrame();
        background = next; // Readable for verification, not yet published to Scene memory/listeners.
        verify?.();
      }
      catch (e) {
        background = previousValue; scene.background = previous;
        try { renderFrame(); } catch (rollbackError) { fail(rollbackError); }
        throw e;
      }
      backgrounds.set(display.sceneId, next); serial++; notify();
    },
    recall(payload) {
      if (!active || !renderer || issue || !display || dragging || navigation || gizmo?.dragging) throw new Error('3D表示を確認してください。');
      const previousPose = pose, previousBackground = background, previousAxis = axis;
      try { useCapture(payload); installPose(); }
      catch (e) { pose = previousPose; background = previousBackground; axis = previousAxis; throw e; }
      poses.set(display.sceneId, pose); backgrounds.set(display.sceneId, background); notice = null; serial++; notify();
    },
    retry() {
      if (detail?.limited && !contextLost && !blockedNext && !smoothIssue && !gsIssue && !modelFailures.size &&
          this.read().ready && ![...resident.values()].some(s => s.gs?.issue)) {
        detail.retry();
        return;
      }
      painted = null; forgetPhoto(); saved.retry?.();
      if (blockedNext) { this.update(blockedNext); ensure(); return; }
      if (contextLost) throw new Error('描画環境の復旧を待って再試行してください。');
      release(); issue = null; requestModels(display); ensure();
    },
    dispose() {
      if (dragging || navigation) changed('stopped');
      clearTimeout(poseTimer); painted = null; forgetPhoto(); disposed = true;presentationListeners.clear();unsubscribeTargets?.();unsubscribeResidents?.();unsubscribeAdmission?.(); try { release(); }
      finally { departure?.removeEventListener('abort', retireDrawing); resize.disconnect(); canvas.removeEventListener('pointerdown', mouseNavigation, true);
      canvas.removeEventListener('webglcontextlost', lost); canvas.removeEventListener('webglcontextrestored', restored); } },
  };
  const unsubscribeResidents=saved.subscribe?.(()=>{if(disposed||!display&&!blockedNext)return;
    if(!active){
      if (photoPaused) retirePhoto();
      modelKey='';serial++;notify();return;
    }
    try{viewport.update(blockedNext??display!);configurePoints();ensure();serial++;notify();}catch(error){fail(error);}});
  return viewport;
};
