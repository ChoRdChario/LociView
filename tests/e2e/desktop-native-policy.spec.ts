import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { desktopEntry } from './desktopEntry';
import { nativeSpatialBackup } from './fixtures';

for (const touch of [false, true]) test.describe(touch ? 'touch' : 'PC', () => {
  test.use({ viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 720 }, hasTouch: touch, isMobile: touch });
test('retained Native RGB Point and GS display, save and reopen under candidate policy', async ({ page, context }, info) => {
  const violations: { directive: string; blocked: string; source: string }[] = [], errors: string[] = [];
  await context.exposeBinding('__nativePolicy', (_source, value) => violations.push(value));
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', e => {
      void (window as any).__nativePolicy({ directive: e.effectiveDirective, blocked: e.blockedURI, source: e.sourceFile });
    });
    (window as any).__splatDraws = 0;
    (window as any).__pointDraws = 0;
    const points = WebGL2RenderingContext.prototype.drawArrays;
    WebGL2RenderingContext.prototype.drawArrays = function(...args) {
      if (args[0] === this.POINTS && args[2] === 2) (window as any).__pointDraws++;
      return points.apply(this, args);
    };
    const draw = WebGL2RenderingContext.prototype.drawArraysInstanced;
    WebGL2RenderingContext.prototype.drawArraysInstanced = function(...args) {
      (window as any).__splatDraws++; return draw.apply(this, args);
    };
    const drawElements = WebGL2RenderingContext.prototype.drawElementsInstanced;
    WebGL2RenderingContext.prototype.drawElementsInstanced = function(...args) {
      (window as any).__splatDraws++; return drawElements.apply(this, args);
    };
  });
  page.on('pageerror', error => errors.push(error.message));
  // Keep the original Point + GS workflow; include non-endpoint RGB values.
  const point = Buffer.from('ply\nformat ascii 1.0\nelement vertex 2\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n-1 0 0 128 64 32\n1 1 0 1 127 254\n');
  const representationId = `rep_${'1'.padStart(26, '0')}`;
  const source = await nativeSpatialBackup(256, { bodies: new Map([[representationId, point]]), update(snapshot) {
    snapshot.representations.find((row: any) => row.id === representationId).blob = {
      algorithm: 'sha256', digest: createHash('sha256').update(point).digest('hex'), byteLength: point.length, mediaType: 'application/octet-stream',
    };
  } });
  await page.goto(desktopEntry);
  await page.getByRole('button', { name: '以前のプロジェクトを開く', exact: true }).click();
  const chooser = page.waitForEvent('filechooser'); await page.getByRole('button', { name: 'ファイルを開く', exact: true }).click();
  await (await chooser).setFiles({ name: 'native-ply.zip', mimeType: 'application/zip', buffer: source.file });
  await page.getByRole('button', { name: 'この端末に復元', exact: true }).click();
  await page.getByRole('button', { name: '編集して開く', exact: true }).click();
  const ready = page.locator('.ng-status, .ng-error').filter({ hasText: /^モデルを(?:読み込みました|表示できません)/ });
  await expect(ready).toBeVisible({ timeout: 90_000 });
  await expect(ready).toHaveText('モデルを読み込みました。表示切替とキャプション編集を利用できます。');
  await expect.poll(() => page.evaluate(() => (window as any).__splatDraws)).toBeGreaterThan(0);
  await expect.poll(() => page.evaluate(() => (window as any).__pointDraws)).toBeGreaterThan(0);
  await page.screenshot({ path: info.outputPath('native-point-ready.png') });
  await page.locator('.ng-caption-list > button').first().click();
  await page.getByLabel('本文', { exact: true }).fill('RGB点群の記録を保存して再開');
  await page.getByRole('button', { name: '端末に保存', exact: true }).click();
  await expect(page.getByText('プロジェクトを保存しました。', { exact: true })).toBeVisible();
  // Each document retains the original one-probe ceiling; save before navigating.
  await checkPolicy('first-load');
  violations.length = 0;
  await page.goto(desktopEntry);
  await page.getByRole('button', { name: '以前のプロジェクトを開く', exact: true }).click();
  await page.getByRole('button', { name: '編集して開く', exact: true }).click();
  await expect(ready).toHaveText('モデルを読み込みました。表示切替とキャプション編集を利用できます。', { timeout: 90_000 });
  await expect.poll(() => page.evaluate(() => (window as any).__pointDraws)).toBeGreaterThan(0);
  await page.locator('.ng-caption-list > button').first().click();
  await expect(page.getByLabel('本文', { exact: true })).toHaveValue('RGB点群の記録を保存して再開');
  await checkPolicy('reopened');
  expect(errors).toEqual([]);
  await page.screenshot({ path: info.outputPath('native-ply.png') });
  async function checkPolicy(stage: string) {
  for (const violation of violations) {
    expect(violation.directive).toBe('script-src'); expect(violation.blocked).toBe('eval');
    expect(new URL(violation.source).pathname).toBe('/assets/native-gs-spark-2.1.0-three-0.186.0.js');
  }
  expect(violations.length).toBeLessThanOrEqual(1);
  await info.attach('native-policy-' + stage, { body: JSON.stringify(violations), contentType: 'application/json' });
  }
});
});
