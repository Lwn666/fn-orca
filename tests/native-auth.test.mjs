import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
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
  assert.equal(parseClaudeAuthStatusOutput('{"loggedIn":true,"authMethod":"oauth_token"}').loggedIn, false);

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

test('native auth parsers strip OSC sequences, parse nested trailing JSON, enforce official host whitelist, and handle device codes safely', () => {
  // OSC 8 hyperlink sequence + CSI color
  const osc = '\x1b]8;;https://evil.example\x07\x1b[94mhttps://auth.openai.com/codex/device).\x1b[0m\n\x1b]8;;\x07One-time code: AB12CD-34EF56\n';
  const codexOsc = parseCodexDevicePromptOutput(osc);
  assert.equal(codexOsc.url, 'https://auth.openai.com/codex/device');
  assert.equal(codexOsc.code, 'AB12CD-34EF56');

  // Reject evil domains & avoid false ERROR-CODE1 match
  const evilCodex = parseCodexDevicePromptOutput('visit https://evil.example/codex/device ERROR-CODE1');
  assert.equal(evilCodex.url, '');
  assert.equal(evilCodex.code, '');

  const evilClaude = parseClaudeLoginUrlOutput('visit https://evil.example/oauth/authorize?state=x');
  assert.equal(evilClaude, '');

  // Strip trailing punctuation on Claude official hosts
  assert.equal(
    parseClaudeLoginUrlOutput('Open (https://platform.claude.com/oauth/authorize?state=ok).'),
    'https://platform.claude.com/oauth/authorize?state=ok',
  );

  // Extract LAST valid JSON object even when surrounded by noisy braces
  const noisyStatus = 'warn {not json} ok\n{"loggedIn":true,"authMethod":"claudeai","email":"real@example.com","note":"a}b"}\ntrailing {bad}';
  const parsedStatus = parseClaudeAuthStatusOutput(noisyStatus);
  assert.equal(parsedStatus.loggedIn, true);
  assert.equal(parsedStatus.account, 'real@example.com');

  // Non-JSON fallback must redact proxy credentials and tokens
  const secretErr = 'connect error via http://alice:proxysecret99@127.0.0.1:7890 with Bearer tok_abcdef123456 and sk-1234567890abcdef123456';
  const redactedClaude = parseClaudeAuthStatusOutput(secretErr);
  assert.equal(redactedClaude.loggedIn, false);
  assert.ok(!redactedClaude.message.includes('proxysecret99'));
  assert.ok(!redactedClaude.message.includes('tok_abcdef123456'));
  assert.ok(!redactedClaude.message.includes('sk-1234567890abcdef123456'));
  assert.ok(redactedClaude.message.includes('http://alice:***@127.0.0.1:7890'));

  const redactedCodex = parseCodexLoginStatusOutput('Error via socks5h://bob:codexpass88@127.0.0.1:1080\n');
  assert.equal(redactedCodex.loggedIn, false);
  assert.ok(!redactedCodex.account.includes('codexpass88'));
  assert.ok(redactedCodex.account.includes('socks5h://bob:***@127.0.0.1:1080'));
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
  const fakeClaude = path.join(pkgvar, 'managed-agents', 'claude', 'node_modules', '.bin', 'claude');
  fs.mkdirSync(path.dirname(fakeClaude), { recursive: true });
  fs.mkdirSync(appdest, { recursive: true });
  fs.writeFileSync(fakeClaude, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.0.0"; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  if [ -n "$ANTHROPIC_AUTH_TOKEN$CLAUDE_CODE_OAUTH_TOKEN$ANTHROPIC_BASE_URL" ]; then
    echo '{"loggedIn":true,"authMethod":"claudeai"}'; exit 0
  fi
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
      PATH: '/usr/bin:/bin', ANTHROPIC_AUTH_TOKEN: 'dummy', CLAUDE_CODE_OAUTH_TOKEN: 'dummy', ANTHROPIC_BASE_URL: 'https://example.invalid',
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
    assert.ok(shim.includes(`if [ -z "\${HOME:-}" ]; then export HOME='${path.join(pkgvar, 'home')}'; fi`));
    assert.ok(shim.includes(`if [ -z "\${CLAUDE_CONFIG_DIR:-}" ]; then export CLAUDE_CONFIG_DIR='${path.join(pkgvar, 'home', '.claude')}'; fi`));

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

test('real server.mjs handles Codex device auth, stdin EPIPE, duplicate submit, logout/login 409, reuse-home cleanup, defaultRelayId proxy, and shutdown', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-native-hard-'));
  const pkgvar = path.join(root, 'var');
  const appdest = path.join(root, 'app');
  const sock = path.join(appdest, 'app.sock');
  const reuseHome = path.join(root, 'old-reuse-home');
  const pidFile = path.join(root, 'codex-login.pid');
  const warmupMarker = path.join(root, 'warmup-hit');
  fs.mkdirSync(pkgvar, { recursive: true });
  fs.mkdirSync(appdest, { recursive: true });
  fs.mkdirSync(reuseHome, { recursive: true });

  const fakeCodex = path.join(pkgvar, 'managed-agents', 'codex', 'node_modules', '.bin', 'codex');
  fs.mkdirSync(path.dirname(fakeCodex), { recursive: true });
  fs.writeFileSync(fakeCodex, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.1.0"; exit 0; fi
if [ "$1" = "login" ] && [ "$2" = "status" ]; then
  if [ -f "$CODEX_HOME/logged-in" ]; then
    echo "Logged in using ChatGPT"
    echo "codex@example.com"
    exit 0
  fi
  echo "Not logged in"; exit 1
fi
if [ "$1" = "login" ] && [ "$2" = "--device-auth" ]; then
  echo $$ > "${pidFile}"
  trap '' TERM
  echo "https://auth.openai.com/codex/device"
  echo "One-time code: CODEX-12345"
  sleep 30
  exit 0
fi
if [ "$1" = "logout" ]; then
  sleep 0.5
  rm -f "$CODEX_HOME/logged-in"
  exit 0
fi
exit 1
`, { mode: 0o700 });

  const fakeClaude = path.join(pkgvar, 'managed-agents', 'claude', 'node_modules', '.bin', 'claude');
  fs.mkdirSync(path.dirname(fakeClaude), { recursive: true });
  fs.writeFileSync(fakeClaude, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.0.0"; exit 0; fi
if [ "$1" = "-p" ]; then
  echo hit > "${warmupMarker}"
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  echo "https://claude.ai/oauth/authorize?code=SECRET_CODE_1&state=STATE_TOKEN_999"
  # Close stdin immediately by exiting on second stage after brief wait
  sleep 0.1
  exec 0<&-
  sleep 0.4
  exit 1
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  echo '{"loggedIn":false}'; exit 1
fi
exit 0
`, { mode: 0o700 });

  // Seed managed marker config in HOME_DIR/.codex and user-owned auth.json (must survive!)
  const sysCodexDir = path.join(pkgvar, 'home', '.codex');
  fs.mkdirSync(sysCodexDir, { recursive: true });
  fs.writeFileSync(path.join(sysCodexDir, 'config.toml'), '# orca-console-relay: managed\nmodel = "gpt-5"\n');
  fs.writeFileSync(path.join(sysCodexDir, 'auth.json'), '{"keep":true}\n');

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

    // Create two relays: first with proxy 1111, second (default) with proxy 2222
    const r1 = await reqUnix(sock, 'POST', '/app/orca-console/api/relays', {
      headers: admin,
      body: { id: 'first-relay', name: 'First', baseUrl: 'http://127.0.0.1:9', apiKey: 'k1', proxy: 'http://127.0.0.1:1111', model: 'gpt-5', setDefault: false },
    });
    assert.equal(r1.status, 201);
    const r2 = await reqUnix(sock, 'POST', '/app/orca-console/api/relays', {
      headers: admin,
      body: { id: 'def-relay', name: 'Default', baseUrl: 'http://127.0.0.1:9', apiKey: 'k2', proxy: 'http://127.0.0.1:2222', model: 'gpt-5', setDefault: true },
    });
    assert.equal(r2.status, 201);

    // First test global ghProxy with socks5:// + single-quote creds -> safe escaping, NO NODE_USE_ENV_PROXY=1, mode 0700
    const sp = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: { ghProxy: "socks5://u'ser:p'ass@127.0.0.1:1080" },
    });
    assert.equal(sp.status, 200);

    // Save codex initially in relay mode with reuseHome pointing elsewhere
    await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'codex', path: fakeCodex, enabled: true, authMode: 'relay', env: { OPENAI_BASE_URL: 'http://127.0.0.1:9/v1', OPENAI_API_KEY: 'sk-old' } },
    });
    // Switch codex to native mode -> HOME must be pkgvar/home (NOT reuseHome), managed config.toml cleaned, auth.json preserved,
    // socks5:// proxy quoted safely, NO NODE_USE_ENV_PROXY=1, shim mode 0700
    const codexNative = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'codex', path: fakeCodex, enabled: true, authMode: 'native', env: {} },
    });
    assert.equal(codexNative.status, 200);
    assert.equal(fs.existsSync(path.join(sysCodexDir, 'config.toml')), false);
    assert.equal(fs.existsSync(path.join(sysCodexDir, 'auth.json')), true);
    const codexShimPath = path.join(pkgvar, 'bin', 'codex');
    assert.equal(fs.statSync(codexShimPath).mode & 0o777, 0o700);
    const codexShim = fs.readFileSync(codexShimPath, 'utf8');
    assert.ok(codexShim.includes(`if [ -z "\${HOME:-}" ]; then export HOME='${path.join(pkgvar, 'home')}'; fi`));
    assert.ok(codexShim.includes(`if [ -z "\${CODEX_HOME:-}" ]; then export CODEX_HOME='${sysCodexDir}'; fi`));
    assert.ok(codexShim.includes("export HTTP_PROXY='socks5://u'\\''ser:p'\\''ass@127.0.0.1:1080'"));
    assert.ok(!codexShim.includes('NODE_USE_ENV_PROXY'));

    // Switching claude to native mode with stale ANTHROPIC_BASE_URL must NOT trigger warmUpClaude
    const claudeNative = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'claude', path: fakeClaude, enabled: true, authMode: 'native', env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' } },
    });
    assert.equal(claudeNative.status, 200);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(fs.existsSync(warmupMarker), false, 'warmUpClaude must not run in native mode');

    // Clear ghProxy so effectiveGhProxy() falls back to defaultRelayId (2222, NOT first-relay 1111)
    await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: { ghProxy: '' },
    });
    // PUT /api/relays/:id with reapplyBound must NOT overwrite native codex, and DOES refresh shim to 3333 with NODE_USE_ENV_PROXY=1
    const putRelay = await reqUnix(sock, 'PUT', '/app/orca-console/api/relays/def-relay', {
      headers: admin,
      body: { baseUrl: 'http://127.0.0.1:9', model: 'gpt-5', reapplyBound: true, proxy: 'http://127.0.0.1:3333' },
    });
    assert.equal(putRelay.status, 200);
    assert.ok(!putRelay.json.applied.includes('codex'));
    const codexShimUpdated = fs.readFileSync(codexShimPath, 'utf8');
    assert.ok(codexShimUpdated.includes("export HTTP_PROXY='http://127.0.0.1:3333'"));
    assert.ok(codexShimUpdated.includes("export NODE_USE_ENV_PROXY='1'"));
    assert.ok(!codexShimUpdated.includes('127.0.0.1:1111'));

    // Claude login: URL/code cleared on failure, error redacted, duplicate submit rejected, stdin EPIPE safe
    await reqUnix(sock, 'POST', '/app/orca-console/api/agents/native-auth/login', { headers: admin, body: { agent: 'claude' } });
    let claudeSt = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const sr = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/native-auth/status?agent=claude', { headers: admin });
      claudeSt = sr.json;
      if (claudeSt.login?.url) break;
    }
    const sub1 = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/native-auth/login/code', { headers: admin, body: { agent: 'claude', code: 'FIRST' } });
    assert.equal(sub1.status, 200);
    const sub2 = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/native-auth/login/code', { headers: admin, body: { agent: 'claude', code: 'SECOND' } });
    assert.equal(sub2.status, 400);
    assert.match(sub2.json.msg, /请勿重复提交/);
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const sr = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/native-auth/status?agent=claude', { headers: admin });
      claudeSt = sr.json;
      if (!claudeSt.login?.running) break;
    }
    assert.equal(claudeSt.login.url, '');
    assert.equal(claudeSt.login.code, '');
    assert.ok(!String(claudeSt.login.error || '').includes('SECRET_CODE_1'));
    assert.ok(!String(claudeSt.login.error || '').includes('STATE_TOKEN_999'));

    // Concurrent logout and login returns 409
    const logoutPromise = reqUnix(sock, 'POST', '/app/orca-console/api/agents/native-auth/logout', { headers: admin, body: { agent: 'codex' } });
    await new Promise((r) => setTimeout(r, 80));
    const conflictLogin = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/native-auth/login', { headers: admin, body: { agent: 'codex' } });
    assert.equal(conflictLogin.status, 409);
    await logoutPromise;

    // Codex device auth starts, prompts code, and server SIGTERM shutdown kills stubborn child process group
    const codexStart = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/native-auth/login', { headers: admin, body: { agent: 'codex' } });
    assert.equal(codexStart.status, 200);
    let codexSt = null;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const sr = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/native-auth/status?agent=codex', { headers: admin });
      codexSt = sr.json;
      if (codexSt.login?.code) break;
    }
    assert.equal(codexSt.login.code, 'CODEX-12345');
    assert.equal(codexSt.login.url, 'https://auth.openai.com/codex/device');
    const loginPid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    assert.ok(loginPid > 0);

    const exitCode = await new Promise((resolve) => {
      child.once('exit', resolve);
      child.kill('SIGTERM');
    });
    assert.equal(exitCode, 0);
    let alive = true;
    try { process.kill(loginPid, 0); } catch { alive = false; }
    assert.equal(alive, false, 'shutdown should terminate stubborn codex login child');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await new Promise((r) => { if (child.exitCode !== null) return r(); child.once('exit', r); setTimeout(r, 3000); });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('frontend app.js clears nativeAuthPollTimer on tab switch/logout, skips optimistic logout on error, guards agent switch, and rejects evil login URLs', async () => {
  const appSource = fs.readFileSync(path.resolve(__dirname, '..', 'app', 'console', 'public', 'app.js'), 'utf8');
  const authUxSource = fs.readFileSync(path.resolve(__dirname, '..', 'app', 'console', 'public', 'auth-ux.js'), 'utf8');
  const elements = new Map();
  const makeEl = (id) => {
    if (elements.has(id)) return elements.get(id);
    const listeners = new Map();
    const classSet = new Set();
    const el = {
      id,
      value: '',
      textContent: '',
      innerHTML: '',
      hidden: false,
      disabled: false,
      open: false,
      checked: false,
      href: '',
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 100,
      tagName: id.includes('Select') || id.includes('Preset') || id === 'drawerAuthMode' ? 'SELECT' : 'DIV',
      dataset: {},
      style: {},
      attributes: new Map(),
      parentNode: { appendChild() {} },
      isConnected: true,
      options: [],
      elements: [],
      classList: {
        add: (...c) => c.forEach((x) => classSet.add(x)),
        remove: (...c) => c.forEach((x) => classSet.delete(x)),
        toggle: (x, f) => {
          const on = f === undefined ? !classSet.has(x) : !!f;
          if (on) classSet.add(x); else classSet.delete(x);
          return on;
        },
        contains: (x) => classSet.has(x),
      },
      setAttribute: (k, v) => el.attributes.set(k, String(v)),
      getAttribute: (k) => el.attributes.get(k) || null,
      removeAttribute: (k) => { el.attributes.delete(k); if (k === 'href') el.href = ''; },
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatch: async (ev, eventObj = {}) => {
        for (const fn of (listeners.get(ev) || [])) await fn(eventObj);
      },
      querySelector: () => makeEl(`${id}:child`),
      querySelectorAll: () => [],
      closest: () => null,
      appendChild: () => {},
      append: () => {},
      cloneNode: () => makeEl(`${id}:clone`),
      add: () => {},
      focus: () => {},
      select: () => {},
      scrollIntoView: () => {},
      click: () => el.onclick?.({ target: el, detail: 1, preventDefault() {} }),
    };
    elements.set(id, el);
    return el;
  };
  makeEl('tabs').querySelectorAll = () => ['agents', 'relays', 'pair', 'workbench', 'logs', 'system'].map((tab) => {
    const b = makeEl(`tabbtn-${tab}`);
    b.dataset.tab = tab;
    return b;
  });

  const makeAgent = (id, label) => ({
    id, label, cmd: id, authMode: 'native', loggedIn: true,
    configured: { enabled: true, path: `/bin/${id}`, env: {}, maskedEnvKeys: [], homeMode: 'isolated', reuseHome: '', source: 'manual', authMode: 'native' },
    candidates: [{ path: `/bin/${id}`, source: 'PATH', runnable: true, version: '1.0.0' }],
    unreadable: [], wrapper: `/bin/${id}`, wrapperExists: true, home: `/agents/${id}`,
    isolatedAuth: { ok: false }, supportedProtocols: ['openai-chat'], defaultProtocol: 'openai-chat',
    installer: { supported: true, method: 'npm', package: `@pkg/${id}`, installSource: 'system', managedInstalled: false, canInstall: false, canUpdate: false, canUninstall: false, busy: false, task: null },
  });

  let statusPayload = { ok: true, available: true, loggedIn: true, method: 'claudeai', account: 'u@x', login: { running: true, mode: 'paste', url: 'https://evil.example/oauth/authorize', message: '登录中' } };
  let orcaAuthPayload = { ok: true, signedIn: false, allowedLoginOrigins: [], login: { running: true, url: 'https://evil.example/device', code: 'ORCA-9999', expiresAt: new Date(Date.now() + 600000).toISOString(), message: '等待批准' } };
  let ghAuthPayload = { ok: true, installed: true, signedIn: false, loginState: { running: true, url: 'https://evil.example/login/device', code: 'GH-1234', expiresAt: new Date(Date.now() + 600000).toISOString(), message: '等待批准' } };
  let logoutOk = false;
  let loginDeferred = null;
  let nativePollCount = 0;
  let orcaAuthPollCount = 0;
  let ghAuthPollCount = 0;
  let clipboardReadTextImpl = async () => { throw new Error('http denied'); };

  const fetchMock = async (url, init = {}) => {
    const clean = String(url);
    if (clean === '/api/auth/me') return { ok: true, status: 200, json: async () => ({ authed: true, gateway: false, needsPassword: false }) };
    if (clean === '/api/status') return { ok: true, status: 200, json: async () => ({ running: false, orcaPort: 6768, version: '1.0', consoleVersion: '1.0', pairingAddress: '127.0.0.1', lanIP: '127.0.0.1' }) };
    if (clean === '/api/orca/update/status') return { ok: true, status: 200, json: async () => ({ running: false, phase: 'idle' }) };
    if (clean === '/api/orca/auth/status') {
      orcaAuthPollCount++;
      return { ok: true, status: 200, json: async () => orcaAuthPayload };
    }
    if (clean === '/api/orca/gh/status') {
      ghAuthPollCount++;
      return { ok: true, status: 200, json: async () => ghAuthPayload };
    }
    if (clean === '/api/settings') return { ok: true, status: 200, json: async () => ({ pairingAddress: '', bindAddress: '', ghProxy: '', updateMirror: '', npmRegistry: '', env: {}, access: { tcpEnabled: false, tcpPort: 6769, sessionHours: 24, hasPassword: false }, paths: {} }) };
    if (clean === '/api/relays') return { ok: true, status: 200, json: async () => ({ defaultRelayId: '', relays: [] }) };
    if (clean === '/api/agents') return { ok: true, status: 200, json: async () => ({ order: ['claude', 'codex'], agents: { claude: makeAgent('claude', 'Claude Code'), codex: makeAgent('codex', 'Codex') }, binDir: '/bin', agentsDir: '/agents', managedDir: '/managed', installerRuntime: { npmAvailable: true, diskOk: true } }) };
    if (clean.startsWith('/api/agents/native-auth/status?agent=claude')) {
      nativePollCount++;
      return { ok: true, status: 200, json: async () => statusPayload };
    }
    if (clean.startsWith('/api/agents/native-auth/status?agent=codex')) {
      return { ok: true, status: 200, json: async () => ({ ok: true, available: true, loggedIn: false, login: { running: false } }) };
    }
    if (clean === '/api/agents/native-auth/logout') {
      return { ok: true, status: 200, json: async () => ({ ok: logoutOk, msg: logoutOk ? '已退出' : '退出失败' }) };
    }
    if (clean === '/api/agents/native-auth/login') {
      const payload = await new Promise((resolve) => { loginDeferred = resolve; });
      return { ok: true, status: 200, json: async () => payload };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  let timersCleared = 0;
  const docListeners = new Map();
  const ctx = vm.createContext({
    AbortController,
    console, Math, Date, JSON, URL, Promise, Map, Set, Array, Object, String, Number, Boolean, RegExp, Error,
    encodeURIComponent, decodeURIComponent,
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms === 1500 ? 40 : ms); t.unref?.(); return t; },
    clearTimeout: (id) => { timersCleared++; clearTimeout(id); },
    setInterval: () => 1, clearInterval: () => {},
    fetch: fetchMock, confirm: () => true,
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    location: { pathname: '/', hash: '#agents', hostname: 'localhost' },
    history: { replaceState() {} },
    navigator: { clipboard: { writeText: async () => {}, readText: () => clipboardReadTextImpl() } },
    document: {
      documentElement: { dataset: { base: '' } },
      body: makeEl('body'), hidden: false, activeElement: makeEl('body'),
      getElementById: (id) => makeEl(id), querySelector: (sel) => makeEl(sel), querySelectorAll: () => [],
      addEventListener: (ev, fn) => {
        if (!docListeners.has(ev)) docListeners.set(ev, []);
        docListeners.get(ev).push(fn);
      },
      createElement: (tag) => makeEl(`created-${tag}`),
    },
    window: {
      matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
      addEventListener: () => {}, scrollTo: () => {}, scrollY: 0, innerHeight: 800,
    },
  });
  ctx.globalThis = ctx;
  ctx.window.OrcaAuthUx = undefined;
  vm.runInContext(authUxSource, ctx);
  ctx.window.OrcaAuthUx = ctx.OrcaAuthUx;

  vm.runInContext(appSource, ctx);
  const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));
  await tick();

  // 1) Malicious login.url must NOT be assigned to #nativeLoginLink.href
  assert.equal(makeEl('nativeLoginLink').href, '');
  assert.equal(makeEl('nativeLoginLink').hidden, true);
  assert.equal(makeEl('nativeLoginLink').getAttribute('aria-disabled'), 'true');

  // 2) Switching away from agents tab stops native auth polling
  const countBeforeLeave = nativePollCount;
  await makeEl('tabs').dispatch('click', { target: { closest: () => ({ dataset: { tab: 'logs' } }) } });
  await tick(120);
  assert.equal(nativePollCount, countBeforeLeave, 'native auth polling should stop when leaving agents tab');

  // 3) Return to agents tab, logout failure keeps loggedIn badge intact
  await makeEl('tabs').dispatch('click', { target: { closest: () => ({ dataset: { tab: 'agents' } }) } });
  statusPayload = { ok: true, available: true, loggedIn: true, method: 'claudeai', account: 'u@x', login: { running: false } };
  await makeEl('btnNativeRefresh').dispatch('click');
  await tick();
  assert.equal(makeEl('nativeAuthBadge').textContent, '已登录');
  await makeEl('btnNativeLogout').dispatch('click');
  await tick();
  assert.equal(makeEl('nativeAuthBadge').textContent, '已登录', 'failed logout must not optimistically clear loggedIn state');

  // 4) Switching agent during btnNativeLogin must not hijack codex polling
  makeEl('btnNativeLogin').dispatch('click');
  await tick(20);
  await makeEl('agentsList').dispatch('click', { target: { closest: () => ({ dataset: { agent: 'codex' }, setAttribute() {} }) }, detail: 1 });
  const beforeSwitchResolve = nativePollCount;
  loginDeferred({ ok: true, login: { running: true, mode: 'paste', url: 'https://claude.ai/oauth/authorize?state=x', message: '登录中' } });
  await tick(100);
  assert.equal(makeEl('agentTitle').textContent, 'Codex');
  assert.equal(nativePollCount, beforeSwitchResolve, 'stale claude login response must not start polling while viewing codex');

  // 5) Orca Cloud and gh block evil URLs while accepting official URLs (stripping trailing punctuation)
  await makeEl('tabs').dispatch('click', { target: { closest: () => ({ dataset: { tab: 'workbench' } }) } });
  await tick();
  assert.equal(makeEl('authLinkBtn').href, '');
  assert.equal(makeEl('authLinkBtn').hidden, true);
  assert.match(makeEl('authUrlText').textContent, /已拦截/);
  assert.equal(makeEl('ghLinkBtn').href, '');
  assert.equal(makeEl('ghLinkBtn').hidden, true);
  assert.match(makeEl('ghUrlText').textContent, /已拦截/);

  orcaAuthPayload = {
    ok: true, signedIn: false, allowedLoginOrigins: [],
    login: { running: true, url: 'https://login.onorca.dev/device?x=1).', code: 'ORCA-9999', expiresAt: new Date(Date.now() + 600000).toISOString(), message: '等待批准' },
  };
  ghAuthPayload = {
    ok: true, installed: true, signedIn: false,
    loginState: { running: true, url: 'https://github.com/login/device).', code: 'GH-1234', expiresAt: new Date(Date.now() + 600000).toISOString(), message: '等待批准' },
  };
  const beforeVisOrca = orcaAuthPollCount;
  const beforeVisGh = ghAuthPollCount;
  for (const fn of (docListeners.get('visibilitychange') || [])) await fn();
  await tick();
  assert.ok(orcaAuthPollCount > beforeVisOrca, 'visibilitychange refreshes active Orca Cloud login');
  assert.ok(ghAuthPollCount > beforeVisGh, 'visibilitychange refreshes active gh login');
  assert.equal(makeEl('authLinkBtn').href, 'https://login.onorca.dev/device?x=1');
  assert.equal(makeEl('authLinkBtn').hidden, false);
  assert.equal(makeEl('ghLinkBtn').href, 'https://github.com/login/device');
  assert.equal(makeEl('ghLinkBtn').hidden, false);

  // 6) Claude paste button extracts code from URL and handles denied clipboard non-destructively
  await makeEl('tabs').dispatch('click', { target: { closest: () => ({ dataset: { tab: 'agents' } }) } });
  await makeEl('agentsList').dispatch('click', { target: { closest: () => ({ dataset: { agent: 'claude' }, setAttribute() {} }) }, detail: 1 });
  statusPayload = { ok: true, available: true, loggedIn: false, login: { running: true, mode: 'paste', url: 'https://claude.ai/oauth/authorize?state=ok', message: '等待粘贴' } };
  await makeEl('btnNativeRefresh').dispatch('click');
  await tick();
  await makeEl('btnNativePasteCode').dispatch('click');
  await tick();
  assert.match(makeEl('nativeLoginMsg').textContent, /未能读取剪贴板/);
  clipboardReadTextImpl = async () => '  https://claude.ai/oauth/callback?code=EXTRACTED_42&state=ok\n';
  await makeEl('btnNativePasteCode').dispatch('click');
  await tick();
  assert.equal(makeEl('nativeClaudeCode').value, 'EXTRACTED_42');
});
