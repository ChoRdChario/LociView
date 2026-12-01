import type { ProjectWorkspacePorts } from './projectWorkspacePorts';

type Summary = ReturnType<ProjectWorkspacePorts['projectStatus']>;
export type SaveStatusInput = Readonly<{
  summary: Summary;
  draft: string | null;
  saving: boolean;
  failed: boolean;
  autosave: boolean;
  fileWorking: boolean;
}>;
type StatusMessage = { text: string; state: 'busy' | 'error' | 'draft' | 'ready' | 'attention' | 'verified' | 'unconfirmed' };

/** Presentation only: it does not establish persistence or authorize an operation. */
export function saveStatus(input: SaveStatusInput) {
  const { summary, draft, saving, failed, fileWorking } = input;
  const browser = { ...browserState(input), hidden: fileWorking };
  const name = fileWorking || summary.backup === 'unavailable' ? '' : summary.backupFileName ?? '';
  const file = {
    label: fileWorking || summary.backup === 'unavailable' ? '書き出し' : 'バックアップ',
    ...fileState(summary, fileWorking),
    hidden: !fileWorking && !!(draft || saving || failed),
    busy: fileWorking,
    name,
    title: !fileWorking && summary.backup === 'download-started' ? [name, '保存先で完了を確認してください。'].filter(Boolean).join('\n') :
      !fileWorking && summary.backup === 'unconfirmed' && summary.backupCreated === false ? '「ファイルに保存」で、このブラウザの作業をバックアップできます。' : '',
  };
  return { browser, file };
}

function browserState({ summary, draft, saving, failed, autosave }: SaveStatusInput): StatusMessage {
  if (saving) return { text: '保存中…', state: 'busy' };
  if (failed) return { text: '保存できませんでした。入力を保持しています。再試行してください。', state: 'error' };
  if (draft) return { text: draft, state: 'draft' };
  if (summary.receiveNeedsInput) return { text: '更新の受信を中断中。元のファイルを選び直してください。', state: 'attention' };
  if (summary.resumable) return { text: autosave ? '保存済み' : '再開できます', state: 'ready' };
  return { text: '再開データを確認してください。', state: 'attention' };
}

function fileState(summary: Summary, working: boolean): StatusMessage {
  if (working) return { text: '作成中…', state: 'busy' };
  if (summary.backup === 'verified') return { text: '選択ファイルと一致', state: 'verified' };
  if (summary.backup === 'download-started') return { text: 'ダウンロード開始', state: 'unconfirmed' };
  if (summary.backup === 'unavailable') return { text: 'ファイル操作を確認', state: 'attention' };
  if (summary.backupOutdated) return { text: '変更あり', state: 'attention' };
  if (summary.backupCreated === false) return { text: 'このブラウザでの作成記録なし', state: 'unconfirmed' };
  if (summary.backupCreated) return { text: '作成記録あり・照合前', state: 'unconfirmed' };
  return { text: '保存未確認', state: 'unconfirmed' };
}
