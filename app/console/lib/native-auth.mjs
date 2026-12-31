// 原生账号（Claude Code / Codex）CLI 输出解析（纯函数，便于单测）。
import { redactSecrets } from './relay.mjs';

// 剥离 CSI ANSI 与 OSC（如 OSC 8 超链接）控制序列。
export const NATIVE_ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*(?:\x1b\\|$)|[@-Z\\-_])/g;
const C1_CONTROL_RE = /[\x80-\x9f]/g;

export const ORCA_CLOUD_LOGIN_HOSTS = Object.freeze(['login.onorca.dev']);
export const GH_LOGIN_HOSTS = Object.freeze(['github.com']);
export const CODEX_LOGIN_HOSTS = Object.freeze(['auth.openai.com']);
export const CLAUDE_LOGIN_HOSTS = Object.freeze([
  'claude.ai',
  'claude.com',
  'console.anthropic.com',
  'platform.claude.com',
]);
export const GEMINI_LOGIN_HOSTS = Object.freeze(['accounts.google.com']);

const DEVICE_CODE_BAD_PREFIX_RE = /^(?:ERROR|ERR|FAIL|FAILED|HTTP|STATUS|EXIT|CODE|WARN|INFO)-/i;
const TRAILING_URL_PUNCT_RE = /[).,;>"'\]]+$/g;

export function nativeCleanOutput(raw) {
  return String(raw ?? '').replace(NATIVE_ANSI_RE, '').replace(C1_CONTROL_RE, '');
}

export function sanitizeHttpsOrigin(raw) {
  const cleaned = String(raw ?? '').trim().replace(TRAILING_URL_PUNCT_RE, '');
  if (!cleaned) return '';
  try {
    const u = new URL(cleaned);
    if (u.protocol !== 'https:' || u.username || u.password) return '';
    if (u.port && u.port !== '443') return '';
    return u.origin;
  } catch {
    return '';
  }
}

export function configuredOrcaCloudLoginOrigins(env = {}) {
  const origins = [];
  for (const key of ['ORCA_CLOUD_AUTHORIZE_URL', 'ORCA_CLOUD_AUTH_URL', 'ORCA_CLOUD_API_URL']) {
    const val = env && typeof env[key] === 'string' ? env[key].trim() : '';
    if (!val) continue;
    const origin = sanitizeHttpsOrigin(val);
    if (origin && !origins.includes(origin)) origins.push(origin);
  }
  return origins;
}

function hostMatchesAllowlist(host, allowedHosts) {
  if (!Array.isArray(allowedHosts) || !allowedHosts.length) return false;
  return allowedHosts.some((rawEntry) => {
    const entry = String(rawEntry ?? '').trim().toLowerCase();
    if (!entry) return false;
    if (entry.startsWith('.')) {
      const suffix = entry.slice(1);
      return Boolean(suffix) && (host === suffix || host.endsWith(entry));
    }
    return host === entry;
  });
}

export function sanitizeOfficialLoginUrl(raw, allowedHosts, allowedOrigins = []) {
  const cleaned = String(raw ?? '').trim().replace(TRAILING_URL_PUNCT_RE, '');
  if (!cleaned) return '';
  try {
    const u = new URL(cleaned);
    if (u.protocol !== 'https:' || u.username || u.password) return '';
    if (u.port && u.port !== '443') return '';
    const host = u.hostname.toLowerCase();
    if (hostMatchesAllowlist(host, allowedHosts)) return u.href;
    if (Array.isArray(allowedOrigins) && allowedOrigins.length) {
      for (const rawOrigin of allowedOrigins) {
        const origin = sanitizeHttpsOrigin(rawOrigin);
        if (origin && u.origin === origin) return u.href;
      }
    }
    return '';
  } catch {
    return '';
  }
}

// 线性扫描提取最后一个 JSON 对象：单趟栈匹配花括号（跳过字符串内花括号），
// 避免异常 CLI 输出触发二次方扫描阻塞事件循环；输入先截尾 256KB。
function extractLastJsonObject(text) {
  const src = text.length > 262144 ? text.slice(-262144) : text;
  const stack = [];
  const pairs = []; // {start, end} 按闭合顺序
  let inStr = false;
  let esc = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') stack.push(i);
    else if (ch === '}' && stack.length) pairs.push({ start: stack.pop(), end: i });
  }
  // 优先最靠后的闭合位置；同一闭合位置取最外层（start 最小）候选，与旧语义一致
  pairs.sort((a, b) => (b.end - a.end) || (a.start - b.start));
  let tried = 0;
  for (const { start, end } of pairs) {
    if (++tried > 64) break;
    try {
      const parsed = JSON.parse(src.slice(start, end + 1));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return null;
}

export function parseClaudeAuthStatusOutput(raw) {
  const text = nativeCleanOutput(raw).trim();
  let data = null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed;
  } catch {}
  if (!data) data = extractLastJsonObject(text);
  if (!data) return { loggedIn: false, method: '', account: '', message: redactSecrets(text).slice(0, 240) };
  if (/^oauth_token$/i.test(data.authMethod || '')) {
    return { loggedIn: false, method: 'oauth_token', account: '', message: '检测到令牌，未确认 Claude 官方账号登录' };
  }
  if (/api[-_ ]?key/i.test(data.authMethod || '')) {
    return { loggedIn: false, method: 'API Key', account: '', message: '正在使用 API Key，未确认 Claude 账号登录' };
  }
  const loggedIn = data.loggedIn === true;
  return {
    loggedIn,
    method: redactSecrets(String(data.authMethod || '')).slice(0, 80),
    account: redactSecrets(String(data.email || data.account || '')).slice(0, 160),
    message: loggedIn ? '已登录' : '未登录',
  };
}

export function parseCodexLoginStatusOutput(raw) {
  const text = nativeCleanOutput(raw).trim();
  const apiKey = /logged in (?:using|with) (?:an? )?api[ _-]?key/i.test(text);
  const loggedIn = /logged in (?:using|with) ChatGPT/i.test(text) && !/not logged in/i.test(text);
  if (apiKey) return { loggedIn: false, method: 'API Key', account: '', message: '正在使用独立 API Key，未确认 ChatGPT 账号登录' };
  const account = redactSecrets(text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.includes('@')) || '').slice(0, 160);
  return {
    loggedIn,
    method: loggedIn ? 'ChatGPT' : '',
    account,
    message: loggedIn ? '已登录' : '未登录',
  };
}

export function parseCodexDevicePromptOutput(raw) {
  const text = nativeCleanOutput(raw);
  const urls = text.match(/https:\/\/[^\s"'<>]+/g) || [];
  let url = '';
  for (const cand of urls) {
    if (/codex\/device/i.test(cand)) {
      const ok = sanitizeOfficialLoginUrl(cand, CODEX_LOGIN_HOSTS);
      if (ok) { url = ok; break; }
    }
  }
  if (!url) {
    for (const cand of urls) {
      const ok = sanitizeOfficialLoginUrl(cand, CODEX_LOGIN_HOSTS);
      if (ok) { url = ok; break; }
    }
  }
  // 优先从明确的 one-time code / code: 上下文提取，避免误匹配 ERROR-CODE1 或截断长码
  let code = '';
  const ctxMatch = text.match(/(?:one[- ]time(?:\s+user)?\s+code|user\s+code|device\s+code|verification\s+code|\bcode)\s*[:=]\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\b/i);
  if (ctxMatch && !DEVICE_CODE_BAD_PREFIX_RE.test(ctxMatch[1])) {
    code = ctxMatch[1];
  } else {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      const lm = trimmed.match(/^(?:[A-Z0-9]{4,8}-[A-Z0-9]{4,8})$/);
      if (lm && !DEVICE_CODE_BAD_PREFIX_RE.test(lm[0])) {
        code = lm[0];
        break;
      }
    }
  }
  if (!code) {
    const matches = text.matchAll(/(?<![A-Za-z0-9-])([A-Z0-9]{4,8}-[A-Z0-9]{4,8})(?![A-Za-z0-9-])/g);
    for (const m of matches) {
      if (!DEVICE_CODE_BAD_PREFIX_RE.test(m[1])) {
        code = m[1];
        break;
      }
    }
  }
  return { url, code };
}

export function parseClaudeLoginUrlOutput(raw) {
  const text = nativeCleanOutput(raw);
  const urls = text.match(/https:\/\/[^\s"'<>]+/g) || [];
  for (const cand of urls) {
    if (/(?:oauth|authorize|login)/i.test(cand)) {
      const ok = sanitizeOfficialLoginUrl(cand, CLAUDE_LOGIN_HOSTS);
      if (ok) return ok;
    }
  }
  for (const cand of urls) {
    const ok = sanitizeOfficialLoginUrl(cand, CLAUDE_LOGIN_HOSTS);
    if (ok) return ok;
  }
  return '';
}

export function parseOrcaCloudLoginPromptOutput(raw, allowedOrigins = []) {
  const text = nativeCleanOutput(raw);
  const urls = text.match(/https:\/\/[^\s"'<>]+/g) || [];
  let url = '';
  for (const cand of urls) {
    const ok = sanitizeOfficialLoginUrl(cand, ORCA_CLOUD_LOGIN_HOSTS, allowedOrigins);
    if (ok) { url = ok; break; }
  }
  const codeMatch = text.match(/\bcode:\s*([A-Za-z0-9-]{4,32})\b/i);
  const code = codeMatch && !DEVICE_CODE_BAD_PREFIX_RE.test(codeMatch[1]) ? codeMatch[1] : '';
  return { url, code };
}

export function parseGhDevicePromptOutput(raw) {
  const text = nativeCleanOutput(raw);
  const urls = text.match(/https:\/\/[^\s"'<>]+/g) || [];
  let url = '';
  for (const cand of urls) {
    if (/login\/device/i.test(cand)) {
      const ok = sanitizeOfficialLoginUrl(cand, GH_LOGIN_HOSTS);
      if (ok) { url = ok; break; }
    }
  }
  const codeMatch = text.match(/one[- ]time(?:\s+user)?\s+code\s*[:=]\s*([A-Za-z0-9-]{4,32})\b/i);
  const code = codeMatch && !DEVICE_CODE_BAD_PREFIX_RE.test(codeMatch[1]) ? codeMatch[1] : '';
  return { url, code };
}

// ---------- Phase 3 纯函数校验：Gemini 辅助 / gh PAT / OpenCode provider 分类 ----------

const CTRL_OR_SPACE_RE = /[\s\x00-\x1f\x7f]/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function sanitizeGeminiLoginUrl(raw) {
  return sanitizeOfficialLoginUrl(raw, GEMINI_LOGIN_HOSTS);
}

// 纯本地解析：接受 accounts.google.com 授权链接、localhost 回调 URL（提取 code，绝不 fetch）或裸授权码。
export function parseGeminiOAuthInput(raw) {
  const cleaned = String(raw ?? '').replace(/[\r\n]+/g, '').trim();
  if (!cleaned) {
    return { ok: false, kind: '', value: '', nonDestructive: true, msg: '请粘贴 Google 授权链接、回调地址或授权码' };
  }
  if (cleaned.length > 4096 || /[\x00-\x1f\x7f]/.test(cleaned)) {
    return { ok: false, kind: '', value: '', nonDestructive: true, msg: '输入长度超限或包含控制字符，请重新复制' };
  }
  if (/^https?:\/\//i.test(cleaned)) {
    let u;
    try {
      u = new URL(cleaned);
    } catch {
      return { ok: false, kind: '', value: '', nonDestructive: true, msg: '无法解析粘贴的链接，请重新复制' };
    }
    if (u.username || u.password) {
      return { ok: false, kind: '', value: '', nonDestructive: true, msg: '链接包含不合法的用户信息，已拦截' };
    }
    const host = u.hostname.toLowerCase();
    if (u.protocol === 'https:' && hostMatchesAllowlist(host, GEMINI_LOGIN_HOSTS)) {
      const safe = sanitizeGeminiLoginUrl(cleaned);
      if (!safe) return { ok: false, kind: '', value: '', nonDestructive: true, msg: 'Google 授权链接校验未通过' };
      return { ok: true, kind: 'authUrl', value: safe, nonDestructive: true, msg: '已校验 Google 官方授权链接，可在系统浏览器打开' };
    }
    if (u.protocol === 'http:' && LOOPBACK_HOSTS.has(host)) {
      const err = u.searchParams.get('error');
      if (err) {
        return { ok: false, kind: 'callbackError', value: '', nonDestructive: true, msg: `Google 授权返回错误：${redactSecrets(err).slice(0, 64)}` };
      }
      const codes = u.searchParams.getAll('code');
      if (codes.length !== 1 || !codes[0].trim() || CTRL_OR_SPACE_RE.test(codes[0].trim())) {
        return { ok: false, kind: '', value: '', nonDestructive: true, msg: '回调链接中缺少唯一的 code 参数，请粘贴完整地址栏 URL' };
      }
      return { ok: true, kind: 'callbackCode', value: codes[0].trim(), nonDestructive: true, msg: '已从回调链接提取授权码，请复制回终端粘贴' };
    }
    return { ok: false, kind: '', value: '', nonDestructive: true, msg: '仅接受 accounts.google.com 授权链接或 localhost/127.0.0.1 回调地址' };
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(cleaned)) {
    return { ok: false, kind: '', value: '', nonDestructive: true, msg: '不支持的链接协议，已拦截' };
  }
  if (CTRL_OR_SPACE_RE.test(cleaned) || cleaned.length < 4) {
    return { ok: false, kind: '', value: '', nonDestructive: true, msg: '授权码格式不正确（不应包含空格或换行）' };
  }
  return { ok: true, kind: 'code', value: cleaned, nonDestructive: true, msg: '已清洗授权码，请复制回终端粘贴' };
}

export function validateGhPatInput(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, token: '', msg: '请粘贴 GitHub Fine-grained PAT' };
  }
  const token = raw.trim();
  if (!token) {
    return { ok: false, token: '', msg: '令牌不能为空' };
  }
  if (token.length < 20 || token.length > 255) {
    return { ok: false, token: '', msg: '令牌长度不正确（应在 20～255 字符之间）' };
  }
  if (CTRL_OR_SPACE_RE.test(token)) {
    return { ok: false, token: '', msg: '令牌不应包含空格、换行或控制字符' };
  }
  return { ok: true, token, msg: '' };
}

export function classifyOpenCodeProviderMode(providerHint) {
  const key = String(providerHint ?? '').trim().toLowerCase();
  if (!key) return 'auto';
  if (/(?:openai|codex|copilot|github)/.test(key)) return 'device';
  if (/(?:anthropic|claude|google|gemini|openrouter|xai|grok)/.test(key)) return 'paste-code';
  return 'auto';
}
