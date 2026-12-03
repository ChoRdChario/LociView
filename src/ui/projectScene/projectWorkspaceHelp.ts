import { contextHelp } from './contextHelp';
import { createFailureDetails } from './storageFeedback';
import { appendThirdPartyNotice } from './thirdPartyNotice';

export interface ProjectWorkspaceHelpOptions {
  readonly storageEstimate?: () => Promise<Readonly<{ usage?: number; quota?: number }>>;
  readonly isDisposed: () => boolean;
  readonly onOpenProject: () => void;
}

const HELP_SECTIONS: readonly (readonly [string, string])[] = [
  ['はじめる', 'ピンや一覧の記録を選ぶと、本文と写真を読めます。'],
  ['記録する', '「新規ピンを追加」で場所を選び、矢印で調整して「ここに記録を作る」で確定します。表面が見つからない場合はモデルの原点から調整できます。'],
  ['保存と共有', 'ブラウザのデータを削除すると、再開データも失われます。「ファイルに保存」でバックアップを作れます。「共有」では全体か一部を選んで書き出せます。更新ファイルは同じプロジェクトへ取り込めます。保存先のファイルは、必要に応じてファイル欄から照合できます。'],
  ['困ったとき', '更新に失敗したら入力を保持したまま「更新を再試行」を選択します。競合は「状態を確認」から残す内容を選択します。3D表示だけに問題がある場合は「3D表示を再試行」を選択してください。'],
];

function formatStorageBytes(n: number | null): string {
  if (n === null) return '不明';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  let value = n;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${value.toLocaleString('ja-JP', { maximumFractionDigits: 1 })} ${units[unit]}`;
}

/** Workspace help disclosure, storage quota probe, and resume/project navigation controls. */
export function createProjectWorkspaceHelp(document: Document, options: ProjectWorkspaceHelpOptions) {
  let disposed = false;
  let storageChecking = false;
  let storageEpoch = 0;
  const isStopped = () => disposed || options.isDisposed();

  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '') => {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  };
  const button = (text: string, action: () => void) => {
    const node = make('button', text);
    node.type = 'button';
    node.addEventListener('click', () => { if (!node.disabled && !isStopped()) action(); });
    return node;
  };

  const root = make('details');
  root.setAttribute('aria-label', 'ヘルプ');
  const introduction = make('p', 'LociViewは3Dモデルと記録を編集できるアプリです。');
  root.append(make('summary', 'ヘルプ'), introduction);
  for (const [title, text] of HELP_SECTIONS) root.append(make('h3', title), make('p', text));

  const storageHelp = make('details');
  storageHelp.setAttribute('aria-label', 'このサイトの保存容量');
  const storageStatus = make('p');
  storageStatus.setAttribute('role', 'status');
  const storageCheck = button('保存容量を確認', () => { void queryStorage(); });
  storageHelp.append(
    make('summary', 'このサイトの保存容量'),
    contextHelp(document, 'このサイト全体の推定値です。プロジェクト単独の容量や端末の空き容量を示すものではありません。保存できるかは実際の保存結果で確認してください。', [storageCheck]),
    storageCheck,
    storageStatus,
  );
  root.append(storageHelp);

  async function queryStorage() {
    if (isStopped() || storageChecking) return;
    const epoch = ++storageEpoch;
    storageChecking = true;
    storageCheck.disabled = true;
    storageStatus.textContent = '保存容量を確認しています。';
    try {
      const estimate = await options.storageEstimate?.();
      if (isStopped() || epoch !== storageEpoch) return;
      const finite = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null);
      const usage = finite(estimate?.usage);
      const quota = finite(estimate?.quota);
      storageStatus.textContent = usage === null && quota === null
        ? 'この環境では保存容量の目安を確認できません。'
        : `使用量の目安：${formatStorageBytes(usage)}。保存上限の目安：${formatStorageBytes(quota)}。`;
    } catch {
      if (!isStopped() && epoch === storageEpoch) {
        storageStatus.textContent = '保存容量を確認できませんでした。もう一度確認できます。';
      }
    } finally {
      if (!isStopped() && epoch === storageEpoch) {
        storageChecking = false;
        storageCheck.disabled = false;
      }
    }
  }

  appendThirdPartyNotice(document, root);
  const operationFailureDetails = createFailureDetails(document);
  root.append(operationFailureDetails.root);

  const resumeNotice = make('p');
  resumeNotice.setAttribute('role', 'status');
  const otherProject = button('プロジェクトを選ぶ', options.onOpenProject);
  root.append(resumeNotice, otherProject);

  return {
    root,
    resumeNotice,
    otherProject,
    operationFailureDetails,
    dispose() {
      disposed = true;
      storageEpoch++;
      otherProject.remove();
    },
  };
}
