import { describe, expect, it, vi } from 'vitest';
import { createValidationWorkspace, type ValidationWorkspacePorts } from '../../src/projectScene/validationWorkspace';
import { RecordedDocument, record, type RecordedNode } from './domRecorder';
import { triangleGlb } from '../e2e/fixtures';

const FILE_HELP = '3Dデータから記録を始めるか、保存したファイルで続きを開けます。';
const all = (node: RecordedNode): RecordedNode[] => [node, ...node.children.flatMap(all)];

function setup(list: ValidationWorkspacePorts['list'] = async () => []) {
  const document = new RecordedDocument();
  const windowListeners = new Map<string, Set<() => void>>();
  Object.assign(document, {
    defaultView: {
      addEventListener: (name: string, handler: () => void) => { const set = windowListeners.get(name) ?? new Set(); set.add(handler); windowListeners.set(name, set); },
      removeEventListener: (name: string, handler: () => void) => { windowListeners.get(name)?.delete(handler); },
    },
  });
  const open = vi.fn<ValidationWorkspacePorts['open']>(async () => { throw Error('must not open'); });
  const ui = createValidationWorkspace(document.asDocument(), {
    fileLimits: { maxFileBytes: 1_000_000, maxJsonBytes: 100_000, maxItems: 10_000, maxValues: 100_000, maxPixels: 10_000 },
    decode: (async () => { throw Error('unused'); }) as never,
    list, open, selected() {}, render: async () => { throw Error('must not render'); },
    mountEditor: () => { throw Error('must not mount'); },
  });
  const root = record(ui.root);
  const form = all(root).find(node => node.tag === 'form' && node.className === 'lv-home-picker')!;
  const openFile = all(root).find(node => node.tag === 'button' && node.textContent === 'ファイルを開く')!;
  const hint = all(root).find(node => node.className === 'lv-home-drop-hint')!;
  const fire = (name: string, dataTransfer?: object) => {
    const event = { dataTransfer, preventDefault: vi.fn() };
    form.fire(name, event);
    return event;
  };
  const files = (file: File) => ({ files: [file], types: ['Files'] });
  const status = () => all(root).filter(node => node.className.includes('lv-validation-status')).map(node => node.textContent).join('');
  return { ui, form, openFile, hint, fire, files, windowListeners, status, open, root };
}

describe('Home drop target', () => {
  it('adds a separate drop hint without changing the file help or primary action text', async () => {
    const t = setup();
    await t.ui.ready;
    const help = all(t.root).filter(node => node.tag === 'p' && node.textContent === FILE_HELP);
    expect(help).toHaveLength(1);
    expect(t.openFile.textContent).toBe('ファイルを開く');
    expect(t.hint.textContent).toBe('ここにドロップでも開けます。');
    expect(t.hint.textContent).not.toContain(FILE_HELP);
    await t.ui.dispose();
  });

  it('keeps nested drag depth and ignores drags that carry no file', async () => {
    const t = setup();
    await t.ui.ready;
    t.fire('dragenter', { files: [], types: ['text/plain'] });
    expect(t.form.dataset.dropActive).not.toBe('true');
    const enter = t.fire('dragenter', { files: [], types: ['Files'] });
    expect(enter.preventDefault).toHaveBeenCalled();
    t.fire('dragenter', { files: [], types: ['Files'] });
    expect(t.form.dataset.dropActive).toBe('true');
    t.fire('dragleave');
    expect(t.form.dataset.dropActive).toBe('true');
    t.fire('dragleave');
    expect(t.form.dataset.dropActive).toBe('false');
    await t.ui.dispose();
  });

  it('sends a dropped file to the same inspection as the picker and clears the highlight', async () => {
    const t = setup();
    await t.ui.ready;
    const file = new File(['incomplete zip file, no directory'], '未完の作業.zip', { type: 'application/zip' });
    t.fire('dragenter', t.files(file));
    const drop = t.fire('drop', t.files(file));
    expect(drop.preventDefault).toHaveBeenCalled();
    expect(t.form.dataset.dropActive).toBe('false');
    await vi.waitFor(() => expect(all(t.root).some(node => node.className === 'lv-picked-name' && !node.hidden && node.textContent === '未完の作業.zip')).toBe(true));
    expect(t.open).not.toHaveBeenCalled();
    await t.ui.dispose();
  });

  it('opens the creation decision for a dropped model and ignores further drops while deciding', async () => {
    const t = setup();
    await t.ui.ready;
    const model = new File([triangleGlb()], 'dropped.glb', { type: 'model/gltf-binary' });
    t.fire('dragenter', t.files(model));
    t.fire('drop', t.files(model));
    expect(t.form.dataset.dropActive).toBe('false');
    const create = () => all(t.root).find(node => node.tag === 'button' && node.textContent === 'プロジェクトを作成')!;
    await vi.waitFor(() => expect(create().parent!.hidden).toBe(false));
    const picked = () => all(t.root).find(node => node.className === 'lv-picked-name')!;
    const help = all(t.root).find(node => node.tag === 'p' && node.textContent === FILE_HELP)!;
    expect(help.hidden).toBe(true);
    expect(t.hint.hidden).toBe(true);
    const name = picked().textContent;
    expect(name).toBe('dropped.glb');
    const other = new File(['x'], 'other.zip', { type: 'application/zip' });
    t.fire('dragenter', t.files(other));
    expect(t.form.dataset.dropActive).not.toBe('true');
    t.fire('drop', t.files(other));
    expect(picked().textContent).toBe(name);
    await t.ui.dispose();
  });

  it('ignores drops while busy', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const t = setup(async () => { await gate; return []; });
    const file = new File(['x'], 'busy.zip', { type: 'application/zip' });
    t.fire('dragenter', t.files(file));
    expect(t.form.dataset.dropActive).not.toBe('true');
    t.fire('drop', t.files(file));
    expect(all(t.root).some(node => node.className === 'lv-picked-name' && !node.hidden)).toBe(false);
    release();
    await t.ui.ready;
    await t.ui.dispose();
  });

  it('clears the highlight on blur and dragend and removes window listeners on dispose', async () => {
    const t = setup();
    await t.ui.ready;
    const file = new File(['x'], 'a.zip');
    for (const name of ['blur', 'dragend']) {
      t.fire('dragenter', t.files(file));
      expect(t.form.dataset.dropActive).toBe('true');
      for (const handler of t.windowListeners.get(name)!) handler();
      expect(t.form.dataset.dropActive).toBe('false');
    }
    await t.ui.dispose();
    expect(t.windowListeners.get('blur')!.size).toBe(0);
    expect(t.windowListeners.get('dragend')!.size).toBe(0);
    t.fire('dragenter', t.files(file));
    expect(t.form.dataset.dropActive).not.toBe('true');
  });
});
