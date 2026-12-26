// LociView 製品エントリポイント
import './ui/style.css';

const root = document.getElementById('app');
if (root === null) throw new Error('missing #app');
if(import.meta.env.MODE==='project-scene-offline'){
  void import('./projectScene/offlineEntry').then(({bootOfflineDesktopApp})=>bootOfflineDesktopApp(root));
}else if(import.meta.env.MODE==='project-scene-desktop'){
  const startup = document.getElementById('lv-startup');
  const steps = {
    app: ['S1', 'アプリを準備しています。', 'アプリを読み込めませんでした。'],
    engine: ['S2', '保存機能を準備しています。', '保存機能を準備できませんでした。'],
    storage: ['S3', 'このブラウザの保存先に接続しています。', 'このブラウザの保存先に接続できませんでした。'],
    home: ['S4', '作業画面を開いています。', '作業画面を開けませんでした。'],
    history: ['S5', '画面を開き直しています。', '画面を開き直せませんでした。'],
  } as const;
  let step: keyof typeof steps = 'app';
  let slow: number | undefined;
  const leaving = new AbortController();
  function progress(phase: keyof typeof steps | 'mounted' | 'failed') {
    if (!startup || (leaving.signal.aborted && phase !== 'history')) return;
    clearTimeout(slow);
    startup.hidden = phase === 'mounted';
    if (phase === 'mounted') return;
    if (phase !== 'failed') step = phase;
    const [code, pending, failed] = steps[step];
    const status = startup.querySelector('p')!;
    const marker = startup.querySelector('span')!;
    marker.textContent = ' ' + code;
    status.replaceChildren(phase === 'failed' ? failed : pending, marker);
    const help = startup.querySelector('div')!;
    help.hidden = phase !== 'failed' && phase !== 'history';
    if (help.hidden) slow = window.setTimeout(() => { help.hidden = false; }, 8000);
  }
  // The old workspace is retired on pagehide. Never reactivate its storage authority.
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
  if (startup) {
    window.addEventListener('pagehide', () => {
      leaving.abort();
      root.hidden = true;
      progress('history');
    }, { once: true });
    startup.querySelector('a')!.addEventListener('click', event => {
      event.preventDefault();
      location.reload();
    });
    progress('app');
  }
  void import('./projectScene/desktopEntry').then(({bootDesktopApp}) => {
    if (!leaving.signal.aborted) return bootDesktopApp(root, progress, leaving.signal);
  }).catch(error => {
    if (!startup || startup.hidden) throw error;
    progress('failed');
  });
}else{
const mode = new URLSearchParams(location.search).get('mode');
if (mode === 'native-gs') {
  void import('./nativeGs/app').then(({ bootNativeGsApp }) => bootNativeGsApp(root));
} else {
  void import('./ui/app').then(({ bootApp }) => bootApp(root));
}

}
