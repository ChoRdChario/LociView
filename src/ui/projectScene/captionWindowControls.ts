import { captionTitle, type CaptionListItem, type CaptionListSource } from './captionListState';
import type { CaptionTextPreview } from './captionDetailState';
import { captionWindowView, planCaptionWindow, type CaptionWindowIntent, type CaptionWindowMemory,
  type CaptionWindowPlan, type WindowRect } from './captionWindowState';

export interface WindowContext {
  readonly source: CaptionListSource; readonly memory: CaptionWindowMemory;
  readonly selectedId: string | null; readonly moveBlock: string | null;
  /** Suspend owned galleries with hidden previews; keep window memory intact. */
  readonly visible?: boolean;
  readonly preview?: CaptionTextPreview;
}
export interface WindowProjection {
  readonly ready: boolean; readonly width: number; readonly height: number;
  readonly sourceToken: string; readonly sceneId: string;
  readonly pins: readonly { id: string; x: number; y: number; visible: boolean }[];
}
export function displayedWindowRect(preferred: WindowRect, width: number, height: number): WindowRect {
  const w = Math.min(preferred.width, Math.max(1, width)), h = Math.min(preferred.height, Math.max(1, height));
  return { left: Math.max(0, Math.min(preferred.left, width - w)), top: Math.max(0, Math.min(preferred.top, height - h)), width: w, height: h };
}
// Layout defaults, not persisted project fields or device-size guarantees.
const sizes = [{ width: 220, height: 180 }, { width: 280, height: 200 }, { width: 360, height: 280 }];
function overlap(a: WindowRect, b: WindowRect): number {
  const width = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
  const height = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
  return Math.max(0, width) * Math.max(0, height);
}
/** Display-only avoidance keeping clamped windows off the stage camera controls. */
export function avoidStageCameraOverlap(
  rect: WindowRect,
  width: number,
  height: number,
  cameraBox: WindowRect | null,
  otherObstacles: readonly WindowRect[],
  behind: readonly WindowRect[] = [],
): WindowRect {
  if (!cameraBox) return rect;
  const baseCamOverlap = overlap(rect, cameraBox);
  if (baseCamOverlap === 0) return rect;

  // Move before shrinking: a short stage must still leave readable body space.
  const candidates: WindowRect[] = [
    displayedWindowRect({ ...rect, left: cameraBox.left - rect.width - 8 }, width, height),
    displayedWindowRect({ ...rect, left: 0 }, width, height),
    displayedWindowRect({ ...rect, left: 0, top: 0 }, width, height),
  ];
  const belowTop = Math.ceil(cameraBox.top + cameraBox.height + 4);
  if (height - belowTop >= Math.min(sizes[0]!.height, height)) {
    candidates.push(displayedWindowRect(
      { left: rect.left, top: belowTop, width: rect.width, height: Math.min(rect.height, height - belowTop) },
      width,
      height,
    ));
  }
  const leftAvail = Math.floor(cameraBox.left - 8);
  if (leftAvail >= Math.min(sizes[0]!.width, width)) {
    const leftWidth = Math.min(rect.width, leftAvail);
    candidates.push(displayedWindowRect(
      { left: Math.max(0, Math.floor(cameraBox.left - leftWidth - 8)), top: rect.top, width: leftWidth, height: rect.height },
      width,
      height,
    ));
  }

  let best = rect;
  let bestScore: readonly number[] | null = null;
  function better(score: readonly number[], prior: readonly number[]) {
    for (let i = 0; i < score.length; i++) {
      if (score[i] !== prior[i]) return score[i]! < prior[i]!;
    }
    return false;
  }
  const origArea = rect.width * rect.height;
  for (const candidate of candidates) {
    const camOv = overlap(candidate, cameraBox);
    if (camOv >= baseCamOverlap) continue;
    const closeRect: WindowRect = {
      left: Math.max(candidate.left, candidate.left + candidate.width - 44),
      top: candidate.top,
      width: Math.min(44, candidate.width),
      height: Math.min(44, candidate.height),
    };
    let closeOv = 0, otherOv = 0;
    for (const obs of otherObstacles) {
      closeOv += overlap(closeRect, obs);
      otherOv += overlap(candidate, obs);
    }
    // During recovery the active record can cover a rear card, but tools
    // above the window layer can hide its text. Avoid those controls first.
    let rearOv = 0;
    for (const rear of behind) rearOv += overlap(candidate, rear);
    const areaLoss = origArea - (candidate.width * candidate.height);
    const disp = Math.abs(candidate.left - rect.left) + Math.abs(candidate.top - rect.top);
    const score = [camOv, closeOv, areaLoss, otherOv, rearOv, disp];
    if (!bestScore || better(score, bestScore)) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}
function resizedWindowRect(base: WindowRect, dx: number, dy: number, width: number, height: number): WindowRect {
  const availableWidth = Math.max(1, width - base.left), availableHeight = Math.max(1, height - base.top);
  return { ...base, width: Math.min(availableWidth, Math.max(sizes[0]!.width, base.width + dx)),
    height: Math.min(availableHeight, Math.max(sizes[0]!.height, base.height + dy)) };
}

/** Read-only comparison layer. Selection/drafts/history remain owned by the host. */
export function createCaptionWindowControls(document: Document, onPlan: (plan: CaptionWindowPlan) => boolean,
  onMoving: (active: boolean) => void,
  content?: (captionId: string) => { root: HTMLElement; render(active?: boolean): void; dispose(): void },
  options?: { readonly onHover?: (captionId: string | null) => void }) {
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '') => { const n = document.createElement(tag); n.textContent = text; return n; };
  const button = (text: string) => { const n = make('button', text); n.type = 'button'; return n; };
  const root = make('div'); root.className = 'lv-caption-windows'; root.setAttribute('aria-label', '記録のウィンドウ');
  const tools = make('div'); tools.className = 'lv-caption-window-tools';
  const label = make('label', 'ウィンドウ '), front = make('select'); front.setAttribute('aria-label', '前面にするウィンドウ');
  label.append(front); const arrange = button('ウィンドウを並べる'), status = make('p'); status.setAttribute('role', 'status');
  tools.append(label, arrange, status);
  type Card = { readonly id: string; root: HTMLElement; title: HTMLButtonElement; body: HTMLElement; note: HTMLElement;
    content?: ReturnType<NonNullable<typeof content>>;
    close: HTMLButtonElement; resize: HTMLButtonElement; skipResizeClick: boolean;
    line: HTMLElement; rect: WindowRect; initial: WindowRect; cleanups: (() => void)[];
    active: string; selected: string; left: string; top: string; width: string; height: string; zIndex: string;
    lineHidden: boolean | undefined; lineLeft: string; lineTop: string; lineWidth: string; lineTransform: string };
  const cards = new Map<string, Card>();
  const initialPositions = new Map<string, Map<string, WindowRect>>();
  let context: WindowContext | null = null, projection: WindowProjection = { ready: false, sourceToken: '', sceneId: '', width: 0, height: 0, pins: [] };
  let cachedView: ReturnType<typeof captionWindowView> | null = null;
  let cachedSource: CaptionListSource | null = null;
  const captionById = new Map<string, CaptionListItem>();
  let linkedHoverId: string | null = null, cardHoverId: string | null = null, cardFocusId: string | null = null;
  let layoutRevision = 0, cachedObstacleKey = '';
  let cachedCameraBox: WindowRect | null = null;
  let cachedOtherControls: WindowRect[] = [];
  let disposed = false, scope = '', optionKey = '', extentVersion = 0;
  let drag: { id: string; kind: 'move' | 'resize'; target: HTMLButtonElement; pointer: number;
    startX: number; startY: number; base: WindowRect; rect: WindowRect; context: WindowContext; extent: number } | null = null;
  function plan(intent: CaptionWindowIntent, base = context) { return base && planCaptionWindow(base.source, base.memory, base.selectedId, intent); }
  const hasExtent = () => [projection.width, projection.height].every(n => Number.isFinite(n) && n > 0);
  function apply(intent: CaptionWindowIntent) {
    if (disposed || drag) return false;
    const proposed = plan(intent); return proposed ? onPlan(proposed) : false;
  }
  function movedRect(base: WindowContext, id: string, rect: WindowRect): WindowRect {
    // Moving a temporarily fitted card changes only its position.
    const size = base.memory.placements.find(p => p.captionId === id)?.rect ?? cards.get(id)?.initial;
    return size ? { ...size, left: rect.left, top: rect.top } : rect;
  }
  function endDrag(commit: boolean) {
    const old = drag; if (!old) return; drag = null;
    const card = cards.get(old.id); if (card) { delete card.root.dataset.gesture; if (!commit) card.skipResizeClick = true; }
    if (old.target.hasPointerCapture?.(old.pointer)) old.target.releasePointerCapture(old.pointer);
    onMoving(false);
    // Reentrant host rendering can discover a changed canvas extent only on release.
    const current = commit && old.extent === extentVersion;
    if (!current && card) card.skipResizeClick = true;
    if (current && Object.keys(old.base).some(k => old.base[k as keyof WindowRect] !== old.rect[k as keyof WindowRect])) {
      const rect = old.kind === 'move' ? movedRect(old.context, old.id, old.rect) : old.rect;
      const proposed = plan({ kind: 'place', captionId: old.id, rect }, old.context); if (proposed) onPlan(proposed);
    }
    paint();
  }
  function applyCardHover(card: Card, linked: boolean) {
    if (linked) {
      card.root.dataset.linkedHover = 'true';
      card.line.dataset.linkedHover = 'true';
    } else {
      delete card.root.dataset.linkedHover;
      delete card.line.dataset.linkedHover;
    }
  }
  function removeCard(card: Card) {
    let hoverCleared = false;
    if (cardHoverId === card.id) { cardHoverId = null; hoverCleared = true; }
    if (cardFocusId === card.id) { cardFocusId = null; hoverCleared = true; }
    for (const cleanup of card.cleanups) cleanup(); card.content?.dispose(); card.root.remove(); card.line.remove();
    if (hoverCleared && !disposed) options?.onHover?.(cardHoverId ?? cardFocusId);
  }
  function controlsOnStage(): WindowRect[] {
    const stage = root.parentElement;
    if (!stage?.getBoundingClientRect || !stage.querySelectorAll) return [];
    const origin = stage.getBoundingClientRect();
    return [...stage.querySelectorAll('.lv-project-camera, .lv-camera-positions, .lv-stage-search')].flatMap(node => {
      const box = node.getBoundingClientRect();
      return box.width && box.height ? [{ left: box.left - origin.left, top: box.top - origin.top, width: box.width, height: box.height }] : [];
    });
  }
  function occupied(): WindowRect[] {
    const visible = context?.visible === false ? [] : [...cards.values()].map(card => card.rect);
    return visible.concat(controlsOnStage());
  }
  function placeNewWindow(id: string, slot: number, height: number): WindowRect {
    const width = 280, margin = 16;
    const cascade = { left: margin + slot * 32, top: margin + slot * 28, width, height };
    if (!hasExtent()) return cascade;
    const shown = [...cards.values()], blocks = shown.map(card => card.rect);
    const targets = controlsOnStage();
    for (const card of shown) {
      const header = card.title.parentElement?.getBoundingClientRect?.();
      targets.push({ ...card.rect, height: Math.min(card.rect.height, header?.height || 44) });
    }
    const pins = projection.ready && projection.sceneId === context?.source.sceneId && projection.sourceToken === context.source.token
      ? projection.pins.filter(p => p.visible && (p.id === id || cards.has(p.id))) : [];
    for (const p of pins) targets.push({ left: p.x - 22, top: p.y - 22, width: 44, height: 44 });
    const pin = pins.find(p => p.id === id);
    // An edge pin needs only a small offset. Keep room to resize the first
    // window instead of immediately moving it to the far side of the stage.
    const nearPin = pin && !cards.size ? [
      { ...cascade, top: pin.y + 24 },
      { ...cascade, left: pin.x + 24 },
    ] : [];
    const candidates = [cascade, ...nearPin, ...[margin, Math.max(margin, projection.height - height - margin)].flatMap(top =>
      [margin, Math.max(margin, projection.width - width - margin)].map(left => ({ left, top, width, height })))];
    for (const block of blocks) {
      candidates.push({ ...cascade, left: block.left + block.width + 8, top: block.top },
        { ...cascade, left: block.left - width - 8, top: block.top },
        { ...cascade, left: block.left, top: block.top + block.height + 8 },
        { ...cascade, left: block.left, top: block.top - height - 8 });
    }
    let best = cascade, leastTarget = Infinity, leastBody = Infinity;
    for (const candidate of candidates) {
      const rect = displayedWindowRect(candidate, projection.width, projection.height);
      const coveredTarget = targets.reduce((area, target) => area + overlap(rect, target), 0);
      const coveredBody = blocks.reduce((area, block) => area + overlap(rect, block), 0);
      if (coveredTarget < leastTarget || coveredTarget === leastTarget && coveredBody < leastBody) {
        best = candidate; leastTarget = coveredTarget; leastBody = coveredBody;
      }
      if (!coveredTarget && !coveredBody) break;
    }
    return best;
  }
  function createCard(id: string, height: number): Card {
    let positions = initialPositions.get(scope); if (!positions) { positions = new Map(); initialPositions.set(scope, positions); }
    const retained = context?.memory.retained ?? [], slot = retained.includes(id) ? retained.indexOf(id) : retained.length;
    const initial = (retained.includes(id) ? positions.get(id) : undefined) ??
      placeNewWindow(id, slot, height);
    positions.set(id, initial);
    const node = make('section'), header = make('header'), footer = make('footer'), title = button(''), close = button('×'), resize = button('↘');
    node.className = 'lv-caption-window'; close.setAttribute('aria-label', '閉じる');
    title.className = 'lv-caption-window-title'; title.title = 'ドラッグまたは矢印キーで移動。Escで取り消し';
    resize.className = 'lv-caption-window-resize'; resize.setAttribute('aria-label', '大きさを変更');
    resize.title = '選択で大きさを切替。ドラッグ・矢印キーで調整。Escで取り消し';
    const body = make('div'), scroll = make('div'), note = make('p'), line = make('div'), extension = content?.(id);
    body.className = 'lv-caption-window-text'; scroll.className = 'lv-caption-window-body'; note.className = 'lv-caption-window-note';
    body.tabIndex = 0; body.setAttribute('role', 'group'); body.setAttribute('aria-label', '比較ウィンドウの本文');
    scroll.append(body); if (extension) scroll.append(extension.root);
    line.className = 'lv-caption-window-line'; line.setAttribute('aria-hidden', 'true');
    header.append(title, close); footer.append(note, resize); node.append(header, scroll, footer); root.append(line, node);
    const card: Card = { id, root: node, title, body, note, close, resize, skipResizeClick: false, line,
      rect: initial, initial, cleanups: [], content: extension,
      active: '', selected: '', left: '', top: '', width: '', height: '', zIndex: '',
      lineHidden: undefined, lineLeft: '', lineTop: '', lineWidth: '', lineTransform: '' };
    if (id === linkedHoverId) applyCardHover(card, true);
    const listen = (element: HTMLElement, type: string, fn: (event: Event) => void) => {
      element.addEventListener(type, fn); card.cleanups.push(() => element.removeEventListener(type, fn));
    };
    const activate=()=>{if(context&&captionWindowView(context.source,context.memory,context.selectedId).visibleIds.at(-1)!==id)apply({kind:'front',captionId:id});};
    listen(node, 'pointerenter', event => {
      if ((event as PointerEvent).pointerType === 'touch') return;
      cardHoverId = id; options?.onHover?.(id);
    });
    listen(node, 'pointerleave', event => {
      if ((event as PointerEvent).pointerType === 'touch') return;
      if (cardHoverId === id) { cardHoverId = null; options?.onHover?.(cardFocusId); }
    });
    listen(node, 'focusin', event => { activate(); cardFocusId = id; options?.onHover?.(id); });
    listen(node, 'focusout', event => {
      if (cardFocusId === id && !node.contains(((event as FocusEvent).relatedTarget as Node | null) ?? null)) {
        cardFocusId = null; options?.onHover?.(cardHoverId);
      }
    });
    listen(node,'pointerdown',activate);
    listen(close, 'click', () => apply({ kind: 'close', captionId: id }));
    listen(title, 'click', () => apply({ kind: 'front', captionId: id }));
    listen(resize, 'click', event => {
      if (card.skipResizeClick) { card.skipResizeClick = false; if ((event as MouseEvent).detail !== 0) return; }
      if (disposed || !context || drag || !hasExtent()) return;
      if (context.moveBlock) { status.textContent = context.moveBlock; return; }
      const available = sizes.map(s => resizedWindowRect(card.rect, s.width - card.rect.width, s.height - card.rect.height, projection.width, projection.height));
      const next = available.find(s => s.width > card.rect.width || s.height > card.rect.height) ?? available[0]!;
      apply({ kind: 'place', captionId: id, rect: next });
    });
    for (const [target, kind] of [[title, 'move'], [resize, 'resize']] as const) {
    listen(target, 'keydown', event => {
      const e = event as KeyboardEvent;
      if (e.key === 'Escape' && drag?.id === id) { e.preventDefault(); endDrag(false); return; }
      const steps: Record<string, [number, number]> = { ArrowLeft: [-20, 0], ArrowRight: [20, 0], ArrowUp: [0, -20], ArrowDown: [0, 20] };
      const step = steps[e.key]; if (!step || !context || drag || !hasExtent()) return;
      e.preventDefault(); if (context.moveBlock) { status.textContent = context.moveBlock; return; }
      apply({ kind: 'place', captionId: id, rect: kind === 'resize' ? resizedWindowRect(card.rect, ...step, projection.width, projection.height) :
        movedRect(context, id, displayedWindowRect({ ...card.rect, left: card.rect.left + step[0], top: card.rect.top + step[1] }, projection.width, projection.height)) });
    });
    listen(target, 'pointerdown', event => {
      const e = event as PointerEvent;
      if (drag) { card.skipResizeClick = true; if (drag.pointer !== e.pointerId) endDrag(false); return; }
      if (e.button !== 0 || disposed || !context || !hasExtent() || !Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return;
      if (context.moveBlock) { status.textContent = context.moveBlock; return; }
      e.preventDefault();
      if (kind === 'move' && !apply({ kind: 'front', captionId: id })) return;
      target.focus({ preventScroll: true }); target.setPointerCapture?.(e.pointerId);
      card.skipResizeClick = false;
      drag = { id, kind, target, pointer: e.pointerId, startX: e.clientX, startY: e.clientY, base: card.rect, rect: card.rect, context, extent: extentVersion };
      node.dataset.gesture = kind;
      onMoving(true);
    });
    listen(target, 'pointermove', event => {
      const e = event as PointerEvent; if (drag?.id !== id || drag.target !== target || drag.pointer !== e.pointerId || !Number.isFinite(e.clientX) || !Number.isFinite(e.clientY)) return;
      const dx = e.clientX - drag.startX, dy = e.clientY - drag.startY;
      if (dx || dy) card.skipResizeClick = true;
      drag.rect = kind === 'resize' ? resizedWindowRect(drag.base, dx, dy, projection.width, projection.height) :
        displayedWindowRect({ ...drag.base, left: drag.base.left + dx, top: drag.base.top + dy }, projection.width, projection.height); paint();
    });
    listen(target, 'pointerup', event => { if (drag?.id === id && drag.target === target && drag.pointer === (event as PointerEvent).pointerId) endDrag(true); });
    for (const type of ['pointercancel', 'lostpointercapture']) listen(target, type, event => {
      if (drag?.id === id && drag.target === target && drag.pointer === (event as PointerEvent).pointerId) endDrag(false);
    });
    }
    return card;
  }
  function stageObstacles(): { cameraBox: WindowRect | null; otherControls: readonly WindowRect[] } {
    const key = `${projection.width}:${projection.height}:${layoutRevision}`;
    if (key === cachedObstacleKey && cachedObstacleKey !== '') {
      return { cameraBox: cachedCameraBox, otherControls: cachedOtherControls };
    }
    const stage = root.parentElement;
    if (!stage?.getBoundingClientRect || !stage.querySelectorAll) {
      cachedObstacleKey = '';
      cachedCameraBox = null;
      cachedOtherControls = [];
      return { cameraBox: null, otherControls: [] };
    }
    const origin = stage.getBoundingClientRect();
    if (!(origin.width > 0 && origin.height > 0)) {
      cachedObstacleKey = '';
      cachedCameraBox = null;
      cachedOtherControls = [];
      return { cameraBox: null, otherControls: [] };
    }
    const boxOf = (node: Element): WindowRect | null => {
      const box = node.getBoundingClientRect();
      return box.width > 0 && box.height > 0
        ? { left: box.left - origin.left, top: box.top - origin.top, width: box.width, height: box.height }
        : null;
    };
    const cameraNode = stage.querySelectorAll('.lv-project-camera')[0];
    const cameraBox = cameraNode ? boxOf(cameraNode) : null;
    const otherControls: WindowRect[] = [];
    for (const node of stage.querySelectorAll('.lv-camera-positions, .lv-stage-search, .lv-project-viewport-tools, .lv-pin-task, .lv-review-render-status')) {
      const box = boxOf(node);
      if (box) otherControls.push(box);
    }
    cachedObstacleKey = key;
    cachedCameraBox = cameraBox;
    cachedOtherControls = otherControls;
    return { cameraBox, otherControls };
  }
  function placeCards(context: WindowContext, nextRootHidden: boolean) {
    const view = cachedView ?? captionWindowView(context.source, context.memory, context.selectedId);
    const { cameraBox, otherControls } = cards.size > 0 && !nextRootHidden
      ? stageObstacles()
      : { cameraBox: null, otherControls: [] as readonly WindowRect[] };
    const placedRects: WindowRect[] = [];
    for (const [id, card] of cards) {
      const index = view.visibleIds.indexOf(id);
      const nextActive = String(index === view.visibleIds.length - 1);
      if (card.active !== nextActive) { card.active = nextActive; card.root.dataset.active = nextActive; }
      const nextSelected = String(id === context.selectedId);
      if (card.selected !== nextSelected) {
        card.selected = nextSelected;
        card.root.dataset.selected = nextSelected;
        card.line.dataset.selected = nextSelected;
      }
      const preferred = context.memory.placements.find(p => p.captionId === id)?.rect ?? card.initial;
      const clamped = displayedWindowRect(drag?.id === id ? drag.rect : preferred, projection.width, projection.height);
      const frontDuringRecovery = !projection.ready && nextActive === 'true';
      card.rect = drag?.id !== id && cameraBox
        ? avoidStageCameraOverlap(clamped, projection.width, projection.height, cameraBox,
          frontDuringRecovery ? otherControls : otherControls.concat(placedRects),
          frontDuringRecovery ? placedRects : undefined)
        : clamped;
      if (frontDuringRecovery && drag?.id !== id) {
        // Keep a readable scroll area and the bottom resize handle above a
        // lower panel. Use the full preferred placement again after recovery.
        for (const panel of otherControls) {
          const bottom = panel.top - 4;
          if (bottom < 44 + 60 + 44 + 2 || !overlap(card.rect, panel)) continue;
          const above = displayedWindowRect(card.rect, projection.width, bottom);
          if (cameraBox && overlap(above, cameraBox) || otherControls.some(tool => overlap(above, tool))) continue;
          card.rect = above;
          break;
        }
      }
      placedRects.push(card.rect);
      const nextLeft = `${card.rect.left}px`, nextTop = `${card.rect.top}px`;
      const nextWidth = `${card.rect.width}px`, nextHeight = `${card.rect.height}px`, nextZIndex = String(index + 2);
      if (card.left !== nextLeft) { card.left = nextLeft; card.root.style.left = nextLeft; }
      if (card.top !== nextTop) { card.top = nextTop; card.root.style.top = nextTop; }
      if (card.width !== nextWidth) { card.width = nextWidth; card.root.style.width = nextWidth; }
      if (card.height !== nextHeight) { card.height = nextHeight; card.root.style.height = nextHeight; }
      if (card.zIndex !== nextZIndex) { card.zIndex = nextZIndex; card.root.style.zIndex = nextZIndex; }
    }
  }
  function paint(layout = true) {
    if (disposed || !context) return;
    const nextRootHidden = context.visible === false || projection.width <= 0 || projection.height <= 0;
    if (root.hidden !== nextRootHidden) root.hidden = nextRootHidden;
    if (!cards.size) return;
    if (layout) placeCards(context, nextRootHidden);
    let pinById: Map<string, WindowProjection['pins'][number]> | null = null;
    if (projection.ready && projection.sourceToken === context.source.token && projection.sceneId === context.source.sceneId) {
      for (const p of projection.pins) {
        if (p.visible && cards.has(p.id) && Number.isFinite(p.x) && Number.isFinite(p.y)) {
          (pinById ??= new Map()).set(p.id, p);
        }
      }
    }
    for (const [id, card] of cards) {
      const item = captionById.get(id) ?? null;
      const pin = item?.pin === 'visible' || item?.pin === 'needsReview' ? pinById?.get(id) : undefined;
      const r = card.rect, x = pin ? Math.max(r.left, Math.min(pin.x, r.left + r.width)) : 0,
        y = pin ? Math.max(r.top, Math.min(pin.y, r.top + r.height)) : 0;
      const distance = pin ? Math.hypot(pin.x - x, pin.y - y) : 0;
      const nextLineHidden = !pin || distance === 0;
      if (card.lineHidden !== nextLineHidden) { card.lineHidden = nextLineHidden; card.line.hidden = nextLineHidden; }
      if (pin) {
        const nextLineLeft = `${x}px`, nextLineTop = `${y}px`, nextLineWidth = `${distance}px`;
        const nextLineTransform = `rotate(${Math.atan2(pin.y - y, pin.x - x)}rad)`;
        if (card.lineLeft !== nextLineLeft) { card.lineLeft = nextLineLeft; card.line.style.left = nextLineLeft; }
        if (card.lineTop !== nextLineTop) { card.lineTop = nextLineTop; card.line.style.top = nextLineTop; }
        if (card.lineWidth !== nextLineWidth) { card.lineWidth = nextLineWidth; card.line.style.width = nextLineWidth; }
        if (card.lineTransform !== nextLineTransform) { card.lineTransform = nextLineTransform; card.line.style.transform = nextLineTransform; }
      }
    }
  }
  function render(next: WindowContext) {
    if (disposed) return;
    layoutRevision++;
    if (next.source !== cachedSource) {
      cachedSource = next.source;
      captionById.clear();
      if (next.source.kind === 'ready') for (const c of next.source.captions) captionById.set(c.id, c);
    }
    const view = captionWindowView(next.source, next.memory, next.selectedId);
    cachedView = view;
    if (drag && (next.visible === false || drag.context.source.token !== next.source.token || drag.context.memory !== next.memory || drag.context.selectedId !== next.selectedId ||
      !view.visibleIds.includes(drag.id)))
      endDrag(false);
    if (scope !== next.source.sceneId) { for (const card of cards.values()) removeCard(card); cards.clear(); scope = next.source.sceneId; }
    context = next;
    for (const [id, card] of cards) if (!view.visibleIds.includes(id)) { removeCard(card); cards.delete(id); }
    for (const id of view.visibleIds) {
      const item = captionById.get(id) ?? null; if (!item) continue;
      let card = cards.get(id); if (!card) { card = createCard(id, item.mediaCount.kind === 'value' && item.mediaCount.value > 0 ? 300 : 200); cards.set(id, card); }
      if (item.mediaCount.kind === 'value' && item.mediaCount.value > 0 && card.initial.height === 200 && !next.memory.placements.some(p => p.captionId === id)) {
        card.initial = { ...card.initial, width: 280, height: 300 }; initialPositions.get(scope)!.set(id, card.initial);
      }
      const preview = next.preview?.token === next.source.token && next.preview.sceneId === next.source.sceneId && next.preview.captionId === id ? next.preview : undefined;
      const title = preview?.title === undefined ? captionTitle(item) : preview.title.trim() ? preview.title : '無題';
      if (card.title.textContent !== title) card.title.textContent = title;
      card.root.setAttribute('aria-label', title);
      const body = preview?.body ?? (item.body.kind === 'value' ? item.body.value : '本文の更新候補を確認してください。');
      if (card.body.textContent !== body) card.body.textContent = body;
      card.content?.render(next.visible !== false && projection.width > 0 && projection.height > 0);
      card.note.textContent = [item.needsReview || item.pin === 'needsReview' ? '要確認：ピン位置を確認してください。' : '',
        item.pin === 'unplaced' ? '未配置' : item.pin === 'ownerMissing' ? '対応モデルなし。記録は保持しています。' : item.pin === 'ownerHidden' ? 'モデルは非表示です。' : item.pin === 'unavailable' ? 'ピンを表示できません。' : ''].filter(Boolean).join(' ');
      card.note.hidden = !card.note.textContent;
      card.close.disabled = Boolean(drag);
      card.resize.disabled = Boolean(drag ? drag.id !== id : next.moveBlock);
    }
    const key = JSON.stringify(view.visibleIds.map(id => [id, cards.get(id)?.title.textContent]));
    if (key !== optionKey) {
      optionKey = key; front.replaceChildren(...view.visibleIds.map(id => { const o = make('option', cards.get(id)!.title.textContent ?? ''); o.value = id; return o; }));
    }
    front.value = view.visibleIds.at(-1) ?? ''; front.disabled = arrange.disabled = Boolean(drag) || !view.visibleIds.length;
    tools.hidden = !view.visibleIds.length && !view.suppressedIds.length && !view.issue;
    status.textContent = view.issue ?? (view.suppressedIds.length ? '表示できない比較項目があります。保持内容は変更していません。' : '');
    paint();
  }
  const changeFront = () => { if (!disposed && !front.disabled) apply({ kind: 'front', captionId: front.value }); };
  const arrangeAll = () => {
    if (!context || disposed || arrange.disabled || !projection.width || !projection.height) return;
    const ids = captionWindowView(context.source, context.memory, context.selectedId).visibleIds;
    const columns = Math.max(1, Math.floor(projection.width / 296));
    apply({ kind: 'arrange', placements: ids.map((captionId, i) => ({ captionId,
      rect: displayedWindowRect({ left: (i % columns) * 296, top: Math.floor(i / columns) * 216, width: 280, height: 200 }, projection.width, projection.height) })) });
  };
  front.addEventListener('change', changeFront); arrange.addEventListener('click', arrangeAll);
  return { root, tools, render,
    windowContent(captionId: string) { return cards.get(captionId)?.body.parentElement; },
    coversPin(pin: { x: number; y: number }) {
      if (context?.visible === false) return false;
      for (const { rect } of cards.values()) {
        if (pin.x >= rect.left && pin.x < rect.left + rect.width && pin.y >= rect.top && pin.y < rect.top + rect.height) return true;
      }
      return false;
    },
    pinDestination(pin: { x: number; y: number }) {
      if (!hasExtent() || !Number.isFinite(pin.x) || !Number.isFinite(pin.y)) return null;
      const blocks = occupied(), margin = 24;
      const candidates = (value: number, span: number, edges: number[]) => {
        const inset = Math.min(margin, span / 2);
        return [value, ...edges, span / 2].map(v => Math.min(span - inset, Math.max(inset, v)));
      };
      const xs = candidates(pin.x, projection.width, blocks.flatMap(b => [b.left - margin, b.left + b.width + margin]));
      const ys = candidates(pin.y, projection.height, blocks.flatMap(b => [b.top - margin, b.top + b.height + margin]));
      let best: { x: number; y: number } | null = null, nearest = Infinity;
      for (const x of xs) for (const y of ys) {
        const distance = Math.hypot(x - pin.x, y - pin.y);
        if (distance < nearest && blocks.every(b => !overlap({ left: x - 22, top: y - 22, width: 44, height: 44 }, b))) {
          best = { x, y }; nearest = distance;
        }
      }
      return best;
    }, placement(captionId: string): WindowRect | undefined {
      if (disposed || !context || !captionWindowView(context.source, context.memory, context.selectedId).visibleIds.includes(captionId)) return;
      const rect = context.memory.placements.find(p => p.captionId === captionId)?.rect ?? cards.get(captionId)?.initial;
      return rect && Object.freeze({ ...rect });
    }, invalidateObstacles() { cachedObstacleKey = ''; }, project(next: WindowProjection) {
      const wasReady = projection.ready;
      const extentChanged = projection.width !== next.width || projection.height !== next.height;
      projection = [next.width, next.height].every(n => Number.isFinite(n) && n >= 0) ? next : { ...next, ready: false, width: 0, height: 0 };
      if (extentChanged) extentVersion++;
      if (drag && extentChanged) endDrag(false);
      // Camera-only frames move the links, not the windows. Rendering, drag
      // and release call paint() directly, including any changed placements.
      else paint(extentChanged || wasReady !== projection.ready || !cachedObstacleKey);
    },
    setLinkedHover(captionId: string | null) {
      if (disposed || captionId === linkedHoverId) return;
      const prev = linkedHoverId !== null ? cards.get(linkedHoverId) : undefined;
      if (prev) applyCardHover(prev, false);
      linkedHoverId = captionId;
      const next = captionId !== null ? cards.get(captionId) : undefined;
      if (next) applyCardHover(next, true);
    },
    dispose() { if (disposed) return; endDrag(false); disposed = true; linkedHoverId = null; cardHoverId = null; cardFocusId = null; for (const card of cards.values()) removeCard(card);
      cards.clear(); front.removeEventListener('change', changeFront); arrange.removeEventListener('click', arrangeAll); root.remove(); tools.remove(); } };
}
