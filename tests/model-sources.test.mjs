import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { REGISTRY, AGENT_BY_ID, writeShim } from '../app/console/lib/agents.mjs';
import { buildCodexCatalog, buildCodexConfigToml, emptyCodexCatalog, selectCompatibleRelays,
  buildGenericRelayEnv, buildClaudeRelayEnv, buildCodebuddyRelayEnv, buildGeminiRelayEnv, buildDshPatchYaml,
  applyGeminiSettingsConfig, removeGeminiRelayConfig, stripRelayManagedEnv, buildOpencodeConfigObj, buildPiProviderConfig } from '../app/console/lib/relay.mjs';
import { mergeCodexHomeConfig, stripCodexHomeConfig } from '../app/console/lib/codex-config.mjs';
import { parseClaudeAuthStatusOutput, parseCodexLoginStatusOutput } from '../app/console/lib/native-auth.mjs';

const relays = ['alpha', 'beta'].map(id => ({
  id, name: id, apiKey: 'dummy-' + id, baseUrl: 'https://' + id + '.invalid',
  model: 'shared', models: [{ id: 'shared', rawId: 'team/shared' }, { id }], protocol: 'auto',
}));

test('all registered adapters keep the chosen site for identical model IDs', () => {
  assert.equal(REGISTRY.length, 28);
  for (const agent of REGISTRY) {
    for (const relay of relays) {
      const requested = agent.id === 'gemini' ? 'models/shared' : 'team/shared';
      const { primary, entries } = selectCompatibleRelays(agent, agent.id === 'gemini' ? [{ ...relay, protocol: 'gemini' }] : relays, relay.id, '', requested);
      assert.equal(primary.root, relay.baseUrl, agent.id);
      assert.equal(primary.modelId, requested);
      assert.equal(primary.relay.apiKey, relay.apiKey);
      switch (agent.relayAdapter) {
        case 'generic': {
          const env = buildGenericRelayEnv(relay, {}, primary.protocol, primary.modelId);
          assert.equal(env.OPENAI_API_KEY, relay.apiKey);
          assert.equal(env.OPENAI_BASE_URL, relay.baseUrl + '/v1');
          assert.equal(env.OPENAI_MODEL, primary.modelId);
          break;
        }
        case 'codex': {
          const cat = buildCodexCatalog(primary);
          assert.deepEqual(cat.models.map(m => m.slug), ['team/shared', relay.id]);
          assert.equal(cat.models[0].display_name, '[' + relay.name + '] team/shared');
          assert.ok(!JSON.stringify(cat).includes('dummy-'));
          break;
        }
        case 'opencode': assert.equal(buildOpencodeConfigObj(entries).provider['orca-gateway'].options.baseURL, relay.baseUrl + '/v1'); break;
        case 'dsh': assert.ok(buildDshPatchYaml(entries).includes(relay.baseUrl)); break;
        case 'pi': assert.ok(JSON.stringify(buildPiProviderConfig(relay)).includes(relay.baseUrl)); break;
        case 'claude': assert.equal(buildClaudeRelayEnv(relay).ANTHROPIC_BASE_URL, relay.baseUrl); break;
        case 'codebuddy': assert.ok(buildCodebuddyRelayEnv(relay).CODEBUDDY_BASE_URL.startsWith(relay.baseUrl)); break;
        case 'gemini': {
          const env = buildGeminiRelayEnv(relay, {}, primary.modelId);
          assert.equal(env.GOOGLE_GEMINI_BASE_URL, relay.baseUrl);
          assert.equal(env.GEMINI_API_KEY, relay.apiKey);
          break;
        }
        default: assert.fail(agent.id);
      }
    }
  }
});

test('restore user catalog on switch and distinguish ChatGPT from API keys', () => {
  const { entries } = selectCompatibleRelays(AGENT_BY_ID.codex, relays, 'alpha');
  const generated = buildCodexConfigToml(entries, '/tmp/managed.json');
  const original = 'model_catalog_json = "mine.json"\n';
  const merged = mergeCodexHomeConfig(mergeCodexHomeConfig(original, generated), generated);
  assert.equal(merged.match(/^model_catalog_json =/gm).length, 1);
  assert.equal(stripCodexHomeConfig(merged).text.trim(), original.trim());
  assert.equal(parseCodexLoginStatusOutput('Logged in using ChatGPT').loggedIn, true);
  assert.equal(parseCodexLoginStatusOutput('Logged in using an API key').loggedIn, false);
  assert.equal(parseCodexLoginStatusOutput('Not logged in').loggedIn, false);
  assert.equal(emptyCodexCatalog().models[0].visibility, 'hide');
});

test('native app-server rechecks logout without suppressing API or local model configuration', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-native-source-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'fake');
  fs.writeFileSync(bin, '#!/bin/sh\nif [ "$1" = login ]; then echo "$STATE"; exit 1; fi\necho "$*"\n', { mode: 0o700 });
  const shim = writeShim(AGENT_BY_ID.codex, { path: bin, envDefaults: { CODEX_HOME: dir } },
    path.join(dir, 'bin'), path.join(dir, 'agents'), { emptyCatalog: path.join(dir, 'hidden.json') });
  const probe = env => execFileSync(shim, ['app-server'], { env: { PATH: '/usr/bin:/bin', STATE: 'Not logged in', ...env }, encoding: 'utf8' });
  fs.writeFileSync(path.join(dir, 'auth.json'), '{}');
  assert.match(probe(), /model_catalog_json/);
  assert.doesNotMatch(probe({ STATE: 'Logged in using ChatGPT' }), /model_catalog_json/);
  assert.doesNotMatch(probe({ OPENAI_API_KEY: 'test' }), /model_catalog_json/);
  fs.writeFileSync(path.join(dir, 'config.toml'), 'model_provider = "ollama"');
  assert.doesNotMatch(probe(), /model_catalog_json/);
});

test('multi-provider labels preserve raw IDs, include secondary lists without defaults and leave Kilo alone', () => {
  const sources = [relays[0], { ...relays[1], model: '', models: [
    { id: 'flash', rawId: 'dev-amd/flash', name: '[beta] Flash' }, { id: 'extra' },
  ] }];
  const { entries } = selectCompatibleRelays(AGENT_BY_ID.opencode, sources, 'alpha');
  const oc = buildOpencodeConfigObj(entries).provider;
  assert.equal(oc['orca-gateway'].models['team/shared'].name, '[alpha] shared');
  assert.equal(oc['orca-relay-beta'].models['dev-amd/flash'].name, '[beta] Flash');
  assert.deepEqual(Object.keys(oc['orca-relay-beta'].models), ['dev-amd/flash', 'extra']);
  assert.equal(buildOpencodeConfigObj(entries, 'kilo').provider['orca-gateway'].models['team/shared'].name, 'shared');
  const yaml = buildDshPatchYaml(selectCompatibleRelays(AGENT_BY_ID.dsh, sources, 'alpha').entries);
  assert.match(yaml, /id: "dev-amd\/flash"\s+name: "\[beta\] Flash"/);
  assert.match(yaml, /name: "\[beta\] extra"/);
  assert.doesNotMatch(yaml, /dummy-/);
  const claude = buildClaudeRelayEnv(relays[0]);
  assert.equal(claude.ANTHROPIC_DEFAULT_OPUS_MODEL_NAME, '[alpha] shared');
  assert.equal(claude.ANTHROPIC_MODEL, 'shared');
  assert.equal(stripRelayManagedEnv(claude).ANTHROPIC_DEFAULT_OPUS_MODEL_NAME, undefined);
  assert.equal(parseClaudeAuthStatusOutput('{"loggedIn":true,"authMethod":"api_key"}').loggedIn, false);
});

test('Gemini swaps only the bound ACP catalog and restores preexisting user settings', () => {
  const original = { model: { name: 'mine' }, experimental: { dynamicModelConfiguration: false },
    modelConfigs: { modelDefinitions: { mine: { isVisible: true } }, aliases: {} } };
  const state = {};
  let current = original;
  for (const relay of relays) {
    const primary = { relay, modelId: 'models/shared', models: [{ id: 'shared', rawId: 'models/shared' }, { id: relay.id }] };
    current = applyGeminiSettingsConfig(current, primary, state);
    const defs = current.modelConfigs.modelDefinitions;
    assert.equal(defs.shared.displayName, '[' + relay.name + '] shared');
    assert.deepEqual(Object.keys(defs).filter(k => defs[k].isVisible), ['shared', relay.id]);
    assert.equal(current.model.name, 'shared');
    assert.equal(current.experimental.dynamicModelConfiguration, true);
    assert.ok(!JSON.stringify(current).includes('dummy-'));
  }
  assert.deepEqual(removeGeminiRelayConfig(current, state), original);
  const env = buildGeminiRelayEnv({ ...relays[0], auth: 'bearer' });
  assert.equal(env.GEMINI_API_KEY_AUTH_MECHANISM, 'bearer');
  assert.equal(stripRelayManagedEnv(env).GEMINI_API_KEY_AUTH_MECHANISM, undefined);
});

test('missing bindings and empty keys never silently select another site', () => {
  for (const id of ['claude', 'dsh', 'codex', 'opencode', 'gemini']) {
    assert.equal(selectCompatibleRelays(AGENT_BY_ID[id], relays, 'deleted').primary, null);
    assert.equal(selectCompatibleRelays(AGENT_BY_ID[id], [{ ...relays[0], apiKey: '' }, relays[1]], 'alpha').primary, null);
  }
  assert.equal(selectCompatibleRelays(AGENT_BY_ID.gemini, relays, 'alpha', '', '../bad').primary, null);
});

test('auto Gemini requires an independent native list and never imports the OpenAI default', () => {
  const bind = (relay, model = '') => selectCompatibleRelays(AGENT_BY_ID.gemini, [relay], relay.id, '', model);
  const old = { ...relays[0], detectedProtocols: { gemini: { supported: true } } };
  assert.equal(bind(old).primary, null);
  const models = [{ rawId: 'models/dev-amd/DeepSeek-V4.1-Flash', id: 'dev-amd/DeepSeek-V4.1-Flash' }];
  const current = { ...old, geminiDiscovery: { models } };
  assert.deepEqual(bind(current).primary.models, models);
  assert.equal(bind(current).primary.modelId, models[0].rawId);
  assert.equal(bind(current, 'team/shared').primary, null);
  assert.equal(bind({ ...current, geminiDiscovery: { failed: true } }).primary, null);
  assert.equal(bind({ ...old, protocol: 'gemini', model: 'manual/a' }).primary.models.length, 1);
});
