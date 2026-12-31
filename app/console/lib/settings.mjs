// 设置与访问控制持久化（零依赖）。
// settings.json / access_sessions.json 均为 0600，写入采用 临时文件 + fsync + rename。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const PKGVAR = process.env.TRIM_PKGVAR || path.resolve(process.env.TRIM_APPDEST || '.', '..', 'var');
export const CFG_FILE = path.join(PKGVAR, 'settings.json');
export const SESS_FILE = path.join(PKGVAR, 'access_sessions.json');

const DEFAULT_CONSOLE_PORT = parseInt(process.env.console_port || process.env.CONSOLE_PORT || '6769', 10);
const DEFAULT_ORCA_PORT = parseInt(process.env.port || process.env.ORCA_PORT || '6768', 10);

export const RELAY_ID_RE = /^[A-Za-z0-9_-]{1,48}$/;
export const FORBIDDEN_RELAY_IDS = new Set(['__proto__', 'constructor', 'prototype']);
export const RELAY_PROTOCOLS = ['auto', 'openai-responses', 'openai-chat', 'anthropic-messages', 'gemini'];
export const CONCRETE_PROTOCOLS = ['openai-responses', 'openai-chat', 'anthropic-messages', 'gemini'];
export const RELAY_AUTH_MODES = ['auto', 'x-api-key', 'bearer', 'x-goog-api-key'];
export const MAX_RELAYS = 20;
export const MAX_MODELS_PER_RELAY = 2000;
export const RELAY_BACKUP_FILE = path.join(PKGVAR, 'settings.json.pre-multirelay.bak');
export const MANAGED_MIGRATION_BACKUP_FILE = path.join(PKGVAR, 'settings.json.pre-managed.bak');

export const TRUNCATED_SENSITIVE_PLACEHOLDER = '[已截断可能含凭据的超长输出]';
export const ANSI_ESCAPE_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
export const CTRL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const UNCLOSED_URL_TAIL_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s"'`]*$/i;
const URL_USERINFO_TAIL_RE = /[a-z][a-z0-9+.-]*:\/\/[^@\s"'`]*:[^@\s"'`]*$/i;
const SENSITIVE_KV_TAIL_RE = /(?:token|key|auth|password|passwd|secret|bearer|_authToken|NPM_TOKEN|credential|cookie|api[-_]?key|private[-_]?key)(?:["']?\s*[=:]\s*["']?|\s+)(?!\[已脱敏\])[^\s"'`]+$/i;
const OPAQUE_TAIL_RE = /[^\s]{32,}$/;

export const PROXY_ENV_NAME_RE = /^(?:HTTPS?_PROXY|ALL_PROXY)$/i;
// 动态链接器/运行时注入型环境变量：不允许经设置或 Agent env 注入子进程
export const FORBIDDEN_ENV_KEY_RE = /^(?:LD_[A-Z_]+|DYLD_[A-Z_]+|TRIM_API_TOKEN|NODE_OPTIONS)$/;
export function isForbiddenEnvKey(k) { return FORBIDDEN_ENV_KEY_RE.test(String(k || '')); }
const PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks4:', 'socks4a:', 'socks5:', 'socks5h:']);
const PROXY_URL_TOKEN_RE = /((?:https?|socks(?:4a?|5h?)?):\/\/[^\s<>]+)/gi;
export const PROXY_CRED_RE = /((?:https?|socks(?:4a?|5h?)?):\/\/)([^:@/\r\n ]*):([^\r\n/ ]+)@(?=[A-Za-z0-9._:\[\]-]+(?::\d+)?(?:[/?#\s"'`),;]|$))/gi;
const MASKED_PROXY_CRED_RE = /(?:https?|socks(?:4a?|5h?)?):\/\/[^:@/\s"'`]*:\*\*\*@/i;

function normalizeUrlPreservingSlash(u, original) {
  const href = u.href;
  if (u.pathname === '/' && !u.search && !u.hash && !String(original || '').endsWith('/')) {
    return href.slice(0, -1);
  }
  return href;
}

export function maskProxyUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (PROXY_PROTOCOLS.has(u.protocol)) {
      if (u.password) u.password = '***';
      return normalizeUrlPreservingSlash(u, s);
    }
  } catch {}
  return s.replace(PROXY_CRED_RE, '$1$2:***@');
}

export function isMaskedProxyUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    if (PROXY_PROTOCOLS.has(u.protocol)) {
      return u.password === '***';
    }
  } catch {}
  return MASKED_PROXY_CRED_RE.test(s);
}

function redactProxyUrlsInText(text) {
  const trimmed = text.trim();
  if (/^(?:https?|socks(?:4a?|5h?)?):\/\/[^\r\n<>]+$/i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      if (PROXY_PROTOCOLS.has(u.protocol) && u.password) {
        u.password = '***';
        return normalizeUrlPreservingSlash(u, trimmed);
      }
    } catch {}
  }
  return text
    .replace(PROXY_URL_TOKEN_RE, (tok) => {
      const m = tok.match(/([.,;)>\]"'`]+)$/);
      const suffix = m ? m[1] : '';
      const core = suffix ? tok.slice(0, -suffix.length) : tok;
      return maskProxyUrl(core) + suffix;
    })
    .replace(PROXY_CRED_RE, '$1$2:***@');
}

export function redactSecrets(s) {
  return redactProxyUrlsInText(
    String(s)
      .replace(/Web client URL:\s*\S+/gi, 'Web client URL: [已脱敏]')
      .replace(/#pairing=\S+/gi, '#pairing=[已脱敏]')
      .replace(/Pairing URL:\s*\S+/g, 'Pairing URL: [已脱敏，见控制台页面]')
      .replace(/orca:\/\/pair\?\S+/g, 'orca://pair?[已脱敏]')
      .replace(/(Browser URL:\s*)\S+/g, '$1[已脱敏]'),
  )
    .replace(/([?&](?:key|api_key|apiKey|code|state|code_challenge|code_verifier|access_token|refresh_token|id_token|client_secret)=)[^&#\s"'`]+/gi, '$1[已脱敏]')
    .replace(/((?:ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GENERATIVE_AI_API_KEY|CODEBUDDY_API_KEY|CODEBUDDY_AUTH_TOKEN|ORCA_GATEWAY_API_KEY|ORCA_RELAY_KEY_[A-Z0-9_]+|NPM_TOKEN|_authToken|access_token|refresh_token|id_token|code_verifier|code_challenge|client_secret)"?\s*[=:]\s*)["']?[^\s"'`,}]+/gi, '$1[已脱敏]')
    .replace(/(\bstate\s*=\s*)["']?[A-Za-z0-9._~+/=-]{8,}/gi, '$1[已脱敏]')
    .replace(/(Authorization:\s*Bearer\s+)\S+/gi, '$1[已脱敏]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[已脱敏]')
    .replace(/(x-api-key:\s*)\S+/gi, '$1[已脱敏]')
    .replace(/(x-goog-api-key:\s*)\S+/gi, '$1[已脱敏]')
    .replace(/(Authorization:\s*(?:Bearer|Basic|Token|ApiKey|Digest)?\s*)\S+/gi, '$1[已脱敏]')
    .replace(/(\b(?:Set-)?Cookie:\s*)[^\r\n]+/gi, '$1[已脱敏]')
    .replace(/((?:^|[\s{,;])["']?(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?secret|private[_-]?key|password|passwd|secret|token|cookie)["']?\s*(?:=|:|%3D)\s*)["']?[^\s"'`,};&]+/gi, '$1[已脱敏]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, 'sk-[已脱敏]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, 'AIza[已脱敏]')
    .replace(/\bnpm_(?!config_|package_|lifecycle_|node_|execpath\b|command\b)[A-Za-z0-9_-]{8,}\b/g, 'npm_[已脱敏]')
    .replace(/\bghp_[A-Za-z0-9]{16,}\b/g, 'ghp_[已脱敏]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{16,}\b/g, 'github_pat_[已脱敏]');
}

// 先脱敏完整文本，再在发生截断或可能切断凭据时拦截未闭合 URL/敏感尾部，最后截取展示长度。
export function sanitizeBoundedText(raw, maxLen = 300, { wasTruncated = false } = {}) {
  const limit = Math.max(16, Number(maxLen) || 300);
  const cleaned = String(raw ?? '').replace(ANSI_ESCAPE_RE, '').replace(CTRL_CHARS_RE, '').replace(/\r/g, '');
  if (!cleaned) return '';
  const redacted = redactSecrets(cleaned);
  const hasUnsafeTail = (text) => (
    UNCLOSED_URL_TAIL_RE.test(text)
    || URL_USERINFO_TAIL_RE.test(text)
    || SENSITIVE_KV_TAIL_RE.test(text)
    || OPAQUE_TAIL_RE.test(text)
  );
  if (wasTruncated && hasUnsafeTail(redacted)) {
    return TRUNCATED_SENSITIVE_PLACEHOLDER;
  }
  if (redacted.length <= limit) {
    return redacted;
  }
  const sliced = redacted.slice(0, limit);
  if (hasUnsafeTail(sliced)) {
    return TRUNCATED_SENSITIVE_PLACEHOLDER;
  }
  return sliced;
}

export function isValidRelayId(id) {
  return typeof id === 'string' && RELAY_ID_RE.test(id) && !FORBIDDEN_RELAY_IDS.has(id);
}

export function makeRelayId(name = '', existingIds = new Set()) {
  const base = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'relay';
  let cand = isValidRelayId(base) ? base : `relay-${crypto.randomBytes(3).toString('hex')}`;
  if (!existingIds.has(cand) && isValidRelayId(cand)) return cand;
  for (let i = 2; i < 1000; i++) {
    const next = `${cand.slice(0, 42)}-${i}`;
    if (!existingIds.has(next) && isValidRelayId(next)) return next;
  }
  return `relay-${crypto.randomBytes(6).toString('hex')}`;
}

const CODEX_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);

export function codexReasoning(levels, preferred) {
  if (!Array.isArray(levels)) return {};
  const efforts = [...new Set(levels.map(v => v?.effort ?? v).filter(v => CODEX_EFFORTS.has(v)))];
  if (!efforts.length) return {};
  return { reasoningLevels: efforts, ...(efforts.includes(preferred) ? { defaultEffort: preferred } : {}) };
}

export function normalizeCodexOverrides(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object') return {};
  return Object.fromEntries(Object.entries(value).slice(0, MAX_MODELS_PER_RELAY).flatMap(([id, spec]) => {
    const normalized = codexReasoning(spec?.levels, spec?.default);
    if (!id.trim() || !normalized.reasoningLevels) return [];
    return [[id, { levels: normalized.reasoningLevels, ...(normalized.defaultEffort ? { default: normalized.defaultEffort } : {}) }]];
  }));
}

export function normalizeModelsList(rawModels) {
  if (!Array.isArray(rawModels)) return [];
  const out = [];
  const seen = new Set();
  for (const m of rawModels) {
    if (!m || typeof m !== 'object') continue;
    const id = String(m.id || '').trim();
    if (!id) continue;
    const rawId = String(m.rawId || id).trim();
    const dedupeKey = `${id}\0${rawId}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push({
      id,
      rawId,
      name: String(m.name || id).trim().slice(0, 200),
      contextWindow: Number(m.contextWindow) || null,
      ...codexReasoning(m.reasoningLevels, m.defaultEffort),
      maxOutputTokens: Number(m.maxOutputTokens) || null,
    });
    if (out.length >= MAX_MODELS_PER_RELAY) break;
  }
  return out;
}

// 老配置中的 partial、认证失败和暂时错误没有确认协议能力。
export function probeSupport(v) {
  if (!v || v.partial || v.authError) return null;
  const status = Number(v.status);
  if ([401, 403, 408, 429].includes(status) || (status >= 500 && status !== 501)) return null;
  if (v.supported === false && ((status === 0 && v.reason)
      || ([400, 404, 422].includes(status) && /model|模型/i.test(v.reason)))) return null;
  return typeof v.supported === 'boolean' ? v.supported : null;
}

export function normalizeDetectedProtocols(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const proto of CONCRETE_PROTOCOLS) {
    const v = raw[proto];
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    out[proto] = {
      supported: probeSupport(v),
      ...(v.partial ? { partial: true } : {}),
      ...(v.authError ? { authError: true } : {}),
      status: Number.isFinite(Number(v.status)) ? Number(v.status) : 0,
      reason: String(v.reason || '').slice(0, 240),
      checkedAt: v.checkedAt ? String(v.checkedAt).slice(0, 64) : '',
    };
  }
  return out;
}

// 中转站 API 地址规范化：仅 http/https，拒绝 userinfo/query/fragment
// （防凭据明文落盘/回显与拼路径时的 query 注入），剥尾斜杠与 /v1 后缀。非法返回 ''。
export function normalizeRelayBaseUrl(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 500 || /[\s\x00-\x1f\x7f]/.test(s)) return '';
  try {
    const u = new URL(s);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) return '';
    if (u.username || u.password || u.search || u.hash) return '';
    let pathname = u.pathname.replace(/\/+$/, '').replace(/\/(?:v1|v1beta)$/, '');
    if (pathname === '/') pathname = '';
    return `${u.origin}${pathname}`;
  } catch {
    return '';
  }
}

export function normalizeRelayEntry(raw, fallbackId = 'default', fallbackName = '默认中转站') {
  const src = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const id = isValidRelayId(src.id) ? src.id : fallbackId;
  const baseUrl = normalizeRelayBaseUrl(src.baseUrl);
  const now = new Date().toISOString();
  const auth = RELAY_AUTH_MODES.includes(src.auth) ? src.auth : 'auto';
  const protocol = RELAY_PROTOCOLS.includes(src.protocol) ? src.protocol : 'auto';
  const resolvedAuth = (src.resolvedAuth === 'bearer' || src.resolvedAuth === 'x-api-key' || src.resolvedAuth === 'x-goog-api-key') ? src.resolvedAuth : null;
  return {
    id,
    name: String(src.name || fallbackName || id).trim().slice(0, 80) || id,
    baseUrl,
    apiKey: String(src.apiKey || '').trim(),
    auth,
    resolvedAuth,
    proxy: String(src.proxy || '').trim(),
    protocol,
    detectedProtocols: normalizeDetectedProtocols(src.detectedProtocols),
    model: String(src.model || '').trim(),
    models: normalizeModelsList(src.models),
    codexOverrides: normalizeCodexOverrides(src.codexOverrides),
    geminiDiscovery: src.geminiDiscovery?.failed ? { failed: true }
      : src.geminiDiscovery?.models ? { models: normalizeModelsList(src.geminiDiscovery.models) } : null,
    createdAt: src.createdAt ? String(src.createdAt).slice(0, 64) : (src.updatedAt ? String(src.updatedAt).slice(0, 64) : now),
    updatedAt: src.updatedAt ? String(src.updatedAt).slice(0, 64) : now,
  };
}

export function normalizeRelaysState(raw) {
  if (raw && Array.isArray(raw.relays)) {
    const relays = [];
    const seen = new Set();
    for (const item of raw.relays) {
      if (!item || typeof item !== 'object') continue;
      if (relays.length >= MAX_RELAYS) break;
      let id = isValidRelayId(item.id) ? item.id : makeRelayId(item.name || 'relay', seen);
      if (seen.has(id)) id = makeRelayId(id, seen);
      seen.add(id);
      relays.push(normalizeRelayEntry({ ...item, id }, id, item.name || id));
    }
    const defaultRelayId = relays.some((r) => r.id === raw.defaultRelayId)
      ? raw.defaultRelayId
      : (relays[0]?.id || '');
    return { relays, defaultRelayId, migrated: false, migrationSource: null };
  }

  if (raw?.relay && typeof raw.relay === 'object' && (raw.relay.baseUrl || raw.relay.apiKey)) {
    const entry = normalizeRelayEntry({ ...raw.relay, id: 'default', name: raw.relay.name || '默认中转站' }, 'default', '默认中转站');
    return { relays: [entry], defaultRelayId: entry.id, migrated: true, migrationSource: 'relay' };
  }

  const ce = raw?.agents?.claude?.env || {};
  if (ce.ANTHROPIC_BASE_URL && (ce.ANTHROPIC_API_KEY || ce.ANTHROPIC_AUTH_TOKEN)) {
    const entry = normalizeRelayEntry({
      id: 'default',
      name: '默认中转站',
      baseUrl: ce.ANTHROPIC_BASE_URL,
      apiKey: ce.ANTHROPIC_API_KEY || ce.ANTHROPIC_AUTH_TOKEN || '',
      auth: ce.ANTHROPIC_AUTH_TOKEN && !ce.ANTHROPIC_API_KEY ? 'bearer' : 'x-api-key',
      resolvedAuth: ce.ANTHROPIC_AUTH_TOKEN && !ce.ANTHROPIC_API_KEY ? 'bearer' : 'x-api-key',
      proxy: ce.HTTP_PROXY || ce.HTTPS_PROXY || ce.ALL_PROXY || '',
      protocol: 'auto',
      model: ce.ANTHROPIC_MODEL || '',
      models: [],
    }, 'default', '默认中转站');
    return { relays: [entry], defaultRelayId: entry.id, migrated: true, migrationSource: 'claude-env' };
  }

  return { relays: [], defaultRelayId: '', migrated: false, migrationSource: null };
}

// 全局 GitHub 代理：支持 http/https 与 socks（socks4/4a/5/5h），拒绝空白与控制字符并规范化 URL。
export function normalizeProxyUrl(raw) {
  if (typeof raw !== 'string') return '';
  const s = raw.trim();
  if (!s) return '';
  if (s.length > 400 || /[\s\x00-\x1f\x7f]/.test(s)) return '';
  try {
    const u = new URL(s);
    if (!PROXY_PROTOCOLS.has(u.protocol)) return '';
    if (!u.hostname) return '';
    const out = normalizeUrlPreservingSlash(u, s);
    return out.length <= 400 ? out : '';
  } catch {
    return '';
  }
}

// 可选自定义镜像前缀（逗号或空白分隔，仅 http/https）；空串使用内置公共镜像。
export function normalizeUpdateMirror(raw) {
  const parts = String(raw || '').trim().split(/[\s,]+/).filter(Boolean);
  const out = [];
  for (const p of parts) {
    if (p.length > 300) continue;
    try {
      const u = new URL(p);
      if (!['http:', 'https:'].includes(u.protocol) || !u.hostname) continue;
    } catch { continue; }
    const prefix = p.endsWith('/') ? p : `${p}/`;
    if (!out.includes(prefix)) out.push(prefix);
  }
  return out.slice(0, 8).join(', ');
}

// 可选 npm 镜像源校验（仅 https，拒绝明文 http、凭据、查询参数、锚点、空格与控制字符）；空串使用官方默认源。
export function validateNpmRegistryUrl(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, msg: 'npm 镜像地址必须为字符串' };
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return { ok: false, msg: 'npm 镜像地址格式不合法（不能包含空格或控制字符）' };
  }
  const s = raw.trim();
  if (!s) return { ok: true, url: '' };
  if (/\s/.test(s)) {
    return { ok: false, msg: 'npm 镜像地址格式不合法（不能包含空格或控制字符）' };
  }
  if (s.length > 300) {
    return { ok: false, msg: 'npm 镜像地址过长（最多 300 个字符）' };
  }
  // new URL() 对末尾裸 ? / # 会返回空 search/hash，需提前拦截
  if (s.includes('?') || s.includes('#')) {
    return { ok: false, msg: 'npm 镜像地址不能包含查询参数或锚点' };
  }
  // 拒绝 authority 中的任何 @（包括空凭据 https://:@host/ 与 https://@host/）
  const schemeEnd = s.indexOf('://');
  if (schemeEnd > 0) {
    const rest = s.slice(schemeEnd + 3);
    const slashIdx = rest.indexOf('/');
    const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    if (authority.includes('@')) {
      return { ok: false, msg: 'npm 镜像地址不能包含用户名或密码凭据' };
    }
  }
  try {
    const u = new URL(s);
    if (u.protocol === 'http:') {
      return { ok: false, msg: 'npm 镜像地址必须使用 https://（已拒绝明文 http:// 以防中间人篡改安装源）' };
    }
    if (u.protocol !== 'https:' || !u.hostname) {
      return { ok: false, msg: 'npm 镜像地址必须为 https://' };
    }
    if (u.username || u.password) {
      return { ok: false, msg: 'npm 镜像地址不能包含用户名或密码凭据' };
    }
    if (u.search || u.hash) {
      return { ok: false, msg: 'npm 镜像地址不能包含查询参数或锚点' };
    }
    // 拦截 loopback / link-local / 云元数据主机，防被诱导填入内网探测型镜像地址；
    // 局域网私有地址仍放行（NAS 本地 Verdaccio 等自建镜像场景）。
    const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    const blocked = host === 'localhost' || host.endsWith('.localhost')
      || host === 'metadata.google.internal'
      || host === '::1' || host === '::' || (host.includes(':') && /^fe[89ab]/.test(host))
      || /^::ffff:(?:7f..|a9fe|[0-9a-f]{1,2}):/.test(host)
      || (v4 && (Number(v4[1]) === 127 || Number(v4[1]) === 0
        || (Number(v4[1]) === 169 && Number(v4[2]) === 254)));
    if (blocked) {
      return { ok: false, msg: 'npm 镜像地址不能指向本机回环或链路本地/元数据地址' };
    }
    return { ok: true, url: u.href };
  } catch {
    return { ok: false, msg: 'npm 镜像地址不是合法 URL' };
  }
}

export function normalizeNpmRegistry(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  const res = validateNpmRegistryUrl(raw);
  return res.ok ? res.url : '';
}

export function createByteCap(maxBytes = 262144) {
  const limit = Math.max(1, Number(maxBytes) || 262144);
  const chunks = [];
  let bytes = 0;
  let truncated = false;
  return {
    push(chunk) {
      if (bytes >= limit) {
        truncated = true;
        return;
      }
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const remain = limit - bytes;
      if (buf.length > remain) {
        chunks.push(buf.subarray(0, remain));
        bytes = limit;
        truncated = true;
      } else {
        chunks.push(buf);
        bytes += buf.length;
      }
    },
    text() {
      return Buffer.concat(chunks, bytes).toString('utf8');
    },
    get bytes() { return bytes; },
    get truncated() { return truncated; },
  };
}

export function sanitizeRegistryForLog(raw) {
  if (typeof raw !== 'string') return `[非字符串类型: ${typeof raw}]`;
  const stripped = raw.replace(/[\x00-\x1f\x7f]/g, '').trim().replace(/[?#].*$/, '');
  if (!stripped) return '';
  const schemeMatch = stripped.match(/^([A-Za-z][A-Za-z0-9+.-]*:)\/\//);
  if (!schemeMatch) {
    if (stripped.includes('@') || /[^/\s]+:[^/\s]+/.test(stripped)) {
      return '[已脱敏]';
    }
    return stripped.slice(0, 120);
  }
  const scheme = schemeMatch[1];
  const afterScheme = stripped.slice(schemeMatch[0].length);
  // 若 :// 之后存在 @，仅在严格单段 authority（http/https、无空白、无反斜杠、单个 @、存在后续 / 且无原始 ?/#）时使用 new URL()，否则直接占位避免密码片段泄露
  if (afterScheme.includes('@')) {
    const firstSlash = afterScheme.indexOf('/');
    const authority = firstSlash === -1 ? afterScheme : afterScheme.slice(0, firstSlash);
    const rest = firstSlash === -1 ? '' : afterScheme.slice(firstSlash);
    const atCount = (authority.match(/@/g) || []).length;
    if (/\s/.test(afterScheme) || afterScheme.includes('\\') || firstSlash === -1 || atCount !== 1 || rest.includes('@') || /[?#]/.test(raw)) {
      return `${scheme}//[已脱敏]`;
    }
    try {
      const u = new URL(stripped);
      if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname || !stripped.toLowerCase().startsWith(`${u.protocol}//`)) {
        return `${scheme}//[已脱敏]`;
      }
      return `${u.protocol}//${u.host}${u.pathname}`.slice(0, 120);
    } catch {
      return `${scheme}//[已脱敏]`;
    }
  }
  try {
    const u = new URL(stripped);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '[已脱敏]';
    if (u.username || u.password || u.pathname.includes('@')) return `${u.protocol}//[已脱敏]`;
    return `${u.protocol}//${u.host}${u.pathname}`.slice(0, 120);
  } catch {
    return `${scheme}//[已脱敏]`;
  }
}

export function defaults() {
  return {
    pairingAddress: '',
    bindAddress: '',
    ghProxy: '',
    updateMirror: '',
    npmRegistry: '',
    env: {},
    agents: {},
    relays: [],
    defaultRelayId: '',
    access: {
      tcpEnabled: false,
      tcpPort: DEFAULT_CONSOLE_PORT,
      passwordHash: null,
      sessionHours: 24,
    },
    orcaPort: DEFAULT_ORCA_PORT,
  };
}

export function atomicWrite(file, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  let fd;
  try {
    fd = fs.openSync(tmp, 'w', mode);
    try {
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
      for (let offset = 0; offset < bytes.length;) {
        const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
        if (!Number.isInteger(written) || written <= 0) throw new Error('文件写入未取得进展');
        offset += written;
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // rename replaces a target symlink itself without following it.
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, mode); } catch {}
    // fsync 父目录，保证 rename 本身落盘（断电不回滚到旧文件/丢文件）
    try {
      const dfd = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
    } catch {}
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw e;
  }
}

function mergeDefaults(raw) {
  const d = defaults();
  const out = { ...d, ...(raw || {}) };
  const rawEnv = (raw && typeof raw.env === 'object' && !Array.isArray(raw.env)) ? raw.env : {};
  const cleanEnv = {};
  for (const [k, v] of Object.entries(rawEnv)) {
    if (PROXY_ENV_NAME_RE.test(k)) {
      const p = normalizeProxyUrl(v);
      if (p) cleanEnv[k] = p;
    } else {
      cleanEnv[k] = v;
    }
  }
  out.env = cleanEnv;
  out.ghProxy = normalizeProxyUrl(raw && raw.ghProxy);
  out.updateMirror = normalizeUpdateMirror(raw && raw.updateMirror);
  const rawNpmRegistry = raw && raw.npmRegistry;
  if (rawNpmRegistry !== undefined && rawNpmRegistry !== null && rawNpmRegistry !== '') {
    const regCheck = validateNpmRegistryUrl(rawNpmRegistry);
    if (regCheck.ok) {
      out.npmRegistry = regCheck.url;
    } else {
      out.npmRegistry = '';
      console.warn(`[settings] 已清除无效的 npmRegistry 配置（原值：${sanitizeRegistryForLog(rawNpmRegistry)}）：${regCheck.msg}；已回退至官方默认源`);
    }
  } else {
    out.npmRegistry = '';
  }
  out.agents = (raw && typeof raw.agents === 'object' && raw.agents) || {};
  out.access = { ...d.access, ...((raw && raw.access) || {}) };
  const relayState = normalizeRelaysState(raw);
  out.relays = relayState.relays;
  out.defaultRelayId = relayState.defaultRelayId;
  // Older bindings recorded only the effective model. Infer a pin once,
  // while the original site's default and catalog are still available.
  for (const [id, entry] of Object.entries(out.agents)) {
    if (!entry?.relayModel || entry.relayModelOverride !== undefined || entry.authMode === 'native') continue;
    const site = out.relays.find(r => r.id === (entry.relayId || (relayState.migrated && out.defaultRelayId)));
    if (!site) continue;
    const models = id === 'gemini' ? site.geminiDiscovery?.models || [] : site.models;
    const matches = (m, value) => m.id === value || m.rawId === value;
    const current = models.find(m => matches(m, entry.relayModel));
    const pinned = entry.relayModel !== site.model && (current ? !matches(current, site.model) : !models.length);
    out.agents[id] = { ...entry, relayModelOverride: pinned ? entry.relayModel : '' };
  }
  delete out.relay;
  if (!Number.isInteger(out.access.tcpPort) || out.access.tcpPort < 1025 || out.access.tcpPort > 65535) {
    out.access.tcpPort = d.access.tcpPort;
  }
  if (!Number.isFinite(out.access.sessionHours) || out.access.sessionHours < 1 || out.access.sessionHours > 168) {
    out.access.sessionHours = d.access.sessionHours;
  }
  if (!Number.isInteger(out.orcaPort) || out.orcaPort < 1025 || out.orcaPort > 65535) out.orcaPort = d.orcaPort;
  return out;
}

export function loadSettings() {
  let rawText;
  try {
    rawText = fs.readFileSync(CFG_FILE, 'utf8');
  } catch {
    return defaults();
  }
  try {
    return mergeDefaults(JSON.parse(rawText));
  } catch {
    // 损坏 JSON 不静默回退后被下次保存覆盖：先留一份 .corrupt.bak 供人工恢复
    if (rawText.trim()) {
      try { atomicWrite(`${CFG_FILE}.corrupt.bak`, rawText, 0o600); } catch {}
      console.warn('[settings] settings.json 解析失败，已备份为 settings.json.corrupt.bak 并回退默认配置');
    }
    return defaults();
  }
}

export function migrateLegacySettingsFile(cfgFile = CFG_FILE, backupFile = path.join(path.dirname(cfgFile), 'settings.json.pre-multirelay.bak')) {
  let rawText;
  try {
    rawText = fs.readFileSync(cfgFile, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return { settings: defaults(), migrated: false, backupFile: null };
  }
  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch {
    const backup = cfgFile + '.corrupt.bak';
    atomicWrite(backup, rawText, 0o600);
    console.warn('[settings] 配置损坏，已备份并回退默认配置');
    return { settings: defaults(), migrated: false, backupFile: backup };
  }
  const relayState = normalizeRelaysState(raw);
  const settings = mergeDefaults(raw);
  const entries = Array.isArray(raw?.relays) ? raw.relays : [raw?.relay ||
    { baseUrl: raw?.agents?.claude?.env?.ANTHROPIC_BASE_URL }];
  if (entries.some(r => r?.baseUrl && !normalizeRelayBaseUrl(r.baseUrl))) {
    // 保留原始配置供人工恢复，禁止将含凭据的旧地址送回浏览器。
    atomicWrite(cfgFile + '.bak-unsafe-relay', rawText, 0o600);
    console.warn('[settings] 已禁用不兼容中转地址，请重新配置，原配置见 settings.json.bak-unsafe-relay');
  }
  if (!relayState.migrated) {
    return { settings, migrated: false, backupFile: null };
  }
  try {
    if (!fs.existsSync(backupFile)) {
      atomicWrite(backupFile, rawText, 0o600);
    } else {
      try { fs.chmodSync(backupFile, 0o600); } catch {}
    }
  } catch {}
  for (const [agentId, entry] of Object.entries(settings.agents || {})) {
    if (!entry || typeof entry !== 'object' || entry.relayId) continue;
    const e = entry.env || {};
    if (e.ANTHROPIC_BASE_URL || e.ANTHROPIC_API_KEY || e.ANTHROPIC_AUTH_TOKEN || e.OPENAI_BASE_URL || e.OPENAI_API_KEY || e.ORCA_GATEWAY_API_KEY) {
      settings.agents[agentId] = { ...entry, relayId: settings.defaultRelayId };
    }
  }
  atomicWrite(cfgFile, JSON.stringify(settings, null, 2), 0o600);
  return { settings, migrated: true, migrationSource: relayState.migrationSource, backupFile };
}

export function saveSettings(s) {
  fs.mkdirSync(PKGVAR, { recursive: true });
  atomicWrite(CFG_FILE, JSON.stringify(s, null, 2));
}

// 纯托管迁移：检测到非托管外部路径或 homeMode=reuse 时，先将原 settings.json 原子备份为 settings.json.pre-managed.bak（0600），
// 保留 relay/model/env/authMode 等用户字段，绝不删除任何外部 /vol*/@appdata/* 目录。
export function migrateExternalAgentsToManagedOnly({
  cfg,
  cfgFile = CFG_FILE,
  backupFile = path.join(path.dirname(cfgFile), 'settings.json.pre-managed.bak'),
  isManaged = () => false,
  onExternalAgent = () => {},
} = {}) {
  const agents = cfg?.agents && typeof cfg.agents === 'object' ? cfg.agents : null;
  if (!agents) return { migrated: false, backupFile: null, agents: [] };
  const affected = [];
  for (const [agentId, entry] of Object.entries(agents)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rawPath = String(entry.path || '').trim();
    const isExternal = Boolean(rawPath && !isManaged(rawPath));
    const hasReuse = entry.homeMode === 'reuse' || Boolean(String(entry.reuseHome || '').trim());
    if (isExternal || hasReuse) {
      affected.push({ agentId, entry, rawPath, isExternal, hasReuse });
    }
  }
  if (!affected.length) return { migrated: false, backupFile: null, agents: [] };

  let writtenBackup = null;
  try {
    if (fs.existsSync(cfgFile) && !fs.existsSync(backupFile)) {
      const rawText = fs.readFileSync(cfgFile, 'utf8');
      atomicWrite(backupFile, rawText, 0o600);
      writtenBackup = backupFile;
    } else if (fs.existsSync(backupFile)) {
      try { fs.chmodSync(backupFile, 0o600); } catch {}
      writtenBackup = backupFile;
    }
  } catch {}

  const changedIds = [];
  for (const { agentId, entry, rawPath, isExternal, hasReuse } of affected) {
    const next = { ...entry, homeMode: 'isolated' };
    delete next.reuseHome;
    if (isExternal) {
      next.legacyExternal = true;
      next.legacyExternalPath = rawPath;
      next.path = '';
      if (next.source === 'auto' || next.source === 'manual') next.source = '';
      try { onExternalAgent(agentId, entry); } catch {}
    } else if (hasReuse) {
      next.updatedAt = next.updatedAt || new Date().toISOString();
    }
    agents[agentId] = next;
    changedIds.push(agentId);
  }
  try {
    atomicWrite(cfgFile, JSON.stringify(cfg, null, 2), 0o600);
  } catch {}
  return { migrated: true, backupFile: writtenBackup, agents: changedIds };
}

// ---------- 访问密码与登录会话（学 ccweb：PBKDF2-SHA256 摘要 + 令牌只存 SHA-256） ----------
export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(String(password), salt, 600000, 32, 'sha256');
  return `pbkdf2$600000$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function parseStoredPassword(stored) {
  const [algo, iterS, saltHex, hashHex] = String(stored || '').split('$');
  if (algo !== 'pbkdf2' || !saltHex || !hashHex) return null;
  const iter = parseInt(iterS, 10);
  if (!Number.isInteger(iter) || iter <= 0 || iter > 1000000) return null;
  const salt = Buffer.from(saltHex, 'hex');
  const expect = Buffer.from(hashHex, 'hex');
  if (!salt.length || !expect.length) return null;
  return { iter, salt, expect };
}

export function verifyPassword(password, stored) {
  try {
    if (typeof password !== 'string') return false;
    const parsed = parseStoredPassword(stored);
    if (!parsed) return false;
    const got = crypto.pbkdf2Sync(password, parsed.salt, parsed.iter, parsed.expect.length, 'sha256');
    return got.length === parsed.expect.length && crypto.timingSafeEqual(got, parsed.expect);
  } catch {
    return false;
  }
}

export function verifyPasswordAsync(password, stored) {
  return new Promise((resolve) => {
    if (typeof password !== 'string') return resolve(false);
    const parsed = parseStoredPassword(stored);
    if (!parsed) return resolve(false);
    crypto.pbkdf2(password, parsed.salt, parsed.iter, parsed.expect.length, 'sha256', (err, got) => {
      if (err) return resolve(false);
      try {
        resolve(got.length === parsed.expect.length && crypto.timingSafeEqual(got, parsed.expect));
      } catch {
        resolve(false);
      }
    });
  });
}

export function validatePassword(password) {
  const p = String(password || '');
  if (p.length < 8) return '密码至少 8 位';
  if (p.length > 128) return '密码太长';
  if (/[\x00-\x1f\x7f]/.test(p)) return '密码不能包含控制字符';
  if (!/[A-Za-z]/.test(p) || !/[0-9]/.test(p)) return '密码必须同时包含字母和数字';
  return null;
}

export function loadSessions() {
  try {
    const raw = JSON.parse(fs.readFileSync(SESS_FILE, 'utf8'));
    return (raw && typeof raw === 'object') ? raw : {};
  } catch {
    return {};
  }
}

function saveSessions(s) {
  fs.mkdirSync(PKGVAR, { recursive: true });
  atomicWrite(SESS_FILE, JSON.stringify(s, null, 2));
}

function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

const MAX_SESSIONS = 50;

export function createSession(hours) {
  const token = crypto.randomBytes(32).toString('hex');
  const sessions = loadSessions();
  const now = Date.now();
  // 清理过期会话
  for (const [k, v] of Object.entries(sessions)) {
    if (!v || !v.expiresAt || v.expiresAt <= now) delete sessions[k];
  }
  const entries = Object.entries(sessions).sort((a, b) => (b[1].createdAt || 0) - (a[1].createdAt || 0));
  if (entries.length >= MAX_SESSIONS) {
    for (const [k] of entries.slice(MAX_SESSIONS - 1)) delete sessions[k];
  }
  sessions[sha256(token)] = { createdAt: now, expiresAt: now + hours * 3600 * 1000 };
  saveSessions(sessions);
  return token;
}

export function verifySession(token) {
  if (!token) return false;
  const sessions = loadSessions();
  const rec = sessions[sha256(token)];
  if (!rec || !rec.expiresAt || rec.expiresAt <= Date.now()) return false;
  return true;
}

export function revokeSession(token) {
  if (!token) return false;
  const sessions = loadSessions();
  const key = sha256(token);
  if (!Object.prototype.hasOwnProperty.call(sessions, key)) return false;
  delete sessions[key];
  saveSessions(sessions);
  return true;
}

export function revokeSessions() {
  saveSessions({});
}
