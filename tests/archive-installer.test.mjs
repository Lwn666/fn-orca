import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

import {
  buildArchiveDownloadCandidates,
  extractArchiveSafely,
  inspectTarEntries,
  normalizeTarEntryPath,
  parseGitHubReleaseAsset,
  resolvePinnedTarball,
  sha256File,
  validateHttpsArchiveUrl,
} from '../app/console/lib/archive-installer.mjs';
import {
  INSTALL_CATALOG,
  MANAGED_META_FILE,
  createInstallerManager,
  findManagedBinary,
  getInstallSpec,
  readManagedMeta,
} from '../app/console/lib/installer.mjs';
import { AGENT_BY_ID, writeShim } from '../app/console/lib/agents.mjs';

function makeTempTarGz(tmpDir, name, files) {
  const src = path.join(tmpDir, `src-${name}`);
  fs.mkdirSync(src, { recursive: true });
  for (const [rel, spec] of Object.entries(files)) {
    const full = path.join(src, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (spec.symlink) {
      fs.symlinkSync(spec.symlink, full);
    } else {
      fs.writeFileSync(full, spec.content, { mode: spec.mode ?? 0o644 });
    }
  }
  const archive = path.join(tmpDir, `${name}.tar.gz`);
  execFileSync('tar', ['-czf', archive, '-C', src, '.']);
  return archive;
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function waitForTask(installer, taskId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const t = installer.getTask(taskId, true);
    if (t && ['succeeded', 'failed', 'cancelled'].includes(t.status)) return t;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`task timed out: ${taskId}`);
}

test('validateHttpsArchiveUrl enforces https and rejects credentials, query, hash, and control chars', () => {
  assert.equal(validateHttpsArchiveUrl('https://github.com/aaif-goose/goose/releases/download/v1/a.tar.gz').ok, true);
  assert.equal(validateHttpsArchiveUrl('http://github.com/a.tar.gz').ok, false);
  assert.equal(validateHttpsArchiveUrl('https://user:pass@github.com/a.tar.gz').ok, false);
  assert.equal(validateHttpsArchiveUrl('https://github.com/a.tar.gz?foo=bar').ok, false);
  assert.equal(validateHttpsArchiveUrl('https://github.com/a.tar.gz#frag').ok, false);
  assert.equal(validateHttpsArchiveUrl('https://github.com/a b.tar.gz').ok, false);
  assert.equal(validateHttpsArchiveUrl('https://github.com/a.tar.gz\n').ok, false);
  assert.equal(validateHttpsArchiveUrl('http://127.0.0.1:8080/a.tar.gz').ok, false);
  assert.equal(validateHttpsArchiveUrl('http://127.0.0.1:8080/a.tar.gz', { allowLoopbackForTest: true }).ok, true);
  assert.equal(validateHttpsArchiveUrl('http://example.com/a.tar.gz', { allowLoopbackForTest: true }).ok, false);
});

test('buildArchiveDownloadCandidates drops insecure mirrors and respects allowMirrors=false', () => {
  const url = 'https://github.com/aaif-goose/goose/releases/download/v1.64.0/goose.tar.gz';
  const cands = buildArchiveDownloadCandidates(url, {
    mirrors: ['http://insecure.example/', 'https://user:pw@bad.example/', 'https://mirror.example', 'https://mirror.example/'],
    proxy: 'http://127.0.0.1:7890',
    allowMirrors: true,
  });
  assert.equal(cands.length, 3);
  assert.equal(cands[0].kind, 'mirror');
  assert.equal(cands[0].url, `https://mirror.example/${url}`);
  assert.equal(cands[0].proxy, '');
  assert.equal(cands[1].kind, 'proxy');
  assert.equal(cands[1].url, url);
  assert.equal(cands[2].kind, 'direct');
  assert.equal(cands[2].url, url);

  const noMirror = buildArchiveDownloadCandidates('https://downloads.cursor.com/lab/v1/a.tar.gz', {
    mirrors: ['https://mirror.example/'],
    proxy: '',
    allowMirrors: false,
  });
  assert.deepEqual(noMirror.map((c) => c.kind), ['direct']);
});

test('parseGitHubReleaseAsset fails closed on missing/bad digest, duplicate assets, wrong URL, and oversize', () => {
  const sha = 'a'.repeat(64);
  const good = {
    tag_name: 'v1.64.0',
    assets: [{
      name: 'goose-x86_64-unknown-linux-gnu.tar.gz',
      browser_download_url: 'https://github.com/aaif-goose/goose/releases/download/v1.64.0/goose-x86_64-unknown-linux-gnu.tar.gz',
      digest: `sha256:${sha.toUpperCase()}`,
      size: 63649249,
    }],
  };
  const ok = parseGitHubReleaseAsset(good, { repo: 'aaif-goose/goose', assetName: 'goose-x86_64-unknown-linux-gnu.tar.gz' });
  assert.equal(ok.ok, true);
  assert.equal(ok.release.version, '1.64.0');
  assert.equal(ok.release.sha256, sha);

  // missing digest
  const noDigest = { tag_name: 'v1.64.0', assets: [{ ...good.assets[0], digest: '' }] };
  assert.equal(parseGitHubReleaseAsset(noDigest, { repo: 'aaif-goose/goose', assetName: good.assets[0].name }).ok, false);

  // bad digest format
  const badDigest = { tag_name: 'v1.64.0', assets: [{ ...good.assets[0], digest: 'md5:abcd' }] };
  assert.equal(parseGitHubReleaseAsset(badDigest, { repo: 'aaif-goose/goose', assetName: good.assets[0].name }).ok, false);

  // duplicate assets
  const dup = { tag_name: 'v1.64.0', assets: [good.assets[0], good.assets[0]] };
  assert.equal(parseGitHubReleaseAsset(dup, { repo: 'aaif-goose/goose', assetName: good.assets[0].name }).ok, false);

  // mismatched download URL
  const badUrl = { tag_name: 'v1.64.0', assets: [{ ...good.assets[0], browser_download_url: 'https://evil.example/goose.tar.gz' }] };
  assert.equal(parseGitHubReleaseAsset(badUrl, { repo: 'aaif-goose/goose', assetName: good.assets[0].name }).ok, false);

  // oversize
  assert.equal(parseGitHubReleaseAsset(good, { repo: 'aaif-goose/goose', assetName: good.assets[0].name, maxArchiveBytes: 1024 }).ok, false);

  // traversal tag
  const badTag = { tag_name: '../v1', assets: good.assets };
  assert.equal(parseGitHubReleaseAsset(badTag, { repo: 'aaif-goose/goose', assetName: good.assets[0].name }).ok, false);
});

test('resolvePinnedTarball validates real cursor-agent x64/arm64 entries and rejects invalid configs', () => {
  const spec = getInstallSpec('cursor-agent');
  assert.equal(spec.supported, true);
  assert.equal(spec.method, 'pinned-tarball');
  assert.equal(spec.allowMirrors, false);
  for (const arch of ['x64', 'arm64']) {
    const r = resolvePinnedTarball(spec, arch);
    assert.equal(r.ok, true, `cursor-agent ${arch}`);
    assert.match(r.release.sha256, /^[0-9a-f]{64}$/);
    assert.ok(r.release.url.startsWith('https://downloads.cursor.com/lab/'));
  }
  assert.equal(resolvePinnedTarball(spec, 'mips64').ok, false);
  assert.equal(resolvePinnedTarball({
    pinned: { x64: { version: '1.0', url: 'https://downloads.cursor.com/a.tar.gz', sha256: 'short' } },
  }, 'x64').ok, false);
});

test('normalizeTarEntryPath and inspectTarEntries block traversal, links, devices, prefix escape, and bombs', () => {
  assert.equal(normalizeTarEntryPath('/etc/passwd').ok, false);
  assert.equal(normalizeTarEntryPath('../evil').ok, false);
  assert.equal(normalizeTarEntryPath('dist-package/../../evil').ok, false);
  assert.equal(normalizeTarEntryPath('dist-package\\evil').ok, false);
  assert.deepEqual(normalizeTarEntryPath('./goose'), { ok: true, normalized: 'goose', isRoot: false });

  // valid goose single-binary listing
  const gooseOk = inspectTarEntries(
    'drwxr-xr-x root/root 0 2026-12-17 17:58 ./\n-rwxr-xr-x root/root 12345 2026-12-17 17:58 ./goose\n',
    { mode: 'single-binary', targetEntry: 'goose', maxEntries: 10, maxUnpackedBytes: 100000 },
  );
  assert.equal(gooseOk.ok, true);
  assert.equal(gooseOk.targetRawPath, './goose');

  // symlink rejected
  assert.equal(inspectTarEntries(
    'lrwxrwxrwx root/root 0 2026-12-17 17:58 ./goose -> /bin/sh\n',
    { mode: 'single-binary', targetEntry: 'goose' },
  ).ok, false);

  // hardlink rejected
  assert.equal(inspectTarEntries(
    'hrwxr-xr-x root/root 0 2026-12-17 17:58 ./goose link to /bin/sh\n',
    { mode: 'single-binary', targetEntry: 'goose' },
  ).ok, false);

  // FIFO / device node rejected
  assert.equal(inspectTarEntries(
    'prw-r--r-- root/root 0 2026-12-17 17:58 ./pipe\n',
    { mode: 'single-binary', targetEntry: 'goose' },
  ).ok, false);
  assert.equal(inspectTarEntries(
    'crw-rw-rw- root/root 0 2026-12-17 17:58 ./null\n',
    { mode: 'single-binary', targetEntry: 'goose' },
  ).ok, false);

  // traversal rejected
  assert.equal(inspectTarEntries(
    '-rwxr-xr-x root/root 10 2026-12-17 17:58 ../escape\n',
    { mode: 'single-binary', targetEntry: 'goose' },
  ).ok, false);

  // prefix escape rejected for directory-bundle
  assert.equal(inspectTarEntries(
    '-rwxr-xr-x root/root 10 2026-12-17 17:58 dist-package/cursor-agent\n-rw-r--r-- root/root 10 2026-12-17 17:58 other/file\n',
    { mode: 'directory-bundle', stripPrefix: 'dist-package', targetEntry: 'dist-package/cursor-agent' },
  ).ok, false);

  // size limit rejected
  assert.equal(inspectTarEntries(
    '-rwxr-xr-x root/root 2000 2026-12-17 17:58 antigravity\n',
    { mode: 'single-binary', targetEntry: 'antigravity', maxUnpackedBytes: 1000 },
  ).ok, false);

  // entry count limit rejected
  assert.equal(inspectTarEntries(
    'drwxr-xr-x root/root 0 2026-12-17 17:58 dist-package/\n-rwxr-xr-x root/root 10 2026-12-17 17:58 dist-package/cursor-agent\n-rw-r--r-- root/root 10 2026-12-17 17:58 dist-package/a\n',
    { mode: 'directory-bundle', stripPrefix: 'dist-package', targetEntry: 'dist-package/cursor-agent', maxEntries: 2 },
  ).ok, false);
});

test('extractArchiveSafely extracts valid archives and rejects symlink/traversal archives', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-archive-ex-'));
  try {
    const goodGoose = makeTempTarGz(tmp, 'good-goose', {
      goose: { content: '#!/bin/sh\necho "goose 1.64.0"\n', mode: 0o644 },
    });
    const out1 = path.join(tmp, 'out-goose');
    const r1 = await extractArchiveSafely({
      archivePath: goodGoose,
      extractDir: out1,
      mode: 'single-binary',
      targetEntry: 'goose',
      destBinRelPath: 'bin/goose',
    });
    assert.equal(r1.ok, true);
    assert.equal(fs.existsSync(path.join(out1, 'bin', 'goose')), true);
    assert.equal(fs.statSync(path.join(out1, 'bin', 'goose')).mode & 0o111, 0o111);

    const goodBundle = makeTempTarGz(tmp, 'good-bundle', {
      'dist-package/cursor-agent': { content: '#!/bin/sh\necho "2026.12.29"\n', mode: 0o755 },
      'dist-package/helper.js': { content: '// helper\n', mode: 0o644 },
    });
    const out2 = path.join(tmp, 'out-bundle');
    const r2 = await extractArchiveSafely({
      archivePath: goodBundle,
      extractDir: out2,
      mode: 'directory-bundle',
      stripPrefix: 'dist-package',
      targetEntry: 'dist-package/cursor-agent',
      destBinRelPath: 'dist-package/cursor-agent',
    });
    assert.equal(r2.ok, true);
    assert.equal(fs.existsSync(path.join(out2, 'dist-package', 'cursor-agent')), true);

    const badLink = makeTempTarGz(tmp, 'bad-link', {
      goose: { symlink: '/etc/passwd' },
    });
    const out3 = path.join(tmp, 'out-bad');
    const r3 = await extractArchiveSafely({
      archivePath: badLink,
      extractDir: out3,
      mode: 'single-binary',
      targetEntry: 'goose',
      destBinRelPath: 'bin/goose',
    });
    assert.equal(r3.ok, false);
    assert.match(r3.msg, /符号链接/);

    // actual byte limit enforced
    const r4 = await extractArchiveSafely({
      archivePath: goodBundle,
      extractDir: path.join(tmp, 'out-tiny'),
      mode: 'directory-bundle',
      stripPrefix: 'dist-package',
      targetEntry: 'dist-package/cursor-agent',
      destBinRelPath: 'dist-package/cursor-agent',
      maxUnpackedBytes: 5,
    });
    assert.equal(r4.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('archive installer lifecycle: no npm required, mirror never supplies SHA-256, tamper fails closed, rollback preserves old, PR 44 ownership guard', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-archive-mgr-'));
  const managedRoot = path.join(tmp, 'managed-agents');
  const agentsDir = path.join(tmp, 'agents');
  const binDir = path.join(tmp, 'bin');
  const homeDir = path.join(tmp, 'home');
  fs.mkdirSync(managedRoot, { recursive: true });
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });

  const gooseV1 = makeTempTarGz(tmp, 'goose-v1', {
    goose: { content: '#!/bin/sh\necho "goose 1.64.0"\n', mode: 0o755 },
  });
  const gooseV1Buf = fs.readFileSync(gooseV1);
  const gooseV1Sha = sha256Buffer(gooseV1Buf);

  const gooseV2 = makeTempTarGz(tmp, 'goose-v2', {
    goose: { content: '#!/bin/sh\necho "goose 1.65.0"\n', mode: 0o755 },
  });
  const gooseV2Buf = fs.readFileSync(gooseV2);
  const gooseV2Sha = sha256Buffer(gooseV2Buf);

  const requests = [];
  let releaseState = {
    tag_name: 'v1.64.0',
    assets: [{
      name: 'goose-x86_64-unknown-linux-gnu.tar.gz',
      browser_download_url: 'https://github.com/aaif-goose/goose/releases/download/v1.64.0/goose-x86_64-unknown-linux-gnu.tar.gz',
      digest: `sha256:${gooseV1Sha}`,
      size: gooseV1Buf.length,
    }],
  };
  let mirrorPayload = gooseV1Buf;
  let officialPayload = gooseV1Buf;

  const srv = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/api/goose/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(releaseState));
      return;
    }
    if (req.url.startsWith('/mirror/')) {
      res.writeHead(200, { 'Content-Type': 'application/gzip' });
      res.end(mirrorPayload);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}`;

  const installedCalls = [];
  const uninstalledCalls = [];
  const installer = createInstallerManager({
    managedRoot,
    homeDir,
    binDir,
    getArch: () => 'x64',
    getGhMirrors: () => [`${base}/mirror/`],
    getNpmBin: () => '/nonexistent/npm-missing',
    minFreeBytes: 0,
    onInstalled: async (info) => { installedCalls.push(info); },
    onUninstalled: async (info) => { uninstalledCalls.push(info); },
    archiveOps: {
      allowLoopbackForTest: true,
      githubApiUrl: () => `${base}/api/goose/latest`,
      downloadFile: async (url, dest) => {
        if (url.startsWith(`${base}/mirror/`)) {
          fs.writeFileSync(dest, mirrorPayload);
          return { ok: true, size: mirrorPayload.length };
        }
        fs.writeFileSync(dest, officialPayload);
        return { ok: true, size: officialPayload.length };
      },
    },
  });

  try {
    // 1) Even with NO npm available, archive agent reports canInstall=true while npm agent reports false
    const status = await installer.getAllStatus({});
    assert.equal(status.runtime.npmAvailable, false);
    assert.equal(status.agents.goose.canInstall, true);
    assert.equal(status.agents.antigravity.canInstall, true);
    assert.equal(status.agents['cursor-agent'].canInstall, true);
    assert.equal(status.agents.claude.canInstall, false);

    // 2) Install goose v1.64.0 via mirror + official API SHA-256
    const start1 = await installer.execute({ agentId: 'goose', action: 'install' });
    assert.equal(start1.status, 202);
    const done1 = await waitForTask(installer, start1.task.id);
    assert.equal(done1.status, 'succeeded', JSON.stringify(done1));
    assert.equal(done1.version, '1.64.0');
    assert.equal(requests.filter((u) => u.startsWith('/mirror/api')).length, 0, 'API metadata must never go through mirror');
    const meta1 = readManagedMeta(managedRoot, 'goose');
    assert.equal(meta1.method, 'github-release');
    assert.equal(meta1.repo, 'aaif-goose/goose');
    assert.equal(meta1.sha256, gooseV1Sha);
    assert.ok(findManagedBinary(managedRoot, AGENT_BY_ID.goose));
    assert.equal(installedCalls.at(-1).npmDir, '');

    // 3) Tampered mirror payload during update fails SHA-256 and preserves v1.64.0!
    releaseState = {
      tag_name: 'v1.65.0',
      assets: [{
        name: 'goose-x86_64-unknown-linux-gnu.tar.gz',
        browser_download_url: 'https://github.com/aaif-goose/goose/releases/download/v1.65.0/goose-x86_64-unknown-linux-gnu.tar.gz',
        digest: `sha256:${gooseV2Sha}`,
        size: gooseV2Buf.length,
      }],
    };
    mirrorPayload = Buffer.from('tampered-bytes-not-a-valid-tarball');
    officialPayload = gooseV2Buf;
    const start2 = await installer.execute({ agentId: 'goose', action: 'update' });
    assert.equal(start2.status, 202);
    const done2 = await waitForTask(installer, start2.task.id);
    assert.equal(done2.status, 'failed');
    assert.match(done2.error, /SHA-256/);
    assert.match(done2.message, /1\.64\.0/);
    assert.equal(readManagedMeta(managedRoot, 'goose').version, '1.64.0');
    assert.equal(fs.readdirSync(managedRoot).filter((n) => n.startsWith('.tmp-')).length, 0);

    // 4) Valid update succeeds
    mirrorPayload = gooseV2Buf;
    const start3 = await installer.execute({ agentId: 'goose', action: 'update' });
    const done3 = await waitForTask(installer, start3.task.id);
    assert.equal(done3.status, 'succeeded', JSON.stringify(done3));
    assert.equal(readManagedMeta(managedRoot, 'goose').version, '1.65.0');

    // 5) PR #44 ownership guard refuses uninstall if metadata method/repo/sha256 is tampered
    const metaFile = path.join(managedRoot, 'goose', MANAGED_META_FILE);
    const savedMeta = fs.readFileSync(metaFile, 'utf8');
    fs.writeFileSync(metaFile, JSON.stringify({ ...meta1, repo: 'evil/fork' }));
    const blocked = await installer.execute({ agentId: 'goose', action: 'uninstall' });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'NOT_MANAGED');
    fs.writeFileSync(metaFile, savedMeta);

    // 6) Safe uninstall deletes managed dir only, preserves agents/goose login dir
    const gooseHome = path.join(agentsDir, 'goose');
    fs.mkdirSync(gooseHome, { recursive: true });
    fs.writeFileSync(path.join(gooseHome, 'keep.txt'), 'keep');
    const un = await installer.execute({ agentId: 'goose', action: 'uninstall' });
    assert.equal(un.ok, true);
    assert.equal(fs.existsSync(path.join(managedRoot, 'goose')), false);
    assert.equal(fs.existsSync(path.join(gooseHome, 'keep.txt')), true);
    assert.equal(uninstalledCalls.length, 1);

    // 7) Verify sha256File helper matches buffer digest
    assert.equal(await sha256File(gooseV1), gooseV1Sha);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('goose shim defaults GOOSE_DISABLE_KEYRING=1 for headless NAS and honors user override', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-goose-shim-'));
  try {
    const binDir = path.join(tmp, 'bin');
    const agentsDir = path.join(tmp, 'agents');
    const fakeGoose = path.join(tmp, 'goose');
    fs.writeFileSync(fakeGoose, '#!/bin/sh\necho "$GOOSE_DISABLE_KEYRING"\n', { mode: 0o755 });

    const s1 = writeShim(AGENT_BY_ID.goose, { path: fakeGoose, env: {} }, binDir, agentsDir);
    const body1 = fs.readFileSync(s1, 'utf8');
    assert.ok(body1.includes("export GOOSE_DISABLE_KEYRING='1'"));
    assert.equal(execFileSync(s1, [], { encoding: 'utf8' }).trim(), '1');

    const s2 = writeShim(AGENT_BY_ID.goose, { path: fakeGoose, env: { GOOSE_DISABLE_KEYRING: '0' } }, binDir, agentsDir);
    const body2 = fs.readFileSync(s2, 'utf8');
    assert.ok(!body2.includes("export GOOSE_DISABLE_KEYRING='1'"));
    assert.equal(execFileSync(s2, [], { encoding: 'utf8' }).trim(), '0');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('INSTALL_CATALOG has 23 supported (20 npm + 2 github-release + 1 pinned-tarball) and 5 unsupported agents', () => {
  const entries = Object.entries(INSTALL_CATALOG);
  assert.equal(entries.length, 28);
  assert.equal(entries.filter(([, s]) => s.supported && s.method === 'npm').length, 20);
  assert.equal(entries.filter(([, s]) => s.supported && s.method === 'github-release').length, 2);
  assert.equal(entries.filter(([, s]) => s.supported && s.method === 'pinned-tarball').length, 1);
  assert.deepEqual(
    entries.filter(([, s]) => !s.supported).map(([id]) => id).sort(),
    ['aider', 'hermes', 'kiro', 'muse', 'zcode'],
  );
});
