// 中转站多协议与多 Provider 配置生成、脱敏与模型解析纯函数模块。
import {
  PROTOCOL_OPENAI_RESPONSES,
  PROTOCOL_OPENAI_CHAT,
  PROTOCOL_ANTHROPIC_MESSAGES,
  resolveAgentProtocol,
} from './agents.mjs';

export const RELAY_PROXY_KEYS = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy',
  'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY',
];

export const RELAY_KEY_PREFIX = 'ORCA_RELAY_KEY_';
export const RELAY_KEY_ENV_RE = /^ORCA_RELAY_KEY_[A-Z0-9_]+$/;
export const ORCA_RELAY_MARKER = 'orca-console-relay';

export function stripV1Suffix(raw) {
  return String(raw || '').trim().replace(/\/+$/, '').replace(/\/v1$/, '');
}

export function isValidHttpUrl(raw) {
  try {
    const parsed = new URL(String(raw || '').trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function sameOriginUrl(a, b) {
  try {
    const ua = new URL(String(a || '').trim());
    const ub = new URL(String(b || '').trim());
    return ua.origin === ub.origin
      && ua.pathname.replace(/\/+$/, '').replace(/\/v1$/, '') === ub.pathname.replace(/\/+$/, '').replace(/\/v1$/, '');
  } catch {
    return false;
  }
}

export function redactSecrets(s) {
  return String(s)
    .replace(/Pairing URL:\s*\S+/g, 'Pairing URL: [已脱敏，见控制台页面]')
    .replace(/orca:\/\/pair\?\S+/g, 'orca://pair?[已脱敏]')
    .replace(/(Browser URL:\s*)\S+/g, '$1[已脱敏]')
    .replace(/((?:ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|OPENAI_API_KEY|ORCA_GATEWAY_API_KEY|ORCA_RELAY_KEY_[A-Z0-9_]+)\s*[=:]\s*)["']?[^\s"']+/gi, '$1[已脱敏]')
    .replace(/(Authorization:\s*Bearer\s+)\S+/gi, '$1[已脱敏]')
    .replace(/(x-api-key:\s*)\S+/gi, '$1[已脱敏]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, 'sk-[已脱敏]');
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

export function resolveEffectiveAuth(relay) {
  if (relay?.auth === 'bearer') return 'bearer';
  if (relay?.auth === 'x-api-key') return 'x-api-key';
  if (relay?.resolvedAuth === 'bearer') return 'bearer';
  return 'x-api-key';
}

export function authModeOrder(auth, protocol = 'auto') {
  if (auth === 'bearer') return ['bearer'];
  if (auth === 'x-api-key') return ['x-api-key'];
  if (protocol === PROTOCOL_ANTHROPIC_MESSAGES) return ['x-api-key', 'bearer'];
  return ['bearer', 'x-api-key'];
}

export function parseModelsResponse(data) {
  const rawList = Array.isArray(data)
    ? data
    : Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data?.models)
        ? data.models
        : [];
  const candidates = [];
  const shortIdCount = new Map();
  for (const m of rawList) {
    if (!m) continue;
    const rawId = String(typeof m === 'string' ? m : (m.id || m.model || m.name || '')).trim();
    if (!rawId) continue;
    const shortId = rawId.includes('/') ? rawId.slice(rawId.lastIndexOf('/') + 1) : rawId;
    if (!shortId) continue;
    shortIdCount.set(shortId, (shortIdCount.get(shortId) || 0) + 1);
    candidates.push({ m, rawId, shortId });
  }
  const seen = new Set();
  const models = [];
  for (const { m, rawId, shortId } of candidates) {
    // 若去除 group/ 前缀后发生重名冲突，保留 rawId 防止静默丢失模型
    const id = (shortIdCount.get(shortId) || 0) > 1 ? rawId : shortId;
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      rawId,
      name: String((typeof m === 'object' ? (m.display_name || m.name || m.displayName) : '') || id),
      contextWindow: Number(m?.context_length || m?.context_window || m?.max_input_tokens || 0) || null,
      maxOutputTokens: Number(m?.max_output_tokens || 0) || null,
    });
  }
  models.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return models;
}

export function classifyProbeResponse(protocol, res) {
  const checkedAt = new Date().toISOString();
  if (!res || !res.ok) {
    return {
      supported: false,
      status: 0,
      reason: String(res?.error || '网络请求失败').slice(0, 200),
      checkedAt,
    };
  }
  const status = Number(res.status) || 0;
  const body = String(res.body || '').trim();
  const brief = body.replace(/\s+/g, ' ').slice(0, 140);
  if (status >= 200 && status < 300) {
    return { supported: true, status, reason: `HTTP ${status} 正常`, checkedAt };
  }
  if (status === 404 || status === 405 || status === 501) {
    return { supported: false, status, reason: `HTTP ${status}（端点不存在或未实现）`, checkedAt };
  }
  if (status === 401 || status === 403) {
    return { supported: false, authError: true, status, reason: `HTTP ${status}（API Key 或认证方式不匹配）`, checkedAt };
  }
  if (status === 429) {
    return { supported: true, partial: true, status, reason: 'HTTP 429（端点存在，触发限流）', checkedAt };
  }
  if (status === 400 || status === 422) {
    if (/unknown endpoint|not found|unsupported api|no route|invalid url|does not support|unrecognized path/i.test(body)) {
      return { supported: false, status, reason: `HTTP ${status}：${brief || '端点不支持'}`, checkedAt };
    }
    return { supported: true, partial: true, status, reason: `HTTP ${status}（端点存在，校验提示：${brief || '参数错误'}）`, checkedAt };
  }
  return { supported: false, status, reason: `HTTP ${status}${brief ? `：${brief}` : ''}`, checkedAt };
}

function applyProxyEnv(env, proxy) {
  if (proxy) {
    for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) env[k] = proxy;
    env.NO_PROXY = 'localhost,127.0.0.1,::1';
    env.no_proxy = 'localhost,127.0.0.1,::1';
    env.NODE_USE_ENV_PROXY = '1';
  } else {
    for (const k of RELAY_PROXY_KEYS) delete env[k];
  }
}

export function cleanStaleRelayEnv(baseEnv = {}, activeKeySet = new Set()) {
  const env = { ...baseEnv };
  for (const k of Object.keys(env)) {
    if (isRelayCredentialKey(k) && !activeKeySet.has(k)) delete env[k];
  }
  return env;
}

export function buildClaudeRelayEnv(relay, baseEnv = {}, modelOverride = '') {
  const env = cleanStaleRelayEnv(baseEnv);
  const { root, info, claudeModelId } = relayRootAndModel(relay, modelOverride);
  const effectiveAuth = resolveEffectiveAuth(relay);
  env.ANTHROPIC_BASE_URL = root;
  if (relay.apiKey) {
    if (effectiveAuth === 'bearer') {
      env.ANTHROPIC_AUTH_TOKEN = relay.apiKey;
      delete env.ANTHROPIC_API_KEY;
    } else {
      env.ANTHROPIC_API_KEY = relay.apiKey;
      delete env.ANTHROPIC_AUTH_TOKEN;
    }
  }
  if (claudeModelId) {
    env.ANTHROPIC_MODEL = claudeModelId;
    env.ANTHROPIC_DEFAULT_OPUS_MODEL = claudeModelId;
    env.ANTHROPIC_DEFAULT_SONNET_MODEL = claudeModelId;
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = claudeModelId;
  }
  delete env.OPENAI_BASE_URL;
  delete env.OPENAI_API_BASE;
  delete env.OPENAI_API_KEY;
  delete env.OPENAI_MODEL;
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
  applyProxyEnv(env, relay.proxy);
  return env;
}

export function buildGenericRelayEnv(relay, baseEnv = {}, protocol = PROTOCOL_OPENAI_CHAT, modelOverride = '') {
  const env = cleanStaleRelayEnv(baseEnv);
  const { root, modelId } = relayRootAndModel(relay, modelOverride);
  const effectiveAuth = resolveEffectiveAuth(relay);
  delete env.CLAUDE_CODE_MAX_CONTEXT_TOKENS;
  delete env.CLAUDE_CODE_MAX_OUTPUT_TOKENS;

  if (protocol === PROTOCOL_ANTHROPIC_MESSAGES) {
    env.ANTHROPIC_BASE_URL = root;
    if (relay.apiKey) {
      if (effectiveAuth === 'bearer') {
        env.ANTHROPIC_AUTH_TOKEN = relay.apiKey;
        delete env.ANTHROPIC_API_KEY;
      } else {
        env.ANTHROPIC_API_KEY = relay.apiKey;
        delete env.ANTHROPIC_AUTH_TOKEN;
      }
    }
    if (modelId) env.ANTHROPIC_MODEL = modelId;
    delete env.OPENAI_BASE_URL;
    delete env.OPENAI_API_BASE;
    delete env.OPENAI_API_KEY;
    delete env.OPENAI_MODEL;
  } else {
    env.OPENAI_BASE_URL = `${root}/v1`;
    env.OPENAI_API_BASE = `${root}/v1`;
    if (relay.apiKey) env.OPENAI_API_KEY = relay.apiKey;
    if (modelId) env.OPENAI_MODEL = modelId;
    // 若用户未显式限制仅 OpenAI 协议（auto），同时清理遗留 Anthropic key 避免误导；仅按目标协议精准写入
    if (relay.protocol === PROTOCOL_OPENAI_CHAT || relay.protocol === PROTOCOL_OPENAI_RESPONSES) {
      delete env.ANTHROPIC_BASE_URL;
      delete env.ANTHROPIC_API_KEY;
      delete env.ANTHROPIC_AUTH_TOKEN;
      delete env.ANTHROPIC_MODEL;
    } else {
      env.ANTHROPIC_BASE_URL = root;
      if (relay.apiKey) {
        if (effectiveAuth === 'bearer') {
          env.ANTHROPIC_AUTH_TOKEN = relay.apiKey;
          delete env.ANTHROPIC_API_KEY;
        } else {
          env.ANTHROPIC_API_KEY = relay.apiKey;
          delete env.ANTHROPIC_AUTH_TOKEN;
        }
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
  const primaryRelay = list.find((r) => r.id === primaryRelayId) || list[0] || null;
  if (!primaryRelay) {
    return { primary: null, entries: [], skippedReason: '尚未配置可用中转站' };
  }
  const primaryCheck = resolveAgentProtocol(agent, primaryRelay, protocolOverride);
  if (!primaryCheck.ok) {
    return { primary: null, entries: [], skippedReason: primaryCheck.reason };
  }
  const primaryModel = relayRootAndModel(primaryRelay, modelOverride).modelId;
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
  for (const r of ordered) {
    const isPrimary = r.id === primaryRelay.id;
    const protoRes = isPrimary ? primaryCheck : resolveAgentProtocol(agent, r, '');
    if (!protoRes.ok) continue;
    const modelId = relayRootAndModel(r, isPrimary ? modelOverride : '').modelId;
    if (!modelId) continue;
    let providerId = relayProviderId(r.id, isPrimary);
    let apiKeyEnv = relayApiKeyEnv(r.id, isPrimary);
    if (!isPrimary && usedProviderIds.has(providerId)) {
      let n = 2;
      while (usedProviderIds.has(`${providerId}-${n}`)) n++;
      providerId = `${providerId}-${n}`;
      apiKeyEnv = `${apiKeyEnv}_${n}`;
    }
    usedProviderIds.add(providerId);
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
    `# ${ORCA_RELAY_MARKER}: 由 Orca 控制台「多中转站」生成，primary=${primary.relay.id} protocol=${primary.protocol} providers=${list.length}`,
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
      lines.push(`            name: ${q(m.name || m.id)}`);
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

export function buildCodexConfigToml(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const primary = list.find((e) => e.isPrimary) || list[0];
  if (!primary) return '';
  const q = (v) => JSON.stringify(String(v ?? ''));
  const lines = [
    `# ${ORCA_RELAY_MARKER}: 由 Orca 控制台「多中转站」生成，primary=${primary.relay.id} protocol=${primary.protocol} providers=${list.length}`,
    `model = ${q(primary.modelId)}`,
    `model_provider = ${q(primary.providerId)}`,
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

export function buildOpencodeConfigObj(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const primary = list.find((e) => e.isPrimary) || list[0];
  if (!primary) return null;
  const provider = {};
  for (const e of list) {
    const models = {};
    for (const m of e.models) {
      const mObj = { name: m.name || m.id };
      if (m.contextWindow || m.maxOutputTokens) {
        mObj.limit = {
          ...(m.contextWindow ? { context: Number(m.contextWindow) } : {}),
          ...(m.maxOutputTokens ? { output: Number(m.maxOutputTokens) } : {}),
        };
      }
      models[m.rawId || m.id] = mObj;
    }
    if (!models[e.modelId]) models[e.modelId] = { name: e.modelId };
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
    baseUrl: r.baseUrl || '',
    hasKey: !!r.apiKey,
    auth: r.auth || 'auto',
    resolvedAuth: r.resolvedAuth || null,
    proxy: r.proxy || '',
    protocol: r.protocol || 'auto',
    detectedProtocols: r.detectedProtocols || {},
    model: r.model || '',
    models: Array.isArray(r.models) ? r.models : [],
    isDefault: !!opts.isDefault,
    boundAgents: Array.isArray(opts.boundAgents) ? opts.boundAgents : [],
    createdAt: r.createdAt || '',
    updatedAt: r.updatedAt || '',
  };
}
