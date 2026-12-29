// Agent 一键安装与托管管理模块（零依赖，面向 fnOS 非 root 服务用户）。
// 约束：
//   1. 仅使用已核实的官方 npm 包安装到控制台可写托管目录（${TRIM_PKGVAR}/managed-agents/<agentId>）。
//   2. 严格白名单校验 agentId / action / registry，所有外部命令使用 spawn 参数数组（禁用 shell）。
//   3. 安装/更新采用临时 staging 目录 + 原子替换，失败/取消时保留原有可用托管版本。
//   4. 卸载仅清理托管目录内受管文件，绝不删除系统/外部安装或用户配置/登录态（${TRIM_PKGVAR}/agents/<agentId>）。
//   5. 无可靠官方 npm 包或仅提供远程 shell 脚本的 Agent 显式标记为不支持一键安装，附手动安装说明。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { AGENT_BY_ID, REGISTRY, probeBinary, safeBasePath } from './agents.mjs';
import { atomicWrite } from './settings.mjs';
import { redactSecrets } from './relay.mjs';

export const MANAGED_META_FILE = '.orca-managed.json';
export const INSTALL_ACTIONS = Object.freeze(['install', 'update', 'uninstall']);
export const DEFAULT_TIMEOUT_MS = 180000;
export const DEFAULT_MIN_FREE_BYTES = 150 * 1024 * 1024;
export const MAX_LOG_LINES = 250;
export const MAX_LOG_BYTES = 32768;
export const MAX_TASK_HISTORY = 50;
export const MAX_CONCURRENT_TASKS = 2;

const NPM_RUNTIME_CANDIDATES = [
  '/var/apps/nodejs_v24/target/bin',
  '/var/apps/nodejs_v22/target/bin',
  '/var/apps/nodejs_v26/target/bin',
  '/usr/local/bin',
  '/usr/bin',
];

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

// 已核实的 28 种 Agent 官方安装方式目录（与 lib/agents.mjs REGISTRY 一一对应）
export const INSTALL_CATALOG = Object.freeze({
  claude: {
    supported: true,
    method: 'npm',
    package: '@anthropic-ai/claude-code',
    binNames: ['claude'],
    ignoreScripts: false,
    minNode: '18.0.0',
    manualUrl: 'https://www.npmjs.com/package/@anthropic-ai/claude-code',
    manualCmd: 'npm install -g @anthropic-ai/claude-code',
    note: 'Anthropic 官方 npm 包，安装到托管目录后自动生成包装脚本接入 Orca。',
  },
  dsh: {
    supported: true,
    method: 'npm',
    package: '@deepseek-ai/dsh',
    binNames: ['dsh'],
    ignoreScripts: false,
    minNode: '20.0.0',
    manualUrl: 'https://github.com/deepseek-ai/dsh',
    manualCmd: 'npm install -g @deepseek-ai/dsh',
    note: 'DeepSeek Harness 官方 npm 包，运行时依赖 Node.js。',
  },
  codex: {
    supported: true,
    method: 'npm',
    package: '@openai/codex',
    binNames: ['codex'],
    ignoreScripts: false,
    minNode: '18.0.0',
    manualUrl: 'https://www.npmjs.com/package/@openai/codex',
    manualCmd: 'npm install -g @openai/codex',
    note: 'OpenAI Codex 官方 npm 包（含平台原生二进制，需网络畅通）。',
  },
  opencode: {
    supported: true,
    method: 'npm',
    package: '@opencode/cli',
    binNames: ['opencode'],
    ignoreScripts: false,
    minNode: '18.0.0',
    manualUrl: 'https://opencode.ai',
    manualCmd: 'npm install -g @opencode/cli',
    note: 'OpenCode 官方 npm 包（安装脚本会拉取平台原生二进制）。',
  },
  gemini: {
    supported: true,
    method: 'npm',
    package: '@google/gemini-cli',
    binNames: ['gemini'],
    ignoreScripts: false,
    minNode: '20.0.0',
    manualUrl: 'https://geminicli.com',
    manualCmd: 'npm install -g @google/gemini-cli',
    note: 'Google Gemini CLI 官方 npm 包。',
  },
  qwen: {
    supported: true,
    method: 'npm',
    package: '@qwen-code/qwen-code',
    binNames: ['qwen'],
    ignoreScripts: false,
    minNode: '20.0.0',
    manualUrl: 'https://qwenlm.github.io/qwen-code-docs/',
    manualCmd: 'npm install -g @qwen-code/qwen-code',
    note: 'Qwen Code 官方 npm 包。',
  },
  kimi: {
    supported: true,
    method: 'npm',
    package: '@moonshot-ai/kimi-code',
    binNames: ['kimi'],
    ignoreScripts: false,
    minNode: '22.19.0',
    manualUrl: 'https://code.kimi.com',
    manualCmd: 'npm install -g @moonshot-ai/kimi-code',
    note: 'Kimi Code 官方 npm 包（官方建议 Node.js >= 22.19）。',
  },
  grok: {
    supported: true,
    method: 'npm',
    package: '@xai-official/grok',
    binNames: ['grok'],
    ignoreScripts: false,
    minNode: '18.0.0',
    manualUrl: 'https://www.npmjs.com/package/@xai-official/grok',
    manualCmd: 'npm install -g @xai-official/grok',
    note: 'xAI 官方 Grok CLI npm 包。',
  },
  'cursor-agent': {
    supported: false,
    method: 'manual',
    package: null,
    binNames: ['cursor-agent'],
    manualUrl: 'https://cursor.com',
    manualCmd: 'curl https://cursor.com/install -fsS | bash',
    note: '官方仅提供远程 shell 安装脚本，控制台不自动执行未校验的远程脚本，请手动安装后扫描或填写路径。',
  },
  aider: {
    supported: false,
    method: 'manual',
    package: null,
    binNames: ['aider'],
    manualUrl: 'https://aider.chat/docs/install.html',
    manualCmd: 'pipx install aider-chat',
    note: '依赖宿主 Python / pipx 环境（非 npm 包），请手动安装后回到本页重新扫描或填写路径。',
  },
  amp: {
    supported: true,
    method: 'npm',
    package: '@ampcode/cli',
    binNames: ['amp'],
    ignoreScripts: false,
    minNode: '18.0.0',
    manualUrl: 'https://ampcode.com',
    manualCmd: 'npm install -g @ampcode/cli',
    note: 'Amp 官方 npm 包。',
  },
  goose: {
    supported: false,
    method: 'manual',
    package: null,
    binNames: ['goose'],
    manualUrl: 'https://block.github.io/goose/',
    manualCmd: '请参考 Block Goose 官方文档下载安装',
    note: '官方通过独立脚本或二进制包分发（无官方 npm CLI 包），请手动安装后填写可执行文件路径。',
  },
  droid: {
    supported: true,
    method: 'npm',
    package: '@factory/cli',
    binNames: ['droid'],
    ignoreScripts: false,
    minNode: '18.0.0',
    manualUrl: 'https://factory.ai',
    manualCmd: 'npm install -g @factory/cli',
    note: 'Factory Droid 官方 npm 包。',
  },
  hermes: {
    supported: false,
    method: 'manual',
    package: null,
    binNames: ['hermes'],
    manualUrl: 'https://hermes-agent.nousresearch.com',
    manualCmd: 'curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash',
    note: '官方仅提供远程 shell 安装脚本，控制台不自动执行未校验的远程脚本，请手动安装后扫描。',
  },
  pi: {
    supported: true,
    method: 'npm',
    package: '@earendil-works/pi-coding-agent',
    binNames: ['pi'],
    ignoreScripts: true,
    minNode: '22.19.0',
    manualUrl: 'https://pi.dev',
    manualCmd: 'npm install -g --ignore-scripts @earendil-works/pi-coding-agent',
    note: 'Pi 官方 npm 包（按官方建议默认使用 --ignore-scripts，建议 Node.js >= 22.19）。',
  },
  omp: {
    supported: true,
    method: 'npm',
    package: '@oh-my-pi/pi-coding-agent',
    binNames: ['omp'],
    ignoreScripts: false,
    minNode: '20.0.0',
    manualUrl: 'https://omp.sh',
    manualCmd: 'npm install -g @oh-my-pi/pi-coding-agent',
    note: 'oh-my-pi 官方 npm 包。',
  },
  copilot: {
    supported: true,
    method: 'npm',
    package: '@github/copilot',
    binNames: ['copilot'],
    ignoreScripts: false,
    minNode: '22.0.0',
    manualUrl: 'https://www.npmjs.com/package/@github/copilot',
    manualCmd: 'npm install -g @github/copilot',
    note: 'GitHub Copilot CLI 官方 npm 包。',
  },
  kiro: {
    supported: false,
    method: 'manual',
    package: null,
    binNames: ['kiro-cli', 'kiro'],
    manualUrl: 'https://kiro.dev',
    manualCmd: 'curl -fsSL https://cli.kiro.dev/install | bash',
    note: '官方仅提供远程 shell 安装脚本并依赖 unzip 等系统工具，请手动安装后扫描。',
  },
  muse: {
    supported: false,
    method: 'manual',
    package: null,
    binNames: ['muse'],
    manualUrl: 'https://dev.meta.ai/docs/muse-code',
    manualCmd: 'curl -fsSL https://dev.meta.ai/install.sh | bash',
    note: '官方仅提供远程 shell 安装脚本，控制台不自动执行未校验的远程脚本，请手动安装后扫描。',
  },
  antigravity: {
    supported: false,
    method: 'manual',
    package: null,
    binNames: ['agy', 'antigravity'],
    manualUrl: 'https://antigravity.google',
    manualCmd: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    note: '官方仅提供远程 shell 安装脚本，控制台不自动执行未校验的远程脚本，请手动安装后扫描。',
  },
  devin: {
    supported: false,
    method: 'manual',
    package: null,
    binNames: ['devin'],
    manualUrl: 'https://devin.ai',
    manualCmd: 'curl -fsSL https://cli.devin.ai/install.sh | bash',
    note: '官方推荐安装脚本且对 glibc >= 2.28 有要求；暂不通过控制台自动安装，请核对后手动安装。',
  },
  zcode: {
    supported: false,
    method: 'manual',
    package: null,
    binNames: ['zcode'],
    manualUrl: 'https://zcode-ai.com',
    manualCmd: '请参考 ZCode 官方文档安装',
    note: '暂未核实唯一官方 npm CLI 包，请在官方文档确认安装方式后手动添加路径。',
  },
  kilo: {
    supported: true,
    method: 'npm',
    package: '@kilocode/cli',
    binNames: ['kilo'],
    ignoreScripts: false,
    minNode: '18.0.0',
    manualUrl: 'https://kilo.ai',
    manualCmd: 'npm install -g @kilocode/cli',
    note: 'Kilo Code 官方 npm 包。',
  },
  cline: {
    supported: true,
    method: 'npm',
    package: 'cline',
    binNames: ['cline'],
    ignoreScripts: false,
    minNode: '18.0.0',
    manualUrl: 'https://cline.bot',
    manualCmd: 'npm install -g cline',
    note: 'Cline 官方 npm 包。',
  },
  continue: {
    supported: true,
    method: 'npm',
    package: '@continuedev/cli',
    binNames: ['cn', 'continue'],
    ignoreScripts: false,
    minNode: '18.0.0',
    manualUrl: 'https://www.continue.dev',
    manualCmd: 'npm install -g @continuedev/cli',
    note: 'Continue 官方 npm 包（可执行名为 cn，控制台会生成 continue 包装脚本接入 Orca）。',
  },
  codebuddy: {
    supported: true,
    method: 'npm',
    package: '@tencent-ai/codebuddy-code',
    binNames: ['codebuddy'],
    ignoreScripts: false,
    minNode: '18.20.0',
    manualUrl: 'https://www.codebuddy.ai',
    manualCmd: 'npm install -g @tencent-ai/codebuddy-code',
    note: '腾讯 CodeBuddy 官方 npm 包（Node.js >= 18.20）。',
  },
  'command-code': {
    supported: true,
    method: 'npm',
    package: 'command-code',
    binNames: ['cmd', 'command-code'],
    ignoreScripts: false,
    minNode: '22.0.0',
    manualUrl: 'https://commandcode.ai',
    manualCmd: 'npm install -g command-code',
    note: 'Command Code 官方 npm 包（可执行名为 cmd，建议 Node.js >= 22，控制台会生成 command-code 包装脚本）。',
  },
  augment: {
    supported: true,
    method: 'npm',
    package: '@augmentcode/auggie',
    binNames: ['auggie'],
    ignoreScripts: false,
    minNode: '18.0.0',
    manualUrl: 'https://www.augmentcode.com',
    manualCmd: 'npm install -g @augmentcode/auggie',
    note: 'Augment Code Auggie 官方 npm 包。',
  },
});

export function getInstallSpec(agentId) {
  if (!agentId || !Object.prototype.hasOwnProperty.call(AGENT_BY_ID, agentId)) return null;
  if (!Object.prototype.hasOwnProperty.call(INSTALL_CATALOG, agentId)) return null;
  return INSTALL_CATALOG[agentId];
}

export function isInsideDir(baseDir, candidate) {
  if (!baseDir || !candidate) return false;
  const base = path.resolve(baseDir);
  const target = path.resolve(candidate);
  return target.startsWith(base + path.sep);
}

function realOrResolved(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

export function managedAgentDir(managedRoot, agentId) {
  if (!agentId || !Object.prototype.hasOwnProperty.call(AGENT_BY_ID, agentId)) {
    throw new Error(`未知 agent：${agentId}`);
  }
  const root = path.resolve(managedRoot);
  const dir = path.resolve(root, agentId);
  if (!isInsideDir(root, dir)) {
    throw new Error('托管目录路径越界');
  }
  return dir;
}

export function isManagedPath(managedRoot, targetPath) {
  if (!managedRoot || !targetPath) return false;
  const realRoot = realOrResolved(managedRoot);
  try {
    fs.lstatSync(targetPath);
    const realTarget = realOrResolved(targetPath);
    return isInsideDir(realRoot, realTarget);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      return isInsideDir(path.resolve(managedRoot), path.resolve(targetPath))
        || isInsideDir(realRoot, path.resolve(targetPath));
    }
    return false;
  }
}

export function readManagedMeta(managedRoot, agentId) {
  try {
    const dir = managedAgentDir(managedRoot, agentId);
    const metaFile = path.join(dir, MANAGED_META_FILE);
    const raw = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (!raw || typeof raw !== 'object' || raw.managed !== true) return null;
    return raw;
  } catch {
    return null;
  }
}

function isExecutableFile(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findManagedBinaryInDir(dir, agent) {
  if (!dir || !agent) return '';
  const spec = getInstallSpec(agent.id);
  const names = [];
  for (const n of [...(spec?.binNames || []), agent.cmd, ...(agent.aliases || [])]) {
    if (n && !names.includes(n)) names.push(n);
  }
  const realDir = realOrResolved(dir);
  for (const name of names) {
    if (name.includes('/') || name.includes('\\') || name.includes('..')) continue;
    const cand = path.join(dir, 'node_modules', '.bin', name);
    if (!isExecutableFile(cand)) continue;
    const realCand = realOrResolved(cand);
    if (!isInsideDir(realDir, realCand)) continue;
    return cand;
  }
  return '';
}

export function findManagedBinary(managedRoot, agent) {
  if (!managedRoot || !agent) return '';
  try {
    const dir = managedAgentDir(managedRoot, agent.id);
    if (!fs.existsSync(dir)) return '';
    return findManagedBinaryInDir(dir, agent);
  } catch {
    return '';
  }
}

export function readPackageVersion(dir, pkgName) {
  if (!dir || !pkgName) return '';
  try {
    const parts = pkgName.split('/');
    const pkgJson = path.join(dir, 'node_modules', ...parts, 'package.json');
    const realDir = realOrResolved(dir);
    const realPkg = realOrResolved(pkgJson);
    if (!isInsideDir(realDir, realPkg)) return '';
    const data = JSON.parse(fs.readFileSync(pkgJson, 'utf8'));
    return typeof data?.version === 'string' ? data.version.trim().slice(0, 64) : '';
  } catch {
    return '';
  }
}

export function classifyInstallSource({ managedRoot, agent, configuredPath = '', candidates = [] }) {
  const managedPath = findManagedBinary(managedRoot, agent);
  const meta = managedPath ? readManagedMeta(managedRoot, agent.id) : null;
  const managedVersion = meta?.version || (managedPath && getInstallSpec(agent.id)?.package ? readPackageVersion(managedAgentDir(managedRoot, agent.id), getInstallSpec(agent.id).package) : '');
  const systemCandidates = (candidates || []).filter((c) => c && c.source !== 'managed' && !isManagedPath(managedRoot, c.path));
  const runnableSystem = systemCandidates.find((c) => c.runnable);
  const configuredIsManaged = !!(configuredPath && isManagedPath(managedRoot, configuredPath) && managedPath);
  const configuredIsSystem = !!(configuredPath && !isManagedPath(managedRoot, configuredPath) && isExecutableFile(configuredPath));

  let installSource = 'missing';
  let activePath = '';
  let activeVersion = '';
  if (configuredIsManaged) {
    installSource = 'managed';
    activePath = managedPath;
    activeVersion = managedVersion || (candidates.find((c) => c.path === managedPath)?.version || '');
  } else if (configuredIsSystem) {
    installSource = 'system';
    activePath = configuredPath;
    activeVersion = candidates.find((c) => c.path === configuredPath)?.version || '';
  } else if (managedPath) {
    installSource = 'managed';
    activePath = managedPath;
    activeVersion = managedVersion || (candidates.find((c) => c.path === managedPath)?.version || '');
  } else if (runnableSystem) {
    installSource = 'system';
    activePath = runnableSystem.path;
    activeVersion = runnableSystem.version || '';
  }
  return {
    installSource,
    activePath,
    activeVersion,
    managedInstalled: !!managedPath,
    managedPath,
    managedVersion,
    systemPath: configuredIsSystem ? configuredPath : (runnableSystem?.path || ''),
    systemVersion: (configuredIsSystem ? (candidates.find((c) => c.path === configuredPath)?.version || '') : (runnableSystem?.version || '')),
  };
}

export const NPM_REGISTRY_PRESETS = Object.freeze([
  { id: 'official', label: '官方默认（registry.npmjs.org）', url: '' },
  { id: 'npmmirror', label: 'npmmirror（阿里云）', url: 'https://registry.npmmirror.com/' },
  { id: 'tencent', label: '腾讯云镜像', url: 'https://mirrors.cloud.tencent.com/npm/' },
  { id: 'huawei', label: '华为云镜像', url: 'https://mirrors.huaweicloud.com/repository/npm/' },
]);

export function stripUrlCredentials(raw) {
  try {
    const u = new URL(String(raw ?? '').trim());
    return `${u.origin}${u.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}

export function validateRegistryUrl(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return { ok: true, url: '' };
  if (s.length > 300 || /[\s\x00-\x1f\x7f]/.test(s)) {
    return { ok: false, msg: 'npm 镜像地址格式不合法（不能包含空格或控制字符）' };
  }
  try {
    const u = new URL(s);
    if (!['http:', 'https:'].includes(u.protocol) || !u.hostname) {
      return { ok: false, msg: 'npm 镜像地址必须为 http:// 或 https://' };
    }
    if (u.username || u.password) {
      return { ok: false, msg: 'npm 镜像地址不能包含用户名或密码凭据' };
    }
    if (u.search || u.hash) {
      return { ok: false, msg: 'npm 镜像地址不能包含查询参数或锚点' };
    }
    return { ok: true, url: u.href };
  } catch {
    return { ok: false, msg: 'npm 镜像地址不是合法 URL' };
  }
}

export function checkDiskSpace(dir, minBytes = DEFAULT_MIN_FREE_BYTES) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (typeof fs.statfsSync !== 'function') return { ok: true, freeBytes: null };
    const st = fs.statfsSync(dir);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    if (!Number.isFinite(freeBytes)) return { ok: true, freeBytes: null };
    if (freeBytes < minBytes) {
      const mb = Math.floor(freeBytes / 1048576);
      const needMb = Math.ceil(minBytes / 1048576);
      return { ok: false, freeBytes, msg: `磁盘可用空间不足（剩余约 ${mb} MB，至少需要 ${needMb} MB）` };
    }
    return { ok: true, freeBytes };
  } catch {
    return { ok: true, freeBytes: null };
  }
}

export function findNpmRuntime(opts = {}) {
  const extraDirs = [];
  if (opts.npmBin) {
    if (isExecutableFile(opts.npmBin)) {
      return { ok: true, npmBin: opts.npmBin, npmDir: path.dirname(opts.npmBin) };
    }
    return { ok: false, npmBin: '', npmDir: '', msg: `指定的 npm 不可执行：${opts.npmBin}` };
  }
  if (opts.extraDirs && Array.isArray(opts.extraDirs)) extraDirs.push(...opts.extraDirs);
  const searchDirs = [];
  const seen = new Set();
  const add = (d) => { if (d && !seen.has(d)) { seen.add(d); searchDirs.push(d); } };
  for (const d of extraDirs) add(d);
  for (const d of String(process.env.PATH || '').split(':')) add(d);
  for (const d of NPM_RUNTIME_CANDIDATES) add(d);
  for (const d of safeBasePath('').split(':')) add(d);

  for (const d of searchDirs) {
    const cand = path.join(d, 'npm');
    if (isExecutableFile(cand)) {
      return { ok: true, npmBin: cand, npmDir: d };
    }
  }
  return {
    ok: false,
    npmBin: '',
    npmDir: '',
    msg: '未找到 npm 运行时。请在飞牛应用中心安装 Node.js 22/24，或确认控制台 PATH 中包含 npm。',
  };
}

export function parseToolVersion(raw) {
  const out = String(raw ?? '').trim();
  const m = out.match(/(\d+\.\d+(?:\.\d+)?)/);
  return m ? m[1] : out ? out.slice(0, 32) : '';
}

function quickExecVersion(bin, env, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, ['--version'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      return resolve('');
    }
    let out = '';
    const onData = (d) => { if (out.length < 256) out += d.toString(); };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(''); }, timeoutMs);
    child.on('error', () => { clearTimeout(timer); resolve(''); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return resolve('');
      resolve(parseToolVersion(out));
    });
  });
}

function semverLt(a, b) {
  if (!a || !b) return false;
  const pa = String(a).replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) < (pb[i] || 0)) return true;
    if ((pa[i] || 0) > (pb[i] || 0)) return false;
  }
  return false;
}

export function classifyProxy(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return { mode: 'none', url: '', warn: '' };
  let protocol = '';
  try {
    protocol = new URL(s).protocol.toLowerCase();
  } catch {
    return {
      mode: 'unsupported',
      url: '',
      warn: '检测到无效或不受 npm 支持的代理地址，已跳过向 npm 注入该代理。',
    };
  }
  if (['socks4:', 'socks4a:', 'socks5:', 'socks5h:'].includes(protocol)) {
    return {
      mode: 'socks',
      url: '',
      warn: '检测到 SOCKS 代理，标准 npm 不支持 SOCKS 协议，已跳过向 npm 注入该代理；建议配置 HTTP/HTTPS 代理或使用国内 npm 镜像源。',
    };
  }
  if (protocol === 'http:' || protocol === 'https:') {
    return { mode: 'http', url: s, warn: '' };
  }
  return {
    mode: 'unsupported',
    url: '',
    warn: '检测到不受 npm 支持的代理协议，已跳过向 npm 注入该代理；建议配置 HTTP/HTTPS 代理或使用国内 npm 镜像源。',
  };
}

export function buildSafePath(extraDirs = [], baseBinDir = '') {
  const parts = [];
  const add = (raw) => {
    const d = String(raw || '').trim();
    if (!d || d.includes('\0') || d.includes('\n') || d.includes('\r') || d.includes(':')) return;
    if (!parts.includes(d)) parts.push(d);
  };
  for (const d of extraDirs) add(d);
  if (baseBinDir) add(baseBinDir);
  for (const d of safeBasePath('').split(':')) add(d);
  return parts.join(':');
}

export function buildInstallerEnv({ npmDir = '', proxy = '', cacheDir = '', homeDir = '', binDir = '' }) {
  const env = {
    PATH: buildSafePath([npmDir], binDir),
    HOME: homeDir || '/tmp',
    LANG: process.env.LANG || 'C.UTF-8',
    LC_ALL: process.env.LC_ALL || 'C.UTF-8',
    TERM: 'dumb',
    NO_COLOR: '1',
    npm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    npm_config_audit: 'false',
  };
  if (cacheDir) env.npm_config_cache = cacheDir;
  const proxyInfo = classifyProxy(proxy);
  if (proxyInfo.mode === 'http' && proxyInfo.url) {
    env.HTTP_PROXY = proxyInfo.url;
    env.HTTPS_PROXY = proxyInfo.url;
    env.ALL_PROXY = proxyInfo.url;
    env.http_proxy = proxyInfo.url;
    env.https_proxy = proxyInfo.url;
    env.all_proxy = proxyInfo.url;
    env.NO_PROXY = 'localhost,127.0.0.1,::1';
    env.no_proxy = 'localhost,127.0.0.1,::1';
  }
  return env;
}

export function sanitizeLogLine(line) {
  return redactSecrets(String(line ?? '').replace(ANSI_RE, '').replace(/\r/g, '')).slice(0, 1000);
}

class BoundedLog {
  constructor(maxLines = MAX_LOG_LINES, maxBytes = MAX_LOG_BYTES) {
    this.maxLines = maxLines;
    this.maxBytes = maxBytes;
    this.lines = [];
    this.bytes = 0;
    this.truncated = false;
  }

  appendLine(raw) {
    const clean = sanitizeLogLine(raw);
    if (!clean) return;
    const size = Buffer.byteLength(clean, 'utf8') + 1;
    this.lines.push(clean);
    this.bytes += size;
    while (this.lines.length > this.maxLines || this.bytes > this.maxBytes) {
      const removed = this.lines.shift();
      this.bytes -= Buffer.byteLength(removed, 'utf8') + 1;
      this.truncated = true;
    }
  }

  appendChunk(chunk) {
    const text = String(chunk ?? '');
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) this.appendLine(line);
    }
  }

  snapshot() {
    return {
      lines: [...this.lines],
      text: this.lines.join('\n'),
      truncated: this.truncated,
    };
  }
}

function killProcessTree(proc, sig) {
  if (!proc || !proc.pid) return;
  try { process.kill(-proc.pid, sig); } catch {}
  try { proc.kill(sig); } catch {}
}

export function cleanupStaleManagedDirs(managedRoot) {
  try {
    if (!fs.existsSync(managedRoot)) return;
    for (const name of fs.readdirSync(managedRoot)) {
      if (/^(\.tmp-|\.old-)/.test(name)) {
        const full = path.join(managedRoot, name);
        if (isInsideDir(managedRoot, full)) {
          try { fs.rmSync(full, { recursive: true, force: true }); } catch {}
        }
      }
    }
  } catch {}
}

export function createInstallerManager({
  managedRoot,
  cacheDir = '',
  homeDir = '',
  binDir = '',
  getProxy = () => '',
  getRegistry = () => '',
  getNpmBin = () => process.env.ORCA_INSTALLER_NPM_BIN || '',
  getExtraNodeDirs = () => [],
  timeoutMs = DEFAULT_TIMEOUT_MS,
  minFreeBytes = DEFAULT_MIN_FREE_BYTES,
  onInstalled = async () => {},
  onUninstalled = async () => {},
  appendConsoleLog = () => {},
} = {}) {
  if (!managedRoot) throw new Error('managedRoot is required');
  const rootDir = path.resolve(managedRoot);
  const resolvedCache = cacheDir || path.join(rootDir, '.npm-cache');

  const tasks = new Map(); // taskId -> taskRecord
  const latestByAgent = new Map(); // agentId -> taskId
  const activeByAgent = new Map(); // agentId -> { task, proc, cancelled, timedOut, killTimer }
  let runtimeCache = { at: 0, info: null };

  function publicTask(record, includeLogs = true) {
    if (!record) return null;
    const logSnap = includeLogs ? record.log.snapshot() : null;
    return {
      id: record.id,
      agent: record.agent,
      action: record.action,
      status: record.status,
      phase: record.phase,
      message: record.message,
      error: record.error,
      package: record.package || '',
      version: record.version || '',
      previousVersion: record.previousVersion || '',
      binPath: record.binPath || '',
      exitCode: record.exitCode,
      createdAt: record.createdAt,
      startedAt: record.startedAt,
      finishedAt: record.finishedAt,
      ...(logSnap ? { logs: logSnap.lines, logText: logSnap.text, logTruncated: logSnap.truncated } : {}),
    };
  }

  function pruneHistory() {
    if (tasks.size <= MAX_TASK_HISTORY) return;
    const removable = [];
    for (const [id, rec] of tasks) {
      if (rec.status !== 'queued' && rec.status !== 'running') {
        removable.push([id, rec.createdAt]);
      }
    }
    removable.sort((a, b) => String(a[1]).localeCompare(String(b[1])));
    while (tasks.size > MAX_TASK_HISTORY && removable.length) {
      const [id] = removable.shift();
      const rec = tasks.get(id);
      if (rec && latestByAgent.get(rec.agent) === id) continue;
      tasks.delete(id);
    }
  }

  function createTask(agentId, action, pkg = '') {
    const id = `inst-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
    const rec = {
      id,
      agent: agentId,
      action,
      status: 'queued',
      phase: 'queued',
      message: '任务已入队',
      error: '',
      package: pkg,
      version: '',
      previousVersion: '',
      binPath: '',
      exitCode: null,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      log: new BoundedLog(),
    };
    tasks.set(id, rec);
    latestByAgent.set(agentId, id);
    pruneHistory();
    return rec;
  }

  function getLatestTask(agentId, includeLogs = false) {
    const id = latestByAgent.get(agentId);
    if (!id) return null;
    return publicTask(tasks.get(id), includeLogs);
  }

  function getTask(taskId, includeLogs = true) {
    return publicTask(tasks.get(taskId), includeLogs);
  }

  function listTasks({ agent = '', taskId = '', limit = 20 } = {}) {
    if (taskId) {
      const t = tasks.get(taskId);
      return t ? [publicTask(t, true)] : [];
    }
    if (agent) {
      const out = [];
      for (const rec of tasks.values()) {
        if (rec.agent === agent) out.push(rec);
      }
      out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      return out.slice(0, limit).map((r) => publicTask(r, true));
    }
    const all = [...tasks.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return all.slice(0, limit).map((r) => publicTask(r, false));
  }

  async function getRuntimeInfo(force = false) {
    const proxyInfo = classifyProxy(getProxy());
    const proxyFields = {
      proxyConfigured: proxyInfo.mode !== 'none',
      proxyMode: proxyInfo.mode,
      proxyWarn: proxyInfo.warn,
    };
    if (!force && runtimeCache.info && Date.now() - runtimeCache.at < 30000) {
      const disk = checkDiskSpace(rootDir, minFreeBytes);
      return { ...runtimeCache.info, ...proxyFields, diskOk: disk.ok, diskFreeBytes: disk.freeBytes, diskMsg: disk.msg || '' };
    }
    const found = findNpmRuntime({ npmBin: getNpmBin(), extraDirs: getExtraNodeDirs() });
    let npmVersion = '';
    let nodeVersion = '';
    if (found.ok) {
      const env = buildInstallerEnv({ npmDir: found.npmDir, homeDir, binDir });
      npmVersion = await quickExecVersion(found.npmBin, env);
      const siblingNode = path.join(found.npmDir, 'node');
      if (isExecutableFile(siblingNode)) nodeVersion = await quickExecVersion(siblingNode, env);
    }
    const info = {
      npmAvailable: found.ok,
      npmBin: found.ok ? found.npmBin : '',
      npmVersion,
      nodeVersion,
      npmMsg: found.ok ? '' : found.msg,
      managedDir: rootDir,
    };
    runtimeCache = { at: Date.now(), info };
    const disk = checkDiskSpace(rootDir, minFreeBytes);
    return { ...info, ...proxyFields, diskOk: disk.ok, diskFreeBytes: disk.freeBytes, diskMsg: disk.msg || '' };
  }

  function buildAgentInstallerView({ agentId, configuredPath = '', candidates = [], runtime = null }) {
    const agent = AGENT_BY_ID[agentId];
    const spec = getInstallSpec(agentId);
    if (!agent || !spec) return null;
    const src = classifyInstallSource({ managedRoot: rootDir, agent, configuredPath, candidates });
    const latest = getLatestTask(agentId, false);
    const active = !!activeByAgent.has(agentId);
    const npmReady = runtime ? !!runtime.npmAvailable : true;
    const nodeWarn = spec.supported && spec.minNode && runtime?.nodeVersion && semverLt(runtime.nodeVersion, spec.minNode)
      ? `当前 Node.js ${runtime.nodeVersion} 低于建议版本 ${spec.minNode}`
      : '';
    return {
      supported: !!spec.supported,
      method: spec.method,
      package: spec.package || '',
      manualUrl: spec.manualUrl || '',
      manualCmd: spec.manualCmd || '',
      note: spec.note || '',
      nodeWarn,
      installSource: src.installSource,
      activePath: src.activePath,
      activeVersion: src.activeVersion,
      managedInstalled: src.managedInstalled,
      managedPath: src.managedPath,
      managedVersion: src.managedVersion,
      systemPath: src.systemPath,
      systemVersion: src.systemVersion,
      canInstall: !!spec.supported && src.installSource === 'missing' && !active && npmReady,
      canUpdate: !!spec.supported && src.installSource === 'managed' && !active && npmReady,
      canUninstall: src.managedInstalled && !active,
      busy: active,
      task: latest,
    };
  }

  async function getAllStatus(agentsSnapshot = {}) {
    const runtime = await getRuntimeInfo(false);
    const items = {};
    for (const agent of REGISTRY) {
      const snap = agentsSnapshot[agent.id] || {};
      items[agent.id] = buildAgentInstallerView({
        agentId: agent.id,
        configuredPath: snap.configured?.path || snap.path || '',
        candidates: snap.candidates || [],
        runtime,
      });
    }
    return { runtime, agents: items, activeCount: activeByAgent.size };
  }

  async function runInstallOrUpdate({ agentId, action, registry }) {
    const agent = AGENT_BY_ID[agentId];
    const spec = getInstallSpec(agentId);
    if (!agent || !spec) return { ok: false, status: 400, msg: '未知的 Agent 类型' };
    if (!spec.supported || spec.method !== 'npm' || !spec.package) {
      return { ok: false, status: 400, msg: `${agent.label} 不支持一键安装：${spec.note || '请手动安装'}` };
    }
    if (activeByAgent.has(agentId)) {
      return { ok: false, status: 409, code: 'AGENT_TASK_BUSY', msg: `${agent.label} 正在执行安装/更新/卸载任务，请稍候` };
    }
    if (activeByAgent.size >= MAX_CONCURRENT_TASKS) {
      return { ok: false, status: 409, code: 'INSTALLER_BUSY', msg: `当前已有 ${activeByAgent.size} 个安装任务在运行，请等待完成后重试` };
    }
    const rawRegistry = registry === undefined ? String(getRegistry() || '') : registry;
    const regCheck = validateRegistryUrl(rawRegistry);
    if (!regCheck.ok) return { ok: false, status: 400, msg: regCheck.msg };

    const npmRt = findNpmRuntime({ npmBin: getNpmBin(), extraDirs: getExtraNodeDirs() });
    if (!npmRt.ok) return { ok: false, status: 400, code: 'NPM_MISSING', msg: npmRt.msg };

    const disk = checkDiskSpace(rootDir, minFreeBytes);
    if (!disk.ok) return { ok: false, status: 507, code: 'DISK_FULL', msg: disk.msg };

    const targetDir = managedAgentDir(rootDir, agentId);
    const prevMeta = readManagedMeta(rootDir, agentId);
    const prevVersion = prevMeta?.version || '';

    const rec = createTask(agentId, action, spec.package);
    rec.previousVersion = prevVersion;
    const state = { task: rec, proc: null, cancelled: false, timedOut: false, killTimer: null };
    activeByAgent.set(agentId, state);

    // 异步执行，立即返回 202 任务对象
    (async () => {
      const stagingDir = path.join(rootDir, `.tmp-${agentId}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
      const backupDir = path.join(rootDir, `.old-${agentId}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
      let timer = null;
      const finalizeCancelled = () => {
        rec.status = 'cancelled';
        rec.phase = 'cancelled';
        rec.message = prevVersion ? `已取消，保留原托管版本 v${prevVersion}` : '安装任务已取消';
        rec.log.appendLine(`[installer] ${rec.message}`);
      };
      try {
        rec.status = 'running';
        rec.phase = 'preparing';
        rec.startedAt = new Date().toISOString();
        rec.message = `准备${action === 'update' ? '更新' : '安装'} ${agent.label}（${spec.package}）…`;
        fs.mkdirSync(rootDir, { recursive: true });
        fs.mkdirSync(stagingDir, { recursive: true });
        fs.mkdirSync(resolvedCache, { recursive: true });
        rec.log.appendLine(`[installer] 开始 ${action} ${agent.label} (${spec.package})`);
        if (prevVersion) rec.log.appendLine(`[installer] 当前托管版本：${prevVersion}`);
        if (regCheck.url) {
          rec.log.appendLine(`[installer] 使用镜像源：${stripUrlCredentials(regCheck.url)}`);
        } else if (registry === '') {
          rec.log.appendLine('[installer] 使用官方默认 npm 源');
        }

        const proxy = String(getProxy() || '').trim();
        const proxyInfo = classifyProxy(proxy);
        if (proxyInfo.mode === 'http') {
          rec.log.appendLine('[installer] 已复用控制台 HTTP/HTTPS 代理配置');
        } else if (proxyInfo.warn) {
          rec.log.appendLine(`[installer] 警告：${proxyInfo.warn}`);
        }

        const args = [
          'install',
          '--prefix', stagingDir,
          '--no-audit',
          '--no-fund',
          '--loglevel=info',
        ];
        if (spec.ignoreScripts) args.push('--ignore-scripts');
        if (regCheck.url) args.push('--registry', regCheck.url);
        args.push(`${spec.package}@latest`);

        const env = buildInstallerEnv({
          npmDir: npmRt.npmDir,
          proxy,
          cacheDir: resolvedCache,
          homeDir,
          binDir,
        });

        rec.phase = 'installing';
        rec.message = `正在通过 npm ${action === 'update' ? '更新' : '安装'} ${spec.package}…`;

        const exitCode = await new Promise((resolve) => {
          let proc;
          try {
            proc = spawn(npmRt.npmBin, args, {
              cwd: stagingDir,
              env,
              stdio: ['ignore', 'pipe', 'pipe'],
              detached: true,
            });
          } catch (e) {
            rec.log.appendLine(`[installer] 启动 npm 失败：${e.message || e}`);
            return resolve(-1);
          }
          state.proc = proc;
          if (state.cancelled) {
            killProcessTree(proc, 'SIGTERM');
          }
          proc.stdout?.on('data', (d) => rec.log.appendChunk(d));
          proc.stderr?.on('data', (d) => rec.log.appendChunk(d));
          timer = setTimeout(() => {
            if (state.proc === proc) {
              state.timedOut = true;
              rec.log.appendLine(`[installer] 任务超时（${Math.round(timeoutMs / 1000)} 秒），正在终止子进程…`);
              killProcessTree(proc, 'SIGTERM');
              state.killTimer = setTimeout(() => killProcessTree(proc, 'SIGKILL'), 3000);
              state.killTimer.unref?.();
            }
          }, timeoutMs);
          timer.unref?.();
          proc.on('error', (e) => {
            rec.log.appendLine(`[installer] npm 进程错误：${e.message || e}`);
          });
          proc.on('close', (code) => {
            clearTimeout(timer);
            timer = null;
            if (state.killTimer) { clearTimeout(state.killTimer); state.killTimer = null; }
            state.proc = null;
            resolve(typeof code === 'number' ? code : -1);
          });
        });

        rec.exitCode = exitCode;
        if (state.cancelled) {
          finalizeCancelled();
          return;
        }
        if (state.timedOut) {
          rec.status = 'failed';
          rec.phase = 'failed';
          rec.error = `执行超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`;
          rec.message = prevVersion ? `更新超时，已保留原托管版本 v${prevVersion}` : `安装超时，未写入损坏文件`;
          rec.log.appendLine(`[installer] ${rec.message}`);
          return;
        }
        if (exitCode !== 0) {
          rec.status = 'failed';
          rec.phase = 'failed';
          rec.error = `npm 退出码 ${exitCode}`;
          rec.message = prevVersion
            ? `更新失败（退出码 ${exitCode}），已保留原托管版本 v${prevVersion}`
            : `安装失败（退出码 ${exitCode}），请查看日志排查网络或 Node 版本`;
          rec.log.appendLine(`[installer] ${rec.message}`);
          return;
        }

        rec.phase = 'verifying';
        rec.message = '正在校验可执行文件与版本…';
        const stagedBin = findManagedBinaryInDir(stagingDir, agent);
        if (!stagedBin) {
          rec.status = 'failed';
          rec.phase = 'failed';
          rec.error = `安装完成但未在 node_modules/.bin 中找到可执行文件（期望：${(spec.binNames || [agent.cmd]).join(' / ')}）`;
          rec.message = prevVersion ? `${rec.error}；已保留原托管版本 v${prevVersion}` : rec.error;
          rec.log.appendLine(`[installer] ${rec.message}`);
          return;
        }

        let detectedVer = readPackageVersion(stagingDir, spec.package);
        const probeEnv = {
          ...(homeDir ? { HOME: homeDir } : {}),
          PATH: buildSafePath([npmRt.npmDir], binDir),
        };
        const probe = await probeBinary(stagedBin, binDir, probeEnv);
        if (state.cancelled) {
          finalizeCancelled();
          return;
        }
        if (probe.ok && probe.version) {
          detectedVer = probe.version;
          rec.log.appendLine(`[installer] 版本探针成功：${detectedVer}`);
        } else if (detectedVer) {
          rec.log.appendLine(`[installer] 从 package.json 读取版本：${detectedVer}`);
        }

        const binName = path.basename(stagedBin);
        const nowIso = new Date().toISOString();
        const meta = {
          managed: true,
          agentId,
          package: spec.package,
          version: detectedVer || '',
          binName,
          installedAt: prevMeta?.installedAt || nowIso,
          updatedAt: nowIso,
        };
        atomicWrite(path.join(stagingDir, MANAGED_META_FILE), JSON.stringify(meta, null, 2) + '\n', 0o600);

        if (state.cancelled) {
          finalizeCancelled();
          return;
        }
        rec.phase = 'activating';
        rec.message = '正在切换到新版本…';
        let movedOld = false;
        const hadPrev = fs.existsSync(targetDir);
        try {
          if (hadPrev) {
            fs.renameSync(targetDir, backupDir);
            movedOld = true;
          }
          fs.renameSync(stagingDir, targetDir);
        } catch (swapErr) {
          if (movedOld && !fs.existsSync(targetDir)) {
            try { fs.renameSync(backupDir, targetDir); } catch {}
          }
          throw new Error(`切换托管目录失败：${swapErr.message || swapErr}`);
        }

        const finalBin = path.join(targetDir, 'node_modules', '.bin', binName);
        try {
          await onInstalled({ agentId, binPath: finalBin, version: detectedVer || '', source: 'managed' });
        } catch (hookErr) {
          const hookMsg = sanitizeLogLine(hookErr?.message || hookErr);
          let rollbackNote = '';
          try {
            if (isInsideDir(rootDir, targetDir) && fs.existsSync(targetDir)) {
              fs.rmSync(targetDir, { recursive: true, force: true });
            }
            if (movedOld && isInsideDir(rootDir, backupDir) && fs.existsSync(backupDir)) {
              fs.renameSync(backupDir, targetDir);
              rollbackNote = prevVersion ? `，已回滚保留原托管版本 v${prevVersion}` : '，已回滚恢复原托管目录';
            } else {
              rollbackNote = '，已清理新换入的托管目录';
            }
          } catch (rbErr) {
            rollbackNote = `，回滚失败：${sanitizeLogLine(rbErr?.message || rbErr)}`;
          }
          rec.status = 'failed';
          rec.phase = 'failed';
          rec.version = prevVersion || '';
          rec.binPath = '';
          rec.error = `接入 Orca 失败：${hookMsg}`;
          rec.message = `${rec.error}${rollbackNote}`;
          rec.log.appendLine(`[installer] ${rec.message}`);
          appendConsoleLog(`[installer] ${agent.label} ${action} 接入失败：${rec.message}`);
          return;
        }

        if (movedOld && isInsideDir(rootDir, backupDir)) {
          try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
        }

        rec.version = detectedVer || '';
        rec.binPath = finalBin;
        rec.status = 'succeeded';
        rec.phase = 'done';
        rec.message = `${agent.label} 已${action === 'update' ? '更新' : '安装'}${detectedVer ? `（v${detectedVer}）` : ''}并接入 Orca`;
        rec.log.appendLine(`[installer] ${rec.message}`);
        appendConsoleLog(`[installer] ${rec.message} (${finalBin})`);
      } catch (err) {
        const msg = sanitizeLogLine(err?.message || err);
        rec.status = 'failed';
        rec.phase = 'failed';
        rec.error = msg;
        rec.message = prevVersion ? `操作失败：${msg}（已保留原托管版本 v${prevVersion}）` : `操作失败：${msg}`;
        rec.log.appendLine(`[installer] 异常：${msg}`);
        appendConsoleLog(`[installer] ${agent.label} ${action} 失败：${msg}`);
      } finally {
        if (timer) clearTimeout(timer);
        if (state.killTimer) clearTimeout(state.killTimer);
        rec.finishedAt = new Date().toISOString();
        activeByAgent.delete(agentId);
        // 清理临时目录（绝不影响已激活的 targetDir）
        if (isInsideDir(rootDir, stagingDir) && fs.existsSync(stagingDir)) {
          try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
        }
        if (rec.status === 'succeeded' && isInsideDir(rootDir, backupDir) && fs.existsSync(backupDir) && fs.existsSync(targetDir)) {
          try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
        }
      }
    })();

    return { ok: true, status: 202, task: publicTask(rec, true), msg: `已开始${action === 'update' ? '更新' : '安装'} ${agent.label}` };
  }

  async function runUninstall(agentId) {
    const agent = AGENT_BY_ID[agentId];
    if (!agent) return { ok: false, status: 400, msg: '未知的 Agent 类型' };
    if (activeByAgent.has(agentId)) {
      return { ok: false, status: 409, code: 'AGENT_TASK_BUSY', msg: `${agent.label} 当前有任务在运行，请先取消或等待完成` };
    }
    const targetDir = managedAgentDir(rootDir, agentId);
    const meta = readManagedMeta(rootDir, agentId);
    const managedBin = findManagedBinary(rootDir, agent);
    if (!fs.existsSync(targetDir) || (!meta && !managedBin)) {
      return { ok: false, status: 400, code: 'NOT_MANAGED', msg: '仅支持卸载控制台托管安装的 Agent，不会删除系统/外部安装' };
    }
    const realRoot = realOrResolved(rootDir);
    const realTarget = realOrResolved(targetDir);
    if (!isInsideDir(realRoot, realTarget)) {
      return { ok: false, status: 400, msg: '托管目录校验失败，已拒绝卸载' };
    }

    const rec = createTask(agentId, 'uninstall', meta?.package || getInstallSpec(agentId)?.package || '');
    rec.previousVersion = meta?.version || '';
    rec.status = 'running';
    rec.phase = 'uninstalling';
    rec.startedAt = new Date().toISOString();
    rec.log.appendLine(`[installer] 开始卸载托管安装的 ${agent.label}：${realTarget}`);
    activeByAgent.set(agentId, { task: rec, proc: null, cancelled: false, timedOut: false, killTimer: null });

    try {
      fs.rmSync(realTarget, { recursive: true, force: true });
      await onUninstalled({ agentId, managedRoot: rootDir });
      rec.status = 'succeeded';
      rec.phase = 'done';
      rec.exitCode = 0;
      rec.message = `已卸载托管安装的 ${agent.label}（未删除账号配置与登录态）`;
      rec.log.appendLine(`[installer] ${rec.message}`);
      appendConsoleLog(`[installer] ${rec.message}`);
      return { ok: true, status: 200, msg: rec.message, task: publicTask(rec, true) };
    } catch (err) {
      const msg = sanitizeLogLine(err?.message || err);
      rec.status = 'failed';
      rec.phase = 'failed';
      rec.error = msg;
      rec.message = `卸载失败：${msg}`;
      rec.log.appendLine(`[installer] ${rec.message}`);
      return { ok: false, status: 500, msg: rec.message, task: publicTask(rec, true) };
    } finally {
      rec.finishedAt = new Date().toISOString();
      activeByAgent.delete(agentId);
    }
  }

  async function execute({ agentId, action, registry }) {
    if (!INSTALL_ACTIONS.includes(action)) {
      return { ok: false, status: 400, msg: `不支持的操作类型：${action}` };
    }
    if (!agentId || !Object.prototype.hasOwnProperty.call(AGENT_BY_ID, agentId)) {
      return { ok: false, status: 400, msg: '未知的 Agent 类型' };
    }
    if (action === 'uninstall') return runUninstall(agentId);
    return runInstallOrUpdate({ agentId, action, registry });
  }

  function cancel({ agentId = '', taskId = '' } = {}) {
    let targetAgent = agentId;
    if (!targetAgent && taskId) {
      const rec = tasks.get(taskId);
      if (rec) targetAgent = rec.agent;
    }
    if (!targetAgent) return { ok: false, status: 400, msg: '请指定要取消的 Agent 或任务 ID' };
    const state = activeByAgent.get(targetAgent);
    if (!state) return { ok: false, status: 404, msg: '当前没有可取消的运行中任务' };
    if (taskId && state.task.id !== taskId) {
      return { ok: false, status: 409, msg: '指定的任务已不再运行' };
    }
    if (!state.proc) {
      return { ok: false, status: 409, msg: '当前阶段不可中断，请稍候' };
    }
    state.cancelled = true;
    state.task.log.appendLine('[installer] 收到取消请求，正在终止子进程…');
    killProcessTree(state.proc, 'SIGTERM');
    if (state.killTimer) clearTimeout(state.killTimer);
    state.killTimer = setTimeout(() => {
      if (state.proc) killProcessTree(state.proc, 'SIGKILL');
    }, 2500);
    state.killTimer.unref?.();
    return { ok: true, status: 200, msg: '已发送取消信号', task: publicTask(state.task, true) };
  }

  function shutdown({ graceMs = 2000 } = {}) {
    const waiting = [];
    for (const [, state] of activeByAgent) {
      state.cancelled = true;
      if (state.killTimer) { clearTimeout(state.killTimer); state.killTimer = null; }
      const proc = state.proc;
      if (!proc) continue;
      killProcessTree(proc, 'SIGTERM');
      if (proc.exitCode !== null || proc.signalCode !== null) continue;
      waiting.push(new Promise((resolve) => {
        let settled = false;
        let killTimer = null;
        const done = () => {
          if (settled) return;
          settled = true;
          if (killTimer) { clearTimeout(killTimer); killTimer = null; }
          proc.removeListener('close', done);
          proc.removeListener('exit', done);
          resolve();
        };
        proc.once('close', done);
        proc.once('exit', done);
        killTimer = setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) {
            killProcessTree(proc, 'SIGKILL');
          }
          // 给内核一点时间派发 SIGKILL 退出回调
          const finalTimer = setTimeout(done, 150);
          finalTimer.unref?.();
        }, Math.max(0, Number(graceMs) || 0));
        killTimer.unref?.();
      }));
    }
    return Promise.all(waiting).then(() => {});
  }

  return {
    managedRoot: rootDir,
    getRuntimeInfo,
    buildAgentInstallerView,
    getAllStatus,
    execute,
    cancel,
    getTask,
    getLatestTask,
    listTasks,
    shutdown,
  };
}
