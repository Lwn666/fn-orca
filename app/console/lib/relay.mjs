// 中转站多协议与多 Provider 配置生成、脱敏与模型解析纯函数模块。
import {
  PROTOCOL_OPENAI_RESPONSES,
  PROTOCOL_OPENAI_CHAT,
  PROTOCOL_ANTHROPIC_MESSAGES,
  PROTOCOL_GEMINI,
  resolveAgentProtocol,
} from './agents.mjs';
import { codexReasoning, redactSecrets, maskProxyUrl, isMaskedProxyUrl, normalizeRelayBaseUrl } from './settings.mjs';
export { redactSecrets, maskProxyUrl, isMaskedProxyUrl, normalizeRelayBaseUrl };

export const RELAY_PROXY_KEYS = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy',
  'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY',
];

export const RELAY_MANAGED_ENV_KEYS = Object.freeze([
  ...RELAY_PROXY_KEYS,
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL_NAME',
  'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME', 'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME', 'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME',
  'GEMINI_API_KEY_AUTH_MECHANISM',
  'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'OPENAI_BASE_URL', 'OPENAI_API_BASE', 'OPENAI_API_KEY', 'OPENAI_MODEL',
  'GOOGLE_GEMINI_BASE_URL', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_MODEL',
  'CODEBUDDY_BASE_URL', 'CODEBUDDY_API_KEY', 'CODEBUDDY_AUTH_TOKEN', 'CODEBUDDY_MODEL',
  'ORCA_GATEWAY_API_KEY',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
  'CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY',
  'CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS',
  'CLAUDE_CODE_MAX_RETRIES', 'CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES',
  'CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS',
  'CLAUDE_CODE_MAX_CONTEXT_TOKENS', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
]);

export const RELAY_KEY_PREFIX = 'ORCA_RELAY_KEY_';
export const RELAY_KEY_ENV_RE = /^ORCA_RELAY_KEY_[A-Z0-9_]+$/;
export const ORCA_RELAY_MARKER = 'orca-console-relay';

export function stripV1Suffix(raw) {
  // 统一走规范化：含 userinfo/query/fragment 的地址视为非法（返回 ''），不再拼进请求路径。
  return normalizeRelayBaseUrl(raw);
}

export function isValidHttpUrl(raw) {
  return normalizeRelayBaseUrl(raw) !== '';
}

export function sameOriginUrl(a, b) {
  try {
    const ua = new URL(String(a || '').trim());
    const ub = new URL(String(b || '').trim());
    return ua.origin === ub.origin
      && ua.pathname.replace(/\/+$/, '').replace(/\/(?:v1|v1beta)$/, '') === ub.pathname.replace(/\/+$/, '').replace(/\/(?:v1|v1beta)$/, '');
  } catch {
    return false;
  }
}

export function sanitizeErrorText(text, extraSecret = '') {
  let out = redactSecrets(text);
  const sec = String(extraSecret || '').trim();
  if (sec && sec.length >= 4) {
    out = out.split(sec).join('[已脱敏]');
  }
  return out;
}

const VALID_TEST_PROTOCOLS = new Set([PROTOCOL_OPENAI_RESPONSES, PROTOCOL_OPENAI_CHAT, PROTOCOL_ANTHROPIC_MESSAGES, PROTOCOL_GEMINI]);
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function sanitizeDraftEnv(rawEnv) {
  if (rawEnv === undefined) return { ok: true, provided: false, env: {} };
  if (!rawEnv || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) {
    return { ok: false, status: 400, msg: '环境变量格式不正确' };
  }
  const env = {};
  for (const [k, v] of Object.entries(rawEnv)) {
    if (!ENV_NAME_RE.test(k)) return { ok: false, status: 400, msg: `环境变量名不合法：${k}` };
    const val = String(v ?? '').trim();
    if (/[\0\n\r]/.test(val)) return { ok: false, status: 400, msg: '环境变量值不能含换行' };
    if (val) env[k] = k.endsWith('_MODEL') ? val : val.slice(0, 1000);
  }
  return { ok: true, provided: true, env };
}

function envBaseUrl(env) {
  return {
    anthropic: stripV1Suffix(env?.ANTHROPIC_BASE_URL || ''),
    openai: stripV1Suffix(env?.OPENAI_BASE_URL || env?.OPENAI_API_BASE || env?.CODEBUDDY_BASE_URL || ''),
    gemini: stripV1Suffix(env?.GOOGLE_GEMINI_BASE_URL || ''),
  };
}

function envProxyUrl(env) {
  return String(
    env?.HTTPS_PROXY || env?.HTTP_PROXY || env?.ALL_PROXY
    || env?.https_proxy || env?.http_proxy || env?.all_proxy || '',
  ).trim();
}

export function inferEnvProtocol(agent, env, protocolOverride = '') {
  if (protocolOverride && protocolOverride !== 'auto') {
    if (!VALID_TEST_PROTOCOLS.has(protocolOverride)) return null;
    return protocolOverride;
  }
  const urls = envBaseUrl(env);
  if (urls.gemini && !urls.anthropic && !urls.openai) return PROTOCOL_GEMINI;
  if (urls.anthropic && !urls.openai && !urls.gemini) return PROTOCOL_ANTHROPIC_MESSAGES;
  if (urls.openai && !urls.anthropic && !urls.gemini) {
    if (agent?.id === 'codex') return PROTOCOL_OPENAI_RESPONSES;
    const def = agent?.defaultProtocol;
    if (def === PROTOCOL_OPENAI_RESPONSES || def === PROTOCOL_OPENAI_CHAT) return def;
    return PROTOCOL_OPENAI_CHAT;
  }
  if ((urls.anthropic && urls.openai) || (urls.gemini && (urls.anthropic || urls.openai))) {
    const def = agent?.defaultProtocol;
    if (VALID_TEST_PROTOCOLS.has(def)) return def;
    return PROTOCOL_OPENAI_CHAT;
  }
  return null;
}

function resolveEnvApiKey({ draftEnv, savedEnv, protocol, targetBaseUrl, savedBaseUrl, maskSentinel }) {
  const isMasked = (val) => val === maskSentinel;
  const isPartialMask = (val) => Boolean(val && val.includes('•') && val !== maskSentinel);
  const canReuseSaved = Boolean(savedBaseUrl && sameOriginUrl(targetBaseUrl, savedBaseUrl));

  if (protocol === PROTOCOL_GEMINI) {
    const rawGem = String(draftEnv?.GEMINI_API_KEY || '').trim();
    const rawGoo = String(draftEnv?.GOOGLE_API_KEY || '').trim();
    if (isPartialMask(rawGem) || isPartialMask(rawGoo)) {
      return { ok: false, msg: '检测到不完整的脱敏占位符，请填写完整的 API Key' };
    }
    if (rawGem && !isMasked(rawGem)) return { ok: true, apiKey: rawGem, auth: 'x-goog-api-key' };
    if (rawGoo && !isMasked(rawGoo)) return { ok: true, apiKey: rawGoo, auth: 'x-goog-api-key' };
    if (canReuseSaved) {
      if (savedEnv?.GEMINI_API_KEY && (!rawGoo || isMasked(rawGem))) {
        return { ok: true, apiKey: savedEnv.GEMINI_API_KEY, auth: 'x-goog-api-key' };
      }
      if (savedEnv?.GOOGLE_API_KEY) {
        return { ok: true, apiKey: savedEnv.GOOGLE_API_KEY, auth: 'x-goog-api-key' };
      }
      if (savedEnv?.GEMINI_API_KEY) {
        return { ok: true, apiKey: savedEnv.GEMINI_API_KEY, auth: 'x-goog-api-key' };
      }
    }
    if ((isMasked(rawGem) || isMasked(rawGoo) || savedEnv?.GEMINI_API_KEY || savedEnv?.GOOGLE_API_KEY) && savedBaseUrl && !canReuseSaved) {
      return { ok: false, msg: 'API 地址已变更，请重新填写 GEMINI_API_KEY（禁止复用旧密钥）' };
    }
    return { ok: false, msg: '缺少 GEMINI_API_KEY' };
  }

  if (protocol === PROTOCOL_ANTHROPIC_MESSAGES) {
    const rawTok = String(draftEnv?.ANTHROPIC_AUTH_TOKEN || '').trim();
    const rawKey = String(draftEnv?.ANTHROPIC_API_KEY || '').trim();
    if (isPartialMask(rawTok) || isPartialMask(rawKey)) {
      return { ok: false, msg: '检测到不完整的脱敏占位符，请填写完整的 API Key' };
    }
    if (rawTok && !isMasked(rawTok)) return { ok: true, apiKey: rawTok, auth: 'bearer' };
    if (rawKey && !isMasked(rawKey)) return { ok: true, apiKey: rawKey, auth: 'x-api-key' };
    if (canReuseSaved) {
      if (savedEnv?.ANTHROPIC_AUTH_TOKEN && (!rawKey || isMasked(rawTok))) {
        return { ok: true, apiKey: savedEnv.ANTHROPIC_AUTH_TOKEN, auth: 'bearer' };
      }
      if (savedEnv?.ANTHROPIC_API_KEY) {
        return { ok: true, apiKey: savedEnv.ANTHROPIC_API_KEY, auth: 'x-api-key' };
      }
      if (savedEnv?.ANTHROPIC_AUTH_TOKEN) {
        return { ok: true, apiKey: savedEnv.ANTHROPIC_AUTH_TOKEN, auth: 'bearer' };
      }
    }
    if ((isMasked(rawTok) || isMasked(rawKey) || savedEnv?.ANTHROPIC_API_KEY || savedEnv?.ANTHROPIC_AUTH_TOKEN) && savedBaseUrl && !canReuseSaved) {
      return { ok: false, msg: 'API 地址已变更，请重新填写 ANTHROPIC_API_KEY 或 ANTHROPIC_AUTH_TOKEN（禁止复用旧密钥）' };
    }
    return { ok: false, msg: '缺少 ANTHROPIC_API_KEY 或 ANTHROPIC_AUTH_TOKEN' };
  }

  const rawKey = String(draftEnv?.OPENAI_API_KEY || '').trim();
  if (isPartialMask(rawKey)) {
    return { ok: false, msg: '检测到不完整的脱敏占位符，请填写完整的 OPENAI_API_KEY' };
  }
  if (rawKey && !isMasked(rawKey)) return { ok: true, apiKey: rawKey, auth: 'bearer' };
  if (canReuseSaved && savedEnv?.OPENAI_API_KEY) {
    return { ok: true, apiKey: savedEnv.OPENAI_API_KEY, auth: 'bearer' };
  }
  if ((isMasked(rawKey) || savedEnv?.OPENAI_API_KEY) && savedBaseUrl && !canReuseSaved) {
    return { ok: false, msg: 'API 地址已变更，请重新填写 OPENAI_API_KEY（禁止复用旧密钥）' };
  }
  return { ok: false, msg: '缺少 OPENAI_API_KEY' };
}

function withCodebuddyEnvAliases(env, agentId) {
  if (agentId !== 'codebuddy' || !env || typeof env !== 'object') return env;
  const out = { ...env };
  const base = String(out.CODEBUDDY_BASE_URL || '').trim();
  if (base && !out.OPENAI_BASE_URL && !out.OPENAI_API_BASE) out.OPENAI_BASE_URL = base;
  if (!out.OPENAI_API_KEY) {
    const key = String(out.CODEBUDDY_API_KEY || out.CODEBUDDY_AUTH_TOKEN || '').trim();
    if (key) out.OPENAI_API_KEY = key;
  }
  if (!out.OPENAI_MODEL && out.CODEBUDDY_MODEL) out.OPENAI_MODEL = out.CODEBUDDY_MODEL;
  return out;
}

export function resolveAgentModelTestTarget({
  agent,
  savedEntry = {},
  relays = [],
  defaultRelayId = '',
  input = {},
  envMaskSentinel = '••••••••',
}) {
  const envParsed = sanitizeDraftEnv(input.env);
  if (!envParsed.ok) return envParsed;

  const rawSavedEnv = savedEntry?.env && typeof savedEntry.env === 'object' ? savedEntry.env : {};
  const savedEnv = withCodebuddyEnvAliases(rawSavedEnv, agent?.id);
  const draftEnv = withCodebuddyEnvAliases(envParsed.provided ? envParsed.env : rawSavedEnv, agent?.id);
  const reqRelayId = typeof input.relayId === 'string' ? input.relayId.trim() : '';
  const reqProtocol = typeof input.relayProtocol === 'string' ? input.relayProtocol.trim() : '';
  if (agent.id === 'gemini' && typeof input.relayModel === 'string' && input.relayModel.length > 200) {
    return { ok: false, status: 400, msg: 'Gemini 模型 ID 超过 200 字符' };
  }
  const reqModel = typeof input.relayModel === 'string' ? input.relayModel.trim() : '';

  if (reqProtocol && reqProtocol !== 'auto' && !VALID_TEST_PROTOCOLS.has(reqProtocol)) {
    return { ok: false, status: 400, msg: `不支持的协议：${reqProtocol}` };
  }

  const findRelay = (id) => (Array.isArray(relays) ? relays.find((r) => r.id === id) || null : null);
  let selectedRelay = null;
  if (reqRelayId) {
    selectedRelay = findRelay(reqRelayId);
    if (!selectedRelay) return { ok: false, status: 404, msg: '未找到指定中转站' };
  }

  const draftUrls = envBaseUrl(draftEnv);
  const savedUrls = envBaseUrl(savedEnv);
  const hasDraftUrl = Boolean(draftUrls.anthropic || draftUrls.openai || draftUrls.gemini);
  const matchesSavedEnvUrl = (u) => {
    if (!u) return true;
    return (savedUrls.anthropic && sameOriginUrl(u, savedUrls.anthropic))
      || (savedUrls.openai && sameOriginUrl(u, savedUrls.openai))
      || (savedUrls.gemini && sameOriginUrl(u, savedUrls.gemini));
  };
  const matchesRelayUrl = (u, relay) => Boolean(u && relay?.baseUrl && sameOriginUrl(u, relay.baseUrl));

  // 若用户在 env 草稿中手动把 baseUrl 改成了与已保存配置及所选 relay 都不同的新地址，则优先按手写 env 解析（且严禁复用旧 key）
  const envUrlHandEdited = envParsed.provided && hasDraftUrl && (
    (draftUrls.anthropic && !matchesSavedEnvUrl(draftUrls.anthropic) && !matchesRelayUrl(draftUrls.anthropic, selectedRelay))
    || (draftUrls.openai && !matchesSavedEnvUrl(draftUrls.openai) && !matchesRelayUrl(draftUrls.openai, selectedRelay))
    || (draftUrls.gemini && !matchesSavedEnvUrl(draftUrls.gemini) && !matchesRelayUrl(draftUrls.gemini, selectedRelay))
  );

  const tryEnv = envUrlHandEdited || (!selectedRelay && hasDraftUrl);

  if (tryEnv) {
    const protocol = inferEnvProtocol(agent, draftEnv, reqProtocol);
    if (!protocol) return { ok: false, status: 400, msg: '无法从环境变量推断协议，请手动选择协议' };
    const check = resolveAgentProtocol(agent, selectedRelay, protocol);
    if (!check.ok) return { ok: false, status: 400, msg: check.reason };
    const rawBaseUrl = protocol === PROTOCOL_GEMINI
      ? (draftUrls.gemini || draftUrls.openai || draftUrls.anthropic)
      : protocol === PROTOCOL_ANTHROPIC_MESSAGES
        ? (draftUrls.anthropic || draftUrls.openai || draftUrls.gemini)
        : (draftUrls.openai || draftUrls.anthropic || draftUrls.gemini);
    if (!isValidHttpUrl(rawBaseUrl)) {
      return { ok: false, status: 400, msg: 'API 地址需要是合法的 http:// 或 https:// URL' };
    }
    const savedBaseUrl = protocol === PROTOCOL_GEMINI
      ? savedUrls.gemini
      : protocol === PROTOCOL_ANTHROPIC_MESSAGES ? savedUrls.anthropic : savedUrls.openai;
    const keyRes = resolveEnvApiKey({
      draftEnv,
      savedEnv,
      protocol,
      targetBaseUrl: rawBaseUrl,
      savedBaseUrl,
      maskSentinel: envMaskSentinel,
    });
    if (!keyRes.ok) return { ok: false, status: 400, msg: keyRes.msg };
    const proxy = envProxyUrl(draftEnv);
    if (proxy && !isValidHttpUrl(proxy)) {
      return { ok: false, status: 400, msg: '代理地址需要是合法的 http:// 或 https:// URL' };
    }
    const fallbackModel = protocol === PROTOCOL_GEMINI
      ? (draftEnv.GEMINI_MODEL || '')
      : protocol === PROTOCOL_ANTHROPIC_MESSAGES
        ? (draftEnv.ANTHROPIC_MODEL || draftEnv.ANTHROPIC_DEFAULT_SONNET_MODEL || draftEnv.ANTHROPIC_DEFAULT_OPUS_MODEL || draftEnv.ANTHROPIC_DEFAULT_HAIKU_MODEL || '')
        : (draftEnv.OPENAI_MODEL || '');
    const model = reqModel || fallbackModel || savedEntry.relayModel || selectedRelay?.model || '';
    if (!model) {
      return { ok: false, status: 400, msg: '缺少模型 ID，请在「模型覆盖」或环境变量中填写模型' };
    }
    return {
      ok: true,
      target: {
        source: 'env',
        relayId: '',
        baseUrl: rawBaseUrl,
        root: rawBaseUrl,
        apiKey: keyRes.apiKey,
        auth: keyRes.auth,
        proxy,
        protocol,
        model,
      },
    };
  }

  const relay = selectedRelay
    || (savedEntry?.relayId ? findRelay(savedEntry.relayId) : null)
    || (defaultRelayId ? findRelay(defaultRelayId) : null)
    || (Array.isArray(relays) && relays[0]) || null;

  if (!relay) {
    return { ok: false, status: 400, msg: '未配置可用中转站或自定义端点环境变量' };
  }
  const root = stripV1Suffix(relay.baseUrl);
  if (!isValidHttpUrl(root)) return { ok: false, status: 400, msg: '中转站 API 地址不合法' };
  if (!relay.apiKey) return { ok: false, status: 400, msg: `中转站「${relay.name || relay.id}」缺少 API Key` };
  if (/[\r\n]/.test(relay.apiKey)) return { ok: false, status: 400, msg: 'API Key 不能包含换行' };
  const proxy = String(relay.proxy || envProxyUrl(draftEnv) || '').trim();
  if (proxy && !isValidHttpUrl(proxy)) return { ok: false, status: 400, msg: '代理地址需要是合法的 http:// 或 https:// URL' };

  const protoOverride = reqProtocol || (savedEntry?.relayId === relay.id ? (savedEntry?.relayProtocolOverride || '') : '');
  const protoRes = resolveAgentProtocol(agent, relay, protoOverride);
  if (!protoRes.ok) {
    return { ok: false, status: 400, msg: protoRes.reason || '当前中转站与该 Agent 协议不兼容' };
  }
  const protocol = protoRes.protocol;
  const fallbackModel = savedEntry?.relayId === relay.id ? (savedEntry?.relayModel || '') : '';
  const selection = protocol === PROTOCOL_GEMINI && !reqModel
    ? selectCompatibleRelays(agent, [relay], relay.id, protoOverride) : null;
  if (selection?.skippedReason) return { ok: false, status: 400, msg: selection.skippedReason };
  const model = reqModel || selection?.primary?.modelId || relayRootAndModel(relay, '').modelId || fallbackModel;
  if (!model) {
    return { ok: false, status: 400, msg: `中转站「${relay.name || relay.id}」未设置模型，请填写「模型覆盖」` };
  }
  const auth = protocol === PROTOCOL_ANTHROPIC_MESSAGES
    ? (relay.auth === 'bearer' || relay.auth === 'x-api-key' ? relay.auth : (relay.resolvedAuth || 'auto'))
    : protocol === PROTOCOL_GEMINI
      ? (relay.auth === 'bearer' ? 'bearer' : 'x-goog-api-key')
      : 'bearer';

  return {
    ok: true,
    target: {
      source: 'relay',
      relayId: relay.id,
      baseUrl: root,
      root,
      apiKey: relay.apiKey,
      auth,
      proxy,
      protocol,
      model,
    },
  };
}

export function classifyModelTestResponse(protocol, res, ms, model, extraSecret = '') {
  const safeMs = Math.max(0, Number(ms) || 0);
  if (!res || !res.ok) {
    const errText = sanitizeErrorText(res?.error || '网络请求失败', extraSecret).slice(0, 220);
    return { ok: false, ms: safeMs, status: 0, protocol, model, msg: errText };
  }
  const status = Number(res.status) || 0;
  const rawBody = String(res.body || '').trim();
  const brief = sanitizeErrorText(rawBody.replace(/\s+/g, ' '), extraSecret).slice(0, 200);
  if (status >= 200 && status < 300) {
    return { ok: true, ms: safeMs, status, protocol, model, msg: `HTTP ${status} 连通正常` };
  }
  if (status === 401 || status === 403) {
    return { ok: false, ms: safeMs, status, protocol, model, msg: `HTTP ${status}（API Key 或认证方式不正确）${brief ? `：${brief}` : ''}` };
  }
  if (status === 404 || status === 405 || status === 501) {
    return { ok: false, ms: safeMs, status, protocol, model, msg: `HTTP ${status}（端点不存在或协议不匹配）${brief ? `：${brief}` : ''}` };
  }
  if (status === 429) {
    return { ok: false, ms: safeMs, status, protocol, model, msg: `HTTP 429（已连通但触发限流）${brief ? `：${brief}` : ''}` };
  }
  return { ok: false, ms: safeMs, status, protocol, model, msg: `HTTP ${status}${brief ? `：${brief}` : ''}` };
}

export function relaySlug(id) {
  return String(id || 'relay')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'relay';
}

export function relayProviderId(id, isPrimary = false) {
  return isPrimary ? 'orca-gateway' : `orca-relay-${relaySlug(id)}`;
}

export function relayApiKeyEnv(id, isPrimary = false) {
  if (isPrimary) return 'ORCA_GATEWAY_API_KEY';
  const upper = relaySlug(id).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'RELAY';
  return `${RELAY_KEY_PREFIX}${upper}`;
}

export function isRelayCredentialKey(key) {
  return key === 'ORCA_GATEWAY_API_KEY' || RELAY_KEY_ENV_RE.test(key);
}

export function hasRelayEnv(env) {
  if (!env || typeof env !== 'object') return false;
  if (
    env.ANTHROPIC_BASE_URL ||
    env.ANTHROPIC_API_KEY ||
    env.ANTHROPIC_AUTH_TOKEN ||
    env.OPENAI_BASE_URL ||
    env.OPENAI_API_KEY ||
    env.GOOGLE_GEMINI_BASE_URL ||
    env.GEMINI_API_KEY ||
    env.GOOGLE_API_KEY ||
    env.CODEBUDDY_BASE_URL ||
    env.CODEBUDDY_API_KEY ||
    env.CODEBUDDY_AUTH_TOKEN ||
    env.ORCA_GATEWAY_API_KEY
  ) return true;
  return Object.keys(env).some((k) => RELAY_KEY_ENV_RE.test(k) && env[k]);
}

export function relayModelInfo(relay, modelId) {
  const list = Array.isArray(relay?.models) ? relay.models : [];
  return list.find((x) => x.id === modelId) || list.find((x) => x.rawId === modelId) || null;
}

export function relayRootAndModel(relay, modelOverride = '') {
  const root = stripV1Suffix(relay?.baseUrl);
  const targetModel = String(modelOverride || relay?.model || '').trim();
  const info = relayModelInfo(relay, targetModel);
  const modelId = info?.rawId || info?.id || targetModel;
  return { root, info, modelId, claudeModelId: info?.id || targetModel };
}

export function normalizeGeminiModelId(raw) {
  const s = String(raw || '');
  if (/[\x00-\x1f\x7f]/.test(s)) return '';
  let id = s.trim();
  if (id.startsWith('models/')) id = id.slice('models/'.length);
  // The SDK joins slash-separated segments literally. Never decode user input.
  if (!id || s.length > 200 || id.startsWith('models/') ||
      id.split('/').some(part => !/^[A-Za-z0-9_-][A-Za-z0-9._~-]*$/.test(part))) return '';
  return id;
}

export function resolveEffectiveAuth(relay, protocol = '') {
  if (protocol === PROTOCOL_GEMINI || relay?.protocol === PROTOCOL_GEMINI) {
    return relay?.auth === 'bearer' ? 'bearer' : 'x-goog-api-key';
  }
  if (relay?.auth === 'bearer') return 'bearer';
  if (relay?.auth === 'x-api-key') return 'x-api-key';
  if (relay?.resolvedAuth === 'bearer') return 'bearer';
  return 'x-api-key';
}

export function authModeOrder(auth, protocol = 'auto') {
  if (protocol === PROTOCOL_GEMINI) {
    // Gemini 原生协议默认走 x-goog-api-key，禁止回退 x-api-key 或把 key 拼进 URL query。
    if (auth === 'bearer') return ['bearer'];
    return ['x-goog-api-key'];
  }
  if (auth === 'bearer') return ['bearer'];
  if (auth === 'x-api-key') return ['x-api-key'];
  if (auth === 'x-goog-api-key') return ['x-goog-api-key'];
  if (protocol === PROTOCOL_ANTHROPIC_MESSAGES) return ['x-api-key', 'bearer'];
  return ['bearer', 'x-api-key'];
}

export function parseModelsResponse(data, opts = {}) {
  const isGemini = opts?.protocol === PROTOCOL_GEMINI;
  const rawList = Array.isArray(data)
    ? data
    : Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data?.models)
        ? data.models
        : [];
  const candidates = [];
  const shortIdCount = new Map();
  for (const m of rawList.slice(0, 5000)) {
    if (!m) continue;
    if (isGemini && typeof m === 'object' && Array.isArray(m.supportedGenerationMethods)
      && !m.supportedGenerationMethods.includes('generateContent')) {
      continue;
    }
    if (isGemini && !normalizeGeminiModelId(typeof m === 'string' ? m : m.name || m.id || m.model)) continue;
    const rawId = String(typeof m === 'string' ? m : (isGemini ? (m.name || m.id || m.model || '') : (m.id || m.model || m.name || ''))).trim();
    if (!rawId || /[\x00-\x1f\x7f]/.test(rawId)) continue;
    const shortId = isGemini
      ? normalizeGeminiModelId(rawId)
      : (rawId.includes('/') ? rawId.slice(rawId.lastIndexOf('/') + 1) : rawId);
    if (!shortId) continue;
    shortIdCount.set(shortId, (shortIdCount.get(shortId) || 0) + 1);
    candidates.push({ m, rawId, shortId });
  }
  const seen = new Set();
  const models = [];
  for (const { m, rawId, shortId } of candidates) {
    // 若去除 group/ 或 models/ 前缀后发生重名冲突，保留 rawId 防止静默丢失模型
    const id = !isGemini && (shortIdCount.get(shortId) || 0) > 1 ? rawId : shortId;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      rawId,
      name: String((typeof m === 'object' ? (m.display_name || m.displayName || m.name) : '') || id).slice(0, 200),
      ...codexReasoning(m?.supported_reasoning_levels ?? m?.supported_reasoning_efforts, m?.default_reasoning_level ?? m?.default_reasoning_effort),
      contextWindow: Number(m?.context_length || m?.context_window || m?.max_input_tokens || (isGemini ? m?.inputTokenLimit : 0) || 0) || null,
      maxOutputTokens: Number(m?.max_output_tokens || (isGemini ? m?.outputTokenLimit : 0) || 0) || null,
    });
  }
  models.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return isGemini ? models : models.slice(0, 2000);
}

function matchesProbePayload(protocol, body) {
  let data;
  try { data = JSON.parse(body); } catch { return false; }
  if (!data || data.error || data.status === 'failed' || data.type === 'error') return false;
  const hasText = (blocks, type) => Array.isArray(blocks)
    && blocks.some((block) => block?.type === type && typeof block.text === 'string');
  if (protocol === PROTOCOL_OPENAI_RESPONSES) {
    return Array.isArray(data.output) && data.output.some((item) =>
      item?.type === 'message' && hasText(item.content, 'output_text'));
  }
  if (protocol === PROTOCOL_OPENAI_CHAT) {
    return Array.isArray(data.choices) && data.choices.some((choice) => {
      const message = choice?.message;
      return message?.role === 'assistant' && (typeof message.content === 'string' || hasText(message.content, 'text'));
    });
  }
  if (protocol === PROTOCOL_GEMINI) {
    return Array.isArray(data.candidates) && data.candidates.some((cand) => {
      if (!cand || typeof cand !== 'object') return false;
      const parts = cand?.content?.parts;
      const hasTextPart = Array.isArray(parts) && parts.some((part) => typeof part?.text === 'string');
      const hasFinishReason = typeof cand?.finishReason === 'string' && cand.finishReason.trim() !== '';
      return hasTextPart || hasFinishReason;
    });
  }
  return protocol === PROTOCOL_ANTHROPIC_MESSAGES && data.type === 'message'
    && data.role === 'assistant' && hasText(data.content, 'text');
}

export function classifyProbeResponse(protocol, res) {
  const status = res?.ok ? Number(res.status) || 0 : 0;
  const result = { supported: null, status, checkedAt: new Date().toISOString() };
  if (!status) return { ...result, reason: sanitizeErrorText(res?.error || '网络请求失败').slice(0, 200) };
  const body = String(res.body || '').trim();
  if (status >= 200 && status < 300) {
    return matchesProbePayload(protocol, body)
      ? { ...result, supported: true, reason: `HTTP ${status} 正常` }
      : { ...result, reason: `HTTP ${status}（响应格式与协议不符）` };
  }
  if (status === 401 || status === 403) {
    return { ...result, authError: true, reason: `HTTP ${status}（API Key 或认证方式不匹配）` };
  }
  if (protocol === PROTOCOL_GEMINI && status === 400 && /API_KEY_INVALID|API key not valid/i.test(body)) {
    return { ...result, authError: true, reason: 'HTTP 400（API Key 无效）' };
  }
  if (status === 429) return { ...result, reason: 'HTTP 429（触发限流，请稍后重试）' };
  // 404 也可能表示模型不存在。只在路由本身明确拒绝时排除协议。
  let message = body;
  try {
    const data = JSON.parse(body);
    message = String(data?.error?.message ?? data?.message ?? data?.error ?? body).trim();
  } catch { /* 纯文本错误 */ }
  const modelError = /model|模型|is not found for API version/i.test(body);
  const endpointError = /unknown endpoint|unsupported (?:api|protocol|endpoint)|no route|unrecognized path|endpoint (?:not found|not supported)|does not support (?:this )?(?:api|protocol|endpoint)/i.test(message);
  const missingRoute = status === 404 && (!message || /^(?:404 )?not found$/i.test(message));
  if (!modelError && (status === 405 || status === 501 || missingRoute ||
      ([400, 404, 422].includes(status) && endpointError))) {
    return { ...result, supported: false, reason: `HTTP ${status}（端点不存在或未实现）` };
  }
  const brief = sanitizeErrorText(body.replace(/\s+/g, ' ')).slice(0, 140);
  return { ...result, reason: `HTTP ${status}${brief ? `：${brief}` : ''}` };
}

export function applyProxyEnv(env, proxy) {
  if (proxy) {
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) env[k] = proxy;
    env.NO_PROXY = 'localhost,127.0.0.1,::1';
    env.no_proxy = 'localhost,127.0.0.1,::1';
    // Node.js 的 NODE_USE_ENV_PROXY 仅支持 http/https 代理，socks* 协议不启用。
    if (/^https?:\/\//i.test(String(proxy).trim())) env.NODE_USE_ENV_PROXY = '1';
    else delete env.NODE_USE_ENV_PROXY;
  } else {
    for (const k of RELAY_PROXY_KEYS) delete env[k];
  }
}

// 切换到原生账号模式时清除所有由中转站注入的环境变量（preserveProxy=true 时保留用户手动填写的代理变量）。
export function stripRelayManagedEnv(baseEnv = {}, { preserveProxy = false } = {}) {
  const env = { ...baseEnv };
  const proxySet = new Set(RELAY_PROXY_KEYS);
  for (const k of Object.keys(env)) {
    if (preserveProxy && proxySet.has(k)) continue;
    if (k === 'ORCA_GATEWAY_API_KEY' || RELAY_KEY_ENV_RE.test(k) || RELAY_MANAGED_ENV_KEYS.includes(k)) delete env[k];
  }
  return env;
}

export function cleanStaleRelayEnv(baseEnv = {}, activeKeySet = new Set()) {
  const env = { ...baseEnv };
  for (const k of Object.keys(env)) {
    if (isRelayCredentialKey(k) && !activeKeySet.has(k)) delete env[k];
  }
  return env;
}

function relayLabel(relay, name) {
  const prefix = `[${relay.name || relay.id || 'Orca'}]`;
  const label = String(name).trim();
  return label.startsWith(prefix) ? label : `${prefix} ${label}`;
}

// Claude Code 2.1.358 reads these options in list_models even with live
// gateway discovery disabled. Keep unrelated options and onboarding state.
export function applyClaudeModelOptions(config, primary) {
  const marker = 'Orca · 中转站';
  const options = config.additionalModelOptionsCache ?? [];
  if (!Array.isArray(options)) throw new Error('Claude 模型选项格式错误');
  const kept = options.filter(m => m?.description !== marker);
  if (!primary && kept.length === options.length) return config;
  const models = new Map();
  for (const m of primary?.models || []) {
    const value = m.rawId || m.id;
    if (value && !models.has(value)) models.set(value, {
      value, label: relayLabel(primary.relay, m.name || value), description: marker,
    });
  }
  return { ...config, additionalModelOptionsCache: [...models.values(), ...kept] };
}

export function buildClaudeRelayEnv(relay, baseEnv = {}, modelOverride = '') {
  const env = cleanStaleRelayEnv(baseEnv);
  clearStandardProviderEnv(env);
  const { root, info, claudeModelId } = relayRootAndModel(relay, modelOverride);
  const effectiveAuth = resolveEffectiveAuth(relay);
  env.ANTHROPIC_BASE_URL = root;
  if (relay.apiKey) {
    if (effectiveAuth === 'bearer') {
      env.ANTHROPIC_AUTH_TOKEN = relay.apiKey;
    } else {
      env.ANTHROPIC_API_KEY = relay.apiKey;
    }
  }
  if (claudeModelId) {
    env.ANTHROPIC_MODEL = claudeModelId;
    for (const tier of ['OPUS', 'SONNET', 'HAIKU', 'FABLE']) {
      env[`ANTHROPIC_DEFAULT_${tier}_MODEL`] = claudeModelId;
      env[`ANTHROPIC_DEFAULT_${tier}_MODEL_NAME`] = relayLabel(relay, info?.name || claudeModelId);
    }
  }
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = '0';
  env.CLAUDE_CODE_GATEWAY_MODEL_DISCOVERY_TIMEOUT_MS = '10000';
  env.CLAUDE_CODE_MAX_RETRIES = '2';
  env.CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES = '0';
  env.CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS = '60000';
  if (info?.contextWindow) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(info.contextWindow);
  else delete env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
  if (info?.maxOutputTokens) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(info.maxOutputTokens);
  else delete env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;
  applyProxyEnv(env, relay.proxy);
  return env;
}

export function buildGenericRelayEnv(relay, baseEnv = {}, protocol = PROTOCOL_OPENAI_CHAT, modelOverride = '') {
  const env = cleanStaleRelayEnv(baseEnv);
  clearStandardProviderEnv(env);
  const { root, modelId } = relayRootAndModel(relay, modelOverride);
  const effectiveAuth = resolveEffectiveAuth(relay);
  delete env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
  delete env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;

  if (protocol === PROTOCOL_GEMINI) {
    const rawGem = String(draftEnv?.GEMINI_API_KEY || '').trim();
    const rawGoo = String(draftEnv?.GOOGLE_API_KEY || '').trim();
    if (isPartialMask(rawGem) || isPartialMask(rawGoo)) {
      return { ok: false, msg: '检测到不完整的脱敏占位符，请填写完整的 API Key' };
    }
    if (rawGem && !isMasked(rawGem)) return { ok: true, apiKey: rawGem, auth: 'x-goog-api-key' };
    if (rawGoo && !isMasked(rawGoo)) return { ok: true, apiKey: rawGoo, auth: 'x-goog-api-key' };
    if (canReuseSaved) {
      if (savedEnv?.GEMINI_API_KEY && (!rawGoo || isMasked(rawGem))) {
        return { ok: true, apiKey: savedEnv.GEMINI_API_KEY, auth: 'x-goog-api-key' };
      }
      if (savedEnv?.GOOGLE_API_KEY) {
        return { ok: true, apiKey: savedEnv.GOOGLE_API_KEY, auth: 'x-goog-api-key' };
      }
      if (savedEnv?.GEMINI_API_KEY) {
        return { ok: true, apiKey: savedEnv.GEMINI_API_KEY, auth: 'x-goog-api-key' };
      }
    }
    if ((isMasked(rawGem) || isMasked(rawGoo) || savedEnv?.GEMINI_API_KEY || savedEnv?.GOOGLE_API_KEY) && savedBaseUrl && !canReuseSaved) {
      return { ok: false, msg: 'API 地址已变更，请重新填写 GEMINI_API_KEY（禁止复用旧密钥）' };
    }
    return { ok: false, msg: '缺少 GEMINI_API_KEY' };
  }

  if (protocol === PROTOCOL_ANTHROPIC_MESSAGES) {
    env.ANTHROPIC_BASE_URL = root;
    if (relay.apiKey) {
      if (effectiveAuth === 'bearer') env.ANTHROPIC_AUTH_TOKEN = relay.apiKey;
      else env.ANTHROPIC_API_KEY = relay.apiKey;
    }
    if (modelId) env.ANTHROPIC_MODEL = modelId;
  } else {
    env.OPENAI_BASE_URL = `${root}/v1`;
    env.OPENAI_API_BASE = `${root}/v1`;
    if (relay.apiKey) env.OPENAI_API_KEY = relay.apiKey;
    if (modelId) env.OPENAI_MODEL = modelId;
    // 若用户未显式限制仅 OpenAI 协议（auto），同时写入兼容的 Anthropic 变量。
    if (!(relay.protocol === PROTOCOL_OPENAI_CHAT || relay.protocol === PROTOCOL_OPENAI_RESPONSES)) {
      env.ANTHROPIC_BASE_URL = root;
      if (relay.apiKey) {
        if (effectiveAuth === 'bearer') env.ANTHROPIC_AUTH_TOKEN = relay.apiKey;
        else env.ANTHROPIC_API_KEY = relay.apiKey;
      }
      if (modelId) env.ANTHROPIC_MODEL = modelId;
    }
  }
  applyProxyEnv(env, relay.proxy);
  return env;
}

export function relayModelListForConfig(relay, modelOverride = '') {
  const { info, modelId } = relayRootAndModel(relay, modelOverride);
  const list = Array.isArray(relay?.models) && relay.models.length ? [...relay.models] : [];
  if (modelId && !list.some((m) => m.rawId === modelId || m.id === modelId)) {
    list.unshift({
      id: modelId,
      rawId: modelId,
      name: info?.name || modelId,
      contextWindow: info?.contextWindow || null,
      maxOutputTokens: info?.maxOutputTokens || null,
    });
  }
  return list;
}

export function selectCompatibleRelays(agent, relays, primaryRelayId, protocolOverride = '', modelOverride = '') {
  const list = Array.isArray(relays) ? relays : [];
  const bound = list.find((r) => r.id === primaryRelayId);
  let primaryRelay = bound || list[0] || null;
  if (['claude', 'dsh', 'opencode', 'codex', 'gemini'].includes(agent.id)
    && ((primaryRelayId && !bound) || !primaryRelay?.apiKey || !stripV1Suffix(primaryRelay?.baseUrl))) {
    return { primary: null, entries: [], skippedReason: '中转站不存在或缺少有效地址、密钥，请重新绑定' };
  }
  if (!primaryRelay) {
    return { primary: null, entries: [], skippedReason: '尚未配置可用中转站' };
  }
  const primaryCheck = resolveAgentProtocol(agent, primaryRelay, protocolOverride);
  if (!primaryCheck.ok) {
    return { primary: null, entries: [], skippedReason: primaryCheck.reason };
  }
  if (agent.id === 'gemini') {
    const native = primaryRelay.geminiDiscovery;
    const reject = skippedReason => ({ primary: null, entries: [], skippedReason });
    if (native?.failed) return reject('此站最近一次 Gemini /v1beta/models 拉取失败，请核对密钥分组与权限并重新拉取，原绑定未变');
    const models = native?.models || [];
    const explicit = primaryRelay.protocol === PROTOCOL_GEMINI;
    if (!models.length && !explicit) return reject('未发现 Gemini 原生目录，请先按 Gemini 协议拉取 /v1beta/models，不能使用 OpenAI 目录');
    const selected = modelOverride || primaryRelay.model;
    const hit = models.find(m => m.rawId === selected || m.id === selected);
    if (!hit && models.length && modelOverride) return reject('所选模型不在此站 Gemini 原生目录中，请重新拉取或选择原生模型');
    // Explicit Gemini allows a manually supplied default without discovery.
    // Never import a generic/legacy catalog or its default into an auto binding.
    primaryRelay = { ...primaryRelay, models, model: hit?.rawId || models[0]?.rawId || selected };
  }
  const primaryModel = relayRootAndModel(primaryRelay, modelOverride).modelId;
  if (agent.id === 'gemini' && primaryModel && !normalizeGeminiModelId(primaryModel)) {
    return { primary: null, entries: [], skippedReason: 'Gemini 模型 ID 无效' };
  }
  if (!primaryModel) {
    return { primary: null, entries: [], skippedReason: `中转站「${primaryRelay.name || primaryRelay.id}」尚未选择或填写默认模型` };
  }

  const ordered = [primaryRelay];
  if (agent.multiProvider) {
    for (const r of list) {
      if (r.id === primaryRelay.id || !r.baseUrl || !r.apiKey) continue;
      ordered.push(r);
    }
  }

  const entries = [];
  const usedProviderIds = new Set();
  const usedApiKeyEnvs = new Set();
  for (const r of ordered) {
    const isPrimary = r.id === primaryRelay.id;
    const protoRes = isPrimary ? primaryCheck : resolveAgentProtocol(agent, r, '');
    if (!protoRes.ok || (['dsh', 'codex', 'opencode'].includes(agent.id) && !stripV1Suffix(r.baseUrl))) continue;
    const modelId = relayRootAndModel(r, isPrimary ? modelOverride : '').modelId;
    if (!modelId && !(r.models?.length && ['opencode', 'dsh', 'codex'].includes(agent.id))) continue;
    let providerId = relayProviderId(r.id, isPrimary);
    let apiKeyEnv = relayApiKeyEnv(r.id, isPrimary);
    // providerId 与 apiKeyEnv 都必须唯一：a-b 与 a_b 的 providerId 不同但 env 名相同，
    // 只查 providerId 会让后站 Key 覆盖前站（密钥串站发送）。
    if (!isPrimary && (usedProviderIds.has(providerId) || usedApiKeyEnvs.has(apiKeyEnv))) {
      let n = 2;
      while (usedProviderIds.has(`${providerId}-${n}`) || usedApiKeyEnvs.has(`${apiKeyEnv}_${n}`)) n++;
      providerId = `${providerId}-${n}`;
      apiKeyEnv = `${apiKeyEnv}_${n}`;
    }
    usedProviderIds.add(providerId);
    usedApiKeyEnvs.add(apiKeyEnv);
    entries.push({
      relay: r,
      protocol: protoRes.protocol,
      isPrimary,
      providerId,
      apiKeyEnv,
      modelId,
      root: stripV1Suffix(r.baseUrl),
      models: relayModelListForConfig(r, isPrimary ? modelOverride : ''),
    });
  }
  return { primary: entries[0] || null, entries, skippedReason: '' };
}

export function dshApiForProtocol(protocol) {
  if (protocol === PROTOCOL_OPENAI_RESPONSES) return 'openai-responses';
  if (protocol === PROTOCOL_ANTHROPIC_MESSAGES) return 'anthropic-messages';
  return 'openai-completions';
}

export function opencodeNpmForProtocol(protocol) {
  if (protocol === PROTOCOL_OPENAI_RESPONSES) return '@ai-sdk/openai';
  if (protocol === PROTOCOL_ANTHROPIC_MESSAGES) return '@ai-sdk/anthropic';
  return '@ai-sdk/openai-compatible';
}

export function codexWireApiForProtocol(protocol) {
  return protocol === PROTOCOL_OPENAI_CHAT ? 'chat' : 'responses';
}

export function buildDshPatchYaml(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const primary = list.find((e) => e.isPrimary) || list[0];
  if (!primary) return '';
  const q = (v) => JSON.stringify(String(v ?? ''));
  const lines = [
    `# ${ORCA_RELAY_MARKER}: 由 Orca 控制台「多中转站」生成，primary=${String(primary.relay.id || '').replace(/[^A-Za-z0-9_-]/g, '-')} protocol=${String(primary.protocol || '').replace(/[^a-z-]/g, '')} providers=${list.length}`,
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
  ];
  for (const e of list) {
    const api = dshApiForProtocol(e.protocol);
    const baseURL = e.protocol === PROTOCOL_ANTHROPIC_MESSAGES ? e.root : `${e.root}/v1`;
    const displayName = e.isPrimary ? (e.relay.name || 'Orca 中转站') : (e.relay.name || e.relay.id);
    lines.push(`      ${e.providerId}:`);
    lines.push(`        displayName: ${q(displayName)}`);
    lines.push(`        api: ${api}`);
    lines.push(`        baseURL: ${q(baseURL)}`);
    lines.push(`        apiKeyEnv: ${e.apiKeyEnv}`);
    lines.push('        models:');
    for (const m of e.models) {
      lines.push(`          - id: ${q(m.rawId || m.id)}`);
      lines.push(`            name: ${q(relayLabel(e.relay, m.name || m.id))}`);
      lines.push(`            contextWindow: ${Number(m.contextWindow) || 1000000}`);
      lines.push(`            maxTokens: ${Number(m.maxOutputTokens) || 128000}`);
      lines.push('            input:', '              - text', '              - image');
      lines.push('            reasoningEfforts:', '              low: low', '              medium: medium', '              high: high');
    }
  }
  lines.push(
    '- id: agent-default-model',
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    '  config:',
    `    provider: ${primary.providerId}`,
    `    model: ${q(primary.modelId)}`,
    '    reasoningEffort: high',
  );
  return lines.join('\n') + '\n';
}

export function mergeDshCredentialsYaml(existingText, desiredKeys = {}) {
  let lines = String(existingText || '').split(/\r?\n/);
  if (!lines.some((l) => l.trim() === 'version: 1')) lines.unshift('version: 1');
  const refsIdx = lines.findIndex((l) => l === 'refs:');
  const entries = Object.entries(desiredKeys).filter(([, v]) => v !== undefined && v !== null && String(v) !== '');
  if (refsIdx < 0) {
    if (lines.length && lines[lines.length - 1] !== '') lines.push('');
    lines.push('refs:');
    for (const [k, v] of entries) lines.push(`  ${k}: ${JSON.stringify(String(v))}`);
    return lines.join('\n').replace(/\n+$/, '\n');
  }
  let end = refsIdx + 1;
  while (end < lines.length && (lines[end].startsWith('  ') || lines[end] === '')) end++;
  while (end > refsIdx + 1 && lines[end - 1] === '') end--;

  // 保留非 Orca 管理的 ref，移除旧 ORCA_GATEWAY_API_KEY / ORCA_RELAY_KEY_*，写入当前集合
  const kept = [];
  for (let i = refsIdx + 1; i < end; i++) {
    const m = lines[i].match(/^\s{2}([A-Za-z_][A-Za-z0-9_]*):/);
    if (m && isRelayCredentialKey(m[1])) continue;
    kept.push(lines[i]);
  }
  for (const [k, v] of entries) {
    kept.push(`  ${k}: ${JSON.stringify(String(v))}`);
  }
  lines.splice(refsIdx + 1, end - (refsIdx + 1), ...kept);
  return lines.join('\n').replace(/\n+$/, '\n');
}

// Codex model/list reads one catalog for the active provider. Combining providers
// here would send another site's model slug through the active site's key.
export function buildCodexCatalog(primary) {
  const seen = new Set();
  const models = [];
  for (const m of primary.models || []) {
    const slug = String(m.rawId || m.id || '').trim();
    if (!slug || seen.has(slug) || /[\x00-\x1f\x7f]/.test(slug)) continue;
    seen.add(slug);
    const overrides = primary.relay.codexOverrides || {};
    const spec = Object.hasOwn(overrides, slug) ? overrides[slug] : null;
    const { reasoningLevels = [], defaultEffort } = spec
      ? codexReasoning(spec.levels, spec.default)
      : codexReasoning(m.reasoningLevels, m.defaultEffort);
    models.push({
      slug, display_name: relayLabel(primary.relay, slug),
      description: 'Orca · 中转站', visibility: 'list', supported_in_api: true,
      priority: slug === primary.modelId ? 0 : models.length + 1,
      supported_reasoning_levels: reasoningLevels.map(effort => ({ effort, description: effort })),
      ...(defaultEffort ? { default_reasoning_level: defaultEffort } : {}),
      shell_type: 'shell_command',
      base_instructions: 'You are a coding assistant.',
      supports_reasoning_summaries: false, support_verbosity: false,
      truncation_policy: { mode: 'tokens', limit: 10000 }, experimental_supported_tools: [],
      ...(Number.isSafeInteger(m.contextWindow) && m.contextWindow > 0 ? { context_window: m.contextWindow } : {}),
    });
  }
  return { models };
}

// An empty models array is invalid in Codex 0.180 and silently restores the
// bundled list. A hidden entry yields an empty model/list (includeHidden=false).
export function emptyCodexCatalog() {
  const hidden = buildCodexCatalog({ relay: { name: 'Orca' }, models: [{ id: 'orca-unconfigured' }] });
  hidden.models[0].visibility = 'hide';
  return hidden;
}

export function buildCodexConfigToml(entries, catalogFile = '') {
  const list = Array.isArray(entries) ? entries : [];
  const primary = list.find((e) => e.isPrimary) || list[0];
  if (!primary) return '';
  const q = (v) => JSON.stringify(String(v ?? ''));
  const lines = [
    `# ${ORCA_RELAY_MARKER}: 由 Orca 控制台「多中转站」生成，primary=${String(primary.relay.id || '').replace(/[^A-Za-z0-9_-]/g, '-')} protocol=${String(primary.protocol || '').replace(/[^a-z-]/g, '')} providers=${list.length}`,
    `model = ${q(primary.modelId)}`,
    `model_provider = ${q(primary.providerId)}`,
    ...(catalogFile ? [`model_catalog_json = ${q(catalogFile)}`] : []),
    '',
  ];
  for (const e of list) {
    const wireApi = codexWireApiForProtocol(e.protocol);
    const envKey = e.isPrimary ? 'OPENAI_API_KEY' : e.apiKeyEnv;
    lines.push(`[model_providers.${e.providerId}]`);
    lines.push(`name = ${q(e.relay.name || (e.isPrimary ? 'Orca 中转站' : e.relay.id))}`);
    lines.push(`base_url = ${q(`${e.root}/v1`)}`);
    lines.push(`env_key = ${q(envKey)}`);
    lines.push(`wire_api = ${q(wireApi)}`);
    lines.push('');
  }
  return lines.join('\n');
}

export function buildOpencodeConfigObj(entries, agentId = 'opencode') {
  const list = Array.isArray(entries) ? entries : [];
  const primary = list.find((e) => e.isPrimary) || list[0];
  if (!primary) return null;
  const provider = {};
  for (const e of list) {
    const models = {};
    const label = name => agentId === 'opencode' ? relayLabel(e.relay, name) : name;
    for (const m of e.models) {
      const mObj = { name: label(m.name || m.id) };
      if (m.contextWindow || m.maxOutputTokens) {
        mObj.limit = {
          ...(m.contextWindow ? { context: Number(m.contextWindow) } : {}),
          ...(m.maxOutputTokens ? { output: Number(m.maxOutputTokens) } : {}),
        };
      }
      models[m.rawId || m.id] = mObj;
    }
    if (e.modelId && !models[e.modelId]) models[e.modelId] = { name: label(e.modelId) };
    provider[e.providerId] = {
      npm: opencodeNpmForProtocol(e.protocol),
      name: e.relay.name || (e.isPrimary ? 'Orca 中转站' : e.relay.id),
      options: {
        baseURL: `${e.root}/v1`,
        apiKey: `{env:${e.apiKeyEnv}}`,
      },
      models,
    };
  }
  return {
    $schema: 'https://opencode.ai/config.json',
    provider,
    model: `${primary.providerId}/${primary.modelId}`,
  };
}

function clearStandardProviderEnv(env) {
  for (const k of [
    'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL',
    'OPENAI_BASE_URL', 'OPENAI_API_BASE', 'OPENAI_API_KEY', 'OPENAI_MODEL',
    'GOOGLE_GEMINI_BASE_URL', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_MODEL',
    'CODEBUDDY_BASE_URL', 'CODEBUDDY_API_KEY', 'CODEBUDDY_AUTH_TOKEN', 'CODEBUDDY_MODEL',
  ]) delete env[k];
}

// Gemini CLI 使用原生 GOOGLE_GEMINI_BASE_URL / GEMINI_API_KEY / .gemini/settings.json。
export function buildGeminiRelayEnv(relay, baseEnv = {}, modelOverride = '') {
  const env = cleanStaleRelayEnv(baseEnv);
  clearStandardProviderEnv(env);
  const { root, modelId } = relayRootAndModel(relay, modelOverride);
  const normalizedModel = normalizeGeminiModelId(modelId) || modelId;
  if (root) env.GOOGLE_GEMINI_BASE_URL = root;
  if (relay?.apiKey) env.GEMINI_API_KEY = relay.apiKey;
  env.GEMINI_API_KEY_AUTH_MECHANISM = resolveEffectiveAuth(relay, PROTOCOL_GEMINI);
  if (normalizedModel) env.GEMINI_MODEL = normalizedModel;
  applyProxyEnv(env, relay?.proxy || '');
  return env;
}

// Gemini CLI 0.74.1 merges built-ins into modelDefinitions before building ACP options.
// Override visibility in the isolated relay home and restore only fields we still own.
const geminiDefaults = [
  'auto', 'gemini-3.1-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.1-pro-preview',
  'gemini-3-pro-preview', 'gemini-3-flash-preview', 'gemini-3.5-flash', 'gemini-3.8-flash',
  'gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemma-4-31b-it', 'gemma-4-26b-a4b-it',
];

function restoreGeminiModels(base, state) {
  for (const { section, key, original, managed } of state?.modelFields || []) {
    if (!['experimental', 'modelConfigs', 'model'].includes(section)) continue;
    if (JSON.stringify(base[section]?.[key]) !== JSON.stringify(managed)) continue;
    base[section] = { ...base[section] };
    if (original === undefined) delete base[section][key];
    else base[section][key] = original;
    if (!Object.keys(base[section]).length) delete base[section];
  }
}

export function applyGeminiSettingsConfig(existingObj, primary, state = {}) {
  const base = existingObj && typeof existingObj === 'object' && !Array.isArray(existingObj) ? { ...existingObj } : {};
  const security = base.security && typeof base.security === 'object' && !Array.isArray(base.security) ? { ...base.security } : {};
  const auth = security.auth && typeof security.auth === 'object' && !Array.isArray(security.auth) ? { ...security.auth } : {};
  if (primary) {
    restoreGeminiModels(base, state);
    state.modelFields = [];
    const set = (section, key, managed) => {
      state.modelFields.push({ section, key, original: base[section]?.[key], managed });
      base[section] = { ...base[section], [key]: managed };
    };
    const definitions = Object.fromEntries(geminiDefaults.map(id => [id, { isVisible: false }]));
    const resolutions = {};
    for (const m of primary.models) {
      const id = normalizeGeminiModelId(m.rawId || m.id);
      if (!id || Object.hasOwn(Object.prototype, id)) continue;
      definitions[id] = { tier: 'custom', isVisible: true, displayName: relayLabel(primary.relay, m.name === m.rawId ? id : m.name || id) };
      resolutions[id] = { default: id };
    }
    set('experimental', 'dynamicModelConfiguration', true);
    set('modelConfigs', 'modelDefinitions', definitions);
    set('modelConfigs', 'modelIdResolutions', resolutions);
    set('model', 'name', normalizeGeminiModelId(primary.modelId));
  }
  auth.selectedType = 'gemini-api-key';
  security.auth = auth;
  base.security = security;
  return base;
}

export function removeGeminiRelayConfig(existingObj, state = null) {
  if (!existingObj || typeof existingObj !== 'object' || Array.isArray(existingObj)) return null;
  const base = { ...existingObj };
  restoreGeminiModels(base, state);
  const hadSecurity = base.security && typeof base.security === 'object' && !Array.isArray(base.security);
  const security = hadSecurity ? { ...base.security } : null;
  const hadAuth = security && security.auth && typeof security.auth === 'object' && !Array.isArray(security.auth);
  const auth = hadAuth ? { ...security.auth } : null;
  if (auth && auth.selectedType === 'gemini-api-key') {
    if (state?.hadSelectedType) {
      auth.selectedType = state.originalSelectedType;
    } else {
      delete auth.selectedType;
    }
    if (Object.keys(auth).length) security.auth = auth;
    else delete security.auth;
    if (Object.keys(security).length) base.security = security;
    else delete base.security;
  }
  return Object.keys(base).length ? base : null;
}

// CodeBuddy 使用专属 CODEBUDDY_* 环境变量（OpenAI Chat Completions 兼容）。
export function buildCodebuddyRelayEnv(relay, baseEnv = {}, modelOverride = '') {
  const env = cleanStaleRelayEnv(baseEnv);
  clearStandardProviderEnv(env);
  const { root, modelId } = relayRootAndModel(relay, modelOverride);
  env.CODEBUDDY_BASE_URL = `${root}/v1`;
  if (relay?.apiKey) env.CODEBUDDY_API_KEY = relay.apiKey;
  if (modelId) env.CODEBUDDY_MODEL = modelId;
  applyProxyEnv(env, relay?.proxy || '');
  return env;
}

// Pi 使用 models.json + settings.json 配置自定义 Provider，环境仅保留代理。
export function buildPiRelayEnv(relay, baseEnv = {}) {
  const env = cleanStaleRelayEnv(baseEnv);
  clearStandardProviderEnv(env);
  applyProxyEnv(env, relay?.proxy || '');
  return env;
}

export function buildPiProviderConfig(relay, modelId = '', protocol = PROTOCOL_OPENAI_CHAT) {
  const { root, modelId: selected } = relayRootAndModel(relay, modelId);
  const useResponses = protocol === PROTOCOL_OPENAI_RESPONSES;
  const list = relayModelListForConfig(relay, selected);
  const seen = new Set();
  const models = [];
  for (const m of list) {
    const id = m.rawId || m.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const item = { id, name: m.name || id };
    if (m.contextWindow) item.contextWindow = Number(m.contextWindow) || undefined;
    if (m.maxOutputTokens) item.maxTokens = Number(m.maxOutputTokens) || undefined;
    models.push(item);
  }
  if (selected && !seen.has(selected)) models.unshift({ id: selected, name: selected });
  return {
    name: relay?.name || 'Orca 中转站',
    baseUrl: `${root}/v1`,
    api: useResponses ? 'openai-responses' : 'openai-completions',
    apiKey: relay?.apiKey || '',
    models,
  };
}

export function applyPiModelsConfig(existingObj, providerConfig) {
  const base = existingObj && typeof existingObj === 'object' && !Array.isArray(existingObj) ? { ...existingObj } : {};
  const providers = base.providers && typeof base.providers === 'object' && !Array.isArray(base.providers) ? { ...base.providers } : {};
  providers['orca-gateway'] = providerConfig;
  return {
    $schema: 'https://pi.dev/schemas/models.schema.json',
    ...base,
    providers,
  };
}

export function removePiRelayConfig(existingObj) {
  if (!existingObj || typeof existingObj !== 'object' || Array.isArray(existingObj)) return null;
  const providersObj = existingObj.providers && typeof existingObj.providers === 'object' && !Array.isArray(existingObj.providers)
    ? existingObj.providers : null;
  if (!providersObj || !Object.prototype.hasOwnProperty.call(providersObj, 'orca-gateway')) {
    return existingObj;
  }
  const base = { ...existingObj };
  const providers = { ...providersObj };
  delete providers['orca-gateway'];
  if (Object.keys(providers).length) base.providers = providers;
  else delete base.providers;
  if (Object.keys(base).filter((k) => k !== '$schema').length === 0) return null;
  return base;
}

export function applyPiSettingsConfig(existingObj, modelId) {
  const base = existingObj && typeof existingObj === 'object' && !Array.isArray(existingObj) ? { ...existingObj } : {};
  return { ...base, defaultProvider: 'orca-gateway', defaultModel: modelId };
}

export function removePiSettingsConfig(existingObj) {
  if (!existingObj || typeof existingObj !== 'object' || Array.isArray(existingObj)) return null;
  if (existingObj.defaultProvider !== 'orca-gateway') return existingObj;
  const base = { ...existingObj };
  delete base.defaultProvider;
  delete base.defaultModel;
  return Object.keys(base).length ? base : null;
}

export function parseRelayMetaFromText(text) {
  const s = String(text || '');
  const m = s.match(/orca-console-relay:[^\r\n]*?primary=([A-Za-z0-9_-]+)\s+protocol=([a-z-]+)\s+providers=(\d+)/);
  if (m) return { relayId: m[1], protocol: m[2], providersCount: parseInt(m[3], 10) || 1 };
  if (s.includes(ORCA_RELAY_MARKER)) return { relayId: '', protocol: '', providersCount: 1 };
  return null;
}

export function relayPublicView(relay, opts = {}) {
  const r = relay || {};
  return {
    id: r.id || '',
    name: r.name || r.id || '',
    configured: !!(r.baseUrl && r.apiKey),
    baseUrl: normalizeRelayBaseUrl(r.baseUrl),
    hasKey: !!r.apiKey,
    auth: r.auth || 'auto',
    resolvedAuth: r.resolvedAuth || null,
    proxy: maskProxyUrl(r.proxy || ''),
    protocol: r.protocol || 'auto',
    geminiDiscovery: r.geminiDiscovery || null,
    detectedProtocols: r.detectedProtocols || {},
    model: r.model || '',
    codexOverrides: r.codexOverrides || {},
    models: Array.isArray(r.models) ? r.models : [],
    isDefault: !!opts.isDefault,
    boundAgents: Array.isArray(opts.boundAgents) ? opts.boundAgents : [],
    createdAt: r.createdAt || '',
    updatedAt: r.updatedAt || '',
  };
}
