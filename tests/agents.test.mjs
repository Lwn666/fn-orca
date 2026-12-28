import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  REGISTRY,
  AGENT_BY_ID,
  shQuote,
  isSameFilePath,
  probeBinary,
  writeShim,
  shimPath,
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
