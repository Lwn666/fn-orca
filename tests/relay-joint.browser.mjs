// Search and create-with-apply share one document, but never the same draft.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const { chromium } = createRequire(join(process.cwd(), 'check.js'))('playwright');
const files = new URL('../app/console/public/', import.meta.url);
const html = (await readFile(new URL('index.html', files), 'utf8')).replaceAll('__BASE__', '');
const origin = 'https://joint.invalid';
const shared = 'Lab/group/Flash.v2+X:fast';
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  for (const width of [1366, 390, 320]) await test(`Joint relay flow ${width}px`, async t => {
    const page = await browser.newPage({ viewport: { width, height: 820 }, hasTouch: width < 500 });
    t.after(() => page.close());
    page.setDefaultTimeout(6000);
    const sites = ['one', 'two'].map(id => ({ id, name: '同名站', protocol: 'auto', auth: 'auto',
      baseUrl: `https://${id}.invalid`, model: 'default', hasKey: true, configured: true,
      models: [{ id: 'default', rawId: `${id}/default` }, { id: 'alias', name: '同名模型', rawId: shared }] }));
    const saved = { id: 'dsh', cmd: 'dsh', label: 'DSH', authMode: 'relay', relayId: 'one', relayName: '同名站',
      supportedProtocols: ['openai-chat', 'openai-responses', 'anthropic-messages'], defaultProtocol: 'openai-chat',
      relayProtocol: 'anthropic-messages', relayModel: 'saved/original', relayModelOverride: 'saved/original',
      compatibleRelayIds: ['one', 'two'], batch: { managed: true, native: false, relayId: 'one', refresh: true },
      configured: { path: '/managed/dsh', env: {}, enabled: true, relayProtocolOverride: 'anthropic-messages' },
      multiProvider: true, installer: { installSource: 'managed' } };
    const native = { ...saved, id: 'codex', cmd: 'codex', label: 'Codex', authMode: 'native',
      configured: { path: '/managed/codex', enabled: true, env: {} }, batch: { managed: true, native: true, relayId: '' } };
    let rev = 'v1', outcome = 'stale', accept = false, errors = 0;
    const held = Promise.withResolvers(), timeout = Promise.withResolvers();
    const writes = [], unexpected = [], dialogs = [];
    page.on('pageerror', () => errors++);
    page.on('dialog', async d => { dialogs.push(d.message()); await (accept ? d.accept() : d.dismiss()); });
    await page.addInitScript(() => {
      const timer = window.setTimeout.bind(window);
      window.setTimeout = (fn, ms, ...args) => timer(fn, window.shortSave && ms === 60000 ? 150 : ms, ...args);
    });
    await page.route('**/*', async route => {
      const req = route.request();
      const { origin: host, pathname: path } = new URL(req.url());
      const json = data => route.fulfill({ json: data });
      if (host !== origin) { unexpected.push('external'); return route.abort(); }
      if (req.method() === 'GET') {
        if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
        if (/^\/(app\.js|style\.css|auth-ux\.js|agents\.png|icon\.png)$/.test(path)) {
          return route.fulfill({ path: new URL(path.slice(1), files).pathname });
        }
        if (path === '/api/auth/me') return json({ authed: true, gateway: false });
        if (path === '/api/agents') return json({ order: ['dsh', 'codex'], agents: { dsh: saved, codex: native }, batchRevision: rev });
        if (path === '/api/relays') return json({ defaultRelayId: 'one', relays: sites });
        if (['/api/status', '/api/settings', '/api/orca/update/status'].includes(path)) return json({ running: false, access: {}, env: {} });
      }
      if (req.method() !== 'POST' || path !== '/api/relays') { unexpected.push(path); return route.abort(); }
      const { applyOnCreate, confirmedBatch, model, protocol } = req.postDataJSON();
      writes.push({ applyOnCreate, confirmedBatch, model, protocol });
      if (outcome === 'stale') {
        rev = 'v2';
        saved.relayModel = saved.relayModelOverride = 'saved/revised';
        return route.fulfill({ status: 409, json: { ok: false, code: 'STALE_BATCH', msg: '预览过期，未创建站点。' } });
      }
      if (outcome === 'timeout') { await timeout.promise; return route.abort(); }
      await held.promise;
      rev = 'v3';
      sites.push({ ...sites[0], id: 'created', model, baseUrl: 'https://created.invalid', models: [{ id: model }] });
      // Readback deliberately changes the saved site, model and protocol underneath the unsaved draft.
      saved.compatibleRelayIds.push('created');
      saved.relayId = saved.batch.relayId = 'created';
      saved.relayModel = model;
      saved.relayProtocol = 'openai-chat';
      saved.configured.relayProtocolOverride = saved.relayModelOverride = '';
      return json({ ok: true, relay: { id: 'created' }, syncState: 'applied', applied: ['dsh'] });
    });
    const el = id => page.locator('#' + id);
    const click = loc => width < 500 ? loc.tap() : loc.click();
    const search = el('drawerModelSearch'), list = el('drawerSourceModel'), sync = el('btnTplSave');
    const openAgent = async () => {
      await click(el('tabbtn-agents'));
      if (width < 500) await click(page.locator('[data-agent="dsh"]'));
    };
    const draft = async () => {
      assert.equal(await el('drawerRelaySelect').inputValue(), 'two');
      assert.equal(await el('drawerModelOverride').inputValue(), shared);
      assert.equal(await el('drawerProtocolSelect').inputValue(), 'openai-responses');
      assert.deepEqual(await list.evaluate(s => [s.selectedOptions[0]?.dataset.relay, s.value]), ['two', shared]);
      assert.ok(await el('draftNotice').isVisible());
      assert.ok((await el('agentModelChoice').textContent()).includes(shared));
    };
    const checkImpact = async (from, to) => {
      const panel = el('tplImpact');
      const matches = panel.locator('[data-impact-agent]');
      assert.equal(await matches.count(), 1);
      assert.equal(await matches.getAttribute('data-impact-agent'), 'dsh');
      const text = await matches.textContent();
      assert.ok(text.includes(from) && text.includes(to), 'preview must show saved origin and new destination');
      assert.ok(!text.includes(shared) && !text.includes('（two）') && !text.includes('Responses'));
      assert.match(await panel.textContent(), /原生账号/);
      assert.ok(await panel.evaluate(n => n.scrollWidth <= n.clientWidth && n.getBoundingClientRect().right <= innerWidth));
    };
    const openNew = async model => {
      await click(el('btnOpenRelayDrawer'));
      await el('tplName').fill('同名站');
      await el('tplUrl').fill('https://created.invalid');
      await el('tplKey').fill('fixture');
      await el('tplModelManual').fill(model);
    };
    const expectPost = (revision, model) => ({ applyOnCreate: true, model, protocol: 'auto',
      confirmedBatch: { revision, targets: [{ agent: 'dsh', model, protocol: 'openai-chat' }] } });
    await page.goto(origin);
    await click(page.locator('[data-agent="dsh"]'));
    await list.locator('option[data-relay="two"]').first().waitFor({ state: 'attached' });
    const traffic = [];
    const record = req => { const path = new URL(req.url()).pathname; if (path !== '/api/status') traffic.push(path); };
    page.on('request', record);
    await click(search);
    await search.fill('  GROUP/flash.V2+x:  ');
    assert.deepEqual(await list.locator('option[data-relay]').evaluateAll(opts => opts.map(o => [o.dataset.relay, o.value])),
      [['one', shared], ['two', shared]]);
    assert.equal(await el('drawerModelOverride').inputValue(), 'saved/original');
    await search.press('Enter');
    await list.press('End');
    await el('drawerProtocolSelect').selectOption('openai-responses');
    await search.fill('absent/');
    assert.ok(await list.isDisabled());
    await click(el('drawerModelClear'));
    await draft();
    await click(el('tabbtn-relays'));
    await openNew('new/target');
    await checkImpact('同名站（one） · saved/original · Anthropic', '新建） · new/target · Chat');
    await click(sync); // dismissed, no write
    assert.equal(dialogs.length, 1);
    assert.ok(dialogs[0].includes('saved/original') && !dialogs[0].includes(shared));
    assert.deepEqual(traffic, []);
    assert.equal(writes.length, 0);
    page.off('request', record);
    accept = true;
    await click(sync);
    await el('tplHint').filter({ hasText: '未创建' }).waitFor();
    await el('tplImpactTargets').filter({ hasText: 'saved/revised' }).waitFor();
    assert.deepEqual(writes, [expectPost('v1', 'new/target')]);
    assert.equal(sites.length, 2);
    await checkImpact('同名站（one） · saved/revised · Anthropic', '新建） · new/target · Chat');
    outcome = 'hold';
    await Promise.all([page.waitForRequest(r => r.method() === 'POST'), click(sync)]);
    assert.ok(await sync.isDisabled());
    await sync.dispatchEvent('click');
    await el('relayForm').dispatchEvent('submit');
    held.resolve();
    await el('relayDrawer').waitFor({ state: 'hidden' });
    await el('bindingSummary').filter({ hasText: 'new/target' }).waitFor({ state: 'attached' });
    assert.equal(dialogs.length, 3);
    assert.match(dialogs[2], /saved\/revised/);
    assert.deepEqual(writes, [expectPost('v1', 'new/target'), expectPost('v2', 'new/target')]);
    await openAgent();
    await draft();
    assert.match(await el('bindingSummary').textContent(), /Chat.*new\/target/);
    await click(el('tabbtn-relays'));
    await openNew('new/unconfirmed');
    await checkImpact('同名站（created） · new/target · Chat', '新建） · new/unconfirmed · Chat');
    outcome = 'timeout';
    await page.evaluate(() => { window.shortSave = true; });
    await click(sync);
    await el('relaySyncResult').filter({ hasText: /超时.*未知.*核对.*不要重复建站/ }).waitFor();
    timeout.resolve();
    await openAgent();
    await draft();
    await search.fill('group/FLASH');
    await draft();
    assert.deepEqual(writes.slice(2), [expectPost('v3', 'new/unconfirmed')]);
    assert.equal(dialogs.length, 4);
    assert.equal(sites.length, 3);
    assert.equal(errors, 0);
    assert.deepEqual(unexpected, []);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    console.log(`Joint ${width}px: filter+cancel I/O=0; stale=1 rejected; reconfirm=1 created; timeout=1 unknown; retries=0; saved=created draft=two; errors=0`);
  });
} finally { await browser.close(); }
