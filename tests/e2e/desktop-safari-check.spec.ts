import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { homeSampleFiles } from '../../src/projectScene/homeSample';
import { ownedServer } from '../offline-e2e/server';
import { watchCandidatePolicy } from './candidatePolicy';

const preview = 'iphone-preview-dist';
const path = 'safari-check/index.html';
const storageKey = 'lociview.safari-check.v1';
const prefix = 'lociview-safari-check-v1';
let server: Awaited<ReturnType<typeof ownedServer>>;

test.beforeAll(async () => {
  if (process.env.LOCIVIEW_E2E_ARTIFACT !== preview)
    execFileSync(process.execPath, ['scripts/prepare-iphone-preview.mjs', '--safari-check']);
  server = await ownedServer(preview);
});
test.afterAll(async () => { await server?.stop(); });

async function cleanResult(page: Page, state: string) {
  await expect(page.locator('#report')).toHaveAttribute('data-state', state, { timeout: 90000 });
  await expect(page.locator('#start')).toBeEnabled();
  await expect(page.locator('#outcome')).not.toHaveText('検証を開始できません');
  await expect(page.locator('#clean')).toBeHidden();
  expect(await page.evaluate(async ({ storageKey, prefix }) => {
    const root = await navigator.storage.getDirectory();
    const absent = await root.getDirectoryHandle(prefix).then(() => false, error => error.name === 'NotFoundError');
    return {
      absent, DBs: (await indexedDB.databases()).filter(db => db.name?.startsWith(prefix + ':')),
      handoff: sessionStorage.getItem(storageKey), dirty: JSON.parse(localStorage.getItem(storageKey)!).dirty,
    };
  }, { storageKey, prefix })).toEqual({ absent: true, DBs: [], handoff: null, dirty: false });
}

// Observe exactly the value sent to the clipboard, even when the browser denies the write.
async function copyOnce(page: Page, denied = false): Promise<string> {
  await page.evaluate(denied => {
    const copies: string[] = [];
    const copy = Object.assign(document.getElementById('copy')!, { copies });
    Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {
      async writeText(text: string) {
        copy.copies.push(text);
        if (denied) throw Error('sensitive-clipboard-error');
      },
    }});
  }, denied);
  await page.locator('#copy').click();
  await expect(page.locator('#copied')).toContainText(denied ? 'LociView · Safari' : 'コピーしました');
  const result = await page.locator('#copy').evaluate(e => (e as HTMLElement & { copies: string[] }).copies);
  expect(result).toHaveLength(1);
  const value = result[0]!;
  expect(value.length).toBeLessThan(11000);
  expect(value).not.toContain('sensitive-clipboard-error');
  if (denied) expect(await page.locator('#copied').textContent()).toBe(value);
  return value;
}

type TraceRow = [number, number, number, number, number | string | null];
function execution(text: string): {
  schema:string; build:{checker:string}; interDocumentGapMeasured:boolean; captured:boolean; dropped:number; truncated:boolean;
  rows:TraceRow[]; last:TraceRow|null; outcome:{state:string;reason:string;stage:string;warning?:string};
  encoding:{events:string[];stages:string[];lifecycle:string[];restorePhases:string[];renderNotes:string[]};
} {
  const marker = '\n\n実行ログ（JSON）\n';
  expect(text).toContain('要約\n');
  expect(text.split(marker)).toHaveLength(2);
  const log = JSON.parse(text.split(marker)[1]!);
  expect(log.schema).toBe('lociview.safari-check.trace/1');
  expect(log.last).toEqual(log.rows.at(-1) ?? null);
  expect(log.rows.every((row:TraceRow, i:number) => !i ||
    row[0] >= log.rows[i - 1][0] && row[1] >= log.rows[i - 1][1])).toBe(true);
  return log;
}

test('Only private packaging adds the check and the root stays byte identical', async () => {
  expect(await readFile(preview + '/index.html')).toEqual(await readFile('desktop-dist/index.html'));
  expect((await readdir(preview + '/safari-check')).sort()).toEqual(['check.css','check.js','diagnostics.js','execution.js','exercise.js','index.html','storage.js']);
  expect(await readdir('desktop-dist')).not.toContain('safari-check');
  const html = await readFile(preview + '/' + path, 'utf8');
  expect(html).toContain('frame-src \'none\'');
  expect(html).not.toContain('src="/assets/main-');
});

test('Ordinary entry stays visible before scripts and engine are ready, then yields to the home screen', async ({page}) => {
  const panel = page.locator('#lv-startup');
  const home = page.getByRole('button', {name:'ファイルを開く', exact:true});
  let releaseScript!: () => void, releaseEngine!: () => void;
  const script = new Promise<void>(resolve => { releaseScript = resolve; });
  const engine = new Promise<void>(resolve => { releaseEngine = resolve; });
  server.setGate(async path => {
    if (/\/main-.*\.js$/.test(path)) await script;
    if (path.endsWith('.wasm')) await engine;
  });
  try {
    await page.goto(server.url, {waitUntil:'commit'});
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('S0');
    await expect(panel.getByRole('link')).toBeVisible();
    releaseScript();
    await expect(panel).toContainText('S2');
    await expect(home).toHaveCount(0);
    releaseEngine();
    await expect(home).toBeEnabled();
    await expect(panel).toBeHidden();
    await expect(page.getByRole('link', {name:'画面を開き直す'})).toHaveCount(0);
  } finally {
    releaseScript(); releaseEngine(); server.setGate(undefined);
  }
});

test('Ordinary page reports a missing app chunk and supports manual reload', async ({page}) => {
  server.setFault(path => /\/desktopEntry-.*\.js$/.test(path) ? 'missing' : undefined);
  try {
    await page.goto(server.url);
    await expect(page.locator('#lv-startup')).toContainText('アプリを読み込めませんでした。 S1');
  } finally { server.setFault(undefined); }
  await page.getByRole('link',{name:'画面を開き直す'}).click();
  await expect(page.getByRole('button',{name:'ファイルを開く',exact:true})).toBeEnabled();
});

test('Ordinary page cannot start a new storage session after leaving during engine preparation', async ({page}) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.storage, 'getDirectory', {value: () => {
      document.body.dataset.opened = 'yes';
      return Promise.reject(Error('retired'));
    }});
  });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  server.setGate(async path => { if (path.endsWith('.wasm')) await gate; });
  try {
    await page.goto(server.url + '?timings=1', {waitUntil:'commit'});
    const panel = page.locator('#lv-startup');
    await expect(panel).toContainText('S2');
    await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})));
    const loaded = page.waitForResponse(response=>response.url().endsWith('.wasm'));
    release();
    await (await loaded).finished();
    await page.waitForFunction(() => performance.getEntriesByName('lociview.browser.metadata.initialize').length > 0);
    await expect(panel).toContainText('S5');
    await expect(page.locator('body')).not.toHaveAttribute('data-opened','yes');
  } finally { release(); server.setGate(undefined); }
});

for (const touch of [false,true]) test('Ordinary startup and history recovery ' + (touch ? 'touch' : 'PC'), async ({browser}) => {
  const page = await browser.newPage({viewport:touch ? {width:393,height:695} : {width:1440,height:900},isMobile:touch,hasTouch:touch});
  const panel = page.locator('#lv-startup');
  const home = page.getByRole('button',{name:'ファイルを開く',exact:true});
  const retry = panel.getByRole('link',{name:'画面を開き直す'});
  try {
    await page.goto(server.url + path);
    await expect(panel).toHaveCount(0);
    await page.evaluate(()=>localStorage.setItem('test-before-boot','untouched'));
    await page.addInitScript(() => {
      if (location.pathname !== '/' || sessionStorage.getItem('probed')) return;
      sessionStorage.setItem('probed','1');
      Object.defineProperty(navigator.storage, 'getDirectory', {value: () => new Promise((_, reject) => {
        window.addEventListener('test-reject',()=>reject(Error('secret/path')), {once:true});
      })});
    });
    await page.getByRole('link',{name:'LociViewを開く'}).click();
    await expect(panel).toContainText('接続しています。 S3');
    await expect(home).toHaveCount(0);
    await expect(retry).toBeVisible({timeout:15000});
    await page.evaluate(()=>window.dispatchEvent(new Event('test-reject')));
    await expect(panel).toContainText('接続できませんでした。 S3');
    await expect(page.locator('body')).not.toContainText('secret/path');
    await expect(page.getByRole('button',{name:'以前のプロジェクトを開く'})).toBeEnabled();
    await retry.click();
    await expect(home).toBeEnabled();
    await expect(panel).toBeHidden();
    await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide',{persisted:true})));
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('S5');
    await expect(home).toHaveCount(0);
    await expect(retry).toBeVisible();
    await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true})));
    await expect(home).toBeEnabled();
    await expect(panel).toBeHidden();
    expect(await page.evaluate(()=>localStorage.getItem('test-before-boot'))).toBe('untouched');
  } finally { await page.close(); }
});

test('A mismatched check module cannot start, resume or overwrite the previous result', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(key => localStorage.setItem(key, 'previous'), storageKey);
  await page.route('**/execution.js?*', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace(/25-[a-f0-9]{16}/, 'stale') });
  });
  await page.goto(server.url + path);
  await expect(page.locator('#check-loading')).toContainText('検証ページが更新されました');
  await expect(page.locator('#start')).toBeDisabled();
  expect(await page.evaluate(key => localStorage.getItem(key), storageKey)).toBe('previous');
  expect(errors).toEqual(['Safari check version mismatch']);
});

for (const touch of [false, true]) test('Private Safari check works alongside ordinary work ' + (touch ? 'touch' : 'PC'), async ({ browser }, info) => {
  const ctx = await browser.newContext({ viewport: touch ? { width:390, height:664 } : { width:1280, height:720 },
    isMobile:touch, hasTouch:touch, serviceWorkers:'block' });
  const violations = await watchCandidatePolicy(ctx), remote: string[] = [], errors: string[] = [];
  ctx.on('weberror', error => errors.push(error.error().message));
  await ctx.route('**/*', route => {
    const u = new URL(route.request().url());
    if (u.origin === new URL(server.url).origin || ['data:', 'blob:'].includes(u.protocol)) return route.continue();
    remote.push(u.origin); return route.abort();
  });
  try {
    const ordinary = await ctx.newPage();
    await ordinary.goto(server.url);
    await ordinary.getByRole('button', { name:'サンプルで試す' }).click();
    await expect(ordinary.getByRole('button', { name:'閲覧する' })).toBeEnabled({timeout:90000});
    const project = ordinary.url();
    const snapshot = () => ordinary.evaluate(async () => ({
      preference: localStorage.getItem('lociview.validation-ui.last-project-1'),
      names: (await indexedDB.databases()).map(db => db.name).sort(),
    }));
    const original = await snapshot();
    expect(original.preference).toContain(new URL(project).searchParams.get('run'));
    expect(original.names.length).toBeGreaterThan(0);
    await ordinary.evaluate(() => new Promise<void>(resolve => {
      void navigator.locks.request('lociview:project:v2-cas:mutation', () => new Promise(() => resolve()));
    }));
    const page = await ctx.newPage();
    const photoViews: string[] = [];
    page.on('console', event => {
      if (event.text().startsWith('photo-view:')) photoViews.push(event.text());
    });
    await page.addInitScript(() => {
      let contexts = 0;
      const proto = HTMLCanvasElement.prototype;
      const original = proto.getContext;
      proto.getContext = function (this: HTMLCanvasElement, ...args: Parameters<typeof original>) {
        const gl = original.apply(this, args);
        if (args[0] === 'webgl2' && this.getAttribute('aria-label') === '3Dモデルの表示' && gl instanceof WebGL2RenderingContext) {
          contexts++;
          window.addEventListener('pagehide', event => {
            if (!event.persisted && !sessionStorage.getItem('first-departure')) {
              sessionStorage.setItem('first-departure', JSON.stringify([this.width, this.height, gl.isContextLost()]));
            }
          }, {once:true});
        }
        return gl;
      } as typeof original;
      document.addEventListener('click', event => {
        if (!(event.target instanceof Element) || !event.target.matches('.lv-project-stage button[data-caption-id], .lv-project-camera button[data-axis]')) return;
        const canvas = document.querySelector('canvas[aria-label="3Dモデルの表示"]')!;
        const {width, height} = canvas.getBoundingClientRect();
        console.info('photo-view:' + JSON.stringify({contexts, width, height}));
      }, true);
    });
    await page.goto(server.url + path + '?mode=native-gs&run=00000000000000000000000000000000#start');
    await expect(page.locator('#start')).toBeEnabled();
    const stamp = await page.locator('script[data-desktop]').getAttribute('data-version');
    expect(stamp).toMatch(/^25-[a-f0-9]{16}$/);
    expect(page.url()).toBe(server.url + path + '?v=' + stamp);
    await expect(page.locator('#app')).toBeEmpty();
    await page.screenshot({path:info.outputPath('start.png')});
    await page.getByRole('radio', { name:touch ? '8回' : '1回' }).check();
    const start = page.getByRole('button', {name:'自動検証を開始'});
    if (touch) await start.tap(); else await start.press('Enter');
    await cleanResult(page, 'passed');
    expect(page.url()).toBe(server.url + path + '?v=' + stamp);
    // Each pin, the pin for editing, then the camera button after autosave, before reload.
    const rounds = touch ? 8 : 1;
    expect(photoViews.length).toBeGreaterThanOrEqual(rounds + 2);
    expect(new Set(photoViews.slice(0, rounds + 2)).size).toBe(1);
    expect(await page.evaluate(() => sessionStorage.getItem('first-departure'))).toBe('[1,1,true]');
    await expect(page.locator('#steps li').filter({hasText:'同じピンに戻る'})).toHaveCount(touch ? 8 : 1);
    await expect(page.locator('#steps')).toContainText('同じピンの本文を照合');
    const oneCopy = await copyOnce(page, touch);
    expect(oneCopy).toContain('保存済み本文が一致');
    expect(oneCopy).toContain('再読み込み後に同じ検証を引き継いだ');
    expect(oneCopy).toContain('検証用コピーの後片付け完了');
    expect(oneCopy).toContain(touch ? '狭い画面' : '広い画面');
    expect(oneCopy).not.toContain(' × ');
    const saved = await page.evaluate(key => localStorage.getItem(key)!, storageKey);
    expect(saved.length).toBeLessThan(8192);
    const log = execution(oneCopy);
    expect(log.build.checker).toBe('検証25');
    const milestones = (name: string, mark: number) => log.rows.filter(row => log.encoding.events[row[2]] === 'milestone' &&
      log.encoding.stages[row[3]] === name && row[4] === mark);
    expect(milestones('return', 7)).toHaveLength(rounds);
    expect(milestones('camera', 5)).toHaveLength(1);
    expect(log.rows.filter(row => log.encoding.events[row[2]] === 'lifecycle' &&
      log.encoding.lifecycle[row[4] as number] === 'app_storage_verified').map(row => row[0])).toEqual([0, 1]);
    expect(log.rows.at(-1)![0]).toBe(2);
    expect(log.dropped).toBe(0);
    expect(log.interDocumentGapMeasured).toBe(false);
    expect(log.rows.some(row => log.encoding.events[row[2]] === 'lifecycle' &&
      log.encoding.lifecycle[row[4] as number] === 'verify_handoff_accepted')).toBe(true);
    const nonce = JSON.parse(saved).nonce as string;
    expect(oneCopy).not.toContain(nonce);
    expect(oneCopy).not.toContain(new URL(project).searchParams.get('run')!);
    await page.screenshot({path:info.outputPath('finished.png')});
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.reload();
    await expect(page.locator('#report')).toHaveAttribute('data-state','passed');
    await expect(page.locator('#app')).toBeEmpty();
    expect(await snapshot()).toEqual(original);
    await ordinary.reload();
    await expect(ordinary.getByRole('button', { name:'閲覧する' })).toBeEnabled({timeout:90000});
    expect(ordinary.url()).toBe(project);
    const manual = page.getByRole('link', {name:'LociViewを開く'});
    if (touch) await manual.tap(); else await manual.click();
    await expect(page).toHaveURL(server.url);
    await expect(page.getByRole('button', {name:'サンプルで試す', exact:true})).toBeVisible();
    expect({violations, remote, errors}).toEqual({violations:[],remote:[],errors:[]});
  } finally { await ctx.close(); }
});

test('A check that cannot pin storage stops before importing Desktop', async ({page}) => {
  const imports: string[] = [];
  page.on('request', r => { if (/\/assets\/main-.*\.js/.test(r.url())) imports.push(r.url()); });
  await page.goto(server.url + path);
  await page.evaluate(() => {
    const manager = navigator.storage;
    Object.defineProperty(navigator, 'storage', { configurable: false, get: () => manager });
  });
  await page.locator('#start').click();
  await cleanResult(page, 'failed');
  await expect(page.locator('#message')).toContainText('検証用の保存領域を分けられません');
  expect(imports).toEqual([]);
});

test('Zero-byte readback stops before starting the app and preserves unrelated OPFS data', async ({page}) => {
  const loaded: string[] = [];
  page.on('request', r => { if (/\/assets\/main-.*\.js/.test(r.url())) loaded.push(r.url()); });
  await page.addInitScript(() => {
    const write = FileSystemFileHandle.prototype.createWritable;
    FileSystemFileHandle.prototype.createWritable = async function(options) {
      const writer = await write.call(this, options);
      if (this.name === 'readback') writer.write = async () => {};
      return writer;
    };
  });
  await page.goto(server.url + path);
  await page.evaluate(async () => {
    const file = await (await navigator.storage.getDirectory()).getFileHandle('ordinary', {create:true});
    const writer = await file.createWritable(); await writer.write('keep'); await writer.close();
  });
  await page.locator('#start').click();
  await cleanResult(page, 'failed');
  await expect(page.locator('#message')).toContainText('0バイト');
  expect(loaded).toEqual([]);
  expect(await page.evaluate(async () => (await (await (await navigator.storage.getDirectory()).getFileHandle('ordinary')).getFile()).text())).toBe('keep');
});

test('A failed WebGL start is reported without waiting for the pin deadline', async ({ page }) => {
  await page.addInitScript(() => {
    const context = HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      value(this: HTMLCanvasElement, kind: string, ...args: unknown[]) {
        if (kind === 'webgl2' && this.matches('.lv-project-stage canvas')) return null;
        return Reflect.apply(context, this, [kind, ...args]);
      },
    });
  });
  await page.goto(server.url + path);
  await page.locator('#start').click();
  await cleanResult(page, 'failed');
  await expect(page.locator('#message')).toContainText('WebGL');
  await expect(page.locator('#steps li').last()).toContainText('秒で停止');
});

for (const [fault, expected] of [
  ['pins', '画面内に選べるピン'],
  ['busy', '準備が続いていました'],
  ['jpeg', 'JPEG'],
  ['retry', '再試行の案内'],
] as const) test('The 3D wait distinguishes ' + fault, async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(fault => {
    // Keep the app running. Only change the observations available to the check.
    const rects = Element.prototype.getClientRects;
    Element.prototype.getClientRects = function () {
      if (this.matches('.lv-project-stage button[data-caption-id]')) return rects.call(document.createElement('i'));
      return rects.call(this);
    };
    if (fault === 'busy') {
      const attribute = HTMLCanvasElement.prototype.getAttribute;
      HTMLCanvasElement.prototype.getAttribute = function (name) {
        return name === 'aria-busy' ? 'true' : attribute.call(this, name);
      };
    }
  }, fault);
  await page.goto(server.url + path);
  await page.locator('#start').click();
  await page.locator('.lv-project-stage button[data-caption-id]').first().waitFor({state:'attached', timeout:45000});
  if (fault === 'jpeg' || fault === 'retry') {
    // Normal frame updates rewrite the live controls. Keep the simulated
    // failure visible for the entire wait, including the last polling tick.
    const control = page.locator(fault === 'jpeg' ? '.lv-project-viewport-status' : '.lv-project-viewport-tools > button');
    await control.evaluate((node, fault) => {
      const notice = node.cloneNode(true) as HTMLElement;
      notice.hidden = false;
      if (fault === 'jpeg') notice.textContent = 'private-name.glb: 読み込めません。JPEGの画像を表示できません。 元のファイルは変更していません。';
      node.replaceWith(notice);
    }, fault);
  }
  if (fault === 'retry') {
    await expect(page.locator('.lv-project-viewport-tools > button:not([hidden])')).toHaveText('3D表示を再試行');
    await page.clock.runFor(500);
  } else if (fault !== 'jpeg') {
    await page.clock.runFor(150);
    await expect(page.locator('#report')).toHaveAttribute('data-state', 'running');
    await page.clock.fastForward(121000);
  }
  await cleanResult(page, 'failed');
  await expect(page.locator('#message')).toContainText(expected);
  if (fault === 'retry') {
    const stopped = await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).stoppedAfter, storageKey);
    expect(stopped).toBeLessThan(5000);
  }
  expect(await page.evaluate(key => localStorage.getItem(key), storageKey)).not.toContain('private-name');
  await page.reload();
  await expect(page.locator('#message')).toContainText(expected);
  await expect(page.locator('#steps li').last()).toContainText('秒で停止');
});

for (const action of ['cancel', 'timeout', 'hide']) test('A stalled photo remains isolated on ' + action, async ({page,context}) => {
  const dialogs: string[] = [];
  page.on('dialog', async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); });
  if (action === 'timeout') await page.clock.install();
  await page.addInitScript(() => {
    const decode = HTMLImageElement.prototype.decode;
    HTMLImageElement.prototype.decode = function() {
      return this.closest('dialog') ? new Promise(() => {}) : decode.call(this);
    };
  });
  await page.goto(server.url + path);
  await page.locator('#start').click();
  await expect(page.locator('dialog[open] #stop')).toBeVisible({timeout:45000});
  if (action === 'cancel') {
    const other = await context.newPage();
    await other.goto(server.url + path);
    await other.locator('#start').click();
    await expect(other.locator('#message')).toContainText('別のタブ');
    await expect(page.locator('dialog[open] #stop')).toBeVisible();
    await page.locator('#stop').click();
  } else if (action === 'hide') {
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', {value:true});
      document.dispatchEvent(new Event('visibilitychange'));
    });
  } else await page.clock.fastForward(61_000);
  await cleanResult(page, action === 'timeout' ? 'failed' : 'stopped');
  await expect(page.locator('#message')).toContainText(action === 'timeout' ? '時間内' : action === 'hide' ? '画面を離れた' : '検証を中止');
  expect(dialogs).toEqual([]);
});

for (const fault of ['revision', 'stamp', 'hidden'] as const) test('Final cleanup cannot pass after ' + fault, async ({page}) => {
  await page.addInitScript(({key, fault}) => {
    const handoff = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (handoff?.next !== 'cleanup') return;
    if (fault !== 'hidden') {
      delete handoff[fault];
      sessionStorage.setItem(key, JSON.stringify(handoff));
    } else {
      const list = indexedDB.databases.bind(indexedDB);
      indexedDB.databases = async () => {
        for (const value of [true, false]) {
          Object.defineProperty(document, 'hidden', {value, configurable:true});
          document.dispatchEvent(new Event('visibilitychange'));
        }
        return list();
      };
    }
  }, {key:storageKey, fault});
  await page.goto(server.url + path);
  await page.locator('#start').click();
  await cleanResult(page, 'stopped');
  await expect(page.locator('#message')).toContainText(fault === 'hidden' ? '画面を離れた' : '途中で終了');
  await expect(page.locator('#steps')).toContainText('同じピンの本文を照合');
});

test('Exhausting result storage stops the app and allows a clean restart', async ({page}) => {
  await page.goto(server.url + path);
  await page.evaluate(key => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function(name, value) {
      if (name === key && JSON.parse(value).current === 'photo') throw new DOMException('quota','QuotaExceededError');
      original.call(this, name, value);
    };
  }, storageKey);
  await page.locator('#start').click();
  await expect(page.locator('#message')).toContainText('空き容量', {timeout:45000});
  await page.locator('#restart').click();
  await expect(page.locator('#report')).toHaveAttribute('data-state','stopped');
  await page.locator('#clean').click();
  await cleanResult(page,'stopped');
});

for (const quota of [false,true]) test('A timed-out cleanup retains ownership, quota error ' + quota, async ({ page, context }) => {
  await page.clock.install();
  await page.addInitScript(({key, quota}) => {
    if (JSON.parse(sessionStorage.getItem(key) ?? 'null')?.next !== 'cleanup') return;
    indexedDB.databases = () => new Promise(() => document.documentElement.setAttribute('data-cleaning', 'true'));
    if (quota) Storage.prototype.setItem = () => { throw new DOMException('quota','QuotaExceededError'); };
  }, {key:storageKey, quota});
  await page.goto(server.url + path);
  await page.locator('#archive').setInputFiles({name:'invalid.zip', mimeType:'application/zip', buffer:Buffer.from('invalid')});
  await page.locator('#start').click();
  await expect(page.locator('html')).toHaveAttribute('data-cleaning','true');
  await page.clock.fastForward(31000);
  await expect(page.locator('#restart')).toBeVisible();
  const other = await context.newPage();
  await other.goto(server.url + path);
  await other.locator('#start').click();
  await expect(other.locator('#message')).toContainText('別のタブ');
  await page.locator('#restart').click();
  await page.locator('#clean').click();
  await cleanResult(page,'failed');
});

test('An invalid selected file fails without falling back to the sample or persisting the name', async ({ page }) => {
  const dialogs: string[] = [];
  page.on('dialog', async dialog => { dialogs.push(dialog.type()); await dialog.dismiss(); });
  await page.goto(server.url + path);
  await page.locator('#archive').setInputFiles({name:'個人の写真.zip', mimeType:'application/zip', buffer:Buffer.from('invalid')});
  await page.locator('#start').click();
  await cleanResult(page, 'failed');
  await expect(page.locator('#message')).toContainText('バックアップの内容を確認できません');
  await expect(page.locator('#screen')).toContainText('7 バイト');
  expect(await page.evaluate(key => localStorage.getItem(key), storageKey)).not.toContain('個人の写真');
  expect(dialogs).toEqual([]);
});

for (const [fault, message] of [
  ['empty', '0バイト'], ['conversion', '変換が必要'], ['read', '最後まで読み取れません'],
  ['quota', '保存容量が不足'], ['transfer', '検証画面から渡せません'],
  ['unknown', '内容を確認できません'],
] as const) test('Backup inspection distinguishes ' + fault, async ({ page }) => {
  const sample = homeSampleFiles()[0]!;
  const buffer = fault === 'empty' ? Buffer.alloc(0) : Buffer.from(await sample.arrayBuffer());
  await page.addInitScript(({ fault, size }) => {
    if (fault === 'transfer') Object.defineProperty(window, 'DataTransfer', {value:undefined});
    if (fault !== 'read' && fault !== 'quota' && fault !== 'unknown') return;
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function() {
      if (this.size === size && document.querySelector('.lv-home-picker')) {
        if (fault === 'unknown') throw Error('unsafe entry path: private-data/NotReadableError.zip');
        const name = fault === 'read' ? 'NotReadableError' : 'QuotaExceededError';
        throw new DOMException(name + ': private-data', name);
      }
      return read.call(this);
    };
  }, {fault, size:Math.min(buffer.length, 65536)});
  await page.goto(server.url + path);
  await page.locator('#archive').setInputFiles({name:'private-data.zip', mimeType:'application/zip', buffer});
  await expect(page.locator('#source')).toContainText(buffer.length.toLocaleString('ja-JP') + ' バイト');
  await page.locator('#start').click();
  await cleanResult(page, 'failed');
  await expect(page.locator('#message')).toContainText(message);
  await expect(page.locator('#steps li').last()).toContainText('バックアップの確認');
  expect(await page.evaluate(key => localStorage.getItem(key), storageKey)).not.toContain('private-data');
});

test('A downloaded backup is checked, restored and reopened using the file selected at start', async ({page}) => {
  await page.goto(server.url);
  await page.getByRole('button', {name:'サンプルで試す'}).click();
  const save = page.locator('main.lv-project-workspace > header').getByRole('button', {name:'ファイルに保存', exact:true});
  await expect(save).toBeEnabled({timeout:90000});
  const [download] = await Promise.all([page.waitForEvent('download'), save.click()]);
  const buffer = await readFile(await download.path());
  const project = new URL(page.url()).searchParams.get('run')!;
  expect(project).toMatch(/^[a-f0-9]{32}$/);
  await page.goto(server.url + path);
  const select = (bytes:Buffer) => page.locator('#archive').setInputFiles({name:'private.zip', mimeType:'application/zip', buffer:bytes});
  // Only the listing is simulated. The real backup, isolation, verification,
  // refusal, reload and cleanup still run in the packaged check.
  const listing = (fault:'failed'|'current'|'previous') => page.evaluate(({fault, prefix, project, storageKey}) => {
    const saved = localStorage, list = indexedDB.databases.bind(indexedDB);
    indexedDB.databases = async () => {
      const entries = await list();
      if (!document.querySelector('.lv-home-picker')) return entries;
      if (fault === 'failed') throw Error('private-database-error');
      const nonce = JSON.parse(saved.getItem(storageKey)!).nonce;
      const scope = fault === 'previous' ? '' : nonce + ':';
      const name = prefix + ':' + scope + 'lociview-development-validation-1-' + project + '-generation-' + '2'.repeat(32);
      return [...entries, {name, version:1}];
    };
  }, {fault, prefix, project, storageKey});
  const damaged = Buffer.from(buffer);
  damaged[50] = damaged[50]! ^ 1;
  await select(damaged);
  await page.locator('#start').click();
  await cleanResult(page, 'failed');
  await expect(page.locator('#message')).toContainText('照合情報が一致しません');
  for (const [fault, message, checkpoint] of [
    ['failed', '一覧を取得できません', '保存先へのアクセスを要求'],
    ['current', '復元の記録が一致しません', '復元履歴の一覧を取得'],
  ] as const) {
    await listing(fault);
    await select(buffer);
    await page.locator('#start').click();
    await cleanResult(page, 'failed');
    await expect(page.locator('#message')).toContainText(message);
    await expect(page.locator('#message')).toContainText(checkpoint);
    await expect(page.locator('#steps')).not.toContainText('バックアップの復元');
    const result = await page.evaluate(key => localStorage.getItem(key), storageKey);
    expect(result).not.toContain('private-');
    expect(result).not.toContain(project);
  }
  await page.evaluate(() => {
    const read = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function() {
      if (document.querySelector('.lv-first-restore-panel')) throw Error('private-restore-error');
      return read.call(this);
    };
  });
  await select(buffer);
  await page.locator('#start').click();
  await cleanResult(page, 'failed');
  await expect(page.locator('#message')).toContainText('バックアップの復元で停止');
  expect(await page.evaluate(key => localStorage.getItem(key), storageKey)).not.toContain('private-restore-error');
  await listing('previous');
  // Only the checker may access the original manager. A new wrapper returned
  // during Desktop startup would otherwise bypass an instance-method override.
  await page.evaluate(key => {
    const store = localStorage, manager = navigator.storage;
    const other = { getDirectory: async () => { throw Error('ordinary root requested'); } };
    Object.defineProperty(navigator, 'storage', { configurable:true, get() {
      return JSON.parse(store.getItem(key) ?? 'null')?.current === 'inspect' ? other : manager;
    } });
  }, storageKey);
  await select(buffer);
  // Simulate an emptied picker during asynchronous setup. Never substitute the sample.
  await page.evaluate(() => {
    document.querySelector<HTMLButtonElement>('#start')!.click();
    document.querySelector<HTMLInputElement>('#archive')!.value = '';
  });
  await cleanResult(page, 'passed');
  await expect(page.locator('#message')).toContainText('別の検証データ');
  await expect(page.locator('#steps')).toContainText('バックアップの確認');
  await expect(page.locator('#steps')).toContainText('バックアップの復元');
  await expect(page.locator('#steps')).toContainText('同じピンの本文を照合');
  await expect(page.locator('#screen')).toContainText(buffer.length.toLocaleString('ja-JP') + ' バイト');
  const report = await copyOnce(page);
  const log = execution(report);
  const phases = log.rows.filter(row => log.encoding.events[row[2]] === 'restore_phase');
  expect(phases.every(row => row[0] === 0 && log.encoding.stages[row[3]] === 'restore')).toBe(true);
  const names = phases.map(row => log.encoding.restorePhases[row[4] as number]);
  expect(names).toEqual(expect.arrayContaining(['metadata.restore.input', 'metadata.resume.model-stage',
    'metadata.resume.restore-bodies', 'metadata.resume.published-readback']));
  expect(new Set(names).size).toBe(names.length);
  expect(report).not.toMatch(/private\.zip|private-restore-error|\?timings|io\.opfs/);
  expect(await page.evaluate(key => localStorage.getItem(key)!.length, storageKey)).toBeLessThan(8192);
});

test('Only observed blending modes appear by stage, even when a later view is interrupted', async ({page}) => {
  await page.addInitScript(key => {
    localStorage.setItem(key, JSON.stringify({
      nonce:'01234567-0123-0123-0123-0123456789ab', created:Date.now(), sample:false,
      build:'private-entry · 検証20', rounds:1, dirty:true, state:'running', current:'check3d', steps:[['stage',12]],
      trace:{schema:'lociview.safari-check.trace/1', rows:[
        [0,1,10,6,13], [0,1,10,6,21], [0,2,10,6,19], [0,3,10,8,20], [0,4,10,10,18],
        [1,5,10,13,'sensitive-mode'], [1,6,10,13,99], [1,7,10,13,13],
      ]},
    }));
  },storageKey);
  await page.goto(server.url + path);
  await expect(page.locator('#report')).toHaveAttribute('data-state','stopped');
  const summary = '初回 16ビット ／ 写真から復帰 標準合成 ／ カメラ変更 32ビット';
  await expect(page.locator('#screen')).toContainText(summary);
  const text = await copyOnce(page, true);
  expect(text).toContain(summary);
  expect(text).toContain('初回 最初の転送分のGPU処理完了を確認');
  expect(text).not.toContain('再開 最初の転送分');
  expect(text).not.toMatch(/再開 (?:16ビット|32ビット|標準合成)|sensitive-mode/);
  expect(execution(text).outcome.state).toBe('stopped');
});

test('An interrupted backup shows the last observed restore phase without trusting stored fields', async ({page}) => {
  await page.addInitScript(key => {
    localStorage.setItem(key, JSON.stringify({
      nonce:'01234567-0123-0123-0123-0123456789ab', created:Date.now(), sample:false, backupBytes:7,
      build:'private-entry · 検証9', rounds:1, dirty:true, state:'running', warning:'sensitive-warning', current:'restore', steps:[['inspect',12]],
      trace:{schema:'lociview.safari-check.trace/1', rows:[
        [0,12,0,5,null], [0,15,7,5,4], [0,16,7,5,999], [0,17,7,5,'sensitive-name'], [0,18,7,6,5],
        [0,19,10,5,1], [0,20,10,6,999], [0,21,10,6,'sensitive-text'],
      ]},
    }));
  },storageKey);
  await page.goto(server.url + path);
  await expect(page.locator('#report')).toHaveAttribute('data-state','stopped');
  const report = await copyOnce(page, true);
  expect(report).toContain('復元中に最後に観測した処理：保存したモデルの検査');
  expect(report).toContain('バックアップの復元  未完了');
  expect(report).not.toMatch(/private-entry|sensitive-/);
  expect(execution(report).rows.some(row => row[2] === 10)).toBe(false);
  expect(execution(report).rows.filter(row => row[2] === 7)).toEqual([[0,15,7,5,4]]);
});

test('A restore interruption keeps its own last image call without losing earlier phase codes', async ({page}) => {
  await page.addInitScript(key => {
    localStorage.setItem(key, JSON.stringify({
      nonce:'01234567-0123-0123-0123-0123456789ab', created:Date.now(), sample:false,
      build:'private-entry · 検証11', rounds:1, dirty:true, state:'running', current:'restore', steps:[['inspect',12]],
      trace:{schema:'lociview.safari-check.trace/1', rows:[
        [0,10,0,5,null], [0,12,7,5,2], [0,17,9,5,0], [0,18,9,5,200], [0,19,9,6,1],
      ]},
    }));
  },storageKey);
  await page.goto(server.url + path);
  await expect(page.locator('#report')).toHaveAttribute('data-state','stopped');
  const report = await copyOnce(page, true);
  expect(report).toContain('復元中に最後に観測した処理：保存先の確認');
  expect(report).toContain('復元中の画像処理の最終観測：画像の展開を開始');
  expect(execution(report).rows.filter(row => row[2] === 9)).toEqual([[0,17,9,5,0]]);
});

test('A single interrupted 3D attempt keeps the last native call and rejects arbitrary text and phase IDs', async ({page}) => {
  await page.addInitScript(key => {
    localStorage.setItem(key, JSON.stringify({
      nonce:'01234567-0123-0123-0123-0123456789ab', created:Date.now(), sample:false,
      build:'private-entry · 検証10', rounds:1, dirty:true, state:'running', current:'stage', steps:[['restore',12]],
      trace:{schema:'lociview.safari-check.trace/1', rows:[
        [0,10,7,5,17], [0,12,0,6,null], [0,13,8,6,5], [0,15,8,6,99], [0,16,8,6,'sensitive'], [0,17,8,5,2],
      ]},
    }));
  },storageKey);
  await page.goto(server.url + path);
  await expect(page.locator('#report')).toHaveAttribute('data-state','stopped');
  const report = await copyOnce(page, true);
  expect(report).toContain('3D準備中に最後に観測した処理：GPUへの画像転送を要求');
  expect(report).not.toMatch(/private-entry|sensitive/);
  const log = execution(report);
  expect(log.build.checker).toBe('検証10');
  expect(log.rows.filter(row => row[2] === 8)).toEqual([[0,13,8,6,5]]);
  expect(log.rows.filter(row => row[2] === 7)).toEqual([[0,10,7,5,17]]);
});

test('A renderer loss leaves one bounded copy of already recorded progress', async ({ page, context }) => {
  await page.addInitScript(key => {
    const store = localStorage;
    const root = window as typeof window & { diagnosticTestStage?: () => boolean };
    root.diagnosticTestStage = () => {
      const r = JSON.parse(store.getItem(key) ?? 'null');
      return r?.current === 'stage' && Boolean((r?.observed?.[r.steps.length] ?? 0) & 8);
    };
    const attr = HTMLCanvasElement.prototype.getAttribute;
    HTMLCanvasElement.prototype.getAttribute = function(name) {
      const value = attr.call(this, name);
      if (name === 'aria-busy' && attr.call(this, 'aria-label') === '3Dモデルの表示') return 'true';
      return value;
    };
  }, storageKey);
  await page.goto(server.url + path);
  await page.locator('#start').click();
  await page.waitForFunction(() => (window as typeof window & { diagnosticTestStage: () => boolean }).diagnosticTestStage(), undefined, { timeout: 45000 });
  const cdp = await context.newCDPSession(page);
  const crashed = page.waitForEvent('crash');
  void cdp.send('Page.crash').catch(() => {});
  await crashed;
  const fresh = await context.newPage();
  await fresh.goto(server.url + path);
  await expect(fresh.locator('#report')).toHaveAttribute('data-state', 'stopped');
  await expect(fresh.locator('#app')).toBeEmpty();
  const report = await copyOnce(fresh, true);
  expect(report).toContain('3Dとピンの表示  未完了');
  expect(report).toContain('表示されたキャンバス');
  expect(report).toContain('描画準備中の表示');
  expect(report).not.toContain('再読み込み後に同じ検証を引き継いだ');
  expect(report).not.toContain('予定外のページ離脱通知');
  expect(report).toContain('引き継ぎなし');
  expect(report).toContain('後片付けの完了は未確認');
  expect(report).not.toMatch(/automerge|[a-f0-9]{8}-[a-f0-9-]{27,}|\?run=/);
  await fresh.locator('#clean').click();
  await cleanResult(fresh, 'stopped');
});

test('An invalid handoff and adversarial previous report do not leak fields in one copy', async ({ page }) => {
  await page.addInitScript(key => {
    const nonce = '01234567-0123-0123-0123-0123456789ab';
    const ticket = 'not-a-valid-restore-grant';
    if (sessionStorage.getItem('diagnosticSeeded')) return;
    sessionStorage.setItem('diagnosticSeeded', 'yes');
    sessionStorage.setItem(key, JSON.stringify({ next:'verify', nonce, ticket, entry:'/secret-source', revision:'検証5', at:1,
      target:{ run:'sensitive-project-id', pin:'sensitive-pin' } }));
    history.replaceState({ticket}, '', location.href);
    localStorage.setItem(key, JSON.stringify({
      nonce, created:Date.now(), sample:false, backupBytes:7, size:'sensitive-device-identifier',
      build:'sensitive-root-path · 検証5', reason:'sensitive-reason', recoveryDetail:'sensitive-database-name',
      rounds:8, dirty:true, state:'running', current:'stage', sensitive:'sensitive-user-text',
      observed: [...Array(48).fill('sensitive-extra-field')], life: 'sensitive-event',
      steps: Array.from({length:29}, () => ['photo',12]),
    }));
  }, storageKey);
  await page.goto(server.url + path + '?run=sensitive-query');
  await expect(page.locator('#report')).toHaveAttribute('data-state', 'stopped');
  await expect(page.locator('#app')).toBeEmpty();
  const text = await copyOnce(page, true);
  expect(text).toContain('検証5');
  expect(text).toContain('引き継ぎなし');
  expect(text).not.toMatch(/sensitive|01234567|restore-grant|後片付け完了/);
  expect(text.split('\n').filter(line => line.startsWith('ピンから写真を表示'))).toHaveLength(29);
  expect(text).toContain('3Dとピンの表示  未完了');
  await page.locator('#clean').click();
  await cleanResult(page, 'stopped');
});

test('Execution JSON preserves recorded time and stage codes with a bounded known history', async ({page}) => {
  await page.goto(server.url + path);
  const result = await page.evaluate(async address => {
    const api = await import(address);
    const reasons = {storage:'storage'};
    let trace = api.newTrace();
    for (let i=0;i<225;i++)
      trace = api.appendTrace(trace, {start:performance.now(), doc:0, ms:i*100}, 'stage_start', 'storage', null, reasons);
    let restore = api.newTrace();
    for (let i=0;i<300;i++)
      restore = api.appendTrace(restore, {start:performance.now(), doc:0, ms:i*100}, 'restore_image', 'restore', i%3, reasons);
    let bands = api.newTrace();
    for (let i=0;i<800;i++)
      bands = api.appendTrace(bands, {start:performance.now(), doc:0, ms:i*100}, 'draw_phase', 'stage', i%9, reasons);
    const recorded = {sample:true, state:'failed', reason:'storage', trace};
    const timer = api.drawingTimer(trace, 'stage');
    timer(0, 'decode', 18.2);
    timer(1, 'drawImage', 0.35);
    timer(1, 'drawImage', 0.35);
    timer(1, 'getImageData', 3);
    timer(1, 'runs', 8);
    const legacy = { ...trace, drawingStats: {stage: trace.drawingStats.stage.map((row:number[]) => row.slice(0,14))} };
    const previous = JSON.parse(api.executionLog({...recorded,trace:legacy}, {asset:'a', reasons}));
    trace.drawingStats.sensitive = trace.drawingStats.stage;
    trace.drawingStats.camera = [trace.drawingStats.stage[0], Array(14).fill('sensitive')];
    trace.drawingStats.return = [Array(14).fill(-1), Array(14).fill(0)];
    const resumed = api.readTrace(trace, reasons);
    api.drawingTimer(resumed, 'stage')(0, 'decode', 7);
    const summary = api.renderSummary({trace:resumed}, reasons).full;
    const output = api.executionLog(recorded, {asset:'main-DK3HUzcU.js', reasons});
    const oldOutput = api.executionLog({sample:true, state:'failed', reason:'storage'}, {asset:'main-DK3HUzcU.js', reasons});
    const interrupted = api.appendTrace(api.readTrace(restore, reasons), {start:performance.now(), doc:1, ms:30000}, 'restore_image', 'restore', 0, reasons);
    const report = {current:'restore', trace:interrupted};
    const failed = api.appendTrace(interrupted, {start:performance.now(), doc:1, ms:31000}, 'restore_image', 'restore', 10, reasons);
    const memory = api.appendTrace(bands, {start:performance.now(), doc:0, ms:81000}, 'draw_phase', 'stage', 13, reasons);
    return {trace, output, previous, oldOutput, restore, summary, bands:api.readTrace(bands, reasons), last:api.lastDrawPhase(report, reasons),
      memory:api.lastDrawPhase({current:'stage',trace:memory},reasons),
      count:JSON.parse(api.executionLog(report, {asset:'a', reasons})).restoreImageRequests,
      failure:api.lastDrawPhase({...report,trace:failed}, reasons),
      invalid:api.readTrace({...restore,restoreImageRequests:'private-data'}, reasons).restoreImageRequests};
  }, server.url+'safari-check/execution.js');
  expect(result.bands.rows).toHaveLength(24);
  expect(result.bands.drawEventsSampled).toBe(true);
  expect(result.bands.rows[0][1]).toBe(0);
  expect(result.bands.rows.at(-1)[1]).toBe(79900);
  expect(result.count).toBe(101);
  expect(result.last).toContain('画像の展開を開始（展開要求の観測 101 回）');
  expect(result.failure).toContain('画像の展開に失敗');
  expect(result.memory).toContain('WebGL がメモリ不足を通知');
  expect(result.invalid).toBeUndefined();
  expect(result.restore.rows).toHaveLength(6);
  expect(result.restore.rows.at(-1)[1]).toBe(29900);
  expect(result.restore.dropped).toBe(0);
  expect(result.trace.rows).toHaveLength(192);
  expect(result.trace.dropped).toBe(33);
  expect(result.trace.rows[0][1]).toBe(0);
  expect(result.trace.rows.at(-1)[1]).toBe(22400);
  const log = JSON.parse(result.output);
  expect(Object.keys(log.drawingStats)).toEqual(['stage']);
  expect(log.drawingStats.stage[0].slice(0,2)).toEqual([2,25]);
  expect(log.drawingStats.stage[1].slice(4,6)).toEqual([2,1]);
  expect(result.output).not.toContain('sensitive');
  expect(result.summary).toContain('ピン操作可能後　切り出し2回 1ms');
  expect(result.summary).toContain('画素読出し1回 3ms');
  expect(result.summary).toContain('転送元まとめ読み1回 8ms');
  expect(result.previous.encoding.drawingStats.columns).toHaveLength(14);
  expect(result.previous.drawingStats.stage[1]).toEqual(log.drawingStats.stage[1].slice(0,14));
  expect(JSON.parse(result.oldOutput).drawingStats).toBeUndefined();
  expect(log.rows).toEqual(result.trace.rows);
  expect(log.truncated).toBe(true);
  expect(log.outcome.reason).toBe('storage');
  expect(log.encoding.stages[log.last[3]]).toBe('storage');
  expect(log.dropped).toBe(33);
  expect(result.output.length).toBeLessThan(8192);
  expect(JSON.parse(result.oldOutput)).toMatchObject({captured:false, rows:[], last:null, dropped:0});
});

// Change only the visible notice. Pin selection, photo decode, camera, save,
// both reloads and cleanup still run through the packaged application.
async function showRetry(page: Page, kind: 'smooth' | 'partial' | 'transfer' | 'transient' | 'limited') {
  await page.addInitScript(kind => {
    const observer = new MutationObserver(() => {
      const tools = document.querySelector('.lv-project-viewport-tools');
      if (!tools) return;
      observer.disconnect();
      const control = document.createElement('button');
      control.textContent = '3D表示を再試行';
      const notice = document.createElement('p');
      notice.className = 'lv-project-viewport-status';
      notice.textContent = kind === 'smooth'
        ? 'この環境では滑らかな透過を表示できません。 透過の面は非表示です。設定と記録は保持しています。'
        : kind === 'transfer' ? '3D表示を停止しました。画像を転送できません。3D表示を再試行してください。 編集内容は保持しています。'
        : 'sensitive-notice.glb';
      tools.prepend(notice, control);
      if (kind === 'limited') {
        const mark = () => {
          const canvas = document.querySelector<HTMLCanvasElement>('canvas[aria-label="3Dモデルの表示"]');
          if (canvas && canvas.dataset.textureDetail !== 'limited') {
            canvas.dataset.textureDetail = 'limited';
            canvas.dataset.textureDetailFailure = 'source';
          }
        };
        mark();
        new MutationObserver(mark).observe(document, {childList:true, subtree:true, attributes:true, attributeFilter:['data-texture-detail']});
      }
      if (kind === 'transient') {
        const get = HTMLCanvasElement.prototype.getAttribute;
        HTMLCanvasElement.prototype.getAttribute = function(name) {
          return name === 'aria-busy' && control.isConnected ? 'true' : get.call(this, name);
        };
        const clear = () => {
          if (!document.querySelector('.lv-project-stage button[data-caption-id]:enabled')) return requestAnimationFrame(clear);
          setTimeout(() => { notice.remove(); control.remove(); }, 250);
        };
        requestAnimationFrame(clear);
      }
    });
    observer.observe(document, {childList:true, subtree:true});
  }, kind);
}

for (const kind of ['smooth', 'partial', 'transient', 'limited'] as const) test('A retry with live pins is distinguished from complete drawing: ' + kind, async ({page}) => {
  // A narrow fine-pointer window has a separate tab and no touch callout.
  if (kind === 'smooth') await page.setViewportSize({width:393,height:695});
  await showRetry(page,kind);
  await page.goto(server.url + path);
  await page.locator('#start').click();
  const state = kind === 'transient' ? 'passed' : 'warning';
  await cleanResult(page, state);
  await page.reload();
  await expect(page.locator('#report')).toHaveAttribute('data-state', state);
  const text = await copyOnce(page, true);
  expect(text).not.toContain('sensitive-notice');
  expect(text).toContain('保存済み本文が一致');
  const log = execution(text);
  const notes = (stage: string) => log.rows.filter(row => log.encoding.events[row[2]] === 'render_note' &&
    log.encoding.stages[row[3]] === stage).map(row => log.encoding.renderNotes[row[4] as number]);
  expect(log.outcome.state).toBe(state);
  expect(notes('stage')).toContain('retry');
  if (kind === 'transient') {
    expect(log.outcome.warning).toBeUndefined();
    expect(notes('stage')).not.toContain('partial');
  } else {
    expect(log.outcome.warning).toBe(kind);
    expect(text).toContain('3D表示に制限あり');
    expect(text).not.toContain('検証が完了しました');
    for (const stage of ['stage','return','camera','check3d']) {
      const observed = notes(stage);
      expect(observed).toEqual(expect.arrayContaining(['retry','idle','target','partial']));
      expect(observed.length).toBe(new Set(observed).size);
      if (kind === 'smooth') expect(observed).toContain('unsupported');
      if (kind === 'limited') {
        expect(observed).toContain('limited_source');
        expect(text).toContain('再開 細部の画像を準備できず表示を維持');
      }
    }
  }
});

test('A terminal texture failure never continues to the photo', async ({page}) => {
  await showRetry(page,'transfer');
  await page.goto(server.url + path);
  await page.locator('#start').click();
  await cleanResult(page, 'failed');
  const log = execution(await copyOnce(page));
  expect(log.outcome).toMatchObject({stage:'stage', reason:'transfer'});
  expect(log.rows.some(row => log.encoding.stages[row[3]] === 'photo')).toBe(false);
});

test('Context loss on photo return stops the trace before a false ready milestone', async ({page}) => {
  await showRetry(page,'smooth');
  await page.addInitScript(() => {
    const click = HTMLElement.prototype.click;
    HTMLElement.prototype.click = function () {
      const returning = this.matches('button') && this.textContent?.trim() === '3Dでピンを見る';
      click.call(this);
      if (returning) {
        const canvas = document.querySelector('canvas[aria-label="3Dモデルの表示"]')!;
        canvas.setAttribute('aria-busy', 'false');
        canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
      }
    };
  });
  await page.goto(server.url + path);
  await page.locator('#start').click();
  await cleanResult(page, 'failed');
  const log = execution(await copyOnce(page));
  expect(log.outcome).toMatchObject({stage:'return', reason:'contextLost', warning:'smooth'});
  const marks = log.rows.filter(row => log.encoding.events[row[2]] === 'milestone' &&
    log.encoding.stages[row[3]] === 'return').map(row => row[4]);
  expect(marks).toContain(6);
  expect(marks).not.toContain(4);
  expect(marks).not.toContain(5);
});

for (const fault of ['lost','wrongText','wrongPin'] as const) test('Saved text and reopened 3D are independent: '+fault, async ({page}) => {
  await page.setViewportSize({width:393,height:695});
  await page.addInitScript(({key,fault}) => {
    const results = localStorage;
    const click = HTMLElement.prototype.click;
    HTMLElement.prototype.click = function () {
      const step = JSON.parse(results.getItem(key) ?? 'null')?.current;
      click.call(this);
      if (step === 'readback' && this.matches('.lv-caption-select')) {
        if (fault === 'wrongPin') this.dataset.recordId = 'unrelated';
        if (fault === 'wrongText') document.querySelector('.lv-caption-detail [data-caption-field="body"] p')!.textContent = 'private discrepancy';
      }
      if (fault === 'lost' && step === 'check3d' && this.textContent === '3D') {
        document.querySelector('canvas[aria-label="3Dモデルの表示"]')!.dispatchEvent(new Event('webglcontextlost',{cancelable:true}));
      }
    };
  },{key:storageKey,fault});
  await page.goto(server.url + path);
  await page.locator('#start').click();
  await cleanResult(page,'failed');
  const text = await copyOnce(page);
  const log = execution(text);
  const index = (stage:string, event:string) => log.rows.findIndex(row =>
    log.encoding.stages[row[3]] === stage && log.encoding.events[row[2]] === event);
  expect(text).not.toContain('private discrepancy');
  if (fault === 'lost') {
    expect(log.outcome).toMatchObject({stage:'check3d',reason:'contextLost'});
    expect(index('readback','stage_complete')).toBeGreaterThan(-1);
    expect(index('check3d','stage_start')).toBeGreaterThan(index('readback','stage_complete'));
    expect(index('check3d','stage_complete')).toBe(-1);
    expect(text).toContain('再開後の記録一覧で保存済みの本文は確認できました');
  } else {
    expect(log.outcome).toMatchObject({stage:'readback',reason:'record'});
    expect(index('check3d','stage_start')).toBe(-1);
    expect(text).not.toContain('保存済み本文が一致');
  }
});

test('A normal user cancellation copies the actual stop and cleanup result', async ({page}) => {
  await page.goto(server.url+path);
  await page.locator('#start').click();
  await page.locator('#stop').click();
  await cleanResult(page,'stopped');
  const log=execution(await copyOnce(page,true));
  expect(log.outcome.reason).toBe('stopped');
  expect(log.rows.some(row => log.encoding.events[row[2]] === 'stop' && row[4] === 'stopped')).toBe(true);
  expect(log.rows.some(row => log.encoding.events[row[2]] === 'lifecycle' &&
    log.encoding.lifecycle[row[4] as number] === 'cleanup_calls_returned')).toBe(true);
});
