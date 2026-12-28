import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  isCompleteServerDir,
  resolveServerDir,
  validatePortPair,
} from '../app/console/lib/runtime.mjs';

function makeServerFixture(dir, { version = '1.4.341', includeOrcad = true, execOrca = true, includeNode = true } = {}) {
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  const orcaBin = path.join(dir, 'bin', 'orca-ide');
  fs.writeFileSync(orcaBin, '#!/bin/sh\nexit 0\n', { mode: execOrca ? 0o755 : 0o644 });
  if (includeOrcad) {
    fs.mkdirSync(path.join(dir, 'orcad', 'out', 'cli'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'orcad', 'out', 'cli', 'index.js'), '');
  }
  if (includeNode) {
    fs.mkdirSync(path.join(dir, 'runtimes', 'node22', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'runtimes', 'node22', 'bin', 'node'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  }
  fs.writeFileSync(path.join(dir, 'VERSION'), version + '\n');
}

test('resolveServerDir prefers complete pkgvar server and falls back to appdest when incomplete or absent', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-runtime-test-'));
  try {
    const pkgvar = path.join(root, 'var');
    const appdest = path.join(root, 'app');
    const appSrv = path.join(appdest, 'server');
    const varSrv = path.join(pkgvar, 'server');
    makeServerFixture(appSrv, { version: '1.4.341' });

    // No pkgvar/server -> fallback to appdest
    const r1 = resolveServerDir(pkgvar, appdest);
    assert.equal(r1.source, 'appdest');
    assert.equal(r1.dir, appSrv);
    assert.equal(fs.readFileSync(r1.versionFile, 'utf8').trim(), '1.4.341');

    // Incomplete pkgvar/server (missing orcad) -> fallback to appdest
    makeServerFixture(varSrv, { version: '1.4.342', includeOrcad: false });
    assert.equal(isCompleteServerDir(varSrv), false);
    assert.equal(resolveServerDir(pkgvar, appdest).source, 'appdest');

    // Non-executable orca-ide -> fallback to appdest
    fs.rmSync(varSrv, { recursive: true, force: true });
    makeServerFixture(varSrv, { version: '1.4.342', execOrca: false });
    assert.equal(isCompleteServerDir(varSrv), false);
    assert.equal(resolveServerDir(pkgvar, appdest).source, 'appdest');

    // Missing node runtime -> fallback to appdest
    fs.rmSync(varSrv, { recursive: true, force: true });
    makeServerFixture(varSrv, { version: '1.4.342', includeNode: false });
    assert.equal(isCompleteServerDir(varSrv), false);
    assert.equal(resolveServerDir(pkgvar, appdest).source, 'appdest');

    // Complete pkgvar/server with newer version -> preferred
    fs.rmSync(varSrv, { recursive: true, force: true });
    makeServerFixture(varSrv, { version: '1.4.342' });
    assert.equal(isCompleteServerDir(varSrv), true);
    const r2 = resolveServerDir(pkgvar, appdest);
    assert.equal(r2.source, 'pkgvar');
    assert.equal(r2.dir, varSrv);
    assert.equal(fs.readFileSync(r2.versionFile, 'utf8').trim(), '1.4.342');
    assert.ok(r2.nodeBin.startsWith(varSrv));

    // Equal versions -> pkgvar still preferred
    fs.writeFileSync(path.join(appSrv, 'VERSION'), '1.4.342\n');
    assert.equal(resolveServerDir(pkgvar, appdest).source, 'pkgvar');

    // Strictly newer bundled appdest version (FPK upgrade) -> appdest preferred
    fs.writeFileSync(path.join(appSrv, 'VERSION'), '1.4.350\n');
    const r3 = resolveServerDir(pkgvar, appdest);
    assert.equal(r3.source, 'appdest');
    assert.equal(r3.dir, appSrv);
    assert.equal(fs.readFileSync(r3.versionFile, 'utf8').trim(), '1.4.350');

    // Appdest missing VERSION while pkgvar has VERSION -> pkgvar preferred
    fs.unlinkSync(path.join(appSrv, 'VERSION'));
    assert.equal(resolveServerDir(pkgvar, appdest).source, 'pkgvar');

    // Appdest has VERSION while pkgvar missing VERSION -> appdest preferred
    fs.writeFileSync(path.join(appSrv, 'VERSION'), '1.4.350\n');
    fs.unlinkSync(path.join(varSrv, 'VERSION'));
    assert.equal(resolveServerDir(pkgvar, appdest).source, 'appdest');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('validatePortPair rejects equal and out-of-range ports', () => {
  assert.equal(validatePortPair(6768, 6769), null);
  assert.match(validatePortPair(6768, 6768), /端口冲突/);
  assert.ok(validatePortPair(80, 6769));
  assert.ok(validatePortPair(6768, 70000));
  assert.ok(validatePortPair(Number.NaN, 6769));
});
