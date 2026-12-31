import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { latestOfficialTag, officialRelease, verifyArchive } from '../app/console/lib/runtime.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

test('release trust is bound to the official version and architecture', async () => {
  const rel = officialRelease('v1.2.3', 'x64');
  assert.throws(() => officialRelease('../1.2.3', 'x64'));
  assert.throws(() => officialRelease('1.2.3', 'unknown'));
  const hash = 'a'.repeat(64);
  const line = hash + '  orca-server-linux-x64.tar.gz';
  const fetch = body => async url => {
    assert.equal(url, 'https://github.com/stablyai/orca/releases/download/v1.2.3/orca-server-sha256sums.txt');
    return { ok: true, status: 200, body };
  };
  await verifyArchive(rel, hash, fetch(line));
  for (const bad of [line.replace('x64', 'arm64'), line + '\n' + line, line.replace('a', 'b')]) {
    await assert.rejects(verifyArchive(rel, hash, fetch(bad)), /SHA-256/);
  }
  await assert.rejects(verifyArchive(rel, hash, async () => ({ ok: false })), /GitHub/);
});

test('package requests only shared folder scope and removes browse.mjs', () => {
  const resource = JSON.parse(fs.readFileSync(path.join(rootDir, 'config/resource'), 'utf8'));
  assert.deepEqual(resource['api-scope'], ['trim.file.sharedAccess']);
  assert.deepEqual(resource['data-share'], {
    shares: [{ name: 'orca-console', permission: { rw: ['orca-console'] } }],
  });
  assert.equal(fs.existsSync(path.join(rootDir, 'app/console/lib/browse.mjs')), false);
});

test('latest accepts only an official release redirect', () => {
  const head = url => ({ ok: true, status: 302, headers: ['location: ' + url] });
  const url = 'https://github.com/stablyai/orca/releases/tag/v1.2.3';
  assert.equal(latestOfficialTag(head(url)), 'v1.2.3');
  assert.throws(() => latestOfficialTag(head('https://mirror.invalid/' + url)));
  assert.throws(() => latestOfficialTag({ ok: false }));
});
