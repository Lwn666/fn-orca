// Orca 1.4.327 本地 Unix Socket JSON-RPC 客户端与连接器纯函数校验（零依赖）。
// 安全：authToken / code_verifier / access_token / refresh_token / client_secret 绝不写入日志或报错；
// 同一客户端维持单条本地连接，确保 CallerOwnedSignInFlows 归属一致。
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { redactSecrets } from './relay.mjs';

const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const GOOGLE_CLIENT_FILE_MAX_BYTES = 64 * 1024;
const CONNECTOR_SOURCES = ['github', 'linear', 'slack'];
const CONNECTOR_CODE_RE = /^[A-Za-z0-9_-]{43}$/;
const CONNECTOR_LINK_TOKEN_RE = /^[A-Za-z0-9_-]{1,512}$/;
const GOOGLE_CLIENT_ID_RE = /^[\w.-]+\.apps\.googleusercontent\.com$/;
const MCP_SERVER_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

export class OrcaRpcError extends Error {
  constructor(message, code = 'rpc_error', details = null) {
    super(message);
    this.name = 'OrcaRpcError';
    this.code = code;
    if (details !== null) this.details = details;
  }
}

export function redactRpcText(raw, authToken = '', redactFn = redactSecrets) {
  let text = String(raw ?? '');
  if (authToken && text.includes(authToken)) {
    text = text.split(authToken).join('[REDACTED_TOKEN]');
  }
  text = text.replace(/"(authToken|codeVerifier|code_verifier|accessToken|access_token|refreshToken|refresh_token|clientSecret|client_secret|idToken|id_token|sealedLogin)"\s*:\s*"[^"]*"/gi, '"$1":"[REDACTED]"');
  return redactFn(text).slice(0, 400);
}

export function readRuntimeMeta(profileDir) {
  if (!profileDir) return null;
  const metaPath = path.join(profileDir, 'orca-runtime.json');
  let raw;
  try {
    raw = fs.readFileSync(metaPath, 'utf8');
  } catch {
    return null;
  }
  let meta;
  try {
    meta = JSON.parse(raw);
  } catch {
    return null;
  }
  const sock = Array.isArray(meta?.transports)
    ? meta.transports.find((t) => t && t.kind === 'unix' && typeof t.endpoint === 'string')?.endpoint
    : '';
  const authToken = typeof meta?.authToken === 'string' ? meta.authToken : '';
  if (!sock || !authToken) return null;
  const resolvedProfile = path.resolve(profileDir);
  if (path.dirname(path.resolve(sock)) !== resolvedProfile) return null;
  try {
    if (!fs.lstatSync(sock).isSocket()) return null;
  } catch {
    return null;
  }
  return { socketPath: sock, authToken };
}

export function hasCapability(capabilities, name) {
  return Array.isArray(capabilities) && capabilities.includes(name);
}

export function createOrcaRpcClient(profileDir, opts = {}) {
  const connectFn = opts.connect || net.connect;
  const readMetaFn = opts.readMeta || (() => readRuntimeMeta(profileDir));
  const redactFn = opts.redact || redactSecrets;
  const defaultTimeoutMs = Number.isFinite(opts.defaultTimeoutMs) ? opts.defaultTimeoutMs : 8000;
  const statusTtlMs = Number.isFinite(opts.statusTtlMs) ? opts.statusTtlMs : 5000;

  let conn = null;
  let meta = null;
  let buf = '';
  let disposed = false;
  const pending = new Map();
  let statusCache = { at: 0, value: null };

  function resetConnection(reason = 'Orca 服务端连接已断开') {
    const token = meta?.authToken || '';
    const oldConn = conn;
    conn = null;
    buf = '';
    statusCache = { at: 0, value: null };
    if (oldConn) {
      try { oldConn.destroy(); } catch {}
    }
    const safeMsg = redactRpcText(reason, token, redactFn);
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new OrcaRpcError(safeMsg, 'disconnected'));
      pending.delete(id);
    }
  }

  function ensureConnection() {
    if (disposed) {
      throw new OrcaRpcError('控制台正在关闭，无法连接 Orca 服务端', 'disposed');
    }
    const latest = readMetaFn();
    if (!latest) {
      if (conn) resetConnection('Orca 服务端未运行或尚未就绪');
      throw new OrcaRpcError('未检测到运行中的 Orca 服务端（orca-runtime.json 不可用）', 'unavailable');
    }
    if (conn && meta && meta.socketPath === latest.socketPath && meta.authToken === latest.authToken && !conn.destroyed) {
      return { conn, meta };
    }
    if (conn) resetConnection('Orca 服务端已重启，旧连接已重置');
    meta = latest;
    const socket = connectFn(latest.socketPath);
    conn = socket;
    buf = '';
    socket.setEncoding?.('utf8');
    socket.on('data', (chunk) => {
      if (conn !== socket) return;
      buf += String(chunk);
      if (buf.length > MAX_FRAME_BYTES) {
        resetConnection('Orca 服务端响应过大，已断开重连');
        return;
      }
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        const id = msg?.id;
        if (!id || !pending.has(id)) continue;
        const entry = pending.get(id);
        pending.delete(id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const errCode = typeof msg.error?.code === 'string' ? msg.error.code : 'rpc_error';
          const errMsg = redactRpcText(msg.error?.message || msg.error || 'Orca 服务请求失败', meta?.authToken, redactFn);
          entry.reject(new OrcaRpcError(errMsg, errCode));
        } else {
          entry.resolve(msg.result);
        }
      }
    });
    socket.on('error', (err) => {
      if (conn !== socket) return;
      resetConnection(`连接 Orca 服务端失败：${err?.message || err}`);
    });
    socket.on('close', () => {
      if (conn !== socket) return;
      resetConnection('Orca 服务端连接已关闭');
    });
    return { conn: socket, meta };
  }

  function call(method, params = null, options = {}) {
    return new Promise((resolve, reject) => {
      let active;
      try {
        active = ensureConnection();
      } catch (e) {
        return reject(e);
      }
      const id = randomUUID();
      const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : defaultTimeoutMs;
      const timer = setTimeout(() => {
        if (!pending.has(id)) return;
        pending.delete(id);
        reject(new OrcaRpcError(`Orca 服务请求超时`, 'timeout'));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      try {
        const frame = JSON.stringify({ id, authToken: active.meta.authToken, method, params }) + '\n';
        active.conn.write(frame);
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new OrcaRpcError(redactRpcText(`发送 Orca 服务请求失败：${e?.message || e}`, active.meta.authToken, redactFn), 'write_error'));
      }
    });
  }

  async function probe(force = false) {
    if (!force && statusCache.value && Date.now() - statusCache.at < statusTtlMs) {
      return statusCache.value;
    }
    try {
      const res = await call('status.get', null, { timeoutMs: 3000 });
      const value = {
        available: true,
        capabilities: Array.isArray(res?.capabilities) ? res.capabilities : [],
        version: typeof res?.appVersion === 'string' ? res.appVersion : (typeof res?.version === 'string' ? res.version : ''),
        error: '',
      };
      statusCache = { at: Date.now(), value };
      return value;
    } catch (e) {
      const value = {
        available: false,
        capabilities: [],
        version: '',
        error: redactRpcText(e?.message || 'Orca 服务不可用', meta?.authToken, redactFn),
      };
      statusCache = { at: Date.now(), value };
      return value;
    }
  }

  function invalidateStatus() {
    statusCache = { at: 0, value: null };
  }

  function dispose() {
    disposed = true;
    resetConnection('控制台正在关闭');
  }

  return {
    call,
    probe,
    invalidateStatus,
    isAvailable: () => Boolean(readMetaFn()),
    dispose,
  };
}

// ---------- 连接器纯函数校验与脱敏 ----------

export function isValidConnectorSource(source) {
  return CONNECTOR_SOURCES.includes(source);
}

export function isValidMcpServerId(id) {
  return typeof id === 'string' && MCP_SERVER_ID_RE.test(id);
}

// Orca 1.4.327 clientLoopback. Parse locally, never request the pasted URL.
export function parseConnectorCallback(raw, { port, nonce }) {
  const invalid = { ok: false, nonDestructive: true, msg: '请从这次授权的浏览器地址栏复制完整的本机回调地址，保留问号后的全部内容。' };
  const input = String(raw ?? '').trim();
  if (input.length > 1024 || CTRL_CHAR_RE.test(input)) return invalid;
  let url;
  try { url = new URL(input); } catch { return invalid; }
  if (![`http://127.0.0.1:${port}`, `http://localhost:${port}`].includes(url.origin)
      || url.username || url.password || url.hash || url.pathname !== '/connector/done') return invalid;
  const nonces = url.searchParams.getAll('n');
  const results = url.searchParams.getAll('r');
  if (nonces.length !== 1 || nonces[0] !== nonce || results.length !== 1 || !CONNECTOR_CODE_RE.test(results[0])) return invalid;
  return { ok: true, result: results[0] };
}

// 纯本地解析：接受 43 位一次性兑换码或 orca://<source>/link?t=<token> 深链，绝不 fetch。
export function parseConnectorRedeemInput(raw, expectedSource) {
  const cleaned = String(raw ?? '').replace(/[\r\n]+/g, '').trim();
  if (!cleaned) {
    return { ok: false, nonDestructive: true, msg: '请粘贴授权完成后显示的兑换码或 orca:// 链接' };
  }
  if (cleaned.length > 1024 || CTRL_CHAR_RE.test(cleaned)) {
    return { ok: false, nonDestructive: true, msg: '兑换码格式不正确，请重新复制' };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)) {
    let u;
    try {
      u = new URL(cleaned);
    } catch {
      return { ok: false, nonDestructive: true, msg: '无法解析粘贴的链接，请粘贴完整的 orca:// 链接或 43 位兑换码' };
    }
    if (u.protocol !== 'orca:' || !/^\/link\/?$/.test(u.pathname)) {
      return { ok: false, nonDestructive: true, msg: '该链接不是 Orca 连接器回调链接（应为 orca://<平台>/link?t=...）' };
    }
    if (expectedSource && u.host !== expectedSource) {
      return { ok: false, nonDestructive: true, msg: `该链接属于 ${u.host}，与当前正在绑定的 ${expectedSource} 不匹配` };
    }
    const tokens = u.searchParams.getAll('t');
    if (tokens.length !== 1 || !CONNECTOR_LINK_TOKEN_RE.test(tokens[0])) {
      return { ok: false, nonDestructive: true, msg: '链接中缺少唯一的 t 兑换参数，请重新复制' };
    }
    if (!CONNECTOR_CODE_RE.test(tokens[0])) {
      return { ok: false, nonDestructive: true, msg: '兑换码长度或字符不符合 Orca 要求（应为 43 位 URL 安全字符），请重新复制' };
    }
    return { ok: true, result: tokens[0], fromDeepLink: true, msg: '' };
  }
  if (!CONNECTOR_CODE_RE.test(cleaned)) {
    return { ok: false, nonDestructive: true, msg: '兑换码应为 43 位字母/数字/-/_ 字符，或粘贴完整的 orca:// 链接' };
  }
  return { ok: true, result: cleaned, fromDeepLink: false, msg: '' };
}

// 预检 Google Cloud Desktop App OAuth Client JSON（installed）；绝不在错误消息中回显 secret。
export function validateGoogleDesktopClientJson(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, msg: '请上传或粘贴 Google Cloud Desktop App OAuth Client JSON 文件内容' };
  }
  const text = raw.trim();
  if (!text) return { ok: false, msg: 'Client JSON 不能为空' };
  if (Buffer.byteLength(text, 'utf8') > GOOGLE_CLIENT_FILE_MAX_BYTES) {
    return { ok: false, msg: 'Client JSON 文件过大（上限 64KB）' };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, msg: 'Client JSON 不是合法的 JSON 文件' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, msg: 'Client JSON 格式不正确' };
  }
  if (parsed.web && !parsed.installed) {
    return { ok: false, msg: '检测到 Web application 类型客户端；Orca 1.4.327 仅支持 Desktop app（installed）类型 OAuth Client JSON' };
  }
  const inst = parsed.installed;
  if (!inst || typeof inst !== 'object' || Array.isArray(inst)) {
    return { ok: false, msg: '缺少 installed 字段，请从 Google Cloud Console 下载 Desktop app 类型 OAuth 客户端 JSON' };
  }
  const clientId = String(inst.client_id ?? '').trim();
  const clientSecret = String(inst.client_secret ?? '').trim();
  if (!GOOGLE_CLIENT_ID_RE.test(clientId)) {
    return { ok: false, msg: 'installed.client_id 格式不正确（应以 .apps.googleusercontent.com 结尾）' };
  }
  if (!clientSecret || clientSecret.length > 512) {
    return { ok: false, msg: '缺少有效的 installed.client_secret，请重新下载完整的 Desktop app JSON' };
  }
  return { ok: true, file: text, clientId, projectId: typeof inst.project_id === 'string' ? inst.project_id.trim().slice(0, 256) : '' };
}

// 纯本地提取 MCP OAuth 回调 query（支持粘贴完整回调 URL 或裸 ?code=...&state=...）；绝不 fetch。
export function extractMcpCallbackQuery(raw, expectedRedirectUri = '') {
  const cleaned = String(raw ?? '').replace(/[\r\n]+/g, '').trim();
  if (!cleaned) {
    return { ok: false, nonDestructive: true, msg: '请粘贴授权完成后浏览器地址栏的完整回调地址或 query 参数' };
  }
  if (cleaned.length > 8192 || CTRL_CHAR_RE.test(cleaned) || /\s/.test(cleaned)) {
    return { ok: false, nonDestructive: true, msg: '回调内容格式不正确，请重新复制' };
  }
  let params;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(cleaned)) {
    let u;
    try {
      u = new URL(cleaned);
    } catch {
      return { ok: false, nonDestructive: true, msg: '无法解析回调 URL，请粘贴完整地址栏内容' };
    }
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.hash) {
      return { ok: false, nonDestructive: true, msg: '回调 URL 协议或结构不合法，请重新复制' };
    }
    if (expectedRedirectUri) {
      try {
        const exp = new URL(expectedRedirectUri);
        if (u.protocol !== exp.protocol || u.host !== exp.host || u.pathname !== exp.pathname) {
          return { ok: false, nonDestructive: true, msg: '回调地址与当前授权会话不匹配，请确认复制的是本次跳转的地址' };
        }
      } catch {}
    }
    params = u.searchParams;
  } else {
    const q = cleaned.startsWith('?') ? cleaned.slice(1) : cleaned;
    if (!q.includes('=')) {
      return { ok: false, nonDestructive: true, msg: '请粘贴完整的回调 URL 或包含 code=/error= 的查询参数' };
    }
    params = new URLSearchParams(q);
  }
  const seen = new Set();
  for (const k of params.keys()) {
    if (seen.has(k)) {
      return { ok: false, nonDestructive: true, msg: '回调参数包含重复字段，已拒绝（请重新复制）' };
    }
    seen.add(k);
  }
  const hasCode = Boolean(params.get('code'));
  const hasError = Boolean(params.get('error'));
  if ((hasCode && hasError) || (!hasCode && !hasError)) {
    return { ok: false, nonDestructive: true, msg: '回调参数必须包含唯一的 code 或 error，请重新复制' };
  }
  if (!params.get('state')) {
    return { ok: false, nonDestructive: true, msg: '回调参数缺少 state，请粘贴完整地址栏 URL' };
  }
  return { ok: true, query: params.toString(), hasError, error: hasError ? String(params.get('error')).slice(0, 64) : '', msg: '' };
}

export function sanitizeMcpServerPublicView(srv) {
  if (!srv || typeof srv !== 'object') return null;
  let endpointOrigin = '';
  let transport = typeof srv.transport === 'string' ? srv.transport : (typeof srv.kind === 'string' ? srv.kind : '');
  const rawUrl = typeof srv.url === 'string' ? srv.url : (typeof srv.serverUrl === 'string' ? srv.serverUrl : '');
  if (rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        endpointOrigin = u.origin;
        if (!transport) transport = 'http';
      }
    } catch {}
  }
  const signIn = srv.signIn && typeof srv.signIn === 'object'
    ? {
        state: typeof srv.signIn.state === 'string' ? srv.signIn.state : 'unknown',
        limited: srv.signIn.limited === true,
        unreadable: srv.signIn.unreadable === true,
        problem: typeof srv.signIn.problem === 'string' ? srv.signIn.problem : '',
      }
    : null;
  return {
    id: typeof srv.id === 'string' ? srv.id : '',
    name: typeof srv.name === 'string' ? srv.name : '',
    transport: transport || 'unknown',
    endpointOrigin,
    hasOAuth: Boolean(signIn) || transport === 'http' || transport === 'streamable-http' || transport === 'sse',
    signIn,
    sourcePluginKey: typeof srv.sourcePluginKey === 'string' ? srv.sourcePluginKey : '',
  };
}

export function mapMcpSignInError(code, fallbackMsg = '') {
  const raw = `${code || ''} ${fallbackMsg || ''}`;
  if (code === 'no-keyring' || /no[-_ ]?keyring|keychain|secret[-_ ]?service/i.test(raw)) {
    return {
      code: 'no-keyring',
      degraded: true,
      msg: '当前无桌面环境没有系统密钥环（keyring），Orca 无法密封保存 MCP OAuth 令牌。可改用环境变量 / Bearer Header 凭据配置该 MCP 服务，或在带桌面的 Orca 客户端完成授权。',
    };
  }
  if (code === 'unsupported') return { code, degraded: false, msg: '该 MCP 服务暂不支持 Orca OAuth 登录（可能仅支持 API Key / Header 认证）' };
  if (code === 'unavailable') return { code, degraded: false, msg: '无法连接该 MCP 服务的 OAuth 端点（请检查网络/代理或地址是否为私网）' };
  if (code === 'expired') return { code, degraded: false, msg: '授权已过期，请重新发起' };
  if (code === 'cancelled') return { code, degraded: false, msg: '已取消授权' };
  if (code === 'denied') return { code, degraded: false, msg: '授权被拒绝' };
  if (code === 'issuer-mismatch') return { code, degraded: false, msg: 'OAuth 签发者校验未通过（issuer mismatch），已拒绝' };
  if (code === 'refused') return { code, degraded: false, msg: '授权服务器拒绝了本次换取令牌请求' };
  if (code === 'superseded') return { code, degraded: false, msg: '本次授权已被新的登录请求替代' };
  return { code: code || 'rpc_error', degraded: false, msg: fallbackMsg || 'MCP OAuth 登录失败' };
}

export function mapConnectorErrorMessage(source, code, fallbackMsg = '') {
  const raw = `${code || ''} ${fallbackMsg || ''}`;
  if (/Sharing with teammates is not on/i.test(raw)) {
    return '当前 Orca 账号尚未开启团队共享（Team Sharing），暂无法在控制台发起 Slack 连接器绑定；可在桌面端开启后再试。';
  }
  if (/Run this from a bot/i.test(raw)) {
    return '此操作需要指定 Bot 对话上下文（无法从全局控制台无上下文调用），请在 Orca 客户端对应 Bot 对话中发起。';
  }
  if (/not signed in|sign in to orca/i.test(raw)) {
    return '请先登录上方 Orca Cloud 账号后再连接此服务。';
  }
  if (code === 'expired') return '连接会话或兑换码已过期（有效期 10 分钟），请重新发起。';
  if (code === 'wrong_account') return '该兑换码不属于当前 Orca Cloud 账号。';
  if (code === 'not_a_member') return '当前账号不是目标工作区的正式成员（不支持访客/停用账号）。';
  return `连接 ${source} 失败，请检查 Orca 服务与网络后重试。`;
}

// ---------- Phase 3：Claude / Codex / OpenCode 多托管账号（accounts.* RPC） ----------

const MANAGED_ACCOUNT_AGENTS = ['claude', 'codex', 'opencode'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HOST_SIGNIN_ALLOWED_HOSTS = Object.freeze({
  claude: Object.freeze(['claude.ai', 'claude.com']),
  codex: Object.freeze(['auth.openai.com']),
});

export function isManagedAccountAgent(agent) {
  return MANAGED_ACCOUNT_AGENTS.includes(agent);
}

export function isValidManagedAccountId(agent, id) {
  if (typeof id !== 'string') return false;
  const val = id.trim();
  if (!val || val.length > 512 || CTRL_CHAR_RE.test(val)) return false;
  if (agent === 'opencode') return UUID_RE.test(val);
  return true;
}

export function validateHostAccountSignInCode(raw) {
  const cleaned = String(raw ?? '').replace(/[\r\n]+/g, '').trim();
  if (!cleaned) {
    return { ok: false, code: '', nonDestructive: true, msg: '请先粘贴浏览器显示的授权码' };
  }
  if (cleaned.length > 4096 || /[\s\x00-\x1f\x7f]/.test(cleaned)) {
    return { ok: false, code: '', nonDestructive: true, msg: '授权码不应包含空格、换行或控制字符，请重新复制' };
  }
  return { ok: true, code: cleaned, nonDestructive: true, msg: '' };
}

function safeTimestamp(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function safeShortString(v, max = 160) {
  return typeof v === 'string' ? redactRpcText(v, '', redactSecrets).slice(0, max) : '';
}

// 严格白名单脱敏：绝不透出 managedAuthPath / managedHomePath / home / claudeUser / chatgptUser / token。
export function sanitizeManagedAccountsSnapshot(agent, raw) {
  if (!raw || typeof raw !== 'object') {
    return { activeAccountId: null, accounts: [], ...(agent === 'codex' ? { systemDefault: null } : {}) };
  }
  const activeAccountId = typeof raw.activeAccountId === 'string' && raw.activeAccountId.trim()
    ? raw.activeAccountId.trim()
    : null;
  const list = Array.isArray(raw.accounts) ? raw.accounts : [];
  if (agent === 'claude') {
    const accounts = list
      .filter((a) => a && typeof a === 'object' && typeof a.id === 'string' && a.id.trim())
      .map((a) => ({
        id: a.id.trim(),
        email: safeShortString(a.email, 160),
        displayName: safeShortString(a.displayName, 120),
        authMethod: a.authMethod === 'subscription-oauth' ? 'subscription-oauth' : 'unknown',
        organizationName: safeShortString(a.organizationName, 160),
        needsSignIn: a.needsSignIn === true,
        runsOnSystemDefault: a.runsOnSystemDefault === true,
        mismatchedLogin: Boolean(a.mismatchedLogin && typeof a.mismatchedLogin === 'object'),
        managedAuthRuntime: a.managedAuthRuntime === 'wsl' ? 'wsl' : 'host',
        wslDistro: a.managedAuthRuntime === 'wsl' ? safeShortString(a.wslDistro, 80) : '',
        createdAt: safeTimestamp(a.createdAt),
        lastAuthenticatedAt: safeTimestamp(a.lastAuthenticatedAt),
      }));
    return { activeAccountId, accounts };
  }
  if (agent === 'codex') {
    const accounts = list
      .filter((a) => a && typeof a === 'object' && typeof a.id === 'string' && a.id.trim())
      .map((a) => ({
        id: a.id.trim(),
        email: safeShortString(a.email, 160),
        displayName: safeShortString(a.displayName, 120),
        workspaceLabel: safeShortString(a.workspaceLabel, 120),
        managedHomeRuntime: a.managedHomeRuntime === 'wsl' ? 'wsl' : 'host',
        wslDistro: a.managedHomeRuntime === 'wsl' ? safeShortString(a.wslDistro, 80) : '',
        createdAt: safeTimestamp(a.createdAt),
        lastAuthenticatedAt: safeTimestamp(a.lastAuthenticatedAt),
      }));
    const sd = raw.systemDefault && typeof raw.systemDefault === 'object'
      ? {
          hasAuth: raw.systemDefault.hasAuth === true,
          authKind: ['oauth', 'api-key', 'none'].includes(raw.systemDefault.authKind) ? raw.systemDefault.authKind : 'none',
          email: safeShortString(raw.systemDefault.email, 160),
          workspaceLabel: safeShortString(raw.systemDefault.workspaceLabel, 120),
        }
      : null;
    return { activeAccountId, accounts, systemDefault: sd };
  }
  const accounts = list
    .filter((a) => a && typeof a === 'object' && typeof a.id === 'string' && a.id.trim())
    .map((a) => ({
      id: a.id.trim(),
      label: safeShortString(a.label, 120),
      integrations: Array.isArray(a.integrations)
        ? a.integrations.filter((x) => typeof x === 'string').slice(0, 16).map((x) => safeShortString(x, 64))
        : [],
      createdAt: safeTimestamp(a.createdAt),
      signedOutAt: safeTimestamp(a.signedOutAt),
    }));
  return { activeAccountId, accounts };
}

function sanitizeHostSignInUrl(provider, rawUrl) {
  const allowed = HOST_SIGNIN_ALLOWED_HOSTS[provider];
  if (!allowed || typeof rawUrl !== 'string') return '';
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'https:' || u.username || u.password) return '';
    if (u.port && u.port !== '443') return '';
    return allowed.includes(u.hostname.toLowerCase()) ? u.href : '';
  } catch {
    return '';
  }
}

export function sanitizeHostSignInStatus(raw, fallbackProvider = '') {
  if (!raw || typeof raw !== 'object') return null;
  const provider = raw.provider === 'claude' || raw.provider === 'codex'
    ? raw.provider
    : (fallbackProvider === 'claude' || fallbackProvider === 'codex' ? fallbackProvider : '');
  const phase = ['starting', 'waiting', 'verifying', 'signedIn', 'failed', 'cancelled'].includes(raw.phase)
    ? raw.phase
    : 'starting';
  const prompt = raw.prompt && typeof raw.prompt === 'object'
    ? {
        url: sanitizeHostSignInUrl(provider, raw.prompt.url),
        userCode: typeof raw.prompt.userCode === 'string' && raw.prompt.userCode.trim()
          ? raw.prompt.userCode.trim().slice(0, 64)
          : '',
        needsCode: raw.prompt.needsCode === true,
      }
    : null;
  return {
    flowId: typeof raw.flowId === 'string' ? raw.flowId.slice(0, 64) : '',
    provider,
    revision: Number.isFinite(raw.revision) ? raw.revision : 0,
    phase,
    prompt,
    errorCode: typeof raw.errorCode === 'string' ? raw.errorCode.slice(0, 64) : '',
    error: typeof raw.error === 'string' ? mapHostSignInError(raw.errorCode, redactRpcText(raw.error, '', redactSecrets)) : '',
  };
}

export function mapHostSignInError(code, fallbackMsg = '') {
  const raw = `${code || ''} ${fallbackMsg || ''}`;
  if (code === 'ownerSilent' || /stopped answering/i.test(raw)) {
    return '发起本次登录的会话已断开或超时，请重新点击新增托管账号。';
  }
  if (code === 'superseded' || /account change on this host stopped/i.test(raw)) {
    return '服务端其他账号操作中断了本次登录，请重新发起。';
  }
  if (code === 'noPrompt' || /didn't show a sign-in link/i.test(raw)) {
    return '服务端登录命令在 1 分钟内未输出授权链接，请检查代理/CLI 安装后重试。';
  }
  if (/Another account sign-in is already running/i.test(raw)) {
    return '当前服务端已有另一个账号登录正在进行，请先完成或取消它。';
  }
  if (/not available on Windows hosts/i.test(raw)) {
    return '当前宿主系统暂不支持远程新增托管账号。';
  }
  if (/Cannot add accounts on this host/i.test(raw) || /cannot add accounts/i.test(raw)) {
    return '当前用户无权新增托管账号。';
  }
  return fallbackMsg || '托管账号登录失败';
}
