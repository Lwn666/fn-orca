// 受控官方发行包安装器（零依赖，面向 fnOS 非 root 服务用户）。
// 支持两类非 npm 官方发行渠道：
//   1. github-release：从 GitHub Releases API（官方源，不经镜像）读取唯一资产与官方 SHA-256 digest，
//      下载大文件可经 HTTPS 公共镜像加速并回退官方直连/代理，校验失败立即中止。
//   2. pinned-tarball：使用随发版核验固化的 HTTPS URL 与 64 位 SHA-256 清单（绝不在线解析或执行远程脚本）。
// 安全边界：
//   - 强制 https:// 与 TLS >= 1.2，拒绝 URL 凭据与非预期协议重定向；代理凭据经 curl stdin 配置传入，不出现在 argv。
//   - 解包前先列出全部条目并逐项校验：拒绝绝对路径、.. 穿越、反斜杠、控制字符、符号链接、硬链接、设备节点、FIFO、socket。
//   - 限制压缩包大小、条目数量与解压总字节数（同时做解包后实际磁盘复核），防解压炸弹。
//   - 仅提取目标文件或受限目录包，校验 realpath 未逃逸出 staging 目录，并确保目标可执行文件权限正确。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { redactSecrets } from './relay.mjs';

export const ARCHIVE_METHODS = Object.freeze(['github-release', 'pinned-tarball']);
export const DEFAULT_MAX_ARCHIVE_BYTES = 400 * 1024 * 1024; // 400 MB（覆盖 goose ~64MB、agy ~134MB、cursor-agent ~174MB）
export const DEFAULT_MAX_UNPACKED_BYTES = 800 * 1024 * 1024; // 800 MB（覆盖 cursor-agent ~504MB 解包体积并拦截炸弹）
export const DEFAULT_MAX_ENTRIES = 2000; // 覆盖 cursor-agent ~450 个条目
export const DEFAULT_ARCHIVE_MIN_FREE_BYTES = 768 * 1024 * 1024;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const SAFE_TAG_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const SAFE_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SAFE_ASSET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_LISTING_OUTPUT_BYTES = 4 * 1024 * 1024;

export function isArchiveMethod(method) {
  return ARCHIVE_METHODS.includes(method);
}

export function escCurlCfg(s) {
  return String(s ?? '').replace(/[\r\n\0]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === '::1' || h === 'localhost';
}

export function validateHttpsArchiveUrl(raw, { allowLoopbackForTest = false } = {}) {
  const original = String(raw ?? '');
  if (!original || CONTROL_CHAR_RE.test(original)) {
    return { ok: false, url: '', msg: '发行包 URL 为空或包含非法控制字符' };
  }
  const s = original.trim();
  if (!s || /\s/.test(s)) {
    return { ok: false, url: '', msg: '发行包 URL 为空或包含非法空白字符' };
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, url: '', msg: '发行包 URL 格式无效' };
  }
  if (u.username || u.password) {
    return { ok: false, url: '', msg: '发行包 URL 不允许包含凭据' };
  }
  const proto = u.protocol.toLowerCase();
  if (proto === 'http:' && allowLoopbackForTest && isLoopbackHost(u.hostname)) {
    return { ok: true, url: u.href };
  }
  if (proto !== 'https:') {
    return { ok: false, url: '', msg: '发行包下载仅允许 HTTPS 协议' };
  }
  if (u.search || u.hash) {
    return { ok: false, url: '', msg: '发行包 URL 不允许携带查询参数或锚点' };
  }
  return { ok: true, url: u.href };
}

export function validateSafeMirrorPrefix(raw, { allowLoopbackForTest = false } = {}) {
  const check = validateHttpsArchiveUrl(raw, { allowLoopbackForTest });
  if (!check.ok) return check;
  const prefix = check.url.endsWith('/') ? check.url : `${check.url}/`;
  return { ok: true, url: prefix };
}

function hostOf(raw) {
  try { return new URL(raw).host; } catch { return 'mirror'; }
}

export function buildArchiveDownloadCandidates(officialUrl, {
  mirrors = [],
  proxy = '',
  allowMirrors = true,
  allowLoopbackForTest = false,
} = {}) {
  const list = [];
  if (allowMirrors && Array.isArray(mirrors)) {
    const seen = new Set();
    for (const raw of mirrors) {
      const check = validateSafeMirrorPrefix(raw, { allowLoopbackForTest });
      if (!check.ok || seen.has(check.url)) continue;
      seen.add(check.url);
      list.push({
        url: `${check.url}${officialUrl}`,
        kind: 'mirror',
        label: hostOf(check.url),
        proxy: '',
      });
    }
  }
  if (proxy) {
    list.push({ url: officialUrl, kind: 'proxy', label: '官方（经代理）', proxy });
  }
  list.push({ url: officialUrl, kind: 'direct', label: '官方（直连）', proxy: '' });
  return list;
}

export function normalizeReleaseVersion(tag) {
  return String(tag ?? '').trim().replace(/^v/i, '');
}

export function parseGitHubReleaseAsset(releaseJson, {
  repo,
  assetName,
  maxArchiveBytes = DEFAULT_MAX_ARCHIVE_BYTES,
} = {}) {
  if (!repo || !SAFE_REPO_RE.test(repo)) {
    return { ok: false, msg: 'GitHub 仓库配置无效' };
  }
  if (!assetName || !SAFE_ASSET_RE.test(assetName)) {
    return { ok: false, msg: '发行包资产名配置无效' };
  }
  if (!releaseJson || typeof releaseJson !== 'object' || Array.isArray(releaseJson)) {
    return { ok: false, msg: 'GitHub Releases API 返回格式异常' };
  }
  const tag = String(releaseJson.tag_name ?? '').trim();
  if (!tag || !SAFE_TAG_RE.test(tag) || tag.includes('..')) {
    return { ok: false, msg: 'GitHub Releases 标签格式无效，已中止安装' };
  }
  const assets = Array.isArray(releaseJson.assets) ? releaseJson.assets : [];
  const matches = assets.filter((a) => a && typeof a === 'object' && a.name === assetName);
  if (matches.length !== 1) {
    return {
      ok: false,
      msg: matches.length === 0
        ? `官方发行版 ${tag} 中未找到资产 ${assetName}`
        : `官方发行版 ${tag} 中存在重复资产 ${assetName}，已拒绝安装`,
    };
  }
  const asset = matches[0];
  const expectedUrl = `https://github.com/${repo}/releases/download/${tag}/${assetName}`;
  const actualUrl = String(asset.browser_download_url ?? '').trim();
  if (actualUrl !== expectedUrl) {
    return { ok: false, msg: `官方发行包下载地址与预期仓库/标签不符（${redactSecrets(actualUrl).slice(0, 120)}）` };
  }
  const digestRaw = String(asset.digest ?? '').trim();
  const digestMatch = /^sha256:([0-9a-f]{64})$/i.exec(digestRaw);
  if (!digestMatch) {
    return { ok: false, msg: `官方发行版 ${tag} 的资产 ${assetName} 缺少有效 SHA-256 校验值，已拒绝安装` };
  }
  const size = Number(asset.size);
  if (!Number.isFinite(size) || size <= 0) {
    return { ok: false, msg: `官方发行版 ${tag} 的资产大小无效，已拒绝安装` };
  }
  if (size > maxArchiveBytes) {
    const mb = Math.ceil(size / 1048576);
    const maxMb = Math.floor(maxArchiveBytes / 1048576);
    return { ok: false, msg: `发行包体积（${mb} MB）超过安全上限（${maxMb} MB），已拒绝下载` };
  }
  return {
    ok: true,
    release: {
      version: normalizeReleaseVersion(tag),
      tag,
      repo,
      assetName,
      url: expectedUrl,
      sha256: digestMatch[1].toLowerCase(),
      size,
    },
  };
}

export function resolvePinnedTarball(spec, arch, { allowLoopbackForTest = false } = {}) {
  const entry = spec?.pinned?.[arch];
  if (!entry || typeof entry !== 'object') {
    return { ok: false, msg: `固定版本清单不支持当前架构：${arch}` };
  }
  const version = String(entry.version ?? '').trim();
  if (!version || !SAFE_TAG_RE.test(version) || version.includes('..')) {
    return { ok: false, msg: '固定版本清单中的版本号无效' };
  }
  const urlCheck = validateHttpsArchiveUrl(entry.url, { allowLoopbackForTest });
  if (!urlCheck.ok) {
    return { ok: false, msg: `固定版本清单 URL 无效：${urlCheck.msg}` };
  }
  const sha256 = String(entry.sha256 ?? '').trim().toLowerCase();
  if (!SHA256_HEX_RE.test(sha256)) {
    return { ok: false, msg: '固定版本清单缺少有效 64 位 SHA-256 校验值，已拒绝安装' };
  }
  const maxArchiveBytes = Number(spec.maxArchiveBytes) || DEFAULT_MAX_ARCHIVE_BYTES;
  const size = entry.size !== undefined ? Number(entry.size) : null;
  if (size !== null && (!Number.isFinite(size) || size <= 0 || size > maxArchiveBytes)) {
    return { ok: false, msg: '固定版本清单中的包体积异常或超过安全上限' };
  }
  const assetName = path.basename(new URL(urlCheck.url).pathname);
  if (!assetName || !SAFE_ASSET_RE.test(assetName)) {
    return { ok: false, msg: '固定版本清单文件名无效' };
  }
  return {
    ok: true,
    release: {
      version,
      tag: version,
      source: spec.source || hostOf(urlCheck.url),
      assetName,
      url: urlCheck.url,
      sha256,
      size,
    },
  };
}

export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const rs = fs.createReadStream(filePath);
    rs.on('error', reject);
    rs.on('data', (chunk) => h.update(chunk));
    rs.on('end', () => resolve(h.digest('hex').toLowerCase()));
  });
}

export function normalizeTarEntryPath(rawPath) {
  if (typeof rawPath !== 'string') return { ok: false, reason: '归档条目路径类型无效' };
  if (rawPath.length === 0 || CONTROL_CHAR_RE.test(rawPath)) {
    return { ok: false, reason: '归档条目包含空路径或控制字符' };
  }
  if (rawPath.includes('\\')) {
    return { ok: false, reason: `归档条目包含非法反斜杠：${rawPath.slice(0, 80)}` };
  }
  if (rawPath.startsWith('/')) {
    return { ok: false, reason: `归档条目包含绝对路径：${rawPath.slice(0, 80)}` };
  }
  let s = rawPath;
  while (s.startsWith('./')) s = s.slice(2);
  while (s.endsWith('/')) s = s.slice(0, -1);
  if (s === '' || s === '.') return { ok: true, normalized: '.', isRoot: true };
  const parts = s.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      return { ok: false, reason: `归档条目包含路径穿越或非法段：${rawPath.slice(0, 80)}` };
    }
  }
  return { ok: true, normalized: parts.join('/'), isRoot: false };
}

export function inspectTarEntries(verboseListing, {
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxUnpackedBytes = DEFAULT_MAX_UNPACKED_BYTES,
  mode = 'single-binary',
  targetEntry = '',
  stripPrefix = '',
} = {}) {
  const lines = String(verboseListing ?? '').split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length === 0) {
    return { ok: false, reason: '归档文件为空或无法读取条目列表' };
  }
  if (lines.length > maxEntries) {
    return { ok: false, reason: `归档条目数（${lines.length}）超过安全上限（${maxEntries}）` };
  }
  const normTarget = targetEntry ? normalizeTarEntryPath(targetEntry) : null;
  if (mode === 'single-binary' && (!normTarget || !normTarget.ok || normTarget.isRoot)) {
    return { ok: false, reason: '目标可执行文件路径配置无效' };
  }
  const normPrefix = stripPrefix ? normalizeTarEntryPath(stripPrefix) : null;
  if (stripPrefix && (!normPrefix || !normPrefix.ok || normPrefix.isRoot)) {
    return { ok: false, reason: '归档目录前缀配置无效' };
  }

  let totalBytes = 0;
  let targetFound = false;
  let targetRawPath = '';
  const entries = [];
  // GNU tar -tzvf 格式：drwxr-xr-x owner/group 0 2026-12-17 17:58 path...
  // 兼容 size 与日期之间的可变空白，以及 link to / ->（直接由类型位 l/h 拒绝）
  const lineRe = /^([\-dlhbcps])[^\s]{9}\s+\S+\s+(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(.+)$/;

  for (const line of lines) {
    const m = lineRe.exec(line);
    if (!m) {
      return { ok: false, reason: `无法解析归档条目（拒绝异常格式）：${redactSecrets(line).slice(0, 80)}` };
    }
    const typeChar = m[1];
    const size = Number(m[2]);
    const rawPath = m[3];

    if (typeChar !== '-' && typeChar !== 'd') {
      const typeMap = { l: '符号链接', h: '硬链接', b: '块设备', c: '字符设备', p: 'FIFO', s: 'Socket' };
      return { ok: false, reason: `归档包含不允许的条目类型（${typeMap[typeChar] || typeChar}）：${redactSecrets(rawPath).slice(0, 80)}` };
    }
    if (!Number.isFinite(size) || size < 0) {
      return { ok: false, reason: `归档条目大小无效：${redactSecrets(rawPath).slice(0, 80)}` };
    }
    const pCheck = normalizeTarEntryPath(rawPath);
    if (!pCheck.ok) {
      return { ok: false, reason: pCheck.reason };
    }
    if (typeChar === '-') {
      totalBytes += size;
      if (totalBytes > maxUnpackedBytes) {
        const maxMb = Math.floor(maxUnpackedBytes / 1048576);
        return { ok: false, reason: `归档解压总大小超过安全上限（${maxMb} MB），已拒绝解包` };
      }
    }
    if (normPrefix && !pCheck.isRoot) {
      if (pCheck.normalized !== normPrefix.normalized && !pCheck.normalized.startsWith(`${normPrefix.normalized}/`)) {
        return { ok: false, reason: `归档条目越出预期目录前缀 ${normPrefix.normalized}/：${pCheck.normalized.slice(0, 80)}` };
      }
    }
    if (mode === 'single-binary' && typeChar === '-' && pCheck.normalized === normTarget.normalized) {
      if (targetFound) {
        return { ok: false, reason: `归档包含重复的目标文件：${normTarget.normalized}` };
      }
      targetFound = true;
      targetRawPath = rawPath;
    }
    if (mode === 'directory-bundle' && typeChar === '-' && normTarget && pCheck.normalized === normTarget.normalized) {
      targetFound = true;
      targetRawPath = rawPath;
    }
    entries.push({ type: typeChar, size, rawPath, normalized: pCheck.normalized });
  }

  if (normTarget && !targetFound) {
    return { ok: false, reason: `归档中未找到预期的可执行文件：${normTarget.normalized}` };
  }
  return { ok: true, count: entries.length, totalBytes, targetRawPath, entries };
}

function runSpawnCapture(cmd, args, { maxBytes = MAX_LISTING_OUTPUT_BYTES, timeoutMs = 60000, onChild } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      return resolve({ code: -1, stdout: '', stderr: String(e?.message || e), overflow: false });
    }
    if (typeof onChild === 'function') {
      try { onChild(child); } catch {}
    }
    let stdout = '';
    let stderr = '';
    let outBytes = 0;
    let overflow = false;
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      try { child.kill('SIGKILL'); } catch {}
      finish({ code: -1, stdout, stderr: '命令执行超时', overflow });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk) => {
      if (overflow) return;
      outBytes += chunk.length;
      if (outBytes > maxBytes) {
        overflow = true;
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
        try { child.kill('SIGKILL'); } catch {}
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString('utf8');
    });
    child.on('error', (e) => finish({ code: -1, stdout, stderr: String(e?.message || e), overflow }));
    child.on('close', (code) => finish({ code: typeof code === 'number' ? code : -1, stdout, stderr, overflow }));
  });
}

function verifyExtractedTree(rootDir, { maxEntries, maxUnpackedBytes }) {
  const realRoot = fs.realpathSync(rootDir);
  let count = 0;
  let totalBytes = 0;
  const walk = (dir) => {
    const names = fs.readdirSync(dir);
    for (const name of names) {
      count += 1;
      if (count > maxEntries) {
        return { ok: false, reason: `解包后文件数超过安全上限（${maxEntries}）` };
      }
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        return { ok: false, reason: `解包后发现不允许的符号链接：${name}` };
      }
      const realFull = fs.realpathSync(full);
      if (!realFull.startsWith(realRoot + path.sep)) {
        return { ok: false, reason: `解包后文件路径越界：${name}` };
      }
      if (st.isDirectory()) {
        const sub = walk(full);
        if (!sub.ok) return sub;
      } else if (st.isFile()) {
        totalBytes += st.size;
        if (totalBytes > maxUnpackedBytes) {
          return { ok: false, reason: '解包后实际总大小超过安全上限' };
        }
      } else {
        return { ok: false, reason: `解包后发现不允许的特殊文件：${name}` };
      }
    }
    return { ok: true };
  };
  const res = walk(realRoot);
  if (!res.ok) return res;
  return { ok: true, count, totalBytes };
}

export function isSafeRelativeBinPath(relPath) {
  if (typeof relPath !== 'string' || !relPath) return false;
  if (relPath.startsWith('/') || relPath.includes('\\') || CONTROL_CHAR_RE.test(relPath)) return false;
  const parts = relPath.split('/');
  return parts.length > 0 && parts.every((p) => p && p !== '.' && p !== '..');
}

export async function extractArchiveSafely({
  archivePath,
  extractDir,
  mode = 'single-binary',
  targetEntry,
  destBinRelPath,
  stripPrefix = '',
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxUnpackedBytes = DEFAULT_MAX_UNPACKED_BYTES,
  onChild,
} = {}) {
  if (!isSafeRelativeBinPath(destBinRelPath)) {
    return { ok: false, msg: '目标可执行路径配置不合法' };
  }
  const listing = await runSpawnCapture('tar', ['-tzvf', archivePath], {
    maxBytes: MAX_LISTING_OUTPUT_BYTES,
    timeoutMs: 60000,
    onChild,
  });
  if (listing.overflow) {
    return { ok: false, msg: '归档条目清单过大，已拒绝解包' };
  }
  if (listing.code !== 0) {
    return { ok: false, msg: `读取归档清单失败：${redactSecrets(listing.stderr || '').trim().slice(0, 200) || `退出码 ${listing.code}`}` };
  }
  const check = inspectTarEntries(listing.stdout, {
    maxEntries,
    maxUnpackedBytes,
    mode,
    targetEntry,
    stripPrefix,
  });
  if (!check.ok) {
    return { ok: false, msg: check.reason };
  }

  fs.mkdirSync(extractDir, { recursive: true });
  const realExtract = fs.realpathSync(extractDir);
  if (mode === 'single-binary') {
    const tmpUnpack = path.join(extractDir, '.unpack');
    fs.mkdirSync(tmpUnpack, { recursive: true });
    const tx = await runSpawnCapture(
      'tar',
      ['-xzf', archivePath, '-C', tmpUnpack, '--no-same-owner', '--no-same-permissions', '--', check.targetRawPath],
      { timeoutMs: 120000, onChild },
    );
    if (tx.code !== 0) {
      return { ok: false, msg: `解包失败：${redactSecrets(tx.stderr || '').trim().slice(0, 200) || `退出码 ${tx.code}`}` };
    }
    const post = verifyExtractedTree(tmpUnpack, { maxEntries, maxUnpackedBytes });
    if (!post.ok) return { ok: false, msg: post.reason };
    const norm = normalizeTarEntryPath(targetEntry);
    const extractedFile = path.join(tmpUnpack, ...norm.normalized.split('/'));
    const st = fs.lstatSync(extractedFile, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.isSymbolicLink()) {
      return { ok: false, msg: '解包后未找到预期的常规可执行文件' };
    }
    const destFull = path.join(realExtract, ...destBinRelPath.split('/'));
    fs.mkdirSync(path.dirname(destFull), { recursive: true });
    fs.renameSync(extractedFile, destFull);
    fs.chmodSync(destFull, 0o755);
    fs.rmSync(tmpUnpack, { recursive: true, force: true });
    return { ok: true, binPath: destFull, count: post.count, totalBytes: post.totalBytes };
  }

  // directory-bundle：保留安全前缀目录结构（如 dist-package/），保留包内可执行位
  const tx = await runSpawnCapture(
    'tar',
    ['-xzf', archivePath, '-C', realExtract, '--no-same-owner'],
    { timeoutMs: 180000, onChild },
  );
  if (tx.code !== 0) {
    return { ok: false, msg: `解包失败：${redactSecrets(tx.stderr || '').trim().slice(0, 200) || `退出码 ${tx.code}`}` };
  }
  const post = verifyExtractedTree(realExtract, { maxEntries, maxUnpackedBytes });
  if (!post.ok) return { ok: false, msg: post.reason };
  const destFull = path.join(realExtract, ...destBinRelPath.split('/'));
  const st = fs.lstatSync(destFull, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.isSymbolicLink()) {
    return { ok: false, msg: `解包后未找到预期入口文件：${destBinRelPath}` };
  }
  if ((st.mode & 0o111) === 0) fs.chmodSync(destFull, 0o755);
  return { ok: true, binPath: destFull, count: post.count, totalBytes: post.totalBytes };
}

export function fetchOfficialJsonWithCurl(url, {
  proxy = '',
  maxTime = 20,
  maxBytes = 2 * 1024 * 1024,
  onChild,
  allowLoopbackForTest = false,
} = {}) {
  const urlCheck = validateHttpsArchiveUrl(url, { allowLoopbackForTest });
  if (!urlCheck.ok) return Promise.resolve({ ok: false, status: 0, msg: urlCheck.msg });
  const proto = allowLoopbackForTest && isLoopbackHost(new URL(urlCheck.url).hostname) && urlCheck.url.startsWith('http:')
    ? '=http'
    : '=https';
  let cfgText = `url = "${escCurlCfg(urlCheck.url)}"\n`;
  cfgText += 'header = "Accept: application/vnd.github+json"\n';
  cfgText += 'header = "User-Agent: orca-console/1.0"\n';
  if (proxy) cfgText += `proxy = "${escCurlCfg(proxy)}"\n`;
  const args = ['-q', '--proto', proto, '--proto-redir', proto, '-sS', '-L', '--max-redirs', '3', '--max-time', String(Math.max(5, Math.min(60, maxTime)))];
  if (proto === '=https') args.push('--tlsv1.2');
  args.push('--write-out', '\n%{http_code}', '--config', '-');

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('curl', args, { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      return resolve({ ok: false, status: 0, msg: redactSecrets(String(e?.message || e)) });
    }
    if (typeof onChild === 'function') {
      try { onChild(child); } catch {}
    }
    let out = '';
    let err = '';
    let bytes = 0;
    let overflow = false;
    child.stdin?.on('error', () => {});
    child.stdout?.on('data', (c) => {
      if (overflow) return;
      bytes += c.length;
      if (bytes > maxBytes) {
        overflow = true;
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
        try { child.kill('SIGKILL'); } catch {}
        return;
      }
      out += c.toString('utf8');
    });
    child.stderr?.on('data', (c) => { if (err.length < 2048) err += c.toString('utf8'); });
    child.on('error', (e) => resolve({ ok: false, status: 0, msg: redactSecrets(String(e?.message || e)) }));
    child.on('close', (code) => {
      if (overflow) return resolve({ ok: false, status: 0, msg: '官方元数据响应过大，已中止' });
      const idx = out.lastIndexOf('\n');
      const status = idx >= 0 ? parseInt(out.slice(idx + 1).trim(), 10) || 0 : 0;
      const body = idx >= 0 ? out.slice(0, idx) : out;
      if (code !== 0) {
        const cleanErr = redactSecrets(err.trim()).slice(0, 180);
        return resolve({ ok: false, status, msg: `请求官方源失败（curl 退出码 ${code}${cleanErr ? `：${cleanErr}` : ''}）` });
      }
      if (status < 200 || status >= 300) {
        return resolve({ ok: false, status, msg: `官方源返回 HTTP ${status}` });
      }
      try {
        return resolve({ ok: true, status, json: JSON.parse(body) });
      } catch {
        return resolve({ ok: false, status, msg: '官方源返回的 JSON 格式无效' });
      }
    });
    try { child.stdin.end(cfgText); } catch {}
  });
}

export function downloadFileWithCurl(url, destFile, {
  proxy = '',
  maxBytes = DEFAULT_MAX_ARCHIVE_BYTES,
  maxTime = 300,
  maxRedirs = 5,
  onChild,
  allowLoopbackForTest = false,
} = {}) {
  const urlCheck = validateHttpsArchiveUrl(url, { allowLoopbackForTest });
  if (!urlCheck.ok) return Promise.resolve({ ok: false, msg: urlCheck.msg });
  const proto = allowLoopbackForTest && isLoopbackHost(new URL(urlCheck.url).hostname) && urlCheck.url.startsWith('http:')
    ? '=http'
    : '=https';
  let cfgText = `url = "${escCurlCfg(urlCheck.url)}"\n`;
  cfgText += 'header = "User-Agent: orca-console/1.0"\n';
  if (proxy) cfgText += `proxy = "${escCurlCfg(proxy)}"\n`;
  const args = [
    '-q',
    '--proto', proto,
    '--proto-redir', proto,
    '-fsSL',
    '--max-redirs', String(Math.max(0, Math.min(8, maxRedirs))),
    '--max-filesize', String(maxBytes),
    '--max-time', String(Math.max(10, Math.min(900, maxTime))),
  ];
  if (proto === '=https') args.push('--tlsv1.2');
  args.push('-o', destFile, '--config', '-');

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('curl', args, { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      return resolve({ ok: false, msg: redactSecrets(String(e?.message || e)) });
    }
    if (typeof onChild === 'function') {
      try { onChild(child); } catch {}
    }
    let err = '';
    child.stdin?.on('error', () => {});
    child.stderr?.on('data', (c) => { if (err.length < 2048) err += c.toString('utf8'); });
    child.on('error', (e) => resolve({ ok: false, msg: redactSecrets(String(e?.message || e)) }));
    child.on('close', (code) => {
      if (code !== 0) {
        const cleanErr = redactSecrets(err.trim()).slice(0, 180);
        return resolve({ ok: false, msg: `curl 退出码 ${code}${cleanErr ? `：${cleanErr}` : ''}` });
      }
      let size = 0;
      try { size = fs.statSync(destFile).size; } catch {
        return resolve({ ok: false, msg: '下载完成后未找到归档文件' });
      }
      if (size <= 0) return resolve({ ok: false, msg: '下载文件为空' });
      if (size > maxBytes) {
        try { fs.unlinkSync(destFile); } catch {}
        return resolve({ ok: false, msg: '下载文件超过安全体积上限' });
      }
      return resolve({ ok: true, size });
    });
    try { child.stdin.end(cfgText); } catch {}
  });
}
