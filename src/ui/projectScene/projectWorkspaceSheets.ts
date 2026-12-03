export interface WorkspaceSheetControllerOptions {
  readonly root: HTMLElement;
  readonly help: HTMLDetailsElement;
  readonly settingsRoot: HTMLDetailsElement;
  readonly addSettings: HTMLDetailsElement;
  readonly advancedSummary: HTMLElement;
  readonly advancedSheet: HTMLElement;
  readonly detailPane: HTMLElement;
  readonly listRoot: HTMLElement;
  readonly modelsRoot: () => HTMLElement | undefined;
  readonly materialsRoot: () => HTMLElement | undefined;
  readonly mobileLayout: MediaQueryList | undefined;
  readonly isDisposed: () => boolean;
  readonly isComposingInput: () => boolean;
  readonly isActionBlocked: () => boolean;
  readonly isDisclosureBlocked: () => boolean;
  readonly onBlockedDisclosureOpen: () => void;
}

/** Manages floating header/record disclosure sheets and mobile virtual-keyboard viewport sizing. */
export function createWorkspaceSheetController(document: Document, options: WorkspaceSheetControllerOptions) {
  const {
    root, help, settingsRoot, addSettings, advancedSummary, advancedSheet,
    detailPane, listRoot, mobileLayout, isDisposed, isComposingInput,
    isActionBlocked, isDisclosureBlocked, onBlockedDisclosureOpen,
  } = options;
  const win = document.defaultView;
  const visualViewport = win?.visualViewport;
  const cleanups: (() => void)[] = [];

  const listen = (target: EventTarget | null | undefined, type: string, handler: EventListener, capture?: boolean) => {
    target?.addEventListener?.(type, handler, capture);
    cleanups.push(() => target?.removeEventListener?.(type, handler, capture));
  };

  const wrapDisclosure = (disclosure: HTMLDetailsElement) => {
    const panel = document.createElement('div');
    panel.className = 'lv-header-sheet';
    for (const child of Array.from(disclosure.children).slice(1)) panel.append(child);
    disclosure.append(panel);
    return panel;
  };

  const helpSheet = wrapDisclosure(help);
  const settingsSheet = wrapDisclosure(settingsRoot);

  function positionHeaderSheets() {
    if (!win) return;
    for (const [entry, panel] of [[help, helpSheet], [settingsRoot, settingsSheet]] as const) {
      if (!entry.open) continue;
      const rect = entry.getBoundingClientRect?.();
      if (!rect) continue;
      const top = Math.min(rect.bottom + 8, Math.max(12, win.innerHeight - 180));
      panel.style.top = `${top}px`;
      panel.style.maxHeight = `${Math.max(120, win.innerHeight - top - 12)}px`;
    }
  }

  function positionRecordSheets() {
    if (!win || !addSettings.open) return;
    const rect = advancedSummary.getBoundingClientRect?.();
    if (!rect) return;
    const width = Math.min(380, Math.max(120, win.innerWidth - 24));
    const above = win.innerHeight - rect.bottom < 180 && rect.top > win.innerHeight / 2;
    const max = Math.max(100, Math.min(420, above ? rect.top - 20 : win.innerHeight - rect.bottom - 20));
    advancedSheet.style.width = `${width}px`;
    advancedSheet.style.left = `${Math.max(12, Math.min(win.innerWidth - width - 12, rect.right - width))}px`;
    advancedSheet.style.maxHeight = `${max}px`;
    advancedSheet.style.top = above ? 'auto' : `${rect.bottom + 8}px`;
    advancedSheet.style.bottom = above ? `${win.innerHeight - rect.top + 8}px` : 'auto';
  }

  function positionMobileEditor() {
    const focused = document.activeElement;
    const modelField = focused?.matches?.('input[type="number"]:not([readonly])') && options.modelsRoot()?.contains(focused)
      ? focused.closest('label') : null;
    const editing = mobileLayout?.matches && focused && (
      detailPane.contains(focused) && focused.matches('textarea:not([readonly]), input[type="text"]:not([readonly])') ||
      listRoot.contains(focused) && focused.matches('input[type="search"]') ||
      options.materialsRoot()?.contains(focused) && focused.matches('input[type="text"]:not([readonly])') ||
      modelField);
    const height = visualViewport?.height ?? 0;
    const covered = (win?.innerHeight ?? 0) - height;
    if ((editing || root.dataset.keyboard) && visualViewport?.scale === 1 && height > 0 && covered > 80) {
      root.style.setProperty('--lv-visible-bottom', `${Math.floor(height + visualViewport.offsetTop)}px`);
      root.dataset.keyboard = 'true';
    } else {
      root.style.removeProperty('--lv-visible-bottom');
      delete root.dataset.keyboard;
    }
    if (modelField) modelField.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    else if (editing && (root.dataset.keyboard || (win?.innerHeight ?? 0) <= 480))
      focused.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  const mobileFocusChanged = () => {
    queueMicrotask(() => { if (!isDisposed()) positionMobileEditor(); });
  };

  listen(addSettings, 'toggle', positionRecordSheets);
  listen(addSettings, 'click', event => {
    if ((event.target as Element)?.closest?.('summary') && isComposingInput()) event.preventDefault();
  });
  listen(addSettings, 'keydown', event => {
    const keyEvent = event as KeyboardEvent;
    if (keyEvent.key !== 'Escape' || keyEvent.defaultPrevented || !addSettings.open || keyEvent.isComposing || isComposingInput() || isActionBlocked()) return;
    keyEvent.preventDefault();
    addSettings.open = false;
    advancedSummary.focus?.({ preventScroll: true });
  });

  const closeRecordSheets = (event: Event) => {
    if (isComposingInput()) return;
    const target = event.target as Node | null;
    if (!target) return;
    if (addSettings.open && !addSettings.contains(target)) addSettings.open = false;
  };
  listen(document, 'pointerdown', closeRecordSheets, true);
  listen(document, 'focusin', closeRecordSheets);

  for (const disclosure of [help, settingsRoot]) {
    listen(disclosure, 'toggle', () => {
      if (disclosure.open) {
        for (const other of [help, settingsRoot]) if (other !== disclosure) other.open = false;
        positionHeaderSheets();
      }
    });
    listen(disclosure, 'click', event => {
      if ((event.target as Element)?.closest?.('summary') && isDisclosureBlocked()) {
        event.preventDefault();
        onBlockedDisclosureOpen();
      }
    });
    listen(disclosure, 'keydown', event => {
      const keyEvent = event as KeyboardEvent;
      if (keyEvent.key !== 'Escape' || !disclosure.open || keyEvent.defaultPrevented || keyEvent.isComposing || isComposingInput()) return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      disclosure.open = false;
      (disclosure.children[0] as HTMLElement | undefined)?.focus?.({ preventScroll: true });
    });
  }

  const dismissHeaderSheets = (event: Event) => {
    const target = event.target as Node | null;
    if (isDisposed() || !target || isComposingInput() || event.defaultPrevented ||
      (target as Element).closest?.('.lv-context-help-note')) return;
    for (const disclosure of [help, settingsRoot]) if (disclosure.open && !disclosure.contains(target)) disclosure.open = false;
  };
  listen(document, 'pointerdown', dismissHeaderSheets, true);
  listen(document, 'focusin', dismissHeaderSheets);

  listen(win, 'resize', positionHeaderSheets);
  listen(win, 'resize', positionMobileEditor);
  listen(visualViewport, 'resize', positionMobileEditor);
  listen(root, 'focusin', mobileFocusChanged);
  listen(root, 'focusout', mobileFocusChanged);

  return {
    helpSheet,
    settingsSheet,
    positionHeaderSheets,
    positionRecordSheets,
    dispose() {
      for (const cleanup of cleanups) cleanup();
      cleanups.length = 0;
    },
  };
}
