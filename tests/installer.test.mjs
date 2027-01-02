import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { REGISTRY, AGENT_BY_ID, writeShim, shimPath, probeBinary } from '../app/console/lib/agents.mjs';
import {
  INSTALL_CATALOG,
  MANAGED_META_FILE,
  getInstallSpec,
  managedAgentDir,
  isManagedPath,
  findManagedBinary,
  classifyInstallSource,
  classifyProxy,
  validateRegistryUrl,
  buildInstallerEnv,
  buildSafePath,
  parseToolVersion,
  sanitizeLogLine,
  sanitizeProbeVersion,
  assessProbeOutput,
  BoundedLog,
  createInstallerManager,
  cleanupStaleManagedDirs,
  pendingInstallMarkerPath,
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

  const allowLifecycleScripts = new Set(['claude', 'opencode', 'amp']);
  for (const agent of REGISTRY) {
    const spec = getInstallSpec(agent.id);
    assert.ok(spec, `missing spec for ${agent.id}`);
    assert.ok(typeof spec.supported === 'boolean');
    assert.ok(spec.note && spec.note.length > 0, `missing note for ${agent.id}`);
    assert.ok(spec.manualUrl && /^https:\/\//.test(spec.manualUrl), `invalid manualUrl for ${agent.id}`);
    if (spec.supported) {
      assert.ok(['npm', 'github-release', 'pinned-tarball'].includes(spec.method), `unexpected method for ${agent.id}: ${spec.method}`);
      assert.ok(Array.isArray(spec.binNames) && spec.binNames.length > 0);
      if (spec.method === 'npm') {
        assert.match(spec.package, /^(@[a-z0-9-]+\/)?[a-z0-9._-]+$/i);
        assert.equal(typeof spec.ignoreScripts, 'boolean', `missing boolean ignoreScripts for ${agent.id}`);
        if (allowLifecycleScripts.has(agent.id)) {
          assert.equal(spec.ignoreScripts, false, `${agent.id} expected ignoreScripts: false`);
          assert.ok(spec.lifecycleScriptsReason && spec.lifecycleScriptsReason.length > 0, `${agent.id} missing lifecycleScriptsReason`);
          assert.ok(spec.note.includes('传递依赖'), `${agent.id} note should disclose transitive dependency scripts`);
        } else {
          assert.equal(spec.ignoreScripts, true, `${agent.id} should default to ignoreScripts: true`);
          assert.ok(spec.manualCmd.includes('--ignore-scripts'), `${agent.id} manualCmd should include --ignore-scripts`);
        }
      } else if (spec.method === 'github-release') {
        assert.match(spec.repo, /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
        assert.ok(spec.assetByArch?.x64 && spec.assetByArch?.arm64, `${agent.id} missing assetByArch`);
        assert.ok(spec.binRelPath, `${agent.id} missing binRelPath`);
      } else if (spec.method === 'pinned-tarball') {
        assert.ok(spec.pinned?.x64?.sha256 && spec.pinned?.arm64?.sha256, `${agent.id} missing pinned SHA-256`);
        assert.equal(spec.allowMirrors, false, `${agent.id} pinned-tarball must disable mirrors`);
        assert.ok(spec.binRelPath, `${agent.id} missing binRelPath`);
      }
    } else {
      assert.equal(spec.method, 'manual');
      assert.equal(spec.package, null);
      assert.ok(
        ['no_verified_archive', 'requires_python_env', 'no_official_cli'].includes(spec.unsupportedReason),
        `invalid unsupportedReason for ${agent.id}: ${spec.unsupportedReason}`,
      );
      for (const bad of ['手动安装后扫描', '重新扫描或填写路径', '扫描或填写路径', '填写可执行文件路径', '手动添加路径']) {
        assert.ok(!spec.note.includes(bad), `${agent.id} note contains contradictory phrase: ${bad}`);
      }
    }
  }
  assert.equal(getInstallSpec('devin').supported, true);
  assert.equal(getInstallSpec('devin').method, 'npm');
  assert.equal(getInstallSpec('devin').package, 'devin');
  assert.equal(getInstallSpec('devin').ignoreScripts, true);
  assert.ok(getInstallSpec('opencode').lifecycleScriptsReason.includes('二次调用 npm'));
  assert.ok(getInstallSpec('opencode').note.includes('二次调用 npm'));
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
  assert.equal(validateRegistryUrl('https://private.example.com:8443/npm/').ok, true);
  const httpLocal = validateRegistryUrl('http://127.0.0.1:4873');
  assert.equal(httpLocal.ok, false);
  assert.ok(httpLocal.msg.includes('https://'));
  assert.equal(validateRegistryUrl('http://registry.example.com/').ok, false);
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

test('classifyInstallSource distinguishes missing and managed accurately', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-src-'));
  try {
    const managedRoot = path.join(root, 'managed');
    const sysBin = path.join(root, 'sys-claude');
    fs.writeFileSync(sysBin, '#!/bin/sh\necho 0.9.0\n', { mode: 0o755 });

    const missing = classifyInstallSource({ managedRoot, agent: AGENT_BY_ID.claude, candidates: [] });
    assert.equal(missing.installSource, 'missing');
    assert.equal(missing.managedInstalled, false);

    // Pure managed mode ignores external/system candidates
    const ignoreSys = classifyInstallSource({
      managedRoot,
      agent: AGENT_BY_ID.claude,
      candidates: [{ path: sysBin, source: 'PATH', runnable: true, version: '0.9.0' }],
    });
    assert.equal(ignoreSys.installSource, 'missing');
    assert.equal(ignoreSys.managedInstalled, false);
    assert.equal(ignoreSys.systemPath, undefined);

    const mDir = path.join(managedRoot, 'claude');
    const mBin = path.join(mDir, 'node_modules', '.bin', 'claude');
    fs.mkdirSync(path.dirname(mBin), { recursive: true });
    fs.writeFileSync(mBin, '#!/bin/sh\necho 2.0.0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(mDir, MANAGED_META_FILE), JSON.stringify({ managed: true, version: '2.0.0' }));

    const managed = classifyInstallSource({
      managedRoot,
      agent: AGENT_BY_ID.claude,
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
  @anthropic-ai/claude-code@latest) BIN="claude"; VER="1.2.3"; PKGDIR="@anthropic-ai/claude-code"; echo "$*" > "${root}/claude-args" ;;
  @opencode/cli@latest) BIN="opencode"; VER="2.0.0"; PKGDIR="@opencode/cli"; echo "$*" > "${root}/opencode-args" ;;
  @ampcode/cli@latest) BIN="amp"; VER="1.0.0"; PKGDIR="@ampcode/cli"; echo "$*" > "${root}/amp-args" ;;
  @moonshot-ai/kimi-code@latest) BIN="kimi"; VER="2.0.0"; PKGDIR="@moonshot-ai/kimi-code"; echo "$*" > "${root}/kimi-args" ;;
  cline@latest) BIN="cline"; VER="3.0.0"; PKGDIR="cline"; echo "$*" > "${root}/cline-args" ;;
  @xai-official/grok@latest) BIN="grok"; VER="1.0.0"; PKGDIR="@xai-official/grok"; echo "$*" > "${root}/grok-args" ;;
  @factory/cli@latest) BIN="droid"; VER="1.42.0"; PKGDIR="@factory/cli"; echo "$*" > "${root}/droid-args" ;;
  @kilocode/cli@latest) BIN="kilo"; VER="7.11.3"; PKGDIR="@kilocode/cli"; echo "$*" > "${root}/kilo-args" ;;
  @continuedev/cli@latest) BIN="cn"; VER="0.5.0"; PKGDIR="@continuedev/cli"; echo "$*" > "${root}/continue-args" ;;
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

    // 1) Successful install of claude (lifecycle script allowed with explicit warning)
    fs.writeFileSync(stateFile, 'ok');
    const r1 = await mgr.execute({ agentId: 'claude', action: 'install' });
    assert.equal(r1.ok, true);
    assert.equal(r1.status, 202);
    const t1 = await waitForTaskDone(mgr, r1.task.id);
    assert.equal(t1.status, 'succeeded');
    assert.equal(t1.version, '1.2.3');
    assert.ok(!fs.readFileSync(path.join(root, 'claude-args'), 'utf8').includes('--ignore-scripts'));
    assert.ok(t1.logText.includes('该包安装时需执行 lifecycle scripts'));
    assert.ok(t1.logText.includes('同时会允许传递依赖执行 lifecycle scripts'));
    assert.ok(fs.existsSync(shimPath(binDir, AGENT_BY_ID.claude)));
    assert.equal(installed.length, 1);

    // 1b) Remaining whitelist packages (opencode, amp) disclose transitive dependency risk; opencode notes secondary npm call
    for (const [id, extraText] of [['opencode', '二次调用 npm'], ['amp', 'bin/amp.exe']]) {
      const rw = await mgr.execute({ agentId: id, action: 'install' });
      const tw = await waitForTaskDone(mgr, rw.task.id);
      assert.equal(tw.status, 'succeeded', `${id} install should succeed`);
      assert.ok(!fs.readFileSync(path.join(root, `${id}-args`), 'utf8').includes('--ignore-scripts'), `${id} should not pass --ignore-scripts`);
      assert.ok(tw.logText.includes('同时会允许传递依赖执行 lifecycle scripts'), `${id} log should warn about transitive scripts`);
      assert.ok(tw.logText.includes(extraText), `${id} log should include ${extraText}`);
    }

    // 1c) Default --ignore-scripts packages (kimi, cline, grok, droid, kilo) pass flag and log policy
    for (const id of ['kimi', 'cline', 'grok', 'droid', 'kilo']) {
      const ri = await mgr.execute({ agentId: id, action: 'install' });
      const ti = await waitForTaskDone(mgr, ri.task.id);
      assert.equal(ti.status, 'succeeded', `${id} install should succeed`);
      assert.ok(fs.readFileSync(path.join(root, `${id}-args`), 'utf8').includes('--ignore-scripts'), `${id} should pass --ignore-scripts`);
      assert.ok(ti.logText.includes('--ignore-scripts'), `${id} log should mention --ignore-scripts`);
    }

    const claudeView = mgr.buildAgentInstallerView({ agentId: 'claude' });
    assert.equal(claudeView.ignoreScripts, false);
    assert.ok(claudeView.lifecycleScriptsReason.length > 0);
    const contView = mgr.buildAgentInstallerView({ agentId: 'continue' });
    assert.equal(contView.ignoreScripts, true);
    assert.equal(contView.lifecycleScriptsReason, '');

    // 2) Alias binary: continue installs 'cn', generates 'continue' wrapper, and uses --ignore-scripts
    const rCont = await mgr.execute({ agentId: 'continue', action: 'install' });
    assert.equal(rCont.status, 202);
    const tCont = await waitForTaskDone(mgr, rCont.task.id);
    assert.equal(tCont.status, 'succeeded');
    assert.ok(tCont.binPath.endsWith(path.join('node_modules', '.bin', 'cn')));
    assert.ok(fs.readFileSync(path.join(root, 'continue-args'), 'utf8').includes('--ignore-scripts'));
    assert.ok(tCont.logText.includes('--ignore-scripts'));
    assert.ok(fs.existsSync(shimPath(binDir, AGENT_BY_ID.continue)));

    // 3) Pi uses --ignore-scripts per upstream recommendation
    const rPi = await mgr.execute({ agentId: 'pi', action: 'install' });
    const tPi = await waitForTaskDone(mgr, rPi.task.id);
    assert.equal(tPi.status, 'succeeded');
    assert.ok(fs.readFileSync(path.join(root, 'pi-args'), 'utf8').includes('--ignore-scripts'));

    // 3b) Plaintext http:// registry rejected by installer.execute
    const badHttpRes = await mgr.execute({ agentId: 'pi', action: 'update', registry: 'http://127.0.0.1:4873/' });
    assert.equal(badHttpRes.ok, false);
    assert.equal(badHttpRes.status, 400);
    assert.ok(badHttpRes.msg.includes('https://'));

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
    const unSupp = await mgr.execute({ agentId: 'kiro', action: 'install' });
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
      { agent: 'kiro', action: 'install' },
    ]) {
      const r = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
        headers: admin,
        body: badBody,
      });
      assert.equal(r.status, 400);
    }

    // 3) Saving an external system gemini path is rejected; uninstall refuses to touch it
    const saveSys = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'gemini', path: sysFake, enabled: true, env: {} },
    });
    assert.equal(saveSys.status, 400);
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
    assert.equal(listRes.json.agents.gemini.installer.installSource, 'missing');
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
      'http://127.0.0.1:4873/',
      'http://registry.example.com/',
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

    const badInstallReg = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: admin,
      body: { agent: 'claude', action: 'install', registry: 'http://127.0.0.1:4873/' },
    });
    assert.equal(badInstallReg.status, 400);
    assert.ok(String(badInstallReg.json?.msg || '').includes('https://'));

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

test('sanitizeLogLine redacts URL credentials, npm tokens, NPM_TOKEN, _authToken, and GitHub tokens while preserving normal output', () => {
  const cases = [
    ['http://alice:superpass@proxy.local:8080/x', 'superpass', 'http://alice:***@proxy.local:8080/x'],
    ['socks5://bob:sockspass@127.0.0.1:1080', 'sockspass', 'socks5://bob:***@127.0.0.1:1080'],
    ['token npm_AbCdEf1234567890 here', 'npm_AbCdEf1234567890', 'npm_[已脱敏]'],
    ['NPM_TOKEN=my_npm_secret_987', 'my_npm_secret_987', 'NPM_TOKEN=[已脱敏]'],
    ['//registry.npmjs.org/:_authToken="tok_xyz_999"', 'tok_xyz_999', '_authToken=[已脱敏]'],
    ['ghp_1234567890abcdef1234567890abcdef', 'ghp_1234567890abcdef1234567890abcdef', 'ghp_[已脱敏]'],
    ['github_pat_1234567890abcdef_123456', 'github_pat_1234567890abcdef_123456', 'github_pat_[已脱敏]'],
  ];
  for (const [input, secret, expected] of cases) {
    const out = sanitizeLogLine(input);
    assert.ok(!out.includes(secret), `secret leaked in: ${out}`);
    assert.ok(out.includes(expected), `expected ${expected} in ${out}`);
  }
  const safe = sanitizeLogLine('added @anthropic-ai/claude-code@1.2.3 in /vol1/@appdata/npm_cache npm_config_fund=false');
  assert.ok(safe.includes('@anthropic-ai/claude-code@1.2.3'));
  assert.ok(safe.includes('/vol1/@appdata/npm_cache'));
  assert.ok(safe.includes('npm_config_fund=false'));
});

test('SOCKS proxies are never injected into npm env and emit clear Chinese warning without leaking credentials', async () => {
  for (const url of [
    'socks5://user:pass@127.0.0.1:1080',
    'socks5h://user:pass@127.0.0.1:1080',
    'SOCKS4://127.0.0.1:1080',
    'socks4a://127.0.0.1:1080',
  ]) {
    const info = classifyProxy(url);
    assert.equal(info.mode, 'socks');
    assert.equal(info.url, '');
    assert.ok(info.warn.includes('SOCKS'));
    assert.ok(!info.warn.includes('pass'));
    const env = buildInstallerEnv({ npmDir: '/mock/npm', proxy: url });
    assert.equal(env.HTTP_PROXY, undefined);
    assert.equal(env.HTTPS_PROXY, undefined);
    assert.equal(env.ALL_PROXY, undefined);
    assert.equal(env.http_proxy, undefined);
    assert.equal(env.https_proxy, undefined);
    assert.equal(env.all_proxy, undefined);
  }
  const httpEnv = buildInstallerEnv({ npmDir: '/mock/npm', proxy: 'http://127.0.0.1:7890' });
  assert.equal(httpEnv.HTTPS_PROXY, 'http://127.0.0.1:7890');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-socks-'));
  try {
    const mockDir = path.join(root, 'mock');
    const managedRoot = path.join(root, 'managed');
    fs.mkdirSync(mockDir, { recursive: true });
    const envDump = path.join(root, 'env-dump');
    const npmBin = makeMockNpm(mockDir, `
if [ "$1" = "--version" ]; then echo "10.8.0"; exit 0; fi
env > "${envDump}"
PREFIX=""
PREV=""
for arg in "$@"; do
  if [ "$PREV" = "--prefix" ]; then PREFIX="$arg"; fi
  PREV="$arg"
done
mkdir -p "$PREFIX/node_modules/.bin" "$PREFIX/node_modules/@google/gemini-cli"
echo '{"name":"@google/gemini-cli","version":"1.0.0"}' > "$PREFIX/node_modules/@google/gemini-cli/package.json"
printf '#!/bin/sh\necho "1.0.0"\n' > "$PREFIX/node_modules/.bin/gemini"
chmod 755 "$PREFIX/node_modules/.bin/gemini"
`);
    const mgr = createInstallerManager({
      managedRoot,
      getNpmBin: () => npmBin,
      getProxy: () => 'socks5h://secretuser:secretpass@127.0.0.1:1080',
      minFreeBytes: 0,
    });
    const rt = await mgr.getRuntimeInfo(true);
    assert.equal(rt.proxyMode, 'socks');
    assert.ok(rt.proxyWarn.includes('SOCKS'));
    assert.ok(!rt.proxyWarn.includes('secretpass'));

    const res = await mgr.execute({ agentId: 'gemini', action: 'install' });
    const done = await waitForTaskDone(mgr, res.task.id);
    assert.equal(done.status, 'succeeded');
    assert.ok(done.logText.includes('SOCKS'));
    assert.ok(!done.logText.includes('secretpass'));
    const dumped = fs.readFileSync(envDump, 'utf8');
    assert.ok(!dumped.includes('HTTP_PROXY='));
    assert.ok(!dumped.includes('HTTPS_PROXY='));
    assert.ok(!dumped.includes('ALL_PROXY='));
    assert.ok(!dumped.includes('secretpass'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('onInstalled failure rolls back managed directory and reports failed status with redacted error', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-hook-'));
  try {
    const managedRoot = path.join(root, 'managed');
    const mockDir = path.join(root, 'mock');
    const verFile = path.join(root, 'ver');
    fs.mkdirSync(mockDir, { recursive: true });
    const npmBin = makeMockNpm(mockDir, `
if [ "$1" = "--version" ]; then echo "10.8.0"; exit 0; fi
VER=$(cat "${verFile}")
PREFIX=""
PREV=""
PKG=""
for arg in "$@"; do
  if [ "$PREV" = "--prefix" ]; then PREFIX="$arg"; fi
  PREV="$arg"
  PKG="$arg"
done
case "$PKG" in
  @anthropic-ai/claude-code@latest) BIN="claude"; PKGDIR="@anthropic-ai/claude-code" ;;
  @google/gemini-cli@latest) BIN="gemini"; PKGDIR="@google/gemini-cli" ;;
esac
mkdir -p "$PREFIX/node_modules/.bin" "$PREFIX/node_modules/$PKGDIR"
printf '{"name":"%s","version":"%s"}\n' "$PKGDIR" "$VER" > "$PREFIX/node_modules/$PKGDIR/package.json"
printf '#!/bin/sh\necho "%s %s"\n' "$BIN" "$VER" > "$PREFIX/node_modules/.bin/$BIN"
chmod 755 "$PREFIX/node_modules/.bin/$BIN"
`);
    let shouldFail = false;
    const mgr = createInstallerManager({
      managedRoot,
      getNpmBin: () => npmBin,
      minFreeBytes: 0,
      onInstalled: async () => {
        if (shouldFail) throw new Error('writeShim denied sk-hooksecret1234567890');
      },
    });

    // Install claude 1.0.0 successfully
    fs.writeFileSync(verFile, '1.0.0');
    const r1 = await mgr.execute({ agentId: 'claude', action: 'install' });
    const t1 = await waitForTaskDone(mgr, r1.task.id);
    assert.equal(t1.status, 'succeeded');

    // Update claude to 2.0.0 with failing onInstalled -> must roll back to 1.0.0 and fail
    shouldFail = true;
    fs.writeFileSync(verFile, '2.0.0');
    const r2 = await mgr.execute({ agentId: 'claude', action: 'update' });
    const t2 = await waitForTaskDone(mgr, r2.task.id);
    assert.equal(t2.status, 'failed');
    assert.ok(!t2.message.includes('并接入 Orca'));
    assert.ok(t2.message.includes('已回滚保留原托管版本 v1.0.0'));
    assert.ok(!t2.error.includes('sk-hooksecret1234567890'));
    assert.ok(t2.error.includes('sk-[已脱敏]'));
    const meta = JSON.parse(fs.readFileSync(path.join(managedRoot, 'claude', MANAGED_META_FILE), 'utf8'));
    assert.equal(meta.version, '1.0.0');

    // Fresh install of gemini with failing onInstalled -> must fail and clean up managed/gemini
    const r3 = await mgr.execute({ agentId: 'gemini', action: 'install' });
    const t3 = await waitForTaskDone(mgr, r3.task.id);
    assert.equal(t3.status, 'failed');
    assert.equal(fs.existsSync(path.join(managedRoot, 'gemini')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('version probe resolves #!/usr/bin/env node using non-standard npmDir PATH', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-nodepath-'));
  try {
    const managedRoot = path.join(root, 'managed');
    const customBin = path.join(root, 'custom-node-dir');
    fs.mkdirSync(customBin, { recursive: true });
    // Fake node executable in isolated directory (NOT in process.env.PATH)
    fs.writeFileSync(path.join(customBin, 'node'), '#!/bin/sh\necho "custom-env-node 9.8.7"\n', { mode: 0o755 });
    const npmBin = makeMockNpm(customBin, `
if [ "$1" = "--version" ]; then echo "10.8.0"; exit 0; fi
PREFIX=""
PREV=""
for arg in "$@"; do
  if [ "$PREV" = "--prefix" ]; then PREFIX="$arg"; fi
  PREV="$arg"
done
mkdir -p "$PREFIX/node_modules/.bin" "$PREFIX/node_modules/@google/gemini-cli"
echo '{"name":"@google/gemini-cli","version":"0.0.1"}' > "$PREFIX/node_modules/@google/gemini-cli/package.json"
printf '#!/usr/bin/env node\n' > "$PREFIX/node_modules/.bin/gemini"
chmod 755 "$PREFIX/node_modules/.bin/gemini"
`);
    assert.ok(!buildSafePath(['/a\nb', '/a:b', '', '/valid']).includes('\n'));
    const mgr = createInstallerManager({
      managedRoot,
      getNpmBin: () => npmBin,
      minFreeBytes: 0,
    });
    const r = await mgr.execute({ agentId: 'gemini', action: 'install' });
    const done = await waitForTaskDone(mgr, r.task.id);
    assert.equal(done.status, 'succeeded');
    assert.equal(done.version, '9.8.7');
    assert.ok(done.logText.includes('版本探针成功：9.8.7'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shutdown escalates SIGTERM to SIGKILL when installer child ignores SIGTERM', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-shutdown-'));
  try {
    const managedRoot = path.join(root, 'managed');
    const mockDir = path.join(root, 'mock');
    const pidFile = path.join(root, 'child.pid');
    fs.mkdirSync(mockDir, { recursive: true });
    const npmBin = makeMockNpm(mockDir, `
if [ "$1" = "--version" ]; then echo "10.8.0"; exit 0; fi
trap '' TERM
echo $$ > "${pidFile}.tmp"
mv "${pidFile}.tmp" "${pidFile}"
sleep 30
`);
    const mgr = createInstallerManager({
      managedRoot,
      getNpmBin: () => npmBin,
      timeoutMs: 30000,
      minFreeBytes: 0,
    });
    const r = await mgr.execute({ agentId: 'codex', action: 'install' });
    assert.equal(r.status, 202);
    for (let i = 0; i < 40 && !fs.existsSync(pidFile); i++) {
      await new Promise((res) => setTimeout(res, 25));
    }
    const childPid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
    assert.ok(childPid > 0);
    const t0 = Date.now();
    await mgr.shutdown({ graceMs: 150 });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 2000, `shutdown took too long: ${elapsed}ms`);
    let alive = true;
    try { process.kill(childPid, 0); } catch { alive = false; }
    assert.equal(alive, false, 'stubborn child should be terminated by SIGKILL');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('frontend app.js preserves installerRuntime on rescan, guards agent-switch races, and cleans dirtySettings on reset', async () => {
  const appSource = fs.readFileSync(path.resolve(__dirname, '..', 'app', 'console', 'public', 'app.js'), 'utf8');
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
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 100,
      tagName: id.includes('Select') || id.includes('Preset') ? 'SELECT' : 'DIV',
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
      removeAttribute: (k) => el.attributes.delete(k),
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatch: async (ev, eventObj = {}) => {
        const list = listeners.get(ev) || [];
        for (const fn of list) await fn(eventObj);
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
  // Make confirm return true for actions
  const makeAgentObj = (id, label, task = null) => ({
    id,
    label,
    cmd: id,
    configured: { enabled: true, path: `/var/managed/${id}/node_modules/.bin/${id}`, env: {}, maskedEnvKeys: [], homeMode: 'isolated', reuseHome: '', source: 'managed' },
    candidates: [{ path: `/var/managed/${id}/node_modules/.bin/${id}`, source: 'managed', runnable: true, version: '1.0.0' }],
    unreadable: [],
    wrapper: `/bin/${id}`,
    wrapperExists: true,
    home: `/agents/${id}`,
    isolatedAuth: { ok: false },
    loggedIn: false,
    supportedProtocols: ['openai-chat'],
    defaultProtocol: 'openai-chat',
    installer: {
      supported: true,
      method: 'npm',
      package: `@pkg/${id}`,
      ignoreScripts: id !== 'claude',
      lifecycleScriptsReason: id === 'claude' ? 'postinstall <img src=x onerror=alert(1)>' : '',
      installSource: 'managed',
      managedInstalled: true,
      managedVersion: '1.0.0',
      managedPath: `/var/managed/${id}/node_modules/.bin/${id}`,
      canInstall: false,
      canUpdate: true,
      canUninstall: true,
      busy: false,
      task,
    },
  });

  const deferred = {};
  const makeDeferred = (key) => new Promise((resolve) => { deferred[key] = resolve; });
  let rescanRuntime = { npmAvailable: false, npmMsg: 'npm missing warn', proxyWarn: 'SOCKS 警告测试', diskOk: true };
  let beforeUnloadCount = 0;

  const fetchMock = async (url, init = {}) => {
    const clean = String(url);
    if (clean === '/api/auth/me') {
      return { ok: true, status: 200, json: async () => ({ authed: true, gateway: true, needsPassword: false }) };
    }
    if (clean === '/api/status') {
      return { ok: true, status: 200, json: async () => ({ running: false, orcaPort: 6768, version: '1.0', consoleVersion: '1.0', pairingAddress: '127.0.0.1', lanIP: '127.0.0.1' }) };
    }
    if (clean === '/api/orca/update/status') {
      return { ok: true, status: 200, json: async () => ({ running: false, phase: 'idle' }) };
    }
    if (clean === '/api/settings' && (!init.method || init.method === 'GET')) {
      return { ok: true, status: 200, json: async () => ({ pairingAddress: '', bindAddress: '', ghProxy: '', updateMirror: '', npmRegistry: 'https://registry.npmmirror.com/', env: {}, access: { tcpEnabled: false, tcpPort: 6769, sessionHours: 24, hasPassword: false }, paths: {} }) };
    }
    if (clean === '/api/settings' && init.method === 'POST') {
      return { ok: true, status: 200, json: async () => ({ ok: true, msg: '已保存' }) };
    }
    if (clean === '/api/relays') {
      return { ok: true, status: 200, json: async () => ({ defaultRelayId: '', relays: [] }) };
    }
    if (clean === '/api/agents') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          order: ['claude', 'codex'],
          agents: { claude: makeAgentObj('claude', 'Claude Code'), codex: makeAgentObj('codex', 'Codex') },
          binDir: '/var/bin',
          agentsDir: '/var/agents',
          managedDir: '/var/managed',
          installerRuntime: { npmAvailable: true, proxyWarn: '', diskOk: true },
        }),
      };
    }
    if (clean === '/api/agents/rescan') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          changes: [],
          order: ['claude', 'codex'],
          agents: { claude: makeAgentObj('claude', 'Claude Code'), codex: makeAgentObj('codex', 'Codex') },
          binDir: '/var/bin',
          agentsDir: '/var/agents',
          managedDir: '/var/managed-rescan',
          installerRuntime: rescanRuntime,
        }),
      };
    }
    if (clean.startsWith('/api/agents/install/tasks?agent=claude')) {
      const payload = await makeDeferred('claudeLog');
      return { ok: true, status: 200, json: async () => payload };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  let onBeforeUnload = null;
  const ctx = vm.createContext({
    AbortController,
    console,
    Math,
    Date,
    JSON,
    URL,
    Promise,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    fetch: fetchMock,
    confirm: () => true,
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    location: { pathname: '/', hash: '#agents', hostname: 'localhost' },
    history: { replaceState() {} },
    navigator: { clipboard: { writeText: async () => {} } },
    document: {
      documentElement: { dataset: { base: '' } },
      body: makeEl('body'),
      hidden: false,
      activeElement: makeEl('body'),
      getElementById: (id) => makeEl(id),
      querySelector: (sel) => makeEl(sel),
      querySelectorAll: () => [],
      addEventListener: () => {},
      createElement: (tag) => makeEl(`created-${tag}`),
    },
    window: {
      matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
      addEventListener: (ev, fn) => { if (ev === 'beforeunload') onBeforeUnload = fn; },
      scrollTo: () => {},
      scrollY: 0,
      innerHeight: 800,
    },
  });

  vm.runInContext(appSource, ctx);
  const tick = () => new Promise((r) => setTimeout(r, 25));
  await tick();

  // 1) Refresh preserves installerRuntime warnings and managedDir
  await makeEl('btnRefreshAgents').onclick();
  await tick();
  assert.ok(makeEl('npmPrereqBanner').hidden === false);
  assert.ok(makeEl('npmPrereqBanner').innerHTML.includes('Node.js 22'));
  assert.ok(makeEl('installerRuntimeHint').textContent.includes('SOCKS 警告测试'));
  assert.equal(makeEl('installerRuntimeHint').hidden, false);

  // 1b) Initial render for claude escapes lifecycleScriptsReason and warns about transitive scripts
  assert.ok(makeEl('installMeta').innerHTML.includes('同时会允许传递依赖执行 lifecycle scripts'));
  assert.ok(makeEl('installMeta').innerHTML.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(!makeEl('installMeta').innerHTML.includes('<img src=x'));

  // 2) Switching active Agent while claude log fetch is in-flight does NOT overwrite codex UI
  makeEl('btnAgentInstallLog').onclick(); // starts claude log fetch
  await tick();
  assert.equal(typeof deferred.claudeLog, 'function', 'claude log fetch should have started');
  // Simulate user switching active agent to codex
  const switchHandler = makeEl('agentsList').dispatch('click', {
    target: { closest: () => ({ dataset: { agent: 'codex' }, setAttribute() {} }) },
    detail: 1,
  });
  await switchHandler;
  await tick();
  assert.equal(makeEl('agentTitle').textContent, 'Codex');
  // Now claude's delayed log response arrives with distinctive text
  deferred.claudeLog({
    ok: true,
    tasks: [{ id: 'inst-1-aaaa', agent: 'claude', action: 'install', status: 'failed', message: 'CLAUDE_OLD_MSG', logText: 'CLAUDE_STALE_LOG' }],
  });
  await tick();
  assert.equal(makeEl('agentTitle').textContent, 'Codex');
  assert.ok(!makeEl('installLogBox').textContent.includes('CLAUDE_STALE_LOG'));
  assert.ok(!makeEl('installMsg').textContent.includes('CLAUDE_OLD_MSG'));

  // 3) Resetting npm registry clears dirtySettings('networkForm') when proxy/mirror are clean,
  //    and keeps dirtySettings when ghProxy has unsaved edits
  makeEl('npmRegistryPreset').value = 'custom';
  await makeEl('npmRegistryPreset').dispatch('change');
  let prevented = false;
  onBeforeUnload?.({ preventDefault() { prevented = true; }, returnValue: '' });
  assert.equal(prevented, true, 'networkForm should be dirty after changing preset');

  await makeEl('btnNpmRegistryReset').dispatch('click');
  await tick();
  prevented = false;
  onBeforeUnload?.({ preventDefault() { prevented = true; }, returnValue: '' });
  assert.equal(prevented, false, 'networkForm should be clean after resetting to official default');

  // 4) Typing http:// in custom npm registry immediately shows rejection warning in collapsed summary
  makeEl('npmRegistryPreset').value = 'custom';
  makeEl('npmRegistryCustom').value = 'http://127.0.0.1:4873/';
  await makeEl('npmRegistryCustom').dispatch('input');
  assert.ok(makeEl('npmRegistrySummary').textContent.includes('已拒绝 http://'));
  assert.ok(makeEl('npmRegistrySummary').textContent.includes('https://'));

  // Now dirty ghProxy and reset again -> must remain dirty
  makeEl('ghProxy').value = 'http://127.0.0.1:9999';
  await makeEl('networkForm').dispatch('input');
  await makeEl('btnNpmRegistryReset').dispatch('click');
  await tick();
  prevented = false;
  onBeforeUnload?.({ preventDefault() { prevented = true; }, returnValue: '' });
  assert.equal(prevented, true, 'networkForm should remain dirty when ghProxy has unsaved edits');
});

test('parseToolVersion keeps full semver when output starts with v', () => {
  assert.equal(parseToolVersion('v24.24.0\n'), '24.24.0');
  assert.equal(parseToolVersion('11.21.3'), '11.21.3');
  assert.equal(parseToolVersion('grok 1.0.122 (6601fc1d2a9d)'), '1.0.122');
  assert.equal(parseToolVersion('custom-binary'), '');
});

test('shutdown during probeBinary async window cancels activation, skips onInstalled, cleans staging, and preserves existing install', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-probe-cancel-'));
  try {
    const managedRoot = path.join(root, 'managed');
    const mockDir = path.join(root, 'mock');
    const verFile = path.join(root, 'ver');
    const slowProbeFlag = path.join(root, 'slow-probe');
    const probeStartedFile = path.join(root, 'probe-started');
    fs.mkdirSync(mockDir, { recursive: true });

    const npmBin = makeMockNpm(mockDir, `
if [ "$1" = "--version" ]; then echo "10.8.0"; exit 0; fi
VER=$(cat "${verFile}")
PREFIX=""
PREV=""
PKG=""
for arg in "$@"; do
  if [ "$PREV" = "--prefix" ]; then PREFIX="$arg"; fi
  PREV="$arg"
  PKG="$arg"
done
case "$PKG" in
  @anthropic-ai/claude-code@latest) BIN="claude"; PKGDIR="@anthropic-ai/claude-code" ;;
  @google/gemini-cli@latest) BIN="gemini"; PKGDIR="@google/gemini-cli" ;;
esac
mkdir -p "$PREFIX/node_modules/.bin" "$PREFIX/node_modules/$PKGDIR"
printf '{"name":"%s","version":"%s"}\n' "$PKGDIR" "$VER" > "$PREFIX/node_modules/$PKGDIR/package.json"
if [ -f "${slowProbeFlag}" ]; then
  cat > "$PREFIX/node_modules/.bin/$BIN" <<EOF
#!/bin/sh
echo "started" > "${probeStartedFile}"
sleep 0.5
echo "$BIN $VER"
EOF
else
  printf '#!/bin/sh\necho "%s %s"\n' "$BIN" "$VER" > "$PREFIX/node_modules/.bin/$BIN"
fi
chmod 755 "$PREFIX/node_modules/.bin/$BIN"
`);

    let onInstalledCalls = 0;
    const mgr = createInstallerManager({
      managedRoot,
      getNpmBin: () => npmBin,
      timeoutMs: 15000,
      minFreeBytes: 0,
      onInstalled: async () => { onInstalledCalls++; },
    });

    // 1) Baseline install of claude 1.0.0
    fs.writeFileSync(verFile, '1.0.0');
    const r1 = await mgr.execute({ agentId: 'claude', action: 'install' });
    const t1 = await waitForTaskDone(mgr, r1.task.id);
    assert.equal(t1.status, 'succeeded');
    assert.equal(onInstalledCalls, 1);

    // 2) Update claude to 2.0.0 and call shutdown() while probeBinary is awaiting
    fs.writeFileSync(verFile, '2.0.0');
    fs.writeFileSync(slowProbeFlag, '1');
    if (fs.existsSync(probeStartedFile)) fs.unlinkSync(probeStartedFile);
    onInstalledCalls = 0;

    const r2 = await mgr.execute({ agentId: 'claude', action: 'update' });
    assert.equal(r2.status, 202);
    for (let i = 0; i < 120 && !fs.existsSync(probeStartedFile); i++) {
      await new Promise((res) => setTimeout(res, 25));
    }
    assert.equal(fs.existsSync(probeStartedFile), true, 'probeBinary should have started');

    await mgr.shutdown({ graceMs: 100 });
    const t2 = await waitForTaskDone(mgr, r2.task.id);
    assert.equal(t2.status, 'cancelled');
    assert.equal(t2.phase, 'cancelled');
    assert.ok(t2.message.includes('v1.0.0'));
    assert.equal(onInstalledCalls, 0, 'onInstalled must not run when cancelled during probeBinary');
    const meta = JSON.parse(fs.readFileSync(path.join(managedRoot, 'claude', MANAGED_META_FILE), 'utf8'));
    assert.equal(meta.version, '1.0.0');
    const leftoversAfterUpdate = fs.readdirSync(managedRoot).filter((n) => /^(\.tmp-|\.old-)/.test(n));
    assert.deepEqual(leftoversAfterUpdate, []);

    // 3) Fresh install of gemini cancelled during probeBinary must leave no managed dir or temp dir
    if (fs.existsSync(probeStartedFile)) fs.unlinkSync(probeStartedFile);
    const r3 = await mgr.execute({ agentId: 'gemini', action: 'install' });
    assert.equal(r3.status, 202);
    for (let i = 0; i < 120 && !fs.existsSync(probeStartedFile); i++) {
      await new Promise((res) => setTimeout(res, 25));
    }
    assert.equal(fs.existsSync(probeStartedFile), true, 'probeBinary should have started for gemini');

    await mgr.shutdown({ graceMs: 100 });
    const t3 = await waitForTaskDone(mgr, r3.task.id);
    assert.equal(t3.status, 'cancelled');
    assert.equal(t3.phase, 'cancelled');
    assert.equal(onInstalledCalls, 0, 'onInstalled must not run for cancelled fresh install');
    assert.equal(fs.existsSync(path.join(managedRoot, 'gemini')), false);
    const leftoversAfterFresh = fs.readdirSync(managedRoot).filter((n) => /^(\.tmp-|\.old-)/.test(n));
    assert.deepEqual(leftoversAfterFresh, []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('real server.mjs onInstalled keeps cfg.agents, settings.json, shim, and detectCache consistent on writeShim and saveSettings failures', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-srv-oninst-'));
  const pkgvar = path.join(root, 'var');
  const appdest = path.join(root, 'app');
  const sock = path.join(appdest, 'app.sock');
  const mockDir = path.join(root, 'mock');
  const verFile = path.join(root, 'ver');
  const blockSettingsFlag = path.join(root, 'block-settings');
  const settingsFile = path.join(pkgvar, 'settings.json');
  const settingsBak = path.join(root, 'settings.json.bak');
  fs.mkdirSync(pkgvar, { recursive: true });
  fs.mkdirSync(appdest, { recursive: true });
  fs.mkdirSync(mockDir, { recursive: true });

  const npmBin = makeMockNpm(mockDir, `
if [ "$1" = "--version" ]; then echo "10.8.0"; exit 0; fi
VER=$(cat "${verFile}")
PREFIX=""
PREV=""
PKG=""
for arg in "$@"; do
  if [ "$PREV" = "--prefix" ]; then PREFIX="$arg"; fi
  PREV="$arg"
  PKG="$arg"
done
case "$PKG" in
  @anthropic-ai/claude-code@latest) BIN="claude"; PKGDIR="@anthropic-ai/claude-code" ;;
  @google/gemini-cli@latest) BIN="gemini"; PKGDIR="@google/gemini-cli" ;;
  @qwen-code/qwen-code@latest) BIN="qwen"; PKGDIR="@qwen-code/qwen-code" ;;
  @moonshot-ai/kimi-code@latest) BIN="kimi"; PKGDIR="@moonshot-ai/kimi-code" ;;
  @kilocode/cli@latest) BIN="kilo"; PKGDIR="@kilocode/cli" ;;
  cline@latest) BIN="cline"; PKGDIR="cline" ;;
  @tencent-ai/codebuddy-code@latest) BIN="codebuddy"; PKGDIR="@tencent-ai/codebuddy-code" ;;
  @augmentcode/auggie@latest) BIN="auggie"; PKGDIR="@augmentcode/auggie" ;;
esac
mkdir -p "$PREFIX/node_modules/.bin" "$PREFIX/node_modules/$PKGDIR"
printf '{"name":"%s","version":"%s"}\n' "$PKGDIR" "$VER" > "$PREFIX/node_modules/$PKGDIR/package.json"
printf '#!/bin/sh\necho "%s %s"\n' "$BIN" "$VER" > "$PREFIX/node_modules/.bin/$BIN"
chmod 755 "$PREFIX/node_modules/.bin/$BIN"
if [ -f "${blockSettingsFlag}" ] && [ -f "${settingsFile}" ]; then
  mv "${settingsFile}" "${settingsBak}"
  mkdir -p "${settingsFile}/blocker"
fi
`);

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
      ORCA_INSTALLER_NPM_BIN: npmBin,
      ORCA_INSTALL_MIN_FREE_BYTES: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const admin = { 'X-Trim-IsAdmin': 'true' };
  const waitTask = async (taskId) => {
    for (let i = 0; i < 80; i++) {
      const tr = await reqUnix(sock, 'GET', `/app/orca-console/api/agents/install/tasks?taskId=${encodeURIComponent(taskId)}`, { headers: admin });
      assert.equal(tr.status, 200);
      const t = tr.json.tasks[0];
      if (t && ['succeeded', 'failed', 'cancelled'].includes(t.status)) return t;
      await new Promise((r) => setTimeout(r, 60));
    }
    throw new Error(`server task ${taskId} did not finish in time`);
  };
  const restoreSettings = () => {
    if (fs.existsSync(settingsBak)) {
      fs.rmSync(settingsFile, { recursive: true, force: true });
      fs.renameSync(settingsBak, settingsFile);
    }
  };

  try {
    await waitForSocket(sock);

    // Install baseline claude v1.0.0 and populate detectCache
    fs.writeFileSync(verFile, '1.0.0');
    const baseRes = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: admin,
      body: { agent: 'claude', action: 'install' },
    });
    assert.equal(baseRes.status, 202);
    const baseDone = await waitTask(baseRes.json.task.id);
    assert.equal(baseDone.status, 'succeeded');

    // Add a distinctive marker to claude shim so we can verify rollback actually restores previous shim bytes
    const claudeShimFile = path.join(pkgvar, 'bin', 'claude');
    const markedShim = fs.readFileSync(claudeShimFile, 'utf8') + '# PRE_UPDATE_SHIM_MARKER\n';
    fs.writeFileSync(claudeShimFile, markedShim, { mode: 0o700 });

    const beforeRes = await reqUnix(sock, 'GET', '/app/orca-console/api/agents', { headers: admin });
    assert.equal(beforeRes.status, 200);
    const prevClaudeCfg = beforeRes.json.agents.claude.configured;
    assert.equal(beforeRes.json.agents.claude.installer.managedVersion, '1.0.0');
    const prevSettingsRaw = fs.readFileSync(settingsFile, 'utf8');
    const prevSettings = JSON.parse(prevSettingsRaw);

    // A) Real writeShim failure (non-empty directory at bin/gemini fails atomicWrite rename even as root)
    fs.mkdirSync(path.join(pkgvar, 'bin', 'gemini', 'blocker'), { recursive: true });
    const shimFailRes = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: admin,
      body: { agent: 'gemini', action: 'install' },
    });
    assert.equal(shimFailRes.status, 202);
    const shimFailDone = await waitTask(shimFailRes.json.task.id);
    assert.equal(shimFailDone.status, 'failed');
    assert.equal(fs.existsSync(path.join(pkgvar, 'managed-agents', 'gemini')), false);
    const afterShimFailSettings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    assert.equal(afterShimFailSettings.agents.gemini, undefined, 'settings.json must not persist gemini when writeShim fails');
    assert.deepEqual(afterShimFailSettings.agents.claude, prevSettings.agents.claude);
    const afterShimFailAgents = await reqUnix(sock, 'GET', '/app/orca-console/api/agents', { headers: admin });
    assert.equal(afterShimFailAgents.status, 200);
    assert.equal(afterShimFailAgents.json.agents.gemini.configured.path, '');
    assert.equal(afterShimFailAgents.json.agents.gemini.installer.installSource, 'missing');
    assert.equal(afterShimFailAgents.json.agents.gemini.installer.managedInstalled, false);
    const afterShimFailRescan = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/rescan', { headers: admin });
    assert.equal(afterShimFailRescan.status, 200);
    assert.equal(afterShimFailRescan.json.agents.gemini.installer.installSource, 'missing');

    // B) Real saveSettings failure rollback on claude update (1.0.0 -> 2.0.0)
    fs.writeFileSync(verFile, '2.0.0');
    fs.writeFileSync(blockSettingsFlag, '1');
    const saveFailUpd = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: admin,
      body: { agent: 'claude', action: 'update' },
    });
    assert.equal(saveFailUpd.status, 202);
    const saveFailUpdDone = await waitTask(saveFailUpd.json.task.id);
    assert.equal(saveFailUpdDone.status, 'failed');
    assert.equal(fs.readFileSync(claudeShimFile, 'utf8'), markedShim, 'previous claude shim must be restored after saveSettings failure');
    assert.equal(fs.statSync(claudeShimFile).mode & 0o777, 0o700, 'previous claude shim mode must be preserved');
    const claudeMeta = JSON.parse(fs.readFileSync(path.join(pkgvar, 'managed-agents', 'claude', MANAGED_META_FILE), 'utf8'));
    assert.equal(claudeMeta.version, '1.0.0');
    const afterSaveFailAgents = await reqUnix(sock, 'GET', '/app/orca-console/api/agents', { headers: admin });
    assert.equal(afterSaveFailAgents.status, 200);
    assert.equal(afterSaveFailAgents.json.agents.claude.configured.path, prevClaudeCfg.path);
    assert.equal(afterSaveFailAgents.json.agents.claude.configured.updatedAt, prevClaudeCfg.updatedAt);
    assert.equal(afterSaveFailAgents.json.agents.claude.installer.managedVersion, '1.0.0');
    restoreSettings();
    const afterSaveFailRescan = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/rescan', { headers: admin });
    assert.equal(afterSaveFailRescan.status, 200);
    assert.equal(afterSaveFailRescan.json.agents.claude.installer.managedVersion, '1.0.0');
    assert.equal(afterSaveFailRescan.json.agents.claude.configured.updatedAt, prevClaudeCfg.updatedAt);

    // Pick a supported agent that is genuinely absent on this host for fresh-install saveSettings rollback
    const freshAgentId = ['qwen', 'kimi', 'kilo', 'cline', 'codebuddy', 'augment'].find((id) => {
      const a = beforeRes.json.agents[id];
      return a && a.installer?.supported && a.installer.installSource === 'missing' && !a.wrapperExists && !a.configured?.path;
    });
    assert.ok(freshAgentId, 'expected at least one missing supported agent for fresh-install rollback test');

    // C) Real saveSettings failure rollback on fresh install (removes newly created shim and cfg entry)
    assert.equal(fs.existsSync(path.join(pkgvar, 'bin', freshAgentId)), false, `precondition: ${freshAgentId} shim must not exist yet`);
    fs.writeFileSync(verFile, '1.0.0');
    const saveFailFresh = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: admin,
      body: { agent: freshAgentId, action: 'install' },
    });
    assert.equal(saveFailFresh.status, 202);
    const saveFailFreshDone = await waitTask(saveFailFresh.json.task.id);
    assert.equal(saveFailFreshDone.status, 'failed');
    assert.equal(fs.existsSync(path.join(pkgvar, 'bin', freshAgentId)), false, `new ${freshAgentId} shim must be removed on saveSettings failure`);
    assert.equal(fs.existsSync(path.join(pkgvar, 'managed-agents', freshAgentId)), false);
    const afterFreshFailAgents = await reqUnix(sock, 'GET', '/app/orca-console/api/agents', { headers: admin });
    assert.equal(afterFreshFailAgents.status, 200);
    assert.equal(afterFreshFailAgents.json.agents[freshAgentId].configured.path, '');
    assert.equal(afterFreshFailAgents.json.agents[freshAgentId].wrapperExists, false);
    assert.equal(afterFreshFailAgents.json.agents[freshAgentId].installer.installSource, 'missing');
    restoreSettings();
    const finalSettings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    assert.equal(finalSettings.agents[freshAgentId], undefined);

    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const t = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000);
      child.once('exit', () => { clearTimeout(t); resolve(); });
    });
  } finally {
    restoreSettings();
    if (child.exitCode === null) child.kill('SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('installer rejects activation when new binary fails probe, exits non-zero, outputs fatal error, or emits credentials; preserves old version and cleans staging', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-strict-probe-'));
  try {
    const managedRoot = path.join(root, 'managed');
    const mockDir = path.join(root, 'mock');
    const modeFile = path.join(root, 'probe-mode');
    const verFile = path.join(root, 'ver');
    fs.mkdirSync(mockDir, { recursive: true });

    const npmBin = makeMockNpm(mockDir, `
if [ "$1" = "--version" ]; then echo "10.9.0"; exit 0; fi
MODE=$(cat "${modeFile}")
VER=$(cat "${verFile}")
PREFIX=""
PREV=""
PKG=""
for arg in "$@"; do
  if [ "$PREV" = "--prefix" ]; then PREFIX="$arg"; fi
  PREV="$arg"
  PKG="$arg"
done
case "$PKG" in
  @anthropic-ai/claude-code@latest) BIN="claude"; PKGDIR="@anthropic-ai/claude-code" ;;
  @google/gemini-cli@latest) BIN="gemini"; PKGDIR="@google/gemini-cli" ;;
esac
mkdir -p "$PREFIX/node_modules/.bin" "$PREFIX/node_modules/$PKGDIR"
printf '{"name":"%s","version":"%s"}\n' "$PKGDIR" "$VER" > "$PREFIX/node_modules/$PKGDIR/package.json"
case "$MODE" in
  ok)
    printf '#!/bin/sh\necho "%s %s"\n' "$BIN" "$VER" > "$PREFIX/node_modules/.bin/$BIN"
    ;;
  nonzero)
    printf '#!/bin/sh\necho "fatal boot error" >&2\nexit 1\n' > "$PREFIX/node_modules/.bin/$BIN"
    ;;
  dlopen_zero)
    printf '#!/bin/sh\necho "error while loading shared libraries: libfoo.so: cannot open shared object"\nexit 0\n' > "$PREFIX/node_modules/.bin/$BIN"
    ;;
  secret_zero)
    printf '#!/bin/sh\necho "NPM_TOKEN=npm_probe_leak_secret_123456"\nexit 0\n' > "$PREFIX/node_modules/.bin/$BIN"
    ;;
  nonsemver_ok)
    printf '#!/bin/sh\necho "custom-cli ready"\nexit 0\n' > "$PREFIX/node_modules/.bin/$BIN"
    ;;
esac
chmod 755 "$PREFIX/node_modules/.bin/$BIN"
`);

    const mgr = createInstallerManager({
      managedRoot,
      getNpmBin: () => npmBin,
      timeoutMs: 10000,
      minFreeBytes: 0,
    });

    // Baseline install v1.0.0
    fs.writeFileSync(modeFile, 'ok');
    fs.writeFileSync(verFile, '1.0.0');
    const rBase = await mgr.execute({ agentId: 'claude', action: 'install' });
    const tBase = await waitForTaskDone(mgr, rBase.task.id);
    assert.equal(tBase.status, 'succeeded');
    assert.equal(tBase.version, '1.0.0');

    // 1) Non-zero probe exit rejects update, preserves v1.0.0, cleans staging
    fs.writeFileSync(modeFile, 'nonzero');
    fs.writeFileSync(verFile, '2.0.0');
    const rNz = await mgr.execute({ agentId: 'claude', action: 'update' });
    const tNz = await waitForTaskDone(mgr, rNz.task.id);
    assert.equal(tNz.status, 'failed');
    assert.ok(tNz.message.includes('保留原托管版本 v1.0.0'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(managedRoot, 'claude', MANAGED_META_FILE), 'utf8')).version, '1.0.0');
    assert.deepEqual(fs.readdirSync(managedRoot).filter((n) => /^\.tmp-/.test(n)), []);

    // 2) Exit 0 with dynamic library error rejects update, preserves v1.0.0
    fs.writeFileSync(modeFile, 'dlopen_zero');
    const rDl = await mgr.execute({ agentId: 'claude', action: 'update' });
    const tDl = await waitForTaskDone(mgr, rDl.task.id);
    assert.equal(tDl.status, 'failed');
    assert.ok(tDl.message.includes('保留原托管版本 v1.0.0'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(managedRoot, 'claude', MANAGED_META_FILE), 'utf8')).version, '1.0.0');

    // 3) Exit 0 with credential output rejects update and never leaks into version/message/error/logs
    fs.writeFileSync(modeFile, 'secret_zero');
    const rSec = await mgr.execute({ agentId: 'claude', action: 'update' });
    const tSec = await waitForTaskDone(mgr, rSec.task.id);
    assert.equal(tSec.status, 'failed');
    assert.equal(tSec.version, '');
    assert.ok(!tSec.message.includes('npm_probe_leak_secret_123456'));
    assert.ok(!tSec.error.includes('npm_probe_leak_secret_123456'));
    assert.ok(!tSec.logText.includes('npm_probe_leak_secret_123456'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(managedRoot, 'claude', MANAGED_META_FILE), 'utf8')).version, '1.0.0');

    // 4) Benign exit-0 non-semver falls back to verified package.json version
    fs.writeFileSync(modeFile, 'nonsemver_ok');
    fs.writeFileSync(verFile, '2.1.0');
    const rFb = await mgr.execute({ agentId: 'claude', action: 'update' });
    const tFb = await waitForTaskDone(mgr, rFb.task.id);
    assert.equal(tFb.status, 'succeeded');
    assert.equal(tFb.version, '2.1.0');

    // 5) Fresh install failing probe leaves no managed directory
    fs.writeFileSync(modeFile, 'nonzero');
    const rFresh = await mgr.execute({ agentId: 'gemini', action: 'install' });
    const tFresh = await waitForTaskDone(mgr, rFresh.task.id);
    assert.equal(tFresh.status, 'failed');
    assert.equal(fs.existsSync(path.join(managedRoot, 'gemini')), false);
    assert.deepEqual(fs.readdirSync(managedRoot).filter((n) => /^\.tmp-/.test(n)), []);

    // 6) Direct probeBinary timeout returns ok=false, timedOut=true
    const hangBin = path.join(mockDir, 'hang-bin');
    fs.writeFileSync(hangBin, '#!/bin/sh\nsleep 10\n', { mode: 0o755 });
    const tOut = await probeBinary(hangBin, root, {}, { timeoutMs: 150 });
    assert.equal(tOut.ok, false);
    assert.equal(tOut.timedOut, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cleanupStaleManagedDirs restores .old-* backups when target is missing or invalid, cleans when valid, and preserves when recovery is impossible', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-recover-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-outside-'));
  const makeManagedDir = (dirPath, agentId, binName, version) => {
    const binPath = path.join(dirPath, 'node_modules', '.bin', binName);
    fs.mkdirSync(path.dirname(binPath), { recursive: true });
    fs.writeFileSync(binPath, `#!/bin/sh\necho "${binName} ${version}"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(dirPath, MANAGED_META_FILE), JSON.stringify({
      managed: true,
      agentId,
      version,
      binName,
    }));
  };

  try {
    const logs = [];
    const logger = (m) => logs.push(m);

    // 1) Missing target dir + valid backup -> restores newest valid backup & removes older backup
    const oldBackup1 = path.join(root, '.old-claude-1000-aaaa');
    const newBackup1 = path.join(root, '.old-claude-2000-bbbb');
    makeManagedDir(oldBackup1, 'claude', 'claude', '1.0.0');
    makeManagedDir(newBackup1, 'claude', 'claude', '1.5.0');
    const r1 = cleanupStaleManagedDirs(root, { logger });
    assert.deepEqual(r1.restored, [{ agentId: 'claude', backup: '.old-claude-2000-bbbb' }]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'claude', MANAGED_META_FILE), 'utf8')).version, '1.5.0');
    assert.equal(fs.existsSync(oldBackup1), false);
    assert.equal(fs.existsSync(newBackup1), false);

    // 2) Valid target dir + stale backup -> cleans backup without touching target
    const staleBackup = path.join(root, '.old-claude-3000-cccc');
    makeManagedDir(staleBackup, 'claude', 'claude', '0.9.0');
    cleanupStaleManagedDirs(root, { logger });
    assert.equal(fs.existsSync(staleBackup), false);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'claude', MANAGED_META_FILE), 'utf8')).version, '1.5.0');

    // 3) Corrupted target dir (missing .orca-managed.json) + valid hyphenated agentId backup -> restores
    fs.mkdirSync(path.join(root, 'command-code'), { recursive: true });
    const ccBackup = path.join(root, '.old-command-code-4000-dddd');
    makeManagedDir(ccBackup, 'command-code', 'cmd', '3.0.0');
    const r3 = cleanupStaleManagedDirs(root, { logger });
    assert.deepEqual(r3.restored, [{ agentId: 'command-code', backup: '.old-command-code-4000-dddd' }]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'command-code', MANAGED_META_FILE), 'utf8')).version, '3.0.0');
    assert.equal(fs.existsSync(ccBackup), false);

    // 4) Invalid target dir + only invalid backup -> MUST preserve backup and log warning
    const codexBackup = path.join(root, '.old-codex-5000-eeee');
    fs.mkdirSync(codexBackup, { recursive: true }); // missing meta & binary
    const r4 = cleanupStaleManagedDirs(root, { logger });
    assert.equal(fs.existsSync(codexBackup), true, 'must preserve backup when recovery is not possible');
    assert.ok(r4.preserved.includes('.old-codex-5000-eeee'));
    assert.ok(logs.some((l) => l.includes('警告') && l.includes('codex')));

    // 5) Target dir is symlink escaping outside managedRoot + valid backup -> MUST refuse overwrite and keep backup
    const geminiLink = path.join(root, 'gemini');
    fs.symlinkSync(outside, geminiLink);
    const geminiBackup = path.join(root, '.old-gemini-6000-ffff');
    makeManagedDir(geminiBackup, 'gemini', 'gemini', '0.5.0');
    const r5 = cleanupStaleManagedDirs(root, { logger });
    assert.equal(fs.existsSync(geminiBackup), true, 'must preserve backup when target is a symlink');
    assert.ok(r5.preserved.includes('.old-gemini-6000-ffff'));
    assert.equal(fs.lstatSync(geminiLink).isSymbolicLink(), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('BoundedLog performs cross-chunk per-stream redaction, flushes tail on close, handles overlong lines, and sanitizes probe versions', async () => {
  // Unit-level cross-chunk tests
  const log = new BoundedLog(50, 8192, 512);
  log.appendChunk('env NPM_TOKEN=', 'stdout');
  log.appendChunk('supersecretvalue12345\n', 'stdout');
  log.appendChunk('proxy http://alice:', 'stderr');
  log.appendChunk('p4ssw0rd@127.0.0.1:8080\n', 'stderr');
  log.appendChunk('token npm_part1', 'stdout');
  log.appendChunk('part2secret99\n', 'stdout');
  // Interleaved stdout/stderr incomplete lines must not mix
  log.appendChunk('OUT_HALF ', 'stdout');
  log.appendChunk('ERR_HALF ', 'stderr');
  log.appendChunk('OUT_END\n', 'stdout');
  log.appendChunk('ERR_END', 'stderr'); // no trailing newline
  // Before flush, incomplete stderr tail is still buffered
  assert.ok(!log.snapshot().text.includes('ERR_HALF ERR_END'));
  log.flush();
  const snap = log.snapshot();
  assert.ok(!snap.text.includes('supersecretvalue12345'));
  assert.ok(!snap.text.includes('p4ssw0rd'));
  assert.ok(!snap.text.includes('npm_part1part2secret99'));
  assert.ok(snap.text.includes('NPM_TOKEN=[已脱敏]'));
  assert.ok(snap.text.includes('http://alice:***@127.0.0.1:8080'));
  assert.ok(snap.text.includes('npm_[已脱敏]'));
  assert.ok(snap.lines.includes('OUT_HALF OUT_END'));
  assert.ok(snap.lines.includes('ERR_HALF ERR_END'));

  // Overlong single line without newline must not leak secret past boundary
  const bigLog = new BoundedLog(50, 8192, 256);
  bigLog.appendChunk('NPM_TOKEN=' + 'A'.repeat(400), 'stdout');
  bigLog.appendChunk('TAILSECRET999\n', 'stdout');
  bigLog.appendChunk('after-newline-ok\n', 'stdout');
  bigLog.flush();
  const bigText = bigLog.snapshot().text;
  assert.ok(!bigText.includes('AAAAAAAAAAAA'));
  assert.ok(!bigText.includes('TAILSECRET999'));
  assert.ok(bigText.includes('NPM_TOKEN=[已脱敏]'));
  assert.ok(bigText.includes('after-newline-ok'));
  assert.equal(bigLog.snapshot().truncated, true);

  // Probe version sanitization
  assert.equal(sanitizeProbeVersion('\x1b[32mv1.2.3-beta.1\x1b[0m\n'), '1.2.3-beta.1');
  assert.equal(sanitizeProbeVersion('grok 1.0.122 (6601fc1d2a9d)'), '1.0.122');
  assert.equal(sanitizeProbeVersion('NPM_TOKEN=npm_secret123456'), '');
  assert.equal(sanitizeProbeVersion('sk-secretkey1234567890abcdef'), '');
  assert.equal(sanitizeProbeVersion('http://user:pass@proxy:8080'), '');
  assert.equal(sanitizeProbeVersion('Error: ENOENT\n    at foo (/a/b.js:1:1)'), '');
  assert.equal(assessProbeOutput('NPM_TOKEN=npm_secret123456').ok, false);
  assert.equal(assessProbeOutput('ENOENT: no such file or directory').ok, false);
  assert.equal(assessProbeOutput('line\n'.repeat(25)).ok, false);
  assert.equal(assessProbeOutput('custom-cli ok').ok, true);

  // End-to-end installer streaming cross-chunk redaction
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-chunk-'));
  try {
    const mockDir = path.join(root, 'mock');
    fs.mkdirSync(mockDir, { recursive: true });
    const npmBin = makeMockNpm(mockDir, `
if [ "$1" = "--version" ]; then echo "10.9.0"; exit 0; fi
printf 'NPM_TOKEN='
sleep 0.05
printf 'npm_crosschunksecret99\\n'
printf 'http://bob:' >&2
sleep 0.05
printf 'bobsecret@proxy.local:3128' >&2
exit 1
`);
    const mgr = createInstallerManager({
      managedRoot: path.join(root, 'managed'),
      getNpmBin: () => npmBin,
      minFreeBytes: 0,
    });
    const r = await mgr.execute({ agentId: 'claude', action: 'install' });
    const t = await waitForTaskDone(mgr, r.task.id);
    assert.equal(t.status, 'failed');
    assert.ok(!t.logText.includes('npm_crosschunksecret99'));
    assert.ok(!t.logText.includes('bobsecret'));
    assert.ok(t.logText.includes('NPM_TOKEN=[已脱敏]'));
    assert.ok(t.logText.includes('http://bob:***@proxy.local:3128'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('managed probe allows a cold start over 5s, then rejects a timed-out update and kills its process group', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-cold-'));
  const managedRoot = path.join(root, 'managed');
  const homeDir = path.join(root, 'home with spaces');
  fs.mkdirSync(homeDir, { mode: 0o700 });
  try {
    const npmBin = makeMockNpm(root, `
if [ "$1" = "--version" ]; then echo 10.9.0; exit 0; fi
set -e
[ "$2" = "--prefix" ]
mkdir -p "$3/node_modules/.bin"
cp "${root}/wrapper" "$3/node_modules/.bin/grok"
`);
    const options = { managedRoot, homeDir, getNpmBin: () => npmBin, minFreeBytes: 0 };
    const wrapper = path.join(root, 'wrapper');
    fs.writeFileSync(wrapper, `#!/bin/sh
set -e
[ "$1" = "--version" ]
mkdir -p "$HOME/.grok/bin"
sleep 5.2
printf '%s\\n' '#!/bin/sh' 'echo grok 1.0.122' > "$HOME/.grok/bin/grok"
chmod 700 "$HOME/.grok/bin/grok"
exec "$HOME/.grok/bin/grok" "$@"
`, { mode: 0o755 });
    const mgr = createInstallerManager(options);
    const install = await mgr.execute({ agentId: 'grok', action: 'install' });
    const installed = await waitForTaskDone(mgr, install.task.id, 12000);
    assert.equal(installed.status, 'succeeded', installed.message);
    assert.equal(installed.version, '1.0.122');
    assert.match(installed.logText, /--version.*30 秒/);
    assert.ok(fs.existsSync(path.join(homeDir, '.grok/bin/grok')));

    fs.writeFileSync(wrapper, `#!/bin/sh
echo 'grok 2.0.0'
echo 'NPM_TOKEN=npm_timeout_secret_123456' >&2
sleep 30 &
echo "$!" >> "$HOME/child.pid"
wait
`);
    const short = createInstallerManager({ ...options, probeTimeoutMs: 500 });
    const update = await short.execute({ agentId: 'grok', action: 'update' });
    const failed = await waitForTaskDone(short, update.task.id);
    assert.equal(failed.status, 'failed');
    assert.match(failed.message, /保留原托管版本 v1\.0\.122/);
    for (const text of [failed.error, failed.message, failed.logText]) {
      assert.match(text, /探测超时（--version 0\.5 秒无响应）/);
      assert.doesNotMatch(text, /npm_timeout_secret_123456/);
    }
    assert.equal(JSON.parse(fs.readFileSync(path.join(managedRoot, 'grok', MANAGED_META_FILE), 'utf8')).version, '1.0.122');
    assert.deepEqual(fs.readdirSync(managedRoot).filter((n) => n.startsWith('.tmp-')), []);
    const pid = Number(fs.readFileSync(path.join(homeDir, 'child.pid'), 'utf8').trim());
    assert.ok(pid > 0, 'probe must run only once');
    for (let i = 0; i < 20; i++) {
      try { process.kill(pid, 0); } catch { break; }
      await new Promise((res) => setTimeout(res, 50));
    }
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shutdown kills in-flight probeBinary grandchild process tree cleanly', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-probe-tree-'));
  const pidFile = path.join(root, 'grandchild.pid');
  try {
    const managedRoot = path.join(root, 'managed');
    const mockDir = path.join(root, 'mock');
    fs.mkdirSync(mockDir, { recursive: true });

    const npmBin = makeMockNpm(mockDir, `
if [ "$1" = "--version" ]; then echo "10.9.0"; exit 0; fi
PREFIX=""
PREV=""
for arg in "$@"; do
  if [ "$PREV" = "--prefix" ]; then PREFIX="$arg"; fi
  PREV="$arg"
done
mkdir -p "$PREFIX/node_modules/.bin" "$PREFIX/node_modules/@anthropic-ai/claude-code"
printf '{"name":"@anthropic-ai/claude-code","version":"1.0.0"}\n' > "$PREFIX/node_modules/@anthropic-ai/claude-code/package.json"
cat > "$PREFIX/node_modules/.bin/claude" <<'EOF'
#!/bin/sh
sleep 30 &
# Publish only the complete PID so the test never reads an empty file.
printf '%s\\n' "$!" > "${pidFile}.tmp" && mv "${pidFile}.tmp" "${pidFile}"
wait
EOF
chmod 755 "$PREFIX/node_modules/.bin/claude"
`);

    const mgr = createInstallerManager({
      managedRoot,
      getNpmBin: () => npmBin,
      timeoutMs: 15000,
      minFreeBytes: 0,
    });
    const r = await mgr.execute({ agentId: 'claude', action: 'install' });
    for (let i = 0; i < 120 && !fs.existsSync(pidFile); i++) {
      await new Promise((res) => setTimeout(res, 25));
    }
    assert.equal(fs.existsSync(pidFile), true, 'probe grandchild should have started');
    const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(gcPid > 0);

    await mgr.shutdown({ graceMs: 150 });
    const t = await waitForTaskDone(mgr, r.task.id);
    assert.equal(t.status, 'cancelled');

    // Wait briefly for OS to reap killed grandchild
    let alive = true;
    for (let i = 0; i < 20; i++) {
      try { process.kill(gcPid, 0); } catch { alive = false; break; }
      await new Promise((res) => setTimeout(res, 50));
    }
    if (alive) {
      try { process.kill(gcPid, 'SIGKILL'); } catch {}
    }
    assert.equal(alive, false, 'probe grandchild process must be terminated by shutdown()');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('frontend app.js guards same-agent stale logs, resets installer buttons on switch, and preserves mirror edits during async reset', async () => {
  const appSource = fs.readFileSync(path.resolve(__dirname, '..', 'app', 'console', 'public', 'app.js'), 'utf8');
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
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 100,
      tagName: id.includes('Select') || id.includes('Preset') ? 'SELECT' : 'DIV',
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
      removeAttribute: (k) => el.attributes.delete(k),
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatch: async (ev, eventObj = {}) => {
        const list = listeners.get(ev) || [];
        for (const fn of list) await fn(eventObj);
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

  const makeAgent = (id, label, installerOverride = {}, configuredPath = '') => ({
    id,
    label,
    cmd: id,
    configured: { enabled: true, path: configuredPath, env: {}, maskedEnvKeys: [], homeMode: 'isolated', reuseHome: '', source: configuredPath ? 'managed' : '' },
    candidates: [],
    unreadable: [],
    wrapper: `/bin/${id}`,
    wrapperExists: !!configuredPath,
    home: `/agents/${id}`,
    isolatedAuth: { ok: false },
    loggedIn: false,
    supportedProtocols: ['openai-chat'],
    defaultProtocol: 'openai-chat',
    installer: {
      supported: true,
      method: 'npm',
      package: `@pkg/${id}`,
      installSource: 'missing',
      managedInstalled: false,
      managedVersion: '',
      managedPath: '',
      canInstall: true,
      canUpdate: false,
      canUninstall: false,
      busy: false,
      task: null,
      ...installerOverride,
    },
  });

  const claudeTaskNew = {
    id: 'inst-2000-new',
    agent: 'claude',
    action: 'update',
    status: 'succeeded',
    createdAt: '2026-12-29T10:00:10.000Z',
    finishedAt: '2026-12-29T10:00:12.000Z',
    message: 'NEW_TASK_MSG',
    logText: 'NEW_TASK_LOG',
  };
  const claudeTaskOld = {
    id: 'inst-1000-old',
    agent: 'claude',
    action: 'install',
    status: 'failed',
    createdAt: '2026-12-29T10:00:01.000Z',
    finishedAt: '2026-12-29T10:00:02.000Z',
    message: 'OLD_TASK_MSG',
    logText: 'OLD_TASK_LOG',
  };

  let logCallCount = 0;
  let resolveOldLog = null;
  let resolveResetPost = null;

  const fetchMock = async (url, init = {}) => {
    const clean = String(url);
    if (clean === '/api/auth/me') {
      return { ok: true, status: 200, json: async () => ({ authed: true, gateway: true, needsPassword: false }) };
    }
    if (clean === '/api/status') {
      return { ok: true, status: 200, json: async () => ({ running: false, orcaPort: 6768, version: '1.0', consoleVersion: '1.0', pairingAddress: '127.0.0.1', lanIP: '127.0.0.1' }) };
    }
    if (clean === '/api/orca/update/status') {
      return { ok: true, status: 200, json: async () => ({ running: false, phase: 'idle' }) };
    }
    if (clean === '/api/settings' && (!init.method || init.method === 'GET')) {
      return { ok: true, status: 200, json: async () => ({ pairingAddress: '', bindAddress: '', ghProxy: '', updateMirror: '', npmRegistry: 'https://registry.npmmirror.com/', env: {}, access: { tcpEnabled: false, tcpPort: 6769, sessionHours: 24, hasPassword: false }, paths: {} }) };
    }
    if (clean === '/api/settings' && init.method === 'POST') {
      const resp = await new Promise((resolve) => { resolveResetPost = resolve; });
      return { ok: true, status: 200, json: async () => resp };
    }
    if (clean === '/api/relays') {
      return { ok: true, status: 200, json: async () => ({ defaultRelayId: '', relays: [] }) };
    }
    if (clean === '/api/agents') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          order: ['claude', 'codex', 'gemini'],
          agents: {
            claude: makeAgent('claude', 'Claude Code', {
              installSource: 'managed',
              managedInstalled: true,
              canInstall: false,
              canUpdate: true,
              canUninstall: true,
              task: claudeTaskNew,
            }, '/var/managed/claude/node_modules/.bin/claude'),
            codex: makeAgent('codex', 'Codex', {
              installSource: 'missing',
              managedInstalled: false,
              canInstall: true,
              busy: false,
              task: null,
            }),
            gemini: makeAgent('gemini', 'Gemini CLI', {
              installSource: 'missing',
              managedInstalled: false,
              canInstall: false,
              busy: true,
              task: { id: 'inst-3000-run', agent: 'gemini', action: 'install', status: 'running', message: '安装中…' },
            }),
          },
          binDir: '/var/bin',
          agentsDir: '/var/agents',
          managedDir: '/var/managed',
          installerRuntime: { npmAvailable: true, proxyWarn: '', diskOk: true },
        }),
      };
    }
    if (clean.startsWith('/api/agents/install/tasks?agent=claude')) {
      logCallCount++;
      if (logCallCount === 1) {
        const payload = await new Promise((resolve) => { resolveOldLog = resolve; });
        return { ok: true, status: 200, json: async () => payload };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, tasks: [claudeTaskNew] }) };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  let onBeforeUnload = null;
  const vmTimers = new Set();
  const vmSetTimeout = (fn, ms, ...args) => {
    const id = setTimeout(() => { vmTimers.delete(id); fn(...args); }, ms);
    vmTimers.add(id);
    return id;
  };
  const vmClearTimeout = (id) => {
    vmTimers.delete(id);
    clearTimeout(id);
  };
  const ctx = vm.createContext({
    AbortController,
    console,
    Math,
    Date,
    JSON,
    URL,
    Promise,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout: vmSetTimeout,
    clearTimeout: vmClearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    fetch: fetchMock,
    confirm: () => true,
    matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
    location: { pathname: '/', hash: '#agents', hostname: 'localhost' },
    history: { replaceState() {} },
    navigator: { clipboard: { writeText: async () => {} } },
    document: {
      documentElement: { dataset: { base: '' } },
      body: makeEl('body'),
      hidden: false,
      activeElement: makeEl('body'),
      getElementById: (id) => makeEl(id),
      querySelector: (sel) => makeEl(sel),
      querySelectorAll: () => [],
      addEventListener: () => {},
      createElement: (tag) => makeEl(`created-${tag}`),
    },
    window: {
      matchMedia: () => ({ matches: false, addEventListener() {}, addListener() {} }),
      addEventListener: (ev, fn) => { if (ev === 'beforeunload') onBeforeUnload = fn; },
      scrollTo: () => {},
      scrollY: 0,
      innerHeight: 800,
    },
  });

  vm.runInContext(appSource, ctx);
  const tick = () => new Promise((r) => setTimeout(r, 25));
  await tick();

  // 1) Stale log request for SAME agent (claude) must NOT overwrite newer task cache
  makeEl('btnAgentInstallLog').onclick(); // req #1 (in-flight, will return old task)
  await tick();
  assert.equal(typeof resolveOldLog, 'function');
  // Resolve req #1 with older task even without closing/reopening
  resolveOldLog({ ok: true, tasks: [claudeTaskOld] });
  await tick();
  assert.ok(makeEl('installLogBox').textContent.includes('NEW_TASK_LOG'));
  assert.ok(!makeEl('installLogBox').textContent.includes('OLD_TASK_LOG'));
  assert.equal(makeEl('installMsg').textContent, 'NEW_TASK_MSG');

  // 2) Switching agent explicitly resets disabled state and labels on all installer buttons
  makeEl('btnAgentCancelInstall').disabled = true;
  makeEl('btnAgentCancelInstall').textContent = '取消中…';
  makeEl('btnAgentInstall').disabled = true;
  makeEl('btnAgentInstall').textContent = '启动中…';
  makeEl('btnAgentRecheck').disabled = true;
  makeEl('btnAgentRecheck').textContent = '扫描中…';
  makeEl('btnAgentInstallLog').disabled = true;

  await makeEl('agentsList').dispatch('click', {
    target: { closest: () => ({ dataset: { agent: 'codex' }, setAttribute() {} }) },
    detail: 1,
  });
  await tick();
  assert.equal(makeEl('agentTitle').textContent, 'Codex');
  assert.equal(makeEl('btnAgentInstall').hidden, false);
  assert.equal(makeEl('btnAgentInstall').disabled, false);
  assert.equal(makeEl('btnAgentInstall').textContent, '一键安装');
  assert.equal(makeEl('btnAgentCancelInstall').hidden, true);
  assert.equal(makeEl('btnAgentCancelInstall').textContent, '取消');
  assert.equal(makeEl('btnAgentRecheck').disabled, false);
  assert.equal(makeEl('btnAgentRecheck').textContent, '重新检测');
  assert.equal(makeEl('btnAgentInstallLog').hidden, true);
  assert.equal(makeEl('btnAgentInstallLog').disabled, true);

  // Switch to running agent (gemini) -> cancel button visible, enabled, clean label
  await makeEl('agentsList').dispatch('click', {
    target: { closest: () => ({ dataset: { agent: 'gemini' }, setAttribute() {} }) },
    detail: 1,
  });
  await tick();
  assert.equal(makeEl('btnAgentCancelInstall').hidden, false);
  assert.equal(makeEl('btnAgentCancelInstall').disabled, false);
  assert.equal(makeEl('btnAgentCancelInstall').textContent, '取消');

  // 3) Resetting npm registry while user edits mirror input preserves new input and keeps dirtySettings('networkForm')
  try {
    const resetPromise = makeEl('btnNpmRegistryReset').dispatch('click');
    await tick();
    assert.equal(typeof resolveResetPost, 'function');
    makeEl('npmRegistryPreset').value = 'custom';
    await makeEl('npmRegistryPreset').dispatch('change');
    makeEl('npmRegistryCustom').value = 'https://my-mirror.example.com/npm/';
    await makeEl('npmRegistryCustom').dispatch('input');
    resolveResetPost({ ok: true, msg: '已恢复' });
    await resetPromise;
    await tick();
    assert.equal(makeEl('npmRegistryPreset').value, 'custom');
    assert.equal(makeEl('npmRegistryCustom').value, 'https://my-mirror.example.com/npm/');
    let prevented = false;
    onBeforeUnload?.({ preventDefault() { prevented = true; }, returnValue: '' });
    assert.equal(prevented, true, 'networkForm must remain dirty when user edited mirror during async reset');
  } finally {
    for (const id of vmTimers) clearTimeout(id);
    vmTimers.clear();
  }
});

test('process group SIGKILL escalation kills SIGTERM-ignoring descendant after leader exits and task finishes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-pgkill-'));
  const pidFile = path.join(root, 'descendant.pid');
  let mgr;
  try {
    const mockDir = path.join(root, 'mock');
    fs.mkdirSync(mockDir, { recursive: true });
    // Keep the npm leader alive until cancellation, even on slow Node startup.
    // SIGTERM exits the leader while its descendant ignores it and has no open pipes.
    const npmBin = makeMockNpm(mockDir, `
if [ "$1" = "--version" ]; then echo "10.9.0"; exit 0; fi
${JSON.stringify(process.execPath)} -e '
  const fs = require("node:fs");
  process.on("SIGTERM", () => {});
  fs.writeFileSync(process.argv[1], String(process.pid));
  setInterval(() => {}, 1000);
' ${JSON.stringify(pidFile)} </dev/null >/dev/null 2>&1 &
wait
`);
    mgr = createInstallerManager({
      managedRoot: path.join(root, 'managed'),
      getNpmBin: () => npmBin,
      minFreeBytes: 0,
      killGraceMs: 200,
    });
    const r = await mgr.execute({ agentId: 'claude', action: 'install' });
    assert.equal(r.ok, true);
    let descPid = 0;
    // Only the readiness handshake includes npm preflight and Node startup.
    // Keep cancellation and SIGKILL deadlines independent of runner load.
    const readyBy = Date.now() + 8000;
    while (Date.now() < readyBy) {
      const task = mgr.getTask(r.task.id, true);
      assert.ok(!['failed', 'cancelled', 'succeeded'].includes(task.status),
        `mock npm exited before descendant readiness: ${task.status} ${task.message}`);
      if (fs.existsSync(pidFile)) {
        descPid = Number(fs.readFileSync(pidFile, 'utf8').trim()) || 0;
        if (descPid > 0) break;
      }
      await new Promise((res) => setTimeout(res, 25));
    }
    assert.ok(descPid > 0, 'descendant process should have started');
    const cancelRes = mgr.cancel({ agentId: 'claude' });
    assert.equal(cancelRes.ok, true);
    const doneTask = await waitForTaskDone(mgr, r.task.id, 6000);
    assert.equal(doneTask.status, 'cancelled', 'task must finalize cleanly and not stay running');
    // Verify descendant process was actually killed by SIGKILL
    let alive = true;
    for (let i = 0; i < 20; i++) {
      try {
        process.kill(descPid, 0);
        await new Promise((res) => setTimeout(res, 50));
      } catch (e) {
        if (e.code === 'ESRCH') { alive = false; break; }
      }
    }
    assert.equal(alive, false, 'descendant ignoring SIGTERM must be killed by SIGKILL after grace period');
  } finally {
    await mgr?.shutdown({ graceMs: 200 });
    try {
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, 'utf8').trim()) || 0;
        if (pid > 0) process.kill(pid, 'SIGKILL');
      }
    } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('probe rejects exit-0 abnormal error outputs even with valid package.json version and preserves full semver with build metadata', async () => {
  // Unit assertions for abnormal patterns and valid version formats
  assert.equal(assessProbeOutput('TypeError: startup failed').ok, false);
  assert.equal(assessProbeOutput('ReferenceError: foo is not defined').ok, false);
  assert.equal(assessProbeOutput('SyntaxError: Unexpected token }').ok, false);
  assert.equal(assessProbeOutput('RangeError: Maximum call stack size exceeded').ok, false);
  assert.equal(assessProbeOutput('Error: fatal init failure').ok, false);
  assert.equal(assessProbeOutput('MODULE_NOT_FOUND').ok, false);
  assert.equal(assessProbeOutput("Cannot find module './missing.js'").ok, false);
  assert.equal(assessProbeOutput('UnhandledPromiseRejection: boom').ok, false);
  assert.equal(assessProbeOutput('Aborted (core dumped)').ok, false);
  assert.equal(assessProbeOutput('    at /app/cli.js:10:5').ok, false);

  assert.equal(assessProbeOutput('Claude Code 2.1.358').ok, true);
  assert.equal(assessProbeOutput('Codex CLI 0.180.0').ok, true);
  assert.equal(assessProbeOutput('1.2.3-beta.1+build.2').ok, true);
  assert.equal(assessProbeOutput('v2.6.7').ok, true);

  assert.equal(sanitizeProbeVersion('Claude Code 2.1.358'), '2.1.358');
  assert.equal(sanitizeProbeVersion('Codex CLI 0.180.0'), '0.180.0');
  assert.equal(sanitizeProbeVersion('1.2.3-beta.1+build.2'), '1.2.3-beta.1+build.2');
  assert.equal(sanitizeProbeVersion('v2.6.7'), '2.6.7');
  assert.equal(sanitizeProbeVersion('TypeError: startup failed'), '');
  assert.equal(sanitizeProbeVersion('ReferenceError: foo is not defined'), '');

  assert.equal(parseToolVersion('Claude Code 2.1.358'), '2.1.358');
  assert.equal(parseToolVersion('Codex CLI 0.180.0'), '0.180.0');
  assert.equal(parseToolVersion('1.2.3-beta.1+build.2'), '1.2.3-beta.1+build.2');
  assert.equal(parseToolVersion('v2.6.7'), '2.6.7');

  // End-to-end: install valid 1.0.0, then try updating to exit-0 broken outputs -> all must fail and preserve 1.0.0
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-probe-err-'));
  try {
    const mockDir = path.join(root, 'mock');
    const managedRoot = path.join(root, 'managed');
    fs.mkdirSync(mockDir, { recursive: true });
    const modeFile = path.join(root, 'probe-mode');
    fs.writeFileSync(modeFile, 'ok');
    const npmBin = makeMockNpm(mockDir, `
if [ "$1" = "--version" ]; then echo "10.9.0"; exit 0; fi
PREFIX=""
PREV=""
for arg in "$@"; do
  if [ "$PREV" = "--prefix" ]; then PREFIX="$arg"; fi
  PREV="$arg"
done
MODE=$(cat ${JSON.stringify(modeFile)})
mkdir -p "$PREFIX/node_modules/.bin" "$PREFIX/node_modules/@anthropic-ai/claude-code"
cat > "$PREFIX/node_modules/@anthropic-ai/claude-code/package.json" <<'EOF'
{"name":"@anthropic-ai/claude-code","version":"9.9.9"}
EOF
cat > "$PREFIX/node_modules/.bin/claude" <<EOF
#!/bin/sh
if [ "$MODE" = "ok" ]; then echo "Claude Code 1.2.3-beta.1+build.2"; exit 0; fi
if [ "$MODE" = "typeerr" ]; then echo "TypeError: startup failed"; exit 0; fi
if [ "$MODE" = "referr" ]; then echo "ReferenceError: missing symbol"; exit 0; fi
if [ "$MODE" = "missingmod" ]; then echo "Cannot find module './core.js'"; exit 0; fi
exit 0
EOF
chmod +x "$PREFIX/node_modules/.bin/claude"
exit 0
`);
    const mgr = createInstallerManager({
      managedRoot,
      getNpmBin: () => npmBin,
      minFreeBytes: 0,
    });
    const base = await mgr.execute({ agentId: 'claude', action: 'install' });
    const baseDone = await waitForTaskDone(mgr, base.task.id);
    assert.equal(baseDone.status, 'succeeded');
    assert.equal(baseDone.version, '1.2.3-beta.1+build.2');

    for (const mode of ['typeerr', 'referr', 'missingmod']) {
      fs.writeFileSync(modeFile, mode);
      const upd = await mgr.execute({ agentId: 'claude', action: 'update' });
      const updDone = await waitForTaskDone(mgr, upd.task.id);
      assert.equal(updDone.status, 'failed', `mode ${mode} must be rejected even with exit code 0`);
      const meta = JSON.parse(fs.readFileSync(path.join(managedRoot, 'claude', MANAGED_META_FILE), 'utf8'));
      assert.equal(meta.version, '1.2.3-beta.1+build.2', `mode ${mode} must keep previous version`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cleanupStaleManagedDirs preserves .old-* backup when pending install marker exists and restores safely on restart', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-pending-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-pending-out-'));
  const makeManagedDir = (dirPath, agentId, binName, version) => {
    const binPath = path.join(dirPath, 'node_modules', '.bin', binName);
    fs.mkdirSync(path.dirname(binPath), { recursive: true });
    fs.writeFileSync(binPath, `#!/bin/sh\necho "${binName} ${version}"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(dirPath, MANAGED_META_FILE), JSON.stringify({
      managed: true,
      agentId,
      version,
      binName,
    }));
  };
  try {
    const logs = [];
    const logger = (m) => logs.push(m);

    // 1) Target dir looks valid (.orca-managed.json + executable), BUT pending marker exists -> MUST NOT delete backup, MUST restore old backup
    const target = path.join(root, 'claude');
    const backupName = '.old-claude-1000-aaaa';
    const backup = path.join(root, backupName);
    makeManagedDir(target, 'claude', 'claude', '2.0.0-broken');
    makeManagedDir(backup, 'claude', 'claude', '1.0.0-good');
    const markerPath = pendingInstallMarkerPath(root, 'claude');
    fs.writeFileSync(markerPath, JSON.stringify({
      agentId: 'claude',
      phase: 'rollback_failed',
      backupName,
      hasBackup: true,
      startedAt: new Date().toISOString(),
    }));
    const r1 = cleanupStaleManagedDirs(root, { logger });
    assert.deepEqual(r1.restored, [{ agentId: 'claude', backup: backupName }]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(target, MANAGED_META_FILE), 'utf8')).version, '1.0.0-good');
    assert.equal(fs.existsSync(backup), false);
    assert.equal(fs.existsSync(markerPath), false);

    // 2) Pending marker exists AND target is unsafe symlink -> restore fails, MUST preserve .old-* and marker
    const codexTarget = path.join(root, 'codex');
    const codexBackupName = '.old-codex-2000-bbbb';
    const codexBackup = path.join(root, codexBackupName);
    fs.symlinkSync(outside, codexTarget);
    makeManagedDir(codexBackup, 'codex', 'codex', '0.180.0');
    const codexMarker = pendingInstallMarkerPath(root, 'codex');
    fs.writeFileSync(codexMarker, JSON.stringify({
      agentId: 'codex',
      phase: 'rollback_failed',
      backupName: codexBackupName,
      hasBackup: true,
    }));
    const r2 = cleanupStaleManagedDirs(root, { logger });
    assert.equal(fs.existsSync(codexBackup), true, 'must preserve backup when recovery fails');
    assert.equal(fs.existsSync(codexMarker), true, 'must preserve pending marker when recovery fails');
    assert.ok(r2.preserved.includes(codexBackupName));
    assert.ok(logs.some((l) => l.includes('警告') && l.includes('codex')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('BoundedLog does not leak credentials when overlong proxy URL is truncated before @', () => {
  const log = new BoundedLog(50, 8192, 256);
  // Chunked without newline: truncated right before '@'
  log.appendChunk('http://user:supersecretpass' + 'x'.repeat(280), 'stderr');
  log.appendChunk('tail@example.com:8080\n', 'stderr');
  // Prefix text + overlong URL without newline
  log.appendChunk('proxy=https://alice:anothersecret99' + 'y'.repeat(280), 'stdout');
  log.appendChunk('@corp.internal:3128\n', 'stdout');
  // Full overlong URL delivered with newline in one chunk
  log.appendChunk('http://bob:linesecret88' + 'z'.repeat(280) + '@proxy.local:8080\n', 'stderr');
  log.flush();
  const out = log.snapshot().text;
  assert.ok(!out.includes('supersecretpass'), 'must not leak password from truncated URL');
  assert.ok(!out.includes('anothersecret99'), 'must not leak password from prefixed truncated URL');
  assert.ok(!out.includes('linesecret88'), 'must not leak password from single-chunk overlong URL');
  assert.ok(out.includes('已截断可能含凭据的超长输出'), 'must emit safe truncation placeholder');
});

test('PATH-discovered non-standard Node dir is preserved in shim PATH across rescan and restart', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-node-path-'));
  const pkgvar = path.join(tmp, 'pkgvar');
  const trimDir = path.join(tmp, 'trim');
  const customNodeDir = path.join(tmp, 'custom-node', 'bin');
  const sock = path.join(tmp, 'console.sock');
  fs.mkdirSync(pkgvar, { recursive: true });
  fs.mkdirSync(trimDir, { recursive: true });
  fs.mkdirSync(customNodeDir, { recursive: true });
  fs.writeFileSync(path.join(customNodeDir, 'node'), '#!/bin/sh\necho "v22.10.0"\n', { mode: 0o755 });
  makeMockNpm(customNodeDir, `
if [ "$1" = "--version" ]; then echo "10.9.0"; exit 0; fi
PREFIX=""
PREV=""
for arg in "$@"; do
  if [ "$PREV" = "--prefix" ]; then PREFIX="$arg"; fi
  PREV="$arg"
done
mkdir -p "$PREFIX/node_modules/.bin" "$PREFIX/node_modules/@anthropic-ai/claude-code"
echo '{"name":"@anthropic-ai/claude-code","version":"1.2.3"}' > "$PREFIX/node_modules/@anthropic-ai/claude-code/package.json"
printf '#!/bin/sh\\necho "Claude Code 1.2.3"\\n' > "$PREFIX/node_modules/.bin/claude"
chmod +x "$PREFIX/node_modules/.bin/claude"
exit 0
`);
  const env = {
    PATH: `${customNodeDir}:/usr/bin:/bin`,
    TRIM_PKGVAR: pkgvar,
    TRIM_APPDEST: trimDir,
    TRIM_USERNAME: 'orca-test',
    CONSOLE_SOCK: sock,
    ORCA_INSTALL_MIN_FREE_BYTES: '0',
  };
  let proc = spawn(process.execPath, [serverScript], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const admin = { 'X-Trim-IsAdmin': 'true' };
  const waitTask = async (taskId) => {
    for (let i = 0; i < 80; i++) {
      const tr = await reqUnix(sock, 'GET', `/app/orca-console/api/agents/install/tasks?taskId=${encodeURIComponent(taskId)}`, { headers: admin });
      const t = tr.json?.tasks?.[0];
      if (t && ['succeeded', 'failed', 'cancelled'].includes(t.status)) return t;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`task ${taskId} timed out`);
  };
  try {
    await waitForSocket(sock);
    const ins = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: admin,
      body: { agent: 'claude', action: 'install' },
    });
    assert.equal(ins.status, 202);
    const done = await waitTask(ins.json.task.id);
    assert.equal(done.status, 'succeeded');

    const shimFile = path.join(pkgvar, 'bin', 'claude');
    assert.ok(fs.readFileSync(shimFile, 'utf8').includes(customNodeDir), 'initial shim must include PATH-discovered node dir');

    // Rescan & force shim rewrite
    const rescan = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/rescan', { headers: admin });
    assert.equal(rescan.status, 200);
    assert.ok(fs.readFileSync(shimFile, 'utf8').includes(customNodeDir), 'shim after rescan must retain node dir');

    // Restart server WITHOUT customNodeDir in PATH -> persisted entry.nodeDir must still keep it in shim PATH
    proc.kill('SIGTERM');
    await new Promise((r) => proc.once('close', r));
    proc = spawn(process.execPath, [serverScript], {
      env: { ...env, PATH: '/usr/bin:/bin' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await waitForSocket(sock);
    assert.ok(fs.readFileSync(shimFile, 'utf8').includes(customNodeDir), 'shim after restart must retain persisted PATH-discovered node dir');
  } finally {
    try { proc.kill('SIGTERM'); } catch {}
    await new Promise((r) => setTimeout(r, 150));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('frontend app.js keeps per-agent busy state independent across switches and ignores late submit/cancel responses', async () => {
  const appSource = fs.readFileSync(path.resolve(__dirname, '..', 'app', 'console', 'public', 'app.js'), 'utf8');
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
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 100,
      tagName: id.includes('Select') || id.includes('Preset') ? 'SELECT' : 'DIV',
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
      removeAttribute: (k) => el.attributes.delete(k),
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatch: async (ev, eventObj = {}) => {
        const list = listeners.get(ev) || [];
        for (const fn of list) await fn(eventObj);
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

  const makeAgent = (id, label, installerOverride = {}) => ({
    id,
    label,
    cmd: id,
    configured: { enabled: true, path: '', env: {}, maskedEnvKeys: [], homeMode: 'isolated', reuseHome: '', source: '' },
    candidates: [],
    unreadable: [],
    wrapper: `/bin/${id}`,
    wrapperExists: false,
    home: `/agents/${id}`,
    isolatedAuth: { ok: false },
    loggedIn: false,
    supportedProtocols: ['openai-chat'],
    defaultProtocol: 'openai-chat',
    installer: {
      supported: true,
      method: 'npm',
      package: `@pkg/${id}`,
      installSource: 'missing',
      managedInstalled: false,
      managedVersion: '',
      managedPath: '',
      canInstall: true,
      canUpdate: false,
      canUninstall: false,
      busy: false,
      task: null,
      ...installerOverride,
    },
  });

  const installCalls = [];
  const installResolvers = new Map();
  let resolveLateCancel = null;
  let resolvePoll = null;
  const geminiNewTask = {
    id: 'inst-2000-new',
    agent: 'gemini',
    action: 'install',
    status: 'succeeded',
    createdAt: '2026-12-29T10:00:20.000Z',
    finishedAt: '2026-12-29T10:00:25.000Z',
    message: 'GEMINI_NEW_DONE',
    logText: 'GEMINI_NEW_LOG',
  };
  const geminiOldRunning = {
    id: 'inst-1000-old',
    agent: 'gemini',
    action: 'install',
    status: 'running',
    createdAt: '2026-12-29T10:00:01.000Z',
    message: 'GEMINI_OLD_RUNNING',
    logText: 'GEMINI_OLD_LOG',
  };

  const vmTimers = new Set();
  const ctx = vm.createContext({
    AbortController,
    console,
    URL,
    Date,
    Math,
    JSON,
    Map,
    Set,
    WeakMap,
    Promise,
    Number,
    String,
    Array,
    Object,
    RegExp,
    Boolean,
    Error,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout: (fn, ms) => {
      const id = setTimeout(() => { vmTimers.delete(id); fn(); }, ms);
      vmTimers.add(id);
      return id;
    },
    clearTimeout: (id) => { vmTimers.delete(id); clearTimeout(id); },
    setInterval: () => 0,
    clearInterval: () => {},
    confirm: () => true,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { pathname: '/app/orca-console/', hash: '#agents', href: 'http://localhost/app/orca-console/#agents' },
    history: { replaceState() {} },
    document: {
      hidden: false,
      activeElement: null,
      body: { classList: { add() {}, remove() {}, toggle() {} } },
      documentElement: { dataset: { base: '/app/orca-console' } },
      getElementById: (id) => makeEl(id),
      querySelector: () => makeEl('qs'),
      querySelectorAll: () => [],
      addEventListener: () => {},
      createElement: (tag) => makeEl(`dyn-${tag}-${Math.random()}`),
    },
    fetch: async (url, opts = {}) => {
      const body = opts.body ? JSON.parse(opts.body) : null;
      const jsonResp = (data) => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => data, text: async () => JSON.stringify(data) });
      if (url.endsWith('/api/auth/me')) return jsonResp({ ok: true, authed: true, gateway: true, needsPassword: false });
      if (url.endsWith('/api/agents')) {
        return jsonResp({
          ok: true,
          order: ['claude', 'codex', 'gemini'],
          agents: {
            claude: makeAgent('claude', 'Claude'),
            codex: makeAgent('codex', 'Codex'),
            gemini: makeAgent('gemini', 'Gemini', { busy: true, task: geminiOldRunning }),
          },
          installerRuntime: { npmAvailable: true, npmVersion: '10.9.0' },
        });
      }
      if (url.endsWith('/api/agents/install') && opts.method === 'POST') {
        installCalls.push(body.agent);
        return new Promise((resolve) => {
          installResolvers.set(body.agent, (data) => resolve(jsonResp(data)));
        });
      }
      if (url.endsWith('/api/agents/install/cancel') && opts.method === 'POST') {
        return new Promise((resolve) => {
          resolveLateCancel = (data) => resolve(jsonResp(data));
        });
      }
      if (url.includes('/api/agents/install/tasks')) {
        return new Promise((resolve) => {
          resolvePoll = (data) => resolve(jsonResp(data));
        });
      }
      if (url.endsWith('/api/relays')) return jsonResp({ ok: true, defaultRelayId: '', relays: [] });
      if (url.endsWith('/api/status')) return jsonResp({ ok: true, running: true, orcaPort: 1, uptimeSec: 1 });
      if (url.endsWith('/api/orca/update/status')) return jsonResp({ running: false, phase: 'idle' });
      if (url.endsWith('/api/settings')) return jsonResp({ pairingAddress: '', bindAddress: '', ghProxy: '', updateMirror: '', npmRegistry: '', env: {}, access: { tcpEnabled: false, tcpPort: 6769, sessionHours: 24, hasPassword: false }, paths: {} });
      return jsonResp({ ok: true });
    },
    window: {
      matchMedia: () => ({ matches: false, addEventListener() {} }),
      addEventListener: () => {},
      scrollTo: () => {},
      innerWidth: 1200,
      innerHeight: 800,
    },
  });

  vm.runInContext(appSource, ctx);
  const tick = () => new Promise((r) => setTimeout(r, 25));
  await tick();

  // 1) Select claude explicitly, trigger withBusy on claude, switch to codex -> codex install button MUST be clickable & fire request
  await makeEl('agentsList').dispatch('click', {
    target: { closest: () => ({ dataset: { agent: 'claude' }, setAttribute() {} }) },
    detail: 1,
  });
  await tick();
  const pClaude = makeEl('btnAgentInstall').onclick();
  await tick();
  assert.deepEqual(installCalls, ['claude']);
  assert.equal(makeEl('btnAgentInstall').disabled, true);
  assert.equal(makeEl('btnAgentInstall').dataset.busyAgent, 'claude');

  await makeEl('agentsList').dispatch('click', {
    target: { closest: () => ({ dataset: { agent: 'codex' }, setAttribute() {} }) },
    detail: 1,
  });
  await tick();
  assert.equal(makeEl('agentTitle').textContent, 'Codex');
  assert.equal(makeEl('btnAgentInstall').disabled, false);
  assert.equal(makeEl('btnAgentInstall').dataset.busy, undefined);

  const pCodex = makeEl('btnAgentInstall').onclick();
  await tick();
  assert.deepEqual(installCalls, ['claude', 'codex'], 'codex click must NOT be blocked by claude busy state');
  assert.equal(makeEl('btnAgentInstall').disabled, true);
  assert.equal(makeEl('btnAgentInstall').dataset.busyAgent, 'codex');

  // Claude finishes late while codex is still busy -> must NOT clear codex busy state!
  installResolvers.get('claude')({
    ok: true,
    task: {
      id: 'inst-1000-claude',
      agent: 'claude',
      action: 'install',
      status: 'running',
      createdAt: '2026-12-29T10:00:05.000Z',
      message: 'CLAUDE_OLD',
    },
  });
  await pClaude;
  await tick();
  assert.equal(makeEl('btnAgentInstall').disabled, true, 'claude completion must not unlock codex busy button');
  assert.equal(makeEl('btnAgentInstall').dataset.busyAgent, 'codex');

  installResolvers.get('codex')({
    ok: true,
    task: {
      id: 'inst-1001-codex',
      agent: 'codex',
      action: 'install',
      status: 'running',
      createdAt: '2026-12-29T10:00:06.000Z',
      message: 'CODEX_STARTED',
    },
  });
  await pCodex;
  await tick();

  // 2) Late cancel response for gemini must NOT overwrite newer succeeded task cache
  await makeEl('agentsList').dispatch('click', {
    target: { closest: () => ({ dataset: { agent: 'gemini' }, setAttribute() {} }) },
    detail: 1,
  });
  await tick();
  const pCancel = makeEl('btnAgentCancelInstall').onclick();
  // Trigger log fetch (immediate /api/agents/install/tasks) to simulate newer succeeded task arriving before cancel response
  const pLog = makeEl('btnAgentInstallLog').onclick();
  await tick();
  assert.equal(typeof resolvePoll, 'function', 'tasks fetch should be in flight');
  resolvePoll({ ok: true, tasks: [geminiNewTask] });
  await pLog;
  await tick();
  assert.equal(makeEl('installMsg').textContent, 'GEMINI_NEW_DONE');
  // Now late cancel returns older running task -> must be ignored!
  resolveLateCancel({ ok: true, msg: '已发送取消信号', task: geminiOldRunning });
  await pCancel;
  await tick();
  assert.equal(makeEl('installMsg').textContent, 'GEMINI_NEW_DONE', 'late cancel response must not overwrite newer task cache');
  assert.equal(makeEl('btnAgentCancelInstall').hidden, true);

  // 3) Late submit response for gemini must NOT overwrite newer succeeded task cache
  const pLateSubmit = makeEl('btnAgentInstall').onclick();
  await tick();
  installResolvers.get('gemini')({
    ok: true,
    msg: '已开始安装 Gemini',
    task: geminiOldRunning,
  });
  await pLateSubmit;
  await tick();
  assert.equal(makeEl('installMsg').textContent, 'GEMINI_NEW_DONE', 'late submit response must not overwrite newer task cache');
  assert.equal(makeEl('btnAgentCancelInstall').hidden, true);

  for (const id of vmTimers) clearTimeout(id);
  vmTimers.clear();
});

test('real server.mjs SIGTERM waits to SIGKILL SIGTERM-ignoring installer descendant before exiting', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-srv-sigterm-'));
  const pkgvar = path.join(tmp, 'pkgvar');
  const trimDir = path.join(tmp, 'trim');
  const mockDir = path.join(tmp, 'mock');
  const sock = path.join(tmp, 'console.sock');
  const pidFile = path.join(tmp, 'descendant.pid');
  fs.mkdirSync(pkgvar, { recursive: true });
  fs.mkdirSync(trimDir, { recursive: true });
  fs.mkdirSync(mockDir, { recursive: true });
  const npmBin = makeMockNpm(mockDir, `
if [ "$1" = "--version" ]; then echo "10.9.0"; exit 0; fi
node -e '
  const fs = require("node:fs");
  process.on("SIGTERM", () => {});
  fs.writeFileSync(process.argv[1], String(process.pid));
  setInterval(() => {}, 1000);
' ${JSON.stringify(pidFile)} &
# Leader ignores nothing; when server sends SIGTERM to process group, leader exits immediately while descendant stays alive
trap 'exit 0' TERM
wait
`);
  const env = {
    PATH: `${mockDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
    TRIM_PKGVAR: pkgvar,
    TRIM_APPDEST: trimDir,
    TRIM_USERNAME: 'orca-test',
    CONSOLE_SOCK: sock,
    ORCA_INSTALLER_NPM_BIN: npmBin,
    ORCA_INSTALL_MIN_FREE_BYTES: '0',
    ORCA_NO_AUTOSTART: '1',
  };
  const srv = spawn(process.execPath, [serverScript], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const admin = { 'X-Trim-IsAdmin': 'true' };
  let descPid = 0;
  try {
    await waitForSocket(sock);
    const ins = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: admin,
      body: { agent: 'claude', action: 'install' },
    });
    assert.equal(ins.status, 202);
    for (let i = 0; i < 60; i++) {
      if (fs.existsSync(pidFile)) {
        descPid = Number(fs.readFileSync(pidFile, 'utf8').trim()) || 0;
        if (descPid > 0) break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(descPid > 0, 'descendant process must be running before SIGTERM');

    const exitPromise = new Promise((resolve) => srv.once('close', resolve));
    srv.kill('SIGTERM');
    await exitPromise;

    // Immediately after server.mjs exits, the SIGTERM-ignoring descendant MUST already be dead
    let alive = true;
    for (let i = 0; i < 5; i++) {
      try {
        process.kill(descPid, 0);
        await new Promise((r) => setTimeout(r, 50));
      } catch (e) {
        if (e.code === 'ESRCH') { alive = false; break; }
      }
    }
    assert.equal(alive, false, 'descendant ignoring SIGTERM must be dead when server.mjs exits');
  } finally {
    if (descPid > 0) {
      try { process.kill(descPid, 'SIGKILL'); } catch {}
    }
    try { srv.kill('SIGKILL'); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('probeBinary and installer redact before truncating overlong proxy URL and NPM_TOKEN failure outputs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-probe-redact-'));
  try {
    const longPass = 'supersecretpass' + 'X'.repeat(400);
    const veryLongPass = 'ultrasecretpass' + 'Y'.repeat(17000);
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(binDir, { recursive: true });

    // 1) Direct probeBinary: 400+ char proxy URL password (exceeds 300-char display slice)
    const bin1 = path.join(binDir, 'fail-url');
    fs.writeFileSync(bin1, `#!/bin/sh\necho "proxy error: http://alice:${longPass}@proxy.example.com:8080" >&2\nexit 1\n`, { mode: 0o755 });
    const p1 = await probeBinary(bin1, binDir);
    assert.equal(p1.ok, false);
    assert.ok(!p1.error.includes('supersecretpass'), 'probe error must not leak password prefix');
    assert.ok(!p1.raw.includes('supersecretpass'), 'probe raw must not leak password prefix');
    assert.ok(!p1.output.includes('supersecretpass'), 'probe output must not leak password prefix');
    assert.ok(p1.error.includes('http://alice:***@proxy.example.com:8080'), 'probe error should preserve redacted URL');

    // 2) Direct probeBinary: >16KB URL hitting capture cap before '@'
    const bin2 = path.join(binDir, 'fail-huge-url');
    fs.writeFileSync(bin2, `#!/bin/sh\nprintf 'http://bob:${veryLongPass}@proxy.example.com:8080\\n' >&2\nexit 1\n`, { mode: 0o755 });
    const p2 = await probeBinary(bin2, binDir);
    assert.equal(p2.ok, false);
    assert.ok(!p2.error.includes('ultrasecretpass'), 'huge truncated probe error must not leak password prefix');
    assert.ok(!p2.output.includes('ultrasecretpass'), 'huge truncated probe output must not leak password prefix');
    assert.ok(p2.error.includes('已截断可能含凭据的超长输出'));

    // 3) End-to-end installer task error/message/log with failing probe emitting overlong proxy URL and NPM_TOKEN
    const mockDir = path.join(root, 'mock');
    fs.mkdirSync(mockDir, { recursive: true });
    const npmBin = makeMockNpm(mockDir, `
if [ "$1" = "--version" ]; then echo "10.9.0"; exit 0; fi
PREFIX=""
PREV=""
for arg in "$@"; do
  if [ "$PREV" = "--prefix" ]; then PREFIX="$arg"; fi
  PREV="$arg"
done
mkdir -p "$PREFIX/node_modules/.bin" "$PREFIX/node_modules/@anthropic-ai/claude-code"
echo '{"name":"@anthropic-ai/claude-code","version":"1.2.3"}' > "$PREFIX/node_modules/@anthropic-ai/claude-code/package.json"
cat > "$PREFIX/node_modules/.bin/claude" <<'EOF'
#!/bin/sh
echo "fail http://carol:${longPass}@proxy.example.com:8080 NPM_TOKEN=npm_secretprobe99999" >&2
exit 1
EOF
chmod +x "$PREFIX/node_modules/.bin/claude"
exit 0
`);
    const mgr = createInstallerManager({
      managedRoot: path.join(root, 'managed'),
      getNpmBin: () => npmBin,
      minFreeBytes: 0,
    });
    const r = await mgr.execute({ agentId: 'claude', action: 'install' });
    const done = await waitForTaskDone(mgr, r.task.id);
    assert.equal(done.status, 'failed');
    for (const field of [done.error, done.message, done.logText]) {
      assert.ok(!field.includes('supersecretpass'), 'installer task fields must not leak password prefix');
      assert.ok(!field.includes('npm_secretprobe99999'), 'installer task fields must not leak NPM_TOKEN');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cleanupStaleManagedDirs honors committed pending install marker when formal dir is valid', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-inst-committed-'));
  const makeManagedDir = (dirPath, agentId, binName, version) => {
    const binPath = path.join(dirPath, 'node_modules', '.bin', binName);
    fs.mkdirSync(path.dirname(binPath), { recursive: true });
    fs.writeFileSync(binPath, `#!/bin/sh\necho "${binName} ${version}"\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(dirPath, MANAGED_META_FILE), JSON.stringify({ managed: true, agentId, version, binName }));
  };
  try {
    const target = path.join(root, 'claude');
    const backup = path.join(root, '.old-claude-1000-aaaa');
    makeManagedDir(target, 'claude', 'claude', '2.0.0');
    makeManagedDir(backup, 'claude', 'claude', '1.0.0');
    const marker = pendingInstallMarkerPath(root, 'claude');
    fs.writeFileSync(marker, JSON.stringify({ agentId: 'claude', phase: 'committed', backupName: '.old-claude-1000-aaaa', hasBackup: true }));
    const res = cleanupStaleManagedDirs(root);
    assert.equal(JSON.parse(fs.readFileSync(path.join(target, MANAGED_META_FILE), 'utf8')).version, '2.0.0');
    assert.equal(fs.existsSync(backup), false);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(res.restored.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('frontend app.js restores real index.html drawerSaveBtn and drawerTestBtn when previous agent request finishes after switching', async t => {
  const appSource = fs.readFileSync(path.resolve(__dirname, '..', 'app', 'console', 'public', 'app.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.resolve(__dirname, '..', 'app', 'console', 'public', 'index.html'), 'utf8');
  // Sanity check real index.html IDs and default labels
  assert.ok(indexHtml.includes('id="drawerSaveBtn" type="button">保存配置</button>'));
  assert.ok(indexHtml.includes('id="drawerTestBtn" type="button">测试运行</button>'));

  const elements = new Map();
  const makeEl = (id) => {
    if (elements.has(id)) return elements.get(id);
    const listeners = new Map();
    const classSet = new Set();
    const el = {
      id,
      value: '',
      textContent: id === 'drawerSaveBtn' ? '保存配置' : (id === 'drawerTestBtn' ? '测试运行' : ''),
      innerHTML: '',
      hidden: false,
      disabled: false,
      open: false,
      checked: false,
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 100,
      tagName: id.includes('Select') || id.includes('Preset') ? 'SELECT' : 'DIV',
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
      removeAttribute: (k) => el.attributes.delete(k),
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatch: async (ev, eventObj = {}) => {
        const list = listeners.get(ev) || [];
        for (const fn of list) await fn(eventObj);
      },
      querySelector: () => makeEl(`${id}:child`),
      querySelectorAll: () => [],
      closest: (sel) => (sel === '#agentDetail' && ['drawerSaveBtn', 'drawerTestBtn', 'drawerTestModelBtn', 'drawerToggleBtn', 'drawerApplyTemplateBtn'].includes(id) ? makeEl('agentDetail') : null),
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
    id,
    label,
    cmd: id,
    configured: { enabled: true, path: `/usr/bin/${id}`, env: {}, maskedEnvKeys: [], homeMode: 'isolated', reuseHome: '', source: 'manual' },
    candidates: [],
    unreadable: [],
    wrapper: `/bin/${id}`,
    wrapperExists: true,
    home: `/agents/${id}`,
    isolatedAuth: { ok: false },
    loggedIn: false,
    supportedProtocols: id === 'claude' ? ['anthropic-messages'] : ['openai-responses'],
    relayAutoProtocols: { fixed: id === 'claude' ? null : 'openai-responses', shared: 'anthropic-messages' },
    compatibleRelayIds: id === 'claude' ? ['shared'] : ['fixed', 'shared'],
    defaultProtocol: 'openai-chat',
    installer: {
      supported: true, method: 'npm', package: `@pkg/${id}`, installSource: 'system',
      managedInstalled: false, managedVersion: '', managedPath: '',
      canInstall: false, canUpdate: false, canUninstall: false, busy: false, task: null,
    },
  });

  let submittedBinding;
  let resolveSaveA = null;
  let rejectTestA = null;
  const vmTimers = new Set();
  const ctx = vm.createContext({
    AbortController,
    console, URL, Date, Math, JSON, Map, Set, WeakMap, Promise, Number, String, Array, Object, RegExp, Boolean, Error,
    encodeURIComponent, decodeURIComponent,
    setTimeout: (fn, ms) => { const id = setTimeout(() => { vmTimers.delete(id); fn(); }, ms); vmTimers.add(id); return id; },
    clearTimeout: (id) => { vmTimers.delete(id); clearTimeout(id); },
    setInterval: () => 0,
    clearInterval: () => {},
    confirm: () => true,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { pathname: '/app/orca-console/', hash: '#agents', href: 'http://localhost/app/orca-console/#agents' },
    history: { replaceState() {} },
    document: {
      hidden: false, activeElement: null,
      body: { classList: { add() {}, remove() {}, toggle() {} } },
      documentElement: { dataset: { base: '/app/orca-console' } },
      getElementById: (id) => makeEl(id),
      querySelector: () => makeEl('qs'),
      querySelectorAll: () => [],
      addEventListener: () => {},
      createElement: (tag) => makeEl(`dyn-${tag}-${Math.random()}`),
    },
    fetch: async (url, opts = {}) => {
      const jsonResp = (data, ok = true, status = 200) => ({ ok, status, headers: { get: () => 'application/json' }, json: async () => data, text: async () => JSON.stringify(data) });
      if (url.endsWith('/api/auth/me')) return jsonResp({ ok: true, authed: true, gateway: true, needsPassword: false });
      if (url.endsWith('/api/agents')) return jsonResp({ ok: true, order: ['claude', 'codex'], agents: { claude: makeAgent('claude', 'Claude'), codex: makeAgent('codex', 'Codex') }, installerRuntime: { npmAvailable: true } });
      if (url.endsWith('/api/agents/save') && opts.method === 'POST') {
        return new Promise((resolve) => { resolveSaveA = (data) => resolve(jsonResp(data)); });
      }
      if (url.endsWith('/api/agents/test') && opts.method === 'POST') {
        return new Promise((_, reject) => { rejectTestA = (err) => reject(err); });
      }
      if (url.endsWith('/api/relays')) return jsonResp({ ok: true, defaultRelayId: 'fixed', relays: [
        { id: 'fixed', configured: true, protocol: 'openai-responses', name: 'Restricted', model: 'fixed-model' },
        { id: 'shared', configured: true, protocol: 'auto', name: 'Shared', model: 'shared-model' },
      ] });
      if (url.endsWith('/api/relays/shared/apply')) {
        submittedBinding = JSON.parse(opts.body);
        return jsonResp({ ok: true, applied: [], skipped: [{ agent: 'claude', reason: '限制已变化' }] });
      }
      if (url.endsWith('/api/status')) return jsonResp({ ok: true, running: true, orcaPort: 1, uptimeSec: 1 });
      if (url.endsWith('/api/orca/update/status')) return jsonResp({ running: false, phase: 'idle' });
      if (url.endsWith('/api/settings')) return jsonResp({ pairingAddress: '', bindAddress: '', ghProxy: '', updateMirror: '', npmRegistry: '', env: {}, access: { tcpEnabled: false, tcpPort: 6769, sessionHours: 24, hasPassword: false }, paths: {} });
      return jsonResp({ ok: true });
    },
    window: { matchMedia: () => ({ matches: false, addEventListener() {} }), addEventListener: () => {}, scrollTo: () => {}, innerWidth: 1200, innerHeight: 800 },
  });

  vm.runInContext(appSource, ctx);
  const tick = () => new Promise((r) => setTimeout(r, 25));
  await tick();

  // Select claude (Agent A) and trigger Save + Test
  await makeEl('agentsList').dispatch('click', { target: { closest: () => ({ dataset: { agent: 'claude' }, setAttribute() {} }) }, detail: 1 });
  await tick();
  const pSave = makeEl('drawerSaveBtn').onclick();
  const pTest = makeEl('drawerTestBtn').onclick();
  await tick();
  assert.equal(makeEl('drawerSaveBtn').disabled, true);
  assert.equal(makeEl('drawerSaveBtn').textContent, '保存中…');
  assert.equal(makeEl('drawerTestBtn').disabled, true);
  assert.equal(makeEl('drawerTestBtn').textContent, '测试中…');

  // Switch to codex (Agent B) -> BOTH Save & Test MUST be enabled with original labels
  await makeEl('agentsList').dispatch('click', { target: { closest: () => ({ dataset: { agent: 'codex' }, setAttribute() {} }) }, detail: 1 });
  await tick();
  assert.equal(makeEl('drawerSaveBtn').disabled, false, 'Agent B save button must be enabled');
  assert.equal(makeEl('drawerSaveBtn').textContent, '保存配置');
  assert.equal(makeEl('drawerSaveBtn').getAttribute('aria-busy'), 'false');
  assert.equal(makeEl('drawerTestBtn').disabled, false, 'Agent B test button must be enabled');
  assert.equal(makeEl('drawerTestBtn').textContent, '测试运行');
  assert.equal(makeEl('drawerTestBtn').getAttribute('aria-busy'), 'false');

  // Finish Agent A save (success) and test (failure) while viewing Agent B
  resolveSaveA({ ok: true, msg: '已保存' });
  rejectTestA(new Error('network fail'));
  await Promise.all([pSave, pTest]);
  await tick();
  assert.equal(makeEl('drawerSaveBtn').disabled, false, 'Agent B save button must stay enabled after Agent A finishes');
  assert.equal(makeEl('drawerSaveBtn').textContent, '保存配置');
  assert.equal(makeEl('drawerTestBtn').disabled, false, 'Agent B test button must stay enabled after Agent A fails');
  assert.equal(makeEl('drawerTestBtn').textContent, '测试运行');

  // Switch back to claude (Agent A) -> BOTH Save & Test MUST be restored (NOT permanently disabled!)
  await makeEl('agentsList').dispatch('click', { target: { closest: () => ({ dataset: { agent: 'claude' }, setAttribute() {} }) }, detail: 1 });
  await tick();
  assert.equal(makeEl('drawerSaveBtn').disabled, false, 'Agent A save button must be restored after completion');
  assert.equal(makeEl('drawerSaveBtn').textContent, '保存配置');
  assert.equal(makeEl('drawerSaveBtn').getAttribute('aria-busy'), 'false');
  assert.equal(makeEl('drawerTestBtn').disabled, false, 'Agent A test button must be restored after failure');
  assert.equal(makeEl('drawerTestBtn').textContent, '测试运行');
  assert.equal(makeEl('drawerTestBtn').getAttribute('aria-busy'), 'false');

  await t.test('drawer blocks incompatible site, preserves explicit protocol on model pick and retains skipped drafts', async () => {
    const protocol = makeEl('drawerProtocolSelect');
    const station = makeEl('drawerRelaySelect');
    const models = makeEl('drawerSourceModel');
    const apply = makeEl('drawerApplyTemplateBtn');
    assert.equal(station.value, 'fixed');
    assert.equal(apply.disabled, true);
    assert.equal(makeEl('drawerTestModelBtn').disabled, true);
    assert.match(makeEl('drawerProtocolHint').textContent, /Responses.*Messages.*不转换/);
    assert.doesNotMatch(protocol.innerHTML, /openai-responses/);
    assert.doesNotMatch(models.innerHTML, /fixed-model/);
    assert.match(models.innerHTML, /shared-model/);
    station.value = 'shared';
    await station.dispatch('change');
    assert.equal(apply.disabled, false);
    assert.match(makeEl('drawerProtocolHint').textContent, /尚未验证/);
    protocol.value = 'anthropic-messages';
    await protocol.dispatch('change');
    models.selectedOptions = [{ dataset: { relay: 'shared' }, value: 'shared-model' }];
    await models.dispatch('change');
    await apply.onclick();
    assert.equal(submittedBinding.protocol, 'anthropic-messages');
    assert.equal(makeEl('drawerModelOverride').value, 'shared-model');
    assert.match(makeEl('modelMsg').textContent, /限制已变化/);
    protocol.value = 'auto';
    await protocol.dispatch('change');
    await apply.onclick();
    assert.equal(submittedBinding.protocol, 'auto');
  });

  for (const id of vmTimers) clearTimeout(id);
  vmTimers.clear();
});

test('exit-0 probe output with credentialed proxy URL never leaks into version or /api/agents JSON', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-exit0-ver-leak-'));
  const pkgvar = path.join(tmp, 'pkgvar');
  const trimDir = path.join(tmp, 'trim');
  const binDir = path.join(tmp, 'bin');
  const sock = path.join(tmp, 'console.sock');
  fs.mkdirSync(pkgvar, { recursive: true });
  fs.mkdirSync(trimDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const longPass = 'exit0secretpass' + 'Z'.repeat(400);
  const managedClaudeDir = path.join(pkgvar, 'managed-agents', 'claude');
  const claudeBin = path.join(managedClaudeDir, 'node_modules', '.bin', 'claude');
  fs.mkdirSync(path.dirname(claudeBin), { recursive: true });
  fs.writeFileSync(claudeBin, `#!/bin/sh\necho "http://alice:${longPass}@proxy.example.com:8080 NPM_TOKEN=npm_exit0token99999"\nexit 0\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(managedClaudeDir, MANAGED_META_FILE), JSON.stringify({ managed: true, agentId: 'claude', package: '@anthropic-ai/claude-code', binName: 'claude' }));

  // Unit-level probeBinary check on exit 0
  const p = await probeBinary(claudeBin, binDir);
  assert.equal(p.ok, true);
  assert.equal(p.version, '');
  const probeSerialized = JSON.stringify(p);
  assert.ok(!probeSerialized.includes('exit0secretpass'), 'probeBinary result must not contain password');
  assert.ok(!probeSerialized.includes('npm_exit0token99999'), 'probeBinary result must not contain NPM_TOKEN');
  assert.equal(assessProbeOutput(p.output).ok, false, 'assessProbeOutput must still reject redacted/credential exit-0 output');

  // Real server.mjs GET /api/agents and POST /api/agents/rescan integration test
  const env = {
    PATH: `${binDir}:/usr/bin:/bin`,
    TRIM_PKGVAR: pkgvar,
    TRIM_APPDEST: trimDir,
    TRIM_USERNAME: 'orca-test',
    CONSOLE_SOCK: sock,
    ORCA_NO_AUTOSTART: '1',
  };
  const srv = spawn(process.execPath, [serverScript], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const admin = { 'X-Trim-IsAdmin': 'true' };
  try {
    await waitForSocket(sock);
    const getRes = await reqUnix(sock, 'GET', '/app/orca-console/api/agents', { headers: admin });
    assert.equal(getRes.status, 200);
    const getRaw = JSON.stringify(getRes.json);
    assert.ok(!getRaw.includes('exit0secretpass'), 'GET /api/agents must not leak password');
    assert.ok(!getRaw.includes('npm_exit0token99999'), 'GET /api/agents must not leak NPM_TOKEN');
    const fakeCand = (getRes.json.agents?.claude?.candidates || []).find((c) => c.path === claudeBin);
    assert.ok(fakeCand, 'fake claude candidate should be discovered');
    assert.equal(fakeCand.version, '', 'non-semver exit-0 output must yield empty candidate version');

    const rescanRes = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/rescan', { headers: admin });
    assert.equal(rescanRes.status, 200);
    const rescanRaw = JSON.stringify(rescanRes.json);
    assert.ok(!rescanRaw.includes('exit0secretpass'), 'POST /api/agents/rescan must not leak password');
    assert.ok(!rescanRaw.includes('npm_exit0token99999'), 'POST /api/agents/rescan must not leak NPM_TOKEN');
    const fakeRescanCand = (rescanRes.json.agents?.claude?.candidates || []).find((c) => c.path === claudeBin);
    assert.ok(fakeRescanCand, 'fake claude candidate should be discovered on rescan');
    assert.equal(fakeRescanCand.version, '', 'rescan candidate version must remain empty');
  } finally {
    try { srv.kill('SIGTERM'); } catch {}
    await new Promise((r) => srv.once('close', r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('grok uninstall cleans home/.grok/bin while preserving auth.json and blocking symlink escapes', async () => {
  const mkGrokManaged = (managedRoot) => {
    const dir = path.join(managedRoot, 'grok');
    const bin = path.join(dir, 'node_modules', '.bin', 'grok');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '#!/bin/sh\necho "1.0.0"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(dir, '.orca-managed.json'), JSON.stringify({
      managed: true, version: '1.0.0', package: '@xai-official/grok', binName: 'grok',
    }));
  };

  // 1) Normal uninstall deletes home/.grok/bin and keeps home/.grok/auth.json
  const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-grok-un1-'));
  try {
    const managedRoot = path.join(tmp1, 'managed-agents');
    const homeDir = path.join(tmp1, 'home');
    const grokBinDir = path.join(homeDir, '.grok', 'bin');
    const grokAuth = path.join(homeDir, '.grok', 'auth.json');
    fs.mkdirSync(grokBinDir, { recursive: true });
    fs.writeFileSync(path.join(grokBinDir, 'grok'), 'native-binary', { mode: 0o755 });
    fs.writeFileSync(grokAuth, '{"token":"keep-me"}');
    mkGrokManaged(managedRoot);

    const mgr = createInstallerManager({ managedRoot, homeDir });
    const res = await mgr.execute({ agentId: 'grok', action: 'uninstall' });
    assert.equal(res.ok, true, res.msg);
    assert.equal(fs.existsSync(path.join(managedRoot, 'grok')), false);
    assert.equal(fs.existsSync(grokBinDir), false, 'home/.grok/bin must be removed');
    assert.equal(fs.existsSync(grokAuth), true, 'home/.grok/auth.json must be preserved');
    assert.equal(fs.readFileSync(grokAuth, 'utf8'), '{"token":"keep-me"}');
  } finally {
    fs.rmSync(tmp1, { recursive: true, force: true });
  }

  // 2) Symlinked .grok/bin pointing outside must NOT be followed or deleted
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-grok-un2-'));
  try {
    const managedRoot = path.join(tmp2, 'managed-agents');
    const homeDir = path.join(tmp2, 'home');
    const outside = path.join(tmp2, 'outside-bin');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'sentinel.txt'), 'do-not-delete');
    fs.mkdirSync(path.join(homeDir, '.grok'), { recursive: true });
    fs.symlinkSync(outside, path.join(homeDir, '.grok', 'bin'));
    mkGrokManaged(managedRoot);

    const mgr = createInstallerManager({ managedRoot, homeDir });
    const res = await mgr.execute({ agentId: 'grok', action: 'uninstall' });
    assert.equal(res.ok, true, res.msg);
    assert.equal(fs.existsSync(path.join(outside, 'sentinel.txt')), true, 'outside symlink target must survive');
    assert.equal(fs.lstatSync(path.join(homeDir, '.grok', 'bin')).isSymbolicLink(), true);
  } finally {
    fs.rmSync(tmp2, { recursive: true, force: true });
  }

  // 3) Symlinked .grok pointing outside must NOT be followed or deleted
  const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-grok-un3-'));
  try {
    const managedRoot = path.join(tmp3, 'managed-agents');
    const homeDir = path.join(tmp3, 'home');
    const outside = path.join(tmp3, 'outside-grok');
    fs.mkdirSync(path.join(outside, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(outside, 'bin', 'keep'), 'do-not-delete');
    fs.mkdirSync(homeDir, { recursive: true });
    fs.symlinkSync(outside, path.join(homeDir, '.grok'));
    mkGrokManaged(managedRoot);

    const mgr = createInstallerManager({ managedRoot, homeDir });
    const res = await mgr.execute({ agentId: 'grok', action: 'uninstall' });
    assert.equal(res.ok, true, res.msg);
    assert.equal(fs.existsSync(path.join(outside, 'bin', 'keep')), true, 'outside .grok target must survive');
    assert.equal(fs.lstatSync(path.join(homeDir, '.grok')).isSymbolicLink(), true);
  } finally {
    fs.rmSync(tmp3, { recursive: true, force: true });
  }
});

test('Grok cleanup rejects symlink ancestors and external launchers without deleting unrelated files', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-grok-guard-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const root = path.join(temp, 'data');
  const homeDir = path.join(root, 'home');
  const bin = path.join(homeDir, '.grok/bin');
  fs.mkdirSync(bin, { recursive: true });
  const binary = path.join(bin, 'grok-1.0.122');
  fs.writeFileSync(binary, 'native', { mode: 0o755 });
  const mgr = createInstallerManager({ managedRoot: path.join(root, 'managed-agents'), homeDir });
  const view = () => mgr.buildAgentInstallerView({ agentId: 'grok' }).grokNativeBin;
  const cleanup = () => mgr.execute({ agentId: 'grok', action: 'cleanup-grok-bin' });
  assert.equal(view(), 'present');
  for (const dir of [root, homeDir, path.dirname(bin), bin]) {
    const moved = dir + '-outside';
    fs.renameSync(dir, moved);
    fs.symlinkSync(moved, dir);
    assert.equal(view(), 'blocked');
    assert.equal((await cleanup()).status, 409);
    assert.equal(fs.readFileSync(binary, 'utf8'), 'native');
    fs.unlinkSync(dir);
    fs.renameSync(moved, dir);
  }
  const outside = path.join(temp, 'grok-1.0.122');
  fs.writeFileSync(outside, 'outside', { mode: 0o755 });
  fs.symlinkSync(outside, path.join(bin, 'grok'));
  assert.equal((await cleanup()).status, 409);
  assert.ok(fs.existsSync(binary));
  fs.unlinkSync(path.join(bin, 'grok'));
  fs.symlinkSync(outside, path.join(bin, 'unrelated'));
  fs.writeFileSync(path.join(bin, 'preferences'), 'keep');
  assert.equal((await cleanup()).ok, true);
  assert.equal(fs.existsSync(binary), false);
  assert.equal(fs.readFileSync(path.join(bin, 'unrelated'), 'utf8'), 'outside');
  assert.equal(fs.readFileSync(path.join(bin, 'preferences'), 'utf8'), 'keep');
  assert.equal(view(), 'absent');
});

test('install, update and uninstall require a matching managed directory', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-ownership-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mgr = createInstallerManager({ managedRoot: root });
  const dir = path.join(root, 'claude');
  const sibling = path.join(root, 'codex');
  const marker = path.join(dir, MANAGED_META_FILE);
  const bin = path.join(dir, 'node_modules/.bin/claude');
  const keep = path.join(dir, 'keep');
  async function refused() {
    for (const action of ['install', 'update', 'uninstall']) {
      const r = await mgr.execute({ agentId: 'claude', action });
      assert.equal(r.code, 'NOT_MANAGED', action);
      assert.equal(fs.readFileSync(keep, 'utf8'), 'user');
    }
  }
  fs.mkdirSync(dir);
  fs.writeFileSync(keep, 'user');
  await refused();
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 });
  await refused();
  fs.writeFileSync(marker, JSON.stringify({ managed: true, agentId: 'codex' }));
  await refused();
  fs.writeFileSync(marker, JSON.stringify({ managed: true, version: '1.0.0' }));
  fs.renameSync(dir, sibling);
  fs.symlinkSync(sibling, dir);
  await refused();
  fs.unlinkSync(dir);
  fs.renameSync(sibling, dir);
  assert.equal((await mgr.execute({ agentId: 'claude', action: 'uninstall' })).ok, true);
  assert.equal(fs.existsSync(dir), false);
});
