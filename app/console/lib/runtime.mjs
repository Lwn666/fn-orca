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
export function resolveServerDir(pkgvar, appdest) {
  const varServer = path.join(pkgvar, 'server');
  const appServer = path.join(appdest, 'server');
  const varOk = isCompleteServerDir(varServer);
  const appOk = isCompleteServerDir(appServer);
  let useVar = varOk;
  if (varOk && appOk) {
    const varVer = readServerVersion(varServer);
    const appVer = readServerVersion(appServer);
    if (appVer && varVer && semverCmp(appVer, varVer) > 0) {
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
