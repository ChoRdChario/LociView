import { test, expect } from '@playwright/test';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ownedServer } from '../offline-e2e/server';
import { candidateCsp, noticePath } from '../../scripts/candidate-delivery';

test('candidate artifacts contain strict policy and complete identified notices, without app maps', async () => {
  for (const root of ['desktop-dist', 'offline-desktop-dist']) {
    const html = await readFile(join(root, 'index.html'), 'utf8');
    expect(html).toContain(`content="${candidateCsp}"`);
    expect(html.indexOf('Content-Security-Policy')).toBeLessThan(html.indexOf('<script'));
    const notices = await readFile(join(root, noticePath), 'utf8');
    for (const text of ['@automerge/automerge@3.4.1', 'three-compat-180@0.180.0', '@zip.js/zip.js@2.8.31', 'gaussian-splat-lite/NOTICE', 'gaussian-splat-lite/THIRD_PARTY_LICENSES.md', 'similar, commit']) expect(notices).toContain(text);
    expect(notices.includes('@sparkjsdev/spark@2.1.0')).toBe(root === 'desktop-dist');
    expect(notices.includes('workbox-precaching@7.4.1')).toBe(root === 'offline-desktop-dist');
    const files = await readdir(root, { recursive: true });
    expect(files.filter(path => path.endsWith('.map'))).toEqual([]);
    for (const file of files.filter(path => /\.(js|css)$/.test(path))) {
      // An upstream string may retain a worker debug label; the emitted file itself has no map directive.
      expect((await readFile(join(root, file), 'utf8')).trim().split('\n').at(-1)).not.toMatch(/^(?:\/\/|\/\*)# sourceMappingURL=/);
    }
  }
  const netlify = await readFile('netlify.toml', 'utf8');
  expect(netlify).toContain(`Content-Security-Policy = "${candidateCsp}; frame-ancestors 'none'"`);
});

for (const touch of [false, true]) test(`candidate blocks injected content and keeps CSSOM/layout and notice navigation (${touch ? 'touch' : 'PC'})`, async ({ browser }) => {
  const host = await ownedServer('desktop-dist');
  const context = await browser.newContext({ viewport: touch ? { width: 390, height: 844 } : { width: 1280, height: 720 }, hasTouch: touch, serviceWorkers: 'block' });
  const violations: string[] = [];
  await context.exposeBinding('__blocked', (_source, directive: string) => violations.push(directive));
  await context.addInitScript(() => document.addEventListener('securitypolicyviolation', e => { void (window as any).__blocked(e.effectiveDirective); }));
  try {
    const page = await context.newPage(); await page.goto(host.url);
    await expect(page.getByRole('heading', { name: 'LociView', exact: true })).toBeVisible();
    expect(violations).toEqual([]);
    const notice = page.getByRole('link', { name: '第三者ソフトウェアの通知', exact: true });
    const popup = page.waitForEvent('popup'); await notice.click(); const reader = await popup;
    await expect(reader.locator('body')).toContainText('Third-party software notices'); await reader.close();
    await expect(page.getByRole('button', { name: 'サンプルで試す', exact: true })).toBeEnabled();
    // DevTools evaluation bypasses the page's eval check. Exercise a real same-origin script.
    await context.route('**/csp-eval-probe.js', route => route.fulfill({ contentType: 'application/javascript',
      body: 'try { eval("window.__unsafeRan = true") } catch { window.__evalWasBlocked = true }' }));
    await page.evaluate(async () => {
      const node = document.createElement('div'); node.id = 'csp-probe'; document.body.append(node);
      node.style.width = '123px'; node.style.height = '45px';
      if (node.getBoundingClientRect().width !== 123) throw Error('CSSOM layout blocked');
      const script = document.createElement('script'); script.textContent = 'window.__unsafeRan = true'; document.head.append(script);
      node.setAttribute('onclick', 'window.__unsafeRan = true'); node.click();
      await new Promise<void>((resolve, reject) => {
        const probe = document.createElement('script'); probe.src = '/csp-eval-probe.js';
        probe.onload = () => resolve(); probe.onerror = () => reject(Error('Probe did not load')); document.head.append(probe);
      });
      const style = document.createElement('style'); style.textContent = '#csp-probe{width:999px}'; document.head.append(style);
      node.setAttribute('style', 'width:888px');
      const base = document.createElement('base'); base.href = 'https://invalid.example/'; document.head.append(base);
      const foreign = document.createElement('script'); foreign.src = 'https://invalid.example/code.js'; document.head.append(foreign);
      await fetch('https://invalid.example/data').catch(() => undefined);
      try { new Worker('https://invalid.example/worker.js'); } catch {}
      try { new Worker('data:text/javascript,postMessage(1)'); } catch {}
      const frame = document.createElement('iframe'); frame.src = location.origin; document.body.append(frame);
    });
    await expect.poll(() => new Set(violations).size).toBeGreaterThanOrEqual(7);
    for (const directive of ['script-src-elem', 'script-src-attr', 'script-src', 'style-src-elem', 'style-src-attr', 'base-uri', 'connect-src', 'frame-src', 'worker-src']) expect(violations).toContain(directive);
    expect(await page.evaluate(() => (window as any).__unsafeRan)).toBeUndefined();
    expect(await page.evaluate(() => (window as any).__evalWasBlocked)).toBe(true);
  } finally { await context.close(); await host.stop(); }
});
