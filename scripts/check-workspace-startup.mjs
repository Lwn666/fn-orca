// Local static renderer only: no login, gateway emulation, runtime or pairing.
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { loadRenderer } from '../app/console/lib/web-workspace.mjs';
import { startupPage } from '../app/console/lib/workspace-startup.mjs';
import { observeResources } from './workspace-network.mjs';
import { views } from './workspace-entries.mjs';

const { chromium } = createRequire(process.cwd() + '/check.js')('playwright');
const renderer = loadRenderer('app/server');
assert(renderer?.pack, 'Build the pinned startup pack first');
const index = await readFile(renderer.root + '/web-index.html', 'utf8');
const types = { js: 'text/javascript', json: 'application/json', css: 'text/css', webp: 'image/webp', woff2: 'font/woff2' };
let mode, releasePack;
const server = http.createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!req.url.startsWith('/fixture/')) return res.writeHead(404).end();
  const name = req.url.slice('/fixture/'.length);
  if (name === 'web-index.html') {
    const html = mode === 'original' ? index : startupPage(index, mode !== 'unpacked');
    return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
  }
  const pack = name === 'startup.json';
  if (!pack && (!Object.hasOwn(renderer.hashes, name) || name.startsWith('.'))) return res.writeHead(404).end();
  if (mode === 'slow' && pack) await new Promise(resolve => { releasePack = resolve; });
  if (mode === 'pack500' && pack) return res.writeHead(500).end();
  if (mode === 'css403' && name.endsWith('.css')) return res.writeHead(403).end();
  if (mode === 'module403' && name === 'assets/I18nProvider-ClrwrQCz.js') return res.writeHead(403).end();
  if (mode === 'lazy403' && name === 'assets/SidebarBotsSectionGate-CP686Cxe.js') return res.writeHead(403).end();
  const bytes = mode === 'corrupt' && pack ? '{}' : await readFile(pack ? renderer.pack : renderer.root + '/' + name);
  res.writeHead(200, { 'Content-Type': types[name.split('.').pop()] || 'application/octet-stream' }).end(bytes);
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = 'http://127.0.0.1:' + server.address().port;
const url = origin + '/fixture/web-index.html';
let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  console.log('Chromium', browser.version());
  let original;
  for (mode of ['lazy403', 'original', 'packed', 'unpacked', 'pack500', 'corrupt', 'css403', 'module403', 'slow']) {
    console.log('Checking', mode);
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 390, height: 844 } });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Runtime.enable');
    const end = observeResources(cdp, origin + '/');
    const entry = page.getByText('Connect to Orca', { exact: true }).first();
    const retry = page.locator('#fn-start button');
    const ok = ['original', 'packed', 'unpacked'].includes(mode);
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    if (mode === 'lazy403') {
      await entry.waitFor({ state: 'visible' });
      await page.locator('#fn-start').waitFor({ state: 'detached' });
      // Use the pinned client's own Vite helper, not a fabricated error event.
      const rejected = await page.evaluate(async () => {
        const { hJt: preload } = await import('./assets/I18nProvider-ClrwrQCz.js');
        try { await preload(() => import('./assets/SidebarBotsSectionGate-CP686Cxe.js')); }
        catch { return true; }
        return false;
      });
      const stats = await end();
      assert.ok(rejected, 'Do not swallow the original module rejection');
      assert.equal(stats.http403, 1);
      assert.equal(stats.scriptFailed, 1);
      assert.equal(stats.exceptions, 0);
      const notice = page.locator('#fn-late');
      assert.ok(await notice.isVisible(), 'Missing recovery after the interactive UI appeared');
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      assert.ok(await entry.isVisible());
      await notice.getByRole('button', { name: '关闭提示' }).click();
      assert.ok(!await notice.isVisible());
      assert.ok(await entry.isVisible());
      mode = 'packed';
      await page.reload();
      await entry.waitFor({ state: 'visible' });
      await page.evaluate(async () => { await import('./assets/SidebarBotsSectionGate-CP686Cxe.js'); });
      assert.ok(!await notice.isVisible());
      console.log('Lazy script: first request failed, active page preserved, reload recovered');
      await page.close();
      continue;
    }
    if (mode === 'slow') {
      await retry.waitFor({ state: 'visible', timeout: 30000 });
      assert.equal(await page.locator('#fn-start').getAttribute('data-failure'), 'timeout');
      releasePack();
      await entry.waitFor({ state: 'visible', timeout: 10000 });
      assert.equal(await page.locator('#fn-start').count(), 0);
      const late = await end();
      assert.equal(late.failed, 0);
      assert.equal(late.exceptions, 0);
      assert.equal(late.pending, 0);
      console.log('Slow pack: timeout UI cleared on late success');
      await page.close();
      continue;
    }
    await (ok ? entry : retry).waitFor({ state: 'visible', timeout: 10000 });
    await page.waitForLoadState('networkidle', { timeout: 5000 });
    const stats = await end();
    console.log(mode, 'requests', stats.started, 'failed', stats.failed, 'pending', stats.pending);
    assert.equal(stats.pending, 0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (ok) {
      assert.equal(await page.locator('#fn-start').count(), 0);
      assert.equal(stats.failed, 0);
      assert.equal(stats.exceptions, 0);
      if (mode === 'original') original = stats.started;
      if (mode === 'packed') assert.ok(stats.started < original / 2);
      // Link the major lazy graphs too, without creating an Orca session.
      const endViews = observeResources(cdp, origin + '/');
      await page.evaluate(async names => {
        for (const name of names) await import('./assets/' + name + '.js');
      }, views);
      const extra = await endViews();
      assert.equal(extra.failed, 0);
      assert.equal(extra.exceptions, 0);
      assert.equal(extra.pending, 0);
      console.log('Additional view requests:', extra.started);
    } else {
      // A 200 that fails Fetch integrity can have a successful CDP loadingFinished.
      // Check the actual UI separately, not just network status.
      const stage = { pack500: 'pack', corrupt: 'pack', css403: 'style', module403: 'module' }[mode];
      assert.equal(await page.locator('#fn-start').getAttribute('data-failure'), stage);
      assert.equal(await page.locator('#root').innerText(), '');
      if (mode.endsWith('403')) assert.equal(stats.http403, 1);
      if (mode === 'module403') assert.equal(stats.scriptFailed, 1);
      if (mode === 'pack500') assert.equal(stats.packFailed, 1);
      if (mode === 'corrupt') assert.equal(stats.http500, 0);
      mode = 'packed';
      await retry.click();
      await entry.waitFor({ state: 'visible', timeout: 10000 });
      assert.equal(page.url(), url);
    }
    await page.close();
  }
} finally {
  await browser?.close();
  server.closeAllConnections();
  server.close();
}
