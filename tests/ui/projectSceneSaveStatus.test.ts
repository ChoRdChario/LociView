import { describe, expect, it } from 'vitest';
import { saveStatus, type SaveStatusInput } from '../../src/ui/projectScene/saveStatus';

const initial: SaveStatusInput = {
  summary: { title: '記録', resumable: true, backup: 'unconfirmed', backupCreated: false },
  draft: null, saving: false, failed: false, autosave: true, fileWorking: false,
};
const display = (input: Partial<SaveStatusInput> = {}, summary: Partial<SaveStatusInput['summary']> = {}) =>
  saveStatus({ ...initial, ...input, summary: { ...initial.summary, ...summary } });

describe('save status presentation without a storage/session fixture', () => {
  it('distinguishes browser persistence, browser handoff and actual file verification', () => {
    const fresh = display();
    expect(fresh.browser).toEqual({ text: '保存済み', state: 'ready', hidden: false });
    expect(fresh.file.text).toBe('このブラウザでの作成記録なし');
    const downloaded = display({}, { backup: 'download-started', backupFileName: '現地の記録.zip' });
    expect(downloaded.file.text).toBe('ダウンロード開始');
    expect(downloaded.file.state).toBe('unconfirmed');
    expect(downloaded.file.title).toBe('現地の記録.zip\n保存先で完了を確認してください。');
    expect(display({}, { backup: 'verified' }).file).toMatchObject({ text: '選択ファイルと一致', state: 'verified' });
  });
  it('keeps pending input, saving and failure ahead of the last browser save', () => {
    expect(display({ draft: '入力中' }).browser).toMatchObject({ text: '入力中', state: 'draft' });
    expect(display({ draft: '保存待ち', saving: true }).browser).toMatchObject({ text: '保存中…', state: 'busy' });
    const failed = display({ draft: '保存待ち', failed: true });
    expect(failed.browser).toMatchObject({ text: '保存できませんでした。入力を保持しています。再試行してください。', state: 'error' });
    expect(failed.file.hidden).toBe(true);
  });
  it('shows actionable receive interruption and hides it while a local draft owns the screen', () => {
    expect(display({}, { receiveNeedsInput: true }).browser).toMatchObject({
      text: '更新の受信を中断中。元のファイルを選び直してください。', state: 'attention', hidden: false,
    });
    expect(display({ draft: '位置を確認中' }, { receiveNeedsInput: true }).browser.text).toBe('位置を確認中');
  });
  it('shows output progress instead of an older filename, without claiming file verification', () => {
    const working = display({ fileWorking: true }, { backupFileName: '前回.zip' });
    expect(working.browser.hidden).toBe(true);
    expect(working.file).toMatchObject({ label: '書き出し', text: '作成中…', busy: true, hidden: false, name: '', title: '' });
  });
  it('retains the unknown, outdated and recovery states for callers without autosave', () => {
    expect(display({ autosave: false }).browser.text).toBe('再開できます');
    expect(display({}, { resumable: false }).browser.state).toBe('attention');
    expect(display({}, { backupOutdated: true, backupCreated: true }).file).toMatchObject({ text: '変更あり', state: 'attention' });
    expect(display({}, { backup: 'unavailable' }).file).toMatchObject({ label: '書き出し', text: 'ファイル操作を確認', state: 'attention' });
    expect(display({}, { backupCreated: undefined }).file.text).toBe('保存未確認');
  });
  it('does not let an older backup warning colour a new output or a completed handoff', () => {
    expect(display({ fileWorking: true }, { backupOutdated: true }).file).toMatchObject({ text: '作成中…', state: 'busy' });
    expect(display({}, { backup: 'download-started', backupOutdated: true }).file).toMatchObject({ text: 'ダウンロード開始', state: 'unconfirmed' });
  });
  it('prioritizes a current save failure and never presents an old filename as its output', () => {
    expect(display({ failed: true }, { receiveNeedsInput: true }).browser.state).toBe('error');
    expect(display({}, { backup: 'unavailable', backupFileName: '以前の保存.zip' }).file).toMatchObject({ name: '', state: 'attention' });
  });
});
