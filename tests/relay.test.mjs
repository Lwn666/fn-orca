import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-relay-test-'));
process.env.TRIM_PKGVAR = tmpDir;

const {
  isValidRelayId,
  normalizeRelaysState, normalizeDetectedProtocols,
  migrateLegacySettingsFile,
} = await import('../app/console/lib/settings.mjs');
const {
  AGENT_BY_ID,
  PROTOCOL_OPENAI_RESPONSES,
  PROTOCOL_OPENAI_CHAT,
  PROTOCOL_ANTHROPIC_MESSAGES,
  resolveAgentProtocol,
} = await import('../app/console/lib/agents.mjs');
const {
  redactSecrets,
  maskProxyUrl,
  isMaskedProxyUrl,
  relayPublicView,
  authModeOrder,
  parseModelsResponse,
  classifyProbeResponse,
  buildClaudeRelayEnv,
  buildGenericRelayEnv,
  selectCompatibleRelays,
  buildDshPatchYaml,
  mergeDshCredentialsYaml,
  buildCodexConfigToml,
  buildOpencodeConfigObj,
  buildCodebuddyRelayEnv,
  buildPiRelayEnv,
  buildPiProviderConfig,
  applyPiModelsConfig,
  removePiRelayConfig,
  applyPiSettingsConfig,
  removePiSettingsConfig,
  parseRelayMetaFromText,
  sanitizeErrorText,
  applyProxyEnv,
  hasRelayEnv,
  resolveAgentModelTestTarget,
  classifyModelTestResponse,
} = await import('../app/console/lib/relay.mjs');

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('isValidRelayId rejects prototype keys and invalid chars', () => {
  assert.equal(isValidRelayId('default'), true);
  assert.equal(isValidRelayId('relay_east-1'), true);
  assert.equal(isValidRelayId('__proto__'), false);
  assert.equal(isValidRelayId('constructor'), false);
  assert.equal(isValidRelayId('prototype'), false);
  assert.equal(isValidRelayId('../etc'), false);
  assert.equal(isValidRelayId('a b'), false);
});

test('migrateLegacySettingsFile migrates single cfg.relay idempotently with 0600 backup', () => {
  const cfgFile = path.join(tmpDir, 'legacy-settings.json');
  const bakFile = path.join(tmpDir, 'legacy-settings.json.pre-multirelay.bak');
  const legacy = {
    relay: {
      baseUrl: 'https://old.example.com/v1',
      apiKey: 'sk-legacy-1234567890abcdef',
      auth: 'bearer',
      model: 'claude-sonnet-4',
      models: [{ id: 'claude-sonnet-4', rawId: 'claude-sonnet-4', name: 'Claude Sonnet 4' }],
    },
    agents: {
      claude: { enabled: true, path: '/bin/claude', env: { ANTHROPIC_BASE_URL: 'https://old.example.com' } },
      gemini: { enabled: true, path: '/bin/gemini', env: { FOO: 'bar' } },
    },
  };
  fs.writeFileSync(cfgFile, JSON.stringify(legacy, null, 2), { mode: 0o644 });

  const first = migrateLegacySettingsFile(cfgFile, bakFile);
  assert.equal(first.migrated, true);
  assert.equal(first.migrationSource, 'relay');
  assert.equal(first.settings.relays.length, 1);
  assert.equal(first.settings.defaultRelayId, 'default');
  assert.equal(first.settings.relays[0].baseUrl, 'https://old.example.com');
  assert.equal(first.settings.agents.claude.relayId, 'default');
  assert.equal(first.settings.agents.gemini.relayId, undefined);
  assert.equal(fs.existsSync(bakFile), true);
  assert.equal(fs.statSync(bakFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(cfgFile).mode & 0o777, 0o600);
  assert.ok(fs.readFileSync(bakFile, 'utf8').includes('"relay":'));

  // Re-running is idempotent
  const second = migrateLegacySettingsFile(cfgFile, bakFile);
  assert.equal(second.migrated, false);
  assert.equal(second.settings.relays.length, 1);
});

test('normalizeRelaysState migrates legacy claude env when no relay object exists', () => {
  const res = normalizeRelaysState({
    agents: {
      claude: {
        env: {
          ANTHROPIC_BASE_URL: 'https://claude-gw.example.com',
          ANTHROPIC_AUTH_TOKEN: 'sk-bearer-token',
          ANTHROPIC_MODEL: 'claude-opus-4',
        },
      },
    },
  });
  assert.equal(res.migrated, true);
  assert.equal(res.migrationSource, 'claude-env');
  assert.equal(res.relays[0].auth, 'bearer');
  assert.equal(res.relays[0].resolvedAuth, 'bearer');
  assert.equal(res.relays[0].model, 'claude-opus-4');
});

test('REGISTRY protocol metadata and resolveAgentProtocol handle compatibility accurately', () => {
  assert.deepEqual(AGENT_BY_ID.claude.protocols, [PROTOCOL_ANTHROPIC_MESSAGES]);
  assert.equal(AGENT_BY_ID.codex.defaultProtocol, PROTOCOL_OPENAI_RESPONSES);
  assert.equal(AGENT_BY_ID.dsh.multiProvider, true);
  assert.equal(AGENT_BY_ID.opencode.multiProvider, true);
  assert.equal(AGENT_BY_ID.codex.multiProvider, true);

  // Explicit incompatible protocol skips claude
  const skipClaude = resolveAgentProtocol(AGENT_BY_ID.claude, { name: 'R1', protocol: PROTOCOL_OPENAI_RESPONSES });
  assert.equal(skipClaude.ok, false);
  assert.match(skipClaude.reason, /anthropic-messages/);

  // Auto with detected protocols picks responses for codex and chat/responses for dsh
  const relayBoth = {
    name: 'Dual',
    protocol: 'auto',
    detectedProtocols: {
      [PROTOCOL_OPENAI_RESPONSES]: { supported: true },
      [PROTOCOL_OPENAI_CHAT]: { supported: true },
      [PROTOCOL_ANTHROPIC_MESSAGES]: { supported: false },
    },
  };
  assert.equal(resolveAgentProtocol(AGENT_BY_ID.codex, relayBoth).protocol, PROTOCOL_OPENAI_RESPONSES);
  assert.equal(resolveAgentProtocol(AGENT_BY_ID.claude, relayBoth).ok, false);
  assert.equal(resolveAgentProtocol(AGENT_BY_ID.codex, relayBoth, PROTOCOL_OPENAI_CHAT).ok, false);
});

test('redactSecrets masks ORCA_RELAY_KEY_* and ORCA_GATEWAY_API_KEY', () => {
  const out = redactSecrets(
    'ORCA_GATEWAY_API_KEY=secret1 ORCA_RELAY_KEY_OPENAI_MAIN="secret2" Authorization: Bearer tok123 x-api-key: key456 sk-1234567890abcdef1234',
  );
  assert.ok(!out.includes('secret1'));
  assert.ok(!out.includes('secret2'));
  assert.ok(!out.includes('tok123'));
  assert.ok(!out.includes('key456'));
  assert.ok(!out.includes('sk-1234567890abcdef1234'));
  assert.ok(out.includes('ORCA_RELAY_KEY_OPENAI_MAIN=[已脱敏]'));
});

test('authModeOrder and parseModelsResponse handle edge cases', () => {
  assert.deepEqual(authModeOrder('auto', PROTOCOL_ANTHROPIC_MESSAGES), ['x-api-key', 'bearer']);
  assert.deepEqual(authModeOrder('auto', PROTOCOL_OPENAI_RESPONSES), ['bearer', 'x-api-key']);
  assert.deepEqual(authModeOrder('bearer', PROTOCOL_ANTHROPIC_MESSAGES), ['bearer']);

  // Colliding group/model names keep rawId instead of silently dropping one
  const models = parseModelsResponse({
    data: [
      { id: 'groupA/gpt-5', display_name: 'GPT-5 A' },
      { id: 'groupB/gpt-5', display_name: 'GPT-5 B' },
      { id: 'org/claude-sonnet-4', context_window: 200000, max_output_tokens: 16384 },
    ],
  });
  assert.equal(models.length, 3);
  assert.ok(models.some((m) => m.id === 'groupA/gpt-5'));
  assert.ok(models.some((m) => m.id === 'groupB/gpt-5'));
  assert.ok(models.some((m) => m.id === 'claude-sonnet-4' && m.contextWindow === 200000 && m.maxOutputTokens === 16384));
});

test('protocol probes require the matching response envelope and preserve unknown results', () => {
  const fixtures = {
    [PROTOCOL_OPENAI_RESPONSES]: { output: [{ type: 'message', content: [{ type: 'output_text', text: 'pong' }] }] },
    [PROTOCOL_OPENAI_CHAT]: { choices: [{ message: { role: 'assistant', content: 'pong' } }] },
    [PROTOCOL_ANTHROPIC_MESSAGES]: { type: 'message', role: 'assistant', content: [{ type: 'text', text: 'pong' }] },
  };
  for (const protocol of Object.keys(fixtures)) {
    const probe = (status, body) => classifyProbeResponse(protocol, { ok: true, status, body });
    for (const [other, payload] of Object.entries(fixtures)) {
      assert.equal(probe(200, JSON.stringify(payload)).supported, other === protocol ? true : null);
    }
    for (const body of ['<html>login</html>', '{}', 'null', '{"choices":[null]}', '{"output":[]}', '{"error":"failed"}']) {
      assert.equal(probe(200, body).supported, null);
    }
    for (const [status, body] of [[400, 'max_tokens is not supported'], [404, 'model_not_found'],
      [400, 'model not found'], [422, 'model does not support tools'], [429, 'rate limit'], [503, 'unavailable']]) {
      const result = probe(status, body);
      assert.equal(result.supported, null);
      assert.equal(normalizeDetectedProtocols({ [protocol]: result })[protocol].supported, null);
    }
    assert.equal(classifyProbeResponse(protocol, { ok: false }).supported, null);
    assert.equal(probe(401, 'unauthorized').authError, true);
    assert.equal(probe(403, 'forbidden').supported, null);
    assert.equal(probe(404, 'Not Found').supported, false);
    assert.equal(probe(400, 'unknown endpoint /v1/chat/completions').supported, false);
  }
});

test('auto prefers confirmed protocols, falls back on unknown and preserves old boolean records', () => {
  const resolve = (responses, chat) => resolveAgentProtocol({ ...AGENT_BY_ID.dsh, protocols: [PROTOCOL_OPENAI_RESPONSES, PROTOCOL_OPENAI_CHAT] }, {
    protocol: 'auto', detectedProtocols: normalizeDetectedProtocols({
      [PROTOCOL_OPENAI_RESPONSES]: responses, [PROTOCOL_OPENAI_CHAT]: chat,
    }),
  });
  for (const legacy of [{ supported: true, partial: true }, { supported: false, authError: true },
    { supported: false, status: 503 }, { supported: false, status: 400, reason: 'model not found' },
    { supported: false, status: 0, reason: 'timeout' }, { supported: null }]) {
    assert.equal(resolve(legacy, { supported: true }).protocol, PROTOCOL_OPENAI_CHAT);
    const fallback = resolve(legacy, { supported: false });
    assert.equal(fallback.protocol, PROTOCOL_OPENAI_RESPONSES);
    assert.equal(fallback.source, 'default-unchecked');
  }
  assert.equal(resolve({ supported: false }, { supported: false }).ok, false);
  assert.equal(resolve({ supported: true }, { supported: true }).source, 'detected');
});

test('buildClaudeRelayEnv fixes auth=auto with resolvedAuth=bearer', () => {
  const env = buildClaudeRelayEnv({
    baseUrl: 'https://claude.example.com/v1',
    apiKey: 'sk-auto-bearer',
    auth: 'auto',
    resolvedAuth: 'bearer',
    model: 'claude-sonnet-4',
    models: [{ id: 'claude-sonnet-4', rawId: 'claude-sonnet-4', name: 'Claude Sonnet 4', contextWindow: 200000, maxOutputTokens: 8192 }],
  }, { ANTHROPIC_API_KEY: 'old-key', ORCA_RELAY_KEY_STALE: 'stale', CUSTOM_KEEP: 'ok' });

  assert.equal(env.ANTHROPIC_BASE_URL, 'https://claude.example.com');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'sk-auto-bearer');
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.ORCA_RELAY_KEY_STALE, undefined);
  assert.equal(env.CUSTOM_KEEP, 'ok');
  assert.equal(env.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '200000');

  const gEnv = buildGenericRelayEnv({
    baseUrl: 'https://openai.example.com',
    apiKey: 'sk-oai',
    auth: 'bearer',
    protocol: PROTOCOL_OPENAI_RESPONSES,
    model: 'gpt-5',
  }, { CLAUDE_CODE_MAX_CONTEXT_TOKENS: '200000', ANTHROPIC_API_KEY: 'old' }, PROTOCOL_OPENAI_RESPONSES);
  assert.equal(gEnv.OPENAI_BASE_URL, 'https://openai.example.com/v1');
  assert.equal(gEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined);
  assert.equal(gEnv.ANTHROPIC_API_KEY, undefined);
});

test('multi-provider builders emit expected dsh, codex, and opencode configs', () => {
  const relays = [
    {
      id: 'main-oai',
      name: 'Main OpenAI',
      baseUrl: 'https://oai.example.com',
      apiKey: 'sk-main-oai',
      auth: 'bearer',
      protocol: PROTOCOL_OPENAI_RESPONSES,
      model: 'gpt-5',
      models: [{ id: 'gpt-5', rawId: 'gpt-5', name: 'GPT-5', contextWindow: 400000, maxOutputTokens: 32000 }],
    },
    {
      id: 'anth-gw',
      name: 'Anthropic GW',
      baseUrl: 'https://anth.example.com',
      apiKey: 'sk-anth-gw',
      auth: 'x-api-key',
      protocol: PROTOCOL_ANTHROPIC_MESSAGES,
      model: 'claude-sonnet-4',
      models: [{ id: 'claude-sonnet-4', rawId: 'claude-sonnet-4', name: 'Claude Sonnet 4', contextWindow: 200000, maxOutputTokens: 16000 }],
    },
    {
      id: 'chat-gw',
      name: 'Chat GW',
      baseUrl: 'https://chat.example.com',
      apiKey: 'sk-chat-gw',
      auth: 'bearer',
      protocol: PROTOCOL_OPENAI_CHAT,
      model: 'deepseek-chat',
      models: [{ id: 'deepseek-chat', rawId: 'deepseek-chat', name: 'DeepSeek Chat', contextWindow: 128000, maxOutputTokens: 8192 }],
    },
  ];

  // dsh gets all 3 providers with distinct api & baseURL conventions
  const dshSel = selectCompatibleRelays(AGENT_BY_ID.dsh, relays, 'main-oai');
  assert.equal(dshSel.entries.length, 3);
  const dshYaml = buildDshPatchYaml(dshSel.entries);
  assert.ok(dshYaml.includes('api: openai-responses'));
  assert.ok(dshYaml.includes('baseURL: "https://oai.example.com/v1"'));
  assert.ok(dshYaml.includes('api: anthropic-messages'));
  assert.ok(dshYaml.includes('baseURL: "https://anth.example.com"'));
  assert.ok(dshYaml.includes('api: openai-completions'));
  assert.ok(dshYaml.includes('orca-relay-anth-gw:'));
  assert.ok(dshYaml.includes('apiKeyEnv: ORCA_RELAY_KEY_ANTH_GW'));
  assert.ok(dshYaml.includes('orca-relay-chat-gw:'));
  assert.deepEqual(parseRelayMetaFromText(dshYaml), {
    relayId: 'main-oai',
    protocol: PROTOCOL_OPENAI_RESPONSES,
    providersCount: 3,
  });

  // mergeDshCredentialsYaml preserves custom ref, drops stale ORCA_RELAY_KEY_*
  const merged = mergeDshCredentialsYaml(
    'version: 1\nrefs:\n  USER_CUSTOM_KEY: "keep"\n  ORCA_RELAY_KEY_DELETED: "old"\n  ORCA_GATEWAY_API_KEY: "old-gw"\n',
    { ORCA_GATEWAY_API_KEY: 'new-gw', ORCA_RELAY_KEY_ANTH_GW: 'new-anth' },
  );
  assert.ok(merged.includes('USER_CUSTOM_KEY: "keep"'));
  assert.ok(!merged.includes('ORCA_RELAY_KEY_DELETED'));
  assert.ok(!merged.includes('old-gw'));
  assert.ok(merged.includes('ORCA_GATEWAY_API_KEY: "new-gw"'));
  assert.ok(merged.includes('ORCA_RELAY_KEY_ANTH_GW: "new-anth"'));

  // Codex 0.180 rejects the entire config when any provider uses chat.
  const codexSel = selectCompatibleRelays(AGENT_BY_ID.codex, relays, 'main-oai');
  assert.equal(codexSel.entries.length, 1);
  const toml = buildCodexConfigToml(codexSel.entries);
  assert.ok(toml.includes('model_provider = "orca-gateway"'));
  assert.ok(toml.includes('wire_api = "responses"'));
  assert.ok(toml.includes('env_key = "OPENAI_API_KEY"'));
  assert.ok(!toml.includes('[model_providers.orca-relay-chat-gw]'));
  assert.ok(!toml.includes('wire_api = "chat"'));
  assert.ok(!toml.includes('env_key = "ORCA_RELAY_KEY_CHAT_GW"'));
  assert.ok(!toml.includes('anth-gw'));

  // opencode gets all 3 with right @ai-sdk/* packages, {env:...}, and model limits
  const ocSel = selectCompatibleRelays(AGENT_BY_ID.opencode, relays, 'main-oai');
  assert.equal(ocSel.entries.length, 3);
  const oc = buildOpencodeConfigObj(ocSel.entries);
  assert.equal(oc.model, 'orca-gateway/gpt-5');
  assert.equal(oc.provider['orca-gateway'].npm, '@ai-sdk/openai');
  assert.equal(oc.provider['orca-gateway'].options.apiKey, '{env:ORCA_GATEWAY_API_KEY}');
  assert.deepEqual(oc.provider['orca-gateway'].models['gpt-5'].limit, { context: 400000, output: 32000 });
  assert.equal(oc.provider['orca-relay-anth-gw'].npm, '@ai-sdk/anthropic');
  assert.equal(oc.provider['orca-relay-anth-gw'].options.baseURL, 'https://anth.example.com/v1');
  assert.equal(oc.provider['orca-relay-anth-gw'].options.apiKey, '{env:ORCA_RELAY_KEY_ANTH_GW}');
  assert.equal(oc.provider['orca-relay-chat-gw'].npm, '@ai-sdk/openai-compatible');
});

test('resolveAgentModelTestTarget handles relay switching, manual env, and blocks cross-origin key reuse', () => {
  const relays = [
    { id: 'r-a', name: 'A', baseUrl: 'https://a.example.com', apiKey: 'sk-key-a', auth: 'x-api-key', protocol: PROTOCOL_ANTHROPIC_MESSAGES, model: 'claude-a' },
    { id: 'r-b', name: 'B', baseUrl: 'https://b.example.com', apiKey: 'sk-key-b', auth: 'bearer', protocol: PROTOCOL_OPENAI_RESPONSES, model: 'gpt-b' },
  ];

  // Drawer switches relayId from saved r-a to r-b while env still holds r-a masked values -> uses r-b
  const switched = resolveAgentModelTestTarget({
    agent: AGENT_BY_ID.dsh,
    savedEntry: { relayId: 'r-a', env: { ANTHROPIC_BASE_URL: 'https://a.example.com', ANTHROPIC_API_KEY: 'sk-key-a' } },
    relays,
    defaultRelayId: 'r-a',
    input: { relayId: 'r-b', env: { ANTHROPIC_BASE_URL: 'https://a.example.com', ANTHROPIC_API_KEY: '••••••••' } },
  });
  assert.equal(switched.ok, true);
  assert.equal(switched.target.source, 'relay');
  assert.equal(switched.target.relayId, 'r-b');
  assert.equal(switched.target.apiKey, 'sk-key-b');
  assert.equal(switched.target.protocol, PROTOCOL_OPENAI_RESPONSES);

  // Hand-edited baseUrl with masked key MUST be rejected (no key leakage)
  const leakBlocked = resolveAgentModelTestTarget({
    agent: AGENT_BY_ID.claude,
    savedEntry: { relayId: 'r-a', env: { ANTHROPIC_BASE_URL: 'https://a.example.com', ANTHROPIC_API_KEY: 'sk-key-a' } },
    relays,
    defaultRelayId: 'r-a',
    input: { relayId: 'r-a', env: { ANTHROPIC_BASE_URL: 'https://evil.example.com', ANTHROPIC_API_KEY: '••••••••', ANTHROPIC_MODEL: 'claude-a' } },
  });
  assert.equal(leakBlocked.ok, false);
  assert.equal(leakBlocked.status, 400);

  // Same-origin masked key reuse succeeds for manual env
  const sameOrigin = resolveAgentModelTestTarget({
    agent: AGENT_BY_ID.claude,
    savedEntry: { env: { ANTHROPIC_BASE_URL: 'https://a.example.com', ANTHROPIC_API_KEY: 'sk-saved-origin', ANTHROPIC_MODEL: 'claude-a' } },
    relays: [],
    input: { env: { ANTHROPIC_BASE_URL: 'https://a.example.com/v1', ANTHROPIC_API_KEY: '••••••••', ANTHROPIC_MODEL: 'claude-a' } },
  });
  assert.equal(sameOrigin.ok, true);
  assert.equal(sameOrigin.target.source, 'env');
  assert.equal(sameOrigin.target.apiKey, 'sk-saved-origin');

  // Hand-edited baseUrl with a fresh real key works
  const freshEnv = resolveAgentModelTestTarget({
    agent: AGENT_BY_ID.codex,
    savedEntry: { env: { OPENAI_BASE_URL: 'https://old.example.com/v1', OPENAI_API_KEY: 'sk-old' } },
    relays,
    input: { env: { OPENAI_BASE_URL: 'https://new.example.com/v1', OPENAI_API_KEY: 'sk-new-key', OPENAI_MODEL: 'gpt-5' } },
  });
  assert.equal(freshEnv.ok, true);
  assert.equal(freshEnv.target.source, 'env');
  assert.equal(freshEnv.target.baseUrl, 'https://new.example.com');
  assert.equal(freshEnv.target.apiKey, 'sk-new-key');
  assert.equal(freshEnv.target.protocol, PROTOCOL_OPENAI_RESPONSES);

  // sanitizeErrorText & classifyModelTestResponse scrub verbatim custom secrets
  assert.equal(sanitizeErrorText('bad token my-custom-raw-secret-xyz', 'my-custom-raw-secret-xyz'), 'bad token [已脱敏]');
  const errRes = classifyModelTestResponse(
    PROTOCOL_OPENAI_CHAT,
    { ok: true, status: 401, body: 'Rejected key custom-non-sk-secret-999 and Bearer tok123' },
    42,
    'gpt-5',
    'custom-non-sk-secret-999',
  );
  assert.equal(errRes.ok, false);
  assert.equal(errRes.status, 401);
  assert.equal(errRes.ms, 42);
  assert.ok(!errRes.msg.includes('custom-non-sk-secret-999'));
  assert.ok(!errRes.msg.includes('tok123'));
  assert.ok(errRes.msg.includes('[已脱敏]'));
});

test('redactSecrets scrubs OAuth tokens and query params and applyProxyEnv guards NODE_USE_ENV_PROXY', () => {
  const oauthLog = 'https://claude.ai/oauth/authorize?code=SECRET_CODE&state=LONG_STATE_123&code_challenge=CHAL_999&access_token=AT_123';
  const cleanUrl = redactSecrets(oauthLog);
  for (const s of ['SECRET_CODE', 'LONG_STATE_123', 'CHAL_999', 'AT_123']) {
    assert.ok(!cleanUrl.includes(s), `leaked ${s} in ${cleanUrl}`);
  }
  const jsonLog = '{"access_token":"abc","refresh_token":"def","id_token":"ghi","code_verifier":"jkl","state":"success"}';
  const cleanJson = redactSecrets(jsonLog);
  for (const s of ['"abc"', '"def"', '"ghi"', '"jkl"']) {
    assert.ok(!cleanJson.includes(s), `leaked ${s} in ${cleanJson}`);
  }
  assert.ok(cleanJson.includes('"state":"success"'), 'normal short state string should stay intact');

  const httpEnv = {};
  applyProxyEnv(httpEnv, 'http://127.0.0.1:7890');
  assert.equal(httpEnv.NODE_USE_ENV_PROXY, '1');

  const socksEnv = { NODE_USE_ENV_PROXY: '1' };
  applyProxyEnv(socksEnv, 'socks5h://127.0.0.1:1080');
  assert.equal(socksEnv.HTTP_PROXY, 'socks5h://127.0.0.1:1080');
  assert.equal(socksEnv.NODE_USE_ENV_PROXY, undefined);
});

test('codebuddy and pi relay adapters generate provider-specific env and configs', () => {
  const relay = {
    id: 'r1', name: 'Test Relay', baseUrl: 'http://relay.local:3425', apiKey: 'test-key',
    proxy: 'http://127.0.0.1:7890', protocol: 'openai-chat', model: 'm1',
    models: [
      { id: 'm1', rawId: 'group/m1', name: 'M1', contextWindow: 100000, maxOutputTokens: 8192 },
      { id: 'm2', rawId: 'group/m2', name: 'M2' },
    ],
  };

  const cbEnv = buildCodebuddyRelayEnv(relay, {
    ANTHROPIC_API_KEY: 'old', OPENAI_API_KEY: 'old2', OPENAI_BASE_URL: 'http://old',
    HTTP_PROXY: 'http://old-proxy', CUSTOM_FLAG: 'keep-me',
  }, 'group/m1');
  assert.equal(cbEnv.CODEBUDDY_BASE_URL, 'http://relay.local:3425/v1');
  assert.equal(cbEnv.CODEBUDDY_API_KEY, 'test-key');
  assert.equal(cbEnv.CODEBUDDY_MODEL, 'group/m1');
  assert.equal(cbEnv.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(cbEnv.CUSTOM_FLAG, 'keep-me');
  assert.equal(cbEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(cbEnv.OPENAI_API_KEY, undefined);

  const piEnv = buildPiRelayEnv(relay, { OPENAI_API_KEY: 'old', ANTHROPIC_BASE_URL: 'http://old', CUSTOM_FLAG: 'keep-me' });
  assert.equal(piEnv.OPENAI_API_KEY, undefined);
  assert.equal(piEnv.ANTHROPIC_BASE_URL, undefined);
  assert.equal(piEnv.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(piEnv.CUSTOM_FLAG, 'keep-me');

  const provider = buildPiProviderConfig(relay, 'group/m1', PROTOCOL_OPENAI_CHAT);
  assert.equal(provider.baseUrl, 'http://relay.local:3425/v1');
  assert.equal(provider.api, 'openai-completions');
  assert.equal(provider.apiKey, 'test-key');
  assert.deepEqual(provider.models.map((m) => m.id), ['group/m1', 'group/m2']);
  assert.equal(provider.models.find((m) => m.id === 'group/m1').contextWindow, 100000);

  const existingModels = { $schema: 'https://pi.dev/schemas/models.schema.json', providers: { other: { baseUrl: 'http://x' } } };
  const modelsCfg = applyPiModelsConfig(existingModels, provider);
  assert.ok(modelsCfg.providers.other);
  assert.equal(modelsCfg.providers['orca-gateway'].baseUrl, 'http://relay.local:3425/v1');
  const removedModels = removePiRelayConfig(modelsCfg);
  assert.deepEqual(Object.keys(removedModels.providers), ['other']);

  const settingsCfg = applyPiSettingsConfig({ theme: 'dark' }, 'group/m1');
  assert.equal(settingsCfg.defaultProvider, 'orca-gateway');
  assert.equal(settingsCfg.defaultModel, 'group/m1');
  assert.equal(settingsCfg.theme, 'dark');
  assert.deepEqual(removePiSettingsConfig(settingsCfg), { theme: 'dark' });
});

test('Pi removal helpers leave configs untouched when no relay provider is present', () => {
  const models = { $schema: 'https://pi.dev/schemas/models.schema.json', providers: { other: { baseUrl: 'http://x' } } };
  assert.equal(removePiRelayConfig(models), models);
  const settings = { theme: 'dark' };
  assert.equal(removePiSettingsConfig(settings), settings);
});

test('CODEBUDDY credentials are redacted and recognized by hasRelayEnv and model test target', () => {
  const text = 'CODEBUDDY_API_KEY=cb-secret-value CODEBUDDY_AUTH_TOKEN=cb-auth-token';
  const redacted = redactSecrets(text);
  assert.ok(!redacted.includes('cb-secret-value'));
  assert.ok(!redacted.includes('cb-auth-token'));
  assert.ok(redacted.includes('[已脱敏]'));

  assert.equal(hasRelayEnv({ CODEBUDDY_AUTH_TOKEN: 'x' }), true);
  assert.equal(hasRelayEnv({ CODEBUDDY_API_KEY: 'x' }), true);

  const relay = {
    id: 'r1', name: 'Test Relay', baseUrl: 'http://relay.local:3425', apiKey: 'relay-key',
    proxy: '', protocol: 'openai-chat', model: 'm1',
    models: [{ id: 'm1', rawId: 'group/m1', name: 'M1' }],
  };
  const res = resolveAgentModelTestTarget({
    agent: AGENT_BY_ID.codebuddy,
    savedEntry: { authMode: 'relay', relayId: 'r1', relayProtocol: 'openai-chat', relayModel: 'group/m1', env: {} },
    relays: [relay],
    defaultRelayId: 'r1',
    input: {
      relayId: 'r1',
      relayProtocol: 'openai-chat',
      relayModel: 'group/m1',
      env: { CODEBUDDY_BASE_URL: 'http://other.local:3425/v1', CODEBUDDY_API_KEY: 'cb-key', CODEBUDDY_MODEL: 'group/m1' },
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.target.source, 'env');
  assert.equal(res.target.apiKey, 'cb-key');
  assert.equal(res.target.model, 'group/m1');
  assert.equal(res.target.protocol, PROTOCOL_OPENAI_CHAT);
});

test('maskProxyUrl, isMaskedProxyUrl, and relayPublicView hide proxy credentials', () => {
  assert.equal(maskProxyUrl(''), '');
  assert.equal(maskProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(maskProxyUrl('http://alice:superpass@proxy.local:8080'), 'http://alice:***@proxy.local:8080');
  assert.equal(maskProxyUrl('https://alice:pa:ss@proxy.local:8443/x'), 'https://alice:***@proxy.local:8443/x');
  assert.equal(maskProxyUrl('socks5h://bob:s3cr3t@127.0.0.1:1080'), 'socks5h://bob:***@127.0.0.1:1080');
  assert.equal(maskProxyUrl('http://:onlypass@proxy.local:8080'), 'http://:***@proxy.local:8080');

  assert.equal(isMaskedProxyUrl(''), false);
  assert.equal(isMaskedProxyUrl('http://127.0.0.1:7890'), false);
  assert.equal(isMaskedProxyUrl('http://alice:realpass@proxy.local:8080'), false);
  assert.equal(isMaskedProxyUrl('http://alice:***@proxy.local:8080'), true);
  assert.equal(isMaskedProxyUrl('http://:***@proxy.local:8080'), true);
  assert.equal(isMaskedProxyUrl('socks5h://bob:***@127.0.0.1:1080'), true);

  const pub = relayPublicView({
    id: 'r1',
    name: 'Demo',
    baseUrl: 'https://relay.example',
    apiKey: 'sk-secret-1234567890123456',
    proxy: 'socks5://alice:topsecret@127.0.0.1:1080',
    model: 'gpt-5',
  });
  assert.equal(pub.proxy, 'socks5://alice:***@127.0.0.1:1080');
  assert.ok(!JSON.stringify(pub).includes('topsecret'));
  assert.ok(!JSON.stringify(pub).includes('sk-secret-1234567890123456'));

  assert.equal(redactSecrets('failed via http://:secretpass@proxy.local:8080'), 'failed via http://:***@proxy.local:8080');

  // Special-character passwords: quotes, backtick, space, bare @, control chars, very long password
  const longPass = 'p'.repeat(500);
  const specialUrls = [
    ["http://alice:pa'ss@proxy.local:8080", "pa'ss"],
    ['http://alice:pa"ss@proxy.local:8080', 'pa"ss'],
    ['http://alice:pa`ss@proxy.local:8080', 'pa`ss'],
    ["http://:only'pass@proxy.local:8080", "only'pass"],
    ['http://alice:pass@word@proxy.local:8080', 'word'],
    ['http://alice:a@b@c@proxy.local:8080', 'a@b'],
    ['http://alice:pa\tss@proxy.local:8080', 'pa\tss'],
    ['http://alice:pa\x00ss@proxy.local:8080', 'pa\x00ss'],
    ['http://alice:pa ss@proxy.local:8080', 'pa ss'],
    [`http://alice:${longPass}@proxy.local:8080`, 'p'.repeat(30)],
  ];
  for (const [url, secret] of specialUrls) {
    const masked = maskProxyUrl(url);
    assert.ok(!masked.includes(secret), `maskProxyUrl leaked ${JSON.stringify(secret)} in ${masked}`);
    assert.ok(isMaskedProxyUrl(masked), `isMaskedProxyUrl should accept ${masked}`);
    const redacted = redactSecrets(url);
    assert.ok(!redacted.includes(secret), `redactSecrets leaked ${JSON.stringify(secret)} in ${redacted}`);
  }

  // Embedded in prose with trailing quotes/punctuation and unrelated email
  const embedded = redactSecrets("error 'http://alice:pass@word@proxy.local:8080': contact admin@example.com");
  assert.ok(!embedded.includes('pass@'));
  assert.ok(!embedded.includes('word@'));
  assert.ok(embedded.includes('http://alice:***@proxy.local:8080'));
  assert.ok(embedded.includes('admin@example.com'));

  const tabEmbedded = redactSecrets('curl failed via http://alice:pa\tss@proxy.local:8080\tend');
  assert.ok(!tabEmbedded.includes('pa\tss'));
  assert.ok(tabEmbedded.includes('http://alice:***@proxy.local:8080'));
});

test('relay apiKeyEnv collision (a-b vs a_b) does not cross-send keys; baseUrl rejects userinfo/query', async () => {
  const { selectCompatibleRelays: select, normalizeRelayBaseUrl, stripV1Suffix, relayPublicView: view } =
    await import('../app/console/lib/relay.mjs');
  const mk = (id) => ({ id, name: id, baseUrl: `https://${id}.example.com`, apiKey: `key-${id}`, model: 'm1', models: [{ id: 'm1', rawId: 'm1' }], protocol: 'auto', auth: 'auto' });
  const sel = select(AGENT_BY_ID.codex, [mk('primary'), mk('a-b'), mk('a_b')], 'primary');
  const envs = sel.entries.map((e) => e.apiKeyEnv);
  assert.equal(new Set(envs).size, envs.length, `apiKeyEnv must be unique: ${envs}`);
  const byId = Object.fromEntries(sel.entries.map((e) => [e.relay.id, e.apiKeyEnv]));
  assert.notEqual(byId['a-b'], byId['a_b']);

  assert.equal(normalizeRelayBaseUrl('https://user:pass@host.example/admin?x=1'), '');
  assert.equal(normalizeRelayBaseUrl('https://host.example/admin#frag'), '');
  assert.equal(normalizeRelayBaseUrl('https://host.example/v1/'), 'https://host.example');
  assert.equal(normalizeRelayBaseUrl('https://generativelanguage.googleapis.com/v1beta/'), 'https://generativelanguage.googleapis.com');
  assert.equal(normalizeRelayBaseUrl('https://generativelanguage.googleapis.com/v1beta'), 'https://generativelanguage.googleapis.com');
  assert.equal(normalizeRelayBaseUrl('https://host.example/v1beta-proxy'), 'https://host.example/v1beta-proxy');
  assert.equal(normalizeRelayBaseUrl('https://generativelanguage.googleapis.com/v1beta?key=AIza12345678901234567890'), '');
  assert.equal(stripV1Suffix('https://user:pass@host.example/v1'), '');
  assert.equal(view({ id: 'x', baseUrl: 'https://user:pass@host.example/', apiKey: 'k' }).baseUrl, '');
});

test('Gemini native /v1beta protocol: auth, redaction, model parsing, probe classification, env and settings lifecycle', async () => {
  const { PROTOCOL_GEMINI, REGISTRY } = await import('../app/console/lib/agents.mjs');
  const {
    normalizeGeminiModelId,
    resolveEffectiveAuth,
    buildGeminiRelayEnv,
    applyGeminiSettingsConfig,
    removeGeminiRelayConfig,
    stripRelayManagedEnv,
    sameOriginUrl,
  } = await import('../app/console/lib/relay.mjs');

  // Only gemini agent declares PROTOCOL_GEMINI; others remain unaffected
  assert.deepEqual(AGENT_BY_ID.gemini.protocols, [PROTOCOL_GEMINI]);
  assert.equal(AGENT_BY_ID.gemini.defaultProtocol, PROTOCOL_GEMINI);
  assert.equal(AGENT_BY_ID.gemini.relayAdapter, 'gemini');
  assert.equal(AGENT_BY_ID.gemini.multiProvider, false);
  for (const agent of REGISTRY) {
    if (agent.id === 'gemini') continue;
    assert.equal(agent.protocols.includes(PROTOCOL_GEMINI), false, `${agent.id} must not declare gemini protocol in phase 1`);
  }

  // resolveAgentProtocol enforces strict compatibility
  const gemRelay = { name: 'Gem', protocol: PROTOCOL_GEMINI, baseUrl: 'https://generativelanguage.googleapis.com/v1beta', apiKey: 'AIzaTestKey1234567890abcdef', model: 'gemini-2.5-pro' };
  assert.equal(resolveAgentProtocol(AGENT_BY_ID.gemini, gemRelay).protocol, PROTOCOL_GEMINI);
  assert.equal(resolveAgentProtocol(AGENT_BY_ID.codex, gemRelay).ok, false);
  assert.equal(resolveAgentProtocol(AGENT_BY_ID.claude, gemRelay).ok, false);
  assert.equal(resolveAgentProtocol(AGENT_BY_ID.opencode, gemRelay).ok, false);
  assert.equal(resolveAgentProtocol(AGENT_BY_ID.pi, gemRelay).ok, false);
  assert.equal(resolveAgentProtocol(AGENT_BY_ID.dsh, gemRelay).ok, false);
  assert.equal(resolveAgentProtocol(AGENT_BY_ID.gemini, { name: 'OAI', protocol: PROTOCOL_OPENAI_CHAT }).ok, false);

  // sameOriginUrl strips /v1beta consistently
  assert.equal(sameOriginUrl('https://generativelanguage.googleapis.com/v1beta/', 'https://generativelanguage.googleapis.com'), true);
  assert.equal(sameOriginUrl('https://host.example/v1beta', 'https://host.example/v1beta-proxy'), false);

  // authModeOrder & resolveEffectiveAuth never fall back to x-api-key for gemini
  assert.deepEqual(authModeOrder('auto', PROTOCOL_GEMINI), ['x-goog-api-key']);
  assert.deepEqual(authModeOrder('x-api-key', PROTOCOL_GEMINI), ['x-goog-api-key']);
  assert.deepEqual(authModeOrder('x-goog-api-key', PROTOCOL_GEMINI), ['x-goog-api-key']);
  assert.deepEqual(authModeOrder('bearer', PROTOCOL_GEMINI), ['bearer']);
  assert.equal(resolveEffectiveAuth({ auth: 'auto', protocol: PROTOCOL_GEMINI }), 'x-goog-api-key');
  assert.equal(resolveEffectiveAuth({ auth: 'bearer', protocol: PROTOCOL_GEMINI }), 'bearer');
  assert.equal(resolveEffectiveAuth({ auth: 'x-api-key' }, PROTOCOL_GEMINI), 'x-goog-api-key');

  // normalizeGeminiModelId blocks traversal, empty segments, query, fragment, control chars
  assert.equal(normalizeGeminiModelId('models/gemini-2.5-pro'), 'gemini-2.5-pro');
  assert.equal(normalizeGeminiModelId('models/opencode-zen-free/mimo-v2.6-flash-free'), 'opencode-zen-free/mimo-v2.6-flash-free');
  assert.equal(normalizeGeminiModelId('dev-amd/DeepSeek-V4.1-Flash'), 'dev-amd/DeepSeek-V4.1-Flash');
  assert.equal(normalizeGeminiModelId('gemini-2.5-flash'), 'gemini-2.5-flash');
  for (const bad of ['', '.', '..', '../secret', 'models/a/../b', 'a/./b', '/a', 'a/', 'a//b', 'a/%2e%2e/b', 'a/%252f/b', 'a%3Fb', 'x:y', 'gemini?key=x', 'gemini#h', 'gemini\\x', 'gemini\n']) {
    assert.equal(normalizeGeminiModelId(bad), '', `should reject ${JSON.stringify(bad)}`);
  }

  // redactSecrets scrubs Gemini keys, headers, query params, and AIza* tokens
  const fakeKey = 'AIzaSyFakeSecretValue1234567890abcd';
  const redacted = redactSecrets(
    `GEMINI_API_KEY=${fakeKey} GOOGLE_API_KEY=goo123 GOOGLE_GENERATIVE_AI_API_KEY=ggai456 x-goog-api-key: hdr789 https://example.com/v1beta/models?key=qkey1&api_key=qkey2&apiKey=qkey3`,
  );
  for (const secret of [fakeKey, 'goo123', 'ggai456', 'hdr789', 'qkey1', 'qkey2', 'qkey3']) {
    assert.ok(!redacted.includes(secret), `redactSecrets leaked ${secret}: ${redacted}`);
  }
  assert.ok(redacted.includes('GEMINI_API_KEY=[已脱敏]'));
  assert.ok(redacted.includes('x-goog-api-key: [已脱敏]'));
  const bareAiza = redactSecrets(`error leaking ${fakeKey} in response`);
  assert.ok(!bareAiza.includes(fakeKey));
  assert.ok(bareAiza.includes('AIza[已脱敏]'));

  // parseModelsResponse filters generateContent and maps Gemini token fields
  const parsed = parseModelsResponse({
    models: [
      {
        name: 'models/gemini-2.5-pro',
        displayName: 'Gemini 2.5 Pro',
        supportedGenerationMethods: ['generateContent', 'countTokens'],
        inputTokenLimit: 1048576,
        outputTokenLimit: 65536,
      },
      {
        name: 'models/text-embedding-004',
        displayName: 'Text Embedding 004',
        supportedGenerationMethods: ['embedContent'],
      },
      {
        name: 'models/gemini-proxy-no-methods',
        displayName: 'Proxy Gemini',
      },
    ],
  }, { protocol: PROTOCOL_GEMINI });
  assert.equal(parsed.length, 2);
  assert.ok(!parsed.some((m) => m.id.includes('embedding')));
  const pro = parsed.find((m) => m.id === 'gemini-2.5-pro');
  assert.ok(pro);
  assert.equal(pro.rawId, 'models/gemini-2.5-pro');
  assert.equal(pro.contextWindow, 1048576);
  assert.equal(pro.maxOutputTokens, 65536);

  // classifyProbeResponse handles text, thinking finishReason, wrong envelope, 400 API_KEY_INVALID, 404 model vs route
  const probe = (status, body) => classifyProbeResponse(PROTOCOL_GEMINI, { ok: true, status, body });
  assert.equal(probe(200, JSON.stringify({ candidates: [{ content: { parts: [{ text: 'pong' }] }, finishReason: 'STOP' }] })).supported, true);
  assert.equal(probe(200, JSON.stringify({ candidates: [{ finishReason: 'MAX_TOKENS' }] })).supported, true);
  assert.equal(probe(200, JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'pong' } }] })).supported, null);
  assert.equal(probe(200, '<html>login</html>').supported, null);
  const badKey = probe(400, JSON.stringify({ error: { status: 'INVALID_ARGUMENT', message: 'API key not valid.', details: [{ reason: 'API_KEY_INVALID' }] } }));
  assert.equal(badKey.authError, true);
  assert.equal(badKey.supported, null);
  assert.equal(normalizeDetectedProtocols({ [PROTOCOL_GEMINI]: badKey })[PROTOCOL_GEMINI].supported, null);
  assert.equal(probe(401, 'unauthorized').authError, true);
  assert.equal(probe(403, 'forbidden').authError, true);
  assert.equal(probe(404, JSON.stringify({ error: { message: 'models/foo is not found for API version v1beta' } })).supported, null);
  assert.equal(probe(404, 'Not Found').supported, false);
  assert.equal(probe(405, 'Method Not Allowed').supported, false);
  assert.equal(probe(501, 'Not Implemented').supported, false);
  assert.equal(probe(429, 'Quota exceeded').supported, null);

  // buildGeminiRelayEnv, hasRelayEnv, stripRelayManagedEnv
  const gEnv = buildGeminiRelayEnv(
    { ...gemRelay, proxy: 'http://127.0.0.1:7890' },
    { OPENAI_API_KEY: 'old-oai', ANTHROPIC_API_KEY: 'old-anth', GOOGLE_API_KEY: 'old-goo', CUSTOM_KEEP: 'ok' },
    'models/gemini-2.5-pro',
  );
  assert.equal(gEnv.GOOGLE_GEMINI_BASE_URL, 'https://generativelanguage.googleapis.com');
  assert.equal(gEnv.GEMINI_API_KEY, gemRelay.apiKey);
  assert.equal(gEnv.GEMINI_MODEL, 'gemini-2.5-pro');
  assert.equal(gEnv.OPENAI_API_KEY, undefined);
  assert.equal(gEnv.ANTHROPIC_API_KEY, undefined);
  assert.equal(gEnv.GOOGLE_API_KEY, undefined);
  assert.equal(gEnv.CUSTOM_KEEP, 'ok');
  assert.equal(hasRelayEnv({ GEMINI_API_KEY: 'k' }), true);
  assert.equal(hasRelayEnv({ GOOGLE_GEMINI_BASE_URL: 'https://g.example' }), true);
  const stripped = stripRelayManagedEnv(gEnv);
  assert.equal(stripped.GOOGLE_GEMINI_BASE_URL, undefined);
  assert.equal(stripped.GEMINI_API_KEY, undefined);
  assert.equal(stripped.GEMINI_MODEL, undefined);
  assert.equal(stripped.CUSTOM_KEEP, 'ok');

  // applyGeminiSettingsConfig & removeGeminiRelayConfig preserve user fields and restore original selectedType
  const userOrig = { theme: 'dark', security: { auth: { selectedType: 'oauth-personal', other: true }, allow: ['x'] } };
  const applied = applyGeminiSettingsConfig(userOrig);
  assert.equal(applied.security.auth.selectedType, 'gemini-api-key');
  assert.equal(applied.security.auth.other, true);
  assert.equal(applied.theme, 'dark');
  const restored = removeGeminiRelayConfig(applied, { hadSelectedType: true, originalSelectedType: 'oauth-personal' });
  assert.deepEqual(restored, userOrig);
  assert.equal(removeGeminiRelayConfig(applyGeminiSettingsConfig(null), { hadSelectedType: false, originalSelectedType: null }), null);
  assert.deepEqual(
    removeGeminiRelayConfig(applyGeminiSettingsConfig({ theme: 'light' }), { hadSelectedType: false, originalSelectedType: null }),
    { theme: 'light' },
  );

  // resolveAgentModelTestTarget handles GOOGLE_GEMINI_BASE_URL / GEMINI_API_KEY and blocks cross-origin reuse
  const savedGem = {
    env: { GOOGLE_GEMINI_BASE_URL: 'https://gem-a.example/v1beta', GEMINI_API_KEY: 'AIzaSavedKey1234567890abcdef', GEMINI_MODEL: 'gemini-2.5-pro' },
  };
  const sameRes = resolveAgentModelTestTarget({
    agent: AGENT_BY_ID.gemini,
    savedEntry: savedGem,
    relays: [],
    input: { env: { GOOGLE_GEMINI_BASE_URL: 'https://gem-a.example', GEMINI_API_KEY: '••••••••', GEMINI_MODEL: 'gemini-2.5-flash' } },
  });
  assert.equal(sameRes.ok, true);
  assert.equal(sameRes.target.protocol, PROTOCOL_GEMINI);
  assert.equal(sameRes.target.auth, 'x-goog-api-key');
  assert.equal(sameRes.target.model, 'gemini-2.5-flash');
  assert.equal(sameRes.target.apiKey, 'AIzaSavedKey1234567890abcdef');

  const crossRes = resolveAgentModelTestTarget({
    agent: AGENT_BY_ID.gemini,
    savedEntry: savedGem,
    relays: [],
    input: { env: { GOOGLE_GEMINI_BASE_URL: 'https://gem-evil.example', GEMINI_API_KEY: '••••••••', GEMINI_MODEL: 'gemini-2.5-pro' } },
  });
  assert.equal(crossRes.ok, false);
});

test('relay adapters keep distinct long IDs through config and model probe selection', () => {
  const base = 'm'.repeat(200);
  const model = base + 'b';
  const ids = [base + 'a', model];
  const relay = { id: 'r', name: 'Local', baseUrl: 'http://127.0.0.1:9', apiKey: 'fixture',
    model: ids[0], models: parseModelsResponse({ data: ids.map(id => ({ id })) }) };
  const probe = resolveAgentModelTestTarget({
    agent: AGENT_BY_ID.codex, savedEntry: {}, relays: [relay], defaultRelayId: 'r',
    input: { relayId: 'r', relayModel: model },
  });
  assert.equal(probe.target.model, model);
  const long = 'm'.repeat(1001);
  const draft = resolveAgentModelTestTarget({
    agent: AGENT_BY_ID.codex, savedEntry: {}, relays: [],
    input: { env: { OPENAI_BASE_URL: relay.baseUrl, OPENAI_API_KEY: 'fixture', OPENAI_MODEL: long } },
  });
  assert.equal(draft.target.model, long);
  const { entries } = selectCompatibleRelays(AGENT_BY_ID.codex, [relay], 'r', '', model);
  assert.ok(buildCodexConfigToml(entries).includes('model = "' + model + '"'));
  assert.ok(buildDshPatchYaml(entries).includes('model: "' + model + '"'));
  for (const id of ['opencode', 'kilo']) {
    const config = buildOpencodeConfigObj(entries, id);
    assert.equal(config.model, 'orca-gateway/' + model);
    assert.deepEqual(Object.keys(config.provider['orca-gateway'].models), ids);
  }
  assert.equal(buildClaudeRelayEnv(relay, {}, model).ANTHROPIC_MODEL, model);
  assert.equal(buildGenericRelayEnv(relay, {}, PROTOCOL_OPENAI_CHAT, model).OPENAI_MODEL, model);
  assert.equal(buildCodebuddyRelayEnv(relay, {}, model).CODEBUDDY_MODEL, model);
  assert.deepEqual(buildPiProviderConfig(relay, model).models.map(m => m.id), ids);
  assert.equal(applyPiSettingsConfig({}, model).defaultModel, model);
});

test('single-site migration distinguishes a non-default raw ID from a default alias', () => {
  const file = path.join(tmpDir, 'old-model-selection.json');
  const bound = relayModel => ({ relayModel, env: { OPENAI_BASE_URL: 'http://127.0.0.1:9' } });
  fs.writeFileSync(file, JSON.stringify({
    relay: { baseUrl: 'http://127.0.0.1:9', model: 'a', models: parseModelsResponse({ data: ['org/a', 'org/b'] }) },
    agents: { codex: bound('org/b'), opencode: bound('org/a') },
  }));
  const { settings, migrated } = migrateLegacySettingsFile(file);
  assert.equal(migrated, true);
  assert.equal(settings.agents.codex.relayId, 'default');
  assert.equal(settings.agents.codex.relayModelOverride, 'org/b');
  assert.equal(settings.agents.opencode.relayModelOverride, '');
});

test('fixed site protocol constrains binding and test target, auto clears only an agent override', () => {
  const r = { id: 'r', name: 'Local', baseUrl: 'http://127.0.0.1:9', apiKey: 'fixture', model: 'm', auth: 'auto' };
  const msg = PROTOCOL_ANTHROPIC_MESSAGES, resp = PROTOCOL_OPENAI_RESPONSES, chat = PROTOCOL_OPENAI_CHAT;
  const detectedProtocols = { [resp]: { supported: true }, [msg]: { supported: true }, [chat]: { supported: false, status: 405 } };
  const testTarget = (id, protocol, relayProtocol) => resolveAgentModelTestTarget({
    agent: AGENT_BY_ID[id], relays: [{ ...r, protocol, detectedProtocols }],
    savedEntry: { relayId: 'r', relayProtocolOverride: msg }, input: { relayId: 'r', relayProtocol },
  });
  assert.equal(testTarget('claude', resp, msg).ok, false);
  assert.equal(testTarget('dsh', resp, undefined).ok, false);
  assert.equal(testTarget('dsh', resp, 'auto').target.protocol, resp);
  assert.equal(testTarget('dsh', 'auto', msg).target.protocol, msg);
  assert.equal(testTarget('dsh', 'auto', chat).ok, false);
  for (const protocol of [msg, resp, chat]) {
    const relay = { ...r, protocol };
    const bind = (id, override = 'auto') => selectCompatibleRelays(AGENT_BY_ID[id], [relay], 'r', override);
    for (const [id, allowed] of [['claude', msg], ['codex', resp], ['codebuddy', chat]]) {
      assert.equal(!!bind(id, allowed).primary, protocol === allowed);
      assert.equal(!!bind(id).primary, protocol === allowed);
    }
    assert.equal(bind('gemini', 'gemini').primary, null);
    assert.equal(bind('dsh').primary.protocol, protocol);
    const api = protocol === chat ? 'openai-completions' : protocol;
    assert.ok(buildDshPatchYaml(bind('dsh').entries).includes('api: ' + api));
    const sdk = protocol === msg ? 'anthropic' : protocol === chat ? 'openai-compatible' : 'openai';
    assert.equal(buildOpencodeConfigObj(bind('opencode').entries).provider['orca-gateway'].npm, '@ai-sdk/' + sdk);
  }
});
