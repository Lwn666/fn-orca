// Offline fixture: real console and startup guard, no NAS, accounts or upstream runtime.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startupPage } from '../app/console/lib/workspace-startup.mjs';
import { observeNavigation } from '../scripts/workspace-network.mjs';

const { chromium } = createRequire(join(process.cwd(), 'check.js'))('playwright');
const origin = 'https://test.invalid';
const base = '/app/orca-console';
const entry = base + '/work/ws/00000000-0000-4000-8000-000000000001/web-index.html';
const files = new URL('../app/console/public/', import.meta.url);
const index = (await readFile(new URL('index.html', files), 'utf8')).replaceAll('__BASE__', base);
const workspace = startupPage('<html><head><script type="module"></script></head><body><div id="root"></div></body></html>', false);
let phase = 'launch', active = false, failModule = true, offers = 0, resumes = 0, closed = 0, exceptions = 0, unexpected = 0;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  context.setDefaultTimeout(6000);
  context.on('page', page => page.on('pageerror', () => exceptions++));
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    const name = url.pathname.slice(base.length);
    const reply = json => route.fulfill({ json });
    if (url.origin !== origin || !url.pathname.startsWith(base + '/')) {
      unexpected++;
      return route.abort();
    }
    if (name === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: index });
    if (/^\/(app\.js|auth-ux\.js|style\.css|agents\.png|icon\.png)$/.test(name)) {
      return route.fulfill({ path: new URL(name.slice(1), files).pathname });
    }
    if (url.pathname === entry) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: workspace });
    if (name.endsWith('.css')) return route.fulfill({ contentType: 'text/css', body: '' });
    if (name.endsWith('/assets/web-4c8BIWkR.js')) {
      if (failModule) return route.fulfill({ status: 403 });
      return route.fulfill({ contentType: 'text/javascript', body: `
        const input = document.createElement('input');
        document.getElementById('root').append(input);
        input.focus();
        window.failView = () => window.dispatchEvent(new Event('vite:preloadError', { cancelable: true }));` });
    }
    switch (name) {
      case '/api/auth/me': return reply({ authed: true, gateway: false });
      case '/api/status': return reply({ running: true, version: 'fixture', workspaceControl: { allowed: true, enabled: true,
        boundOrigin: origin, resources: true }, webWorkspace: { ready: true, active, revision: active ? 'one' : undefined } });
      case '/api/workspace': return reply({ entries: [] });
      case '/api/agents': return reply({ order: [], agents: {} });
      case '/api/relays': return reply({ relays: [] });
      case '/api/settings': return reply({ access: {} });
      case '/api/orca/update/status': return reply({ running: false });
      case '/api/web-workspace':
        offers++; active = true;
        return reply({ url: origin + entry + '#pairing=fixture', revision: 'one' });
      case '/api/web-workspace/resume':
        resumes++;
        return active ? reply({ route: entry }) : route.fulfill({ status: 403 });
      case '/api/web-workspace/close':
        closed++; active = false;
        return reply({ workspaceClosed: true });
      default: unexpected++; return route.abort();
    }
  });
  const control = await context.newPage();
  const open = control.locator('#openWorkspace');
  async function newTab() {
    const [tab] = await Promise.all([context.waitForEvent('page'), open.click()]);
    await tab.waitForURL(url => url.pathname === entry);
    return tab;
  }
  phase = 'initial-navigation';
  await control.goto(origin + base + '/#pair');
  const original = await newTab();
  await original.locator('#fn-start[data-failure="module"]').waitFor();
  await open.filter({ hasText: '返回工作区' }).waitFor();
  phase = 'return-after-leaving-workspace';
  await original.getByText('返回控制台', { exact: true }).click();
  await original.waitForURL(origin + base + '/');
  failModule = false;
  const returned = await newTab();
  assert.equal(resumes, 1);
  assert.equal(offers, 1);
  assert.equal(new URL(original.url()).pathname, base + '/');
  assert.equal(new URL(returned.url()).hash, '');
  phase = 'late-error';
  const input = returned.locator('#root input');
  await input.fill('unsaved');
  const notice = returned.locator('#fn-late');
  await returned.locator('#fn-start').waitFor({ state: 'detached' });
  for (let i = 0; i < 3; i++) {
    assert.ok(await returned.evaluate(() => window.failView()));
    assert.equal(await notice.count(), 1);
    if (!i) assert.ok(await input.evaluate(el => document.activeElement === el));
    returned.once('dialog', dialog => dialog.dismiss());
    await notice.getByText('重新加载', { exact: true }).click();
    await notice.getByText('关闭提示', { exact: true }).click();
    assert.ok(await notice.isHidden());
    assert.equal(await input.inputValue(), 'unsaved');
  }
  phase = 'focus-existing';
  await open.click();
  await control.locator('#toast').filter({ hasText: '切回原标签' }).waitFor();
  assert.equal(resumes, 1);
  assert.equal(await input.inputValue(), 'unsaved');
  phase = 'confirmed-reload';
  const cdp = await context.newCDPSession(returned);
  await cdp.send('Network.enable');
  await cdp.send('Runtime.enable');
  const eventNames = ['Runtime.exceptionThrown', 'Network.requestWillBeSent', 'Network.responseReceived',
    'Network.loadingFailed', 'Network.loadingFinished'];
  const counts = () => eventNames.map(event => cdp.listenerCount(event));
  const before = counts();
  const { resources } = await observeNavigation(cdp, origin + base + '/work/ws/', async () => {
    await returned.evaluate(() => window.failView());
    returned.once('dialog', dialog => dialog.accept());
    await Promise.all([returned.waitForEvent('domcontentloaded'), notice.getByText('重新加载', { exact: true }).click()]);
    await input.waitFor();
    assert.equal(await input.inputValue(), '');
    assert.ok(await notice.isHidden());
  });
  assert.ok(resources.started >= 3);
  assert.equal(resources.pending + resources.failed + resources.exceptions, 0);
  assert.deepEqual(counts(), before);
  await cdp.detach();
  phase = 'resume-after-close';
  await returned.close();
  const resumed = await newTab();
  await resumed.locator('#root input').waitFor();
  assert.equal(resumes, 2);
  assert.equal(offers, 1);
  phase = 'disconnect';
  await control.locator('#closeWorkspace').click();
  await open.filter({ hasText: '打开工作区' }).waitFor();
  assert.equal(closed, 1);
  assert.equal(active, false);
  assert.equal(exceptions, 0);
  assert.equal(unexpected, 0);
  await context.close();
  console.log(JSON.stringify({ passed: true, offers, resumes, closed, exceptions, unexpected }));
} catch (error) {
  console.error(JSON.stringify({ passed: false, phase, error: error.name, offers, resumes, closed, exceptions, unexpected }));
  process.exitCode = 1;
} finally { await browser.close(); }
