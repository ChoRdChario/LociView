import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { desktopEntry } from './desktopEntry';
import { nativeSpatialBackup, triangleGlb } from './fixtures';

test('retained Native GS PLY renderer works with eval refused and no inline-style exception', async ({ page, context }, info) => {
  const violations: { directive: string; blocked: string; source: string }[] = [], errors: string[] = [];
  await context.exposeBinding('__nativePolicy', (_source, value) => violations.push(value));
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', e => {
      void (window as any).__nativePolicy({ directive: e.effectiveDirective, blocked: e.blockedURI, source: e.sourceFile });
    });
    (window as any).__splatDraws = 0;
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
  // Mesh + GS isolates the retained Spark runtime. The RGB Point compatibility
  // failure from the unmodified fixture is recorded separately, not allowed here.
  const mesh = triangleGlb(), representationId = `rep_${'1'.padStart(26, '0')}`;
  const source = await nativeSpatialBackup(256, { bodies: new Map([[representationId, mesh]]), update(snapshot) {
    const representation = snapshot.representations.find((row: any) => row.id === representationId);
    Object.assign(representation, { role: 'meshPrimary', contentKind: 'mesh',
      formatProfile: { id: 'lociview-native-model-glb-v1' },
      blob: { algorithm: 'sha256', digest: createHash('sha256').update(mesh).digest('hex'), byteLength: mesh.length, mediaType: 'model/gltf-binary' } });
    delete representation.pointPly;
    snapshot.assets.find((asset: any) => asset.id === representation.assetId).label = '面モデル';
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
  for (const violation of violations) {
    expect(violation.directive).toBe('script-src'); expect(violation.blocked).toBe('eval');
    expect(new URL(violation.source).pathname).toBe('/assets/native-gs-spark-2.1.0-three-0.186.0.js');
  }
  expect(violations.length).toBeLessThanOrEqual(1);
  expect(errors).toEqual([]);
  await info.attach('native-policy', { body: JSON.stringify(violations), contentType: 'application/json' });
  await page.screenshot({ path: info.outputPath('native-ply.png') });
});
