// Offline only: real console assets, no server, all network requests intercepted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AGENT_BY_ID } from '../app/console/lib/agents.mjs';
import { selectCompatibleRelays } from '../app/console/lib/relay.mjs';

const { chromium } = createRequire(join(process.cwd(), 'check.js'))('playwright');
const origin = 'https://impact.invalid';
const files = new URL('../app/console/public/', import.meta.url);
const index = (await readFile(new URL('index.html', files), 'utf8')).replaceAll('__BASE__', '');
const sites = ['one', 'two'].map(id => ({ id, name: '同名站', protocol: 'auto', auth: 'auto',
  model: 'alias', models: [{ id: 'alias', rawId: `${id}/raw` }, { id: 'extra', rawId: `${id}/extra` }],
  detectedProtocols: id === 'one' ? { 'openai-responses': { supported: false, status: 401 } } : {},
  baseUrl: `https://${id}.invalid`, configured: true, hasKey: true }));
const order = ['codex', 'claude', 'gemini', 'dsh', 'opencode', 'kilo'];
const agents = Object.fromEntries(order.map(id => {
  const a = AGENT_BY_ID[id];
  const relayId = id === 'codex' ? 'one' : 'two';
  return [id, { id, cmd: a.cmd, label: a.label, relayId, relayName: '同名站', relayModel: 'old/model',
    relayProtocol: a.defaultProtocol, supportedProtocols: a.protocols, defaultProtocol: a.defaultProtocol,
    compatibleRelayIds: ['one', 'two'], authMode: id === 'opencode' ? 'native' : 'relay',
    relayModelOverride: id === 'claude' ? 'kept/claude' : '',
    batch: { managed: id !== 'kilo', native: id === 'opencode', relayId, refresh: id === 'codex' },
    configured: { path: `/managed/${id}`, enabled: id !== 'dsh', env: {} }, installer: { installSource: 'managed' } }];
}));
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  for (const width of [1366, 390, 320]) await test(`Batch impact ${width}px`, async t => {
    const page = await browser.newPage({ viewport: { width, height: 820 }, hasTouch: width < 500 });
    t.after(() => page.close());
    page.setDefaultTimeout(5000);
    const writes = [], missed = [], errors = [], confirmations = [], scopes = [];
    let outcome = 'success';
    const release = Promise.withResolvers(), delayed = Promise.withResolvers();
    // Make only the existing save watchdog deterministic for the timeout case.
    await page.addInitScript(() => {
      const schedule = window.setTimeout.bind(window);
      window.setTimeout = (fn, ms, ...args) => schedule(fn, window.testTimeout && ms === 60000 ? 100 : ms, ...args);
    });
    let roster = { agents, order };
    page.on('pageerror', e => errors.push(e.name));
    let accept = false;
    page.on('dialog', async dialog => {
      confirmations.push(dialog.message());
      if (accept) await dialog.accept(); else await dialog.dismiss();
    });
    await page.route('**/*', route => {
      const req = route.request();
      const { origin: host, pathname: path } = new URL(req.url());
      const reply = json => route.fulfill({ json });
      if (host === origin && req.method() === 'GET') {
        if (path === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: index });
        if (/^\/(app\.js|auth-ux\.js|style\.css|agents\.png|icon\.png)$/.test(path)) {
          return route.fulfill({ path: new URL(path.slice(1), files).pathname });
        }
        if (path === '/api/auth/me') return reply({ authed: true, gateway: false });
        if (path === '/api/agents') return reply({ ...roster, batchRevision: 'snapshot' });
        if (path === '/api/relays') return reply({ relays: sites, defaultRelayId: 'one' });
        if (path === '/api/agents/managed-accounts') return reply({ ok: true, accounts: [] });
        if (['/api/status', '/api/orca/update/status', '/api/settings'].includes(path)) return reply({ running: false, access: {}, env: {} });
      }
      if (host === origin && ['POST', 'PUT'].includes(req.method()) && /^\/api\/relays(?:\/(one|two|created)(?:\/apply)?)?$/.test(path)) {
        const { model, protocol, reapplyBound, agent, applyAll } = req.postDataJSON();
        writes.push([req.method(), path, model, protocol, reapplyBound, agent, applyAll]);
        const { applyOnCreate, confirmedBatch } = req.postDataJSON();
        if (applyOnCreate !== undefined || confirmedBatch !== undefined) scopes.push([applyOnCreate, confirmedBatch]);
        if (outcome === 'hold') return release.promise.then(() => reply({ ok: true, relay: { id: 'created' }, syncState: 'applied', applied: ['codex', 'claude'] }));
        if (outcome === 'reject') return route.fulfill({ status: 500, json: { ok: false, code: 'CREATE_FAILED', msg: '创建失败，未应用到 Agent。' } });
        if (outcome === 'stale') return route.fulfill({ status: 409, json: { ok: false, code: 'STALE_BATCH', msg: '预览已变化，未创建站点。请刷新。' } });
        if (outcome === 'lost') return route.abort();
        if (outcome === 'timeout') return delayed.promise.then(() => route.abort());
        if (outcome === 'partial') return reply({ ok: true, relay: { id: 'created' }, syncState: 'partial', applied: ['codex'], failed: ['claude'], msg: '中转站已创建，已应用 1/2。未完成：claude。不要重复建站。' });
        return reply({ ok: true, relay: { id: 'created' }, msg: '已保存' });
      }
      missed.push(host === origin ? path : 'external');
      return route.abort();
    });
    const el = id => page.locator('#' + id);
    const click = loc => width < 500 ? loc.tap() : loc.click();
    const edit = id => click(page.locator(`[data-relay-id="${id}"][data-relay-act="edit"]`));
    const sync = el('btnTplSave'), panel = el('tplImpact'), model = el('tplModelManual');
    const protocol = el('tplProtocol');
    const hits = () => panel.locator('[data-impact-agent]').evaluateAll(nodes => nodes.map(n => n.dataset.impactAgent));
    const row = id => panel.locator(`[data-impact-agent="${id}"]`);
    const closed = () => el('relayDrawer').waitFor({ state: 'hidden' });
    await page.goto(origin);
    await click(page.locator('[data-agent="codex"]'));
    await el('drawerModelOverride').fill('unsaved/agent');
    await click(el('tabbtn-relays'));
    await edit('two');
    assert.ok(await panel.isVisible(), 'missing pre-write batch impact');
    assert.match(await panel.textContent(), /同名站.*two/);
    assert.match(await row('claude').textContent(), /kept\/claude/);
    assert.match(await row('codex').textContent(), /one.*one\/raw/); // secondary refresh, not a rebind
    await click(el('relayDrawerCancel'));
    await edit('one');
    assert.deepEqual(await hits(), ['codex']);
    assert.match(await row('codex').textContent(), /one\/raw/);
    await click(el('relayDrawerCancel'));
    await click(el('btnOpenRelayDrawer'));
    await el('tplUrl').fill('https://created.invalid');
    await el('tplName').fill('同名站');
    await el('tplKey').fill('fixture');
    // Count DOM access, without ever copying a value to the test log.
    await page.evaluate(() => {
      const input = document.getElementById('tplKey');
      const value = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      window.impactKeyReads = window.impactKeyWrites = 0;
      Object.defineProperty(input, 'value', { configurable: true,
        get() { window.impactKeyReads++; return value.get.call(this); },
        set(v) { window.impactKeyWrites++; value.set.call(this, v); } });
    });
    const traffic = [];
    const watch = req => { if (new URL(req.url()).pathname !== '/api/status') traffic.push(req.method()); };
    page.on('request', watch);
    await model.fill('draft/v1');
    assert.match(await panel.textContent(), /新建/);
    for (const p of ['openai-chat', 'anthropic-messages', 'gemini', 'auto']) {
      await protocol.selectOption(p);
      const expected = ['codex', 'claude', 'gemini'].filter(id => !!selectCompatibleRelays(AGENT_BY_ID[id],
        [{ id: 'created', baseUrl: 'https://created.invalid', apiKey: 'fixture', protocol: p, model: 'draft/v1' }], 'created').primary);
      assert.deepEqual(await hits(), expected);
      assert.equal(await sync.isDisabled(), !expected.length);
      if (!expected.length) {
        assert.match(await panel.textContent(), /0 .*仅保存/);
        assert.ok(await el('btnTplSaveOnly').isEnabled());
      }
    }
    for (const reason of ['停用', '原生账号', '非托管', '原生目录']) assert.ok((await panel.textContent()).includes(reason));
    await click(el('tplImpactSkipped').locator('summary'));
    assert.ok(await el('tplImpactSkipped').locator('ul').isVisible());
    await model.fill('Team/revised+1');
    assert.deepEqual(await hits(), ['codex', 'claude']);
    assert.match(await row('codex').textContent(), /old\/model.*Team\/revised\+1.*Responses/);
    assert.doesNotMatch(await panel.textContent(), /unsaved\/agent|draft\/v1/);
    await panel.scrollIntoViewIfNeeded();
    assert.ok(await panel.evaluate(n => n.scrollWidth <= n.clientWidth && n.getBoundingClientRect().right <= innerWidth));
    assert.ok((await sync.boundingBox()).height >= 44);
    await click(sync); // dismiss
    assert.equal(confirmations.length, 1);
    assert.match(confirmations[0], /2 个 Agent/);
    for (const part of ['同名站', 'Team/revised+1', 'Codex', 'Claude Code', '跳过']) assert.ok(confirmations[0].includes(part));
    assert.deepEqual(writes, []);
    assert.deepEqual(traffic, []);
    page.off('request', watch);
    assert.deepEqual(await page.evaluate(() => {
      delete document.getElementById('tplKey').value;
      return [window.impactKeyReads, window.impactKeyWrites];
    }), [0, 0]);
    accept = true;
    outcome = 'hold';
    await Promise.all([page.waitForRequest(r => r.method() === 'POST'), click(sync)]);
    assert.ok(await sync.isDisabled());
    // Simulate an already queued second activation while the first response is held.
    await sync.dispatchEvent('click');
    await el('relayForm').dispatchEvent('submit');
    release.resolve();
    await closed();
    outcome = 'success';
    console.log(`Create ${width}px: writes=${writes.length}, create=${writes.filter(w => w[1] === '/api/relays').length}, applyPOST=${writes.filter(w => w[1].endsWith('/apply')).length}`);
    assert.equal(writes.length, 1, 'one confirmed create must issue exactly one write');
    assert.deepEqual(writes[0], ['POST', '/api/relays', 'Team/revised+1', 'auto', undefined, undefined, undefined]);
    assert.deepEqual(scopes, [[true, { revision: 'snapshot', targets: [
      { agent: 'codex', protocol: 'openai-responses', model: 'Team/revised+1' },
      { agent: 'claude', protocol: 'anthropic-messages', model: 'Team/revised+1' },
    ] }]]);
    await edit('one');
    await el('tplModel').selectOption('extra');
    assert.match(await row('codex').textContent(), /one\/extra/);
    await el('tplModel').selectOption('alias');
    assert.match(await row('codex').textContent(), /one\/raw/);
    assert.equal(writes.length, 1);
    await protocol.selectOption('anthropic-messages');
    assert.ok(await sync.isDisabled());
    await click(el('btnTplSaveOnly'));
    await closed();
    assert.equal(confirmations.length, 2);
    assert.deepEqual(writes[1], ['PUT', '/api/relays/one', 'alias', 'anthropic-messages', false, undefined, undefined]);
    await edit('two');
    await click(sync);
    await closed();
    assert.equal(confirmations.length, 3);
    assert.match(confirmations[2], /two/);
    assert.deepEqual(writes[2], ['PUT', '/api/relays/two', 'alias', 'auto', true, undefined, undefined]);
    assert.equal(writes.length, 3);
    await click(el('btnOpenRelayDrawer'));
    await el('tplUrl').fill('https://saved-only.invalid');
    await el('tplKey').fill('fixture');
    await protocol.selectOption('openai-chat');
    await model.fill('new/only');
    assert.ok(await sync.isDisabled());
    await model.press('Enter');
    await closed();
    assert.equal(confirmations.length, 3);
    assert.deepEqual(writes.slice(3), [['POST', '/api/relays', 'new/only', 'openai-chat', undefined, undefined, undefined]]);
    assert.equal(scopes.length, 1); // No create-and-apply fields in either PUT or save-only.
    for (outcome of ['reject', 'stale', 'partial', 'lost', 'timeout']) {
      const before = writes.length;
      await click(el('btnOpenRelayDrawer'));
      await el('tplUrl').fill(`https://${outcome}.invalid`);
      await el('tplKey').fill('fixture');
      if (outcome !== 'partial') await protocol.selectOption('openai-responses');
      await model.fill('group/raw');
      await page.evaluate(timeout => { window.testTimeout = timeout; }, outcome === 'timeout');
      await click(sync);
      if (outcome === 'reject' || outcome === 'stale') {
        await el('tplHint').filter({ hasText: outcome === 'reject' ? '创建失败' : '未创建' }).waitFor();
        assert.equal(await model.inputValue(), 'group/raw');
        await click(el('relayDrawerCancel'));
      } else {
        await closed();
        if (outcome === 'timeout') delayed.resolve();
        const note = await el('relaySyncResult').textContent();
        assert.match(note, outcome === 'partial' ? /已创建.*1\/2.*claude/ : /创建结果未知.*核对.*不要重复建站/);
        if (outcome === 'timeout') assert.match(note, /超时/);
      }
      assert.deepEqual(writes.slice(before).map(w => w.slice(0, 2)), [['POST', '/api/relays']]);
      assert.equal(scopes.at(-1)[1].targets.length, outcome === 'partial' ? 2 : 1);
    }
    await page.evaluate(() => { window.testTimeout = false; });
    assert.equal(scopes.length, 6);
    assert.equal(writes.length, 9);
    await click(el('tabbtn-agents'));
    if (width < 500) await click(page.locator('[data-agent="codex"]'));
    assert.equal(await el('drawerModelOverride').inputValue(), 'unsaved/agent');
    if (width === 1366) {
      // Compare every registered adapter against the real pure selection function, not the UI's labels.
      const all = Object.values(AGENT_BY_ID);
      roster = { order: all.map(a => a.id), agents: Object.fromEntries(all.map(a => [a.id, {
        ...agents.codex, id: a.id, cmd: a.cmd, label: a.label, supportedProtocols: a.protocols, defaultProtocol: a.defaultProtocol,
      }])) };
      await page.goto(origin);
      await page.locator('[data-agent="codex"]').waitFor({ state: 'attached' });
      await click(el('tabbtn-relays'));
      await click(el('btnOpenRelayDrawer'));
      await model.fill('group/m');
      for (const p of ['auto', 'gemini', 'openai-chat', 'openai-responses', 'anthropic-messages']) {
        await protocol.selectOption(p);
        const target = { id: 'new', baseUrl: 'https://new.invalid', apiKey: 'fixture', protocol: p, model: 'group/m' };
        const expected = all.filter(a => selectCompatibleRelays(a, [target], target.id).primary).map(a => a.id);
        assert.deepEqual(await hits(), expected);
      }
      assert.equal(writes.length, 9);
      console.log(`Adapter match: ${all.length} agents x 5 protocol choices`);
    }
    assert.deepEqual(missed, []);
    assert.deepEqual(errors, []);
    console.log(`Impact ${width}px: 0/1/many, preview I/O 0, cancel 0, single write, double activation guarded, edit/save only 1, new/save only 1, sync 1, reject/stale/partial/lost/timeout 1 each, draft intact`);
  });
} finally { await browser.close(); }
