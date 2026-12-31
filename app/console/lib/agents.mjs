// Agent 注册表、托管目录探测、包装脚本（shim）生成。
// 设计：声明式注册表 + 仅托管目录检查 + --version 探针。
// 不扫描宿主机 /vol*/@appdata、@appcenter 或全局 PATH；所有外部命令均不经 shell。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  atomicWrite,
  probeSupport,
  redactSecrets,
  sanitizeBoundedText,
  ANSI_ESCAPE_RE,
  CTRL_CHARS_RE,
  TRUNCATED_SENSITIVE_PLACEHOLDER,
  isForbiddenEnvKey,
} from './settings.mjs';

export const PROTOCOL_OPENAI_RESPONSES = 'openai-responses';
export const PROTOCOL_OPENAI_CHAT = 'openai-chat';
export const PROTOCOL_ANTHROPIC_MESSAGES = 'anthropic-messages';
export const PROTOCOL_GEMINI = 'gemini';
export const KNOWN_PROTOCOLS = [PROTOCOL_OPENAI_RESPONSES, PROTOCOL_OPENAI_CHAT, PROTOCOL_ANTHROPIC_MESSAGES, PROTOCOL_GEMINI];

const GENERIC_PROTOCOL_META = {
  protocols: [PROTOCOL_OPENAI_CHAT, PROTOCOL_OPENAI_RESPONSES, PROTOCOL_ANTHROPIC_MESSAGES],
  defaultProtocol: PROTOCOL_OPENAI_CHAT,
  relayAdapter: 'generic',
  multiProvider: false,
};

export const REGISTRY = [
  {
    id: 'claude', label: 'Claude Code', cmd: 'claude', aliases: ['claude'],
    authFiles: ['.claude/.credentials.json'], homeHint: 'ClaudeCode',
    protocols: [PROTOCOL_ANTHROPIC_MESSAGES], defaultProtocol: PROTOCOL_ANTHROPIC_MESSAGES, relayAdapter: 'claude', multiProvider: false,
  },
  {
    id: 'dsh', label: 'DeepSeek Harness', cmd: 'dsh', aliases: ['dsh'],
    authFiles: ['config.json', 'dsh-login-token'], homeHint: 'Harness',
    protocols: [PROTOCOL_OPENAI_RESPONSES, PROTOCOL_OPENAI_CHAT, PROTOCOL_ANTHROPIC_MESSAGES], defaultProtocol: PROTOCOL_OPENAI_CHAT, relayAdapter: 'dsh', multiProvider: true,
  },
  {
    id: 'codex', label: 'Codex', cmd: 'codex', aliases: ['codex'],
    authFiles: ['.codex/auth.json'],
    protocols: [PROTOCOL_OPENAI_RESPONSES], defaultProtocol: PROTOCOL_OPENAI_RESPONSES, relayAdapter: 'codex', multiProvider: true,
  },
  {
    id: 'opencode', label: 'OpenCode', cmd: 'opencode', aliases: ['opencode'],
    authFiles: ['.local/share/opencode/auth.json'],
    protocols: [PROTOCOL_OPENAI_RESPONSES, PROTOCOL_OPENAI_CHAT, PROTOCOL_ANTHROPIC_MESSAGES], defaultProtocol: PROTOCOL_OPENAI_CHAT, relayAdapter: 'opencode', multiProvider: true,
  },
  {
    id: 'gemini', label: 'Gemini CLI', cmd: 'gemini', aliases: ['gemini'],
    authFiles: ['.gemini/oauth_creds.json'],
    protocols: [PROTOCOL_GEMINI], defaultProtocol: PROTOCOL_GEMINI, relayAdapter: 'gemini', multiProvider: false,
  },
  { id: 'qwen', label: 'Qwen Code', cmd: 'qwen', aliases: ['qwen', 'qwen-code'], authFiles: ['.qwen/oauth_creds.json'], ...GENERIC_PROTOCOL_META },
  { id: 'kimi', label: 'Kimi CLI', cmd: 'kimi', aliases: ['kimi'], authFiles: ['.kimi/config.json'], ...GENERIC_PROTOCOL_META },
  { id: 'grok', label: 'Grok CLI', cmd: 'grok', aliases: ['grok'], authFiles: ['.grok/auth.json'], ...GENERIC_PROTOCOL_META },
  { id: 'cursor-agent', label: 'Cursor Agent', cmd: 'cursor-agent', aliases: ['cursor-agent'], authFiles: ['.cursor/auth.json'], ...GENERIC_PROTOCOL_META },
  { id: 'aider', label: 'Aider', cmd: 'aider', aliases: ['aider'], authFiles: ['.aider.conf.yml'], ...GENERIC_PROTOCOL_META },
  { id: 'amp', label: 'Amp', cmd: 'amp', aliases: ['amp'], authFiles: ['.amp/auth.json'], ...GENERIC_PROTOCOL_META },
  { id: 'goose', label: 'Goose', cmd: 'goose', aliases: ['goose'], authFiles: ['.config/goose/config.yaml'], ...GENERIC_PROTOCOL_META },
  { id: 'droid', label: 'Droid', cmd: 'droid', aliases: ['droid'], authFiles: ['.factory/auth.json'], ...GENERIC_PROTOCOL_META },
  { id: 'hermes', label: 'Hermes Agent', cmd: 'hermes', aliases: ['hermes'], authFiles: ['.hermes/auth.json'], ...GENERIC_PROTOCOL_META },
  { id: 'pi', label: 'Pi', cmd: 'pi', aliases: ['pi'], authFiles: ['.pi/agent/auth.json', '.pi/auth.json'], protocols: [PROTOCOL_OPENAI_RESPONSES, PROTOCOL_OPENAI_CHAT], defaultProtocol: PROTOCOL_OPENAI_CHAT, relayAdapter: 'pi', multiProvider: false },
  { id: 'omp', label: 'oh-my-pi', cmd: 'omp', aliases: ['omp'], authFiles: ['.omp/auth.json'], ...GENERIC_PROTOCOL_META },
  { id: 'copilot', label: 'GitHub Copilot CLI', cmd: 'copilot', aliases: ['copilot', 'github-copilot-cli'], authFiles: ['.copilot/config.json'], ...GENERIC_PROTOCOL_META },
  { id: 'kiro', label: 'Kiro CLI', cmd: 'kiro-cli', aliases: ['kiro-cli', 'kiro'], authFiles: ['.kiro/config.json'], ...GENERIC_PROTOCOL_META },
  { id: 'muse', label: 'Muse Code', cmd: 'muse', aliases: ['muse'], authFiles: ['.muse/auth.json'], ...GENERIC_PROTOCOL_META },
  { id: 'antigravity', label: 'Antigravity', cmd: 'agy', aliases: ['agy', 'antigravity'], authFiles: ['.gemini/antigravity-cli/antigravity-oauth-token'], ...GENERIC_PROTOCOL_META },
  { id: 'devin', label: 'Devin CLI', cmd: 'devin', aliases: ['devin'], authFiles: ['.devin/auth.json'], ...GENERIC_PROTOCOL_META },
  { id: 'zcode', label: 'ZCode', cmd: 'zcode', aliases: ['zcode'], authFiles: ['.zcode/auth.json'], ...GENERIC_PROTOCOL_META },
  { id: 'kilo', label: 'Kilo Code', cmd: 'kilo', aliases: ['kilo'], authFiles: ['.kilo/auth.json', '.local/share/kilo/auth.json'], ...GENERIC_PROTOCOL_META, relayAdapter: 'opencode', multiProvider: true },
  { id: 'cline', label: 'Cline', cmd: 'cline', aliases: ['cline'], authFiles: ['.cline/auth.json'], ...GENERIC_PROTOCOL_META },
  { id: 'continue', label: 'Continue', cmd: 'continue', aliases: ['continue'], authFiles: ['.continue/auth.json'], ...GENERIC_PROTOCOL_META },
  { id: 'codebuddy', label: 'CodeBuddy', cmd: 'codebuddy', aliases: ['codebuddy'], authFiles: ['.local/share/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info', '.codebuddy/auth.json'], protocols: [PROTOCOL_OPENAI_CHAT], defaultProtocol: PROTOCOL_OPENAI_CHAT, relayAdapter: 'codebuddy', multiProvider: false },
  { id: 'command-code', label: 'Command Code', cmd: 'command-code', aliases: ['command-code'], authFiles: ['.command-code/auth.json'], ...GENERIC_PROTOCOL_META },
  { id: 'augment', label: 'Auggie', cmd: 'auggie', aliases: ['auggie'], authFiles: ['.augment/auth.json'], ...GENERIC_PROTOCOL_META },
];

export const AGENT_BY_ID = Object.assign(Object.create(null), Object.fromEntries(REGISTRY.map((a) => [a.id, a])));

export function resolveAgentProtocol(agent, relay, overrideProtocol = '') {
  const supported = Array.isArray(agent?.protocols) && agent.protocols.length ? agent.protocols : [PROTOCOL_OPENAI_CHAT];
  const fallback = supported.includes(agent?.defaultProtocol) ? agent.defaultProtocol : supported[0];
  const relayProto = relay?.protocol || 'auto';
  const detected = relay?.detectedProtocols || {};
  const explicit = overrideProtocol === 'auto' ? '' : overrideProtocol;
  const label = agent?.label || agent?.id;
  const site = '中转站「' + (relay?.name || relay?.id) + '」';
  const reject = reason => ({ ok: false, protocol: null, reason });
  if (relayProto !== 'auto' && !supported.includes(relayProto)) {
    return reject(`${site}限定 ${relayProto}，${label} 仅支持 ${supported.join(' / ')}。请换兼容站点，控制台不转换协议`);
  }
  if (explicit && relayProto !== 'auto' && overrideProtocol !== relayProto) {
    return reject(`${site}限定 ${relayProto}，与所选 ${overrideProtocol} 冲突。请选择自动跟随站点或换站`);
  }
  if (explicit || relayProto !== 'auto') {
    const protocol = explicit || relayProto;
    if (!supported.includes(protocol)) return reject(`${label} 不支持协议 ${protocol}`);
    if (probeSupport(detected[protocol]) === false) return reject(`${site}探测结果不支持 ${protocol}，请核实端点或换站`);
    return { ok: true, protocol, source: explicit ? 'override' : 'relay' };
  }

  if (Object.keys(detected).length) {
    // 优先采用 agent 默认协议（若探测支持），否则按 agent 声明优先级选第一个探测支持的协议
    const ordered = [fallback, ...supported.filter((p) => p !== fallback)];
    const hit = ordered.find((p) => probeSupport(detected[p]) === true);
    if (hit) return { ok: true, protocol: hit, source: 'detected' };
    const candidate = ordered.find((p) => probeSupport(detected[p]) === null);
    if (candidate) return { ok: true, protocol: candidate, source: 'default-unchecked' };
    return {
      ok: false,
      protocol: null,
      reason: `中转站「${relay?.name || relay?.id}」探测结果不支持 ${supported.join(' / ')}`,
    };
  }

  return { ok: true, protocol: fallback, source: 'default' };
}

export function shQuote(v) {
  return "'" + String(v).replace(/'/g, "'\\''") + "'";
}

function normalizeExtraPathDirs(extraDirs = []) {
  const out = [];
  const list = Array.isArray(extraDirs) ? extraDirs : [extraDirs];
  for (const raw of list) {
    const d = String(raw ?? '').trim();
    if (!d || !path.isAbsolute(d) || /[\0\r\n:]/.test(d)) continue;
    try {
      if (!fs.statSync(d).isDirectory()) continue;
    } catch {
      continue;
    }
    if (!out.includes(d)) out.push(d);
  }
  return out;
}

export function safeBasePath(binDir, extraDirs = []) {
  const base = [binDir, '/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin'];
  // 飞牛应用运行时里的 Node（dsh 等 agent 的启动脚本依赖 node）
  for (const d of ['/var/apps/nodejs_v26/target/bin', '/var/apps/nodejs_v24/target/bin', '/var/apps/nodejs_v22/target/bin']) {
    try { if (fs.statSync(d).isDirectory()) base.push(d); } catch {}
  }
  const seen = new Set(base.filter(Boolean));
  for (const d of normalizeExtraPathDirs(extraDirs)) {
    if (!seen.has(d)) {
      seen.add(d);
      base.push(d);
    }
  }
  return base.filter(Boolean).join(':');
}

const MAX_VERSION_LEN = 64;
const STRICT_SEMVER_ONLY_RE = /^\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export function parseToolVersion(raw) {
  const cleaned = String(raw ?? '').replace(ANSI_ESCAPE_RE, '').replace(CTRL_CHARS_RE, '').trim();
  if (!cleaned) return '';
  const text = redactSecrets(cleaned).trim();
  if (!text || text !== cleaned) return '';
  // 匹配独立 semver（允许前导 v/V，禁止紧贴字母、数字、下划线或脱敏标记），并完整保留 prerelease/build 后缀；解析失败返回空串，绝不回退原始输出
  const m = text.match(/(?:^|[\s:=(])v?(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?=$|[\s,;)"'\]])/i);
  const fallback = m
    ? null
    : text.match(/(?<![A-Za-z0-9._-])v?(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)(?![A-Za-z0-9._\-\[])/i);
  const candidate = m ? m[1] : (fallback ? fallback[1] : '');
  if (!candidate || candidate.length > MAX_VERSION_LEN || !STRICT_SEMVER_ONLY_RE.test(candidate)) return '';
  return candidate;
}

function cleanEnv(binDir, extra = {}) {
  const env = {
    PATH: safeBasePath(binDir),
    LANG: process.env.LANG || 'C.UTF-8',
    LC_ALL: process.env.LC_ALL || 'C.UTF-8',
    TERM: 'dumb',
    HOME: extra.HOME || process.env.HOME || '/tmp',
  };
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null && v !== '') env[k] = String(v);
  }
  return env;
}

function killChildTree(child, sig) {
  if (!child || !child.pid) return;
  try { process.kill(-child.pid, sig); } catch {}
  try { child.kill(sig); } catch {}
}

// ---------- 探针 ----------
const DEFAULT_PROBE_TIMEOUT_MS = 5000;
// 安装校验与托管重型 CLI 的扫描需要留出解压、加载原生二进制的时间。
export const MANAGED_PROBE_TIMEOUT_MS = 30000;

export function probeBinary(bin, binDir, extraEnv = {}, opts = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    const timeoutMs = Number.isFinite(Number(opts?.timeoutMs)) && Number(opts.timeoutMs) > 0
      ? Number(opts.timeoutMs)
      : DEFAULT_PROBE_TIMEOUT_MS;
    const onChild = typeof opts?.onChild === 'function' ? opts.onChild : null;
    let child;
    try {
      child = spawn(bin, ['--version'], {
        env: cleanEnv(binDir, extraEnv),
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
    } catch (e) {
      return finish({ ok: false, code: -1, errorCode: e?.code || '', error: String(e.message || e) });
    }
    if (onChild) {
      try { onChild(child); } catch {}
    }
    let out = '';
    let outTruncated = false;
    const MAX_PROBE_CAPTURE = 16384;
    const append = (d) => {
      if (outTruncated) return;
      const chunk = d.toString();
      if (out.length + chunk.length > MAX_PROBE_CAPTURE) {
        out += chunk.slice(0, MAX_PROBE_CAPTURE - out.length);
        outTruncated = true;
        return;
      }
      out += chunk;
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = setTimeout(() => {
      killChildTree(child, 'SIGKILL');
      const trimmed = out.trim();
      finish({
        ok: false,
        code: -1,
        timedOut: true,
        error: `探测超时（--version ${timeoutMs / 1000} 秒无响应）`,
        raw: sanitizeBoundedText(trimmed, 300, { wasTruncated: outTruncated }),
        output: sanitizeBoundedText(trimmed, 4096, { wasTruncated: outTruncated }),
      });
    }, timeoutMs);
    timer.unref?.();
    child.on('error', (e) => {
      clearTimeout(timer);
      finish({ ok: false, code: -1, errorCode: e?.code || '', error: sanitizeBoundedText(String(e.message || e), 300) });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const raw = out.trim();
      const first = raw.replace(ANSI_ESCAPE_RE, '').replace(CTRL_CHARS_RE, '').split(/\r?\n/).find((l) => l.trim()) || '';
      if (code === 0) {
        const safeOutput = sanitizeBoundedText(raw, 4096, { wasTruncated: outTruncated });
        const safeRaw = sanitizeBoundedText(first, 200, { wasTruncated: outTruncated });
        let ver = parseToolVersion(safeOutput);
        // 多行输出仅因尾部命中超长不透明串被替换为占位符时，允许从独立通过安全检查的首行恢复版本号
        if (!ver && safeOutput === TRUNCATED_SENSITIVE_PLACEHOLDER && safeRaw && safeRaw !== TRUNCATED_SENSITIVE_PLACEHOLDER) {
          ver = parseToolVersion(safeRaw);
        }
        finish({
          ok: true,
          code,
          signal: signal || null,
          version: ver,
          raw: safeRaw,
          output: safeOutput,
        });
      } else {
        const exitDesc = typeof code === 'number' ? `退出码 ${code}` : (signal ? `被信号 ${signal} 终止` : `退出码 ${code}`);
        const safeErr = sanitizeBoundedText(raw, 300, { wasTruncated: outTruncated });
        finish({
          ok: false,
          code: typeof code === 'number' ? code : -1,
          signal: signal || null,
          error: safeErr || exitDesc,
          raw: safeErr,
          output: sanitizeBoundedText(raw, 4096, { wasTruncated: outTruncated }),
        });
      }
    });
  });
}

export function hasValidAuthFile(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size <= 0) return false;
    const text = fs.readFileSync(file, 'utf8').trim();
    if (!text) return false;
    if (text === '{}' || text === '[]' || /^null$/i.test(text)) return false;
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        const data = JSON.parse(text);
        if (Array.isArray(data)) return data.length > 0;
        return !!data && typeof data === 'object' && Object.keys(data).length > 0;
      } catch {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function evaluateCandidate(agent, raw, binDir) {
  const c = { path: raw.path, source: 'managed', appName: null, runnable: false, version: '', error: '', home: '', auth: false, authFile: '' };
  try { c.real = fs.realpathSync(raw.path); } catch { c.real = raw.path; }
  try {
    const st = fs.statSync(raw.path);
    if (!st.isFile()) { c.error = '不是文件'; return c; }
    fs.accessSync(raw.path, fs.constants.X_OK);
  } catch (e) {
    if (e.code === 'EACCES' || e.code === 'EPERM') {
      c.error = 'permission denied：当前应用用户（orca-console）无权读取/执行该托管文件';
    } else {
      c.error = e.code === 'ENOENT' ? '路径不存在' : String(e.message || e);
    }
    return c;
  }
  const heavy = agent.id === 'kilo' || agent.id === 'grok';
  // Grok 复用安装时解压到 HOME/.grok/bin 的文件。
  const probeHome = agent.id === 'grok' && raw.managedHome ? raw.managedHome : '';
  const probe = await probeBinary(raw.path, binDir, probeHome ? { HOME: probeHome } : {}, {
    timeoutMs: heavy ? MANAGED_PROBE_TIMEOUT_MS : DEFAULT_PROBE_TIMEOUT_MS,
  });
  if (probe.ok) {
    c.runnable = true;
    c.version = probe.version || '';
  } else {
    c.error = probe.error || '无法执行 --version';
    c.probeRaw = probe.raw || '';
  }
  return c;
}

// 受控并发执行异步任务
async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
    }
  };
  const count = Math.min(Math.max(1, limit), items.length);
  await Promise.all(Array.from({ length: count }, () => worker()));
  return results;
}

export function isSameFilePath(a, b) {
  if (!a || !b) return false;
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  if (ra === rb) return true;
  let realA = ra, realB = rb;
  try { realA = fs.realpathSync(ra); } catch {}
  try { realB = fs.realpathSync(rb); } catch {}
  return realA === realB;
}

// 仅评估托管安装目录下的候选二进制（不扫描 /vol*/@appdata、@appcenter 或全局 PATH）
export async function detectAgent(agent, binDir, managedPath = '', managedHome = '') {
  if (!managedPath) return { candidates: [], unreadable: [] };
  const candidate = await evaluateCandidate(agent, { path: managedPath, source: 'managed', managedHome }, binDir);
  return { candidates: [candidate], unreadable: [] };
}

export async function detectAll(binDir, _settings, _force = false, managedBins = null, managedHome = '') {
  const managed = (id) => (managedBins && typeof managedBins[id] === 'string' ? managedBins[id] : '');
  return mapWithConcurrency(REGISTRY, 4, async (agent) => {
    const d = await detectAgent(agent, binDir, managed(agent.id), managedHome);
    return { agent, ...d };
  });
}

// ---------- shim 生成 ----------
export function agentHome(agentsDir, agentId) {
  return path.join(agentsDir, agentId);
}

export function shimPath(binDir, agent) {
  return path.join(binDir, agent.cmd);
}

export function writeShim(agent, entry, binDir, agentsDir, opts = {}) {
  fs.mkdirSync(binDir, { recursive: true });
  const home = agentHome(agentsDir, agent.id);
  fs.mkdirSync(home, { recursive: true });
  // Claude Code 在 stream-json / 控制协议模式下需要 .claude.json 里的完成引导标记，否则模型探测会一直挂起。
  if (agent.id === 'claude') {
    const stub = path.join(home, '.claude.json');
    if (!fs.existsSync(stub)) {
      try { fs.writeFileSync(stub, JSON.stringify({ hasCompletedOnboarding: true }), { mode: 0o600 }); } catch {}
    }
  }
  const lines = ['#!/bin/sh', `# Orca 控制台生成的 ${agent.label} (${agent.cmd}) 包装脚本；改配置后会自动重写`];
  const envObj = entry.env && typeof entry.env === 'object' ? entry.env : {};
  const envDefaults = entry.envDefaults && typeof entry.envDefaults === 'object' ? entry.envDefaults : {};
  const validKeyRe = /^[A-Za-z_][A-Za-z0-9_]*$/;
  const defaultKeys = Object.keys(envDefaults).filter((k) => validKeyRe.test(k) && !Object.prototype.hasOwnProperty.call(envObj, k));
  const hasDefaultHome = defaultKeys.includes('HOME');
  if (!hasDefaultHome) {
    lines.push(`export HOME=${shQuote(home)}`);
  }
  // 部分 agent（如 dsh）的启动脚本依赖 node：优先纳入显式/探测到的非标准 Node 目录，再补飞牛常见 Node 运行时目录。
  const customInput = [
    ...(Array.isArray(opts?.extraNodeDirs) ? opts.extraNodeDirs : (opts?.extraNodeDirs ? [opts.extraNodeDirs] : [])),
    ...(Array.isArray(entry?.extraNodeDirs) ? entry.extraNodeDirs : (entry?.extraNodeDirs ? [entry.extraNodeDirs] : [])),
    ...(entry?.nodeDir ? [entry.nodeDir] : []),
  ];
  const nodeDirs = [];
  const addNodeDir = (d) => { if (d && !nodeDirs.includes(d)) nodeDirs.push(d); };
  for (const d of normalizeExtraPathDirs(customInput)) addNodeDir(d);
  for (const d of ['/var/apps/nodejs_v26/target/bin', '/var/apps/nodejs_v24/target/bin', '/var/apps/nodejs_v22/target/bin', '/usr/local/bin']) {
    try { if (fs.statSync(d).isDirectory()) addNodeDir(d); } catch {}
  }
  if (nodeDirs.length) lines.push(`export PATH=${shQuote(nodeDirs.join(':'))}:"$PATH"`);
  // 默认值仅在变量未设置/为空时生效，保留 Orca 多托管账户注入的 HOME / CLAUDE_CONFIG_DIR / CODEX_HOME；
  // 使用 POSIX 单引号转义 + if 判空，避免 ' 或 } 在 sh/bash 默认值展开下语法报错或拼接污染变量。
  for (const k of defaultKeys) {
    const v = envDefaults[k];
    if (v !== undefined && v !== null && String(v) !== '') {
      lines.push(`if [ -z "\${${k}:-}" ]; then export ${k}=${shQuote(v)}; fi`);
    }
  }
  for (const [k, v] of Object.entries(envObj)) {
    // settings 若被外部写入恶意键名，生成 shim 时跳过非法/注入型键，防 shell 注入
    if (!validKeyRe.test(k) || isForbiddenEnvKey(k)) continue;
    if (v !== undefined && v !== null && String(v) !== '') lines.push(`export ${k}=${shQuote(v)}`);
  }
  // Headless Linux NAS 通常没有 DBus / org.freedesktop.secrets，默认禁用系统 keyring 避免 goose 报错（允许用户覆盖）。
  if (agent.id === 'goose' && !Object.prototype.hasOwnProperty.call(envObj, 'GOOSE_DISABLE_KEYRING') && !defaultKeys.includes('GOOSE_DISABLE_KEYRING')) {
    lines.push('if [ -z "${GOOSE_DISABLE_KEYRING:-}" ]; then export GOOSE_DISABLE_KEYRING=\'1\'; fi');
  }
  // Do not replace site-wide defaults or change a user-selected settings path.
  if (agent.id === 'qwen' && opts.qwenDefaults) {
    lines.push(
      'if [ -z "${QWEN_CODE_SYSTEM_DEFAULTS_PATH:-}${QWEN_CODE_SYSTEM_SETTINGS_PATH:-}" ] && [ ! -e /etc/qwen-code/system-defaults.json ]; then',
      `  export QWEN_CODE_SYSTEM_DEFAULTS_PATH=${shQuote(opts.qwenDefaults)}`,
      'fi',
    );
  }
  // Newer versions of Orca's Qwen adapter can also request --list-models.
  // Only answer this exact discovery command for a managed OpenAI relay.
  if (agent.id === 'qwen' && opts.qwenList) {
    lines.push(`if [ "$#" = 1 ] && [ "$1" = --list-models ]; then exec cat ${shQuote(opts.qwenList)}; fi`);
  }
  if (agent.id === 'opencode' && entry.relayId && entry.authMode === 'relay') {
    // OpenCode 2 removed --verbose. Its plain listing still contains provider/model IDs.
    lines.push(
      'if [ "$#" = 2 ] && [ "$1" = models ] && [ "$2" = --verbose ]; then',
      `  if ${shQuote(entry.path)} models --help 2>&1 | grep -q -- --standalone; then set -- models --standalone; fi`,
      'fi',
    );
  }
  // Only constrain a plain, signed-out app-server. Do not mask an explicit
  // provider, local model, API account, or an account injected by Orca.
  if (agent.id === 'codex' && opts.emptyCatalog) {
    const override = shQuote('model_catalog_json=' + JSON.stringify(opts.emptyCatalog));
    lines.push(
      'orca_codex_dir="${CODEX_HOME:-$HOME/.codex}"',
      'if [ "${1:-}" = app-server ] && [ -z "${OPENAI_API_KEY:-}${CODEX_API_KEY:-}${OPENAI_BASE_URL:-}" ] &&',
      '   ! grep -Eq "model_provider|model_catalog_json|oss_provider|base_url" "$orca_codex_dir/config.toml" 2>/dev/null &&',
      `   ${shQuote(entry.path)} login status </dev/null 2>&1 | grep -Fxq 'Not logged in'; then`,
      `  set -- "$@" -c ${override}`,
      'fi',
    );
  }
  lines.push(`exec ${shQuote(entry.path)} "$@"`);
  const file = shimPath(binDir, agent);
  // 包装脚本里可能包含 API Key 等环境变量，原子写入且只允许属主读写执行
  atomicWrite(file, lines.join('\n') + '\n', 0o700);
  return file;
}

export function removeShim(agent, binDir) {
  try { fs.unlinkSync(shimPath(binDir, agent)); } catch {}
}

export function testShim(agent, binDir) {
  return new Promise((resolve) => {
    const shim = shimPath(binDir, agent);
    if (!fs.existsSync(shim)) return resolve({ ok: false, code: -1, ms: 0, output: '包装脚本不存在，请先接入该 agent' });
    const t0 = Date.now();
    let out = '';
    let child;
    try {
      child = spawn(shim, ['--version'], { env: cleanEnv(binDir), stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      return resolve({ ok: false, code: -1, ms: 0, output: String(e.message || e) });
    }
    child.stdout.on('data', (d) => { if (out.length < 4000) out += d.toString(); });
    child.stderr.on('data', (d) => { if (out.length < 4000) out += d.toString(); });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 10000);
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, code: -1, ms: Date.now() - t0, output: String(e.message || e) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ ok: code === 0, code, ms: Date.now() - t0, output: out.trim().slice(0, 2000) }); });
  });
}
