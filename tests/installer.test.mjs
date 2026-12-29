import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { REGISTRY, AGENT_BY_ID, writeShim, shimPath } from '../app/console/lib/agents.mjs';
import {
  INSTALL_CATALOG,
  MANAGED_META_FILE,
  getInstallSpec,
  managedAgentDir,
  isManagedPath,
  findManagedBinary,
  classifyInstallSource,
  validateRegistryUrl,
  buildInstallerEnv,
  sanitizeLogLine,
  createInstallerManager,
  cleanupStaleManagedDirs,
} from '../app/console/lib/installer.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverScript = path.resolve(__dirname, '..', 'app', 'console', 'server.mjs');

function makeMockNpm(dir, scriptBody) {
  const npmBin = path.join(dir, 'npm');
  fs.writeFileSync(npmBin, `#!/bin/sh\n${scriptBody}\n`, { mode: 0o755 });
  return npmBin;
}

async function waitForTaskDone(mgr, taskId, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const t = mgr.getTask(taskId, true);
    if (t && ['succeeded', 'failed', 'cancelled'].includes(t.status)) return t;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`task ${taskId} did not finish in time`);
}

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

test('INSTALL_CATALOG matches REGISTRY 1:1 with valid package specs and manual notes', () => {
  const regIds = REGISTRY.map((a) => a.id).sort();
  const catIds = Object.keys(INSTALL_CATALOG).sort();
  assert.deepEqual(catIds, regIds);

  for (const agent of REGISTRY) {
    const spec = getInstallSpec(agent.id);
    assert.ok(spec, `missing spec for ${agent.id}`);
    assert.ok(typeof spec.supported === 'boolean');
    assert.ok(spec.note && spec.note.length > 0, `missing note for ${agent.id}`);
    assert.ok(spec.manualUrl && /^https:\/\//.test(spec.manualUrl), `invalid manualUrl for ${agent.id}`);
    if (spec.supported) {
      assert.equal(spec.method, 'npm');
      assert.match(spec.package, /^(@[a-z0-9-]+\/)?[a-z0-9._-]+$/i);
      assert.ok(Array.isArray(spec.binNames) && spec.binNames.length > 0);
    } else {
      assert.equal(spec.method, 'manual');
      assert.equal(spec.package, null);
    }
  }
  assert.equal(getInstallSpec('__proto__'), null);
  assert.equal(getInstallSpec('../etc'), null);
  assert.equal(getInstallSpec('unknown'), null);
});

test('managed path guards reject traversal and escaping symlinks', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-path-'));
  try {
    const managedRoot = path.join(root, 'managed');
    const outside = path.join(root, 'outside');
    fs.mkdirSync(managedRoot, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const outsideBin = path.join(outside, 'claude');
    fs.writeFileSync(outsideBin, '#!/bin/sh\necho ext\n', { mode: 0o755 });

    assert.throws(() => managedAgentDir(managedRoot, '../outside'));
    assert.throws(() => managedAgentDir(managedRoot, '__proto__'));
    assert.equal(managedAgentDir(managedRoot, 'claude'), path.join(managedRoot, 'claude'));

    // Symlink inside managed bin pointing outside MUST NOT be treated as managed binary
    const escDir = path.join(managedRoot, 'claude', 'node_modules', '.bin');
    fs.mkdirSync(escDir, { recursive: true });
    fs.symlinkSync(outsideBin, path.join(escDir, 'claude'));
    assert.equal(findManagedBinary(managedRoot, AGENT_BY_ID.claude), '');
    assert.equal(isManagedPath(managedRoot, path.join(escDir, 'claude')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('validateRegistryUrl, sanitizeLogLine, and buildInstallerEnv enforce security boundaries', () => {
  assert.deepEqual(validateRegistryUrl(''), { ok: true, url: '' });
  assert.equal(validateRegistryUrl('https://registry.npmmirror.com').ok, true);
  assert.equal(validateRegistryUrl('http://127.0.0.1:4873').ok, true);
  assert.equal(validateRegistryUrl('file:///etc/passwd').ok, false);
  assert.equal(validateRegistryUrl('javascript:alert(1)').ok, false);
  assert.equal(validateRegistryUrl('https://registry.example/\n--evil').ok, false);
  assert.equal(validateRegistryUrl('https://user:secret@registry.example/').ok, false);
  assert.equal(validateRegistryUrl('https://registry.example/?token=123').ok, false);
  assert.equal(validateRegistryUrl('https://registry.example/#hash').ok, false);

  const dirty = '\x1b[31mError\x1b[0m Bearer abcdefghijkl ANTHROPIC_API_KEY=sk-1234567890abcdef1234';
  const clean = sanitizeLogLine(dirty);
  assert.ok(!clean.includes('\x1b[31m'));
  assert.ok(!clean.includes('abcdefghijkl'));
  assert.ok(!clean.includes('sk-1234567890abcdef1234'));
  assert.ok(clean.includes('[已脱敏]'));

  const prevTok = process.env.TRIM_API_TOKEN;
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.TRIM_API_TOKEN = 'must-not-leak-token';
  process.env.ANTHROPIC_API_KEY = 'must-not-leak-key';
  try {
    const env = buildInstallerEnv({ npmDir: '/mock/npm', proxy: 'http://127.0.0.1:7890', cacheDir: '/tmp/cache', homeDir: '/tmp/home' });
    assert.equal(env.TRIM_API_TOKEN, undefined);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.equal(env.npm_config_cache, '/tmp/cache');
    assert.ok(env.PATH.startsWith('/mock/npm:'));
  } finally {
    if (prevTok === undefined) delete process.env.TRIM_API_TOKEN; else process.env.TRIM_API_TOKEN = prevTok;
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey;
  }
});

test('classifyInstallSource distinguishes missing, system, and managed accurately', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-src-'));
  try {
    const managedRoot = path.join(root, 'managed');
    const sysBin = path.join(root, 'sys-claude');
    fs.writeFileSync(sysBin, '#!/bin/sh\necho 0.9.0\n', { mode: 0o755 });

    const missing = classifyInstallSource({ managedRoot, agent: AGENT_BY_ID.claude, configuredPath: '', candidates: [] });
    assert.equal(missing.installSource, 'missing');
    assert.equal(missing.managedInstalled, false);

    const system = classifyInstallSource({
      managedRoot,
      agent: AGENT_BY_ID.claude,
      configuredPath: sysBin,
      candidates: [{ path: sysBin, source: 'PATH', runnable: true, version: '0.9.0' }],
    });
    assert.equal(system.installSource, 'system');
    assert.equal(system.managedInstalled, false);
    assert.equal(system.systemVersion, '0.9.0');

    const mDir = path.join(managedRoot, 'claude');
    const mBin = path.join(mDir, 'node_modules', '.bin', 'claude');
    fs.mkdirSync(path.dirname(mBin), { recursive: true });
    fs.writeFileSync(mBin, '#!/bin/sh\necho 2.0.0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(mDir, MANAGED_META_FILE), JSON.stringify({ managed: true, version: '2.0.0' }));

    const managed = classifyInstallSource({
      managedRoot,
      agent: AGENT_BY_ID.claude,
      configuredPath: mBin,
      candidates: [{ path: mBin, source: 'managed', runnable: true, version: '2.0.0' }],
    });
    assert.equal(managed.installSource, 'managed');
    assert.equal(managed.managedInstalled, true);
    assert.equal(managed.managedVersion, '2.0.0');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('installer manager handles install, rollback on failed update, alias bin (continue->cn), concurrency, log truncation, timeout, cancel, and safe uninstall', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-mgr-'));
  try {
    const managedRoot = path.join(root, 'managed');
    const binDir = path.join(root, 'bin');
    const agentsDir = path.join(root, 'agents');
    const mockDir = path.join(root, 'mock');
    const stateFile = path.join(root, 'mock-mode');
    fs.mkdirSync(mockDir, { recursive: true });
    fs.mkdirSync(agentsDir, { recursive: true });

    // Create a versatile mock npm supporting install / spam-logs / fail / sleep modes
    const npmBin = makeMockNpm(mockDir, `
MODE=$(cat "${stateFile}" 2>/dev/null || echo ok)
PREFIX=""
PREV=""
PKG=""
for arg in "$@"; do
  if [ "$PREV" = "--prefix" ]; then PREFIX="$arg"; fi
  PREV="$arg"
  PKG="$arg"
done
if [ "$1" = "--version" ]; then echo "10.9.0"; exit 0; fi
if [ "$MODE" = "fail" ]; then
  echo "npm ERR! simulated failure sk-secretkey1234567890abcd" >&2
  exit 1
fi
if [ "$MODE" = "sleep" ]; then
  echo "installing slowly..."
  sleep 10
  exit 0
fi
if [ "$MODE" = "spam" ]; then
  i=1
  while [ "$i" -le 320 ]; do
    echo "log line number $i sk-abcdefghijklmnopqrstuvwxyz"
    i=$((i + 1))
  done
fi
case "$PKG" in
  @anthropic-ai/claude-code@latest) BIN="claude"; VER="1.2.3"; PKGDIR="@anthropic-ai/claude-code" ;;
  @continuedev/cli@latest) BIN="cn"; VER="0.5.0"; PKGDIR="@continuedev/cli" ;;
  @earendil-works/pi-coding-agent@latest) BIN="pi"; VER="0.9.1"; PKGDIR="@earendil-works/pi-coding-agent"; echo "$*" > "${root}/pi-args" ;;
  *) BIN="cli"; VER="0.1.0"; PKGDIR="cli" ;;
esac
if [ "$MODE" = "v2" ]; then VER="2.0.0"; fi
mkdir -p "$PREFIX/node_modules/.bin" "$PREFIX/node_modules/$PKGDIR"
printf '{"name":"%s","version":"%s"}\n' "$PKGDIR" "$VER" > "$PREFIX/node_modules/$PKGDIR/package.json"
printf '#!/bin/sh\necho "%s %s"\n' "$BIN" "$VER" > "$PREFIX/node_modules/.bin/$BIN"
chmod 755 "$PREFIX/node_modules/.bin/$BIN"
echo "added 1 package ($VER)"
`);

    const installed = [];
    const uninstalled = [];
    const mgr = createInstallerManager({
      managedRoot,
      binDir,
      homeDir: path.join(root, 'home'),
      getNpmBin: () => npmBin,
      timeoutMs: 1200,
      minFreeBytes: 0,
      onInstalled: async (info) => {
        installed.push(info);
        writeShim(AGENT_BY_ID[info.agentId], { path: info.binPath, homeMode: 'isolated', env: {} }, binDir, agentsDir);
      },
      onUninstalled: async (info) => {
        uninstalled.push(info);
      },
    });

    // 1) Successful install of claude
    fs.writeFileSync(stateFile, 'ok');
    const r1 = await mgr.execute({ agentId: 'claude', action: 'install' });
    assert.equal(r1.ok, true);
    assert.equal(r1.status, 202);
    const t1 = await waitForTaskDone(mgr, r1.task.id);
    assert.equal(t1.status, 'succeeded');
    assert.equal(t1.version, '1.2.3');
    assert.ok(fs.existsSync(shimPath(binDir, AGENT_BY_ID.claude)));
    assert.equal(installed.length, 1);

    // 2) Alias binary: continue installs 'cn' and generates 'continue' wrapper
    const rCont = await mgr.execute({ agentId: 'continue', action: 'install' });
    assert.equal(rCont.status, 202);
    const tCont = await waitForTaskDone(mgr, rCont.task.id);
    assert.equal(tCont.status, 'succeeded');
    assert.ok(tCont.binPath.endsWith(path.join('node_modules', '.bin', 'cn')));
    assert.ok(fs.existsSync(shimPath(binDir, AGENT_BY_ID.continue)));

    // 3) Pi uses --ignore-scripts per upstream recommendation
    const rPi = await mgr.execute({ agentId: 'pi', action: 'install' });
    const tPi = await waitForTaskDone(mgr, rPi.task.id);
    assert.equal(tPi.status, 'succeeded');
    assert.ok(fs.readFileSync(path.join(root, 'pi-args'), 'utf8').includes('--ignore-scripts'));

    // 4) Failed update preserves previous working claude v1.2.3 and redacts secret
    fs.writeFileSync(stateFile, 'fail');
    const rFail = await mgr.execute({ agentId: 'claude', action: 'update' });
    assert.equal(rFail.status, 202);
    const tFail = await waitForTaskDone(mgr, rFail.task.id);
    assert.equal(tFail.status, 'failed');
    assert.ok(tFail.message.includes('保留原托管版本 v1.2.3'));
    assert.ok(!tFail.logText.includes('sk-secretkey1234567890abcd'));
    assert.ok(tFail.logText.includes('sk-[已脱敏]'));
    const metaAfterFail = JSON.parse(fs.readFileSync(path.join(managedRoot, 'claude', MANAGED_META_FILE), 'utf8'));
    assert.equal(metaAfterFail.version, '1.2.3');

    // 5) Log truncation (>250 lines) and secret redaction
    fs.writeFileSync(stateFile, 'spam');
    const rSpam = await mgr.execute({ agentId: 'claude', action: 'update' });
    const tSpam = await waitForTaskDone(mgr, rSpam.task.id);
    assert.equal(tSpam.status, 'succeeded');
    assert.equal(tSpam.logTruncated, true);
    assert.ok(tSpam.logs.length <= 250);
    assert.ok(!tSpam.logText.includes('sk-abcdefghijklmnopqrstuvwxyz'));

    // 6) Concurrency conflict & cancel
    fs.writeFileSync(stateFile, 'sleep');
    const rSleep = await mgr.execute({ agentId: 'codex', action: 'install' });
    assert.equal(rSleep.status, 202);
    const rDup = await mgr.execute({ agentId: 'codex', action: 'install' });
    assert.equal(rDup.status, 409);
    assert.equal(rDup.code, 'AGENT_TASK_BUSY');
    await new Promise((r) => setTimeout(r, 150));
    const cRes = mgr.cancel({ agentId: 'codex' });
    assert.equal(cRes.ok, true);
    const tCancel = await waitForTaskDone(mgr, rSleep.task.id);
    assert.equal(tCancel.status, 'cancelled');
    assert.equal(fs.existsSync(path.join(managedRoot, 'codex')), false);

    // 7) Timeout kills slow install & preserves existing managed claude
    const rTimeout = await mgr.execute({ agentId: 'claude', action: 'update' });
    const tTimeout = await waitForTaskDone(mgr, rTimeout.task.id, 5000);
    assert.equal(tTimeout.status, 'failed');
    assert.ok(tTimeout.message.includes('超时'));
    assert.ok(fs.existsSync(findManagedBinary(managedRoot, AGENT_BY_ID.claude)));

    // 8) Uninstall removes managed dir while preserving user login state in agentsDir
    const credFile = path.join(agentsDir, 'claude', '.claude', '.credentials.json');
    fs.mkdirSync(path.dirname(credFile), { recursive: true });
    fs.writeFileSync(credFile, '{"token":"keep"}', { mode: 0o600 });
    const unOk = await mgr.execute({ agentId: 'claude', action: 'uninstall' });
    assert.equal(unOk.ok, true);
    assert.equal(fs.existsSync(path.join(managedRoot, 'claude')), false);
    assert.equal(fs.existsSync(credFile), true, 'user login state must be preserved');
    assert.equal(uninstalled.length, 1);

    // 9) Uninstall refuses non-managed agent
    const unBad = await mgr.execute({ agentId: 'gemini', action: 'uninstall' });
    assert.equal(unBad.ok, false);
    assert.equal(unBad.code, 'NOT_MANAGED');

    // 10) Unsupported agent rejected
    const unSupp = await mgr.execute({ agentId: 'cursor-agent', action: 'install' });
    assert.equal(unSupp.ok, false);
    assert.equal(unSupp.status, 400);

    // 11) Missing npm rejected cleanly
    const noNpmMgr = createInstallerManager({
      managedRoot,
      getNpmBin: () => path.join(root, 'does-not-exist-npm'),
      minFreeBytes: 0,
    });
    const noNpmRes = await noNpmMgr.execute({ agentId: 'claude', action: 'install' });
    assert.equal(noNpmRes.ok, false);
    assert.equal(noNpmRes.code, 'NPM_MISSING');

    // 12) Disk full rejected cleanly
    const fullDiskMgr = createInstallerManager({
      managedRoot,
      getNpmBin: () => npmBin,
      minFreeBytes: Number.MAX_SAFE_INTEGER,
    });
    const fullRes = await fullDiskMgr.execute({ agentId: 'claude', action: 'install' });
    assert.equal(fullRes.ok, false);
    assert.equal(fullRes.status, 507);
    assert.equal(fullRes.code, 'DISK_FULL');

    // 13) cleanupStaleManagedDirs cleans .tmp-* and .old-* without touching real managed dir
    fs.mkdirSync(path.join(managedRoot, '.tmp-stale-1'), { recursive: true });
    fs.mkdirSync(path.join(managedRoot, '.old-stale-1'), { recursive: true });
    cleanupStaleManagedDirs(managedRoot);
    assert.equal(fs.existsSync(path.join(managedRoot, '.tmp-stale-1')), false);
    assert.equal(fs.existsSync(path.join(managedRoot, '.old-stale-1')), false);
    assert.equal(fs.existsSync(path.join(managedRoot, 'continue')), true);

    mgr.shutdown();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('HTTP installer API enforces auth, CSRF, whitelists, and full managed lifecycle', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-http-'));
  const pkgvar = path.join(root, 'var');
  const appdest = path.join(root, 'app');
  const mockDir = path.join(root, 'mock');
  const sock = path.join(appdest, 'app.sock');
  const stateFile = path.join(root, 'http-mock-mode');
  fs.mkdirSync(pkgvar, { recursive: true });
  fs.mkdirSync(appdest, { recursive: true });
  fs.mkdirSync(mockDir, { recursive: true });

  const mockNpm = makeMockNpm(mockDir, `
MODE=$(cat "${stateFile}" 2>/dev/null || echo v1)
if [ "$1" = "--version" ]; then echo "10.8.0"; exit 0; fi
printf '%s\n' "$*" > "${path.join(root, 'last-npm-args')}"
PREFIX=""
PREV=""
for arg in "$@"; do
  if [ "$PREV" = "--prefix" ]; then PREFIX="$arg"; fi
  PREV="$arg"
done
if [ "$MODE" = "fail" ]; then echo "npm ERR! fail" >&2; exit 1; fi
VER="1.0.0"
mkdir -p "$PREFIX/node_modules/.bin" "$PREFIX/node_modules/@anthropic-ai/claude-code"
printf '{"name":"@anthropic-ai/claude-code","version":"%s"}\n' "$VER" > "$PREFIX/node_modules/@anthropic-ai/claude-code/package.json"
printf '#!/bin/sh\necho "claude %s"\n' "$VER" > "$PREFIX/node_modules/.bin/claude"
chmod 755 "$PREFIX/node_modules/.bin/claude"
echo "installed $VER"
`);

  const sysFake = path.join(root, 'sys-gemini');
  fs.writeFileSync(sysFake, '#!/bin/sh\necho "0.2.0"\n', { mode: 0o755 });

  const basePort = 41000 + Math.floor(Math.random() * 6000);
  const child = spawn(process.execPath, [serverScript], {
    env: {
      PATH: process.env.PATH,
      TRIM_PKGVAR: pkgvar,
      TRIM_APPDEST: appdest,
      CONSOLE_SOCK: sock,
      CONSOLE_PORT: String(basePort),
      ORCA_PORT: String(basePort + 1),
      ORCA_NO_AUTOSTART: '1',
      ORCA_INSTALLER_NPM_BIN: mockNpm,
      ORCA_INSTALL_MIN_FREE_BYTES: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const admin = { 'X-Trim-IsAdmin': 'true' };
  try {
    await waitForSocket(sock);

    // 1) Auth & CSRF protection
    const noAuth = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/install/status');
    assert.equal(noAuth.status, 403);
    const csrfInstall = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: { ...admin, Origin: 'http://evil.example' },
      body: { agent: 'claude', action: 'install' },
    });
    assert.equal(csrfInstall.status, 403);

    // 2) Input whitelist & injection guards
    for (const badBody of [
      { agent: 'claude; id', action: 'install' },
      { agent: '__proto__', action: 'install' },
      { agent: 'claude', action: 'curl-pipe-bash' },
      { agent: 'cursor-agent', action: 'install' },
    ]) {
      const r = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
        headers: admin,
        body: badBody,
      });
      assert.equal(r.status, 400);
    }

    // 3) Save system gemini; uninstall must refuse to touch it
    await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'gemini', path: sysFake, enabled: true, env: {} },
    });
    const unSys = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: admin,
      body: { agent: 'gemini', action: 'uninstall' },
    });
    assert.equal(unSys.status, 400);
    assert.equal(fs.existsSync(sysFake), true);

    // 4) Install claude via HTTP API
    const instRes = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: admin,
      body: { agent: 'claude', action: 'install' },
    });
    assert.equal(instRes.status, 202);
    assert.equal(instRes.json.ok, true);
    const taskId = instRes.json.task.id;

    let doneTask = null;
    for (let i = 0; i < 60; i++) {
      const tr = await reqUnix(sock, 'GET', `/app/orca-console/api/agents/install/tasks?taskId=${encodeURIComponent(taskId)}`, { headers: admin });
      assert.equal(tr.status, 200);
      const t = tr.json.tasks[0];
      if (t && ['succeeded', 'failed', 'cancelled'].includes(t.status)) {
        doneTask = t;
        break;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(doneTask);
    assert.equal(doneTask.status, 'succeeded');

    // 5) Check /api/agents reports managed status and shim exists
    const listRes = await reqUnix(sock, 'GET', '/app/orca-console/api/agents', { headers: admin });
    assert.equal(listRes.status, 200);
    assert.equal(listRes.json.agents.claude.installer.installSource, 'managed');
    assert.equal(listRes.json.agents.claude.installer.managedVersion, '1.0.0');
    assert.equal(listRes.json.agents.claude.installer.canUpdate, true);
    assert.equal(listRes.json.agents.claude.installer.canUninstall, true);
    assert.equal(listRes.json.agents.claude.wrapperExists, true);
    assert.equal(listRes.json.agents.gemini.installer.installSource, 'system');
    assert.equal(listRes.json.agents.gemini.installer.canUninstall, false);

    // 6) Failing update preserves managed v1.0.0
    fs.writeFileSync(stateFile, 'fail');
    const updRes = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: admin,
      body: { agent: 'claude', action: 'update' },
    });
    assert.equal(updRes.status, 202);
    for (let i = 0; i < 60; i++) {
      const tr = await reqUnix(sock, 'GET', `/app/orca-console/api/agents/install/tasks?taskId=${encodeURIComponent(updRes.json.task.id)}`, { headers: admin });
      const t = tr.json.tasks[0];
      if (t && t.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 80));
    }
    const stillManaged = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/install/status', { headers: admin });
    assert.equal(stillManaged.json.agents.claude.installSource, 'managed');
    assert.equal(stillManaged.json.agents.claude.managedVersion, '1.0.0');

    // 7) Uninstall removes managed files & shim but preserves user login state
    const credFile = path.join(pkgvar, 'agents', 'claude', '.claude', '.credentials.json');
    fs.mkdirSync(path.dirname(credFile), { recursive: true });
    fs.writeFileSync(credFile, '{"secret":"keep"}', { mode: 0o600 });
    const unRes = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: admin,
      body: { agent: 'claude', action: 'uninstall' },
    });
    assert.equal(unRes.status, 200);
    assert.equal(unRes.json.ok, true);
    assert.equal(fs.existsSync(credFile), true);
    assert.equal(fs.existsSync(path.join(pkgvar, 'bin', 'claude')), false);
    assert.equal(fs.existsSync(path.join(pkgvar, 'managed-agents', 'claude')), false);

    // 8) Invalid taskId query rejected
    const badTaskId = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/install/tasks?taskId=../../etc', { headers: admin });
    assert.equal(badTaskId.status, 400);

    // 9) npmRegistry settings validation, persistence, default inheritance, and explicit override
    for (const badReg of [
      'ftp://registry.example.com/',
      'https://user:pass@registry.example.com/',
      'https://registry.example.com/?token=1',
      'https://registry.example.com/ --evil',
      12345,
    ]) {
      const badSave = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
        headers: admin,
        body: { npmRegistry: badReg },
      });
      assert.equal(badSave.status, 400);
    }

    const savePreset = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: { npmRegistry: 'https://registry.npmmirror.com' },
    });
    assert.equal(savePreset.status, 200);
    const readPreset = await reqUnix(sock, 'GET', '/app/orca-console/api/settings', { headers: admin });
    assert.equal(readPreset.json.npmRegistry, 'https://registry.npmmirror.com/');

    // Save custom URL
    const saveCustom = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: { npmRegistry: 'https://mirrors.cloud.tencent.com/npm/' },
    });
    assert.equal(saveCustom.status, 200);
    const readCustom = await reqUnix(sock, 'GET', '/app/orca-console/api/settings', { headers: admin });
    assert.equal(readCustom.json.npmRegistry, 'https://mirrors.cloud.tencent.com/npm/');

    // Install WITHOUT explicit registry inherits saved npmRegistry
    fs.writeFileSync(stateFile, 'v1');
    const lastArgsFile = path.join(root, 'last-npm-args');
    const inheritRes = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: admin,
      body: { agent: 'claude', action: 'install' },
    });
    assert.equal(inheritRes.status, 202);
    for (let i = 0; i < 60; i++) {
      const tr = await reqUnix(sock, 'GET', `/app/orca-console/api/agents/install/tasks?taskId=${encodeURIComponent(inheritRes.json.task.id)}`, { headers: admin });
      if (tr.json.tasks[0]?.status === 'succeeded') break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(fs.readFileSync(lastArgsFile, 'utf8').includes('--registry https://mirrors.cloud.tencent.com/npm/'));

    // Update WITH explicit registry overrides saved npmRegistry
    const overrideRes = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: admin,
      body: { agent: 'claude', action: 'update', registry: 'https://mirrors.huaweicloud.com/repository/npm/' },
    });
    assert.equal(overrideRes.status, 202);
    for (let i = 0; i < 60; i++) {
      const tr = await reqUnix(sock, 'GET', `/app/orca-console/api/agents/install/tasks?taskId=${encodeURIComponent(overrideRes.json.task.id)}`, { headers: admin });
      if (tr.json.tasks[0]?.status === 'succeeded') break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(fs.readFileSync(lastArgsFile, 'utf8').includes('--registry https://mirrors.huaweicloud.com/repository/npm/'));

    // Update WITH explicit empty registry forces official default (no --registry flag)
    const forceDefaultRes = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: admin,
      body: { agent: 'claude', action: 'update', registry: '' },
    });
    assert.equal(forceDefaultRes.status, 202);
    for (let i = 0; i < 60; i++) {
      const tr = await reqUnix(sock, 'GET', `/app/orca-console/api/agents/install/tasks?taskId=${encodeURIComponent(forceDefaultRes.json.task.id)}`, { headers: admin });
      if (tr.json.tasks[0]?.status === 'succeeded') break;
      await new Promise((r) => setTimeout(r, 80));
    }
    assert.ok(!fs.readFileSync(lastArgsFile, 'utf8').includes('--registry'));

    // Reset back to official default
    const resetRes = await reqUnix(sock, 'POST', '/app/orca-console/api/settings', {
      headers: admin,
      body: { npmRegistry: '' },
    });
    assert.equal(resetRes.status, 200);
    const readReset = await reqUnix(sock, 'GET', '/app/orca-console/api/settings', { headers: admin });
    assert.equal(readReset.json.npmRegistry, '');

    const exitCode = await new Promise((resolve) => {
      child.once('exit', resolve);
      child.kill('SIGTERM');
    });
    assert.equal(exitCode, 0);
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  }
});
