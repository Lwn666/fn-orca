import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverScript = path.resolve(__dirname, '..', 'app', 'console', 'server.mjs');

function reqUnix(sock, method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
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
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function reqTcp(port, method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      method,
      path: urlPath,
      headers: {
        Host: `127.0.0.1:${port}`,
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
        resolve({ status: res.statusCode, headers: res.headers, text, json });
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

function getCookie(res) {
  const sc = res.headers['set-cookie'];
  if (!sc || !sc.length) return '';
  return sc[0].split(';')[0];
}

test('console server security, masking, body limits, auth, and graceful shutdown', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-srv-test-'));
  const pkgvar = path.join(root, 'var');
  const appdest = path.join(root, 'app');
  const sock = path.join(appdest, 'app.sock');
  const fakeCli = path.join(pkgvar, 'managed-agents', 'claude', 'node_modules', '.bin', 'claude');
  fs.mkdirSync(path.dirname(fakeCli), { recursive: true });
  fs.mkdirSync(appdest, { recursive: true });
  fs.writeFileSync(fakeCli, '#!/bin/sh\necho "1.0.0"\n', { mode: 0o700 });

  // Use a high free port for TCP test
  const tcpPort = 39000 + Math.floor(Math.random() * 10000);
  const child = spawn(process.execPath, [serverScript], {
    env: {
      PATH: process.env.PATH,
      TRIM_PKGVAR: pkgvar,
      TRIM_APPDEST: appdest,
      CONSOLE_SOCK: sock,
      CONSOLE_PORT: String(tcpPort),
      ORCA_PORT: String(tcpPort + 1),
      ORCA_NO_AUTOSTART: '1',
      FN_ORCA_WORKSPACE_ORIGIN: 'https://owner.example:5667',
      FN_ORCA_WORKSPACE_UID: '42',
      FN_ORCA_WORKSPACE_LAN: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const admin = { 'X-Trim-IsAdmin': 'true' };
  try {
    await waitForSocket(sock);

    // Non-admin rejected on gateway
    const unauth = await reqUnix(sock, 'GET', '/app/orca-console/api/status');
    assert.equal(unauth.status, 403);

    // Old preview environment variables are never imported, even on a trusted socket.
    const owner = { ...admin, Host: 'owner.example', Origin: 'https://owner.example:5667',
      'X-Trim-Userid': '42', 'X-Trim-Username': 'owner', 'Sec-Fetch-Site': 'same-origin', 'X-Orca-Console': '1' };
    const daily = await reqUnix(sock, 'GET', '/app/orca-console/api/status', { headers: owner });
    assert.equal(daily.json.webWorkspace, null);
    assert.equal(daily.json.workspaceControl.enabled, false);
    assert.equal(daily.json.workspaceControl.resources, false);
    const missing = await reqUnix(sock, 'POST', '/app/orca-console/api/web-workspace/settings',
      { headers: owner, body: { origin: owner.Origin, enabled: true } });
    assert.equal(missing.status, 409);
    assert.equal(fs.existsSync(path.join(pkgvar, 'workspace-owner.json')), false);

    // Malformed Cookie percent-encoding must not crash server
    const badCookie = await reqUnix(sock, 'GET', '/app/orca-console/api/status', {
      headers: { ...admin, Cookie: 'foo=%E0%A4%A; bar=ok' },
    });
    assert.equal(badCookie.status, 200);

    // Malformed JSON returns 400
    const badJson = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: '{invalid',
    });
    assert.equal(badJson.status, 400);

    // Oversized body returns 413
    const tooBig = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: JSON.stringify({ pairingAddress: 'a'.repeat(70000) }),
    });
    assert.equal(tooBig.status, 413);

    // Save agent with API key; GET /api/agents must mask it
    const saveRes = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: {
        agent: 'claude',
        path: fakeCli,
        enabled: true,
        homeMode: 'isolated',
        env: { ANTHROPIC_API_KEY: 'sk-super-secret-value-1234', CUSTOM_FLAG: 'yes' },
        importLogin: false,
      },
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.json.ok, true);

    const list1 = await reqUnix(sock, 'GET', '/app/orca-console/api/agents', { headers: admin });
    assert.equal(list1.json.agents.claude.configured.env.ANTHROPIC_API_KEY, '••••••••');
    assert.equal(list1.json.agents.claude.configured.env.CUSTOM_FLAG, 'yes');
    assert.deepEqual(list1.json.agents.claude.configured.maskedEnvKeys, ['ANTHROPIC_API_KEY']);

    // Re-saving with masked placeholder preserves secret; disabling without env keeps env
    const resave = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: {
        agent: 'claude',
        path: fakeCli,
        enabled: true,
        homeMode: 'isolated',
        env: { ANTHROPIC_API_KEY: '••••••••', CUSTOM_FLAG: 'updated' },
        importLogin: false,
      },
    });
    assert.equal(resave.status, 200);
    const savedSettings = JSON.parse(fs.readFileSync(path.join(pkgvar, 'settings.json'), 'utf8'));
    assert.equal(savedSettings.agents.claude.env.ANTHROPIC_API_KEY, 'sk-super-secret-value-1234');
    assert.equal(savedSettings.agents.claude.env.CUSTOM_FLAG, 'updated');

    const disableRes = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'claude', path: fakeCli, enabled: false },
    });
    assert.equal(disableRes.status, 200);
    const afterDisable = JSON.parse(fs.readFileSync(path.join(pkgvar, 'settings.json'), 'utf8'));
    assert.equal(afterDisable.agents.claude.enabled, false);
    assert.equal(afterDisable.agents.claude.env.ANTHROPIC_API_KEY, 'sk-super-secret-value-1234');

    // Symlink pointing to shim path must be rejected
    const shimFile = path.join(pkgvar, 'bin', 'codex');
    fs.writeFileSync(shimFile, '#!/bin/sh\necho shim\n', { mode: 0o700 });
    const shimLink = path.join(root, 'codex-symlink');
    fs.symlinkSync(shimFile, shimLink);
    const loopRes = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'codex', path: shimLink, enabled: true, env: {} },
    });
    assert.equal(loopRes.status, 400);

    // Changing relay baseUrl with blank apiKey must NOT reuse saved key
    const currentSettings = JSON.parse(fs.readFileSync(path.join(pkgvar, 'settings.json'), 'utf8'));
    assert.equal(currentSettings.relay, undefined);
    // Write a relay template with >64KB model list via API
    const models = Array.from({ length: 600 }, (_, i) => ({
      id: `model-name-with-padding-${i}`,
      rawId: `group/model-name-with-padding-${i}`,
      name: `Model Display Name Padding ${i}`,
    }));
    const tplRes = await reqUnix(sock, 'POST', '/app/orca-console/api/relay/template', {
      headers: admin,
      body: {
        baseUrl: 'http://127.0.0.1:9',
        apiKey: 'sk-old-relay-key',
        auth: 'bearer',
        model: models[0].id,
        models,
      },
    });
    assert.equal(tplRes.status, 200);
    assert.equal(tplRes.json.ok, true);

    const switchBase = await reqUnix(sock, 'POST', '/app/orca-console/api/relay/models', {
      headers: admin,
      body: { baseUrl: 'http://127.0.0.2:9', apiKey: '' },
    });
    assert.equal(switchBase.status, 400);

    // Enabling TCP access on the same port as ORCA_PORT must be rejected
    const conflictAccess = await reqUnix(sock, 'POST', '/app/orca-console/api/access', {
      headers: admin,
      body: { tcpEnabled: true, tcpPort: tcpPort + 1, password: 'TestPassword1', sessionHours: 1 },
    });
    assert.equal(conflictAccess.status, 400);

    // Enable TCP access & test per-session logout + cross-origin rejection + login lockout
    const accessRes = await reqUnix(sock, 'POST', '/app/orca-console/api/access', {
      headers: admin,
      body: { tcpEnabled: true, tcpPort, password: 'TestPassword1', sessionHours: 1 },
    });
    assert.equal(accessRes.status, 200);

    const login1 = await reqTcp(tcpPort, 'POST', '/api/auth/login', { body: { password: 'TestPassword1' } });
    const login2 = await reqTcp(tcpPort, 'POST', '/api/auth/login', { body: { password: 'TestPassword1' } });
    assert.equal(login1.status, 200);
    assert.equal(login2.status, 200);
    const c1 = getCookie(login1);
    const c2 = getCookie(login2);

    // Cross-origin logout rejected
    const csrfLogout = await reqTcp(tcpPort, 'POST', '/api/auth/logout', {
      headers: { Cookie: c1, Origin: 'http://evil.example' },
    });
    assert.equal(csrfLogout.status, 403);

    // Same-origin logout revokes only c1, keeping c2 valid
    const out1 = await reqTcp(tcpPort, 'POST', '/api/auth/logout', {
      headers: { Cookie: c1, Origin: `http://127.0.0.1:${tcpPort}` },
    });
    assert.equal(out1.status, 200);
    assert.equal((await reqTcp(tcpPort, 'GET', '/api/status', { headers: { Cookie: c1 } })).status, 401);
    assert.equal((await reqTcp(tcpPort, 'GET', '/api/status', { headers: { Cookie: c2 } })).status, 200);

    // Repeated wrong logins trigger 429 lockout
    for (let i = 0; i < 5; i++) {
      const bad = await reqTcp(tcpPort, 'POST', '/api/auth/login', { body: { password: 'WrongPassword1' } });
      assert.equal(bad.status, 401);
    }
    const locked = await reqTcp(tcpPort, 'POST', '/api/auth/login', { body: { password: 'TestPassword1' } });
    assert.equal(locked.status, 429);
    assert.ok(locked.headers['retry-after']);

    // /api/agents/rescan includes binDir and agentsDir
    const rescan = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/rescan', { headers: admin, body: {} });
    assert.equal(rescan.status, 200);
    assert.ok(rescan.json.binDir);
    assert.ok(rescan.json.agentsDir);

    // /api/browse and /api/agents/import-login are removed in managed-only mode
    const browseGone = await reqUnix(sock, 'GET', '/app/orca-console/api/browse?path=/etc', { headers: admin });
    assert.equal(browseGone.status, 404);
    const importGone = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/import-login', { headers: admin, body: { agent: 'claude' } });
    assert.equal(importGone.status, 404);

    // Gateway HTML injects data-base="/app/orca-console"; TCP HTML injects data-base=""
    const gwHtml = await reqUnix(sock, 'GET', '/app/orca-console/');
    assert.equal(gwHtml.status, 200);
    assert.ok(gwHtml.text.includes('data-base="/app/orca-console"'));
    const tcpHtml = await reqTcp(tcpPort, 'GET', '/');
    assert.equal(tcpHtml.status, 200);
    assert.ok(tcpHtml.text.includes('data-base=""'));

    for (const sprite of [
      await reqUnix(sock, 'GET', '/app/orca-console/agents.png'),
      await reqTcp(tcpPort, 'GET', '/agents.png'),
    ]) {
      assert.equal(sprite.status, 200);
      assert.match(sprite.headers['content-type'], /^image\/png/);
      assert.equal(sprite.text, fs.readFileSync(path.join(__dirname, '../app/console/public/agents.png'), 'utf8'));
    }

    // Single-agent relay template apply rejects unknown agent and scopes to target agent
    const fakeCodex = path.join(pkgvar, 'managed-agents', 'codex', 'node_modules', '.bin', 'codex');
    fs.mkdirSync(path.dirname(fakeCodex), { recursive: true });
    fs.writeFileSync(fakeCodex, '#!/bin/sh\necho "0.1.0"\n', { mode: 0o700 });
    await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'codex', path: fakeCodex, enabled: true, env: { CUSTOM_CODEX: 'keep' } },
    });
    const unknownApply = await reqUnix(sock, 'POST', '/app/orca-console/api/relay/template/apply', {
      headers: admin,
      body: { agent: 'nonexistent-agent' },
    });
    assert.equal(unknownApply.status, 400);
    const singleApply = await reqUnix(sock, 'POST', '/app/orca-console/api/relay/template/apply', {
      headers: admin,
      body: { agent: 'codex' },
    });
    assert.equal(singleApply.status, 200);
    assert.deepEqual(singleApply.json.applied, ['codex']);

    // dsh relay template writes all 3 DSH_HOME locations, clears model cache, and sets relayApplied
    const fakeDsh = path.join(pkgvar, 'managed-agents', 'dsh', 'node_modules', '.bin', 'dsh');
    const customDshHome = path.join(pkgvar, 'custom-dsh-home');
    fs.mkdirSync(path.dirname(fakeDsh), { recursive: true });
    fs.writeFileSync(fakeDsh, '#!/bin/sh\necho "1.0.0"\n', { mode: 0o700 });
    const modelCacheFile = path.join(pkgvar, 'orca-profile', 'agent-model-catalog.db');
    fs.mkdirSync(path.dirname(modelCacheFile), { recursive: true });
    fs.writeFileSync(modelCacheFile, 'stale-cache');
    await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'dsh', path: fakeDsh, enabled: true, env: { DSH_HOME: customDshHome } },
    });
    const dshApply = await reqUnix(sock, 'POST', '/app/orca-console/api/relay/template/apply', {
      headers: admin,
      body: { agent: 'dsh' },
    });
    assert.equal(dshApply.status, 200);
    assert.deepEqual(dshApply.json.applied, ['dsh']);
    assert.equal(fs.existsSync(modelCacheFile), false, 'dsh template apply should clear model catalog cache');
    for (const dshHome of [path.join(pkgvar, 'agents', 'dsh', '.dsh'), path.join(pkgvar, 'home', '.dsh'), customDshHome]) {
      for (const profile of ['acp', 'headless', 'tui']) {
        const patchFile = path.join(dshHome, 'profiles', profile, 'cordis.patch.yml');
        assert.ok(fs.existsSync(patchFile), `missing ${patchFile}`);
        assert.ok(fs.readFileSync(patchFile, 'utf8').includes('orca-console-relay'));
        assert.equal(fs.statSync(patchFile).mode & 0o777, 0o644);
      }
      const credFile = path.join(dshHome, '.credentials.yaml');
      assert.ok(fs.existsSync(credFile), `missing ${credFile}`);
      assert.ok(fs.readFileSync(credFile, 'utf8').includes('ORCA_GATEWAY_API_KEY'));
      assert.equal(fs.statSync(credFile).mode & 0o777, 0o600);
    }

    // relayApplied detects env keys (pre-masking), dsh patch, codex config.toml, and opencode.json
    const opencodeHome = path.join(pkgvar, 'agents', 'opencode', '.config', 'opencode');
    fs.mkdirSync(opencodeHome, { recursive: true });
    fs.writeFileSync(path.join(opencodeHome, 'opencode.json'), JSON.stringify({ provider: { 'orca-gateway': {} } }));
    // Clear dsh env keys so relayApplied must detect via config file on disk
    await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'dsh', path: fakeDsh, enabled: true, env: {} },
    });
    const agentsAfter = await reqUnix(sock, 'GET', '/app/orca-console/api/agents', { headers: admin });
    assert.equal(agentsAfter.json.agents.dsh.relayApplied, true);
    assert.equal(agentsAfter.json.agents.codex.relayApplied, true);
    assert.equal(agentsAfter.json.agents.opencode.relayApplied, true);
    assert.equal(agentsAfter.json.agents.gemini.relayApplied, false);

    // /api/logs supports switching between orca-serve.log and console.log
    fs.writeFileSync(path.join(pkgvar, 'console.log'), 'console-boot-line\n');
    const cLog = await reqUnix(sock, 'GET', '/app/orca-console/api/logs?source=console&lines=50', { headers: admin });
    assert.equal(cLog.status, 200);
    assert.equal(cLog.json.source, 'console');
    assert.ok(cLog.json.log.includes('console-boot-line'));
    const oLog = await reqUnix(sock, 'GET', '/app/orca-console/api/logs?source=orca&lines=50', { headers: admin });
    assert.equal(oLog.status, 200);
    assert.equal(oLog.json.source, 'orca');

    // Multi-relay CRUD, probe, multi-provider sync, and safe deletion
    const mockRelay = http.createServer((req, res) => {
      if (req.url.startsWith('/login-page/')) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end('<html>Sign in</html>');
      }
      const u = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && u.pathname === '/v1/models') {
        if (u.searchParams.has('limit')) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'limit param rejected' }));
        }
        if (req.headers.authorization !== 'Bearer sk-mock-responses') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'expected bearer' }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'gpt-5', display_name: 'GPT-5' }] }));
      }
      if (req.method === 'POST' && u.pathname === '/v1/responses') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ id: 'resp_1', output: [{ type: 'message', content: [{ type: 'output_text', text: 'pong' }] }] }));
      }
      if (req.method === 'POST' && u.pathname === '/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ id: 'chat_1', choices: [{ message: { role: 'assistant', content: 'pong' } }] }));
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    await new Promise((resolve) => mockRelay.listen(0, '127.0.0.1', resolve));
    const mockUrl = `http://127.0.0.1:${mockRelay.address().port}`;
    try {
      // Invalid relay ID rejected
      const badId = await reqUnix(sock, 'POST', '/app/orca-console/api/relays', {
        headers: admin,
        body: { id: '__proto__', name: 'Bad', baseUrl: mockUrl, apiKey: 'sk-bad', model: 'gpt-5' },
      });
      assert.equal(badId.status, 400);

      // Create primary Responses relay and secondary Anthropic relay
      const create1 = await reqUnix(sock, 'POST', '/app/orca-console/api/relays', {
        headers: admin,
        body: { id: 'resp-main', name: 'Responses Main', baseUrl: mockUrl, apiKey: 'sk-mock-responses', auth: 'auto', protocol: 'auto', model: 'gpt-5', setDefault: true },
      });
      assert.equal(create1.status, 201);
      assert.equal(create1.json.relay.hasKey, true);
      assert.equal(create1.json.relay.apiKey, undefined);

      const create2 = await reqUnix(sock, 'POST', '/app/orca-console/api/relays', {
        headers: admin,
        body: { id: 'anth-sub', name: 'Anthropic Sub', baseUrl: 'http://127.0.0.2:9', apiKey: 'sk-anth-sub-key', auth: 'x-api-key', protocol: 'anthropic-messages', model: 'claude-sonnet-4' },
      });
      assert.equal(create2.status, 201);

      // Hold the final byte until a second request has committed.
      const sites = '/app/orca-console/api/relays';
      const change = (method, id, body = {}) => reqUnix(sock, method, sites + '/' + id, { headers: admin, body });
      const add = id => reqUnix(sock, 'POST', sites, {
        headers: admin, body: { id, name: id, baseUrl: mockUrl, apiKey: 'fixture', model: 'test' },
      });
      async function overlap(method, id, other) {
        const payload = JSON.stringify({ name: 'stale', force: true });
        let finish;
        const started = new Promise((resolve, reject) => {
          const req = http.request({
            socketPath: sock, method, path: sites + '/' + id,
            headers: { ...admin, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
          });
          req.on('error', reject);
          finish = () => new Promise((done, fail) => {
            req.on('error', fail);
            req.on('response', res => { res.resume(); done(res.statusCode); });
            req.end('}');
          });
          req.write(payload.slice(0, -1), resolve);
        });
        await started;
        await other();
        return finish();
      }
      for (const id of ['first', 'second', 'last']) assert.equal((await add(id)).status, 201);
      assert.equal(await overlap('DELETE', 'second', async () => {
        assert.equal((await change('DELETE', 'first')).status, 200);
      }), 200);
      assert.equal((await change('DELETE', 'second')).status, 404);
      assert.equal(await overlap('PUT', 'last', async () => {
        assert.equal((await change('DELETE', 'last')).status, 200);
      }), 404);
      assert.equal((await add('last')).status, 201);
      assert.equal(await overlap('DELETE', 'last', async () => {
        assert.equal((await change('PUT', 'last', { name: 'fresh' })).status, 200);
      }), 409);
      assert.equal((await change('DELETE', 'last')).status, 200);

      // A drawer preview may use this relay's existing connection, but cancelling
      // the form must not persist the discovered authentication or protocols.
      const viewSite = async () => (await reqUnix(sock, 'GET', '/app/orca-console/api/relays', { headers: admin }))
        .json.relays.find(site => site.id === 'resp-main');
      const originalSite = await viewSite();
      for (const action of ['models', 'probe']) {
        const preview = await reqUnix(sock, 'POST', `/app/orca-console/api/relays/resp-main/${action}`, {
          headers: admin, body: { previewOnly: true, model: 'gpt-5' },
        });
        assert.equal(preview.json.ok, true);
        if (action === 'probe') assert.equal(preview.json.detectedProtocols['openai-responses'].supported, true);
        assert.deepEqual(await viewSite(), originalSite);
      }

      // Fetch models falls back from ?limit=1000 (400) to plain /v1/models with bearer first
      const fetchMod = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/resp-main/models', {
        headers: admin,
        body: { baseUrl: mockUrl },
      });
      assert.equal(fetchMod.status, 200);
      assert.equal(fetchMod.json.ok, true);
      assert.equal(fetchMod.json.resolvedAuth, 'bearer');
      assert.equal(fetchMod.json.models[0].id, 'gpt-5');

      const htmlProbe = await reqUnix(sock, 'POST', '/app/orca-console/api/relay/probe', {
        headers: admin,
        body: { draftOnly: true, baseUrl: mockUrl + '/login-page', apiKey: 'mock-key', model: 'gpt-5' },
      });
      assert.equal(htmlProbe.json.resolvedAuth, null);
      assert.deepEqual(Object.values(htmlProbe.json.detectedProtocols).map((d) => d.supported), [null, null, null, null]);

      // Probe detects responses=true, chat=true, anthropic=false
      const probeRes = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/resp-main/probe', {
        headers: admin,
        body: { model: 'gpt-5' },
      });
      assert.equal(probeRes.status, 200);
      assert.equal(probeRes.json.ok, true);
      assert.equal(probeRes.json.detectedProtocols['openai-responses'].supported, true);
      assert.equal(probeRes.json.detectedProtocols['openai-chat'].supported, true);
      assert.equal(probeRes.json.detectedProtocols['anthropic-messages'].supported, false);

      // Apply resp-main to codex (responses) and dsh (multi-provider) and verify claude is skipped
      const fakeClaude = path.join(pkgvar, 'managed-agents', 'claude', 'node_modules', '.bin', 'claude');
      fs.mkdirSync(path.dirname(fakeClaude), { recursive: true });
      fs.writeFileSync(fakeClaude, '#!/bin/sh\necho "1.0.0"\n', { mode: 0o700 });
      await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
        headers: admin,
        body: { agent: 'claude', path: fakeClaude, enabled: true, env: {} },
      });
      const skipClaude = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/resp-main/apply', {
        headers: admin,
        body: { agent: 'claude' },
      });
      assert.equal(skipClaude.status, 200);
      assert.deepEqual(skipClaude.json.applied, []);
      assert.equal(skipClaude.json.skipped[0].agent, 'claude');

      const applyCodex = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/resp-main/apply', {
        headers: admin,
        body: { agent: 'codex' },
      });
      assert.equal(applyCodex.status, 200);
      assert.deepEqual(applyCodex.json.applied, ['codex']);
      const codexToml = fs.readFileSync(path.join(pkgvar, 'agents', 'codex', '.codex', 'config.toml'), 'utf8');
      assert.ok(codexToml.includes('wire_api = "responses"'));

      const applyDsh = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/resp-main/apply', {
        headers: admin,
        body: { agent: 'dsh' },
      });
      assert.equal(applyDsh.status, 200);
      assert.equal(applyDsh.json.syncedProviders.dsh, 3);
      const dshPatch = fs.readFileSync(path.join(pkgvar, 'home', '.dsh', 'profiles', 'acp', 'cordis.patch.yml'), 'utf8');
      assert.ok(dshPatch.includes('orca-gateway:'));
      assert.ok(dshPatch.includes('orca-relay-default:'));
      assert.ok(dshPatch.includes('orca-relay-anth-sub:'));
      const dshCreds = fs.readFileSync(path.join(pkgvar, 'home', '.dsh', '.credentials.yaml'), 'utf8');
      assert.ok(dshCreds.includes('ORCA_RELAY_KEY_ANTH_SUB'));

      // /api/agents/save preserves relayId/relayProtocol/relayModel
      await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
        headers: admin,
        body: { agent: 'codex', path: fakeCodex, enabled: true, env: { CUSTOM_CODEX: 'keep2' } },
      });
      const agentsBound = await reqUnix(sock, 'GET', '/app/orca-console/api/agents', { headers: admin });
      assert.equal(agentsBound.json.agents.codex.relayId, 'resp-main');
      assert.equal(agentsBound.json.agents.codex.relayProtocol, 'openai-responses');

      // Deleting bound relay returns 409 unless force: true
      const delConflict = await reqUnix(sock, 'DELETE', '/app/orca-console/api/relays/resp-main', {
        headers: admin,
        body: {},
      });
      assert.equal(delConflict.status, 409);
      assert.equal(delConflict.json.code, 'RELAY_IN_USE');

      // Deleting secondary relay cleans stale ORCA_RELAY_KEY_ANTH_SUB from dsh credentials & patch
      const delSub = await reqUnix(sock, 'DELETE', '/app/orca-console/api/relays/anth-sub', {
        headers: admin,
        body: {},
      });
      assert.equal(delSub.status, 200);
      const dshCredsAfter = fs.readFileSync(path.join(pkgvar, 'home', '.dsh', '.credentials.yaml'), 'utf8');
      assert.ok(!dshCredsAfter.includes('ORCA_RELAY_KEY_ANTH_SUB'));

      // /api/logs redacts ORCA_RELAY_KEY_*
      fs.appendFileSync(path.join(pkgvar, 'orca-serve.log'), 'ORCA_RELAY_KEY_FOO=supersecretvalue999\n');
      const redactedLog = await reqUnix(sock, 'GET', '/app/orca-console/api/logs?source=orca&lines=20', { headers: admin });
      assert.ok(!redactedLog.json.log.includes('supersecretvalue999'));
      assert.ok(redactedLog.json.log.includes('ORCA_RELAY_KEY_FOO=[已脱敏]'));

      // /api/agents/test-model: 3 protocols, manual env fallback, cross-origin guard, and error redaction
      let evilHitCount = 0;
      const mockMulti = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1');
        if (req.method === 'POST' && u.pathname === '/v1/responses') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ id: 'r1', output: [] }));
        }
        if (req.method === 'POST' && u.pathname === '/v1/chat/completions') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ id: 'c1', choices: [] }));
        }
        if (req.method === 'POST' && u.pathname === '/v1/messages') {
          if (req.headers['x-api-key'] === 'custom-leak-test-key-42') {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'invalid key custom-leak-test-key-42 sk-1234567890abcdef1234' }));
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ id: 'm1', content: [] }));
        }
        evilHitCount++;
        res.writeHead(404);
        res.end();
      });
      await new Promise((resolve) => mockMulti.listen(0, '127.0.0.1', resolve));
      const multiUrl = `http://127.0.0.1:${mockMulti.address().port}`;
      try {
        // Test openai-responses via relayId
        const tmResp = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/test-model', {
          headers: admin,
          body: { id: 'codex', relayId: 'resp-main', relayProtocol: 'openai-responses', relayModel: 'gpt-5' },
        });
        assert.equal(tmResp.status, 200);
        assert.equal(tmResp.json.ok, true);
        assert.equal(tmResp.json.protocol, 'openai-responses');
        assert.equal(tmResp.json.model, 'gpt-5');
        assert.equal(typeof tmResp.json.ms, 'number');

        // Test openai-chat via relayId
        const tmChat = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/test-model', {
          headers: admin,
          body: { id: 'dsh', relayId: 'resp-main', relayProtocol: 'openai-chat', relayModel: 'gpt-5' },
        });
        assert.equal(tmChat.status, 200);
        assert.equal(tmChat.json.ok, true);
        assert.equal(tmChat.json.protocol, 'openai-chat');

        // Save manual env on claude, test anthropic-messages via manual env fallback (no relayId)
        await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
          headers: admin,
          body: {
            agent: 'claude',
            path: fakeClaude,
            enabled: true,
            env: { ANTHROPIC_BASE_URL: multiUrl, ANTHROPIC_API_KEY: 'sk-saved-claude-secret-key', ANTHROPIC_MODEL: 'claude-sonnet-4' },
          },
        });
        const tmAnth = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/test-model', {
          headers: admin,
          body: {
            id: 'claude',
            env: { ANTHROPIC_BASE_URL: multiUrl, ANTHROPIC_API_KEY: '••••••••', ANTHROPIC_MODEL: 'claude-sonnet-4' },
          },
        });
        assert.equal(tmAnth.status, 200);
        assert.equal(tmAnth.json.ok, true);
        assert.equal(tmAnth.json.protocol, 'anthropic-messages');
        assert.equal(tmAnth.json.model, 'claude-sonnet-4');

        // Cross-origin env change with masked key MUST fail with 400 and never send saved key
        const tmCross = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/test-model', {
          headers: admin,
          body: {
            id: 'claude',
            env: { ANTHROPIC_BASE_URL: 'http://127.0.0.2:9', ANTHROPIC_API_KEY: '••••••••', ANTHROPIC_MODEL: 'claude-sonnet-4' },
          },
        });
        assert.equal(tmCross.status, 400);
        assert.equal(evilHitCount, 0);

        // Upstream error containing raw key & sk-... is redacted in msg
        const tmRedact = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/test-model', {
          headers: admin,
          body: {
            id: 'claude',
            env: { ANTHROPIC_BASE_URL: multiUrl, ANTHROPIC_API_KEY: 'custom-leak-test-key-42', ANTHROPIC_MODEL: 'claude-sonnet-4' },
          },
        });
        assert.equal(tmRedact.status, 200);
        assert.equal(tmRedact.json.ok, false);
        assert.equal(tmRedact.json.status, 401);
        assert.ok(!tmRedact.json.msg.includes('custom-leak-test-key-42'));
        assert.ok(!tmRedact.json.msg.includes('sk-1234567890abcdef1234'));
        assert.ok(tmRedact.json.msg.includes('[已脱敏]'));
      } finally {
        await new Promise((resolve) => mockMulti.close(resolve));
      }
    } finally {
      await new Promise((resolve) => mockRelay.close(resolve));
    }

    // M3: authenticated cross-origin write rejected with 403 (gateway mode)
    const csrfWrite = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: { ...admin, Origin: 'http://evil.example' },
      body: { pairingAddress: '127.0.0.1' },
    });
    assert.equal(csrfWrite.status, 403);

    // 网关 / 手机 WebView 场景：Origin 与 Host 不一致时，带控制台自定义头的请求应放行
    const csrfHeaderWrite = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: { ...admin, Origin: 'https://nas.example', 'X-Orca-Console': '1' },
      body: { pairingAddress: '127.0.0.1' },
    });
    assert.equal(csrfHeaderWrite.status, 200);
    const csrfHeaderBad = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: { ...admin, Origin: 'http://evil.example', 'X-Orca-Console': '0' },
      body: { pairingAddress: '127.0.0.1' },
    });
    assert.equal(csrfHeaderBad.status, 403);

    // M3: non-JSON Content-Type rejected with 415
    const badCt = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: { ...admin, 'Content-Type': 'text/plain' },
      body: '{"pairingAddress":"127.0.0.1"}',
    });
    assert.equal(badCt.status, 415);

    // M5: draftOnly=true on /api/relay/models and /api/relay/probe never reuses default relay key
    const draftModels = await reqUnix(sock, 'POST', '/app/orca-console/api/relay/models', {
      headers: admin,
      body: { baseUrl: 'http://127.0.0.1:9', apiKey: '', draftOnly: true },
    });
    assert.equal(draftModels.status, 400);
    const draftProbe = await reqUnix(sock, 'POST', '/app/orca-console/api/relay/probe', {
      headers: admin,
      body: { baseUrl: 'http://127.0.0.1:9', apiKey: '', model: 'gpt-5', draftOnly: true },
    });
    assert.equal(draftProbe.status, 400);

    // Graceful SIGTERM shutdown removes socket
    const exitCode = await new Promise((resolve) => {
      child.once('exit', (code) => resolve(code));
      child.kill('SIGTERM');
    });
    assert.equal(exitCode, 0);
    assert.equal(fs.existsSync(sock), false);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('server refuses startup when enabled tcpPort conflicts with ORCA_PORT and recovers server.old-* backup', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-srv-edge-'));
  try {
    // 1) Startup conflict check when cfg.access.tcpEnabled=true and tcpPort===ORCA_PORT
    const conflictVar = path.join(root, 'conflict-var');
    const conflictApp = path.join(root, 'conflict-app');
    fs.mkdirSync(conflictVar, { recursive: true });
    fs.mkdirSync(conflictApp, { recursive: true });
    fs.writeFileSync(path.join(conflictVar, 'settings.json'), JSON.stringify({
      access: { tcpEnabled: true, tcpPort: 45123, passwordHash: 'pbkdf2$120000$aa$bb', sessionHours: 24 },
    }));
    const badProc = spawn(process.execPath, [serverScript], {
      env: {
        PATH: process.env.PATH,
        TRIM_PKGVAR: conflictVar,
        TRIM_APPDEST: conflictApp,
        CONSOLE_SOCK: path.join(conflictApp, 'app.sock'),
        ORCA_PORT: '45123',
        CONSOLE_PORT: '45124',
        ORCA_NO_AUTOSTART: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const badExit = await new Promise((resolve) => badProc.once('exit', resolve));
    assert.notEqual(badExit, 0);

    // 2) Recovery of newest complete server.old-* when pkgvar/server is incomplete
    const recVar = path.join(root, 'rec-var');
    const recApp = path.join(root, 'rec-app');
    const recSock = path.join(recApp, 'app.sock');
    fs.mkdirSync(path.join(recVar, 'server'), { recursive: true }); // incomplete
    fs.mkdirSync(recApp, { recursive: true });
    const oldComplete = path.join(recVar, 'server.old-2000');
    fs.mkdirSync(path.join(oldComplete, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(oldComplete, 'bin', 'orca-ide'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.mkdirSync(path.join(oldComplete, 'orcad', 'out', 'cli'), { recursive: true });
    fs.writeFileSync(path.join(oldComplete, 'orcad', 'out', 'cli', 'index.js'), '');
    fs.mkdirSync(path.join(oldComplete, 'runtimes', 'n', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(oldComplete, 'runtimes', 'n', 'bin', 'node'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(oldComplete, 'VERSION'), '1.4.339\n');

    const recProc = spawn(process.execPath, [serverScript], {
      env: {
        PATH: process.env.PATH,
        TRIM_PKGVAR: recVar,
        TRIM_APPDEST: recApp,
        CONSOLE_SOCK: recSock,
        ORCA_PORT: '45125',
        CONSOLE_PORT: '45126',
        ORCA_NO_AUTOSTART: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      await waitForSocket(recSock);
      const st = await reqUnix(recSock, 'GET', '/app/orca-console/api/status', { headers: { 'X-Trim-IsAdmin': 'true' } });
      assert.equal(st.status, 200);
      assert.equal(st.json.version, '1.4.339');
      assert.match(st.json.consoleVersion, /^\d+\.\d+\.\d+$/);
      assert.notEqual(st.json.consoleVersion, st.json.version);
      const update = await reqUnix(recSock, 'GET', '/app/orca-console/api/orca/update/status', { headers: { 'X-Trim-IsAdmin': 'true' } });
      assert.equal(update.json.current, st.json.version);
      assert.equal(update.json.consoleVersion, st.json.consoleVersion);
      assert.equal(fs.existsSync(oldComplete), false);
    } finally {
      if (recProc.exitCode === null) {
        await new Promise((resolve) => { recProc.once('exit', resolve); recProc.kill('SIGTERM'); });
      }
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Gemini native /v1beta relay: fetch pagination, x-goog-api-key header, no URL key, probe, apply, and native restore', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-gemini-http-'));
  const pkgvar = path.join(root, 'var');
  const appdest = path.join(root, 'app');
  const sock = path.join(appdest, 'app.sock');
  fs.mkdirSync(pkgvar, { recursive: true });
  fs.mkdirSync(appdest, { recursive: true });

  const gemKey = 'AIzaMockSecretKey1234567890abcdef';
  const requests = [];
  let rejectCatalog = false;
  const mockGemini = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, keyHeader: req.headers['x-goog-api-key'], authHeader: req.headers.authorization });
    const u = new URL(req.url, 'http://127.0.0.1');
    // Strict security invariant: API key must never appear in query string
    if (u.searchParams.has('key') || u.searchParams.has('api_key') || req.url.includes(gemKey)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'URL key forbidden' } }));
    }
    if (req.method === 'GET' && u.pathname === '/v1beta/models') {
      if (req.headers['x-goog-api-key'] !== gemKey) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { status: 'INVALID_ARGUMENT', message: 'API key not valid.', details: [{ reason: 'API_KEY_INVALID' }] } }));
      }
      if (rejectCatalog) { res.writeHead(403); return res.end('forbidden'); }
      if (u.searchParams.get('pageToken') === 'page2') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          models: [
            { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1000000, outputTokenLimit: 65536 },
            { name: 'models/dev-amd/DeepSeek-V4.1-Flash', supportedGenerationMethods: ['generateContent'] },
            { name: 'opencode-zen-free/mimo-v2.6-flash-free', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/a/%2e%2e/b', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/text-embedding-004', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] },
          ],
        }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        models: [
          { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent', 'countTokens'], inputTokenLimit: 1048576, outputTokenLimit: 65536 },
        ],
        nextPageToken: 'page2',
      }));
    }
    if (req.method === 'POST' && ['/v1beta/models/gemini-2.5-pro:generateContent', '/v1beta/models/dev-amd/DeepSeek-V4.1-Flash:generateContent'].includes(u.pathname)) {
      if (req.headers['x-goog-api-key'] !== gemKey) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { status: 'INVALID_ARGUMENT', message: 'API key not valid.', details: [{ reason: 'API_KEY_INVALID' }] } }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'pong' }] }, finishReason: 'STOP' }],
      }));
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Not Found' } }));
  });
  await new Promise((resolve) => mockGemini.listen(0, '127.0.0.1', resolve));
  const gemUrl = `http://127.0.0.1:${mockGemini.address().port}`;

  const fakeGemini = path.join(pkgvar, 'managed-agents', 'gemini', 'node_modules', '.bin', 'gemini');
  fs.mkdirSync(path.dirname(fakeGemini), { recursive: true });
  fs.writeFileSync(fakeGemini, '#!/bin/sh\necho "1.0.0"\n', { mode: 0o700 });
  const fakeCodex = path.join(pkgvar, 'managed-agents', 'codex', 'node_modules', '.bin', 'codex');
  fs.mkdirSync(path.dirname(fakeCodex), { recursive: true });
  fs.writeFileSync(fakeCodex, '#!/bin/sh\necho "1.0.0"\n', { mode: 0o700 });

  // Pre-seed user Gemini settings & OAuth creds in isolated home
  const gemHome = path.join(pkgvar, 'agents', 'gemini', '.gemini');
  fs.mkdirSync(gemHome, { recursive: true });
  const gemSettingsFile = path.join(gemHome, 'settings.json');
  const gemOauthFile = path.join(gemHome, 'oauth_creds.json');
  fs.writeFileSync(gemSettingsFile, JSON.stringify({ theme: 'dark', security: { auth: { selectedType: 'oauth-personal' } } }, null, 2));
  fs.writeFileSync(gemOauthFile, JSON.stringify({ access_token: 'keep-me' }));

  const tcpPort = 46000 + Math.floor(Math.random() * 2000);
  const proc = spawn(process.execPath, [serverScript], {
    env: {
      PATH: process.env.PATH,
      TRIM_PKGVAR: pkgvar,
      TRIM_APPDEST: appdest,
      CONSOLE_SOCK: sock,
      ORCA_PORT: String(tcpPort),
      CONSOLE_PORT: String(tcpPort + 1),
      ORCA_NO_AUTOSTART: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const admin = { 'X-Trim-IsAdmin': 'true' };
  try {
    await waitForSocket(sock);

    // Save gemini & codex agents
    assert.equal((await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'gemini', path: fakeGemini, enabled: true, authMode: 'native', env: {} },
    })).status, 200);
    assert.equal((await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'codex', path: fakeCodex, enabled: true, authMode: 'native', env: {} },
    })).status, 200);

    // Reject baseUrl with ?key=...
    const badBase = await reqUnix(sock, 'POST', '/app/orca-console/api/relays', {
      headers: admin,
      body: { id: 'gem-bad', name: 'Bad', baseUrl: `${gemUrl}/v1beta?key=${gemKey}`, apiKey: gemKey, protocol: 'gemini', model: 'gemini-2.5-pro' },
    });
    assert.equal(badBase.status, 400);

    // Create native Gemini relay (strips /v1beta)
    const created = await reqUnix(sock, 'POST', '/app/orca-console/api/relays', {
      headers: admin,
      body: { id: 'gem-main', name: 'Gemini Native', baseUrl: `${gemUrl}/v1beta`, apiKey: gemKey, auth: 'auto', protocol: 'gemini', model: 'models/gemini-2.5-pro', setDefault: true },
    });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.json.relay.baseUrl, gemUrl);
    assert.equal(created.json.relay.hasKey, true);

    const preview = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/gem-main/models', {
      headers: admin, body: { previewOnly: true, protocol: 'gemini' },
    });
    assert.equal(preview.json.ok, true);
    const previewId = preview.json.previewId;
    assert.match(previewId, /^[a-f0-9-]{36}$/);
    const readSite = async () => (await reqUnix(sock, 'GET', '/app/orca-console/api/relays', { headers: admin }))
      .json.relays.find(site => site.id === 'gem-main');
    assert.ok(!(await readSite()).geminiDiscovery?.models?.length);
    const savePreview = body => reqUnix(sock, 'PUT', '/app/orca-console/api/relays/gem-main', {
      headers: admin, body: { previewId, ...body },
    });
    assert.equal((await savePreview({ auth: 'bearer' })).status, 400);
    assert.equal((await savePreview({ previewId: 'expired' })).status, 400);
    assert.ok(!(await readSite()).geminiDiscovery?.models?.length);
    assert.equal((await savePreview({})).status, 200);
    assert.equal((await readSite()).geminiDiscovery.models.length, 4);

    // Fetch models paginates & filters generateContent, uses x-goog-api-key header, never puts key in URL
    const fetched = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/gem-main/models', {
      headers: admin,
      body: { protocol: 'gemini' },
    });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.json.ok, true);
    assert.equal(fetched.json.resolvedAuth, 'x-goog-api-key');
    assert.deepEqual(fetched.json.models.map((m) => m.id).sort(), ['dev-amd/DeepSeek-V4.1-Flash', 'gemini-2.5-flash', 'gemini-2.5-pro', 'opencode-zen-free/mimo-v2.6-flash-free']);

    const auto = await reqUnix(sock, 'POST', '/app/orca-console/api/relay/models', {
      headers: admin, body: { draftOnly: true, baseUrl: gemUrl + '/v1beta/', apiKey: gemKey, protocol: 'auto' },
    });
    assert.deepEqual(auto.json.models, fetched.json.models);
    // Probe detects gemini=true
    const probed = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/gem-main/probe', {
      headers: admin,
      body: { model: 'models/gemini-2.5-pro' },
    });
    assert.equal(probed.status, 200);
    assert.deepEqual(Object.keys(probed.json.detectedProtocols), ['gemini']);
    assert.equal(probed.json.detectedProtocols.gemini.supported, true);
    assert.equal(probed.json.resolvedAuth, 'x-goog-api-key');

    // Invalid key 400 API_KEY_INVALID -> authError: true, supported: null
    const badProbe = await reqUnix(sock, 'POST', '/app/orca-console/api/relay/probe', {
      headers: admin,
      body: { draftOnly: true, baseUrl: gemUrl, apiKey: 'wrong-key-1234', auth: 'x-goog-api-key', model: 'gemini-2.5-pro' },
    });
    assert.equal(badProbe.status, 200);
    assert.equal(badProbe.json.detectedProtocols.gemini.authError, true);
    assert.equal(badProbe.json.detectedProtocols.gemini.supported, null);

    // Illegal modelId rejected without making request to mock server
    const beforeIllegal = requests.length;
    const illegalTest = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/test-model', {
      headers: admin,
      body: { id: 'gemini', relayId: 'gem-main', relayProtocol: 'gemini', relayModel: '../etc/passwd' },
    });
    assert.equal(illegalTest.status, 200);
    assert.equal(illegalTest.json.ok, false);
    assert.equal(requests.length, beforeIllegal, 'illegal modelId must not trigger HTTP request');

    // Verify no request ever carried key= in URL
    assert.ok(requests.length > 0);
    for (const r of requests) {
      assert.ok(!r.url.includes('key='), `key leaked in URL: ${r.url}`);
      assert.ok(!r.url.includes(gemKey), `secret leaked in URL: ${r.url}`);
    }

    // Apply to gemini succeeds, writes shim + .gemini/settings.json; applying to codex skips cleanly
    const applyCodex = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/gem-main/apply', {
      headers: admin,
      body: { agent: 'codex' },
    });
    assert.deepEqual(applyCodex.json.applied, []);
    assert.equal(applyCodex.json.skipped[0].agent, 'codex');

    const applyGem = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/gem-main/apply', {
      headers: admin,
      body: { agent: 'gemini' },
    });
    assert.equal(applyGem.status, 200);
    assert.deepEqual(applyGem.json.applied, ['gemini']);
    assert.equal(applyGem.json.effectiveProtocols.gemini, 'gemini');

    const shimFile = path.join(pkgvar, 'bin', 'gemini');
    assert.equal(fs.statSync(shimFile).mode & 0o777, 0o700);
    const shimText = fs.readFileSync(shimFile, 'utf8');
    assert.ok(shimText.includes(`export GOOGLE_GEMINI_BASE_URL='${gemUrl}'`), shimText);
    assert.ok(shimText.includes(`export GEMINI_API_KEY='${gemKey}'`), shimText);
    assert.ok(shimText.includes("export GEMINI_MODEL='gemini-2.5-pro'"), shimText);
    assert.ok(!shimText.includes('/v1beta'), 'GOOGLE_GEMINI_BASE_URL must not contain /v1beta');

    const settingsAfterApply = JSON.parse(fs.readFileSync(gemSettingsFile, 'utf8'));
    assert.equal(settingsAfterApply.theme, 'dark');
    assert.equal(settingsAfterApply.security.auth.selectedType, 'gemini-api-key');

    assert.equal(settingsAfterApply.modelConfigs.modelDefinitions['gemini-2.5-pro'].displayName,
      '[Gemini Native] Gemini 2.5 Pro');
    const cache = path.join(pkgvar, 'orca-profile', 'agent-model-catalog.db');
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    fs.writeFileSync(cache, 'stale');
    const change = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/gem-main/apply', {
      headers: admin, body: { agent: 'gemini', model: 'models/dev-amd/DeepSeek-V4.1-Flash' },
    });
    assert.deepEqual(change.json.applied, ['gemini']);
    assert.equal(fs.existsSync(cache), false);
    assert.equal(JSON.parse(fs.readFileSync(gemSettingsFile)).model.name, 'dev-amd/DeepSeek-V4.1-Flash');
    assert.match(fs.readFileSync(shimFile, 'utf8'), /GEMINI_MODEL='dev-amd\/DeepSeek-V4.1-Flash'/);
    const check = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/test-model', {
      headers: admin, body: { id: 'gemini', relayId: 'gem-main', relayProtocol: 'gemini', relayModel: 'models/dev-amd/DeepSeek-V4.1-Flash' },
    });
    assert.equal(check.json.ok, true);
    assert.ok(requests.some(r => r.url === '/v1beta/models/dev-amd/DeepSeek-V4.1-Flash:generateContent'));
    const before = [shimFile, gemSettingsFile].map(f => fs.readFileSync(f, 'utf8'));
    rejectCatalog = true;
    const failure = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/gem-main/models', {
      headers: admin, body: { protocol: 'gemini' },
    });
    assert.equal(failure.json.ok, false);
    const blocked = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/gem-main/apply', {
      headers: admin, body: { agent: 'gemini' },
    });
    assert.deepEqual(blocked.json.applied, []);
    assert.match(blocked.json.skipped[0].reason, /拉取失败/);
    assert.deepEqual([shimFile, gemSettingsFile].map(f => fs.readFileSync(f, 'utf8')), before);
    // Saving a generic list or changing credentials cannot prove native compatibility.
    const count = requests.length;
    const generic = await reqUnix(sock, 'POST', '/app/orca-console/api/relays', {
      headers: admin, body: { id: 'mixed', baseUrl: gemUrl, apiKey: 'other-dummy', protocol: 'auto',
        model: 'gpt-test', models: [{ id: 'gpt-test' }], geminiDiscovery: { models: fetched.json.models } },
    });
    assert.equal(generic.status, 201);
    assert.equal(generic.json.relay.geminiDiscovery, null);
    const wrong = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/mixed/apply', {
      headers: admin, body: { agent: 'gemini', protocol: 'gemini' },
    });
    assert.deepEqual(wrong.json.applied, []);
    assert.match(wrong.json.skipped[0].reason, /OpenAI/);
    assert.equal(requests.length, count);
    assert.deepEqual([shimFile, gemSettingsFile].map(f => fs.readFileSync(f, 'utf8')), before);
    rejectCatalog = false;
    await reqUnix(sock, 'POST', '/app/orca-console/api/relays/gem-main/models', {
      headers: admin, body: { protocol: 'gemini' },
    });
    const refreshed = await reqUnix(sock, 'GET', '/app/orca-console/api/relays', { headers: admin });
    assert.equal(refreshed.json.relays.find(r => r.id === 'gem-main').geminiDiscovery.models.length, 4);
    const rotated = await reqUnix(sock, 'PUT', '/app/orca-console/api/relays/gem-main', {
      headers: admin, body: { apiKey: 'changed-dummy' },
    });
    assert.equal(rotated.json.relay.geminiDiscovery, null);
    // Switch back to native -> strips env, restores settings.json, preserves oauth_creds.json
    const nativeRes = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'gemini', path: fakeGemini, enabled: true, authMode: 'native', env: {} },
    });
    assert.equal(nativeRes.status, 200);
    const shimAfterNative = fs.readFileSync(shimFile, 'utf8');
    assert.ok(!shimAfterNative.includes('GEMINI_API_KEY'));
    assert.ok(!shimAfterNative.includes('GOOGLE_GEMINI_BASE_URL'));
    const settingsAfterNative = JSON.parse(fs.readFileSync(gemSettingsFile, 'utf8'));
    assert.equal(settingsAfterNative.theme, 'dark');
    assert.equal(settingsAfterNative.modelConfigs, undefined);
    assert.equal(settingsAfterNative.experimental, undefined);
    assert.equal(settingsAfterNative.model, undefined);
    assert.equal(settingsAfterNative.security.auth.selectedType, 'oauth-personal');
    assert.equal(fs.existsSync(gemOauthFile), true);
  } finally {
    if (proc.exitCode === null) {
      await new Promise((resolve) => { proc.once('exit', resolve); proc.kill('SIGTERM'); });
    }
    mockGemini.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
