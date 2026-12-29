import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  parseClaudeAuthStatusOutput,
  parseCodexLoginStatusOutput,
  parseCodexDevicePromptOutput,
  parseClaudeLoginUrlOutput,
} from '../app/console/lib/native-auth.mjs';
import { stripRelayManagedEnv } from '../app/console/lib/relay.mjs';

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

test('native auth output parsers handle Claude JSON and Codex device prompt', () => {
  assert.deepEqual(parseClaudeAuthStatusOutput('{"loggedIn":true,"authMethod":"claudeai","email":"a@b.c"}'), {
    loggedIn: true, method: 'claudeai', account: 'a@b.c', message: '已登录',
  });
  assert.equal(parseClaudeAuthStatusOutput('{"loggedIn":false,"authMethod":"none"}').loggedIn, false);
  assert.equal(parseClaudeAuthStatusOutput('not json').loggedIn, false);

  assert.equal(parseCodexLoginStatusOutput('Not logged in').loggedIn, false);
  const codexOk = parseCodexLoginStatusOutput('Logged in using ChatGPT\nperson@example.com\n');
  assert.equal(codexOk.loggedIn, true);
  assert.equal(codexOk.account, 'person@example.com');

  const codexPrompt = parseCodexDevicePromptOutput(
    '\x1b[94mhttps://auth.openai.com/codex/device\x1b[0m\nEnter this one-time code \x1b[90mSR97-HOC9V\x1b[0m\n',
  );
  assert.equal(codexPrompt.url, 'https://auth.openai.com/codex/device');
  assert.equal(codexPrompt.code, 'SR97-HOC9V');

  assert.match(parseClaudeLoginUrlOutput('visit:\nhttps://claude.ai/oauth/authorize?state=x\nPaste code'), /^https:\/\/claude\.ai\/oauth\/authorize/);
});

test('stripRelayManagedEnv removes relay and proxy keys but keeps user variables', () => {
  const out = stripRelayManagedEnv({
    ANTHROPIC_BASE_URL: 'http://relay',
    ANTHROPIC_API_KEY: 'key',
    OPENAI_BASE_URL: 'http://relay/v1',
    OPENAI_API_KEY: 'key2',
    ORCA_GATEWAY_API_KEY: 'gw',
    ORCA_RELAY_KEY_DEMO: 'r',
    OPENAI_MODEL: 'm',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    ALL_PROXY: 'socks5://127.0.0.1:1080',
    NO_PROXY: 'localhost',
    NODE_USE_ENV_PROXY: '1',
    CLAUDE_CODE_MAX_RETRIES: '2',
    CUSTOM_FLAG: 'keep-me',
    OPENAI_ORG: 'org-custom',
  });
  assert.deepEqual(out, { CUSTOM_FLAG: 'keep-me', OPENAI_ORG: 'org-custom' });
});

test('real server.mjs supports native auth mode, proxy injection, and Claude native login flow', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-native-auth-'));
  const pkgvar = path.join(root, 'var');
  const appdest = path.join(root, 'app');
  const sock = path.join(appdest, 'app.sock');
  const fakeClaude = path.join(root, 'fake-claude');
  fs.mkdirSync(pkgvar, { recursive: true });
  fs.mkdirSync(appdest, { recursive: true });
  fs.writeFileSync(fakeClaude, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.0.0"; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  if [ -f "$CLAUDE_CONFIG_DIR/logged-in" ]; then
    echo '{"loggedIn":true,"authMethod":"claudeai","email":"user@example.com"}'; exit 0
  else
    echo '{"loggedIn":false,"authMethod":"none"}'; exit 1
  fi
fi
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  echo "Opening browser to sign in…"
  echo "If the browser didn't open, visit:"
  echo "https://claude.ai/oauth/authorize?state=native-test"
  echo "Paste code here if prompted >"
  read code
  if [ "$code" = "TEST-CODE" ]; then
    mkdir -p "$CLAUDE_CONFIG_DIR"
    echo ok > "$CLAUDE_CONFIG_DIR/logged-in"
    exit 0
  fi
  echo "invalid auth code"; exit 1
fi
if [ "$1" = "auth" ] && [ "$2" = "logout" ]; then
  rm -f "$CLAUDE_CONFIG_DIR/logged-in"
  exit 0
fi
exit 1
`, { mode: 0o700 });

  const tcpPort = 39000 + Math.floor(Math.random() * 10000);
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
    const setProxy = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', { headers: admin, body: { ghProxy: 'http://127.0.0.1:7891' } });
    assert.equal(setProxy.status, 200);

    // Bad authMode is rejected.
    const badMode = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'claude', path: fakeClaude, enabled: true, authMode: 'weird' },
    });
    assert.equal(badMode.status, 400);

    // Save in relay mode with relay env + proxied variables.
    const relaySave = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: {
        agent: 'claude', path: fakeClaude, enabled: true, authMode: 'relay',
        env: {
          ANTHROPIC_BASE_URL: 'http://relay.local',
          ANTHROPIC_API_KEY: 'relay-secret',
          HTTP_PROXY: 'http://127.0.0.1:9999',
          OPENAI_ORG: 'keep-me',
        },
      },
    });
    assert.equal(relaySave.status, 200);
    let shim = fs.readFileSync(path.join(pkgvar, 'bin', 'claude'), 'utf8');
    assert.ok(shim.includes('ANTHROPIC_BASE_URL'));
    assert.ok(shim.includes('HTTP_PROXY'));

    // Switch to native mode: relay env removed, global proxy injected, HOME switched to system home.
    const nativeSave = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: {
        agent: 'claude', path: fakeClaude, enabled: true, authMode: 'native',
        env: {
          ANTHROPIC_BASE_URL: 'http://relay.local',
          ANTHROPIC_API_KEY: 'relay-secret',
          OPENAI_BASE_URL: 'http://relay.local/v1',
          ORCA_GATEWAY_API_KEY: 'gw',
          HTTP_PROXY: 'http://127.0.0.1:9999',
          OPENAI_ORG: 'keep-me',
        },
      },
    });
    assert.equal(nativeSave.status, 200);
    assert.match(nativeSave.json.msg, /原生账号/);
    const list = await reqUnix(sock, 'GET', '/app/orca-console/api/agents', { headers: admin });
    assert.equal(list.json.agents.claude.authMode, 'native');
    assert.equal(list.json.agents.claude.relayId, '');
    assert.equal(list.json.agents.claude.configured.env.OPENAI_ORG, 'keep-me');
    assert.equal(list.json.agents.claude.configured.env.ANTHROPIC_BASE_URL, undefined);
    assert.equal(list.json.agents.claude.configured.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(list.json.agents.claude.configured.env.ORCA_GATEWAY_API_KEY, undefined);
    shim = fs.readFileSync(path.join(pkgvar, 'bin', 'claude'), 'utf8');
    assert.ok(!shim.includes('ANTHROPIC_BASE_URL'));
    assert.ok(!shim.includes('ANTHROPIC_API_KEY'));
    assert.ok(shim.includes("export OPENAI_ORG='keep-me'"));
    assert.ok(shim.includes("export HTTP_PROXY='http://127.0.0.1:7891'"));
    assert.ok(shim.includes(`export HOME='${path.join(pkgvar, 'home')}'`));

    // Native auth status: not logged in.
    let st = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/native-auth/status?agent=claude&force=1', { headers: admin });
    assert.equal(st.status, 200);
    assert.equal(st.json.loggedIn, false);
    assert.equal(st.json.available, true);

    // Start Claude login, wait for URL, submit code, wait for success.
    const start = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/native-auth/login', { headers: admin, body: { agent: 'claude' } });
    assert.equal(start.status, 200);
    assert.equal(start.json.ok, true);
    let url = '';
    for (let i = 0; i < 60 && !url; i++) {
      await new Promise((r) => setTimeout(r, 60));
      st = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/native-auth/status?agent=claude', { headers: admin });
      url = st.json.login?.url || '';
    }
    assert.match(url, /claude\.ai\/oauth\/authorize/);
    const badCode = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/native-auth/login/code', { headers: admin, body: { agent: 'claude', code: 'WRONG' } });
    assert.equal(badCode.status, 200); // accepted, process later fails
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 60));
      st = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/native-auth/status?agent=claude', { headers: admin });
      if (!st.json.login?.running) break;
    }
    assert.match(st.json.login?.message || '', /登录失败/);

    const start2 = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/native-auth/login', { headers: admin, body: { agent: 'claude' } });
    assert.equal(start2.status, 200);
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 60));
      st = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/native-auth/status?agent=claude', { headers: admin });
      if (st.json.login?.url) break;
    }
    const submit = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/native-auth/login/code', { headers: admin, body: { agent: 'claude', code: 'TEST-CODE' } });
    assert.equal(submit.status, 200);
    assert.equal(submit.json.ok, true);
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 60));
      st = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/native-auth/status?agent=claude', { headers: admin });
      if (!st.json.login?.running) break;
    }
    assert.equal(st.json.loggedIn, true);
    assert.match(st.json.login?.message || '', /登录成功/);
    assert.equal(fs.existsSync(path.join(pkgvar, 'home', '.claude', 'logged-in')), true);

    // Logout clears the system default native login.
    const logout = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/native-auth/logout', { headers: admin, body: { agent: 'claude' } });
    assert.equal(logout.status, 200);
    st = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/native-auth/status?agent=claude&force=1', { headers: admin });
    assert.equal(st.json.loggedIn, false);

    // Unsupported agent rejected.
    const unsupported = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/native-auth/status?agent=grok', { headers: admin });
    assert.equal(unsupported.status, 400);
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await new Promise((r) => { if (child.exitCode !== null) return r(); child.once('exit', r); setTimeout(r, 3000); });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
