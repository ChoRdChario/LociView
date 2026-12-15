import { test, expect, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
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

test('Only private packaging adds the check and the root stays byte identical', async () => {
  expect(await readFile(preview + '/index.html')).toEqual(await readFile('desktop-dist/index.html'));
  expect((await readdir(preview + '/safari-check')).sort()).toEqual(['check.css','check.js','exercise.js','index.html','storage.js']);
  expect(await readdir('desktop-dist')).not.toContain('safari-check');
  const html = await readFile(preview + '/' + path, 'utf8');
  expect(html).toContain('frame-src \'none\'');
  expect(html).not.toContain('src="/assets/main-');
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
    await page.goto(server.url + path + '?mode=native-gs&run=00000000000000000000000000000000#start');
    await expect(page.locator('#start')).toBeEnabled();
    expect(page.url()).toBe(server.url + path);
    await expect(page.locator('#app')).toBeEmpty();
    await page.screenshot({path:info.outputPath('start.png')});
    await page.getByRole('radio', { name:touch ? '3回' : '1回' }).check();
    const start = page.getByRole('button', {name:'自動検証を開始'});
    if (touch) await start.tap(); else await start.press('Enter');
    await cleanResult(page, 'passed');
    await expect(page.locator('#steps li').filter({hasText:'同じピンに戻る'})).toHaveCount(touch ? 3 : 1);
    await expect(page.locator('#steps')).toContainText('同じピンの本文を照合');
    await page.screenshot({path:info.outputPath('finished.png')});
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.reload();
    await expect(page.locator('#report')).toHaveAttribute('data-state','passed');
    await expect(page.locator('#app')).toBeEmpty();
    expect(await snapshot()).toEqual(original);
    await ordinary.reload();
    await expect(ordinary.getByRole('button', { name:'閲覧する' })).toBeEnabled({timeout:90000});
    expect(ordinary.url()).toBe(project);
    expect({violations, remote, errors}).toEqual({violations:[],remote:[],errors:[]});
  } finally { await ctx.close(); }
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
  if (fault === 'jpeg') {
    await page.locator('.lv-project-viewport-status').evaluate(node => {
      node.removeAttribute('hidden');
      node.textContent = 'private-name.glb: 読み込めません。JPEGの画像を表示できません。 元のファイルは変更していません。';
    });
  } else {
    if (fault === 'retry') {
      await page.locator('.lv-project-viewport-tools > button').evaluate(node => node.removeAttribute('hidden'));
    }
    await page.clock.runFor(150);
    await expect(page.locator('#report')).toHaveAttribute('data-state', 'running');
    await page.clock.fastForward(121000);
  }
  await cleanResult(page, 'failed');
  await expect(page.locator('#message')).toContainText(expected);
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
  await expect(page.locator('#message')).toContainText('バックアップ');
  expect(await page.evaluate(key => localStorage.getItem(key), storageKey)).not.toContain('個人の写真');
  expect(dialogs).toEqual([]);
});
