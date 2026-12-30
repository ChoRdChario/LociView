import { displayBlobRef } from '../domain/portableMedia';
import { createProjectWorkspace } from '../ui/projectScene/projectWorkspace';
import { localModelEditIssue, type WorkspaceReadingSelection, type ProjectWorkspacePorts, type WorkspaceSurface, type WorkspaceViewport, type WorkspaceViewportState } from '../ui/projectScene/projectWorkspacePorts';
import { projectDisplay, pointInProject, type EditableDisplay } from './viewportModel';
import type { ViewportFactory,ProjectViewport } from './viewportPorts';
import type { createValidationModeHost } from './validationModeHost';
import type { createValidationReceiveControls } from './validationReceiveControls';
import { productSources } from './productSources';
import { readProjectCamera, readSolidBackground } from './viewDisplay';
import { createModelCandidatePreview, modelCandidateDisplay, type ModelCandidateRenderer } from './modelCandidatePreview';
import { createMetadataStartupControls } from './startupControls';
import { chooseStartupScene } from '../scene/resolve';
import { sceneMembers } from '../ui/projectScene/projectRead';
import { value, type Material } from '../scene/types';
import { validateMaterialIntent } from '../domain/materialIntent';
import { materialView } from '../ui/projectScene/materialState';
import { createFailureDetails, failurePresentation } from '../ui/projectScene/storageFeedback';

type Host = ReturnType<typeof createValidationModeHost>;
type Tools = ReturnType<typeof createValidationReceiveControls>;
/** Validation-only adapter. No synthetic Session or string-map writes enter product UI. */
export function createProductWorkspace(document: Document, host: Host, factory: ViewportFactory, tools?: Tools, renderCandidate?: ModelCandidateRenderer,
  navigation?: { captionAutosave?:boolean;utilitiesRoot?:HTMLElement;fileActionsRoot?:HTMLElement;compactFiles?:boolean;smoothDisplay?:boolean;presentation?():{busy:boolean;reason:string}|null;projectNavigationBlocked?():boolean;openProject(): void; resumedLastProject(): boolean; changed(): void; storageEstimate?(): Promise<Readonly<{ usage?: number; quota?: number }>>;localSettings?:{read():string;save(displayName:string):boolean}; entrySelection?: ProjectWorkspacePorts['entrySelection']; initialReading?: WorkspaceReadingSelection; initialSceneId?: string }) {
  const root = document.createElement('section'), mode = document.createElement('button'), status = document.createElement('p');
  root.className = 'lv-project-shell';
  const utilitiesParent=navigation?.utilitiesRoot?.parentElement;
  const fileActionsParent=navigation?.fileActionsRoot?.parentElement;
  mode.type = 'button'; status.setAttribute('role', 'status');
  const fileMenu=tools&&navigation?.compactFiles?document.createElement('details'):undefined;
  const fileClose = document.createElement('button'), fileNotice = document.createElement('p');
  const fileFailureDetails = createFailureDetails(document);
  let outputFailure: Readonly<{ text: string; diagnostic?: string }> | undefined;
  let fileSummary: HTMLElement | undefined;
  const filePanel = document.createElement('section'); filePanel.className = 'lv-file-sheet'; filePanel.setAttribute('aria-label', 'ファイル操作');
  const fileHeader = document.createElement('div'); fileHeader.className='lv-file-sheet-header';fileHeader.append(fileClose);
  const fileContent = document.createElement('div'); fileContent.setAttribute('role', 'tabpanel'); fileContent.id = `lv-file-content-${crypto.randomUUID()}`;
  const fileNavigation=document.createElement('div'); fileNavigation.setAttribute('role','tablist'); fileNavigation.setAttribute('aria-label','ファイルの操作');
  const fileCloseNote=document.createElement('p');fileCloseNote.textContent='入力・確認を完了するか、取り消してください。';
  fileClose.type = 'button'; fileClose.textContent = '閉じる'; fileNotice.setAttribute('role', 'status');
  fileNotice.className = 'lv-operation-status'; fileNotice.id = `${fileContent.id}-notice`;
  if(fileMenu){fileMenu.className='lv-project-files';const summary=document.createElement('summary');fileSummary=summary;summary.textContent='ファイル';
    fileContent.append(tools!.root); fileHeader.append(fileNavigation); filePanel.append(fileHeader,fileCloseNote,fileContent); fileMenu.append(summary,filePanel);
    if (navigation?.fileActionsRoot) filePanel.append(navigation.fileActionsRoot);
    summary.addEventListener('click', event => { if(fileMenu.open && tools!.hasChanges() && !readingOutput()) event.preventDefault();
      else if(!fileMenu.open) { if (core?.dismissDisclosures() === false) event.preventDefault(); else fileOrigin=summary; } });
  }
  let fileOrigin: HTMLElement | undefined;
  const positionFiles = () => {
    if (!fileMenu?.open) return;
    const rect=fileSummary?.getBoundingClientRect?.(), win=document.defaultView;
    if(!rect||!win)return;
    const top=win.innerWidth <= 760 ? 12 : Math.min(rect.bottom+8,Math.max(12,win.innerHeight-180));
    filePanel.style.top=`${top}px`;filePanel.style.maxHeight=`${Math.max(120,win.innerHeight-top-12)}px`;
  };
  document.defaultView?.addEventListener('resize',positionFiles);
  const closeFiles = () => { if (!fileMenu || tools!.hasChanges() && !readingOutput()) return;
    if (tools!.dismissCompletedOutputFeedback()) outputNotice = '';
    else if (!tools!.busy() && tools!.outputFeedback()) outputNotice = tools!.outputFeedback();
    fileMenu.open = false;
    (fileOrigin?.getClientRects?.().length && !(fileOrigin as HTMLButtonElement).disabled ? fileOrigin : fileSummary)?.focus?.({preventScroll:true}); };
  fileClose.addEventListener('click', closeFiles);
  filePanel.addEventListener('keydown', event => { if(event.key==='Escape' && !event.isComposing && !event.defaultPrevented){event.preventDefault();event.stopPropagation();closeFiles();} });
  const fileEntry = (label:string,surface:'save'|'share'|'receive'|'restore',ordinarySave=false) => {
    const b=document.createElement('button'); b.type='button'; b.textContent=label; b.setAttribute('data-lv-edit-only','');
    b.addEventListener('click',()=>{const owner=core;void(async()=>{if(!fileMenu||b.disabled)return;
      if(owner?.inputPending()&&!await owner.flushCaption())return;
      if(disposed||core!==owner||switching||tools!.hasChanges())return;
      if(!fileMenu.open)fileOrigin=b;
      if(!tools!.showSurface(surface))return;
      if(ordinarySave&&!fileMenu.open){
        fileNotice.dataset.compact='true';
        const result=await tools!.requestSave();
        if(disposed||core!==owner||switching||result==='blocked')return;
        if(result==='completed'){
          if(document.activeElement===b&&core&&!core.fileStatus.hidden)core.fileStatus.focus({preventScroll:true});
          return;
        }
      }
      fileNotice.dataset.compact='false';
      if (core?.dismissDisclosures() === false) return;
      if (fileMenu.open) changed();
      else fileMenu.open = true;
      if (b.getAttribute('role') !== 'tab') filePanel.focus?.({preventScroll:true});})().catch(error=>{
        if(!disposed&&core===owner){const failure=failurePresentation(error,'ファイル処理を完了できません。保存済みの内容は保持しています。再試行してください。');outputNotice=failure.message;outputFailure={text:failure.message,diagnostic:failure.diagnostic};fileNotice.dataset.compact='false';changed();}
      });}); return b;
  };
  const saveEntry=fileEntry('ファイルに保存','save',true), shareEntry=fileEntry('共有','share'), receiveEntry=fileEntry('更新を読み込む','receive'), restoreEntry=fileEntry('復元','restore');
  saveEntry.className='lv-workspace-primary'; shareEntry.className='lv-workspace-share';
  filePanel.tabIndex=-1;
  const fileTabs = new Map([['save',fileEntry('保存','save')],['share',fileEntry('共有','share')],['receive',receiveEntry],['restore',restoreEntry]] as const);
  for (const [surface, tab] of fileTabs) {
    tab.setAttribute('role','tab'); tab.id=`${fileContent.id}-${surface}`; tab.setAttribute('aria-controls',fileContent.id); fileNavigation.append(tab);
    tab.addEventListener('keydown', event => {
      if (tab.disabled || event.isComposing || !['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return;
      const tabs=[...fileTabs.values()].filter(item=>!item.hidden&&!item.disabled),at=tabs.indexOf(tab);
      if(at<0)return; event.preventDefault(); const next=event.key==='Home'?0:event.key==='End'?tabs.length-1:(at+(event.key==='ArrowLeft'?tabs.length-1:1))%tabs.length;
      tabs[next]!.focus(); tabs[next]!.click();
    });
  }
  let initialFiles = true;
  let disposed = false, switching = false, core: ReturnType<typeof createProjectWorkspace> | undefined;
  let retirement: Promise<void> | undefined, disposal: Promise<void> | undefined, retiringCore = false;
  let previewOpen=false,mainRuntime:ProjectViewport|undefined;
  let viewportScene = '', refreshPreview: (() => void) | undefined, modeFeedback = '';
  let startup: ReturnType<typeof createMetadataStartupControls> | undefined;
  const read = () => { const p = host.read().provider; if (p?.kind !== 'scene-provider') throw Error('プロジェクトの内容を確認してください。'); return p; };
  const external = () => switching || retiringCore || !!tools?.hasChanges();
  let changeVersion = 0;
  const readingOutput = () => {
    if (disposed || !core || switching || startup?.hasChanges() || navigation?.presentation?.()) return null;
    const output = tools?.readingOutput();
    return output && output.token === read().token ? output : null;
  };
  let outputNotice = '', wasReadingOutput = false;
  const changed = () => {
    changeVersion++;
    if (disposed) return;
    root.setAttribute('data-lv-mode', host.mode!.current);
    root.dataset.layout = fileMenu && core && !startup ? 'workspace' : 'flow';
    const needsFiles = !!host.workspaceOutput.error||!!host.workspaceFiles.error||!!host.workspaceFiles.reviewCopyError||host.backupRestore.pending||host.backupRestore.needsDisplay||!!host.backupRestore.error||
      host.workspaceOutput.jobs.some(job=>['unstarted','incomplete','repair-required'].includes(job.state))||
      [...host.workspaceFiles.jobs,...host.workspaceFiles.reviewCopies].some(job=>['incomplete','input-required','unbound-input','stale','repair-required'].includes(job.state));
    if(initialFiles && fileMenu) {
      initialFiles=false;
      const restore=host.backupRestore.pending||host.backupRestore.needsDisplay||!!host.backupRestore.error;
      const receive=host.workspaceFiles.initialImport||!!host.workspaceFiles.error||!!host.workspaceFiles.reviewCopyError||[...host.workspaceFiles.jobs,...host.workspaceFiles.reviewCopies].some(job=>['incomplete','input-required','unbound-input','stale','repair-required'].includes(job.state));
      if(!tools!.showSurface(host.mode!.current==='view'?'save':restore?'restore':receive?'receive':'save'))initialFiles=true;
      if(needsFiles||host.hasPending())fileMenu.open=true;
    }
    if(fileMenu && host.mode!.current==='view' && tools!.currentSurface()!=='save' && !tools!.hasChanges())tools!.showSurface('save');
    const output = readingOutput(), outputOperation = tools?.readingOutput();
    if (outputOperation) outputNotice = outputOperation.message;
    else if (wasReadingOutput) outputNotice = tools?.outputFeedback() ?? '';
    wasReadingOutput = !!outputOperation;
    const fileFailures=[host.workspaceOutput.error,host.workspaceFiles.error,host.workspaceFiles.reviewCopyError,host.backupRestore.error].filter(Boolean)
      .map(error=>failurePresentation(error,'ファイル処理を完了できません。元のデータは保持しています。「ファイル」から再試行してください。'));
    const notice=outputOperation ? outputOperation.message : needsFiles?['未完了のファイル操作があります。',host.mode!.current==='view'?'編集を開始して「ファイル」から再開してください。':'「ファイル」から再開できます。',...new Set(fileFailures.map(failure=>failure.message))].join(' '):outputNotice;
    if(fileNotice.textContent!==notice)fileNotice.textContent=notice;
    let fileDiagnostic: string | undefined;
    if (!outputOperation) {
      if (needsFiles) fileDiagnostic = [...new Set(fileFailures.map(failure=>failure.diagnostic).filter(Boolean))].join('\n') || undefined;
      else if (outputFailure?.text===outputNotice) fileDiagnostic = outputFailure.diagnostic;
    }
    fileFailureDetails.render(fileDiagnostic);
    if (fileMenu?.open) fileFailureDetails.root.hidden = true;
    if(needsFiles&&!outputOperation&&!tools?.busy())fileNotice.dataset.compact='false';
    fileNotice.hidden=!fileNotice.textContent || !!fileMenu?.open; fileNotice.dataset.busy=String(!!outputOperation);
    fileClose.disabled=!!tools?.hasChanges() && !output;
    fileCloseNote.textContent=output ? '作成中も記録を読めます。' : tools?.closeReason() ?? ''; fileCloseNote.hidden=!fileCloseNote.textContent;
    restoreEntry.hidden=!host.backupRestore.enabled;
    const selectedSurface=tools?.currentSurface(); fileNavigation.hidden=host.mode!.current==='view';
    if (core && tools && fileMenu) {
      const home = fileMenu.open && selectedSurface === 'receive' ? tools.reviewSlot : core.reviewHome;
      if (core.reviewEntry.parentElement !== home) home.append(core.reviewEntry);
    }
    for(const b of [saveEntry,shareEntry,...fileTabs.values()])b.disabled=switching||!!navigation?.presentation?.()||!!core?.inputPending()&&!core.canFlushCaption()||!!tools?.hasChanges()||!!startup?.hasChanges();
    for(const [surface,tab] of fileTabs){tab.setAttribute('aria-selected',String(surface===selectedSurface));tab.tabIndex=surface===selectedSurface?0:-1;if(surface===selectedSurface)fileContent.setAttribute('aria-labelledby',tab.id);}
    if(host.mode!.current==='view'){fileContent.removeAttribute('aria-labelledby');fileContent.setAttribute('aria-label','作成したファイル');}else fileContent.removeAttribute('aria-label');
    tools?.render(); mode.textContent = switching ? '切替中…' : host.mode!.current === 'view' ? '編集する' : '閲覧する';
    mode.title = host.mode!.current === 'view' ? '本文やピンを編集できます。' : '編集ボタンを隠して、3Dと記録を見ます。';
    mode.setAttribute('aria-description', mode.title);
    mode.className=[host.mode!.current==='view'?'lv-workspace-primary':'', switching?'lv-mode-switching':''].filter(Boolean).join(' ');
    mode.setAttribute('aria-busy', String(switching));
    mode.disabled = switching || retiringCore || !!navigation?.presentation?.() || !!core?.inputPending()&&!core.canFlushCaption() || !!startup?.hasChanges() || !!tools?.hasChanges();
    if (core) { core.root.inert = switching || !!startup?.busy(); core.setExternalBusy(!!tools?.busy()); }
    startup?.render();
    retryStartup.hidden = !startup?.recoveryPending(); retryStartup.disabled = switching || !!navigation?.presentation?.() || !!host.authority.readOnly || !!tools?.hasChanges() || !!startup?.busy();
    if (!core) status.textContent = modeFeedback || (retiringCore ? '表示を閉じています。' : host.hasPending() ? '更新が未完了です。元の変更から再試行してください。' : '開始シーンを確認してください。シーンと記録は保持しています。');
    positionFiles();
  };
  const retryStartup = document.createElement('button'); retryStartup.type = 'button'; retryStartup.textContent = '更新を再試行';
  fileMenu?.addEventListener('toggle', () => { if(fileMenu.open && !tools?.readingOutput())outputNotice=''; changed(); });
  retryStartup.setAttribute('data-lv-edit-only', '');
  retryStartup.addEventListener('click', () => { if (!retryStartup.disabled && !disposed) startup?.retry(); });
  root.append(mode, status, retryStartup, fileNotice, fileFailureDetails.root); if (tools) root.append(fileMenu??tools.root);
  const retireCore = () => {
    const previous = core; core = undefined;
    if (!previous) return retirement ?? Promise.resolve();
    retiringCore = true;
    try { retirement = previous.unmount(); } catch (error) { retirement = Promise.reject(error); }
    void retirement.then(() => { retiringCore = false; if (!disposed) { try { render(); } catch(error) { modeFeedback=(error as Error).message;status.textContent=modeFeedback;changed(); } } }, error => {
      if (!disposed) { modeFeedback = (error as Error).message; status.textContent = modeFeedback; changed(); }
    });
    return retirement;
  };
  const mountCore = () => {
    if (disposed || retiringCore || core || startup?.busy() || startup?.recoveryPending() || host.hasPending() || !chooseStartupScene(read().state).sceneId) return;
    const sources = productSources(host, navigation?.smoothDisplay);
    const requireLocalModel = (token: string, input: { sceneId: string; assetId: string; expectedBindingId: string }) => {
      const model = sources.modelDetails(input.sceneId, input.assetId);
      if (!model || model.target.token !== token || model.target.bindingId !== input.expectedBindingId) throw Error('モデルが更新されています。選び直してください。');
      const reason = localModelEditIssue(model.sceneCount, read().semanticProfile === 'map2');
      if (reason) throw Error(reason);
    };
    core = createProjectWorkspace(document, {
    captionAutosave: navigation?.captionAutosave,
    ...sources,
    openProject: navigation?.openProject, projectNavigationBlocked: navigation?.projectNavigationBlocked, resumedLastProject: navigation?.resumedLastProject, storageEstimate: navigation?.storageEstimate,
    entrySelection: navigation?.entrySelection,
    initialReading: navigation?.initialReading,
    initialSceneId: navigation?.initialSceneId,
    localSettings: navigation?.localSettings,
    editorSettings: host.editorSettings,
    disclosureOpening(){if(tools?.hasChanges())return false;if(fileMenu)fileMenu.open=false;return true;},
    createModelPreview: renderCandidate ? () => {
      let token = '', sceneId = '';
      const preview = createModelCandidatePreview(document, renderCandidate, () => !disposed && token === read().token && sceneId === viewportScene,open=>{previewOpen=open;if(open)mainRuntime?.setActive(false);
        else queueMicrotask(()=>{if(!disposed)core?.render();});});
      refreshPreview = preview.render;
      return { root: preview.root, render() { preview.render(); }, dispose() { refreshPreview = undefined; preview.dispose(); },
        show(current, scene, asset, operation, label) { if (current !== read().token || scene !== viewportScene) throw Error('モデルの更新候補を確認してください。'); token = current; sceneId = scene;
          preview.show(label, modelCandidateDisplay(read(), scene, asset, operation, host.limits)); } };
    } : undefined,
    read, presentation: navigation?.presentation, get mode() { return host.mode!.current; }, get readOnly() { return !!host.authority.readOnly || !!navigation?.presentation?.(); }, status: () => host.authority.status!(),
    projectStatus() {
      const current = host.read(), provider = read(), jobs = host.workspaceOutput.jobs;
      const title = provider.inspection.candidates.fields.find(f => f.path.length === 2 && f.path[0] === 'project' && f.path[1] === 'title');
      const candidate = title?.valid && title.candidates.length === 1 ? title.candidates[0]?.value : undefined;
      let verified = false, downloadStarted = false, repairRequired = false, backupCreated = false, backupOutdated = false;
      let backupFileName: string | undefined;
      const lastHandoff = tools?.latestHandoff();
      for (const job of jobs) {
        repairRequired ||= job.state === 'repair-required';
        if (job.purpose !== 'backup') continue;
        const completed = job.state === 'generated' || job.state === 'file-verified';
        const currentToken = job.token === provider.token;
        backupCreated ||= completed;
        backupOutdated ||= completed && (!currentToken || job.stale === true);
        verified ||= currentToken && job.stale === false && job.state === 'file-verified';
        // A same-command row has no stale assertion. Handoff is not verification.
        if (currentToken && job.stale !== true && job.state === 'generated' && tools?.hasHandedOff(job.id)) {
          downloadStarted = true;
          if (job.id === lastHandoff?.id) backupFileName = lastHandoff.name;
        }
      }
      return { title: candidate?.kind === 'value' && typeof candidate.value === 'string' ? candidate.value : null,
        receiveNeedsInput: current.state === 'ready' && !!current.publication && current.source?.token === provider.token &&
          !host.backupRestore.pending && !host.backupRestore.needsDisplay && host.workspaceFiles.jobs.some(job => job.state === 'input-required'),
        resumable: current.state === 'ready' && !!current.publication && current.source?.token === provider.token && !host.hasPending(),
        backupOutdated, backupCreated, backupFileName,
        backup: host.workspaceOutput.error || repairRequired ? 'unavailable' :
          verified ? 'verified' : downloadStarted ? 'download-started' : 'unconfirmed' };
    },
    dispatch: (token, command) => host.dispatch(token, command), retry: async () => host.authority.retry!(),
    addMedia: async (token, input) => host.authority.addMediaFile!(token, input),
    prepareGsProxy: async (token, target, file) => {
      requireLocalModel(token, target);
      return host.authority.prepareGsProxy!(token, read().semanticProfile === 'map2' ? { ...target, scope: 'scene' } : target, file);
    },
    commitGsProxy: async(...a)=>host.authority.commitGsProxy!(...a),
    cancelGsProxy: ()=>host.authority.cancelGsProxy?.(),
    addModel: async (token, input) => host.authority.addModelFile!(token, input),
    modelSelectionNotice: file=>host.content.modelSelectionNotice(file),
    replaceModel: async (token, input) => { requireLocalModel(token, input); return host.authority.replaceModelFile!(token, read().semanticProfile === 'map2' ? { ...input, scope: 'scene' } : input); },
    transformModel: async (token, input) => { requireLocalModel(token, input); return host.authority.transformModel!(token, read().semanticProfile === 'map2' ? { ...input, scope: 'scene' } : input); },
    image: async record => new Blob([await host.content.displayImage(record, true)], { type: displayBlobRef(record).mediaType as string }),
    imageScope: () => host.imageScope(),
    rasterResources: host.content.rasterResources,
    imageDimensions:(bytes,mime)=>host.content.displayDimensions(bytes,mime),
    changed, otherPending: () => external() || !!startup?.hasChanges(), readDuringOutput: () => !!readingOutput(),
    createViewport(canvas, update, propose, proposeModel): WorkspaceViewport {
      let state: WorkspaceViewportState | undefined, closed = false, rendered: EditableDisplay | undefined, pointerHeld = false;
      let renderedInput = '';
      let navigationOwner: { id:string; token:string; scene:string; display:EditableDisplay } | undefined;
      const presentationStops=new Set<()=>void>();
      const runtime = factory(canvas, update, (target, position, phase) => {
        if (!state?.pin || rendered?.materialPreview || state.readOnly || host.authority.readOnly || target.token !== read().token ||
          JSON.stringify(target) !== JSON.stringify(state.pin.target)) return false;
        return propose(target, position, phase);
      }, (target, position, manipulation) => {
        if (!state?.model || rendered?.materialPreview || state.readOnly || host.authority.readOnly || JSON.stringify(state.model.target) !== JSON.stringify(target) || target.token !== read().token) return false;
        return !!proposeModel?.({ target, mode: manipulation?.mode ?? state.model.mode,
          ...(state.model.pivotAsset ? { pivotAsset: state.model.pivotAsset } : {}),
          placement: { translation: position, rotationXYZW: manipulation?.rotationXYZW ?? state.model.placement.rotationXYZW,
            uniformScale: manipulation?.uniformScale ?? state.model.placement.uniformScale } });
      });
      const target = (assetId: string): WorkspaceSurface | null => {
        if (!state || rendered?.materialPreview || state.readOnly || state.token !== read().token) return null;
        const snapshot = host.authority.read(), binding = sceneMembers(snapshot, state.sceneId).bindings.get(assetId);
        const version = binding && snapshot.modelVersions?.find(v => v.assetId === assetId && v.projection.bindingId === binding.bindingId);
        const seen = runtime.read(), display = seen.display;
        if (!state.available || state.visible === false || !seen.ready || seen.issue || rendered !== display || state.hiddenAssetIds?.includes(assetId) || snapshot.state.token !== state.token || !version || version.families.length !== 1 || !display || display.token !== state.token || display.sceneId !== state.sceneId || display.readOnly || !display.models.some(m => m.binding.assetId === assetId && m.binding.id === version.projection.bindingId)) return null;
        const family = version.families[0]!;
        return { token: state.token, sceneId: state.sceneId, assetId, assetFrameId: version.projection.assetFrameId,
          bindingId: version.projection.bindingId, revisionId: version.projection.revisionId,
          representationId: version.closure.representation.id, familyId: family.id, compatibilityId: family.compatibilityId };
      };
      const observation = () => {
        const seen = runtime.read(); let receipt = '';
        try { if (seen.pickToken && !seen.dragging && !seen.manipulating && runtime.capture) receipt = JSON.stringify([seen.pickToken, runtime.capture()]); } catch { /* No receipt, no pick. */ }
        const current = !!state?.available && state.visible !== false && rendered === seen.display && state.token === seen.display?.token && state.sceneId === seen.display.sceneId && state.token === read().token;
        const available = current && seen.ready && !seen.issue;
        const cameraAvailable=current&&(seen.cameraReady??seen.ready)&&!seen.issue;
        const pins = new Map<string, NonNullable<typeof rendered>['pins'][number]>();
        if (available) for (const pin of rendered!.pins) if (!pins.has(pin.id)) pins.set(pin.id, pin);
        return { token: seen.display?.token ?? '', sceneId: seen.display?.sceneId ?? '', pickToken: available ? receipt : '', ready: available,
          dragging: seen.dragging || !!seen.manipulating,navigating:seen.navigating,camera:seen.camera,cameraReady:cameraAvailable,retryAvailable:seen.retryAvailable, pins: available ? seen.pins.filter(p => pins.has(p.id) && Number.isFinite(p.x) && Number.isFinite(p.y)).map(p => {
            const source = pins.get(p.id)!; return { ...p, scale: source.scale ?? 1, color: source.color, status: source.status, notice: source.notice };
          }) : [], issue: seen.issue, notice: seen.notice ?? null, placementNotice: seen.placementNotice, loading: seen.loading,
          drawingNotice: current && !seen.issue ? seen.drawingNotice : null,
          assetIds: available ? seen.display!.models.map(m => m.binding.assetId) : [],
          view: cameraAvailable && !seen.dragging && !seen.manipulating ? { kind: 'ready' as const, token: seen.token, sceneId: state!.sceneId, projectFrameId: read().resources.projectFrameId,
            projection: seen.projection, axis: seen.axis, bounds: { kind: 'value' as const, value: seen.display!.bounds ? 'available' as const : 'empty' as const } } :
            { kind: 'unavailable' as const, token: seen.token, sceneId: state?.sceneId ?? '', projectFrameId: read().resources.projectFrameId, reason: seen.issue ?? '3D表示を確認してください。' } };
      };
      mainRuntime=runtime;
      return {
        observePresentation(listener) {
          let lastGeneration=-1;
          const stop=runtime.observePresentation?.(frame=>{
            const input=state;
            if(closed||!input?.available||input.visible===false||rendered!==frame.display||input.token!==frame.display.token||
              input.sceneId!==frame.display.sceneId||frame.generation<=lastGeneration||!Number.isSafeInteger(frame.generation))return false;
            if(!frame.pins.every(pin=>Number.isFinite(pin.x)&&Number.isFinite(pin.y)))return false;
            const accepted=listener({input,generation:frame.generation,width:frame.width,height:frame.height,camera:frame.camera,
              axis:frame.axis,navigating:frame.navigating,pins:frame.pins});
            if(accepted)lastGeneration=frame.generation;
            return accepted&&state===input&&!closed&&rendered===frame.display;
          });
          if(!stop)return()=>{};
          const unsubscribe=()=>{stop();presentationStops.delete(unsubscribe);};presentationStops.add(unsubscribe);return unsubscribe;
        },
        update(next) {
          if (closed) return; state = next; viewportScene = next.sceneId; refreshPreview?.();
          const snapshot = host.authority.read();
          // Photo handoff eligibility changes when a drag starts. It belongs
          // to setActive only: replacing the display would end the live pan.
          const { photoContext, previousRecordToken, recordEdit, ...displayInput } = next;
          const anchor = photoContext && next.selectedId ? sceneMembers(snapshot, next.sceneId).anchors.get(next.selectedId) : undefined;
          const photo = anchor?.kind === 'value' && anchor.value.kind === 'asset' && next.selectedId &&
            next.available && (!next.readOnly || recordEdit && next.visible === false) &&
            snapshot.state.token === next.token && host.mode?.current === 'edit'
            ? { token: next.token, sceneId: next.sceneId, captionId: next.selectedId, assetId: anchor.value.assetId,
              previousToken: previousRecordToken,
              assetFrameId: anchor.value.assetFrameId, returning: photoContext === 'return' } : undefined;
          const setActive = (active: boolean) => {
            if (photo) runtime.setActive(active, photo);
            else runtime.setActive(active);
          };
          if (previewOpen){runtime.setActive(false);return;}
          if (!next.available || next.visible === false || snapshot.state.token !== next.token) { renderedInput = ''; runtime.setPinPointerActive?.(false); setActive(false); return; }
          // A renderer observation can request another UI render. Identical typed
          // input must retain the exact display and must not start a new renderer
          // revision/notification cycle (which would repeatedly replace controls).
          const input = JSON.stringify(displayInput);
          if (input === renderedInput) {
            runtime.setPinPointerActive?.(pointerHeld || !!next.windowMoving); setActive(true); return;
          }
          const modelEdit = next.model && next.model.target.token === next.token ? { target: next.model.target, position: next.model.placement.translation,
            enabled: !next.readOnly, manipulation: { mode: next.model.mode, rotationXYZW: next.model.placement.rotationXYZW, uniformScale: next.model.placement.uniformScale,
              ...(next.model.pivotAsset ? { pivotAsset: next.model.pivotAsset } : {}) } } : undefined;
          let displaySource = snapshot, materialPreview = false;
          const proposal = next.material;
          if (proposal && !next.readOnly && proposal.token === next.token && proposal.sceneId === next.sceneId && proposal.projectId === snapshot.projectId) {
            try {
              const source = productSources(host,navigation?.smoothDisplay).materials(next.sceneId).source;
              const selection = { assetId: proposal.target.assetId, target: proposal.target, scope: proposal.scope };
              const current = materialView({ source, selection, draft: null, pending: null, mutationBlock: null, feedback: { kind: 'idle' } });
              if (!current.editIssue && current.surface && proposal.recordId === (current.record?.id ?? null)) {
                const intent = validateMaterialIntent(proposal.intent,source.limits,source.semanticProfile);
                if (current.surface.admit(intent) === null) {
                  let recordId = proposal.recordId;
                  if (!recordId) { let serial=0;do { recordId=`__material_preview_${serial++}`; } while(snapshot.resources.materials[recordId]); }
                  const scope = proposal.scope === 'scene' ? { kind: 'scene' as const, sceneId: next.sceneId } : { kind: 'project' as const };
                  // Resolver-only overlay identity: never published as provider, Session input or file evidence.
                  const record: Material = { id: recordId, lifecycle: value({ state: 'active', eventId: 'evt_' + '0'.repeat(32) }), routing: value({ target: proposal.target, scope }), intent: value(intent) };
                  displaySource = { ...snapshot, resources: { ...snapshot.resources, materials: { ...snapshot.resources.materials, [recordId]: record } } };
                  materialPreview = true;
                }
              }
            } catch { /* Invalid/stale drafts keep their field errors and canonical display. */ }
          }
          let display = projectDisplay(displaySource, next.sceneId, next.pinColors, next.selectedId, modelEdit, next.hiddenAssetIds ?? []);
          if (next.pin) {
            const model = display.models.find(m => m.binding.assetId === next.pin!.target.assetId);
            if (model && next.pin.target.token === next.token) {
              const position = pointInProject(next.pin.position, model.binding.assetToProject);
              display = { ...display, preview: position, pinEdit: { target: next.pin.target, position, enabled: !next.readOnly } };
            }
          }
          if (next.comparison?.token === next.token && (!next.comparison.sceneId || next.comparison.sceneId === next.sceneId)) {
            const anchor = next.comparison.anchor;
            if (anchor.kind === 'project' && anchor.projectFrameId === read().resources.projectFrameId) display = { ...display, preview: anchor.positionProject };
            else if (anchor.kind === 'asset') {
              const owner = !next.hiddenAssetIds?.includes(anchor.assetId) && display.models.find(m => m.binding.assetId === anchor.assetId && snapshot.modelVersions?.some(v => v.assetId === anchor.assetId && v.projection.bindingId === m.binding.id && v.projection.assetFrameId === anchor.assetFrameId));
              if (owner) display = { ...display, preview: pointInProject(anchor.positionAsset, owner.binding.assetToProject) };
            }
          }
          if (materialPreview) display = { ...display, materialPreview: true, pinEdit: undefined, modelEdit: undefined };
          rendered = next.readOnly ? { ...display, pinEdit: undefined } : display;
          runtime.update(rendered);
          renderedInput = input;
          runtime.setPinPointerActive?.(pointerHeld || !!next.windowMoving); setActive(true);
        },
        isDragging: () => runtime.isDragging?.() ?? observation().dragging,
        read: observation, target, setPointDiameter: (assetId, diameter) => runtime.setPointDiameter?.(assetId, diameter), pointDiameter: assetId => runtime.pointDiameter?.(assetId) ?? 3,
        revealPin(captionId, destination) {
          return !closed && !!rendered && rendered.token === read().token && runtime.revealPin?.(rendered, captionId, destination) === true;
        },
        reservePointer(active) { pointerHeld = active; if (!closed) runtime.setPinPointerActive?.(active || !!state?.windowMoving); },
        cancelTouch() { if (!closed) runtime.cancelTouch?.(); },
        copyStill(target) { return !closed && !!runtime.copyStill?.(target); },
        pick(x, y, assetId, directCreation = false) {
          if (closed || !state || state.readOnly || host.authority.readOnly || !state.choosing && !directCreation) return null;
          const before = observation();
          if (!before.ready || before.dragging || !before.pickToken || before.token !== read().token) return null;
          const display = runtime.read().display;
          if (!display || display.readOnly) return null;
          const targets = display.models.flatMap(m => {
            const t = target(m.binding.assetId); if(m.shape==='saved-gs'&&!assetId)return []; return t && (!assetId || t.assetId === assetId) ? [t] : [];
          });
          const hit = runtime.pickCreation?.(targets, x, y), after = observation();
          return hit && before.pickToken === after.pickToken && before.token === after.token && read().token === before.token ? hit : null;
        },
        idle: () => runtime.idle?.() ?? Promise.resolve(),
        camera(action) { runtime.camera(action === 'fit' ? { kind: 'fit' } : { kind: 'axis', axis: ({ front: '+z', back: '-z', left: '-x', right: '+x', top: '+y', bottom: '-y' } as const)[action] }); },
        retry() { if (!closed) runtime.retry(); },
        capture() { const payload = runtime.capture?.(); if (!payload) throw Error('現在の表示を記録できません。');
          return { camera: readProjectCamera(payload.camera) as unknown as import('../domain/values').JsonObject, background: readSolidBackground(payload.background) }; },
        recall(payload) { if (!runtime.recall) throw Error('視点を呼び出せません。'); runtime.recall({ camera: readProjectCamera(payload.camera), background: readSolidBackground(payload.background) }); },
        viewCamera: intent => runtime.camera(intent),
        get navigateCamera(){if(!runtime.navigateCamera)return undefined;return(event:Parameters<NonNullable<ProjectViewport['navigateCamera']>>[0])=>{
          if(event.phase==='end'){navigationOwner=undefined;return runtime.navigateCamera?.(event)??false;}
          if(event.phase==='move'){
            const owner=navigationOwner;
            if(!owner||event.id!==owner.id||closed||!state?.available||state.visible===false||pointerHeld||state.windowMoving||
              state.token!==owner.token||state.sceneId!==owner.scene||rendered!==owner.display){
              if(owner)runtime.navigateCamera?.({phase:'end',id:owner.id});navigationOwner=undefined;return false;
            }
            return runtime.navigateCamera?.(event)??false;
          }
          if(closed||!state||pointerHeld||state.windowMoving||state.token!==read().token||!observation().cameraReady||!rendered)return false;
          const accepted=runtime.navigateCamera?.(event)??false;
          if(accepted)navigationOwner={id:event.id,token:state.token,scene:state.sceneId,display:rendered};return accepted;
        };},
        background(input, verify) { if (!runtime.setBackground) throw Error('背景を変更できません。'); runtime.setBackground(input, verify); },
        dispose() { if (!closed) { closed = true;navigationOwner=undefined;for(const stop of [...presentationStops])stop();if(mainRuntime===runtime)mainRuntime=undefined; runtime.setActive(false); runtime.dispose(); } },
      };
    },
    });
    root.append(core.root);
    core.fileStatus.setAttribute('aria-describedby',fileNotice.id);
    core.fileStatus.addEventListener('keydown',event=>{
      if(event.key==='Escape'&&!event.isComposing&&!event.defaultPrevented){event.preventDefault();event.stopPropagation();closeFiles();changed();}
    });
    core.headerActions.append(mode); if(fileMenu)core.headerActions.append(saveEntry,shareEntry,fileMenu);
    if(fileMenu)fileHeader.insertBefore(core.projectNavigation,fileClose);
    if(navigation?.utilitiesRoot)core.utilityArea.append(navigation.utilitiesRoot);
    startup?.dispose(); startup?.root.remove(); startup = undefined; status.textContent = '';
  };
  const ensureStartup = () => {
    if (!chooseStartupScene(read().state).sceneId && !startup) {
      startup = createMetadataStartupControls(document, host, () => undefined, render,
        () => !!navigation?.presentation?.() || external() || !!core?.inputPending()); root.append(startup.root);
    } else if (startup && core && chooseStartupScene(read().state).sceneId && !startup.hasChanges()) {
      const active = read().state.scenes[core.activeScene()]?.lifecycle;
      if (active?.kind !== 'value' || active.value.state !== 'active') { root.append(mode); if(fileMenu)root.append(fileMenu); void retireCore(); }
      else { startup.dispose(); startup.root.remove(); startup = undefined; }
    }
  };
  const render = () => { if (!disposed) { ensureStartup(); mountCore(); const before = changeVersion; core?.render(); if (changeVersion === before) changed(); navigation?.changed(); } };
  ensureStartup();
  mountCore();
  mode.addEventListener('click', () => { void (async () => {
    if (disposed || mode.disabled || startup?.hasChanges() || tools?.hasChanges()) return;
    const owner=core;
    if(owner?.inputPending()&&!await owner.flushCaption())return;
    if(disposed||core!==owner||switching||tools?.hasChanges())return;
    const recovery = host.mode!.current === 'view' && (host.read().state === 'pending' || host.mode!.recoveryAvailable);
    if (host.hasPending() && !recovery) { status.textContent = '更新を再試行してから切り替えてください。'; return; }
    modeFeedback = ''; switching = true; changed();
    try { await host.mode!.change(host.mode!.current === 'view' ? 'edit' : 'view', read().token, render); }
    catch (error) { if (!disposed) { modeFeedback = (error as Error).message; status.textContent = modeFeedback; } }
    finally { switching = false; core?.clearNotice(); render(); }
  })(); });
  const unmount = () => { if (!disposed) { disposed = true; document.defaultView?.removeEventListener('resize',positionFiles); if(navigation?.utilitiesRoot)utilitiesParent?.append(navigation.utilitiesRoot);if(navigation?.fileActionsRoot)fileActionsParent?.append(navigation.fileActionsRoot); startup?.dispose(); retirement = retireCore(); root.remove(); } return retirement ?? Promise.resolve(); };
  changed();
  const interaction = { get interactionPending() { return core?.session.interactionPending || !!startup?.hasChanges(); },
    canFlushCaption: () => !!core?.canFlushCaption() && !switching && !startup?.hasChanges(),
    flushCaption: async () => !switching && !startup?.hasChanges() && !!await core?.flushCaption(),
    get acknowledgment() { return startup?.busy() || startup?.recoveryPending() ? { state: startup.busy() ? 'checking' as const : 'failed' as const } : core?.session.acknowledgment ?? { state: 'idle' as const }; },
    refreshHistory: render };
  return { root, session: interaction, render, hasProjectHeader: () => !!core,
    inputPending: (includePresentation=true) => switching || retiringCore || includePresentation && !!navigation?.presentation?.() || !!core?.inputPending() || !!startup?.hasChanges(),
    hasChanges: (includePresentation=true) => switching || retiringCore || includePresentation && !!navigation?.presentation?.() || host.hasPending() || !!core?.hasChanges() || !!startup?.hasChanges() || !!tools?.hasChanges(), unmount,
    dispose() {
      if (disposal) return disposal;
      let finish!: () => void, fail!: (error: unknown) => void;
      disposal = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
      void disposal.catch(() => {});
      void (async () => {
        const errors: unknown[] = [];
        try { await unmount(); } catch (error) { errors.push(error); }
        try { tools?.dispose(); } catch (error) { errors.push(error); }
        try { await host.dispose(); } catch (error) { errors.push(error); }
        if (errors.length) throw new AggregateError(errors, '画面の終了処理を完了できませんでした。再読み込みしてください。');
      })().then(finish, fail);
      return disposal;
    } };
}
