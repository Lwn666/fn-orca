/* Orca 控制台通用授权 UX 适配层（零依赖，绝不将凭据/授权码/state 写入 localStorage） */
(function initOrcaAuthUx(globalScope) {
  'use strict';

  const TRAILING_URL_PUNCT_RE = /[).,;>"'\]]+$/g;
  const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
  const MAX_PASTE_LEN = 4096;

  const AUTH_LOGIN_HOSTS = Object.freeze({
    orca: Object.freeze(['login.onorca.dev']),
    gh: Object.freeze(['github.com']),
    claude: Object.freeze([
      'claude.ai',
      'claude.com',
      'console.anthropic.com',
      'platform.claude.com',
    ]),
    codex: Object.freeze(['auth.openai.com']),
    google: Object.freeze(['accounts.google.com']),
    gemini: Object.freeze(['accounts.google.com']),
  });

  function stripTrailingUrlPunctuation(raw) {
    return String(raw ?? '').trim().replace(TRAILING_URL_PUNCT_RE, '');
  }

  function sanitizeHttpsOrigin(raw) {
    const cleaned = stripTrailingUrlPunctuation(raw);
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

  function normalizeAllowedOrigins(allowedOrigins) {
    if (!Array.isArray(allowedOrigins) || !allowedOrigins.length) return [];
    const out = [];
    for (const raw of allowedOrigins) {
      const origin = sanitizeHttpsOrigin(raw);
      if (origin && !out.includes(origin)) out.push(origin);
    }
    return out;
  }

  function sanitizeAuthUrl(raw, options = null) {
    const opts = Array.isArray(options) ? { allowedHosts: options } : (options || {});
    const cleaned = stripTrailingUrlPunctuation(raw);
    if (!cleaned) return '';
    try {
      const u = new URL(cleaned);
      if (u.protocol !== 'https:' || u.username || u.password) return '';
      if (u.port && u.port !== '443') return '';
      const hasHostList = Array.isArray(opts.allowedHosts);
      const hasOriginList = Array.isArray(opts.allowedOrigins);
      if (hasHostList || hasOriginList) {
        const host = u.hostname.toLowerCase();
        const hostOk = hasHostList && hostMatchesAllowlist(host, opts.allowedHosts);
        const origins = hasOriginList ? normalizeAllowedOrigins(opts.allowedOrigins) : [];
        const originOk = origins.includes(u.origin);
        if (!hostOk && !originOk) return '';
      }
      return u.href;
    } catch {
      return '';
    }
  }

  function resolveUrlCheckOptions(urlOpts) {
    if (!urlOpts) return {};
    if (Array.isArray(urlOpts)) return { allowedHosts: urlOpts };
    if (typeof urlOpts === 'string') return { allowedHosts: AUTH_LOGIN_HOSTS[urlOpts] || [] };
    return urlOpts;
  }

  async function openAuthUrl(rawUrl, options = {}) {
    const safeUrl = sanitizeAuthUrl(rawUrl, resolveUrlCheckOptions(options.allowedHosts !== undefined || options.allowedOrigins !== undefined ? options : options.provider));
    if (!safeUrl) {
      return { ok: false, method: 'blocked', url: '', msg: '登录链接不合法或不在白名单内，已拦截' };
    }
    const win = options.win !== undefined ? options.win : globalScope.window;
    let sdk = null;
    if (typeof options.getSdk === 'function') {
      try {
        sdk = await options.getSdk();
      } catch {
        sdk = null;
      }
    }
    if (sdk && sdk.isWeb === false && typeof sdk.openURL === 'function') {
      try {
        await sdk.openURL(safeUrl);
        return { ok: true, method: 'system-browser', url: safeUrl, msg: '已在系统浏览器打开登录页' };
      } catch {
        // 宿主桥失败时继续尝试标准新窗口降级，并保留复制链接兜底
      }
    }
    if (win && typeof win.open === 'function') {
      try {
        const popup = win.open(safeUrl, '_blank', 'noopener,noreferrer');
        if (popup) return { ok: true, method: 'window-open', url: safeUrl, msg: '' };
        return { ok: false, method: 'popup-blocked', url: safeUrl, msg: '浏览器拦截了新窗口，请复制链接后在浏览器打开' };
      } catch {
        return { ok: false, method: 'popup-blocked', url: safeUrl, msg: '无法打开新窗口，请复制链接后在浏览器打开' };
      }
    }
    return { ok: false, method: 'manual', url: safeUrl, msg: '请复制链接后在系统浏览器打开' };
  }

  async function copyAuthText(text, options = {}) {
    const value = String(text ?? '');
    if (!value) return { ok: false, method: 'failed' };
    const nav = options.nav !== undefined ? options.nav : globalScope.navigator;
    const doc = options.doc !== undefined ? options.doc : globalScope.document;
    const container = options.container || doc?.body;
    if (nav?.clipboard && typeof nav.clipboard.writeText === 'function') {
      try {
        await nav.clipboard.writeText(value);
        return { ok: true, method: 'clipboard' };
      } catch {}
    }
    if (doc && typeof doc.createElement === 'function' && typeof doc.execCommand === 'function' && container && typeof container.appendChild === 'function') {
      const ta = doc.createElement('textarea');
      try {
        ta.value = value;
        if (ta.style) {
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          ta.style.left = '-9999px';
        }
        if (typeof ta.setAttribute === 'function') ta.setAttribute('readonly', 'readonly');
        container.appendChild(ta);
        if (typeof ta.select === 'function') ta.select();
        if (typeof ta.setSelectionRange === 'function') ta.setSelectionRange(0, value.length);
        const ok = !!doc.execCommand('copy');
        return { ok, method: ok ? 'execCommand' : 'failed' };
      } catch {
        return { ok: false, method: 'failed' };
      } finally {
        if (typeof ta.remove === 'function') ta.remove();
      }
    }
    return { ok: false, method: 'failed' };
  }

  async function readClipboardText(options = {}) {
    const nav = options.nav !== undefined ? options.nav : globalScope.navigator;
    if (!nav?.clipboard || typeof nav.clipboard.readText !== 'function') {
      return {
        ok: false,
        method: 'unsupported',
        value: '',
        msg: '当前环境不支持一键读取剪贴板（HTTP 非安全上下文或浏览器限制），请长按/按 Ctrl+V 手动粘贴',
      };
    }
    try {
      const text = await nav.clipboard.readText();
      return { ok: true, method: 'clipboard', value: String(text ?? ''), msg: '' };
    } catch {
      return {
        ok: false,
        method: 'denied',
        value: '',
        msg: '未能读取剪贴板（可能未授权），请长按/按 Ctrl+V 手动粘贴',
      };
    }
  }

  function extractFromUrlIfPresent(text, extractParams = ['code', 't']) {
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return { extracted: false, value: text };
    let u;
    try {
      u = new URL(text);
    } catch {
      return { extracted: false, value: text };
    }
    if (!['https:', 'http:', 'orca:'].includes(u.protocol)) {
      return { extracted: false, value: text };
    }
    for (const key of extractParams) {
      const all = u.searchParams.getAll(key);
      if (all.length === 1 && all[0]) {
        return { extracted: true, param: key, value: all[0].trim() };
      }
      if (all.length > 1) {
        return { extracted: false, error: '链接包含重复的授权参数，请重新复制', value: '' };
      }
    }
    return { extracted: false, value: text };
  }

  function cleanPasteCode(raw, options = {}) {
    const trimmed = String(raw ?? '').replace(/[\r\n]+/g, '').trim();
    if (!trimmed) {
      return { ok: false, value: '', extracted: false, nonDestructive: true, msg: '请先粘贴浏览器显示的授权码' };
    }
    if (trimmed.length > MAX_PASTE_LEN) {
      return { ok: false, value: '', extracted: false, nonDestructive: true, msg: '授权码过长，请检查是否误粘贴了整段内容' };
    }
    if (CTRL_CHAR_RE.test(trimmed)) {
      return { ok: false, value: '', extracted: false, nonDestructive: true, msg: '授权码包含非法控制字符，请重新复制' };
    }
    const extractParams = Array.isArray(options.extractParams) ? options.extractParams : ['code', 't'];
    const maybe = extractParams.length ? extractFromUrlIfPresent(trimmed, extractParams) : { extracted: false, value: trimmed };
    if (maybe.error) {
      return { ok: false, value: '', extracted: false, nonDestructive: true, msg: maybe.error };
    }
    const value = maybe.value;
    if (!value) {
      return { ok: false, value: '', extracted: false, nonDestructive: true, msg: '未在粘贴内容中找到有效授权码' };
    }
    if (value.length > MAX_PASTE_LEN || CTRL_CHAR_RE.test(value)) {
      return { ok: false, value: '', extracted: false, nonDestructive: true, msg: '提取的授权码格式不正确，请重新复制' };
    }
    return { ok: true, value, extracted: !!maybe.extracted, param: maybe.param || '', nonDestructive: false, msg: '' };
  }

  function constantTimeEquals(a, b) {
    const sa = String(a ?? '');
    const sb = String(b ?? '');
    let diff = sa.length ^ sb.length;
    const len = Math.max(sa.length, sb.length);
    for (let i = 0; i < len; i++) {
      diff |= (sa.charCodeAt(i) || 0) ^ (sb.charCodeAt(i) || 0);
    }
    return diff === 0;
  }

  function hasSingleQueryParams(params) {
    const seen = new Set();
    for (const key of params.keys()) {
      if (seen.has(key)) return false;
      seen.add(key);
    }
    return true;
  }

  // 纯本地 URL 解析校验，绝不 fetch 用户粘贴的任意地址。
  // 错误输入统一标记 nonDestructive: true，供调用方保留当前活跃登录流程允许重试。
  function validatePasteCallbackUrl(raw, options = {}) {
    const cleaned = String(raw ?? '').replace(/[\r\n]+/g, '').trim();
    if (!cleaned) {
      return { ok: false, kind: 'empty', nonDestructive: true, msg: '请粘贴授权完成后浏览器地址栏的完整回调地址' };
    }
    if (cleaned.length > MAX_PASTE_LEN || CTRL_CHAR_RE.test(cleaned) || /\s/.test(cleaned)) {
      return { ok: false, kind: 'invalid-format', nonDestructive: true, msg: '回调地址格式不正确，请粘贴完整的 http:// 或 https:// 地址' };
    }
    let parsed;
    try {
      parsed = new URL(cleaned);
    } catch {
      return { ok: false, kind: 'invalid-format', nonDestructive: true, msg: '无法解析回调地址，请粘贴浏览器地址栏的完整 URL' };
    }
    const allowedProtocols = Array.isArray(options.allowedProtocols) && options.allowedProtocols.length
      ? options.allowedProtocols
      : ['http:', 'https:'];
    if (!allowedProtocols.includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
      return { ok: false, kind: 'invalid-url', nonDestructive: true, msg: '回调地址协议或结构不符合要求，请重新复制' };
    }
    if (options.expectedRedirectUri) {
      let expected;
      try {
        expected = new URL(options.expectedRedirectUri);
      } catch {
        return { ok: false, kind: 'config-error', nonDestructive: true, msg: '预期回调地址配置无效，请重新发起登录' };
      }
      if (
        parsed.protocol !== expected.protocol ||
        parsed.host !== expected.host ||
        parsed.pathname !== expected.pathname
      ) {
        return { ok: false, kind: 'mismatch', nonDestructive: true, msg: '该地址与当前发起的登录回调不匹配，请确认复制的是本次授权后的地址' };
      }
    }
    if (!hasSingleQueryParams(parsed.searchParams)) {
      return { ok: false, kind: 'duplicate-param', nonDestructive: true, msg: '回调地址包含重复参数，已拒绝（请重新复制）' };
    }
    const expectedState = typeof options.expectedState === 'string' ? options.expectedState : '';
    const requireState = options.requireState !== undefined ? !!options.requireState : Boolean(expectedState);
    const state = parsed.searchParams.get('state') || '';
    if (requireState && !state) {
      return { ok: false, kind: 'missing-state', nonDestructive: true, msg: '回调地址缺少 state 参数，请粘贴完整地址栏 URL' };
    }
    if (expectedState && !constantTimeEquals(state, expectedState)) {
      return { ok: false, kind: 'state-mismatch', nonDestructive: true, msg: 'state 校验未通过，该回调不属于本次登录，请重新复制或重新发起' };
    }
    const oauthErr = parsed.searchParams.get('error') || '';
    const code = parsed.searchParams.get('code') || '';
    if (oauthErr && code) {
      return { ok: false, kind: 'ambiguous', nonDestructive: true, msg: '回调地址同时包含 code 与 error，已拒绝' };
    }
    if (oauthErr) {
      const safeErr = oauthErr.slice(0, 64);
      const errMsg = safeErr === 'access_denied'
        ? '授权已取消或被拒绝'
        : `授权服务拒绝了本次请求（${safeErr}）`;
      return { ok: false, kind: 'oauth-error', error: safeErr, state, query: parsed.search, nonDestructive: false, msg: errMsg };
    }
    if (!code) {
      return { ok: false, kind: 'missing-code', nonDestructive: true, msg: '回调地址缺少授权码（code），请粘贴完整地址栏 URL' };
    }
    return { ok: true, code, state, query: parsed.search, msg: '' };
  }

  function formatAuthCountdown(expiresAt, nowMs = Date.now()) {
    if (!expiresAt) return { expired: false, remainingSec: null, text: '' };
    const ts = typeof expiresAt === 'number' ? expiresAt : Date.parse(String(expiresAt));
    if (!Number.isFinite(ts)) return { expired: false, remainingSec: null, text: '' };
    const remainingSec = Math.max(0, Math.ceil((ts - nowMs) / 1000));
    if (remainingSec <= 0) {
      return { expired: true, remainingSec: 0, text: '链接或验证码已过期，请重新发起' };
    }
    const mins = Math.floor(remainingSec / 60);
    const secs = remainingSec % 60;
    const text = mins > 0
      ? `剩余 ${mins} 分 ${String(secs).padStart(2, '0')} 秒有效`
      : `剩余 ${secs} 秒有效`;
    return { expired: false, remainingSec, text };
  }

  // 通用授权面板控制器：支持 device / approve / paste-code / paste-url。
  // 严禁把任何 code / token / code_verifier / state 写入 localStorage 或 sessionStorage。
  function createAuthPanelController(config = {}) {
    const mode = config.mode || 'device';
    const els = config.elements || {};
    const doc = config.doc !== undefined ? config.doc : globalScope.document;
    const setTimer = config.setInterval || globalScope.setInterval;
    const clearTimer = config.clearInterval || globalScope.clearInterval;
    const nowFn = config.now || (() => Date.now());
    let countdownTimer = null;
    let state = {
      running: false,
      url: '',
      code: '',
      expiresAt: null,
      expectedRedirectUri: '',
      expectedState: '',
      allowedHosts: config.allowedHosts || null,
      allowedOrigins: config.allowedOrigins || null,
    };

    function stopCountdown() {
      if (countdownTimer !== null && typeof clearTimer === 'function') {
        clearTimer(countdownTimer);
      }
      countdownTimer = null;
    }

    function updateCountdown() {
      if (!els.countdown) return;
      if (!state.running || !state.expiresAt) {
        els.countdown.textContent = '';
        els.countdown.hidden = true;
        stopCountdown();
        return;
      }
      const info = formatAuthCountdown(state.expiresAt, nowFn());
      els.countdown.textContent = info.text;
      els.countdown.hidden = !info.text;
      if (info.expired) stopCountdown();
    }

    function setMessage(text, tone = '') {
      if (!els.message) return;
      els.message.textContent = text || '';
      if (els.message.dataset) els.message.dataset.tone = tone;
    }

    function sync(next = {}) {
      state = { ...state, ...next };
      const safeUrl = state.running && state.url
        ? sanitizeAuthUrl(state.url, {
            ...(Array.isArray(state.allowedHosts) ? { allowedHosts: state.allowedHosts } : {}),
            ...(Array.isArray(state.allowedOrigins) ? { allowedOrigins: state.allowedOrigins } : {}),
          })
        : '';
      if (els.link) {
        if (safeUrl) {
          els.link.href = safeUrl;
          els.link.hidden = false;
          if (typeof els.link.removeAttribute === 'function') els.link.removeAttribute('aria-disabled');
          if (typeof els.link.setAttribute === 'function') {
            els.link.setAttribute('target', '_blank');
            els.link.setAttribute('rel', 'noopener noreferrer');
          }
        } else {
          if (typeof els.link.removeAttribute === 'function') els.link.removeAttribute('href');
          if (typeof els.link.setAttribute === 'function') els.link.setAttribute('aria-disabled', 'true');
          els.link.hidden = true;
        }
      }
      if (els.urlText) {
        els.urlText.textContent = safeUrl || (state.running && state.url ? '（登录链接不合法，已拦截）' : '');
      }
      if (els.codeText && (mode === 'device' || mode === 'approve')) {
        els.codeText.textContent = state.code || '—';
      }
      stopCountdown();
      updateCountdown();
      if (state.running && state.expiresAt && typeof setTimer === 'function') {
        countdownTimer = setTimer(updateCountdown, 1000);
      }
      return { safeUrl, mode };
    }

    async function handleOpen() {
      const res = await openAuthUrl(state.url, {
        getSdk: config.getSdk,
        win: config.win,
        allowedHosts: state.allowedHosts,
        allowedOrigins: state.allowedOrigins,
      });
      if (!res.ok && res.msg) setMessage(res.msg, 'err');
      return res;
    }

    async function submitPaste(rawInput) {
      if (mode === 'paste-code') {
        const cleaned = cleanPasteCode(rawInput);
        if (!cleaned.ok) {
          // 非破坏性错误：保留 state.running 与输入能力，不销毁活跃 flow
          setMessage(cleaned.msg, 'err');
          return cleaned;
        }
        if (typeof config.onSubmitCode === 'function') {
          await config.onSubmitCode(cleaned.value);
        }
        return cleaned;
      }
      if (mode === 'paste-url') {
        const checked = validatePasteCallbackUrl(rawInput, {
          expectedRedirectUri: state.expectedRedirectUri,
          expectedState: state.expectedState,
          allowedProtocols: config.allowedProtocols,
          requireState: config.requireState,
        });
        if (!checked.ok) {
          setMessage(checked.msg, 'err');
          return checked;
        }
        if (typeof config.onSubmitUrl === 'function') {
          await config.onSubmitUrl(checked);
        }
        return checked;
      }
      return { ok: false, nonDestructive: true, msg: '当前授权模式不支持粘贴提交' };
    }

    const onVisibility = () => {
      if (doc && !doc.hidden && state.running && typeof config.onRefresh === 'function') {
        config.onRefresh();
      }
    };
    if (doc && typeof doc.addEventListener === 'function' && typeof config.onRefresh === 'function') {
      doc.addEventListener('visibilitychange', onVisibility);
    }

    function dispose() {
      stopCountdown();
      if (doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('visibilitychange', onVisibility);
      }
    }

    return {
      mode,
      sync,
      handleOpen,
      submitPaste,
      setMessage,
      updateCountdown,
      getState: () => ({ ...state }),
      dispose,
    };
  }

  globalScope.OrcaAuthUx = Object.freeze({
    AUTH_LOGIN_HOSTS,
    stripTrailingUrlPunctuation,
    sanitizeHttpsOrigin,
    sanitizeAuthUrl,
    openAuthUrl,
    copyAuthText,
    readClipboardText,
    cleanPasteCode,
    validatePasteCallbackUrl,
    formatAuthCountdown,
    createAuthPanelController,
  });
})(typeof globalThis !== 'undefined' ? globalThis : window);
