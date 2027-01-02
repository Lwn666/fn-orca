#!/usr/bin/env node
import { once } from 'node:events';
import { monitorGateway } from './lib/gateway.mjs';
// Orca FPK 控制台（零依赖，跑在 Orca 服务端包自带的 Node 上）
// 架构：
//   1) 统一网关入口：Unix Socket ${TRIM_APPDEST}/app.sock（/app/orca-console 前缀，权限 660，信任网关注入的 X-Trim-* 头）
//   2) 可选 TCP 直连入口（默认关闭，开启前必须设置访问密码；PBKDF2-SHA256 摘要 + 会话令牌只存 SHA-256）
//   3) 守护 orcad 子进程（orca-ide serve），捕获并脱敏 Pairing URL，异常退出自动退避重启
//   4) 仅通过应用数据目录内的托管目录（managed-agents）管理官方 npm CLI agents，生成 PATH 包装脚本接入 Orca
// 安全：不扫描其他应用私有目录、仅在服务端查询飞牛共享授权；配对链接只在内存与已鉴权页面展示，日志中脱敏；所有外部命令不经 shell。
import { authorizedFolders } from './lib/shared-access.mjs';
import { checkDefault, liveRoot, changeRoot, WorkspaceError } from './lib/workspace.mjs';
import {
  createOrcaRpcClient,
  hasCapability,
  isValidConnectorSource,
  isValidMcpServerId,
  parseConnectorCallback,
  parseConnectorRedeemInput,
  validateGoogleDesktopClientJson,
  extractMcpCallbackQuery,
  sanitizeMcpServerPublicView,
  mapMcpSignInError,
  mapConnectorErrorMessage,
  isManagedAccountAgent,
  isValidManagedAccountId,
  validateHostAccountSignInCode,
  sanitizeManagedAccountsSnapshot,
  sanitizeHostSignInStatus,
  mapHostSignInError,
} from './lib/orca-rpc.mjs';
import http from 'node:http';
import { workspaceOwner, gatewayAdmin } from './lib/workspace-owner.mjs';
import { existingWildcard, createWorkspace, expireWorkspaceCookie, loadRenderer, supportsWorkspaceBind, mount as webMount, issueOffer } from './lib/web-workspace.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  PKGVAR, CFG_FILE, MANAGED_MIGRATION_BACKUP_FILE, atomicWrite, saveSettings, migrateLegacySettingsFile,
  migrateExternalAgentsToManagedOnly,
  isValidRelayId, makeRelayId, normalizeCodexOverrides, normalizeModelsList, normalizeDetectedProtocols, normalizeRelayEntry,
  RELAY_PROTOCOLS, RELAY_AUTH_MODES, MAX_RELAYS, MAX_MODELS_PER_RELAY,
  hashPassword, verifyPasswordAsync, validatePassword,
  createSession, verifySession, revokeSession, revokeSessions,
  normalizeProxyUrl, normalizeUpdateMirror, PROXY_ENV_NAME_RE, createByteCap, isForbiddenEnvKey,
} from './lib/settings.mjs';
import {
  REGISTRY, AGENT_BY_ID, PROTOCOL_OPENAI_RESPONSES, PROTOCOL_OPENAI_CHAT, PROTOCOL_ANTHROPIC_MESSAGES, PROTOCOL_GEMINI,
  resolveAgentProtocol, safeBasePath, shQuote, detectAll, writeShim, removeShim, testShim,
  agentHome, shimPath, isSameFilePath, hasValidAuthFile,
} from './lib/agents.mjs';
import {
  ORCA_RELAY_MARKER, isValidHttpUrl, sameOriginUrl, redactSecrets, maskProxyUrl, isMaskedProxyUrl, stripV1Suffix,
  isRelayCredentialKey, hasRelayEnv, authModeOrder, parseModelsResponse, classifyProbeResponse, normalizeGeminiModelId,
  applyClaudeModelOptions, buildClaudeRelayEnv, buildGenericRelayEnv, buildGeminiRelayEnv, applyGeminiSettingsConfig, removeGeminiRelayConfig,
  cleanStaleRelayEnv, stripRelayManagedEnv, applyProxyEnv,
  buildCodebuddyRelayEnv, buildPiRelayEnv, buildPiProviderConfig,
  applyPiModelsConfig, removePiRelayConfig, applyPiSettingsConfig, removePiSettingsConfig,
  selectCompatibleRelays, relayModelListForConfig, buildDshPatchYaml, mergeDshCredentialsYaml,
  buildCodexCatalog, emptyCodexCatalog, buildCodexConfigToml, buildOpencodeConfigObj, parseRelayMetaFromText, relayPublicView,
  resolveAgentModelTestTarget, classifyModelTestResponse,
} from './lib/relay.mjs';

import {
  resolveServerDir, isCompleteServerDir, validatePortPair, installRuntime, officialRelease, verifyArchive, latestOfficialTag,
} from './lib/runtime.mjs';
import {
  createInstallerManager, findManagedBinary, findNpmRuntime, isManagedPath, cleanupStaleManagedDirs, validateRegistryUrl, INSTALL_ACTIONS,
} from './lib/installer.mjs';
import { mergeCodexHomeConfig, stripCodexHomeConfig } from './lib/codex-config.mjs';
import { parseJsonc } from './lib/jsonc.mjs';
import {
  ORCA_CLOUD_LOGIN_HOSTS, GH_LOGIN_HOSTS,
  nativeCleanOutput, configuredOrcaCloudLoginOrigins, parseOrcaCloudLoginPromptOutput,
  parseGhDevicePromptOutput, parseClaudeAuthStatusOutput, parseCodexLoginStatusOutput,
  parseCodexDevicePromptOutput, parseClaudeLoginUrlOutput,
  validateGhPatInput,
} from './lib/native-auth.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APPDEST = process.env.TRIM_APPDEST || path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(__dirname, 'public');
const ORCA_PORT = parseInt(process.env.port || process.env.ORCA_PORT || '6768', 10);
const CONSOLE_PORT_DEFAULT = parseInt(process.env.console_port || process.env.CONSOLE_PORT || '6769', 10);
const BUNDLED_SERVER_DIR = path.join(APPDEST, 'server');
const VAR_SERVER_DIR = path.join(PKGVAR, 'server');
const BIN_DIR = path.join(PKGVAR, 'bin');
const HOME_DIR = path.join(PKGVAR, 'home');
const PROFILE_DIR = path.join(PKGVAR, 'orca-profile');
const AGENTS_DIR = path.join(PKGVAR, 'agents');
const MANAGED_AGENTS_DIR = path.join(PKGVAR, 'managed-agents');
const MANAGED_CACHE_DIR = path.join(MANAGED_AGENTS_DIR, '.npm-cache');
const LOG_FILE = path.join(PKGVAR, 'orca-serve.log');
const CONSOLE_LOG_FILE = path.join(PKGVAR, 'console.log');
const GW_PREFIX = '/app/orca-console';
const CONSOLE_VERSION = '1.1.0'; // 控制台自身版本，与 Orca 服务端版本独立
const ORCA_ARCH = process.arch === 'arm64' ? 'arm64' : 'x64';
const RELEASES_BASE = 'https://github.com/stablyai/orca/releases';

// Preview environment flags never grant permanent ownership.
const ownership = workspaceOwner(path.join(PKGVAR, 'workspace-owner.json'));
const webRenderer = loadRenderer(BUNDLED_SERVER_DIR);
let webRuntime = false;
let webStarted = false;
let runningBind;
let verifiedListener = false;
function webReady() {
  if (!orcaProc || !webRuntime || !webStarted || manualStop) return false;
  // Avoid reading procfs for every static resource. Recheck before each offer.
  if (!verifiedListener && runningBind === '') verifiedListener = existingWildcard(ORCA_PORT);
  return verifiedListener || supportsWorkspaceBind(runningBind, true);
}
function configuredWorkspace() {
  const config = ownership.get();
  if (!config?.enabled) return null;
  return createWorkspace({
    origin: config.origin, owner: config.owner, port: ORCA_PORT, renderer: webRenderer, available: webReady,
    offer: async endpoint => {
      if (runningBind === '' && !existingWildcard(ORCA_PORT)) throw new Error('Listener unavailable');
      const url = await issueOffer(path.join(BUNDLED_SERVER_DIR, 'bin/orca-ide'), orcaEnv(), endpoint);
      pairingUrl = '';
      return url;
    },
  });
}
let web = configuredWorkspace();

function activeServer() {
  // Existing same-version writable installations may lack the matching renderer.
  return resolveServerDir(PKGVAR, APPDEST, web && webRenderer ? '1.4.327' : null);
}

for (const d of [PKGVAR, BIN_DIR, HOME_DIR, PROFILE_DIR, AGENTS_DIR, MANAGED_AGENTS_DIR]) {
  try { fs.mkdirSync(d, { recursive: true }); } catch {}
}

const migration = migrateLegacySettingsFile(CFG_FILE);
let cfg = migration.settings;
if (migration.migrated) {
  console.log(`[console] 已无损迁移旧版中转站配置（来源：${migration.migrationSource}），备份：${migration.backupFile}`);
}

// ---------- 工具 ----------
function lanIP() {
  const ifaces = os.networkInterfaces();
  let fallback = '';
  for (const list of Object.values(ifaces)) {
    for (const n of list || []) {
      if (n.family !== 'IPv4' || n.internal) continue;
      if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(n.address)) return n.address; // Tailscale 优先
      if (!fallback) fallback = n.address;
    }
  }
  return fallback || '127.0.0.1';
}
function orcaVersion() {
  try {
    const first = fs.readFileSync(activeServer().versionFile, 'utf8').trim().split('\n')[0];
    return first.replace(/^orca\s+/i, '');
  } catch { return 'unknown'; }
}
function normVer(v) {
  return String(v || '').trim().replace(/^v/i, '');
}
function semverCmp(a, b) {
  const pa = normVer(a).split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
  const pb = normVer(b).split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

const SENSITIVE_ENV_RE = /(API_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET|PASSWORD|PRIVATE_KEY|COOKIE|BEARER|^TOKEN$|_TOKEN$)/i;
const ENV_MASK_SENTINEL = '••••••••';

function maskSettingsEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env || {})) {
    if (v !== undefined && v !== null && String(v) !== '' && SENSITIVE_ENV_RE.test(k)) out[k] = ENV_MASK_SENTINEL;
    else out[k] = (PROXY_ENV_NAME_RE.test(k) && typeof v === 'string') ? maskProxyUrl(v) : v;
  }
  return out;
}

function resolveProxyValue(raw, prevProxy = '') {
  if (typeof raw !== 'string') {
    return { ok: false, msg: '代理地址格式不正确' };
  }
  const s = raw.trim();
  if (!s) return { ok: true, proxy: '' };
  if (isMaskedProxyUrl(s)) {
    if (prevProxy && s === maskProxyUrl(prevProxy)) {
      return { ok: true, proxy: String(prevProxy).trim() };
    }
    return { ok: false, msg: '代理密码已脱敏，修改代理地址或新增代理时请填写完整凭据' };
  }
  return { ok: true, proxy: s };
}

// 公共 GitHub Release 镜像前缀。下载优先走镜像，失败再回退 GitHub 直连/代理。
// 可通过 cfg.updateMirror 或环境变量 ORCA_UPDATE_MIRROR（逗号或空白分隔）追加自定义前缀。
const DEFAULT_UPDATE_MIRRORS = ['https://gh-proxy.org/', 'https://gh-proxy.com/', 'https://ghproxy.net/'];

function updateMirrorPrefixes() {
  const raw = String(cfg.updateMirror || process.env.ORCA_UPDATE_MIRROR || '').trim();
  const custom = raw ? raw.split(/[\s,]+/).filter(Boolean) : [];
  const out = [];
  for (const m of [...custom, ...DEFAULT_UPDATE_MIRRORS]) {
    if (!isValidHttpUrl(m)) continue;
    const prefix = m.endsWith('/') ? m : `${m}/`;
    if (!out.includes(prefix)) out.push(prefix);
  }
  return out;
}

function mirrorHost(prefix) {
  try { return new URL(prefix).host; } catch { return 'mirror'; }
}

function updateDownloadCandidates(officialUrl, proxy) {
  const list = updateMirrorPrefixes().map((prefix) => ({
    url: `${prefix}${officialUrl}`, kind: 'mirror', label: mirrorHost(prefix), proxy: '',
  }));
  list.push({ url: officialUrl, kind: proxy ? 'proxy' : 'direct', label: proxy ? '代理' : '直连', proxy: proxy || '' });
  if (proxy) list.push({ url: officialUrl, kind: 'direct', label: '直连', proxy: '' });
  return list;
}

function updateSourceText(cand) {
  if (cand.kind === 'mirror') return `经镜像 ${cand.label}`;
  if (cand.kind === 'proxy') return '经代理';
  return '直连';
}

// 获取指定版本（默认最新）的 Orca 服务端包信息
async function resolveRelease(version, proxy = '') {
  if (!version) {
    const head = await curlRequest(RELEASES_BASE + '/latest', { 'User-Agent': 'orca-console/1.0' }, proxy, false, true, true);
    version = latestOfficialTag(head);
  }
  return officialRelease(version, ORCA_ARCH);
}

function escCurlCfg(v) {
  return String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\x00-\x1f\x7f]/g, '');
}

function curlHead(url, proxy = '') {
  return new Promise((resolve) => {
    let child;
    const args = ['-q', '--proto', '=https', '--tlsv1.2', '--proto-redir', '=https', '-sS', '-I', '--max-time', '15', '-A', 'orca-console/1.0', '--config', '-'];
    let cfgText = `url = "${escCurlCfg(url)}"\n`;
    if (proxy) cfgText += `proxy = "${escCurlCfg(proxy)}"\n`;
    try { child = spawn('curl', args, { stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { return resolve(''); }
    const MAX_HEAD_BYTES = 262144;
    const cap = createByteCap(MAX_HEAD_BYTES);
    child.stdin?.on('error', () => {});
    child.stdout.on('data', (d) => cap.push(d));
    child.stderr?.on('data', () => {});
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(cap.text()));
    try { child.stdin.write(cfgText); child.stdin.end(); } catch {}
  });
}

let updateCancelRequested = false;
let updateDlChild = null;
let updateState = { running: false, phase: 'idle', message: '', progress: 0, total: 0, downloaded: 0, targetVersion: '', error: '', startedAt: null, finishedAt: null };

function setUpdateState(patch) {
  const next = { ...patch };
  if (typeof next.error === 'string') next.error = redactSecrets(next.error);
  if (typeof next.message === 'string') next.message = redactSecrets(next.message);
  updateState = { ...updateState, ...next };
}

async function probeReleaseSize(tarballUrl, proxy) {
  for (const cand of updateDownloadCandidates(tarballUrl, proxy)) {
    const h = await curlHead(cand.url, cand.proxy);
    const m = h.match(/^content-length:\s*(\d+)/im);
    if (m) return parseInt(m[1], 10);
  }
  return null;
}

async function checkOrcaUpdate(version) {
  const current = orcaVersion();
  const proxy = effectiveGhProxy();
  const rel = await resolveRelease(version, proxy);
  const hasUpdate = semverCmp(rel.version, current) > 0;
  let size = rel.size;
  if (size == null) size = await probeReleaseSize(rel.tarballUrl, proxy);
  return {
    ok: true,
    current,
    latest: rel.version,
    tag: rel.tag,
    hasUpdate,
    arch: ORCA_ARCH,
    assetName: rel.assetName,
    size,
    tarballUrl: rel.tarballUrl,
    sumsUrl: rel.sumsUrl,
    message: hasUpdate ? `发现新版本 v${rel.version}（当前 v${current}）` : `已是最新版本 v${current}`,
  };
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const st = fs.createReadStream(file);
    st.on('data', (d) => h.update(d));
    st.on('error', reject);
    st.on('end', () => resolve(h.digest('hex')));
  });
}

function runCmd(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts }); }
    catch (e) { return resolve({ code: -1, out: '', err: String(e.message || e) }); }
    let out = '', err = '';
    child.stdout?.on('data', (d) => { if (out.length < 65536) out += d.toString(); });
    child.stderr?.on('data', (d) => { if (err.length < 65536) err += d.toString(); });
    child.on('error', (e) => resolve({ code: -1, out, err: String(e.message || e) }));
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function killOrcaProcesses() {
  // 停止 orca-ide / orcad 以及终端守护进程（同时覆盖可写数据目录与随包安装目录，转义正则元字符）
  const targets = [
    `${escapeRegExp(VAR_SERVER_DIR)}/(bin/orca-ide|orcad/)`,
    `${escapeRegExp(BUNDLED_SERVER_DIR)}/(bin/orca-ide|orcad/)`,
  ];
  for (const pat of targets) {
    try { await runCmd('pkill', ['-TERM', '-f', pat]); } catch {}
  }
  for (let i = 0; i < 20; i++) {
    let alive = false;
    for (const pat of targets) {
      const r = await runCmd('pgrep', ['-f', pat]);
      if (r.out.trim()) { alive = true; break; }
    }
    if (!alive) return;
    await sleep(300);
  }
  for (const pat of targets) {
    try { await runCmd('pkill', ['-KILL', '-f', pat]); } catch {}
  }
  await sleep(500);
}

function cleanupStaleUpdateDirs() {
  try {
    const names = fs.readdirSync(PKGVAR);
    // 若可写服务端目录损坏/不完整且存在完整的 server.old-*，优先恢复最新备份再清理其余遗留目录
    if (!isCompleteServerDir(VAR_SERVER_DIR)) {
      const backups = names
        .map((name) => {
          const m = name.match(/^server\.old-(\d+)$/);
          return m ? { name, ts: Number(m[1]) || 0, full: path.join(PKGVAR, name) } : null;
        })
        .filter((x) => x && isCompleteServerDir(x.full))
        .sort((a, b) => b.ts - a.ts);
      if (backups.length) {
        try {
          if (fs.existsSync(VAR_SERVER_DIR)) fs.rmSync(VAR_SERVER_DIR, { recursive: true, force: true });
          fs.renameSync(backups[0].full, VAR_SERVER_DIR);
          appendLog(`[console] 检测到不完整的服务端目录，已从备份恢复：${backups[0].name}`);
        } catch {}
      }
    }
    for (const name of names) {
      if (/^(update-\d+|\.server-update-\d+(?:-[a-f0-9]+)?|server\.old-\d+)$/.test(name)) {
        try { fs.rmSync(path.join(PKGVAR, name), { recursive: true, force: true }); } catch {}
      }
    }
  } catch {}
}

async function performOrcaUpdate(version) {
  // 始终写入可写数据目录 ${TRIM_PKGVAR}/server，同盘原子解压与替换，不再修改安装目录 TRIM_APPDEST
  const tmpRoot = path.join(PKGVAR, `.server-update-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  const archive = path.join(tmpRoot, 'server.tar.gz');
  const extractDir = path.join(tmpRoot, 'extract');
  try {
    // 复用设置页/中转站/环境变量中的 GitHub 代理：下载优先走镜像源
    const proxy = effectiveGhProxy();
    setUpdateState({ running: true, phase: 'resolving', message: '正在获取版本信息…', progress: 0, total: 0, downloaded: 0, targetVersion: version || '', error: '', startedAt: new Date().toISOString(), finishedAt: null });
    const rel = await resolveRelease(version, proxy);
    if (!rel.size) rel.size = await probeReleaseSize(rel.tarballUrl, proxy);
    if (updateCancelRequested) throw new Error('更新已取消');
    const cur = orcaVersion();
    setUpdateState({ targetVersion: rel.version, message: `目标版本 v${rel.version}（当前 v${cur}）` });
    if (!version && semverCmp(rel.version, cur) <= 0) {
      setUpdateState({ running: false, phase: 'done', message: `已是最新版本 v${cur}`, progress: 100, finishedAt: new Date().toISOString() });
      return;
    }
    // 下载前按官方大小预检磁盘（压缩包 + 解压约 2.2 倍），空间不足直接拒绝，避免填满 PKGVAR
    if (rel.size) {
      try {
        const st = fs.statfsSync(PKGVAR);
        const free = Number(st.bavail) * Number(st.bsize);
        if (Number.isFinite(free) && free < rel.size * 2.2) {
          throw new Error(`磁盘可用空间不足（剩余约 ${Math.floor(free / 1048576)} MB，更新约需 ${Math.ceil(rel.size * 2.2 / 1048576)} MB）`);
        }
      } catch (e) {
        if (/磁盘可用空间不足/.test(String(e.message || e))) throw e;
      }
    }
    fs.mkdirSync(tmpRoot, { recursive: true });
    // 1. 下载：优先公共镜像，失败后回退 GitHub 官方（有代理则走代理，再直连）
    const candidates = updateDownloadCandidates(rel.tarballUrl, proxy);
    let dlErr = '';
    let used = null;
    for (const cand of candidates) {
      try { fs.rmSync(archive, { force: true }); } catch {}
      setUpdateState({ phase: 'downloading', message: `正在下载 Orca v${rel.version}（${ORCA_ARCH}，${updateSourceText(cand)}）…`, total: rel.size || 0, downloaded: 0, progress: 0 });
      // 大小/总时长上限：已知官方大小时按 1.05 倍封顶，未知时 2GB/30 分钟封顶，防镜像无限写盘
      const maxFileSize = rel.size ? Math.ceil(rel.size * 1.05) + 1048576 : 2 * 1024 * 1024 * 1024;
      const maxTime = rel.size ? Math.min(3600, Math.max(600, Math.ceil(rel.size / 20000))) : 1800;
      const dlArgs = ['-q', '--proto', '=https', '--tlsv1.2', '--proto-redir', '=https', '-fL', '--retry', '1', '--connect-timeout', '15', '--speed-limit', '30720', '--speed-time', '20', '--max-filesize', String(maxFileSize), '--max-time', String(maxTime), '-A', 'orca-console/1.0', '-o', archive, '--config', '-'];
      let dlCfgText = `url = "${escCurlCfg(cand.url)}"\n`;
      if (cand.proxy) dlCfgText += `proxy = "${escCurlCfg(cand.proxy)}"\n`;
      if (updateCancelRequested) throw new Error('更新已取消');
      const dl = spawn('curl', dlArgs, { stdio: ['pipe', 'ignore', 'pipe'] });
      updateDlChild = dl;
      let err = '';
      dl.stdin?.on('error', () => {});
      dl.stderr.on('data', (d) => { if (err.length < 4096) err += d.toString(); });
      try { dl.stdin.write(dlCfgText); dl.stdin.end(); } catch {}
      const poll = setInterval(() => {
        try {
          const st = fs.statSync(archive);
          const total = updateState.total || 0;
          setUpdateState({ downloaded: st.size, progress: total ? Math.min(99, Math.round((st.size / total) * 100)) : 0 });
        } catch {}
      }, 400);
      const dlCode = await new Promise((resolve) => { dl.on('error', () => resolve(-1)); dl.on('close', (c) => resolve(c)); });
      updateDlChild = null;
      clearInterval(poll);
      if (updateCancelRequested) throw new Error('更新已取消');
      let size = 0;
      try { size = fs.statSync(archive).size; } catch {}
      if (dlCode === 0 && size >= 1024 * 1024) { used = cand; break; }
      const errClean = redactSecrets(err.trim());
      dlErr = dlCode !== 0
        ? `curl 退出码 ${dlCode}${errClean ? `：${errClean.slice(0, 160)}` : ''}`
        : `文件异常（${size} 字节）`;
      appendLog(`[console] Orca 更新下载源失败（${updateSourceText(cand)}）：${dlErr}`);
    }
    if (!used) throw new Error(`下载失败：${dlErr || '所有下载源均不可用'}`);
    appendLog(`[console] Orca 更新包下载完成（${updateSourceText(used)}）`);

    setUpdateState({ phase: 'verifying', message: '正在校验 GitHub 官方 SHA-256…', progress: 0 });
    await verifyArchive(rel, await sha256File(archive), url =>
      curlRequest(url, { 'User-Agent': 'orca-console/1.0' }, proxy, true, false, true));

    if (updateCancelRequested) throw new Error('更新已取消');
    // 3. 解压并校验目录完整性
    setUpdateState({ phase: 'extracting', message: '正在解压…' });
    fs.mkdirSync(extractDir, { recursive: true });
    const tx = await runCmd('tar', ['-xzf', archive, '-C', extractDir, '--strip-components=1']);
    if (updateCancelRequested) throw new Error('更新已取消');
    if (tx.code !== 0) throw new Error(`解压失败：${redactSecrets(tx.err || '').slice(0, 200)}`);
    if (!isCompleteServerDir(extractDir)) {
      throw new Error('解压后的目录结构不正确（缺少可执行 bin/orca-ide、orcad 或内置 Node）');
    }
    const newVer = (() => { try { return fs.readFileSync(path.join(extractDir, 'VERSION'), 'utf8').trim().split('\n')[0]; } catch { return ''; } })();
    if (normVer(newVer.replace(/^orca\s+/i, '')) !== rel.version) throw new Error('更新包 VERSION 与官方版本不一致');
    setUpdateState({ message: `解压完成（${newVer || 'unknown'}），正在替换并重启 Orca…` });

    // 4. 停止旧服务并原子替换 ${TRIM_PKGVAR}/server
    setUpdateState({ phase: 'installing', message: '正在停止旧版 Orca 服务端…' });
    await installRuntime({
      current: VAR_SERVER_DIR,
      staged: extractDir,
      previous: activeServer().dir,
      wasRunning: !!orcaProc,
      stop: async () => {
        await stopOrcaAndWait(9000);
        await killOrcaProcesses();
        if (orcaProc) throw new Error('旧进程尚未退出');
      },
      startAndWait: async () => {
        setUpdateState({ phase: 'restarting', message: '正在启动并验证 Orca 服务端…' });
        const started = startOrca();
        if (!started.ok) throw new Error(started.msg);
        for (let i = 0; i < 80; i++) {
          if (orcaProc && pairingUrl) return;
          if (!orcaProc && i > 10) break;
          await sleep(500);
        }
        throw new Error(lastError || '未收到配对地址');
      },
    });
    setUpdateState({ running: false, phase: 'done', message: `Orca 已更新到 v${rel.version}，服务已重启`, progress: 100, finishedAt: new Date().toISOString() });
    appendLog(`[console] Orca 已更新：${cur} -> v${rel.version}（目录：${VAR_SERVER_DIR}）`);
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  } catch (e) {
    const msg = String(e && e.message || e);
    setUpdateState({ running: false, phase: 'error', error: msg, message: `更新失败：${msg}`, finishedAt: new Date().toISOString() });
    appendLog(`[console] Orca 更新失败：${msg}`);
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

const orcaRpc = createOrcaRpcClient(PROFILE_DIR, { redact: redactSecrets });

// ---------- Orca Cloud 账号登录（优先 RPC，不可用时回退 CLI） ----------
const ORCA_CAP_SERVER_SIGN_IN = 'orca-account.server-sign-in.v1';
const ORCA_CAP_APPROVE_IN_BROWSER = 'orca-account.server-sign-in.approve-in-browser.v1';
const ORCA_CAP_GOOGLE_CONNECT = 'google.connect.v1';
const ORCA_CAP_MCP_SERVERS = 'mcp-servers.v1';
const ORCA_CAP_HOST_SIGN_IN = 'accounts.host-sign-in.v1';

const MANAGED_SIGNIN_SETTLED = new Set(['signedIn', 'failed', 'cancelled']);
const managedSignInFlows = new Map();
let openCodeProbeCache = { bin: '', at: 0, value: null };

function managedAgentBinary(agentId) {
  return nativeAuthAgentBin(agentId);
}

function getManagedSignInView(agent) {
  const entry = managedSignInFlows.get(agent);
  return entry?.view || null;
}

function startManagedSignInPoll(agent, entry) {
  if (!entry || entry.polling || entry.abort || !entry.flowId) return;
  entry.polling = true;
  (async () => {
    try {
      while (!entry.abort && entry.flowId && managedSignInFlows.get(agent) === entry) {
        const res = await orcaRpc.call(
          'accounts.hostSignInWait',
          { flowId: entry.flowId, afterRevision: entry.revision },
          { timeoutMs: 25000 }
        );
        if (entry.abort || managedSignInFlows.get(agent) !== entry) break;
        const clean = sanitizeHostSignInStatus(res, agent);
        if (clean) {
          entry.revision = Math.max(entry.revision, clean.revision);
          entry.view = clean;
          if (MANAGED_SIGNIN_SETTLED.has(clean.phase)) break;
        }
      }
    } catch (e) {
      if (!entry.abort && managedSignInFlows.get(agent) === entry && entry.view && !MANAGED_SIGNIN_SETTLED.has(entry.view.phase)) {
        const errMsg = mapHostSignInError(e?.code, redactSecrets(String(e?.message || e)).slice(0, 240));
        entry.view = { ...entry.view, phase: 'failed', prompt: null, errorCode: typeof e?.code === 'string' ? e.code : 'rpc_error', error: errMsg };
      }
    } finally {
      entry.polling = false;
    }
  })();
}

async function checkOpenCodeStandaloneSupport() {
  const bin = managedAgentBinary('opencode');
  if (!bin) return { installed: false, standalone: false, version: '' };
  if (openCodeProbeCache.bin === bin && openCodeProbeCache.value && Date.now() - openCodeProbeCache.at < 60000) {
    return openCodeProbeCache.value;
  }
  const env = stripRelayManagedEnv(orcaEnv(), { preserveProxy: false });
  env.HOME = HOME_DIR;
  const [helpRes, verRes] = await Promise.all([
    runNativeCapture(bin, ['auth', 'login', '--help'], env, 5000),
    runNativeCapture(bin, ['--version'], env, 5000),
  ]);
  const helpText = nativeCleanOutput(`${helpRes.out || ''}\n${helpRes.err || ''}`);
  const verText = nativeCleanOutput(verRes.out || verRes.err || '').trim().split(/\r?\n/)[0] || '';
  const value = {
    installed: true,
    standalone: helpRes.code === 0 && /--standalone\b/.test(helpText),
    version: redactSecrets(verText).slice(0, 48),
  };
  openCodeProbeCache = { bin, at: Date.now(), value };
  return value;
}

let orcaAuthRpcFlow = { flowId: '', revision: 0, mode: 'approve', state: '', redirectUri: '', abort: false, polling: false };

function mapOrcaAccountStatus(res, capabilities = []) {
  const state = typeof res?.state === 'string' ? res.state : 'unknown';
  const signedIn = state === 'signed-in' || state === 'signed-in-organization' || state === 'signed-in-no-organization';
  const storage = res?.storage && typeof res.storage === 'object'
    ? {
        kind: typeof res.storage.kind === 'string' ? res.storage.kind : 'unknown',
        warning: typeof res.storage.warning === 'string' ? redactSecrets(res.storage.warning).slice(0, 300) : '',
        reason: typeof res.storage.reason === 'string' ? redactSecrets(res.storage.reason).slice(0, 300) : '',
      }
    : null;
  const organizations = Array.isArray(res?.organizations)
    ? res.organizations
        .filter((o) => o && typeof o.orgId === 'string')
        .map((o) => ({ orgId: o.orgId, name: typeof o.name === 'string' ? o.name : o.orgId }))
    : [];
  return {
    mode: 'rpc',
    signedIn,
    state,
    email: typeof res?.email === 'string' ? res.email : '',
    orgId: typeof res?.orgId === 'string' ? res.orgId : '',
    orgName: typeof res?.orgName === 'string' ? res.orgName : '',
    organizations,
    reason: typeof res?.reason === 'string' ? redactSecrets(res.reason).slice(0, 300) : '',
    storage,
    lastConfirmedAt: res?.lastConfirmedAt || null,
    supportsApprove: hasCapability(capabilities, ORCA_CAP_APPROVE_IN_BROWSER),
    result: {
      state,
      account: res?.email ? { email: res.email } : (res?.orgName ? { name: res.orgName } : null),
      organization: res?.orgName || null,
    },
    raw: '',
  };
}

function applyOrcaRpcSignInSnapshot(snap, allowedOrigins) {
  if (!snap || typeof snap !== 'object') return;
  orcaAuthRpcFlow.flowId = snap.flowId || orcaAuthRpcFlow.flowId;
  if (typeof snap.revision === 'number') orcaAuthRpcFlow.revision = snap.revision;
  const phase = snap.phase || '';
  if (phase === 'waiting' && snap.prompt) {
    const p = snap.prompt;
    if (p.kind === 'approve-in-browser' || p.verificationUrl) {
      orcaAuthRpcFlow.mode = 'approve';
      authLoginState = {
        ...authLoginState,
        running: true,
        mode: 'approve',
        url: typeof p.verificationUrl === 'string' ? p.verificationUrl : '',
        code: typeof p.userCode === 'string' ? p.userCode : '',
        expiresAt: p.expiresAt ? new Date(p.expiresAt).toISOString() : authLoginState.expiresAt,
        allowedOrigins,
        message: '请在浏览器打开链接并确认验证码，批准后自动登录',
        error: '',
      };
    } else if (p.authorizeEndpoint || p.hostedCodePageUrl) {
      orcaAuthRpcFlow.mode = 'paste';
      orcaAuthRpcFlow.state = typeof p.state === 'string' ? p.state : '';
      orcaAuthRpcFlow.redirectUri = typeof p.hostedCodePageUrl === 'string' ? p.hostedCodePageUrl : '';
      authLoginState = {
        ...authLoginState,
        running: true,
        mode: 'paste',
        url: typeof p.authorizeEndpoint === 'string' ? p.authorizeEndpoint : (typeof p.hostedCodePageUrl === 'string' ? p.hostedCodePageUrl : ''),
        code: '',
        expiresAt: p.expiresAt ? new Date(p.expiresAt).toISOString() : authLoginState.expiresAt,
        allowedOrigins,
        message: '请在浏览器完成授权，复制页面显示的授权码并粘贴到下方',
        error: '',
      };
    }
  } else if (phase === 'finishing') {
    authLoginState = { ...authLoginState, running: true, message: '正在验证并保存登录态…', error: '' };
  } else if (phase === 'signedIn') {
    orcaAuthRpcFlow = { flowId: '', revision: 0, mode: 'approve', state: '', redirectUri: '', abort: false, polling: false };
    authLoginState = { ...authLoginState, running: false, url: '', code: '', expiresAt: null, message: '登录成功', error: '' };
  } else if (phase === 'cancelled') {
    orcaAuthRpcFlow = { flowId: '', revision: 0, mode: 'approve', state: '', redirectUri: '', abort: false, polling: false };
    authLoginState = { ...authLoginState, running: false, url: '', code: '', expiresAt: null, message: '已取消登录', error: '' };
  } else if (phase === 'failed') {
    const errMsg = redactSecrets(String(snap.error || '登录失败')).slice(0, 300);
    orcaAuthRpcFlow = { flowId: '', revision: 0, mode: 'approve', state: '', redirectUri: '', abort: false, polling: false };
    authLoginState = { ...authLoginState, running: false, url: '', code: '', expiresAt: null, message: `登录失败：${errMsg}`, error: errMsg };
  }
}

function pollOrcaRpcSignIn(flowId, allowedOrigins) {
  if (orcaAuthRpcFlow.polling) return;
  orcaAuthRpcFlow.polling = true;
  (async () => {
    try {
      while (!orcaAuthRpcFlow.abort && orcaAuthRpcFlow.flowId === flowId) {
        const snap = await orcaRpc.call('orcaAccount.signIn.wait', { flowId, afterRevision: orcaAuthRpcFlow.revision }, { timeoutMs: 25000 });
        if (orcaAuthRpcFlow.abort || orcaAuthRpcFlow.flowId !== flowId) break;
        applyOrcaRpcSignInSnapshot(snap, allowedOrigins);
        if (['signedIn', 'failed', 'cancelled'].includes(snap?.phase)) break;
      }
    } catch (e) {
      if (!orcaAuthRpcFlow.abort && orcaAuthRpcFlow.flowId === flowId) {
        const msg = redactSecrets(String(e?.message || e)).slice(0, 240);
        if (e?.code === 'timeout') {
          orcaAuthRpcFlow.polling = false;
          setImmediate(() => pollOrcaRpcSignIn(flowId, allowedOrigins));
          return;
        }
        orcaAuthRpcFlow = { flowId: '', revision: 0, mode: 'approve', state: '', redirectUri: '', abort: false, polling: false };
        authLoginState = { ...authLoginState, running: false, expiresAt: null, error: msg, message: `登录连接中断：${msg}` };
      }
    } finally {
      orcaAuthRpcFlow.polling = false;
    }
  })();
}

async function getOrcaAuthStatusSmart() {
  const probe = await orcaRpc.probe();
  if (probe.available && hasCapability(probe.capabilities, ORCA_CAP_SERVER_SIGN_IN)) {
    try {
      const res = await orcaRpc.call('orcaAccount.status', null, { timeoutMs: 6000 });
      return mapOrcaAccountStatus(res, probe.capabilities);
    } catch (e) {
      return {
        ...(await getOrcaAuthStatus()),
        mode: 'cli',
        rpcWarning: redactSecrets(String(e?.message || e)).slice(0, 200),
      };
    }
  }
  return { ...(await getOrcaAuthStatus()), mode: 'cli' };
}

// ---------- 连接器状态缓存（GitHub / Linear / Slack / Google / MCP） ----------
const connectorTrips = new Map(); // source -> { tripId, source, running, url, expiresAt, message, error }
let googleSignInFlow = { flowId: '', revision: 0, running: false, url: '', redirectUri: '', expiresAt: null, message: '', error: '', services: [], abort: false, polling: false };
const mcpSignInFlows = new Map(); // serverId -> { flowId, revision, running, url, redirectUri, expiresAt, message, error, degraded, abort, polling }

function defaultConnectorTrip(source) {
  return { tripId: '', source, running: false, url: '', expiresAt: null, message: '', error: '' };
}

function defaultGoogleFlowState() {
  return { flowId: '', revision: 0, running: false, url: '', redirectUri: '', expiresAt: null, message: '', error: '', services: [], abort: false, polling: false };
}

function publicGoogleFlow(f) {
  return {
    running: !!f.running,
    url: f.url || '',
    redirectUri: f.redirectUri || '',
    expiresAt: f.expiresAt || null,
    message: f.message || '',
    error: f.error || '',
    services: Array.isArray(f.services) ? f.services : [],
  };
}

function publicMcpFlow(f) {
  return {
    running: !!f.running,
    url: f.url || '',
    redirectUri: f.redirectUri || '',
    expiresAt: f.expiresAt || null,
    message: f.message || '',
    error: f.error || '',
    degraded: !!f.degraded,
  };
}

function applyGoogleSnap(snap) {
  if (!snap || typeof snap !== 'object') return;
  if (snap.flowId) googleSignInFlow.flowId = snap.flowId;
  if (typeof snap.revision === 'number') googleSignInFlow.revision = snap.revision;
  const phase = snap.phase || '';
  if (phase === 'waiting' && snap.prompt) {
    googleSignInFlow.running = true;
    googleSignInFlow.url = typeof snap.prompt.authorizeUrl === 'string' ? snap.prompt.authorizeUrl : '';
    googleSignInFlow.redirectUri = typeof snap.prompt.redirectUri === 'string' ? snap.prompt.redirectUri : '';
    googleSignInFlow.expiresAt = snap.prompt.expiresAt ? new Date(snap.prompt.expiresAt).toISOString() : googleSignInFlow.expiresAt;
    googleSignInFlow.message = '请在系统浏览器完成 Google 授权，然后复制无法加载的 127.0.0.1 回调地址粘贴到下方';
    googleSignInFlow.error = '';
  } else if (phase === 'finishing') {
    googleSignInFlow.running = true;
    googleSignInFlow.message = '正在核对并保存 Google 授权…';
    googleSignInFlow.error = '';
  } else if (phase === 'signedIn') {
    googleSignInFlow = { ...defaultGoogleFlowState(), message: 'Google 账号连接成功' };
  } else if (phase === 'cancelled') {
    googleSignInFlow = { ...defaultGoogleFlowState(), message: '已取消 Google 授权' };
  } else if (phase === 'failed') {
    const msg = redactSecrets(String(snap.error || 'Google 授权失败')).slice(0, 300);
    googleSignInFlow = { ...defaultGoogleFlowState(), message: `Google 授权失败：${msg}`, error: msg };
  }
}

function pollGoogleSignIn(flowId) {
  if (googleSignInFlow.polling) return;
  googleSignInFlow.polling = true;
  (async () => {
    try {
      while (!googleSignInFlow.abort && googleSignInFlow.flowId === flowId) {
        const snap = await orcaRpc.call('google.signIn.wait', { flowId, afterRevision: googleSignInFlow.revision }, { timeoutMs: 25000 });
        if (googleSignInFlow.abort || googleSignInFlow.flowId !== flowId) break;
        applyGoogleSnap(snap);
        if (['signedIn', 'failed', 'cancelled'].includes(snap?.phase)) break;
      }
    } catch (e) {
      if (!googleSignInFlow.abort && googleSignInFlow.flowId === flowId) {
        if (e?.code === 'timeout') {
          googleSignInFlow.polling = false;
          setImmediate(() => pollGoogleSignIn(flowId));
          return;
        }
        const msg = redactSecrets(String(e?.message || e)).slice(0, 240);
        googleSignInFlow = { ...defaultGoogleFlowState(), message: `Google 授权连接中断：${msg}`, error: msg };
      }
    } finally {
      googleSignInFlow.polling = false;
    }
  })();
}

function applyMcpSnap(serverId, snap) {
  const cur = mcpSignInFlows.get(serverId) || { flowId: '', revision: 0, running: false, url: '', redirectUri: '', expiresAt: null, message: '', error: '', degraded: false, abort: false, polling: false };
  if (snap?.flowId) cur.flowId = snap.flowId;
  if (typeof snap?.revision === 'number') cur.revision = snap.revision;
  if (snap?.expiresAt) cur.expiresAt = new Date(snap.expiresAt).toISOString();
  if (snap?.state === 'waiting') {
    cur.running = true;
    cur.url = typeof snap.authorizationUrl === 'string' ? snap.authorizationUrl : cur.url;
    cur.redirectUri = typeof snap.redirectUri === 'string' ? snap.redirectUri : cur.redirectUri;
    cur.message = '请在系统浏览器完成 OAuth 授权，然后粘贴回调地址或查询参数';
    cur.error = '';
    cur.degraded = false;
  } else if (snap?.state === 'finishing') {
    cur.running = true;
    cur.message = '正在验证并保存 MCP 授权…';
    cur.error = '';
  } else if (snap?.state === 'done') {
    cur.running = false;
    cur.url = '';
    cur.redirectUri = '';
    cur.expiresAt = null;
    cur.message = 'MCP OAuth 授权成功';
    cur.error = '';
    cur.degraded = false;
  } else if (snap?.state === 'failed') {
    const mapped = mapMcpSignInError(snap.code, '');
    cur.running = false;
    cur.url = '';
    cur.redirectUri = '';
    cur.expiresAt = null;
    cur.message = mapped.msg;
    cur.error = mapped.code;
    cur.degraded = mapped.degraded;
  }
  mcpSignInFlows.set(serverId, cur);
  return cur;
}

function runOrcaCli(args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(activeServer().orcaBin, args, { env: orcaEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { return resolve({ ok: false, code: -1, out: '', err: String(e.message || e) }); }
    let out = '', err = '';
    child.stdout.on('data', (d) => { if (out.length < 262144) out += d.toString(); });
    child.stderr.on('data', (d) => { if (err.length < 262144) err += d.toString(); });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, code: -1, out, err: String(e.message || e) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, out, err }); });
  });
}

async function getOrcaAuthStatus() {
  const r = await runOrcaCli(['auth', 'status', '--json'], 12000);
  let data = null;
  try { data = JSON.parse(r.out.trim()); } catch {}
  const res = data?.result || {};
  const state = res.state || (r.out.toLowerCase().includes('not signed in') ? 'signed-out' : 'unknown');
  return {
    signedIn: state === 'signed-in' || state === 'signed-in-organization' || state === 'signed-in-no-organization',
    state,
    result: res,
    raw: redactSecrets((r.out || r.err || '').trim()).slice(0, 2000),
  };
}

const ORCA_AUTH_TTL_MS = 10 * 60 * 1000;
const GH_DEVICE_TTL_MS = 15 * 60 * 1000;
const NATIVE_LOGIN_TTL_MS = 15 * 60 * 1000;
let authLoginProc = null;
let authLoginState = { running: false, url: '', code: '', startedAt: null, expiresAt: null, allowedOrigins: [], message: '', error: '' };

function stopAuthLogin() {
  if (authLoginProc) {
    const proc = authLoginProc;
    authLoginProc = null;
    try { proc.kill('SIGTERM'); } catch {}
    setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 1500).unref();
  }
  if (authLoginState.running) authLoginState = { ...authLoginState, running: false, expiresAt: null, message: '已取消登录' };
}

function startAuthLogin() {
  stopAuthLogin();
  const env = orcaEnv();
  const allowedOrigins = configuredOrcaCloudLoginOrigins(env);
  const now = Date.now();
  authLoginState = {
    running: true,
    url: '',
    code: '',
    startedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ORCA_AUTH_TTL_MS).toISOString(),
    allowedOrigins,
    message: '正在生成登录链接…',
    error: '',
  };
  let child;
  try {
    child = spawn(activeServer().orcaBin, ['auth', 'login'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    authLoginState = { running: false, url: '', code: '', startedAt: null, expiresAt: null, allowedOrigins, message: '', error: redactSecrets(String(e.message || e)) };
    return authLoginState;
  }
  authLoginProc = child;
  let buf = '';
  const onData = (d) => {
    if (buf.length < 65536) buf += d.toString();
    const parsed = parseOrcaCloudLoginPromptOutput(buf, allowedOrigins);
    if (parsed.url && !authLoginState.url) authLoginState.url = parsed.url;
    if (parsed.code && !authLoginState.code) authLoginState.code = parsed.code;
    if (authLoginState.url && authLoginState.code && authLoginState.running) {
      authLoginState.message = '请在浏览器打开链接并确认验证码，批准后自动登录';
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (e) => {
    if (authLoginProc === child) authLoginProc = null;
    const errMsg = redactSecrets(String(e.message || e));
    authLoginState = { ...authLoginState, running: false, expiresAt: null, error: errMsg, message: `登录失败：${errMsg}` };
  });
  child.on('close', (code) => {
    if (authLoginProc === child) authLoginProc = null;
    if (!authLoginState.running) return; // 已被取消
    authLoginState = { ...authLoginState, running: false, expiresAt: null };
    if (code === 0) authLoginState.message = '登录成功';
    else if (!authLoginState.url) authLoginState.message = '登录流程启动失败，请查看日志';
    else authLoginState.message = '登录链接已过期或已取消，请重新点击登录';
  });
  return authLoginState;
}

// ---------- GitHub CLI (gh) 账号登录（Orca 的 GitHub PR/评审与 bot GitHub 操作使用） ----------
function findGhReal() {
  for (const p of ['/usr/local/bin/gh', '/usr/bin/gh', '/opt/homebrew/bin/gh']) {
    if (isExecutable(p)) return p;
  }
  for (const d of safeBasePath('').split(':')) {
    if (!d || d === BIN_DIR) continue;
    const p = path.join(d, 'gh');
    if (isExecutable(p)) return p;
  }
  return '';
}

function effectiveGhProxy() {
  const direct = normalizeProxyUrl(cfg.ghProxy);
  if (direct) return direct;
  for (const k of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) {
    const p = normalizeProxyUrl(cfg.env?.[k]);
    if (p) return p;
  }
  if (Array.isArray(cfg.relays) && cfg.relays.length) {
    const defRelay = cfg.defaultRelayId ? cfg.relays.find((r) => r && r.id === cfg.defaultRelayId && r.proxy) : null;
    const defProxy = normalizeProxyUrl(defRelay?.proxy);
    if (defProxy) return defProxy;
    for (const r of cfg.relays) {
      const rp = normalizeProxyUrl(r?.proxy);
      if (rp) return rp;
    }
  }
  return '';
}

// 为 gh 生成代理包装脚本（NAS 直连 GitHub 可能不通，需要走代理；Orca 启动的 bot gh 也会走该包装脚本）
function ensureGhShim() {
  const real = findGhReal();
  const shim = path.join(BIN_DIR, 'gh');
  if (!real) return '';
  const proxy = effectiveGhProxy();
  if (!proxy) {
    try { if (fs.existsSync(shim) && fs.readFileSync(shim, 'utf8').includes('orca-gh-proxy')) fs.unlinkSync(shim); } catch {}
    return real;
  }
  fs.mkdirSync(BIN_DIR, { recursive: true });
  const q = (v) => "'" + String(v).replace(/'/g, "'\\''") + "'";
  const body = [
    '#!/bin/sh',
    '# orca-gh-proxy: 由 Orca 控制台生成（gh 代理包装脚本），修改中转站/环境变量后会自动重写',
    `export HTTP_PROXY=${q(proxy)}`,
    `export HTTPS_PROXY=${q(proxy)}`,
    `export ALL_PROXY=${q(proxy)}`,
    `export http_proxy=${q(proxy)}`,
    `export https_proxy=${q(proxy)}`,
    `export all_proxy=${q(proxy)}`,
    "export NO_PROXY='localhost,127.0.0.1,::1'",
    "export no_proxy='localhost,127.0.0.1,::1'",
    `exec ${q(real)} "$@"`,
    '',
  ].join('\n');
  fs.writeFileSync(shim, body, { mode: 0o700 });
  try { fs.chmodSync(shim, 0o700); } catch {}
  return shim;
}

function ghBinary() {
  const shim = path.join(BIN_DIR, 'gh');
  if (isExecutable(shim)) return shim;
  return findGhReal();
}

function runGh(args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    ensureGhShim();
    const bin = ghBinary();
    if (!bin) return resolve({ ok: false, code: -1, out: '', err: '未安装 GitHub CLI (gh)' });
    let child;
    try {
      child = spawn(bin, args, { env: orcaEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { return resolve({ ok: false, code: -1, out: '', err: String(e.message || e) }); }
    let out = '', err = '';
    child.stdout.on('data', (d) => { if (out.length < 262144) out += d.toString(); });
    child.stderr.on('data', (d) => { if (err.length < 262144) err += d.toString(); });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, code: -1, out, err: String(e.message || e) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, out, err }); });
  });
}

// 令牌仅经 stdin 一次性交给官方 gh CLI，绝不写入命令行参数、日志或文件。
function runGhWithStdin(args, input, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const bin = ghBinary();
    if (!bin) return resolve({ ok: false, code: -1, out: '', err: '未安装 GitHub CLI (gh)' });
    let child;
    try {
      child = spawn(bin, args, { env: orcaEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { return resolve({ ok: false, code: -1, out: '', err: String(e.message || e) }); }
    child.stdin?.on('error', () => {});
    let out = '', err = '';
    child.stdout.on('data', (d) => { if (out.length < 262144) out += d.toString(); });
    child.stderr.on('data', (d) => { if (err.length < 262144) err += d.toString(); });
    try {
      child.stdin.write(input);
      child.stdin.end();
    } catch {}
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
    timer.unref?.();
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, code: -1, out, err: String(e.message || e) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, out, err }); });
  });
}

async function getGhAuthStatus() {
  const bin = ghBinary();
  if (!bin) return { installed: false, signedIn: false, host: 'github.com', login: '', scopes: [], gitProtocol: '', state: 'gh-missing', message: '未安装 GitHub CLI (gh)' };
  const r = await runGh(['auth', 'status', '--hostname', 'github.com', '--json', 'hosts'], 12000);
  let data = null;
  try { data = JSON.parse((r.out || '').trim()); } catch {}
  const accounts = Array.isArray(data?.hosts?.['github.com']) ? data.hosts['github.com'] : [];
  const active = accounts.find((a) => a && a.active) || accounts.find((a) => a && a.state === 'success') || null;
  const signedIn = accounts.some((a) => a && a.state === 'success');
  return {
    installed: true,
    signedIn,
    host: 'github.com',
    login: active?.login || '',
    scopes: active?.scopes ? String(active.scopes).split(/,\s*/).filter(Boolean) : [],
    gitProtocol: active?.gitProtocol || '',
    state: active?.state || (signedIn ? 'success' : 'signed-out'),
    message: signedIn ? '' : (redactSecrets((r.err || r.out || '').trim()).slice(0, 300) || '尚未登录 GitHub CLI'),
  };
}

let ghLoginProc = null;
let ghLoginState = { running: false, url: '', code: '', startedAt: null, expiresAt: null, message: '', error: '' };

function stopGhLogin() {
  if (ghLoginProc) {
    const proc = ghLoginProc;
    ghLoginProc = null;
    try { proc.kill('SIGTERM'); } catch {}
    setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 1500).unref();
  }
  if (ghLoginState.running) ghLoginState = { ...ghLoginState, running: false, expiresAt: null, message: '已取消登录' };
}

function startGhLogin() {
  stopGhLogin();
  ensureGhShim();
  const bin = ghBinary();
  if (!bin) {
    ghLoginState = { running: false, url: '', code: '', startedAt: null, expiresAt: null, message: '未安装 GitHub CLI (gh)', error: 'gh not found' };
    return ghLoginState;
  }
  const now = Date.now();
  ghLoginState = {
    running: true,
    url: 'https://github.com/login/device',
    code: '',
    startedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + GH_DEVICE_TTL_MS).toISOString(),
    message: '正在生成一次性验证码…',
    error: '',
  };
  let child;
  try {
    child = spawn(bin, ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--skip-ssh-key', '--web'], { env: orcaEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    ghLoginState = { running: false, url: '', code: '', startedAt: null, expiresAt: null, message: '', error: redactSecrets(String(e.message || e)) };
    return ghLoginState;
  }
  ghLoginProc = child;
  let buf = '';
  const onData = (d) => {
    if (buf.length < 65536) buf += d.toString();
    const parsed = parseGhDevicePromptOutput(buf);
    if (parsed.url) ghLoginState.url = parsed.url;
    if (parsed.code && !ghLoginState.code) ghLoginState.code = parsed.code;
    if (ghLoginState.url && ghLoginState.code && ghLoginState.running) {
      ghLoginState.message = '请在浏览器打开链接并输入一次性验证码，批准后自动登录';
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (e) => {
    if (ghLoginProc === child) ghLoginProc = null;
    const errMsg = redactSecrets(String(e.message || e));
    ghLoginState = { ...ghLoginState, running: false, error: errMsg, message: `登录失败：${errMsg}` };
    ghLoginState.expiresAt = null;
  });
  child.on('close', (code) => {
    if (ghLoginProc === child) ghLoginProc = null;
    if (!ghLoginState.running) return;
    ghLoginState = { ...ghLoginState, running: false, expiresAt: null };
    if (code === 0) ghLoginState.message = '登录成功';
    else if (!ghLoginState.code) ghLoginState.message = '登录流程启动失败，请查看日志';
    else ghLoginState.message = '登录码已过期或已取消，请重新点击登录';
  });
  return ghLoginState;
}

// ---------- Agent 原生账号（Claude Code / Codex）登录与状态 ----------
// 原生账号写入 Orca 服务端的系统默认登录目录（HOME_DIR/.claude、HOME_DIR/.codex），
// 因此 Orca 客户端「设置 → 账户」中的系统默认账号可直接识别；登录与运行统一走全局网络代理。
const NATIVE_AUTH_AGENTS = new Set(['claude', 'codex']);
const NATIVE_LOGIN_HINTS = {
  antigravity: '保存原生账号模式并接入后，在 Orca 终端运行下方登录命令。用手机浏览器打开终端打印的网址，把授权码粘回同一终端。用检查命令确认登录状态。',
  dsh: '在 Orca 终端运行 dsh 并按其提示登录（登录态文件：config.json / dsh-login-token）。',
  opencode: '在 Orca 终端运行 opencode auth login（可加集成/Provider 名称）完成登录；opencode auth list 可查看已登录账号。',
  pi: '在 Orca 终端运行 pi auth login <provider> 完成登录（例如 anthropic / openai / google）；pi auth check 可查看状态。',
  codebuddy: '请在使用目标账号 HOME 的 Orca 终端启动 codebuddy，按 CLI 提示核对当前站点与账号。需要登录时输入 /login 并选择对应站点（如 Chinese Site）。已有登录无需重复授权。请勿分享授权链接或凭据。',
  gemini: '在 Orca 终端启动 gemini 后输入 /auth 完成登录。',
  qwen: '在 Orca 终端启动 qwen 后按提示登录，或配置对应的官方 API Key。',
  kimi: '在 Orca 终端启动 kimi 并按提示登录，或配置 Kimi 官方 API Key。',
  grok: '在 Orca 终端启动 grok 并按提示登录，或配置 xAI 官方 API Key。',
  amp: '在 Orca 终端启动 amp 后输入 /login 完成登录。',
  droid: '在 Orca 终端启动 droid 后按提示登录，或配置 Factory 官方凭据。',
  copilot: '在 Orca 终端启动 copilot 后输入 /login 完成 GitHub Copilot 登录。',
  kilo: '在 Orca 终端启动 kilo 后按提示登录。',
  cline: '在 Orca 终端启动 cline 后按提示登录。',
  continue: '在 Orca 终端启动 continue 后按提示登录。',
};
const NATIVE_LOGIN_HINT_DEFAULT = '该 Agent 不提供控制台登录流程，请在 Orca 终端运行其自带的登录命令；登录态文件会由控制台自动检测。';

const nativeLoginStates = new Map();
const nativeLoginProcs = new Map();
const nativeAuthStatusCache = new Map();
const nativeAuthGen = new Map();
const nativeLogoutInFlight = new Set();
const NATIVE_STATUS_TTL = 5000;

function getNativeAuthGen(agentId) {
  return nativeAuthGen.get(agentId) || 0;
}

function bumpNativeAuthGen(agentId) {
  const next = getNativeAuthGen(agentId) + 1;
  nativeAuthGen.set(agentId, next);
  return next;
}

function killProcessTree(proc, sig) {
  if (!proc || !proc.pid) return;
  try { process.kill(-proc.pid, sig); } catch (e) { if (e?.code !== 'ESRCH') {} }
  try { proc.kill(sig); } catch (e) { if (e?.code !== 'ESRCH') {} }
}

function defaultNativeLoginState() {
  return { running: false, mode: '', url: '', code: '', startedAt: null, expiresAt: null, message: '', error: '' };
}

function getNativeLoginState(agentId) {
  return nativeLoginStates.get(agentId) || defaultNativeLoginState();
}

function setNativeLoginState(agentId, patch) {
  const next = { ...getNativeLoginState(agentId), ...patch };
  if (patch.running === false && !Object.prototype.hasOwnProperty.call(patch, 'expiresAt')) {
    next.expiresAt = null;
  }
  nativeLoginStates.set(agentId, next);
  return next;
}

function nativeAuthAgentBin(agentId) {
  const entry = cfg.agents?.[agentId] || {};
  if (entry.enabled === false) return '';
  const p = String(entry.path || '').trim();
  if (p && isManagedPath(MANAGED_AGENTS_DIR, p) && isExecutable(p)) return p;
  const agent = AGENT_BY_ID[agentId];
  if (agent) {
    const managed = findManagedBinary(MANAGED_AGENTS_DIR, agent);
    if (managed && isExecutable(managed)) return managed;
  }
  return '';
}

function nativeAuthHome(agentId) {
  return agentId === 'claude' ? path.join(HOME_DIR, '.claude') : path.join(HOME_DIR, '.codex');
}

function nativeAuthEnv(agentId) {
  const env = stripRelayManagedEnv(orcaEnv(), { preserveProxy: false });
  if (agentId === 'claude') {
    for (const key of ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
      'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_SESSION_ACCESS_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS']) delete env[key];
  }
  env.HOME = HOME_DIR;
  if (agentId === 'claude') env.CLAUDE_CONFIG_DIR = path.join(HOME_DIR, '.claude');
  if (agentId === 'codex') env.CODEX_HOME = path.join(HOME_DIR, '.codex');
  const proxy = normalizeProxyUrl(effectiveGhProxy());
  if (proxy) applyProxyEnv(env, proxy);
  return env;
}

function ensureNativeAuthDir(agentId) {
  const dir = nativeAuthHome(agentId);
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch {}
  return dir;
}

function runNativeCapture(bin, args, env, timeoutMs = 8000, input = null) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, { env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
    } catch (e) {
      return resolve({ code: -1, out: '', err: String(e.message || e), timedOut: false });
    }
    child.stdin?.on('error', () => {});
    let out = '', err = '', timedOut = false;
    let killTimer = null;
    child.stdout?.on('data', (d) => { if (out.length < 65536) out += d.toString(); });
    child.stderr?.on('data', (d) => { if (err.length < 65536) err += d.toString(); });
    try {
      if (input !== null) { child.stdin.write(input); child.stdin.end(); }
      else child.stdin?.end();
    } catch {}
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, 'SIGTERM');
      killTimer = setTimeout(() => killProcessTree(child, 'SIGKILL'), 500);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();
    child.on('error', (e) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({ code: -1, out, err: `${err}${e.message || e}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve({ code: code ?? -1, out, err, timedOut });
    });
  });
}


async function getNativeAuthStatus(agentId, force = false) {
  if (!NATIVE_AUTH_AGENTS.has(agentId)) return { ok: false, msg: '该 Agent 不支持控制台原生账号登录' };
  const cached = nativeAuthStatusCache.get(agentId);
  if (!force && cached && Date.now() - cached.at < NATIVE_STATUS_TTL) return cached.data;
  const gen = getNativeAuthGen(agentId);
  const bin = nativeAuthAgentBin(agentId);
  let data;
  if (!bin) {
    data = { ok: true, agent: agentId, available: false, loggedIn: false, method: '', account: '', message: '未配置可执行的 CLI 路径，请先在「运行环境」中选择并保存路径' };
  } else {
    const env = nativeAuthEnv(agentId);
    ensureNativeAuthDir(agentId);
    const args = agentId === 'claude' ? ['auth', 'status'] : ['login', 'status'];
    const r = await runNativeCapture(bin, args, env, 8000);
    const parsed = agentId === 'claude' ? parseClaudeAuthStatusOutput(r.out || r.err) : parseCodexLoginStatusOutput(r.out || r.err);
    data = { ok: true, agent: agentId, available: true, loggedIn: parsed.loggedIn, method: parsed.method, account: parsed.account, message: parsed.message || (r.timedOut ? '检测登录状态超时' : '') };
  }
  if (getNativeAuthGen(agentId) === gen) {
    nativeAuthStatusCache.set(agentId, { at: Date.now(), data });
  }
  return data;
}

function stopNativeLogin(agentId) {
  bumpNativeAuthGen(agentId);
  const meta = nativeLoginProcs.get(agentId);
  if (meta) {
    meta.cancelled = true;
    if (meta.timer) { clearTimeout(meta.timer); meta.timer = null; }
    if (meta.killTimer) { clearTimeout(meta.killTimer); meta.killTimer = null; }
    nativeLoginProcs.delete(agentId);
    killProcessTree(meta.child, 'SIGTERM');
    meta.killTimer = setTimeout(() => killProcessTree(meta.child, 'SIGKILL'), 1500);
    meta.killTimer.unref?.();
  }
  const st = getNativeLoginState(agentId);
  if (st.running) setNativeLoginState(agentId, { running: false, url: '', code: '', expiresAt: null, message: '已取消登录' });
  return meta || null;
}

async function stopNativeLoginsAndWait(graceMs = 1500) {
  const waiting = [];
  for (const agentId of [...nativeLoginProcs.keys()]) {
    const meta = nativeLoginProcs.get(agentId);
    bumpNativeAuthGen(agentId);
    if (!meta) continue;
    meta.cancelled = true;
    if (meta.timer) { clearTimeout(meta.timer); meta.timer = null; }
    if (meta.killTimer) { clearTimeout(meta.killTimer); meta.killTimer = null; }
    nativeLoginProcs.delete(agentId);
    const st = getNativeLoginState(agentId);
    if (st.running) setNativeLoginState(agentId, { running: false, url: '', code: '', expiresAt: null, message: '已取消登录' });
    const proc = meta.child;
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
        setTimeout(done, 150);
      }, Math.max(0, Number(graceMs) || 0));
    }));
  }
  await Promise.all(waiting);
}

function startNativeLogin(agentId) {
  if (!NATIVE_AUTH_AGENTS.has(agentId)) {
    return { running: false, mode: '', url: '', code: '', startedAt: null, message: '', error: '该 Agent 不支持控制台原生账号登录' };
  }
  if (nativeLogoutInFlight.has(agentId)) {
    return { ...getNativeLoginState(agentId), running: false, url: '', code: '', message: '正在退出登录，请稍后再启动登录', error: 'logout in progress', status: 409 };
  }
  stopNativeLogin(agentId);
  const bin = nativeAuthAgentBin(agentId);
  if (!bin) {
    return setNativeLoginState(agentId, { running: false, mode: '', url: '', code: '', startedAt: null, message: '未配置可执行的 CLI 路径', error: 'agent path missing' });
  }
  ensureNativeAuthDir(agentId);
  const env = nativeAuthEnv(agentId);
  const args = agentId === 'claude' ? ['auth', 'login'] : ['login', '--device-auth'];
  const mode = agentId === 'claude' ? 'paste' : 'device';
  const now = Date.now();
  const state = setNativeLoginState(agentId, {
    running: true, mode, url: '', code: '', startedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + NATIVE_LOGIN_TTL_MS).toISOString(),
    message: agentId === 'claude' ? '正在生成登录链接…' : '正在生成设备验证码…', error: '',
  });
  let child;
  try {
    child = spawn(bin, args, { env, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  } catch (e) {
    const errMsg = redactSecrets(String(e.message || e));
    return setNativeLoginState(agentId, { running: false, url: '', code: '', error: errMsg, message: `登录流程启动失败：${errMsg}` });
  }
  child.stdin?.on('error', () => {});
  const meta = { child, cancelled: false, submitted: false, timer: null, killTimer: null };
  meta.timer = setTimeout(() => {
    if (!nativeLoginProcs.has(agentId) || meta.cancelled) return;
    bumpNativeAuthGen(agentId);
    meta.cancelled = true;
    nativeLoginProcs.delete(agentId);
    killProcessTree(child, 'SIGTERM');
    meta.killTimer = setTimeout(() => killProcessTree(child, 'SIGKILL'), 1500);
    meta.killTimer.unref?.();
    setNativeLoginState(agentId, { running: false, url: '', code: '', expiresAt: null, message: '登录链接或验证码已过期，请重新点击登录' });
  }, NATIVE_LOGIN_TTL_MS);
  meta.timer.unref?.();
  nativeLoginProcs.set(agentId, meta);

  let buf = '';
  const onData = (d) => {
    if (buf.length < 32768) buf += d.toString();
    if (meta.cancelled) return;
    const st = getNativeLoginState(agentId);
    if (agentId === 'codex') {
      if (!st.url || !st.code) {
        const p = parseCodexDevicePromptOutput(buf);
        const patch = {};
        if (p.url && !st.url) patch.url = p.url;
        if (p.code && !st.code) patch.code = p.code;
        if (patch.url || patch.code) {
          if ((patch.url || st.url) && (patch.code || st.code)) patch.message = '请在浏览器打开链接并输入一次性验证码，批准后自动完成登录';
          setNativeLoginState(agentId, patch);
        }
      }
    } else {
      if (!st.url) {
        const url = parseClaudeLoginUrlOutput(buf);
        if (url) setNativeLoginState(agentId, { url, message: '请在浏览器打开登录链接，完成授权后把页面显示的授权码粘贴到下方' });
      }
    }
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  child.on('error', (e) => {
    if (meta.timer) { clearTimeout(meta.timer); meta.timer = null; }
    if (meta.killTimer) { clearTimeout(meta.killTimer); meta.killTimer = null; }
    if (nativeLoginProcs.get(agentId) === meta) nativeLoginProcs.delete(agentId);
    if (meta.cancelled) return;
    meta.cancelled = true;
    bumpNativeAuthGen(agentId);
    nativeAuthStatusCache.delete(agentId);
    const errMsg = redactSecrets(String(e.message || e));
    setNativeLoginState(agentId, { running: false, url: '', code: '', error: errMsg, message: `登录失败：${errMsg}` });
  });
  child.on('close', (code) => {
    if (meta.timer) { clearTimeout(meta.timer); meta.timer = null; }
    if (meta.killTimer) { clearTimeout(meta.killTimer); meta.killTimer = null; }
    if (nativeLoginProcs.get(agentId) === meta) nativeLoginProcs.delete(agentId);
    if (meta.cancelled) return;
    meta.cancelled = true;
    bumpNativeAuthGen(agentId);
    nativeAuthStatusCache.delete(agentId);
    if (code === 0) {
      setNativeLoginState(agentId, { running: false, url: '', code: '', expiresAt: null, error: '', message: '登录成功' });
      appendLog(`[console] ${AGENT_BY_ID[agentId]?.label || agentId} 原生账号登录成功`);
      return;
    }
    const clean = nativeCleanOutput(buf).trim();
    const brief = redactSecrets(clean).slice(-300);
    const msg = code !== null ? `登录失败（退出码 ${code}）` : '登录失败';
    setNativeLoginState(agentId, { running: false, url: '', code: '', expiresAt: null, error: brief || msg, message: msg });
    appendLog(`[console] ${AGENT_BY_ID[agentId]?.label || agentId} 原生账号登录失败：code=${code}`);
  });
  return state;
}

function submitNativeClaudeCode(agentId, code) {
  if (agentId !== 'claude') return { ok: false, msg: '仅 Claude Code 登录需要粘贴授权码' };
  const meta = nativeLoginProcs.get(agentId);
  const st = getNativeLoginState(agentId);
  if (!meta || !st.running) return { ok: false, msg: '当前没有进行中的 Claude Code 登录流程' };
  if (meta.submitted) return { ok: false, msg: '授权码已提交，正在验证中，请勿重复提交' };
  const value = String(code || '').trim();
  if (!value || /[\r\n\0]/.test(value) || value.length > 4096) return { ok: false, msg: '授权码格式不正确' };
  if (!meta.child?.stdin || meta.child.stdin.destroyed || !meta.child.stdin.writable) {
    return { ok: false, msg: '登录进程输入通道已关闭，请重新启动登录' };
  }
  meta.submitted = true;
  try {
    meta.child.stdin.write(`${value}\n`, (err) => {
      if (err && nativeLoginProcs.get(agentId) === meta && !meta.cancelled) {
        setNativeLoginState(agentId, { error: redactSecrets(String(err.message || err)), message: '提交授权码失败，请重新启动登录' });
      }
    });
  } catch (e) {
    return { ok: false, msg: `提交授权码失败：${redactSecrets(String(e.message || e))}` };
  }
  setNativeLoginState(agentId, { message: '正在验证授权码…', error: '' });
  return { ok: true, msg: '已提交授权码，正在验证登录' };
}

async function logoutNativeAuth(agentId) {
  if (!NATIVE_AUTH_AGENTS.has(agentId)) return { ok: false, msg: '该 Agent 不支持控制台原生账号登录' };
  if (nativeLogoutInFlight.has(agentId)) return { ok: false, status: 409, msg: '正在退出登录，请稍候' };
  nativeLogoutInFlight.add(agentId);
  bumpNativeAuthGen(agentId);
  try {
    stopNativeLogin(agentId);
    const bin = nativeAuthAgentBin(agentId);
    if (!bin) return { ok: false, msg: '未配置可执行的 CLI 路径' };
    const env = nativeAuthEnv(agentId);
    ensureNativeAuthDir(agentId);
    const args = agentId === 'claude' ? ['auth', 'logout'] : ['logout'];
    const r = await runNativeCapture(bin, args, env, 15000);
    bumpNativeAuthGen(agentId);
    nativeAuthStatusCache.delete(agentId);
    if (r.code === 0) {
      detectCache.at = 0;
      appendLog(`[console] 已退出 ${AGENT_BY_ID[agentId]?.label || agentId} 系统默认原生账号`);
      return { ok: true, msg: `已退出 ${AGENT_BY_ID[agentId]?.label || agentId} 系统默认原生账号登录` };
    }
    const brief = redactSecrets(nativeCleanOutput(r.err || r.out)).trim().slice(0, 240);
    return { ok: false, msg: brief || `退出失败（退出码 ${r.code}）` };
  } finally {
    nativeLogoutInFlight.delete(agentId);
  }
}

function isExecutable(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch { return false; }
}
function redact(s) {
  return redactSecrets(s);
}

// ---------- Orca 服务端守护 ----------
let orcaProc = null;
let manualStop = false;
let startedAt = null;
let pairingUrl = '';
let restartTimer = null;
let restartPromise = null;
let workspaceBusy = false;
let workspaceStarting = false;
const defaultRoot = path.join(HOME_DIR, 'orca', 'workspaces');

async function startAndVerifyRoot(expected) {
  if (shuttingDown || !startOrca().ok) throw new Error();
  const proc = orcaProc;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline && proc && orcaProc === proc) {
    await sleep(350);
    const current = await liveRoot(PROFILE_DIR).catch(() => null);
    if (current === expected && orcaProc === proc) return;
    if (current !== null) break;
  }
  throw new Error();
}

async function applyRoot(b) {
  if (workspaceBusy || updateState.running || restartPromise || manualStop || !orcaProc || shuttingDown)
    throw new WorkspaceError('服务未运行或正在维护，请稍后刷新。');
  if (orcaVersion() !== '1.4.327') throw new WorkspaceError('仅支持 Orca 1.4.327 保存目录。');
  const next = b.action === 'reset' ? defaultRoot : b.path;
  workspaceBusy = true;
  try {
    if (next === defaultRoot) checkDefault(defaultRoot);
    else await authorizedFolders('check', next);
    const current = await liveRoot(PROFILE_DIR);
    if (current !== b.expected) throw new WorkspaceError('目录已变更，请刷新后再试。');
    if (current === next) return current;
    const previousProc = orcaProc;
    if (!previousProc || shuttingDown) throw new Error();
    let undo;
    try {
      await stopOrcaAndWait();
      if (orcaProc || shuttingDown || previousProc.exitCode !== 0) throw new Error();
      if (next !== defaultRoot) await authorizedFolders('check', next);
      if (shuttingDown || orcaProc) throw new Error();
      undo = changeRoot(PROFILE_DIR, current, next);
      workspaceStarting = true;
      await startAndVerifyRoot(next);
      return next;
    } catch (err) {
      workspaceStarting = false;
      if (undo) {
        try {
          await stopOrcaAndWait();
          if (orcaProc) throw new Error();
          changeRoot(PROFILE_DIR, next, current, undo);
        } catch {
          throw new WorkspaceError('未能安全回滚，请检查服务状态及目录设置。');
        }
      }
      if (!shuttingDown && !orcaProc) startOrca();
      throw err;
    }
  } finally { workspaceStarting = false; workspaceBusy = false; }
}
let restartCount = 0;
let lastError = '';
let logRing = [];
const MAX_RING = 400;
const MAX_LOG_BYTES = 20 * 1024 * 1024;
let logWriteCount = 0;

function rotateLogIfNeeded() {
  try {
    const st = fs.statSync(LOG_FILE);
    if (st.size > MAX_LOG_BYTES) {
      fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
    }
  } catch {}
}

function appendLog(line) {
  const clean = redact(line);
  logRing.push(clean);
  if (logRing.length > MAX_RING) logRing.splice(0, logRing.length - MAX_RING);
  if ((logWriteCount++ & 0xff) === 0) rotateLogIfNeeded();
  try { fs.appendFileSync(LOG_FILE, clean + '\n'); } catch {}
}

function readLogTail(lines = 200, source = 'orca') {
  const MAX_TAIL = 65536;
  const target = source === 'console' ? CONSOLE_LOG_FILE : LOG_FILE;
  let fd;
  try {
    fd = fs.openSync(target, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, MAX_TAIL);
    const start = Math.max(0, size - len);
    const buf = Buffer.allocUnsafe(len);
    const read = len > 0 ? fs.readSync(fd, buf, 0, len, start) : 0;
    const text = buf.subarray(0, read).toString('utf8');
    return redact(text).split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return source === 'console' ? '' : logRing.slice(-lines).join('\n');
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

function orcaEnv() {
  const env = { ...process.env };
  for (const [k, v] of Object.entries(cfg.env || {})) {
    if (isForbiddenEnvKey(k)) continue;
    if (v === undefined || v === null || String(v) === '') continue;
    if (PROXY_ENV_NAME_RE.test(k)) {
      const normalized = normalizeProxyUrl(v);
      if (normalized) env[k] = normalized;
    } else {
      env[k] = String(v);
    }
  }
  const proxy = normalizeProxyUrl(effectiveGhProxy());
  if (proxy) {
    const proxyKeys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
    if (!proxyKeys.some((k) => env[k])) {
      const savedNoProxy = env.NO_PROXY;
      const savedLowerNoProxy = env.no_proxy;
      applyProxyEnv(env, proxy);
      if (savedNoProxy) env.NO_PROXY = savedNoProxy;
      if (savedLowerNoProxy) env.no_proxy = savedLowerNoProxy;
    }
  }
  env.HOME = HOME_DIR;
  env.ORCA_USER_DATA_PATH = PROFILE_DIR;
  env.PATH = safeBasePath(BIN_DIR);
  env.ORCA_SERVE_RUNTIME = 'orcad';
  return env;
}

function startOrca(opts = {}) {
  if (orcaProc) return { ok: true, msg: 'Orca 服务端已在运行' };
  const srv = activeServer();
  if (!fs.existsSync(srv.orcaBin)) {
    lastError = `找不到 Orca 服务端启动脚本：${srv.orcaBin}`;
    return { ok: false, msg: lastError };
  }
  manualStop = false;
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  const addr = (cfg.pairingAddress || '').trim() || lanIP();
  const args = ['serve', '--port', String(ORCA_PORT), '--pairing-address', addr];
  const bind = (cfg.bindAddress || '').trim();
  if (bind) args.push('--bind', bind);
  if (opts.mobilePairing) args.push('--mobile-pairing');

  let proc;
  try {
    proc = spawn(srv.orcaBin, args, { env: orcaEnv(), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  } catch (e) {
    lastError = `启动 Orca 服务端失败：${e.message || e}`;
    return { ok: false, msg: lastError };
  }
  orcaProc = proc;
  runningBind = bind;
  verifiedListener = false;
  webStarted = false;
  webRuntime = !!webRenderer && srv.dir === BUNDLED_SERVER_DIR;
  startedAt = new Date().toISOString();
  pairingUrl = '';
  lastError = '';
  appendLog(`[console] 启动 Orca 服务端：${srv.orcaBin} ${args.join(' ')}（来源：${srv.source}）`);

  let buf = '';
  const MAX_LINE_BUF = 65536;
  const onData = (chunk) => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      const m = line.match(/Pairing URL:\s*(\S+)/);
      if (m && proc === orcaProc) { pairingUrl = m[1]; webStarted = true; }
      appendLog(line);
    }
    if (buf.length > MAX_LINE_BUF) {
      appendLog(buf.slice(0, MAX_LINE_BUF));
      buf = '';
    }
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);

  const stableTimer = setTimeout(() => { if (orcaProc === proc) restartCount = 0; }, 30000);
  proc.on('error', (e) => { lastError = `Orca 服务端进程错误：${e.message || e}`; appendLog(`[console] ${lastError}`); });
  proc.on('exit', (code, signal) => {
    clearTimeout(stableTimer);
    if (orcaProc === proc) {
      web?.reset();
      webRuntime = false;
      orcaProc = null;
      startedAt = null;
      pairingUrl = '';
    }
    appendLog(`[console] Orca 服务端退出：code=${code} signal=${signal || '-'}`);
    if (manualStop || workspaceStarting) return;
    restartCount++;
    if (restartCount <= 6) {
      const delay = Math.min(30000, 1000 * (2 ** Math.min(restartCount - 1, 5)));
      lastError = `Orca 服务端意外退出（code=${code}），${Math.round(delay / 1000)} 秒后自动重启（第 ${restartCount} 次）`;
      restartTimer = setTimeout(() => { restartTimer = null; startOrca(); }, delay);
    } else {
      lastError = 'Orca 服务端连续多次启动失败，已停止自动重启；请查看日志排查后手动启动';
      appendLog(`[console] ${lastError}`);
    }
  });
  return { ok: true, msg: `启动中，配对地址 ${addr}:${ORCA_PORT}` };
}

function stopOrca() {
  web?.reset();
  manualStop = true;
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  if (!orcaProc) return { ok: true, msg: 'Orca 服务端未在运行' };
  const proc = orcaProc;
  const killTree = (sig) => {
    try { process.kill(-proc.pid, sig); } catch {}
    try { proc.kill(sig); } catch {}
  };
  killTree('SIGTERM');
  setTimeout(() => { try { if (orcaProc === proc) killTree('SIGKILL'); } catch {} }, 6000).unref();
  return { ok: true, msg: '已发送停止信号' };
}

function stopOrcaAndWait(timeoutMs = 8000) {
  const proc = orcaProc;
  stopOrca();
  if (!proc) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (!settled) { settled = true; clearTimeout(timer); resolve(); }
    };
    const timer = setTimeout(() => {
      try { process.kill(-proc.pid, 'SIGKILL'); } catch {}
      try { proc.kill('SIGKILL'); } catch {}
      finish();
    }, timeoutMs);
    proc.once('exit', finish);
    if (proc.exitCode !== null || proc.signalCode !== null) finish();
  });
}

function restartOrca() {
  if (restartPromise) return restartPromise;
  restartPromise = (async () => {
    try {
      await stopOrcaAndWait(8000);
      return startOrca();
    } finally {
      restartPromise = null;
    }
  })();
  return restartPromise;
}

// 通过 CLI 请求新配对链接（不重启服务端）
function refreshPairing(mobile = false) {
  return new Promise((resolve) => {
    if (!orcaProc) return resolve({ ok: false, msg: 'Orca 服务端未在运行' });
    const addr = (cfg.pairingAddress || '').trim() || lanIP();
    const args = ['pair', '--address', addr];
    if (mobile) args.push('--mobile');
    else if (web && webRuntime) args.push('--rotate'); // never return an unused browser offer
    let out = '';
    let child;
    try {
      child = spawn(activeServer().orcaBin, args, { env: orcaEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ ok: false, msg: String(e.message || e) });
    }
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.stderr.on('data', (d) => { out += d.toString(); });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 12000);
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, msg: String(e.message || e) }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const m = out.match(/orca:\/\/pair\?\S+/);
      if (m) {
        pairingUrl = m[0];
        return resolve({ ok: true, pairingUrl });
      }
      resolve({ ok: false, msg: (redact(out).trim().slice(0, 400) || `退出码 ${code}`) });
    });
  });
}

// ---------- Agent 探测 / 自动接入 ----------
function collectManagedBins() {
  const bins = {};
  for (const agent of REGISTRY) {
    const p = findManagedBinary(MANAGED_AGENTS_DIR, agent);
    if (p) bins[agent.id] = p;
  }
  return bins;
}

const installerTimeoutRaw = parseInt(process.env.ORCA_INSTALL_TIMEOUT_MS || '', 10);
const installerTimeoutMs = Number.isInteger(installerTimeoutRaw) && installerTimeoutRaw >= 500 && installerTimeoutRaw <= 600000
  ? installerTimeoutRaw
  : 180000;
const installerMinFreeRaw = parseInt(process.env.ORCA_INSTALL_MIN_FREE_BYTES || '', 10);
const installerMinFreeBytes = Number.isInteger(installerMinFreeRaw) && installerMinFreeRaw >= 0
  ? installerMinFreeRaw
  : 512 * 1024 * 1024;

const discoveredNodeDirs = new Set();

function isSafeNodeDir(raw) {
  const d = String(raw ?? '').trim();
  if (!d || !path.isAbsolute(d) || /[\0\r\n:]/.test(d)) return false;
  try {
    return fs.statSync(d).isDirectory();
  } catch {
    return false;
  }
}

function recordDiscoveredNodeDir(raw) {
  const d = String(raw ?? '').trim();
  if (isSafeNodeDir(d)) {
    discoveredNodeDirs.add(d);
    return d;
  }
  return '';
}

function collectRuntimeNodeDirs(opts = {}) {
  const dirs = [];
  const add = (raw) => {
    const d = String(raw ?? '').trim();
    if (d && isSafeNodeDir(d) && !dirs.includes(d)) dirs.push(d);
  };
  const npmBin = String(process.env.ORCA_INSTALLER_NPM_BIN || '').trim();
  if (npmBin && !/[\0\r\n:]/.test(npmBin)) add(path.dirname(npmBin));
  const nodeBin = activeServer().nodeBin;
  if (nodeBin && !/[\0\r\n:]/.test(nodeBin)) add(path.dirname(nodeBin));
  for (const d of [...discoveredNodeDirs]) {
    if (isSafeNodeDir(d)) add(d);
    else discoveredNodeDirs.delete(d);
  }
  if (opts.refresh || !discoveredNodeDirs.size) {
    const found = findNpmRuntime({ extraDirs: dirs });
    if (found.ok && found.npmDir) {
      const recorded = recordDiscoveredNodeDir(found.npmDir);
      if (recorded) add(recorded);
    }
  }
  return dirs;
}

const installer = createInstallerManager({
  managedRoot: MANAGED_AGENTS_DIR,
  cacheDir: MANAGED_CACHE_DIR,
  homeDir: HOME_DIR,
  binDir: BIN_DIR,
  getProxy: () => effectiveGhProxy(),
  getRegistry: () => cfg.npmRegistry || '',
  getArch: () => ORCA_ARCH,
  getGhMirrors: () => updateMirrorPrefixes(),
  getExtraNodeDirs: () => collectRuntimeNodeDirs(),
  timeoutMs: installerTimeoutMs,
  minFreeBytes: installerMinFreeBytes,
  onInstalled: async ({ agentId, binPath, npmDir }) => {
    const agent = AGENT_BY_ID[agentId];
    if (!agent) return;
    const hadPrevEntry = Object.prototype.hasOwnProperty.call(cfg.agents, agentId);
    const prevEntry = hadPrevEntry ? cfg.agents[agentId] : undefined;
    const prev = prevEntry || {};
    const safeNpmDir = npmDir ? recordDiscoveredNodeDir(npmDir) : '';
    const entry = {
      ...prev,
      enabled: prev.enabled === false ? true : (prev.enabled !== false),
      path: binPath,
      source: 'managed',
      ...(safeNpmDir ? { nodeDir: safeNpmDir } : {}),
      homeMode: 'isolated',
      env: prev.env || {},
      updatedAt: new Date().toISOString(),
    };
    delete entry.reuseHome;
    delete entry.legacyExternal;
    delete entry.legacyExternalPath;
    const targetShim = shimPath(BIN_DIR, agent);
    let prevShim = { kind: 'missing' };
    try {
      const st = fs.lstatSync(targetShim);
      if (st.isSymbolicLink()) {
        prevShim = { kind: 'symlink', target: fs.readlinkSync(targetShim) };
      } else if (st.isFile()) {
        prevShim = { kind: 'file', content: fs.readFileSync(targetShim), mode: st.mode & 0o777 };
      } else {
        prevShim = { kind: 'other' };
      }
    } catch (e) {
      if (e?.code !== 'ENOENT') prevShim = { kind: 'unknown' };
    }
    writeAgentShim(agent, entry, { extraNodeDirs: safeNpmDir ? [safeNpmDir] : [] });
    cfg.agents[agentId] = entry;
    try {
      saveSettings(cfg);
    } catch (saveErr) {
      if (hadPrevEntry) cfg.agents[agentId] = prevEntry;
      else delete cfg.agents[agentId];
      try {
        if (prevShim.kind === 'missing') {
          removeShim(agent, BIN_DIR);
        } else if (prevShim.kind === 'file') {
          atomicWrite(targetShim, prevShim.content, prevShim.mode || 0o700);
        } else if (prevShim.kind === 'symlink') {
          try { fs.unlinkSync(targetShim); } catch {}
          fs.symlinkSync(prevShim.target, targetShim);
        }
      } catch {}
      throw saveErr;
    }
    detectCache = { at: 0, data: null };
  },
  onUninstalled: async ({ agentId, managedRoot }) => {
    const agent = AGENT_BY_ID[agentId];
    if (!agent) return;
    removeShim(agent, BIN_DIR);
    const prev = cfg.agents[agentId];
    if (prev && prev.path && isManagedPath(managedRoot, prev.path)) {
      try { clearManagedAgentRelayFiles(agent, prev); } catch {}
      cfg.agents[agentId] = {
        ...prev,
        path: '',
        ...(prev.source === 'managed' ? { source: '' } : {}),
        updatedAt: new Date().toISOString(),
      };
      saveSettings(cfg);
    }
    // Grok launcher availability is separate from the shared model DB. The
    // running host owns its DB/WAL and refreshes inputs on Agent Refresh.
    if (agentId !== 'grok') clearOrcaModelCache();
    detectCache = { at: 0, data: null };
  },
  appendConsoleLog: (line) => appendLog(line),
});

let detectCache = { at: 0, data: null };
let detectInFlight = null;
async function getDetection(force = false) {
  if (!force && detectCache.data && Date.now() - detectCache.at < 15000) return detectCache.data;
  if (detectInFlight) return detectInFlight;
  detectInFlight = (async () => {
    try {
      const data = await detectAll(BIN_DIR, cfg, force, collectManagedBins(), HOME_DIR);
      detectCache = { at: Date.now(), data };
      return data;
    } finally {
      detectInFlight = null;
    }
  })();
  return detectInFlight;
}

function syncClaudeModelOptions(primary) {
  const home = ensureSafeDir(AGENTS_DIR, agentHome(AGENTS_DIR, 'claude'), { create: !!primary, label: 'Claude home' });
  if (!home && primary) throw new Error('Claude 隔离目录不可用');
  if (!home) return;
  const file = path.join(home, '.claude.json');
  const snapshot = relayFileSnapshot(file);
  const config = snapshot.data ? JSON.parse(snapshot.data.toString('utf8')) : { hasCompletedOnboarding: true };
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Claude 配置格式错误');
  const next = applyClaudeModelOptions(config, primary);
  if (next !== config) atomicWrite(file, JSON.stringify(next), 0o600);
  return snapshot.restore;
}

// Remove the previous discovery cache only after a successful switch.
function clearLegacyClaudeCache() {
  const home = agentHome(AGENTS_DIR, 'claude');
  const dir = ensureSafeDir(AGENTS_DIR, path.join(home, '.claude/cache'), { create: false, label: 'Claude cache' });
  if (dir) fs.rmSync(path.join(dir, 'gateway-models.json'), { force: true });
}

function warmUpClaude() {
  return new Promise((resolve) => {
    const shim = shimPath(BIN_DIR, AGENT_BY_ID.claude);
    if (!fs.existsSync(shim)) return resolve(false);
    const probe = JSON.stringify({ type: 'control_request', request_id: 'orca-console-warmup', request: { subtype: 'list_models' } }) + '\n';
    let child;
    try {
      child = spawn(shim, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'], {
        env: { PATH: safeBasePath(BIN_DIR), HOME: HOME_DIR, LANG: 'C.UTF-8' },
        stdio: ['pipe', 'ignore', 'ignore'],
      });
    } catch { return resolve(false); }
    let done = false;
    const finish = (ok) => { if (!done) { done = true; resolve(ok); } };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} finish(false); }, 15000);
    child.on('error', () => { clearTimeout(timer); finish(false); });
    child.stdin?.on('error', () => {});
    child.on('close', () => { clearTimeout(timer); finish(true); });
    try { child.stdin.write(probe); child.stdin.end(); } catch { clearTimeout(timer); finish(false); }
  });
}

function clearOrcaModelCache() {
  try {
    const dir = path.join(PROFILE_DIR);
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('agent-model-catalog.db')) {
        try { fs.unlinkSync(path.join(dir, name)); } catch {}
      }
    }
  } catch {}
}

// 从兼容网关 / 中转站发起 HTTP 请求（支持 GET/HEAD/POST JSON）。
// 使用 curl 子进程（支持代理、不经 shell）；key 通过 stdin 配置传入，POST body 通过 0600 临时文件传入，不出现在命令行参数里。
function curlRequest(url, headers, proxy, follow = false, headOnly = false, httpsOnly = false, opts = {}) {
  return new Promise((resolve) => {
    const method = String(opts?.method || (headOnly ? 'HEAD' : 'GET')).toUpperCase();
    const maxTime = Number.isFinite(Number(opts?.maxTime)) ? Math.max(2, Math.min(60, Number(opts.maxTime))) : 20;
    let bodyFile = '';
    const cleanupBody = () => {
      if (bodyFile) {
        try { fs.unlinkSync(bodyFile); } catch {}
        bodyFile = '';
      }
    };
    let cfgText = `url = "${escCurlCfg(url)}"\n`;
    for (const [k, v] of Object.entries(headers || {})) cfgText += `header = "${escCurlCfg(`${k}: ${v}`)}"\n`;
    if (proxy) cfgText += `proxy = "${escCurlCfg(proxy)}"\n`;
    if (opts?.body !== undefined && opts?.body !== null) {
      const payload = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
      bodyFile = path.join(os.tmpdir(), `orca-curl-body-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.json`);
      try {
        atomicWrite(bodyFile, payload, 0o600);
      } catch (e) {
        bodyFile = '';
        return resolve({ ok: false, error: `创建临时请求体失败：${redactSecrets(String(e.message || e))}` });
      }
    }
    const proto = httpsOnly ? '=https' : '=http,https';
    const args = ['-q', '--proto', proto, '--proto-redir', proto, '-sS', '--max-time', String(maxTime)];
    if (httpsOnly) args.push('--tlsv1.2');
    if (follow) args.push('-L');
    if (headOnly) args.push('-I', '-D', '-', '-o', '/dev/null');
    else if (method && method !== 'GET') args.push('-X', method);
    if (bodyFile) args.push('--data-binary', `@${bodyFile}`);
    args.push('--write-out', '\n%{http_code}', '--config', '-');
    let child;
    try {
      child = spawn('curl', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      cleanupBody();
      return resolve({ ok: false, error: redactSecrets(String(e.message || e)) });
    }
    let out = '';
    let err = '';
    child.stdin?.on('error', () => {});
    child.stdout.on('data', (d) => { if (out.length < 2 * 1024 * 1024) out += d.toString(); });
    child.stderr.on('data', (d) => { if (err.length < 4096) err += d.toString(); });
    child.on('error', (e) => { cleanupBody(); resolve({ ok: false, error: redactSecrets(String(e.message || e)) }); });
    child.on('close', (code) => {
      cleanupBody();
      if (code !== 0 && (httpsOnly || !out)) return resolve({ ok: false, error: redactSecrets(err.trim()) || `curl 退出码 ${code}` });
      const idx = out.lastIndexOf('\n');
      const body = idx >= 0 ? out.slice(0, idx) : out;
      const status = idx >= 0 ? parseInt(out.slice(idx + 1).trim(), 10) : 0;
      resolve({ ok: true, status, body, headers: body.split(/\r?\n/) });
    });
    try { child.stdin.write(cfgText); child.stdin.end(); } catch {}
  });
}

// A draft may be fetched before its relay exists. Keep only a bounded, short-lived
// result keyed by the exact target and credentials, never a client-provided proof.
const geminiDrafts = new Map();
function discoveryKey({ baseUrl, apiKey, proxy, auth }, relayId) {
  return crypto.createHash('sha256').update(JSON.stringify([relayId, stripV1Suffix(baseUrl), apiKey, proxy || '', auth || 'auto'])).digest('hex');
}

async function discoverModels(input, relay, previewOnly = false) {
  if (relay && relay.protocol !== 'auto' && input.protocol !== relay.protocol) {
    return { ok: false, msg: '请先保存站点协议，再拉取对应目录' };
  }
  const native = input.protocol === PROTOCOL_GEMINI || (input.protocol === 'auto' &&
    (/\/v1beta\/*$/.test(input.baseUrl) || input.auth === 'x-goog-api-key'));
  if (!native) return fetchRelayModels(input);
  const key = discoveryKey(input, relay?.id);
  const now = Date.now();
  for (const [id, draft] of geminiDrafts) if (draft.expires <= now) geminiDrafts.delete(id);
  const result = await fetchRelayModels({ ...input, protocol: PROTOCOL_GEMINI });
  const discovery = result.ok ? { models: result.models } : { failed: true };
  if (previewOnly) {
    // An editor may be closed or changed before the result arrives. Only the
    // matching save can promote this preview, never a later unrelated edit.
    if (!result.ok) return { ...result, modelsProtocol: PROTOCOL_GEMINI };
    const previewId = crypto.randomUUID();
    if (geminiDrafts.size >= 16) geminiDrafts.delete(geminiDrafts.keys().next().value);
    geminiDrafts.set(previewId, { key, discovery, expires: Date.now() + 600000 });
    return { ...result, modelsProtocol: PROTOCOL_GEMINI, previewId };
  }
  if (relay && discoveryKey(relay, relay.id) === key && cfg.relays.includes(relay)) {
    relay.geminiDiscovery = discovery;
    geminiDrafts.delete(key);
    saveSettings(cfg);
  } else {
    if (geminiDrafts.size >= 16) geminiDrafts.delete(geminiDrafts.keys().next().value);
    geminiDrafts.set(key, { discovery, expires: Date.now() + 600000 });
  }
  return { ...result, modelsProtocol: PROTOCOL_GEMINI };
}

async function fetchRelayModels({ baseUrl, apiKey, auth = 'auto', proxy = '', protocol = 'auto' }) {
  const root = stripV1Suffix(baseUrl);
  if (!isValidHttpUrl(root)) return { ok: false, msg: 'API 地址需要是合法的 http:// 或 https:// URL（不能含用户名/密码、查询参数或锚点）' };
  const key = String(apiKey || '').trim();
  if (!key) return { ok: false, msg: '请填写 API Key' };
  if (/[\r\n]/.test(key)) return { ok: false, msg: 'API Key 不能包含换行' };
  const pxRaw = String(proxy || '').trim();
  const px = pxRaw ? normalizeProxyUrl(pxRaw) : '';
  if (pxRaw && (!px || !/^https?:\/\//i.test(px))) return { ok: false, msg: '代理地址需要是合法的 http:// 或 https:// URL' };

  if (protocol === 'auto' && (/\/v1beta\/*$/.test(baseUrl) || auth === 'x-goog-api-key')) protocol = PROTOCOL_GEMINI;
  const modes = authModeOrder(auth, protocol);
  const isGemini = protocol === PROTOCOL_GEMINI;
  const urls = isGemini
    ? [`${root}/v1beta/models?pageSize=1000`, `${root}/v1beta/models`]
    : [`${root}/v1/models?limit=1000`, `${root}/v1/models`];
  let lastErr = '';
  let lastStatus = 0;
  let data = null;
  let resolvedAuth = null;
  const buildAuthHeaders = (mode) => {
    const headers = { Accept: 'application/json', 'user-agent': 'orca-console/1.0' };
    if (isGemini) {
      if (mode === 'bearer') headers.Authorization = `Bearer ${key}`;
      else headers['x-goog-api-key'] = key;
      return headers;
    }
    if (mode === 'x-api-key' || protocol === PROTOCOL_ANTHROPIC_MESSAGES) {
      headers['anthropic-version'] = '2023-06-01';
    }
    if (mode === 'bearer') headers.Authorization = `Bearer ${key}`;
    else headers['x-api-key'] = key;
    return headers;
  };
  for (const mode of modes) {
    let authRejected = false;
    for (let ui = 0; ui < urls.length; ui++) {
      const headers = buildAuthHeaders(mode);
      const r = await curlRequest(urls[ui], headers, px, false, false, false, { maxTime: 15 });
      if (!r.ok) { lastErr = r.error || '请求失败'; break; }
      lastStatus = r.status;
      if (r.status === 401 || r.status === 403) {
        lastErr = `HTTP ${r.status}（API Key 或认证方式不正确）`;
        authRejected = true;
        break;
      }
      if (isGemini && r.status === 400 && /API_KEY_INVALID|API key not valid/i.test(r.body || '')) {
        lastErr = 'HTTP 400（API Key 无效）';
        authRejected = true;
        break;
      }
      // 部分网关拒绝分页参数（400/422），自动回退到不带参数的列表端点
      if (ui === 0 && (r.status === 400 || r.status === 422)) continue;
      if (r.status < 200 || r.status >= 300) {
        lastErr = `HTTP ${r.status}：${redactSecrets(r.body || '').slice(0, 200)}`;
        break;
      }
      try {
        const parsed = JSON.parse(r.body);
        if (isGemini && Array.isArray(parsed?.models)) {
          const allModels = [...parsed.models];
          const seenTokens = new Set();
          let pageToken = typeof parsed.nextPageToken === 'string' ? parsed.nextPageToken.trim() : '';
          const sepBase = urls[ui].includes('?') ? `${urls[ui]}&pageToken=` : `${urls[ui]}?pageToken=`;
          while (pageToken) {
            if (seenTokens.size >= 99 || seenTokens.has(pageToken) || allModels.length >= 5000) {
              return { ok: false, msg: 'Gemini 模型分页重复或超过限制，未取得完整列表' };
            }
            seenTokens.add(pageToken);
            const nextRes = await curlRequest(`${sepBase}${encodeURIComponent(pageToken)}`, headers, px, false, false, false, { maxTime: 15 });
            if (!nextRes.ok || nextRes.status < 200 || nextRes.status >= 300) {
              return { ok: false, msg: 'Gemini 模型分页失败，未取得完整列表' };
            }
            const nextParsed = JSON.parse(nextRes.body);
            if (!Array.isArray(nextParsed?.models)) return { ok: false, msg: 'Gemini 模型分页格式错误' };
            allModels.push(...nextParsed.models);
            pageToken = typeof nextParsed?.nextPageToken === 'string' ? nextParsed.nextPageToken.trim() : '';
          }
          data = { ...parsed, models: allModels };
        } else {
          data = parsed;
        }
        resolvedAuth = mode;
        break;
      } catch {
        lastErr = '返回内容不是合法 JSON';
        break;
      }
    }
    if (data) break;
    if (!authRejected && lastStatus >= 400 && lastStatus !== 400) break;
  }
  if (!data) {
    const allowManualModel = lastStatus === 403 || lastStatus === 404 || lastStatus === 405;
    return { ok: false, msg: lastErr || '拉取模型失败', status: lastStatus, allowManualModel };
  }

  if (isGemini && !Array.isArray(data.models)) return { ok: false, msg: 'Gemini 原生目录缺少 models 数组，请核对 /v1beta/models' };
  const models = parseModelsResponse(isGemini ? { models: data.models } : data, { protocol });
  if (isGemini && (models.length > MAX_MODELS_PER_RELAY || data.models?.length > 5000)) {
    return { ok: false, msg: 'Gemini 模型数量超出控制台上限，请缩小站点模型范围' };
  }
  if (models.length === 0) return { ok: false, msg: '网关返回了空的模型列表，可手动输入模型 ID', allowManualModel: true };
  return { ok: true, models, baseUrl: root, resolvedAuth };
}

async function sendSingleProtocolProbe({ root, apiKey, auth = 'auto', proxy = '', protocol, model, maxTime = 10 }) {
  if (protocol === PROTOCOL_GEMINI) {
    const modelId = normalizeGeminiModelId(model);
    if (!modelId) {
      return { res: { ok: false, error: '模型 ID 不合法（仅支持安全的斜杠分段，不允许空段、点路径、转义或查询参数）' }, resolvedAuth: null };
    }
    const mode = auth === 'bearer' ? 'bearer' : 'x-goog-api-key';
    const headers = { Accept: 'application/json', 'Content-Type': 'application/json', 'user-agent': 'orca-console/1.0' };
    if (mode === 'bearer') headers.Authorization = `Bearer ${apiKey}`;
    else headers['x-goog-api-key'] = apiKey;
    const res = await curlRequest(
      `${root}/v1beta/models/${modelId.split('/').map(encodeURIComponent).join('/')}:generateContent`,
      headers,
      proxy, false, false, false,
      {
        method: 'POST',
        body: { contents: [{ role: 'user', parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 32 } },
        maxTime,
      },
    );
    return { res, resolvedAuth: res.ok && res.status >= 200 && res.status < 300 ? mode : null };
  }
  if (protocol === PROTOCOL_OPENAI_RESPONSES) {
    const res = await curlRequest(
      `${root}/v1/responses`,
      { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`, 'user-agent': 'orca-console/1.0' },
      proxy, false, false, false,
      { method: 'POST', body: { model, input: 'ping', max_output_tokens: 16 }, maxTime },
    );
    return { res, resolvedAuth: res.ok && res.status >= 200 && res.status < 300 ? 'bearer' : null };
  }
  if (protocol === PROTOCOL_OPENAI_CHAT) {
    const res = await curlRequest(
      `${root}/v1/chat/completions`,
      { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`, 'user-agent': 'orca-console/1.0' },
      proxy, false, false, false,
      { method: 'POST', body: { model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 16 }, maxTime },
    );
    return { res, resolvedAuth: res.ok && res.status >= 200 && res.status < 300 ? 'bearer' : null };
  }
  const modes = authModeOrder(auth, PROTOCOL_ANTHROPIC_MESSAGES);
  let lastRes = null;
  let resolvedAuth = null;
  for (const mode of modes) {
    const headers = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      'user-agent': 'orca-console/1.0',
    };
    if (mode === 'bearer') headers.Authorization = `Bearer ${apiKey}`;
    else headers['x-api-key'] = apiKey;
    const res = await curlRequest(
      `${root}/v1/messages`,
      headers,
      proxy, false, false, false,
      { method: 'POST', body: { model, max_tokens: 16, messages: [{ role: 'user', content: 'ping' }] }, maxTime },
    );
    lastRes = res;
    if (res.ok && res.status !== 401 && res.status !== 403) {
      if (res.status >= 200 && res.status < 300) resolvedAuth = mode;
      return { res, resolvedAuth };
    }
    if (!res.ok) break;
  }
  return { res: lastRes, resolvedAuth };
}

async function probeRelayProtocols({ protocol = 'auto', baseUrl, apiKey, auth = 'auto', proxy = '', model = '' }) {
  const root = stripV1Suffix(baseUrl);
  if (!isValidHttpUrl(root)) return { ok: false, msg: 'API 地址需要是合法的 http:// 或 https:// URL（不能含用户名/密码、查询参数或锚点）' };
  const key = String(apiKey || '').trim();
  if (!key) return { ok: false, msg: '请填写 API Key' };
  if (/[\r\n]/.test(key)) return { ok: false, msg: 'API Key 不能包含换行' };
  const pxRaw = String(proxy || '').trim();
  const px = pxRaw ? normalizeProxyUrl(pxRaw) : '';
  if (pxRaw && (!px || !/^https?:\/\//i.test(px))) return { ok: false, msg: '代理地址需要是合法的 http:// 或 https:// URL' };
  const probeModel = String(model || '').trim();
  if (!probeModel) return { ok: false, msg: '请先选择或填写一个模型 ID 再探测协议' };

  const runProbe = async (protocol) => {
    const { res, resolvedAuth } = await sendSingleProtocolProbe({
      root, apiKey: key, auth, proxy: px, protocol, model: probeModel, maxTime: 10,
    });
    const classified = classifyProbeResponse(protocol, res);
    return { classified, resolvedAuth: classified.supported === true ? resolvedAuth : null };
  };

  if (protocol !== 'auto') {
    if (!RELAY_PROTOCOLS.includes(protocol)) return { ok: false, msg: '未知协议' };
    const { classified, resolvedAuth } = await runProbe(protocol);
    return { ok: true, baseUrl: root, model: probeModel, detectedProtocols: { [protocol]: classified }, resolvedAuth };
  }
  const [respOut, chatOut, anthOut, gemOut] = await Promise.all([
    runProbe(PROTOCOL_OPENAI_RESPONSES),
    runProbe(PROTOCOL_OPENAI_CHAT),
    runProbe(PROTOCOL_ANTHROPIC_MESSAGES),
    runProbe(PROTOCOL_GEMINI),
  ]);
  const detectedProtocols = {
    [PROTOCOL_OPENAI_RESPONSES]: respOut.classified,
    [PROTOCOL_OPENAI_CHAT]: chatOut.classified,
    [PROTOCOL_ANTHROPIC_MESSAGES]: anthOut.classified,
    [PROTOCOL_GEMINI]: gemOut.classified,
  };
  const resolvedAuth = anthOut.resolvedAuth || gemOut.resolvedAuth || ((respOut.classified.supported || chatOut.classified.supported) ? 'bearer' : null);
  return { ok: true, baseUrl: root, model: probeModel, detectedProtocols, resolvedAuth };
}

// ---------- 多中转站管理与 Agent 配置写入 ----------
function getRelayById(id) {
  return (cfg.relays || []).find((r) => r.id === id) || null;
}

function getDefaultRelay() {
  return getRelayById(cfg.defaultRelayId) || (cfg.relays || [])[0] || null;
}

function getBoundAgentsForRelay(relayId) {
  const out = [];
  for (const agent of REGISTRY) {
    const e = cfg.agents?.[agent.id];
    if (e && e.relayId === relayId) out.push(agent.id);
  }
  return out;
}

function relaysListView() {
  return {
    defaultRelayId: cfg.defaultRelayId || '',
    relays: (cfg.relays || []).map((r) => relayPublicView(r, {
      isDefault: r.id === cfg.defaultRelayId,
      boundAgents: getBoundAgentsForRelay(r.id),
    })),
  };
}

function relayTemplateView() {
  const t = getDefaultRelay() || {};
  return {
    configured: !!(t.baseUrl && t.apiKey),
    id: t.id || '',
    name: t.name || '',
    baseUrl: t.baseUrl || '',
    hasKey: !!t.apiKey,
    auth: t.auth || 'auto',
    resolvedAuth: t.resolvedAuth || null,
    proxy: maskProxyUrl(t.proxy || ''),
    protocol: t.protocol || 'auto',
    detectedProtocols: t.detectedProtocols || {},
    model: t.model || '',
    models: Array.isArray(t.models) ? t.models : [],
    defaultRelayId: cfg.defaultRelayId || '',
    relays: relaysListView().relays,
  };
}

function agentConfigHome(_entry, agentId) {
  return agentHome(AGENTS_DIR, agentId);
}

function isPathInsideOrEqual(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function resolveMaybeMissing(p) {
  const abs = path.resolve(p);
  const parts = [];
  let cur = abs;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    parts.unshift(path.basename(cur));
    cur = parent;
  }
  const base = fs.existsSync(cur) ? fs.realpathSync(cur) : path.resolve(cur);
  return path.join(base, ...parts);
}

// 校验受管目录边界：词法路径与解析符号链接后的真实路径都必须在 root 内，防止父目录符号链接逃逸。
function ensureSafeDir(root, dir, { create = true, label = 'config' } = {}) {
  if (!root || !dir) return '';
  const rootAbs = path.resolve(root);
  const dirAbs = path.resolve(dir);
  if (!isPathInsideOrEqual(rootAbs, dirAbs)) {
    appendLog(`[console] 已拒绝越界的 ${label} 目录：${dirAbs}`);
    return '';
  }
  const rootReal = resolveMaybeMissing(rootAbs);
  const dirReal = resolveMaybeMissing(dirAbs);
  if (!isPathInsideOrEqual(rootReal, dirReal)) {
    appendLog(`[console] 已拒绝符号链接逃逸的 ${label} 目录：${dirAbs}`);
    return '';
  }
  if (create) {
    try { fs.mkdirSync(dirAbs, { recursive: true, mode: 0o700 }); } catch { return ''; }
  }
  if (!fs.existsSync(dirAbs)) return '';
  const real = fs.realpathSync(dirAbs);
  if (!isPathInsideOrEqual(rootReal, real)) {
    appendLog(`[console] 已拒绝符号链接逃逸的 ${label} 目录：${dirAbs}`);
    return '';
  }
  return real;
}

function isRegularFileOrMissing(file) {
  try {
    const st = fs.lstatSync(file);
    return st.isFile() && !st.isSymbolicLink();
  } catch (e) {
    return !!(e && e.code === 'ENOENT');
  }
}

function dshHomesForEntry(entry, { create = false } = {}) {
  // Orca 启动 dsh 时会显式传入 DSH_HOME（默认 <Orca HOME>/.dsh），并不会使用包装脚本里的 HOME，
  // 因此同时写入隔离目录、Orca 实际使用的 DSH_HOME 以及受管的自定义 DSH_HOME。
  const out = new Set();
  for (const pair of [
    { root: path.join(AGENTS_DIR, 'dsh'), dir: path.join(AGENTS_DIR, 'dsh', '.dsh') },
    { root: HOME_DIR, dir: path.join(HOME_DIR, '.dsh') },
  ]) {
    const safe = ensureSafeDir(pair.root, pair.dir, { create, label: 'dsh' });
    if (safe) out.add(safe);
  }
  const custom = String(entry?.env?.DSH_HOME || '').trim();
  if (custom && path.isAbsolute(custom)) {
    const abs = path.resolve(custom);
    const inHome = abs !== path.resolve(HOME_DIR) && isPathInsideOrEqual(HOME_DIR, abs);
    const inPkgvar = abs !== path.resolve(PKGVAR) && isPathInsideOrEqual(PKGVAR, abs);
    if (inHome || inPkgvar) {
      const safe = ensureSafeDir(inHome ? HOME_DIR : PKGVAR, abs, { create, label: 'DSH_HOME' });
      if (safe) out.add(safe);
    } else {
      appendLog(`[console] 已跳过 PKGVAR/HOME 之外的 DSH_HOME：${custom}`);
    }
  }
  return out;
}

function writeDshCredentialsMulti(dshHome, desiredKeys) {
  const file = path.join(dshHome, '.credentials.yaml');
  if (!isRegularFileOrMissing(file)) {
    appendLog(`[console] 跳过非普通文件 DSH 凭据路径：${file}`);
    return;
  }
  let existing = '';
  try { existing = fs.readFileSync(file, 'utf8'); } catch {}
  atomicWrite(file, mergeDshCredentialsYaml(existing, desiredKeys), 0o600);
}

function readJsonConfig(file, { jsonc = true } = {}) {
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (e) {
    if (e && e.code === 'ENOENT') return { exists: false, ok: true, value: null };
    return { exists: true, ok: false, error: 'stat' };
  }
  if (!st.isFile() || st.isSymbolicLink()) return { exists: true, ok: false, error: 'file-type' };
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { exists: true, ok: false, error: 'read' }; }
  try {
    const data = jsonc ? parseJsonc(text) : JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { exists: true, ok: false, error: 'not-object' };
    return { exists: true, ok: true, value: data };
  } catch {
    return { exists: true, ok: false, error: 'parse' };
  }
}

function readStateObject(file) {
  const res = readJsonConfig(file, { jsonc: false });
  return res.ok && res.value ? res.value : {};
}

function writeStateObject(file, obj) {
  try { atomicWrite(file, JSON.stringify(obj, null, 2) + '\n', 0o600); } catch {}
}

function mergeOpencodeObject(existing, generated) {
  const base = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  const provider = {};
  const prevProviders = base.provider && typeof base.provider === 'object' && !Array.isArray(base.provider)
    ? base.provider : {};
  for (const [id, cfg] of Object.entries(prevProviders)) {
    if (id === 'orca-gateway' || id.startsWith('orca-relay-')) continue;
    provider[id] = cfg;
  }
  Object.assign(provider, generated.provider || {});
  return { ...base, ...generated, provider };
}

function writeOpencodeRelayDir(dir, generated) {
  const file = path.join(dir, path.basename(dir) + '.json');
  const stateFile = path.join(dir, '.orca-relay-state.json');
  const res = readJsonConfig(file, { jsonc: true });
  if (res.exists && !res.ok) {
    appendLog(`[console] OpenCode 配置解析失败，已跳过覆盖：${file}`);
    return;
  }
  const existing = res.ok ? res.value : null;
  const prevState = readStateObject(stateFile);
  const state = { ...prevState };
  if (!Object.prototype.hasOwnProperty.call(state, 'originalModel')) {
    const m = existing && typeof existing.model === 'string' ? existing.model : '';
    state.originalModel = m && !m.startsWith('orca-gateway/') && !m.startsWith('orca-relay-') ? m : null;
  }
  if (!Object.prototype.hasOwnProperty.call(state, 'originalGatewayProvider')) {
    const prov = existing?.provider && typeof existing.provider === 'object'
      ? (Object.prototype.hasOwnProperty.call(existing.provider, 'orca-gateway') ? existing.provider['orca-gateway'] : null)
      : null;
    const provText = prov ? JSON.stringify(prov) : '';
    state.originalGatewayProvider = prov && !provText.includes('{env:ORCA_') ? prov : null;
  }
  state.appliedModel = generated.model || '';
  const merged = mergeOpencodeObject(existing, generated);
  // Only restrict provider discovery on a clean managed profile. Leave an
  // existing user allowlist, local providers and authenticated accounts alone.
  const owned = Array.isArray(state.enabledProviders) &&
    JSON.stringify(existing?.enabled_providers) === JSON.stringify(state.enabledProviders);
  const hasOther = Object.keys(merged.provider).some(id => !Object.hasOwn(generated.provider, id));
  const appId = path.basename(dir);
  const auth = path.resolve(dir, '../../.local/share', appId, 'auth.json');
  // Kilo creates a schema-only JSONC file on first launch. It defines no source.
  const sidecar = readJsonConfig(path.join(dir, appId + '.jsonc'));
  const customSidecar = !sidecar.ok || Object.keys(sidecar.value || {}).some(k => k !== '$schema');
  if (owned) delete merged.enabled_providers;
  delete state.enabledProviders;
  if (!hasOther && !merged.enabled_providers && !merged.disabled_providers &&
      !fs.existsSync(auth) && !customSidecar &&
      !fs.existsSync(path.resolve(dir, '../../.kilo/auth.json')) &&
      (!existing || owned || (Object.keys(prevState).length && Object.keys(existing).every(k => ['$schema', 'model', 'provider'].includes(k))))) {
    merged.enabled_providers = state.enabledProviders = Object.keys(generated.provider);
  }
  atomicWrite(file, JSON.stringify(merged, null, 2) + '\n', 0o600);
  writeStateObject(stateFile, state);
}

function removeOpencodeRelayDir(dir) {
  const file = path.join(dir, path.basename(dir) + '.json');
  const stateFile = path.join(dir, '.orca-relay-state.json');
  const res = readJsonConfig(file, { jsonc: true });
  if (res.exists && !res.ok) {
    appendLog(`[console] OpenCode 配置解析失败，未清理受管中转站字段：${file}`);
    return;
  }
  if (!res.exists) {
    try { fs.unlinkSync(stateFile); } catch {}
    return;
  }
  const state = readStateObject(stateFile);
  const next = { ...res.value };
  if (state.enabledProviders && JSON.stringify(next.enabled_providers) === JSON.stringify(state.enabledProviders)) {
    delete next.enabled_providers;
  }
  const prevProviders = next.provider && typeof next.provider === 'object' && !Array.isArray(next.provider) ? next.provider : {};
  const hasRelayProvider = Object.keys(prevProviders).some((id) => id === 'orca-gateway' || id.startsWith('orca-relay-'));
  const prevModel = String(next.model || '');
  const prevModelIsRelay = prevModel.startsWith('orca-gateway/') || prevModel.startsWith('orca-relay-');
  if (!hasRelayProvider && !prevModelIsRelay) {
    try { fs.unlinkSync(stateFile); } catch {}
    return;
  }
  if (next.provider && typeof next.provider === 'object' && !Array.isArray(next.provider)) {
    const providers = { ...next.provider };
    for (const id of Object.keys(providers)) {
      if (id === 'orca-gateway' || id.startsWith('orca-relay-')) delete providers[id];
    }
    if (state.originalGatewayProvider !== undefined && state.originalGatewayProvider !== null) {
      providers['orca-gateway'] = state.originalGatewayProvider;
    }
    if (Object.keys(providers).length) next.provider = providers;
    else delete next.provider;
  }
  const model = String(next.model || '');
  const modelIsRelay = model.startsWith('orca-gateway/') || model.startsWith('orca-relay-');
  if (modelIsRelay) delete next.model;
  if ((!next.model || modelIsRelay) && state.originalModel) next.model = state.originalModel;
  const meaningful = Object.keys(next).filter((k) => k !== '$schema');
  if (!meaningful.length) {
    try { fs.unlinkSync(file); } catch {}
  } else {
    atomicWrite(file, JSON.stringify(next, null, 2) + '\n', 0o600);
  }
  try { fs.unlinkSync(stateFile); } catch {}
}

// Keep undo data until settings.json commits. This covers synchronous
// write failures, not process crashes or concurrent edits from another CLI.
function relayFileSnapshot(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) throw new Error('中转配置路径不是普通文件：' + file);
    const data = fs.readFileSync(file);
    return { data, restore: () => atomicWrite(file, data, stat.mode & 0o777) };
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return { data: null, restore: () => fs.rmSync(file, { force: true }) };
  }
}

function removeCodexHomeRelayConfig(file) {
  if (!isRegularFileOrMissing(file)) return;
  let existing = '';
  try { existing = fs.readFileSync(file, 'utf8'); } catch { return; }
  let res;
  try {
    res = stripCodexHomeConfig(existing);
  } catch (e) {
    // 标记损坏时宁可保留受管块也不删用户配置
    appendLog(`[console] Codex 配置标记异常，已跳过清理：${e.message || e}`);
    return;
  }
  if (!res.changed) return;
  try { atomicWrite(`${file}.bak`, existing, 0o600); } catch {}
  if (!res.text.trim()) {
    try { fs.unlinkSync(file); } catch {}
    return;
  }
  atomicWrite(file, res.text, 0o600);
}

function piConfigDirs(entry, { create = false } = {}) {
  const out = new Set();
  const candidates = [
    { root: AGENTS_DIR, dir: path.join(AGENTS_DIR, 'pi', '.pi', 'agent') },
    { root: HOME_DIR, dir: path.join(HOME_DIR, '.pi', 'agent') },
  ];
  const custom = String(entry?.env?.PI_CODING_AGENT_DIR || '').trim();
  if (custom && path.isAbsolute(custom)) {
    const abs = path.resolve(custom);
    if (abs !== path.resolve(PKGVAR) && isPathInsideOrEqual(PKGVAR, abs)) {
      candidates.push({ root: PKGVAR, dir: abs });
    } else {
      appendLog(`[console] 已跳过 PKGVAR 之外的 PI_CODING_AGENT_DIR：${custom}`);
    }
  }
  for (const c of candidates) {
    const safe = ensureSafeDir(c.root, c.dir, { create, label: 'Pi' });
    if (safe) out.add(safe);
  }
  return [...out];
}

function writePiRelayConfig(entry, relay, modelId, protocol) {
  const provider = buildPiProviderConfig(relay, modelId, protocol);
  for (const dir of piConfigDirs(entry, { create: true })) {
    const modelsFile = path.join(dir, 'models.json');
    const settingsFile = path.join(dir, 'settings.json');
    const stateFile = path.join(dir, '.orca-relay-state.json');
    const prevState = readStateObject(stateFile);
    const state = { ...prevState };
    const modelsRes = readJsonConfig(modelsFile, { jsonc: true });
    if (modelsRes.exists && !modelsRes.ok) {
      appendLog(`[console] Pi models.json 解析失败，已跳过覆盖：${modelsFile}`);
      continue;
    }
    const settingsRes = readJsonConfig(settingsFile, { jsonc: true });
    if (settingsRes.exists && !settingsRes.ok) {
      appendLog(`[console] Pi settings.json 解析失败，已跳过覆盖：${settingsFile}`);
      continue;
    }
    if (!state.models) {
      const existingProv = modelsRes.value?.providers && typeof modelsRes.value.providers === 'object'
        ? (Object.prototype.hasOwnProperty.call(modelsRes.value.providers, 'orca-gateway') ? modelsRes.value.providers['orca-gateway'] : null)
        : null;
      const relayRoot = stripV1Suffix(relay?.baseUrl || '');
      const looksOurs = existingProv && (
        existingProv.name === (relay?.name || 'Orca 中转站')
        || existingProv.baseUrl === `${relayRoot}/v1`
        || existingProv.baseUrl === relayRoot
      );
      state.models = { originalProvider: existingProv && !looksOurs ? existingProv : null };
    }
    if (!state.settings) {
      const s = settingsRes.value || {};
      const providerIsOurs = s.defaultProvider === 'orca-gateway';
      state.settings = providerIsOurs
        ? { hadProvider: false, originalProvider: null, hadModel: false, originalModel: null }
        : {
            hadProvider: Object.prototype.hasOwnProperty.call(s, 'defaultProvider'),
            originalProvider: s.defaultProvider ?? null,
            hadModel: Object.prototype.hasOwnProperty.call(s, 'defaultModel'),
            originalModel: s.defaultModel ?? null,
          };
    }
    const models = applyPiModelsConfig(modelsRes.value, provider);
    const settings = applyPiSettingsConfig(settingsRes.value, modelId);
    atomicWrite(modelsFile, JSON.stringify(models, null, 2) + '\n', 0o600);
    atomicWrite(settingsFile, JSON.stringify(settings, null, 2) + '\n', 0o600);
    writeStateObject(stateFile, state);
  }
}

function clearPiRelayDir(dir) {
  const modelsFile = path.join(dir, 'models.json');
  const settingsFile = path.join(dir, 'settings.json');
  const stateFile = path.join(dir, '.orca-relay-state.json');
  const state = readStateObject(stateFile);
  let okAll = true;
  const modelsRes = readJsonConfig(modelsFile, { jsonc: true });
  if (modelsRes.exists && !modelsRes.ok) {
    appendLog(`[console] Pi models.json 解析失败，未清理：${modelsFile}`);
    okAll = false;
  } else if (modelsRes.exists) {
    const original = modelsRes.value;
    let stripped = removePiRelayConfig(original);
    let changed = stripped !== original;
    const orig = state.models && state.models.originalProvider;
    if (orig !== undefined && orig !== null) {
      stripped = stripped && typeof stripped === 'object' ? { ...stripped } : { providers: {}, $schema: 'https://pi.dev/schemas/models.schema.json' };
      const providers = stripped.providers && typeof stripped.providers === 'object' ? { ...stripped.providers } : {};
      providers['orca-gateway'] = orig;
      stripped.providers = providers;
      changed = true;
    }
    if (stripped === null) { try { fs.unlinkSync(modelsFile); } catch {} }
    else if (changed) atomicWrite(modelsFile, JSON.stringify(stripped, null, 2) + '\n', 0o600);
  }
  const settingsRes = readJsonConfig(settingsFile, { jsonc: true });
  if (settingsRes.exists && !settingsRes.ok) {
    appendLog(`[console] Pi settings.json 解析失败，未清理：${settingsFile}`);
    okAll = false;
  } else if (settingsRes.exists) {
    const original = settingsRes.value;
    let stripped = removePiSettingsConfig(original);
    let changed = stripped !== original;
    const st = state.settings;
    if (st) {
      if (!stripped) stripped = {};
      if (st.hadProvider && stripped.defaultProvider === undefined) { stripped = { ...stripped, defaultProvider: st.originalProvider }; changed = true; }
      if (st.hadModel && stripped.defaultModel === undefined) { stripped = { ...stripped, defaultModel: st.originalModel }; changed = true; }
      if (stripped && typeof stripped === 'object' && !Object.keys(stripped).length) { stripped = null; changed = true; }
    }
    if (stripped === null) { try { fs.unlinkSync(settingsFile); } catch {} }
    else if (changed) atomicWrite(settingsFile, JSON.stringify(stripped, null, 2) + '\n', 0o600);
  }
  if (okAll) { try { fs.unlinkSync(stateFile); } catch {} }
}

function clearPiRelayConfig(entry) {
  for (const dir of piConfigDirs(entry, { create: false })) {
    clearPiRelayDir(dir);
  }
}

function opencodeConfigDirs(agent, entry, { create = false } = {}) {
  const out = new Set();
  const agentHome = agentConfigHome(entry, agent.id);
  const agentCfg = ensureSafeDir(agentHome, path.join(agentHome, '.config', agent.id), { create, label: agent.label });
  if (agentCfg) out.add(agentCfg);
  const sysCfg = ensureSafeDir(HOME_DIR, path.join(HOME_DIR, '.config', agent.id), { create, label: agent.label });
  if (sysCfg) out.add(sysCfg);
  return [...out];
}

function codexAgentConfigDir(entry, { create = false } = {}) {
  const home = agentConfigHome(entry, 'codex');
  return ensureSafeDir(home, path.join(home, '.codex'), { create, label: 'Codex' });
}

function codexSystemConfigDir({ create = false } = {}) {
  return ensureSafeDir(HOME_DIR, path.join(HOME_DIR, '.codex'), { create, label: 'Codex' });
}

function clearDshHomeDir(dshHome) {
  for (const profile of ['acp', 'headless', 'tui']) {
    const patchFile = path.join(dshHome, 'profiles', profile, 'cordis.patch.yml');
    if (!isRegularFileOrMissing(patchFile)) continue;
    try {
      if (fs.readFileSync(patchFile, 'utf8').includes(ORCA_RELAY_MARKER)) fs.unlinkSync(patchFile);
    } catch {}
  }
  const credFile = path.join(dshHome, '.credentials.yaml');
  if (fs.existsSync(credFile) && isRegularFileOrMissing(credFile)) writeDshCredentialsMulti(dshHome, {});
}

function geminiConfigDir(entry, { create = false } = {}) {
  const home = agentConfigHome(entry, 'gemini');
  return ensureSafeDir(home, path.join(home, '.gemini'), { create, label: 'Gemini CLI' });
}

function writeGeminiRelayConfig(entry, primary) {
  const dir = geminiConfigDir(entry, { create: true });
  if (!dir) return;
  const settingsFile = path.join(dir, 'settings.json');
  const stateFile = path.join(dir, '.orca-relay-state.json');
  const prevState = readStateObject(stateFile);
  const state = { ...prevState };
  const settingsRes = readJsonConfig(settingsFile, { jsonc: true });
  if (settingsRes.exists && !settingsRes.ok) {
    throw new Error('Gemini settings.json 解析失败，未应用中转站');
  }
  if (!Object.prototype.hasOwnProperty.call(state, 'hadSelectedType')) {
    const curType = settingsRes.value?.security?.auth?.selectedType;
    if (curType === 'gemini-api-key' && entry.relayAppliedAt) {
      state.hadSelectedType = false;
      state.originalSelectedType = null;
    } else {
      state.hadSelectedType = curType !== undefined;
      state.originalSelectedType = curType ?? null;
    }
  }
  const nextSettings = applyGeminiSettingsConfig(settingsRes.value, primary, state);
  atomicWrite(settingsFile, JSON.stringify(nextSettings, null, 2) + '\n', 0o600);
  writeStateObject(stateFile, state);
}

function clearGeminiRelayConfig(entry) {
  const dir = geminiConfigDir(entry, { create: false });
  if (!dir) return;
  const settingsFile = path.join(dir, 'settings.json');
  const stateFile = path.join(dir, '.orca-relay-state.json');
  const state = readStateObject(stateFile);
  const settingsRes = readJsonConfig(settingsFile, { jsonc: true });
  if (settingsRes.exists && !settingsRes.ok) {
    appendLog(`[console] Gemini settings.json 解析失败，未清理：${settingsFile}`);
    return;
  }
  if (settingsRes.exists) {
    const next = removeGeminiRelayConfig(settingsRes.value, state);
    if (next === null) { try { fs.unlinkSync(settingsFile); } catch {} }
    else atomicWrite(settingsFile, JSON.stringify(next, null, 2) + '\n', 0o600);
  }
  try { fs.unlinkSync(stateFile); } catch {}
}

function clearManagedAgentRelayFiles(agent, entry) {
  if (agent.id === 'claude' && entry.relayAppliedAt) {
    syncClaudeModelOptions(null);
    clearLegacyClaudeCache();
  }
  if (agent.id === 'dsh') {
    for (const dshHome of dshHomesForEntry(entry, { create: false })) {
      clearDshHomeDir(dshHome);
    }
  } else if (agent.id === 'codex') {
    const agentDir = codexAgentConfigDir(entry, { create: false });
    if (agentDir) {
      const agentFile = path.join(agentDir, 'config.toml');
      if (isRegularFileOrMissing(agentFile)) {
        try {
          if (fs.readFileSync(agentFile, 'utf8').includes(ORCA_RELAY_MARKER)) fs.unlinkSync(agentFile);
        } catch {}
      }
    }
    const sysDir = codexSystemConfigDir({ create: false });
    if (sysDir) removeCodexHomeRelayConfig(path.join(sysDir, 'config.toml'));
    try { fs.unlinkSync(path.join(AGENTS_DIR, 'codex-models.json')); } catch {}
  } else if (agent.relayAdapter === 'opencode') {
    for (const dir of opencodeConfigDirs(agent, entry, { create: false })) removeOpencodeRelayDir(dir);
  } else if (agent.id === 'pi') {
    clearPiRelayConfig(entry);
  } else if (agent.relayAdapter === 'gemini') {
    clearGeminiRelayConfig(entry);
  }
}

function clearStaleAgentRelayDirs(agent, prev, next) {
  if (!agent || !prev) return;
  if (agent.id === 'pi') {
    const keep = new Set(piConfigDirs(next, { create: false }));
    for (const dir of piConfigDirs(prev, { create: false })) {
      if (!keep.has(dir)) clearPiRelayDir(dir);
    }
  } else if (agent.id === 'dsh') {
    const keep = dshHomesForEntry(next, { create: false });
    for (const dshHome of dshHomesForEntry(prev, { create: false })) {
      if (!keep.has(dshHome)) clearDshHomeDir(dshHome);
    }
  } else if (agent.relayAdapter === 'opencode') {
    const keep = new Set(opencodeConfigDirs(agent, next, { create: false }));
    for (const dir of opencodeConfigDirs(agent, prev, { create: false })) {
      if (!keep.has(dir)) removeOpencodeRelayDir(dir);
    }
  } else if (agent.id === 'codex') {
    const prevDir = codexAgentConfigDir(prev, { create: false });
    const nextDir = codexAgentConfigDir(next, { create: false });
    if (prevDir && prevDir !== nextDir) {
      const agentFile = path.join(prevDir, 'config.toml');
      if (isRegularFileOrMissing(agentFile)) {
        try {
          if (fs.readFileSync(agentFile, 'utf8').includes(ORCA_RELAY_MARKER)) fs.unlinkSync(agentFile);
        } catch {}
      }
    }
  }
}

function effectiveAgentAuthMode(entry) {
  if (entry?.authMode === 'native') return 'native';
  if (entry?.authMode === 'relay') return 'relay';
  if (hasRelayEnv(entry?.env || {}) || entry?.relayId || entry?.relayAppliedAt) return 'relay';
  // 兼容旧配置：存在中转站时默认沿用中转站模式；未配置任何中转站时默认原生账号模式。
  return Array.isArray(cfg.relays) && cfg.relays.length ? 'relay' : 'native';
}

function clearRelayBinding(agent, entry, { preserveProxy = false, authMode = 'native' } = {}) {
  clearManagedAgentRelayFiles(agent, entry);
  entry.env = stripRelayManagedEnv(entry.env || {}, { preserveProxy });
  delete entry.relayId;
  delete entry.relayProtocol;
  delete entry.relayProtocolOverride;
  delete entry.relayModel;
  delete entry.relayModelOverride;
  delete entry.relayAppliedAt;
  entry.authMode = authMode;
}

function writeAgentShim(agent, entry, opts = {}) {
  const native = effectiveAgentAuthMode(entry) === 'native';
  const env = {};
  for (const [k, v] of Object.entries(entry?.env || {})) {
    if (PROXY_ENV_NAME_RE.test(k)) {
      const p = normalizeProxyUrl(v);
      if (p) env[k] = p;
    } else {
      env[k] = v;
    }
  }
  const envDefaults = {};
  if (native) {
    // 原生账号模式不注入中转站环境变量；以默认值形式指向服务端系统目录，
    // 不覆盖 Orca 多托管账户已注入的 HOME / CLAUDE_CONFIG_DIR / CODEX_HOME。
    envDefaults.HOME = HOME_DIR;
    if (agent.id === 'claude') envDefaults.CLAUDE_CONFIG_DIR = path.join(HOME_DIR, '.claude');
    if (agent.id === 'codex') envDefaults.CODEX_HOME = path.join(HOME_DIR, '.codex');
    const proxy = normalizeProxyUrl(effectiveGhProxy());
    if (proxy) {
      const proxyKeys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
      if (!proxyKeys.some((k) => env[k])) {
        const savedNoProxy = env.NO_PROXY;
        const savedLowerNoProxy = env.no_proxy;
        applyProxyEnv(env, proxy);
        if (savedNoProxy) env.NO_PROXY = savedNoProxy;
        if (savedLowerNoProxy) env.no_proxy = savedLowerNoProxy;
      }
    }
  }
  const extraNodeDirs = [
    ...(Array.isArray(opts?.extraNodeDirs) ? opts.extraNodeDirs : []),
    ...collectRuntimeNodeDirs(),
  ];
  const shimEntry = { ...entry, env, ...(Object.keys(envDefaults).length ? { envDefaults } : {}) };
  let emptyCatalog;
  if (agent.id === 'codex' && (native || !hasRelayEnv(env))) {
    codexSystemConfigDir({ create: true });
    emptyCatalog = path.join(AGENTS_DIR, 'codex-empty-models.json');
    atomicWrite(emptyCatalog, JSON.stringify(emptyCodexCatalog()), 0o600);
  }
  let qwenList, qwenDefaults;
  if (agent.id === 'qwen' && !native && entry.relayId && env.OPENAI_API_KEY) {
    const relay = cfg.relays.find(r => r.id === entry.relayId);
    if (relay?.baseUrl && env.OPENAI_BASE_URL === relay.baseUrl + '/v1' && relay.apiKey === env.OPENAI_API_KEY) {
      const ids = relayModelListForConfig(relay, entry.relayModel).map(m => m.rawId || m.id)
        .filter(id => id && !/^-|[()\s\x00-\x1f\x7f]/.test(id));
      const label = relay.name.replace(/[\x00-\x1f\x7f]/g, ' ');
      // Orca probes pre-1.0 Qwen via ACP session/new. Without modelProviders
      // the session only sees OPENAI_MODEL. Keep settings and credentials separate.
      qwenDefaults = path.join(AGENTS_DIR, 'qwen-defaults.json');
      const openai = [...new Set(ids)].map(id => ({
        id, name: `[${label}] ${id}`, baseUrl: env.OPENAI_BASE_URL, envKey: 'OPENAI_API_KEY',
        wireApi: entry.relayProtocol === PROTOCOL_OPENAI_RESPONSES ? 'responses' : 'chat-completions',
      }));
      atomicWrite(qwenDefaults, JSON.stringify({ modelProviders: { openai } }), 0o600);
      qwenList = path.join(AGENTS_DIR, 'qwen-models.txt');
      atomicWrite(qwenList, ids.map(id => `[${label}] ${id} (${id})\n`).join(''), 0o600);
    }
  }
  return writeShim(agent, shimEntry, BIN_DIR, AGENTS_DIR, { extraNodeDirs, emptyCatalog, qwenList, qwenDefaults });
}

function refreshAgentShims(skipped = [], allowed = null) {
  const runtimeNodeDirs = collectRuntimeNodeDirs({ refresh: true });
  for (const agent of REGISTRY) {
    if (allowed && !allowed.has(agent.id)) continue;
    if (skipped.some(s => s.agent === agent.id)) continue;
    const entry = cfg.agents?.[agent.id];
    if (!entry || !entry.path || entry.enabled === false) continue;
    if (!isManagedPath(MANAGED_AGENTS_DIR, entry.path)) continue;
    try { writeAgentShim(agent, entry, { extraNodeDirs: runtimeNodeDirs }); } catch {}
  }
}

function collectDesiredEnvKeys(entries, includeOpenAiPrimary = false) {
  const desired = {};
  for (const e of entries) {
    if (e.relay.apiKey) desired[e.apiKeyEnv] = e.relay.apiKey;
    if (includeOpenAiPrimary && e.isPrimary && e.relay.apiKey) {
      desired.OPENAI_API_KEY = e.relay.apiKey;
    }
  }
  return desired;
}

function applyRelaysToDsh(entry, entries) {
  const desiredKeys = collectDesiredEnvKeys(entries, false);
  const patchYaml = buildDshPatchYaml(entries);
  for (const dshHome of dshHomesForEntry(entry, { create: true })) {
    for (const profile of ['acp', 'headless', 'tui']) {
      const dir = path.join(dshHome, 'profiles', profile);
      const patchFile = path.join(dir, 'cordis.patch.yml');
      if (!isRegularFileOrMissing(patchFile)) {
        appendLog(`[console] 跳过非普通文件 DSH patch 路径：${patchFile}`);
        continue;
      }
      atomicWrite(patchFile, patchYaml, 0o644);
    }
    writeDshCredentialsMulti(dshHome, desiredKeys);
  }
  // headless 等 profile 会禁用 credentials 服务，直接从启动环境读取同名变量
  const nextEnv = cleanStaleRelayEnv(entry.env || {}, new Set(Object.keys(desiredKeys)));
  Object.assign(nextEnv, desiredKeys);
  entry.env = nextEnv;
  writeAgentShim(AGENT_BY_ID.dsh, entry);
}

function applyRelaysToCodex(entry, entries, primary) {
  const catalogFile = path.join(AGENTS_DIR, 'codex-models.json');
  const catalog = buildCodexCatalog(primary);
  if (!catalog.models.length) throw new Error('中转站没有可用模型');
  const generated = buildCodexConfigToml(entries, catalogFile);
  const agentDir = codexAgentConfigDir(entry, { create: true });
  const sysDir = codexSystemConfigDir({ create: true });
  if (!agentDir || !sysDir) throw new Error('Codex 配置目录不可用');
  const agentFile = path.join(agentDir, 'config.toml');
  const homeFile = path.join(sysDir, 'config.toml');
  const home = relayFileSnapshot(homeFile);
  const existing = home.data?.toString('utf8') || '';
  const merged = mergeCodexHomeConfig(existing, generated);
  const writes = [];
  function stage(file, content, mode, snapshot = relayFileSnapshot(file)) {
    writes.push({ file, content, mode, restore: snapshot.restore });
  }
  stage(catalogFile, JSON.stringify(catalog), 0o600);
  if (agentFile !== homeFile) {
    const previous = relayFileSnapshot(agentFile);
    // The isolated file is generated in full, but reject damaged markers here too.
    if (previous.data) mergeCodexHomeConfig(previous.data.toString('utf8'), generated);
    stage(agentFile, generated, 0o644, previous);
  }
  if (existing && existing !== merged) stage(homeFile + '.bak', existing, 0o600);
  stage(homeFile, merged, 0o600, home);
  const shim = relayFileSnapshot(shimPath(BIN_DIR, AGENT_BY_ID.codex));
  const desiredKeys = collectDesiredEnvKeys(entries, true);
  const activeKeySet = new Set(Object.keys(desiredKeys));
  let nextEnv = buildGenericRelayEnv(primary.relay, cleanStaleRelayEnv(entry.env || {}, activeKeySet), primary.protocol, primary.modelId);
  Object.assign(nextEnv, desiredKeys);
  // Codex 只需 OpenAI/多站 Key 与代理，清理无关的 Anthropic 变量
  delete nextEnv.ANTHROPIC_BASE_URL;
  delete nextEnv.ANTHROPIC_API_KEY;
  delete nextEnv.ANTHROPIC_AUTH_TOKEN;
  delete nextEnv.ANTHROPIC_MODEL;
  entry.env = nextEnv;
  const undo = [];
  function rollback() {
    let failed = false;
    for (const restore of undo.reverse()) {
      try { restore(); } catch { failed = true; }
    }
    if (failed) throw new Error('Codex 配置回滚失败，请检查磁盘和权限');
  }
  try {
    for (const { file, content, mode, restore } of writes) {
      atomicWrite(file, content, mode);
      undo.push(restore);
    }
    writeAgentShim(AGENT_BY_ID.codex, entry);
    undo.push(shim.restore);
  } catch (e) {
    rollback();
    throw e;
  }
  return rollback;
}

function applyRelaysToOpencode(agent, entry, entries, primary) {
  const obj = buildOpencodeConfigObj(entries, agent.id);
  for (const dir of opencodeConfigDirs(agent, entry, { create: true })) {
    writeOpencodeRelayDir(dir, obj);
  }
  const desiredKeys = collectDesiredEnvKeys(entries, false);
  const activeKeySet = new Set(Object.keys(desiredKeys));
  // Generic API variables activate built-in providers with the relay key.
  const nextEnv = agent.id === 'opencode'
    ? stripRelayManagedEnv(entry.env)
    : buildGenericRelayEnv(primary.relay, cleanStaleRelayEnv(entry.env || {}, activeKeySet), primary.protocol, primary.modelId);
  if (agent.id === 'opencode') applyProxyEnv(nextEnv, primary.relay.proxy);
  Object.assign(nextEnv, desiredKeys);
  entry.env = nextEnv;
  writeAgentShim(agent, entry);
}

function applyRelaysToCodebuddy(entry, entries, primary) {
  entry.env = buildCodebuddyRelayEnv(primary.relay, entry.env || {}, primary.modelId);
  writeAgentShim(AGENT_BY_ID.codebuddy, entry);
}

function applyRelaysToPi(entry, entries, primary) {
  writePiRelayConfig(entry, primary.relay, primary.modelId, primary.protocol);
  entry.env = buildPiRelayEnv(primary.relay, entry.env || {});
  writeAgentShim(AGENT_BY_ID.pi, entry);
}

function applyRelaysToGemini(entry, entries, primary) {
  writeGeminiRelayConfig(entry, primary);
  entry.env = buildGeminiRelayEnv(primary.relay, entry.env || {}, primary.modelId);
  writeAgentShim(AGENT_BY_ID.gemini, entry);
}

let relayApplyQueue = Promise.resolve();
function withRelayApplyLock(fn) {
  const run = relayApplyQueue.then(fn, fn);
  relayApplyQueue = run.then(() => {}, () => {});
  return run;
}

async function applyRelaysToAgents(opts = {}) {
  return withRelayApplyLock(() => applyRelaysToAgentsInner(opts));
}

// Freshness marker for the public preview, not an authorization token. No keys or Agent env.
function batchRevision() {
  const agents = REGISTRY.map(({ id }) => {
    const a = cfg.agents?.[id] || {};
    return [id, a.path, a.enabled, a.authMode, a.relayId, a.relayModel, a.relayProtocol,
      a.relayModelOverride, a.relayProtocolOverride, a.relayAppliedAt];
  });
  const sites = (cfg.relays || []).map(r => [r.id, r.name, r.protocol, r.model, r.updatedAt]);
  return crypto.createHash('sha256').update(JSON.stringify([cfg.defaultRelayId, sites, agents])).digest('hex');
}

// Use exactly the existing eligibility and protocol/model selection both before and after creation.
function* relaySelections({ targetRelayId, onlyAgentId, protocolOverride, modelOverride, onlyBoundToId }, relays) {
  const targets = onlyAgentId ? REGISTRY.filter((a) => a.id === onlyAgentId) : REGISTRY;

  for (const agent of targets) {
    const original = cfg.agents?.[agent.id];
    const entry = { ...original };
    if (!entry || !entry.path || entry.enabled === false) continue;
    if (!isManagedPath(MANAGED_AGENTS_DIR, entry.path)) continue;
    if (onlyBoundToId && entry.relayId !== onlyBoundToId) continue;
    // 显式设置为原生账号的 Agent 不参与自动批量套用中转站；只有手动指定应用时才切换为 relay 模式。
    if (!onlyAgentId && entry.authMode === 'native') continue;
    // Explicit relay mode with no binding is also the pre-upgrade Gemini
    // unbound state. A newly adopted CLI has no saved authMode yet.
    if (agent.id === 'gemini' && entry.authMode === 'relay' && !entry.relayId && !targetRelayId) continue;
    const primaryRelayId = targetRelayId || entry.relayId || cfg.defaultRelayId || relays[0]?.id || '';
    const explicit = onlyAgentId && targetRelayId;
    const sameSource = entry.relayId === primaryRelayId;
    const selectedModel = explicit && modelOverride !== undefined ? modelOverride : (sameSource ? entry.relayModelOverride || '' : '');
    const selectedProtocol = explicit && protocolOverride ? protocolOverride : (sameSource ? entry.relayProtocolOverride || '' : '');
    const selection = selectCompatibleRelays(agent, relays, primaryRelayId, selectedProtocol, selectedModel);
    yield { agent, entry, selectedModel, selectedProtocol, selection };
  }
}

function confirmedCreationTargets(entry, preview) {
  if (preview?.revision !== batchRevision() || !Array.isArray(preview.targets) ||
      !preview.targets.length || preview.targets.length > REGISTRY.length) return null;
  const expected = new Map();
  for (const { agent, selection } of relaySelections({ targetRelayId: entry.id }, [...cfg.relays, entry])) {
    if (selection.primary) expected.set(agent.id, selection.primary);
  }
  if (expected.size !== preview.targets.length) return null;
  const confirmed = new Map();
  for (const target of preview.targets) {
    const primary = expected.get(target?.agent);
    if (!primary || confirmed.has(target.agent) || primary.relay.id !== entry.id ||
        target.model !== primary.modelId || target.protocol !== primary.protocol) return null;
    confirmed.set(target.agent, primary);
  }
  return confirmed;
}

async function applyRelaysToAgentsInner(opts = {}) {
  const applied = [];
  const skipped = [];
  const effectiveProtocols = {};
  const syncedProviders = {};
  const pending = {};
  const undoFiles = [];
  const { confirmed } = opts;
  for (const { agent, entry, selectedModel, selectedProtocol, selection } of relaySelections(opts, cfg.relays || [])) {
    if (confirmed) {
      const target = confirmed.get(agent.id);
      if (!target || selection.primary?.relay.id !== opts.targetRelayId ||
          selection.primary.modelId !== target.modelId || selection.primary.protocol !== target.protocol) continue;
    }
    if (!selection.primary) {
      skipped.push({ agent: agent.id, reason: selection.skippedReason || '无兼容中转站' });
      continue;
    }
    const { primary, entries } = selection;
    try {
      entry.authMode = 'relay';
      let providerCount = entries.length;
      if (agent.relayAdapter === 'claude') {
        entry.env = buildClaudeRelayEnv(primary.relay, entry.env || {}, primary.modelId);
        entry.homeMode = 'isolated';
        const shim = relayFileSnapshot(shimPath(BIN_DIR, agent));
        const restoreOptions = syncClaudeModelOptions(primary);
        try { writeAgentShim(agent, entry); }
        catch (err) { restoreOptions(); throw err; }
        undoFiles.push(restoreOptions, shim.restore);
      } else if (agent.relayAdapter === 'dsh') {
        applyRelaysToDsh(entry, entries);
      } else if (agent.relayAdapter === 'codex') {
        undoFiles.push(applyRelaysToCodex(entry, entries, primary));
      } else if (agent.relayAdapter === 'opencode') {
        applyRelaysToOpencode(agent, entry, entries, primary);
      } else if (agent.relayAdapter === 'codebuddy') {
        applyRelaysToCodebuddy(entry, entries, primary);
      } else if (agent.relayAdapter === 'pi') {
        applyRelaysToPi(entry, entries, primary);
      } else if (agent.relayAdapter === 'gemini') {
        applyRelaysToGemini(entry, entries, primary);
      } else {
        entry.env = buildGenericRelayEnv(primary.relay, entry.env || {}, primary.protocol, primary.modelId);
        writeAgentShim(agent, entry);
      }
      entry.relayModelOverride = selectedModel;
      if (selectedProtocol && selectedProtocol !== 'auto') entry.relayProtocolOverride = selectedProtocol;
      else delete entry.relayProtocolOverride;
      entry.relayId = primary.relay.id;
      entry.relayProtocol = primary.protocol;
      entry.relayModel = primary.modelId;
      entry.relayAppliedAt = new Date().toISOString();
      pending[agent.id] = entry;
      applied.push(agent.id);
      effectiveProtocols[agent.id] = primary.protocol;
      syncedProviders[agent.id] = providerCount;
    } catch (e) {
      skipped.push({ agent: agent.id, reason: String(e.message || e) });
      appendLog(`[console] 应用中转站到 ${agent.id} 失败：${e.message || e}`);
    }
  }
  if (applied.length) {
    try {
      saveSettings({ ...cfg, agents: { ...cfg.agents, ...pending } });
    } catch (e) {
      // Only Codex and Claude files have synchronous undo records.
      let failed = false;
      for (const restore of undoFiles.reverse()) {
        try { restore(); } catch { failed = true; }
      }
      if (failed) throw new Error('中转配置回滚失败，请检查磁盘和权限');
      throw e;
    }
    Object.assign(cfg.agents, pending);
    if (!confirmed) { try { ensureGhShim(); } catch {} }
    try { refreshAgentShims(skipped, confirmed ? new Set(applied) : null); } catch {}
  }
  if (applied.includes('claude')) {
    try { clearLegacyClaudeCache(); }
    catch { appendLog('[console] Claude 旧发现缓存清理失败'); }
  }
  if (applied.some((id) => ['claude', 'dsh', 'codex', 'opencode', 'kilo', 'codebuddy', 'pi', 'gemini', 'qwen'].includes(id))) {
    clearOrcaModelCache();
  }
  return { applied, skipped, effectiveProtocols, syncedProviders };
}

function formatApplyMessage(res, prefix = '已应用') {
  const label = (id) => (AGENT_BY_ID[id]?.label || id);
  const parts = [];
  if (res.applied.length) {
    parts.push(`${prefix}：${res.applied.map((id) => {
      const cnt = res.syncedProviders?.[id] || 1;
      const proto = res.effectiveProtocols?.[id];
      const extras = [];
      if (proto) extras.push(proto);
      if (cnt > 1) extras.push(`${cnt} 个 provider`);
      return extras.length ? `${label(id)}（${extras.join('，')}）` : label(id);
    }).join('、')}`);
  } else {
    parts.push(`${prefix}：（暂无可应用的 Agent）`);
  }
  if (res.skipped?.length) {
    parts.push(`已跳过：${res.skipped.map((s) => `${label(s.agent)}（${s.reason}）`).join('、')}`);
  }
  return parts.join('；');
}

function authInHome(agent, home) {
  for (const rel of agent.authFiles || []) {
    if (['codebuddy', 'antigravity'].includes(agent.id)) {
      // These credential formats are private. Inspect metadata only.
      try {
        const file = path.join(home, rel);
        const stat = fs.lstatSync(file);
        if (stat.isFile() && stat.size > 0 && isPathInsideOrEqual(fs.realpathSync(home), fs.realpathSync(file))) {
          return { ok: true, file: rel };
        }
      } catch {}
      continue;
    }
    if (hasValidAuthFile(path.join(home, rel))) return { ok: true, file: rel };
  }
  return { ok: false };
}

async function autoAdopt(force = false) {
  const det = await getDetection(force);
  const changes = [];
  for (const { agent, candidates } of det) {
    const cur = cfg.agents[agent.id];
    if (cur && cur.enabled === false) continue;
    if (cur && cur.path && isManagedPath(MANAGED_AGENTS_DIR, cur.path) && isExecutable(cur.path)) {
      if (!fs.existsSync(shimPath(BIN_DIR, agent))) writeAgentShim(agent, cur);
      continue;
    }
    const best = candidates.find((c) => c.source === 'managed' && c.runnable && isManagedPath(MANAGED_AGENTS_DIR, c.path));
    if (!best) {
      if (cur && (!cur.path || !isManagedPath(MANAGED_AGENTS_DIR, cur.path))) {
        removeShim(agent, BIN_DIR);
      }
      continue;
    }
    const entry = {
      ...(cur || {}),
      path: best.path,
      enabled: true,
      source: 'managed',
      homeMode: 'isolated',
      env: cur?.env || {},
    };
    delete entry.reuseHome;
    delete entry.legacyExternal;
    delete entry.legacyExternalPath;
    cfg.agents[agent.id] = entry;
    writeAgentShim(agent, entry);
    changes.push({ agent: agent.id, label: agent.label, path: best.path, version: best.version, imported: false });
  }
  if (changes.length) {
    saveSettings(cfg);
    appendLog(`[console] 托管接入 agents：${changes.map((c) => `${c.agent}(${c.path})`).join(', ')}`);
  }
  const hasReadyRelay = (cfg.relays || []).some((r) => r.baseUrl && r.apiKey && (r.model || (Array.isArray(r.models) && r.models.length)));
  if (hasReadyRelay) {
    try {
      const res = await applyRelaysToAgents();
      if (res.applied.length) appendLog(`[console] 已套用中转站到：${res.applied.join(', ')}`);
      if (res.skipped.length) appendLog(`[console] 跳过不兼容中转站 Agent：${res.skipped.map((s) => `${s.agent}(${s.reason})`).join(', ')}`);
    } catch (e) { appendLog(`[console] 套用中转站失败：${e.message || e}`); }
  } else if (cfg.agents?.claude?.enabled !== false && cfg.agents?.claude?.path && isManagedPath(MANAGED_AGENTS_DIR, cfg.agents.claude.path) && cfg.agents?.claude?.env?.ANTHROPIC_BASE_URL) {
    const warmed = await warmUpClaude();
    appendLog(`[console] Claude 网关模型预热${warmed ? '完成' : '未完成'}`);
  }
  return changes;
}

function maskEnvForPublic(env) {
  const masked = {};
  const maskedKeys = [];
  for (const [k, v] of Object.entries(env || {})) {
    if (v !== undefined && v !== null && String(v) !== '' && SENSITIVE_ENV_RE.test(k)) {
      masked[k] = ENV_MASK_SENTINEL;
      maskedKeys.push(k);
    } else if (PROXY_ENV_NAME_RE.test(k) && typeof v === 'string' && v.trim()) {
      masked[k] = maskProxyUrl(v);
    } else {
      masked[k] = v;
    }
  }
  return { env: masked, maskedEnvKeys: maskedKeys };
}

// Orca 1.4.327 may publish Grok separately from our npm installation.
// Inspect only fixed metadata under this profile. Do not execute, register or remove it.
function grokProfileEvidence() {
  const parent = path.join(PROFILE_DIR, 'agent-runtimes');
  const root = path.join(parent, 'grok');
  try {
    for (const dir of [PROFILE_DIR, parent, root]) {
      if (!fs.lstatSync(dir).isDirectory()) return 'unknown';
    }
    let evidence = 'none';
    for (const item of fs.readdirSync(root, { withFileTypes: true })) {
      if (!item.isDirectory() || item.name.startsWith('.')) continue;
      const folder = path.join(root, item.name);
      const bin = path.join(folder, 'bin');
      const exe = path.join(bin, 'grok');
      const receipt = fs.lstatSync(path.join(folder, '.install-complete.json'), { throwIfNoEntry: false })?.isFile();
      const executable = fs.lstatSync(bin, { throwIfNoEntry: false })?.isDirectory()
        && fs.lstatSync(exe, { throwIfNoEntry: false })?.isFile() && isExecutable(exe);
      if (receipt && executable) return 'receipt-and-executable';
      if (receipt || executable) evidence = 'partial';
    }
    return evidence;
  } catch (e) { return e.code === 'ENOENT' ? 'none' : 'unknown'; }
}

function agentPublicView(agent, detEntry, runtime = null) {
  const entry = cfg.agents[agent.id] || {};
  const authMode = effectiveAgentAuthMode(entry);
  const home = agentHome(AGENTS_DIR, agent.id);
  const isolatedAuth = authInHome(agent, home);
  const configuredAuth = authInHome(agent, authMode === 'native' ? HOME_DIR : home);
  const status = nativeAuthStatusCache.get(agent.id);
  const verified = status && Date.now() - status.at < NATIVE_STATUS_TTL && status.data.available
    ? status.data.loggedIn : null;
  const rawEnv = entry.env || {};
  const { env, maskedEnvKeys } = maskEnvForPublic(rawEnv);
  // 基于脱敏前的原始 env 及已生成的配置文件判断是否已套用中转站模板
  let relayApplied = authMode === 'relay' && (hasRelayEnv(rawEnv) || !!entry.relayAppliedAt || !!entry.relayId);
  let diskMeta = null;
  if (agent.id === 'dsh') {
    for (const h of dshHomesForEntry(entry)) {
      try {
        const meta = parseRelayMetaFromText(fs.readFileSync(path.join(h, 'profiles', 'acp', 'cordis.patch.yml'), 'utf8'));
        if (meta) { relayApplied = true; diskMeta = meta; break; }
      } catch {}
    }
  }
  if (agent.id === 'codex') {
    try {
      const meta = parseRelayMetaFromText(fs.readFileSync(path.join(agentConfigHome(entry, 'codex'), '.codex', 'config.toml'), 'utf8'));
      if (meta) { relayApplied = true; diskMeta = meta; }
    } catch {}
  }
  if (agent.relayAdapter === 'opencode') {
    try {
      const txt = fs.readFileSync(path.join(agentConfigHome(entry, agent.id), '.config', agent.id, agent.id + '.json'), 'utf8');
      if (txt.includes('orca-gateway')) {
        relayApplied = true;
        try {
          const parsed = JSON.parse(txt);
          const count = Object.keys(parsed.provider || {}).filter((k) => k === 'orca-gateway' || k.startsWith('orca-relay-')).length;
          diskMeta = { relayId: '', protocol: '', providersCount: count || 1 };
        } catch {}
      }
    } catch {}
  }
  if (authMode === 'native') { relayApplied = false; diskMeta = null; }
  const boundRelayId = authMode === 'native' ? '' : (entry.relayId || diskMeta?.relayId || '');
  const boundRelay = boundRelayId ? getRelayById(boundRelayId) : null;
  const relayAutoProtocols = Object.fromEntries(cfg.relays.map(r => [r.id, resolveAgentProtocol(agent, r).protocol]));
  const installerView = installer.buildAgentInstallerView({
    agentId: agent.id,
    configuredPath: entry.path || '',
    candidates: detEntry.candidates,
    runtime,
  });
  return {
    id: agent.id,
    label: agent.label,
    cmd: agent.cmd,
    authMode,
    nativeAuthSupported: NATIVE_AUTH_AGENTS.has(agent.id),
    ...(agent.id === 'antigravity' && {
      nativeHome: HOME_DIR,
      nativeCommand: authMode === 'native' && entry.enabled !== false && entry.path && fs.existsSync(shimPath(BIN_DIR, agent))
        ? `HOME=${shQuote(HOME_DIR)} ${shQuote(shimPath(BIN_DIR, agent))} login` : '',
    }),
    nativeLoginHint: NATIVE_AUTH_AGENTS.has(agent.id) ? '' : (NATIVE_LOGIN_HINTS[agent.id] || NATIVE_LOGIN_HINT_DEFAULT),
    relayApplied,
    relayId: boundRelayId,
    relayName: boundRelay?.name || (boundRelayId || ''),
    relayProtocol: entry.relayProtocol || diskMeta?.protocol || '',
    relayModel: entry.relayModel || '',
    relayModelOverride: entry.relayModelOverride || '',
    // Batch apply uses saved flags, not effective auth, inferred disk bindings or an unsaved UI draft.
    batch: {
      managed: !!entry.path && isManagedPath(MANAGED_AGENTS_DIR, entry.path),
      native: entry.authMode === 'native',
      relayId: entry.relayId || '',
      refresh: ['dsh', 'codex', 'opencode', 'kilo'].includes(agent.id) && authMode !== 'native' && !!entry.relayAppliedAt,
    },
    // The drawer previews the same auto resolution used by apply and model tests.
    relayAutoProtocols,
    compatibleRelayIds: cfg.relays.filter(r => r.baseUrl && r.apiKey && (agent.id === 'gemini'
      ? selectCompatibleRelays(agent, [r], r.id, PROTOCOL_GEMINI).primary
      : relayAutoProtocols[r.id])).map(r => r.id),
    relayProvidersCount: diskMeta?.providersCount || (relayApplied ? 1 : 0),
    supportedProtocols: agent.protocols || [PROTOCOL_OPENAI_CHAT],
    defaultProtocol: agent.defaultProtocol || PROTOCOL_OPENAI_CHAT,
    multiProvider: !!agent.multiProvider,
    configured: {
      enabled: entry.enabled !== false,
      path: entry.path || '',
      env,
      maskedEnvKeys,
      homeMode: 'isolated',
      source: entry.source || '',
      legacyExternal: !!entry.legacyExternal,
      legacyExternalPath: entry.legacyExternalPath || '',
      relayProtocolOverride: entry.relayProtocolOverride || '',
    },
    candidates: detEntry.candidates,
    wrapper: shimPath(BIN_DIR, agent),
    wrapperExists: fs.existsSync(shimPath(BIN_DIR, agent)),
    home,
    isolatedAuth,
    // A nonempty auth/config file is not evidence of an official account.
    loggedIn: NATIVE_AUTH_AGENTS.has(agent.id) ? verified
      : ['dsh', 'opencode', 'gemini', 'codebuddy', 'antigravity'].includes(agent.id) ? null : configuredAuth.ok,
    authFile: configuredAuth.file || '',
    ...(agent.id === 'grok' ? { grokProfileEvidence: grokProfileEvidence() } : {}),
    installer: installerView,
  };
}

// ---------- HTTP 基础 ----------
function send(res, code, body, type = 'application/json', extraHeaders = {}) {
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  };
  let payload;
  if (type === 'application/json') {
    payload = JSON.stringify(body);
    headers['Content-Type'] = 'application/json; charset=utf-8';
  } else {
    payload = body;
    headers['Content-Type'] = type.startsWith('image/') ? type : `${type}; charset=utf-8`;
  }
  res.writeHead(code, headers);
  res.end(payload);
}

const MAX_BODY_DEFAULT = 65536;
const MAX_BODY_RELAY = 2 * 1024 * 1024;

function readBody(req, maxBytes = MAX_BODY_DEFAULT) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    let aborted = false;
    const timer = setTimeout(() => {
      if (aborted) return;
      aborted = true;
      try { req.pause(); } catch {}
      resolve({ __error: 'READ_TIMEOUT' });
    }, 10000);
    timer.unref?.();
    const done = (v) => { clearTimeout(timer); resolve(v); };
    let oversized = false;
    req.on('data', (c) => {
      if (aborted) return;
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      total += buf.length;
      if (total > maxBytes) {
        // 丢弃式 drain 到请求结束再回 413，避免中途断连接让客户端 EPIPE；
        // 超过硬上限（8MB）直接断开，防无限灌入
        oversized = true;
        chunks.length = 0;
        if (total > 8 * 1024 * 1024) {
          aborted = true;
          try { req.destroy(); } catch {}
          done({ __error: 'TOO_LARGE' });
        }
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (aborted) return;
      if (oversized) return done({ __error: 'TOO_LARGE' });
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return done({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return done({ __error: 'INVALID_JSON' });
        done(parsed);
      } catch {
        done({ __error: 'INVALID_JSON' });
      }
    });
    req.on('error', () => { if (!aborted) done({ __error: 'READ_ERROR' }); });
  });
}

async function readJsonBody(req, res, maxBytes = MAX_BODY_DEFAULT) {
  const rawCt = String(req.headers['content-type'] || '').trim();
  if (rawCt) {
    const mediaType = rawCt.split(';')[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
      send(res, 415, { ok: false, msg: 'Content-Type 必须为 application/json' });
      return null;
    }
  }
  const b = await readBody(req, maxBytes);
  if (b && b.__error === 'TOO_LARGE') {
    send(res, 413, { ok: false, msg: '请求体过大' });
    return null;
  }
  if (b && b.__error) {
    send(res, 400, { ok: false, msg: b.__error === 'READ_TIMEOUT' ? '请求体读取超时' : '请求体不是合法 JSON' });
    if (b.__error === 'READ_TIMEOUT') res.once('finish', () => { try { req.destroy(); } catch {} });
    return null;
  }
  return b;
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      const k = part.slice(0, i).trim();
      const rawVal = part.slice(i + 1).trim();
      try { out[k] = decodeURIComponent(rawVal); } catch { out[k] = rawVal; }
    }
  }
  return out;
}

function isSameOrigin(req) {
  // 控制台前端统一携带的自定义请求头：跨站表单无法设置，跨站 fetch 会先触发 CORS 预检（本服务不返回允许头）。
  // fnOS 统一网关 / 手机 App WebView 下 Origin 与 Host 可能不一致，因此以该头作为同源凭据。
  if (req.headers['x-orca-console'] === '1') return true;
  const sfs = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (sfs && sfs !== 'same-origin' && sfs !== 'none') return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      const o = new URL(origin);
      const host = String(req.headers.host || '').split(',')[0].trim();
      if (host && o.host !== host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

const STATIC_FILES = {
  '/': ['index.html', 'text/html'],
  '/index.html': ['index.html', 'text/html'],
  '/trim-sdk.js': ['trim-sdk.js', 'text/javascript'],
  '/shared-picker.js': ['shared-picker.js', 'text/javascript'],
  '/shared-callback.html': ['shared-callback.html', 'text/html'],
  '/auth-ux.js': ['auth-ux.js', 'text/javascript'],
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
  '/agents.png': ['agents.png', 'image/png'],
  '/icon.png': ['icon.png', 'image/png'],
  '/favicon.ico': ['icon.png', 'image/png'],
};

function staticFile(name) {
  try { return fs.readFileSync(path.join(PUBLIC_DIR, name)); } catch { return null; }
}

const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'";

// 登录失败退避与并发限制（防暴力破解与 PBKDF2 阻塞）
const MAX_ACTIVE_LOGINS = 4;
let activeLoginChecks = 0;
const loginFailures = new Map(); // ip -> { count, lockedUntil }

function clientIp(req) {
  return String(req.socket?.remoteAddress || 'unknown');
}

function checkLoginLock(ip) {
  const rec = loginFailures.get(ip);
  if (!rec) return 0;
  const now = Date.now();
  if (rec.lockedUntil && rec.lockedUntil > now) return Math.ceil((rec.lockedUntil - now) / 1000);
  if (rec.lockedUntil && rec.lockedUntil <= now) loginFailures.delete(ip);
  return 0;
}

function recordLoginFailure(ip) {
  if (loginFailures.size > 1000) {
    const now = Date.now();
    for (const [k, v] of loginFailures) {
      if (!v.lockedUntil || v.lockedUntil <= now) loginFailures.delete(k);
    }
  }
  const prev = loginFailures.get(ip) || { count: 0, lockedUntil: 0 };
  const count = prev.count + 1;
  let lockedUntil = 0;
  if (count >= 5) {
    const lockMs = Math.min(300000, 2000 * (2 ** Math.min(count - 5, 7)));
    lockedUntil = Date.now() + lockMs;
  }
  loginFailures.set(ip, { count, lockedUntil });
}

// ---------- 主处理器 ----------
async function handle(req, res, { gateway }) {
  let u;
  try {
    u = new URL(req.url || '/', 'http://localhost');
  } catch {
    return send(res, 400, { ok: false, msg: '非法请求 URL' });
  }
  let pathname = u.pathname;
  if (pathname === GW_PREFIX) pathname = '/';
  else if (pathname.startsWith(GW_PREFIX + '/')) pathname = pathname.slice(GW_PREFIX.length);

  const cookies = parseCookies(req);
  if (gateway) web?.observeIdentity(req);
  const isAdminHeader = gateway ? req.headers['x-trim-isadmin'] === 'true' : false;
  const sessionOk = gateway ? false : verifySession(cookies.orca_console_session);
  const authed = gateway ? isAdminHeader : sessionOk;

  try {
    // 静态资源
    if (req.method === 'GET' && STATIC_FILES[pathname]) {
      const [file, type] = STATIC_FILES[pathname];
      let data = staticFile(file);
      if (!data) return send(res, 404, 'not found', 'text/plain');
      if (file === 'index.html') data = Buffer.from(data.toString('utf8').replaceAll('__BASE__', gateway ? GW_PREFIX : ''));
      return send(res, 200, data, type, { 'Content-Security-Policy': CSP, 'Cache-Control': 'no-cache' });
    }

    // 登录相关（仅 TCP 直连入口；网关侧管理员已由 fnOS 鉴权，非管理员不得在此猜密码）
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      if (gateway) return send(res, 403, { ok: false, msg: '登录仅限 TCP 直连入口' });
      if (!cfg.access.tcpEnabled) return send(res, 403, { ok: false, msg: 'TCP 直连未开启' });
      if (!isSameOrigin(req)) return send(res, 403, { ok: false, msg: '跨站请求被拒绝' });
      const loginCt = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (loginCt !== 'application/json') return send(res, 415, { ok: false, msg: 'Content-Type 必须为 application/json' });
      const ip = clientIp(req);
      const waitSec = checkLoginLock(ip);
      if (waitSec > 0) {
        return send(res, 429, { ok: false, msg: `尝试过于频繁，请 ${waitSec} 秒后重试` }, 'application/json', { 'Retry-After': String(waitSec) });
      }
      if (activeLoginChecks >= MAX_ACTIVE_LOGINS) {
        return send(res, 429, { ok: false, msg: '登录请求繁忙，请稍后重试' });
      }
      // 先占并发槽再读 body：held-body 连接也计入上限，无法整批绕过锁定/并发限制
      activeLoginChecks++;
      try {
        const b = await readJsonBody(req, res);
        if (!b) return;
        const waitSec2 = checkLoginLock(ip);
        if (waitSec2 > 0) {
          return send(res, 429, { ok: false, msg: `尝试过于频繁，请 ${waitSec2} 秒后重试` }, 'application/json', { 'Retry-After': String(waitSec2) });
        }
        if (!cfg.access.passwordHash) return send(res, 400, { ok: false, msg: '尚未设置访问密码（请先在飞牛桌面入口里开启 TCP 访问并设置密码）' });
        const ok = await verifyPasswordAsync(b.password, cfg.access.passwordHash);
        if (!ok) {
          recordLoginFailure(ip);
          return send(res, 401, { ok: false, msg: '密码错误' });
        }
        loginFailures.delete(ip);
        const token = createSession(cfg.access.sessionHours);
        const maxAge = Math.floor(cfg.access.sessionHours * 3600);
        return send(res, 200, { ok: true }, 'application/json', {
          'Set-Cookie': `orca_console_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`,
        });
      } finally {
        activeLoginChecks--;
      }
    }
    if (pathname === '/api/auth/logout' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      if (b.all === true) {
        if (!authed) return send(res, 401, { ok: false, msg: '请先登录' });
        if (!isSameOrigin(req)) return send(res, 403, { ok: false, msg: '跨站请求被拒绝' });
        revokeSessions();
      } else {
        if (!isSameOrigin(req)) return send(res, 403, { ok: false, msg: '跨站请求被拒绝' });
        revokeSession(cookies.orca_console_session);
      }
      return send(res, 200, { ok: true }, 'application/json', {
        'Set-Cookie': 'orca_console_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0',
      });
    }
    if (pathname === '/api/auth/me' && req.method === 'GET') {
      return send(res, 200, { authed, gateway, needsPassword: !cfg.access.passwordHash });
    }

    if (!authed) {
      if (gateway) return send(res, 403, { ok: false, msg: '需要管理员身份' });
      return send(res, 401, { ok: false, code: 'UNAUTHENTICATED', msg: '请先登录' });
    }

    // 统一 CSRF 同源校验：所有已鉴权的写请求（含网关与 TCP 模式）均拒绝跨站来源
    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS' && !isSameOrigin(req)) {
      return send(res, 403, { ok: false, msg: '跨站请求被拒绝' });
    }

    if (pathname === '/api/web-workspace/settings' && req.method === 'POST') {
      if (!gateway || !ownership.allowed(req)) return send(res, 403, { msg: '需要已绑定的飞牛管理员。' });
      const body = await readJsonBody(req, res, 1024);
      if (!body) return;
      if (body.enabled && (!webRenderer || updateState.running || restartPromise || workspaceBusy))
        return send(res, 409, { msg: '请检查网页资源或等待维护结束。' });
      try {
        if (!ownership.save(req, body)) return send(res, 403, { msg: '请使用首次启用时的 HTTPS 地址和管理员账号。' });
      } catch {
        return send(res, 500, { msg: '保存网页设置失败，请检查应用数据目录。' });
      }
      web?.reset();
      web = configuredWorkspace();
      return send(res, 200, { ok: true, enabled: !!web }, 'application/json',
        { 'Set-Cookie': expireWorkspaceCookie, 'Cache-Control': 'no-store' });
    }
    if (pathname === '/api/web-workspace/resume' && req.method === 'POST') {
      const route = gateway && web?.resume(req);
      if (!route) return send(res, 403, { msg: '请切回原浏览器的工作区标签，或确认后重新配对。' });
      return send(res, 200, { route }, 'application/json', { 'Cache-Control': 'no-store' });
    }
    if (pathname === '/api/web-workspace/close' && req.method === 'POST') {
      if (!gateway || !web?.ownerAction(req)) return send(res, 403, { msg: '需要机主身份。' });
      web.reset();
      return send(res, 200, { ok: true, workspaceClosed: true }, 'application/json', {
        'Set-Cookie': expireWorkspaceCookie, 'Cache-Control': 'no-store',
      });
    }
    if (pathname === '/api/web-workspace' && req.method === 'POST') {
      if (!gateway || !web) return send(res, 403, { msg: '工作区仅限已启用的飞牛安全入口。' });
      const result = await web.launch(req);
      if (result.code !== 200) return send(res, result.code, {
        msg: result.stale ? '网页会话已变化，请刷新状态后再操作。'
          : result.code === 403 ? '请使用机主账号从指定的 HTTPS 入口打开。'
          : '暂时无法配对，请确认服务已启动、版本匹配且没有其他配对正在进行。',
      });
      return send(res, 200, { url: result.url, revision: result.revision }, 'application/json',
        { 'Set-Cookie': result.cookie, 'Cache-Control': 'no-store' });
    }
    if (pathname.startsWith('/work/ws/')) {
      if (!gateway || !web) return send(res, 403, { msg: '工作区入口未启用。' });
      return web.asset(req, res);
    }

    // ---------- API ----------
    if (workspaceBusy && req.method === 'POST' && pathname.startsWith('/api/orca/'))
      return send(res, 409, { ok: false, msg: '正在切换工作区目录' });
    if (pathname === '/api/workspace' && req.method === 'POST') {
      const b = await readJsonBody(req, res, 16384);
      if (!b) return;
      try {
        if (b.action === 'check' && b.path === defaultRoot) {
          checkDefault(defaultRoot);
          return send(res, 200, { ok: true });
        }
        if (b.action === 'browse' || b.action === 'check')
          return send(res, 200, { ok: true, ...await authorizedFolders(b.action, b.path) });
        if (!['read', 'save', 'reset'].includes(b.action)) return send(res, 400, { ok: false });
        const current = b.action === 'read' ? await liveRoot(PROFILE_DIR) : await applyRoot(b);
        return send(res, 200, { ok: true, current, defaultRoot });
      } catch (err) {
        return send(res, 409, { ok: false, msg: err instanceof WorkspaceError ? err.message : '无法确认目录设置，请检查服务状态并刷新。' });
      }
    }
    if (pathname === '/api/status' && req.method === 'GET') {
      const running = !!orcaProc;
      const showWeb = gateway && web?.trusted(req);
      const ready = !!showWeb && webReady();
      res.setHeader('Cache-Control', 'private, no-store');
      return send(res, 200, {
        workspaceControl: gateway && gatewayAdmin(req) ? {
          enabled: !!web,
          allowed: ownership.allowed(req),
          boundOrigin: ownership.allowed(req) ? ownership.get()?.origin : undefined,
          resources: !!webRenderer,
          invalid: !!ownership.get()?.invalid,
        } : null,
        webWorkspace: showWeb ? {
          active: web.active(), revision: web.revision(),
          gateway: gatewayMonitor.snapshot(),
          startupPacked: !!webRenderer?.pack,
          lan: runningBind !== '127.0.0.1',
          ready,
          reason: !webRenderer ? '请安装带匹配网页资源的控制台包。'
            : !running ? '请先启动服务端。'
            : !webRuntime ? (activeServer().dir === BUNDLED_SERVER_DIR
              ? '请保存工作后重启 Orca 服务端以切换同版随包运行时。'
              : '在线运行时与网页不匹配。请安装配套的新版控制台包，原生客户端仍可用。')
            : !ready ? '无法确认现有监听地址或服务尚未就绪。未更改网络设置。' : '',
        } : null,
        running,
        pid: running ? orcaProc.pid : null,
        startedAt,
        version: orcaVersion(),
        consoleVersion: CONSOLE_VERSION,
        orcaPort: ORCA_PORT,
        consolePort: cfg.access.tcpPort || CONSOLE_PORT_DEFAULT,
        pairingUrl,
        pairingAddress: (cfg.pairingAddress || '').trim() || lanIP(),
        bindAddress: (cfg.bindAddress || '').trim(),
        lanIP: lanIP(),
        uptimeSec: running && startedAt ? Math.floor((Date.now() - Date.parse(startedAt)) / 1000) : null,
        restartCount,
        lastError,
        tcpEnabled: !!cfg.access.tcpEnabled,
        gateway,
      });
    }
    if (pathname === '/api/orca/start' && req.method === 'POST') return send(res, 200, startOrca());
    if (pathname === '/api/orca/stop' && req.method === 'POST') return send(res, 200, stopOrca());
    if (pathname === '/api/orca/restart' && req.method === 'POST') {
      const r = await restartOrca();
      return send(res, 200, r);
    }
    if (pathname === '/api/pairing/refresh' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      return send(res, 200, await refreshPairing(!!b.mobile));
    }
    if (pathname === '/api/orca/update/check' && req.method === 'GET') {
      try {
        const v = u.searchParams.get('version') || '';
        return send(res, 200, await checkOrcaUpdate(v));
      } catch (e) {
        const msg = redactSecrets(String(e && e.message || e));
        const code = /格式不正确/.test(msg) ? 400 : 502;
        return send(res, code, { ok: false, msg });
      }
    }
    if (pathname === '/api/orca/update/status' && req.method === 'GET') {
      return send(res, 200, { ...updateState, current: orcaVersion(), consoleVersion: CONSOLE_VERSION });
    }
    if (pathname === '/api/orca/update/cancel' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      if (!updateState.running) return send(res, 409, { ok: false, msg: '当前没有进行中的更新任务' });
      if (['installing', 'restarting'].includes(updateState.phase)) {
        return send(res, 409, { ok: false, msg: '已开始替换，无法取消' });
      }
      updateCancelRequested = true;
      try { updateDlChild?.kill('SIGTERM'); } catch {}
      return send(res, 200, { ok: true, msg: '已请求取消更新（下载阶段立即终止，校验/解压完成后停止）' });
    }
    if (pathname === '/api/orca/update' && req.method === 'POST') {
      if (updateState.running) return send(res, 409, { ok: false, msg: '已有更新任务在进行中' });
      // 同步占位再读 body，防 held-body 并发双启动
      updateCancelRequested = false;
      setUpdateState({ running: true, phase: 'resolving', message: '准备更新…', error: '', progress: 0, downloaded: 0, total: 0, targetVersion: '', startedAt: new Date().toISOString(), finishedAt: null });
      const b = await readJsonBody(req, res);
      if (!b) { setUpdateState({ running: false, phase: 'idle', message: '', finishedAt: new Date().toISOString() }); return; }
      const version = typeof b.version === 'string' ? b.version.trim() : '';
      if (version && (!/^v?\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?$/.test(version) || version.includes('..'))) {
        setUpdateState({ running: false, phase: 'idle', message: '', finishedAt: new Date().toISOString() });
        return send(res, 400, { ok: false, msg: '版本号格式不正确' });
      }
      setUpdateState({ targetVersion: version || '' });
      performOrcaUpdate(version || '').catch((e) => appendLog(`[console] 更新任务异常：${e.stack || e}`));
      return send(res, 200, { ok: true, msg: '已开始更新 Orca 服务端' });
    }

    if (pathname === '/api/agents' && req.method === 'GET') {
      const [det, runtime] = await Promise.all([getDetection(false), installer.getRuntimeInfo(false)]);
      const out = {};
      for (const d of det) out[d.agent.id] = agentPublicView(d.agent, d, runtime);
      return send(res, 200, {
        agents: out,
        batchRevision: batchRevision(),
        order: REGISTRY.map((a) => a.id),
        binDir: BIN_DIR,
        agentsDir: AGENTS_DIR,
        managedDir: MANAGED_AGENTS_DIR,
        installerRuntime: runtime,
      });
    }
    if (pathname === '/api/agents/rescan' && req.method === 'POST') {
      const changes = await autoAdopt(true);
      const [det, runtime] = await Promise.all([getDetection(false), installer.getRuntimeInfo(true)]);
      const out = {};
      for (const d of det) out[d.agent.id] = agentPublicView(d.agent, d, runtime);
      return send(res, 200, {
        ok: true,
        changes,
        agents: out,
        batchRevision: batchRevision(),
        order: REGISTRY.map((a) => a.id),
        binDir: BIN_DIR,
        agentsDir: AGENTS_DIR,
        managedDir: MANAGED_AGENTS_DIR,
        installerRuntime: runtime,
      });
    }
    if (pathname === '/api/agents/install/status' && req.method === 'GET') {
      const det = await getDetection(u.searchParams.get('force') === '1');
      const snap = {};
      for (const d of det) {
        snap[d.agent.id] = {
          configured: cfg.agents[d.agent.id] || {},
          candidates: d.candidates,
        };
      }
      const status = await installer.getAllStatus(snap);
      return send(res, 200, { ok: true, ...status });
    }
    if (pathname === '/api/agents/install/tasks' && req.method === 'GET') {
      const agentFilter = typeof u.searchParams.get('agent') === 'string' ? u.searchParams.get('agent').trim() : '';
      const taskIdFilter = typeof u.searchParams.get('taskId') === 'string' ? u.searchParams.get('taskId').trim() : '';
      if (agentFilter && !AGENT_BY_ID[agentFilter]) {
        return send(res, 400, { ok: false, msg: '未知 agent' });
      }
      if (taskIdFilter && !/^inst-\d+-[a-f0-9]+$/.test(taskIdFilter)) {
        return send(res, 400, { ok: false, msg: '任务 ID 格式不合法' });
      }
      const tasks = installer.listTasks({ agent: agentFilter, taskId: taskIdFilter, limit: 20 });
      return send(res, 200, { ok: true, tasks });
    }
    if (pathname === '/api/agents/install' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const agentId = typeof b.agent === 'string' ? b.agent.trim() : '';
      const action = typeof b.action === 'string' ? b.action.trim() : '';
      const hasRegistry = Object.prototype.hasOwnProperty.call(b, 'registry');
      if (hasRegistry && typeof b.registry !== 'string') {
        return send(res, 400, { ok: false, msg: 'npm 镜像地址格式不正确' });
      }
      const registry = hasRegistry ? b.registry.trim() : undefined;
      if (!AGENT_BY_ID[agentId]) return send(res, 400, { ok: false, msg: '未知 agent' });
      if (!INSTALL_ACTIONS.includes(action)) return send(res, 400, { ok: false, msg: '不支持的安装操作' });
      const result = await installer.execute({ agentId, action, registry });
      if (action === 'cleanup-grok-bin') detectCache = { at: 0, data: null };
      return send(res, result.status || (result.ok ? 200 : 400), result);
    }
    if (pathname === '/api/agents/install/cancel' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const agentId = typeof b.agent === 'string' ? b.agent.trim() : '';
      const taskId = typeof b.taskId === 'string' ? b.taskId.trim() : '';
      if (agentId && !AGENT_BY_ID[agentId]) return send(res, 400, { ok: false, msg: '未知 agent' });
      if (taskId && !/^inst-\d+-[a-f0-9]+$/.test(taskId)) return send(res, 400, { ok: false, msg: '任务 ID 格式不合法' });
      const result = installer.cancel({ agentId, taskId });
      return send(res, result.status || (result.ok ? 200 : 400), result);
    }
    if (pathname === '/api/agents/native-auth/status' && req.method === 'GET') {
      const agentId = typeof u.searchParams.get('agent') === 'string' ? u.searchParams.get('agent').trim() : '';
      if (!NATIVE_AUTH_AGENTS.has(agentId)) return send(res, 400, { ok: false, msg: '该 Agent 不支持控制台原生账号登录' });
      const st = await getNativeAuthStatus(agentId, u.searchParams.get('force') === '1');
      return send(res, 200, { ok: true, ...st, login: getNativeLoginState(agentId) });
    }
    if (pathname === '/api/agents/native-auth/login' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const agentId = typeof b.agent === 'string' ? b.agent.trim() : '';
      if (!NATIVE_AUTH_AGENTS.has(agentId)) return send(res, 400, { ok: false, msg: '该 Agent 不支持控制台原生账号登录' });
      const st = startNativeLogin(agentId);
      if (st.status === 409) return send(res, 409, { ok: false, login: st, msg: st.message });
      return send(res, 200, { ok: !st.error, login: st, msg: st.error ? st.message : '登录流程已启动' });
    }
    if (pathname === '/api/agents/native-auth/login/code' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const agentId = typeof b.agent === 'string' ? b.agent.trim() : '';
      const code = typeof b.code === 'string' ? b.code : '';
      if (!NATIVE_AUTH_AGENTS.has(agentId)) return send(res, 400, { ok: false, msg: '该 Agent 不支持控制台原生账号登录' });
      const r = submitNativeClaudeCode(agentId, code);
      return send(res, r.ok ? 200 : 400, { ...r, login: getNativeLoginState(agentId) });
    }
    if (pathname === '/api/agents/native-auth/login/cancel' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const agentId = typeof b.agent === 'string' ? b.agent.trim() : '';
      if (!NATIVE_AUTH_AGENTS.has(agentId)) return send(res, 400, { ok: false, msg: '该 Agent 不支持控制台原生账号登录' });
      stopNativeLogin(agentId);
      return send(res, 200, { ok: true, login: getNativeLoginState(agentId) });
    }
    if (pathname === '/api/agents/native-auth/logout' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const agentId = typeof b.agent === 'string' ? b.agent.trim() : '';
      if (!NATIVE_AUTH_AGENTS.has(agentId)) return send(res, 400, { ok: false, msg: '该 Agent 不支持控制台原生账号登录' });
      const r = await logoutNativeAuth(agentId);
      return send(res, r.ok ? 200 : 400, r);
    }
    if (pathname === '/api/agents/gemini/auth-status' && req.method === 'GET') {
      const credsPath = path.join(HOME_DIR, '.gemini', 'oauth_creds.json');
      let hasOAuthCreds = false;
      try {
        const st = fs.statSync(credsPath);
        hasOAuthCreds = st.isFile() && st.size > 0;
      } catch {}
      const geminiBin = managedAgentBinary('gemini');
      return send(res, 200, {
        ok: true,
        agent: 'gemini',
        installed: Boolean(geminiBin),
        hasOAuthCreds,
        headlessSupported: false,
        message: '托管版 @google/gemini-cli 暂无稳定非交互 auth login 子命令，请在 Orca 终端运行 NO_BROWSER=true gemini 后输入 /auth 完成授权；也可直接使用下方链接/回调辅助工具或改用中转站 / GEMINI_API_KEY。',
      });
    }
    if (pathname === '/api/agents/managed-accounts' && req.method === 'GET') {
      const agent = typeof u.searchParams.get('agent') === 'string' ? u.searchParams.get('agent').trim() : '';
      if (!isManagedAccountAgent(agent)) return send(res, 400, { ok: false, msg: '仅支持 claude、codex 或 opencode 托管多账号' });
      const probe = await orcaRpc.probe();
      const canHostSignIn = probe.available && hasCapability(probe.capabilities, ORCA_CAP_HOST_SIGN_IN);
      if (agent === 'opencode') {
        const ocProbe = await checkOpenCodeStandaloneSupport();
        if (!probe.available) {
          return send(res, 200, {
            ok: true,
            agent,
            rpcAvailable: false,
            hostSignInSupported: false,
            activeAccountId: null,
            accounts: [],
            opencodeStandalone: ocProbe.standalone,
            opencodeInstalled: ocProbe.installed,
            opencodeVersion: ocProbe.version,
            message: 'Orca 服务端尚未就绪，暂无法读取托管 OpenCode 账号',
          });
        }
        try {
          const raw = await orcaRpc.call('accounts.listData', null, { timeoutMs: 8000 });
          const snap = sanitizeManagedAccountsSnapshot('opencode', raw?.opencode || null);
          return send(res, 200, {
            ok: true,
            agent,
            rpcAvailable: true,
            hostSignInSupported: false,
            ...snap,
            opencodeStandalone: ocProbe.standalone,
            opencodeInstalled: ocProbe.installed,
            opencodeVersion: ocProbe.version,
            message: ocProbe.standalone
              ? ''
              : 'Orca 1.4.327 托管 OpenCode 多账号需要 OpenCode 2（@opencode/cli，支持 auth login --standalone）。当前托管 CLI 尚未检测到 --standalone 支持，仍可使用原生登录或中转站模式。',
          });
        } catch (e) {
          return send(res, 200, {
            ok: true,
            agent,
            rpcAvailable: false,
            hostSignInSupported: false,
            activeAccountId: null,
            accounts: [],
            opencodeStandalone: ocProbe.standalone,
            opencodeInstalled: ocProbe.installed,
            opencodeVersion: ocProbe.version,
            message: redactSecrets(String(e?.message || e)).slice(0, 240),
          });
        }
      }
      if (!probe.available) {
        return send(res, 200, {
          ok: true,
          agent,
          rpcAvailable: false,
          hostSignInSupported: false,
          activeAccountId: null,
          accounts: [],
          ...(agent === 'codex' ? { systemDefault: null } : {}),
          signIn: getManagedSignInView(agent),
          message: 'Orca 服务端尚未就绪，暂无法读取托管多账号',
        });
      }
      try {
        const raw = await orcaRpc.call('accounts.list', { refreshUsage: false }, { timeoutMs: 10000 });
        const snap = sanitizeManagedAccountsSnapshot(agent, raw?.[agent] || null);
        return send(res, 200, {
          ok: true,
          agent,
          rpcAvailable: true,
          hostSignInSupported: canHostSignIn,
          ...snap,
          signIn: getManagedSignInView(agent),
          message: canHostSignIn ? '' : '当前 Orca 服务端不支持托管账号登录，暂仅支持查看/切换已保存账号。',
        });
      } catch (e) {
        return send(res, 200, {
          ok: true,
          agent,
          rpcAvailable: false,
          hostSignInSupported: canHostSignIn,
          activeAccountId: null,
          accounts: [],
          ...(agent === 'codex' ? { systemDefault: null } : {}),
          signIn: getManagedSignInView(agent),
          message: mapHostSignInError(e?.code, redactSecrets(String(e?.message || e)).slice(0, 240)),
        });
      }
    }
    if (pathname === '/api/agents/managed-accounts/signin/start' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const agent = typeof b.agent === 'string' ? b.agent.trim() : '';
      if (agent !== 'claude' && agent !== 'codex') {
        return send(res, 400, { ok: false, msg: '仅 claude 和 codex 支持 Orca 托管账号新增/重登' });
      }
      const accountId = typeof b.accountId === 'string' && b.accountId.trim() ? b.accountId.trim() : undefined;
      if (accountId && !isValidManagedAccountId(agent, accountId)) {
        return send(res, 400, { ok: false, msg: '托管账号 ID 格式不合法' });
      }
      const probe = await orcaRpc.probe(true);
      if (!probe.available) {
        return send(res, 503, { ok: false, msg: 'Orca 服务端尚未就绪' });
      }
      if (!hasCapability(probe.capabilities, ORCA_CAP_HOST_SIGN_IN)) {
        return send(res, 400, { ok: false, msg: '当前 Orca 服务端不支持托管账号登录，请使用上方系统默认原生登录' });
      }
      // 同一时间服务端只允许一个宿主托管登录流，如另一方正在进行则直接提示。
      const params = accountId ? { provider: agent, accountId } : { provider: agent };
      try {
        const resStart = await orcaRpc.call('accounts.hostSignInStart', params, { timeoutMs: 12000 });
        const clean = sanitizeHostSignInStatus(resStart, agent);
        if (!clean || !clean.flowId) {
          return send(res, 502, { ok: false, msg: 'Orca 服务端未返回有效的登录会话 ID' });
        }
        const entry = managedSignInFlows.get(agent) || { flowId: '', revision: 0, abort: false, polling: false, view: null };
        entry.abort = true;
        const fresh = { flowId: clean.flowId, revision: clean.revision, abort: false, polling: false, view: clean };
        managedSignInFlows.set(agent, fresh);
        startManagedSignInPoll(agent, fresh);
        return send(res, 200, { ok: true, signIn: clean, msg: '托管账号登录已发起' });
      } catch (e) {
        return send(res, 400, { ok: false, msg: mapHostSignInError(e?.code, redactSecrets(String(e?.message || e)).slice(0, 240)) });
      }
    }
    if (pathname === '/api/agents/managed-accounts/signin/code' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const agent = typeof b.agent === 'string' ? b.agent.trim() : '';
      if (agent !== 'claude' && agent !== 'codex') {
        return send(res, 400, { ok: false, nonDestructive: true, msg: '仅 claude 和 codex 支持提交托管账号授权码' });
      }
      const entry = managedSignInFlows.get(agent);
      if (!entry || !entry.flowId || MANAGED_SIGNIN_SETTLED.has(entry.view?.phase)) {
        return send(res, 400, { ok: false, nonDestructive: true, msg: '当前没有进行中的托管账号登录会话，请先点击新增托管账号' });
      }
      // 错码本地预检：不销毁当前活跃 flowId，可继续重试
      const checked = validateHostAccountSignInCode(b.code);
      if (!checked.ok) {
        return send(res, 400, { ok: false, nonDestructive: true, msg: checked.msg, signIn: entry.view });
      }
      try {
        const resCode = await orcaRpc.call('accounts.hostSignInSubmitCode', { flowId: entry.flowId, code: checked.code }, { timeoutMs: 12000 });
        const clean = sanitizeHostSignInStatus(resCode, agent);
        if (clean) {
          entry.revision = Math.max(entry.revision, clean.revision);
          entry.view = clean;
          if (!MANAGED_SIGNIN_SETTLED.has(clean.phase)) startManagedSignInPoll(agent, entry);
        }
        return send(res, 200, { ok: true, msg: '已提交授权码，正在验证…', signIn: entry.view });
      } catch (e) {
        return send(res, 400, {
          ok: false,
          nonDestructive: true,
          msg: mapHostSignInError(e?.code, redactSecrets(String(e?.message || e)).slice(0, 240)),
          signIn: entry.view,
        });
      }
    }
    if (pathname === '/api/agents/managed-accounts/signin/cancel' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const agent = typeof b.agent === 'string' ? b.agent.trim() : '';
      if (agent !== 'claude' && agent !== 'codex') {
        return send(res, 400, { ok: false, msg: '参数不合法' });
      }
      const entry = managedSignInFlows.get(agent);
      if (entry && entry.flowId) {
        const flowId = entry.flowId;
        entry.abort = true;
        entry.flowId = '';
        await orcaRpc.call('accounts.hostSignInCancel', { flowId }, { timeoutMs: 6000 }).catch(() => {});
        entry.view = { ...(entry.view || { flowId: '', provider: agent, revision: 0, prompt: null }), phase: 'cancelled', prompt: null, error: '', errorCode: '' };
      }
      return send(res, 200, { ok: true, signIn: getManagedSignInView(agent), msg: '已取消托管账号登录' });
    }
    if (pathname === '/api/agents/managed-accounts/select' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const agent = typeof b.agent === 'string' ? b.agent.trim() : '';
      if (!isManagedAccountAgent(agent)) return send(res, 400, { ok: false, msg: '仅支持 claude、codex 或 opencode' });
      const accountId = b.accountId === null || b.accountId === '' ? null : (typeof b.accountId === 'string' ? b.accountId.trim() : undefined);
      if (accountId === undefined || (accountId !== null && !isValidManagedAccountId(agent, accountId))) {
        return send(res, 400, { ok: false, msg: '账号 ID 格式不合法' });
      }
      try {
        if (agent === 'claude') await orcaRpc.call('accounts.selectClaude', { accountId }, { timeoutMs: 12000 });
        else if (agent === 'codex') await orcaRpc.call('accounts.selectCodex', { accountId }, { timeoutMs: 12000 });
        else await orcaRpc.call('accounts.selectData', { provider: 'opencode', accountId }, { timeoutMs: 12000 });
        return send(res, 200, { ok: true, msg: accountId === null ? '已切换回系统默认账号' : '已切换托管账号' });
      } catch (e) {
        return send(res, 400, { ok: false, msg: mapHostSignInError(e?.code, redactSecrets(String(e?.message || e)).slice(0, 240)) });
      }
    }
    if (pathname === '/api/agents/managed-accounts/remove' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const agent = typeof b.agent === 'string' ? b.agent.trim() : '';
      if (!isManagedAccountAgent(agent)) return send(res, 400, { ok: false, msg: '仅支持 claude、codex 或 opencode' });
      const accountId = typeof b.accountId === 'string' ? b.accountId.trim() : '';
      if (!isValidManagedAccountId(agent, accountId)) {
        return send(res, 400, { ok: false, msg: '账号 ID 格式不合法' });
      }
      try {
        if (agent === 'claude') await orcaRpc.call('accounts.removeClaude', { accountId }, { timeoutMs: 12000 });
        else if (agent === 'codex') await orcaRpc.call('accounts.removeCodex', { accountId }, { timeoutMs: 12000 });
        else await orcaRpc.call('accounts.removeData', { provider: 'opencode', accountId }, { timeoutMs: 12000 });
        return send(res, 200, { ok: true, msg: '已移除托管账号' });
      } catch (e) {
        return send(res, 400, { ok: false, msg: mapHostSignInError(e?.code, redactSecrets(String(e?.message || e)).slice(0, 240)) });
      }
    }
    if (pathname === '/api/agents/gemini/unbind' && req.method === 'POST') {
      const body = await readJsonBody(req, res);
      if (!body) return;
      return await withRelayApplyLock(() => {
        const prev = cfg.agents.gemini;
        if (!prev?.relayId || prev.authMode === 'native' || !prev.path || !isManagedPath(MANAGED_AGENTS_DIR, prev.path)
          || body.relayId !== prev.relayId) {
          return send(res, 409, { ok: false, msg: 'Gemini 绑定已变化，请刷新后重试' });
        }
        const entry = { ...prev };
        clearRelayBinding(AGENT_BY_ID.gemini, entry, { authMode: 'relay' });
        if (entry.enabled !== false) writeAgentShim(AGENT_BY_ID.gemini, entry);
        cfg.agents.gemini = entry;
        saveSettings(cfg);
        detectCache = { at: 0, data: null };
        return send(res, 200, { ok: true, msg: '已解除 Gemini 绑定，保留原生模型目录。请在 Orca 刷新 Agent 列表。' });
      });
    }
    if (pathname === '/api/agents/save' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const agent = AGENT_BY_ID[b.agent];
      if (!agent) return send(res, 400, { ok: false, msg: '未知 agent' });
      const prev = cfg.agents[agent.id] || {};
      const enabled = b.enabled !== false;
      const p = b.path !== undefined ? String(b.path || '').trim() : String(prev.path || '').trim();
      if (p && (!path.isAbsolute(p) || /[\0\n\r]/.test(p))) return send(res, 400, { ok: false, msg: 'CLI 路径必须是绝对路径，且不能含换行' });
      const preserveOnDisable = !enabled && b.env === undefined;
      const env = preserveOnDisable ? { ...(prev.env || {}) } : {};
      if (!preserveOnDisable) {
        if (b.env !== undefined && (typeof b.env !== 'object' || b.env === null || Array.isArray(b.env))) {
          return send(res, 400, { ok: false, msg: '环境变量格式不正确' });
        }
        for (const [k, v] of Object.entries(b.env || {})) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) return send(res, 400, { ok: false, msg: `环境变量名不合法：${k}` });
          if (isForbiddenEnvKey(k)) return send(res, 400, { ok: false, msg: `环境变量 ${k} 为注入型变量，不允许设置` });
          if (PROXY_ENV_NAME_RE.test(k)) {
            if (typeof v !== 'string') return send(res, 400, { ok: false, msg: `${k}：代理地址格式不正确` });
            if (/[\0\n\r]/.test(v)) return send(res, 400, { ok: false, msg: '环境变量值不能含换行' });
            const val = v.trim();
            const proxyRes = resolveProxyValue(val, prev.env?.[k] || '');
            if (!proxyRes.ok) return send(res, 400, { ok: false, msg: `${k}：${proxyRes.msg}` });
            if (proxyRes.proxy) {
              const normalized = normalizeProxyUrl(proxyRes.proxy);
              if (!normalized) return send(res, 400, { ok: false, msg: `${k}：代理地址需为 http://、https:// 或 socks5:// 地址` });
              env[k] = normalized.slice(0, 1000);
            }
          } else {
            const val = String(v ?? '').trim();
            if (/[\0\n\r]/.test(val)) return send(res, 400, { ok: false, msg: '环境变量值不能含换行' });
            if (val === ENV_MASK_SENTINEL && SENSITIVE_ENV_RE.test(k)) {
              if (prev.env && prev.env[k]) env[k] = prev.env[k];
            } else if (val) {
              env[k] = k.endsWith('_MODEL') ? val : val.slice(0, 1000);
            }
          }
        }
      }
      if (b.homeMode === 'reuse' || (b.reuseHome !== undefined && String(b.reuseHome || '').trim() !== '')) {
        return send(res, 400, { ok: false, msg: '已取消复用本机应用登录目录，仅支持隔离目录（isolated）' });
      }
      const homeMode = 'isolated';
      if (enabled && !p) {
        return send(res, 400, {
          ok: false,
          msg: prev.legacyExternal
            ? '旧版外部路径已停用，请先点击「一键安装」切换到 Orca 托管安装'
            : '启用时必须先完成 Orca 托管安装',
        });
      }
      if (p && isSameFilePath(p, shimPath(BIN_DIR, agent))) return send(res, 400, { ok: false, msg: '不能把控制台生成的包装脚本当作 CLI 路径' });
      if (p && !isManagedPath(MANAGED_AGENTS_DIR, p)) {
        return send(res, 400, { ok: false, msg: '仅支持 Orca 托管安装的 Agent 路径，已拒绝非托管外部路径；请使用「一键安装」' });
      }
      if (p && enabled && !isExecutable(p)) {
        return send(res, 400, { ok: false, msg: '该托管路径不存在或当前应用用户（orca-console）无权执行，请重新执行一键安装' });
      }
      if (b.authMode !== undefined && b.authMode !== 'native' && b.authMode !== 'relay') {
        return send(res, 400, { ok: false, msg: '接入方式只能是 native 或 relay' });
      }
      const requestedAuthMode = b.authMode || '';
      const isValidManaged = !!(p && isManagedPath(MANAGED_AGENTS_DIR, p));
      const entry = {
        enabled,
        path: p,
        env,
        homeMode,
        source: isValidManaged ? 'managed' : (prev.source || ''),
        ...(prev.nodeDir ? { nodeDir: prev.nodeDir } : {}),
        ...(prev.authMode ? { authMode: prev.authMode } : {}),
        ...(!isValidManaged && prev.legacyExternal ? { legacyExternal: true } : {}),
        ...(!isValidManaged && prev.legacyExternalPath ? { legacyExternalPath: prev.legacyExternalPath } : {}),
        ...(prev.relayId ? { relayId: prev.relayId } : {}),
        ...(prev.relayProtocol ? { relayProtocol: prev.relayProtocol } : {}),
        ...(prev.relayProtocolOverride ? { relayProtocolOverride: prev.relayProtocolOverride } : {}),
        ...(prev.relayModelOverride !== undefined ? { relayModelOverride: prev.relayModelOverride } : {}),
        ...(prev.relayModel ? { relayModel: prev.relayModel } : {}),
        ...(prev.relayAppliedAt ? { relayAppliedAt: prev.relayAppliedAt } : {}),
        updatedAt: new Date().toISOString(),
      };
      if (requestedAuthMode === 'relay') entry.authMode = 'relay';
      if (requestedAuthMode === 'native') {
        const wasNative = effectiveAgentAuthMode(prev) === 'native';
        // 切换为原生模式时，同时清理 prev 与新 entry 的受管配置目录并集。
        if (!wasNative) { try { clearManagedAgentRelayFiles(agent, prev); } catch {} }
        clearRelayBinding(agent, entry, { preserveProxy: wasNative });
        nativeAuthStatusCache.delete(agent.id);
      } else if (!enabled && prev) {
        try { clearManagedAgentRelayFiles(agent, prev); } catch {}
        try { clearManagedAgentRelayFiles(agent, entry); } catch {}
      } else if (enabled && effectiveAgentAuthMode(entry) === 'relay' && prev) {
        try { clearStaleAgentRelayDirs(agent, prev, entry); } catch {}
      }
      const prevEntry = cfg.agents[agent.id];
      cfg.agents[agent.id] = entry;
      let wrapper = null;
      try {
        if (enabled) wrapper = writeAgentShim(agent, entry);
        else removeShim(agent, BIN_DIR);
        saveSettings(cfg);
      } catch (e) {
        if (prevEntry) cfg.agents[agent.id] = prevEntry;
        else delete cfg.agents[agent.id];
        throw e;
      }
      if (enabled && prev.enabled === false && effectiveAgentAuthMode(entry) === 'relay' && entry.relayId
          && (cfg.relays || []).some((r) => r.id === entry.relayId)) {
        try { await applyRelaysToAgents({ onlyAgentId: agent.id }); } catch {}
        wrapper = shimPath(BIN_DIR, agent);
      }
      let warmed = null;
      if (enabled && agent.id === 'claude' && entry.env.ANTHROPIC_BASE_URL && effectiveAgentAuthMode(entry) !== 'native') {
        clearOrcaModelCache();
        warmed = await warmUpClaude();
      }
      detectCache = { at: 0, data: null };
      if (requestedAuthMode === 'native') clearOrcaModelCache();
      return send(res, 200, {
        ok: true,
        msg: !enabled ? '已停用该 agent' : requestedAuthMode === 'native' ? '已保存并切换为原生账号模式' : '已保存并生成包装脚本',
        wrapper, warmed,
      });
    }
    if (pathname === '/api/agents/test' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const agent = AGENT_BY_ID[b.agent];
      if (!agent) return send(res, 400, { ok: false, msg: '未知 agent' });
      return send(res, 200, await testShim(agent, BIN_DIR));
    }
    if (pathname === '/api/agents/test-model' && req.method === 'POST') {
      const b = await readJsonBody(req, res, MAX_BODY_RELAY);
      if (!b) return;
      const agentId = typeof b.id === 'string' ? b.id.trim() : '';
      const agent = AGENT_BY_ID[agentId];
      if (!agent) return send(res, 400, { ok: false, msg: '未知 agent' });
      const resolved = resolveAgentModelTestTarget({
        agent,
        savedEntry: cfg.agents[agent.id] || {},
        relays: cfg.relays || [],
        defaultRelayId: cfg.defaultRelayId || '',
        input: b,
        envMaskSentinel: ENV_MASK_SENTINEL,
      });
      if (!resolved.ok) {
        return send(res, resolved.status || 400, { ok: false, msg: resolved.msg });
      }
      const { root, apiKey, auth, proxy, protocol, model } = resolved.target;
      const t0 = Date.now();
      const { res: probeRes } = await sendSingleProtocolProbe({
        root, apiKey, auth, proxy, protocol, model, maxTime: 12,
      });
      const ms = Date.now() - t0;
      return send(res, 200, classifyModelTestResponse(protocol, probeRes, ms, model, apiKey));
    }

    // ---------- 多中转站 RESTful API ----------
    const resolveRelayKey = (targetRelay, baseUrl, inputKey) => {
      const k = String(inputKey || '').trim();
      if (k) return { ok: true, apiKey: k };
      // 仅在同一个中转站且同源同路径时允许留空复用旧 Key，严禁跨站或换地址复用凭据
      const canReuse = !!targetRelay?.apiKey && !!targetRelay?.baseUrl && sameOriginUrl(baseUrl, targetRelay.baseUrl);
      if (canReuse) return { ok: true, apiKey: targetRelay.apiKey };
      return {
        ok: false,
        msg: targetRelay?.apiKey && baseUrl ? 'API 地址已变更，请重新填写 API Key' : '请填写 API Key',
      };
    };

    const validateRelayPayload = (b, prev = null) => {
      const baseUrl = stripV1Suffix(b.baseUrl || prev?.baseUrl || '');
      if (!isValidHttpUrl(baseUrl)) return { ok: false, msg: 'API 地址需要是合法的 http:// 或 https:// URL（不能含用户名/密码、查询参数或锚点）' };
      const keyRes = resolveRelayKey(prev, baseUrl, b.apiKey);
      if (!keyRes.ok) return keyRes;
      if (/[\r\n]/.test(keyRes.apiKey)) return { ok: false, msg: 'API Key 不能包含换行' };
      const proxyRes = b.proxy !== undefined
        ? resolveProxyValue(b.proxy, prev?.proxy || '')
        : { ok: true, proxy: String(prev?.proxy || '').trim() };
      if (!proxyRes.ok) return proxyRes;
      const proxyRaw = proxyRes.proxy;
      const proxy = proxyRaw ? normalizeProxyUrl(proxyRaw) : '';
      if (proxyRaw && (!proxy || !/^https?:\/\//i.test(proxy))) return { ok: false, msg: '代理地址需要是合法的 http:// 或 https:// URL（不能含空白或控制字符）' };
      const auth = RELAY_AUTH_MODES.includes(b.auth) ? b.auth : (prev?.auth || 'auto');
      if (b.protocol !== undefined && !RELAY_PROTOCOLS.includes(b.protocol)) return { ok: false, msg: '未知站点协议' };
      const protocol = RELAY_PROTOCOLS.includes(b.protocol) ? b.protocol : (prev?.protocol || 'auto');
      const name = String(b.name !== undefined ? b.name : (prev?.name || '')).trim().slice(0, 80) || '未命名中转站';
      const key = discoveryKey({ baseUrl, apiKey: keyRes.apiKey, proxy, auth }, prev?.id);
      const sameCredentials = !!prev && discoveryKey(prev, prev.id) === key;
      const sameTarget = sameCredentials && protocol === prev.protocol;
      const draft = geminiDrafts.get(b.previewId || key);
      if (b.previewId && (!draft || draft.key !== key || draft.expires <= Date.now())) {
        return { ok: false, msg: 'Gemini 模型列表已过期或连接参数已变更，请重新拉取。' };
      }
      const geminiDiscovery = draft && draft.expires > Date.now() ? draft.discovery
        : sameCredentials ? prev.geminiDiscovery : null;
      const overrides = b.codexOverrides === undefined ? (sameCredentials ? prev.codexOverrides || {} : {}) : b.codexOverrides;
      const codexOverrides = normalizeCodexOverrides(overrides);
      if (!overrides || Array.isArray(overrides) || typeof overrides !== 'object' ||
          Object.keys(overrides).some(id => {
            const spec = overrides[id];
            const valid = Object.hasOwn(codexOverrides, id) && codexOverrides[id];
            return !valid || JSON.stringify(spec.levels) !== JSON.stringify(valid.levels) ||
              spec.default !== valid.default || Object.keys(spec).some(k => !['levels', 'default'].includes(k));
          })) return { ok: false, msg: 'Codex 档位配置无效，请检查原始模型 ID、档位列表与默认档位' };
      const modelsInput = b.models !== undefined ? normalizeModelsList(b.models) : (sameCredentials ? (prev?.models || []) : []);
      if (protocol === PROTOCOL_GEMINI && b.model && !normalizeGeminiModelId(b.model)) {
        return { ok: false, msg: 'Gemini 模型 ID 无效，允许安全的多段命名空间' };
      }
      const model = String(b.model !== undefined ? b.model : (prev?.model || '')).trim();
      if (!model && !modelsInput.length) return { ok: false, msg: '请拉取模型列表或手动输入模型 ID' };
      const finalModels = [...modelsInput];
      const finalModel = model || finalModels[0]?.id || '';
      if (finalModel && !finalModels.some((m) => m.id === finalModel || m.rawId === finalModel)) {
        finalModels.unshift({ id: finalModel, rawId: finalModel, name: finalModel, contextWindow: null, maxOutputTokens: null });
      }
      const detectedProtocols = b.detectedProtocols !== undefined
        ? normalizeDetectedProtocols(b.detectedProtocols)
        : (sameTarget ? (prev?.detectedProtocols || {}) : {});
      const resolvedAuth = (b.resolvedAuth === 'bearer' || b.resolvedAuth === 'x-api-key' || b.resolvedAuth === 'x-goog-api-key')
        ? b.resolvedAuth
        : (sameTarget ? (prev?.resolvedAuth || null) : null);
      return {
        ok: true,
        data: { name, baseUrl, apiKey: keyRes.apiKey, auth, resolvedAuth, proxy, protocol, detectedProtocols, model: finalModel, models: finalModels, codexOverrides, geminiDiscovery },
      };
    };

    // Publish a site edit only after the settings replacement succeeds.
    const saveRelay = (relay, setDefault = false) => {
      const relays = [...cfg.relays];
      const index = relays.findIndex(r => r.id === relay.id);
      if (index < 0) relays.push(relay);
      else relays[index] = relay;
      const defaultRelayId = setDefault || !cfg.defaultRelayId ? relay.id : cfg.defaultRelayId;
      saveSettings({ ...cfg, relays, defaultRelayId });
      cfg.relays = relays;
      cfg.defaultRelayId = defaultRelayId;
    };

    if (pathname === '/api/relays' && req.method === 'GET') {
      return send(res, 200, relaysListView());
    }
    if (pathname === '/api/relays' && req.method === 'POST') {
      const b = await readJsonBody(req, res, MAX_BODY_RELAY);
      if (!b) return;
      return await withRelayApplyLock(async () => {
        if ((cfg.relays || []).length >= MAX_RELAYS) return send(res, 400, { ok: false, msg: `最多支持 ${MAX_RELAYS} 个中转站` });
        const v = validateRelayPayload(b, null);
        if (!v.ok) return send(res, 400, { ok: false, msg: v.msg });
        const existingIds = new Set((cfg.relays || []).map((r) => r.id));
        let id;
        if (b.id !== undefined && String(b.id).trim() !== '') {
          id = String(b.id).trim();
          if (!isValidRelayId(id)) return send(res, 400, { ok: false, msg: '中转站 ID 只能包含字母、数字、- 和 _（1-48 位）' });
          if (existingIds.has(id)) return send(res, 409, { ok: false, msg: `中转站 ID 已存在：${id}` });
        } else {
          id = makeRelayId(v.data.name, existingIds);
        }
        const now = new Date().toISOString();
        const entry = normalizeRelayEntry({ ...v.data, id, createdAt: now, updatedAt: now }, id, v.data.name);
        // This existing locked creation route is save-only unless the new client explicitly opts in.
        const sync = b.applyOnCreate === true;
        const confirmed = sync ? confirmedCreationTargets(entry, b.confirmedBatch) : null;
        if (sync && !confirmed) return send(res, 409, { ok: false, code: 'STALE_BATCH',
          msg: '批量预览已变化或不完整，未创建站点。请刷新并重新确认。' });
        try { saveRelay(entry, b.setDefault === true); }
        catch { return send(res, 500, { ok: false, code: 'CREATE_FAILED', msg: '创建失败，未应用到 Agent。' }); }
        let msg = `已创建中转站「${entry.name}」`;
        let receipt;
        if (confirmed) {
          // Creation is already durable. Never retry or imply rollback across Agent files.
          try {
            const { applied } = await applyRelaysToAgentsInner({ targetRelayId: id, confirmed });
            const failed = [...confirmed.keys()].filter(agent => !applied.includes(agent));
            const syncState = !failed.length ? 'applied' : applied.length ? 'partial' : 'failed';
            receipt = { syncState, applied, failed };
            msg = `中转站已创建，已应用 ${applied.length}/${confirmed.size} 个 Agent。`;
            if (failed.length) msg += `未完成：${failed.join('、')}。请核对绑定，不要重复建站。`;
          } catch {
            receipt = { syncState: 'unknown' };
            msg = '中转站已创建，应用结果未确认。请核对各 Agent 配置，不要重复建站。';
          }
        }
        return send(res, 201, {
          ok: true, msg, ...receipt,
          relay: relayPublicView(entry, { isDefault: entry.id === cfg.defaultRelayId, boundAgents: [] }),
          ...relaysListView(),
        });
      });
    }

    const relayMatch = pathname.match(/^\/api\/relays\/([^/]+)(?:\/(default|models|probe|apply))?$/);
    if (relayMatch) {
      let rawId;
      try { rawId = decodeURIComponent(relayMatch[1]); } catch { return send(res, 400, { ok: false, msg: '中转站 ID 非法' }); }
      const action = relayMatch[2] || '';
      if (!isValidRelayId(rawId)) return send(res, 400, { ok: false, msg: '中转站 ID 格式不合法' });
      const targetRelay = getRelayById(rawId);
      if (!targetRelay) return send(res, 404, { ok: false, msg: '未找到指定中转站' });
      // Read slow bodies outside the queue. A reused ID must not authorize
      // an edit or forced deletion of the replacement site.
      const mutateRelay = async (limit, mutate) => {
        const body = await readJsonBody(req, res, limit);
        if (!body) return;
        return withRelayApplyLock(() => {
          const index = cfg.relays.findIndex(r => r.id === rawId);
          if (index < 0) return send(res, 404, { ok: false, msg: '中转站已删除' });
          if (cfg.relays[index] !== targetRelay) {
            return send(res, 409, { ok: false, msg: '中转站已变更，请刷新后重试' });
          }
          return mutate(body, index);
        });
      };

      if (!action && req.method === 'PUT') {
        return await mutateRelay(MAX_BODY_RELAY, async (b) => {
          const v = validateRelayPayload(b, targetRelay);
          if (!v.ok) return send(res, 400, { ok: false, msg: v.msg });
          const updated = normalizeRelayEntry({
            ...targetRelay,
            ...v.data,
            id: targetRelay.id,
            createdAt: targetRelay.createdAt,
            updatedAt: new Date().toISOString(),
          }, targetRelay.id, v.data.name);
          saveRelay(updated, b.setDefault === true);
          let applyRes = null;
          if (b.applyAll === true) {
            applyRes = await applyRelaysToAgentsInner({ targetRelayId: updated.id });
          } else if (b.reapplyBound === true) {
            applyRes = await applyRelaysToAgentsInner({ onlyBoundToId: updated.id });
            // 同步刷新支持多 provider 的 Agent（合并 applied/skipped/effectiveProtocols/syncedProviders）
            for (const mpId of ['dsh', 'codex', 'opencode', 'kilo']) {
              if (!applyRes.applied.includes(mpId) && !applyRes.skipped.some(s => s.agent === mpId) && cfg.agents?.[mpId]?.path && cfg.agents[mpId].enabled !== false && cfg.agents[mpId].authMode !== 'native' && effectiveAgentAuthMode(cfg.agents[mpId]) !== 'native' && cfg.agents[mpId].relayAppliedAt) {
                const r = await applyRelaysToAgentsInner({ onlyAgentId: mpId });
                if (r.applied.length) {
                  for (const id of r.applied) {
                    if (!applyRes.applied.includes(id)) applyRes.applied.push(id);
                  }
                }
                if (Array.isArray(r.skipped) && r.skipped.length) {
                  applyRes.skipped = [...(applyRes.skipped || []), ...r.skipped];
                }
                if (r.effectiveProtocols && typeof r.effectiveProtocols === 'object') {
                  applyRes.effectiveProtocols = { ...(applyRes.effectiveProtocols || {}), ...r.effectiveProtocols };
                }
                if (r.syncedProviders && typeof r.syncedProviders === 'object') {
                  applyRes.syncedProviders = { ...(applyRes.syncedProviders || {}), ...r.syncedProviders };
                }
              }
            }
          }
          if (!cfg.ghProxy) {
            try { refreshAgentShims(applyRes?.skipped); } catch {}
          }
          const msg = applyRes ? `已保存「${updated.name}」并${formatApplyMessage(applyRes, '同步')}` : `已保存中转站「${updated.name}」`;
          return send(res, 200, {
            ok: true,
            msg,
            relay: relayPublicView(updated, { isDefault: updated.id === cfg.defaultRelayId, boundAgents: getBoundAgentsForRelay(updated.id) }),
            ...(applyRes ? { applied: applyRes.applied, skipped: applyRes.skipped, effectiveProtocols: applyRes.effectiveProtocols, syncedProviders: applyRes.syncedProviders } : {}),
            ...relaysListView(),
          });
        });
      }

      if (!action && req.method === 'DELETE') {
        return await mutateRelay(undefined, async (b, currentIndex) => {
          const bound = getBoundAgentsForRelay(targetRelay.id);
          if (bound.length && b.force !== true) {
            return send(res, 409, {
              ok: false,
              code: 'RELAY_IN_USE',
              boundAgents: bound,
              msg: `仍有 ${bound.length} 个 Agent 绑定此中转站（${bound.map((id) => AGENT_BY_ID[id]?.label || id).join('、')}），请确认强制删除`,
            });
          }
          const cfgSnapshot = structuredClone(cfg);
          cfg.relays.splice(currentIndex, 1);
          if (cfg.defaultRelayId === targetRelay.id) {
            cfg.defaultRelayId = cfg.relays[0]?.id || '';
          }
          for (const agentId of bound) {
            const e = cfg.agents[agentId];
            if (!e) continue;
            delete e.relayId;
            delete e.relayProtocol;
            delete e.relayProtocolOverride;
            delete e.relayModel;
            delete e.relayModelOverride;
          }
          // 清理所有 Agent 中已失效的 ORCA_RELAY_KEY_* 凭据并刷新多 provider 配置
          for (const agent of REGISTRY) {
            const e = cfg.agents?.[agent.id];
            if (!e) continue;
            if (e.env) e.env = cleanStaleRelayEnv(e.env, e.relayId ? new Set(['ORCA_GATEWAY_API_KEY']) : new Set());
            if (!e.path || e.enabled === false) continue;
            if (agent.multiProvider && (e.relayAppliedAt || e.relayId)) {
              if (cfg.relays.length) {
                const r = await applyRelaysToAgentsInner({ onlyAgentId: agent.id });
                if (!r.applied.length) {
                  clearManagedAgentRelayFiles(agent, e);
                  e.env = stripRelayManagedEnv(e.env || {}, { preserveProxy: true });
                  delete e.relayAppliedAt;
                  writeAgentShim(agent, e);
                }
              } else {
                clearManagedAgentRelayFiles(agent, e);
                e.env = stripRelayManagedEnv(e.env || {}, { preserveProxy: true });
                delete e.relayAppliedAt;
                writeAgentShim(agent, e);
              }
            } else if (bound.includes(agent.id)) {
              clearManagedAgentRelayFiles(agent, e);
              e.env = stripRelayManagedEnv(e.env || {}, { preserveProxy: true });
              delete e.relayAppliedAt;
              if (cfg.relays.length) {
                const r = await applyRelaysToAgentsInner({ onlyAgentId: agent.id });
                if (!r.applied.length) writeAgentShim(agent, e);
              } else {
                writeAgentShim(agent, e);
              }
            }
          }
          try {
            saveSettings(cfg);
          } catch (e) {
            cfg = cfgSnapshot;
            throw e;
          }
          if (!cfg.ghProxy) {
            try { refreshAgentShims(); } catch {}
          }
          clearOrcaModelCache();
          return send(res, 200, { ok: true, msg: `已删除中转站「${targetRelay.name}」`, removedId: targetRelay.id, unboundAgents: bound, ...relaysListView() });
        });
      }

      if (action === 'default' && req.method === 'POST') {
        return await mutateRelay(undefined, async (b) => {
          saveSettings({ ...cfg, defaultRelayId: targetRelay.id });
          cfg.defaultRelayId = targetRelay.id;
          let applyRes = null;
          if (b.applyAll === true) applyRes = await applyRelaysToAgentsInner({ targetRelayId: targetRelay.id });
          return send(res, 200, {
            ok: true,
            msg: applyRes ? `已将「${targetRelay.name}」设为默认并${formatApplyMessage(applyRes)}` : `已将「${targetRelay.name}」设为默认中转站`,
            ...(applyRes ? { applied: applyRes.applied, skipped: applyRes.skipped } : {}),
            ...relaysListView(),
          });
        });
      }

      if (action === 'models' && req.method === 'POST') {
        const b = await readJsonBody(req, res, MAX_BODY_RELAY);
        if (!b) return;
        const baseUrl = String(b.baseUrl || targetRelay.baseUrl || '').trim();
        const keyRes = resolveRelayKey(targetRelay, baseUrl, b.apiKey);
        if (!keyRes.ok) return send(res, 400, { ok: false, msg: keyRes.msg });
        const proxyRes = b.proxy !== undefined
          ? resolveProxyValue(b.proxy, targetRelay.proxy || '')
          : { ok: true, proxy: targetRelay.proxy || '' };
        if (!proxyRes.ok) return send(res, 400, { ok: false, msg: proxyRes.msg });
        const r = await discoverModels({
          baseUrl,
          apiKey: keyRes.apiKey,
          auth: b.auth || targetRelay.auth || 'auto',
          proxy: proxyRes.proxy,
          protocol: b.protocol || targetRelay.protocol || 'auto',
        }, targetRelay, b.previewOnly === true);
        if (b.previewOnly !== true && r.ok && !r.modelsProtocol && r.resolvedAuth && sameOriginUrl(baseUrl, targetRelay.baseUrl)) {
          targetRelay.resolvedAuth = r.resolvedAuth;
          saveSettings(cfg);
        }
        return send(res, 200, r);
      }

      if (action === 'probe' && req.method === 'POST') {
        const b = await readJsonBody(req, res, MAX_BODY_RELAY);
        if (!b) return;
        const baseUrl = String(b.baseUrl || targetRelay.baseUrl || '').trim();
        const keyRes = resolveRelayKey(targetRelay, baseUrl, b.apiKey);
        if (!keyRes.ok) return send(res, 400, { ok: false, msg: keyRes.msg });
        const model = String(b.model || targetRelay.model || '').trim();
        const proxyRes = b.proxy !== undefined
          ? resolveProxyValue(b.proxy, targetRelay.proxy || '')
          : { ok: true, proxy: targetRelay.proxy || '' };
        if (!proxyRes.ok) return send(res, 400, { ok: false, msg: proxyRes.msg });
        const r = await probeRelayProtocols({
          protocol: targetRelay.protocol === 'auto' ? b.protocol : targetRelay.protocol,
          baseUrl,
          apiKey: keyRes.apiKey,
          auth: b.auth || targetRelay.auth || 'auto',
          proxy: proxyRes.proxy,
          model,
        });
        if (b.previewOnly !== true && r.ok && sameOriginUrl(baseUrl, targetRelay.baseUrl)) {
          targetRelay.detectedProtocols = r.detectedProtocols;
          if (r.resolvedAuth) targetRelay.resolvedAuth = r.resolvedAuth;
          saveSettings(cfg);
        }
        return send(res, 200, r);
      }

      if (action === 'apply' && req.method === 'POST') {
        return await mutateRelay(undefined, async (b) => {
          const targetAgentId = typeof b.agent === 'string' && b.agent.trim() ? b.agent.trim() : null;
          if (targetAgentId && !AGENT_BY_ID[targetAgentId]) return send(res, 400, { ok: false, msg: '未知 agent' });
          if (targetAgentId === 'gemini' && typeof b.model === 'string' && b.model.length > 200) return send(res, 400, { ok: false, msg: 'Gemini 模型 ID 超过 200 字符' });
          if (b.protocol !== undefined && !RELAY_PROTOCOLS.includes(b.protocol)) return send(res, 400, { ok: false, msg: '未知协议' });
          const protoOverride = b.protocol || '';
          const modelOverride = typeof b.model === 'string' ? b.model.trim() : undefined;
          const resApply = await applyRelaysToAgentsInner({
            targetRelayId: targetRelay.id,
            onlyAgentId: targetAgentId,
            protocolOverride: protoOverride,
            modelOverride,
          });
          return send(res, 200, {
            ok: true,
            msg: formatApplyMessage(resApply, `已应用「${targetRelay.name}」`),
            ...resApply,
          });
        });
      }
    }

    if (pathname === '/api/relay/probe' && req.method === 'POST') {
      const b = await readJsonBody(req, res, MAX_BODY_RELAY);
      if (!b) return;
      // 新建草稿（draftOnly: true）禁止读取或回写默认站，防止密钥复用或污染默认站探测结果
      const targetRelay = b.draftOnly === true
        ? null
        : (b.relayId ? getRelayById(String(b.relayId)) : getDefaultRelay());
      const baseUrl = String(b.baseUrl || targetRelay?.baseUrl || '').trim();
      const keyRes = resolveRelayKey(targetRelay, baseUrl, b.apiKey);
      if (!keyRes.ok) return send(res, 400, { ok: false, msg: keyRes.msg });
      const model = String(b.model || targetRelay?.model || '').trim();
      const proxyRes = b.proxy !== undefined
        ? resolveProxyValue(b.proxy, targetRelay?.proxy || '')
        : { ok: true, proxy: targetRelay?.proxy || '' };
      if (!proxyRes.ok) return send(res, 400, { ok: false, msg: proxyRes.msg });
      const r = await probeRelayProtocols({
        protocol: targetRelay && targetRelay.protocol !== 'auto' ? targetRelay.protocol : b.protocol,
        baseUrl,
        apiKey: keyRes.apiKey,
        auth: b.auth || targetRelay?.auth || 'auto',
        proxy: proxyRes.proxy,
        model,
      });
      if (r.ok && targetRelay && sameOriginUrl(baseUrl, targetRelay.baseUrl)) {
        targetRelay.detectedProtocols = r.detectedProtocols;
        if (r.resolvedAuth) targetRelay.resolvedAuth = r.resolvedAuth;
        saveSettings(cfg);
      }
      return send(res, 200, r);
    }

    // ---------- 兼容旧版单模板 API 别名 ----------
    if (pathname === '/api/relay/models' && req.method === 'POST') {
      const b = await readJsonBody(req, res, MAX_BODY_RELAY);
      if (!b) return;
      // 新建草稿（draftOnly: true）禁止读取或回写默认站
      const targetRelay = b.draftOnly === true
        ? null
        : (b.relayId ? getRelayById(String(b.relayId)) : getDefaultRelay());
      const baseUrl = String(b.baseUrl || targetRelay?.baseUrl || '').trim();
      const keyRes = resolveRelayKey(targetRelay, baseUrl, b.apiKey);
      if (!keyRes.ok) return send(res, 400, { ok: false, msg: keyRes.msg });
      const proxyRes = b.proxy !== undefined
        ? resolveProxyValue(b.proxy, targetRelay?.proxy || '')
        : { ok: true, proxy: targetRelay?.proxy || '' };
      if (!proxyRes.ok) return send(res, 400, { ok: false, msg: proxyRes.msg });
      return send(res, 200, await discoverModels({
        baseUrl,
        apiKey: keyRes.apiKey,
        auth: b.auth || targetRelay?.auth || 'auto',
        proxy: proxyRes.proxy,
        protocol: b.protocol || targetRelay?.protocol || 'auto',
      }, targetRelay, b.previewOnly === true));
    }
    if (pathname === '/api/relay/template' && req.method === 'GET') {
      return send(res, 200, relayTemplateView());
    }
    if (pathname === '/api/relay/template' && req.method === 'POST') {
      const b = await readJsonBody(req, res, MAX_BODY_RELAY);
      if (!b) return;
      return await withRelayApplyLock(async () => {
        const prev = (b.id && getRelayById(String(b.id))) || getDefaultRelay();
        const v = validateRelayPayload(b, prev);
        if (!v.ok) return send(res, 400, { ok: false, msg: v.msg });
        const now = new Date().toISOString();
        let relay;
        if (prev) {
          relay = normalizeRelayEntry({ ...prev, ...v.data, id: prev.id, createdAt: prev.createdAt, updatedAt: now }, prev.id, v.data.name);
        } else {
          relay = normalizeRelayEntry({ ...v.data, id: 'default', name: v.data.name || '默认中转站', createdAt: now, updatedAt: now }, 'default', '默认中转站');
        }
        saveRelay(relay);
        const resApply = await applyRelaysToAgentsInner({ targetRelayId: relay.id });
        return send(res, 200, {
          ok: true,
          msg: `模板已保存并${formatApplyMessage(resApply, '应用')}`,
          applied: resApply.applied,
          skipped: resApply.skipped,
          effectiveProtocols: resApply.effectiveProtocols,
          syncedProviders: resApply.syncedProviders,
          template: relayTemplateView(),
        });
      });
    }
    if (pathname === '/api/relay/template/apply' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      return await withRelayApplyLock(async () => {
        const targetRelay = b.relayId ? getRelayById(String(b.relayId)) : getDefaultRelay();
        if (!targetRelay || !targetRelay.baseUrl) return send(res, 400, { ok: false, msg: '尚未保存中转站模板' });
        const targetId = typeof b.agent === 'string' && b.agent.trim() ? b.agent.trim() : null;
        if (targetId && !AGENT_BY_ID[targetId]) return send(res, 400, { ok: false, msg: '未知 agent' });
        if (targetId === 'gemini' && typeof b.model === 'string' && b.model.length > 200) return send(res, 400, { ok: false, msg: 'Gemini 模型 ID 超过 200 字符' });
        if (b.protocol !== undefined && !RELAY_PROTOCOLS.includes(b.protocol)) return send(res, 400, { ok: false, msg: '未知协议' });
        const protoOverride = b.protocol || '';
        const modelOverride = typeof b.model === 'string' ? b.model.trim() : undefined;
        const resApply = await applyRelaysToAgentsInner({
          targetRelayId: targetRelay.id,
          onlyAgentId: targetId,
          protocolOverride: protoOverride,
          modelOverride,
        });
        return send(res, 200, {
          ok: true,
          msg: formatApplyMessage(resApply),
          ...resApply,
        });
      });
    }

    if (pathname === '/api/orca/auth/status' && req.method === 'GET') {
      const st = await getOrcaAuthStatusSmart();
      const allowedLoginOrigins = configuredOrcaCloudLoginOrigins(orcaEnv());
      return send(res, 200, { ok: true, ...st, allowedLoginOrigins, login: authLoginState });
    }
    if (pathname === '/api/orca/auth/login' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const env = orcaEnv();
      const allowedOrigins = configuredOrcaCloudLoginOrigins(env);
      const probe = await orcaRpc.probe();
      if (probe.available && hasCapability(probe.capabilities, ORCA_CAP_SERVER_SIGN_IN)) {
        stopAuthLogin();
        const approveInBrowser = b.approveInBrowser !== false && hasCapability(probe.capabilities, ORCA_CAP_APPROVE_IN_BROWSER);
        orcaAuthRpcFlow = { flowId: '', revision: 0, mode: approveInBrowser ? 'approve' : 'paste', state: '', redirectUri: '', abort: false, polling: false };
        authLoginState = {
          running: true,
          mode: approveInBrowser ? 'approve' : 'paste',
          url: '',
          code: '',
          startedAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + ORCA_AUTH_TTL_MS).toISOString(),
          allowedOrigins,
          message: '正在发起 Orca Cloud 登录…',
          error: '',
        };
        try {
          const snap = await orcaRpc.call('orcaAccount.signIn.start', {
            switchAccount: b.switchAccount === true,
            approveInBrowser,
          }, { timeoutMs: 12000 });
          applyOrcaRpcSignInSnapshot(snap, allowedOrigins);
          if (snap?.flowId && !['signedIn', 'failed', 'cancelled'].includes(snap?.phase)) {
            pollOrcaRpcSignIn(snap.flowId, allowedOrigins);
          }
          return send(res, 200, { ok: !authLoginState.error, mode: 'rpc', login: authLoginState });
        } catch (e) {
          const msg = redactSecrets(String(e?.message || e)).slice(0, 240);
          authLoginState = { ...authLoginState, running: false, expiresAt: null, error: msg, message: `登录失败：${msg}` };
          return send(res, 502, { ok: false, mode: 'rpc', msg: authLoginState.message, login: authLoginState });
        }
      }
      const st = startAuthLogin();
      return send(res, 200, { ok: true, mode: 'cli', login: st });
    }
    if (pathname === '/api/orca/auth/login/code' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const rawCode = typeof b.code === 'string' ? b.code.replace(/[\r\n]+/g, '').trim() : '';
      if (!rawCode || rawCode.length > 4096 || /[\s\x00-\x1f\x7f]/.test(rawCode)) {
        return send(res, 400, { ok: false, nonDestructive: true, msg: '授权码格式不正确（请去除空格或换行后重试）' });
      }
      if (!orcaAuthRpcFlow.flowId || orcaAuthRpcFlow.mode !== 'paste') {
        return send(res, 409, { ok: false, msg: '当前没有等待授权码的 Orca Cloud 登录流程' });
      }
      try {
        const snap = await orcaRpc.call('orcaAccount.signIn.complete', {
          flowId: orcaAuthRpcFlow.flowId,
          code: rawCode,
          state: orcaAuthRpcFlow.state,
          redirectUri: orcaAuthRpcFlow.redirectUri,
        }, { timeoutMs: 12000 });
        applyOrcaRpcSignInSnapshot(snap, configuredOrcaCloudLoginOrigins(orcaEnv()));
        return send(res, 200, { ok: !authLoginState.error, login: authLoginState });
      } catch (e) {
        const msg = redactSecrets(String(e?.message || e)).slice(0, 240);
        return send(res, 400, { ok: false, nonDestructive: true, msg: `提交授权码失败：${msg}`, login: authLoginState });
      }
    }
    if (pathname === '/api/orca/auth/login/cancel' && req.method === 'POST') {
      if (orcaAuthRpcFlow.flowId) {
        const flowId = orcaAuthRpcFlow.flowId;
        orcaAuthRpcFlow.abort = true;
        orcaAuthRpcFlow.flowId = '';
        await orcaRpc.call('orcaAccount.signIn.cancel', { flowId }, { timeoutMs: 6000 }).catch(() => {});
        orcaAuthRpcFlow = { flowId: '', revision: 0, mode: 'approve', state: '', redirectUri: '', abort: false, polling: false };
        authLoginState = { ...authLoginState, running: false, url: '', code: '', expiresAt: null, message: '已取消登录' };
        return send(res, 200, { ok: true, login: authLoginState });
      }
      stopAuthLogin();
      return send(res, 200, { ok: true, login: authLoginState });
    }
    if (pathname === '/api/orca/auth/org' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const orgId = typeof b.orgId === 'string' ? b.orgId.trim() : '';
      if (!orgId || orgId.length > 256) return send(res, 400, { ok: false, msg: '组织 ID 不合法' });
      try {
        const resOrg = await orcaRpc.call('orcaAccount.selectOrg', { orgId }, { timeoutMs: 10000 });
        const probe = await orcaRpc.probe();
        return send(res, 200, { ok: true, msg: '已切换组织', ...mapOrcaAccountStatus(resOrg, probe.capabilities) });
      } catch (e) {
        return send(res, 400, { ok: false, msg: redactSecrets(String(e?.message || e)).slice(0, 240) });
      }
    }
    if (pathname === '/api/orca/auth/logout' && req.method === 'POST') {
      if (orcaAuthRpcFlow.flowId) {
        const fid = orcaAuthRpcFlow.flowId;
        orcaAuthRpcFlow.abort = true;
        orcaAuthRpcFlow.flowId = '';
        await orcaRpc.call('orcaAccount.signIn.cancel', { flowId: fid }, { timeoutMs: 5000 }).catch(() => {});
      }
      stopAuthLogin();
      const probe = await orcaRpc.probe();
      if (probe.available && hasCapability(probe.capabilities, ORCA_CAP_SERVER_SIGN_IN)) {
        try {
          await orcaRpc.call('orcaAccount.signOut', null, { timeoutMs: 12000 });
          return send(res, 200, { ok: true, msg: '已退出 Orca Cloud 登录' });
        } catch (e) {
          return send(res, 502, { ok: false, msg: `退出失败：${redactSecrets(String(e?.message || e)).slice(0, 200)}` });
        }
      }
      const r = await runOrcaCli(['auth', 'logout', '--json'], 15000);
      return send(res, 200, { ok: r.ok, msg: r.ok ? '已退出 Orca Cloud 登录' : `退出失败：${redactSecrets(r.err || r.out || '').slice(0, 200)}` });
    }

    // ---------- 连接器：GitHub / Linear / Slack（bots.connect.* / bots.github.* / bots.linear.*） ----------
    // 注意：bots.connectors 实测需要 bot chat 上下文（"Run this from a bot's chat."），此处不调用它。
    if (pathname === '/api/orca/connectors/status' && req.method === 'GET') {
      const probe = await orcaRpc.probe();
      if (!probe.available) {
        return send(res, 200, {
          ok: true,
          rpcAvailable: false,
          message: 'Orca 服务端尚未就绪，请启动服务后刷新。',
          connectors: {
            github: { available: false, linked: false, accounts: [], message: 'Orca 服务端未运行', trip: defaultConnectorTrip('github') },
            linear: { available: false, linked: false, accounts: [], message: 'Orca 服务端未运行', trip: defaultConnectorTrip('linear') },
            slack: { available: false, linked: false, accounts: [], message: 'Orca 服务端未运行', trip: defaultConnectorTrip('slack') },
          },
        });
      }
      const readState = async (source, method) => {
        try {
          const r = await orcaRpc.call(method, null, { timeoutMs: 6000 });
          if (r && r.ok === false) {
            return { available: false, linked: false, accounts: [], message: mapConnectorErrorMessage(source, r.error, ''), trip: connectorTrips.get(source) || defaultConnectorTrip(source) };
          }
          const val = r?.value || r || {};
          const list = source === 'github'
            ? (Array.isArray(val.users) ? val.users : (val.user ? [val.user] : (val.linked ? [val.linked] : [])))
            : (Array.isArray(val.workspaces) ? val.workspaces : (val.workspace ? [val.workspace] : []));
          const accounts = list.map((item) => ({
            id: String(item?.userId || item?.id || item?.workspaceId || ''),
            label: String(item?.handle || item?.login || item?.name || item?.urlKey || item?.userId || '已连接'),
            workspaceId: typeof item?.workspaceId === 'string' ? item.workspaceId : (typeof item?.id === 'string' ? item.id : ''),
            userId: typeof item?.userId === 'string' ? item.userId : '',
          })).filter((x) => x.label);
          return { available: true, linked: accounts.length > 0, accounts, message: '', trip: connectorTrips.get(source) || defaultConnectorTrip(source) };
        } catch (e) {
          return { available: false, linked: false, accounts: [], message: mapConnectorErrorMessage(source, e?.code, e?.message), trip: connectorTrips.get(source) || defaultConnectorTrip(source) };
        }
      };
      const [github, linear] = await Promise.all([
        readState('github', 'bots.github.state'),
        readState('linear', 'bots.linear.state'),
      ]);
      const slack = {
        available: true,
        linked: false,
        requiresTeamSharing: true,
        accounts: [],
        message: 'Slack 绑定需要当前 Orca 账号开启团队共享（Team Sharing）；可点击发起尝试绑定，若未开启会如实提示。',
        trip: connectorTrips.get('slack') || defaultConnectorTrip('slack'),
      };
      return send(res, 200, {
        ok: true,
        rpcAvailable: true,
        capabilities: probe.capabilities,
        note: '请在 10 分钟内完成授权。回调地址含一次性凭据，只能粘贴到此控制台。',
        connectors: { github, linear, slack },
      });
    }
    if (pathname === '/api/orca/connectors/connect/start' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const source = typeof b.source === 'string' ? b.source.trim() : '';
      if (!isValidConnectorSource(source)) return send(res, 400, { ok: false, msg: '仅支持 github / linear / slack 连接器' });
      try {
        const loopback = { port: crypto.randomInt(49152, 65536), nonce: crypto.randomBytes(32).toString('base64url') };
        const resStart = await orcaRpc.call('bots.connect.start', {
          clientLoopback: loopback,
          source,
          switchAccount: b.switchAccount === true,
          returnTo: 'client',
        }, { timeoutMs: 12000 });
        if (!resStart || resStart.ok === false || !resStart.value?.authorizeUrl) {
          const msg = mapConnectorErrorMessage(source, resStart?.error, resStart?.message);
          return send(res, 400, { ok: false, msg });
        }
        const trip = {
          tripId: String(resStart.value.tripId || ''),
          source,
          running: true,
          url: String(resStart.value.authorizeUrl),
          expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
          loopback: resStart.value.clientLoopback === true,
          message: resStart.value.clientLoopback === true
            ? '授权后浏览器可能提示无法连接，这是预期现象。点地址栏，全选复制 http://127.0.0.1 或 localhost 开头的完整地址，返回此处粘贴。若只提示打开 Orca 或无法复制完整地址，请取消连接并重新发起，复制新的授权链接到电脑浏览器重试。'
            : '当前服务未启用本机回调。若只能打开手机 Orca，取消后尝试长按「打开 Orca」复制链接。无法复制时请取消本次连接，改从 Orca 客户端发起。',
          error: '',
        };
        // Keep the challenge out of the public status response.
        if (trip.loopback) Object.defineProperty(trip, 'challenge', { value: loopback });
        connectorTrips.set(source, trip);
        return send(res, 200, { ok: true, trip });
      } catch (e) {
        const msg = mapConnectorErrorMessage(source, e?.code, e?.message);
        return send(res, 400, { ok: false, msg });
      }
    }
    if (pathname === '/api/orca/connectors/connect/redeem' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const source = typeof b.source === 'string' ? b.source.trim() : '';
      if (!isValidConnectorSource(source)) return send(res, 400, { ok: false, msg: '仅支持 github / linear / slack 连接器' });
      const trip = connectorTrips.get(source);
      if (!trip?.running || Date.parse(trip.expiresAt) <= Date.now()) {
        return send(res, 400, { ok: false, msg: '连接已失效，请取消后重新发起。' });
      }
      const parsed = trip.loopback ? parseConnectorCallback(b.input, trip.challenge) : parseConnectorRedeemInput(b.input, source);
      if (!parsed.ok) {
        return send(res, 400, { ok: false, nonDestructive: true, msg: parsed.msg });
      }
      try {
        const r = await orcaRpc.call('bots.connect.redeem', { source, result: parsed.result }, { timeoutMs: 15000 });
        if (!r || r.ok === false) {
          const msg = mapConnectorErrorMessage(source, r?.error, r?.message);
          const nonDestructive = !['expired', 'wrong_account', 'not_a_member'].includes(r?.error);
          if (!nonDestructive) connectorTrips.set(source, { ...defaultConnectorTrip(source), message: msg, error: r?.error || '' });
          return send(res, 400, { ok: false, nonDestructive, msg });
        }
        connectorTrips.set(source, { ...defaultConnectorTrip(source), message: `${source} 连接成功` });
        const identity = r.value?.identity;
        return send(res, 200, {
          ok: true,
          msg: `${source} 连接成功`,
          identity: identity ? { name: identity.name || '', handle: identity.handle || '' } : null,
          install: r.value?.install || 'none',
        });
      } catch (e) {
        return send(res, 502, { ok: false, nonDestructive: true, msg: mapConnectorErrorMessage(source, e?.code, e?.message) });
      }
    }
    if (pathname === '/api/orca/connectors/connect/cancel' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const source = typeof b.source === 'string' ? b.source.trim() : '';
      if (!isValidConnectorSource(source)) return send(res, 400, { ok: false, msg: '仅支持 github / linear / slack 连接器' });
      await orcaRpc.call('bots.connect.cancel', { source }, { timeoutMs: 6000 }).catch(() => {});
      connectorTrips.set(source, { ...defaultConnectorTrip(source), message: '已取消连接' });
      return send(res, 200, { ok: true, trip: connectorTrips.get(source) });
    }
    if (pathname === '/api/orca/connectors/unlink' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const source = typeof b.source === 'string' ? b.source.trim() : '';
      if (!['github', 'linear'].includes(source)) return send(res, 400, { ok: false, msg: '仅支持解绑 github / linear' });
      try {
        if (source === 'github') {
          const params = typeof b.userId === 'string' && b.userId.trim() ? { userId: b.userId.trim() } : {};
          const r = await orcaRpc.call('bots.github.unlink', params, { timeoutMs: 10000 });
          if (r?.ok === false) return send(res, 400, { ok: false, msg: mapConnectorErrorMessage(source, r.error, '') });
        } else {
          const workspaceId = typeof b.workspaceId === 'string' ? b.workspaceId.trim() : '';
          if (!workspaceId) return send(res, 400, { ok: false, msg: '缺少 Linear workspaceId' });
          const r = await orcaRpc.call('bots.linear.unlink', { workspaceId }, { timeoutMs: 10000 });
          if (r?.ok === false) return send(res, 400, { ok: false, msg: mapConnectorErrorMessage(source, r.error, '') });
        }
        return send(res, 200, { ok: true, msg: `已解绑 ${source}` });
      } catch (e) {
        return send(res, 502, { ok: false, msg: mapConnectorErrorMessage(source, e?.code, e?.message) });
      }
    }

    // ---------- Google 连接器（google.*） ----------
    if (pathname === '/api/orca/google/status' && req.method === 'GET') {
      const probe = await orcaRpc.probe();
      if (!probe.available || !hasCapability(probe.capabilities, ORCA_CAP_GOOGLE_CONNECT)) {
        return send(res, 200, {
          ok: true,
          rpcAvailable: probe.available,
          supported: false,
          hasClient: false,
          accounts: [],
          message: probe.available ? '当前 Orca 版本不支持 Google 连接' : 'Orca 服务端未运行',
          login: publicGoogleFlow(googleSignInFlow),
        });
      }
      try {
        const resG = await orcaRpc.call('google.status', {}, { timeoutMs: 8000 });
        const accounts = Array.isArray(resG?.accounts)
          ? resG.accounts.map((a) => ({
              email: typeof a?.email === 'string' ? a.email : '',
              status: typeof a?.status === 'string' ? a.status : 'unknown',
              services: Array.isArray(a?.services) ? a.services : [],
              reason: typeof a?.reason === 'string' ? redactSecrets(a.reason).slice(0, 200) : '',
            })).filter((a) => a.email)
          : [];
        const client = resG?.client && typeof resG.client === 'object'
          ? { clientId: String(resG.client.clientId || ''), projectId: String(resG.client.projectId || ''), source: String(resG.client.source || '') }
          : null;
        return send(res, 200, {
          ok: true,
          rpcAvailable: true,
          supported: true,
          hasClient: Boolean(client),
          client,
          keyCheck: typeof resG?.keyCheck === 'string' ? resG.keyCheck : null,
          defaultAccount: typeof resG?.defaultAccount === 'string' ? resG.defaultAccount : null,
          accounts,
          login: publicGoogleFlow(googleSignInFlow),
        });
      } catch (e) {
        return send(res, 200, {
          ok: true,
          rpcAvailable: true,
          supported: false,
          hasClient: false,
          accounts: [],
          message: redactSecrets(String(e?.message || e)).slice(0, 200),
          login: publicGoogleFlow(googleSignInFlow),
        });
      }
    }
    if (pathname === '/api/orca/google/client/import' && req.method === 'POST') {
      const b = await readJsonBody(req, res, 96 * 1024);
      if (!b) return;
      const checked = validateGoogleDesktopClientJson(b.file);
      if (!checked.ok) return send(res, 400, { ok: false, msg: checked.msg });
      try {
        const resImp = await orcaRpc.call('google.client.import', { file: checked.file }, { timeoutMs: 12000 });
        const client = resImp?.client || { clientId: checked.clientId, projectId: checked.projectId };
        return send(res, 200, { ok: true, msg: '已导入 Google Desktop App Client JSON', client: { clientId: String(client.clientId || ''), projectId: String(client.projectId || '') } });
      } catch (e) {
        return send(res, 400, { ok: false, msg: `导入失败：${redactSecrets(String(e?.message || e)).slice(0, 240)}` });
      }
    }
    if (pathname === '/api/orca/google/signin/start' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const allowedServices = ['gmail', 'calendar', 'files'];
      const services = Array.isArray(b.services) && b.services.length
        ? b.services.filter((s) => allowedServices.includes(s))
        : undefined;
      const account = typeof b.account === 'string' && b.account.trim() ? b.account.trim() : undefined;
      if (googleSignInFlow.flowId && googleSignInFlow.running) {
        googleSignInFlow.abort = true;
        await orcaRpc.call('google.signIn.cancel', { flowId: googleSignInFlow.flowId }, { timeoutMs: 4000 }).catch(() => {});
      }
      googleSignInFlow = { ...defaultGoogleFlowState(), running: true, services: services || allowedServices, message: '正在生成 Google 授权链接…' };
      try {
        const snap = await orcaRpc.call('google.signIn.start', {
          ...(services && services.length ? { services } : {}),
          ...(account ? { account } : {}),
        }, { timeoutMs: 12000 });
        applyGoogleSnap(snap);
        if (snap?.flowId && !['signedIn', 'failed', 'cancelled'].includes(snap?.phase)) {
          pollGoogleSignIn(snap.flowId);
        }
        return send(res, 200, { ok: !googleSignInFlow.error, login: publicGoogleFlow(googleSignInFlow) });
      } catch (e) {
        const msg = redactSecrets(String(e?.message || e)).slice(0, 240);
        googleSignInFlow = { ...defaultGoogleFlowState(), message: `发起 Google 授权失败：${msg}`, error: msg };
        return send(res, 400, { ok: false, msg: googleSignInFlow.message, login: publicGoogleFlow(googleSignInFlow) });
      }
    }
    if (pathname === '/api/orca/google/signin/finish' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      if (!googleSignInFlow.flowId || !googleSignInFlow.running) {
        return send(res, 409, { ok: false, msg: '当前没有进行中的 Google 授权流程，请先点击发起授权' });
      }
      const address = typeof b.address === 'string' ? b.address.replace(/[\r\n]+/g, '').trim() : '';
      if (!address || address.length > 8192) {
        return send(res, 400, { ok: false, nonDestructive: true, msg: '请粘贴浏览器地址栏的完整回调地址（http://127.0.0.1:...）' });
      }
      try {
        const parsed = new URL(address);
        if (parsed.protocol !== 'http:' || parsed.username || parsed.password || parsed.hash) {
          return send(res, 400, { ok: false, nonDestructive: true, msg: 'Google 回调地址应为 http://127.0.0.1:<端口>/google/callback?...，请重新复制' });
        }
        if (googleSignInFlow.redirectUri) {
          const exp = new URL(googleSignInFlow.redirectUri);
          if (parsed.host !== exp.host || parsed.pathname !== exp.pathname) {
            return send(res, 400, { ok: false, nonDestructive: true, msg: '回调地址与本次 Google 授权会话不匹配，请重新复制（当前授权流程未中断）' });
          }
        }
      } catch {
        return send(res, 400, { ok: false, nonDestructive: true, msg: '无法解析回调地址，请粘贴完整 URL（当前授权流程未中断）' });
      }
      try {
        const snap = await orcaRpc.call('google.finishSignIn', { flowId: googleSignInFlow.flowId, address }, { timeoutMs: 15000 });
        applyGoogleSnap(snap);
        return send(res, 200, { ok: !googleSignInFlow.error, login: publicGoogleFlow(googleSignInFlow) });
      } catch (e) {
        const msg = redactSecrets(String(e?.message || e)).slice(0, 240);
        // 错粘贴 URL 绝不销毁活跃 flow
        return send(res, 400, { ok: false, nonDestructive: true, msg: `校验回调地址未通过：${msg}`, login: publicGoogleFlow(googleSignInFlow) });
      }
    }
    if (pathname === '/api/orca/google/signin/cancel' && req.method === 'POST') {
      if (googleSignInFlow.flowId) {
        const fid = googleSignInFlow.flowId;
        googleSignInFlow.abort = true;
        await orcaRpc.call('google.signIn.cancel', { flowId: fid }, { timeoutMs: 6000 }).catch(() => {});
      }
      googleSignInFlow = { ...defaultGoogleFlowState(), message: '已取消 Google 授权' };
      return send(res, 200, { ok: true, login: publicGoogleFlow(googleSignInFlow) });
    }
    if (pathname === '/api/orca/google/disconnect' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const account = typeof b.account === 'string' && b.account.trim() ? b.account.trim() : undefined;
      try {
        await orcaRpc.call('google.disconnect', { ...(account ? { account } : {}), revoke: b.revoke === true }, { timeoutMs: 12000 });
        return send(res, 200, { ok: true, msg: '已断开 Google 账号连接' });
      } catch (e) {
        return send(res, 400, { ok: false, msg: `断开失败：${redactSecrets(String(e?.message || e)).slice(0, 200)}` });
      }
    }

    // ---------- MCP OAuth（mcpServers.*，含无桌面 no-keyring 优雅降级） ----------
    if (pathname === '/api/orca/mcp/status' && req.method === 'GET') {
      const probe = await orcaRpc.probe();
      if (!probe.available || !hasCapability(probe.capabilities, ORCA_CAP_MCP_SERVERS)) {
        return send(res, 200, {
          ok: true,
          rpcAvailable: probe.available,
          supported: false,
          servers: [],
          message: probe.available ? '当前 Orca 版本不支持 MCP 服务管理' : 'Orca 服务端未运行',
        });
      }
      try {
        const resM = await orcaRpc.call('mcpServers.list', {}, { timeoutMs: 8000 });
        const list = Array.isArray(resM?.servers) ? resM.servers : [];
        const servers = list
          .map(sanitizeMcpServerPublicView)
          .filter(Boolean)
          .map((s) => ({
            ...s,
            login: mcpSignInFlows.has(s.id) ? publicMcpFlow(mcpSignInFlows.get(s.id)) : null,
          }));
        return send(res, 200, { ok: true, rpcAvailable: true, supported: true, servers });
      } catch (e) {
        return send(res, 200, { ok: true, rpcAvailable: true, supported: false, servers: [], message: redactSecrets(String(e?.message || e)).slice(0, 200) });
      }
    }
    if (pathname === '/api/orca/mcp/signin/start' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const id = typeof b.id === 'string' ? b.id.trim() : '';
      if (!isValidMcpServerId(id)) return send(res, 400, { ok: false, msg: 'MCP 服务 ID 不合法' });
      try {
        const snap = await orcaRpc.call('mcpServers.signIn.start', { id, mode: 'paste' }, { timeoutMs: 12000 });
        const cur = applyMcpSnap(id, snap);
        if (snap?.state === 'failed') {
          return send(res, 200, { ok: false, degraded: cur.degraded, msg: cur.message, login: publicMcpFlow(cur) });
        }
        return send(res, 200, { ok: true, login: publicMcpFlow(cur) });
      } catch (e) {
        const mapped = mapMcpSignInError(e?.code, e?.message);
        const cur = { flowId: '', revision: 0, running: false, url: '', redirectUri: '', expiresAt: null, message: mapped.msg, error: mapped.code, degraded: mapped.degraded, abort: false, polling: false };
        mcpSignInFlows.set(id, cur);
        return send(res, mapped.degraded ? 200 : 400, { ok: false, degraded: mapped.degraded, msg: mapped.msg, login: publicMcpFlow(cur) });
      }
    }
    if (pathname === '/api/orca/mcp/signin/finish' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const id = typeof b.id === 'string' ? b.id.trim() : '';
      if (!isValidMcpServerId(id)) return send(res, 400, { ok: false, msg: 'MCP 服务 ID 不合法' });
      const cur = mcpSignInFlows.get(id);
      if (!cur || !cur.flowId || !cur.running) {
        return send(res, 409, { ok: false, msg: '当前没有进行中的 MCP OAuth 授权流程' });
      }
      const parsed = extractMcpCallbackQuery(b.callbackUrl, cur.redirectUri);
      if (!parsed.ok) {
        return send(res, 400, { ok: false, nonDestructive: true, msg: parsed.msg, login: publicMcpFlow(cur) });
      }
      try {
        const snap = await orcaRpc.call('mcpServers.signIn.finish', { flowId: cur.flowId, query: parsed.query }, { timeoutMs: 15000 });
        const next = applyMcpSnap(id, snap);
        return send(res, 200, { ok: next.error === '', degraded: next.degraded, msg: next.message, login: publicMcpFlow(next) });
      } catch (e) {
        const mapped = mapMcpSignInError(e?.code, e?.message);
        return send(res, 400, { ok: false, nonDestructive: true, degraded: mapped.degraded, msg: mapped.msg, login: publicMcpFlow(cur) });
      }
    }
    if (pathname === '/api/orca/mcp/signin/cancel' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const id = typeof b.id === 'string' ? b.id.trim() : '';
      if (!isValidMcpServerId(id)) return send(res, 400, { ok: false, msg: 'MCP 服务 ID 不合法' });
      const cur = mcpSignInFlows.get(id);
      if (cur?.flowId) {
        await orcaRpc.call('mcpServers.signIn.cancel', { flowId: cur.flowId }, { timeoutMs: 6000 }).catch(() => {});
      }
      const cleared = { flowId: '', revision: 0, running: false, url: '', redirectUri: '', expiresAt: null, message: '已取消 MCP OAuth 授权', error: '', degraded: false, abort: true, polling: false };
      mcpSignInFlows.set(id, cleared);
      return send(res, 200, { ok: true, login: publicMcpFlow(cleared) });
    }
    if (pathname === '/api/orca/mcp/signout' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const id = typeof b.id === 'string' ? b.id.trim() : '';
      if (!isValidMcpServerId(id)) return send(res, 400, { ok: false, msg: 'MCP 服务 ID 不合法' });
      try {
        await orcaRpc.call('mcpServers.signOut', { id }, { timeoutMs: 10000 });
        mcpSignInFlows.delete(id);
        return send(res, 200, { ok: true, msg: '已退出 MCP OAuth 登录' });
      } catch (e) {
        return send(res, 400, { ok: false, msg: `退出失败：${redactSecrets(String(e?.message || e)).slice(0, 200)}` });
      }
    }

    if (pathname === '/api/orca/gh/status' && req.method === 'GET') {
      const st = await getGhAuthStatus();
      return send(res, 200, { ok: true, ...st, loginState: ghLoginState });
    }
    if (pathname === '/api/orca/gh/login' && req.method === 'POST') {
      const st = startGhLogin();
      return send(res, 200, { ok: true, login: st });
    }
    if (pathname === '/api/orca/gh/login/cancel' && req.method === 'POST') {
      stopGhLogin();
      return send(res, 200, { ok: true, login: ghLoginState });
    }
    if (pathname === '/api/orca/gh/login/token' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      // 先校验格式，格式不合法时绝不中断正在进行的设备码流程。
      const checked = validateGhPatInput(b.token);
      if (!checked.ok) return send(res, 400, { ok: false, msg: checked.msg });
      if (!ghBinary()) return send(res, 400, { ok: false, msg: '未安装 GitHub CLI (gh)' });
      stopGhLogin();
      ensureGhShim();
      const tok = checked.token;
      const r = await runGhWithStdin(['auth', 'login', '--hostname', 'github.com', '--with-token'], `${tok}\n`, 15000);
      const scrubTok = (s) => redactSecrets(String(s ?? '').split(tok).join('[REDACTED_PAT]'));
      if (!r.ok) {
        const errMsg = scrubTok((r.err || r.out || '').trim()).slice(0, 240) || `登录失败（退出码 ${r.code}）`;
        appendLog(`[console] gh PAT 登录失败：code=${r.code}`);
        return send(res, 400, { ok: false, msg: errMsg });
      }
      appendLog('[console] 已通过 Fine-grained PAT 登录 GitHub CLI');
      const st = await getGhAuthStatus();
      return send(res, 200, { ok: true, msg: '已通过 Fine-grained PAT 登录 GitHub CLI', status: { ...st, loginState: ghLoginState } });
    }
    if (pathname === '/api/orca/gh/logout' && req.method === 'POST') {
      stopGhLogin();
      if (!ghBinary()) return send(res, 400, { ok: false, msg: '未安装 GitHub CLI (gh)' });
      const st = await getGhAuthStatus();
      const args = ['auth', 'logout', '--hostname', 'github.com'];
      if (st.login) args.push('--user', st.login);
      const r = await runGh(args, 15000);
      return send(res, 200, { ok: r.ok, msg: r.ok ? '已退出 GitHub CLI 登录' : `退出失败：${redactSecrets(r.err || r.out || '').slice(0, 200)}` });
    }

    if (pathname === '/api/settings' && req.method === 'GET') {
      return send(res, 200, {
        pairingAddress: cfg.pairingAddress || '',
        bindAddress: cfg.bindAddress || '',
        ghProxy: maskProxyUrl(cfg.ghProxy || ''),
        updateMirror: cfg.updateMirror || '',
        npmRegistry: cfg.npmRegistry || '',
        env: maskSettingsEnv(cfg.env),
        orcaPort: ORCA_PORT,
        consolePort: cfg.access.tcpPort || CONSOLE_PORT_DEFAULT,
        access: {
          tcpEnabled: !!cfg.access.tcpEnabled,
          tcpPort: cfg.access.tcpPort || CONSOLE_PORT_DEFAULT,
          sessionHours: cfg.access.sessionHours || 24,
          hasPassword: !!cfg.access.passwordHash,
        },
        version: orcaVersion(),
        paths: { pkgvar: PKGVAR, binDir: BIN_DIR, homeDir: HOME_DIR, profileDir: PROFILE_DIR, agentsDir: AGENTS_DIR, managedAgentsDir: MANAGED_AGENTS_DIR, logFile: LOG_FILE },
      });
    }
    if (pathname === '/api/settings' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      // 先把全部字段校验进 pending，任一字段 400 时不改动任何已生效配置（防部分生效）
      const pending = {};
      const addrRe = /^[A-Za-z0-9._:\[\]-]{1,253}$/;
      if (typeof b.pairingAddress === 'string') {
        const addr = b.pairingAddress.trim();
        if (addr && (!addrRe.test(addr) || addr.startsWith('-'))) return send(res, 400, { ok: false, msg: '配对地址只能是 IP 或主机名' });
        pending.pairingAddress = addr;
      }
      if (typeof b.bindAddress === 'string') {
        const addr = b.bindAddress.trim();
        if (addr && (!addrRe.test(addr) || addr.startsWith('-'))) return send(res, 400, { ok: false, msg: '监听地址只能是 IP' });
        pending.bindAddress = addr;
      }
      if (Object.prototype.hasOwnProperty.call(b, 'ghProxy')) {
        if (typeof b.ghProxy !== 'string') {
          return send(res, 400, { ok: false, msg: '代理地址格式不正确' });
        }
        const proxyRes = resolveProxyValue(b.ghProxy, cfg.ghProxy || '');
        if (!proxyRes.ok) return send(res, 400, { ok: false, msg: proxyRes.msg });
        const raw = proxyRes.proxy;
        if (raw && !normalizeProxyUrl(raw)) return send(res, 400, { ok: false, msg: '代理地址需为 http://、https:// 或 socks5:// 地址' });
        pending.ghProxy = normalizeProxyUrl(raw);
      }
      if (typeof b.updateMirror === 'string') {
        const raw = b.updateMirror.trim();
        if (raw) {
          const parts = raw.split(/[\s,]+/).filter(Boolean);
          for (const part of parts) {
            try {
              const u = new URL(part);
              if (!['http:', 'https:'].includes(u.protocol) || !u.hostname || u.username || u.password) throw new Error('bad');
            } catch {
              return send(res, 400, { ok: false, msg: '镜像地址需为 http:// 或 https:// 地址（不能含凭据）' });
            }
          }
        }
        pending.updateMirror = normalizeUpdateMirror(raw);
      }
      if (Object.prototype.hasOwnProperty.call(b, 'npmRegistry')) {
        if (typeof b.npmRegistry !== 'string') {
          return send(res, 400, { ok: false, msg: 'npm 镜像地址格式不正确' });
        }
        const regCheck = validateRegistryUrl(b.npmRegistry);
        if (!regCheck.ok) return send(res, 400, { ok: false, msg: regCheck.msg });
        pending.npmRegistry = regCheck.url;
      }
      if (b.env !== undefined) {
        if (!b.env || typeof b.env !== 'object' || Array.isArray(b.env)) {
          return send(res, 400, { ok: false, msg: '环境变量格式不正确' });
        }
        const env = {};
        for (const [k, v] of Object.entries(b.env)) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) return send(res, 400, { ok: false, msg: `环境变量名不合法：${k}` });
          if (isForbiddenEnvKey(k)) return send(res, 400, { ok: false, msg: `环境变量 ${k} 为注入型变量，不允许设置` });
          if (PROXY_ENV_NAME_RE.test(k)) {
            if (typeof v !== 'string') return send(res, 400, { ok: false, msg: `${k}：代理地址格式不正确` });
            if (/[\0\n\r]/.test(v)) return send(res, 400, { ok: false, msg: '环境变量值不能含换行' });
            const val = v.trim();
            const proxyRes = resolveProxyValue(val, cfg.env?.[k] || '');
            if (!proxyRes.ok) return send(res, 400, { ok: false, msg: `${k}：${proxyRes.msg}` });
            if (proxyRes.proxy) {
              const normalized = normalizeProxyUrl(proxyRes.proxy);
              if (!normalized) return send(res, 400, { ok: false, msg: `${k}：代理地址需为 http://、https:// 或 socks5:// 地址` });
              env[k] = normalized.slice(0, 1000);
            }
          } else {
            const val = String(v ?? '').trim();
            if (/[\0\n\r]/.test(val)) return send(res, 400, { ok: false, msg: '环境变量值不能含换行' });
            if (val === ENV_MASK_SENTINEL && SENSITIVE_ENV_RE.test(k)) {
              // 脱敏占位符回传 = 保持原值（与 Agent env 口径一致）
              if (cfg.env && cfg.env[k]) env[k] = cfg.env[k];
            } else if (val) {
              env[k] = val.slice(0, 1000);
            }
          }
        }
        pending.env = env;
      }
      Object.assign(cfg, pending);
      saveSettings(cfg);
      try { ensureGhShim(); } catch {}
      try { refreshAgentShims(); } catch {}
      const needsRestart = ['pairingAddress', 'bindAddress', 'env'].some((k) => b[k] !== undefined);
      return send(res, 200, { ok: true, msg: needsRestart ? '已保存，重启 Orca 服务端后生效' : '已保存，网络设置已生效' });
    }

    if (pathname === '/api/access' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const prevAccess = { ...cfg.access };
      const next = { ...cfg.access };
      if (typeof b.tcpEnabled === 'boolean') next.tcpEnabled = b.tcpEnabled;
      if (b.tcpPort !== undefined) {
        const rawPort = String(b.tcpPort).trim();
        if (!/^\d+$/.test(rawPort)) return send(res, 400, { ok: false, msg: '端口范围 1025–65535' });
        const port = parseInt(rawPort, 10);
        if (!Number.isInteger(port) || port < 1025 || port > 65535) return send(res, 400, { ok: false, msg: '端口范围 1025–65535' });
        next.tcpPort = port;
      }
      if (b.sessionHours !== undefined) {
        const h = Number(b.sessionHours);
        if (!Number.isFinite(h) || h < 1 || h > 168) return send(res, 400, { ok: false, msg: '会话有效期 1–168 小时' });
        next.sessionHours = h;
      }
      if (b.password) {
        const err = validatePassword(b.password);
        if (err) return send(res, 400, { ok: false, msg: err });
        next.passwordHash = hashPassword(b.password);
      }
      if (next.tcpEnabled && next.tcpPort === ORCA_PORT) {
        return send(res, 400, { ok: false, msg: `控制台直连端口不能与 Orca 服务端端口相同（${ORCA_PORT}）` });
      }
      if (next.tcpEnabled && !next.passwordHash) return send(res, 400, { ok: false, msg: '开启 TCP 访问前必须设置访问密码' });
      const passwordChanged = !!b.password;
      // 先探测端口可用，再落盘，最后切换监听；切换失败回滚配置与监听，避免先切监听后落盘失败
      try {
        await applyTcpServer(next, true);
      } catch (e) {
        return send(res, 400, { ok: false, msg: `TCP 端口监听失败：${e.code || e.message || e}` });
      }
      cfg.access = next;
      try {
        saveSettings(cfg);
      } catch (e) {
        cfg.access = prevAccess;
        return send(res, 500, { ok: false, msg: `保存访问设置失败：${redactSecrets(String(e.message || e)).slice(0, 200)}` });
      }
      try {
        await applyTcpServer(next, false);
      } catch (e) {
        cfg.access = prevAccess;
        try { saveSettings(cfg); } catch {}
        await applyTcpServer(prevAccess, false).catch(() => {});
        return send(res, 400, { ok: false, msg: `TCP 端口监听失败：${e.code || e.message || e}` });
      }
      // 关/开 TCP、换端口、改密码都撤销旧会话：「关直连即踢人」，旧会话不能在重开后复活
      if (passwordChanged || prevAccess.tcpEnabled !== next.tcpEnabled || prevAccess.tcpPort !== next.tcpPort) {
        revokeSessions();
      }
      return send(res, 200, { ok: true, msg: '访问设置已保存' });
    }

    if (pathname === '/api/logs' && req.method === 'GET') {
      const lines = Math.min(Math.max(parseInt(u.searchParams.get('lines') || '200', 10) || 200, 10), 1000);
      const source = u.searchParams.get('source') === 'console' ? 'console' : 'orca';
      return send(res, 200, { log: readLogTail(lines, source), source });
    }

    return send(res, 404, { ok: false, msg: 'not found' });
  } catch (e) {
    appendLog(`[console] 请求处理异常 ${req.method} ${pathname}: ${e.stack || e}`);
    return send(res, 500, { ok: false, msg: redactSecrets(String(e && e.message || e)).slice(0, 300) });
  }
}

// ---------- 监听：网关 Unix Socket + 可选 TCP ----------
const SOCK = process.env.CONSOLE_SOCK || path.join(APPDEST, 'app.sock');
let tcpServer = null;
let tcpSockets = new Set();

function createTcpServer() {
  const srv = http.createServer((req, res) => handle(req, res, { gateway: false }));
  srv.headersTimeout = 15000;
  srv.requestTimeout = 120000;
  srv.maxConnections = 64;
  srv.on('connection', (s) => { tcpSockets.add(s); s.on('close', () => tcpSockets.delete(s)); });
  return srv;
}

async function applyTcpServer(access, probeOnly = false) {
  if (probeOnly) {
    if (!access.tcpEnabled) return;
    if (tcpServer && access.tcpPort === currentTcpPort) return;
    const test = createTcpServer();
    await new Promise((resolve, reject) => {
      test.once('error', reject);
      test.listen(access.tcpPort, '0.0.0.0', () => test.close(() => resolve()));
    });
    return;
  }
  if (tcpServer && (access.tcpPort !== currentTcpPort || !access.tcpEnabled)) {
    const old = tcpServer;
    tcpServer = null;
    for (const s of tcpSockets) { try { s.destroy(); } catch {} }
    tcpSockets.clear();
    await new Promise((r) => old.close(() => r()));
  }
  if (access.tcpEnabled && !tcpServer) {
    const srv = createTcpServer();
    await new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(access.tcpPort, '0.0.0.0', () => resolve());
    });
    tcpServer = srv;
    currentTcpPort = access.tcpPort;
    appendLog(`[console] TCP 控制台已监听 0.0.0.0:${access.tcpPort}（需要访问密码）`);
  }
}
let currentTcpPort = cfg.access.tcpPort || CONSOLE_PORT_DEFAULT;

let gwServer = null, gatewayMonitor;
let gwSockets = new Set();

async function main() {
  const portErr = validatePortPair(ORCA_PORT, CONSOLE_PORT_DEFAULT);
  if (portErr) {
    appendLog(`[console] ${portErr}`);
    console.error(portErr);
    process.exit(1);
  }
  if (cfg.access?.tcpEnabled) {
    const tcpPortErr = validatePortPair(ORCA_PORT, cfg.access.tcpPort);
    if (tcpPortErr) {
      appendLog(`[console] ${tcpPortErr}`);
      console.error(tcpPortErr);
      process.exit(1);
    }
  }
  cleanupStaleUpdateDirs();
  cleanupStaleManagedDirs(MANAGED_AGENTS_DIR, { logger: (line) => appendLog(line) });
  // 纯托管迁移：备份并停用旧版非托管外部路径与 reuseHome，保留 relay/model/env/authMode 等配置
  const managedMigration = migrateExternalAgentsToManagedOnly({
    cfg,
    cfgFile: CFG_FILE,
    backupFile: MANAGED_MIGRATION_BACKUP_FILE,
    isManaged: (p) => isManagedPath(MANAGED_AGENTS_DIR, p),
    onExternalAgent: (agentId) => {
      const agent = AGENT_BY_ID[agentId];
      if (agent) removeShim(agent, BIN_DIR);
    },
  });
  if (managedMigration.migrated) {
    appendLog(`[console] 已迁移旧版外部/reuse 配置为纯托管待安装状态（${managedMigration.agents.join(', ')}），备份：${managedMigration.backupFile}`);
  }
  // 在开始接受请求前刷新一次已有包装脚本（让原生账号模式的代理设置生效）。
  try { refreshAgentShims(); } catch {}
  const stale = fs.lstatSync(SOCK, { throwIfNoEntry: false });
  if (stale) {
    if (!stale.isSocket()) throw new Error('网关路径不是 Socket，拒绝覆盖');
    fs.unlinkSync(SOCK);
  }
  gwServer = http.createServer((req, res) => {
    gatewayMonitor.dispatch(req, res, () => handle(req, res, { gateway: true }));
  });
  gatewayMonitor = monitorGateway(gwServer, req => req.url.startsWith(webMount + '/'),
    counts => console.warn('gateway cumulative counters', counts));
  gwServer.on('upgrade', (req, socket, head) => {
    if (web) web.upgrade(req, socket, head);
    else socket.destroy();
  });
  gwServer.headersTimeout = 15000;
  gwServer.requestTimeout = 120000;
  let gatewayReady = false;
  gwServer.on('connection', (s) => {
    if (!gatewayReady) return s.destroy();
    gwSockets.add(s);
    s.on('close', () => gwSockets.delete(s));
  });
  try {
    // umask is process-wide. Do not let initialization or the first CLI inherit
    // the socket-only mask, which strips the owner's directory search bit.
    const previous = process.umask(0o117);
    try {
      gwServer.listen(SOCK);
      await once(gwServer, 'listening'); // rejects on an asynchronous bind error
    } finally {
      process.umask(previous);
    }
    fs.chmodSync(SOCK, 0o660);
    const bound = fs.lstatSync(SOCK);
    if (!bound.isSocket() || (bound.mode & 0o7777) !== 0o660) throw new Error('网关 Socket 权限校验失败');
    gatewayReady = true;
  } catch (error) {
    // Only close our own listener. A failed bind may not own the path.
    if (gwServer.listening) await new Promise(resolve => gwServer.close(resolve));
    throw error;
  }
  appendLog(`[console] 网关 Socket 已监听 ${SOCK}`);
  gwServer.on('error', (e) => {
    appendLog(`[console] 网关 Socket 监听失败：${e.message || e}`);
    process.exit(1);
  });

  // 已有中转站（默认或已绑定 Agent）但缺少模型列表时，启动先拉一次（例如从旧版 Claude 配置自动迁移过来的站点）
  try {
    const neededIds = new Set();
    if (cfg.defaultRelayId) neededIds.add(cfg.defaultRelayId);
    for (const e of Object.values(cfg.agents || {})) {
      if (e?.enabled !== false && e?.relayId) neededIds.add(e.relayId);
    }
    let changed = false;
    for (const relay of (cfg.relays || [])) {
      if (!neededIds.has(relay.id)) continue;
      if (!relay.baseUrl || !relay.apiKey || (Array.isArray(relay.models) && relay.models.length)) continue;
      const r = await fetchRelayModels({
        baseUrl: relay.baseUrl,
        apiKey: relay.apiKey,
        auth: relay.auth,
        proxy: relay.proxy,
        protocol: relay.protocol,
      });
      if (r.ok) {
        if (relay.protocol === PROTOCOL_GEMINI) relay.geminiDiscovery = { models: r.models };
        relay.models = r.models;
        if (r.resolvedAuth) relay.resolvedAuth = r.resolvedAuth;
        if (!relay.model || !r.models.some((m) => m.id === relay.model || m.rawId === relay.model)) {
          relay.model = r.models[0].id;
        }
        changed = true;
        appendLog(`[console] 中转站「${relay.name}」已拉取 ${r.models.length} 个模型`);
      } else {
        appendLog(`[console] 中转站「${relay.name}」拉取模型失败：${r.msg || '未知错误'}`);
      }
    }
    if (changed) saveSettings(cfg);
  } catch (e) { appendLog(`[console] 中转站初始化异常：${e.message || e}`); }

  try { ensureGhShim(); } catch {}

  // 启动时校验并接入已托管安装 agents（在拉起 orcad 之前生成 shim）
  try {
    const changes = await autoAdopt(true);
    if (changes.length) appendLog(`[console] 启动接入 ${changes.length} 个已托管 agent`);
  } catch (e) {
    appendLog(`[console] 启动托管校验异常：${e.message || e}`);
  }

  if (cfg.access.tcpEnabled && cfg.access.passwordHash) {
    await applyTcpServer(cfg.access, false).catch((e) => appendLog(`[console] TCP 入口启动失败：${e.message || e}`));
  }
  if (process.env.ORCA_NO_AUTOSTART !== '1') startOrca();
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try { stopAuthLogin(); } catch {}
  try { stopGhLogin(); } catch {}
  try {
    orcaAuthRpcFlow.abort = true;
    googleSignInFlow.abort = true;
    for (const entry of managedSignInFlows.values()) { entry.abort = true; }
    orcaRpc.dispose();
  } catch {}
  for (const s of gwSockets) { try { s.destroy(); } catch {} }
  gwSockets.clear();
  for (const s of tcpSockets) { try { s.destroy(); } catch {} }
  tcpSockets.clear();
  const closeServer = (srv) => srv ? new Promise((r) => { try { srv.close(() => r()); } catch { r(); } }) : Promise.resolve();
  try {
    await Promise.all([
      stopOrcaAndWait(6500),
      stopNativeLoginsAndWait(1500).catch(() => {}),
      Promise.resolve().then(() => installer.shutdown({ graceMs: 2000 })).catch(() => {}),
      closeServer(gwServer),
      closeServer(tcpServer),
    ]);
  } catch {}
  try { fs.unlinkSync(SOCK); } catch {}
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

main().catch((e) => {
  appendLog(`[console] 启动失败：${e.stack || e}`);
  console.error(e);
  process.exit(1);
});
