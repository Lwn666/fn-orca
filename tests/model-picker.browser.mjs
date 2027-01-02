import assert from 'node:assert/strict';

// A separate page uses the console test's offline router for static files and ordinary status reads.
export async function checkModelPicker(page, origin, agent, relay, width) {
  const raw = 'Lab/team/Model.v2+X:fast';
  const shared = { id: 'alias-only', rawId: raw, name: '同名模型' };
  const native = 'models/Flash-2';
  const sites = [
    { ...relay, models: [shared, { id: 'alpha-only' }, ...Array.from({ length: 120 }, (_, i) => ({ id: `batch/${i}` }))] },
    { ...relay, id: 'mirror', name: '镜像站', isDefault: false, models: [shared, { id: 'other' }],
      geminiDiscovery: { models: [{ id: 'flash', rawId: native }] } },
    { ...relay, id: 'excluded', name: '不兼容', isDefault: false, models: [shared] },
  ];
  const codex = { ...agent, authMode: 'relay', compatibleRelayIds: ['alpha', 'mirror'],
    relayId: 'alpha', relayModelOverride: 'alpha-only' };
  const gemini = { ...agent, id: 'gemini', label: 'Gemini', cmd: 'gemini', authMode: 'relay',
    supportedProtocols: ['gemini'], compatibleRelayIds: ['mirror'], relayId: 'mirror', relayModelOverride: native };
  const applies = [], unexpected = [];
  let errors = 0;
  page.on('pageerror', () => errors++);
  await page.route(`${origin}/api/**`, route => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    const reply = json => route.fulfill({ json });
    if (req.method() === 'GET') {
      if (path === '/api/relays') return reply({ defaultRelayId: 'alpha', relays: sites });
      if (path === '/api/agents') return reply({ order: ['codex', 'gemini'], agents: { codex, gemini } });
      if (path === '/api/agents/gemini/auth-status') return reply({ ok: true });
      return route.fallback();
    }
    const match = path.match(/^\/api\/relays\/(alpha|mirror)\/apply$/);
    if (match && req.method() === 'POST') {
      const body = req.postDataJSON();
      applies.push([match[1], body]);
      Object.assign(codex, { relayId: match[1], relayModelOverride: body.model });
      return reply({ ok: true, applied: ['codex'] });
    }
    unexpected.push(path);
    return route.abort();
  });
  const el = id => page.locator('#' + id);
  const tap = loc => width < 500 ? loc.tap() : loc.click();
  const input = el('drawerModelSearch'), clear = el('drawerModelClear'), list = el('drawerSourceModel');
  const site = el('drawerRelaySelect'), override = el('drawerModelOverride'), apply = el('drawerApplyTemplateBtn');
  const choice = () => list.evaluate(s => [s.selectedOptions[0]?.dataset.relay, s.value]);
  const draft = async () => [await site.inputValue(), await override.inputValue(), await el('drawerProtocolSelect').inputValue()];
  const switchTo = async id => {
    if (width < 500) await tap(el('agentBack'));
    await tap(page.locator(`[data-agent="${id}"]`));
    assert.equal(await input.inputValue(), '');
  };
  await page.goto(origin);
  await tap(page.locator('[data-agent="codex"]'));
  await list.locator('option[data-relay="mirror"]').first().waitFor({ state: 'attached' });
  assert.ok(await input.isVisible(), 'missing local raw ID search');
  assert.deepEqual(await choice(), ['alpha', 'alpha-only']);
  const initial = await draft();
  const requests = [];
  const watch = req => {
    const path = new URL(req.url()).pathname;
    if (path.startsWith('/api/') && path !== '/api/status') requests.push(path);
  };
  page.on('request', watch);
  await tap(input);
  await input.fill('alias-only');
  assert.ok(await list.isDisabled());
  assert.match(await el('drawerModelCount').textContent(), /无匹配/);
  await input.press('Enter');
  assert.deepEqual(await draft(), initial);
  await input.press('Escape');
  assert.equal(await input.inputValue(), '');
  assert.deepEqual(await choice(), ['alpha', 'alpha-only']);
  assert.ok(await el('draftNotice').isHidden());
  await input.fill('  TEAM/model.V2+x:  ');
  assert.deepEqual(await list.locator('option[data-relay]').evaluateAll(options =>
    options.map(o => [o.dataset.relay, o.value])), [['alpha', raw], ['mirror', raw]]);
  assert.deepEqual(await draft(), initial);
  assert.equal(await list.inputValue(), ''); // Filtering the old selection out must not choose the first match.
  await input.press('Enter');
  assert.ok(await list.evaluate(s => s === document.activeElement));
  await list.press('End');
  assert.deepEqual(await draft(), ['mirror', raw, 'auto']);
  await input.fill('no/matches');
  await tap(clear);
  assert.deepEqual(await choice(), ['mirror', raw]);
  assert.match(await el('agentModelChoice').textContent(), /镜像站.*Lab\/team/);
  assert.deepEqual(requests, []);
  page.off('request', watch);
  await input.fill('batch/');
  assert.equal(await list.locator('option[data-relay]').count(), 120);
  await switchTo('gemini');
  assert.deepEqual(await choice(), ['mirror', native]);
  await input.fill('team/');
  assert.ok(await list.isDisabled());
  await input.fill('models/FLASH');
  assert.deepEqual(await choice(), ['mirror', native]);
  await switchTo('codex');
  assert.deepEqual(await choice(), ['mirror', raw]);
  await input.fill('batch/');
  await site.selectOption('alpha');
  assert.equal(await input.inputValue(), '');
  assert.equal(await override.inputValue(), '');
  await override.fill('manual/id');
  await input.fill('team/');
  assert.deepEqual(await draft(), ['alpha', 'manual/id', 'auto']);
  await el('drawerProtocolSelect').selectOption('openai-responses');
  const pick = async index => {
    if (width < 500) { await tap(list); await page.keyboard.press('Escape'); }
    await list.selectOption({ index });
  };
  await pick(1);
  assert.deepEqual(await draft(), ['alpha', raw, 'openai-responses']);
  assert.deepEqual(applies, []);
  page.once('dialog', d => d.dismiss());
  await tap(apply);
  assert.deepEqual(applies, []);
  for (const [i, id] of ['alpha', 'mirror'].entries()) {
    if (i) await pick(2);
    assert.deepEqual(await choice(), [id, raw]);
    page.once('dialog', d => d.accept());
    await tap(apply);
    await page.waitForFunction(() => document.getElementById('drawerApplyTemplateBtn').getAttribute('aria-busy') !== 'true');
    assert.deepEqual(applies[i], [id, { agent: 'codex', model: raw, protocol: i ? 'auto' : 'openai-responses' }]);
    assert.deepEqual(await choice(), [id, raw]);
  }
  assert.equal(applies.length, 2);
  assert.deepEqual(unexpected, []);
  assert.equal(errors, 0);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  for (const control of [input, clear, list]) {
    const box = await control.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= width && box.height >= 44);
  }
  console.log(`Picker ${width}px: 2 distinct routes, ${requests.length} filter requests, ${errors} page errors`);
}
