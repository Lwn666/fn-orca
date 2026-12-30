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

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('curlHead and performOrcaUpdate keep proxy creds out of argv with -q, and API responses redact proxy creds and CLI errors', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-sec-proxy-test-'));
  const pkgvar = path.join(root, 'var');
  const appdest = path.join(root, 'app');
  const binDir = path.join(root, 'fake-bin');
  const sock = path.join(appdest, 'app.sock');
  const curlLog = path.join(root, 'curl-calls.jsonl');
  const failLatestFlag = path.join(root, 'fail-latest.flag');
  const ghProxyPass = 'SuperSecretGhProxyPass987';
  const ghProxyUrl = `http://alice:${ghProxyPass}@127.0.0.1:18080`;
  const ghProxyMasked = 'http://alice:***@127.0.0.1:18080';
  const relayProxyPass = 'RelayProxySecretPass654';
  const relayProxyUrl = `http://bob:${relayProxyPass}@127.0.0.1:28080`;
  const relayProxyMasked = 'http://bob:***@127.0.0.1:28080';
  const bearerTok = 'claude_secret_bearer_token_999';

  fs.mkdirSync(pkgvar, { recursive: true });
  fs.mkdirSync(appdest, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  // Fake curl: records argv + stdin config as JSONL; answers /latest, HEAD, /models, and fails downloads with credentialed stderr
  const fakeCurl = path.join(binDir, 'curl');
  fs.writeFileSync(fakeCurl, `#!${process.execPath}
const fs = require('node:fs');
const argv = process.argv.slice(2);
const stdin = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(curlLog)}, JSON.stringify({ argv, stdin }) + '\\n');
const isHead = argv.includes('-I');
const isDownload = argv.includes('-o') && argv[argv.indexOf('-o') + 1] !== '/dev/null';
if (stdin.includes('/releases/latest')) {
  if (fs.existsSync(${JSON.stringify(failLatestFlag)})) {
    process.stderr.write('curl: (56) Proxy CONNECT aborted via ' + ${JSON.stringify(ghProxyUrl)} + '\\n');
    process.exit(56);
  }
  process.stdout.write('HTTP/2 302\\r\\nlocation: https://github.com/stablyai/orca/releases/tag/v9.9.9\\r\\n\\r\\n\\n302');
  process.exit(0);
}
if (stdin.includes('/v1/models')) {
  process.stdout.write(JSON.stringify({ data: [{ id: 'gpt-test' }] }) + '\\n200');
  process.exit(0);
}
if (stdin.includes('/v1/responses') || stdin.includes('/v1/chat/completions') || stdin.includes('/v1/messages')) {
  process.stdout.write(JSON.stringify({ id: 'resp_1', choices: [{ message: { role: 'assistant', content: 'ok' } }], content: [{ type: 'text', text: 'ok' }], output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] }) + '\\n200');
  process.exit(0);
}
if (isHead) {
  if (stdin.includes('proxy = ')) {
    const hugeHeaders = 'x-pad: ' + 'P'.repeat(300000) + '\\r\\n';
    process.stdout.write('HTTP/2 200\\r\\ncontent-length: 2048000\\r\\n' + hugeHeaders + '\\r\\n');
    process.exit(0);
  }
  process.exit(22);
}
if (isDownload) {
  process.stderr.write('curl: (56) CONNECT tunnel failed via ' + ${JSON.stringify(ghProxyUrl)} + '\\n');
  process.exit(56);
}
process.exit(22);
`, { mode: 0o700 });

  // Fake claude inside managed-agents: handles --version, auth status (non-JSON secret error), auth login (non-zero secret error)
  const fakeClaude = path.join(pkgvar, 'managed-agents', 'claude', 'node_modules', '.bin', 'claude');
  fs.mkdirSync(path.dirname(fakeClaude), { recursive: true });
  fs.writeFileSync(fakeClaude, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.0.0'); process.exit(0); }
if (args[0] === 'auth' && args[1] === 'status') {
  process.stdout.write('auth failed via ' + ${JSON.stringify(ghProxyUrl)} + ' Authorization: Bearer ' + ${JSON.stringify(bearerTok)} + '\\n');
  process.exit(1);
}
if (args[0] === 'auth' && args[1] === 'login') {
  process.stderr.write('login proxy error ' + ${JSON.stringify(ghProxyUrl)} + ' Bearer ' + ${JSON.stringify(bearerTok)} + '\\n');
  process.exit(2);
}
process.exit(1);
`, { mode: 0o700 });

  const tcpPort = 39000 + Math.floor(Math.random() * 10000);
  const child = spawn(process.execPath, [serverScript], {
    env: {
      PATH: `${binDir}:${process.env.PATH || ''}`,
      HOME: path.join(root, 'home'),
      GH_CONFIG_DIR: path.join(root, 'gh-config'),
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
  const settingsFile = path.join(pkgvar, 'settings.json');
  try {
    await waitForSocket(sock);

    // 1. Save credentialed ghProxy; GET /api/settings must return masked value only
    const saveProxy = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: { ghProxy: ghProxyUrl },
    });
    assert.equal(saveProxy.status, 200);
    assert.equal(saveProxy.json?.ok, true);

    const getSet = await reqUnix(sock, 'GET', '/app/orca-console/api/settings', { headers: admin });
    assert.equal(getSet.status, 200);
    assert.equal(getSet.json?.ghProxy, ghProxyMasked);
    assert.ok(!getSet.text.includes(ghProxyPass), 'GET /api/settings must not expose ghProxy password');
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).ghProxy, ghProxyUrl);

    // 2. Round-trip saving masked ghProxy preserves original password; changing host with mask is rejected
    const roundTrip = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: { ghProxy: ghProxyMasked, pairingAddress: '192.168.1.50' },
    });
    assert.equal(roundTrip.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).ghProxy, ghProxyUrl);

    const tamperedMask = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: { ghProxy: 'http://alice:***@evil.example:9999' },
    });
    assert.equal(tamperedMask.status, 400);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).ghProxy, ghProxyUrl);

    // 3. curlHead via /api/orca/update/check: argv has -q, no -x, no password; stdin has proxy config
    const checkRes = await reqUnix(sock, 'GET', '/app/orca-console/api/orca/update/check', { headers: admin });
    assert.equal(checkRes.status, 200);
    assert.equal(checkRes.json?.hasUpdate, true);
    assert.equal(checkRes.json?.size, 2048000);
    const checkCalls = readJsonl(curlLog);
    assert.ok(checkCalls.length >= 2, 'expected curlRequest and curlHead invocations');
    const headCalls = checkCalls.filter((c) => c.argv.includes('-I') && !c.argv.includes('--write-out'));
    assert.ok(headCalls.length >= 1, 'expected at least one curlHead call');
    for (const c of checkCalls) {
      assert.equal(c.argv[0], '-q', `curl call must start with -q: ${JSON.stringify(c.argv)}`);
      assert.ok(!c.argv.includes('-x') && !c.argv.includes('--proxy'), 'curl argv must not contain -x/--proxy');
      assert.ok(!c.argv.join(' ').includes(ghProxyPass), 'curl argv must not contain proxy password');
      assert.ok(c.argv.includes('--config') && c.argv[c.argv.indexOf('--config') + 1] === '-');
    }
    assert.ok(
      headCalls.some((c) => c.stdin.includes(`proxy = "${ghProxyUrl}"`)),
      'curlHead must pass proxy via stdin --config -',
    );

    // 3b. /api/orca/update/check failure path redacts curl stderr proxy credentials
    fs.writeFileSync(failLatestFlag, '1');
    const checkFail = await reqUnix(sock, 'GET', '/app/orca-console/api/orca/update/check', { headers: admin });
    fs.rmSync(failLatestFlag, { force: true });
    assert.equal(checkFail.status, 502);
    assert.ok(!checkFail.text.includes(ghProxyPass), 'update check error must not expose proxy password');

    // 4. performOrcaUpdate download: argv has -q, no -x, no password; stdin has proxy config; updateState redacted
    fs.writeFileSync(curlLog, '');
    const updStart = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/update', {
      headers: admin,
      body: { version: '9.9.9' },
    });
    assert.equal(updStart.status, 200);

    let updStatus = null;
    for (let i = 0; i < 60; i++) {
      const st = await reqUnix(sock, 'GET', '/app/orca-console/api/orca/update/status', { headers: admin });
      updStatus = st.json;
      if (updStatus && !updStatus.running) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(updStatus?.running, false);
    assert.equal(updStatus?.phase, 'error');
    assert.ok(!String(updStatus?.error || '').includes(ghProxyPass), 'updateState.error must redact proxy password');
    assert.ok(!String(updStatus?.message || '').includes(ghProxyPass), 'updateState.message must redact proxy password');
    assert.ok(String(updStatus?.error || '').includes('http://alice:***@127.0.0.1:18080'));

    const updCalls = readJsonl(curlLog);
    const dlCalls = updCalls.filter((c) => c.argv.includes('-o') && c.argv[c.argv.indexOf('-o') + 1] !== '/dev/null');
    assert.ok(dlCalls.length >= 2, 'expected mirror and proxy download attempts');
    for (const c of dlCalls) {
      assert.equal(c.argv[0], '-q', `download curl call must start with -q: ${JSON.stringify(c.argv)}`);
      assert.ok(c.argv.includes('--proto') && c.argv.includes('=https'));
      assert.ok(c.argv.includes('-o'));
      assert.ok(!c.argv.includes('-x') && !c.argv.includes('--proxy'), 'download curl argv must not contain -x/--proxy');
      assert.ok(!c.argv.join(' ').includes(ghProxyPass), 'download curl argv must not contain proxy password');
    }
    assert.ok(
      dlCalls.some((c) => c.stdin.includes(`proxy = "${ghProxyUrl}"`) && c.stdin.includes('url = "https://github.com/')),
      'performOrcaUpdate must pass proxy and url via stdin --config -',
    );

    // 5. Relay public view & template view mask proxy, and masked round-trip preserves real proxy
    const createRelay = await reqUnix(sock, 'POST', '/app/orca-console/api/relays', {
      headers: admin,
      body: {
        id: 'r-cred',
        name: 'Cred Relay',
        baseUrl: 'http://127.0.0.1:9',
        apiKey: 'sk-relay-secret-1234567890',
        proxy: relayProxyUrl,
        model: 'gpt-test',
        setDefault: true,
      },
    });
    assert.equal(createRelay.status, 201);
    assert.equal(createRelay.json?.relay?.proxy, relayProxyMasked);
    assert.ok(!createRelay.text.includes(relayProxyPass));

    const listRelays = await reqUnix(sock, 'GET', '/app/orca-console/api/relays', { headers: admin });
    assert.equal(listRelays.status, 200);
    assert.equal(listRelays.json?.relays?.[0]?.proxy, relayProxyMasked);
    assert.ok(!listRelays.text.includes(relayProxyPass));

    const tplView = await reqUnix(sock, 'GET', '/app/orca-console/api/relay/template', { headers: admin });
    assert.equal(tplView.status, 200);
    assert.equal(tplView.json?.proxy, relayProxyMasked);
    assert.ok(!tplView.text.includes(relayProxyPass));

    const updateRelayMasked = await reqUnix(sock, 'PUT', '/app/orca-console/api/relays/r-cred', {
      headers: admin,
      body: { name: 'Cred Relay Updated', proxy: relayProxyMasked },
    });
    assert.equal(updateRelayMasked.status, 200);
    assert.equal(updateRelayMasked.json?.relay?.proxy, relayProxyMasked);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).relays[0].proxy, relayProxyUrl);

    const updateRelayTampered = await reqUnix(sock, 'PUT', '/app/orca-console/api/relays/r-cred', {
      headers: admin,
      body: { proxy: 'http://bob:***@other.example:28080' },
    });
    assert.equal(updateRelayTampered.status, 400);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).relays[0].proxy, relayProxyUrl);

    const newRelayMasked = await reqUnix(sock, 'POST', '/app/orca-console/api/relays', {
      headers: admin,
      body: { id: 'r-bad', name: 'Bad', baseUrl: 'http://127.0.0.1:9', apiKey: 'sk-123456', proxy: relayProxyMasked, model: 'm1' },
    });
    assert.equal(newRelayMasked.status, 400);

    // Non-string proxy (e.g. null / number) must return 400 and must NOT wipe stored proxy
    const nullProxyRes = await reqUnix(sock, 'PUT', '/app/orca-console/api/relays/r-cred', {
      headers: admin,
      body: { proxy: null },
    });
    assert.equal(nullProxyRes.status, 400);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).relays[0].proxy, relayProxyUrl);

    const numProxyRes = await reqUnix(sock, 'PUT', '/app/orca-console/api/relays/r-cred', {
      headers: admin,
      body: { proxy: 12345 },
    });
    assert.equal(numProxyRes.status, 400);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).relays[0].proxy, relayProxyUrl);

    // Control chars / whitespace in proxy URL rejected with 400; bare @ and quote normalized & masked
    for (const badProxy of ['http://bob:pa\tss@127.0.0.1:28080', 'http://bob:pa\x00ss@127.0.0.1:28080', 'http://bob:pa ss@127.0.0.1:28080']) {
      const badRes = await reqUnix(sock, 'PUT', '/app/orca-console/api/relays/r-cred', {
        headers: admin,
        body: { proxy: badProxy },
      });
      assert.equal(badRes.status, 400, `expected 400 for bad proxy ${JSON.stringify(badProxy)}`);
      assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).relays[0].proxy, relayProxyUrl);
    }

    const specialRelayPass = 'pa@ss\'wd"1`2';
    const specialRelayUrl = `http://bob:${specialRelayPass}@127.0.0.1:28080`;
    const specialSave = await reqUnix(sock, 'PUT', '/app/orca-console/api/relays/r-cred', {
      headers: admin,
      body: { proxy: specialRelayUrl },
    });
    assert.equal(specialSave.status, 200);
    assert.equal(specialSave.json?.relay?.proxy, 'http://bob:***@127.0.0.1:28080');
    assert.ok(!specialSave.text.includes("ss'wd"));
    assert.ok(!specialSave.text.includes('pa@ss'));
    const storedSpecial = JSON.parse(fs.readFileSync(settingsFile, 'utf8')).relays[0].proxy;
    assert.equal(storedSpecial, 'http://bob:pa%40ss\'wd%221%602@127.0.0.1:28080');

    // Restore relayProxyUrl for the following assertions
    const restoreRelay = await reqUnix(sock, 'PUT', '/app/orca-console/api/relays/r-cred', {
      headers: admin,
      body: { proxy: relayProxyUrl },
    });
    assert.equal(restoreRelay.status, 200);

    // Submitting masked proxy to /api/relay/template preserves real proxy
    const tplSaveMasked = await reqUnix(sock, 'POST', '/app/orca-console/api/relay/template', {
      headers: admin,
      body: { id: 'r-cred', name: 'Cred Template', proxy: relayProxyMasked },
    });
    assert.equal(tplSaveMasked.status, 200);
    assert.equal(tplSaveMasked.json?.template?.proxy, relayProxyMasked);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).relays[0].proxy, relayProxyUrl);

    // Draft probe with masked proxy must be rejected with 400
    const draftProbeMasked = await reqUnix(sock, 'POST', '/app/orca-console/api/relay/probe', {
      headers: admin,
      body: { draftOnly: true, baseUrl: 'http://127.0.0.1:9', apiKey: 'sk-draft', proxy: relayProxyMasked, model: 'gpt-test' },
    });
    assert.equal(draftProbeMasked.status, 400);

    // Submitting masked proxy to /api/relay/probe resolves real proxy for curl stdin
    fs.writeFileSync(curlLog, '');
    const probeRes = await reqUnix(sock, 'POST', '/app/orca-console/api/relay/probe', {
      headers: admin,
      body: { relayId: 'r-cred', proxy: relayProxyMasked, model: 'gpt-test' },
    });
    assert.equal(probeRes.status, 200);
    const probeCalls = readJsonl(curlLog);
    assert.ok(probeCalls.some((c) => c.stdin.includes(`proxy = "${relayProxyUrl}"`)));
    assert.ok(probeCalls.every((c) => !c.argv.join(' ').includes(relayProxyPass)));

    // Submitting masked proxy to /models resolves real proxy for curl stdin
    fs.writeFileSync(curlLog, '');
    const modelsRes = await reqUnix(sock, 'POST', '/app/orca-console/api/relays/r-cred/models', {
      headers: admin,
      body: { proxy: relayProxyMasked },
    });
    assert.equal(modelsRes.status, 200);
    assert.equal(modelsRes.json?.ok, true);
    const modelCalls = readJsonl(curlLog);
    assert.ok(modelCalls.some((c) => c.stdin.includes(`proxy = "${relayProxyUrl}"`)));
    assert.ok(modelCalls.every((c) => !c.argv.join(' ').includes(relayProxyPass)));

    // 6. gh status & logout with isolated GH_CONFIG_DIR must not leak ghProxy password
    const ghStatus = await reqUnix(sock, 'GET', '/app/orca-console/api/orca/gh/status', { headers: admin });
    assert.equal(ghStatus.status, 200);
    assert.ok(!ghStatus.text.includes(ghProxyPass), 'gh status must not expose proxy password');

    const ghLogout = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/gh/logout', { headers: admin, body: {} });
    assert.equal(ghLogout.status, 200);
    assert.ok(!ghLogout.text.includes(ghProxyPass), 'gh logout must not expose proxy password');

    // 7. Native agent status (non-JSON fallback) and login errors are redacted
    const saveClaude = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'claude', path: fakeClaude, enabled: true, authMode: 'native' },
    });
    assert.equal(saveClaude.status, 200);

    const nativeStatus = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/native-auth/status?agent=claude', { headers: admin });
    assert.equal(nativeStatus.status, 200);
    assert.ok(!nativeStatus.text.includes(ghProxyPass), 'native auth status must redact proxy password');
    assert.ok(!nativeStatus.text.includes(bearerTok), 'native auth status must redact bearer token');

    const nativeLogin = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/native-auth/login', {
      headers: admin,
      body: { agent: 'claude' },
    });
    assert.equal(nativeLogin.status, 200);
    let loginState = null;
    for (let i = 0; i < 40; i++) {
      const st = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/native-auth/status?agent=claude', { headers: admin });
      loginState = st.json?.login;
      if (loginState && !loginState.running) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(loginState?.running, false);
    assert.ok(!JSON.stringify(loginState).includes(ghProxyPass), 'native login error/message must redact proxy password');
    assert.ok(!JSON.stringify(loginState).includes(bearerTok), 'native login error/message must redact bearer token');

    // 8. GET /api/settings masks credentialed proxy env vars and preserves them on round-trip save
    const envProxyPass = 'EnvProxySecret456';
    const envProxyUrl = `http://carol:${envProxyPass}@127.0.0.1:38080`;
    const envProxyMasked = 'http://carol:***@127.0.0.1:38080';
    const saveEnvProxy = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: { env: { HTTPS_PROXY: envProxyUrl, HTTP_PROXY: 'http://127.0.0.1:8888', CUSTOM_FLAG: 'ok' } },
    });
    assert.equal(saveEnvProxy.status, 200);
    const getEnvSet = await reqUnix(sock, 'GET', '/app/orca-console/api/settings', { headers: admin });
    assert.equal(getEnvSet.status, 200);
    assert.equal(getEnvSet.json?.env?.HTTPS_PROXY, envProxyMasked);
    assert.equal(getEnvSet.json?.env?.HTTP_PROXY, 'http://127.0.0.1:8888');
    assert.equal(getEnvSet.json?.env?.CUSTOM_FLAG, 'ok');
    assert.ok(!getEnvSet.text.includes(envProxyPass));

    const roundTripEnv = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: { env: { HTTPS_PROXY: envProxyMasked, HTTP_PROXY: 'http://127.0.0.1:8888', CUSTOM_FLAG: 'updated' } },
    });
    assert.equal(roundTripEnv.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).env.HTTPS_PROXY, envProxyUrl);

    const tamperEnv = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: { env: { HTTPS_PROXY: 'http://carol:***@evil.example:38080' } },
    });
    assert.equal(tamperEnv.status, 400);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).env.HTTPS_PROXY, envProxyUrl);

    // 8b. Non-string ghProxy and proxy env vars (incl. lowercase) return 400 and do not wipe saved values
    for (const badVal of [null, 123, {}, []]) {
      const badGh = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
        headers: admin,
        body: { ghProxy: badVal },
      });
      assert.equal(badGh.status, 400, `expected 400 for non-string ghProxy ${JSON.stringify(badVal)}`);
      assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).ghProxy, ghProxyUrl);

      const badEnvProxy = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
        headers: admin,
        body: { env: { https_proxy: badVal } },
      });
      assert.equal(badEnvProxy.status, 400, `expected 400 for non-string https_proxy ${JSON.stringify(badVal)}`);
      assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).env.HTTPS_PROXY, envProxyUrl);
    }

    // Array b.env must not overwrite saved env map
    const arrEnvRes = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: { env: ['bad'] },
    });
    assert.equal(arrEnvRes.status, 400); // 非对象 env 直接拒绝，不静默忽略
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).env.HTTPS_PROXY, envProxyUrl);

    // 8c. Lowercase proxy env vars are validated/normalized, reject leading/trailing CR/LF, mask on GET, and preserve on round-trip
    for (const badProxyVal of ['ftp://127.0.0.1:21', 'http://127.0.0.1:8080\n', '\rhttp://127.0.0.1:8080']) {
      const invalidLowerProxy = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
        headers: admin,
        body: { env: { http_proxy: badProxyVal } },
      });
      assert.equal(invalidLowerProxy.status, 400, `expected 400 for invalid http_proxy ${JSON.stringify(badProxyVal)}`);
    }
    const invalidAgentProxy = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'claude', path: fakeClaude, enabled: true, authMode: 'native', env: { HTTPS_PROXY: 'http://127.0.0.1:8080\n' } },
    });
    assert.equal(invalidAgentProxy.status, 400);
    const lowerPass = 'LowerProxySecret321';
    const lowerUrlRaw = `http://dave:p@${lowerPass}@127.0.0.1:48080`;
    const lowerUrlNorm = `http://dave:p%40${lowerPass}@127.0.0.1:48080`;
    const lowerMasked = 'http://dave:***@127.0.0.1:48080';
    const saveLowerEnv = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: { ghProxy: '', env: { http_proxy: lowerUrlRaw, all_proxy: 'socks5://127.0.0.1:1080' } },
    });
    assert.equal(saveLowerEnv.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).env.http_proxy, lowerUrlNorm);
    const getLowerEnv = await reqUnix(sock, 'GET', '/app/orca-console/api/settings', { headers: admin });
    assert.equal(getLowerEnv.status, 200);
    assert.equal(getLowerEnv.json?.env?.http_proxy, lowerMasked);
    assert.equal(getLowerEnv.json?.env?.all_proxy, 'socks5://127.0.0.1:1080');
    assert.ok(!getLowerEnv.text.includes(lowerPass));

    const roundTripLower = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: { env: { http_proxy: lowerMasked, all_proxy: 'socks5://127.0.0.1:1080' } },
    });
    assert.equal(roundTripLower.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).env.http_proxy, lowerUrlNorm);

    // 8d. GET /api/agents masks agent-level credentialed proxy env vars (incl. lowercase) and preserves on save
    const agentProxyPass = 'AgentProxySecret777';
    const agentProxyUrl = `http://eve:${agentProxyPass}@127.0.0.1:58080`;
    const agentProxyMasked = 'http://eve:***@127.0.0.1:58080';
    const badAgentProxy = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'claude', path: fakeClaude, enabled: true, authMode: 'native', env: { http_proxy: null } },
    });
    assert.equal(badAgentProxy.status, 400);
    const saveAgentProxy = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'claude', path: fakeClaude, enabled: true, authMode: 'native', env: { http_proxy: agentProxyUrl, HTTPS_PROXY: 'http://127.0.0.1:7890' } },
    });
    assert.equal(saveAgentProxy.status, 200);
    const getAgents = await reqUnix(sock, 'GET', '/app/orca-console/api/agents', { headers: admin });
    assert.equal(getAgents.status, 200);
    assert.equal(getAgents.json?.agents?.claude?.configured?.env?.http_proxy, agentProxyMasked);
    assert.equal(getAgents.json?.agents?.claude?.configured?.env?.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.deepEqual(getAgents.json?.agents?.claude?.configured?.maskedEnvKeys, []);
    assert.ok(!getAgents.text.includes(agentProxyPass), 'GET /api/agents must not expose proxy password');

    const roundTripAgent = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'claude', path: fakeClaude, enabled: true, authMode: 'native', env: { http_proxy: agentProxyMasked, HTTPS_PROXY: 'http://127.0.0.1:7890' } },
    });
    assert.equal(roundTripAgent.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).agents.claude.env.http_proxy, agentProxyUrl);

    // 8e. effectiveGhProxy picks up normalized lowercase env.http_proxy when ghProxy is empty
    fs.writeFileSync(curlLog, '');
    const lowerCheck = await reqUnix(sock, 'GET', '/app/orca-console/api/orca/update/check', { headers: admin });
    assert.equal(lowerCheck.status, 200);
    const lowerHeadCalls = readJsonl(curlLog).filter((c) => c.argv.includes('-I') && !c.argv.includes('--write-out'));
    assert.ok(lowerHeadCalls.some((c) => c.stdin.includes(`proxy = "${lowerUrlNorm}"`)));

    // 9. Clearing ghProxy works normally
    const clearProxy = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: { ghProxy: '' },
    });
    assert.equal(clearProxy.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).ghProxy, '');
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('server.mjs uses redactSecrets on gh, auth, update, and native-login error paths and never passes -x to curl', () => {
  const src = fs.readFileSync(serverScript, 'utf8');
  assert.ok(!src.includes("push('-x',"), 'server.mjs must not pass proxy via curl -x argv');
  assert.ok(src.includes("const args = ['-q', '--proto', '=https', '--tlsv1.2', '--proto-redir', '=https', '-sS', '-I', '--max-time', '15', '-A', 'orca-console/1.0', '--config', '-'];"));
  assert.ok(src.includes("const dlArgs = ['-q', '--proto', '=https', '--tlsv1.2', '--proto-redir', '=https', '-fL', '--retry', '1', '--connect-timeout', '15', '--speed-limit', '30720', '--speed-time', '20', '--max-filesize', String(maxFileSize), '--max-time', String(maxTime), '-A', 'orca-console/1.0', '-o', archive, '--config', '-'];"));
  assert.ok(src.includes("message: signedIn ? '' : (redactSecrets((r.err || r.out || '').trim()).slice(0, 300) || '尚未登录 GitHub CLI')"));
  assert.ok(src.includes("msg: r.ok ? '已退出 GitHub CLI 登录' : `退出失败：${redactSecrets(r.err || r.out || '').slice(0, 200)}`"));
  assert.ok(src.includes("ghLoginState = { ...ghLoginState, running: false, error: errMsg, message: `登录失败：${errMsg}` };"));
  assert.ok(src.includes("return setNativeLoginState(agentId, { running: false, url: '', code: '', error: errMsg, message: `登录流程启动失败：${errMsg}` });"));
  assert.ok(src.includes("replace(/[\\x00-\\x1f\\x7f]/g, '')"), 'escCurlCfg must strip all ASCII control chars');
  assert.ok(src.includes("child.stderr?.on('data', () => {});"), 'curlHead must drain stderr');
  assert.ok(src.includes("const MAX_HEAD_BYTES = 262144;"), 'curlHead must cap stdout at 256KB');
  assert.ok(src.includes("return { ok: false, msg: '代理地址格式不正确' };"), 'resolveProxyValue must reject non-string proxy');
  assert.ok(src.includes("setNativeLoginState(agentId, { running: false, url: '', code: '', error: errMsg, message: `登录失败：${errMsg}` });"));
});
