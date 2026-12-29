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

  const fake = (name) => {
    const p = path.join(root, name);
    fs.writeFileSync(p, '#!/bin/sh\necho "1.0.0"\n', { mode: 0o700 });
    return p;
  };
  const bins = { opencode: fake('fake-opencode'), codebuddy: fake('fake-codebuddy'), pi: fake('fake-pi'), codex: fake('fake-codex') };

  const homeDir = path.join(pkgvar, 'home');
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
      body: { id: 'r1', name: 'Test Relay', baseUrl: 'http://127.0.0.1:9', apiKey: 'relay-key', proxy: '', model: 'relay-model', protocol: 'openai-chat', setDefault: true },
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

    // OpenCode: user model/other fields survive, relay config is active, state file 0600
    const ocFile = path.join(ocDir, 'opencode.json');
    const oc = JSON.parse(fs.readFileSync(ocFile, 'utf8'));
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
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await new Promise((r) => { if (child.exitCode !== null) return r(); child.once('exit', r); setTimeout(r, 3000); });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
