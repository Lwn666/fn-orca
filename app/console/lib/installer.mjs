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
import { StringDecoder } from 'node:string_decoder';
import { AGENT_BY_ID, REGISTRY, MANAGED_PROBE_TIMEOUT_MS, probeBinary, safeBasePath, parseToolVersion } from './agents.mjs';
export { parseToolVersion };
import { atomicWrite, sanitizeBoundedText, TRUNCATED_SENSITIVE_PLACEHOLDER, validateNpmRegistryUrl } from './settings.mjs';
import { redactSecrets } from './relay.mjs';
import {
  DEFAULT_ARCHIVE_MIN_FREE_BYTES,
  DEFAULT_MAX_ARCHIVE_BYTES,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_UNPACKED_BYTES,
  SHA256_HEX_RE,
  buildArchiveDownloadCandidates,
  downloadFileWithCurl,
  extractArchiveSafely,
  fetchOfficialJsonWithCurl,
  isArchiveMethod,
  isSafeRelativeBinPath,
  parseGitHubReleaseAsset,
  resolvePinnedTarball,
  sha256File,
} from './archive-installer.mjs';

export const MANAGED_META_FILE = '.orca-managed.json';
export const PENDING_INSTALL_PREFIX = '.pending-install-';
export const INSTALL_ACTIONS = Object.freeze(['install', 'update', 'uninstall', 'cleanup-grok-bin']);
export const DEFAULT_TIMEOUT_MS = 180000;
export const DEFAULT_MIN_FREE_BYTES = 512 * 1024 * 1024;
export const MAX_LOG_LINES = 250;
export const MAX_LOG_BYTES = 32768;
export const MAX_PENDING_LINE_BYTES = 16384;
export const MAX_TASK_HISTORY = 50;
export const MAX_CONCURRENT_TASKS = 2;
const MAX_VERSION_LEN = 64;
const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const STRICT_SEMVER_EXTRACT_RE = /(?:^|[\s:=(])v?(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?=$|[\s,;)"'\]])/i;
const STRICT_SEMVER_ONLY_RE = /^\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const FATAL_PROBE_OUTPUT_RE = /\b(?:ENOENT|ENXIO|EACCES|EPERM|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|Exec format error|error while loading shared libraries|cannot open shared object|Cannot find module|Segmentation fault|Abort trap|Aborted|command not found|startup failed|Fatal error)\b|GLIBC_\d|not found: /i;
const ABNORMAL_PROBE_OUTPUT_RE = /(?:Traceback \(most recent call last\)|\bUnhandledPromiseRejection(?:Warning)?\b|\b(?:Syntax|Reference|Type|Range|URI|Eval|Aggregate|Assertion)?Error:|^\s+at\s+\S+|^at\s+(?:\S+\s+\(|\S+:\d+(?::\d+)?)|\bpanic:)/im;
const CREDENTIAL_LIKE_RE = /\b(?:npm_(?!config_|package_|lifecycle_|node_|execpath\b|command\b)[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{12,}|github_pat_[A-Za-z0-9_]{12,}|NPM_TOKEN|_authToken|ANTHROPIC_API_KEY|OPENAI_API_KEY|ANTHROPIC_AUTH_TOKEN|Authorization:\s*Bearer|x-api-key:)\b|\[已脱敏\]|\[已截断可能含凭据的超长输出\]|(?:https?|socks(?:4a?|5h?)?):\/\/[^:@/\s"'`]+:[^@/\s"'`]+@/i;

const NPM_RUNTIME_CANDIDATES = [
  '/var/apps/nodejs_v24/target/bin',
  '/var/apps/nodejs_v22/target/bin',
  '/var/apps/nodejs_v26/target/bin',
  '/usr/local/bin',
  '/usr/bin',
];

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export const UNSUPPORTED_REASONS = Object.freeze([
  'no_verified_archive',
  'requires_python_env',
  'no_official_cli',
]);

// 已核实的 28 种 Agent 官方安装方式目录（与 lib/agents.mjs REGISTRY 一一对应）
export const INSTALL_CATALOG = Object.freeze({
  claude: {
    supported: true,
    method: 'npm',
    package: '@anthropic-ai/claude-code',
    binNames: ['claude'],
    ignoreScripts: false,
    lifecycleScriptsReason: 'postinstall（install.cjs）负责将平台原生二进制安装/链接到 bin/claude.exe',
    minNode: '18.0.0',
    manualUrl: 'https://www.npmjs.com/package/@anthropic-ai/claude-code',
    manualCmd: 'npm install -g @anthropic-ai/claude-code',
    note: 'Anthropic 官方 npm 包，安装到托管目录后自动生成包装脚本接入 Orca。注意：放行 lifecycle scripts 同时会允许传递依赖执行 lifecycle scripts，请仅从可信 HTTPS 源安装。',
  },
  dsh: {
    supported: true,
    method: 'npm',
    package: '@deepseek-ai/dsh',
    binNames: ['dsh'],
    ignoreScripts: true,
    minNode: '20.0.0',
    manualUrl: 'https://github.com/deepseek-ai/dsh',
    manualCmd: 'npm install -g --ignore-scripts @deepseek-ai/dsh',
    note: 'DeepSeek Harness 官方 npm 包，运行时依赖 Node.js（无顶层 lifecycle scripts，默认启用 --ignore-scripts）。',
  },
  codex: {
    supported: true,
    method: 'npm',
    package: '@openai/codex',
    binNames: ['codex'],
    ignoreScripts: true,
    minNode: '18.0.0',
    manualUrl: 'https://www.npmjs.com/package/@openai/codex',
    manualCmd: 'npm install -g --ignore-scripts @openai/codex',
    note: 'OpenAI Codex 官方 npm 包（含平台原生二进制，经 optionalDependencies 分发，默认启用 --ignore-scripts）。',
  },
  opencode: {
    supported: true,
    method: 'npm',
    package: '@opencode/cli',
    binNames: ['opencode'],
    ignoreScripts: false,
    lifecycleScriptsReason: 'postinstall（postinstall.mjs）负责链接平台原生二进制到 bin/opencode.exe，且可能二次调用 npm 拉取平台包',
    minNode: '18.0.0',
    manualUrl: 'https://opencode.ai',
    manualCmd: 'npm install -g @opencode/cli',
    note: 'OpenCode 官方 npm 包（postinstall 可能二次调用 npm 拉取平台原生二进制）。注意：放行 lifecycle scripts 同时会允许传递依赖执行 lifecycle scripts，请仅从可信 HTTPS 源安装。',
  },
  gemini: {
    supported: true,
    method: 'npm',
    package: '@google/gemini-cli',
    binNames: ['gemini'],
    ignoreScripts: true,
    minNode: '20.0.0',
    manualUrl: 'https://geminicli.com',
    manualCmd: 'npm install -g --ignore-scripts @google/gemini-cli',
    note: 'Google Gemini CLI 官方 npm 包（无顶层 lifecycle scripts，默认启用 --ignore-scripts）。',
  },
  qwen: {
    supported: true,
    method: 'npm',
    package: '@qwen-code/qwen-code',
    binNames: ['qwen'],
    ignoreScripts: true,
    minNode: '20.0.0',
    manualUrl: 'https://qwenlm.github.io/qwen-code-docs/',
    manualCmd: 'npm install -g --ignore-scripts @qwen-code/qwen-code',
    note: 'Qwen Code 官方 npm 包（无顶层 lifecycle scripts，默认启用 --ignore-scripts；可选 audio-capture 安装脚本已跳过）。',
  },
  kimi: {
    supported: true,
    method: 'npm',
    package: '@moonshot-ai/kimi-code',
    binNames: ['kimi'],
    ignoreScripts: true,
    minNode: '22.19.0',
    manualUrl: 'https://code.kimi.com',
    manualCmd: 'npm install -g --ignore-scripts @moonshot-ai/kimi-code',
    note: 'Kimi Code 官方 npm 包（官方建议 Node.js >= 22.19；托管隔离安装默认启用 --ignore-scripts，跳过旧版 CLI 迁移脚本）。',
  },
  grok: {
    supported: true,
    method: 'npm',
    package: '@xai-official/grok',
    binNames: ['grok'],
    ignoreScripts: true,
    minNode: '18.0.0',
    manualUrl: 'https://www.npmjs.com/package/@xai-official/grok',
    manualCmd: 'npm install -g --ignore-scripts @xai-official/grok',
    note: 'xAI 官方 Grok CLI npm 包（bin/grok 为 Node 包装器，托管隔离安装默认启用 --ignore-scripts，跳过写入 ~/.grok/bin 的 postinstall）。',
  },
  'cursor-agent': {
    supported: true,
    method: 'pinned-tarball',
    source: 'downloads.cursor.com',
    verifiedAt: '2026-12-31',
    pinned: {
      x64: {
        version: '2026.12.29-c9d2c23',
        url: 'https://downloads.cursor.com/lab/2026.12.29-c9d2c23/linux/x64/agent-cli-package.tar.gz',
        sha256: '64a6693919b85003f8af5da9485cd2e6ab1c1ded45f8ba72fa29eee65bebcf56',
        size: 174009486,
      },
      arm64: {
        version: '2026.12.29-c9d2c23',
        url: 'https://downloads.cursor.com/lab/2026.12.29-c9d2c23/linux/arm64/agent-cli-package.tar.gz',
        sha256: '6fb4e18801d175ed286fbcaf8fe184f0817ecb9bc39ed621e50eb335be82aa38',
        size: 172036370,
      },
    },
    extractMode: 'directory-bundle',
    stripPrefix: 'dist-package',
    targetEntry: 'dist-package/cursor-agent',
    binRelPath: 'dist-package/cursor-agent',
    binNames: ['cursor-agent'],
    allowMirrors: false,
    maxRedirs: 0,
    minFreeBytes: 1024 * 1024 * 1024,
    maxArchiveBytes: DEFAULT_MAX_ARCHIVE_BYTES,
    maxUnpackedBytes: DEFAULT_MAX_UNPACKED_BYTES,
    maxEntries: DEFAULT_MAX_ENTRIES,
    manualUrl: 'https://cursor.com',
    manualCmd: '',
    note: 'Cursor 官方固定版本发行包（v2026.12.29-c9d2c23，核验于 2026-12-31；HTTPS 禁止重定向下载并强制校验内置 SHA-256，不执行远程安装脚本；解包约 504 MB）。',
  },
  aider: {
    supported: false,
    method: 'manual',
    unsupportedReason: 'requires_python_env',
    package: null,
    binNames: ['aider'],
    manualUrl: 'https://aider.chat/docs/install.html',
    manualCmd: 'pipx install aider-chat',
    note: '官方通过 PyPI / Python（pipx 或 uv）环境分发，本控制台当前不托管 Python 运行时。',
  },
  amp: {
    supported: true,
    method: 'npm',
    package: '@ampcode/cli',
    binNames: ['amp'],
    ignoreScripts: false,
    lifecycleScriptsReason: 'postinstall（install.cjs）负责安装/链接平台原生二进制到 bin/amp.exe',
    minNode: '18.0.0',
    manualUrl: 'https://ampcode.com',
    manualCmd: 'npm install -g @ampcode/cli',
    note: 'Amp 官方 npm 包。注意：放行 lifecycle scripts 同时会允许传递依赖执行 lifecycle scripts，请仅从可信 HTTPS 源安装。',
  },
  goose: {
    supported: true,
    method: 'github-release',
    repo: 'aaif-goose/goose',
    assetByArch: {
      x64: 'goose-x86_64-unknown-linux-gnu.tar.gz',
      arm64: 'goose-aarch64-unknown-linux-gnu.tar.gz',
    },
    extractMode: 'single-binary',
    targetEntry: 'goose',
    binRelPath: 'bin/goose',
    binNames: ['goose'],
    minFreeBytes: 768 * 1024 * 1024,
    maxArchiveBytes: 256 * 1024 * 1024,
    maxUnpackedBytes: 600 * 1024 * 1024,
    maxEntries: 50,
    manualUrl: 'https://github.com/aaif-goose/goose/releases',
    manualCmd: '',
    note: 'aaif-goose/goose 官方 GitHub Releases 预编译发行包（HTTPS 下载并校验官方 SHA-256，无需 Node.js）；无桌面环境默认注入 GOOSE_DISABLE_KEYRING=1。',
  },
  droid: {
    supported: true,
    method: 'npm',
    package: '@factory/cli',
    binNames: ['droid'],
    ignoreScripts: true,
    minNode: '18.0.0',
    manualUrl: 'https://factory.ai',
    manualCmd: 'npm install -g --ignore-scripts @factory/cli',
    note: 'Factory Droid 官方 npm 包（官方支持 --ignore-scripts，保留 JS 包装器运行平台包二进制，跳过硬链接优化脚本）。',
  },
  hermes: {
    supported: false,
    method: 'manual',
    unsupportedReason: 'requires_python_env',
    package: null,
    binNames: ['hermes'],
    manualUrl: 'https://hermes-agent.nousresearch.com',
    manualCmd: 'curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash',
    note: '官方提供远程安装脚本或 PyPI 包（安装重且涉及 Python / uv 与可选浏览器依赖），本控制台当前不托管 Python 运行时，也不自动执行未校验远程脚本。',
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
    ignoreScripts: true,
    minNode: '20.0.0',
    manualUrl: 'https://omp.sh',
    manualCmd: 'npm install -g --ignore-scripts @oh-my-pi/pi-coding-agent',
    note: 'oh-my-pi 官方 npm 包（无顶层 lifecycle scripts，默认启用 --ignore-scripts）。',
  },
  copilot: {
    supported: true,
    method: 'npm',
    package: '@github/copilot',
    binNames: ['copilot'],
    ignoreScripts: true,
    minNode: '22.0.0',
    manualUrl: 'https://www.npmjs.com/package/@github/copilot',
    manualCmd: 'npm install -g --ignore-scripts @github/copilot',
    note: 'GitHub Copilot CLI 官方 npm 包（经 optionalDependencies 分发平台二进制，默认启用 --ignore-scripts）。',
  },
  kiro: {
    supported: false,
    method: 'manual',
    unsupportedReason: 'no_verified_archive',
    package: null,
    binNames: ['kiro-cli', 'kiro'],
    manualUrl: 'https://kiro.dev',
    manualCmd: 'curl -fsSL https://cli.kiro.dev/install | bash',
    note: '官方仅提供滚动远程安装脚本 / ZIP 包（缺少独立静态 SHA-256 校验清单，且要求 glibc >= 2.34），控制台不自动执行未校验远程脚本。',
  },
  muse: {
    supported: false,
    method: 'manual',
    unsupportedReason: 'no_verified_archive',
    package: null,
    binNames: ['muse'],
    manualUrl: 'https://dev.meta.ai/docs/muse-code',
    manualCmd: 'curl -fsSL https://dev.meta.ai/install.sh | bash',
    note: '官方仅提供远程 shell 安装脚本（无官方 npm CLI 包或公开 SHA-256 校验归档；npm 上的 @muse-code/sdk 仅为 SDK 库），控制台不自动执行未校验远程脚本。',
  },
  antigravity: {
    supported: true,
    method: 'github-release',
    repo: 'google-antigravity/antigravity-cli',
    assetByArch: {
      x64: 'agy_cli_linux_x64.tar.gz',
      arm64: 'agy_cli_linux_arm64.tar.gz',
    },
    extractMode: 'single-binary',
    targetEntry: 'antigravity',
    binRelPath: 'bin/agy',
    binNames: ['agy', 'antigravity'],
    minFreeBytes: 768 * 1024 * 1024,
    maxArchiveBytes: 300 * 1024 * 1024,
    maxUnpackedBytes: 700 * 1024 * 1024,
    maxEntries: 50,
    manualUrl: 'https://github.com/google-antigravity/antigravity-cli/releases',
    manualCmd: '',
    note: 'google-antigravity/antigravity-cli 官方 GitHub Releases 预编译发行包（HTTPS 下载并校验官方 SHA-256，无需 Node.js；要求 glibc >= 2.28）。',
  },
  devin: {
    supported: true,
    method: 'npm',
    package: 'devin',
    binNames: ['devin'],
    ignoreScripts: true,
    minNode: '18.0.0',
    manualUrl: 'https://docs.devin.ai/cli',
    manualCmd: 'npm install -g --ignore-scripts devin',
    note: 'CognitionAI 官方 npm 包（经 optionalDependencies 分发 Linux x64/arm64 原生二进制，无 lifecycle scripts，默认启用 --ignore-scripts；解包约 264–294 MB，要求兼容的 glibc）。',
  },
  zcode: {
    supported: false,
    method: 'manual',
    unsupportedReason: 'no_official_cli',
    package: null,
    binNames: ['zcode'],
    manualUrl: 'https://github.com/zai-org/ZCode',
    manualCmd: '',
    note: '上游官方（zai-org/ZCode）暂未发布独立官方 npm 或 Linux CLI 二进制包；第三方社区 npm 包非官方发布，控制台不予托管。',
  },
  kilo: {
    supported: true,
    method: 'npm',
    package: '@kilocode/cli',
    binNames: ['kilo'],
    ignoreScripts: true,
    minNode: '18.0.0',
    manualUrl: 'https://kilo.ai',
    manualCmd: 'npm install -g --ignore-scripts @kilocode/cli',
    note: 'Kilo Code 官方 npm 包（bin/kilo 为 Node 包装器，默认启用 --ignore-scripts，跳过 bin/.kilo 缓存写入脚本）。',
  },
  cline: {
    supported: true,
    method: 'npm',
    package: 'cline',
    binNames: ['cline'],
    ignoreScripts: true,
    minNode: '18.0.0',
    manualUrl: 'https://cline.bot',
    manualCmd: 'npm install -g --ignore-scripts cline',
    note: 'Cline 官方 npm 包（v3.0+ 运行时可回退解析 optionalDependencies 平台二进制，默认启用 --ignore-scripts）。',
  },
  continue: {
    supported: true,
    method: 'npm',
    package: '@continuedev/cli',
    binNames: ['cn', 'continue'],
    ignoreScripts: true,
    minNode: '18.0.0',
    manualUrl: 'https://www.continue.dev',
    manualCmd: 'npm install -g --ignore-scripts @continuedev/cli',
    note: 'Continue 官方 npm 包（可执行名为 cn，控制台会生成 continue 包装脚本接入 Orca；无安装脚本，默认启用 --ignore-scripts）。',
  },
  codebuddy: {
    supported: true,
    method: 'npm',
    package: '@tencent-ai/codebuddy-code',
    binNames: ['codebuddy'],
    ignoreScripts: true,
    minNode: '18.20.0',
    manualUrl: 'https://www.codebuddy.ai',
    manualCmd: 'npm install -g --ignore-scripts @tencent-ai/codebuddy-code',
    note: '腾讯 CodeBuddy 官方 npm 包（Node.js >= 18.20；无顶层 lifecycle scripts，默认启用 --ignore-scripts）。',
  },
  'command-code': {
    supported: true,
    method: 'npm',
    package: 'command-code',
    binNames: ['cmd', 'command-code'],
    ignoreScripts: true,
    minNode: '22.0.0',
    manualUrl: 'https://commandcode.ai',
    manualCmd: 'npm install -g --ignore-scripts command-code',
    note: 'Command Code 官方 npm 包（可执行名为 cmd，建议 Node.js >= 22；无顶层 lifecycle scripts，默认启用 --ignore-scripts）。',
  },
  augment: {
    supported: true,
    method: 'npm',
    package: '@augmentcode/auggie',
    binNames: ['auggie'],
    ignoreScripts: true,
    minNode: '18.0.0',
    manualUrl: 'https://www.augmentcode.com',
    manualCmd: 'npm install -g --ignore-scripts @augmentcode/auggie',
    note: 'Augment Code Auggie 官方 npm 包（无顶层 lifecycle scripts，默认启用 --ignore-scripts；可选 koffi/node-pty 安装脚本已跳过）。',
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
      // 目标不存在时解析最近的已存在祖先：祖先经符号链接逃逸则不算托管内
      let ancestor = path.resolve(targetPath);
      const rest = [];
      while (ancestor !== path.dirname(ancestor)) {
        try {
          fs.lstatSync(ancestor);
          break;
        } catch {
          rest.unshift(path.basename(ancestor));
          ancestor = path.dirname(ancestor);
        }
      }
      const realAncestor = realOrResolved(ancestor);
      return isInsideDir(realRoot, path.join(realAncestor, ...rest));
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
  const realDir = realOrResolved(dir);
  if (spec && isArchiveMethod(spec.method)) {
    if (!isSafeRelativeBinPath(spec.binRelPath)) return '';
    const cand = path.join(dir, ...spec.binRelPath.split('/'));
    try {
      const st = fs.lstatSync(cand);
      if (!st.isFile() || st.isSymbolicLink()) return '';
    } catch {
      return '';
    }
    if (!isExecutableFile(cand)) return '';
    const realCand = realOrResolved(cand);
    if (!isInsideDir(realDir, realCand)) return '';
    return cand;
  }
  const names = [];
  for (const n of [...(spec?.binNames || []), agent.cmd, ...(agent.aliases || [])]) {
    if (n && !names.includes(n)) names.push(n);
  }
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

export function classifyInstallSource({ managedRoot, agent, candidates = [] }) {
  const managedPath = findManagedBinary(managedRoot, agent);
  const meta = managedPath ? readManagedMeta(managedRoot, agent.id) : null;
  const spec = getInstallSpec(agent.id);
  const managedVersion = meta?.version || (managedPath && spec?.method === 'npm' && spec?.package ? readPackageVersion(managedAgentDir(managedRoot, agent.id), spec.package) : '');
  const managedSha256 = meta && typeof meta.sha256 === 'string' && SHA256_HEX_RE.test(meta.sha256) ? meta.sha256.toLowerCase() : '';
  const installSource = managedPath ? 'managed' : 'missing';
  const activePath = managedPath || '';
  const activeVersion = managedPath
    ? (managedVersion || (candidates.find((c) => c && c.path === managedPath)?.version || ''))
    : '';
  return {
    installSource,
    activePath,
    activeVersion,
    managedInstalled: !!managedPath,
    managedPath,
    managedVersion,
    managedSha256,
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

export const validateRegistryUrl = validateNpmRegistryUrl;

export function checkDiskSpace(dir, minBytes = DEFAULT_MIN_FREE_BYTES) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    // fail-closed：无法确认可用空间时拒绝安装，避免异常大包写满数据目录
    if (typeof fs.statfsSync !== 'function') return { ok: false, freeBytes: null, msg: '无法确认磁盘可用空间，已拒绝安装' };
    const st = fs.statfsSync(dir);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    if (!Number.isFinite(freeBytes)) return { ok: false, freeBytes: null, msg: '无法确认磁盘可用空间，已拒绝安装' };
    if (freeBytes < minBytes) {
      const mb = Math.floor(freeBytes / 1048576);
      const needMb = Math.ceil(minBytes / 1048576);
      return { ok: false, freeBytes, msg: `磁盘可用空间不足（剩余约 ${mb} MB，至少需要 ${needMb} MB）` };
    }
    return { ok: true, freeBytes };
  } catch {
    return { ok: false, freeBytes: null, msg: '无法确认磁盘可用空间，已拒绝安装' };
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

export function sanitizeProbeVersion(raw) {
  if (raw === null || raw === undefined) return '';
  const untrimmed = String(raw).replace(ANSI_RE, '').replace(CONTROL_CHARS_RE, '');
  const stripped = untrimmed.trim();
  if (!stripped || stripped.length > 512) return '';
  const redacted = redactSecrets(stripped);
  if (redacted !== stripped || CREDENTIAL_LIKE_RE.test(stripped)) return '';
  if (FATAL_PROBE_OUTPUT_RE.test(untrimmed) || ABNORMAL_PROBE_OUTPUT_RE.test(untrimmed)) return '';
  const lines = stripped.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0 || lines.length > 8) return '';
  const candidate = lines.length === 1 && STRICT_SEMVER_ONLY_RE.test(lines[0].replace(/^v/i, ''))
    ? lines[0].replace(/^v/i, '')
    : (lines[0].match(STRICT_SEMVER_EXTRACT_RE)?.[1] || '');
  if (!candidate || candidate.length > MAX_VERSION_LEN || !STRICT_SEMVER_ONLY_RE.test(candidate)) return '';
  return candidate;
}

export function assessProbeOutput(raw) {
  const untrimmed = String(raw ?? '').replace(ANSI_RE, '').replace(CONTROL_CHARS_RE, '');
  const cleaned = untrimmed.trim();
  if (!cleaned) return { ok: true, reason: '' };
  if (redactSecrets(cleaned) !== cleaned || CREDENTIAL_LIKE_RE.test(cleaned)) {
    return { ok: false, reason: '版本探针输出包含异常敏感或凭据文本' };
  }
  if (FATAL_PROBE_OUTPUT_RE.test(untrimmed)) {
    return { ok: false, reason: '版本探针输出包含启动或依赖错误' };
  }
  if (ABNORMAL_PROBE_OUTPUT_RE.test(untrimmed)) {
    return { ok: false, reason: '版本探针输出包含异常堆栈信息' };
  }
  const lineCount = cleaned.split(/\r?\n/).filter((l) => l.trim()).length;
  if (lineCount > 20 || cleaned.length > 2048) {
    return { ok: false, reason: '版本探针输出异常冗长或包含多行垃圾信息' };
  }
  return { ok: true, reason: '' };
}

function quickExecVersion(bin, env, timeoutMs = 4000, auxProcs = null) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, ['--version'], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
    } catch {
      return resolve('');
    }
    if (auxProcs) auxProcs.add(child);
    let out = '';
    const onData = (d) => { if (out.length < 512) out += d.toString(); };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    const cleanup = () => {
      if (auxProcs) auxProcs.delete(child);
    };
    const timer = setTimeout(() => {
      killProcessTree(child, 'SIGKILL');
      cleanup();
      resolve('');
    }, timeoutMs);
    timer.unref?.();
    child.on('error', () => { clearTimeout(timer); cleanup(); resolve(''); });
    child.on('close', (code) => {
      clearTimeout(timer);
      cleanup();
      if (code !== 0) return resolve('');
      const check = assessProbeOutput(out);
      if (!check.ok) return resolve('');
      resolve(sanitizeProbeVersion(out));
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
    if (!d || !path.isAbsolute(d) || d.includes('\0') || d.includes('\n') || d.includes('\r') || d.includes(':')) return;
    if (!parts.includes(d)) parts.push(d);
  };
  for (const d of extraDirs) add(d);
  if (baseBinDir) add(baseBinDir);
  for (const d of safeBasePath('').split(':')) add(d);
  return parts.join(':');
}

export function buildInstallerEnv({ npmDir = '', extraNodeDirs = [], proxy = '', cacheDir = '', homeDir = '', binDir = '' }) {
  const pathExtras = [npmDir, ...(Array.isArray(extraNodeDirs) ? extraNodeDirs : [])].filter(Boolean);
  const env = {
    PATH: buildSafePath(pathExtras, binDir),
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
  return redactSecrets(String(line ?? '').replace(ANSI_RE, '').replace(CONTROL_CHARS_RE, '').replace(/\r/g, '')).slice(0, 1000);
}

export class BoundedLog {
  constructor(maxLines = MAX_LOG_LINES, maxBytes = MAX_LOG_BYTES, maxPendingBytes = MAX_PENDING_LINE_BYTES) {
    this.maxLines = maxLines;
    this.maxBytes = maxBytes;
    this.maxPendingBytes = Math.max(256, Number(maxPendingBytes) || MAX_PENDING_LINE_BYTES);
    this.lines = [];
    this.bytes = 0;
    this.truncated = false;
    this.streams = new Map();
  }

  _streamState(name) {
    const key = name || 'default';
    let st = this.streams.get(key);
    if (!st) {
      st = { decoder: new StringDecoder('utf8'), buf: '', overflow: false };
      this.streams.set(key, st);
    }
    return st;
  }

  _emitLine(raw) {
    if (String(raw ?? '').trim()) this.appendLine(raw);
  }

  _emitTruncatedLine(raw) {
    const safe = sanitizeBoundedText(raw, 1000, { wasTruncated: true });
    if (safe) this.appendLine(safe);
  }

  _consumeStreamText(st, text) {
    let i = 0;
    while (i < text.length) {
      let nlIdx = -1;
      let nlLen = 0;
      for (let j = i; j < text.length; j++) {
        const ch = text[j];
        if (ch === '\n') { nlIdx = j; nlLen = 1; break; }
        if (ch === '\r') {
          nlIdx = j;
          nlLen = (j + 1 < text.length && text[j + 1] === '\n') ? 2 : 1;
          break;
        }
      }
      if (nlIdx !== -1) {
        const piece = text.slice(i, nlIdx);
        if (st.overflow) {
          st.overflow = false;
          st.buf = '';
        } else {
          st.buf += piece;
          if (st.buf.length > this.maxPendingBytes) {
            const fullCleaned = st.buf.replace(ANSI_RE, '').replace(CONTROL_CHARS_RE, '').replace(/\r/g, '');
            const fullRedacted = redactSecrets(fullCleaned);
            if (fullRedacted.length > this.maxPendingBytes) {
              this._emitTruncatedLine(fullRedacted.slice(0, this.maxPendingBytes));
            } else {
              this._emitLine(fullRedacted);
            }
            this.truncated = true;
          } else {
            this._emitLine(st.buf);
          }
          st.buf = '';
        }
        i = nlIdx + nlLen;
        continue;
      }
      const rest = text.slice(i);
      if (st.overflow) {
        // 丢弃超长无换行行的剩余部分，防止凭据被切分到下一段漏出
        break;
      }
      st.buf += rest;
      while (st.buf.length > this.maxPendingBytes) {
        const prefix = st.buf.slice(0, this.maxPendingBytes);
        let cut = -1;
        for (let k = prefix.length - 1; k >= Math.floor(prefix.length / 2); k--) {
          if (prefix[k] === ' ' || prefix[k] === '\t') {
            const before = prefix.slice(0, k).trimEnd();
            if (!/[=:]$/.test(before) && !/\b(Bearer|Basic)$/i.test(before)) {
              cut = k;
              break;
            }
          }
        }
        if (cut !== -1) {
          this._emitLine(st.buf.slice(0, cut));
          st.buf = st.buf.slice(cut + 1);
          this.truncated = true;
        } else {
          // 单个超长无安全分隔符 token：脱敏并拦截未闭合 URL/敏感尾部，剩余部分丢弃直到行尾
          this._emitTruncatedLine(prefix);
          st.buf = '';
          st.overflow = true;
          this.truncated = true;
          break;
        }
      }
      break;
    }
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

  appendChunk(chunk, stream = 'default') {
    const st = this._streamState(stream);
    const decoded = Buffer.isBuffer(chunk) ? st.decoder.write(chunk) : String(chunk ?? '');
    if (decoded) this._consumeStreamText(st, decoded);
  }

  flushStream(stream = 'default') {
    const st = this.streams.get(stream || 'default');
    if (!st) return;
    const tail = st.decoder.end();
    if (tail) this._consumeStreamText(st, tail);
    if (!st.overflow && st.buf.trim()) {
      if (st.buf.length > this.maxPendingBytes) {
        this._emitTruncatedLine(st.buf.slice(0, this.maxPendingBytes));
        this.truncated = true;
      } else {
        this._emitLine(st.buf);
      }
    }
    st.buf = '';
    st.overflow = false;
  }

  flush() {
    for (const name of this.streams.keys()) {
      this.flushStream(name);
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

function isProcessGroupAlive(pgid) {
  if (!pgid || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

function killProcessGroup(pgid, sig) {
  if (!pgid || pgid <= 0) return;
  try { process.kill(-pgid, sig); } catch {}
}

function killProcessTree(proc, sig) {
  if (!proc) return;
  if (typeof proc === 'number') {
    killProcessGroup(proc, sig);
    return;
  }
  if (!proc.pid) return;
  killProcessGroup(proc.pid, sig);
  try { proc.kill?.(sig); } catch {}
}

function terminateAndWait(procOrPgid, graceMs = 2000) {
  if (!procOrPgid) return Promise.resolve();
  const isProc = typeof procOrPgid === 'object';
  const proc = isProc ? procOrPgid : null;
  const pgid = isProc ? Number(proc.pid || 0) : Number(procOrPgid || 0);
  if (!pgid && !proc) return Promise.resolve();

  killProcessTree(isProc ? proc : pgid, 'SIGTERM');
  const isProcDone = () => !proc || proc.exitCode !== null || proc.signalCode !== null;
  if (isProcDone() && !isProcessGroupAlive(pgid)) return Promise.resolve();

  return new Promise((resolve) => {
    let settled = false;
    let procDone = isProcDone();
    let killTimer = null;
    let pollTimer = null;
    let finalTimer = null;
    let retryTimer = null;
    let escalated = false;

    const cleanupTimers = () => {
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      if (finalTimer) { clearTimeout(finalTimer); finalTimer = null; }
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    };
    const done = () => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      if (proc && typeof proc.removeListener === 'function') {
        proc.removeListener('close', onProcEnd);
        proc.removeListener('exit', onProcEnd);
      }
      resolve();
    };
    const checkGroupDone = () => {
      if (settled) return;
      const alive = isProcessGroupAlive(pgid);
      if (!alive && (procDone || escalated)) {
        done();
      }
    };
    const onProcEnd = () => {
      procDone = true;
      // 不要仅因主进程 exit/close 就取消 SIGKILL 宽限定时器；必须确认整个进程组已退出
      checkGroupDone();
    };

    if (proc && typeof proc.once === 'function') {
      proc.once('close', onProcEnd);
      proc.once('exit', onProcEnd);
    }

    // 显式等待进程组退出的强杀与轮询定时器不可 unref()，避免服务关闭事件循环提前退出导致子进程残留
    pollTimer = setInterval(checkGroupDone, 50);

    killTimer = setTimeout(() => {
      killTimer = null;
      if (settled) return;
      const alive = isProcessGroupAlive(pgid);
      if (!alive && procDone) {
        done();
        return;
      }
      escalated = true;
      killProcessTree(isProc ? proc : pgid, 'SIGKILL');
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (!settled && isProcessGroupAlive(pgid)) {
          killProcessTree(isProc ? proc : pgid, 'SIGKILL');
        }
      }, 300);
      finalTimer = setTimeout(done, 1500);
      checkGroupDone();
    }, Math.max(0, Number(graceMs) || 0));
  });
}

function isSafeNonSymlinkDir(baseDir, fullPath) {
  if (!isInsideDir(baseDir, fullPath)) return false;
  try {
    const st = fs.lstatSync(fullPath);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    return isInsideDir(realOrResolved(baseDir), realOrResolved(fullPath));
  } catch {
    return false;
  }
}

function isValidManagedInstallDir(managedRoot, dir, agent) {
  if (!managedRoot || !dir || !agent) return false;
  if (!isSafeNonSymlinkDir(managedRoot, dir)) return false;
  const metaFile = path.join(dir, MANAGED_META_FILE);
  try {
    const metaSt = fs.lstatSync(metaFile);
    if (!metaSt.isFile() || metaSt.isSymbolicLink()) return false;
    if (!isInsideDir(realOrResolved(dir), realOrResolved(metaFile))) return false;
    const raw = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (!raw || typeof raw !== 'object' || raw.managed !== true) return false;
    // Older markers omit agentId. They still require the matching local binary.
    if ('agentId' in raw && raw.agentId !== agent.id) return false;
    const spec = getInstallSpec(agent.id);
    if (spec && isArchiveMethod(spec.method)) {
      if (raw.method !== spec.method) return false;
      if (spec.method === 'github-release' && raw.repo !== spec.repo) return false;
      if (spec.method === 'pinned-tarball' && raw.source !== spec.source) return false;
      if (typeof raw.sha256 !== 'string' || !SHA256_HEX_RE.test(raw.sha256)) return false;
      const expectedBin = path.basename(spec.binRelPath || '');
      const names = [expectedBin, agent.cmd, ...(agent.aliases || []), ...(spec.binNames || [])].filter(Boolean);
      if ('binName' in raw && !names.includes(raw.binName)) return false;
    } else {
      if ('method' in raw && raw.method !== 'npm') return false;
      if ('package' in raw && raw.package !== spec?.package) return false;
      const names = [agent.cmd, ...(agent.aliases || []), ...(spec?.binNames || [])];
      if ('binName' in raw && !names.includes(raw.binName)) return false;
    }
  } catch {
    return false;
  }
  return !!findManagedBinaryInDir(dir, agent);
}

function removeSafeEntry(baseDir, fullPath) {
  if (!isInsideDir(baseDir, fullPath)) return false;
  try {
    const st = fs.lstatSync(fullPath);
    if (st.isSymbolicLink()) {
      fs.unlinkSync(fullPath);
      return true;
    }
    if (!isInsideDir(realOrResolved(baseDir), realOrResolved(fullPath))) return false;
    fs.rmSync(fullPath, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

const KNOWN_AGENT_IDS_BY_LEN = Object.keys(AGENT_BY_ID).sort((a, b) => b.length - a.length);

function parseOldBackupInfo(name, fullPath) {
  if (!name.startsWith('.old-')) return null;
  const rest = name.slice('.old-'.length);
  for (const id of KNOWN_AGENT_IDS_BY_LEN) {
    if (rest.startsWith(`${id}-`)) {
      const suffix = rest.slice(id.length + 1);
      const tsMatch = /^(\d+)(?:-[0-9a-f]+)?$/i.exec(suffix);
      let ts = tsMatch ? Number(tsMatch[1]) : 0;
      if (!Number.isFinite(ts) || ts <= 0) {
        try { ts = fs.lstatSync(fullPath).mtimeMs || 0; } catch { ts = 0; }
      }
      return { agentId: id, name, full: fullPath, ts };
    }
  }
  return null;
}

export function pendingInstallMarkerPath(managedRoot, agentId) {
  if (!agentId || !Object.prototype.hasOwnProperty.call(AGENT_BY_ID, agentId)) {
    throw new Error(`未知 agent：${agentId}`);
  }
  const root = path.resolve(managedRoot);
  const full = path.join(root, `${PENDING_INSTALL_PREFIX}${agentId}.json`);
  if (!isInsideDir(root, full)) {
    throw new Error('安装事务标记路径越界');
  }
  return full;
}

function writePendingInstallMarker(managedRoot, agentId, payload) {
  const markerPath = pendingInstallMarkerPath(managedRoot, agentId);
  fs.mkdirSync(path.resolve(managedRoot), { recursive: true });
  atomicWrite(markerPath, JSON.stringify({ agentId, ...payload }, null, 2) + '\n', 0o600);
  return markerPath;
}

function removePendingInstallMarker(managedRoot, agentId) {
  try {
    const markerPath = pendingInstallMarkerPath(managedRoot, agentId);
    if (!isInsideDir(managedRoot, markerPath)) return false;
    const st = fs.lstatSync(markerPath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    fs.unlinkSync(markerPath);
    return true;
  } catch (e) {
    if (e?.code === 'ENOENT') return true;
    return false;
  }
}

function parsePendingMarkerInfo(root, name, fullPath) {
  if (!name.startsWith(PENDING_INSTALL_PREFIX) || !name.endsWith('.json')) return null;
  const agentId = name.slice(PENDING_INSTALL_PREFIX.length, -'.json'.length);
  if (!Object.prototype.hasOwnProperty.call(AGENT_BY_ID, agentId)) return null;
  if (!isInsideDir(root, fullPath)) return null;
  try {
    const st = fs.lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile() || !isInsideDir(realOrResolved(root), realOrResolved(fullPath))) {
      return { agentId, name, full: fullPath, data: null, corrupt: true };
    }
    const raw = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { agentId, name, full: fullPath, data: null, corrupt: true };
    }
    return { agentId, name, full: fullPath, data: raw, corrupt: false };
  } catch {
    return { agentId, name, full: fullPath, data: null, corrupt: true };
  }
}

export function cleanupStaleManagedDirs(managedRoot, opts = {}) {
  const logger = typeof opts?.logger === 'function' ? opts.logger : () => {};
  const result = { restored: [], cleaned: [], preserved: [] };
  try {
    if (!fs.existsSync(managedRoot)) return result;
    const root = path.resolve(managedRoot);
    const entries = fs.readdirSync(root);
    const backupsByAgent = new Map();
    const pendingByAgent = new Map();
    const orphanOld = [];

    for (const name of entries) {
      const full = path.join(root, name);
      if (name === '.npm-cache') {
        // 旧版共享 npm cache 永不清理；现改为每任务独立 cache，启动时清掉遗留
        if (removeSafeEntry(root, full)) result.cleaned.push(name);
      } else if (name.startsWith('.tmp-')) {
        if (removeSafeEntry(root, full)) result.cleaned.push(name);
      } else if (name.startsWith('.old-')) {
        const info = parseOldBackupInfo(name, full);
        if (info) {
          if (!backupsByAgent.has(info.agentId)) backupsByAgent.set(info.agentId, []);
          backupsByAgent.get(info.agentId).push(info);
        } else {
          orphanOld.push({ name, full });
        }
      } else if (name.startsWith(PENDING_INSTALL_PREFIX)) {
        const pInfo = parsePendingMarkerInfo(root, name, full);
        if (pInfo) pendingByAgent.set(pInfo.agentId, pInfo);
      }
    }

    const agentIds = new Set([...backupsByAgent.keys(), ...pendingByAgent.keys()]);
    for (const agentId of agentIds) {
      const agent = AGENT_BY_ID[agentId];
      const backups = backupsByAgent.get(agentId) || [];
      const pending = pendingByAgent.get(agentId) || null;
      const targetDir = path.join(root, agentId);
      backups.sort((a, b) => (b.ts - a.ts) || b.name.localeCompare(a.name));

      // 仅在无未完成安装事务标记（或已标记 committed 且正式目录完整有效）时，才允许清理陈旧 .old-* 备份
      const committedAndValid = pending?.data?.phase === 'committed' && isValidManagedInstallDir(root, targetDir, agent);
      if (committedAndValid) {
        removePendingInstallMarker(root, agentId);
        logger(`[installer] 检测到 ${agentId} 已提交安装事务标记且正式目录有效，已清理遗留标记`);
      }
      if ((!pending || committedAndValid) && isValidManagedInstallDir(root, targetDir, agent)) {
        for (const b of backups) {
          if (removeSafeEntry(root, b.full)) {
            result.cleaned.push(b.name);
            logger(`[installer] 正式目录 ${agentId} 完整有效，已清理陈旧备份：${b.name}`);
          }
        }
        continue;
      }

      if (pending) {
        logger(`[installer] 警告：检测到 ${agentId} 存在未完成的安装事务标记（${pending.name}，phase=${pending.data?.phase || 'unknown'}），不信任当前正式目录并尝试安全恢复`);
      }

      if (!backups.length) {
        if (pending) {
          logger(`[installer] 警告：${agentId} 存在未完成安装事务标记但未找到 .old-* 备份，已保留标记待人工排查或重新安装`);
          result.preserved.push(pending.name);
        }
        continue;
      }

      // 正式目录缺失、无效或存在未完成事务标记：优先尝试安全恢复备份，严禁在恢复成功前删除备份
      let targetStat = null;
      try { targetStat = fs.lstatSync(targetDir); } catch (e) {
        if (e?.code !== 'ENOENT') {
          logger(`[installer] 警告：无法检查正式目录 ${agentId}（${e.message || e}），已保留 .old-* 备份`);
          for (const b of backups) result.preserved.push(b.name);
          if (pending) result.preserved.push(pending.name);
          continue;
        }
      }
      if (targetStat && (targetStat.isSymbolicLink() || !targetStat.isDirectory() || !isInsideDir(realOrResolved(root), realOrResolved(targetDir)))) {
        logger(`[installer] 警告：正式目录 ${agentId} 状态异常（符号链接/非目录/越界），已保留 .old-* 备份`);
        for (const b of backups) result.preserved.push(b.name);
        if (pending) result.preserved.push(pending.name);
        continue;
      }

      const preferredName = typeof pending?.data?.backupName === 'string' ? pending.data.backupName : '';
      const chosen = (preferredName ? backups.find((b) => b.name === preferredName && isValidManagedInstallDir(root, b.full, agent)) : null)
        || backups.find((b) => isValidManagedInstallDir(root, b.full, agent));
      if (!chosen) {
        logger(`[installer] 警告：正式目录 ${agentId} 缺失/无效或未完成提交，且未找到可验证的 .old-* 备份，已保留全部备份待人工排查`);
        for (const b of backups) result.preserved.push(b.name);
        if (pending) result.preserved.push(pending.name);
        continue;
      }

      let quarantineDir = '';
      try {
        if (targetStat) {
          quarantineDir = path.join(root, `.broken-${agentId}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
          fs.renameSync(targetDir, quarantineDir);
        }
        fs.renameSync(chosen.full, targetDir);
      } catch (err) {
        if (quarantineDir && !fs.existsSync(targetDir) && fs.existsSync(quarantineDir)) {
          try { fs.renameSync(quarantineDir, targetDir); } catch {}
        }
        logger(`[installer] 警告：从备份 ${chosen.name} 恢复 ${agentId} 失败（${err.message || err}），已保留全部 .old-* 备份`);
        for (const b of backups) result.preserved.push(b.name);
        if (pending) result.preserved.push(pending.name);
        continue;
      }

      if (!isValidManagedInstallDir(root, targetDir, agent)) {
        logger(`[installer] 警告：恢复 ${agentId} 后完整性校验未通过，已保留剩余 .old-* 备份`);
        for (const b of backups) {
          if (b.name !== chosen.name) result.preserved.push(b.name);
        }
        if (pending) result.preserved.push(pending.name);
        continue;
      }

      if (quarantineDir && isSafeNonSymlinkDir(root, quarantineDir)) {
        removeSafeEntry(root, quarantineDir);
      }
      if (pending) {
        removePendingInstallMarker(root, agentId);
      }
      result.restored.push({ agentId, backup: chosen.name });
      logger(`[installer] 已从备份 ${chosen.name} 自动恢复托管目录 ${agentId}`);

      for (const b of backups) {
        if (b.name === chosen.name) continue;
        if (removeSafeEntry(root, b.full)) {
          result.cleaned.push(b.name);
        }
      }
    }

    for (const o of orphanOld) {
      if (removeSafeEntry(root, o.full)) result.cleaned.push(o.name);
    }
  } catch {}
  return result;
}

export function createInstallerManager({
  managedRoot,
  cacheDir = '',
  homeDir = '',
  binDir = '',
  getProxy = () => '',
  getRegistry = () => '',
  getArch = () => (process.arch === 'arm64' ? 'arm64' : 'x64'),
  getGhMirrors = () => [],
  archiveOps = null,
  getNpmBin = () => process.env.ORCA_INSTALLER_NPM_BIN || '',
  getExtraNodeDirs = () => [],
  timeoutMs = DEFAULT_TIMEOUT_MS,
  probeTimeoutMs = MANAGED_PROBE_TIMEOUT_MS,
  killGraceMs = 2500,
  minFreeBytes = DEFAULT_MIN_FREE_BYTES,
  onInstalled = async () => {},
  onUninstalled = async () => {},
  appendConsoleLog = () => {},
} = {}) {
  if (!managedRoot) throw new Error('managedRoot is required');
  const rootDir = path.resolve(managedRoot);
  const resolvedCache = cacheDir || path.join(rootDir, '.npm-cache');
  const resolvedProbeTimeoutMs = Number.isInteger(probeTimeoutMs) && probeTimeoutMs > 0 && probeTimeoutMs <= 0x7fffffff
    ? probeTimeoutMs : MANAGED_PROBE_TIMEOUT_MS;

  const tasks = new Map(); // taskId -> taskRecord
  const latestByAgent = new Map(); // agentId -> taskId
  const activeByAgent = new Map(); // agentId -> { task, proc, pgid, cancelled, timedOut, killTimer, killPollTimer, groupKillPromise }
  const auxProcs = new Set(); // in-flight quickExecVersion / probe helper processes
  let runtimeCache = { at: 0, info: null };
  const resolvedKillGraceMs = Math.max(0, Number.isFinite(Number(killGraceMs)) ? Number(killGraceMs) : 2500);

  function clearGroupKillTimers(state) {
    if (!state) return;
    if (state.killTimer) { clearTimeout(state.killTimer); state.killTimer = null; }
    if (state.killPollTimer) { clearInterval(state.killPollTimer); state.killPollTimer = null; }
    if (state.killRetryTimer) { clearTimeout(state.killRetryTimer); state.killRetryTimer = null; }
    if (state.killFinalTimer) { clearTimeout(state.killFinalTimer); state.killFinalTimer = null; }
  }

  function ensureGroupKillWatcher(state, graceMs = resolvedKillGraceMs) {
    if (!state) return Promise.resolve();
    const pgid = Number(state.proc?.pid || state.pgid || 0);
    if (!pgid) return Promise.resolve();
    state.pgid = pgid;
    if (state.groupKillPromise) return state.groupKillPromise;
    state.groupKillPromise = new Promise((resolve) => {
      let done = false;
      let escalated = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearGroupKillTimers(state);
        state.groupKillPromise = null;
        state.resolveGroupKill = null;
        if (!isProcessGroupAlive(pgid)) state.pgid = 0;
        resolve();
      };
      state.resolveGroupKill = finish;
      const checkAlive = () => {
        if (done) return;
        if (!isProcessGroupAlive(pgid)) {
          finish();
        }
      };
      // 定期检查整个进程组；只有 ESRCH（组已退出）或 SIGKILL 后兜底超时才清理定时器
      state.killPollTimer = setInterval(checkAlive, 50);
      state.killPollTimer.unref?.();

      state.killTimer = setTimeout(() => {
        state.killTimer = null;
        if (done) return;
        if (!isProcessGroupAlive(pgid)) {
          finish();
          return;
        }
        escalated = true;
        killProcessGroup(pgid, 'SIGKILL');
        if (state.proc) {
          try { state.proc.kill('SIGKILL'); } catch {}
        }
        state.killRetryTimer = setTimeout(() => {
          state.killRetryTimer = null;
          if (!done && isProcessGroupAlive(pgid)) {
            killProcessGroup(pgid, 'SIGKILL');
          }
        }, 300);
        state.killRetryTimer.unref?.();
        state.killFinalTimer = setTimeout(finish, 1500);
        state.killFinalTimer.unref?.();
        if (escalated) checkAlive();
      }, Math.max(0, Number(graceMs) || 0));
      state.killTimer.unref?.();
    });
    return state.groupKillPromise;
  }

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
      const env = buildInstallerEnv({ npmDir: found.npmDir, extraNodeDirs: getExtraNodeDirs(), homeDir, binDir });
      npmVersion = await quickExecVersion(found.npmBin, env, 4000, auxProcs);
      const siblingNode = path.join(found.npmDir, 'node');
      if (isExecutableFile(siblingNode)) nodeVersion = await quickExecVersion(siblingNode, env, 4000, auxProcs);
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
    const requiresNpm = spec.method === 'npm';
    const readyToInstall = requiresNpm ? npmReady : true;
    const nodeWarn = spec.supported && spec.method === 'npm' && spec.minNode && runtime?.nodeVersion && semverLt(runtime.nodeVersion, spec.minNode)
      ? `当前 Node.js ${runtime.nodeVersion} 低于建议版本 ${spec.minNode}`
      : '';
    const arch = getArch() === 'arm64' ? 'arm64' : 'x64';
    const pinnedEntry = spec.method === 'pinned-tarball' ? spec.pinned?.[arch] : null;
    return {
      supported: !!spec.supported,
      method: spec.method,
      unsupportedReason: spec.supported ? '' : (spec.unsupportedReason || ''),
      package: spec.package || '',
      repo: spec.repo || '',
      source: spec.source || '',
      pinnedVersion: pinnedEntry?.version || '',
      verifiedAt: spec.verifiedAt || '',
      installedSha256: src.managedSha256 || '',
      ignoreScripts: spec.method === 'npm' ? !!spec.ignoreScripts : undefined,
      lifecycleScriptsReason: spec.method === 'npm' && !spec.ignoreScripts ? (spec.lifecycleScriptsReason || '') : '',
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
      canInstall: !!spec.supported && src.installSource === 'missing' && !active && readyToInstall,
      canUpdate: !!spec.supported && src.installSource === 'managed' && !active && readyToInstall,
      canUninstall: src.managedInstalled && !active,
      ...(agentId === 'grok' ? { grokNativeBin: grokNativeBin().state } : {}),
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

  function inspectTarget(agent) {
    try {
      const root = fs.lstatSync(rootDir, { throwIfNoEntry: false });
      if (root && !root.isDirectory()) return 'unsafe';
      const dir = managedAgentDir(rootDir, agent.id);
      if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return 'missing';
      return isValidManagedInstallDir(rootDir, dir, agent) ? 'owned' : 'unsafe';
    } catch {
      return 'unsafe';
    }
  }

  async function runInstallOrUpdate({ agentId, action, registry }) {
    const agent = AGENT_BY_ID[agentId];
    const spec = getInstallSpec(agentId);
    if (!agent || !spec) return { ok: false, status: 400, msg: '未知的 Agent 类型' };
    const isArchive = isArchiveMethod(spec.method);
    if (!spec.supported || (!isArchive && (spec.method !== 'npm' || !spec.package))) {
      return { ok: false, status: 400, msg: `${agent.label} 不支持一键安装：${spec.note || '请手动安装'}` };
    }
    if (activeByAgent.has(agentId)) {
      return { ok: false, status: 409, code: 'AGENT_TASK_BUSY', msg: `${agent.label} 正在执行安装/更新/卸载任务，请稍候` };
    }
    if (activeByAgent.size >= MAX_CONCURRENT_TASKS) {
      return { ok: false, status: 409, code: 'INSTALLER_BUSY', msg: `当前已有 ${activeByAgent.size} 个安装任务在运行，请等待完成后重试` };
    }
    if (inspectTarget(agent) === 'unsafe') {
      return { ok: false, status: 409, code: 'NOT_MANAGED', msg: '无法确认现有目录归属，已拒绝覆盖' };
    }
    let regCheck = { ok: true, url: '' };
    let npmRt = { ok: true, npmBin: '', npmDir: '' };
    if (!isArchive) {
      const rawRegistry = registry === undefined ? String(getRegistry() || '') : registry;
      regCheck = validateRegistryUrl(rawRegistry);
      if (!regCheck.ok) return { ok: false, status: 400, msg: regCheck.msg };

      npmRt = findNpmRuntime({ npmBin: getNpmBin(), extraDirs: getExtraNodeDirs() });
      if (!npmRt.ok) return { ok: false, status: 400, code: 'NPM_MISSING', msg: npmRt.msg };
    }

    // 并发任务各自预留一份空间：已有 N 个在跑时，本任务需再留 requiredFreeBytes（minFreeBytes===0 供测试关闭门槛）
    const requiredFreeBytes = minFreeBytes === 0
      ? 0
      : (isArchive ? Math.max(minFreeBytes, spec.minFreeBytes || DEFAULT_ARCHIVE_MIN_FREE_BYTES) : minFreeBytes);
    const disk = checkDiskSpace(rootDir, requiredFreeBytes * (activeByAgent.size + 1));
    if (!disk.ok) return { ok: false, status: 507, code: 'DISK_FULL', msg: disk.msg };

    const targetDir = managedAgentDir(rootDir, agentId);
    const prevMeta = readManagedMeta(rootDir, agentId);
    const prevVersion = sanitizeProbeVersion(prevMeta?.version || '') || '';

    const taskLabel = isArchive ? (spec.repo || spec.source || agentId) : spec.package;
    const rec = createTask(agentId, action, taskLabel);
    rec.previousVersion = prevVersion;
    const state = {
      task: rec,
      proc: null,
      pgid: 0,
      cancelled: false,
      timedOut: false,
      killTimer: null,
      killPollTimer: null,
      killRetryTimer: null,
      killFinalTimer: null,
      groupKillPromise: null,
    };
    activeByAgent.set(agentId, state);

    // 异步执行，立即返回 202 任务对象
    (async () => {
      const stagingDir = path.join(rootDir, `.tmp-${agentId}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
      const backupDir = path.join(rootDir, `.old-${agentId}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
      // 一次性空 HOME + 每任务独立缓存：子进程读不到真实 HOME 里的原生登录态，缓存随任务清理不无限增长
      const taskHomeDir = path.join(rootDir, `.tmp-home-${agentId}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
      const taskCacheDir = path.join(taskHomeDir, '.npm-cache');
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
        rec.message = `准备${action === 'update' ? '更新' : '安装'} ${agent.label}（${taskLabel}）…`;
        fs.mkdirSync(rootDir, { recursive: true });
        fs.mkdirSync(stagingDir, { recursive: true });
        fs.mkdirSync(taskCacheDir, { recursive: true });
        rec.log.appendLine(`[installer] 开始 ${action} ${agent.label} (${taskLabel})`);
        if (prevVersion) rec.log.appendLine(`[installer] 当前托管版本：${prevVersion}`);

        const proxy = String(getProxy() || '').trim();
        let archiveRelease = null;
        if (isArchive) {
          const ops = {
            fetchJson: archiveOps?.fetchJson || fetchOfficialJsonWithCurl,
            downloadFile: archiveOps?.downloadFile || downloadFileWithCurl,
            extractArchive: archiveOps?.extractArchive || extractArchiveSafely,
            allowLoopbackForTest: !!archiveOps?.allowLoopbackForTest,
          };
          const arch = getArch() === 'arm64' ? 'arm64' : 'x64';
          const attachChild = (child) => {
            state.proc = child;
            state.pgid = child?.pid || 0;
            if (state.cancelled && child) {
              killProcessTree(child, 'SIGTERM');
              ensureGroupKillWatcher(state, resolvedKillGraceMs);
            }
          };
          const failArchive = (msg) => {
            rec.status = 'failed';
            rec.phase = 'failed';
            rec.error = msg;
            rec.message = prevVersion ? `${msg}；已保留原托管版本 v${prevVersion}` : msg;
            rec.log.appendLine(`[installer] ${rec.message}`);
          };

          if (spec.method === 'github-release') {
            const assetName = spec.assetByArch?.[arch];
            if (!assetName) {
              failArchive(`官方发行版不支持当前架构：${arch}`);
              return;
            }
            const apiUrl = archiveOps?.githubApiUrl
              ? archiveOps.githubApiUrl(spec.repo)
              : `https://api.github.com/repos/${spec.repo}/releases/latest`;
            rec.phase = 'resolving';
            rec.message = `正在从 GitHub 官方获取 ${spec.repo} 最新发行版与 SHA-256…`;
            rec.log.appendLine(`[installer] ${rec.message}`);
            // 元数据与官方 SHA-256 必须从官方源获取，严禁经过镜像。
            const apiRes = await ops.fetchJson(apiUrl, {
              proxy,
              onChild: attachChild,
              allowLoopbackForTest: ops.allowLoopbackForTest,
            });
            state.proc = null;
            state.pgid = 0;
            if (state.cancelled) { finalizeCancelled(); return; }
            if (!apiRes.ok) {
              failArchive(`获取 GitHub 官方发行版信息失败：${apiRes.msg || '未知错误'}`);
              return;
            }
            const parsed = parseGitHubReleaseAsset(apiRes.json, {
              repo: spec.repo,
              assetName,
              maxArchiveBytes: spec.maxArchiveBytes || DEFAULT_MAX_ARCHIVE_BYTES,
            });
            if (!parsed.ok) {
              failArchive(parsed.msg);
              return;
            }
            archiveRelease = parsed.release;
            rec.log.appendLine(`[installer] 官方发行版：${archiveRelease.tag}（${arch}），资产：${archiveRelease.assetName}`);
          } else {
            const resolved = resolvePinnedTarball(spec, arch, { allowLoopbackForTest: ops.allowLoopbackForTest });
            if (!resolved.ok) {
              failArchive(resolved.msg);
              return;
            }
            archiveRelease = resolved.release;
            rec.log.appendLine(`[installer] 使用固定版本清单：v${archiveRelease.version}（${arch}），来源：${archiveRelease.source}`);
          }

          if (state.cancelled) { finalizeCancelled(); return; }
          const archiveFile = path.join(taskHomeDir, 'archive.tar.gz');
          const mirrors = spec.allowMirrors === false ? [] : (Array.isArray(getGhMirrors()) ? getGhMirrors() : []);
          const candidates = buildArchiveDownloadCandidates(archiveRelease.url, {
            mirrors,
            proxy,
            allowMirrors: spec.allowMirrors !== false,
            allowLoopbackForTest: ops.allowLoopbackForTest,
          });
          rec.phase = 'downloading';
          let downloaded = false;
          let lastDlErr = '';
          for (const cand of candidates) {
            if (state.cancelled) { finalizeCancelled(); return; }
            try { fs.rmSync(archiveFile, { force: true }); } catch {}
            rec.message = `正在下载 ${agent.label} v${archiveRelease.version}（${cand.label}）…`;
            rec.log.appendLine(`[installer] 尝试下载（${cand.label}）`);
            const dlRes = await ops.downloadFile(cand.url, archiveFile, {
              proxy: cand.proxy,
              maxBytes: spec.maxArchiveBytes || DEFAULT_MAX_ARCHIVE_BYTES,
              maxRedirs: spec.maxRedirs ?? 5,
              maxTime: Math.max(120, Math.round(timeoutMs / 1000)),
              onChild: attachChild,
              allowLoopbackForTest: ops.allowLoopbackForTest,
            });
            state.proc = null;
            state.pgid = 0;
            if (state.cancelled) { finalizeCancelled(); return; }
            if (dlRes.ok) {
              downloaded = true;
              rec.log.appendLine(`[installer] 下载完成（${cand.label}，${dlRes.size} 字节）`);
              break;
            }
            lastDlErr = dlRes.msg || '下载失败';
            rec.log.appendLine(`[installer] 下载源失败（${cand.label}）：${lastDlErr}`);
          }
          if (!downloaded) {
            failArchive(`下载发行包失败：${lastDlErr || '所有下载源均不可用'}`);
            return;
          }

          rec.phase = 'verifying';
          rec.message = '正在校验官方 SHA-256…';
          rec.log.appendLine(`[installer] ${rec.message}`);
          const actualSha = await sha256File(archiveFile);
          if (state.cancelled) { finalizeCancelled(); return; }
          if (actualSha !== archiveRelease.sha256) {
            try { fs.rmSync(archiveFile, { force: true }); } catch {}
            failArchive(`官方 SHA-256 校验失败（期望 ${archiveRelease.sha256.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…），已中止安装`);
            return;
          }
          rec.log.appendLine(`[installer] 官方 SHA-256 校验通过：${actualSha}`);

          rec.phase = 'extracting';
          rec.message = '正在安全校验并解包发行包…';
          rec.log.appendLine(`[installer] ${rec.message}`);
          const exRes = await ops.extractArchive({
            archivePath: archiveFile,
            extractDir: stagingDir,
            mode: spec.extractMode || 'single-binary',
            targetEntry: spec.targetEntry,
            destBinRelPath: spec.binRelPath,
            stripPrefix: spec.stripPrefix || '',
            maxEntries: spec.maxEntries || DEFAULT_MAX_ENTRIES,
            maxUnpackedBytes: spec.maxUnpackedBytes || DEFAULT_MAX_UNPACKED_BYTES,
            onChild: attachChild,
          });
          state.proc = null;
          state.pgid = 0;
          try { fs.rmSync(archiveFile, { force: true }); } catch {}
          if (state.cancelled) { finalizeCancelled(); return; }
          if (!exRes.ok) {
            failArchive(`安全解包失败：${exRes.msg || '未知错误'}`);
            return;
          }
          rec.log.appendLine(`[installer] 安全解包完成（${exRes.count} 项，${exRes.totalBytes} 字节）`);
        } else {
        if (regCheck.url) {
          rec.log.appendLine(`[installer] 使用镜像源：${stripUrlCredentials(regCheck.url)}`);
        } else if (registry === '') {
          rec.log.appendLine('[installer] 使用官方默认 npm 源');
        }
        const proxyInfo = classifyProxy(proxy);
        if (proxyInfo.mode === 'http') {
          rec.log.appendLine('[installer] 已复用控制台 HTTP/HTTPS 代理配置');
        } else if (proxyInfo.warn) {
          rec.log.appendLine(`[installer] 警告：${proxyInfo.warn}`);
        }

        if (spec.ignoreScripts) {
          rec.log.appendLine('[installer] 安全策略：已启用 --ignore-scripts（跳过 npm lifecycle scripts）');
        } else {
          rec.log.appendLine(`[installer] 安全提示：该包安装时需执行 lifecycle scripts（${spec.lifecycleScriptsReason || '准备平台原生二进制'}），同时会允许传递依赖执行 lifecycle scripts，已按白名单允许执行；请仅从可信 HTTPS 源安装。`);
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
          extraNodeDirs: getExtraNodeDirs(),
          proxy,
          cacheDir: taskCacheDir,
          homeDir: taskHomeDir,
          binDir,
        });

        rec.phase = 'installing';
        rec.message = `正在通过 npm ${action === 'update' ? '更新' : '安装'} ${spec.package}…`;

        const exitCode = await new Promise((resolve) => {
          let proc;
          let resolved = false;
          let settleTimer = null;
          const finishWait = (code) => {
            if (resolved) return;
            resolved = true;
            if (timer) { clearTimeout(timer); timer = null; }
            if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
            rec.log.flush();
            state.proc = null;
            resolve(typeof code === 'number' ? code : -1);
          };
          try {
            proc = spawn(npmRt.npmBin, args, {
              cwd: stagingDir,
              env,
              stdio: ['ignore', 'pipe', 'pipe'],
              detached: true,
            });
          } catch (e) {
            rec.log.appendLine(`[installer] 启动 npm 失败：${e.message || e}`);
            return finishWait(-1);
          }
          state.proc = proc;
          state.pgid = proc.pid || 0;
          if (state.cancelled) {
            killProcessTree(proc, 'SIGTERM');
            ensureGroupKillWatcher(state, resolvedKillGraceMs).then(() => {
              if (!resolved && !settleTimer) {
                settleTimer = setTimeout(() => finishWait(-1), 250);
                settleTimer.unref?.();
              }
            });
          }
          proc.stdout?.on('data', (d) => rec.log.appendChunk(d, 'stdout'));
          proc.stderr?.on('data', (d) => rec.log.appendChunk(d, 'stderr'));
          timer = setTimeout(() => {
            if (state.proc === proc || (state.pgid && state.pgid === proc.pid)) {
              state.timedOut = true;
              rec.log.appendLine(`[installer] 任务超时（${Math.round(timeoutMs / 1000)} 秒），正在终止子进程…`);
              killProcessTree(proc, 'SIGTERM');
              ensureGroupKillWatcher(state, Math.min(3000, resolvedKillGraceMs)).then(() => {
                if (!resolved && !settleTimer) {
                  settleTimer = setTimeout(() => finishWait(-1), 250);
                  settleTimer.unref?.();
                }
              });
            }
          }, timeoutMs);
          timer.unref?.();
          proc.on('error', (e) => {
            rec.log.appendLine(`[installer] npm 进程错误：${e.message || e}`);
          });
          proc.on('exit', (code) => {
            // 若已取消或超时，不要在主进程 exit 时取消进程组 SIGKILL 定时器；等待整组退出后再收尾
            if (state.cancelled || state.timedOut) {
              ensureGroupKillWatcher(state, resolvedKillGraceMs).then(() => {
                if (!resolved && !settleTimer) {
                  settleTimer = setTimeout(() => finishWait(typeof code === 'number' ? code : -1), 250);
                  settleTimer.unref?.();
                }
              });
            }
          });
          proc.on('close', (code) => {
            if (timer) { clearTimeout(timer); timer = null; }
            const pgid = Number(proc.pid || state.pgid || 0);
            if ((state.cancelled || state.timedOut) && pgid && isProcessGroupAlive(pgid)) {
              // 主进程虽已关闭 stdio，但后代进程仍存活：保持/启动强杀监控，确认整组退出后再结束任务
              ensureGroupKillWatcher(state, resolvedKillGraceMs).then(() => finishWait(code));
              return;
            }
            if (state.groupKillPromise && isProcessGroupAlive(pgid)) {
              state.groupKillPromise.then(() => finishWait(code));
              return;
            }
            clearGroupKillTimers(state);
            state.pgid = 0;
            finishWait(code);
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
        }

        rec.phase = 'verifying';
        rec.message = `正在校验可执行文件与版本（--version 最多等待 ${resolvedProbeTimeoutMs / 1000} 秒，首次启动可能较慢）…`;
        rec.log.appendLine(`[installer] ${rec.message}`);
        const stagedBin = findManagedBinaryInDir(stagingDir, agent);
        if (!stagedBin) {
          rec.status = 'failed';
          rec.phase = 'failed';
          rec.error = isArchive
            ? `解包完成但未找到预期的可执行文件（期望：${spec.binRelPath}）`
            : `安装完成但未在 node_modules/.bin 中找到可执行文件（期望：${(spec.binNames || [agent.cmd]).join(' / ')}）`;
          rec.message = prevVersion ? `${rec.error}；已保留原托管版本 v${prevVersion}` : rec.error;
          rec.log.appendLine(`[installer] ${rec.message}`);
          return;
        }

        const pkgVer = isArchive
          ? sanitizeProbeVersion(archiveRelease?.version || '')
          : sanitizeProbeVersion(readPackageVersion(stagingDir, spec.package));
        const extraProbeDirs = [npmRt.npmDir, ...getExtraNodeDirs()].filter(Boolean);
        const probeEnv = {
          HOME: agentId === 'grok' && homeDir ? homeDir : taskHomeDir,
          PATH: buildSafePath(extraProbeDirs, binDir),
          ...(agentId === 'goose' ? { GOOSE_DISABLE_KEYRING: '1' } : {}),
        };
        const probe = await probeBinary(stagedBin, binDir, probeEnv, {
          timeoutMs: resolvedProbeTimeoutMs,
          onChild: (child) => {
            state.proc = child;
            state.pgid = child?.pid || 0;
            if (state.cancelled) {
              killProcessTree(child, 'SIGTERM');
              ensureGroupKillWatcher(state, resolvedKillGraceMs);
            }
          },
        });
        if (state.groupKillPromise && isProcessGroupAlive(state.pgid)) {
          await state.groupKillPromise;
        }
        state.proc = null;
        state.pgid = 0;
        if (state.cancelled) {
          finalizeCancelled();
          return;
        }
        if (!probe.ok || probe.code !== 0 || probe.timedOut) {
          const probeErr = sanitizeBoundedText(probe.error || (probe.timedOut ? '探测超时' : `退出码 ${probe.code}`), 240);
          rec.status = 'failed';
          rec.phase = 'failed';
          rec.error = `新版本可执行性验证失败：${probeErr}`;
          rec.message = prevVersion
            ? `更新失败：新版本无法正常运行（${probeErr}），已保留原托管版本 v${prevVersion}`
            : `安装失败：新版本无法正常运行（${probeErr}），未激活安装`;
          rec.log.appendLine(`[installer] ${rec.message}`);
          return;
        }
        const probeOutputText = probe.output || probe.raw || '';
        const outputCheck = assessProbeOutput(probeOutputText);
        if (!outputCheck.ok) {
          rec.status = 'failed';
          rec.phase = 'failed';
          rec.error = `新版本可执行性验证失败：${outputCheck.reason}`;
          rec.message = prevVersion
            ? `更新失败：${outputCheck.reason}，已保留原托管版本 v${prevVersion}`
            : `安装失败：${outputCheck.reason}，未激活安装`;
          rec.log.appendLine(`[installer] ${rec.message}`);
          return;
        }
        const probeVer = sanitizeProbeVersion(probe.version) || sanitizeProbeVersion(probeOutputText);
        let detectedVer = '';
        if (probeVer) {
          detectedVer = probeVer;
          rec.log.appendLine(`[installer] 版本探针成功：${detectedVer}`);
        } else if (pkgVer) {
          detectedVer = pkgVer;
          rec.log.appendLine(`[installer] 版本探针退出码为 0，未返回标准 semver，回退使用 package.json 版本：${detectedVer}`);
        } else {
          rec.status = 'failed';
          rec.phase = 'failed';
          rec.error = '新版本可执行性验证失败：未获取到合法版本号';
          rec.message = prevVersion
            ? `更新失败：未获取到新版本合法版本号，已保留原托管版本 v${prevVersion}`
            : '安装失败：未获取到合法版本号，未激活安装';
          rec.log.appendLine(`[installer] ${rec.message}`);
          return;
        }

        const binName = path.basename(stagedBin);
        const nowIso = new Date().toISOString();
        const meta = isArchive
          ? {
              managed: true,
              agentId,
              method: spec.method,
              ...(spec.repo ? { repo: spec.repo } : {}),
              ...(spec.source ? { source: spec.source } : {}),
              version: detectedVer || archiveRelease?.version || '',
              sha256: archiveRelease?.sha256 || '',
              assetName: archiveRelease?.assetName || '',
              binName,
              installedAt: prevMeta?.installedAt || nowIso,
              updatedAt: nowIso,
            }
          : {
              managed: true,
              agentId,
              method: 'npm',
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
        const ownership = inspectTarget(agent);
        if (ownership === 'unsafe') throw new Error('无法确认现有目录归属，已拒绝覆盖');
        const hadPrev = ownership === 'owned';
        const backupName = path.basename(backupDir);
        writePendingInstallMarker(rootDir, agentId, {
          phase: 'activating',
          backupName: hadPrev ? backupName : '',
          hasBackup: hadPrev,
          previousVersion: prevVersion || '',
          newVersion: detectedVer || '',
          startedAt: nowIso,
        });
        try {
          if (hadPrev) {
            fs.renameSync(targetDir, backupDir);
            movedOld = true;
          }
          fs.renameSync(stagingDir, targetDir);
        } catch (swapErr) {
          let backupHint = '';
          let restoredCleanly = !movedOld;
          if (movedOld && !fs.existsSync(targetDir)) {
            try {
              fs.renameSync(backupDir, targetDir);
              restoredCleanly = isValidManagedInstallDir(rootDir, targetDir, agent);
            } catch (restoreErr) {
              backupHint = `；旧版本备份已保留于 ${backupDir}（自动回滚失败：${sanitizeLogLine(restoreErr?.message || restoreErr)}）`;
            }
          }
          if (restoredCleanly) {
            removePendingInstallMarker(rootDir, agentId);
          } else {
            try {
              writePendingInstallMarker(rootDir, agentId, {
                phase: 'rollback_failed',
                backupName: movedOld ? backupName : '',
                hasBackup: movedOld,
                previousVersion: prevVersion || '',
                newVersion: detectedVer || '',
                startedAt: nowIso,
                error: sanitizeLogLine(swapErr?.message || swapErr),
              });
            } catch {}
          }
          throw new Error(`切换托管目录失败：${swapErr.message || swapErr}${backupHint}`);
        }

        const finalBin = isArchive
          ? path.join(targetDir, ...spec.binRelPath.split('/'))
          : path.join(targetDir, 'node_modules', '.bin', binName);
        try {
          await onInstalled({ agentId, binPath: finalBin, version: detectedVer || '', source: 'managed', npmDir: npmRt.npmDir });
        } catch (hookErr) {
          const hookMsg = sanitizeLogLine(hookErr?.message || hookErr);
          let rollbackNote = '';
          let rolledBackCleanly = false;
          try {
            if (isInsideDir(rootDir, targetDir) && fs.existsSync(targetDir)) {
              fs.rmSync(targetDir, { recursive: true, force: true });
            }
            if (movedOld && isInsideDir(rootDir, backupDir) && fs.existsSync(backupDir)) {
              fs.renameSync(backupDir, targetDir);
              rolledBackCleanly = isValidManagedInstallDir(rootDir, targetDir, agent);
              rollbackNote = prevVersion ? `，已回滚保留原托管版本 v${prevVersion}` : '，已回滚恢复原托管目录';
            } else {
              rolledBackCleanly = !fs.existsSync(targetDir);
              rollbackNote = '，已清理新换入的托管目录';
            }
          } catch (rbErr) {
            const keepHint = movedOld && fs.existsSync(backupDir) ? `；原版本备份已保留于 ${backupDir}，请勿删除以便恢复或重试` : '';
            rollbackNote = `，回滚失败：${sanitizeLogLine(rbErr?.message || rbErr)}${keepHint}`;
          }
          if (rolledBackCleanly) {
            removePendingInstallMarker(rootDir, agentId);
          } else {
            try {
              writePendingInstallMarker(rootDir, agentId, {
                phase: 'rollback_failed',
                backupName: movedOld ? backupName : '',
                hasBackup: movedOld,
                previousVersion: prevVersion || '',
                newVersion: detectedVer || '',
                startedAt: nowIso,
                error: hookMsg,
              });
            } catch {}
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

        let markerCleared = removePendingInstallMarker(rootDir, agentId);
        if (!markerCleared) {
          // 立即重试一次；若仍失败则尝试将标记更新为 committed 并记录明确警告，避免重启后误回滚
          markerCleared = removePendingInstallMarker(rootDir, agentId);
        }
        if (!markerCleared) {
          let markedCommitted = false;
          try {
            writePendingInstallMarker(rootDir, agentId, {
              phase: 'committed',
              backupName: movedOld ? backupName : '',
              hasBackup: movedOld,
              previousVersion: prevVersion || '',
              newVersion: detectedVer || '',
              startedAt: nowIso,
              committedAt: new Date().toISOString(),
            });
            markedCommitted = true;
          } catch {}
          const warnMsg = markedCommitted
            ? `[installer] 警告：${agent.label} 已接入但未能删除安装事务标记，已更新标记为 committed 并保留备份目录以便启动时核验`
            : `[installer] 警告：${agent.label} 已接入但未能删除或更新安装事务标记，已保留备份目录以便人工核验`;
          rec.log.appendLine(warnMsg);
          appendConsoleLog(warnMsg);
        } else if (movedOld && isInsideDir(rootDir, backupDir) && isValidManagedInstallDir(rootDir, targetDir, agent)) {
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
        if (!state.groupKillPromise) clearGroupKillTimers(state);
        rec.log.flush();
        rec.finishedAt = new Date().toISOString();
        activeByAgent.delete(agentId);
        // 清理临时目录（绝不影响已激活的 targetDir）
        if (isInsideDir(rootDir, stagingDir) && fs.existsSync(stagingDir)) {
          try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
        }
        if (isInsideDir(rootDir, taskHomeDir) && fs.existsSync(taskHomeDir)) {
          try { fs.rmSync(taskHomeDir, { recursive: true, force: true }); } catch {}
        }
        const hasPendingMarker = (() => {
          try { return fs.existsSync(pendingInstallMarkerPath(rootDir, agentId)); } catch { return true; }
        })();
        if (rec.status === 'succeeded' && !hasPendingMarker && isInsideDir(rootDir, backupDir) && fs.existsSync(backupDir) && isValidManagedInstallDir(rootDir, targetDir, agent)) {
          try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
        }
      }
    })();

    return { ok: true, status: 202, task: publicTask(rec, true), msg: `已开始${action === 'update' ? '更新' : '安装'} ${agent.label}` };
  }

  // Linux/fnOS: pin each ancestor without following symlinks. All operations
  // below are relative to the open directory, never to a link's destination.
  function grokNativeBin(remove = false) {
    const fds = [];
    const absent = { state: 'absent' };
    const blocked = { state: 'blocked' };
    if (!homeDir) return absent;
    if (process.platform !== 'linux' || !path.isAbsolute(homeDir) ||
        path.resolve(homeDir) !== path.join(path.dirname(rootDir), 'home')) return blocked;
    const bin = path.join(homeDir, '.grok', 'bin');
    const parts = bin.split('/').filter(Boolean);
    try {
      // Linux O_PATH lets the package user traverse search-only volume parents.
      const flags = 0o10000000 | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
      let dir = '/';
      for (const part of parts) {
        const fd = fs.openSync(path.join(dir, part), flags);
        fds.push(fd);
        dir = `/proc/self/fd/${fd}`;
        if (!fs.existsSync(dir)) return blocked;
      }
      const binaries = [];
      const links = [];
      const versioned = /^grok-\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9._-]+)?$/;
      for (const name of fs.readdirSync(dir)) {
        if (!['grok', 'agent', 'gork'].includes(name) && !versioned.test(name)) continue;
        const file = path.join(dir, name);
        const stat = fs.lstatSync(file);
        if (stat.isSymbolicLink() && !versioned.test(name)) {
          const raw = fs.readlinkSync(file);
          const target = path.basename(raw);
          if (![target, './' + target, path.join(bin, target)].includes(raw) ||
              !(versioned.test(target) || (target === 'grok' && name !== 'grok'))) return blocked;
          links.push(file);
        } else if (stat.isFile() && (name === 'grok' || versioned.test(name)) && (stat.mode & 0o111)) {
          binaries.push(file);
        } else if (name !== 'agent' && name !== 'gork') return blocked;
      }
      if (!links.length && !binaries.length) return absent;
      if (!remove) return { state: 'present' };
      for (const file of [...links, ...binaries]) fs.unlinkSync(file);
      // Leave unrelated files and subdirectories intact.
      if (!fs.readdirSync(dir).length) fs.rmdirSync(`/proc/self/fd/${fds.at(-2)}/bin`);
      return { state: 'removed' };
    } catch (e) {
      if (e.code === 'ENOENT' && fds.length < parts.length) return absent;
      return blocked;
    } finally {
      for (const fd of fds.reverse()) fs.closeSync(fd);
    }
  }

  function cleanupGrokNativeBin() {
    const result = grokNativeBin(true);
    if (result.state === 'blocked') {
      return { ok: false, status: 409, msg: 'Grok 原生清理未完成，请检查 HOME 目录、链接边界、文件类型及权限。' };
    }
    const msg = result.state === 'removed' ? '已清理 Grok 原生程序和启动链接' : '未发现待清理的 Grok 原生程序';
    return { ok: true, status: 200, msg: msg + '，请在同一主机的 Orca 客户端主动刷新 Agent 列表。' };
  }

  async function runUninstall(agentId) {
    const agent = AGENT_BY_ID[agentId];
    if (!agent) return { ok: false, status: 400, msg: '未知的 Agent 类型' };
    if (activeByAgent.has(agentId)) {
      return { ok: false, status: 409, code: 'AGENT_TASK_BUSY', msg: `${agent.label} 当前有任务在运行，请先取消或等待完成` };
    }
    const targetDir = managedAgentDir(rootDir, agentId);
    if (inspectTarget(agent) !== 'owned') {
      return { ok: false, status: 400, code: 'NOT_MANAGED', msg: '无法确认目录归属，仅支持卸载控制台托管安装的 Agent' };
    }
    const meta = readManagedMeta(rootDir, agentId);
    const rec = createTask(agentId, 'uninstall', meta?.package || getInstallSpec(agentId)?.package || '');
    rec.previousVersion = meta?.version || '';
    rec.status = 'running';
    rec.phase = 'uninstalling';
    rec.startedAt = new Date().toISOString();
    rec.log.appendLine(`[installer] 开始卸载托管安装的 ${agent.label}：${targetDir}`);
    activeByAgent.set(agentId, { task: rec, proc: null, cancelled: false, timedOut: false, killTimer: null });

    try {
      fs.rmSync(targetDir, { recursive: true, force: true });
      const native = agentId === 'grok' ? cleanupGrokNativeBin() : null;
      if (native) rec.log.appendLine(native.msg);
      await onUninstalled({ agentId, managedRoot: rootDir });
      rec.status = 'succeeded';
      rec.phase = 'done';
      rec.exitCode = 0;
      rec.message = `已卸载托管安装的 ${agent.label}（未删除账号配置与登录态）` + (native?.msg || '');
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
    if (action === 'cleanup-grok-bin') {
      if (agentId !== 'grok') return { ok: false, status: 400, msg: '仅支持 Grok 原生程序清理' };
      if (activeByAgent.has(agentId) || findManagedBinary(rootDir, AGENT_BY_ID.grok)) {
        return { ok: false, status: 409, msg: 'Grok 正在执行任务或已托管安装，请刷新状态' };
      }
      return cleanupGrokNativeBin();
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
    if (!state.proc && !(state.pgid && isProcessGroupAlive(state.pgid))) {
      return { ok: false, status: 409, msg: '当前阶段不可中断，请稍候' };
    }
    state.cancelled = true;
    state.task.log.appendLine('[installer] 收到取消请求，正在终止子进程…');
    if (state.proc) {
      killProcessTree(state.proc, 'SIGTERM');
    } else if (state.pgid) {
      killProcessGroup(state.pgid, 'SIGTERM');
    }
    ensureGroupKillWatcher(state, resolvedKillGraceMs);
    return { ok: true, status: 200, msg: '已发送取消信号', task: publicTask(state.task, true) };
  }

  function shutdown({ graceMs = 2000 } = {}) {
    const waiting = [];
    for (const [, state] of activeByAgent) {
      state.cancelled = true;
      if (state.resolveGroupKill) {
        const res = state.resolveGroupKill;
        state.resolveGroupKill = null;
        clearGroupKillTimers(state);
        res();
      } else {
        clearGroupKillTimers(state);
      }
      if (state.proc) {
        waiting.push(terminateAndWait(state.proc, graceMs));
      } else if (state.pgid && isProcessGroupAlive(state.pgid)) {
        waiting.push(terminateAndWait(state.pgid, graceMs));
      }
    }
    for (const proc of [...auxProcs]) {
      waiting.push(terminateAndWait(proc, graceMs));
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
