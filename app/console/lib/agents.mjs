// Agent 注册表、NAS 已安装 agent 自动探测、包装脚本（shim）生成。
// 设计：声明式注册表 + 有限深度目录扫描 + PATH 扫描 + --version 探针。
// 所有外部命令均不经 shell；生成的 shim 对路径与环境变量做 POSIX 单引号转义。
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
export const KNOWN_PROTOCOLS = [PROTOCOL_OPENAI_RESPONSES, PROTOCOL_OPENAI_CHAT, PROTOCOL_ANTHROPIC_MESSAGES];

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
    protocols: [PROTOCOL_OPENAI_RESPONSES, PROTOCOL_OPENAI_CHAT], defaultProtocol: PROTOCOL_OPENAI_RESPONSES, relayAdapter: 'codex', multiProvider: true,
  },
  {
    id: 'opencode', label: 'OpenCode', cmd: 'opencode', aliases: ['opencode'],
    authFiles: ['.local/share/opencode/auth.json'],
    protocols: [PROTOCOL_OPENAI_RESPONSES, PROTOCOL_OPENAI_CHAT, PROTOCOL_ANTHROPIC_MESSAGES], defaultProtocol: PROTOCOL_OPENAI_CHAT, relayAdapter: 'opencode', multiProvider: true,
  },
  { id: 'gemini', label: 'Gemini CLI', cmd: 'gemini', aliases: ['gemini'], authFiles: ['.gemini/oauth_creds.json'], ...GENERIC_PROTOCOL_META },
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
  { id: 'antigravity', label: 'Antigravity', cmd: 'agy', aliases: ['agy', 'antigravity'], authFiles: ['.antigravity/auth.json'], ...GENERIC_PROTOCOL_META },
  { id: 'devin', label: 'Devin CLI', cmd: 'devin', aliases: ['devin'], authFiles: ['.devin/auth.json'], ...GENERIC_PROTOCOL_META },
  { id: 'zcode', label: 'ZCode', cmd: 'zcode', aliases: ['zcode'], authFiles: ['.zcode/auth.json'], ...GENERIC_PROTOCOL_META },
  { id: 'kilo', label: 'Kilo Code', cmd: 'kilo', aliases: ['kilo'], authFiles: ['.kilo/auth.json', '.local/share/kilo/auth.json'], ...GENERIC_PROTOCOL_META, relayAdapter: 'opencode', multiProvider: true },
  { id: 'cline', label: 'Cline', cmd: 'cline', aliases: ['cline'], authFiles: ['.cline/auth.json'], ...GENERIC_PROTOCOL_META },
  { id: 'continue', label: 'Continue', cmd: 'continue', aliases: ['continue'], authFiles: ['.continue/auth.json'], ...GENERIC_PROTOCOL_META },
  { id: 'codebuddy', label: 'CodeBuddy', cmd: 'codebuddy', aliases: ['codebuddy'], authFiles: ['.codebuddy/auth.json'], protocols: [PROTOCOL_OPENAI_CHAT], defaultProtocol: PROTOCOL_OPENAI_CHAT, relayAdapter: 'codebuddy', multiProvider: false },
  { id: 'command-code', label: 'Command Code', cmd: 'command-code', aliases: ['command-code'], authFiles: ['.command-code/auth.json'], ...GENERIC_PROTOCOL_META },
  { id: 'augment', label: 'Auggie', cmd: 'auggie', aliases: ['auggie'], authFiles: ['.augment/auth.json'], ...GENERIC_PROTOCOL_META },
];

export const AGENT_BY_ID = Object.assign(Object.create(null), Object.fromEntries(REGISTRY.map((a) => [a.id, a])));

export function resolveAgentProtocol(agent, relay, overrideProtocol = '') {
  const supported = Array.isArray(agent?.protocols) && agent.protocols.length ? agent.protocols : [PROTOCOL_OPENAI_CHAT];
  const fallback = supported.includes(agent?.defaultProtocol) ? agent.defaultProtocol : supported[0];
  if (overrideProtocol && overrideProtocol !== 'auto') {
    if (!supported.includes(overrideProtocol)) {
      return { ok: false, protocol: null, reason: `${agent?.label || agent?.id} 不支持协议 ${overrideProtocol}` };
    }
    return { ok: true, protocol: overrideProtocol, source: 'override' };
  }

  const relayProto = relay?.protocol || 'auto';
  const detected = relay?.detectedProtocols && typeof relay.detectedProtocols === 'object' ? relay.detectedProtocols : {};
  const hasDetected = Object.keys(detected).length > 0;

  if (relayProto !== 'auto') {
    if (!supported.includes(relayProto)) {
      return {
        ok: false,
        protocol: null,
        reason: `中转站「${relay?.name || relay?.id}」协议为 ${relayProto}，${agent?.label || agent?.id} 仅支持 ${supported.join(' / ')}`,
      };
    }
    return { ok: true, protocol: relayProto, source: 'relay' };
  }

  if (hasDetected) {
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

// 已知飞牛应用目录 → agent id（目录读不了时用于提示用户去授权）
const APP_NAME_HINTS = { ClaudeCode: 'claude', Harness: 'dsh' };

// 已知安装路径直探：应用目录可能只给当前用户 x 权限（不能列目录，但可按已知路径访问）。
// pattern 里的 * 只会出现在可列举的目录层级上。
const KNOWN_PROBES = {
  claude: [
    { base: '/vol{v}/@appdata/ClaudeCode/claude', patterns: ['versions/*/claude', 'versions/*/bin/claude', 'claude'] },
  ],
  dsh: [
    { base: '/vol{v}/@appdata/Harness', patterns: ['server/.bin/dsh', 'server/*/node_modules/.bin/dsh', 'server/*/bin/dsh'] },
  ],
};

function expandProbe(base, pattern) {
  let cur = [base];
  for (const seg of pattern.split('/')) {
    const next = [];
    for (const c of cur) {
      if (seg === '*') {
        let entries = [];
        try { entries = fs.readdirSync(c); } catch {}
        for (const e of entries) next.push(path.join(c, e));
      } else {
        next.push(path.join(c, seg));
      }
    }
    cur = next;
  }
  return cur.filter((p) => {
    try { return fs.statSync(p).isFile(); } catch { return false; }
  });
}

function probeKnown(agent) {
  const probes = KNOWN_PROBES[agent.id];
  if (!probes) return [];
  const out = [];
  const volumes = [];
  try {
    for (const name of fs.readdirSync('/')) if (/^vol\d+$/.test(name)) volumes.push('/' + name);
  } catch {}
  if (volumes.length === 0) volumes.push('/vol1');
  for (const vol of volumes) {
    for (const probe of probes) {
      const base = probe.base.replace('/vol{v}', vol);
      for (const pat of probe.patterns) {
        for (const p of expandProbe(base, pat)) out.push({ path: p, source: 'app:known' });
      }
    }
  }
  return out;
}

const SKIP_DIRS = new Set(['.cache', '.git', '.npm', '.pnpm-store', '.local', '.config', '.ssh', '.vscode', 'attachments', 'browser', 'office', 'runtime', 'sandbox', 'tmp', 'temp', 'logs', 'backup', 'terminal-sessions', 'npm-cache', 'pnpm', 'dist', 'out', 'resources', 'runtimes', 'native-chat-visuals', 'computer-use-linux', 'computer-use-windows']);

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

// ---------- 有限深度扫描：在 root 下找 basename 命中 cmdNames 的可执行文件 ----------
function walkFind(root, cmdNames, opts = {}) {
  const maxDepth = opts.maxDepth ?? 5;
  const budget = opts.budget || { n: 0, max: opts.maxEntries ?? 4000 };
  const out = [];
  const unreadable = [];
  const cmdSet = new Set(cmdNames.map((c) => c.toLowerCase()));
  const visited = new Set();

  function walk(dir, depth) {
    if (depth > maxDepth || budget.n >= budget.max) return;
    let st;
    try { st = fs.statSync(dir); } catch { return; }
    if (!st.isDirectory()) return;
    let real;
    try { real = fs.realpathSync(dir); } catch { real = dir; }
    if (visited.has(real)) return;
    visited.add(real);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) {
      if ((e.code === 'EACCES' || e.code === 'EPERM') && depth === 0) unreadable.push(dir);
      return;
    }
    for (const ent of entries) {
      if (budget.n >= budget.max) return;
      budget.n++;
      const full = path.join(dir, ent.name);
      let isDir = ent.isDirectory();
      let isFile = ent.isFile();
      if (ent.isSymbolicLink()) {
        try { const s = fs.statSync(full); isDir = s.isDirectory(); isFile = s.isFile(); } catch { continue; }
      }
      if (isDir) {
        if (ent.name === 'node_modules') {
          const binDir = path.join(full, '.bin');
          try { if (fs.statSync(binDir).isDirectory()) walk(binDir, depth + 1); } catch {}
          continue;
        }
        if (ent.name.startsWith('.') && ent.name !== '.bin') continue;
        if (SKIP_DIRS.has(ent.name)) continue;
        walk(full, depth + 1);
      } else if (isFile) {
        const lower = ent.name.toLowerCase();
        if (cmdSet.has(lower)) {
          // 只收具有可执行位的常规文件（即使当前用户因权限不足无法执行，也保留用于提示 permission denied）
          try {
            const fst = fs.statSync(full);
            if ((fst.mode & 0o111) !== 0) out.push(full);
          } catch {}
        }
      }
    }
  }
  walk(root, 0);
  return { found: out, unreadable };
}

function scanVolumes(cmdNames) {
  const found = [];
  const unreadable = [];
  const volumes = [];
  try {
    for (const name of fs.readdirSync('/')) {
      if (/^vol\d+$/.test(name)) volumes.push('/' + name);
    }
  } catch {}
  if (volumes.length === 0) volumes.push('/vol1');
  for (const vol of volumes) {
    for (const sub of ['@appdata', '@appcenter']) {
      const base = path.join(vol, sub);
      let apps = [];
      try { apps = fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()); }
      catch { continue; }
      for (const app of apps) {
        // 跳过本应用自身目录（避免把控制台包装脚本或 orcad 内部文件误探测为 agent）
        if ((sub === '@appdata' || sub === '@appcenter') && ['Orca', 'orca-console'].includes(app.name)) continue;
        const appRoot = path.join(base, app.name);
        const r = walkFind(appRoot, cmdNames, { maxDepth: 5, maxEntries: 3000 });
        for (const p of r.found) found.push({ path: p, source: `app:${app.name}`, appName: app.name });
        for (const u of r.unreadable) unreadable.push({ path: u, appName: app.name, agent: APP_NAME_HINTS[app.name] });
      }
    }
  }
  return { found, unreadable };
}

function scanPathDirs(cmdNames) {
  const found = [];
  const dirs = new Set();
  for (const d of (process.env.PATH || '').split(':')) if (d) dirs.add(d);
  for (const d of ['/usr/local/bin', '/usr/bin', '/usr/local/sbin', '/bin', '/opt/homebrew/bin']) dirs.add(d);
  for (const d of dirs) {
    for (const name of cmdNames) {
      const p = path.join(d, name);
      try {
        const st = fs.statSync(p);
        if (st.isFile()) found.push({ path: p, source: 'PATH' });
      } catch {}
    }
  }
  return found;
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

const SYSTEM_BIN_DIRS = new Set(['/bin', '/sbin', '/usr/bin', '/usr/sbin', '/usr/local/bin', '/usr/local/sbin', '/opt/homebrew/bin']);

function deriveHome(agent, binPath) {
  let p = binPath;
  try { p = fs.realpathSync(binPath); } catch {}
  if (agent.id === 'claude') {
    const m = p.match(/^(.*)\/claude\/versions\//);
    if (m) return m[1] + '/claude';
  }
  if (agent.id === 'dsh') {
    const m = p.match(/^(.*)\/server\//);
    if (m) return m[1];
  }
  const dir = path.dirname(p);
  if (SYSTEM_BIN_DIRS.has(dir)) return '';
  const parent = path.dirname(dir);
  for (const rel of agent.authFiles || []) {
    if (hasValidAuthFile(path.join(dir, rel))) return dir;
    if (parent && parent !== dir && !SYSTEM_BIN_DIRS.has(parent)) {
      if (hasValidAuthFile(path.join(parent, rel))) return parent;
    }
  }
  return dir;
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

function checkAuth(agent, home) {
  if (!home) return { ok: false };
  for (const rel of agent.authFiles || []) {
    const f = path.join(home, rel);
    if (hasValidAuthFile(f)) return { ok: true, file: rel };
  }
  return { ok: false };
}

// 自动探针（执行 --version）的信任边界：仅托管安装、管理员已配置路径、已知应用目录
// （ClaudeCode/Harness 等映射命中）、系统 PATH 目录可自动执行；扫描其他应用目录发现的
// 同名文件只列为候选待管理员确认，绝不在启动/列表刷新时直接执行。
export function isTrustedProbeSource(agent, raw) {
  const src = String(raw?.source || '');
  if (src === 'managed' || src === 'manual' || src === 'app:known') return true;
  if (src === 'PATH') {
    return SYSTEM_BIN_DIRS.has(path.dirname(String(raw.path || '')));
  }
  if (src.startsWith('app:')) {
    const appName = raw.appName || src.slice(4);
    return APP_NAME_HINTS[appName] === agent.id;
  }
  return false;
}

async function evaluateCandidate(agent, raw, binDir) {
  const c = { path: raw.path, source: raw.source, appName: raw.appName || null, runnable: false, version: '', error: '', home: '', auth: false, authFile: '', needsConfirmation: false };
  try { c.real = fs.realpathSync(raw.path); } catch { c.real = raw.path; }
  try {
    const st = fs.statSync(raw.path);
    if (!st.isFile()) { c.error = '不是文件'; return c; }
    fs.accessSync(raw.path, fs.constants.X_OK);
  } catch (e) {
    if (e.code === 'EACCES' || e.code === 'EPERM') {
      c.error = 'permission denied：当前应用用户（orca-console）无权读取/执行，请到 飞牛应用中心 → Orca → 设置 → 授权目录 授权该目录';
    } else {
      c.error = e.code === 'ENOENT' ? '路径不存在' : String(e.message || e);
    }
    return c;
  }
  c.home = deriveHome(agent, raw.path);
  const auth = checkAuth(agent, c.home);
  c.auth = auth.ok;
  c.authFile = auth.file || '';
  if (!isTrustedProbeSource(agent, raw)) {
    c.needsConfirmation = true;
    c.error = '在其他应用目录中发现，未自动执行验证；确认来源可信后请手动填写该路径接入';
    return c;
  }
  const heavy = raw.source === 'managed' && (agent.id === 'kilo' || agent.id === 'grok');
  // Grok 复用安装时解压到 HOME/.grok/bin 的文件，不改变登录态来源 c.home。
  const probeHome = agent.id === 'grok' && raw.managedHome ? raw.managedHome : c.home;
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

function agentCmds(agent) {
  return agent.aliases && agent.aliases.length ? agent.aliases : [agent.cmd];
}

// 扫描并评估一个 agent 的全部候选（可接收共享的 preScanned 避免重复遍历存储卷，以及可选的 managedPath）
export async function detectAgent(agent, binDir, manualPath = '', preScanned = null, managedPath = '', managedHome = '') {
  const cmds = agentCmds(agent);
  const cmdSet = new Set(cmds.map((c) => c.toLowerCase()));
  const vol = preScanned ? preScanned.vol : scanVolumes(cmds);
  const pth = preScanned ? preScanned.pth : scanPathDirs(cmds);
  const known = probeKnown(agent);
  const volHits = preScanned ? vol.found.filter((r) => cmdSet.has(path.basename(r.path).toLowerCase())) : vol.found;
  const pathHits = preScanned ? pth.filter((r) => cmdSet.has(path.basename(r.path).toLowerCase())) : pth;
  const raws = [];
  if (managedPath) raws.push({ path: managedPath, source: 'managed', managedHome });
  raws.push(...volHits, ...known, ...pathHits);
  if (manualPath) raws.push({ path: manualPath, source: 'manual' });

  const seen = new Set();
  const uniq = [];
  for (const r of raws) {
    let real = path.resolve(r.path);
    try { real = fs.realpathSync(real); } catch {}
    if (seen.has(real)) continue;
    seen.add(real);
    uniq.push(r);
  }
  const candidates = await mapWithConcurrency(uniq, 4, (r) => evaluateCandidate(agent, r, binDir));

  // 去重后按可运行优先、managed/app 来源优先、版本新优先排序
  const verCmp = (a, b) => {
    const pa = String(a.version || '').split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
    const pb = String(b.version || '').split(/[.\-+]/).map((x) => parseInt(x, 10) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pb[i] || 0) - (pa[i] || 0);
      if (d !== 0) return d;
    }
    return 0;
  };
  const srcRank = (s) => (s === 'managed' ? 0 : s.startsWith('app:') ? 1 : s === 'PATH' ? 2 : 3);
  candidates.sort((a, b) => {
    if (a.runnable !== b.runnable) return a.runnable ? -1 : 1;
    const as = srcRank(a.source);
    const bs = srcRank(b.source);
    if (as !== bs) return as - bs;
    const vc = verCmp(a, b);
    if (vc !== 0) return vc;
    return a.path.localeCompare(b.path);
  });

  // 只报告与该 agent 相关的不可读应用目录（按已知应用名映射）
  const unreadable = vol.unreadable.filter((u) => u.agent === agent.id);
  return { candidates, unreadable };
}

export async function detectAll(binDir, settings, _force = false, managedBins = null, managedHome = '') {
  const manual = (id) => (settings.agents?.[id]?.path || '').trim();
  const managed = (id) => (managedBins && typeof managedBins[id] === 'string' ? managedBins[id] : '');
  // 合并全部 agent 别名，仅遍历一次存储卷与 PATH
  const allCmdSet = new Set();
  for (const agent of REGISTRY) {
    for (const c of agentCmds(agent)) allCmdSet.add(c);
  }
  const allCmds = [...allCmdSet];
  const preScanned = {
    vol: scanVolumes(allCmds),
    pth: scanPathDirs(allCmds),
  };
  return mapWithConcurrency(REGISTRY, 4, async (agent) => {
    const d = await detectAgent(agent, binDir, manual(agent.id), preScanned, managed(agent.id), managedHome);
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
  if (agent.id === 'claude' && entry.homeMode !== 'reuse') {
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
    if (entry.homeMode === 'reuse') {
      if (entry.reuseHome) lines.push(`export HOME=${shQuote(entry.reuseHome)}`);
    } else {
      lines.push(`export HOME=${shQuote(home)}`);
    }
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
      '   [ ! -e "$orca_codex_dir/auth.json" ] &&',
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

// 从本机已安装 app 的 agent home 导入登录态到隔离 home（目前支持 claude）。
// required 是判断「登录态已导入」的关键文件；其它文件（如 settings.json）能读到就一并带上。
const IMPORT_SPEC = {
  claude: {
    required: ['.claude/.credentials.json'],
    optional: ['.claude.json', '.claude/settings.json'],
  },
};

export function importLoginState(agent, sourceHome, agentsDir) {
  const spec = IMPORT_SPEC[agent.id];
  if (!spec) return { ok: false, msg: '该 agent 暂不支持自动导入登录态' };
  if (!sourceHome) return { ok: false, msg: '未找到来源登录目录' };
  const dest = agentHome(agentsDir, agent.id);
  fs.mkdirSync(dest, { recursive: true });
  const copied = [];
  const failed = [];
  const copyOne = (rel) => {
    const src = path.join(sourceHome, rel);
    const dst = path.join(dest, rel);
    try {
      fs.accessSync(src, fs.constants.R_OK);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      try { fs.chmodSync(dst, 0o600); } catch {}
      copied.push(rel);
      return true;
    } catch (e) {
      failed.push({ file: rel, error: e.code || String(e.message || e) });
      return false;
    }
  };
  let requiredOk = true;
  for (const rel of spec.required) if (!copyOne(rel)) requiredOk = false;
  if (!requiredOk) {
    const denied = failed.some((f) => f.error === 'EACCES' || f.error === 'EPERM');
    return {
      ok: false,
      msg: denied
        ? '来源登录态文件不可读（permission denied）。请到 飞牛应用中心 → Orca → 设置 → 授权目录 授权来源应用目录后重试，或直接在 Orca 终端里登录。'
        : '来源目录里没有找到登录态文件（尚未登录）。请先在来源应用登录，或直接在 Orca 终端里登录。',
      copied,
      failed,
    };
  }
  for (const rel of spec.optional) copyOne(rel);
  return { ok: true, msg: `已导入登录态文件：${copied.join('、')}`, copied, failed };
}
