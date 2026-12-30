import type { CameraNavigationEvent } from './viewState';
import type { WorkspaceViewportPresentation } from './projectWorkspacePorts';

export interface WorkspaceMarkerPin {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly visible: boolean;
  readonly scale?: number;
  readonly color?: string;
  readonly status?: 'normal' | 'needsReview';
  readonly notice?: string;
}

export interface WorkspaceMarkersSyncParams {
  readonly sceneId: string;
  readonly token: string;
  readonly ready: boolean;
  readonly selectedId: string | null;
  readonly pins: readonly WorkspaceMarkerPin[];
  readonly previewPinScale: number | null;
  readonly captionName: (captionId: string) => string | undefined;
  readonly isAssetPin: (captionId: string) => boolean;
}

export interface WorkspaceMarkersOptions {
  readonly pressedPointers: Set<number>;
  readonly getToken: () => string;
  readonly getInstalledToken: () => string | undefined;
  readonly getSceneId: () => string;
  readonly getViewportStatus: () => { readonly ready: boolean; readonly cameraReady?: boolean; readonly dragging: boolean };
  readonly readPins: () => readonly { readonly id: string; readonly visible: boolean }[];
  readonly isDisposed: () => boolean;
  readonly isChoosing: () => boolean;
  readonly isMarkerActivateBlocked: () => boolean;
  readonly isNavigationBlocked: () => boolean;
  readonly isDragBlocked: () => boolean;
  readonly invalidateGesture: () => void;
  readonly reservePointer: (active: boolean) => void;
  readonly canNavigateCamera: () => boolean;
  readonly navigateCamera: (event: CameraNavigationEvent) => boolean;
  readonly onSelect: (captionId: string) => void;
  readonly onHover?: (captionId: string | null) => void;
}

type MarkerEntry = {
  readonly node: HTMLButtonElement;
  readonly key: string;
  readonly captionId: string;
  name: string;
  x: number;
  y: number;
  visible: boolean;
  hidden: boolean;
  opacity: string;
  scale: string;
  color: string;
  setPropertyFn: CSSStyleDeclaration['setProperty'] | undefined;
  review: string;
  description: string | null;
  title: string;
  selected: boolean;
  pressed: string;
  zIndex: string;
  cleanup: () => void;
};

/** Projected 3D pin marker overlay with dirty-checked DOM updates and camera drag routing. */
export function createWorkspaceMarkers(document: Document, options: WorkspaceMarkersOptions) {
  const root = document.createElement('div');
  root.className = 'lv-project-markers';

  const entries = new Map<string, MarkerEntry>();
  const nodes = new Set<HTMLButtonElement>();

  let currentSceneId = '';
  let linkedHoverId: string | null = null;
  let markerHoverId: string | null = null;
  let markerFocusId: string | null = null;

  let navigation: {
    id: string;
    pointer: number;
    node: HTMLButtonElement;
    token: string;
    scene: string;
    startX: number;
    startY: number;
    x: number;
    y: number;
    kind: 'orbit' | 'pan';
    started: boolean;
  } | null = null;
  let navigationSerial = 0;
  let skipClickNode: HTMLButtonElement | null = null;

  function applyEntryHover(entry: MarkerEntry) {
    const linked = entry.captionId === linkedHoverId;
    if (linked) {
      if (entry.node.dataset.linkedHover !== 'true') entry.node.dataset.linkedHover = 'true';
    } else if (entry.node.dataset.linkedHover !== undefined) {
      delete entry.node.dataset.linkedHover;
    }
    const nextZIndex = linked ? '4' : entry.selected ? '2' : '1';
    if (entry.zIndex !== nextZIndex) {
      entry.node.style.zIndex = nextZIndex;
      entry.zIndex = nextZIndex;
    }
  }

  function finishNavigation() {
    const held = navigation;
    if (!held) return;
    navigation = null;
    options.pressedPointers.delete(held.pointer);
    if (held.started) {
      skipClickNode = held.node;
      options.navigateCamera({ phase: 'end', id: held.id });
    }
    if (held.node.hasPointerCapture?.(held.pointer)) held.node.releasePointerCapture?.(held.pointer);
    if (!options.pressedPointers.size) options.reservePointer(false);
  }

  function activateMarker(marker: HTMLButtonElement, event: MouseEvent) {
    if (skipClickNode === marker) {
      skipClickNode = null;
      return;
    }
    if (options.isMarkerActivateBlocked()) return;
    let captionId = marker.dataset.captionId;
    if (!captionId) return;
    if ('pointerType' in event && event.pointerType === 'touch') {
      let closest = Infinity;
      const sceneId = options.getSceneId();
      for (const pin of options.readPins()) {
        const candidate = entries.get(`${sceneId}:${pin.id}`);
        if (!pin.visible || !candidate || !candidate.node.isConnected) continue;
        const rect = candidate.node.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) continue;
        const distance = Math.hypot(event.clientX - rect.left - rect.width / 2, event.clientY - rect.top - rect.height / 2);
        if (distance < closest) {
          closest = distance;
          captionId = pin.id;
        }
      }
    }
    options.onSelect(captionId);
  }

  function createEntry(key: string, captionId: string): MarkerEntry {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = 'lv-project-marker';
    node.dataset.captionId = captionId;
    node.style.left = node.style.top = '0';

    const onClick = (event: MouseEvent) => {
      if (!node.disabled) activateMarker(node, event);
    };
    const onContextMenu = (event: MouseEvent) => {
      event.preventDefault();
    };
    const onKeyDown = () => {
      skipClickNode = null;
    };
    const onPointerDown = (event: PointerEvent) => {
      skipClickNode = null;
      if (event.pointerType === 'touch') return;
      const blocked = options.isNavigationBlocked();
      const wasHeld = !!navigation;
      if (wasHeld) {
        skipClickNode = navigation!.node;
        finishNavigation();
        return;
      }
      if (blocked || !options.canNavigateCamera() || !event.isPrimary ||
        event.button !== 0 && event.button !== 2 || event.altKey || event.metaKey || event.ctrlKey ||
        event.button === 0 && (options.isChoosing() || event.shiftKey) ||
        ![event.clientX, event.clientY].every(Number.isFinite)) return;
      const current = options.getViewportStatus();
      if (!(current.cameraReady ?? current.ready) || current.dragging) return;
      options.pressedPointers.add(event.pointerId);
      options.invalidateGesture();
      navigation = {
        id: `marker-camera-${++navigationSerial}`,
        pointer: event.pointerId,
        node,
        token: options.getToken(),
        scene: options.getSceneId(),
        startX: event.clientX,
        startY: event.clientY,
        x: event.clientX,
        y: event.clientY,
        kind: event.button === 2 ? 'pan' : 'orbit',
        started: false,
      };
      try {
        node.setPointerCapture?.(event.pointerId);
      } catch {
        finishNavigation();
        return;
      }
      if (event.button === 2) event.preventDefault();
    };
    const onPointerMove = (event: PointerEvent) => {
      const held = navigation;
      if (!held || event.pointerId !== held.pointer) return;
      if (options.isDragBlocked() || options.pressedPointers.size !== 1 ||
        held.token !== options.getInstalledToken() || held.scene !== options.getSceneId() ||
        ![event.clientX, event.clientY].every(Number.isFinite) || event.buttons === 0) {
        finishNavigation();
        return;
      }
      if (!held.started) {
        if (Math.hypot(event.clientX - held.startX, event.clientY - held.startY) <= 4) return;
        skipClickNode = node;
        held.started = options.navigateCamera({ phase: 'begin', id: held.id, kind: held.kind }) === true;
        if (!held.started) {
          finishNavigation();
          return;
        }
      }
      const dx = event.clientX - held.x;
      const dy = event.clientY - held.y;
      held.x = event.clientX;
      held.y = event.clientY;
      event.preventDefault();
      if (!options.navigateCamera({ phase: 'move', id: held.id, dx, dy })) finishNavigation();
    };
    const onPointerEnd = (event: PointerEvent) => {
      // PinCameraSurface owns touch through touchend, including a held tap.
      if (event.pointerType === 'touch') return;
      options.pressedPointers.delete(event.pointerId);
      options.invalidateGesture();
      if (navigation?.pointer === event.pointerId) finishNavigation();
      if (!options.pressedPointers.size) options.reservePointer(false);
    };
    const onPointerEnter = (event: PointerEvent) => {
      if (event.pointerType === 'touch' || navigation) return;
      markerHoverId = captionId;
      options.onHover?.(captionId);
    };
    const onPointerLeave = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      if (markerHoverId === captionId) {
        markerHoverId = null;
        options.onHover?.(markerFocusId);
      }
    };
    const onFocus = () => {
      if (navigation) return;
      markerFocusId = captionId;
      options.onHover?.(captionId);
    };
    const onBlur = () => {
      if (markerFocusId === captionId) {
        markerFocusId = null;
        options.onHover?.(markerHoverId);
      }
    };

    node.addEventListener('click', onClick);
    node.addEventListener('contextmenu', onContextMenu);
    node.addEventListener('keydown', onKeyDown);
    node.addEventListener('pointerdown', onPointerDown);
    node.addEventListener('pointermove', onPointerMove);
    node.addEventListener('pointerup', onPointerEnd);
    node.addEventListener('pointercancel', onPointerEnd);
    node.addEventListener('lostpointercapture', onPointerEnd);
    node.addEventListener('pointerenter', onPointerEnter);
    node.addEventListener('pointerleave', onPointerLeave);
    node.addEventListener('focus', onFocus);
    node.addEventListener('blur', onBlur);

    const entry: MarkerEntry = {
      node,
      key,
      captionId,
      name: '',
      x: NaN,
      y: NaN,
      visible: false,
      hidden: false,
      opacity: '',
      scale: '',
      color: '',
      setPropertyFn: undefined,
      review: '',
      description: null,
      title: '',
      selected: false,
      pressed: '',
      zIndex: '',
      cleanup: () => {
        node.removeEventListener('click', onClick);
        node.removeEventListener('contextmenu', onContextMenu);
        node.removeEventListener('keydown', onKeyDown);
        node.removeEventListener('pointerdown', onPointerDown);
        node.removeEventListener('pointermove', onPointerMove);
        node.removeEventListener('pointerup', onPointerEnd);
        node.removeEventListener('pointercancel', onPointerEnd);
        node.removeEventListener('lostpointercapture', onPointerEnd);
        node.removeEventListener('pointerenter', onPointerEnter);
        node.removeEventListener('pointerleave', onPointerLeave);
        node.removeEventListener('focus', onFocus);
        node.removeEventListener('blur', onBlur);
      },
    };
    entries.set(key, entry);
    nodes.add(node);
    return entry;
  }

  function applyGeometry(entry: MarkerEntry, x: number, y: number, visible: boolean, retained: boolean) {
    const nextHidden = !visible && !retained;
    const nextOpacity = visible ? '' : '0';
    if (entry.hidden !== nextHidden) {
      entry.node.hidden = nextHidden;
      entry.hidden = nextHidden;
    }
    if (entry.x !== x || entry.y !== y) {
      entry.node.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
      entry.x = x;
      entry.y = y;
    }
    if (entry.opacity !== nextOpacity) {
      entry.node.style.opacity = nextOpacity;
      entry.opacity = nextOpacity;
    }
    entry.visible = visible;
  }

  function sync(params: WorkspaceMarkersSyncParams) {
    currentSceneId = params.sceneId;
    const focusedMarker = nodes.has(document.activeElement as HTMLButtonElement)
      ? document.activeElement as HTMLButtonElement
      : null;
    const activeKeys = new Set<string>();
    const markerChildren: HTMLButtonElement[] = [];

    for (const projected of params.pins) {
      const key = `${params.sceneId}:${projected.id}`;
      const existing = entries.get(key);
      if (!params.ready ||
        !(projected.visible || navigation?.node === existing?.node) ||
        !Number.isFinite(projected.x) || !Number.isFinite(projected.y)) continue;

      const markerName = params.captionName(projected.id);
      if (markerName === undefined) continue;

      activeKeys.add(key);
      const entry = existing ?? createEntry(key, projected.id);
      const node = entry.node;

      if (entry.name !== markerName) {
        node.textContent = markerName;
        node.setAttribute('aria-label', markerName);
        entry.name = markerName;
      }

      applyGeometry(entry, projected.x, projected.y, projected.visible, navigation?.node === node);

      const setProperty = node.style.setProperty;
      const styleChanged = setProperty !== entry.setPropertyFn;
      const editingModelPin = params.previewPinScale != null && params.isAssetPin(projected.id);
      const nextScale = String((editingModelPin ? params.previewPinScale : null) ?? projected.scale ?? 1);
      if (setProperty && (styleChanged || entry.scale !== nextScale)) {
        setProperty.call(node.style, '--lv-pin-scale', nextScale);
        entry.scale = nextScale;
      }

      const nextColor = projected.color ?? '#a08045';
      if (setProperty && (styleChanged || entry.color !== nextColor)) {
        setProperty.call(node.style, '--lv-pin-color', nextColor);
        entry.color = nextColor;
      }
      if (styleChanged) entry.setPropertyFn = setProperty;

      const isReview = projected.status === 'needsReview';
      const nextReview = String(isReview);
      if (entry.review !== nextReview) {
        node.setAttribute('data-review', nextReview);
        entry.review = nextReview;
      }

      const nextDescription = isReview ? (projected.notice ?? '要確認') : null;
      const nextTitle = isReview ? `${markerName}（${projected.notice ?? '要確認'}）` : '';
      if (entry.description !== nextDescription) {
        if (nextDescription !== null) node.setAttribute('aria-description', nextDescription);
        else node.removeAttribute('aria-description');
        entry.description = nextDescription;
      }
      if (entry.title !== nextTitle) {
        node.title = nextTitle;
        entry.title = nextTitle;
      }

      const isSelected = projected.id === params.selectedId;
      entry.selected = isSelected;
      const nextPressed = String(isSelected);
      if (entry.pressed !== nextPressed) {
        node.setAttribute('aria-pressed', nextPressed);
        entry.pressed = nextPressed;
      }

      applyEntryHover(entry);

      markerChildren.push(node);
    }

    let hoverCleared = false;
    for (const [key, entry] of entries) {
      if (!activeKeys.has(key)) {
        if (navigation?.node === entry.node) finishNavigation();
        if (markerHoverId === entry.captionId) { markerHoverId = null; hoverCleared = true; }
        if (markerFocusId === entry.captionId) { markerFocusId = null; hoverCleared = true; }
        entry.cleanup();
        entries.delete(key);
        nodes.delete(entry.node);
      }
    }

    const wanted = new Set<HTMLElement>(markerChildren);
    for (const node of Array.from(root.children)) {
      if (!wanted.has(node as HTMLElement)) node.remove();
    }
    markerChildren.forEach((node, index) => {
      if (root.children[index] !== node) root.insertBefore(node, root.children[index] ?? null);
    });

    if (focusedMarker && nodes.has(focusedMarker) && document.activeElement !== focusedMarker) {
      focusedMarker.focus({ preventScroll: true });
    }
    if (hoverCleared && !options.isDisposed()) options.onHover?.(markerHoverId ?? markerFocusId);
  }

  function projectFrame(
    sceneId: string,
    selectedPinId: string | undefined,
    pins: WorkspaceViewportPresentation['pins'],
  ): { ok: true; selectedPin?: WorkspaceViewportPresentation['pins'][number] } | { ok: false } {
    const moves: { entry: MarkerEntry; x: number; y: number; visible: boolean }[] = [];
    const ids = new Set<string>();
    let selectedPin: WorkspaceViewportPresentation['pins'][number] | undefined;

    for (const pin of pins) {
      if (!Number.isFinite(pin.x) || !Number.isFinite(pin.y) || ids.has(pin.id)) return { ok: false };
      ids.add(pin.id);
      if (pin.id === selectedPinId) selectedPin = pin;
      const entry = entries.get(`${sceneId}:${pin.id}`);
      if (!entry) {
        if (pin.visible) return { ok: false };
        continue;
      }
      moves.push({ entry, x: pin.x, y: pin.y, visible: pin.visible });
    }

    const prefix = `${sceneId}:`;
    for (const key of entries.keys()) {
      if (key.startsWith(prefix) && !ids.has(key.slice(prefix.length))) return { ok: false };
    }

    currentSceneId = sceneId;
    for (const move of moves) {
      const retained = navigation?.node === move.entry.node || document.activeElement === move.entry.node;
      applyGeometry(move.entry, move.x, move.y, move.visible, retained);
    }

    return { ok: true, selectedPin };
  }

  function setLinkedHover(captionId: string | null) {
    if (options.isDisposed()) return;
    const prevId = linkedHoverId;
    linkedHoverId = captionId;
    if (prevId !== null && prevId !== captionId && currentSceneId) {
      const prev = entries.get(`${currentSceneId}:${prevId}`);
      if (prev) applyEntryHover(prev);
    }
    if (captionId !== null && currentSceneId) {
      const next = entries.get(`${currentSceneId}:${captionId}`);
      if (next) applyEntryHover(next);
    }
  }

  function focusMarker(sceneId: string, captionId: string | undefined): boolean {
    if (!captionId) return false;
    const entry = entries.get(`${sceneId}:${captionId}`);
    if (!entry || entry.node.hidden) return false;
    entry.node.focus({ preventScroll: true });
    return true;
  }

  function cancelNavigationForCanvas(): boolean {
    const held = navigation;
    if (!held) return false;
    skipClickNode = held.node;
    finishNavigation();
    return true;
  }

  return {
    root,
    activateMarker,
    finishNavigation,
    cancelNavigationForCanvas,
    navigatingMatches: (token: string, sceneId: string) =>
      !!navigation && (navigation.token !== token || navigation.scene !== sceneId),
    sync,
    projectFrame,
    focusMarker,
    setLinkedHover,
    dispose() {
      finishNavigation();
      linkedHoverId = null;
      markerHoverId = null;
      markerFocusId = null;
      for (const entry of entries.values()) entry.cleanup();
      entries.clear();
      nodes.clear();
    },
  };
}
