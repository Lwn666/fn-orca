// 深挖复审（ece88d9）阻断/重要项回归测试
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-deep-review-'));
process.env.TRIM_PKGVAR = tmpDir;

const settings = await import('../app/console/lib/settings.mjs');
const agents = await import('../app/console/lib/agents.mjs');
const installer = await import('../app/console/lib/installer.mjs');
const nativeAuth = await import('../app/console/lib/native-auth.mjs');

test('redactSecrets covers Basic auth, kv forms, JSON, cookie', () => {
  const cases = [
    'Authorization: Basic dXNlcjpwYXNz',
    'api_key = abc123secret',
    '{"apiKey": "xyz789secret"}',
    'token: shortsecret',
    'Cookie: session=abcsecret; other=defsecret',
    'password%3Dhunter2secret',
  ];
  for (const c of cases) {
    const out = settings.redactSecrets(c);
    assert.ok(!/secret|hunter2|dXNlcjpwYXNz/.test(out), `${c} -> ${out}`);
  }
  assert.equal(settings.redactSecrets('normal token usage: 100 tokens'), 'normal token usage: 100 tokens');
});

test('npm registry rejects loopback/link-local/metadata hosts', () => {
  for (const u of ['https://127.0.0.1:4873/', 'https://169.254.169.254/', 'https://localhost:4873/', 'https://[::1]/']) {
    assert.equal(settings.validateNpmRegistryUrl(u).ok, false, u);
  }
  assert.equal(settings.validateNpmRegistryUrl('https://registry.npmmirror.com/').ok, true);
  assert.equal(settings.validateNpmRegistryUrl('https://192.168.1.10:4873/').ok, true);
});

test('checkDiskSpace fails closed when space cannot be confirmed', () => {
  const file = path.join(tmpDir, 'a-file');
  fs.writeFileSync(file, 'x');
  const r = installer.checkDiskSpace(path.join(file, 'sub'), 1024);
  assert.equal(r.ok, false);
});

test('probe trust boundary: unknown app dirs are not auto-executed', () => {
  const claude = agents.AGENT_BY_ID.claude;
  assert.equal(agents.isTrustedProbeSource(claude, { source: 'app:SomeOtherApp', appName: 'SomeOtherApp', path: '/vol1/@appdata/SomeOtherApp/claude' }), false);
  assert.equal(agents.isTrustedProbeSource(claude, { source: 'app:ClaudeCode', appName: 'ClaudeCode', path: '/vol1/@appdata/ClaudeCode/claude' }), true);
  assert.equal(agents.isTrustedProbeSource(claude, { source: 'managed', path: '/x/claude' }), true);
  assert.equal(agents.isTrustedProbeSource(claude, { source: 'manual', path: '/x/claude' }), true);
  assert.equal(agents.isTrustedProbeSource(claude, { source: 'PATH', path: '/usr/bin/claude' }), true);
  assert.equal(agents.isTrustedProbeSource(claude, { source: 'PATH', path: '/tmp/evil/claude' }), false);
  assert.equal(agents.AGENT_BY_ID['__proto__'], undefined);
  assert.equal(agents.AGENT_BY_ID['constructor'], undefined);
});

test('writeShim skips malicious env keys', () => {
  const binDir = path.join(tmpDir, 'bin');
  const agentsDir = path.join(tmpDir, 'agents');
  const file = agents.writeShim(agents.AGENT_BY_ID.claude, {
    path: '/usr/bin/claude',
    homeMode: 'isolated',
    env: { 'X; rm -rf /': '1', LD_PRELOAD: '/tmp/evil.so', GOOD_KEY: 'ok' },
  }, binDir, agentsDir);
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(!text.includes('rm -rf'));
  assert.ok(!text.includes('LD_PRELOAD'));
  assert.ok(text.includes("export GOOD_KEY='ok'"));
});

test('isManagedPath rejects nonexistent target under symlinked escape', () => {
  const root = path.join(tmpDir, 'managed');
  const outside = path.join(tmpDir, 'outside');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(outside, path.join(root, 'link'));
  assert.equal(installer.isManagedPath(root, path.join(root, 'link', 'nope', 'bin')), false);
  assert.equal(installer.isManagedPath(root, path.join(root, 'claude', 'bin')), true);
});

test('native-auth JSON extraction is linear and loggedIn is strict', () => {
  const big = '{'.repeat(60000) + 'x'.repeat(60000);
  const t0 = Date.now();
  const r = nativeAuth.parseClaudeAuthStatusOutput(big);
  assert.equal(r.loggedIn, false);
  assert.ok(Date.now() - t0 < 2000, 'must not block for seconds');
  assert.equal(nativeAuth.parseClaudeAuthStatusOutput('{"loggedIn":"false"}').loggedIn, false);
  assert.equal(nativeAuth.parseClaudeAuthStatusOutput('noise {"loggedIn":true,"email":"a@b.c"}').loggedIn, true);
  assert.equal(nativeAuth.sanitizeOfficialLoginUrl('https://user:pass@auth.openai.com/codex/device', nativeAuth.CODEX_LOGIN_HOSTS), '');
  assert.equal(nativeAuth.sanitizeOfficialLoginUrl('https://auth.openai.com:8443/codex/device', nativeAuth.CODEX_LOGIN_HOSTS), '');
});

test('store materials: non-official disclosure, privacy/terms, screenshot warning', () => {
  const manifest = fs.readFileSync(path.join(repoRoot, 'manifest'), 'utf8');
  assert.match(manifest, /display_name\s*=.*非官方/);
  assert.match(manifest, /lifecycle scripts/);
  assert.match(manifest, /公共 GitHub 镜像/);
  assert.ok(fs.existsSync(path.join(repoRoot, 'docs/PRIVACY.md')));
  assert.ok(fs.existsSync(path.join(repoRoot, 'docs/TERMS.md')));
  const store = fs.readFileSync(path.join(repoRoot, 'docs/STORE_SUBMISSION.md'), 'utf8');
  assert.match(store, /不可直接上传/);
  assert.match(store, /真机重截/);
  const uninstall = fs.readFileSync(path.join(repoRoot, 'cmd/uninstall_callback'), 'utf8');
  assert.ok(uninstall.includes('managed-agents'));
  const main = fs.readFileSync(path.join(repoRoot, 'cmd/main'), 'utf8');
  assert.match(main, /flock -w 30/);
});

// ---------- server integration ----------
function reqUnix(sock, method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      socketPath: sock, method, path: urlPath,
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

test('server: settings atomicity, env masking, login gating, update held-body, session revoke on TCP toggle', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-deep-srv-'));
  const pkgvar = path.join(root, 'var');
  const appdest = path.join(root, 'app');
  const sock = path.join(appdest, 'app.sock');
  fs.mkdirSync(pkgvar, { recursive: true });
  fs.mkdirSync(appdest, { recursive: true });
  const tcpPort = 41000 + Math.floor(Math.random() * 8000);
  const child = spawn(process.execPath, [path.join(repoRoot, 'app/console/server.mjs')], {
    env: {
      PATH: process.env.PATH,
      TRIM_PKGVAR: pkgvar,
      TRIM_APPDEST: appdest,
      CONSOLE_SOCK: sock,
      CONSOLE_PORT: String(tcpPort),
      ORCA_PORT: String(tcpPort + 1),
      ORCA_NO_AUTOSTART: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const admin = { 'X-Trim-IsAdmin': 'true', 'X-Orca-Console': '1' };
  const gw = (m, p, opts = {}) => reqUnix(sock, m, `/app/orca-console${p}`, { headers: admin, ...opts });
  try {
    const deadline = Date.now() + 15000;
    for (;;) {
      try {
        const r = await reqUnix(sock, 'GET', '/app/orca-console/api/auth/me');
        if (r.status === 200) break;
      } catch {}
      if (Date.now() > deadline) throw new Error('server not ready');
      await new Promise((r) => setTimeout(r, 100));
    }

    // login via gateway is rejected even for admin header
    const gwLogin = await gw('POST', '/api/auth/login', { body: { password: 'whatever1' } });
    assert.equal(gwLogin.status, 403);

    // settings: rejected request must not partially apply
    const bad = await gw('POST', '/api/settings', {
      body: { pairingAddress: '10.0.0.9', npmRegistry: 'https://127.0.0.1:4873/' },
    });
    assert.equal(bad.status, 400);
    let st = await gw('GET', '/api/settings');
    assert.notEqual(st.json.pairingAddress, '10.0.0.9');

    // leading-dash address rejected
    const dash = await gw('POST', '/api/settings', { body: { pairingAddress: '--help' } });
    assert.equal(dash.status, 400);

    // global env secret masked on read, sentinel preserves, forbidden key rejected
    const envSave = await gw('POST', '/api/settings', { body: { env: { MY_API_TOKEN: 'supersecretvalue', PLAIN: 'v1' } } });
    assert.equal(envSave.status, 200);
    st = await gw('GET', '/api/settings');
    assert.ok(!JSON.stringify(st.json.env).includes('supersecretvalue'));
    assert.equal(st.json.env.PLAIN, 'v1');
    const envResave = await gw('POST', '/api/settings', { body: { env: { MY_API_TOKEN: '••••••••', PLAIN: 'v2' } } });
    assert.equal(envResave.status, 200);
    const onDisk = JSON.parse(fs.readFileSync(path.join(pkgvar, 'settings.json'), 'utf8'));
    assert.equal(onDisk.env.MY_API_TOKEN, 'supersecretvalue');
    assert.equal(onDisk.env.PLAIN, 'v2');
    const forb = await gw('POST', '/api/settings', { body: { env: { LD_PRELOAD: '/tmp/evil.so' } } });
    assert.equal(forb.status, 400);

    // update held-body: first request holds body, second must get 409
    const held = http.request({
      socketPath: sock, method: 'POST', path: '/app/orca-console/api/orca/update',
      headers: { ...admin, 'Content-Type': 'application/json', 'Content-Length': 64 },
    });
    const heldDone = new Promise((resolve) => {
      held.on('response', (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      held.on('error', () => resolve(-1));
    });
    held.write('{');
    await new Promise((r) => setTimeout(r, 300));
    const second = await gw('POST', '/api/orca/update', { body: {} });
    assert.equal(second.status, 409);
    held.end('"version":"bad!!"}'.padEnd(63, ' '));
    assert.equal(await heldDone, 400);
    const upSt = await gw('GET', '/api/orca/update/status');
    assert.equal(upSt.json.running, false);

    // TCP login + session revocation on toggle
    const acc = await gw('POST', '/api/access', { body: { tcpEnabled: true, tcpPort, sessionHours: 24, password: 'Test1234pass' } });
    assert.equal(acc.status, 200, acc.text);
    const login = await new Promise((resolve, reject) => {
      const payload = JSON.stringify({ password: 'Test1234pass' });
      const req = http.request({
        hostname: '127.0.0.1', port: tcpPort, method: 'POST', path: '/api/auth/login',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), 'X-Orca-Console': '1', Host: `127.0.0.1:${tcpPort}` },
      }, (res) => { res.resume(); res.on('end', () => resolve(res)); });
      req.on('error', reject);
      req.end(payload);
    });
    assert.equal(login.statusCode, 200);
    const cookie = (login.headers['set-cookie'] || [''])[0].split(';')[0];
    assert.ok(cookie.includes('orca_console_session='));
    // disable + re-enable TCP: old session must be revoked
    assert.equal((await gw('POST', '/api/access', { body: { tcpEnabled: false } })).status, 200);
    assert.equal((await gw('POST', '/api/access', { body: { tcpEnabled: true, tcpPort } })).status, 200);
    const me = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1', port: tcpPort, method: 'GET', path: '/api/status',
        headers: { Cookie: cookie, Host: `127.0.0.1:${tcpPort}` },
      }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
      req.end();
    });
    assert.equal(me, 401);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 500));
    try { child.kill('SIGKILL'); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('installer runs npm with one-time empty HOME and per-task cache, cleaned up after', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-deep-inst-'));
  try {
    const managedRoot = path.join(root, 'managed');
    const realHome = path.join(root, 'home');
    fs.mkdirSync(path.join(realHome, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(realHome, '.claude', '.credentials.json'), '{"secret":1}');
    const recordFile = path.join(root, 'npm-env.txt');
    const npmBin = path.join(root, 'npm');
    fs.writeFileSync(npmBin, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "10.9.0"; exit 0; fi
printf 'HOME=%s\\nCACHE=%s\\nCREDS=%s\\n' "$HOME" "$npm_config_cache" "$([ -f "$HOME/.claude/.credentials.json" ] && echo present || echo absent)" > "${recordFile}"
PREFIX=""
PREV=""
for arg in "$@"; do if [ "$PREV" = "--prefix" ]; then PREFIX="$arg"; fi; PREV="$arg"; done
mkdir -p "$PREFIX/node_modules/.bin" "$PREFIX/node_modules/@anthropic-ai/claude-code"
printf '{"name":"@anthropic-ai/claude-code","version":"1.2.3"}\\n' > "$PREFIX/node_modules/@anthropic-ai/claude-code/package.json"
printf '#!/bin/sh\\necho "claude 1.2.3"\\n' > "$PREFIX/node_modules/.bin/claude"
chmod 755 "$PREFIX/node_modules/.bin/claude"
echo "added 1 package"
`, { mode: 0o755 });
    const mgr = installer.createInstallerManager({
      managedRoot,
      homeDir: realHome,
      getNpmBin: () => npmBin,
      minFreeBytes: 0,
      timeoutMs: 10000,
    });
    const r = await mgr.execute({ agentId: 'claude', action: 'install' });
    assert.equal(r.status, 202);
    const deadline = Date.now() + 10000;
    let task;
    for (;;) {
      task = mgr.getTask(r.task.id, true);
      if (task && ['succeeded', 'failed', 'cancelled'].includes(task.status)) break;
      if (Date.now() > deadline) throw new Error('install task timeout');
      await new Promise((res) => setTimeout(res, 50));
    }
    assert.equal(task.status, 'succeeded', task.logText);
    const rec = fs.readFileSync(recordFile, 'utf8');
    assert.match(rec, /CREDS=absent/);
    assert.ok(!rec.includes(`HOME=${realHome}`), rec);
    const homeLine = rec.split('\n').find((l) => l.startsWith('HOME=')).slice(5);
    assert.equal(fs.existsSync(homeLine), false, 'temp HOME cleaned up');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('startup backs up damaged JSON and unsafe legacy relays before later saves', () => {
  const file = path.join(tmpDir, 'startup.json');
  for (const [raw, suffix] of [
    ['{bad', '.corrupt.bak'],
    [JSON.stringify({ relays: [{ id: 'old', baseUrl: 'https://example.test/api?x=1', apiKey: 'dummy' }] }), '.bak-unsafe-relay'],
  ]) {
    fs.writeFileSync(file, raw);
    const { settings: cfg } = settings.migrateLegacySettingsFile(file);
    if (cfg.relays.length) assert.equal(cfg.relays[0].baseUrl, '');
    settings.atomicWrite(file, JSON.stringify(cfg));
    assert.equal(fs.readFileSync(file + suffix, 'utf8'), raw);
    assert.equal(fs.statSync(file + suffix).mode & 0o777, 0o600);
  }
});

test('registry handles mapped IPs, DNS root dots and ordinary fe80 names', () => {
  for (const host of ['localhost.', 'metadata.google.internal.', '[::ffff:127.0.0.1]', '[::ffff:169.254.169.254]']) {
    assert.equal(settings.validateNpmRegistryUrl('https://' + host).ok, false);
  }
  assert.ok(settings.validateNpmRegistryUrl('https://fe80.example.org').ok);
});

test('update gates replacement on cancellation and rejects cancellation after commit', () => {
  const src = fs.readFileSync(path.join(repoRoot, 'app/console/server.mjs'), 'utf8');
  assert.match(src, /await verifyArchive[^]*?if \(updateCancelRequested\) throw[^]*?const tx = await runCmd\('tar'[^]*?if \(updateCancelRequested\) throw[^]*?await installRuntime/);
  assert.match(src, /\['installing', 'restarting'\].includes\(updateState.phase\)[^]*?send\(res, 409/);
});

test('failed settings refresh blocks stale form submissions', () => {
  const src = fs.readFileSync(path.join(repoRoot, 'app/console/public/app.js'), 'utf8');
  const body = src.slice(src.indexOf('function settingsSaveBlocked'), src.indexOf("$('settingsForm').addEventListener", src.indexOf('function settingsSaveBlocked')));
  const blocked = new Function('settingsData', 'settingsLoadFailed', 'toast', 'loadSettings', body + ';return settingsSaveBlocked()');
  assert.equal(blocked({}, true, () => {}, () => {}), true);
  assert.equal(blocked({}, false), false);
});
