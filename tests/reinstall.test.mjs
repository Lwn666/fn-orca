import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const reinstallScript = path.resolve(__dirname, '..', 'scripts', 'reinstall.sh');

function makeFixture(appnameValue) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-reinstall-test-'));
  const srcDir = path.join(root, 'fpk');
  const binDir = path.join(root, 'bin');
  const varDir = path.join(root, 'pkgvar');
  const callLog = path.join(root, 'calls.log');

  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(varDir, { recursive: true });
  fs.writeFileSync(path.join(varDir, 'sentinel.txt'), 'keep-me\n');
  fs.writeFileSync(path.join(srcDir, 'Orca.fpk'), 'fake-fpk\n');
  fs.writeFileSync(path.join(srcDir, 'manifest'), `appname = ${appnameValue}\nversion = 1.0.0\n`);

  const writeMock = (name, body = '') => {
    const p = path.join(binDir, name);
    fs.writeFileSync(p, `#!/bin/bash\nprintf '%s %s\\n' '${name}' "$*" >> "${callLog}"\n${body}\n`, { mode: 0o755 });
  };

  writeMock('appcenter-cli', 'exit 0');
  writeMock('rm', 'exit 0');
  writeMock('chown', 'exit 0');
  writeMock('chmod', 'exit 0');
  writeMock('cp', 'exit 0');
  writeMock('sleep', 'exit 0');

  return { root, srcDir, binDir, varDir, callLog };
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
    'bad name',
    'foo;echo',
    'foo=bar',
    '.',
    '..',
    '.hidden',
    '-rf',
    'orca/console',
  ];

  for (const bad of badNames) {
    const fx = makeFixture(bad);
    try {
      const res = runReinstall(fx);
      assert.notEqual(res.status, 0, `expected non-zero exit for appname=${JSON.stringify(bad)}`);
      assert.match(res.stderr, /appname/, `expected error mentioning appname for ${JSON.stringify(bad)}, got: ${res.stderr}`);
      assert.equal(fs.existsSync(fx.callLog), false, `expected no mock command calls for appname=${JSON.stringify(bad)}`);
      assert.equal(fs.existsSync(path.join(fx.varDir, 'sentinel.txt')), true);
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  }
});

test('scripts/reinstall.sh rejects ORCA_PKGVAR values containing whitespace or newlines', () => {
  const badVars = [
    '/tmp/bad path',
    '/tmp/bad\npath',
    '/tmp/bad\tpath',
    '/',
  ];

  for (const badVar of badVars) {
    const fx = makeFixture('orca-console');
    try {
      const res = runReinstall(fx, { ORCA_PKGVAR: badVar });
      assert.notEqual(res.status, 0, `expected non-zero exit for ORCA_PKGVAR=${JSON.stringify(badVar)}`);
      assert.match(res.stderr, /ORCA_PKGVAR/, `expected ORCA_PKGVAR error for ${JSON.stringify(badVar)}`);
      assert.equal(fs.existsSync(fx.callLog), false, `expected no mock command calls for ORCA_PKGVAR=${JSON.stringify(badVar)}`);
    } finally {
      fs.rmSync(fx.root, { recursive: true, force: true });
    }
  }
});

test('scripts/reinstall.sh accepts valid appname and proceeds with mocked lifecycle commands', () => {
  const fx = makeFixture('orca-console');
  try {
    const res = runReinstall(fx);
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}`);
    const log = fs.readFileSync(fx.callLog, 'utf8');
    assert.match(log, /appcenter-cli install-local /);
    assert.match(log, /appcenter-cli install-fpk /);
    assert.match(log, /appcenter-cli check orca-console/);
    assert.match(log, /appcenter-cli stop orca-console/);
    assert.match(log, /appcenter-cli start orca-console/);
  } finally {
    fs.rmSync(fx.root, { recursive: true, force: true });
  }
});
