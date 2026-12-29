import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  REGISTRY,
  AGENT_BY_ID,
  shQuote,
  isSameFilePath,
  detectAgent,
  probeBinary,
  parseToolVersion,
  safeBasePath,
  writeShim,
  shimPath,
  hasValidAuthFile,
} from '../app/console/lib/agents.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-agents-test-'));

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('shQuote safely quotes spaces, single quotes, and shell metacharacters', () => {
  assert.equal(shQuote("/vol1/my app/it's $(id)"), "'/vol1/my app/it'\\''s $(id)'");
});

test('isSameFilePath detects normalized paths and symlinks', () => {
  const real = path.join(tmpDir, 'claude');
  const link = path.join(tmpDir, 'claude-link');
  fs.writeFileSync(real, '#!/bin/sh\necho ok\n', { mode: 0o700 });
  fs.symlinkSync(real, link);

  assert.equal(isSameFilePath(real, path.join(tmpDir, '.', 'claude')), true);
  assert.equal(isSameFilePath(real, link), true);
  assert.equal(isSameFilePath(real, path.join(tmpDir, 'other')), false);
});

test('probeBinary does not falsely succeed on non-zero exit containing version digits', async () => {
  const badBin = path.join(tmpDir, 'bad-cli');
  const goodBin = path.join(tmpDir, 'good-cli');
  fs.writeFileSync(badBin, '#!/bin/sh\necho "Error: requires node 20.10.0" >&2\nexit 1\n', { mode: 0o700 });
  fs.writeFileSync(goodBin, '#!/bin/sh\necho "good-cli 1.2.3"\nexit 0\n', { mode: 0o700 });

  const bad = await probeBinary(badBin, tmpDir);
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 1);

  const good = await probeBinary(goodBin, tmpDir);
  assert.equal(good.ok, true);
  assert.equal(good.version, '1.2.3');
});

test('only managed Grok and Kilo scans allow slow starts, and Grok reuses the installer HOME', async () => {
  const home = path.join(tmpDir, 'managed home');
  fs.mkdirSync(path.join(home, '.grok/bin'), { recursive: true });
  const preScanned = { vol: { found: [], unreadable: [] }, pth: [] };
  const managed = path.join(tmpDir, 'managed-cli');
  const manual = path.join(tmpDir, 'manual-cli');
  fs.writeFileSync(managed, '#!/bin/sh\nsleep 5.2\necho 1.2.3\n', { mode: 0o700 });
  fs.writeFileSync(manual, '#!/bin/sh\n[ ! -d "$HOME/.grok/bin" ] || exit 1\nsleep 15\n', { mode: 0o700 });
  const grok = path.join(tmpDir, 'managed-grok');
  fs.writeFileSync(grok, '#!/bin/sh\n[ -d "$HOME/.grok/bin" ] || exit 1\nsleep 5.2\necho 1.0.122\n', { mode: 0o700 });
  const [grokScan, kiloScan, droidScan] = await Promise.all([
    detectAgent(AGENT_BY_ID.grok, tmpDir, manual, preScanned, grok, home),
    detectAgent(AGENT_BY_ID.kilo, tmpDir, '', preScanned, managed, home),
    detectAgent(AGENT_BY_ID.droid, tmpDir, '', preScanned, manual, home),
  ]);
  assert.equal(grokScan.candidates.find((c) => c.source === 'managed').version, '1.0.122');
  assert.equal(kiloScan.candidates[0].version, '1.2.3');
  assert.match(grokScan.candidates.find((c) => c.source === 'manual').error, /--version 5 秒无响应/);
  assert.match(droidScan.candidates[0].error, /--version 5 秒无响应/);
});

test('writeShim writes executable 0700 wrapper with quoted values', () => {
  const binDir = path.join(tmpDir, 'bin');
  const agentsDir = path.join(tmpDir, 'agents');
  const target = path.join(tmpDir, 'fake-codex');
  fs.writeFileSync(target, '#!/bin/sh\necho 0.1.0\n', { mode: 0o700 });

  const wrapper = writeShim(
    AGENT_BY_ID.codex,
    { path: target, homeMode: 'isolated', env: { OPENAI_API_KEY: "sk-test'$(evil)" } },
    binDir,
    agentsDir,
  );
  assert.equal(wrapper, shimPath(binDir, AGENT_BY_ID.codex));
  assert.equal(fs.statSync(wrapper).mode & 0o777, 0o700);
  const content = fs.readFileSync(wrapper, 'utf8');
  assert.ok(content.includes("export OPENAI_API_KEY='sk-test'\\''$(evil)'"));
  assert.ok(REGISTRY.length >= 28);
});

test('parseToolVersion and probeBinary parse v-prefixed, prerelease, and noisy outputs accurately', async () => {
  assert.equal(parseToolVersion('v2.6.7'), '2.6.7');
  assert.equal(parseToolVersion('opencode v2.6.7'), '2.6.7');
  assert.equal(parseToolVersion('v24.24.0'), '24.24.0');
  assert.equal(parseToolVersion('2.0.0-beta.1'), '2.0.0-beta.1');
  assert.equal(parseToolVersion('node18.2 v24.1.0'), '24.1.0');
  assert.equal(parseToolVersion('tool version=v1.4.348+build.9\n'), '1.4.348+build.9');
  assert.equal(parseToolVersion(''), '');
  assert.equal(parseToolVersion('custom-binary'), '');
  assert.equal(parseToolVersion('http://alice:supersecretpass@proxy.example.com:8080'), '');
  assert.equal(parseToolVersion('NPM_TOKEN=npm_secretvalue123456'), '');

  const ocBin = path.join(tmpDir, 'fake-opencode');
  const noisyBin = path.join(tmpDir, 'fake-noisy');
  const plainBin = path.join(tmpDir, 'fake-plain');
  fs.writeFileSync(ocBin, '#!/bin/sh\necho "opencode v2.6.7"\n', { mode: 0o700 });
  fs.writeFileSync(noisyBin, '#!/bin/sh\necho "node18.2 v24.1.0"\n', { mode: 0o700 });
  fs.writeFileSync(plainBin, '#!/bin/sh\necho "custom-binary"\n', { mode: 0o700 });

  assert.equal((await probeBinary(ocBin, tmpDir)).version, '2.6.7');
  assert.equal((await probeBinary(noisyBin, tmpDir)).version, '24.1.0');
  const plainProbe = await probeBinary(plainBin, tmpDir);
  assert.equal(plainProbe.ok, true);
  assert.equal(plainProbe.version, '');
});

test('parseToolVersion enforces MAX_VERSION_LEN=64, strips ANSI, rejects token-like prereleases and socks5 URLs', () => {
  const len64 = `1.2.3-${'a'.repeat(58)}`;
  const len65 = `1.2.3-${'a'.repeat(59)}`;
  assert.equal(len64.length, 64);
  assert.equal(len65.length, 65);
  assert.equal(parseToolVersion(len64), len64);
  assert.equal(parseToolVersion(len65), '');

  assert.equal(parseToolVersion('\x1b[32mv2.3.4-rc.1\x1b[0m\n'), '2.3.4-rc.1');
  assert.equal(parseToolVersion('tool \x1b[1;36mv1.0.5\x1b[0m (linux)'), '1.0.5');

  assert.equal(parseToolVersion('1.2.3-ghp_1234567890abcdef'), '');
  assert.equal(parseToolVersion('tool v1.2.3-ghp_1234567890abcdef (linux)'), '');
  assert.equal(parseToolVersion('1.2.3-ghp_short'), '');
  assert.equal(parseToolVersion('1.2.3-sk-1234567890abcdef'), '');
  assert.equal(parseToolVersion('1.2.3-npm_12345678'), '');
  assert.equal(parseToolVersion('1.2.3-github_pat_1234567890abcdef'), '');
  assert.equal(parseToolVersion('socks5://alice:supersecretpass@proxy.example.com:1080'), '');
  assert.equal(parseToolVersion('line one without version\nline two still no semver\n'), '');
});

test('probeBinary handles exit-0 >16KB truncated URLs, multiline no-version, ANSI, and trailing opaque output', async () => {
  const hugeUrlBin = path.join(tmpDir, 'exit0-huge-url');
  const hugeSocksBin = path.join(tmpDir, 'exit0-huge-socks');
  const multiNoVerBin = path.join(tmpDir, 'exit0-multi-nover');
  const opaqueTailBin = path.join(tmpDir, 'exit0-opaque-tail');
  const ansiFirstLineBin = path.join(tmpDir, 'exit0-ansi-first-line');
  const ansiBin = path.join(tmpDir, 'exit0-ansi');

  const secret = 'exit0hugepass' + 'A'.repeat(17000);
  fs.writeFileSync(hugeUrlBin, `#!/bin/sh\nprintf 'http://bob:${secret}@proxy.example.com:8080\\n'\nexit 0\n`, { mode: 0o700 });
  fs.writeFileSync(hugeSocksBin, `#!/bin/sh\nprintf 'socks5://carol:${secret}@proxy.example.com:1080\\n'\nexit 0\n`, { mode: 0o700 });
  fs.writeFileSync(multiNoVerBin, '#!/bin/sh\nprintf "Welcome to Tool\\nNo version info here\\nBuild date: today\\n"\nexit 0\n', { mode: 0o700 });
  fs.writeFileSync(opaqueTailBin, `#!/bin/sh\nprintf 'mycli 1.2.3\\n%s\\n' "$(printf 'x%.0s' $(seq 1 4200))"\nexit 0\n`, { mode: 0o700 });
  fs.writeFileSync(ansiFirstLineBin, `#!/bin/sh\nprintf '\\033[2K\\nmycli 1.2.3\\n%s\\n' "$(printf 'x%.0s' $(seq 1 4200))"\nexit 0\n`, { mode: 0o700 });
  fs.writeFileSync(ansiBin, '#!/bin/sh\nprintf "\\033[32mv2.3.4\\033[0m\\n"\nexit 0\n', { mode: 0o700 });

  for (const bin of [hugeUrlBin, hugeSocksBin]) {
    const p = await probeBinary(bin, tmpDir);
    assert.equal(p.ok, true);
    assert.equal(p.version, '');
    assert.ok(!JSON.stringify(p).includes('exit0hugepass'), 'must not leak truncated password');
    assert.ok(p.output.includes('已截断可能含凭据的超长输出'));
  }

  const noVer = await probeBinary(multiNoVerBin, tmpDir);
  assert.equal(noVer.ok, true);
  assert.equal(noVer.version, '');

  const opaque = await probeBinary(opaqueTailBin, tmpDir);
  assert.equal(opaque.ok, true);
  assert.equal(opaque.version, '1.2.3');
  assert.ok(opaque.output.includes('已截断可能含凭据的超长输出'));

  const ansiFirst = await probeBinary(ansiFirstLineBin, tmpDir);
  assert.equal(ansiFirst.ok, true);
  assert.equal(ansiFirst.version, '1.2.3');
  assert.ok(ansiFirst.output.includes('已截断可能含凭据的超长输出'));

  const ansi = await probeBinary(ansiBin, tmpDir);
  assert.equal(ansi.ok, true);
  assert.equal(ansi.version, '2.3.4');
});


test('hasValidAuthFile ignores empty, directory, and empty-object auth files', () => {
  const dir = fs.mkdtempSync(path.join(tmpDir, 'auth-check-'));
  const empty = path.join(dir, 'empty.json');
  const braces = path.join(dir, 'braces.json');
  const valid = path.join(dir, 'valid.json');
  const dirPath = path.join(dir, 'as-dir');
  fs.mkdirSync(dirPath);
  fs.writeFileSync(empty, '   \n');
  fs.writeFileSync(braces, '{}');
  fs.writeFileSync(valid, JSON.stringify({ token: 'x' }));
  assert.equal(hasValidAuthFile(empty), false);
  assert.equal(hasValidAuthFile(braces), false);
  assert.equal(hasValidAuthFile(dirPath), false);
  assert.equal(hasValidAuthFile(valid), true);
});

test('writeShim envDefaults only applies when env var is unset and preserves parent values', () => {
  const binDir = path.join(tmpDir, 'bin-defaults');
  const agentsDir = path.join(tmpDir, 'agents-defaults');
  const outFile = path.join(tmpDir, 'shim-defaults-env.txt');
  const target = path.join(tmpDir, 'dump-env.sh');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.writeFileSync(target, `#!/bin/sh\nprintf '%s|%s|%s' "$HOME" "$CODEX_HOME" "$CLAUDE_CONFIG_DIR" > '${outFile}'\n`, { mode: 0o700 });
  const agent = AGENT_BY_ID.claude;
  const shim = writeShim(agent, {
    path: target,
    homeMode: 'isolated',
    env: {},
    envDefaults: {
      HOME: '/default/home',
      CODEX_HOME: '/default/codex',
      CLAUDE_CONFIG_DIR: '/default/claude',
    },
  }, binDir, agentsDir);
  const content = fs.readFileSync(shim, 'utf8');
  assert.ok(content.includes('if [ -z "${HOME:-}" ]; then export HOME=\'/default/home\'; fi'));
  assert.ok(content.includes('if [ -z "${CODEX_HOME:-}" ]; then export CODEX_HOME=\'/default/codex\'; fi'));

  // 父进程已设置的值必须保留（Orca 多托管账户隔离）
  execFileSync(shim, [], { env: { HOME: '/parent/home', CODEX_HOME: '/parent/codex', CLAUDE_CONFIG_DIR: '/parent/claude', PATH: '/usr/bin:/bin' } });
  assert.equal(fs.readFileSync(outFile, 'utf8'), '/parent/home|/parent/codex|/parent/claude');

  // 未设置时回退到默认值
  execFileSync(shim, [], { env: { PATH: '/usr/bin:/bin' } });
  assert.equal(fs.readFileSync(outFile, 'utf8'), '/default/home|/default/codex|/default/claude');

  // 含单引号 ' 与右花括号 } 的路径在 /bin/sh 与 /bin/bash 下都必须安全（UNSET 与 SET 均不报错、不污染变量）
  const trickyHome = "/vol1/it's/{dir}";
  const trickyCodex = "/vol1/a}b'c/.codex";
  const trickyClaude = "/vol1/x'y}z/.claude";
  const trickyShim = writeShim(agent, {
    path: target,
    homeMode: 'isolated',
    env: {},
    envDefaults: { HOME: trickyHome, CODEX_HOME: trickyCodex, CLAUDE_CONFIG_DIR: trickyClaude },
  }, binDir, agentsDir);
  for (const shell of ['/bin/sh', '/bin/bash']) {
    execFileSync(shell, [trickyShim], { env: { PATH: '/usr/bin:/bin' } });
    assert.equal(fs.readFileSync(outFile, 'utf8'), `${trickyHome}|${trickyCodex}|${trickyClaude}`, `${shell} unset`);
    execFileSync(shell, [trickyShim], { env: { HOME: '/p/h', CODEX_HOME: '/p/c', CLAUDE_CONFIG_DIR: '/p/cl', PATH: '/usr/bin:/bin' } });
    assert.equal(fs.readFileSync(outFile, 'utf8'), '/p/h|/p/c|/p/cl', `${shell} set`);
  }
});

test('writeShim and safeBasePath include valid non-standard Node dirs and filter invalid entries', () => {
  const binDir = path.join(tmpDir, 'node-path-bin');
  const agentsDir = path.join(tmpDir, 'node-path-agents');
  const customNodeDir = path.join(tmpDir, 'custom-node-bin');
  const fakeAgent = path.join(tmpDir, 'node-dependent-agent');
  const marker = path.join(tmpDir, 'resolved-node.txt');
  fs.mkdirSync(customNodeDir, { recursive: true });

  const fakeNode = path.join(customNodeDir, 'node');
  fs.writeFileSync(fakeNode, '#!/bin/sh\necho "custom-node-ok"\n', { mode: 0o755 });
  fs.writeFileSync(fakeAgent, `#!/bin/sh\nnode --version > ${shQuote(marker)}\n`, { mode: 0o755 });

  const badDirs = [
    '',
    'relative/node/bin',
    '/tmp/bad\0dir',
    '/tmp/bad\ndir',
    '/tmp/bad\rdir',
    '/tmp/bad:dir',
    path.join(tmpDir, 'does-not-exist-dir'),
  ];

  // safeBasePath preserves existing system order and appends valid extra dir while filtering bad ones
  const baseParts = safeBasePath(binDir, [customNodeDir, ...badDirs]).split(':');
  assert.equal(baseParts[0], binDir);
  assert.equal(baseParts[1], '/usr/local/sbin');
  assert.equal(baseParts[2], '/usr/local/bin');
  assert.ok(baseParts.includes(customNodeDir));
  for (const bad of badDirs) {
    if (bad) assert.ok(!baseParts.includes(bad), `safeBasePath must filter ${JSON.stringify(bad)}`);
  }

  // writeShim includes customNodeDir first in PATH and rejects invalid entries
  const shim = writeShim(
    AGENT_BY_ID.dsh,
    { path: fakeAgent, homeMode: 'isolated', env: {} },
    binDir,
    agentsDir,
    { extraNodeDirs: [customNodeDir, ...badDirs] },
  );
  const content = fs.readFileSync(shim, 'utf8');
  assert.ok(content.includes(customNodeDir), 'shim PATH should include valid non-standard Node dir');
  assert.ok(!content.includes('relative/node/bin'));
  assert.ok(!content.includes('/tmp/bad'));
  assert.ok(!content.includes('does-not-exist-dir'));

  // Executing shim with minimal PATH resolves fake node from customNodeDir
  execFileSync(shim, [], { env: { PATH: '/usr/bin:/bin' } });
  assert.equal(fs.readFileSync(marker, 'utf8').trim(), 'custom-node-ok');
});
