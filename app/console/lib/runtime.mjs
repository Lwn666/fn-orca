// Orca 服务端目录解析（优先可写数据目录，回退随包安装目录）与端口冲突校验。
import fs from 'node:fs';
import path from 'node:path';

export function isExecutableFile(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findServerNode(serverDir) {
  const runtimesDir = path.join(serverDir, 'runtimes');
  try {
    for (const name of fs.readdirSync(runtimesDir).sort()) {
      const cand = path.join(runtimesDir, name, 'bin', 'node');
      if (isExecutableFile(cand)) return cand;
    }
  } catch {}
  return '';
}

export function isCompleteServerDir(serverDir) {
  if (!serverDir) return false;
  return isExecutableFile(path.join(serverDir, 'bin', 'orca-ide'))
    && fs.existsSync(path.join(serverDir, 'orcad', 'out', 'cli', 'index.js'))
    && !!findServerNode(serverDir);
}

export function normVer(v) {
  return String(v || '').trim().replace(/^orca\s+/i, '').replace(/^v/i, '');
}

export function semverCmp(a, b) {
  const pa = normVer(a).split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
  const pb = normVer(b).split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

export function readServerVersion(serverDir) {
  try {
    const first = fs.readFileSync(path.join(serverDir, 'VERSION'), 'utf8').trim().split('\n')[0];
    return normVer(first);
  } catch {
    return '';
  }
}

// 在线自更新写入 ${TRIM_PKGVAR}/server，不再改动安装目录 ${TRIM_APPDEST}/server。
// 启动时若随包安装目录版本严格高于可写目录版本（如应用中心升级了 FPK），优先使用内置新版；
// 否则优先使用可写目录中的完整服务端，缺失或不完整时回退到随包安装目录。
// 网页模式仅在明确指定同版随包资源时改变平局选择。
export function resolveServerDir(pkgvar, appdest, preferBundledVersion = null) {
  const varServer = path.join(pkgvar, 'server');
  const appServer = path.join(appdest, 'server');
  const varOk = isCompleteServerDir(varServer);
  const appOk = isCompleteServerDir(appServer);
  let useVar = varOk;
  if (varOk && appOk) {
    const varVer = readServerVersion(varServer);
    const appVer = readServerVersion(appServer);
    if (appVer && varVer && (semverCmp(appVer, varVer) > 0 || (appVer === varVer && appVer === preferBundledVersion))) {
      useVar = false;
    } else if (appVer && !varVer) {
      useVar = false;
    }
  }
  const dir = useVar ? varServer : appServer;
  return {
    dir,
    source: useVar ? 'pkgvar' : 'appdest',
    orcaBin: path.join(dir, 'bin', 'orca-ide'),
    versionFile: path.join(dir, 'VERSION'),
    nodeBin: findServerNode(dir),
  };
}

export function validatePortPair(orcaPort, consolePort) {
  if (!Number.isInteger(orcaPort) || orcaPort < 1025 || orcaPort > 65535) {
    return `Orca 服务端端口无效：${orcaPort}（范围应为 1025–65535）`;
  }
  if (!Number.isInteger(consolePort) || consolePort < 1025 || consolePort > 65535) {
    return `控制台直连端口无效：${consolePort}（范围应为 1025–65535）`;
  }
  if (orcaPort === consolePort) {
    return `端口冲突：Orca 服务端端口与控制台直连端口不能相同（均为 ${orcaPort}）`;
  }
  return null;
}

// 在同一文件系统内替换已校验的运行时。只有成功安装新目录后，才允许在回滚时移除它。
export async function installRuntime({ current, staged, previous, wasRunning, stop, startAndWait }) {
  const backup = `${current}.old-${Date.now()}`;
  const original = fs.statSync(current, { throwIfNoEntry: false });
  let moved = false;
  let installed = false;
  await stop();
  try {
    if (original) {
      fs.renameSync(current, backup);
      moved = true;
    }
    fs.renameSync(staged, current);
    installed = true;
    await startAndWait();
  } catch (error) {
    const failure = `${installed ? '新版 Orca 启动失败' : '替换服务端目录失败'}：${error.message || error}`;
    try {
      if (installed) {
        await stop();
        fs.rmSync(current, { recursive: true, force: true });
      }
      if (moved) fs.renameSync(backup, current);
      const restored = fs.statSync(current, { throwIfNoEntry: false });
      if (original?.dev !== restored?.dev || original?.ino !== restored?.ino) {
        throw new Error('可写服务端目录未恢复到升级前状态');
      }
      if (wasRunning) {
        if (!isCompleteServerDir(previous)) throw new Error(`旧服务端目录不完整：${previous}`);
        await startAndWait();
      }
    } catch (recovery) {
      throw new Error(`${failure}；恢复失败：${recovery.message || recovery}`, { cause: error });
    }
    throw new Error(`${failure}；${wasRunning ? '已回滚并恢复运行' : '已回滚，保持停机'}`, { cause: error });
  }
  if (moved) {
    try { fs.rmSync(backup, { recursive: true, force: true }); } catch { /* 启动时清理 */ }
  }
}

export function officialRelease(version, arch) {
  const v = String(version).trim().replace(/^v/i, '');
  if (!/^\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?$/.test(v) || v.includes('..')) throw new Error('版本号格式不正确');
  if (!['x64', 'arm64'].includes(arch)) throw new Error('不支持的架构');
  const base = 'https://github.com/stablyai/orca/releases/download/v' + v + '/';
  const assetName = 'orca-server-linux-' + arch + '.tar.gz';
  return { version: v, tag: 'v' + v, assetName, size: null,
    tarballUrl: base + assetName, sumsUrl: base + 'orca-server-sha256sums.txt' };
}

export async function verifyArchive(rel, actual, fetchOfficial) {
  const sums = await fetchOfficial(rel.sumsUrl);
  if (!sums.ok || sums.status !== 200) throw new Error('无法获取 GitHub 官方校验文件，更新已停止');
  const matches = sums.body.split(/\r?\n/).map(line => line.trim().match(/^([0-9a-f]{64})\s+\*?(\S+)$/i))
    .filter(m => m && m[2] === rel.assetName);
  if (matches.length !== 1 || matches[0][1].toLowerCase() !== actual) throw new Error('官方 SHA-256 校验失败或架构不匹配');
}

export function latestOfficialTag(head) {
  const location = head.headers?.find(line => /^location:/i.test(line));
  const match = location?.trim().match(/^location:\s*https:\/\/github\.com\/stablyai\/orca\/releases\/tag\/(v[^/]+)$/i);
  if (!head.ok || head.status < 300 || head.status >= 400 || !match) throw new Error('无法确认 GitHub 官方最新版本，请检查网络或代理');
  return match[1];
}
