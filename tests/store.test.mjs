import test from 'node:test';
import assert from 'node:assert/strict';
import { browse } from '../app/console/lib/browse.mjs';
import { latestOfficialTag, officialRelease, verifyArchive } from '../app/console/lib/runtime.mjs';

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

test('browse enforces gateway identity, grant boundaries and per-entry ACL', async () => {
  const disk = {
    realpathSync(p) {
      if (p.endsWith('/missing')) throw Error('missing');
      return p.endsWith('/alias') ? '/vol1/other' : p;
    },
    statSync: () => ({ isDirectory: () => true }),
    readdirSync: () => ['bin', 'hidden', 'alias', 'missing'].map(name =>
      ({ name, isDirectory: () => true, isFile: () => false })),
  };
  const query = async (method, data) => {
    if (method === 'getSharedAccessibleFolders') return { paths: ['/vol1/share'] };
    assert.equal(data.uid, 1000);
    if (method === 'getUserAccessibleFolders') return { paths: ['/vol2/my'] };
    return data.path.map(path => ({ path, readable: !path.endsWith('/hidden') }));
  };
  const list = p => browse(p, '1000', query, disk);
  assert.deepEqual((await list('/')).entries.map(e => e.path), ['/vol1/share', '/vol2/my']);
  assert.deepEqual((await list('/vol2/my')).entries.map(e => e.name), ['bin']);
  for (const p of ['/vol1/share2', '/vol1/share/../other', '/vol1/share/hidden', '/vol1/share/alias', '/vol1/share/missing']) {
    await assert.rejects(list(p));
  }
  await assert.rejects(browse('/', undefined, query, disk));
  await assert.rejects(browse('/', '1000', async () => { throw Error('offline'); }, disk));
});

test('latest accepts only an official release redirect', () => {
  const head = url => ({ ok: true, status: 302, headers: ['location: ' + url] });
  const url = 'https://github.com/stablyai/orca/releases/tag/v1.2.3';
  assert.equal(latestOfficialTag(head(url)), 'v1.2.3');
  assert.throws(() => latestOfficialTag(head('https://mirror.invalid/' + url)));
  assert.throws(() => latestOfficialTag({ ok: false }));
});
