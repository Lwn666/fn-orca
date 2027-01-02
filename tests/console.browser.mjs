#!/usr/bin/env node
// Offline browser acceptance. Serve the actual console files; all APIs are fixtures.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { checkModelPicker } from './model-picker.browser.mjs';

const { chromium } = createRequire(join(process.cwd(), 'check.js'))('playwright');
const origin = 'https://console.invalid';
const files = new URL('../app/console/public/', import.meta.url);
const index = (await readFile(new URL('index.html', files), 'utf8')).replaceAll('__BASE__', '');
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  for (const width of [1366, 390, 320]) {
    const context = await browser.newContext({ viewport: { width, height: 820 }, hasTouch: width < 500 });
    context.setDefaultTimeout(8000);
    const page = await context.newPage();
    let errors = 0, installed = false, login = false, refreshFailed = false, installs = 0, applies = 0;
    const missed = [], saves = [];
    const deferred = Promise.withResolvers();
    const probePath = '/api/relays/alpha/probe';
    const relay = { id: 'alpha', name: '演示站', baseUrl: 'https://example.invalid', protocol: 'auto',
      auth: 'auto', model: 'custom', models: [{ id: 'model-one' }, { id: 'model-two' }],
      hasKey: true, configured: true, isDefault: true };
    function agent() {
      return { id: 'codex', label: 'Codex', cmd: 'codex', authMode: 'native', loggedIn: false,
        configured: { enabled: installed, path: installed ? '/managed/codex' : '', env: {} }, wrapperExists: installed,
        installer: { installSource: installed ? 'managed' : 'missing', supported: true, canInstall: !installed,
          method: 'npm', package: '@openai/codex', managedInstalled: installed, canUpdate: installed },
        batch: { managed: installed, native: true, relayId: '' },
        compatibleRelayIds: ['alpha'], supportedProtocols: ['openai-responses'] };
    }
    page.on('pageerror', () => { errors++; });
    await context.route('**/*', async route => {
      const req = route.request();
      const { origin: host, pathname } = new URL(req.url());
      if (host !== origin) { missed.push('external'); return route.abort(); }
      const reply = json => route.fulfill({ json });
      if (pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: index });
      if (/^\/(app\.js|auth-ux\.js|style\.css|agents\.png|icon\.png)$/.test(pathname)) {
        return route.fulfill({ path: new URL(pathname.slice(1), files).pathname });
      }
      switch (pathname) {
        case '/api/auth/me': return reply({ authed: true, gateway: false });
        case '/api/status': return reply({ running: true, orcaPort: 3333, version: '1.4.327', consoleVersion: '1.1.0' });
        case '/api/settings': return reply({ access: {}, env: {} });
        case '/api/orca/update/status': return reply({ running: false });
        case '/api/agents': {
          // Codex remains explicitly native while its relay draft is unsaved. Supply a real batch target.
          const bound = { ...agent(), id: 'dsh', label: 'DSH', cmd: 'dsh', authMode: 'relay', relayId: 'alpha',
            batch: { managed: installed, native: false, relayId: 'alpha' } };
          return reply({ order: ['codex', 'dsh'], batchRevision: 'snapshot', agents: { codex: agent(), dsh: bound }, installerRuntime: { npmAvailable: true } });
        }
        case '/api/agents/install': {
          installs++;
          return reply({ ok: true, task: { id: 'task', action: 'install', status: 'running', message: '正在安装' } });
        }
        case '/api/agents/install/tasks': {
          installed = true;
          return reply({ tasks: [{ id: 'task', status: 'succeeded', action: 'install', message: '安装完成' }] });
        }
        case '/api/agents/native-auth/login': login = true; return reply({ ok: true, login: { running: true, code: 'fixture' } });
        case '/api/agents/native-auth/status': return reply({ ok: true, available: installed, loggedIn: login, login: { running: false } });
        case '/api/relays':
          if (req.method() === 'POST') {
            const { model, applyOnCreate, confirmedBatch } = req.postDataJSON();
            saves.push({ model, applyOnCreate, confirmedBatch });
            return reply({ ok: true, relay: { id: 'beta' }, syncState: 'unknown', msg: '中转站已创建，应用结果未确认。请核对，不要重复建站。' });
          }
          return reply({ defaultRelayId: 'alpha', relays: [relay] });
        case '/api/relays/beta/apply':
          applies++;
          return route.fulfill({ status: 503, json: { msg: '暂时无法同步' } });
        case '/api/relays/alpha/models': return reply(refreshFailed ? { ok: false, msg: '目录不可用' } : { ok: true, models: relay.models });
        case probePath: {
          await deferred.promise;
          return reply({ ok: true, detectedProtocols: { 'openai-chat': { supported: true } } });
        }
        case '/api/relays/alpha': {
          const { model, detectedProtocols, reapplyBound } = req.postDataJSON();
          saves.push({ model, detectedProtocols, reapplyBound });
          return reply({ ok: true });
        }
        case '/api/relays/alpha/apply': applies++; return reply({ ok: true });
        default:
          if (pathname.includes('managed-accounts')) return reply({ ok: true, accounts: [] });
          missed.push(pathname); return route.fulfill({ status: 404, json: {} });
      }
    });
    const el = id => page.locator('#' + id);
    const checkWidth = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `overflow at ${width}px`);
    const capture = async name => {
      if (process.env.ORCA_UI_SNAPSHOTS) await page.screenshot({ path: join(process.env.ORCA_UI_SNAPSHOTS, `${name}-${width}.png`) });
    };
    await page.goto(origin);
    await page.locator('[data-agent="codex"]').click();
    await checkWidth();
    await capture('install');
    await el('nextAction').click();
    assert.equal(await page.evaluate(() => document.activeElement.id), 'btnAgentInstall');
    assert.equal(installs, 0);
    await el('btnAgentInstall').click();
    await page.waitForFunction(() => document.getElementById('btnNativeLogin').disabled === false && document.getElementById('agentState').textContent === '托管已接入');
    assert.equal(installs, 1);
    await el('btnNativeLogin').click();
    await el('nativeDeviceCodeBox').waitFor({ state: 'visible' });
    await el('tabbtn-relays').click();
    await el('tabbtn-agents').click();
    if (width < 500) await page.locator('[data-agent="codex"]').click();
    await page.waitForFunction(() => document.getElementById('nativeAuthBadge').textContent === '已登录');
    assert.equal(await el('nativeDeviceCode').textContent(), '');
    await el('drawerAuthMode').selectOption('relay');
    await el('drawerSourceModel').selectOption('model-two');
    assert.match(await el('agentModelChoice').textContent(), /演示站.*model-two/);
    await checkWidth();
    await el('tabbtn-relays').click();
    await page.locator('[data-relay-act="edit"]').click();
    assert.equal(await el('tplModelManual').inputValue(), 'custom');
    await el('btnTplFetch').click();
    await page.waitForFunction(() => !document.getElementById('btnTplFetch').disabled);
    assert.equal(await el('tplModelManual').inputValue(), 'custom');
    await el('tplModel').selectOption('model-two');
    assert.equal(await el('tplModelManual').inputValue(), '');
    refreshFailed = true;
    await el('btnTplFetch').click();
    await el('tplHint').filter({ hasText: '未更改当前选择' }).waitFor();
    assert.equal(await el('tplModel').inputValue(), 'model-two');
    await checkWidth();
    await capture('relay');
    const [probe] = await Promise.all([page.waitForRequest(origin + probePath), el('btnTplProbe').click()]);
    assert.equal(probe.postDataJSON().previewOnly, true);
    await el('tplModelManual').fill('model-manual');
    deferred.resolve();
    await page.waitForFunction(() => !document.getElementById('btnTplProbe').disabled);
    assert.equal(await el('tplProbeResults').textContent(), '');
    assert.match(await el('tplChoice').textContent(), /model-manual/);
    let confirmations = 0;
    page.once('dialog', async dialog => { confirmations++; await dialog.dismiss(); });
    await el('btnTplSave').click();
    assert.equal(confirmations, 1);
    assert.equal(saves.length, 0);
    await el('tplModelManual').press('Enter');
    await el('relayDrawer').waitFor({ state: 'hidden' });
    assert.deepEqual(saves, [{ model: 'model-manual', detectedProtocols: {}, reapplyBound: false }]);
    assert.equal(applies, 0);
    await el('btnOpenRelayDrawer').click();
    await el('tplUrl').fill('https://example.invalid');
    await el('tplKey').fill('fixture');
    await el('tplModelManual').fill('model-new');
    page.once('dialog', async dialog => { confirmations++; await dialog.accept(); });
    await el('btnTplSave').click();
    await el('relaySyncResult').filter({ hasText: '中转站已创建' }).waitFor();
    assert.equal(await el('tplKey').inputValue(), '');
    assert.equal(await el('relayDrawer').isVisible(), false);
    assert.equal(saves.length, 2);
    assert.equal(confirmations, 2);
    assert.equal(applies, 0, 'never issue a fallback apply after a create receipt');
    assert.deepEqual(saves[1], { model: 'model-new', applyOnCreate: true, confirmedBatch: {
      revision: 'snapshot', targets: [{ agent: 'dsh', protocol: 'openai-responses', model: 'model-new' }],
    } });
    assert.match(await el('relaySyncResult').textContent(), /未确认.*不要重复建站/);
    assert.equal(errors, 0);
    assert.deepEqual([...new Set(missed)], []);
    await page.close();
    console.log(`Console ${width}px: installation, login, relay, stale response and save scope passed`);
    await test(`Raw model picker ${width}px`, async () => {
      await checkModelPicker(await context.newPage(), origin, agent(), relay, width);
      assert.deepEqual(missed, []);
    });
    await context.close();
  }
} finally { await browser.close(); }
