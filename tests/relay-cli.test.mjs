// ORCA_TEST_RELAY_CLI=1 node --test tests/relay-cli.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { applyClaudeModelOptions, buildClaudeRelayEnv, buildCodexCatalog, buildCodexConfigToml, parseModelsResponse } from '../app/console/lib/relay.mjs';
import { normalizeRelayEntry } from '../app/console/lib/settings.mjs';

const models = parseModelsResponse({ data: [
  { id: 'group/demo', display_name: '[Free] Demo', supported_reasoning_levels: [{ effort: 'low' }, 'high', 'high', 'invalid'], default_reasoning_level: 'high' },
  { id: 'other', reasoning: true },
] });
const relay = normalizeRelayEntry({ id: 'free', name: 'Free', model: 'group/demo', models, apiKey: 'fixture' });

test('reasoning is scoped to the current site and raw ID, with no inferred default', () => {
  const catalog = r => buildCodexCatalog({ relay: r, models: r.models }).models;
  const [demo, other] = catalog(relay);
  assert.deepEqual(demo.supported_reasoning_levels.map(v => v.effort), ['low', 'high']);
  assert.equal(demo.default_reasoning_level, 'high');
  assert.deepEqual(other.supported_reasoning_levels, []);
  assert.equal(other.default_reasoning_level, undefined);
  const second = normalizeRelayEntry({ models, codexOverrides: {
    'group/demo': { levels: ['minimal'], default: 'high' }, other: { levels: ['medium'], default: 'medium' },
  } });
  assert.equal(catalog(second)[0].default_reasoning_level, undefined);
  assert.deepEqual(catalog(second)[0].supported_reasoning_levels.map(v => v.effort), ['minimal']);
  assert.equal(catalog(second)[1].default_reasoning_level, 'medium');
  assert.equal(catalog(relay)[0].default_reasoning_level, 'high');
});

test('Claude refresh replaces only managed options, preserving raw IDs and unrelated preferences', () => {
  const user = { value: 'mine', label: 'Mine' };
  const initial = { theme: 'dark', additionalModelOptionsCache: [user] };
  const first = applyClaudeModelOptions(initial, { relay, models });
  assert.deepEqual(first.additionalModelOptionsCache.map(m => m.label), ['[Free] Demo', '[Free] other', 'Mine']);
  assert.equal(first.additionalModelOptionsCache[0].value, 'group/demo');
  assert.deepEqual(applyClaudeModelOptions(first, { relay, models }), first);
  const next = applyClaudeModelOptions(first, { relay: { name: 'B' }, models: [{ id: 'other' }] });
  assert.deepEqual(next.additionalModelOptionsCache.map(m => m.label), ['[B] other', 'Mine']);
  assert.deepEqual(applyClaudeModelOptions(next, null), initial);
});

test('real CLI discovery and outgoing requests against loopback only', { skip: process.env.ORCA_TEST_RELAY_CLI !== '1' }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-cli-'));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ url: req.url, headers: req.headers, body: body && JSON.parse(body) });
    if (req.url.startsWith('/v1/models')) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ id: 'claude-test', display_name: 'Unprefixed' }], has_more: false }));
    } else {
      res.writeHead(400);
      res.end('mock request captured');
    }
  });
  t.after(() => { server.close(); fs.rmSync(home, { recursive: true, force: true }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const root = 'http://127.0.0.1:' + server.address().port;
  const primary = { root, models, modelId: relay.model, relay: { ...relay, baseUrl: root },
    protocol: 'openai-responses', providerId: 'localtest', isPrimary: true };
  async function run(bin, args, env, input = '') {
    const child = spawn(bin, args, { cwd: home, timeout: 15000, env: { PATH: process.env.PATH, HOME: home, ...env } });
    let out = '';
    child.stdout.on('data', data => {
      out += data;
      if (bin === 'codex' && out.includes('"id":2,')) child.stdin.end();
    });
    child.stderr.resume();
    if (bin === 'codex' && input) child.stdin.write(input);
    else child.stdin.end(input);
    await new Promise((resolve, reject) => child.on('error', reject).on('close', resolve));
    return out;
  }
  fs.writeFileSync(home + '/models.json', JSON.stringify(buildCodexCatalog(primary)));
  fs.writeFileSync(home + '/config.toml', buildCodexConfigToml([primary], home + '/models.json'));
  const env = { CODEX_HOME: home, OPENAI_API_KEY: 'fixture' };
  const out = await run('codex', ['app-server'], env,
    '{"id":1,"method":"initialize","params":{"clientInfo":{"name":"fixture","version":"1"}}}\n{"id":2,"method":"model/list","params":{}}\n');
  const list = out.trim().split('\n').map(JSON.parse).find(m => m.id === 2).result.data;
  assert.deepEqual(list[0].supportedReasoningEfforts.map(m => m.reasoningEffort), ['low', 'high']);
  assert.equal(list[0].defaultReasoningEffort, 'high');
  assert.deepEqual(list[1].supportedReasoningEfforts, []);
  for (const [args, effort] of [[[], 'high'], [['-c', 'model_reasoning_effort="low"'], 'low'], [['-m', 'other'], undefined]]) {
    requests.length = 0;
    await run('codex', ['exec', '--skip-git-repo-check', ...args, 'fixture'], env);
    const req = requests.find(r => r.url === '/v1/responses');
    assert.equal(req.headers.authorization, 'Bearer fixture');
    assert.equal(req.body.model, effort ? relay.model : 'other');
    assert.equal(req.body.reasoning?.effort, effort);
  }
  requests.length = 0;
  const claude = buildClaudeRelayEnv(primary.relay);
  fs.writeFileSync(home + '/.claude.json', JSON.stringify(applyClaudeModelOptions({ hasCompletedOnboarding: true }, primary)));
  fs.mkdirSync(home + '/.claude/cache', { recursive: true });
  fs.writeFileSync(home + '/.claude/cache/gateway-models.json', JSON.stringify({
    baseUrl: root, fetchedAt: Date.now(), models: [{ id: 'claude-test', display_name: 'Unprefixed' }],
  }));
  for (let i = 0; i < 2; i++) {
    const response = await run('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'], claude,
      '{"type":"control_request","request_id":"test","request":{"subtype":"list_models"}}\n');
    const rows = response.trim().split('\n').map(JSON.parse).find(m => m.type === 'control_response').response.response.models;
    assert.ok(!rows.some(m => m.value === 'claude-test'));
    assert.equal(rows.find(m => m.value === relay.model)?.displayName, '[Free] Demo');
  }
  await run('claude', ['-p', '--model', relay.model, 'fixture'], claude);
  assert.ok(!requests.some(r => r.url.startsWith('/v1/models')));
  const message = requests.find(r => r.url.startsWith('/v1/messages') && r.body.model === relay.model);
  assert.equal(message.headers['x-api-key'], 'fixture');
});
