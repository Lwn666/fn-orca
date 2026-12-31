import { parseModelsResponse } from '../app/console/lib/relay.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverScript = path.resolve(__dirname, '..', 'app', 'console', 'server.mjs');

function reqUnix(sock, method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const req = http.request({
      socketPath: sock,
      method,
      path: urlPath,
      headers: {
        ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function waitForSocket(sock, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(sock)) {
      try {
        const r = await reqUnix(sock, 'GET', '/app/orca-console/api/auth/me');
        if (r.status === 200) return;
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('console socket did not become ready');
}

test('relay apply/delete cleans adapters, preserves user config defaults, and blocks symlink escapes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-relay-adapter-'));
  const pkgvar = path.join(root, 'var');
  const appdest = path.join(root, 'app');
  const sock = path.join(appdest, 'app.sock');
  const outside = path.join(root, 'outside-pi');
  fs.mkdirSync(pkgvar, { recursive: true });
  fs.mkdirSync(appdest, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  const fake = (id) => {
    const p = path.join(pkgvar, 'managed-agents', id, 'node_modules', '.bin', id);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '#!/bin/sh\necho "1.0.0"\n', { mode: 0o700 });
    return p;
  };
  const bins = { claude: fake('claude'), kilo: fake('kilo'), qwen: fake('qwen'), opencode: fake('opencode'), codebuddy: fake('codebuddy'), pi: fake('pi'), codex: fake('codex') };

  const homeDir = path.join(pkgvar, 'home');
  const kiloSidecar = path.join(homeDir, '.config/kilo/kilo.jsonc');
  fs.mkdirSync(path.dirname(kiloSidecar), { recursive: true });
  fs.writeFileSync(kiloSidecar, '{ "$schema": "test" }');
  fs.writeFileSync(bins.qwen, '#!/bin/sh\nif [ "$1" = --acp ]; then echo "$QWEN_CODE_SYSTEM_DEFAULTS_PATH"; else echo "1.0.0"; fi\n');
  const ocDir = path.join(homeDir, '.config', 'opencode');
  fs.mkdirSync(ocDir, { recursive: true });
  fs.writeFileSync(path.join(ocDir, 'opencode.json'), `{
  // user comment
  "model": "user-old-model",
  "customField": 123,
}`);
  const piAgentDir = path.join(homeDir, '.pi', 'agent');
  fs.mkdirSync(piAgentDir, { recursive: true });
  fs.writeFileSync(path.join(piAgentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'openai', defaultModel: 'old-pi', theme: 'dark' }));

  const tcpPort = 43000 + Math.floor(Math.random() * 5000);
  const child = spawn(process.execPath, [serverScript], {
    env: {
      PATH: '/usr/bin:/bin',
      TRIM_PKGVAR: pkgvar,
      TRIM_APPDEST: appdest,
      CONSOLE_SOCK: sock,
      CONSOLE_PORT: String(tcpPort),
      ORCA_PORT: String(tcpPort + 1),
      ORCA_NO_AUTOSTART: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const admin = { 'X-Trim-IsAdmin': 'true' };
  try {
    await waitForSocket(sock);
    const relayRes = await reqUnix(sock, 'POST', '/app/orca-console/api/relays', {
      headers: admin,
      body: { id: 'r1', name: 'Test Relay', baseUrl: 'http://127.0.0.1:9', apiKey: 'relay-key', proxy: '', model: 'relay-model', protocol: 'auto', setDefault: true },
    });
    assert.equal(relayRes.status, 201, relayRes.text);

    for (const id of Object.keys(bins)) {
      const r = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
        headers: admin,
        body: { agent: id, path: bins[id], enabled: true, authMode: 'relay', env: {} },
      });
      assert.equal(r.status, 200, `${id}: ${r.text}`);
      const apply = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/r1/apply', {
        headers: admin,
        body: { agent: id },
      });
      assert.equal(apply.status, 200);
      assert.ok((apply.json.applied || []).includes(id), `${id} not applied: ${apply.text}`);
    }

    const claudeConfig = path.join(pkgvar, 'agents/claude/.claude.json');
    assert.equal(fs.statSync(claudeConfig).mode & 0o777, 0o600);
    const options = () => JSON.parse(fs.readFileSync(claudeConfig)).additionalModelOptionsCache;
    assert.deepEqual(options(), [{ value: 'relay-model', label: '[Test Relay] relay-model', description: 'Orca · 中转站' }]);
    assert.ok(!fs.readFileSync(claudeConfig, 'utf8').includes('relay-key'));
    const kilo = path.join(homeDir, '.config/kilo/kilo.json');
    const config = JSON.parse(fs.readFileSync(kilo, 'utf8'));
    assert.deepEqual(config.enabled_providers, ['orca-gateway']);
    assert.equal(config.provider['orca-gateway'].options.baseURL, 'http://127.0.0.1:9/v1');
    const qwen = path.join(pkgvar, 'bin/qwen');
    assert.equal(execFileSync(qwen, ['--list-models'], { encoding: 'utf8' }).trim(), '[Test Relay] relay-model (relay-model)');
    assert.equal(execFileSync(qwen, ['--version'], { encoding: 'utf8' }).trim(), '1.0.0');
    const defaults = execFileSync(qwen, ['--acp'], { encoding: 'utf8' }).trim();
    assert.equal(fs.statSync(defaults).mode & 0o777, 0o600);
    const raw = fs.readFileSync(defaults, 'utf8');
    assert.ok(!raw.includes('relay-key'));
    assert.deepEqual(JSON.parse(raw).modelProviders.openai, [{
      id: 'relay-model', name: '[Test Relay] relay-model', baseUrl: 'http://127.0.0.1:9/v1',
      envKey: 'OPENAI_API_KEY', wireApi: 'chat-completions',
    }]);
    assert.equal(execFileSync(qwen, ['--acp'], { encoding: 'utf8', env: { QWEN_CODE_SYSTEM_DEFAULTS_PATH: '/user.json' } }).trim(), '/user.json');
    fs.writeFileSync(kiloSidecar, '{"provider":{"local":{}}}');
    await reqUnix(sock, 'POST', '/app/orca-console/api/relays/r1/apply', { headers: admin, body: { agent: 'kilo' } });
    assert.equal(JSON.parse(fs.readFileSync(kilo)).enabled_providers, undefined);
    assert.deepEqual(JSON.parse(fs.readFileSync(kiloSidecar)), { provider: { local: {} } });
    const catalog = path.join(pkgvar, 'agents', 'codex-models.json');
    assert.equal(fs.statSync(catalog).mode & 0o777, 0o600);
    const codexHomes = [path.join(pkgvar, 'agents', 'codex'), homeDir];
    for (const home of codexHomes) {
      const toml = fs.readFileSync(path.join(home, '.codex/config.toml'), 'utf8');
      assert.ok(toml.includes('model_catalog_json = ' + JSON.stringify(catalog)));
    }
    const choose = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/r1/apply', {
      headers: admin, body: { agent: 'codex', model: 'group/custom' },
    });
    assert.ok(choose.json.applied.includes('codex'));
    await reqUnix(sock, 'POST', '/app/orca-console/api/agents/rescan', { headers: admin, body: {} });
    assert.equal(JSON.parse(fs.readFileSync(catalog)).models[0].slug, 'group/custom');
    assert.ok(!fs.readFileSync(catalog, 'utf8').includes('relay-key'));

    // OpenCode: user model/other fields survive, relay config is active, state file 0600
    const ocFile = path.join(ocDir, 'opencode.json');
    const oc = JSON.parse(fs.readFileSync(ocFile, 'utf8'));
    const ocShim = fs.readFileSync(path.join(pkgvar, 'bin', 'opencode'), 'utf8');
    assert.match(ocShim, /export ORCA_GATEWAY_API_KEY=/);
    assert.doesNotMatch(ocShim, /export (OPENAI_API_KEY|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN)=/);
    assert.equal(oc.customField, 123);
    assert.ok(oc.provider['orca-gateway']);
    assert.equal(oc.model, 'orca-gateway/relay-model');
    assert.equal(fs.statSync(ocFile).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(ocDir, '.orca-relay-state.json')).mode & 0o777, 0o600);

    // Pi: models/settings generated, original defaults recorded
    const piModels = path.join(piAgentDir, 'models.json');
    const piSettings = path.join(piAgentDir, 'settings.json');
    assert.ok(JSON.parse(fs.readFileSync(piModels, 'utf8')).providers['orca-gateway']);
    assert.equal(JSON.parse(fs.readFileSync(piSettings, 'utf8')).defaultProvider, 'orca-gateway');

    // CodeBuddy shim has CODEBUDDY_* env
    const cbShim = fs.readFileSync(path.join(pkgvar, 'bin', 'codebuddy'), 'utf8');
    assert.ok(cbShim.includes("export CODEBUDDY_BASE_URL="));
    assert.ok(cbShim.includes("export CODEBUDDY_API_KEY="));
    assert.ok(cbShim.includes("export CODEBUDDY_MODEL="));

    // Disable Pi cleans managed files and restores original settings; re-enable reapplies relay.
    const dis = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'pi', path: bins.pi, enabled: false },
    });
    assert.equal(dis.status, 200);
    assert.equal(fs.existsSync(path.join(pkgvar, 'bin', 'pi')), false);
    const restoredSettings = JSON.parse(fs.readFileSync(piSettings, 'utf8'));
    assert.equal(restoredSettings.defaultProvider, 'openai');
    assert.equal(restoredSettings.defaultModel, 'old-pi');
    assert.equal(restoredSettings.theme, 'dark');
    assert.equal(fs.existsSync(piModels), false);
    const en = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'pi', path: bins.pi, enabled: true },
    });
    assert.equal(en.status, 200);
    assert.ok(JSON.parse(fs.readFileSync(piModels, 'utf8')).providers['orca-gateway']);
    assert.equal(JSON.parse(fs.readFileSync(piSettings, 'utf8')).defaultProvider, 'orca-gateway');

    // Symlink escape: HOME_DIR/.pi must not be redirected outside; agent-dir config still valid.
    const piDirPath = path.join(homeDir, '.pi');
    const piBackup = path.join(homeDir, '.pi-saved');
    fs.renameSync(piDirPath, piBackup);
    fs.symlinkSync(outside, piDirPath);
    const reapplyPi = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/r1/apply', {
      headers: admin,
      body: { agent: 'pi' },
    });
    assert.equal(reapplyPi.status, 200);
    assert.equal(fs.existsSync(path.join(outside, 'agent', 'models.json')), false);
    fs.unlinkSync(piDirPath);
    fs.renameSync(piBackup, piDirPath);

    // Delete relay: CodeBuddy env/shim cleaned, Pi and OpenCode user defaults restored.
    const del = await reqUnix(sock, 'DELETE', '/app/orca-console/api/relays/r1', {
      headers: admin,
      body: { force: true },
    });
    assert.equal(del.status, 200, del.text);
    assert.equal(fs.existsSync(catalog), false);
    assert.deepEqual(options(), []);
    assert.equal(fs.existsSync(kilo), false);
    assert.equal(execFileSync(qwen, ['--list-models'], { encoding: 'utf8' }).trim(), '1.0.0');
    const settingsRaw = JSON.parse(fs.readFileSync(path.join(pkgvar, 'settings.json'), 'utf8'));
    assert.equal(settingsRaw.agents.codebuddy.env.CODEBUDDY_BASE_URL, undefined);
    assert.equal(settingsRaw.agents.codebuddy.env.CODEBUDDY_API_KEY, undefined);
    const cbShimAfter = fs.readFileSync(path.join(pkgvar, 'bin', 'codebuddy'), 'utf8');
    assert.ok(!cbShimAfter.includes('CODEBUDDY_'));

    const ocAfter = JSON.parse(fs.readFileSync(ocFile, 'utf8'));
    assert.equal(ocAfter.model, 'user-old-model');
    assert.equal(ocAfter.customField, 123);
    assert.equal(ocAfter.provider, undefined);
    assert.equal(fs.existsSync(path.join(ocDir, '.orca-relay-state.json')), false);

    const piAfter = JSON.parse(fs.readFileSync(piSettings, 'utf8'));
    assert.equal(piAfter.defaultProvider, 'openai');
    assert.equal(piAfter.defaultModel, 'old-pi');
    assert.equal(piAfter.theme, 'dark');
    assert.equal(fs.existsSync(piModels), false);
    assert.equal(fs.existsSync(path.join(piAgentDir, '.orca-relay-state.json')), false);
    assert.equal(fs.existsSync(path.join(pkgvar, 'agents', 'pi', '.pi', 'agent', 'models.json')), false);
    assert.equal(fs.existsSync(path.join(pkgvar, 'agents', 'pi', '.pi', 'agent', 'settings.json')), false);
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await new Promise((r) => { if (child.exitCode !== null) return r(); child.once('exit', r); setTimeout(r, 3000); });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('malformed configs are not overwritten, custom PI dirs are bounded, and orcaEnv injects the global proxy', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-relay-guard-'));
  const pkgvar = path.join(root, 'var');
  const appdest = path.join(root, 'app');
  const sock = path.join(appdest, 'app.sock');
  const outside = path.join(root, 'outside');
  const envDump = path.join(root, 'orca-env.txt');
  fs.mkdirSync(pkgvar, { recursive: true });
  fs.mkdirSync(appdest, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  // fake orcad server for orcaEnv proxy assertion
  const srv = path.join(pkgvar, 'server');
  fs.mkdirSync(path.join(srv, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(srv, 'orcad', 'out', 'cli'), { recursive: true });
  const fakeNode = path.join(srv, 'runtimes', 'node-test', 'bin', 'node');
  fs.mkdirSync(path.dirname(fakeNode), { recursive: true });
  fs.writeFileSync(fakeNode, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  fs.writeFileSync(path.join(srv, 'orcad', 'out', 'cli', 'index.js'), '');
  fs.writeFileSync(path.join(srv, 'bin', 'orca-ide'), `#!/bin/sh\nenv > '${envDump}'\nsleep 5\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(srv, 'VERSION'), '1.4.326\n');

  // malformed existing configs must stay untouched
  const ocDir = path.join(pkgvar, 'home', '.config', 'opencode');
  const piDir = path.join(pkgvar, 'home', '.pi', 'agent');
  fs.mkdirSync(ocDir, { recursive: true });
  fs.mkdirSync(piDir, { recursive: true });
  const brokenOc = '{ broken jsonc // comment\n';
  const brokenModels = '{ "providers": { broken\n';
  const brokenSettings = '{ broken\n';
  fs.writeFileSync(path.join(ocDir, 'opencode.json'), brokenOc);
  fs.writeFileSync(path.join(piDir, 'models.json'), brokenModels);
  fs.writeFileSync(path.join(piDir, 'settings.json'), brokenSettings);

  const fake = (id) => {
    const p = path.join(pkgvar, 'managed-agents', id, 'node_modules', '.bin', id);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '#!/bin/sh\necho "1.0.0"\n', { mode: 0o700 });
    return p;
  };
  const fakeOc = fake('opencode');
  const fakePi = fake('pi');

  const tcpPort = 43000 + Math.floor(Math.random() * 5000);
  const child = spawn(process.execPath, [serverScript], {
    env: {
      PATH: '/usr/bin:/bin',
      TRIM_PKGVAR: pkgvar,
      TRIM_APPDEST: appdest,
      CONSOLE_SOCK: sock,
      CONSOLE_PORT: String(tcpPort),
      ORCA_PORT: String(tcpPort + 1),
      ORCA_NO_AUTOSTART: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const admin = { 'X-Trim-IsAdmin': 'true' };
  try {
    await waitForSocket(sock);
    const relayRes = await reqUnix(sock, 'POST', '/app/orca-console/api/relays', {
      headers: admin,
      body: { id: 'r1', name: 'Test Relay', baseUrl: 'http://127.0.0.1:9', apiKey: 'relay-key', proxy: '', model: 'relay-model', protocol: 'openai-chat', setDefault: true },
    });
    assert.equal(relayRes.status, 201, relayRes.text);
    for (const [id, bin, extraEnv] of [
      ['opencode', fakeOc, {}],
      ['pi', fakePi, { PI_CODING_AGENT_DIR: outside }],
    ]) {
      const save = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
        headers: admin,
        body: { agent: id, path: bin, enabled: true, authMode: 'relay', env: extraEnv },
      });
      assert.equal(save.status, 200, save.text);
      const apply = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/r1/apply', {
        headers: admin,
        body: { agent: id },
      });
      assert.equal(apply.status, 200);
      assert.ok((apply.json.applied || []).includes(id), `${id} should apply despite bounded custom dir: ${apply.text}`);
      assert.equal((apply.json.skipped || []).length, 0, `${id} should not skip: ${apply.text}`);
    }
    // malformed files preserved, no state written, outside custom PI dir not written
    assert.equal(fs.readFileSync(path.join(ocDir, 'opencode.json'), 'utf8'), brokenOc);
    assert.equal(fs.readFileSync(path.join(piDir, 'models.json'), 'utf8'), brokenModels);
    assert.equal(fs.readFileSync(path.join(piDir, 'settings.json'), 'utf8'), brokenSettings);
    assert.equal(fs.existsSync(path.join(ocDir, '.orca-relay-state.json')), false);
    assert.equal(fs.existsSync(path.join(piDir, '.orca-relay-state.json')), false);
    assert.equal(fs.existsSync(path.join(outside, 'models.json')), false);

    // Valid PI_CODING_AGENT_DIR inside PKGVAR writes, cleans on dir change, and cleans on DELETE /api/relays/:id without throwing
    const piCustom1 = path.join(pkgvar, 'pi-custom-1');
    const piCustom2 = path.join(pkgvar, 'pi-custom-2');
    await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'pi', path: fakePi, enabled: true, authMode: 'relay', env: { PI_CODING_AGENT_DIR: piCustom1 } },
    });
    const applyPi1 = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/r1/apply', {
      headers: admin,
      body: { agent: 'pi' },
    });
    assert.equal(applyPi1.status, 200);
    assert.ok(applyPi1.json.applied.includes('pi'));
    assert.equal(fs.existsSync(path.join(piCustom1, 'models.json')), true);

    // Changing PI_CODING_AGENT_DIR while staying enabled+relay cleans old piCustom1!
    const switchPi = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'pi', path: fakePi, enabled: true, authMode: 'relay', env: { PI_CODING_AGENT_DIR: piCustom2 } },
    });
    assert.equal(switchPi.status, 200);
    assert.equal(fs.existsSync(path.join(piCustom1, 'models.json')), false);
    const applyPi2 = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/r1/apply', {
      headers: admin,
      body: { agent: 'pi' },
    });
    assert.ok(applyPi2.json.applied.includes('pi'));
    assert.equal(fs.existsSync(path.join(piCustom2, 'models.json')), true);

    // Uninstalling a managed copy removes its directory and clears managed relay config
    const managedPiDir = path.join(pkgvar, 'managed-agents', 'pi');
    fs.writeFileSync(path.join(managedPiDir, '.orca-managed.json'), JSON.stringify({ managed: true, version: '1.0.0', package: '@earendil-works/pi-coding-agent', binName: 'pi' }));
    const unPi = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: admin,
      body: { agent: 'pi', action: 'uninstall' },
    });
    assert.equal(unPi.status, 200);
    assert.equal(fs.existsSync(managedPiDir), false);

    // DELETE relay cleans valid custom PI dir cleanly without throwing PKVAR ReferenceError
    const delRelay = await reqUnix(sock, 'DELETE', '/app/orca-console/api/relays/r1', {
      headers: admin,
      body: { force: true },
    });
    assert.equal(delRelay.status, 200);
    assert.equal(fs.existsSync(path.join(piCustom2, 'models.json')), false);

    // orcaEnv injects effectiveGhProxy when cfg.env has none, and preserves explicit cfg.env proxy & NO_PROXY
    const setProxy = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: { ghProxy: 'http://127.0.0.1:7890' },
    });
    assert.equal(setProxy.status, 200);
    const start = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/start', { headers: admin, body: {} });
    assert.equal(start.status, 200, start.text);
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(envDump) && fs.statSync(envDump).size > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(fs.existsSync(envDump) && fs.statSync(envDump).size > 0, true, 'fake orcad should have written env');
    const envText = fs.readFileSync(envDump, 'utf8');
    assert.match(envText, /^HTTPS_PROXY=http:\/\/127\.0\.0\.1:7890$/m);
    assert.match(envText, /^HTTP_PROXY=http:\/\/127\.0\.0\.1:7890$/m);
    assert.match(envText, /^NO_PROXY=.*localhost,127\.0\.0\.1,::1/m);
    assert.match(envText, /^NODE_USE_ENV_PROXY=1$/m);

    await reqUnix(sock, 'POST', '/app/orca-console/api/orca/stop', { headers: admin, body: {} });
    await new Promise((r) => setTimeout(r, 300));
    fs.unlinkSync(envDump);
    await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: { env: { HTTPS_PROXY: 'http://127.0.0.1:8888', NO_PROXY: '.corp.local' } },
    });
    await reqUnix(sock, 'POST', '/app/orca-console/api/orca/start', { headers: admin, body: {} });
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(envDump) && fs.statSync(envDump).size > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const envText2 = fs.readFileSync(envDump, 'utf8');
    assert.match(envText2, /^HTTPS_PROXY=http:\/\/127\.0\.0\.1:8888$/m);
    assert.match(envText2, /^NO_PROXY=\.corp\.local$/m);
    assert.ok(!envText2.includes('127.0.0.1:7890'));
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await new Promise((r) => { if (child.exitCode !== null) return r(); child.once('exit', r); setTimeout(r, 3000); });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Grok uninstall removes the shim but preserves independent copies and shared DB; qwen apply clears cache', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-grok-cache-'));
  const pkgvar = path.join(root, 'var');
  const appdest = path.join(root, 'app');
  const sock = path.join(appdest, 'app.sock');
  fs.mkdirSync(pkgvar, { recursive: true });
  fs.mkdirSync(appdest, { recursive: true });

  const mkManaged = (id, pkg) => {
    const dir = path.join(pkgvar, 'managed-agents', id);
    const bin = path.join(dir, 'node_modules', '.bin', id);
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '#!/bin/sh\necho "1.0.0"\n', { mode: 0o700 });
    fs.writeFileSync(path.join(dir, '.orca-managed.json'), JSON.stringify({ managed: true, version: '1.0.0', package: pkg, binName: id }));
    return bin;
  };
  mkManaged('grok', '@xai-official/grok');
  const qwenBin = mkManaged('qwen', '@qwen-code/qwen-code');

  const homeGrokDir = path.join(pkgvar, 'home', '.grok');
  fs.mkdirSync(path.join(homeGrokDir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(homeGrokDir, 'bin', 'grok'), 'native', { mode: 0o755 });
  fs.writeFileSync(path.join(homeGrokDir, 'auth.json'), '{"ok":true}');

  // Seed stale shim for grok while leaving prev.path empty in settings.json
  const grokShim = path.join(pkgvar, 'bin', 'grok');
  fs.mkdirSync(path.dirname(grokShim), { recursive: true });
  fs.writeFileSync(grokShim, '#!/bin/sh\necho stale\n', { mode: 0o700 });
  fs.writeFileSync(path.join(pkgvar, 'settings.json'), JSON.stringify({
    relays: [{ id: 'r1', name: 'R1', baseUrl: 'http://127.0.0.1:9', apiKey: 'k1', protocol: 'openai-chat', model: 'm1', models: [{ id: 'm1', rawId: 'm1', name: 'm1' }] }],
    defaultRelayId: 'r1',
    agents: {
      grok: { enabled: false, path: '', env: {} },
      qwen: { enabled: true, path: qwenBin, authMode: 'native', env: {} },
    },
  }));

  const cacheFile = path.join(pkgvar, 'orca-profile', 'agent-model-catalog.db');
  const cacheWal = path.join(pkgvar, 'orca-profile', 'agent-model-catalog.db-wal');
  const seedCache = () => {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(cacheFile, 'stale');
    fs.writeFileSync(cacheWal, 'stale-wal');
  };

  const tcpPort = 47000 + Math.floor(Math.random() * 2000);
  const child = spawn(process.execPath, [serverScript], {
    env: {
      PATH: '/usr/bin:/bin',
      TRIM_PKGVAR: pkgvar,
      TRIM_APPDEST: appdest,
      CONSOLE_SOCK: sock,
      CONSOLE_PORT: String(tcpPort),
      ORCA_PORT: String(tcpPort + 1),
      ORCA_NO_AUTOSTART: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const admin = { 'X-Trim-IsAdmin': 'true' };
  try {
    await waitForSocket(sock);

    const independent = path.join(pkgvar, 'orca-profile/agent-runtimes/grok/private-release');
    fs.mkdirSync(path.join(independent, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(independent, '.install-complete.json'), 'private-receipt');
    fs.writeFileSync(path.join(independent, 'bin/grok'), 'private-binary', { mode: 0o700 });
    // 1) Uninstall grok with empty prev.path still removes shim, preserves shared model cache, deletes home/.grok/bin, preserves auth.json
    seedCache();
    const unRes = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: admin,
      body: { agent: 'grok', action: 'uninstall' },
    });
    assert.equal(unRes.status, 200, unRes.text);
    assert.equal(fs.existsSync(grokShim), false, 'shim must be removed even when prev.path is empty');
    assert.equal(fs.existsSync(path.join(homeGrokDir, 'bin')), false, 'home/.grok/bin must be removed');
    assert.equal(fs.existsSync(path.join(homeGrokDir, 'auth.json')), true, 'home/.grok/auth.json must be preserved');
    assert.equal(fs.readFileSync(cacheFile, 'utf8'), 'stale');
    assert.equal(fs.readFileSync(cacheWal, 'utf8'), 'stale-wal');

    const inventory = () => reqUnix(sock, 'GET', '/app/orca-console/api/agents', { headers: admin });
    const after = await inventory();
    assert.equal(after.json.agents.grok.installer.installSource, 'missing');
    assert.equal(after.json.agents.grok.grokProfileEvidence, 'receipt-and-executable');
    assert.doesNotMatch(after.text, /private-release|private-receipt|private-binary/);
    assert.equal(fs.readFileSync(path.join(independent, 'bin/grok'), 'utf8'), 'private-binary');
    fs.unlinkSync(path.join(independent, 'bin/grok'));
    assert.equal((await inventory()).json.agents.grok.grokProfileEvidence, 'partial');
    fs.unlinkSync(path.join(independent, '.install-complete.json'));
    assert.equal((await inventory()).json.agents.grok.grokProfileEvidence, 'none');

    // An older uninstall left native launchers but no managed install or shim.
    const bin = path.join(homeGrokDir, 'bin');
    const agentHome = path.join(pkgvar, 'agents/grok');
    fs.mkdirSync(agentHome, { recursive: true });
    fs.writeFileSync(path.join(agentHome, 'keep'), 'session');
    fs.mkdirSync(bin);
    const version = 'grok-1.0.122';
    fs.writeFileSync(path.join(bin, version), 'native', { mode: 0o755 });
    fs.symlinkSync(version, path.join(bin, 'grok'));
    fs.symlinkSync('./' + version, path.join(bin, 'agent'));
    fs.symlinkSync(path.join(bin, version), path.join(bin, 'gork'));
    const cleanup = (agent = 'grok') => reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: admin, body: { agent, action: 'cleanup-grok-bin' },
    });
    const residue = (await inventory()).json.agents.grok.installer;
    assert.equal(residue.installSource, 'missing');
    assert.equal(residue.grokNativeBin, 'present');
    assert.equal(residue.canUninstall, false);
    assert.equal((await cleanup('qwen')).status, 400);
    assert.ok(fs.existsSync(path.join(bin, version)));
    const cleaned = await cleanup();
    assert.equal(cleaned.status, 200);
    assert.match(cleaned.json.msg, /刷新 Agent/);
    assert.equal(fs.existsSync(bin), false);
    assert.equal((await inventory()).json.agents.grok.installer.grokNativeBin, 'absent');
    assert.equal((await cleanup()).status, 200);
    assert.equal(fs.readFileSync(path.join(homeGrokDir, 'auth.json'), 'utf8'), '{"ok":true}');
    assert.equal(fs.readFileSync(path.join(agentHome, 'keep'), 'utf8'), 'session');
    assert.equal(fs.readFileSync(cacheFile, 'utf8'), 'stale');
    assert.equal(fs.readFileSync(cacheWal, 'utf8'), 'stale-wal');

    // 2) Applying relay to qwen alone clears agent-model-catalog.db*
    seedCache();
    const applyQwen = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/r1/apply', {
      headers: admin,
      body: { agent: 'qwen' },
    });
    assert.equal(applyQwen.status, 200, applyQwen.text);
    assert.deepEqual(applyQwen.json.applied, ['qwen']);
    assert.equal(fs.existsSync(cacheFile), false, 'applying qwen alone must clear agent-model-catalog.db');
    assert.equal(fs.existsSync(cacheWal), false, 'applying qwen alone must clear agent-model-catalog.db-wal');
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await new Promise((r) => { if (child.exitCode !== null) return r(); child.once('exit', r); setTimeout(r, 3000); });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Gemini explicit unbind survives restart and rescan; CodeBuddy credentials remain unverified', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-unbound-'));
  const sock = path.join(root, 'console.sock');
  const settings = path.join(root, 'settings.json');
  const read = () => JSON.parse(fs.readFileSync(settings));
  const binary = id => {
    const file = path.join(root, 'managed-agents', id, 'node_modules/.bin', id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '#!/bin/sh\necho 1.0.0\n', { mode: 0o700 });
    return file;
  };
  const models = Array.from({ length: 18 }, (_, i) => ({ id: 'group/m' + i, rawId: 'models/group/m' + i }));
  const seed = {
    defaultRelayId: 'free',
    relays: [{ id: 'free', name: 'Free', protocol: 'auto', model: 'gpt', models: [{ id: 'gpt' }],
      apiKey: 'dummy', baseUrl: 'http://127.0.0.1:9', geminiDiscovery: { models } }],
    agents: {
      gemini: { enabled: true, path: binary('gemini'), env: {}, authMode: 'relay' },
      antigravity: { enabled: true, path: binary('antigravity'), env: {}, authMode: 'native' },
      codebuddy: { enabled: true, path: binary('codebuddy'), env: {}, authMode: 'native' },
    },
  };
  fs.writeFileSync(settings, JSON.stringify(seed));
  const api = (route, body) => reqUnix(sock, body ? 'POST' : 'GET', '/app/orca-console/api/agents' + route,
    { headers: { 'X-Trim-IsAdmin': 'true' }, body });
  let child;
  async function stop() {
    if (child && child.exitCode === null) await new Promise(resolve => {
      child.once('exit', resolve);
      child.kill('SIGTERM');
    });
  }
  t.after(async () => { await stop(); fs.rmSync(root, { recursive: true, force: true }); });
  async function start() {
    fs.rmSync(sock, { force: true });
    child = spawn(process.execPath, [serverScript], { env: {
      PATH: '/usr/bin:/bin', TRIM_PKGVAR: root, TRIM_APPDEST: root, CONSOLE_SOCK: sock,
      ORCA_NO_AUTOSTART: '1',
    }, stdio: 'ignore' });
    await waitForSocket(sock);
    await api('/rescan', {});
    return (await api('')).json.agents;
  }
  let agents = await start();
  assert.equal(agents.gemini.relayId, '');
  assert.equal(agents.antigravity.loggedIn, null);
  const agy = agents.antigravity;
  assert.ok(agy.nativeCommand.includes(path.join(root, 'bin/agy')));
  fs.writeFileSync(seed.agents.antigravity.path, '#!/bin/sh\necho "$HOME $*"\n');
  for (const flag of ['--status', '--no-browser']) {
    const out = execFileSync('/bin/sh', ['-c', agy.nativeCommand + ' ' + flag],
      { env: { HOME: '/wrong', PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
    assert.equal(out.trim(), path.join(root, 'home') + ' login ' + flag);
  }
  assert.equal(agents.codebuddy.loggedIn, null);
  assert.equal(agents.codebuddy.nativeAuthSupported, false);
  assert.equal(agents.codebuddy.authFile, '');
  for (const rel of ['.codebuddy/auth.json', '.local/share/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info']) {
    const file = path.join(root, 'home', rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"identity":"private-fixture"}', { mode: 0o600 });
    const status = await api('');
    assert.equal(status.json.agents.codebuddy.loggedIn, null);
    assert.equal(status.json.agents.codebuddy.authFile, rel);
    assert.ok(!status.text.includes('private-fixture'));
    fs.unlinkSync(file);
  }
  await stop();
  const first = read();
  delete first.agents.gemini.authMode;
  fs.writeFileSync(settings, JSON.stringify(first));
  agents = await start();
  assert.equal(agents.gemini.relayId, 'free');
  assert.equal((await api('/gemini/unbind', { relayId: 'stale' })).status, 409);
  assert.equal(read().agents.gemini.relayId, 'free');
  const clear = await api('/gemini/unbind', { relayId: 'free' });
  assert.equal(clear.status, 200);
  assert.equal(read().agents.gemini.authMode, 'relay');
  assert.equal(read().agents.gemini.relayId, undefined);
  await stop();
  agents = await start();
  assert.equal(agents.gemini.relayId, '');
  assert.equal(agents.gemini.relayApplied, false);
  assert.equal(read().relays[0].geminiDiscovery.models.length, 18);
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'bin/gemini'), 'utf8'), /GEMINI_API_KEY|GEMINI_MODEL/);
  const reapply = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/free/apply', {
    headers: { 'X-Trim-IsAdmin': 'true' }, body: { agent: 'gemini', model: models[1].rawId },
  });
  assert.deepEqual(reapply.json.applied, ['gemini']);
  await stop();
  agents = await start();
  assert.equal(agents.gemini.relayModel, models[1].rawId);
});

const prefix = 'x'.repeat(200);
const ids = [prefix.slice(1), prefix, prefix + 'a', prefix + 'b'];

test('discovery preserves 199/200/201 character IDs with shared prefixes', () => {
  const models = parseModelsResponse({ data: ids.map(id => ({ id })) });
  assert.deepEqual(models.map(m => m.rawId), ids);
});

async function codexFixture(t, authMode = 'relay', current = 'chosen') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-codex-'));
  const sock = path.join(root, 'app.sock');
  const settings = path.join(root, 'settings.json');
  const bin = path.join(root, 'managed-agents/codex/node_modules/.bin/codex');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/bin/sh\necho 1.0.0\n', { mode: 0o700 });
  const relay = { id: 'r', name: 'Local', baseUrl: 'http://127.0.0.1:9', apiKey: 'fixture', model: ids[2],
    models: [...ids, 'chosen'].map(id => ({ id, rawId: id })) };
  fs.writeFileSync(settings, JSON.stringify({ relays: [relay], defaultRelayId: 'r',
    agents: { codex: { path: bin, enabled: true, authMode, ...(authMode === 'relay' ? { relayId: 'r', relayModel: current } : {}) } } }));
  const fault = path.join(root, 'fail');
  const preload = path.join(root, 'fault.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs'), rename = fs.renameSync;
    fs.renameSync = (src, dest) => {
      const file = __dirname + '/fail';
      if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === dest) {
        fs.unlinkSync(file);
        throw new Error('injected rename failure');
      }
      return rename(src, dest);
    };
  `);
  const child = spawn(process.execPath, ['-r', preload, serverScript], { stdio: 'ignore',
    env: { PATH: '/usr/bin:/bin', TRIM_PKGVAR: root, TRIM_APPDEST: root, CONSOLE_SOCK: sock,
      CONSOLE_PORT: String(48000 + Math.floor(Math.random() * 4000)), ORCA_NO_AUTOSTART: '1' } });
  t.after(async () => {
    if (child.kill()) await new Promise(resolve => child.once('exit', resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  await waitForSocket(sock);
  const api = async (url, body) => (await reqUnix(sock, body ? 'POST' : 'GET', '/app/orca-console/api/' + url,
    { headers: { 'X-Trim-IsAdmin': 'true' }, body })).json;
  const update = async model => {
    const result = await reqUnix(sock, 'PUT', '/app/orca-console/api/relays/r', {
      headers: { 'X-Trim-IsAdmin': 'true' }, body: { model, models: relay.models, reapplyBound: true },
    });
    assert.equal(result.status, 200);
  };
  return { root, settings, fault, update, sock, apply: model => api('relays/r/apply', { agent: 'codex', model }),
    state: async () => (await api('agents')).agents.codex };
}

test('legacy selection survives same-site reapply until explicit default', async t => {
  const { apply, state, settings, root, update } = await codexFixture(t);
  await update(ids[3]);
  assert.equal((await state()).relayModel, 'chosen');
  await update(ids[2]);
  await apply();
  assert.equal((await state()).relayModel, 'chosen');
  await apply('');
  assert.equal((await state()).relayModel, ids[2]);
  await apply(ids[3]);
  await apply();
  assert.equal((await state()).relayModel, ids[3]);
  const saved = JSON.parse(fs.readFileSync(settings));
  assert.deepEqual(saved.relays[0].models.map(m => m.id), [...ids, 'chosen']);
  assert.equal(saved.agents.codex.relayModel, ids[3]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'agents/codex-models.json'))).models.find(m => m.priority === 0).slug, ids[3]);
  for (const dir of ['home', 'agents/codex']) {
    assert.ok(fs.readFileSync(path.join(root, dir, '.codex/config.toml'), 'utf8').includes('model = "' + ids[3] + '"'));
  }
});

test('missing legacy selection falls back to default', async t => {
  const { apply, state } = await codexFixture(t, 'relay', 'gone');
  await apply();
  assert.equal((await state()).relayModel, ids[2]);
});

for (const failure of ['marker', 'home', 'shim', 'settings']) {
  test('Codex preserves native binding and files on failure at ' + failure, async t => {
    const { root, settings, fault, apply, state } = await codexFixture(t, 'native');
    const shim = path.join(root, 'bin/codex');
    const home = path.join(root, 'home/.codex/config.toml');
    const files = [home, path.join(root, 'agents/codex/.codex/config.toml'), path.join(root, 'agents/codex-models.json'), home + '.bak'];
    for (const file of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, failure === 'marker' && file === home ? '# orca-console-relay-top-begin\n' : '# original\n');
    }
    const before = await state();
    const snapshot = () => [...files, shim, settings].map(file => fs.existsSync(file) ? fs.readFileSync(file) : null);
    const original = snapshot();
    if (failure !== 'marker') fs.writeFileSync(fault, { shim, settings, home }[failure]);
    const response = await apply('chosen');
    if (failure === 'settings') assert.equal(response.ok, false);
    else assert.equal(response.skipped[0].agent, 'codex');
    assert.ok(!fs.existsSync(fault));
    const after = await state();
    assert.equal(after.authMode, before.authMode);
    assert.equal(after.relayId, before.relayId);
    assert.equal(after.relayModel, before.relayModel);
    assert.ok(JSON.stringify(snapshot()) === JSON.stringify(original));
  });
}

test('site protocol restrictions preserve shared Claude and Codex bindings across sync and save failure', async t => {
  const { root, settings, sock, fault } = await codexFixture(t);
  const request = async (method, route, body) => (await reqUnix(sock, method, '/app/orca-console/api/' + route, {
    headers: { 'X-Trim-IsAdmin': 'true' }, body,
  })).json;
  const messages = 'anthropic-messages', responses = 'openai-responses', chat = 'openai-chat';
  const save = protocol => request('PUT', 'relays/r', { protocol, reapplyBound: true });
  const bind = (agent, protocol) => request('POST', 'relays/r/apply', { agent, protocol });
  const bin = path.join(root, 'managed-agents/claude/node_modules/.bin/claude');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/bin/sh\necho 1.0.0\n', { mode: 0o700 });
  await request('POST', 'agents/save', { agent: 'claude', path: bin, enabled: true, authMode: 'relay', env: {} });
  assert.equal((await bind('claude', messages)).effectiveProtocols.claude, messages);
  assert.equal((await bind('codex', responses)).effectiveProtocols.codex, responses);
  const read = () => JSON.parse(fs.readFileSync(settings));
  const snapshot = id => JSON.stringify([read().agents[id], fs.readFileSync(path.join(root, 'bin', id))]);
  const options = () => fs.readFileSync(path.join(root, 'agents/claude/.claude.json'), 'utf8');
  const original = options();
  const before = snapshot('claude');
  fs.writeFileSync(fault, settings);
  const failed = await request('POST', 'relays/r/apply', { agent: 'claude', protocol: 'auto', model: 'not-saved' });
  assert.equal(failed.ok, false);
  assert.ok(snapshot('claude') === before);
  assert.equal(options(), original);
  const view = (await request('GET', 'agents')).agents.claude;
  assert.equal(view.configured.relayProtocolOverride, messages);
  assert.notEqual(view.relayModel, 'not-saved');
  const restricted = await save(responses);
  const agents = (await request('GET', 'agents')).agents;
  assert.equal(agents.claude.relayAutoProtocols.r, null);
  assert.equal(agents.codex.relayAutoProtocols.r, responses);
  assert.equal(agents.claude.compatibleRelayIds.includes('r'), false);
  assert.deepEqual(restricted.applied, ['codex']);
  assert.ok(restricted.skipped.some(s => s.agent === 'claude'));
  for (const protocol of ['auto', messages, undefined]) {
    assert.deepEqual((await bind('claude', protocol)).applied, []);
  }
  assert.ok(snapshot('claude') === before);
  const codex = snapshot('codex');
  const switched = await save(messages);
  assert.deepEqual(switched.applied, ['claude']);
  assert.deepEqual((await bind('codex', responses)).applied, []);
  assert.ok(snapshot('codex') === codex);
  assert.deepEqual((await save(chat)).applied, []);
  assert.deepEqual((await save('auto')).effectiveProtocols, { claude: messages, codex: responses });
  await request('POST', 'agents/rescan', {});
  await bind('claude');
  assert.equal(read().agents.claude.relayProtocolOverride, messages);
  assert.equal(read().agents.codex.relayProtocolOverride, responses);
  assert.ok(read().agents.claude.env.ANTHROPIC_BASE_URL);
  assert.ok(!read().agents.claude.env.OPENAI_BASE_URL);
  assert.ok(fs.readFileSync(path.join(root, 'home/.codex/config.toml'), 'utf8').includes('wire_api = "responses"'));
  fs.writeFileSync(fault, settings);
  assert.equal((await save(chat)).ok, false);
  assert.equal((await request('GET', 'relays')).relays[0].protocol, 'auto');
  assert.equal(read().relays[0].protocol, 'auto');
  await bind('claude', 'auto');
  assert.equal(read().agents.claude.relayProtocolOverride, undefined);
});

test('Codex site overrides survive refresh, reject unsupported defaults and reset on credential change', async t => {
  const { root, sock } = await codexFixture(t);
  const save = body => reqUnix(sock, 'PUT', '/app/orca-console/api/relays/r', {
    headers: { 'X-Trim-IsAdmin': 'true' }, body: { ...body, reapplyBound: true },
  });
  const catalog = () => JSON.parse(fs.readFileSync(path.join(root, 'agents/codex-models.json'))).models;
  const models = [{ id: 'chosen', reasoningLevels: ['low'], defaultEffort: 'low' }];
  const codexOverrides = { chosen: { levels: ['high'], default: 'high' } };
  const result = await save({ models, model: 'chosen', codexOverrides });
  assert.equal(result.status, 200);
  assert.deepEqual(result.json.relay.codexOverrides, codexOverrides);
  assert.equal(catalog()[0].default_reasoning_level, 'high');
  assert.equal((await save({ models: [{ id: 'chosen' }] })).status, 200);
  assert.equal(catalog()[0].default_reasoning_level, 'high');
  assert.equal((await save({ codexOverrides: { chosen: { levels: ['low'], default: 'high' } } })).status, 400);
  assert.equal(catalog()[0].default_reasoning_level, 'high');
  assert.equal((await save({ apiKey: 'replacement' })).status, 200);
  assert.deepEqual(catalog()[0].supported_reasoning_levels, []);
});

test('switching sites with identical raw IDs changes Claude labels and Codex defaults with credentials', async t => {
  const { root, settings, sock } = await codexFixture(t);
  const request = async (method, route, body) => {
    const res = await reqUnix(sock, method, '/app/orca-console/api/' + route, {
      headers: { 'X-Trim-IsAdmin': 'true' }, body,
    });
    assert.equal(res.json.ok, true, res.json.msg);
    return res.json;
  };
  const bin = path.join(root, 'managed-agents/claude/node_modules/.bin/claude');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/bin/sh\necho 1.0.0\n', { mode: 0o700 });
  await request('POST', 'agents/save', { agent: 'claude', path: bin, enabled: true, authMode: 'relay', env: {} });
  const sites = [['r', 'Local', 'fixture', 'high'], ['b', 'Other', 'another', 'low']];
  for (const [id, name, apiKey, level] of sites) {
    await request(id === 'r' ? 'PUT' : 'POST', id === 'r' ? 'relays/r' : 'relays', {
      id, name, apiKey, baseUrl: 'http://127.0.0.1:' + (id === 'r' ? 9 : 8),
      model: 'chosen', models: [{ id: 'chosen' }], auth: 'x-api-key',
      codexOverrides: { chosen: { levels: [level], default: level } },
    });
  }
  for (const [id, name, key, level] of [...sites, sites[0]]) {
    for (const [agent, protocol] of [['claude', 'anthropic-messages'], ['codex', 'openai-responses']]) {
      const result = await request('POST', 'relays/' + id + '/apply', { agent, protocol });
      assert.deepEqual(result.applied, [agent]);
    }
    const { agents } = JSON.parse(fs.readFileSync(settings));
    assert.equal(agents.claude.env.ANTHROPIC_API_KEY, key);
    assert.equal(agents.codex.env.OPENAI_API_KEY, key);
    const options = JSON.parse(fs.readFileSync(path.join(root, 'agents/claude/.claude.json'))).additionalModelOptionsCache;
    assert.deepEqual(options.map(row => row.label), ['[' + name + '] chosen']);
    const { models } = JSON.parse(fs.readFileSync(path.join(root, 'agents/codex-models.json')));
    assert.deepEqual(models.map(row => row.default_reasoning_level), [level]);
  }
});
