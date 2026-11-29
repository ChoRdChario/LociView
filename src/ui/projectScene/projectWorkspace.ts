import type { MetadataEdit } from '../../projectMetadata/commands';
import { chooseStartupScene, resolveScene, memberships } from '../../scene/resolve';
import type { Issue } from '../../scene/types';
import { createCaptionListControls } from './captionListControls';
import { createPinCameraSurface } from './pinCameraSurface';
import { captionColorKey, captionListPlanIsCurrent, captionTitle, planCaptionList, type CaptionListContext, type CaptionListItem } from './captionListState';
import { createCaptionDetailControls } from './captionDetailControls';
import { createCaptionIncludeControls } from './captionIncludeControls';
import { captionIncludePlanIsCurrent, newCaptionIncludeMemory, planCaptionInclude, type CaptionIncludeMemory, type CaptionIncludeContext, type CaptionIncludePlan } from './captionIncludeState';
import { acceptCaptionAutosave, beginCaptionDraft, captionApplyIsCurrent, hasCaptionDraft, planCaptionApply, reanchorCaptionAutosave, settleCaptionAutosaveNoops, type CaptionDraft, type CaptionApplyPlan, type CaptionTextPreview, type DetailContext } from './captionDetailState';
import { createCaptionAutosave } from './captionAutosave';
import { createCaptionWindowControls } from './captionWindowControls';
import { createMobilePinCallout, mobilePinIssue } from './mobilePinCallout';
import { captionWindowPlanIsCurrent, captionWindowView, newCaptionWindowMemory, planCaptionWindow, type CaptionWindowMemory, type CaptionWindowPlan } from './captionWindowState';
import { createMediaViewer } from './mediaPreview';
import { createMediaResidencyGate } from './mediaPreviewResources';
import {createFailureDetails,failurePresentation} from './storageFeedback';
import type { SceneUiMemory } from './navigationState';
import { fieldValue, projectAttachments, projectCaptions, projectCaptionSceneCount, projectCaptionInventory, projectModels, projectIdentity, sceneMembers } from './projectRead';
import { surfaceAnchor, type ProjectWorkspacePorts, type WorkspaceFileInteraction, type WorkspacePinProposal, type WorkspaceSurface, type WorkspaceViewportState, type WorkspaceViewportPresentation, type Point3 } from './projectWorkspacePorts';
import { createProjectModels } from './projectModels';
import { createProjectPinScale } from './projectPinScale';
import { createProjectViews } from './projectViews';
import { createProjectMaterials } from './projectMaterials';
import { createProjectMedia } from './projectMedia';
import { createProjectRecovery } from './projectRecovery';
import { createProjectOrganization } from './projectOrganization';
import type { WorkspaceRecoveryGroup } from './projectWorkspacePorts';
import type { ProjectTask, ProjectPanel, ProjectPanelHost, ProjectModelPanel } from './projectPanel';
import { contextHelp, mountContextHelp } from './contextHelp';
import { editOnly, displayMode } from './modePresentation';
import { createCameraGizmo } from './cameraGizmo';

const id = (prefix: string) => `${prefix}_${crypto.randomUUID().replaceAll('-', '')}`;
const emptyMemory = (): SceneUiMemory => ({ selectedCaptionId: null, search: '', listScrollTop: 0, pinColors: null, ownerFilter: { kind: 'all' } });
const sameTarget = (a: WorkspaceSurface, b: WorkspaceSurface) => JSON.stringify(a) === JSON.stringify(b);
const colorBytes = (hex: string) => hex.slice(1).match(/../g)!.map(n => parseInt(n, 16) / 255);
type PinAction = { kind: 'add' | 'move' | 'reparent' | 'place'; token: string; sceneId: string; captionId: string | null; assetId?: string; color?: string };
type SceneEdit = { kind: 'create' | 'rename' | 'default'; token: string; sceneId: string; name: string; composing: boolean };

/** Product composition: provider reads and typed commands; owns no storage or fixture adapter. */
export function createProjectWorkspace(document: Document, ports: ProjectWorkspacePorts) {
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '') => { const node = document.createElement(tag); node.textContent = text; return node; };
  const button = (text: string, action: (event: MouseEvent) => void) => { const b = make('button', text); b.type = 'button'; b.addEventListener('click', event => { if (!b.disabled && !disposed) action(event); }); return b; };
  const root = make('main'); root.className = 'lv-project-workspace';
  const stopHelp = mountContextHelp(document, root);
  const header = make('header'), introduction = make('p', 'LociViewは3Dモデルと記録を編集できるアプリです。');
  const headerActions = make('div'); headerActions.className = 'lv-workspace-actions';
  const projectTitle = make('h1'), resumeStatus = make('p'), fileStatus = make('p'), help = make('details');
  projectTitle.setAttribute('aria-label', 'プロジェクト名'); resumeStatus.setAttribute('aria-label', '再開データの状態');
  fileStatus.tabIndex = -1;
  const fileStateText = make('span'), fileNameText = make('span');
  fileNameText.className = 'lv-save-filename'; fileNameText.hidden = true; fileStatus.append(fileStateText, fileNameText);
  help.setAttribute('aria-label', 'ヘルプ'); help.append(make('summary', 'ヘルプ'), introduction);
  for (const [title, text] of [
    ['はじめる', 'ピンや一覧の記録を選ぶと、本文と写真を読めます。'],
    ['記録する', '「新規ピンを追加」で場所を選び、矢印で調整して「ここに記録を作る」で確定します。表面が見つからない場合はモデルの原点から調整できます。'],
    ['保存と共有', 'ブラウザのデータを削除すると、再開データも失われます。「ファイルに保存」でバックアップを作れます。「共有」では全体か一部を選んで書き出せます。更新ファイルは同じプロジェクトへ取り込めます。保存先のファイルは、必要に応じてファイル欄から照合できます。'],
    ['困ったとき', '更新に失敗したら入力を保持したまま「更新を再試行」を選択します。競合は「状態を確認」から残す内容を選択します。3D表示だけに問題がある場合は「3D表示を再試行」を選択してください。'],
  ]) help.append(make('h3', title), make('p', text));
  const storageHelp = make('details'), storageStatus = make('p'); let storageChecking = false, storageEpoch = 0;
  let storageFailure:{diagnostic:string|undefined;text:string;details?:string}|undefined;
  function failureMessage(state=ports.status()): string {
    if (storageFailure && storageFailure.diagnostic===state.error) return storageFailure.text;
    if (!state.error) return '';
    return failurePresentation(state.error,'変更を保存できません。入力を保持しています。再試行してください。').message;
  }
  storageHelp.setAttribute('aria-label', 'このサイトの保存容量'); storageStatus.setAttribute('role', 'status');
  const storageCheck = button('保存容量を確認', () => { void queryStorage(); });
  storageHelp.append(make('summary', 'このサイトの保存容量'),
    contextHelp(document, 'このサイト全体の推定値です。プロジェクト単独の容量や端末の空き容量を示すものではありません。保存できるかは実際の保存結果で確認してください。', [storageCheck]), storageCheck, storageStatus);
  help.append(storageHelp);
  const operationFailureDetails = createFailureDetails(document); help.append(operationFailureDetails.root);
  async function queryStorage() {
    if (disposed || storageChecking) return;
    const epoch = ++storageEpoch; storageChecking = true; storageCheck.disabled = true; storageStatus.textContent = '保存容量を確認しています。';
    try {
      const estimate = await ports.storageEstimate?.(); if (disposed || epoch !== storageEpoch) return;
      const finite = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
      const usage = finite(estimate?.usage), quota = finite(estimate?.quota);
      const bytes = (n: number | null) => {
        if (n === null) return '不明';
        const units = ['B', 'KB', 'MB', 'GB', 'TB']; let unit = 0;
        while (n >= 1000 && unit < units.length - 1) { n /= 1000; unit++; }
        return `${n.toLocaleString('ja-JP', { maximumFractionDigits: 1 })} ${units[unit]}`;
      };
      storageStatus.textContent = usage === null && quota === null ? 'この環境では保存容量の目安を確認できません。' :
        `使用量の目安：${bytes(usage)}。保存上限の目安：${bytes(quota)}。`;
    } catch { if (!disposed && epoch === storageEpoch) storageStatus.textContent = '保存容量を確認できませんでした。もう一度確認できます。'; }
    finally { if (!disposed && epoch === storageEpoch) { storageChecking = false; storageCheck.disabled = false; } }
  }
  const identity = make('div'); identity.className = 'lv-project-identity';
  const saveSummary = make('div'), browserState = make('div'), savedFileState = make('div');
  saveSummary.className = 'lv-save-summary'; saveSummary.setAttribute('role', 'group'); saveSummary.setAttribute('aria-label', '保存状況');
  browserState.className = savedFileState.className = 'lv-save-state';
  const browserLabel = make('span', 'ブラウザ内'), fileLabel = make('span', 'バックアップ');
  browserLabel.className = fileLabel.className = 'lv-save-location';
  browserState.append(browserLabel, resumeStatus); savedFileState.append(fileLabel, fileStatus);
  saveSummary.append(browserState, savedFileState); identity.append(projectTitle, saveSummary);
  const headerTools = make('div'); headerTools.className = 'lv-header-tools'; headerTools.append(headerActions, help); header.append(identity, headerTools);
  const resumeNotice = make('p'); resumeNotice.setAttribute('role', 'status');
  const otherProject = button('プロジェクトを選ぶ', () => {
    const open = () => { if (!disposed && !busy && !dirty() && !ports.otherPending() && !ports.projectNavigationBlocked?.()) ports.openProject?.(); };
    if (needsCaptionFlush()) void afterCaptionFlush(open); else open();
  });
  help.append(resumeNotice, otherProject);
  const status = make('p'); status.setAttribute('role', 'status'); status.className = 'lv-operation-status';
  const retry = button('更新を再試行', () => { void runRetry(); }); header.append(status, retry);
  const revise = button('入力を修正する', () => {
    if (busy || ports.status().kind !== 'idle') return;
    const tagTarget = pending?.owner === 'tag' ? organization?.tagDraftTarget() : undefined;
    pending = null; autosave?.clearFailure(); feedback = '';
    if (tagTarget && organization) {
      if (locationCaptions.some(item => item.id === tagTarget)) selectCaption(tagTarget, { openWindow: false });
      task = 'captions'; captionSurface = 'detail'; compactSurface = 'panel'; organization.tagsRoot.open = true;
      render(); organization.focusTagDraft();
    } else render();
  }); header.append(revise);
  const body = make('div'); body.className = 'lv-project-body';
  const compactNavigation = make('nav'); compactNavigation.className = 'lv-compact-navigation'; compactNavigation.setAttribute('aria-label', '表示領域');
  let compactSurface: 'stage' | 'panel' = 'panel', captionSurface: 'list' | 'detail' = 'list';
  const mobileLayout = document.defaultView?.matchMedia?.('(pointer: coarse) and (max-width: 760px), (pointer: coarse) and (max-width: 950px) and (max-height: 480px)');
  const compactLayout = () => !!mobileLayout?.matches || !!document.defaultView?.matchMedia?.('(max-width: 760px)').matches;
  const inlinePreview = () => compactLayout() && compactSurface === 'panel' && (task === 'materials' || task === 'models');
  const stageVisible = () => compactSurface === 'stage' || !compactLayout() || inlinePreview();
  const showStage = button('3D', () => { if(!viewBlocked()){cancelPinReturn(); compactSurface = 'stage'; render();} });
  compactNavigation.append(showStage);
  const stage = make('section'), canvas = make('canvas'), markers = make('div');
  stage.className = 'lv-project-stage'; canvas.setAttribute('aria-label', '3Dモデルの表示'); canvas.tabIndex = 0;
  const viewportStatus = make('p'); viewportStatus.setAttribute('role', 'status'); viewportStatus.className = 'lv-project-viewport-status';
  const retryViewport = button('3D表示を再試行', () => viewAction(() => viewport.retry()));
  const stageDisplay = make('div'); stageDisplay.className = 'lv-stage-display';
  const searchRecords = button('記録を検索', () => {
    const tab = tabButtons.get('captions'); if (!tab || tab.disabled || composingInput()) return;
    tab.click();
    if (task === 'captions' && (!compactLayout() || compactSurface === 'panel')) {
      captionSurface = 'list'; render(); list.focusSearch();
    }
  });
  searchRecords.className = 'lv-stage-search';
  markers.className = 'lv-project-markers';
  const cameraSurface = createPinCameraSurface(document, canvas, searchRecords, markers, stageDisplay, () => {
    invalidateGesture();
    return !disposed && (!(busy || pending) || !!autosave?.saving) && !windowMoving && !ports.otherPending() && !composingInput() && !choosing;
  }, activateMarker);
  stageDisplay.append(cameraSurface);
  const markerById = new Map<string, HTMLButtonElement>(), markerNodes = new Set<HTMLButtonElement>();
  const viewportTools = make('section'); viewportTools.className = 'lv-project-viewport-tools'; viewportTools.setAttribute('aria-label', '3D表示の操作');
  const viewportFailureDetails = createFailureDetails(document);
  viewportTools.append(viewportStatus, retryViewport, viewportFailureDetails.root);
  const mediaWork = createMediaResidencyGate(document, render, () => viewport.idle?.() ?? Promise.resolve(), () => !disposed);
  const mediaViewer = createMediaViewer(document, ports.rasterResources,ports.imageDimensions, mediaWork.acquire);
  let retirement: Promise<void> | undefined;
  const sidebar = make('aside'); sidebar.setAttribute('aria-label', '作業パネル');
  const retainedEdit = make('section'), retainedNote = make('p'); retainedEdit.className = 'lv-retained-edit';
  let retainedOwner: ProjectTask = 'captions';
  const returnToEdit = button('編集に戻る', () => { if(retainedOwner==='views')cameraPositions.open=true;else task = retainedOwner;
    const settingsOwner=organization?.inputOwner()==='settings';
    const organizationCaption=retainedOwner==='captions'&&organization?.hasChanges()&&organization.inputOwner()==='caption';
    if(retainedOwner==='captions' && !settingsOwner)captionSurface=sceneEdit || organization?.inputOwner()==='scene' ? 'list' : 'detail';
    if(sceneEdit || organization?.inputOwner()==='scene')sceneManagement.open=true;
    if(organization?.inputOwner()==='settings') organization.settingsRoot.open=true;
    if(organization?.hasChanges()&&organization.inputOwner()==='caption')organization.tagsRoot.open=true;
    compactSurface = retainedOwner==='views'?'stage':'panel'; render();
    const target=settingsOwner ? organization!.settingsRoot : organizationCaption ? organization!.tagsRoot : retainedOwner==='captions' ? sceneEdit || organization?.inputOwner()==='scene' ? sceneArea : detailHeading : panels.get(retainedOwner)!.root;
    if (retainedOwner === 'captions' && pinScale?.hasChanges()) pinScale.reveal();
    else { target.tabIndex=-1;target.focus?.({preventScroll:false}); } });
  retainedEdit.append(retainedNote, returnToEdit);
  const taskTabs = make('div'), captionPanel = make('section'); taskTabs.setAttribute('role', 'tablist'); taskTabs.setAttribute('aria-label', '作業');
  let taskTabsInNavigation = false;
  const panels = new Map<ProjectTask, ProjectPanel>(); let task: ProjectTask = 'captions', models: ProjectModelPanel | undefined, mediaManager: ReturnType<typeof createProjectMedia> | undefined;
  let pinScale: ReturnType<typeof createProjectPinScale> | undefined;
  const sceneArea = make('section'), sceneChoiceLabel = make('label', 'シーン'), sceneChoice = make('select');
  const sceneOptions = new Map<string, HTMLOptionElement>();
  sceneArea.setAttribute('aria-label', 'シーン'); sceneChoice.setAttribute('aria-label', 'シーン');
  sceneChoiceLabel.className = 'lv-scene-choice'; sceneChoiceLabel.append(sceneChoice); sceneArea.append(sceneChoiceLabel);
  sceneChoice.addEventListener('change', () => {
    const target = sceneChoice.value;
    // A failed save must not leave the control claiming a different Scene.
    sceneChoice.value = sceneId;
    if (disposed || sceneChoice.disabled || target === sceneId) return;
    const change = () => {
      if (disposed || dirty() || busy || ports.otherPending() || fieldValue(provider().state.scenes[target]?.lifecycle)?.state !== 'active') return;
      sceneId = target; resetDraft(); feedback = ''; render();
    };
    if (needsCaptionFlush()) void afterCaptionFlush(change); else change();
  });
  const sceneForm = make('form'), sceneLabel = make('label', 'シーン名'), sceneName = make('input');
  sceneForm.setAttribute('aria-label', 'シーンの変更');
  sceneName.setAttribute('aria-label', 'シーン名'); sceneLabel.append(sceneName);
  const createScene = button('シーンを追加', () => {}); createScene.type = 'submit';
  const sceneNote = make('p'), sceneStatus = make('p'), sceneManagement = make('details'), sceneActions = make('div');
  sceneManagement.setAttribute('aria-label', 'シーンの管理'); sceneStatus.setAttribute('role', 'status');
  const newScene = button('シーンを作る', () => beginSceneChange('create'));
  const renameScene = button('名前を変更', () => beginSceneChange('rename')), defaultScene = button('開始シーンにする', () => beginSceneChange('default'));
  const cancelScene = button('取り消す', () => { if (!busy && !pending && ports.status().kind === 'idle' && !ports.otherPending() && !sceneEdit?.composing) { clearSceneEdit(); render(); } });
  sceneActions.append(newScene, renameScene, defaultScene); sceneManagement.append(make('summary', 'シーンを管理'), sceneStatus, sceneActions);
  sceneForm.append(sceneLabel, sceneNote, createScene, cancelScene); sceneArea.append(sceneManagement, sceneForm);
  const pinArea = make('section'), pinStatus = make('p'), coords = make('div'); pinStatus.setAttribute('role', 'status');
  const adjustment = make('details'); adjustment.append(make('summary', '座標で微調整'), coords);
  const placementLabel = make('label', '記録するモデル'), placementModel = make('select');
  placementModel.setAttribute('aria-label','記録するモデル'); placementLabel.append(placementModel);
  let placementChoicesKey = '', placementShapes = new Map<string, 'point' | 'gs' | 'mesh'>();
  placementModel.addEventListener('change', () => {
    if (!choosing || pinAction?.kind !== 'add' || !pinCurrent() || mutationBlock() ||
        placementModel.value && !candidateAssets().has(placementModel.value)) return;
    if (pinAction.assetId !== placementModel.value) {
      pin = null; numericTarget = null; rawPosition = ['', '', '']; adjustment.open = false;
    }
    pinAction = { ...pinAction, assetId: placementModel.value || undefined };
    invalidateGesture(); feedback = '';
    if (originNeedsOwner && pinAction.assetId) proposeAtOrigin(); else render();
  });
  pinArea.setAttribute('aria-label', 'ピンの操作');
  const addPin = button('新規ピンを追加', () => { const add = () => { if (guardInput()) {
    const candidates = [...candidateAssets()];
    pinAction = { kind: 'add', token: provider().token, sceneId, captionId: null, assetId: visibleSelectedSurface() ?? (candidates.length === 1 ? candidates[0] : undefined), color: addColorValue() };
    choosing = true; originNeedsOwner = false; placingCaption = null; render();
  } };
    if (needsCaptionFlush()) void afterCaptionFlush(add); else add(); });
  const addColorLabel = make('label'), addColor = make('input'); addColor.type = 'color';
  addColorLabel.className = 'lv-new-pin-color'; addColor.setAttribute('aria-label', '新しいピンの色'); addColor.title = '新しいピンの色'; addColorLabel.append(addColor);
  const numericAdd = make('details'), numericLabel = make('label', '追加先モデル'), numericModel = make('select'), beginNumeric = button('このモデルに追加', () => {
    if (!guardInput() || numericScope !== numericKey) return;
    beginSurfaceAction({ kind: 'add', token: provider().token, sceneId, captionId: null, assetId: numericModel.value, color: addColorValue() }, target => {
      numericTarget = target; pin = null; rawPosition = ['', '', '']; choosing = false; placingCaption = null;numericAdd.open=false;addSettings.open=false;
    });
  });
  numericModel.setAttribute('aria-label', '追加先モデル'); numericLabel.append(numericModel); numericAdd.append(make('summary', '座標で追加'), numericLabel, beginNumeric,
    contextHelp(document,'モデルを選び、モデル内のX・Y・Z座標を指定してピンを追加します。ピン配置用モデルがない場合も使えます。',[beginNumeric]));
  const captureNumeric = () => { numericScope = numericKey; };
  numericModel.addEventListener('focus', captureNumeric); numericModel.addEventListener('pointerdown', captureNumeric);
  numericModel.addEventListener('change', () => { if (numericModel.disabled || numericScope !== numericKey) numericModel.value = ''; render(); });
  const captureAddColor = () => { colorScope = { token: provider().token, sceneId }; };
  addColor.addEventListener('focus', captureAddColor); addColor.addEventListener('pointerdown', captureAddColor);
  addColor.addEventListener('input', () => {
    if (mutationBlock() || dirty() || colorScope && (colorScope.token !== provider().token || colorScope.sceneId !== sceneId) || !/^#[0-9a-f]{6}$/i.test(addColor.value)) { addColor.value = addColorValue(); return; }
    addColors.set(sceneId, addColor.value.toLowerCase()); gesture = null; gestureGeneration++; render();
  });
  const movePin = button('位置を調整', () => {
    if (!guardInput()) return;
    const caption = provider().resources.captions[memory().selectedCaptionId ?? ''], anchor = fieldValue(sceneMembers(provider(), sceneId).anchors.get(caption?.id ?? ''));
    if (!caption || !anchor || fieldValue(caption.lifecycle)?.state !== 'active' || projectCaptionSceneCount(provider(), caption.id).kind !== 'value') return;
    if (anchor.kind === 'unplaced') { pinAction = { kind: 'place', token: provider().token, sceneId, captionId: caption.id, assetId: anchor.ownerAssetId }; choosing = true; placingCaption = caption.id; render(); return; }
    if (anchor.kind !== 'asset') return;
    beginSurfaceAction({ kind: 'move', token: provider().token, sceneId, captionId: caption.id, assetId: anchor.assetId }, target => {
      if (projectCaptions(provider(), sceneId).find(item => item.id === caption.id)?.needsReview) {
        pin = null; choosing = true; placingCaption = caption.id; rawPosition = ['', '', '']; return;
      }
      setPin({ target, position: anchor.positionAsset, captionId: caption.id, ...(anchor.hitEvidence?.method === 'point-cloud' && anchor.hitEvidence.source?.representationId === target.representationId ? { point: {pointIndex:anchor.hitEvidence.source.surfaceRef.pointIndex} } : {}) });
    });
  });
  const parent = make('details'), parentTitle = make('summary', '配置先モデルを変更'), parentLabel = make('label', '変更先モデル'), parentTarget = make('select'), parentNote = make('p');
  parentTarget.setAttribute('aria-label', '変更先モデル'); parentLabel.append(parentTarget);
  const startParent = button('位置を確認', () => {
    if (!guardInput() || parentScope !== parentKey) return;
    const selected = memory().selectedCaptionId, assetId = parentTarget.value;
    if (!selected || parentIssue(assetId)) return;
    beginSurfaceAction({ kind: 'reparent', token: provider().token, sceneId, captionId: selected, assetId }, target => {
      const position = ports.pinPositionInParent(provider().token, selected, target.assetId, sceneId);
      placingCaption = selected;
      if (position) setPin({ target, position, captionId: selected }); else choosing = true;
      feedback = position ? '現在の位置を保った仮表示です。確認して確定してください。' : '元の位置を確認できません。変更先モデルでピンを置く場所を選んでください。';
    });
  });
  parent.append(parentTitle, parentLabel, startParent, parentNote);
  const captureParent = () => { parentScope = parentKey; };
  parentTarget.addEventListener('focus', captureParent); parentTarget.addEventListener('pointerdown', captureParent);
  parentTarget.addEventListener('change', () => { if (parentTarget.disabled || parentScope !== parentKey) parentTarget.value = ''; render(); });
  const coordinateInputs = ['X', 'Y', 'Z'].map((axis, i) => {
    const label = make('label', axis), input = make('input'); input.type = 'number'; input.step = 'any'; input.setAttribute('aria-label', `位置 ${axis}`);
    label.append(input); coords.append(label);
    input.addEventListener('input', () => {
      const target = pin?.target ?? numericTarget; if (!target || mutationBlock() || !pinCurrent()) return;
      rawPosition[i] = input.value;
      if (positionValid()) { pin = { target, captionId: pinAction!.captionId, position: rawPosition.map(Number) as unknown as Point3 }; numericTarget = null; }
      render();
    });
    input.addEventListener('compositionstart', () => { composing = true; render(); });
    input.addEventListener('compositionend', () => {
      rawPosition[i] = input.value; composing = false; const target = pin?.target ?? numericTarget;
      if (target && !mutationBlock() && pinCurrent() && positionValid()) { pin = { target, captionId: pinAction!.captionId, position: rawPosition.map(Number) as unknown as Point3 }; numericTarget = null; }
      render();
    }); return input;
  });
  const finishPin = button('位置を確定', () => {
    if (!pin || !!numericTarget || choosing || mutationBlock() || composingInput() || viewport.read().dragging || !positionValid() || !pinCurrent()) return;
    const captured = pin, target = viewport.target(captured.target.assetId);
    if (!target || !sameTarget(target, captured.target)) { feedback = '表示が変わっています。場所を選び直してください。'; render(); return; }
    const command: MetadataEdit = captured.captionId ? { kind: pinAction!.kind === 'move' ? 'movePin' : 'reparentPin', ...(provider().semanticProfile === 'map2' ? { scope: 'scene' as const } : {}), sceneId, captionId: captured.captionId, anchor: surfaceAnchor(captured) } :
      { kind: 'addPin', sceneId, captionId: id('cap'), membershipId: id('scm'), eventId: id('evt'), anchor: surfaceAnchor(captured), colorSrgb: colorBytes(pinAction!.color!) };
    const focusOrigin = document.activeElement;
    void run(command, () => {
      const captionId = command.kind === 'addPin' ? command.captionId : captured.captionId!;
      clearPin(); selectCaption(captionId, { openWindow: command.kind !== 'addPin' }); feedback = 'ピンの位置を確定しました。';
      queueMicrotask(() => {
        if (disposed || document.activeElement !== focusOrigin && document.activeElement !== document.body) return;
        if (command.kind === 'addPin' && !mobileLayout?.matches) detail.focusTitle();
        else detailHeading.focus?.({ preventScroll: true });
      });
    });
  });
  const cancelPin = button('取り消す', () => {
    if (busy || pending || ports.status().kind !== 'idle' || ports.otherPending() || composingInput()) return;
    const origin = pinAction?.kind === 'add' ? addPin : pinAction?.kind === 'reparent' ? parentTitle : movePin;
    clearPin(); render(); origin.focus?.({preventScroll:true});
  });
  const repick = button('場所を選び直す', () => { if (pin && !mutationBlock() && !composingInput() && pinCurrent()) { gesture = null; choosing = true; originProposal = false; placingCaption = pin.captionId; render(); } });
  const startAtOrigin = button('原点から調整', () => {
    if (choosing && pinCurrent() && !mutationBlock() && !composingInput()) proposeAtOrigin();
  });
  const enterPosition = button('座標を入力', () => {
    if (!choosing || !pinAction?.assetId || !pinCurrent() || mutationBlock() || composingInput()) return;
    beginSurfaceAction(pinAction, target => { numericTarget = target; pin = null; rawPosition = ['', '', '']; choosing = false; adjustment.open = true; });
  });
  const addSurface = button('ピン配置用モデルを選ぶ', () => {
    const origin = pinAction, assetId = origin?.assetId;
    if (!origin || !assetId || !pinCurrent() || mutationBlock() || composingInput() || !candidateAssets().has(assetId)) return;
    const target = ports.modelDetails(sceneId, assetId)?.gsProxyTarget;
    if (!target || target.expectedProxyId !== null) return;
    clearPin(); task = 'models'; render();
    models?.chooseProxy(assetId, registered => {
      const current = ports.modelDetails(sceneId, assetId)?.gsProxyTarget;
      if (disposed || origin.sceneId !== sceneId || !candidateAssets().has(assetId) ||
          !current || current.gsRepresentationId !== target.gsRepresentationId || current.gsPayloadDigest !== target.gsPayloadDigest ||
          (!registered && origin.token !== provider().token) || registered !== Boolean(current.expectedProxyId)) return;
      pinAction = { ...origin, token: provider().token }; choosing = true; placingCaption = origin.captionId;
      task = 'captions'; compactSurface = 'stage';
    });
  });
  const addSettings = make('details'); addSettings.className = 'lv-caption-advanced';
  const advancedSummary = make('summary', '高度な編集'), advancedSheet = make('div');
  advancedSheet.className = 'lv-record-sheet'; advancedSheet.append(numericAdd);
  addSettings.append(advancedSummary, advancedSheet);
  const pinAddRow = make('div'); pinAddRow.className = 'lv-pin-add-row'; pinAddRow.append(addPin, addColorLabel);
  pinArea.append(pinAddRow, movePin, parent);
  const pinTask = make('section'), pinTaskContent = make('div'), pinTaskActions = make('div'); pinTask.className = 'lv-pin-task'; pinTask.setAttribute('aria-label', '位置の調整');
  pinTaskContent.className = 'lv-pin-task-content'; pinTaskContent.append(pinStatus, placementLabel, adjustment, startAtOrigin, enterPosition, addSurface);
  pinTaskActions.className = 'lv-pin-task-actions'; pinTaskActions.append(repick, finishPin, cancelPin); pinTask.append(pinTaskContent, pinTaskActions);
  const deletionArea = make('section'), deletionBox = make('section'), deletionTitle = make('p'), deletionEffects = make('ul'), deletionNote = make('p'), referenceIssues = make('section');
  deletionArea.setAttribute('aria-label', '記録の削除'); deletionBox.setAttribute('aria-label', '削除の確認'); deletionNote.setAttribute('role', 'status');
  referenceIssues.setAttribute('aria-label', '記録の状態');
  const deletionDiagnostics=make('details'),deletionDiagnosticList=make('ul'),referenceDiagnostics=make('details'),referenceDiagnosticList=make('ul'),referenceMessages=make('div');
  deletionDiagnostics.append(make('summary','技術情報'),deletionDiagnosticList);referenceDiagnostics.append(make('summary','技術情報'),referenceDiagnosticList);
  referenceIssues.append(referenceMessages,referenceDiagnostics);
  const beginDelete = button('プロジェクトから削除', () => {
    if (!guardInput() || !memory().selectedCaptionId) return;
    try { const p = provider(), captionId = memory().selectedCaptionId!;
      deletion = { token: p.token, sceneId, captionId, title: fieldValue(p.resources.captions[captionId]?.title) || '名称を確認', impact: ports.captionDeletion(p.token, captionId) }; feedback = ''; render();queueMicrotask(()=>{if(!disposed&&deletion?.captionId===captionId)cancelDelete.focus?.({preventScroll:true});});
    } catch (error) { feedback = (error as Error).message; render(); }
  });
  const confirmDelete = button('削除する', () => {
    const captured = deletion; if (!captured || mutationBlock() || composingInput() || viewport.read().dragging || captured.token !== provider().token || captured.sceneId !== sceneId || captured.captionId !== memory().selectedCaptionId) return;
    const { memberships, attachments, tags } = captured.impact;
    void run({ kind: 'deleteCaption', captionId: captured.captionId, eventId: id('evt'), observedMembershipIds: memberships.map(e => e.id),
      observedAttachmentIds: attachments.map(e => e.id), observedTagMembershipIds: tags.map(e => e.id) }, () => {
      deletion = null;
      for (const [key, value] of memories) if (value.selectedCaptionId === captured.captionId) memories.set(key, { ...value, selectedCaptionId: null });
      for (const [key, value] of windowMemories) windowMemories.set(key, { ...value, retained: value.retained.filter(c => c !== captured.captionId),
        dismissed: value.dismissed.filter(c => c !== captured.captionId), order: value.order.filter(c => c !== captured.captionId), placements: value.placements.filter(c => c.captionId !== captured.captionId) });
      resetDraft(); feedback = 'プロジェクトから削除しました。';queueMicrotask(()=>{if(!disposed)list.focusSearch();});
    });
  });
  const cancelDelete = button('取り消す', () => {
    if (busy || pending || ports.status().kind !== 'idle' || ports.otherPending() || composing) return;
    deletion = null; render();
    if (mobileLayout?.matches) detailHeading.focus({ preventScroll: true });
    else list.focusSearch();
  });
  deletionBox.append(deletionTitle, deletionEffects, deletionNote, deletionDiagnostics, confirmDelete, cancelDelete); deletionArea.append(beginDelete, deletionBox, referenceIssues);
  const media = make('section'), mediaLabel = make('label', 'メディアを追加'), mediaInput = make('input');
  media.setAttribute('aria-label', 'メディア'); mediaInput.type = 'file'; mediaInput.accept = 'image/png,image/jpeg,image/webp,image/gif,image/heic,image/heif,.heic,.heif,video/mp4,audio/mp4,audio/mpeg,.m4a,.mp3'; mediaInput.setAttribute('aria-label', 'メディアを追加'); mediaLabel.className = 'lv-media-add'; mediaLabel.append(mediaInput);
  const cancelMedia = button('選択を取り消す', cancelMediaSelection);
  const heicHelp = make('p', 'HEICは、このブラウザで読み込める場合に追加できます。原本と表示用PNGを保存します。HDRなどの見え方が変わる場合があります。');
  heicHelp.hidden = true; mediaInput.addEventListener('change', () => { heicHelp.hidden = !/\.hei[cf]$/i.test(mediaInput.files?.[0]?.name ?? ''); });
  const mediaDraftNotice = make('p'); mediaDraftNotice.className = 'lv-record-media-draft'; mediaDraftNotice.setAttribute('role', 'status');
  editOnly(mediaDraftNotice); media.append(make('h2', 'メディア'), mediaDraftNotice, mediaLabel, cancelMedia, heicHelp);
  const conflicts = make('section');
  const reviewEntry = make('div'), reviewPanel = make('section');
  reviewEntry.className = 'lv-conflict-entry'; reviewPanel.className = 'lv-conflict-panel';
  reviewPanel.id = id('review'); reviewPanel.setAttribute('aria-label', '残す内容の確認'); reviewPanel.hidden = true;
  const reviewToggle = button('残す内容を選ぶ', () => {
    if (!recovery || reviewToggle.disabled) return;
    if (!reviewPanel.hidden) { closeReview(); return; }
    if (ports.disclosureOpening?.() === false) return;
    if (reviewEntry.parentElement !== identity) identity.append(reviewEntry);
    reviewPanel.append(recovery.root); reviewPanel.hidden = false;
    reviewToggle.setAttribute('aria-expanded', 'true'); recovery.reveal(() => true);
  });
  reviewToggle.setAttribute('aria-expanded', 'false'); reviewToggle.setAttribute('aria-controls', reviewPanel.id);
  reviewEntry.append(reviewToggle, reviewPanel); identity.append(reviewEntry);
  function closeReview() {
    if (busy || recovery?.composing() || reviewPanel.hidden) return;
    if (recovery) conflicts.append(recovery.root);
    reviewPanel.hidden = true; reviewToggle.setAttribute('aria-expanded', 'false');
    reviewEntry.hidden = !recovery?.count();
    if (!reviewEntry.hidden) reviewToggle.focus({ preventScroll: true });
    else { projectTitle.tabIndex = -1; projectTitle.focus({ preventScroll: true }); }
  }
  reviewPanel.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing && !event.defaultPrevented) {
      event.preventDefault(); event.stopPropagation(); closeReview();
    }
  });
  const startup = ports.read().state, preferred = ports.initialSceneId;
  let sceneId = (preferred && fieldValue(startup.scenes[preferred]?.lifecycle)?.state === 'active' ? preferred : chooseStartupScene(startup).sceneId) ?? '',
    disposed = false, busy = false, composing = false, feedback = '';
  let mobilePin: { sceneId: string; captionId: string } | null = null;
  let draft: CaptionDraft | null = null, pin: WorkspacePinProposal | null = null, choosing = false, placingCaption: string | null = null;
  let sceneEdit: SceneEdit | null = null, sceneInputScope: { token: string; sceneId: string } | null = null;
  let pinAction: PinAction | null = null;
  let surfaceOpening: { action: PinAction; apply(target: WorkspaceSurface): void } | null = null;
  let surfaceFocus: PinAction | null = null;
  let numericTarget: WorkspaceSurface | null = null, numericKey = '', numericScope = '';
  let originProposal = false, originNeedsOwner = false;
  let colorScope: { token: string; sceneId: string } | null = null;
  const addColors = new Map<string, string>(), addColorValue = () => addColors.get(sceneId) ?? '#a08045';
  let parentKey = '', parentScope = '';
  let deletion: { token: string; sceneId: string; captionId: string; title: string; impact: ReturnType<ProjectWorkspacePorts['captionDeletion']> } | null = null;
  type EditOwner = 'media' | 'caption' | 'tag' | 'attachCreatedTag' | 'recovery';
  let rawPosition = ['', '', ''], pending: { action: () => Promise<unknown>; complete: () => void; owner?: EditOwner; after?: () => Promise<void> } | null = null;
  let applyingCaption: CaptionApplyPlan | null = null;
  let captionToken: string | null = null, captionEpoch = 0, dependentAction = false;
  const autosave = ports.captionAutosave ? createCaptionAutosave({
    hasInput: () => hasCaptionDraft(draft) || !!selectedMedia,
    composing: () => !!draft?.composing,
    saveNext: saveNextCaption,
    retry: async () => { await retryPending(); return !pending && ports.status().kind === 'idle'; },
    changed: render,
  }) : undefined;
  let pickerScope: { token: string; sceneId: string; captionId: string } | null = null;
  type SelectedMedia = { token: string; sceneId: string; captionId: string; file: File;
    attachmentId: string; eventId: string; orderKey: string; recordApplied: boolean };
  let selectedMedia: SelectedMedia | null = null;
  let gesture: { pointerId: number; action: PinAction | null; token: string; sceneId: string; receipt: string; x: number; y: number; left: number; top: number; width: number; height: number; generation: number; shifted: boolean; color: string } | null = null;
  let gestureGeneration = 0, gestureContext = ''; const pressedPointers = new Set<number>();
  let markerNavigation: { id: string; pointer: number; node: HTMLButtonElement; token: string; scene: string;
    startX: number; startY: number; x: number; y: number; kind: 'orbit' | 'pan'; started: boolean } | null = null;
  let markerNavigationSerial = 0, skipMarkerClick: HTMLButtonElement | null = null;
  let rendering = false, renderAgain = false, windowMoving = false;
  let viewportFeedback = '';
  const memories = new Map<string, SceneUiMemory>();
  const windowMemories = new Map<string, CaptionWindowMemory>();
  const includeMemories = new Map<string, CaptionIncludeMemory>();
  let recovery: ReturnType<typeof createProjectRecovery> | undefined;
  let organization: ReturnType<typeof createProjectOrganization> | undefined;
  const provider = () => ports.read();
  const reading = ports.initialReading?.sceneId === sceneId && ports.initialReading.token === provider().token ? ports.initialReading : undefined;
  if (reading) {
    const captionId = projectCaptions(provider(), sceneId).some(caption => caption.id === reading.captionId) ? reading.captionId : null;
    memories.set(sceneId, { ...emptyMemory(), search: reading.query, selectedCaptionId: captionId });
    if (captionId) {
      windowMemories.set(sceneId, { ...newCaptionWindowMemory(sceneId), dismissed: [captionId] });
      if (reading.surface === 'detail' || reading.surface === undefined && reading.focus !== 'search') captionSurface = 'detail';
    }
  }
  const memory = () => { if (!memories.has(sceneId)) memories.set(sceneId, emptyMemory()); return memories.get(sceneId)!; };
  const windowMemory = () => { if (!windowMemories.has(sceneId)) windowMemories.set(sceneId, newCaptionWindowMemory(sceneId)); return windowMemories.get(sceneId)!; };
  const includeMemory = () => { if (!includeMemories.has(sceneId)) includeMemories.set(sceneId, newCaptionIncludeMemory(sceneId)); return includeMemories.get(sceneId)!; };
  const composingInput = () => composing || !!draft?.composing || !!sceneEdit?.composing || includeMemory().composing || !!recovery?.composing() || !!mediaManager?.composing() || !!organization?.composing() || [...panels.values()].some(p => p.composing());
  const positionInput=()=>!!pin||!!numericTarget||!!surfaceOpening||choosing;
  const draftInput = (includeSearchComposition = true) => hasCaptionDraft(draft) || !!selectedMedia || !!draft?.composing || !!pin || !!numericTarget || !!surfaceOpening || choosing || !!deletion || includeSearchComposition && composing || !!pickerScope || !!sceneEdit || includeMemory().composing;
  const panelInput = () => !!organization?.hasChanges() || [...panels.values()].some(p => p.hasChanges());
  const dirty = (includeSearchComposition = true) => draftInput(includeSearchComposition) || !!recovery?.hasChanges() || !!pending || panelInput() || !!mediaManager?.hasChanges() || windowMoving || viewport.read().dragging;
  const readDuringOutput = () => !!ports.readDuringOutput?.() && !busy && !dirty(false);
  function localSaveText(summary: ReturnType<typeof ports.projectStatus>, hasDraft: boolean, saving: boolean, failed: boolean): string {
    if (saving) return '保存中…';
    if (failed) return '保存できませんでした。入力を保持しています。再試行してください。';
    if (hasDraft) {
      if (draft?.composing) return '入力中';
      if (autosave && (hasCaptionDraft(draft) || selectedMedia)) return '保存待ち';
      if (positionInput()) return pin || numericTarget ? '位置を確認中' : '位置を選択中';
      if (deletion) return '削除を確認中';
      if (panels.get('materials')?.hasChanges()) return '描画の変更を確認中';
      return '変更を確認中';
    }
    if (summary.resumable) return autosave ? '保存済み' : '再開できます';
    return '再開データを確認してください。';
  }
  function fileSaveText(summary: ReturnType<typeof ports.projectStatus>, working: boolean): string {
    if (working) return '作成中…';
    if (summary.backup === 'verified') return '選択ファイルと一致';
    if (summary.backup === 'download-started') return 'ダウンロード開始';
    if (summary.backup === 'unavailable') return 'ファイル操作を確認';
    if (summary.backupOutdated) return '変更あり';
    if (summary.backupCreated === false) return 'このブラウザでの作成記録なし';
    if (summary.backupCreated) return '作成記録あり・照合前';
    return '保存未確認';
  }
  let externalBusy = false, outputReading = false;
  const readingDuringTagSave = () => busy && (pending?.owner === 'tag' || pending?.owner === 'attachCreatedTag') && !externalBusy && !ports.otherPending();
  const bodyInert = () => busy && !autosave?.saving && !readingDuringTagSave() || externalBusy && !readDuringOutput();
  const mutationBlock = () => windowMoving ? 'ウィンドウの操作を完了してください。' : busy ? '変更を適用しています。' : ports.status().kind === 'failed' ? failureMessage() || '更新を再試行してください。' :
    ports.presentation?.()?.reason ?? (ports.readOnly ? '閲覧中です。編集を開始してください。' : ports.otherPending() ? 'ファイルの操作を完了してください。' : pending ? '再試行するか、入力を修正してください。' : null);
  function captionInputBlock(): string | null {
    if (disposed || ports.readOnly || ports.presentation?.() || externalBusy || ports.otherPending()) return '現在は保存できません。入力は保持しています。';
    if (captionToken && captionToken !== provider().token && !autosave?.saving) return '内容が更新されています。入力を保持しています。';
    if (windowMoving || positionInput() || deletion || sceneEdit || recovery?.hasChanges() || panelInput() || mediaManager?.hasChanges()) return '現在の操作を完了してください。';
    if ((busy || pending || ports.status().kind !== 'idle') && pending?.owner !== 'caption' && pending?.owner !== 'media') return '現在の更新を完了してください。';
    return null;
  }
  function canFlushCaption(): boolean {
    return !!autosave && !captionInputBlock() && !draft?.composing && !composing && !includeMemory().composing &&
      !pickerScope && !viewport.read().dragging && !autosave.failed;
  }
  function needsCaptionFlush(): boolean { return !!autosave && (hasCaptionDraft(draft) || !!selectedMedia || autosave.saving); }
  async function flushCaption(): Promise<boolean> {
    if (!autosave) return !dirty() && !busy;
    if (!canFlushCaption()) { feedback = draft?.composing ? '文字の入力を確定してください。' : captionInputBlock() ?? '保存を完了してから続けてください。'; render(); return false; }
    return autosave.flush();
  }
  async function afterCaptionFlush(action: () => void): Promise<void> {
    if (dependentAction) return;
    const epoch = captionEpoch, targetScene = sceneId, targetCaption = memory().selectedCaptionId;
    dependentAction = true;
    try {
      if (await flushCaption() && !disposed && epoch === captionEpoch && targetScene === sceneId && targetCaption === memory().selectedCaptionId) action();
    } finally { dependentAction = false; }
  }
  function textPreview(): CaptionTextPreview | undefined {
    if (!autosave || !draft || draft.captionId !== memory().selectedCaptionId || !captionToken ||
      captionToken !== provider().token && !autosave.saving) return;
    return { token: provider().token, sceneId, captionId: draft.captionId,
      title: draft.edits.title ?? draft.savedRaw?.title, body: draft.edits.body ?? draft.savedRaw?.body };
  }
  const listContext = (captions = projectCaptions(provider(), sceneId, models?.hidden())): CaptionListContext => ({ source: { kind: 'ready', token: provider().token, sceneId,
    captions }, memory: memory(), preview: textPreview(), pending: canFlushCaption() || readingDuringTagSave() ? null : positionInput() ? (pinAction?.kind === 'move' || pinAction?.kind === 'reparent' ? 'pinMove' : 'pinPlacement') : dirty() ? 'text' : busy ? 'update' : null,
    pendingExplained: positionInput() || organization?.hasChanges() && organization.inputOwner() === 'caption',
    showModelPending: composingInput() || pressedPointers.size || pin || numericTarget || surfaceOpening || choosing || deletion || pickerScope || sceneEdit || recovery?.hasChanges() || panelInput() || mediaManager?.hasChanges() || windowMoving || viewport.read().dragging ? 'text' : null,
    mutationBlock: !canFlushCaption() && (busy || pending || windowMoving || ports.status().kind !== 'idle' || ports.otherPending()) ? '現在の操作を完了してください。' : null });
  const emptyCaptionReason = () => {
    if (ports.readOnly) return 'このシーンに記録はありません。';
    const p = provider(), source = projectModels(p, sceneId, projectIdentity(p), models?.hidden() ?? [], viewport.read());
    if (source.kind !== 'ready') return source.reason;
    if (source.items.some(item => item.membership.kind !== 'value' || item.lifecycle.kind !== 'value')) return 'モデルの所属・状態を確認してください。';
    return source.items.some(item => item.lifecycle.kind === 'value' && item.lifecycle.value === 'active' && item.membership.kind === 'value' && item.membership.value.kind === 'included')
      ? 'このシーンに記録はありません。' : 'モデルを追加すると、記録を作れます。';
  };
  const detailContext = (captions = projectCaptions(provider(), sceneId, models?.hidden())): DetailContext => {
    const item = captions.find(c => c.id === memory().selectedCaptionId);
    return { source: item ? { kind: 'ready', token: provider().token, sceneId, caption: item, sceneCount: projectCaptionSceneCount(provider(), item.id) } :
      { kind: 'unavailable', token: provider().token, sceneId, captionId: memory().selectedCaptionId,
        reason: memory().selectedCaptionId ? 'この記録は削除されたか、所属・更新の状態を確認する必要があります。未適用の入力は保持しています。' :
          '記録を選択してください。' },
      draft, mediaDraft: selectedMedia ? { token: selectedMedia.token, sceneId: selectedMedia.sceneId,
        captionId: selectedMedia.captionId, selectionId: selectedMedia.attachmentId } : undefined,
      mutationBlock: mutationBlock() || (pin || !!numericTarget || surfaceOpening || choosing || deletion || sceneEdit || includeMemory().composing || pickerScope || recovery?.hasChanges() || panelInput() || mediaManager?.hasChanges() ? '現在の操作を完了してください。' : null), feedback: busy && applyingCaption ? { kind: 'applying', plan: applyingCaption } : { kind: 'idle' } };
  };
  const list = createCaptionListControls(document, handleListPlan, active => {
    composing = active; if (!active) autosave?.changed(); render();
  }, {compact:true,recordActions:{
    selectsTarget: !!autosave, available:()=>!ports.readOnly&&ports.mode!=='view',
    invoke(action,captionId,token,ownerScene){
      if(disposed||sceneId!==ownerScene||provider().token!==token)return;
      const invoke=()=>{
        if(!projectCaptions(provider(),sceneId).some(c=>c.id===captionId))return;
        if(memory().selectedCaptionId!==captionId){selectCaption(captionId);render();list.revealSelected();}
        if(action==='edit')detail.focusBody();else beginDelete.click();
      };
      if(needsCaptionFlush())void afterCaptionFlush(invoke);else invoke();
    },
  }});
  searchRecords.setAttribute('aria-controls', list.searchId);
  searchRecords.title = 'このシーンの検索欄へ移動';
  function handleListPlan(plan: import('./captionListState').CaptionListPlan): void {
    if (needsCaptionFlush() && canFlushCaption() && (plan.kind === 'change' && plan.intent === 'select' || plan.kind === 'effect' || plan.kind === 'unchanged' && plan.explicitSelection)) {
      const target = plan.kind === 'change' ? plan.memory.selectedCaptionId : plan.kind === 'effect' ? plan.captionId : plan.explicitSelection!.captionId;
      const intent = plan.kind === 'effect' ? plan.action : 'select';
      void afterCaptionFlush(() => { if (target) handleListPlan(planCaptionList(listContext(), { kind: intent, captionId: target })); }); return;
    }
    const readingTag = readingDuringTagSave(), reading = readDuringOutput() || readingTag;
    const localFinding = !!autosave?.saving && plan.kind === 'change' && (plan.intent === 'search' || plan.intent === 'scroll');
    if (disposed || (busy || pending) && !localFinding && !readingTag || windowMoving || ports.otherPending() && !reading) return;
    if (reading && !(plan.kind === 'change' && ['search','scroll','select','step','revealSelection'].includes(plan.intent) || plan.kind === 'unchanged')) return;
    if (plan.kind === 'blocked') { feedback = plan.reason; render(); return; }
    const current = listContext();
    if (!captionListPlanIsCurrent(plan, current)) return;
    if (plan.kind === 'unchanged' && !plan.explicitSelection) return;
    if (plan.kind === 'change' && (plan.intent === 'search' || plan.intent === 'scroll')) {
      memories.set(sceneId, plan.memory);
      const next = { ...current, memory: plan.memory };
      if (plan.intent === 'scroll') list.acceptScroll(next);
      else { list.render(next); updateCaptionNavigation(next); }
      return;
    }
    if (plan.kind === 'change') { memories.set(sceneId, plan.memory); if (plan.intent === 'select') { mobilePin = null; resetDraft(); if(!reading)openCaptionWindow(memory().selectedCaptionId!); captionSurface = 'detail'; } }
    if (plan.kind === 'unchanged' && plan.explicitSelection) { mobilePin = null; if(!reading)openCaptionWindow(plan.explicitSelection.captionId); captionSurface = 'detail'; }
    if (plan.kind === 'effect' && plan.action === 'review') {
      selectCaption(plan.captionId); feedback = '記録の競合・配置先・メディアの状態を確認してください。';
    }
    if (plan.kind === 'effect' && plan.action === 'showModel') {
      const p = provider(), anchor = fieldValue(sceneMembers(p, sceneId).anchors.get(plan.captionId)), source = projectModels(p, sceneId, projectIdentity(p), models!.hidden(), viewport.read());
      const asset = anchor?.kind === 'asset' && source.kind === 'ready' ? source.items.find(a => a.id === anchor.assetId) : undefined;
      if (asset?.lifecycle.kind !== 'value' || asset.lifecycle.value !== 'active' || asset.membership.kind !== 'value' ||
        !projectCaptions(p, sceneId, models!.hidden()).some(c => c.id === plan.captionId && c.pin === 'ownerHidden')) { feedback = 'モデルの所属と状態を確認してください。'; render(); return; }
      if (asset.membership.value.kind === 'included') { models!.show(asset.id); feedback = 'モデルを表示しました。'; }
      else if (!mutationBlock()) { void run({ kind: 'include', sceneId, resourceKind: 'asset', resourceId: asset.id, membershipId: id('sam'), eventId: id('evt'), orderKey: ports.viewOrder(null, null) },
        () => { models!.show(asset.id); feedback = 'このシーンにモデルを追加して表示しました。'; }); return; }
      else feedback = mutationBlock()!;
    }
    render();
    if (plan.kind === 'effect' && plan.action === 'review') recovery?.reveal(group => 'captionId' in group.target && group.target.captionId === plan.captionId);
    if (plan.kind === 'change' && plan.intent === 'select' || plan.kind === 'unchanged' && plan.explicitSelection) {
      list.revealSelected(); detailHeading.focus?.({ preventScroll: true });
    }
  }
  const detail = createCaptionDetailControls(document, event => {
    if (event.kind === 'flush') { if (autosave) void flushCaption(); return; }
    if (event.kind === 'retry') { void runRetry(); return; }
    if (event.kind === 'draft' && autosave) {
      const blocked = captionInputBlock();
      if (event.baseDraft !== draft || blocked && !draft?.composing) return;
      if (!captionToken) captionToken = provider().token;
      draft = event.draft; if (!blocked) autosave.changed(); render(); return;
    }
    if (event.kind === 'review') {
      if (disposed || busy || pending || windowMoving || viewport.read().dragging || composingInput() || ports.otherPending() || event.token !== provider().token || event.captionId !== memory().selectedCaptionId) return;
      render(); recovery?.reveal(group => (group.target.kind === 'text' || group.target.kind === 'field') && group.target.captionId === event.captionId && group.target.field === (event.field === 'color' ? 'colorSrgb' : event.field)); return;
    }
    if (event.kind === 'cancel') {
      const cancellingRejectedMedia = pending?.owner === 'media' && canCancelMedia();
      if (disposed || event.draft !== draft || (mutationBlock() && !cancellingRejectedMedia) || pickerScope || panelInput() || mediaManager?.hasChanges() || composingInput()) return;
      if (cancellingRejectedMedia) pending = null;
      feedback = selectedMedia?.recordApplied ? 'メディアの選択を取り消しました。適用済みの記録は保持しています。' : '';
      selectedMedia = null; mediaInput.value = ''; heicHelp.hidden = true; autosave?.cancel(); autosave?.clearFailure(); resetDraft(); render(); return;
    }
    if (disposed || mutationBlock() || panelInput() || mediaManager?.hasChanges()) return;
    if (event.kind === 'draft' && event.baseDraft === draft) draft = event.draft;
    else if (event.kind === 'apply' && captionApplyIsCurrent(event, detailContext())) {
      const edits = { ...(event.changes.title !== undefined ? { title: event.changes.title } : {}),
        ...(event.changes.body !== undefined ? { body: event.changes.body } : {}),
        ...(event.changes.color !== undefined ? { colorSrgb: colorBytes(event.changes.color) } : {}) };
      const media = selectedMedia;
      if (!Object.keys(edits).length) { if (media) void applySelectedMedia(media); }
      else {
        applyingCaption = event;
        void run({ kind: 'editCaption', captionId: event.captionId, edits }, () => {
          if (media && selectedMedia === media) { media.token = provider().token; media.recordApplied = true; }
          draft = null; feedback = '変更を適用しました。';
        }, media ? () => applySelectedMedia(media) : undefined)
          .finally(() => { applyingCaption = null; });
        return; // perform renders both the busy state and the confirmed result.
      }
    }
    render();
  });
  const captionNavigation = make('nav'); captionNavigation.setAttribute('aria-label', '記録の前後移動');
  const detailHeading = make('h2'); detailHeading.tabIndex = -1;
  const locatePin = button('この位置を表示', () => {
    const id = memory().selectedCaptionId;
    if (id && !locatePin.hidden && !locatePin.disabled && canLocatePin(id))
      showPinLocation(id, false, locatePin.textContent === '全体表示');
  });
  locatePin.className = 'lv-locate-pin'; locatePin.hidden = true;
  const captionBack = button('一覧へ戻る', () => {
    captionSurface = 'list'; render(); list.focusSelection();
  });
  const detailPane = make('section'); detailPane.className = 'lv-caption-reading';
  function captionNavigationContext(context = listContext(), windowState = windowMemory()): CaptionListContext {
    if (mobileLayout?.matches || readDuringOutput()) return context;
    const active = captionWindowView(context.source, windowState, context.memory.selectedCaptionId).visibleIds.at(-1);
    return active && active !== context.memory.selectedCaptionId
      ? { ...context, memory: { ...context.memory, selectedCaptionId: active } } : context;
  }
  function stepCaption(direction: 'previous' | 'next') {
    if (needsCaptionFlush() && canFlushCaption()) { void afterCaptionFlush(() => stepCaption(direction)); return; }
    if (disposed || (busy || pending) && !readingDuringTagSave() || windowMoving || ports.otherPending() && !readDuringOutput()) return;
    const base = listContext(), windowState = windowMemory(), context = captionNavigationContext(base, windowState);
    const plan = planCaptionList(context, { kind: 'step', direction });
    if (plan.kind !== 'change' || !captionListPlanIsCurrent(plan, context) ||
        base.memory !== memory() || windowState !== windowMemory() || base.source.token !== provider().token) return;
    const selected = plan.memory.selectedCaptionId!, active = captionWindowView(base.source, windowState, base.memory.selectedCaptionId).visibleIds.at(-1);
    const replacement = !mobileLayout?.matches && !readDuringOutput() && active ? planCaptionWindow(base.source, windowState, selected,
      { kind: 'replace', fromCaptionId: active, captionId: selected, rect: windows.placement(active) }) : undefined;
    if (replacement?.kind === 'blocked') return;
    memories.set(sceneId, plan.memory); resetDraft();
    if (replacement?.kind === 'change' && captionWindowPlanIsCurrent(replacement, listContext().source, windowMemory(), memory().selectedCaptionId))
      windowMemories.set(sceneId, replacement.memory);
    render(); list.revealSelected();
  }
  function openCaptionWindow(captionId: string) {
    if (mobileLayout?.matches) return;
    const plan = planCaptionWindow(listContext().source, windowMemory(), memory().selectedCaptionId, { kind: 'open', captionId });
    if (plan.kind === 'change') windowMemories.set(sceneId, plan.memory);
  }
  const previousCaption = button('前の記録', () => stepCaption('previous')), nextCaption = button('次の記録', () => stepCaption('next'));
  const windowTarget = make('span'); windowTarget.className = 'lv-caption-step-target'; windowTarget.hidden = true;
  windowTarget.id = id('lv-step-target');
  previousCaption.className = 'lv-caption-previous'; nextCaption.className = 'lv-caption-next';
  previousCaption.setAttribute('aria-label', '前の記録'); nextCaption.setAttribute('aria-label', '次の記録');
  captionNavigation.append(captionBack, windowTarget, previousCaption, nextCaption);
  function updateCaptionNavigation(context: CaptionListContext) {
    const navigation = captionNavigationContext(context);
    const target = navigation !== context && context.source.kind === 'ready'
      ? context.source.captions.find(item => item.id === navigation.memory.selectedCaptionId) : undefined;
    windowTarget.hidden = !target;
    windowTarget.textContent = target ? `前面の窓：${captionTitle(target)}` : '';
    for (const control of [previousCaption, nextCaption]) {
      if (target) control.setAttribute('aria-describedby', windowTarget.id);
      else control.removeAttribute('aria-describedby');
    }
    const blocked = (busy || !!navigation.pending) && !canFlushCaption() && !readingDuringTagSave() || ports.otherPending() && !readDuringOutput();
    const neighbors = list.neighbors(navigation.memory.selectedCaptionId);
    previousCaption.disabled = blocked || !neighbors.previous;
    nextCaption.disabled = blocked || !neighbors.next;
  }
  const includeContext = (): CaptionIncludeContext => ({ source: projectCaptionInventory(provider(), sceneId, models?.hidden()), memory: includeMemory(),
    pending: dirty() ? 'text' : null, mutationBlock: mutationBlock(), feedback: { kind: busy ? 'applying' : 'idle' } });
  function changeInclusion(plan: CaptionIncludePlan, fromSelectedRow = false) {
    if (disposed || plan.kind === 'blocked') return;
    if (plan.kind === 'change') {
      const current = includeMemory(), localText = plan.baseMemory === current && plan.sceneId === sceneId && plan.memory.sceneId === sceneId && plan.memory.captionId === current.captionId;
      if (!captionIncludePlanIsCurrent(plan, includeContext()) && !localText) return;
      if ((busy || pending || windowMoving || ports.otherPending()) && !localText) return;
      includeMemories.set(sceneId, plan.memory); render(); return;
    }
    if (!captionIncludePlanIsCurrent(plan, includeContext())) return;
    if (busy || pending || windowMoving || ports.otherPending() || dirty()) return;
    if (plan.kind === 'review') { feedback = '記録の状態と所属・更新の競合を確認してください。'; render(); return; }
    const edges = Object.values(provider().state.captionMemberships).filter(e => e.sceneId === sceneId && e.resourceId === plan.captionId && fieldValue(e.lifecycle)?.state === 'active');
    if (mutationBlock() || plan.kind === 'exclude' && edges.length !== 1) return;
    const command: MetadataEdit = plan.kind === 'include' ? { kind: 'include', sceneId, resourceKind: 'caption', resourceId: plan.captionId,
      membershipId: id('scm'), orderKey: 'Z', eventId: id('evt') } : { kind: 'exclude', resourceKind: 'caption', membershipId: edges[0]!.id, eventId: id('evt') };
    void run(command, () => {
      if (plan.kind === 'exclude') {
        if (memory().selectedCaptionId === plan.captionId) { memories.set(sceneId, { ...memory(), selectedCaptionId: null }); captionSurface = 'list'; resetDraft(); }
        const m = windowMemory(); windowMemories.set(sceneId, { ...m, retained: m.retained.filter(c => c !== plan.captionId), dismissed: m.dismissed.filter(c => c !== plan.captionId),
          order: m.order.filter(c => c !== plan.captionId), placements: m.placements.filter(c => c.captionId !== plan.captionId) });
      }
      if (plan.kind === 'include') {
        includeMemories.set(sceneId, newCaptionIncludeMemory(sceneId));
        inclusion.root.open = false;
        addSettings.open = false;
        queueMicrotask(() => { if (!disposed) (addSettings.children[0] as HTMLElement).focus?.({preventScroll:true}); });
      } else if (fromSelectedRow) queueMicrotask(() => { if (!disposed) list.focusSearch(); });
      feedback = plan.kind === 'include' ? 'このシーンに追加しました。' : 'このシーンから外しました。記録は残っています。';
    });
  }
  const inclusion = createCaptionIncludeControls(document, changeInclusion, 'add');
  inclusion.root.setAttribute('aria-label', '既存の記録を追加');
  editOnly(sceneManagement, sceneForm, pinArea, pinTask, mediaLabel, cancelMedia, heicHelp, beginDelete, deletionBox, retry, revise);
  const excludeSelected = button('このシーンから外す', () => {
    const selected = memory().selectedCaptionId;
    if (!selected || dirty() || mutationBlock()) return;
    const context = includeContext(), select = planCaptionInclude(context, { kind: 'select', captionId: selected });
    if (select.kind !== 'change' || !captionIncludePlanIsCurrent(select, context)) return;
    includeMemories.set(sceneId, select.memory);
    changeInclusion(planCaptionInclude(includeContext(), { kind: 'exclude' }), true);
  });
  const recordTools=make('div');recordTools.className='lv-record-tools';recordTools.setAttribute('aria-label','選択した記録の操作');recordTools.append(movePin,addSettings);
  advancedSheet.append(inclusion.root, parent, excludeSelected);
  editOnly(addSettings, excludeSelected, inclusion.root);
  const captionToolbar=make('div');captionToolbar.className='lv-caption-toolbar';
  captionToolbar.append(pinArea,list.root.children[0]!);list.root.insertBefore(captionToolbar,list.root.children[0]??null);
  list.tools.append(recordTools);addPin.className='lv-caption-add';editOnly(movePin,parent);
  captionPanel.className='lv-caption-task';
  addSettings.addEventListener('toggle', positionRecordSheets);
  addSettings.addEventListener('click', event => {
    if ((event.target as Element)?.closest?.('summary') && composingInput()) event.preventDefault();
  });
  addSettings.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || composingInput() || busy || pending || ports.otherPending()) return;
    event.preventDefault(); addSettings.open = false; advancedSummary.focus?.({ preventScroll: true });
  });
  const refreshPicker = () => {
    if (addSettings.open && inclusion.root.open && !disposed) inclusion.render(includeContext());
  };
  // Native disclosure events can coalesce. Always read the current open state.
  inclusion.root.addEventListener('toggle', refreshPicker);
  addSettings.addEventListener('toggle', refreshPicker);
  function positionRecordSheets(){
    const win=document.defaultView, sheet=advancedSheet; if(!win || !addSettings.open)return;
    const rect=advancedSummary.getBoundingClientRect?.(); if(!rect)return;
      const width=Math.min(380,Math.max(120,win.innerWidth-24)),above=win.innerHeight-rect.bottom<180&&rect.top>win.innerHeight/2;
      const max=Math.max(100,Math.min(420,above?rect.top-20:win.innerHeight-rect.bottom-20));
      sheet.style.width=`${width}px`;sheet.style.left=`${Math.max(12,Math.min(win.innerWidth-width-12,rect.right-width))}px`;sheet.style.maxHeight=`${max}px`;
      sheet.style.top=above?'auto':`${rect.bottom+8}px`;sheet.style.bottom=above?`${win.innerHeight-rect.top+8}px`:'auto';
  }
  const closeRecordSheets=(event:Event)=>{
    if(composingInput())return;
    const target=event.target as Node|null;if(!target)return;
    if(addSettings.open && !addSettings.contains(target))addSettings.open=false;
  };
  document.addEventListener?.('pointerdown',closeRecordSheets,true);
  document.addEventListener?.('focusin',closeRecordSheets);
  const captionContent=make('div');captionContent.className='lv-caption-content';
  const captionSubject = make('div'); captionSubject.className = 'lv-caption-subject'; captionSubject.append(detailHeading, locatePin);
  const captionHeading=make('div');captionHeading.className='lv-caption-heading';captionHeading.append(captionSubject,captionNavigation);
  detail.mediaSlot.append(media);captionContent.append(captionHeading);
  for(const child of Array.from(detail.root.children))if(child!==detail.actions&&child!==detail.confirmation)captionContent.append(child);
  captionContent.append(conflicts);detail.root.append(captionContent,detail.actions,detail.confirmation);detailPane.append(detail.root);
  const sidebarToolbar=make('div');sidebarToolbar.className='lv-sidebar-toolbar';sidebarToolbar.append(sceneArea,taskTabs);
  captionPanel.append(list.root,detailPane);sidebar.append(sidebarToolbar,retainedEdit,captionPanel);
  const stageOverlay=make('div');stageOverlay.className='lv-stage-overlay';stageOverlay.append(viewportTools,pinTask);
  stageDisplay.append(stageOverlay); stage.append(stageDisplay); body.append(stage, sidebar); root.append(header, compactNavigation, body, mediaViewer.root);
  let feedbackTimer: number | undefined, passiveFeedback: string | null = null;
  let mounted = false, observationFrame:number|null=null, observationEpoch=0;
  let installedViewportInput: WorkspaceViewportState | undefined;
  let overlayBaseline: { input:WorkspaceViewportState; ready:boolean; cameraReady:boolean; selectedPinId?:string; gizmo:Parameters<ReturnType<typeof createCameraGizmo>['render']>[0] } | undefined;
  let lastPresentationGeneration=-1;
  function cancelObservation(){
    const frame=observationFrame;observationFrame=null;observationEpoch++;
    if(frame!==null&&typeof globalThis.cancelAnimationFrame==='function')globalThis.cancelAnimationFrame(frame);
  }
  function viewportChanged(){
    if(!mounted||disposed||rendering||observationFrame!==null)return;
    if(typeof globalThis.requestAnimationFrame!=='function'){render();return;}
    const epoch=observationEpoch;
    observationFrame=globalThis.requestAnimationFrame(()=>{
      if(disposed||epoch!==observationEpoch)return;
      observationFrame=null;render(); // Read current state; never retain an authority snapshot.
    });
  }
  let beforePinDrag: WorkspacePinProposal | null = null;
  const viewport = ports.createViewport(canvas, viewportChanged, (target, position, phase) => {
    if (!pin || mutationBlock() || composingInput() || !pinCurrent() || !sameTarget(target, pin.target) || !position.every(Number.isFinite)) return false;
    if (phase === 'begin') { beforePinDrag = pin; return true; }
    if (phase === 'restore' && beforePinDrag && sameTarget(target, beforePinDrag.target)) setPin(beforePinDrag);
    else setPin({ ...pin, position, point: undefined }); render(); return true;
  }, proposal => models?.propose(proposal) ?? false);
  const stopPresentation=viewport.observePresentation?.(paintViewportPresentation);
  function panelBlock(owner: ProjectTask, writes = true, allowDrag = false): string | null {
    if (windowMoving) return 'ウィンドウの操作を完了してください。';
    const global = writes ? mutationBlock() : busy || pending || ports.status().kind !== 'idle' ? '現在の更新を完了してください。' : ports.otherPending() ? 'ファイルの操作を完了してください。' : null;
    if (global) return global;
    if (owner !== 'captions' && mediaManager?.hasChanges()) return 'メディアの入力・操作を完了してください。';
    if (writes && (hasCaptionDraft(draft) || selectedMedia)) return '記録の入力を適用するか、取り消してください。';
    if (!allowDrag && viewport.read().dragging) return 'カメラ・配置の操作を終えてください。';
    if (composing || draft?.composing || positionInput() || deletion || pickerScope || recovery?.hasChanges() || sceneEdit || includeMemory().composing) return '現在の入力・操作を完了してください。';
    if ([...panels].some(([key, panel]) => key !== owner && panel.hasChanges())) return 'ほかの作業の入力を完了するか、取り消してください。';
    return null;
  }
  const panelHost: ProjectPanelHost = { ports, source: () => ({ provider: provider(), sceneId }), viewport: () => viewport, block: panelBlock,
    selectedModel: () => models?.selectedAsset?.() ?? null,
    changed: render, message(text) { feedback = text; render(); },
    execute(owner, token, action, complete) { const block = panelBlock(owner);
      if (block || token !== provider().token) { feedback = block ?? '対象が更新されています。入力を保持しています。'; render(); return; }
      void perform(action, complete);
    },
    dispatch(owner, token, command, complete) { const undo = organization?.beginAction(command) ?? null; this.execute(owner, token, () => ports.dispatch(token, command), () => { organization?.recordAction(undo); complete(); }); },
  };
  organization = createProjectOrganization(document, {
    captionPending: needsCaptionFlush, canFlushCaption, flushCaption,
    canContinueWrite: () => !externalBusy && !mutationBlock(),
    createdTagAssignment: () => pending?.owner === 'attachCreatedTag' ? busy ? 'saving' : 'retry' : undefined,
    tagSaving: readingDuringTagSave,
    ports, source: () => ({ provider: provider(), sceneId, captionId: memory().selectedCaptionId }),
    localBlocked: () => busy || !!pending || ports.otherPending() || windowMoving || hasCaptionDraft(draft) || !!selectedMedia || !!draft?.composing ||
      composing || !!sceneEdit || includeMemory().composing || positionInput() || !!deletion || !!pickerScope ||
      !!recovery?.hasChanges() || !!mediaManager?.hasChanges() || [...panels.values()].some(p => p.hasChanges()) || viewport.read().dragging,
    blocked: () => mutationBlock() || (hasCaptionDraft(draft) || selectedMedia || draft?.composing || composing || sceneEdit || includeMemory().composing ||
      positionInput() || deletion || pickerScope || recovery?.hasChanges() || mediaManager?.hasChanges() ||
      [...panels.values()].some(p => p.hasChanges()) || viewport.read().dragging ? '現在の入力・操作を完了してください。' : null),
    run,
    scene(next) { sceneId = next; resetDraft(); }, caption: selectCaption, changed: render,
    message(text, when) { feedback = text; if (!when) render(); },
  });
  sceneManagement.append(organization.sceneRoot);
  captionContent.insertBefore(organization.tagsRoot, detail.mediaSlot.nextSibling);
  captionContent.append(organization.captionRoot, deletionArea); beginDelete.hidden=true;
  help.append(organization.displayNameBadge); headerTools.append(organization.settingsRoot);
  const wrapDisclosure=(disclosure:HTMLDetailsElement)=>{const panel=make('div');panel.className='lv-header-sheet';
    for(const child of Array.from(disclosure.children).slice(1))panel.append(child);disclosure.append(panel);return panel;};
  const helpSheet=wrapDisclosure(help),settingsSheet=wrapDisclosure(organization.settingsRoot);
  function positionHeaderSheets(){
    const win=document.defaultView;if(!win)return;
    for(const [entry,panel] of [[help,helpSheet],[organization!.settingsRoot,settingsSheet]] as const){
      if (!entry.open) continue;
      const rect=entry.getBoundingClientRect?.();if(!rect)continue;
      const top=Math.min(rect.bottom+8,Math.max(12,win.innerHeight-180));panel.style.top=`${top}px`;panel.style.maxHeight=`${Math.max(120,win.innerHeight-top-12)}px`;
    }
  }
  document.defaultView?.addEventListener('resize',positionHeaderSheets);
  const renderResponsive = () => {
    if (!mobileLayout?.matches && mobilePin?.sceneId === sceneId) {
      if (memory().selectedCaptionId === mobilePin.captionId) openCaptionWindow(mobilePin.captionId);
      mobilePin = null;
    }
    render();
  };
  document.defaultView?.addEventListener('resize',renderResponsive);
  mobileLayout?.addEventListener?.('change',renderResponsive);
  document.addEventListener?.('visibilitychange', render);
  const visualViewport = document.defaultView?.visualViewport;
  function positionMobileEditor() {
    const focused = document.activeElement;
    const modelField = focused?.matches?.('input[type="number"]:not([readonly])') && panels.get('models')?.root.contains(focused) ? focused.closest('label') : null;
    const editing = mobileLayout?.matches && focused && (
      detailPane.contains(focused) && focused.matches('textarea:not([readonly]), input[type="text"]:not([readonly])') ||
      list.root.contains(focused) && focused.matches('input[type="search"]') ||
      panels.get('materials')?.root.contains(focused) && focused.matches('input[type="text"]:not([readonly])') ||
      modelField);
    const height = visualViewport?.height ?? 0;
    const covered = (document.defaultView?.innerHeight ?? 0) - height;
    if ((editing || root.dataset.keyboard) && visualViewport?.scale === 1 && height > 0 && covered > 80) {
      root.style.setProperty('--lv-visible-bottom', `${Math.floor(height + visualViewport.offsetTop)}px`);
      root.dataset.keyboard = 'true';
    } else {
      root.style.removeProperty('--lv-visible-bottom');
      delete root.dataset.keyboard;
    }
    if (modelField) modelField.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    else if (editing && (root.dataset.keyboard || (document.defaultView?.innerHeight ?? 0) <= 480))
      focused.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }
  function mobileFocusChanged() { queueMicrotask(() => { if (!disposed) positionMobileEditor(); }); }
  document.defaultView?.addEventListener('resize', positionMobileEditor);
  visualViewport?.addEventListener('resize', positionMobileEditor);
  root.addEventListener('focusin', mobileFocusChanged);
  root.addEventListener('focusout', mobileFocusChanged);
  for(const disclosure of [help,organization.settingsRoot]){
    disclosure.addEventListener('toggle',()=>{if(disclosure.open){for(const other of [help,organization!.settingsRoot])if(other!==disclosure)other.open=false;positionHeaderSheets();}});
    disclosure.addEventListener('click',event=>{if((event.target as Element)?.closest?.('summary') && (ports.otherPending()||ports.disclosureOpening?.()===false)){event.preventDefault();feedback='ファイルの操作を完了してください。';render();}});
    disclosure.addEventListener('keydown',event=>{if(event.key!=='Escape'||!disclosure.open||event.defaultPrevented||event.isComposing||composingInput())return;
      event.preventDefault();event.stopPropagation();disclosure.open=false;(disclosure.children[0] as HTMLElement|undefined)?.focus?.({preventScroll:true});});
  }
  const dismissHeaderSheets=(event:Event)=>{const target=event.target as Node|null;if(disposed||!target||composingInput()||event.defaultPrevented||
    (target as Element).closest?.('.lv-context-help-note'))return;
    for(const disclosure of [help,organization!.settingsRoot])if(disclosure.open&&!disclosure.contains(target))disclosure.open=false;
  };
  document.addEventListener?.('pointerdown',dismissHeaderSheets,true);document.addEventListener?.('focusin',dismissHeaderSheets);
  let locationCaptions: readonly CaptionListItem[] = [];
  let pinReturn: { token: string; sceneId: string; captionId: string; displayedPhoto: boolean; fit: boolean } | undefined;
  const cancelPinReturn = () => { pinReturn = undefined; };
  // A new gesture takes precedence over an earlier request waiting for the model.
  root.addEventListener('pointerdown', cancelPinReturn, true);
  root.addEventListener('keydown', cancelPinReturn, true);
  root.addEventListener('wheel', cancelPinReturn, { capture: true, passive: true });
  function locatableCaption(item: CaptionListItem | undefined) {
    if (!item || item.pin !== 'visible' && item.pin !== 'needsReview') return false;
    const color = captionColorKey(item.color), colors = memory().pinColors;
    return color !== null && (!colors || colors.includes(color));
  }
  function canLocatePin(captionId: string, fromPhoto = false) {
    if (!viewport.revealPin || viewBlocked() || dirty()) return false;
    const item = locationCaptions.find(c => c.id === captionId);
    return (!fromPhoto || item?.pin === 'visible') && locatableCaption(item);
  }
  function showPinLocation(captionId: string, displayedPhoto: boolean, fit = false) {
    if (memory().selectedCaptionId !== captionId) selectCaption(captionId, { openWindow: false });
    pinReturn = { captionId, sceneId, token: provider().token, displayedPhoto, fit };
    compactSurface = 'stage'; render(); list.revealSelected(); canvas.focus({ preventScroll: true });
  }
  mediaManager = createProjectMedia(document, panelHost, () => memory().selectedCaptionId, mediaViewer, captionId => {
    if (canLocatePin(captionId, true)) return displayedPhoto => showPinLocation(captionId, displayedPhoto);
  }); media.append(mediaManager.root);
  function recoveryBlock(group?: WorkspaceRecoveryGroup): string | null {
    const global = mutationBlock(); if (global) return global;
    if (selectedMedia || composingInput() || positionInput() || deletion || pickerScope || sceneEdit || panelInput() || mediaManager?.hasChanges() || viewport.read().dragging)
      return '現在の入力・操作を完了してください。';
    if (group?.target.kind === 'startup' && hasCaptionDraft(draft)) return '記録の変更を適用するか、取り消してください。';
    return null;
  }
  recovery = createProjectRecovery(document, { token: () => provider().token, groups: () => ports.recovery(), block: recoveryBlock,
    cancelBlock: () => busy || !!pending || windowMoving || ports.otherPending() || ports.status().kind !== 'idle',
    selectBlock: () => busy || !!pending || windowMoving || ports.otherPending() || ports.status().kind !== 'idle' || positionInput() || !!deletion || !!pickerScope || !!sceneEdit || panelInput() || !!mediaManager?.hasChanges() || viewport.read().dragging || composing || !!draft?.composing || includeMemory().composing,
    changed: render, membership: ports.prepareCaptionMembership,
    apply(token, command, complete) {
      if (recoveryBlock() || token !== provider().token) return;
      void perform(async () => ports.dispatch(token, command()), () => {
        complete(); feedback = '競合を解消しました。';
        queueMicrotask(() => {
          if (disposed || busy) return;
          if (recovery?.count()) {
            if (!reviewPanel.hidden) recovery.reveal(() => true);
          } else if (!reviewPanel.hidden) {
            closeReview();
          } else if (document.activeElement === document.body && !detailPane.hidden) detailHeading.focus({ preventScroll: true });
        });
      }, 'recovery');
    } });
  conflicts.append(recovery.root);
  const windowBlock = () => busy || pending || ports.otherPending() ? '現在の更新・ファイル操作を完了してください。' :
    draftInput() || recovery?.hasChanges() || panelInput() || mediaManager?.hasChanges() || viewport.read().dragging ? '入力・操作を確定するか、取り消してください。' : null;
  function acceptWindow(plan: CaptionWindowPlan): boolean {
    if (disposed || busy || pending || ports.otherPending() || plan.kind === 'blocked' ||
      !captionWindowPlanIsCurrent(plan, listContext().source, windowMemory(), memory().selectedCaptionId)) return false;
    if (plan.memory.placements !== windowMemory().placements && windowBlock()) return false;
    windowMemories.set(sceneId, plan.memory); render(); return true;
  }
  const windows = createCaptionWindowControls(document, acceptWindow, active => {
    windowMoving = active; if (rendering) renderAgain = true; else render();
  }, captionId => mediaManager!.gallery(captionId));
  stageDisplay.append(windows.root);
  const mobilePinCallout = createMobilePinCallout(document,
    () => { if (!mobilePin || !mobileLayout?.matches) return; task = 'captions'; captionSurface = 'detail'; compactSurface = 'panel'; render(); detailHeading.focus({ preventScroll: true }); },
    () => { const id = mobilePin?.captionId; mobilePin = null; render(); const marker = id && markerById.get(`${sceneId}:${id}`); (marker && !marker.hidden ? marker : canvas).focus({ preventScroll: true }); },
    () => { if (mobilePin && canLocatePin(mobilePin.captionId)) showPinLocation(mobilePin.captionId, false, true); });
  stageDisplay.append(mobilePinCallout.root);
  models = createProjectModels(document, panelHost); panels.set('models', models);
  pinScale = createProjectPinScale(document,panelHost); panels.set('captions',pinScale);
  list.root.insertBefore(pinScale.root, list.list);
  const drawingNotice = make('p'); drawingNotice.className = 'lv-drawing-notice';
  const views=createProjectViews(document,panelHost), materials=createProjectMaterials(document,panelHost,drawingNotice);panels.set('views',views);panels.set('materials',materials);
  const cameraPositions=make('details'),cameraSheet=make('div');cameraPositions.className='lv-camera-positions';cameraPositions.setAttribute('aria-label','カメラ位置');
  const cameraHeader=make('div'),closeCamera=button('閉じる',()=>{if(!viewBlocked()&&!views.composing()){cameraPositions.open=false;render();(cameraPositions.children[0] as HTMLElement).focus?.({preventScroll:true});}});cameraHeader.className='lv-camera-sheet-header';cameraHeader.append(make('strong','カメラ位置'),closeCamera);
  cameraSheet.className='lv-camera-sheet';cameraSheet.append(cameraHeader,views.root);cameraPositions.append(make('summary','カメラ位置'),cameraSheet);stageDisplay.append(cameraPositions);
  cameraPositions.addEventListener('toggle',()=>{if(!cameraPositions.open&&views.composing())cameraPositions.open=true;render();});
  cameraPositions.addEventListener('click',event=>{if((event.target as Element)?.closest?.('summary')&&viewBlocked())event.preventDefault();});
  cameraPositions.addEventListener('keydown',event=>{if(event.key==='Escape'&&!event.isComposing&&!views.composing()&&!viewBlocked()){event.preventDefault();cameraPositions.open=false;render();(cameraPositions.children[0] as HTMLElement).focus?.({preventScroll:true});}});
  const tabButtons = new Map<ProjectTask, HTMLButtonElement>();
  let hiddenTaskFocus: HTMLButtonElement | undefined;
  taskTabs.addEventListener('focusout', event => {
    // A breakpoint can hide the old parent before its resize handler runs.
    if (!event.relatedTarget && taskTabsInNavigation !== compactLayout())
      hiddenTaskFocus = [...tabButtons.values()].find(tab => tab === event.target);
  });
  const taskEntryBlocked = (key: ProjectTask) => compactLayout() && compactSurface === 'stage' &&
    (positionInput() || viewBlocked() && !(key === 'captions' && (readDuringOutput() || readingDuringTagSave())));
  for (const [key, label] of [['captions', '記録'], ['models', 'モデル'], ['materials', '描画']] as const) {
    const tab = button(label, () => {
      if (taskEntryBlocked(key) || (busy || pending) && !autosave?.saving && !(key === 'captions' && readingDuringTagSave()) || windowMoving ||
        ports.otherPending() && !(key === 'captions' && readDuringOutput()) || composingInput()) return;
      cancelPinReturn();
      task = key; if (compactLayout()) compactSurface = 'panel'; feedback = ''; render();
    });
    tab.setAttribute('role', 'tab'); tab.setAttribute('aria-controls', `lv-project-${key}`); tab.id = `lv-project-tab-${key}`; tabButtons.set(key, tab); taskTabs.append(tab);
    tab.addEventListener('keydown', event => {
      if (tab.disabled || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      const keys = [...tabButtons.keys()], at = keys.indexOf(key);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? keys.length - 1 : (at + (event.key === 'ArrowLeft' ? keys.length - 1 : 1)) % keys.length;
      event.preventDefault(); const button = tabButtons.get(keys[next]!)!; button.focus(); button.click();
    });
    const panel = key === 'captions' ? captionPanel : panels.get(key)!.root; panel.id = `lv-project-${key}`; panel.setAttribute('role', 'tabpanel'); panel.setAttribute('aria-labelledby', tab.id);
    if (key !== 'captions') sidebar.append(panel);
  }
  const interaction: WorkspaceFileInteraction = {
    canFlushCaption, flushCaption,
    get interactionPending() { return dirty(); },
    get acknowledgment(): WorkspaceFileInteraction['acknowledgment'] { return { state: busy ? 'checking' : pending ? 'failed' : 'idle' }; },
    refreshHistory() { if (!hasCaptionDraft(draft) && !draft?.composing) draft = null; render(); },
  };
  function guardInput(): boolean {
    const reason = mutationBlock();
    if (reason || dirty()) { feedback = reason || '入力・操作を確定するか、取り消してください。'; render(); return false; }
    return true;
  }
  function resetDraft() { autosave?.cancel(); captionEpoch++; captionToken = null; draft = null; draft = beginCaptionDraft(detailContext().source); }
  function selectCaption(captionId: string, { openWindow = true }: { openWindow?: boolean } = {}) {
    mobilePin = null;
    memories.set(sceneId, { ...memory(), selectedCaptionId: captionId }); resetDraft();
    if (openWindow) openCaptionWindow(captionId);
    captionSurface = 'detail';
  }
  function setPin(next: WorkspacePinProposal) { pin = next; originProposal = false; originNeedsOwner = false; numericTarget = null; choosing = false; rawPosition = next.position.map(String);parent.open=false;numericAdd.open=false;addSettings.open=false; }
  function proposeAtOrigin() {
    if (pinAction?.kind !== 'add') return;
    const assets = [...candidateAssets()];
    const assetId = pinAction.assetId ?? (assets.length === 1 ? assets[0] : undefined);
    if (!assetId) {
      originNeedsOwner = true;
      feedback = '原点を使うモデルを選んでください。'; render(); placementModel.focus(); return;
    }
    originNeedsOwner = false;
    beginSurfaceAction({ ...pinAction, assetId }, target => {
      setPin({ target, position: [0, 0, 0], captionId: null }); originProposal = true;
    });
  }
  function clearPin() { originNeedsOwner = false; originProposal = false; compactSurface = 'panel'; gesture = null; gestureGeneration++; pin = null; numericTarget = null; pinAction = null; surfaceOpening = null; surfaceFocus = null; choosing = false; placingCaption = null; rawPosition = ['', '', '']; adjustment.open = false; }
  function candidateAssets() {
    const p = provider(), resolved = resolveScene(p.state, p.resources, sceneId);
    return new Set(resolved.kind === 'ready' ? resolved.composition.assets.filter(a => !models?.hidden().includes(a.assetId)).map(a => a.assetId) : []);
  }
  function visibleSelectedSurface() {
    const assetId = models?.selectedSurface();
    return assetId && candidateAssets().has(assetId) ? assetId : undefined;
  }
  function beginSurfaceAction(action: PinAction, apply: (target: WorkspaceSurface) => void) {
    if (!action.assetId || !candidateAssets().has(action.assetId)) { feedback = '配置先モデルを確認してください。'; render(); return; }
    pinAction = action; surfaceOpening = { action, apply }; compactSurface = 'stage';
    finishSurfaceOpening(); render();
  }
  function finishSurfaceOpening() {
    const opening = surfaceOpening; if (!opening) return;
    const discard=()=>{if(surfaceOpening===opening)surfaceOpening=null;if(pinAction===opening.action)clearPin();if(rendering)renderAgain=true;};
    if (pinAction !== opening.action || !pinCurrent() || !candidateAssets().has(opening.action.assetId!) || mutationBlock() || composingInput() || hasCaptionDraft(draft)) { discard(); return; }
    const target = viewport.target(opening.action.assetId!); if (!target) return;
    surfaceOpening = null;
    const focusTask = document.activeElement === pinTask;
    try { opening.apply(target); if (focusTask && pinAction === opening.action) surfaceFocus = opening.action; }
    catch (error) { discard();feedback = error instanceof Error ? error.message : '位置を確認できません。'; }
    if (rendering) renderAgain = true;
  }
  function pinCurrent() {
    if (!pinAction || pinAction.token !== provider().token || pinAction.sceneId !== sceneId || pinAction.captionId && pinAction.captionId !== memory().selectedCaptionId) return false;
    if (pinAction.captionId) { const caption = provider().resources.captions[pinAction.captionId];
      if (fieldValue(caption?.lifecycle)?.state !== 'active' || sceneMembers(provider(), sceneId).anchors.get(pinAction.captionId)?.kind !== 'value' || projectCaptionSceneCount(provider(), pinAction.captionId).kind !== 'value') return false;
    }
    const target = pin?.target ?? numericTarget;
    return !target || (!pinAction.assetId || target.assetId === pinAction.assetId) && !!viewport.target(target.assetId) && sameTarget(viewport.target(target.assetId)!, target);
  }
  function parentIssue(assetId: string) {
    const p = provider(), selected = memory().selectedCaptionId, caption = selected ? p.resources.captions[selected] : undefined, anchor = fieldValue(sceneMembers(p, sceneId).anchors.get(selected ?? ''));
    if (!caption || !anchor || fieldValue(caption.lifecycle)?.state !== 'active' || anchor.kind === 'unplaced') return 'ピンの状態を確認してください。';
    if (projectCaptionSceneCount(p, caption.id).kind !== 'value') return '影響するシーンを確認してください。';
    if (anchor.kind === 'asset' && anchor.assetId === assetId) return '別の配置先モデルを選択してください。';
    if (!assetId) return '変更先モデルを選択してください。';
    return candidateAssets().has(assetId) ? null : '変更先モデルをこのシーンに表示し、状態を確認してください。';
  }
  function renderCaptionActions() {
    const p = provider(), selected = memory().selectedCaptionId, caption = selected ? p.resources.captions[selected] : undefined, anchor = fieldValue(sceneMembers(p, sceneId).anchors.get(selected ?? '')), blocked = mutationBlock();
    const candidates = candidateAssets();
    const targets = Object.values(p.resources.assets).filter(a => fieldValue(a.lifecycle)?.state === 'active' && (anchor?.kind !== 'asset' || a.id !== anchor.assetId)).map(a => ({ id: a.id,
      label: fieldValue(p.details.mutable.assetsById[a.id]?.label) as string | undefined, target: candidates.has(a.id) }));
    const numericTargets = Object.values(p.resources.assets).flatMap(a => candidates.has(a.id) ? [{ id: a.id, name: fieldValue(p.details.mutable.assetsById[a.id]?.label) as string | undefined }] : []);
    const nextNumericKey = JSON.stringify([p.token, sceneId, numericTargets]);
    if (nextNumericKey !== numericKey) { numericKey = nextNumericKey; numericModel.replaceChildren(); const empty = make('option', '追加先モデルを選択'); empty.value = ''; numericModel.append(empty);
      for (const t of numericTargets) { const option = make('option', t.name ?? '名称を確認'); option.value = t.id; numericModel.append(option); } numericModel.value = ''; }
    numericModel.disabled = !!blocked || dirty(); beginNumeric.disabled = numericModel.disabled || !numericModel.value || numericScope !== numericKey;
    addPin.disabled = addPin.disabled || !numericTargets.length; addColor.disabled = addPin.disabled; addColor.value = addColorValue();
    const key = JSON.stringify([p.token, sceneId, selected, targets]);
    if (key !== parentKey) { const empty = make('option', '変更先モデルを選択'); empty.value = ''; parentTarget.replaceChildren(empty); parentTarget.value = '';
      for (const item of targets) { const option = make('option', item.label || '名称を確認'); option.value = item.id; option.disabled = !item.target; parentTarget.append(option); } parentKey = key;
    }
    parent.hidden = !selected || anchor?.kind === 'unplaced';
    parentTarget.disabled = !!blocked || dirty(); startParent.disabled = parentTarget.disabled || parentScope !== parentKey || !!parentIssue(parentTarget.value);
    parentNote.textContent = parentIssue(parentTarget.value) ?? ''; parentNote.hidden = !parentNote.textContent;
    movePin.disabled = !!blocked || dirty() || !caption || fieldValue(caption.lifecycle)?.state !== 'active' || !anchor || anchor.kind === 'project' || projectCaptionSceneCount(p, caption.id).kind !== 'value';
    beginDelete.hidden = true; beginDelete.disabled = !!blocked || dirty() || !selected;
    deletionBox.hidden = !deletion;
    confirmDelete.disabled = !!blocked || !deletion || composingInput() || viewport.read().dragging || deletion.token !== p.token || deletion.sceneId !== sceneId || deletion.captionId !== selected;
    cancelDelete.disabled = busy || !!pending || ports.status().kind !== 'idle' || ports.otherPending() || composing;
    if (deletion) {
      const { impact } = deletion; deletionTitle.textContent = `「${deletion.title}」をプロジェクト全体から削除しますか？`;
      const rows = impact.memberships.map(e => `シーン：${fieldValue(p.state.scenes[e.sceneId]?.name) ?? '名称を確認'}`);
      rows.push(...impact.attachments.map(e => { const media = fieldValue(p.details.immutable.mediaResourcesById[e.mediaResourceId]); return `添付：${typeof media?.label === 'string' ? media.label : 'メディア'}`; }),
        ...impact.tags.map(e => `タグの登録：${String(fieldValue(p.details.mutable.captionTagsById[e.tagId]?.label) ?? '名称を確認')}`));
      deletionEffects.replaceChildren(...rows.map(text => make('li', text)));
      deletionDiagnosticList.replaceChildren(...[...impact.memberships.map(e=>`シーン ${e.sceneId} / 登録 ${e.id}`),...impact.attachments.map(e=>`添付 ${e.id}`),...impact.tags.map(e=>`タグ登録 ${e.id}`)].map(text=>make('li',text)));
      deletionNote.textContent = deletion.token !== p.token ? '内容が更新されています。取り消して、影響を確認し直してください。' :
        `${impact.memberships.length}件のシーン登録・添付${impact.attachments.length}件・タグ登録${impact.tags.length}件も削除します。メディア本体とタグは残ります。この画面の「記録の変更を元に戻す」で戻せます。別の更新や未解決の内容がある場合は戻せません。`;
    }
    const issues = p.issues.filter(i => i.kind === 'orphan' || i.code === 'concurrent-delete-edit' || i.code === 'pending-orphan-reference' ||
      i.code === 'atomic-field-conflict' && i.path[2] === 'lifecycle' && ['captionsById', 'sceneCaptionMembershipsById', 'captionAttachmentsById', 'captionTagMembershipsById'].includes(i.path[0]!));
    referenceIssues.hidden = !issues.length;
    referenceMessages.replaceChildren(...[...new Set(issues.map(i => i.code === 'concurrent-delete-edit' ? '削除と編集が競合しています。内容は履歴に保持しています。' : i.code === 'atomic-field-conflict' ? '削除・復元の状態が競合しています。' : '参照先の確認が必要です。関係する内容は履歴に保持しています。'))].map(text => make('p', text)));
    referenceDiagnosticList.replaceChildren(...issues.map(i=>make('li',`${i.code}: ${i.path.join(' / ')}`)));
  }
  function positionValid() { return rawPosition.every(v => /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(v.trim()) && Number.isFinite(Number(v))); }
  async function perform(action: () => Promise<unknown>, complete: () => void, owner?: EditOwner, after?: () => Promise<void>) {
    if (disposed) return;
    document.defaultView?.clearTimeout(feedbackTimer); passiveFeedback = null; storageFailure=undefined; busy = true;
    feedback = owner === 'attachCreatedTag' ? 'タグを作成しました。記録に付けています。' : '変更を適用しています。';
    pending = { action, complete, owner, after };
    let succeeded = false;
    let residency: { release(): void } | undefined;
    try { render(); if (owner === 'media') residency = await mediaWork.acquire(new AbortController().signal);
      if (disposed) return;
      await action(); if (!disposed) { complete(); pending = null; const completed = feedback;
      succeeded = true; passiveFeedback = completed;
      feedbackTimer = document.defaultView?.setTimeout(() => { if (!disposed && !busy && !pending && feedback === completed) { feedback = ''; passiveFeedback = null; render(); } }, 6000);
    } }
    catch (error) { passiveFeedback = null; if (!disposed) {
      const failure=failurePresentation(error,'変更を保存できません。入力を保持しています。再試行してください。'),state=ports.status();
      storageFailure={diagnostic:state.kind==='failed'?state.error:undefined,text:failure.message,details:failure.diagnostic};feedback=failure.message;
    } }
    finally {
      residency?.release(); busy = false;
      // The follow-up shows the next phase or the reason it could not start.
      if (!disposed && !(succeeded && after)) render();
      if (!disposed && !succeeded && owner === 'recovery' && !reviewPanel.hidden) {
        closeReview();
        const next = !retry.hidden && !retry.disabled ? retry : !revise.hidden && !revise.disabled ? revise : status;
        if (next === status) status.tabIndex = -1;
        next.focus({ preventScroll: false });
      }
    }
    // Each acknowledged command owns its retry. Continue only after its guards
    // and pending state have settled; never nest a second perform in complete().
    if (succeeded && !disposed && after) {
      try { await after(); }
      catch (error) {
        if (!disposed) { feedback = error instanceof Error ? error.message : 'メディアの選択を保持しています。'; render(); }
      }
    }
  }
  async function run(command: MetadataEdit, complete: () => void, after?: () => Promise<void>, purpose?: 'attachCreatedTag') {
    if (mutationBlock()) return;
    const token = provider().token;
    const undo = organization?.beginAction(command) ?? null;
    const tagEdit = command.kind === 'createTag' || command.kind === 'editTag' || command.kind === 'deleteTag' || command.kind === 'setCaptionTag';
    const owner = purpose ?? (tagEdit ? 'tag' : undefined);
    await perform(() => ports.dispatch(token, command), () => { organization?.recordAction(undo); complete(); }, owner, after);
  }
  async function retryPending() {
    if (busy || !pending || ports.readOnly || ports.otherPending()) return;
    const work = pending;
    await perform(() => ports.status().kind === 'failed' ? ports.retry() : work.action(), work.complete, work.owner, work.after);
  }
  async function runRetry() {
    if (autosave?.failed && (pending?.owner === 'caption' || pending?.owner === 'media')) await autosave.retry();
    else await retryPending();
  }
  function acceptCaptionToken() {
    captionToken = provider().token;
    if (selectedMedia) selectedMedia.token = captionToken;
    if (pickerScope && pickerScope.sceneId === sceneId && pickerScope.captionId === memory().selectedCaptionId) pickerScope.token = captionToken;
  }
  async function saveNextCaption(): Promise<'saved' | 'blocked' | 'failed'> {
    if (captionInputBlock() || busy || pending || !draft || draft.composing) return 'blocked';
    draft = settleCaptionAutosaveNoops(draft, detailContext().source);
    if (!hasCaptionDraft(draft) && !selectedMedia) return 'saved';
    const media = selectedMedia;
    if (media?.recordApplied) {
      await applySelectedMedia(media);
      return pending || ports.status().kind === 'failed' ? 'failed' : selectedMedia === media ? 'blocked' : 'saved';
    }
    const plan = planCaptionApply(detailContext());
    if (plan.kind === 'blocked') return 'blocked'; // The detail already shows the input issue beside its field.
    if (!Object.keys(plan.changes).length) {
      if (!media) return 'blocked';
      await applySelectedMedia(media);
      return pending || ports.status().kind === 'failed' ? 'failed' : selectedMedia === media ? 'blocked' : 'saved';
    }
    const edits = { ...(plan.changes.title !== undefined ? { title: plan.changes.title } : {}),
      ...(plan.changes.body !== undefined ? { body: plan.changes.body } : {}),
      ...(plan.changes.color !== undefined ? { colorSrgb: colorBytes(plan.changes.color) } : {}) };
    const command: MetadataEdit = { kind: 'editCaption', captionId: plan.captionId, edits };
    const undo = organization?.beginAction(command) ?? null;
    applyingCaption = plan;
    await perform(() => ports.dispatch(plan.token, command), () => {
      if (!draft || draft.captionId !== plan.captionId || sceneId !== plan.sceneId) throw Error('入力の対象が変わっています。');
      draft = acceptCaptionAutosave(plan, draft, detailContext().source);
      organization?.recordAction(undo); acceptCaptionToken();
      if (media && selectedMedia === media) media.recordApplied = true;
      feedback = '';
    }, 'caption');
    applyingCaption = null;
    return pending || ports.status().kind === 'failed' ? 'failed' : 'saved';
  }
  function sceneBlock() {
    return mutationBlock() || (hasCaptionDraft(draft) || selectedMedia || draft?.composing || panelInput() || mediaManager?.hasChanges() || composing || includeMemory().composing || positionInput() || deletion || pickerScope || recovery?.hasChanges() || viewport.read().dragging ? '現在の入力・操作を完了してください。' : null);
  }
  function clearSceneEdit() { sceneEdit = null; sceneInputScope = null; sceneName.value = ''; }
  function beginSceneChange(kind: 'create' | 'rename' | 'default') {
    if (!guardInput()) return;
    const p = provider(), scene = p.state.scenes[sceneId];
    if (!scene || fieldValue(scene.lifecycle)?.state !== 'active' || kind === 'rename' && scene.name.kind !== 'value' || kind === 'default' && p.state.defaultSceneId.kind !== 'value') return;
    sceneEdit = { kind, token: p.token, sceneId, name: kind === 'create' ? '' : fieldValue(scene.name) ?? '', composing: false };
    sceneInputScope = { token: p.token, sceneId }; sceneManagement.open = true; render(); if (kind !== 'default') sceneName.focus();
  }
  const captureSceneInput = () => { if (!sceneEdit) sceneInputScope = { token: provider().token, sceneId }; };
  sceneName.addEventListener('focus', captureSceneInput); sceneName.addEventListener('pointerdown', captureSceneInput);
  function editSceneName(active = sceneEdit?.composing ?? false) {
    if (!sceneEdit) return;
    const settling = !!sceneEdit.composing && !active;
    if ((sceneBlock() || sceneEdit?.kind === 'default') && !settling) return;
    sceneEdit = { ...(sceneEdit ?? { kind: 'create', ...(sceneInputScope ?? { token: provider().token, sceneId }) }), name: sceneName.value, composing: active };
    render();
  }
  sceneName.addEventListener('input', () => editSceneName());
  sceneName.addEventListener('compositionstart', () => editSceneName(true));
  sceneName.addEventListener('compositionend', () => editSceneName(false));
  sceneForm.addEventListener('submit', event => {
    event.preventDefault(); const captured = sceneEdit, p = provider();
    if (!captured || sceneBlock() || captured.composing || captured.token !== p.token || captured.sceneId !== sceneId || captured.kind !== 'default' && !captured.name.trim()) return;
    try {
      let command: MetadataEdit;
      if (captured.kind === 'create') {
        const issues: Issue[] = [], edges = memberships(p.state, p.state.assetMemberships, sceneId, p.resources.assets, issues);
        if (issues.length) throw Error('モデルの登録を確認してからシーンを作成してください。');
        const orders = Object.values(p.state.scenes).filter(s => fieldValue(s.lifecycle)?.state !== 'deleted').map(s => {
          if (s.orderKey.kind !== 'value') throw Error('シーンの順序を確認してください。'); return s.orderKey.value;
        }).sort();
        command = { kind: 'createScene', sceneId: id('scn'), activeSceneId: sceneId, sourceSceneId: sceneId, name: captured.name,
          orderKey: ports.viewOrder(orders.at(-1) ?? null, null), membershipIds: edges.map(() => id('sam')), eventId: id('evt') };
      } else command = captured.kind === 'rename' ? { kind: 'renameScene', sceneId, name: captured.name } : { kind: 'setDefaultScene', sceneId };
      void run(command, () => {
        clearSceneEdit(); if (command.kind === 'createScene') { sceneId = command.sceneId; draft = null; }
        feedback = captured.kind === 'create' ? 'シーンを追加しました。' : captured.kind === 'rename' ? 'シーン名を変更しました。' : '開始シーンを設定しました。';
      });
    } catch (error) { feedback = (error as Error).message; render(); }
  });
  function mediaChoiceBlocked(captions?: ReturnType<typeof projectCaptions>) {
    return disposed || (autosave ? !!captionInputBlock() || !!selectedMedia : !!mutationBlock()) || !!sceneEdit || includeMemory().composing || !!deletion || panelInput() || !!mediaManager?.hasChanges() ||
      positionInput() || !!recovery?.hasChanges() || composingInput() || viewport.read().dragging || detailContext(captions).source.kind !== 'ready';
  }
  mediaInput.addEventListener('click', event => {
    if (mediaChoiceBlocked()) { event.preventDefault(); return; }
    pickerScope = { token: provider().token, sceneId, captionId: memory().selectedCaptionId! }; render();
  });
  function canCancelMedia() {
    if (disposed || busy || ports.readOnly || ports.status().kind !== 'idle' || ports.otherPending() || windowMoving || composingInput()) return false;
    if (!pending) return true;
    return pending.owner === 'media' && (!hasCaptionDraft(draft) || !!autosave) && !positionInput() && !deletion && !sceneEdit &&
      !panelInput() && !mediaManager?.hasChanges() && !recovery?.hasChanges() && !viewport.read().dragging;
  }
  function cancelMediaSelection() { if (canCancelMedia()) { if (pending?.owner === 'media') pending = null;
    const recordApplied = selectedMedia?.recordApplied; selectedMedia = null; pickerScope = null; mediaInput.value = ''; heicHelp.hidden = true;
    autosave?.clearFailure(); autosave?.changed();
    feedback = recordApplied ? 'メディアの選択を取り消しました。適用済みの記録は保持しています。' : ''; render(); } }
  mediaInput.addEventListener('cancel', () => { if (!disposed && (autosave || !busy && !pending)) {
    pickerScope = null; mediaInput.value = ''; autosave?.changed(); render();
  } });
  mediaInput.addEventListener('change', () => {
    if (disposed) return;
    const file = mediaInput.files?.[0], scope = pickerScope;
    if (!file) { if (autosave || !busy && !pending) { pickerScope = null; autosave?.changed(); render(); } return; }
    if (!scope || (autosave ? captionInputBlock() || selectedMedia : mutationBlock())) return;
    if (scope.token !== provider().token || scope.sceneId !== sceneId || scope.captionId !== memory().selectedCaptionId) { feedback = '対象が変わっています。元の記録を選び直してください。'; render(); return; }
    const orders = projectAttachments(provider(), scope.captionId).map(a => a.order).sort();
    selectedMedia = { ...scope, attachmentId: id('att'), eventId: id('evt'), orderKey: (orders.at(-1) ?? '') + 'U',
      file, recordApplied: selectedMedia?.recordApplied ?? false };
    if (autosave && !captionToken) captionToken = provider().token;
    pickerScope = null; feedback = ''; render(); if (autosave) void autosave.flush();
  });
  async function applySelectedMedia(media: SelectedMedia) {
    if (disposed || selectedMedia !== media || busy || pending) return;
    if (media.token !== provider().token || media.sceneId !== sceneId || media.captionId !== memory().selectedCaptionId ||
        mutationBlock() || composingInput() || !autosave && hasCaptionDraft(draft)) {
      feedback = 'メディアの選択は保持しています。対象と入力の状態を確認してください。'; render(); return;
    }
    const input = { sceneId: media.sceneId, captionId: media.captionId, attachmentId: media.attachmentId,
      eventId: media.eventId, orderKey: media.orderKey,
      file: { name: media.file.name, size: media.file.size, arrayBuffer: media.file.arrayBuffer.bind(media.file) } };
    const undo = organization?.beginAction({ kind: 'newMediaAttachment', captionId: media.captionId, attachmentId: media.attachmentId }) ?? null;
    await perform(() => ports.addMedia(media.token, input), () => {
      organization?.recordAction(undo);
      if (selectedMedia === media) selectedMedia = null;
      mediaInput.value = ''; heicHelp.hidden = true;
      if (autosave) { acceptCaptionToken(); feedback = ''; }
      else { resetDraft(); feedback = media.recordApplied ? '変更を適用しました。' : 'メディアを追加しました。'; }
  }, 'media');
  }
  const modifiedPointer = (event: PointerEvent) => event.altKey || event.ctrlKey || event.metaKey;
  const invalidateGesture = () => { gesture = null; gestureGeneration++; };
  canvas.addEventListener('pointerdown', event => {
    if (disposed) return;
    const hadMarkerNavigation = !!markerNavigation;
    if (markerNavigation) skipMarkerClick = markerNavigation.node;
    finishMarkerNavigation();
    pressedPointers.add(event.pointerId); invalidateGesture();
    try { canvas.setPointerCapture?.(event.pointerId); }
    catch { pressedPointers.delete(event.pointerId); if (!pressedPointers.size) viewport.reservePointer(false); return; }
    if (hadMarkerNavigation) return;
    const read = viewport.read(), direct = event.shiftKey && !pinAction && !dirty();
    if (pressedPointers.size === 1 && event.isPrimary && event.button === 0 && (choosing || direct) && !read.dragging) {
      viewport.reservePointer(true); canvas.setPointerCapture?.(event.pointerId);
    }
    if (pressedPointers.size !== 1 || !event.isPrimary || event.button !== 0 || modifiedPointer(event) || (!direct && !choosing) || mutationBlock() || composingInput()) return;
    const rect = canvas.getBoundingClientRect();
    if (!read.ready || read.dragging || read.token !== provider().token || !read.pickToken || !direct && !pinCurrent() ||
      ![event.clientX, event.clientY, rect.left, rect.top, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) return;
    gesture = { pointerId: event.pointerId, action: pinAction, token: read.token, sceneId, receipt: read.pickToken, x: event.clientX, y: event.clientY,
      left: rect.left, top: rect.top, width: rect.width, height: rect.height, generation: gestureGeneration, shifted: Boolean(event.shiftKey), color: addColorValue() };
  }, true);
  const cancelPointer = (event: PointerEvent) => { if (disposed) return; pressedPointers.delete(event.pointerId); invalidateGesture(); if (!pressedPointers.size) viewport.reservePointer(false); };
  canvas.addEventListener('pointercancel', cancelPointer, true);
  canvas.addEventListener('lostpointercapture', event => { if (pressedPointers.has(event.pointerId)) cancelPointer(event); }, true);
  const movePointer = (event: PointerEvent) => {
    if (disposed) return;
    if (gesture?.pointerId === event.pointerId && (Boolean(event.shiftKey) !== gesture.shifted || modifiedPointer(event) ||
      !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY) || Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > 4)) invalidateGesture();
  };
  canvas.addEventListener('pointermove', movePointer, true);
  canvas.addEventListener('pointerup', event => {
    if (disposed) return;
    const down = gesture; movePointer(event); pressedPointers.delete(event.pointerId);
    if (!pressedPointers.size) viewport.reservePointer(false);
    if (!down || down !== gesture || !event.isPrimary || event.button !== 0 || down.pointerId !== event.pointerId || pressedPointers.size || modifiedPointer(event)) { invalidateGesture(); return; }
    gesture = null;
    queueMicrotask(() => {
      if (disposed || down.generation !== gestureGeneration || pressedPointers.size || down.action !== pinAction || down.sceneId !== sceneId || mutationBlock() || composingInput()) return;
      const direct = down.shifted && !down.action;
      if (direct ? dirty() || down.color !== addColorValue() : !choosing || !pinCurrent()) return;
      const read = viewport.read(), rect = canvas.getBoundingClientRect();
      if (!read.ready || read.dragging || read.token !== down.token || read.pickToken !== down.receipt || provider().token !== down.token ||
        rect.left !== down.left || rect.top !== down.top || rect.width !== down.width || rect.height !== down.height) return;
      try { const hit = viewport.pick(event.clientX - rect.left, event.clientY - rect.top, pinAction ? pinAction.assetId : visibleSelectedSurface(), direct);
        if (!hit) {
          const after = viewport.read();
          if (!after.ready || after.dragging || after.token !== down.token || after.pickToken !== down.receipt ||
              provider().token !== down.token || sceneId !== down.sceneId) return;
          if (!direct && pinAction?.kind === 'add') proposeAtOrigin();
          else { feedback = 'この場所にはピンを置けません。別の場所を選んでください。'; render(); }
          return;
        }
        if (pinAction?.assetId && hit.target.assetId !== pinAction.assetId || hit.target.token !== provider().token || hit.target.sceneId !== sceneId || !hit.position.every(Number.isFinite)) return;
        if (direct) { pinAction = { kind: 'add', token: down.token, sceneId, captionId: null, color: down.color }; placingCaption = null; }
        setPin({ ...hit, point: pinAction?.kind === 'reparent' ? undefined : hit.point, captionId: placingCaption }); render();
      } catch (error) { feedback = (error as Error).message; render(); }
    });
  }, true);
  const cameraGizmo = createCameraGizmo(document, axis => viewAction(() => viewport.camera(axis)), () => viewAction(() => viewport.camera('fit')),event=>{
    if(event.phase==='end')return viewport.navigateCamera?.(event)??false;
    if(cameraNavigationBlocked()||event.phase==='begin'&&viewport.read().dragging)return false;
    try{return viewport.navigateCamera?.(event)??false;}catch(error){viewportFeedback=(error as Error).message;return false;}
  });
  cameraGizmo.root.append(views.cameraControls);stageDisplay.append(cameraGizmo.root);
  const cameraNavigationBlocked=()=>disposed||(busy||!!pending)&&!autosave?.saving||windowMoving||ports.otherPending()||composingInput()||pressedPointers.size>0;
  function finishMarkerNavigation() {
    const held = markerNavigation; if (!held) return; markerNavigation = null;
    pressedPointers.delete(held.pointer);
    if (held.started) { skipMarkerClick = held.node; viewport.navigateCamera?.({ phase: 'end', id: held.id }); }
    if (held.node.hasPointerCapture?.(held.pointer)) held.node.releasePointerCapture?.(held.pointer);
    if (!pressedPointers.size) viewport.reservePointer(false);
  }
  function activateMarker(marker: HTMLButtonElement, event: MouseEvent) {
    if (skipMarkerClick === marker) { skipMarkerClick = null; return; }
    if (disposed || windowMoving || ports.otherPending()) return;
    let captionId = marker.dataset.captionId;
    if (!captionId) return;
    if ('pointerType' in event && event.pointerType === 'touch') {
      let closest = Infinity;
      for (const pin of viewport.read().pins) {
        const candidate = markerById.get(`${sceneId}:${pin.id}`);
        if (!pin.visible || !candidate || !candidate.isConnected) continue;
        const rect = candidate.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) continue;
        const distance = Math.hypot(event.clientX - rect.left - rect.width / 2, event.clientY - rect.top - rect.height / 2);
        if (distance < closest) { closest = distance; captionId = pin.id; }
      }
    }
    const target = captionId;
    const select = () => {
      if (disposed || dirty() || busy || ports.otherPending() ||
        !projectCaptions(provider(), sceneId).some(caption => caption.id === target)) return;
      selectCaption(target, { openWindow: !mobileLayout?.matches });
      if (mobileLayout?.matches) { mobilePin = { sceneId, captionId: target }; task = 'captions'; compactSurface = 'stage'; }
      render();
      if (mobileLayout?.matches) mobilePinCallout.focus();
      else list.revealSelected();
    };
    if (needsCaptionFlush()) void afterCaptionFlush(select); else select();
  }
  function bindMarkerNavigation(node: HTMLButtonElement) {
    node.addEventListener('contextmenu', event => event.preventDefault());
    node.addEventListener('keydown', () => { skipMarkerClick = null; });
    node.addEventListener('pointerdown', event => {
      skipMarkerClick = null;
      if (event.pointerType === 'touch') return;
      const blocked = cameraNavigationBlocked(), wasHeld = !!markerNavigation;
      if (wasHeld) { skipMarkerClick = markerNavigation!.node; finishMarkerNavigation(); return; }
      if (blocked || !viewport.navigateCamera || !event.isPrimary ||
        event.button !== 0 && event.button !== 2 || event.altKey || event.metaKey || event.ctrlKey ||
        event.button === 0 && (choosing || event.shiftKey) || ![event.clientX,event.clientY].every(Number.isFinite)) return;
      const current = viewport.read(); if (!(current.cameraReady ?? current.ready) || current.dragging) return;
      pressedPointers.add(event.pointerId); invalidateGesture();
      markerNavigation = { id: `marker-camera-${++markerNavigationSerial}`, pointer: event.pointerId, node,
        token: provider().token, scene: sceneId, startX: event.clientX, startY: event.clientY,
        x: event.clientX, y: event.clientY, kind: event.button === 2 ? 'pan' : 'orbit', started: false };
      try { node.setPointerCapture?.(event.pointerId); } catch { finishMarkerNavigation(); return; }
      if (event.button === 2) event.preventDefault();
    });
    node.addEventListener('pointermove', event => {
      const held = markerNavigation; if (!held || event.pointerId !== held.pointer) return;
      if (disposed || (busy || pending) && !autosave?.saving || windowMoving || ports.otherPending() || composingInput() ||
        pressedPointers.size !== 1 || held.token !== installedViewportInput?.token || held.scene !== sceneId ||
        ![event.clientX,event.clientY].every(Number.isFinite) || event.buttons === 0) { finishMarkerNavigation(); return; }
      if (!held.started) {
        if (Math.hypot(event.clientX-held.startX,event.clientY-held.startY) <= 4) return;
        skipMarkerClick = node;
        held.started = viewport.navigateCamera?.({ phase: 'begin', id: held.id, kind: held.kind }) === true;
        if (!held.started) { finishMarkerNavigation(); return; }
      }
      const dx = event.clientX-held.x, dy = event.clientY-held.y; held.x = event.clientX; held.y = event.clientY;
      event.preventDefault();
      if (!viewport.navigateCamera?.({ phase: 'move', id: held.id, dx, dy })) finishMarkerNavigation();
    });
    const end = (event: PointerEvent) => {
      pressedPointers.delete(event.pointerId); invalidateGesture();
      if (markerNavigation?.pointer === event.pointerId) finishMarkerNavigation();
      if (!pressedPointers.size) viewport.reservePointer(false);
    };
    node.addEventListener('pointerup', end); node.addEventListener('pointercancel', end); node.addEventListener('lostpointercapture', end);
  }
  const viewBlocked = () => cameraNavigationBlocked() || viewport.read().dragging;
  function paintLocatePin(pin: WorkspaceViewportPresentation['pins'][number] | undefined, compactRecord: boolean) {
    const show = !!viewport.revealPin && (compactRecord || !!pin && (!pin.visible || windows.coversPin(pin)));
    if (locatePin.hidden === show) locatePin.hidden = !show;
    const label = pin?.depthVisible === false ? '全体表示' : 'この位置を表示';
    if (!show) return;
    if (label !== locatePin.textContent) locatePin.textContent = label;
    const windowBody = pin && !compactRecord && !windows.root.hidden ? windows.windowContent(pin.id) : undefined;
    const card = windowBody?.parentElement;
    if (windowBody && card?.dataset.active === 'true') {
      if (locatePin.parentElement !== card) card.insertBefore(locatePin, windowBody);
    } else if (locatePin.parentElement !== captionSubject) {
      captionSubject.append(locatePin);
    }
  }
  function paintViewportPresentation(frame:WorkspaceViewportPresentation):boolean {
    const baseline=overlayBaseline;
    if(!mounted||disposed||rendering||!baseline?.ready||!baseline.cameraReady||frame.input!==installedViewportInput||frame.input!==baseline.input||
      frame.input.token!==baseline.input.token||frame.input.sceneId!==sceneId||!frame.input.available||frame.input.visible===false||
      frame.generation<=lastPresentationGeneration||![frame.width,frame.height].every(n=>Number.isFinite(n)&&n>0))return false;
    const moves:{node:HTMLButtonElement;x:number;y:number;visible:boolean}[]=[];
    const ids=new Set<string>();
    let selectedPin: WorkspaceViewportPresentation['pins'][number] | undefined;
    for(const pin of frame.pins){
      if(!Number.isFinite(pin.x)||!Number.isFinite(pin.y)||ids.has(pin.id))return false;ids.add(pin.id);
      if (pin.id===baseline.selectedPinId) selectedPin=pin;
      const node=markerById.get(`${sceneId}:${pin.id}`);
      if(!node){if(pin.visible)return false;continue;}
      moves.push({node,x:pin.x,y:pin.y,visible:pin.visible});
    }
    for(const key of markerById.keys())if(key.startsWith(sceneId+':')&&!ids.has(key.slice(sceneId.length+1)))return false;
    for(const move of moves){
      const retained=markerNavigation?.node===move.node||document.activeElement===move.node;
      move.node.hidden=!move.visible&&!retained;move.node.style.left=`${move.x}px`;move.node.style.top=`${move.y}px`;move.node.style.opacity=move.visible?'':'0';
    }
    windows.project({ready:true,sourceToken:frame.input.token,sceneId:frame.input.sceneId,width:frame.width,height:frame.height,pins:frame.pins});
    mobilePinCallout.project({ready:true,sourceToken:frame.input.token,sceneId:frame.input.sceneId,width:frame.width,height:frame.height,pins:frame.pins});
    paintLocatePin(selectedPin, false);
    cameraGizmo.render({...baseline.gizmo,camera:frame.camera,axis:frame.axis,navigating:frame.navigating,selectedPinOffscreen:selectedPin?.visible===false});
    lastPresentationGeneration=frame.generation;return true;
  }
  function viewAction(action: () => void) {
    if (viewBlocked()) return;
    try { action(); viewportFeedback = ''; }
    catch (error) { viewportFeedback = error instanceof Error ? error.message : '3D表示を確認してください。'; }
    render();
  }
  function render() {
    if (disposed || rendering) return;cancelObservation();rendering = true;
    try {
      const compact = compactLayout();
      let movedTaskFocus = hiddenTaskFocus;
      hiddenTaskFocus = undefined;
      if (taskTabsInNavigation !== compact) {
        movedTaskFocus = [...tabButtons.values()].find(tab => tab === document.activeElement) ?? movedTaskFocus;
        taskTabsInNavigation = compact;
        (compact ? compactNavigation : sidebarToolbar).append(taskTabs);
      }
      const p = provider(), blocked = mutationBlock(), selected = memory().selectedCaptionId;
      if (markerNavigation && (markerNavigation.token !== p.token || markerNavigation.scene !== sceneId)) finishMarkerNavigation();
      captionPanel.dataset.selected = String(!!selected);
      root.dataset.mobileLayout = String(!!mobileLayout?.matches);
      const mobileDetail = !!mobileLayout?.matches && !!selected && captionSurface === 'detail';
      if (mobileLayout?.matches) captionPanel.dataset.mobileSurface = mobileDetail ? 'detail' : 'list';
      else delete captionPanel.dataset.mobileSurface;
      detailPane.hidden = !selected || !!mobileLayout?.matches && !mobileDetail;
      list.root.hidden = mobileDetail;
      const recordActions = organization!.captionRoot;
      if (!selected && recordActions.parentElement !== captionPanel) captionPanel.append(recordActions);
      else if (selected && recordActions.parentElement !== captionContent) captionContent.insertBefore(recordActions, deletionArea);
      // Explicit drafts/operations own the layout; focus alone cannot move native activation targets.
      const retainEditor = !!autosave && detail.hasTextFocus() && captionPanel.dataset.editing === 'true';
      captionPanel.dataset.editing = String(retainEditor || hasCaptionDraft(draft) || !!selectedMedia || !!draft?.composing || positionInput() ||
        !!deletion || !!pickerScope || !!mediaManager?.hasChanges());
      displayMode(root, readDuringOutput() ? 'view' : ports.mode ?? (ports.readOnly ? 'view' : 'edit'));
      positionHeaderSheets();
      const summary = ports.projectStatus();
      projectTitle.textContent = summary.title?.trim() || '名前を確認できないプロジェクト';
      resumeNotice.textContent = ports.resumedLastProject?.() && summary.resumable && summary.title ? `最後のプロジェクトを再開しました：${summary.title}` : '';
      resumeNotice.hidden = !resumeNotice.textContent; otherProject.hidden = !ports.openProject;
      otherProject.disabled = !!ports.projectNavigationBlocked?.() || (busy || dirty()) && !canFlushCaption() || ports.otherPending() || !!ports.presentation?.()?.busy;
      const hasDraft = draftInput(false) || panelInput() || recovery?.hasChanges() || mediaManager?.hasChanges();
      const saving = busy || ports.status().kind === 'checking';
      const failed = pending || ports.status().kind === 'failed';
      const awaitingReceiveFile = summary.receiveNeedsInput && !hasDraft && !saving && !pending;
      const localText = awaitingReceiveFile ? '更新の受信を中断中。元のファイルを選び直してください。' : localSaveText(summary, !!hasDraft, saving, !!failed);
      if (resumeStatus.textContent !== localText) resumeStatus.textContent = localText;
      const fileWorking = readDuringOutput();
      const fileSubject = fileWorking || summary.backup === 'unavailable' ? '書き出し' : 'バックアップ';
      if (fileLabel.textContent !== fileSubject) fileLabel.textContent = fileSubject;
      fileStatus.setAttribute('aria-label', `${fileSubject}の状態`);
      resumeStatus.hidden = fileWorking;
      browserState.hidden = resumeStatus.hidden;
      fileStatus.hidden = !fileWorking && !!(hasDraft || saving || failed);
      savedFileState.hidden = fileStatus.hidden;
      resumeStatus.dataset.state = saving ? 'busy' : awaitingReceiveFile ? 'attention' : failed ? 'error' : hasDraft ? 'draft' : summary.resumable ? 'ready' : 'attention';
      const fileText = fileSaveText(summary, fileWorking);
      if (fileStateText.textContent !== fileText) fileStateText.textContent = fileText;
      const fileName = fileWorking ? '' : summary.backupFileName ?? '';
      if (fileNameText.textContent !== fileName) fileNameText.textContent = fileName;
      fileNameText.hidden = !fileName; fileNameText.title = fileName;
      fileStatus.dataset.fileBusy = String(fileWorking);
      fileStatus.title = !fileWorking && summary.backup === 'download-started' ? [fileName, '保存先で完了を確認してください。'].filter(Boolean).join('\n') :
        !fileWorking && summary.backup === 'unconfirmed' && summary.backupCreated === false ? '「ファイルに保存」で、このブラウザの作業をバックアップできます。' : '';
      fileStatus.dataset.state = summary.backup === 'verified' ? 'verified' : summary.backup === 'unavailable' || summary.backupOutdated ? 'attention' : 'unconfirmed';
      const nextGestureContext = JSON.stringify([p.token, sceneId, ports.readOnly, ports.imageScope(), ports.otherPending(), models?.hidden(), memory().pinColors]);
      if (gestureContext !== nextGestureContext) { gestureContext = nextGestureContext; gesture = null; gestureGeneration++; }
      const operationStatus=ports.status();
      const localTagSave = readingDuringTagSave() && operationStatus.kind !== 'failed';
      status.dataset.busy = String(busy);
      status.hidden = localTagSave;
      let operationDiagnostic: string | undefined;
      if (storageFailure?.diagnostic===operationStatus.error && (operationStatus.kind==='failed' || feedback===storageFailure?.text)) operationDiagnostic=storageFailure?.details;
      else if (operationStatus.kind==='failed' && operationStatus.error) operationDiagnostic=failurePresentation(operationStatus.error,'変更を保存できません。入力を保持しています。再試行してください。').diagnostic;
      operationFailureDetails.render(operationDiagnostic);
      const operationText = localTagSave || autosave && (pending?.owner === 'caption' || pending?.owner === 'media')
        ? '' : operationStatus.kind === 'failed' ? failureMessage(operationStatus) || feedback : feedback;
      if (status.textContent !== operationText) status.textContent = operationText;
      // The detail is visually primary during apply; its inert parent cannot own live announcements.
      status.dataset.captionApplying = String(busy && !!applyingCaption && ports.status().kind !== 'failed');
      status.dataset.passive = String(!busy && !pending && ports.status().kind === 'idle' && feedback === passiveFeedback);
      retry.hidden = !pending; retry.disabled = busy || ports.readOnly || ports.otherPending() || ports.status().retryable === false;
      if (autosave?.saving || localTagSave) retry.hidden = true;
      retry.textContent = pending?.owner === 'attachCreatedTag' ? 'タグの付与を再試行' :
        autosave && (pending?.owner === 'caption' || pending?.owner === 'media') ? '保存を再試行' : '更新を再試行';
      if (autosave?.failed && (pending?.owner === 'caption' || pending?.owner === 'media')) retry.hidden = true;
      revise.hidden = !pending || busy || ports.status().kind !== 'idle';
      const activeScenes = new Set<string>(); let sceneIndex = 0;
      for (const scene of Object.values(p.state.scenes).sort((a, b) => {
        const left = fieldValue(a.orderKey), right = fieldValue(b.orderKey); return left === undefined ? right === undefined ? a.id.localeCompare(b.id) : 1 : right === undefined ? -1 : left < right ? -1 : left > right ? 1 : a.id.localeCompare(b.id);
      })) {
        if (fieldValue(scene.lifecycle)?.state !== 'active') continue;
        activeScenes.add(scene.id); let option = sceneOptions.get(scene.id);
        if (!option) { option = make('option'); option.value = scene.id; sceneOptions.set(scene.id, option); }
        const name = fieldValue(scene.name) ?? '名称を確認'; if (option.textContent !== name) option.textContent = name;
        if (sceneChoice.children[sceneIndex] !== option) sceneChoice.insertBefore(option, sceneChoice.children[sceneIndex] ?? null);
        sceneIndex++;
      }
      for (const [key, option] of sceneOptions) if (!activeScenes.has(key)) { option.remove(); sceneOptions.delete(key); }
      sceneChoice.value = sceneId;
      sceneChoice.disabled = !activeScenes.size || (busy || dirty()) && !canFlushCaption() || ports.otherPending();
      const captions = projectCaptions(p, sceneId, models?.hidden());
      locationCaptions = captions;
      if (!draft) draft = beginCaptionDraft(detailContext(captions).source);
      if (autosave && draft && !hasCaptionDraft(draft) && !selectedMedia && !autosave.saving && !pending && ports.status().kind === 'idle' && captionToken !== p.token) {
        draft = reanchorCaptionAutosave(draft, detailContext(captions).source); captionToken = p.token;
      }
      const captionList = listContext(captions);
      captionPanel.dataset.empty = String(!captions.length && !ports.readOnly);
      list.render(captionList, !captions.length && !blocked && !dirty() ? emptyCaptionReason() : undefined); refreshPicker(); detail.render({ ...detailContext(captions),
        autosave: autosave ? { saving: autosave.saving, failed: autosave.failed, inputBlock: captionInputBlock(), error: feedback ? failurePresentation(feedback,'変更を保存できません。入力を保持しています。再試行してください。').message : failureMessage() || undefined } : undefined,
        completionFocusTarget: mobileLayout?.matches ? detailHeading : undefined,
        textOnly: readDuringOutput(),
        cancelBlock: pending?.owner === 'media' && canCancelMedia() ? null :
          mutationBlock() || (pickerScope || panelInput() || mediaManager?.hasChanges() ? '現在の入力・操作を完了してください。' : null),
        editorFields: memory().selectedCaptionId ? ports.captionEditors?.(memory().selectedCaptionId!, sceneId) : undefined,
      });
      updateCaptionNavigation(captionList);
      const windowsVisible = !mobileLayout?.matches && stageVisible() && !inlinePreview() && document.hidden !== true;
      const selectedWindowVisible = windowsVisible && !!selected &&
        captionWindowView(captionList.source, windowMemory(), selected).visibleIds.includes(selected);
      windows.render({ source: captionList.source, preview: textPreview(), memory: windowMemory(), selectedId: selected, moveBlock: windowBlock(), visible: windowsVisible });
      const pinnedCaption = mobilePin?.sceneId === sceneId && mobilePin.captionId === selected
        ? captions.find(caption => caption.id === selected) : undefined;
      const pinPreview = textPreview();
      const pinColor = pinnedCaption && captionColorKey(pinnedCaption.color);
      const pinFiltered = !!pinnedCaption && !!memory().pinColors && (!pinColor || !memory().pinColors!.includes(pinColor));
      const pinBody = pinnedCaption?.body.kind === 'value' ? pinnedCaption.body.value : '本文の更新候補を確認してください。';
      mobilePinCallout.render(pinnedCaption ? { id: pinnedCaption.id,
        title: pinPreview?.captionId === pinnedCaption.id && pinPreview.title !== undefined ? pinPreview.title.trim() || '無題' : captionTitle(pinnedCaption),
        body: pinPreview?.captionId === pinnedCaption.id ? pinPreview.body ?? pinBody : pinBody,
        warning: pinnedCaption.needsReview || pinnedCaption.pin === 'needsReview' ? '要確認：ピン位置を確認してください。' : undefined,
        pinIssue: mobilePinIssue(pinnedCaption.pin),
        filtered: pinFiltered, locateAvailable: !pinFiltered && canLocatePin(pinnedCaption.id),
        sceneId, sourceToken: p.token } : null,
      !!mobileLayout?.matches && compactSurface === 'stage' && document.hidden !== true && !mediaWork.active);
      addPin.disabled = (!!blocked || dirty()) && !canFlushCaption() || !sceneId;
      movePin.disabled = !!blocked || dirty() || !selected;movePin.hidden=!selected;
      excludeSelected.hidden = !selected; excludeSelected.disabled = !!blocked || dirty();
      movePin.textContent = selected && fieldValue(sceneMembers(p, sceneId).anchors.get(selected))?.kind === 'unplaced' ? 'ピンを配置' : '位置を調整';
      const pinActive = !!pinAction || !!pin || !!numericTarget || choosing;
      if (pinTask.hidden && pinActive) {
        compactSurface = 'stage'; const opening = pinAction;
        queueMicrotask(() => { if (!disposed && pinAction === opening && !pinTask.hidden && compactLayout()) {
          const target = adjustment.open && !adjustment.hidden && !coordinateInputs[0]!.disabled ? coordinateInputs[0]! : pinTask; target.tabIndex = target === pinTask ? -1 : 0; target.focus?.({preventScroll:true});
        } });
      }
      pinTask.hidden = !pinActive;
      adjustment.hidden = choosing || !pin && !numericTarget;
      if (numericTarget) adjustment.open = true;
      finishPin.hidden = choosing || !pin && !numericTarget; cancelPin.hidden = !pinActive;
      finishPin.textContent = pinAction?.kind === 'add' ? 'ここに記録を作る' : pinAction?.kind === 'reparent' ? '配置先と位置を確定' : '位置を確定';
      finishPin.disabled = !!blocked || composingInput() || choosing || viewport.read().dragging || !positionValid() || !pinCurrent(); cancelPin.disabled = busy || !!pending || ports.status().kind !== 'idle' || ports.otherPending() || composingInput();
      repick.hidden = !pin || choosing; repick.disabled = !!blocked || composingInput() || !pinCurrent();
      const count = selected ? projectCaptionSceneCount(p, selected) : undefined;
      if (choosing && placementChoicesKey !== numericKey) {
        placementChoicesKey = numericKey; placementShapes = new Map();
        const empty = make('option', 'モデルを選ぶ'); empty.value = ''; placementModel.replaceChildren(empty);
        for (const assetId of candidateAssets()) {
          const details = ports.modelDetails(sceneId, assetId);
          placementShapes.set(assetId, details?.gsProxyTarget ? 'gs' : details?.pointCloud ? 'point' : 'mesh');
          const option = make('option', String(fieldValue(p.details.mutable.assetsById[assetId]?.label) ?? '名称なし')); option.value = assetId; placementModel.append(option);
        }
      }
      const shapes = [...placementShapes.values()], chosen = pinAction?.assetId;
      placementLabel.hidden = !choosing || pinAction?.kind !== 'add' || shapes.length < 2;
      placementModel.disabled = !!blocked || !pinCurrent(); placementModel.value = chosen ?? '';
      startAtOrigin.hidden = !choosing || pinAction?.kind !== 'add';
      startAtOrigin.disabled = !!blocked || !pinCurrent() || !chosen;
      const gsTarget = choosing && chosen ? ports.modelDetails(sceneId,chosen)?.gsProxyTarget : undefined;
      addSurface.hidden = !gsTarget || gsTarget.expectedProxyId !== null; enterPosition.hidden = addSurface.hidden;
      addSurface.disabled = enterPosition.disabled = !!blocked || !pinCurrent();
      const onlyPoints = chosen ? placementShapes.get(chosen) === 'point' : shapes.length > 0 && shapes.every(shape => shape === 'point');
      const locationHint = originNeedsOwner && !chosen ? '原点を使うモデルを選んでください。' :
        !addSurface.hidden ? (pinAction?.kind === 'add' ? '場所を選ぶとモデルの原点に仮置きします。表面に置くにはピン配置用モデルを選んでください。' : '表面に置くにはピン配置用モデルを選んでください。') :
        !chosen && !placementLabel.hidden && shapes.includes('gs') ? (shapes.every(shape => shape === 'gs') ? '記録するモデルを選んでください。' : 'モデル上で場所を選んでください。GSに置く場合は先にモデルを選びます。') :
        onlyPoints ? 'ピンを置きたい点を選んでください。' : 'モデル上で、ピンを置きたい場所を選んでください。';
      pinStatus.textContent = [pinAction && !pinCurrent() ? '対象が更新されています。取り消して選び直してください。' : surfaceOpening ? 'モデルを準備しています。準備後に位置を表示します。' : choosing ? locationHint : pin ? originProposal ? 'モデルの原点に仮置きしました。矢印で位置を調整できます。' : '矢印でピンの位置を調整できます。' : numericTarget ? 'X・Y・Zを入力してください。' : '',
        choosing ? viewport.read().placementNotice : null,
        pinAction?.kind === 'reparent' && count?.kind === 'value' && count.value > 1 ? (p.semanticProfile === 'map2' ? 'ピンの位置はこのシーンだけで変わります。' : `${count.value}シーンに反映されます。変更先モデルがないシーンでは一覧のみになります。`) : ''].filter(Boolean).join(' ');
      coordinateInputs.forEach((input, i) => { input.disabled = !!blocked || !pinCurrent(); if (!composing) input.value = rawPosition[i]!; });
      const focus = surfaceFocus; surfaceFocus = null;
      if (focus && pinAction === focus && pinCurrent() && document.activeElement === pinTask && !adjustment.hidden && !composingInput()) {
        const next = adjustment.open ? coordinateInputs[0]! : finishPin;
        if (!next.disabled) next.focus({preventScroll:true});
      }
      const scene = p.state.scenes[sceneId], start = fieldValue(p.state.defaultSceneId), staleScene = !!sceneEdit && (sceneEdit.token !== p.token || sceneEdit.sceneId !== sceneId);
      sceneName.disabled = !!sceneBlock(); if (!sceneEdit?.composing && sceneName.value !== (sceneEdit?.name ?? '')) sceneName.value = sceneEdit?.name ?? '';
      sceneForm.hidden = !sceneEdit; sceneActions.hidden = !!sceneEdit; newScene.disabled = !!blocked || dirty(); renameScene.disabled = !!blocked || dirty() || scene?.name.kind !== 'value';
      defaultScene.disabled = !!blocked || dirty() || p.state.defaultSceneId.kind !== 'value' || start === sceneId;
      sceneLabel.hidden = sceneEdit?.kind === 'default';
      createScene.textContent = sceneEdit?.kind === 'rename' ? '名前を確定' : sceneEdit?.kind === 'default' ? '開始シーンを設定' : 'シーンを追加';
      createScene.disabled = !!sceneBlock() || !sceneEdit || sceneEdit.composing || staleScene || sceneEdit.kind !== 'default' && !sceneEdit.name.trim() || !sceneId;
      cancelScene.hidden = !sceneEdit; cancelScene.disabled = busy || !!pending || ports.status().kind !== 'idle' || ports.otherPending() || !!sceneEdit?.composing;
      sceneNote.textContent = sceneEdit?.kind === 'create' ? 'このシーンのモデルを引き継ぎます。記録は追加されません。' : sceneEdit?.kind === 'default' ? '次にプロジェクトを開くときの開始シーンにします。' : ''; sceneNote.hidden = !sceneNote.textContent;
      sceneStatus.textContent = staleScene ? '内容が更新されています。入力は保持しています。取り消して選び直してください。' : start ? `開始シーン：${fieldValue(p.state.scenes[start]?.name) ?? '名称を確認'}` : '開始シーンの状態を確認してください。';
      mediaInput.disabled = mediaChoiceBlocked(captions);
      mediaDraftNotice.hidden = !selectedMedia;
      const mediaNote = selectedMedia ? `${selectedMedia.file.name} — ${autosave ? autosave.failed ? '追加できませんでした。選択は保持しています。' : '追加を準備しています。' : selectedMedia.recordApplied
        ? '記録の変更は反映済みです。メディアの追加完了は未確認です。' : '変更を適用すると追加します。'}` : '';
      if (mediaDraftNotice.textContent !== mediaNote) mediaDraftNotice.textContent = mediaNote;
      cancelMedia.hidden = !pickerScope && !selectedMedia; cancelMedia.disabled = !canCancelMedia();
      mediaManager!.render(!readDuringOutput() && task === 'captions' && !detailPane.hidden &&
        (!compactLayout() || compactSurface === 'panel') && document.hidden !== true, !selectedWindowVisible);
      recovery!.render();
      const reviewCount = recovery!.count();
      reviewEntry.hidden = !reviewCount && reviewPanel.hidden;
      const reviewLabel = `${ports.readOnly ? '変更の候補を確認' : '残す内容を選ぶ'}（${reviewCount}件）`;
      if (reviewToggle.textContent !== reviewLabel) reviewToggle.textContent = reviewLabel;
      reviewToggle.disabled = busy || composingInput() || ports.otherPending() || !!ports.presentation?.();
      organization!.render();
      body.setAttribute('aria-busy', String(busy && !autosave?.saving && !localTagSave)); body.inert = bodyInert();
      body.dataset.surface = compactSurface; body.dataset.inlinePreview = String(inlinePreview());
      body.dataset.drawingEditing = String(inlinePreview() && task === 'materials' && materials.hasChanges());
      const resolved = sceneId ? resolveScene(p.state, p.resources, sceneId) : null;
      const selectedCaption = selected ? captions.find(caption => caption.id === selected) : undefined;
      const selectedPinId = locatableCaption(selectedCaption) ? selectedCaption?.id : undefined;
      const viewportInput:WorkspaceViewportState={ token: p.token, sceneId, selectedId: selected, pin, choosing,
        ...(compactLayout() && task === 'captions' && ports.mode === 'edit' && document.hidden !== true && selectedCaption?.pin === 'visible' &&
          (fieldValue(selectedCaption?.mediaCount) ?? 0) > 0 ?
          { photoContext: pinReturn?.displayedPhoto && pinReturn.token === p.token && pinReturn.sceneId === sceneId && pinReturn.captionId === selected ? 'return' : 'record' } : {}),
        pinColors: memory().pinColors, hiddenAssetIds: models!.hidden(), model: models!.proposal(), windowMoving,
        available: resolved?.kind === 'ready', visible: stageVisible() && document.hidden !== true && !mediaWork.active, readOnly: !!blocked || resolved?.kind !== 'ready', comparison: recovery!.comparison(), material: materials.proposal() };
      installedViewportInput=viewportInput;viewport.update(viewportInput);
      finishSurfaceOpening();
      renderCaptionActions();
      for (const [key, tab] of tabButtons) { tab.setAttribute('aria-selected', String(task === key && (!compact || compactSurface === 'panel'))); tab.tabIndex = task === key ? 0 : -1;
        tab.disabled = taskEntryBlocked(key) || (busy || !!pending) && !canFlushCaption() && !(key === 'captions' && localTagSave) || windowMoving || ports.otherPending() && !(key==='captions'&&readDuringOutput()) || composingInput(); }
      searchRecords.disabled = !!tabButtons.get('captions')?.disabled || composingInput();
      searchRecords.hidden = captionList.source.kind !== 'ready' || !captionList.source.captions.length;
      captionPanel.hidden = task !== 'captions'; for (const [key, panel] of panels) { panel.root.hidden = key==='views'?!cameraPositions.open:key !== task; if (key === task||key==='views') panel.render(); }
      sidebar.dataset.task=task;closeCamera.disabled=viewBlocked()||views.composing();
      const hasCaptionInput = draftInput() || !!mediaManager?.hasChanges() || !!recovery?.hasChanges() || !!organization?.hasChanges();
      const settingsInput=organization!.hasChanges() && organization!.inputOwner()==='settings';
      const other = [...panels].find(([key, panel]) => key !== task && !(key==='views'&&cameraPositions.open&&stageVisible()) && panel.hasChanges());
      retainedOwner = settingsInput ? task : hasCaptionInput && task !== 'captions' ? 'captions' : other?.[0] ?? task;
      const hiddenCaptionDraft = compactLayout() && retainedOwner === 'captions' && captionSurface === 'list' && hasCaptionInput;
      const tagInput = organization!.hasChanges() && organization!.inputOwner() === 'caption';
      const visibleTagInput = tagInput && task === 'captions' && !detailPane.hidden && organization!.tagsRoot.open &&
        (!compactLayout() || compactSurface === 'panel');
      retainedEdit.hidden = localTagSave || retainedOwner === task && (!organization!.hasChanges() || visibleTagInput) && !hiddenCaptionDraft;
      retainedNote.textContent = `${tagInput?'タグ':settingsInput?'設定':retainedOwner==='views'?'カメラ位置':tabButtons.get(retainedOwner)?.textContent ?? '記録'}に未適用の変更があります。`;
      const previewTitle = textPreview()?.title;
      detailHeading.textContent = previewTitle === undefined ? selected ? fieldValue(p.resources.captions[selected]?.title) || '無題' : '記録' : previewTitle.trim() ? previewTitle : '無題';
      sceneArea.hidden = false;captionBack.hidden = !mobileDetail;
      returnToEdit.disabled = showStage.disabled = viewBlocked();
      captionBack.disabled = viewBlocked() || hasCaptionInput || !!deletion;
      if(canFlushCaption())captionBack.disabled=false;
      if(readDuringOutput() || readingDuringTagSave())captionBack.disabled=false;
      showStage.setAttribute('aria-pressed', String(compactSurface === 'stage'));
      const seen = viewport.read();
      const extent = canvas.getBoundingClientRect?.() ?? { width: 0, height: 0 };
      windows.project({ ready: seen.ready, sourceToken: seen.token, sceneId: seen.sceneId, width: extent.width, height: extent.height, pins: seen.pins });
      mobilePinCallout.project({ ready: seen.ready, sourceToken: seen.token, sceneId: seen.sceneId, width: extent.width, height: extent.height, pins: seen.pins });
      viewportStatus.dataset.busy = String(!!ports.presentation?.()?.busy || !!seen.loading);
      canvas.setAttribute('aria-busy', viewportStatus.dataset.busy);
      const viewportFailure = [viewportFeedback, seen.issue, ports.presentation?.()?.reason].filter(Boolean).map(error => failurePresentation(error, '3Dを表示できません。記録は保持しています。「3D表示を再試行」を選択してください。'));
      viewportFailureDetails.render([...new Set(viewportFailure.map(error => error.diagnostic).filter(Boolean))].join('\n') || undefined);
      const preparingPin = pinReturn && pinReturn.token === p.token && pinReturn.sceneId === sceneId && pinReturn.captionId === selected && !seen.ready;
      const loadingText = preparingPin ? '選んだ部位を3Dに表示しています。' : seen.loading ? '3Dを準備しています。' : '';
      const viewportMessage = [mediaWork.active ? '画像のため3Dを休止しています。' : '', ...new Set(viewportFailure.map(error => error.message)), seen.notice,
        !mediaWork.active && !viewportFailure.length && loadingText, resolved?.kind !== 'ready' && 'シーンを選択し、表示状態を確認してください。'].filter(Boolean).join(' ');
      if (viewportStatus.textContent !== viewportMessage) viewportStatus.textContent = viewportMessage;
      viewportStatus.hidden = !viewportMessage;
      if (drawingNotice.textContent !== (seen.drawingNotice ?? '')) drawingNotice.textContent = seen.drawingNotice ?? '';
      retryViewport.hidden = !seen.issue && !viewportFeedback&&!seen.retryAvailable; retryViewport.disabled = viewBlocked();
      let camera: unknown=seen.camera; try { camera ??= viewport.capture().camera; } catch { /* Preparation has no camera yet. */ }
      const selectedPin = seen.ready && seen.token === p.token && seen.sceneId === sceneId && viewportInput.available && viewportInput.visible !== false && selectedPinId ? seen.pins.find(pin => pin.id === selectedPinId) : undefined;
      const compactRecord = compactLayout() && compactSurface === 'panel' && !!selectedPinId && viewportInput.available;
      paintLocatePin(selectedPin, compactRecord);
      locatePin.disabled = viewBlocked() || dirty();
      if (pinReturn) {
        if (pinReturn.token !== p.token || pinReturn.sceneId !== sceneId || pinReturn.captionId !== selected || seen.issue) cancelPinReturn();
        else if (!selectedPin && seen.ready && !seen.loading && seen.token === p.token && seen.sceneId === sceneId && viewportInput.visible && viewportInput.available) {
          cancelPinReturn(); feedback = 'この部位のピンを表示できません。配置先とピンの表示を確認してください。'; renderAgain = true;
        } else if (selectedPin) {
          const fit = pinReturn.fit;
          cancelPinReturn();
          if (selectedPin.depthVisible === false) {
            if (fit) viewAction(() => viewport.camera('fit'));
            else { feedback = '選んだ部位は現在の視点から見えません。「全体表示」で位置を確認できます。'; renderAgain = true; }
          } else {
            const destination = windows.pinDestination(selectedPin);
            if (!destination || (destination.x !== selectedPin.x || destination.y !== selectedPin.y || !selectedPin.visible) && !viewport.revealPin?.(selectedPin.id, destination)) {
              feedback = '部位が隠れています。記録の窓を移動するか「全体表示」を選んでください。'; renderAgain = true;
            }
          }
        }
      }
      const cameraState={ camera, axis: seen.view?.kind === 'ready' ? seen.view.axis : null, blocked: !(seen.cameraReady??seen.ready)||viewBlocked(),navigationBlocked:cameraNavigationBlocked()||!(seen.cameraReady??seen.ready),navigating:seen.navigating,navigationAvailable:!!viewport.navigateCamera,selectedPinOffscreen:selectedPin?.visible===false };
      cameraGizmo.render(cameraState);
      const focusedMarker = markerNodes.has(document.activeElement as HTMLButtonElement) ? document.activeElement as HTMLButtonElement : null;
      const activeMarkers = new Set<string>(), markerChildren: HTMLElement[] = [];
      const previewPinScale = pinScale?.previewScale();
      const previewAnchors = previewPinScale == null ? undefined : sceneMembers(p, sceneId).anchors;
      for (const projected of seen.pins) if (seen.ready && seen.token === p.token && seen.sceneId === sceneId &&
        (projected.visible || markerNavigation?.node === markerById.get(`${sceneId}:${projected.id}`)) && Number.isFinite(projected.x) && Number.isFinite(projected.y)) {
        const caption = p.resources.captions[projected.id]; if (!caption) continue;
        const key = `${sceneId}:${projected.id}`; activeMarkers.add(key);
        let marker = markerById.get(key);
        if (!marker) { marker = make('button'); marker.type = 'button'; marker.dataset.captionId = projected.id;
          const node = marker;
          node.addEventListener('click', event => { if (!node.disabled) activateMarker(node, event); });
          bindMarkerNavigation(marker); markerById.set(key, marker); markerNodes.add(marker); }
        const markerName = fieldValue(caption.title) || '無題';
        marker.textContent = markerName; marker.setAttribute('aria-label', markerName);
        marker.hidden=false;marker.className = 'lv-project-marker'; marker.style.left = `${projected.x}px`; marker.style.top = `${projected.y}px`;
        marker.style.opacity = projected.visible ? '' : '0';
        marker.style.transform = 'translate(-50%, -50%)';
        const editingModelPin = fieldValue(previewAnchors?.get(projected.id))?.kind === 'asset';
        marker.style.setProperty?.('--lv-pin-scale', String((editingModelPin ? previewPinScale : null) ?? projected.scale ?? 1));
        marker.setAttribute('data-review', String(projected.status === 'needsReview'));
        marker.style.setProperty?.('--lv-pin-color', projected.color ?? '#a08045');
        if (projected.status === 'needsReview') {
          marker.setAttribute('aria-description', projected.notice ?? '要確認'); marker.title = `${markerName}（${projected.notice ?? '要確認'}）`;
        }
        else { marker.removeAttribute('aria-description'); marker.title = ''; }
        marker.setAttribute('aria-pressed', String(projected.id === selected)); marker.style.zIndex = projected.id === selected ? '2' : '1'; markerChildren.push(marker);
      }
      for (const [key, marker] of markerById) if (!activeMarkers.has(key)) {
        if (markerNavigation?.node === marker) finishMarkerNavigation();
        markerById.delete(key); markerNodes.delete(marker);
      }
      const wantedMarkerNodes = new Set(markerChildren);
      for (const node of Array.from(markers.children)) if (!wantedMarkerNodes.has(node as HTMLButtonElement)) node.remove();
      markerChildren.forEach((node,index) => { if (markers.children[index] !== node) markers.insertBefore(node,markers.children[index] ?? null); });
      if (focusedMarker && markerNodes.has(focusedMarker) && document.activeElement !== focusedMarker) focusedMarker.focus({ preventScroll: true });
      overlayBaseline={input:viewportInput,ready:seen.ready&&seen.token===p.token&&seen.sceneId===sceneId,cameraReady:seen.cameraReady??seen.ready,selectedPinId,gizmo:cameraState};
      positionRecordSheets();ports.changed();
      // Restore after layout attributes and panel visibility match the new parent.
      if (!disposed && document.activeElement === document.body) movedTaskFocus?.focus({ preventScroll: true });
    } finally { rendering = false; if (renderAgain) { renderAgain = false; render(); } }
  }
  mounted = true; render();
  if (reading && (reading.focus || reading.firstVisibleId)) queueMicrotask(() => {
    if (disposed || !root.isConnected) return;
    if (reading.firstVisibleId) list.restoreFirstRow(reading.firstVisibleId);
    if (reading.focus === 'row') list.focusSelection(reading.focusedRowId ?? memory().selectedCaptionId);
    else if (reading.focus === 'detail' && memory().selectedCaptionId) detailHeading.focus({ preventScroll: true });
    else if (reading.focus) list.focusSearch();
  });
  return { root, headerActions, fileStatus, projectNavigation: otherProject, utilityArea: settingsSheet, clearNotice(){if(!pending&&ports.status().kind==='idle')feedback='';},
    dismissDisclosures() {
      if (!reviewPanel.hidden && (busy || recovery?.composing())) return false;
      help.open = false; organization!.settingsRoot.open = false; closeReview(); return true;
    },
    setExternalBusy: (active:boolean) => { const reading=readDuringOutput(), changed=externalBusy!==active||outputReading!==reading; externalBusy=active;outputReading=reading;if(changed)render();body.inert=bodyInert(); }, render, session: interaction, activeScene: () => sceneId, inputPending: () => dirty() || busy,
    canFlushCaption, flushCaption, reviewEntry, reviewHome: identity,
    hasChanges: () => dirty() || busy || !!pending,
    unmount() {
      if (retirement) return retirement;
      let finish!: () => void, fail!: (error: unknown) => void;
      retirement = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
      void retirement.catch(() => {}); disposed = true;
      const errors: unknown[] = [], attempt = <T>(action: () => T): T | undefined => { try { return action(); } catch (error) { errors.push(error); } };
      attempt(() => {
        reviewEntry.remove();
        document.removeEventListener?.('visibilitychange',render);document.removeEventListener?.('pointerdown',closeRecordSheets,true);document.removeEventListener?.('focusin',closeRecordSheets);document.removeEventListener?.('pointerdown',dismissHeaderSheets,true);document.removeEventListener?.('focusin',dismissHeaderSheets);
        cancelPinReturn(); locationCaptions = [];
        root.removeEventListener('pointerdown', cancelPinReturn, true); root.removeEventListener('keydown', cancelPinReturn, true); root.removeEventListener('wheel', cancelPinReturn, true);
        otherProject.remove();document.defaultView?.clearTimeout(feedbackTimer);document.defaultView?.removeEventListener('resize',positionHeaderSheets);document.defaultView?.removeEventListener('resize',renderResponsive);mobileLayout?.removeEventListener?.('change',renderResponsive);document.defaultView?.removeEventListener('resize',positionMobileEditor);visualViewport?.removeEventListener('resize',positionMobileEditor);root.removeEventListener('focusin',mobileFocusChanged);root.removeEventListener('focusout',mobileFocusChanged);
      });
      for (const stop of [finishMarkerNavigation, () => cameraGizmo.dispose(), stopHelp, () => stopPresentation?.(), cancelObservation]) attempt(stop);
      overlayBaseline=undefined;selectedMedia=null;pickerScope=null;storageEpoch++;gesture=null;gestureGeneration++;pressedPointers.clear();attempt(() => viewport.reservePointer(false));
      for (const stop of [() => recovery?.dispose(), () => organization?.dispose(), () => windows.dispose(), () => mobilePinCallout.dispose(), () => mediaManager?.dispose(), () => list.dispose(), () => inclusion.dispose(), () => detail.dispose()]) attempt(stop);
      for (const panel of panels.values()) attempt(() => panel.dispose());
      const media = attempt(() => mediaViewer.dispose()); attempt(() => viewport.dispose()); attempt(() => root.remove());
      const idle = attempt(() => viewport.idle?.()), saving = attempt(() => autosave?.dispose());
      void Promise.allSettled([media, idle, saving]).then(results => {
        errors.push(...results.flatMap(result => result.status === 'rejected' ? [result.reason] : []));
        if (errors.length) throw new AggregateError(errors, '表示の終了処理を完了できませんでした。再読み込みしてください。');
      }).then(finish, fail);
      return retirement;
    } };
}
