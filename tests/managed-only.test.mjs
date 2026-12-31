import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import * as agentsMod from '../app/console/lib/agents.mjs';
import { INSTALL_CATALOG } from '../app/console/lib/installer.mjs';
import { migrateExternalAgentsToManagedOnly } from '../app/console/lib/settings.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const serverScript = path.join(rootDir, 'app/console/server.mjs');

function reqUnix(sock, method, reqPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined;
    const h = { ...headers };
    if (payload !== undefined) {
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({ socketPath: sock, method, path: reqPath, headers: h }, (res) => {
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
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function waitForSocket(sock, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(sock)) {
      try {
        await reqUnix(sock, 'GET', '/app/orca-console/api/auth/me');
        return;
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`socket not ready: ${sock}`);
}

function makeMockNpm(dir) {
  const npmBin = path.join(dir, 'npm');
  fs.writeFileSync(npmBin, `#!/bin/sh
PREFIX=""
PKG=""
for arg in "$@"; do
  if [ "$PREV" = "--prefix" ]; then
    PREFIX="$arg"
  fi
  PREV="$arg"
  case "$arg" in
    @*|claude|cline|command-code) PKG="$arg" ;;
  esac
done
if [ "$1" = "--version" ]; then echo "10.9.0"; exit 0; fi
if [ "$1" = "install" ]; then
  BIN_DIR="$PREFIX/node_modules/.bin"
  mkdir -p "$BIN_DIR" "$PREFIX/node_modules/@anthropic-ai/claude-code"
  printf '{"name":"@anthropic-ai/claude-code","version":"2.1.0"}\n' > "$PREFIX/node_modules/@anthropic-ai/claude-code/package.json"
  cat > "$BIN_DIR/claude" <<'EOF'
#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.0"; exit 0; fi
echo "mock-claude"
EOF
  chmod +x "$BIN_DIR/claude"
  exit 0
fi
exit 1
`, { mode: 0o755 });
  const nodeBin = path.join(dir, 'node');
  fs.writeFileSync(nodeBin, '#!/bin/sh\necho "v22.20.0"\n', { mode: 0o755 });
  return npmBin;
}

test('agents module removes host scanning exports and never scans @appdata/@appcenter/PATH', async () => {
  for (const removed of ['importLoginState', 'scanVolumes', 'scanPathDirs', 'probeKnown', 'deriveHome']) {
    assert.equal(agentsMod[removed], undefined, `${removed} must be removed`);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-no-scan-'));
  const fakePathDir = path.join(tmp, 'path-bin');
  const fakeClaude = path.join(fakePathDir, 'claude');
  fs.mkdirSync(fakePathDir, { recursive: true });
  fs.writeFileSync(fakeClaude, '#!/bin/sh\necho "9.9.9"\n', { mode: 0o755 });
  const prevPath = process.env.PATH;
  process.env.PATH = `${fakePathDir}:${prevPath || ''}`;
  try {
    const res = await agentsMod.detectAll(tmp, { agents: { claude: { path: fakeClaude } } }, true, {}, tmp);
    const claude = res.find((r) => r.agent.id === 'claude');
    assert.deepEqual(claude.candidates, []);
    assert.deepEqual(claude.unreadable, []);
  } finally {
    process.env.PATH = prevPath;
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const agentsSrc = fs.readFileSync(path.join(rootDir, 'app/console/lib/agents.mjs'), 'utf8');
  assert.ok(!agentsSrc.includes('KNOWN_PROBES'));
  assert.ok(!agentsSrc.includes('APP_NAME_HINTS'));
  assert.ok(!agentsSrc.includes('scanVolumes('));
  assert.ok(!agentsSrc.includes('scanPathDirs('));
  const serverSrc = fs.readFileSync(serverScript, 'utf8');
  assert.ok(!serverSrc.includes('trim_open_gateway_apiscope.socket'));
  assert.ok(!serverSrc.includes('process.env.TRIM_API_TOKEN'));
  assert.ok(!serverSrc.includes("'/api/browse'"));
  assert.ok(!serverSrc.includes("'/api/agents/import-login'"));
});

test('INSTALL_CATALOG has 23 supported (20 npm + 3 verified archive) agents and 5 unsupported agents', () => {
  const entries = Object.entries(INSTALL_CATALOG);
  assert.equal(entries.length, 28);
  const supported = entries.filter(([, s]) => s.supported);
  const unsupported = entries.filter(([, s]) => !s.supported);
  assert.equal(supported.length, 23);
  assert.equal(unsupported.length, 5);
  assert.equal(supported.filter(([, s]) => s.method === 'npm').length, 20);
  assert.equal(supported.filter(([, s]) => s.method === 'github-release').length, 2);
  assert.equal(supported.filter(([, s]) => s.method === 'pinned-tarball').length, 1);
  assert.deepEqual(
    supported.filter(([, s]) => s.method === 'npm' && s.ignoreScripts === false).map(([id]) => id).sort(),
    ['amp', 'claude', 'opencode'],
  );
});

test('migrateExternalAgentsToManagedOnly backs up settings (0600), disables external shim, and preserves relay fields', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-mig-unit-'));
  try {
    const extDir = path.join(tmp, 'external-harness');
    const extBin = path.join(extDir, 'dsh');
    fs.mkdirSync(extDir, { recursive: true });
    fs.writeFileSync(extBin, '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
    const cfgFile = path.join(tmp, 'settings.json');
    const backupFile = path.join(tmp, 'settings.json.pre-managed.bak');
    const original = {
      agents: {
        dsh: {
          enabled: true,
          path: extBin,
          source: 'auto',
          homeMode: 'reuse',
          reuseHome: extDir,
          authMode: 'relay',
          relayId: 'r1',
          relayProtocol: 'openai-chat',
          relayModel: 'deepseek-chat',
          env: { CUSTOM_ENV: 'keep' },
        },
        codex: {
          enabled: true,
          path: path.join(tmp, 'managed/codex/node_modules/.bin/codex'),
          source: 'managed',
          homeMode: 'reuse',
          reuseHome: '/vol1/@appdata/other',
          env: {},
        },
      },
    };
    const origText = JSON.stringify(original, null, 2);
    fs.writeFileSync(cfgFile, origText, { mode: 0o600 });
    const removed = [];
    const cfg = JSON.parse(origText);
    const res = migrateExternalAgentsToManagedOnly({
      cfg,
      cfgFile,
      backupFile,
      isManaged: (p) => p.startsWith(path.join(tmp, 'managed') + path.sep),
      onExternalAgent: (id) => removed.push(id),
    });
    assert.equal(res.migrated, true);
    assert.deepEqual(res.agents.sort(), ['codex', 'dsh']);
    assert.deepEqual(removed, ['dsh']);
    assert.equal(fs.existsSync(backupFile), true);
    assert.equal(fs.statSync(backupFile).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(backupFile, 'utf8'), origText);
    // External directory MUST remain untouched
    assert.equal(fs.existsSync(extBin), true);

    assert.equal(cfg.agents.dsh.legacyExternal, true);
    assert.equal(cfg.agents.dsh.legacyExternalPath, extBin);
    assert.equal(cfg.agents.dsh.path, '');
    assert.equal(cfg.agents.dsh.homeMode, 'isolated');
    assert.equal(cfg.agents.dsh.reuseHome, undefined);
    assert.equal(cfg.agents.dsh.relayId, 'r1');
    assert.equal(cfg.agents.dsh.relayModel, 'deepseek-chat');
    assert.equal(cfg.agents.dsh.relayProtocol, 'openai-chat');
    assert.equal(cfg.agents.dsh.authMode, 'relay');
    assert.deepEqual(cfg.agents.dsh.env, { CUSTOM_ENV: 'keep' });

    // Managed codex only had reuseHome cleared, not marked legacyExternal
    assert.equal(cfg.agents.codex.legacyExternal, undefined);
    assert.equal(cfg.agents.codex.homeMode, 'isolated');
    assert.equal(cfg.agents.codex.reuseHome, undefined);
    assert.ok(cfg.agents.codex.path.includes('/managed/codex/'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('server enforces managed-only save, migrates legacyExternal on boot, preserves relay/model on install, and keeps prev.nodeDir', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-managed-srv-'));
  const pkgvar = path.join(tmp, 'var');
  const appdest = path.join(tmp, 'app');
  const mockNpmDir = path.join(tmp, 'mock-npm');
  const extDir = path.join(tmp, 'ext-app');
  const extClaude = path.join(extDir, 'claude');
  const sock = path.join(appdest, 'app.sock');
  fs.mkdirSync(pkgvar, { recursive: true });
  fs.mkdirSync(appdest, { recursive: true });
  fs.mkdirSync(mockNpmDir, { recursive: true });
  fs.mkdirSync(extDir, { recursive: true });
  fs.mkdirSync(path.join(pkgvar, 'bin'), { recursive: true });
  fs.writeFileSync(extClaude, '#!/bin/sh\necho "1.0.0"\n', { mode: 0o755 });
  const mockNpm = makeMockNpm(mockNpmDir);

  // Seed legacy external shim + settings.json pointing to external claude with relay binding
  const oldShim = path.join(pkgvar, 'bin', 'claude');
  fs.writeFileSync(oldShim, '#!/bin/sh\nexec /old/claude "$@"\n', { mode: 0o700 });
  const seed = {
    relays: [{
      id: 'my-relay', name: 'My Relay', baseUrl: 'http://127.0.0.1:9',
      apiKey: 'sk-keep', auth: 'bearer', protocol: 'anthropic-messages', model: 'claude-keep', models: [{ id: 'claude-keep', rawId: 'claude-keep', name: 'claude-keep' }],
    }],
    defaultRelayId: 'my-relay',
    agents: {
      claude: {
        enabled: true,
        path: extClaude,
        source: 'auto',
        homeMode: 'reuse',
        reuseHome: extDir,
        authMode: 'relay',
        relayId: 'my-relay',
        relayProtocol: 'anthropic-messages',
        relayModel: 'claude-keep',
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', CUSTOM_KEEP: 'yes' },
      },
    },
  };
  fs.writeFileSync(path.join(pkgvar, 'settings.json'), JSON.stringify(seed, null, 2), { mode: 0o600 });

  const srv = spawn(process.execPath, [serverScript], {
    env: {
      PATH: `${mockNpmDir}:/usr/bin:/bin`,
      TRIM_PKGVAR: pkgvar,
      TRIM_APPDEST: appdest,
      CONSOLE_SOCK: sock,
      ORCA_NO_AUTOSTART: '1',
      ORCA_INSTALLER_NPM_BIN: mockNpm,
      ORCA_INSTALL_MIN_FREE_BYTES: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const admin = { 'X-Trim-IsAdmin': 'true' };
  try {
    await waitForSocket(sock);

    // 1) Startup migrated legacy external claude, backed up settings, removed old shim, preserved external dir
    const bak = path.join(pkgvar, 'settings.json.pre-managed.bak');
    assert.equal(fs.existsSync(bak), true);
    assert.equal(fs.statSync(bak).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(oldShim), false, 'old external shim must be removed on boot');
    assert.equal(fs.existsSync(extClaude), true, 'external file must never be deleted');

    const before = await reqUnix(sock, 'GET', '/app/orca-console/api/agents', { headers: admin });
    assert.equal(before.status, 200);
    assert.equal(before.json.agents.claude.configured.legacyExternal, true);
    assert.equal(before.json.agents.claude.configured.legacyExternalPath, extClaude);
    assert.equal(before.json.agents.claude.configured.homeMode, 'isolated');
    assert.equal(before.json.agents.claude.configured.reuseHome, undefined);
    assert.equal(before.json.agents.claude.unreadable, undefined);
    assert.equal(before.json.agents.claude.relayId, 'my-relay');
    assert.equal(before.json.agents.claude.relayModel, 'claude-keep');

    // 2) Reject reuseHome and external paths on /api/agents/save
    const rejReuse = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'claude', path: '', enabled: false, homeMode: 'reuse' },
    });
    assert.equal(rejReuse.status, 400);
    const rejExt = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: { agent: 'claude', path: extClaude, enabled: true, env: {} },
    });
    assert.equal(rejExt.status, 400);

    // 3) One-click install switches legacyExternal to managed AND keeps relay/model/env + records nodeDir
    const inst = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/install', {
      headers: admin,
      body: { agent: 'claude', action: 'install' },
    });
    assert.equal(inst.status, 202);
    let done = null;
    for (let i = 0; i < 60; i++) {
      const tr = await reqUnix(sock, 'GET', `/app/orca-console/api/agents/install/tasks?taskId=${encodeURIComponent(inst.json.task.id)}`, { headers: admin });
      const t = tr.json.tasks[0];
      if (t && ['succeeded', 'failed', 'cancelled'].includes(t.status)) { done = t; break; }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(done?.status, 'succeeded', JSON.stringify(done));
    const afterSettings = JSON.parse(fs.readFileSync(path.join(pkgvar, 'settings.json'), 'utf8'));
    assert.equal(afterSettings.agents.claude.source, 'managed');
    assert.equal(afterSettings.agents.claude.legacyExternal, undefined);
    assert.equal(afterSettings.agents.claude.legacyExternalPath, undefined);
    assert.equal(afterSettings.agents.claude.relayId, 'my-relay');
    assert.equal(afterSettings.agents.claude.relayModel, 'claude-keep');
    assert.equal(afterSettings.agents.claude.env.CUSTOM_KEEP, 'yes');
    assert.equal(afterSettings.agents.claude.nodeDir, mockNpmDir);

    // 4) Re-saving managed agent via /api/agents/save preserves prev.nodeDir
    const saveRes = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/save', {
      headers: admin,
      body: {
        agent: 'claude',
        path: afterSettings.agents.claude.path,
        enabled: true,
        authMode: 'relay',
        env: { ...afterSettings.agents.claude.env, EXTRA_FLAG: '1' },
      },
    });
    assert.equal(saveRes.status, 200);
    const savedAgain = JSON.parse(fs.readFileSync(path.join(pkgvar, 'settings.json'), 'utf8'));
    assert.equal(savedAgain.agents.claude.nodeDir, mockNpmDir, 'save must preserve prev.nodeDir');
    assert.equal(savedAgain.agents.claude.env.EXTRA_FLAG, '1');
  } finally {
    try { srv.kill('SIGTERM'); } catch {}
    await new Promise((r) => srv.once('close', r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cmd/uninstall_callback deletes managed-agents and settings.json.pre-managed.bak only on delete action', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-uninst-cb-'));
  try {
    const managedDir = path.join(tmp, 'managed-agents');
    const bakFile = path.join(tmp, 'settings.json.pre-managed.bak');
    fs.mkdirSync(path.join(managedDir, 'claude'), { recursive: true });
    fs.writeFileSync(path.join(managedDir, 'claude', 'keep'), '1');
    fs.writeFileSync(bakFile, '{}');
    const script = path.join(rootDir, 'cmd/uninstall_callback');

    execFileSync('bash', [script], { env: { ...process.env, TRIM_PKGVAR: tmp, wizard_data_action: 'keep' } });
    assert.equal(fs.existsSync(managedDir), true);
    assert.equal(fs.existsSync(bakFile), true);

    execFileSync('bash', [script], { env: { ...process.env, TRIM_PKGVAR: tmp, wizard_data_action: 'delete' } });
    assert.equal(fs.existsSync(managedDir), false);
    assert.equal(fs.existsSync(bakFile), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
