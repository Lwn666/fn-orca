import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const reinstallScript = path.resolve(__dirname, '..', 'scripts', 'reinstall.sh');

function makeFixture(manifestBody, { createBakOnCp = false, fpkName = 'Orca.fpk', failRestoreCp = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-reinstall-test-'));
  const srcDir = path.join(root, 'fpk');
  const binDir = path.join(root, 'bin');
  const varDir = path.join(root, 'pkgvar');
  const callLog = path.join(root, 'calls.log');

  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(varDir, { recursive: true });
  fs.writeFileSync(path.join(varDir, 'sentinel.txt'), 'keep-me\n');
  fs.writeFileSync(path.join(srcDir, fpkName), 'fake-fpk\n');
  fs.writeFileSync(path.join(srcDir, 'manifest'), manifestBody);

  const writeMock = (name, body = '') => {
    const p = path.join(binDir, name);
    fs.writeFileSync(p, `#!/bin/bash\nprintf '%s %s\\n' '${name}' "$*" >> "${callLog}"\n${body}\n`, { mode: 0o755 });
  };

  writeMock('appcenter-cli', 'exit 0');
  writeMock('rm', 'exit 0');
  writeMock('chown', 'exit 0');
  writeMock('chmod', 'exit 0');
  if (failRestoreCp) {
    writeMock('cp', `src="\${@: -2:1}"\ndst="\${@: -1}"\ncase "$src" in\n  *.reinstall-backup.*) exit 1 ;;\nesac\nif [ ! -e "$dst" ]; then mkdir -p -- "$dst"; fi\nexit 0`);
  } else if (createBakOnCp) {
    writeMock('cp', `dst="\${@: -1}"\nif [ ! -e "$dst" ]; then mkdir -p -- "$dst"; fi\nexit 0`);
  } else {
    writeMock('cp', 'exit 0');
  }
  writeMock('sleep', 'exit 0');

  return { root, srcDir, binDir, varDir, callLog };
}

function makeAppnameFixture(appnameValue, opts) {
  return makeFixture(`appname = ${appnameValue}\nversion = 1.0.0\n`, opts);
}

function runReinstall(fixture, envOverrides = {}) {
  return spawnSync('bash', [reinstallScript, fixture.srcDir], {
    env: {
      ...process.env,
      PATH: `${fixture.binDir}:${process.env.PATH || ''}`,
      ORCA_PKGVAR: fixture.varDir,
      ...envOverrides,
    },
    encoding: 'utf8',
  });
}

test('scripts/reinstall.sh rejects malicious or invalid appname values before touching paths or commands', () => {
  const badNames = [
    '../../tmp/x',
    '$(id)',
    '`id`',
    'bad name',
    'foo;echo',
    'foo=bar',
    '.',
    '..',
    '.hidden',
    '-rf',
    'orca/console',
    'orca-console\r',
    'orcaé',
  ];

  for (const bad of badNames) {
    const fx = makeAppnameFixture(bad);
    try {
      const res = runReinstall(fx, { LC_ALL: 'en_US.utf8' });
      assert.notEqual(res.status, 0, `expected non-zero exit for appname=${JSON.stringify(bad)}`);
      assert.match(res.stderr, /appname/, `expected error mentioning appname for ${JSON.stringify(bad)}, got: ${res.stderr}`);
      assert.equal(fs.existsSync(fx.callLog), false, `expected no mock command calls for appname=${JSON.stringify(bad)}`);
      assert.equal(fs.existsSync(path.join(fx.varDir, 'sentinel.txt')), true);
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  }
});

test('scripts/reinstall.sh sanitizes ANSI escapes in appname error output', () => {
  const fx = makeAppnameFixture('\x1b[31mbad\x1b[0m');
  try {
    const res = runReinstall(fx);
    assert.notEqual(res.status, 0);
    assert.equal(res.stderr.includes('\x1b'), false, `stderr must not emit raw ESC byte: ${JSON.stringify(res.stderr)}`);
    assert.match(res.stderr, /appname/);
    assert.equal(fs.existsSync(fx.callLog), false);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('scripts/reinstall.sh handles CRLF, newline-separated, and duplicate appname lines safely', () => {
  const crlf = makeFixture('appname = orca-console\r\nversion = 1.0.0\r\n');
  try {
    const res = runReinstall(crlf);
    assert.notEqual(res.status, 0);
    assert.equal(res.stderr.includes('\r'), false, `stderr must not emit raw CR: ${JSON.stringify(res.stderr)}`);
    assert.match(res.stderr, /appname/);
    assert.equal(fs.existsSync(crlf.callLog), false);
  } finally {
    fs.rmSync(crlf.root, { recursive: true, force: true });
  }

  // Embedded newline splits manifest into two lines; second line must never be appended to APPNAME
  const embeddedNewline = makeFixture('appname = orca\nconsole\nversion = 1.0.0\n');
  try {
    const res = runReinstall(embeddedNewline);
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}`);
    const log = fs.readFileSync(embeddedNewline.callLog, 'utf8');
    assert.match(log, /appcenter-cli check orca\n/);
    assert.doesNotMatch(log, /console/);
  } finally {
    fs.rmSync(embeddedNewline.root, { recursive: true, force: true });
  }

  const badFirst = makeFixture('appname = ../../etc\nappname = orca-console\n');
  try {
    const res = runReinstall(badFirst);
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /appname/);
    assert.equal(fs.existsSync(badFirst.callLog), false);
  } finally {
    fs.rmSync(badFirst.root, { recursive: true, force: true });
  }

  const goodFirst = makeFixture('appname = orca-console\nappname = ../../etc\n');
  try {
    const res = runReinstall(goodFirst);
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}`);
    const log = fs.readFileSync(goodFirst.callLog, 'utf8');
    assert.match(log, /appcenter-cli check orca-console/);
  } finally {
    fs.rmSync(goodFirst.root, { recursive: true, force: true });
  }
});

test('scripts/reinstall.sh rejects invalid ORCA_PKGVAR values including empty, slash-only, double slash, trailing slash, relative, traversal, system/volume roots, symlink, and leading dash', () => {
  const badVars = [
    '',
    '/tmp/bad path',
    '/tmp/bad\npath',
    '/tmp/bad\tpath',
    '/tmp/bad\x07path',
    '/tmp/bad\x1bpath',
    '/tmp/bad\x08path',
    '/tmp/bad\x7fpath',
    '/',
    '//',
    '///',
    '/tmp//pkgvar',
    '/path/to/pkgvar/',
    '.',
    '..',
    'relative/path',
    '/vol1/@appdata/../../etc',
    '/vol1/@appdata/./orca',
    '/vol1/@appdata/.',
    '/vol1/@appdata/..',
    '/vol1',
    '/vol1/@appdata',
    '/vol2/@appdata',
    '/etc',
    '/etc/orca',
    '/usr',
    '/var',
    '/home',
    '/tmp',
    '-rf',
  ];

  for (const badVar of badVars) {
    const fx = makeAppnameFixture('orca-console');
    try {
      const res = runReinstall(fx, { ORCA_PKGVAR: badVar });
      assert.notEqual(res.status, 0, `expected non-zero exit for ORCA_PKGVAR=${JSON.stringify(badVar)}`);
      assert.match(res.stderr, /ORCA_PKGVAR/, `expected ORCA_PKGVAR error for ${JSON.stringify(badVar)}, got: ${res.stderr}`);
      assert.equal(fs.existsSync(fx.callLog), false, `expected no mock command calls for ORCA_PKGVAR=${JSON.stringify(badVar)}`);
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  }

  // Symlink ORCA_PKGVAR must also be rejected
  const symFx = makeAppnameFixture('orca-console');
  try {
    const linkPath = path.join(symFx.root, 'pkgvar-link');
    fs.symlinkSync(symFx.varDir, linkPath);
    const res = runReinstall(symFx, { ORCA_PKGVAR: linkPath });
    assert.notEqual(res.status, 0, 'expected non-zero exit for symlink ORCA_PKGVAR');
    assert.match(res.stderr, /ORCA_PKGVAR/);
    assert.equal(fs.existsSync(symFx.callLog), false);
  } finally {
    fs.rmSync(symFx.root, { recursive: true, force: true });
  }
  // Symlink ancestor escaping into /etc and dangling symlink ancestor must both be rejected
  const ancFx = makeAppnameFixture('orca-console');
  try {
    const linkParent = path.join(ancFx.root, 'etc-link');
    fs.symlinkSync('/etc', linkParent);
    const res = runReinstall(ancFx, { ORCA_PKGVAR: path.join(linkParent, 'orca-test') });
    assert.notEqual(res.status, 0, 'expected non-zero exit for symlink ancestor escaping to /etc');
    assert.match(res.stderr, /ORCA_PKGVAR/);
    assert.equal(fs.existsSync(ancFx.callLog), false);

    const danglingParent = path.join(ancFx.root, 'dangling-link');
    fs.symlinkSync(path.join(ancFx.root, 'nonexistent-target'), danglingParent);
    const danglingRes = runReinstall(ancFx, { ORCA_PKGVAR: path.join(danglingParent, 'sub', 'orca-test') });
    assert.notEqual(danglingRes.status, 0, 'expected non-zero exit for dangling symlink ancestor');
    assert.match(danglingRes.stderr, /ORCA_PKGVAR/);
    assert.equal(fs.existsSync(ancFx.callLog), false);
  } finally {
    fs.rmSync(ancFx.root, { recursive: true, force: true });
  }
});

test('scripts/reinstall.sh selects ${APPNAME}.fpk directly when Orca.fpk is absent', () => {
  const fx = makeAppnameFixture('orca-console', { fpkName: 'orca-console.fpk' });
  try {
    assert.equal(fs.existsSync(path.join(fx.srcDir, 'Orca.fpk')), false);
    const res = runReinstall(fx);
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}`);
    const log = fs.readFileSync(fx.callLog, 'utf8');
    assert.match(log, /appcenter-cli install-fpk .*orca-console\.fpk/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('scripts/reinstall.sh prints backup path when restore cp fails', () => {
  const fx = makeAppnameFixture('orca-console', { failRestoreCp: true });
  try {
    const res = runReinstall(fx);
    assert.notEqual(res.status, 0);
    const escapedVar = fx.varDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(res.stderr, new RegExp(`${escapedVar}\\.reinstall-backup\\.\\d+`));
    assert.match(res.stderr, /恢复数据目录失败/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('scripts/reinstall.sh accepts valid appname, runs backup/restore branch, and uses -- separators on file commands', () => {
  const fx = makeAppnameFixture('orca-console', { createBakOnCp: true });
  try {
    const res = runReinstall(fx);
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}`);
    const log = fs.readFileSync(fx.callLog, 'utf8');
    assert.match(log, /appcenter-cli install-local /);
    assert.match(log, /appcenter-cli install-fpk /);
    assert.match(log, /appcenter-cli check orca-console/);
    assert.match(log, /appcenter-cli stop orca-console/);
    assert.match(log, /appcenter-cli start orca-console/);

    // Backup step
    const escapedVar = fx.varDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(log, new RegExp(`rm -rf -- ${escapedVar}\\.reinstall-backup\\.\\d+`));
    assert.match(log, new RegExp(`cp -a -- ${escapedVar} ${escapedVar}\\.reinstall-backup\\.\\d+`));

    // Restore step (enabled because mock cp created $BAK)
    assert.match(log, new RegExp(`rm -rf -- ${escapedVar}\\n`));
    assert.match(log, new RegExp(`cp -a -- ${escapedVar}\\.reinstall-backup\\.\\d+ ${escapedVar}`));
    assert.match(log, new RegExp(`chown -R -- orca-console:orca-console ${escapedVar}`));
    assert.match(log, new RegExp(`chmod 600 -- ${escapedVar}/settings\\.json ${escapedVar}/access_sessions\\.json`));
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});

test('failed install, check, stop or start preserves backup and gates destructive restore', () => {
  for (const failed of ['install-fpk', 'check', 'stop', 'start']) {
    const fx = makeAppnameFixture('orca-console', { createBakOnCp: true });
    try {
      const cli = path.join(fx.binDir, 'appcenter-cli');
      fs.writeFileSync(cli, fs.readFileSync(cli, 'utf8').replace('exit 0', '[[ "$1" != "' + failed + '" ]]'));
      assert.notEqual(runReinstall(fx).status, 0);
      const log = fs.readFileSync(fx.callLog, 'utf8');
      if (failed !== 'start') assert.ok(!log.includes('rm -rf -- ' + fx.varDir + '\n'));
      assert.equal(log.match(/rm -rf -- .*reinstall-backup/g)?.length, 1);
      if (failed === 'check') assert.equal(log.match(/install-fpk/g)?.length, 1);
    } finally { fs.rmSync(fx.root, { recursive: true, force: true }); }
  }
});

test('archive validation rejects an early link even when listing exceeds pipe capacity', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-list-'));
  try {
    const src = fs.readFileSync(path.join(__dirname, '../scripts/fetch-orca-server.sh'), 'utf8');
    const check = src.slice(src.indexOf('tar -tzf'), src.indexOf('tar -xzf'));
    fs.symlinkSync('local', path.join(root, 'link'));
    const large = 'x'.repeat(160);
    fs.writeFileSync(path.join(root, large), '');
    const pack = spawnSync('tar', ['czf', 'bundle', 'link', ...Array(2000).fill(large)], { cwd: root });
    assert.equal(pack.status, 0);
    const res = spawnSync('bash', ['-euo', 'pipefail', '-c', check], {
      env: { ...process.env, TMP: root, ASSET: 'bundle' }, encoding: 'utf8',
    });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /符号链接/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
