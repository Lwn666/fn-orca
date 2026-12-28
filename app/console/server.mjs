#!/usr/bin/env node
// Orca FPK 控制台（零依赖，跑在 Orca 服务端包自带的 Node 上）
// 架构：
//   1) 统一网关入口：Unix Socket ${TRIM_APPDEST}/app.sock（/app/Orca 前缀，权限 660，信任网关注入的 X-Trim-* 头）
//   2) 可选 TCP 直连入口（默认关闭，开启前必须设置访问密码；PBKDF2-SHA256 摘要 + 会话令牌只存 SHA-256）
//   3) 守护 orcad 子进程（orca-ide serve），捕获并脱敏 Pairing URL，异常退出自动退避重启
//   4) 自动探测 NAS 上已安装的 CLI agents（claude / dsh / codex ...），生成 PATH 包装脚本接入 Orca
// 安全：不读取/不落盘 TRIM_API_TOKEN；配对链接只在内存与已鉴权页面展示，日志中脱敏；所有外部命令不经 shell。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  PKGVAR, atomicWrite, loadSettings, saveSettings, hashPassword, verifyPasswordAsync, validatePassword,
  createSession, verifySession, revokeSession, revokeSessions,
} from './lib/settings.mjs';
import {
  REGISTRY, AGENT_BY_ID, safeBasePath, detectAll, writeShim, removeShim, testShim,
  agentHome, shimPath, importLoginState, isSameFilePath,
} from './lib/agents.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APPDEST = process.env.TRIM_APPDEST || path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(__dirname, 'public');
const ORCA_PORT = parseInt(process.env.port || process.env.ORCA_PORT || '6768', 10);
const CONSOLE_PORT_DEFAULT = parseInt(process.env.console_port || process.env.CONSOLE_PORT || '6769', 10);
const ORCA_BIN = path.join(APPDEST, 'server', 'bin', 'orca-ide');
const BIN_DIR = path.join(PKGVAR, 'bin');
const HOME_DIR = path.join(PKGVAR, 'home');
const PROFILE_DIR = path.join(PKGVAR, 'orca-profile');
const AGENTS_DIR = path.join(PKGVAR, 'agents');
const LOG_FILE = path.join(PKGVAR, 'orca-serve.log');
const CONSOLE_LOG_FILE = path.join(PKGVAR, 'console.log');
const GW_PREFIX = '/app/Orca';
const VERSION_FILE = path.join(APPDEST, 'server', 'VERSION');
const CONSOLE_VERSION = '1.0.0'; // 控制台自身版本，与 Orca 服务端版本独立
const SERVER_DIR = path.join(APPDEST, 'server');
const ORCA_ARCH = process.arch === 'arm64' ? 'arm64' : 'x64';
const RELEASES_BASE = 'https://github.com/stablyai/orca/releases';

for (const d of [PKGVAR, BIN_DIR, HOME_DIR, PROFILE_DIR, AGENTS_DIR]) {
  try { fs.mkdirSync(d, { recursive: true }); } catch {}
}

let cfg = loadSettings();
// 从已有 Claude 中转站环境变量初始化共享模板（兼容旧配置）
if (!cfg.relay) {
  const ce = cfg.agents?.claude?.env || {};
  if (ce.ANTHROPIC_BASE_URL && (ce.ANTHROPIC_API_KEY || ce.ANTHROPIC_AUTH_TOKEN)) {
    cfg.relay = {
      baseUrl: ce.ANTHROPIC_BASE_URL,
      apiKey: ce.ANTHROPIC_API_KEY || ce.ANTHROPIC_AUTH_TOKEN || '',
      auth: ce.ANTHROPIC_AUTH_TOKEN && !ce.ANTHROPIC_API_KEY ? 'bearer' : 'x-api-key',
      proxy: ce.HTTP_PROXY || ce.HTTPS_PROXY || ce.ALL_PROXY || '',
      model: ce.ANTHROPIC_MODEL || '',
      models: [],
    };
    try { saveSettings(cfg); } catch {}
  }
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
    const first = fs.readFileSync(VERSION_FILE, 'utf8').trim().split('\n')[0];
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

function isValidHttpUrl(raw) {
  try {
    const parsed = new URL(String(raw || '').trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function sameOriginUrl(a, b) {
  try {
    const ua = new URL(String(a || '').trim());
    const ub = new URL(String(b || '').trim());
    return ua.origin === ub.origin && ua.pathname.replace(/\/+$/, '').replace(/\/v1$/, '') === ub.pathname.replace(/\/+$/, '').replace(/\/v1$/, '');
  } catch {
    return false;
  }
}

const SENSITIVE_ENV_RE = /(API_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET|PASSWORD|PRIVATE_KEY|COOKIE|BEARER|^TOKEN$|_TOKEN$)/i;
const ENV_MASK_SENTINEL = '••••••••';

const RELAY_PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY'];

// 获取指定版本（默认最新）的 Orca 服务端包信息
async function resolveRelease(version) {
  let tag = '';
  let size = null;
  let tarballUrl = '';
  let sumsUrl = '';
  const assetName = `orca-server-linux-${ORCA_ARCH}.tar.gz`;
  const sumsName = 'orca-server-sha256sums.txt';
  if (version) {
    const v = normVer(version);
    if (!/^\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?$/.test(v) || v.includes('..')) throw new Error('版本号格式不正确，例如 v1.4.324');
    tag = `v${v}`;
  } else {
    // 先试 GitHub API（可拿到文件大小）
    const api = await curlRequest('https://api.github.com/repos/stablyai/orca/releases/latest', { 'User-Agent': 'orca-console/1.0', Accept: 'application/vnd.github+json' }, '', true, false, true);
    if (api.ok && api.status === 200) {
      try {
        const d = JSON.parse(api.body);
        if (d.tag_name) {
          tag = d.tag_name;
          const a = (d.assets || []).find((x) => x.name === assetName);
          if (a) { tarballUrl = a.browser_download_url; size = a.size || null; }
          const s = (d.assets || []).find((x) => x.name === sumsName);
          if (s) sumsUrl = s.browser_download_url;
        }
      } catch {}
    }
    if (!tag) {
      // 回退：跟随 releases/latest 的跳转拿 tag
      const head = await curlRequest(`${RELEASES_BASE}/latest`, { 'User-Agent': 'orca-console/1.0' }, '', false, true, true);
      const loc = (head.headers || []).find((l) => /^location:/i.test(l)) || '';
      const m = loc.match(/\/releases\/tag\/(v?\d+\.\d+\.\d+(?:[-.][0-9A-Za-z.]+)?)/i);
      if (!m || m[1].includes('..')) throw new Error('无法获取 Orca 最新版本信息（GitHub 不可达或限流）');
      tag = m[1].startsWith('v') ? m[1] : `v${m[1]}`;
    }
  }
  if (!/^v?\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?$/.test(tag) || tag.includes('..')) {
    throw new Error('解析到的版本号格式不安全');
  }
  if (!tarballUrl) tarballUrl = `${RELEASES_BASE}/download/${tag}/${assetName}`;
  if (!sumsUrl) sumsUrl = `${RELEASES_BASE}/download/${tag}/${sumsName}`;
  return { tag, version: normVer(tag), assetName, sumsName, tarballUrl, sumsUrl, size };
}

function curlHead(url) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn('curl', ['--proto', '=https', '--tlsv1.2', '--proto-redir', '=https', '-sS', '-I', '--max-time', '15', '-A', 'orca-console/1.0', url], { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (e) { return resolve(''); }
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(out));
  });
}

let updateState = { running: false, phase: 'idle', message: '', progress: 0, total: 0, downloaded: 0, targetVersion: '', error: '', startedAt: null, finishedAt: null };

function setUpdateState(patch) { updateState = { ...updateState, ...patch }; }

async function checkOrcaUpdate(version) {
  const current = orcaVersion();
  const rel = await resolveRelease(version);
  const hasUpdate = semverCmp(rel.version, current) > 0;
  let size = rel.size;
  if (size == null) {
    const h = await curlHead(rel.tarballUrl);
    const m = h.match(/^content-length:\s*(\d+)/im);
    if (m) size = parseInt(m[1], 10);
  }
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

async function killOrcaProcesses() {
  // 停止 orcad 以及终端守护进程（它们从 server/orcad 启动，更新后应由新版本重新拉起）
  try { await runCmd('pkill', ['-TERM', '-f', `${SERVER_DIR}/orcad/`]); } catch {}
  for (let i = 0; i < 20; i++) {
    const r = await runCmd('pgrep', ['-f', `${SERVER_DIR}/orcad/`]);
    if (!r.out.trim()) return;
    await sleep(300);
  }
  try { await runCmd('pkill', ['-KILL', '-f', `${SERVER_DIR}/orcad/`]); } catch {}
  await sleep(500);
}

function cleanupStaleUpdateDirs() {
  for (const dir of [PKGVAR, path.dirname(SERVER_DIR)]) {
    try {
      for (const name of fs.readdirSync(dir)) {
        if (/^(update-\d+|\.server-update-\d+|server\.old-\d+)$/.test(name)) {
          try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); } catch {}
        }
      }
    } catch {}
  }
}

async function performOrcaUpdate(version) {
  // 优先在与 SERVER_DIR 相同的父目录暂存解压，避免跨文件系统 rename 触发 EXDEV
  let stageParent = path.dirname(SERVER_DIR);
  try { fs.accessSync(stageParent, fs.constants.W_OK); } catch { stageParent = PKGVAR; }
  const tmpRoot = path.join(stageParent, `.server-update-${Date.now()}`);
  const archive = path.join(tmpRoot, 'server.tar.gz');
  const extractDir = path.join(tmpRoot, 'extract');
  let oldDir = '';
  let swapped = false;
  try {
    setUpdateState({ running: true, phase: 'resolving', message: '正在获取版本信息…', progress: 0, total: 0, downloaded: 0, targetVersion: version || '', error: '', startedAt: new Date().toISOString(), finishedAt: null });
    const rel = await resolveRelease(version);
    if (!rel.size) {
      const h = await curlHead(rel.tarballUrl);
      const m = h.match(/^content-length:\s*(\d+)/im);
      if (m) rel.size = parseInt(m[1], 10);
    }
    const cur = orcaVersion();
    setUpdateState({ targetVersion: rel.version, message: `目标版本 v${rel.version}（当前 v${cur}）` });
    if (!version && semverCmp(rel.version, cur) <= 0) {
      setUpdateState({ running: false, phase: 'done', message: `已是最新版本 v${cur}`, progress: 100, finishedAt: new Date().toISOString() });
      return;
    }
    fs.mkdirSync(tmpRoot, { recursive: true });
    // 1. 下载
    setUpdateState({ phase: 'downloading', message: `正在下载 Orca v${rel.version}（${ORCA_ARCH}）…`, total: rel.size || 0, downloaded: 0, progress: 0 });
    const dl = spawn('curl', ['--proto', '=https', '--tlsv1.2', '--proto-redir', '=https', '-fL', '--retry', '3', '--connect-timeout', '20', '-A', 'orca-console/1.0', '-o', archive, rel.tarballUrl], { stdio: ['ignore', 'ignore', 'pipe'] });
    let dlErr = '';
    dl.stderr.on('data', (d) => { if (dlErr.length < 4096) dlErr += d.toString(); });
    const poll = setInterval(() => {
      try {
        const st = fs.statSync(archive);
        const total = updateState.total || 0;
        setUpdateState({ downloaded: st.size, progress: total ? Math.min(99, Math.round((st.size / total) * 100)) : 0 });
      } catch {}
    }, 400);
    const dlCode = await new Promise((resolve) => { dl.on('error', () => resolve(-1)); dl.on('close', (c) => resolve(c)); });
    clearInterval(poll);
    if (dlCode !== 0) throw new Error(`下载失败（curl 退出码 ${dlCode}）：${dlErr.trim().slice(0, 200)}`);
    let size = 0;
    try { size = fs.statSync(archive).size; } catch {}
    if (size < 1024 * 1024) throw new Error(`下载文件异常（${size} 字节）`);

    // 2. 校验 sha256
    setUpdateState({ phase: 'verifying', message: '正在校验 SHA-256…', progress: 0 });
    const sums = await curlRequest(rel.sumsUrl, { 'User-Agent': 'orca-console/1.0' }, '', true, false, true);
    if (!sums.ok || sums.status !== 200) throw new Error(`下载校验文件失败（HTTP ${sums.status || '?'}）`);
    let expect = '';
    for (const rawLine of (sums.body || '').split(/\r?\n/)) {
      const m = rawLine.trim().match(/^([0-9a-f]{64})\s+\*?(\S+)$/i);
      if (m && m[2] === rel.assetName) { expect = m[1].toLowerCase(); break; }
    }
    if (!expect) throw new Error('校验文件中没有找到对应架构的有效 SHA-256 条目');
    const actual = (await sha256File(archive)).toLowerCase();
    if (actual !== expect) throw new Error(`SHA-256 校验失败（期望 ${expect.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）`);
    setUpdateState({ message: 'SHA-256 校验通过，正在解压…', progress: 0 });

    // 3. 解压
    setUpdateState({ phase: 'extracting', message: '正在解压…' });
    fs.mkdirSync(extractDir, { recursive: true });
    const tx = await runCmd('tar', ['-xzf', archive, '-C', extractDir, '--strip-components=1']);
    if (tx.code !== 0) throw new Error(`解压失败：${(tx.err || '').slice(0, 200)}`);
    if (!fs.existsSync(path.join(extractDir, 'bin', 'orca-ide')) || !fs.existsSync(path.join(extractDir, 'orcad', 'out', 'cli', 'index.js'))) {
      throw new Error('解压后的目录结构不正确（缺少 bin/orca-ide 或 orcad）');
    }
    const newVer = (() => { try { return fs.readFileSync(path.join(extractDir, 'VERSION'), 'utf8').trim().split('\n')[0]; } catch { return ''; } })();
    setUpdateState({ message: `解压完成（${newVer || 'unknown'}），正在替换并重启 Orca…` });

    // 4. 停止旧服务并替换目录
    setUpdateState({ phase: 'installing', message: '正在停止旧版 Orca 服务端…' });
    await stopOrcaAndWait(9000);
    await killOrcaProcesses();
    oldDir = `${SERVER_DIR}.old-${Date.now()}`;
    if (fs.existsSync(SERVER_DIR)) fs.renameSync(SERVER_DIR, oldDir);
    try {
      fs.renameSync(extractDir, SERVER_DIR);
      swapped = true;
    } catch (e) {
      if (e && e.code === 'EXDEV') {
        try {
          fs.cpSync(extractDir, SERVER_DIR, { recursive: true, preserveTimestamps: true });
          swapped = true;
        } catch (cpErr) {
          try { fs.rmSync(SERVER_DIR, { recursive: true, force: true }); } catch {}
          if (fs.existsSync(oldDir)) try { fs.renameSync(oldDir, SERVER_DIR); } catch {}
          throw new Error(`替换服务端目录失败：${cpErr.message || cpErr}`);
        }
      } else {
        if (fs.existsSync(oldDir)) try { fs.renameSync(oldDir, SERVER_DIR); } catch {}
        throw new Error(`替换服务端目录失败：${e.message || e}`);
      }
    }

    // 5. 启动新版
    setUpdateState({ phase: 'restarting', message: '正在启动新版 Orca 服务端…' });
    const started = startOrca();
    let ok = false;
    for (let i = 0; i < 80; i++) {
      if (orcaProc && pairingUrl) { ok = true; break; }
      if (!orcaProc && i > 10) break;
      await sleep(500);
    }
    if (!ok) {
      // 回滚
      await stopOrcaAndWait(7000);
      await killOrcaProcesses();
      try {
        fs.rmSync(SERVER_DIR, { recursive: true, force: true });
        if (fs.existsSync(oldDir)) fs.renameSync(oldDir, SERVER_DIR);
        swapped = false;
        oldDir = '';
        startOrca();
      } catch {}
      throw new Error(`新版 Orca 启动失败，已回滚到旧版本${started?.msg ? `（${started.msg}）` : ''}`);
    }
    setUpdateState({ running: false, phase: 'done', message: `Orca 已更新到 v${rel.version}，服务已重启`, progress: 100, finishedAt: new Date().toISOString() });
    appendLog(`[console] Orca 已更新：${cur} -> v${rel.version}`);
    if (oldDir) { try { fs.rmSync(oldDir, { recursive: true, force: true }); } catch {} oldDir = ''; }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  } catch (e) {
    const msg = String(e && e.message || e);
    setUpdateState({ running: false, phase: 'error', error: msg, message: `更新失败：${msg}`, finishedAt: new Date().toISOString() });
    appendLog(`[console] Orca 更新失败：${msg}`);
    if (swapped && oldDir && fs.existsSync(oldDir)) {
      try { fs.rmSync(SERVER_DIR, { recursive: true, force: true }); fs.renameSync(oldDir, SERVER_DIR); startOrca(); } catch {}
    }
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

// ---------- Orca Cloud 账号登录（Bots / Connectors 需要） ----------
function runOrcaCli(args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(ORCA_BIN, args, { env: orcaEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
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
    raw: (r.out || r.err || '').trim().slice(0, 2000),
  };
}

let authLoginProc = null;
let authLoginState = { running: false, url: '', code: '', startedAt: null, message: '', error: '' };

function stopAuthLogin() {
  if (authLoginProc) {
    const proc = authLoginProc;
    authLoginProc = null;
    try { proc.kill('SIGTERM'); } catch {}
    setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 1500).unref();
  }
  if (authLoginState.running) authLoginState = { ...authLoginState, running: false, message: '已取消登录' };
}

function startAuthLogin() {
  stopAuthLogin();
  authLoginState = { running: true, url: '', code: '', startedAt: new Date().toISOString(), message: '正在生成登录链接…', error: '' };
  let child;
  try {
    child = spawn(ORCA_BIN, ['auth', 'login'], { env: orcaEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    authLoginState = { running: false, url: '', code: '', startedAt: null, message: '', error: String(e.message || e) };
    return authLoginState;
  }
  authLoginProc = child;
  let buf = '';
  const onData = (d) => {
    if (buf.length < 65536) buf += d.toString();
    const u = buf.match(/https:\/\/login\.onorca\.dev\/\S+/);
    if (u && !authLoginState.url) authLoginState.url = u[0];
    const c = buf.match(/code:\s*([A-Za-z0-9-]{4,})/);
    if (c && !authLoginState.code) authLoginState.code = c[1];
    if (authLoginState.url && authLoginState.code && authLoginState.running) {
      authLoginState.message = '请在浏览器打开链接并确认验证码，批准后自动登录';
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (e) => {
    if (authLoginProc === child) authLoginProc = null;
    authLoginState = { ...authLoginState, running: false, error: String(e.message || e), message: `登录失败：${e.message || e}` };
  });
  child.on('close', (code) => {
    if (authLoginProc === child) authLoginProc = null;
    if (!authLoginState.running) return; // 已被取消
    authLoginState = { ...authLoginState, running: false };
    if (code === 0) authLoginState.message = '登录成功';
    else if (!authLoginState.url) authLoginState.message = '登录流程启动失败，请查看日志';
    else authLoginState.message = '登录链接已过期或已取消，请重新点击登录';
  });
  return authLoginState;
}

function isExecutable(p) {
  try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
}
function redact(s) {
  return String(s)
    .replace(/Pairing URL:\s*\S+/g, 'Pairing URL: [已脱敏，见控制台页面]')
    .replace(/orca:\/\/pair\?\S+/g, 'orca://pair?[已脱敏]')
    .replace(/(Browser URL:\s*)\S+/g, '$1[已脱敏]')
    .replace(/((?:ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|OPENAI_API_KEY|ORCA_GATEWAY_API_KEY)\s*[=:]\s*)["']?[^\s"']+/gi, '$1[已脱敏]')
    .replace(/(Authorization:\s*Bearer\s+)\S+/gi, '$1[已脱敏]')
    .replace(/(x-api-key:\s*)\S+/gi, '$1[已脱敏]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, 'sk-[已脱敏]');
}

// ---------- Orca 服务端守护 ----------
let orcaProc = null;
let manualStop = false;
let startedAt = null;
let pairingUrl = '';
let restartTimer = null;
let restartPromise = null;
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
    if (v !== undefined && v !== null && String(v) !== '') env[k] = String(v);
  }
  env.HOME = HOME_DIR;
  env.ORCA_USER_DATA_PATH = PROFILE_DIR;
  env.PATH = safeBasePath(BIN_DIR);
  env.ORCA_SERVE_RUNTIME = 'orcad';
  return env;
}

function startOrca(opts = {}) {
  if (orcaProc) return { ok: true, msg: 'Orca 服务端已在运行' };
  if (!fs.existsSync(ORCA_BIN)) {
    lastError = `找不到 Orca 服务端启动脚本：${ORCA_BIN}`;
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
    proc = spawn(ORCA_BIN, args, { env: orcaEnv(), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  } catch (e) {
    lastError = `启动 Orca 服务端失败：${e.message || e}`;
    return { ok: false, msg: lastError };
  }
  orcaProc = proc;
  startedAt = new Date().toISOString();
  pairingUrl = '';
  lastError = '';
  appendLog(`[console] 启动 Orca 服务端：${ORCA_BIN} ${args.join(' ')}`);

  let buf = '';
  const MAX_LINE_BUF = 65536;
  const onData = (chunk) => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      const m = line.match(/Pairing URL:\s*(\S+)/);
      if (m) pairingUrl = m[1];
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
      orcaProc = null;
      startedAt = null;
      pairingUrl = '';
    }
    appendLog(`[console] Orca 服务端退出：code=${code} signal=${signal || '-'}`);
    if (manualStop) return;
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
    timer.unref?.();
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
    let out = '';
    let child;
    try {
      child = spawn(ORCA_BIN, args, { env: orcaEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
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
let detectCache = { at: 0, data: null };
async function getDetection(force = false) {
  if (!force && detectCache.data && Date.now() - detectCache.at < 15000) return detectCache.data;
  const data = await detectAll(BIN_DIR, cfg, force);
  detectCache = { at: Date.now(), data };
  return data;
}

// 预热 Claude Code 的网关模型缓存：claude 首次启动时异步拉取 /v1/models，
// 若 Orca 的 list_models 探测恰好抢在缓存写入前，会把只有别名的列表缓存下来。
// 保存配置/启动时先跑一次探测，确保 Orca 第一次探测就能拿到全部网关模型。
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

// 从 Anthropic 兼容网关 / 中转站拉取模型列表（/v1/models）。
// 使用 curl 子进程（支持代理、不经 shell）；key 通过 stdin 配置传入，不出现在命令行参数里。
function curlRequest(url, headers, proxy, follow = false, headOnly = false, httpsOnly = false) {
  return new Promise((resolve) => {
    const escCfg = (v) => String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, '');
    let cfg = `url = "${escCfg(url)}"\n`;
    for (const [k, v] of Object.entries(headers || {})) cfg += `header = "${escCfg(`${k}: ${v}`)}"\n`;
    if (proxy) cfg += `proxy = "${escCfg(proxy)}"\n`;
    const proto = httpsOnly ? '=https' : '=http,https';
    const args = ['--proto', proto, '--proto-redir', proto, '-sS', '--max-time', '20'];
    if (httpsOnly) args.push('--tlsv1.2');
    if (follow) args.push('-L');
    if (headOnly) args.push('-I', '-D', '-', '-o', '/dev/null');
    args.push('--write-out', '\n%{http_code}', '--config', '-');
    let child;
    try {
      child = spawn('curl', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ ok: false, error: String(e.message || e) });
    }
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { if (out.length < 2 * 1024 * 1024) out += d.toString(); });
    child.stderr.on('data', (d) => { if (err.length < 4096) err += d.toString(); });
    child.on('error', (e) => resolve({ ok: false, error: String(e.message || e) }));
    child.on('close', (code) => {
      if (code !== 0 && !out) return resolve({ ok: false, error: err.trim() || `curl 退出码 ${code}` });
      const idx = out.lastIndexOf('\n');
      const body = idx >= 0 ? out.slice(0, idx) : out;
      const status = idx >= 0 ? parseInt(out.slice(idx + 1).trim(), 10) : 0;
      resolve({ ok: true, status, body, headers: body.split(/\r?\n/) });
    });
    try { child.stdin.write(cfg); child.stdin.end(); } catch {}
  });
}

async function fetchRelayModels({ baseUrl, apiKey, auth, proxy }) {
  let root = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (root.endsWith('/v1')) root = root.slice(0, -3);
  if (!isValidHttpUrl(root)) return { ok: false, msg: 'API 地址需要是合法的 http:// 或 https:// URL' };
  const key = String(apiKey || '').trim();
  if (!key) return { ok: false, msg: '请填写 API Key' };
  if (/[\r\n]/.test(key)) return { ok: false, msg: 'API Key 不能包含换行' };
  const px = String(proxy || '').trim();
  if (px && !isValidHttpUrl(px)) return { ok: false, msg: '代理地址需要是合法的 http:// 或 https:// URL' };

  const url = `${root}/v1/models?limit=1000`;
  const modes = auth === 'bearer' ? ['bearer'] : auth === 'x-api-key' ? ['x-api-key'] : ['x-api-key', 'bearer'];
  let lastErr = '';
  let data = null;
  for (const mode of modes) {
    const headers = { Accept: 'application/json', 'anthropic-version': '2023-06-01', 'user-agent': 'orca-console/1.0' };
    if (mode === 'bearer') headers.Authorization = `Bearer ${key}`;
    else headers['x-api-key'] = key;
    const r = await curlRequest(url, headers, px);
    if (!r.ok) { lastErr = r.error || '请求失败'; continue; }
    if (r.status === 401 || r.status === 403) { lastErr = `HTTP ${r.status}（API Key 或认证方式不正确）`; continue; }
    if (r.status < 200 || r.status >= 300) { lastErr = `HTTP ${r.status}：${(r.body || '').slice(0, 200)}`; continue; }
    try { data = JSON.parse(r.body); break; }
    catch { lastErr = '返回内容不是合法 JSON'; }
  }
  if (!data) return { ok: false, msg: lastErr || '拉取模型失败' };

  const rawList = Array.isArray(data) ? data : Array.isArray(data.data) ? data.data : Array.isArray(data.models) ? data.models : [];
  const seen = new Set();
  const models = [];
  for (const m of rawList) {
    if (!m) continue;
    const rawId = String(typeof m === 'string' ? m : (m.id || m.model || m.name || '')).trim();
    if (!rawId) continue;
    // 中转站可能返回 group/model 这类带分组前缀的 ID；Claude Code 使用去掉前缀的模型名
    const id = rawId.includes('/') ? rawId.slice(rawId.lastIndexOf('/') + 1) : rawId;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      rawId,
      name: String(m.display_name || m.name || m.displayName || id),
      contextWindow: Number(m.context_length || m.context_window || m.max_input_tokens || 0) || null,
      maxOutputTokens: Number(m.max_output_tokens || 0) || null,
    });
  }
  if (models.length === 0) return { ok: false, msg: '网关返回了空的模型列表' };
  models.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { ok: true, models, baseUrl: root };
}

// ---------- 共享中转站模板：一次配置，Claude Code 与 DeepSeek Harness 共用 ----------
function relayModelInfo(tpl, claudeModelId) {
  const list = Array.isArray(tpl.models) ? tpl.models : [];
  const m = list.find((x) => x.id === claudeModelId) || list.find((x) => x.rawId === claudeModelId) || null;
  return m;
}

function buildClaudeRelayEnv(tpl, baseEnv = {}) {
  const env = { ...baseEnv };
  const base = String(tpl.baseUrl || '').trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  const model = String(tpl.model || '').trim();
  const info = relayModelInfo(tpl, model);
  env.ANTHROPIC_BASE_URL = base;
  if (tpl.apiKey) {
    if (tpl.auth === 'bearer') { env.ANTHROPIC_AUTH_TOKEN = tpl.apiKey; delete env.ANTHROPIC_API_KEY; }
    else { env.ANTHROPIC_API_KEY = tpl.apiKey; delete env.ANTHROPIC_AUTH_TOKEN; }
  }
  if (model) {
    env.ANTHROPIC_MODEL = model;
    env.ANTHROPIC_DEFAULT_OPUS_MODEL = model;
    env.ANTHROPIC_DEFAULT_SONNET_MODEL = model;
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = model;
  }
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = '1';
  env.CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS = '10000';
  env.CLAUDE_CODE_MAX_RETRIES = '2';
  env.CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES = '0';
  env.CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS = '60000';
  if (info?.contextWindow) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(info.contextWindow);
  else delete env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
  if (info?.maxOutputTokens) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(info.maxOutputTokens);
  else delete env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
  if (tpl.proxy) {
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) env[k] = tpl.proxy;
    env.NO_PROXY = 'localhost,127.0.0.1,::1';
    env.no_proxy = 'localhost,127.0.0.1,::1';
    env.NODE_USE_ENV_PROXY = '1';
  } else {
    for (const k of RELAY_PROXY_KEYS) delete env[k];
  }
  return env;
}

// 更新 dsh 的 .credentials.yaml 中的 refs.ORCA_GATEWAY_API_KEY
function writeDshCredentials(dshHome, apiKey) {
  const file = path.join(dshHome, '.credentials.yaml');
  const val = JSON.stringify(String(apiKey));
  let lines = [];
  try { lines = fs.readFileSync(file, 'utf8').split(/\r?\n/); } catch {}
  if (!lines.some((l) => l.trim() === 'version: 1')) lines.unshift('version: 1');
  let refsIdx = lines.findIndex((l) => l === 'refs:');
  if (refsIdx < 0) {
    if (lines.length && lines[lines.length - 1] !== '') lines.push('');
    lines.push('refs:', `  ORCA_GATEWAY_API_KEY: ${val}`);
  } else {
    // 找到 refs: 块的结束位置
    let end = refsIdx + 1;
    while (end < lines.length && (lines[end].startsWith('  ') || lines[end] === '')) {
      if (lines[end] === '' ) { end++; continue; }
      end++;
    }
    // 去掉空行尾部
    while (end > refsIdx + 1 && lines[end - 1] === '') end--;
    let replaced = false;
    for (let i = refsIdx + 1; i < end; i++) {
      if (lines[i].startsWith('  ORCA_GATEWAY_API_KEY:')) { lines[i] = `  ORCA_GATEWAY_API_KEY: ${val}`; replaced = true; break; }
    }
    if (!replaced) lines.splice(end, 0, `  ORCA_GATEWAY_API_KEY: ${val}`);
  }
  atomicWrite(file, lines.join('\n') + '\n', 0o600);
}

function buildDshPatchYaml(tpl, info) {
  const base = String(tpl.baseUrl || '').trim().replace(/\/+$/, '');
  const apiBase = base.endsWith('/v1') ? base : `${base}/v1`;
  const list = Array.isArray(tpl.models) && tpl.models.length ? tpl.models : (info ? [info] : []);
  const q = (v) => JSON.stringify(String(v ?? ''));
  const lines = ['# orca-console-relay: 由 Orca 控制台「中转站模板」生成，修改配置后会自动重写', '- id: llm-pi-ai', '  name: "@deepseek-ai/dsh-llm-pi-ai"', '  config:', '    providers:', '      orca-gateway:', `        displayName: ${q('Orca 中转站')}`, '        api: openai-completions', `        baseURL: ${q(apiBase)}`, '        apiKeyEnv: ORCA_GATEWAY_API_KEY', '        models:'];
  for (const m of list) {
    lines.push(`          - id: ${q(m.rawId || m.id)}`);
    lines.push(`            name: ${q(m.name || m.id)}`);
    lines.push(`            contextWindow: ${Number(m.contextWindow) || 1000000}`);
    lines.push(`            maxTokens: ${Number(m.maxOutputTokens) || 128000}`);
    lines.push('            input:', '              - text', '              - image');
    lines.push('            reasoningEfforts:', '              low: low', '              medium: medium', '              high: high');
  }
  lines.push('- id: agent-default-model', '  name: "@deepseek-ai/dsh-agent-default-model"', '  config:', '    provider: orca-gateway', `    model: ${q(info?.rawId || info?.id || tpl.model || '')}`, '    reasoningEffort: high');
  return lines.join('\n') + '\n';
}

function applyRelayTemplateToDsh(tpl) {
  const entry = cfg.agents?.dsh;
  if (!entry || !entry.path || entry.enabled === false) return false;
  const model = String(tpl.model || '').trim();
  const info = relayModelInfo(tpl, model);
  if (!info) return false;
  // Orca 启动 dsh 时会显式传入 DSH_HOME（默认 <Orca HOME>/.dsh），并不会使用包装脚本里的 HOME，
  // 因此同时写入隔离目录、Orca 实际使用的 DSH_HOME 以及自定义 DSH_HOME，保证 acp/headless/tui 都能读到配置与凭据。
  const dshHomes = new Set([
    path.join(AGENTS_DIR, 'dsh', '.dsh'),
    path.join(HOME_DIR, '.dsh'),
  ]);
  if (entry.env?.DSH_HOME) dshHomes.add(entry.env.DSH_HOME);
  for (const dshHome of dshHomes) {
    for (const profile of ['acp', 'headless', 'tui']) {
      const dir = path.join(dshHome, 'profiles', profile);
      atomicWrite(path.join(dir, 'cordis.patch.yml'), buildDshPatchYaml(tpl, info), 0o644);
    }
    if (tpl.apiKey) writeDshCredentials(dshHome, tpl.apiKey);
  }
  // headless 等 profile 会禁用 credentials 服务，直接从启动环境读取同名变量
  if (tpl.apiKey) entry.env = { ...(entry.env || {}), ORCA_GATEWAY_API_KEY: tpl.apiKey };
  writeShim(AGENT_BY_ID.dsh, entry, BIN_DIR, AGENTS_DIR);
  return true;
}

function relayRootAndModel(tpl) {
  const root = String(tpl.baseUrl || '').trim().replace(/\/+$/, '').replace(/\/v1$/, '');
  const info = relayModelInfo(tpl, String(tpl.model || '').trim());
  return { root, info, modelId: info?.rawId || info?.id || String(tpl.model || '').trim() };
}

// 通用适配器：写入标准 Anthropic / OpenAI 兼容环境变量，覆盖大多数 CLI agent（hermes / pi / amp / goose / aider 等）
function buildGenericRelayEnv(tpl, baseEnv = {}) {
  const env = { ...baseEnv };
  const { root, info, modelId } = relayRootAndModel(tpl);
  env.ANTHROPIC_BASE_URL = root;
  if (tpl.apiKey) {
    if (tpl.auth === 'bearer') { env.ANTHROPIC_AUTH_TOKEN = tpl.apiKey; delete env.ANTHROPIC_API_KEY; }
    else { env.ANTHROPIC_API_KEY = tpl.apiKey; delete env.ANTHROPIC_AUTH_TOKEN; }
  }
  if (modelId) env.ANTHROPIC_MODEL = modelId;
  env.OPENAI_BASE_URL = `${root}/v1`;
  env.OPENAI_API_BASE = `${root}/v1`;
  if (tpl.apiKey) env.OPENAI_API_KEY = tpl.apiKey;
  if (modelId) env.OPENAI_MODEL = modelId;
  if (info?.contextWindow) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(info.contextWindow);
  else delete env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
  if (info?.maxOutputTokens) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(info.maxOutputTokens);
  else delete env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
  if (tpl.proxy) {
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) env[k] = tpl.proxy;
    env.NO_PROXY = 'localhost,127.0.0.1,::1';
    env.no_proxy = 'localhost,127.0.0.1,::1';
    env.NODE_USE_ENV_PROXY = '1';
  } else {
    for (const k of RELAY_PROXY_KEYS) delete env[k];
  }
  return env;
}

function agentConfigHome(entry, agentId) {
  if (entry.homeMode === 'reuse' && entry.reuseHome) return entry.reuseHome;
  return agentHome(AGENTS_DIR, agentId);
}

// Codex：写 $HOME/.codex/config.toml（OpenAI 兼容 chat 接口）
function writeCodexConfig(tpl, entry) {
  const { root, modelId } = relayRootAndModel(tpl);
  const home = agentConfigHome(entry, 'codex');
  const dir = path.join(home, '.codex');
  fs.mkdirSync(dir, { recursive: true });
  const q = (v) => JSON.stringify(String(v ?? ''));
  const toml = [
    '# orca-console-relay: 由 Orca 控制台「中转站模板」生成，修改配置后会自动重写',
    `model = ${q(modelId)}`,
    'model_provider = "orca-gateway"',
    '',
    '[model_providers.orca-gateway]',
    'name = "Orca 中转站"',
    `base_url = ${q(`${root}/v1`)}`,
    'env_key = "OPENAI_API_KEY"',
    'wire_api = "chat"',
    '',
  ].join('\n');
  atomicWrite(path.join(dir, 'config.toml'), toml, 0o644);
}

// OpenCode：写 $HOME/.config/opencode/opencode.json（openai-compatible provider）
function writeOpencodeConfig(tpl, entry) {
  const { root, info, modelId } = relayRootAndModel(tpl);
  const home = agentConfigHome(entry, 'opencode');
  const dir = path.join(home, '.config', 'opencode');
  fs.mkdirSync(dir, { recursive: true });
  const models = {};
  for (const m of (Array.isArray(tpl.models) ? tpl.models : [])) {
    models[m.rawId || m.id] = { name: m.name || m.id };
  }
  if (!models[modelId]) models[modelId] = { name: info?.name || modelId };
  const cfgObj = {
    $schema: 'https://opencode.ai/config.json',
    provider: {
      'orca-gateway': {
        npm: '@ai-sdk/openai-compatible',
        name: 'Orca 中转站',
        options: { baseURL: `${root}/v1`, apiKey: tpl.apiKey || '' },
        models,
      },
    },
    model: `orca-gateway/${modelId}`,
  };
  atomicWrite(path.join(dir, 'opencode.json'), JSON.stringify(cfgObj, null, 2) + '\n', 0o600);
}

async function applyRelayTemplate(tpl, onlyAgentId = null) {
  const applied = [];
  cfg.relay = tpl;
  const targets = onlyAgentId ? REGISTRY.filter((a) => a.id === onlyAgentId) : REGISTRY;
  for (const agent of targets) {
    const entry = cfg.agents?.[agent.id];
    if (!entry || !entry.path || entry.enabled === false) continue;
    try {
      if (agent.id === 'claude') {
        entry.env = buildClaudeRelayEnv(tpl, entry.env || {});
        entry.homeMode = 'isolated';
        writeShim(agent, entry, BIN_DIR, AGENTS_DIR);
        applied.push(agent.id);
      } else if (agent.id === 'dsh') {
        if (applyRelayTemplateToDsh(tpl)) applied.push(agent.id);
      } else {
        entry.env = buildGenericRelayEnv(tpl, entry.env || {});
        if (agent.id === 'codex') writeCodexConfig(tpl, entry);
        if (agent.id === 'opencode') writeOpencodeConfig(tpl, entry);
        writeShim(agent, entry, BIN_DIR, AGENTS_DIR);
        applied.push(agent.id);
      }
    } catch (e) {
      appendLog(`[console] 应用中转站模板到 ${agent.id} 失败：${e.message || e}`);
    }
  }
  saveSettings(cfg);
  if (applied.includes('claude') || applied.includes('dsh')) {
    clearOrcaModelCache();
  }
  if (applied.includes('claude')) {
    await warmUpClaude();
  }
  return applied;
}

function relayTemplateView() {
  const t = cfg.relay || {};
  return {
    configured: !!(t.baseUrl && t.apiKey),
    baseUrl: t.baseUrl || '',
    hasKey: !!t.apiKey,
    auth: t.auth || 'auto',
    proxy: t.proxy || '',
    model: t.model || '',
    models: Array.isArray(t.models) ? t.models : [],
  };
}

function authInHome(agent, home) {
  for (const rel of agent.authFiles || []) {
    try { fs.accessSync(path.join(home, rel), fs.constants.R_OK); return { ok: true, file: rel }; } catch {}
  }
  return { ok: false };
}

async function autoAdopt(force = false) {
  const det = await getDetection(force);
  const changes = [];
  for (const { agent, candidates } of det) {
    const cur = cfg.agents[agent.id];
    if (cur && cur.enabled === false) continue;
    if (cur && cur.enabled !== false && cur.path && isExecutable(cur.path)) {
      if (!fs.existsSync(shimPath(BIN_DIR, agent))) writeShim(agent, cur, BIN_DIR, AGENTS_DIR);
      continue;
    }
    const best = candidates.find((c) => c.runnable);
    if (!best) continue;
    const entry = {
      ...(cur || {}),
      path: best.path,
      enabled: true,
      source: 'auto',
      homeMode: cur?.homeMode || 'isolated',
      env: cur?.env || {},
    };
    cfg.agents[agent.id] = entry;
    writeShim(agent, entry, BIN_DIR, AGENTS_DIR);
    let imported = false;
    if (agent.id === 'claude' && entry.homeMode === 'isolated') {
      const destCred = path.join(agentHome(AGENTS_DIR, 'claude'), '.claude', '.credentials.json');
      if (!fs.existsSync(destCred)) {
        const imp = importLoginState(agent, best.home, AGENTS_DIR);
        if (imp.ok) { imported = true; entry.loginImportedFrom = best.home; }
        else delete entry.loginImportedFrom;
      }
    }
    changes.push({ agent: agent.id, label: agent.label, path: best.path, version: best.version, imported });
  }
  if (changes.length) {
    saveSettings(cfg);
    appendLog(`[console] 自动接入 agents：${changes.map((c) => `${c.agent}(${c.path})`).join(', ')}`);
  }
  if (cfg.relay && cfg.relay.baseUrl && cfg.relay.apiKey && Array.isArray(cfg.relay.models) && cfg.relay.models.length) {
    try {
      const applied = await applyRelayTemplate(cfg.relay);
      if (applied.length) appendLog(`[console] 已套用中转站模板到：${applied.join(', ')}`);
    } catch (e) { appendLog(`[console] 套用中转站模板失败：${e.message || e}`); }
  } else if (cfg.agents?.claude?.enabled !== false && cfg.agents?.claude?.path && cfg.agents?.claude?.env?.ANTHROPIC_BASE_URL) {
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
    } else {
      masked[k] = v;
    }
  }
  return { env: masked, maskedEnvKeys: maskedKeys };
}

function agentPublicView(agent, detEntry) {
  const entry = cfg.agents[agent.id] || {};
  const home = agentHome(AGENTS_DIR, agent.id);
  const isolatedAuth = authInHome(agent, home);
  const configuredHome = entry.homeMode === 'reuse' && entry.reuseHome ? entry.reuseHome : home;
  const configuredAuth = authInHome(agent, configuredHome);
  const rawEnv = entry.env || {};
  const { env, maskedEnvKeys } = maskEnvForPublic(rawEnv);
  // 基于脱敏前的原始 env 及已生成的配置文件判断是否已套用中转站模板
  let relayApplied = !!(
    rawEnv.ANTHROPIC_BASE_URL ||
    rawEnv.ANTHROPIC_API_KEY ||
    rawEnv.ANTHROPIC_AUTH_TOKEN ||
    rawEnv.OPENAI_BASE_URL ||
    rawEnv.OPENAI_API_KEY ||
    rawEnv.ORCA_GATEWAY_API_KEY
  );
  if (!relayApplied && agent.id === 'dsh') {
    const dshHomes = new Set([path.join(HOME_DIR, '.dsh'), path.join(AGENTS_DIR, 'dsh', '.dsh')]);
    if (rawEnv.DSH_HOME) dshHomes.add(rawEnv.DSH_HOME);
    for (const h of dshHomes) {
      try {
        if (fs.readFileSync(path.join(h, 'profiles', 'acp', 'cordis.patch.yml'), 'utf8').includes('orca-console-relay')) {
          relayApplied = true;
          break;
        }
      } catch {}
    }
  }
  if (!relayApplied && agent.id === 'codex') {
    try {
      if (fs.readFileSync(path.join(agentConfigHome(entry, 'codex'), '.codex', 'config.toml'), 'utf8').includes('orca-console-relay')) {
        relayApplied = true;
      }
    } catch {}
  }
  if (!relayApplied && agent.id === 'opencode') {
    try {
      if (fs.readFileSync(path.join(agentConfigHome(entry, 'opencode'), '.config', 'opencode', 'opencode.json'), 'utf8').includes('orca-gateway')) {
        relayApplied = true;
      }
    } catch {}
  }
  return {
    id: agent.id,
    label: agent.label,
    cmd: agent.cmd,
    relayApplied,
    configured: {
      enabled: entry.enabled !== false,
      path: entry.path || '',
      env,
      maskedEnvKeys,
      homeMode: entry.homeMode || 'isolated',
      reuseHome: entry.reuseHome || '',
      source: entry.source || '',
      loginImportedFrom: entry.loginImportedFrom || '',
    },
    candidates: detEntry.candidates,
    unreadable: detEntry.unreadable,
    wrapper: shimPath(BIN_DIR, agent),
    wrapperExists: fs.existsSync(shimPath(BIN_DIR, agent)),
    home,
    isolatedAuth,
    loggedIn: configuredAuth.ok,
    authFile: configuredAuth.file || '',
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
    req.on('data', (c) => {
      if (aborted) return;
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      total += buf.length;
      if (total > maxBytes) {
        aborted = true;
        chunks.length = 0;
        req.pause();
        resolve({ __error: 'TOO_LARGE' });
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return resolve({ __error: 'INVALID_JSON' });
        resolve(parsed);
      } catch {
        resolve({ __error: 'INVALID_JSON' });
      }
    });
    req.on('error', () => { if (!aborted) resolve({ __error: 'READ_ERROR' }); });
  });
}

async function readJsonBody(req, res, maxBytes = MAX_BODY_DEFAULT) {
  const b = await readBody(req, maxBytes);
  if (b && b.__error === 'TOO_LARGE') {
    send(res, 413, { ok: false, msg: '请求体过大' });
    return null;
  }
  if (b && b.__error) {
    send(res, 400, { ok: false, msg: '请求体不是合法 JSON' });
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
  '/app.js': ['app.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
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

    // 登录相关（TCP 入口）
    if (pathname === '/api/auth/login' && req.method === 'POST') {
      const ip = clientIp(req);
      const waitSec = checkLoginLock(ip);
      if (waitSec > 0) {
        return send(res, 429, { ok: false, msg: `尝试过于频繁，请 ${waitSec} 秒后重试` }, 'application/json', { 'Retry-After': String(waitSec) });
      }
      if (activeLoginChecks >= MAX_ACTIVE_LOGINS) {
        return send(res, 429, { ok: false, msg: '登录请求繁忙，请稍后重试' });
      }
      const b = await readJsonBody(req, res);
      if (!b) return;
      if (!cfg.access.passwordHash) return send(res, 400, { ok: false, msg: '尚未设置访问密码（请先在飞牛桌面入口里开启 TCP 访问并设置密码）' });
      activeLoginChecks++;
      let ok = false;
      try {
        ok = await verifyPasswordAsync(b.password, cfg.access.passwordHash);
      } finally {
        activeLoginChecks--;
      }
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

    // ---------- API ----------
    if (pathname === '/api/status' && req.method === 'GET') {
      const running = !!orcaProc;
      return send(res, 200, {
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
        const msg = String(e && e.message || e);
        const code = /格式不正确/.test(msg) ? 400 : 502;
        return send(res, code, { ok: false, msg });
      }
    }
    if (pathname === '/api/orca/update/status' && req.method === 'GET') {
      return send(res, 200, { ...updateState, current: orcaVersion(), consoleVersion: CONSOLE_VERSION });
    }
    if (pathname === '/api/orca/update' && req.method === 'POST') {
      if (updateState.running) return send(res, 409, { ok: false, msg: '已有更新任务在进行中' });
      const b = await readJsonBody(req, res);
      if (!b) return;
      const version = typeof b.version === 'string' ? b.version.trim() : '';
      if (version && (!/^v?\d+\.\d+\.\d+([-.][0-9A-Za-z.]+)?$/.test(version) || version.includes('..'))) return send(res, 400, { ok: false, msg: '版本号格式不正确' });
      setUpdateState({ running: true, phase: 'resolving', message: '准备更新…', error: '', progress: 0, downloaded: 0, total: 0, targetVersion: version || '', startedAt: new Date().toISOString(), finishedAt: null });
      performOrcaUpdate(version || '').catch((e) => appendLog(`[console] 更新任务异常：${e.stack || e}`));
      return send(res, 200, { ok: true, msg: '已开始更新 Orca 服务端' });
    }

    if (pathname === '/api/agents' && req.method === 'GET') {
      const det = await getDetection(false);
      const out = {};
      for (const d of det) out[d.agent.id] = agentPublicView(d.agent, d);
      return send(res, 200, { agents: out, order: REGISTRY.map((a) => a.id), binDir: BIN_DIR, agentsDir: AGENTS_DIR });
    }
    if (pathname === '/api/agents/rescan' && req.method === 'POST') {
      const changes = await autoAdopt(true);
      const det = await getDetection(false);
      const out = {};
      for (const d of det) out[d.agent.id] = agentPublicView(d.agent, d);
      return send(res, 200, { ok: true, changes, agents: out, order: REGISTRY.map((a) => a.id), binDir: BIN_DIR, agentsDir: AGENTS_DIR });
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
          const val = String(v ?? '').trim();
          if (/[\0\n\r]/.test(val)) return send(res, 400, { ok: false, msg: '环境变量值不能含换行' });
          if (val === ENV_MASK_SENTINEL && SENSITIVE_ENV_RE.test(k)) {
            if (prev.env && prev.env[k]) env[k] = prev.env[k];
          } else if (val) {
            env[k] = val.slice(0, 1000);
          }
        }
      }
      const homeMode = preserveOnDisable ? (prev.homeMode === 'reuse' ? 'reuse' : 'isolated') : (b.homeMode === 'reuse' ? 'reuse' : 'isolated');
      let reuseHome = preserveOnDisable ? (prev.reuseHome || '') : '';
      if (!preserveOnDisable && homeMode === 'reuse') {
        if (p) {
          const det = await getDetection(false);
          const entryDet = det.find((d) => d.agent.id === agent.id);
          const match = entryDet?.candidates.find((c) => c.path === p) || entryDet?.candidates[0];
          reuseHome = match?.home || '';
        }
        if (!reuseHome) return send(res, 400, { ok: false, msg: '复用登录态需要先探测到该 agent 的安装目录' });
      }
      if (enabled && !p) return send(res, 400, { ok: false, msg: '启用时必须填写 CLI 路径' });
      if (p && isSameFilePath(p, shimPath(BIN_DIR, agent))) return send(res, 400, { ok: false, msg: '不能把控制台生成的包装脚本当作 CLI 路径，请填写真实的 agent 可执行文件' });
      if (p && enabled && !isExecutable(p)) {
        return send(res, 400, { ok: false, msg: '该路径不存在或当前应用用户（Orca）无权执行；请先授权目录或检查路径' });
      }
      const entry = {
        enabled,
        path: p,
        env,
        homeMode,
        reuseHome,
        source: b.source === 'manual' ? 'manual' : (prev.source || 'manual'),
        ...(prev.loginImportedFrom ? { loginImportedFrom: prev.loginImportedFrom } : {}),
        updatedAt: new Date().toISOString(),
      };
      cfg.agents[agent.id] = entry;
      saveSettings(cfg);
      let wrapper = null;
      if (enabled) wrapper = writeShim(agent, entry, BIN_DIR, AGENTS_DIR);
      else removeShim(agent, BIN_DIR);
      let imported = null;
      if (enabled && agent.id === 'claude' && homeMode === 'isolated' && b.importLogin !== false) {
        const destCred = path.join(agentHome(AGENTS_DIR, 'claude'), '.claude', '.credentials.json');
        if (!fs.existsSync(destCred)) {
          const det = await getDetection(false);
          const srcHome = det.find((d) => d.agent.id === 'claude')?.candidates.find((c) => c.path === p)?.home;
          imported = importLoginState(agent, srcHome, AGENTS_DIR);
        }
      }
      let warmed = null;
      if (enabled && agent.id === 'claude' && env.ANTHROPIC_BASE_URL) {
        clearOrcaModelCache();
        warmed = await warmUpClaude();
      }
      detectCache = { at: 0, data: null };
      return send(res, 200, { ok: true, msg: enabled ? '已保存并生成包装脚本' : '已停用该 agent', wrapper, imported, warmed });
    }
    if (pathname === '/api/agents/test' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const agent = AGENT_BY_ID[b.agent];
      if (!agent) return send(res, 400, { ok: false, msg: '未知 agent' });
      return send(res, 200, await testShim(agent, BIN_DIR));
    }
    if (pathname === '/api/agents/import-login' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      const agent = AGENT_BY_ID[b.agent];
      if (!agent) return send(res, 400, { ok: false, msg: '未知 agent' });
      const det = await getDetection(false);
      const entry = det.find((d) => d.agent.id === agent.id);
      const curPath = cfg.agents[agent.id]?.path;
      const match = entry?.candidates.find((c) => c.path === curPath) || entry?.candidates.find((c) => c.runnable);
      if (!match?.home) return send(res, 400, { ok: false, msg: '未找到可读取的来源登录目录' });
      const r = importLoginState(agent, match.home, AGENTS_DIR);
      if (r.ok) {
        cfg.agents[agent.id] = { ...(cfg.agents[agent.id] || {}), loginImportedFrom: match.home };
        saveSettings(cfg);
      }
      return send(res, 200, r);
    }

    if (pathname === '/api/relay/models' && req.method === 'POST') {
      const b = await readJsonBody(req, res, MAX_BODY_RELAY);
      if (!b) return;
      const t = cfg.relay || {};
      const baseUrl = String(b.baseUrl || t.baseUrl || '').trim();
      const inputKey = String(b.apiKey || '').trim();
      // 仅在目标地址与已保存模板同源同路径时才允许留空复用旧 Key，防止更换 baseUrl 时误泄凭据
      const canReuseKey = !!t.apiKey && !!t.baseUrl && sameOriginUrl(baseUrl, t.baseUrl);
      const apiKey = inputKey || (canReuseKey ? t.apiKey : '');
      if (!apiKey) return send(res, 400, { ok: false, msg: baseUrl && !canReuseKey && t.apiKey ? 'API 地址已变更，请重新填写 API Key' : '请填写 API Key' });
      return send(res, 200, await fetchRelayModels({
        baseUrl,
        apiKey,
        auth: b.auth || t.auth || 'auto',
        proxy: b.proxy !== undefined ? b.proxy : t.proxy,
      }));
    }
    if (pathname === '/api/relay/template' && req.method === 'GET') {
      return send(res, 200, relayTemplateView());
    }
    if (pathname === '/api/relay/template' && req.method === 'POST') {
      const b = await readJsonBody(req, res, MAX_BODY_RELAY);
      if (!b) return;
      const prev = cfg.relay || {};
      const baseUrl = String(b.baseUrl || '').trim().replace(/\/+$/, '').replace(/\/v1$/, '');
      if (!isValidHttpUrl(baseUrl)) return send(res, 400, { ok: false, msg: 'API 地址需要是合法的 http:// 或 https:// URL' });
      const inputKey = String(b.apiKey || '').trim();
      const canReuseKey = !!prev.apiKey && !!prev.baseUrl && sameOriginUrl(baseUrl, prev.baseUrl);
      const apiKey = inputKey || (canReuseKey ? prev.apiKey : '');
      if (!apiKey) return send(res, 400, { ok: false, msg: !canReuseKey && prev.apiKey ? 'API 地址已变更，请重新填写 API Key' : '请填写 API Key' });
      if (/[\r\n]/.test(apiKey)) return send(res, 400, { ok: false, msg: 'API Key 不能包含换行' });
      const proxy = String(b.proxy || '').trim();
      if (proxy && !isValidHttpUrl(proxy)) return send(res, 400, { ok: false, msg: '代理地址需要是合法的 http:// 或 https:// URL' });
      const auth = ['auto', 'x-api-key', 'bearer'].includes(b.auth) ? b.auth : 'auto';
      let models = Array.isArray(b.models) ? b.models.filter((m) => m && m.id).map((m) => ({
        id: String(m.id).slice(0, 200),
        rawId: String(m.rawId || m.id).slice(0, 200),
        name: String(m.name || m.id).slice(0, 200),
        contextWindow: Number(m.contextWindow) || null,
        maxOutputTokens: Number(m.maxOutputTokens) || null,
      })) : (Array.isArray(prev.models) ? prev.models : []);
      if (!models.length) return send(res, 400, { ok: false, msg: '请先拉取模型列表' });
      const model = String(b.model || '').trim() || prev.model || '';
      if (!model || !models.some((m) => m.id === model || m.rawId === model)) return send(res, 400, { ok: false, msg: '请选择模型' });
      const tpl = { baseUrl, apiKey, auth, proxy, model, models, updatedAt: new Date().toISOString() };
      const applied = await applyRelayTemplate(tpl);
      const label = (id) => (AGENT_BY_ID[id]?.label || id);
      return send(res, 200, { ok: true, msg: `模板已保存并应用：${applied.map(label).join('、') || '（暂无可应用的 agent）'}`, applied, template: relayTemplateView() });
    }
    if (pathname === '/api/relay/template/apply' && req.method === 'POST') {
      if (!cfg.relay || !cfg.relay.baseUrl) return send(res, 400, { ok: false, msg: '尚未保存中转站模板' });
      const b = await readJsonBody(req, res);
      if (!b) return;
      const targetId = typeof b.agent === 'string' && b.agent.trim() ? b.agent.trim() : null;
      if (targetId && !AGENT_BY_ID[targetId]) return send(res, 400, { ok: false, msg: '未知 agent' });
      const applied = await applyRelayTemplate(cfg.relay, targetId);
      const label = (id) => (AGENT_BY_ID[id]?.label || id);
      return send(res, 200, { ok: true, msg: `已应用到：${applied.map(label).join('、') || '（暂无可应用的 agent）'}`, applied });
    }

    if (pathname === '/api/orca/auth/status' && req.method === 'GET') {
      const st = await getOrcaAuthStatus();
      return send(res, 200, { ok: true, ...st, login: authLoginState });
    }
    if (pathname === '/api/orca/auth/login' && req.method === 'POST') {
      const st = startAuthLogin();
      return send(res, 200, { ok: true, login: st });
    }
    if (pathname === '/api/orca/auth/login/cancel' && req.method === 'POST') {
      stopAuthLogin();
      return send(res, 200, { ok: true, login: authLoginState });
    }
    if (pathname === '/api/orca/auth/logout' && req.method === 'POST') {
      stopAuthLogin();
      const r = await runOrcaCli(['auth', 'logout', '--json'], 15000);
      return send(res, 200, { ok: r.ok, msg: r.ok ? '已退出 Orca Cloud 登录' : `退出失败：${(r.err || r.out || '').slice(0, 200)}` });
    }

    if (pathname === '/api/settings' && req.method === 'GET') {
      return send(res, 200, {
        pairingAddress: cfg.pairingAddress || '',
        bindAddress: cfg.bindAddress || '',
        env: cfg.env || {},
        orcaPort: ORCA_PORT,
        consolePort: cfg.access.tcpPort || CONSOLE_PORT_DEFAULT,
        access: {
          tcpEnabled: !!cfg.access.tcpEnabled,
          tcpPort: cfg.access.tcpPort || CONSOLE_PORT_DEFAULT,
          sessionHours: cfg.access.sessionHours || 24,
          hasPassword: !!cfg.access.passwordHash,
        },
        version: orcaVersion(),
        paths: { pkgvar: PKGVAR, binDir: BIN_DIR, homeDir: HOME_DIR, profileDir: PROFILE_DIR, agentsDir: AGENTS_DIR, logFile: LOG_FILE },
      });
    }
    if (pathname === '/api/settings' && req.method === 'POST') {
      const b = await readJsonBody(req, res);
      if (!b) return;
      if (typeof b.pairingAddress === 'string') {
        const addr = b.pairingAddress.trim();
        if (addr && !/^[A-Za-z0-9._:\[\]-]{1,253}$/.test(addr)) return send(res, 400, { ok: false, msg: '配对地址只能是 IP 或主机名' });
        cfg.pairingAddress = addr;
      }
      if (typeof b.bindAddress === 'string') {
        const addr = b.bindAddress.trim();
        if (addr && !/^[A-Za-z0-9._:\[\]-]{1,253}$/.test(addr)) return send(res, 400, { ok: false, msg: '监听地址只能是 IP' });
        cfg.bindAddress = addr;
      }
      if (b.env && typeof b.env === 'object') {
        const env = {};
        for (const [k, v] of Object.entries(b.env)) {
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) return send(res, 400, { ok: false, msg: `环境变量名不合法：${k}` });
          const val = String(v ?? '').trim();
          if (/[\0\n\r]/.test(val)) return send(res, 400, { ok: false, msg: '环境变量值不能含换行' });
          if (val) env[k] = val.slice(0, 1000);
        }
        cfg.env = env;
      }
      saveSettings(cfg);
      return send(res, 200, { ok: true, msg: '已保存，重启 Orca 服务端后生效' });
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
      if (next.tcpEnabled && !next.passwordHash) return send(res, 400, { ok: false, msg: '开启 TCP 访问前必须设置访问密码' });
      const passwordChanged = !!b.password;
      // 先探测并实际切换监听端口，失败则回滚，避免配置与实际状态不一致
      try {
        await applyTcpServer(next, true);
        await applyTcpServer(next, false);
      } catch (e) {
        await applyTcpServer(prevAccess, false).catch(() => {});
        return send(res, 400, { ok: false, msg: `TCP 端口监听失败：${e.code || e.message || e}` });
      }
      cfg.access = next;
      saveSettings(cfg);
      if (passwordChanged) revokeSessions();
      return send(res, 200, { ok: true, msg: '访问设置已保存' });
    }

    if (pathname === '/api/logs' && req.method === 'GET') {
      const lines = Math.min(Math.max(parseInt(u.searchParams.get('lines') || '200', 10) || 200, 10), 1000);
      const source = u.searchParams.get('source') === 'console' ? 'console' : 'orca';
      return send(res, 200, { log: readLogTail(lines, source), source });
    }
    if (pathname === '/api/browse' && req.method === 'GET') {
      let p = u.searchParams.get('path') || '/vol1';
      p = path.resolve(p);
      if (!/^\/vol[1-9]\d*(\/|$)/.test(p)) return send(res, 200, { path: p, entries: [], error: '目录浏览只开放 /vol* 存储卷' });
      let real = p;
      try { real = fs.realpathSync(p); } catch {}
      if (!/^\/vol[1-9]\d*(\/|$)/.test(real)) return send(res, 200, { path: p, entries: [], error: '目录浏览禁止跳转到存储卷之外' });
      // 若传入的是文件路径，自动退回到其父目录
      try {
        if (!fs.statSync(real).isDirectory()) {
          p = path.dirname(p);
          if (!/^\/vol[1-9]\d*(\/|$)/.test(p)) return send(res, 200, { path: p, entries: [], error: '目录浏览只开放 /vol* 存储卷' });
          real = fs.realpathSync(p);
          if (!/^\/vol[1-9]\d*(\/|$)/.test(real)) return send(res, 200, { path: p, entries: [], error: '目录浏览禁止跳转到存储卷之外' });
        }
      } catch {}
      let entries = [];
      try {
        entries = fs.readdirSync(real, { withFileTypes: true })
          .map((e) => ({ name: e.name, dir: e.isDirectory(), path: path.join(p, e.name) }))
          .sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name))
          .slice(0, 500);
      } catch (e) {
        return send(res, 200, {
          path: p,
          entries: [],
          error: e.code === 'EACCES' || e.code === 'EPERM'
            ? 'permission denied：当前应用用户读不了这个目录。请到 飞牛应用中心 → Orca → 设置 → 授权目录 授权。'
            : String(e.message || e),
        });
      }
      return send(res, 200, { path: p, parent: path.dirname(p), entries });
    }

    return send(res, 404, { ok: false, msg: 'not found' });
  } catch (e) {
    appendLog(`[console] 请求处理异常 ${req.method} ${pathname}: ${e.stack || e}`);
    return send(res, 500, { ok: false, msg: String(e && e.message || e) });
  }
}

// ---------- 监听：网关 Unix Socket + 可选 TCP ----------
const SOCK = process.env.CONSOLE_SOCK || path.join(APPDEST, 'app.sock');
let tcpServer = null;
let tcpSockets = new Set();

function createTcpServer() {
  const srv = http.createServer((req, res) => handle(req, res, { gateway: false }));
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

let gwServer = null;
let gwSockets = new Set();

async function main() {
  cleanupStaleUpdateDirs();
  try { fs.unlinkSync(SOCK); } catch {}
  const prevUmask = process.umask(0o117);
  gwServer = http.createServer((req, res) => handle(req, res, { gateway: true }));
  gwServer.on('connection', (s) => { gwSockets.add(s); s.on('close', () => gwSockets.delete(s)); });
  gwServer.listen(SOCK, () => {
    try { process.umask(prevUmask); } catch {}
    try { fs.chmodSync(SOCK, 0o660); } catch {}
    appendLog(`[console] 网关 Socket 已监听 ${SOCK}`);
  });
  gwServer.on('error', (e) => {
    try { process.umask(prevUmask); } catch {}
    appendLog(`[console] 网关 Socket 监听失败：${e.message || e}`);
    process.exit(1);
  });

  // 已有中转站模板但缺少模型列表时，启动先拉一次（例如从旧版 Claude 配置自动迁移过来的模板）
  try {
    if (cfg.relay?.baseUrl && cfg.relay?.apiKey && !(Array.isArray(cfg.relay.models) && cfg.relay.models.length)) {
      const r = await fetchRelayModels({ baseUrl: cfg.relay.baseUrl, apiKey: cfg.relay.apiKey, auth: cfg.relay.auth, proxy: cfg.relay.proxy });
      if (r.ok) {
        cfg.relay.models = r.models;
        if (!cfg.relay.model || !r.models.some((m) => m.id === cfg.relay.model)) {
          cfg.relay.model = r.models[0].id;
        }
        saveSettings(cfg);
        appendLog(`[console] 中转站模板已拉取 ${r.models.length} 个模型`);
      } else {
        appendLog(`[console] 中转站模板拉取模型失败：${r.msg || '未知错误'}`);
      }
    }
  } catch (e) { appendLog(`[console] 中转站模板初始化异常：${e.message || e}`); }

  // 启动时探测并自动接入已安装 agents（在拉起 orcad 之前生成 shim）
  try {
    const changes = await autoAdopt(true);
    if (changes.length) appendLog(`[console] 启动探测到 ${changes.length} 个可接入 agent`);
  } catch (e) {
    appendLog(`[console] 启动探测异常：${e.message || e}`);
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
  for (const s of gwSockets) { try { s.destroy(); } catch {} }
  gwSockets.clear();
  for (const s of tcpSockets) { try { s.destroy(); } catch {} }
  tcpSockets.clear();
  const closeServer = (srv) => srv ? new Promise((r) => { try { srv.close(() => r()); } catch { r(); } }) : Promise.resolve();
  try {
    await Promise.all([
      stopOrcaAndWait(6500),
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
