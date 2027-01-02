/* Orca 控制台前端（零构建，原生 JS） */
(() => {
  const rawBase = document.documentElement.dataset.base || '';
  const BASE = rawBase && rawBase !== '__BASE__'
    ? rawBase
    : (location.pathname.startsWith('/app/orca-console') ? '/app/orca-console' : '');
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const shQuote = (s) => "'" + String(s ?? '').replace(/'/g, "'\\''") + "'";
  const ENV_MASK = '••••••••';
  const TAB_ORDER = Array.from($('tabs').querySelectorAll('[data-tab]'), b => b.dataset.tab);
  const HASH_ALIAS = { overview: 'workbench', help: 'agents', settings: 'system', access: 'system' };

  let toastTimer = null;
  function toast(msg, ms = 2600) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), ms);
  }

  const AGENT_SCOPED_BTN_IDS = new Set([
    'btnAgentInstall',
    'btnAgentUpdate',
    'btnAgentUninstall',
    'btnGrokCleanup',
    'btnAgentCancelInstall',
    'drawerApplyTemplateBtn',
    'drawerTestBtn',
    'drawerTestModelBtn',
    'drawerToggleBtn',
    'drawerSaveBtn',
    'btnNativeLogin',
    'btnNativeCancelLogin',
    'btnNativeLogout',
    'btnNativeSubmitCode',
  ]);
  const AGENT_STATIC_BTN_LABELS = {
    drawerSaveBtn: '保存配置',
    drawerTestBtn: '测试运行',
    drawerTestModelBtn: '模型测试',
  };
  const NATIVE_STATIC_BTN_LABELS = {
    btnNativeCancelLogin: '取消登录',
    btnNativeLogout: '退出原生账号',
    btnNativeSubmitCode: '提交授权码',
  };
  const busyByBtn = new WeakMap(); // btn -> Map(scopeKey -> { token, agentId, busyText })
  let busyTokenSeq = 0;

  function isAgentScopedBtn(btn) {
    return !!(btn && btn.id !== 'btnAgentRecheck' && (AGENT_SCOPED_BTN_IDS.has(btn.id) || btn.closest?.('#agentDetail')));
  }

  function isBtnBusyForAgent(btn, agentId = activeAgentId) {
    if (!btn) return false;
    const map = busyByBtn.get(btn);
    if (map && map.size > 0) {
      return map.has('__global__') || (agentId ? map.has(agentId) : false);
    }
    if (map && map.size === 0) return false;
    return btn.dataset.busy === '1' && (!btn.dataset.busyAgent || btn.dataset.busyAgent === agentId);
  }

  function getBusyEntryForAgent(btn, agentId = activeAgentId) {
    if (!btn) return null;
    const map = busyByBtn.get(btn);
    if (!map || map.size === 0) return null;
    return map.get('__global__') || (agentId ? map.get(agentId) : null) || null;
  }

  function syncBtnBusyAttrs(btn, agentId = activeAgentId) {
    if (!btn) return;
    const map = busyByBtn.get(btn);
    if (!map) return;
    const entry = getBusyEntryForAgent(btn, agentId);
    if (entry) {
      btn.dataset.busy = '1';
      if (entry.agentId) btn.dataset.busyAgent = entry.agentId;
      else delete btn.dataset.busyAgent;
      btn.setAttribute('aria-busy', 'true');
    } else {
      delete btn.dataset.busy;
      delete btn.dataset.busyAgent;
      btn.setAttribute('aria-busy', 'false');
    }
  }

  async function withBusy(btn, fn, busyText) {
    if (!btn) return;
    const agentScoped = !!(activeAgentId && isAgentScopedBtn(btn));
    const ownerAgent = agentScoped ? activeAgentId : '';
    const scopeKey = ownerAgent || '__global__';
    if (isBtnBusyForAgent(btn, ownerAgent)) return;
    let map = busyByBtn.get(btn);
    if (!map) {
      map = new Map();
      busyByBtn.set(btn, map);
    }
    const token = ++busyTokenSeq;
    const prevDisabled = btn.disabled;
    const prevText = btn.textContent;
    map.set(scopeKey, { token, agentId: ownerAgent, busyText: busyText || '' });
    syncBtnBusyAttrs(btn, activeAgentId);
    btn.disabled = true;
    if (busyText) btn.textContent = busyText;
    try {
      return await fn();
    } finally {
      const cur = map.get(scopeKey);
      if (cur && cur.token === token) map.delete(scopeKey);
      if (btn.isConnected) {
        syncBtnBusyAttrs(btn, activeAgentId);
        const managedByControls = AGENT_SCOPED_BTN_IDS.has(btn.id) || btn.id === 'btnAgentRecheck';
        if (managedByControls) {
          updateAgentControls();
        } else if (!isBtnBusyForAgent(btn, activeAgentId)) {
          btn.disabled = prevDisabled;
          if (busyText) btn.textContent = prevText;
        }
        if (document.activeElement === document.body && btn.closest?.('.drawer.show, #agentDetail')) btn.focus({ preventScroll: true });
      }
    }
  }

  let authState = { authed: false, gateway: false, needsPassword: false };
  let statusData = null;
  let cloudAuthData = null;
  let ghAuthData = null;
  let ghPollTimer = null;
  let agentsData = null;
  let agentListFilter = 'installable'; // 'managed' | 'installable' | 'unsupported' | 'all'
  let agentFilterInitialized = false;
  let installPollTimer = null;
  let installLogOpenFor = null;
  let installLogSeq = 0;
  const installTaskCache = new Map(); // agentId -> latest task object (with logs)
  let settingsData = null;
  let settingsLoadFailed = false;
  const AuthUx = window.OrcaAuthUx || null;
  let cachedTrimSdk = null;
  let trimSdkPromise = null;
  function loadTrimSdk() {
    if (!authState.gateway || !BASE) return Promise.resolve(null);
    if (cachedTrimSdk) return Promise.resolve(cachedTrimSdk);
    if (trimSdkPromise) return trimSdkPromise;
    trimSdkPromise = import(BASE + '/trim-sdk.js')
      .then(async (mod) => {
        const TrimApp = mod?.default || mod?.TrimApp;
        if (typeof TrimApp !== 'function') return null;
        const sdk = new TrimApp();
        try {
          await Promise.race([sdk.ready(), new Promise((_, reject) => setTimeout(reject, 3000))]);
        } catch {}
        cachedTrimSdk = sdk;
        return sdk;
      })
      .catch(() => null);
    return trimSdkPromise;
  }
  function wireAuthLink(el, getUrl, getUrlOpts, showErr) {
    if (!el || el.dataset?.authWired === '1') return;
    if (el.dataset) el.dataset.authWired = '1';
    el.addEventListener('click', (e) => {
      const raw = getUrl();
      const opts = typeof getUrlOpts === 'function' ? getUrlOpts() : (getUrlOpts || {});
      const safe = AuthUx ? AuthUx.sanitizeAuthUrl(raw, opts) : safeHttpsUrl(raw, opts.allowedHosts, opts.allowedOrigins);
      if (!safe) {
        e.preventDefault?.();
        if (typeof showErr === 'function') showErr('登录链接不合法或不在白名单内，已拦截');
        else toast('登录链接不合法或不在白名单内，已拦截', 3500);
        return;
      }
      // 飞牛 App WebView 内优先用官方 openURL 唤起系统浏览器，规避 Google/GitHub 等 WebView 拦截。
      if (cachedTrimSdk && cachedTrimSdk.isWeb === false && typeof cachedTrimSdk.openURL === 'function') {
        e.preventDefault?.();
        Promise.resolve(cachedTrimSdk.openURL(safe)).catch(() => {
          toast('未能拉起系统浏览器，请复制链接后手动打开', 3500);
        });
      }
    });
  }
  // CLI 输出的登录链接只允许 https（可选主机/origin 白名单），防 javascript: 等协议在控制台源执行
  function safeHttpsUrl(raw, allowedHosts = null, allowedOrigins = null) {
    if (AuthUx) {
      return AuthUx.sanitizeAuthUrl(raw, {
        ...(Array.isArray(allowedHosts) ? { allowedHosts } : {}),
        ...(Array.isArray(allowedOrigins) ? { allowedOrigins } : {}),
      });
    }
    try {
      const cleaned = String(raw || '').trim().replace(/[).,;>"'\]]+$/g, '');
      const u = new URL(cleaned);
      if (u.protocol !== 'https:' || u.username || u.password) return '';
      if (u.port && u.port !== '443') return '';
      const hasHosts = Array.isArray(allowedHosts);
      const hasOrigins = Array.isArray(allowedOrigins);
      if (hasHosts || hasOrigins) {
        const hostOk = hasHosts && allowedHosts.includes(u.hostname.toLowerCase());
        const originOk = hasOrigins && allowedOrigins.includes(u.origin);
        if (!hostOk && !originOk) return '';
      }
      return u.href;
    } catch { return ''; }
  }
  let activeTab = 'agents';
  let activeAgentId = null;
  // 草稿只保存在本页内存中，不将环境变量写入浏览器存储。
  const agentDrafts = new Map();
  const cliFields = ['drawerEnv'];
  const dirtySettings = new Set();
  const smallScreen = window.matchMedia('(max-width: 760px)');
  const bindingFields = ['drawerRelaySelect', 'drawerProtocolSelect', 'drawerModelOverride'];
  const modeFields = ['drawerAuthMode'];
  const NATIVE_LOGIN_AGENTS = new Set(['claude', 'codex']);
  const nativeAuthCache = new Map(); // agentId -> status + login state
  const nativeAuthSeq = new Map();
  const nativePasteHints = new Map(); // agentId -> { text, tone } 仅保留非破坏性粘贴提示，防止后台轮询覆盖
  let nativeAuthPollTimer = null;
  let nativeAuthPollAgent = null;
  const MANAGED_ACCOUNT_AGENTS = new Set(['claude', 'codex', 'opencode']);
  const managedAccountsCache = new Map();
  const managedAccountsSeq = new Map();
  const managedPasteHints = new Map();
  let managedPollTimer = null;
  let managedPollAgent = null;
  let geminiHelperLastUrl = '';
  let geminiHelperLastValue = '';
  let geminiAuthCache = null;
  let relayDirty = false;
  let relayModelsCache = [];
  let relayFetchGeneration = 0;
  let relayPreviewId = null;
  let relayConnectionEdited = false;
  let relaySaving = false;
  let relayDetectedCache = {};
  let relayResolvedAuthCache = null;
  let editingRelayId = null;
  let relaysState = { defaultRelayId: '', relays: [] };
  let logSource = 'orca';
  const drawerOpeners = new Map();
  const agentMessages = new Map();
  const seq = { status: 0, agents: 0, relays: 0, settings: 0, logs: 0 };

  // Keep the original buttons and handlers across responsive layout changes.
  const wideNav = matchMedia('(min-width: 1080px)');
  const navActions = { relays: $('btnOpenRelayDrawer') };
  const homes = new Map(Object.values(navActions).map(button => [button, button.parentNode]));
  function syncNavAction() {
    const action = authState.authed && wideNav.matches && navActions[activeTab];
    $('navAction').hidden = !action;
    for (const [button, home] of homes) {
      const target = action === button ? $('navAction') : home;
      if (button.parentNode === target) continue;
      const focused = document.activeElement === button;
      target.appendChild(button);
      if (focused) button.focus({ preventScroll: true });
    }
  }
  // On phones the list and the editor never share a screen.
  function syncSaveAction() {
    $('drawerSaveBtn').classList.toggle('primary', smallScreen.matches);
  }
  syncSaveAction();
  for (const [query, listener] of [[wideNav, syncNavAction], [smallScreen, syncSaveAction]]) {
    if (query.addEventListener) query.addEventListener('change', listener);
    else query.addListener(listener);
  }
  const bar = document.querySelector('.topbar');
  function updateBarContrast() {
    bar.classList.toggle('over-content', window.scrollY > 0);
    bar.classList.toggle('scrolled', window.scrollY > window.innerHeight);
  }
  window.addEventListener('scroll', updateBarContrast, { passive: true });
  window.addEventListener('resize', updateBarContrast);
  updateBarContrast();

  function updateConsoleAuthButtons() {
    const showTcp = !!authState.authed && !authState.gateway;
    bar.classList.toggle('tcp', showTcp);
    for (const id of ['btnConsoleLogout', 'btnLogoutAll']) {
      const el = $(id);
      if (el) el.style.display = showTcp ? '' : 'none';
    }
    $('tabs').hidden = !authState.authed;
    syncNavAction();
    document.querySelector('main').hidden = !authState.authed;
    const modeBadge = $('entryModeBadge');
    if (modeBadge) {
      modeBadge.textContent = authState.gateway ? '统一网关模式' : 'TCP 直连模式';
      modeBadge.className = 'badge ' + (authState.gateway ? 'ok' : 'warn');
    }
  }

  function showLogin(show, hint) {
    const overlay = $('loginOverlay');
    const wasOpen = overlay.classList.contains('show');
    overlay.classList.toggle('show', show);
    syncDialogs();
    if (hint) $('loginHint').textContent = hint;
    if (show && !wasOpen) {
      hidePairLinks(true);
      $('loginError').classList.remove('show');
      setTimeout(() => { ($('loginForm').hidden ? $('loginTitle') : $('loginPassword')).focus(); }, 0);
    }
  }

  const CONSOLE_HEADER = { 'X-Orca-Console': '1' };
  // 目录选择只更新草稿，保存时以最后看到的主机值做并发检查。
  let workspaceCurrent, workspaceDefault, workspaceBusy = false;
  async function workspaceRequest(action, path = $('workspacePath').value, picked) {
    if (workspaceBusy) return;
    const writing = action === 'save' || action === 'reset';
    const target = action === 'reset' ? workspaceDefault : path;
    if (writing && !workspaceCurrent) return toast('请先刷新当前目录');
    if (writing && !window.confirm('将新工作区根目录设为 ' + target + ' 并重启 Orca 服务？手机会短暂断开。')) return;
    const message = $('workspaceMessage');
    const list = $('workspaceFolders');
    workspaceBusy = true;
    const controls = $('workspaceCard').querySelectorAll('button,input');
    controls.forEach(el => { el.disabled = true; });
    message.textContent = writing ? '正在应用并验证，请稍候…' : '正在读取…';
    try {
      const data = await api('/api/workspace', { method: 'POST', silent: true, body: { action, path, expected: workspaceCurrent } });
      message.textContent = '';
      list.replaceChildren();
      list.hidden = action !== 'browse';
      if (action === 'browse') {
        function add(label, click) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.textContent = label;
          btn.onclick = click;
          list.append(btn);
        }
        if (path) {
          list.append(document.createTextNode(path));
          add('选择此文件夹', () => {
            $('workspacePath').value = path;
            list.hidden = true;
            message.textContent = '已选择，检测读写后可保存。';
          });
          add('↑ 上一级', () => workspaceRequest('browse', data.parent));
        }
        for (const entry of data.entries) add('› ' + (path ? entry.slice(path.length + 1) : entry), () => workspaceRequest('browse', entry));
        if (Array.isArray(picked) && picked.length === 1 && data.entries.includes(picked[0])) {
          $('workspacePath').value = picked[0];
          list.hidden = true;
          message.textContent = '已核对共享授权，检测读写后可保存。';
        } else if (picked) message.textContent = '请从已授权目录中选择。若未显示，请刷新授权，隐藏目录不可用。';
        if (data.warning) message.textContent = data.warning;
        if (data.truncated) message.textContent = '仅显示前 200 个文件夹，可直接输入完整路径。';
        list.scrollTop = 0;
      } else if (action === 'check') {
        message.textContent = '可读写 · ' + path;
      } else {
        workspaceCurrent = data.current;
        workspaceDefault = data.defaultRoot;
        $('workspaceCurrent').textContent = data.current;
        $('workspacePath').value = data.current;
        if (writing) message.textContent = '已验证生效，请在 Orca 手机端新建工作区。';
      }
    } catch (e) {
      message.textContent = e.message;
      if (action === 'browse') { list.replaceChildren(); list.hidden = true; }
      if (writing || action === 'read') {
        workspaceCurrent = null;
        $('workspaceCurrent').textContent = '请刷新确认';
      }
    } finally {
      controls.forEach(el => { el.disabled = false; });
      workspaceBusy = false;
    }
  }
  for (const op of ['Browse', 'Read', 'Check', 'Save', 'Reset']) {
    $('workspace' + op).onclick = () => workspaceRequest(op.toLowerCase(), op === 'Browse' ? '' : undefined);
  }

  async function api(path, opts = {}) {
    const init = { method: opts.method || 'GET', headers: { ...CONSOLE_HEADER }, credentials: 'same-origin' };
    if (opts.signal) init.signal = opts.signal;
    if (opts.noRedirect) init.redirect = 'error';
    if (opts.replaceRevision) init.headers['X-Orca-Replace-Workspace'] = opts.replaceRevision;
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    let r;
    try {
      r = await fetch(BASE + path, init);
    } catch (err) {
      if (!opts.silent) toast('网络请求失败，请检查控制台连接', 3500);
      throw err;
    }
    let data = {};
    try { data = await r.json(); } catch {}
    if (r.status === 401) {
      const wasAuthed = authState.authed;
      authState.authed = false;
      updateConsoleAuthButtons();
      showLogin(true, data.msg || '请先登录');
      if (wasAuthed && !opts.silent) toast('登录已过期，请重新登录', 3000);
      throw Object.assign(new Error(data.msg || '未登录'), { status: 401 });
    }
    if (r.status === 403) {
      if (!opts.silent) toast(data.msg || '需要管理员身份', 3500);
      throw Object.assign(new Error(data.msg || 'forbidden'), { status: 403 });
    }
    if (!r.ok) {
      if (!opts.silent) toast(data.msg || `请求失败（${r.status}）`, 3500);
      throw Object.assign(new Error(data.msg || `HTTP ${r.status}`), { status: r.status, code: data.code });
    }
    return data;
  }

  // ---------- 抽屉通用控制 ----------
  function openDrawer(el, opener, focusEl) {
    if (!el) return;
    clearTimeout(toastTimer);
    $('toast').classList.remove('show');
    drawerOpeners.set(el.id, opener || document.activeElement);
    el.classList.add('show');
    el.querySelector('.drawer-body').scrollTop = 0;
    syncDialogs();
    focusEl?.focus();
  }
  function closeDrawer(el, force = false) {
    if (!el || !el.classList.contains('show')) return;
    if (el.id === 'relayDrawer') {
      if (!force && relaySaving) return;
      if (!force && relayDirty && !confirm('中转站有未保存的修改，确定关闭吗？')) return;
      relayDirty = false;
      relayFetchGeneration++;
      relayPreviewId = null;
      $('tplKey').value = '';
      $('tplProxy').value = '';
    }
    el.classList.remove('show');
    syncDialogs();
    const opener = drawerOpeners.get(el.id);
    drawerOpeners.delete(el.id);
    const replacement = opener && Array.from(document.querySelectorAll('[data-relay-act]'))
      .find(btn => btn.dataset.relayId === opener.dataset.relayId && btn.dataset.relayAct === opener.dataset.relayAct);
    (opener?.isConnected ? opener : replacement || $('tabbtn-' + activeTab)).focus();
  }

  // ---------- 服务就绪状态 ----------
  function updateReadinessStrip() {
    const orcaBadge = $('stepOrcaBadge');
    const orcaMeta = $('stepOrcaMeta');
    if (orcaBadge && statusData) {
      orcaBadge.textContent = statusData.running ? '运行中' : '已停止';
      orcaBadge.className = 'badge ' + (statusData.running ? 'ok' : 'err');
      orcaMeta.textContent = statusData.running
        ? `端口 ${statusData.orcaPort} · ${fmtUptime(statusData.uptimeSec)}`
        : `端口 ${statusData.orcaPort} · 未启动`;
    }
    const cloudBadge = $('stepCloudBadge');
    const cloudMeta = $('stepCloudMeta');
    if (cloudBadge && cloudAuthData) {
      if (cloudAuthData.signedIn) {
        cloudBadge.textContent = '已登录';
        cloudBadge.className = 'badge ok';
        cloudMeta.textContent = 'Bots / Connectors 已就绪';
      } else if (cloudAuthData.login?.running) {
        cloudBadge.textContent = '登录中';
        cloudBadge.className = 'badge warn';
        cloudMeta.textContent = '等待浏览器批准登录';
      } else {
        cloudBadge.textContent = '未登录';
        cloudBadge.className = 'badge';
        cloudMeta.textContent = '可选 · Connectors 需要登录';
      }
    }
    const agentsBadge = $('stepAgentsBadge');
    const agentsMeta = $('stepAgentsMeta');
    if (agentsBadge && agentsData) {
      const managedIds = agentsData.order.filter((id) => agentsData.agents[id]?.installer?.installSource === 'managed');
      const readyCount = managedIds.filter((id) => {
        const a = agentsData.agents[id];
        return a && a.configured.enabled !== false && a.configured.path && a.wrapperExists;
      }).length;
      const legacyCount = agentsData.order.filter((id) => agentsData.agents[id]?.configured?.legacyExternal).length;
      agentsBadge.textContent = readyCount > 0 ? `${readyCount} 已托管` : (legacyCount > 0 ? `${legacyCount} 待迁移` : '未安装');
      agentsBadge.className = 'badge ' + (readyCount > 0 ? 'ok' : (legacyCount > 0 ? 'warn' : ''));
      agentsMeta.textContent = legacyCount > 0
        ? `已托管 ${managedIds.length} 个 · ${legacyCount} 个待迁托管`
        : (managedIds.length ? `已托管 ${managedIds.length} 个 · 点击管理` : '前往 Agents 一键托管安装');
    }
  }

  // ---------- Tabs ----------
  let authPollTimer = null;
  let updatePollTimer = null;
  let logAutoTimer = null;
  let lastAuthRunning = false;
  let lastGhRunning = false;
  let lastAuthAllowedOrigins = [];
  let countdownTimers = { auth: null, gh: null, native: null, google: null };
  function syncCountdown(slot, el, running, expiresAt) {
    if (countdownTimers[slot] !== null) {
      clearInterval(countdownTimers[slot]);
      countdownTimers[slot] = null;
    }
    if (!el) return;
    if (!running || !expiresAt || !AuthUx) {
      el.textContent = '';
      el.hidden = true;
      return;
    }
    const tick = () => {
      const info = AuthUx.formatAuthCountdown(expiresAt);
      el.textContent = info.text;
      el.hidden = !info.text;
      if (info.expired && countdownTimers[slot] !== null) {
        clearInterval(countdownTimers[slot]);
        countdownTimers[slot] = null;
      }
    };
    tick();
    countdownTimers[slot] = setInterval(tick, 1000);
  }

  function syncLogAutoTimer() {
    clearInterval(logAutoTimer);
    logAutoTimer = null;
    if (activeTab === 'logs' && $('logAuto')?.checked && authState.authed) {
      logAutoTimer = setInterval(() => {
        if (!document.hidden && activeTab === 'logs' && authState.authed) loadLogs(true);
      }, 4000);
    }
  }

  function activateTab(rawName, updateHash = true, booting = false) {
    const target = HASH_ALIAS[rawName] || rawName;
    const name = TAB_ORDER.includes(target) ? target : 'agents';
    if (activeTab !== name) hidePairLinks();
    if (activeTab !== name || rawName === 'settings') window.scrollTo(0, 0);
    if (name === 'agents' && activeTab !== name) $('tab-agents').classList.remove('show-detail');
    activeTab = name;
    syncNavAction();
    document.querySelectorAll('#tabs button[data-tab]').forEach((b) => {
      const isAct = b.dataset.tab === name;
      b.tabIndex = isAct ? 0 : -1;
      b.classList.toggle('active', isAct);
      b.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
    document.querySelectorAll('main .tab').forEach((s) => s.classList.toggle('active', s.id === 'tab-' + name));
    if (updateHash && location.hash !== '#' + name) {
      try { history.replaceState(null, '', '#' + name); } catch {}
    }
    syncLogAutoTimer();
    if (name === 'workbench') {
      if (authState.authed && !booting) {
        loadAuthStatus(true);
        loadGhStatus(true);
        loadAllConnectors(true);
      }
    } else {
      clearTimeout(authPollTimer);
      authPollTimer = null;
      clearTimeout(ghPollTimer);
      ghPollTimer = null;
      syncCountdown('auth', $('authCountdown'), false, null);
      syncCountdown('gh', $('ghCountdown'), false, null);
      syncCountdown('google', $('googleCountdown'), false, null);
    }
    if (name !== 'agents') clearNativeAuthPoll();
    else if (!booting && nativePanelActive(activeAgentId) && nativeAuthCache.get(activeAgentId)?.login?.running) {
      loadNativeAuthStatus(activeAgentId, true);
    }
    if (!authState.authed) return;
    if (rawName === 'access') $('accessForm').closest('.card').scrollIntoView();
    if (rawName === 'help') {
      $('tab-agents').classList.remove('show-detail');
    }
    if (name === 'logs') loadLogs(false);
    if (booting) return;
    if (name === 'system' && !settingsData) loadSettings();
    if (name === 'system') workspaceRequest('read');
    if (name === 'pair' && statusData?.webWorkspace?.ready) void loadPreviewFolders();
    if (name === 'agents' || name === 'relays') {
      if (!agentsData) loadAgents(false);
      if (!relaysState.relays.length) loadRelays();
    }
  }

  $('tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-tab]');
    if (btn) {
      if (activeTab === 'agents' && btn.dataset.tab === 'agents' && smallScreen.matches && $('tab-agents').classList.contains('show-detail')) {
        backToAgents();
      }
      activateTab(btn.dataset.tab);
    }
  });
  $('tabs').addEventListener('keydown', (e) => {
    const btn = e.target.closest('button[data-tab]');
    if (!btn) return;
    const idx = TAB_ORDER.indexOf(btn.dataset.tab);
    let next = -1;
    if (e.key === 'ArrowRight') next = (idx + 1) % TAB_ORDER.length;
    else if (e.key === 'ArrowLeft') next = (idx - 1 + TAB_ORDER.length) % TAB_ORDER.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = TAB_ORDER.length - 1;
    if (next >= 0) {
      e.preventDefault();
      const target = $('tabbtn-' + TAB_ORDER[next]);
      if (target) { target.focus(); activateTab(TAB_ORDER[next]); }
    }
  });
  document.querySelectorAll('[data-go]').forEach(btn => {
    btn.onclick = () => {
      activateTab(btn.dataset.go);
      $('tabbtn-' + activeTab).focus();
    };
  });
  window.addEventListener('hashchange', () => activateTab(location.hash.slice(1), false));

  function fmtUptime(sec) {
    if (sec == null) return '—';
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return h ? `${h} 小时 ${m} 分` : m ? `${m} 分 ${s} 秒` : `${s} 秒`;
  }

  // ---------- 状态与配对 ----------
  function renderStatus(s) {
    // 服务端状态也可能回传刚生成的手机链接。轮询时保留正在手动选取的同一链接。
    if (!s.running) hidePairLinks(true);
    else if (s.pairingUrl !== statusData?.pairingUrl) {
      if (s.pairingUrl === mobilePairUrl) showPairLink($('btnShowPair'), $('pairUrlText'), '');
      else hidePairLinks(true);
    }
    if (activeTab === 'pair' && s.webWorkspace?.ready && !statusData?.webWorkspace?.ready) void loadPreviewFolders();
    statusData = s;
    const control = s.workspaceControl;
    $('workspaceControl').hidden = !control;
    if (control) {
      const secure = location.protocol === 'https:' && window.isSecureContext;
      const wrongOrigin = control.boundOrigin && control.boundOrigin !== location.origin;
      $('workspaceToggle').textContent = control.enabled ? '停用个人网页工作区' : '启用个人网页工作区';
      $('workspaceToggle').disabled = savingWorkspace || !secure || !!wrongOrigin || !control.allowed || (!control.resources && !control.enabled);
      $('workspaceControlHint').textContent = control.invalid ? '网页设置异常，已关闭。请管理员检查应用数据目录。'
        : !control.allowed ? '仅首次启用的管理员可管理个人网页工作区。'
        : !secure ? '请从可信 HTTPS 地址进入控制台。'
        : wrongOrigin ? '请从首次绑定的地址进入：' + control.boundOrigin
        : !control.resources ? '请安装包含匹配网页资源的控制台包。'
        : control.enabled ? '已启用，重启后保留。' + (s.webWorkspace?.active ? '网页会话有效。' : '当前无网页会话。')
        : '仅限个人可信 NAS。首次启用将绑定当前飞牛管理员和 HTTPS 地址。';
    }
    $('webWorkspace').hidden = !s.webWorkspace || control?.boundOrigin !== location.origin;
    renderWorkspaceActions(s.webWorkspace);
    $('workspaceHint').textContent = s.webWorkspace?.reason ||
      '仅限本人专用浏览器。同源应用可能访问配对数据。新配对可能增加设备并替换未用电脑邀请。无连接 30 分钟或会话满 8 小时自动断开。退出飞牛前请先断开网页会话。';
    const pill = $('statePill');
    pill.classList.toggle('on', !!s.running);
    pill.classList.toggle('off', !s.running);
    $('stateText').textContent = s.running ? '运行中' : '已停止';
    $('ovState').textContent = s.running ? `运行中（PID ${s.pid}）` : '已停止';
    $('ovUptime').textContent = s.running ? fmtUptime(s.uptimeSec) : '—';
    $('ovConsoleVer').textContent = 'v' + (s.consoleVersion || '—');
    $('ovOrcaVer').textContent = 'v' + s.version;
    if ($('upCurVer')) $('upCurVer').textContent = 'v' + s.version;
    $('ovPort').textContent = s.orcaPort;
    $('ovAddr').textContent = s.pairingAddress;
    $('lanHint').textContent = `本机局域网 IP：${s.lanIP}`;
    const errBox = $('ovError');
    if (s.lastError) { errBox.textContent = s.lastError; errBox.classList.add('show'); }
    else errBox.classList.remove('show');

    const btnStart = $('btnStart');
    const btnStop = $('btnStop');
    if (btnStart && btnStart.dataset.busy !== '1') btnStart.disabled = !!s.running;
    if (btnStop && btnStop.dataset.busy !== '1') btnStop.disabled = !s.running;

    const pairBox = $('pairBox');
    const pairBadge = $('pairBadge');
    const hasPair = !!(s.running && s.pairingUrl);
    pairBox.hidden = hasPair;
    $('btnShowPair').disabled = !hasPair;
    if (hasPair) {
      if (pairBadge) { pairBadge.textContent = '已就绪'; pairBadge.className = 'badge ok'; }
    } else if (s.webWorkspace?.ready) {
      pairBox.textContent = s.webWorkspace.lan
        ? '现有设备可以继续连接。如要新增电脑，请刷新链接后完成配对。'
        : '本机回环模式下，请使用上方网页工作区。局域网客户端无法直接连接。';
      pairBadge.textContent = '网页模式';
      pairBadge.className = 'badge';
    } else if (s.running) {
      pairBox.innerHTML = '<div class="faint">服务端正在启动，配对链接稍后出现…</div>';
      if (pairBadge) { pairBadge.textContent = '启动中'; pairBadge.className = 'badge warn'; }
    } else {
      pairBox.innerHTML = '<div class="faint">服务端未运行，启动后会在这里显示配对链接</div>';
      if (pairBadge) { pairBadge.textContent = '未运行'; pairBadge.className = 'badge'; }
    }
    const copyPairBtn = $('btnCopyPair');
    if (copyPairBtn) copyPairBtn.disabled = !hasPair;
    $('topSub').textContent = `远程服务端 · ${s.running ? '已就绪' : '已停止'} · 端口 ${s.orcaPort}`;
    updateTcpUrlHint();
    updateReadinessStrip();
  }

  let statusRequest = null;
  async function loadStatus(silent = false) {
    // An explicit refresh after a change supersedes the previous sample. The
    // periodic timer instead skips busy ticks so slow responses can complete.
    statusRequest?.abort();
    const request = statusRequest = new AbortController();
    const timeout = setTimeout(() => request.abort(), 15000);
    const mySeq = ++seq.status;
    try {
      const s = await api('/api/status', { silent, signal: request.signal });
      if (typeof s.running !== 'boolean') throw Error('invalid status');
      if (mySeq === seq.status) renderStatus(s);
    } catch {
      if (mySeq === seq.status && authState.authed) {
        $('stateText').textContent = '状态待确认';
        $('topSub').textContent = '暂时无法刷新，显示上次状态';
        if (!silent) toast('状态加载失败，请稍后重试', 3500);
      }
    } finally {
      clearTimeout(timeout);
      if (statusRequest === request) statusRequest = null;
    }
  }

  $('btnStart').onclick = () => withBusy($('btnStart'), async () => {
    try {
      const r = await api('/api/orca/start', { method: 'POST' });
      toast(r.msg || '已发送启动');
      await loadStatus(true);
    } catch {}
  }, '启动中…');

  $('btnStop').onclick = () => {
    if (!confirm('确定要停止 Orca 服务端吗？正在连接的客户端与终端会话将中断。')) return;
    return withBusy($('btnStop'), async () => {
      try {
        const r = await api('/api/orca/stop', { method: 'POST' });
        toast(r.msg || '已发送停止');
        setTimeout(() => loadStatus(true), 600);
      } catch {}
    }, '停止中…');
  };

  $('btnRestart').onclick = () => {
    if (statusData?.running && !confirm('确定要重启 Orca 服务端吗？当前终端会话可能短暂断开。')) return;
    return withBusy($('btnRestart'), async () => {
      try {
        const r = await api('/api/orca/restart', { method: 'POST' });
        toast(r.msg || '已重启');
        await loadStatus(true);
      } catch {}
    }, '重启中…');
  };

  async function copyText(text, btn, failure = '复制失败，请手动选择文本复制') {
    const flashBtn = () => {
      if (!btn || btn.dataset.copying === '1') return;
      btn.dataset.copying = '1';
      const old = btn.textContent;
      btn.textContent = '已复制';
      setTimeout(() => {
        if (btn.isConnected) btn.textContent = old;
        delete btn.dataset.copying;
      }, 1200);
    };
    if (AuthUx) {
      const res = await AuthUx.copyAuthText(text, { container: topDialog() || document.body });
      if (res.ok) flashBtn();
      else toast(failure);
      btn?.focus?.({ preventScroll: true });
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      flashBtn();
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      (topDialog() || document.body).appendChild(ta);
      ta.select();
      try {
        const ok = document.execCommand('copy');
        if (ok) flashBtn();
        else toast(failure);
      } catch {
        toast(failure);
      }
      ta.remove();
      btn?.focus({ preventScroll: true });
    }
  }
  let mobilePairUrl = '';
  function showPairLink(toggle, field, url) {
    field.hidden = !url;
    field.value = url || '';
    toggle.textContent = url ? '隐藏链接' : '显示链接';
    toggle.setAttribute('aria-expanded', String(!!url));
  }
  function hidePairLinks(clearMobile = false) {
    showPairLink($('btnShowPair'), $('pairUrlText'), '');
    showPairLink($('btnShowMob'), $('mobileUrlText'), '');
    if (clearMobile) {
      mobilePairUrl = '';
      $('btnCopyMob').hidden = $('btnShowMob').hidden = $('qrBox').hidden = true;
    }
  }
  function wirePairLink(copy, toggle, field, getUrl) {
    copy.onclick = () => {
      const url = getUrl();
      if (!url) return toast('暂无配对链接');
      copyText(url, copy, '复制失败，请显示链接后手动选择复制');
    };
    toggle.onclick = () => showPairLink(toggle, field, field.hidden ? getUrl() : '');
    field.onclick = () => field.select();
  }
  wirePairLink($('btnCopyPair'), $('btnShowPair'), $('pairUrlText'), () => statusData?.pairingUrl);
  wirePairLink($('btnCopyMob'), $('btnShowMob'), $('mobileUrlText'), () => mobilePairUrl);
  window.addEventListener('pagehide', () => hidePairLinks());

  $('btnRefreshPair').onclick = () => withBusy($('btnRefreshPair'), async () => {
    hidePairLinks();
    try {
      const r = await api('/api/pairing/refresh', { method: 'POST', body: {} });
      if (r.ok && r.pairingUrl) {
        hidePairLinks(true);
        toast('已生成新链接');
        await loadStatus(true);
      }
      else toast(r.msg || '生成失败', 3500);
    } catch {}
  }, '生成中…');
  let savingWorkspace = false;
  $('workspaceToggle').onclick = async () => {
    if (savingWorkspace || !statusData?.workspaceControl?.allowed) return;
    const enabled = !statusData.workspaceControl.enabled;
    if (!confirm(enabled
      ? '仅在信任此 NAS 同源应用时启用。它们可能使用浏览器配对身份。绑定当前管理员和 ' + location.origin + '，重启后保留，是否继续？'
      : '停用将断开网页会话，保留机主绑定和已配对设备。确定停用？')) return;
    savingWorkspace = true;
    $('workspaceToggle').disabled = true;
    try {
      const r = await api('/api/web-workspace/settings', { method: 'POST', body: { enabled, origin: location.origin } });
      if (r?.enabled !== enabled) toast('未确认保存，请刷新控制台。');
    } catch { /* api reports errors */ }
    finally {
      savingWorkspace = false;
      await loadStatus(true);
    }
  };
  $('closeWorkspace').onclick = () => withBusy($('closeWorkspace'), async () => {
    try {
      const result = await api('/api/web-workspace/close', { method: 'POST', silent: true });
      if (result?.workspaceClosed !== true) throw new Error();
      $('closeWorkspace').hidden = true;
      toast('网页连接已断开。设备配对仍保留。', 4000);
      await loadStatus(true);
    } catch {
      toast('未确认断开。请重新登录控制台后重试，或等待网页会话到期。', 6000);
    }
  });
  let folderSeq = 0;
  const folderHint = '仅供参考。打开后请在 Add project 中手动选择目录，不会自动切换项目或保存设置。';
  async function loadPreviewFolders() {
    const current = ++folderSeq;
    const select = $('previewFolder');
    select.replaceChildren();
    $('previewCheck').disabled = true;
    $('previewRoot').textContent = '正在读取目录…';
    $('previewResult').textContent = '';
    const read = action => api('/api/workspace', { method: 'POST', silent: true, body: { action, path: '' } });
    const [root, folders] = await Promise.allSettled([read('read'), read('browse')]);
    if (current !== folderSeq) return;
    const configured = root.value?.current;
    $('previewRoot').textContent = configured ? '新工作区根目录：' + configured : '暂时无法读取新工作区根目录。';
    const defaultRoot = root.value?.defaultRoot;
    const paths = new Set([configured, defaultRoot, ...(folders.value?.entries || [])]);
    for (const path of paths) {
      if (path && path !== '/' && !/^\/vol\d+\/?$/.test(path)) {
        select.add(new Option(path === defaultRoot ? '应用默认目录 · ' + path : path, path));
      }
    }
    $('previewCheck').disabled = !select.value;
    $('previewResult').textContent = select.value
      ? [folders.value?.warning || folders.reason?.message, folderHint].filter(Boolean).join(' ')
      : '暂无可选目录，请选择其他文件夹并刷新授权。';
  }
  $('previewFolder').onchange = () => {
    folderSeq++;
    $('previewCheck').disabled = !$('previewFolder').value;
    $('previewResult').textContent = folderHint;
  };
  $('previewRefresh').onclick = loadPreviewFolders;
  $('previewSettings').onclick = () => {
    activateTab('system');
    $('workspaceCard').scrollIntoView();
  };
  $('previewCheck').onclick = async () => {
    const path = $('previewFolder').value;
    if (!path) return;
    const current = ++folderSeq;
    $('previewCheck').disabled = true;
    $('previewResult').textContent = '正在检测…';
    try {
      const result = await api('/api/workspace', { method: 'POST', silent: true, body: { action: 'check', path } });
      if (result?.ok !== true) throw new Error('未确认目录权限。');
      if (current === folderSeq) $('previewResult').textContent = '服务可读写：' + path + '。' + folderHint;
    } catch (error) {
      if (current === folderSeq) $('previewResult').textContent = error.message + ' 请改选应用默认目录或其他已授权目录后再检测。';
    } finally {
      if (current === folderSeq) $('previewCheck').disabled = false;
    }
  };

  let workspaceTab = null;
  let openingWorkspace = false;
  function renderWorkspaceActions(state) {
    $('closeWorkspace').hidden = !state?.active;
    $('replaceWorkspace').hidden = !state?.active;
    $('replaceWorkspace').disabled = !state?.ready || openingWorkspace;
    $('openWorkspace').textContent = state?.active ? '返回工作区' : '打开工作区';
    $('openWorkspace').disabled = !state?.ready || openingWorkspace;
    if (workspaceTab && (!state?.active || workspaceTab.revision !== state.revision || workspaceTab.tab.closed)) {
      workspaceTab = null;
    }
  }
  function stillOnWorkspace() {
    // An open tab can have followed the startup panel's return link, or
    // navigated elsewhere. Never redirect it or inspect the pairing fragment.
    try {
      return workspaceTab && !workspaceTab.tab.closed && workspaceTab.tab.location.pathname === workspaceTab.path;
    } catch { return false; } // cross-origin navigation
  }
  $('openWorkspace').onclick = () => {
    if (openingWorkspace || !statusData?.webWorkspace?.ready) return;
    if (!statusData.webWorkspace.active) return launchWorkspace();
    if (stillOnWorkspace()) {
      try { workspaceTab.tab.focus(); } catch {}
      toast('若未切换，请手动切回原标签。若无法连接，再点「重新配对」。', 4500);
    } else {
      return launchWorkspace(null, true);
    }
    void loadStatus(true);
  };
  $('replaceWorkspace').onclick = () => {
    const revision = statusData?.webWorkspace?.revision;
    if (!revision || openingWorkspace) return;
    if (confirm('重新配对将断开旧网页会话、替换未用的电脑邀请，可能新增设备记录。继续吗？')) {
      return launchWorkspace(revision);
    }
  };
  async function launchWorkspace(replaceRevision, resume = false) {
    if (openingWorkspace) return;
    const tab = window.open('about:blank', '_blank');
    if (!tab) return toast('请手动切回原标签，或允许新窗口后在系统浏览器重试。', 6000);
    tab.opener = null;
    openingWorkspace = true;
    renderWorkspaceActions(statusData.webWorkspace);
    try {
      if (resume) {
        const { route } = await api('/api/web-workspace/resume', { method: 'POST' });
        if (typeof route !== 'string' || !route.startsWith(BASE + '/work/ws/')
            || !/^\/[0-9a-f-]{36}\/web-index\.html$/.test(route.slice((BASE + '/work/ws').length)) || tab.closed) throw new Error();
        tab.location.replace(route);
        workspaceTab = { tab, path: route, revision: statusData.webWorkspace.revision };
        return;
      }
      const result = await api('/api/web-workspace', { method: 'POST', replaceRevision });
      if (result?.url) $('closeWorkspace').hidden = false;
      const target = new URL(result.url);
      if (target.origin !== location.origin || !target.pathname.startsWith(BASE + '/work/ws/')
          || !/^\/[0-9a-f-]{36}\/web-index\.html$/.test(target.pathname.slice((BASE + '/work/ws').length))
          || !target.hash.startsWith('#pairing=') || tab.closed) throw new Error();
      tab.location.replace(target.href);
      workspaceTab = { tab, path: target.pathname, revision: result.revision };
    } catch (error) {
      tab.close();
      if (!error.status) toast('无法打开工作区，请从系统浏览器进入指定的安全入口重试。', 5000);
    } finally {
      await loadStatus(true);
      openingWorkspace = false;
      renderWorkspaceActions(statusData?.webWorkspace);
    }
  }

  $('btnMobilePair').onclick = () => withBusy($('btnMobilePair'), async () => {
    try {
      const r = await api('/api/pairing/refresh', { method: 'POST', body: { mobile: true } });
      if (r.ok && r.pairingUrl) {
        hidePairLinks();
        mobilePairUrl = r.pairingUrl;
        $('btnCopyMob').hidden = $('btnShowMob').hidden = $('qrBox').hidden = false;
        toast('已生成手机配对链接');
      } else toast(r.msg || '生成失败', 3500);
    } catch {}
  }, '生成中…');

  // ---------- Orca Cloud 账号登录 ----------
  let orcaPasteHint = null;
  function renderAuth(data) {
    cloudAuthData = data;
    const badge = $('authBadge');
    const hint = $('authHint');
    const box = $('authLoginBox');
    const storageNote = $('authStorageNote');
    const orgRow = $('authOrgRow');
    const orgSel = $('authOrgSelect');
    const pasteWrap = $('authPasteWrap');
    const pasteMsg = $('authPasteMsg');
    if (!badge) return;
    if (Array.isArray(data.allowedLoginOrigins)) lastAuthAllowedOrigins = data.allowedLoginOrigins;
    else if (Array.isArray(data.login?.allowedOrigins)) lastAuthAllowedOrigins = data.login.allowedOrigins;
    if (storageNote) {
      if (data.storage?.kind === 'host-key') {
        storageNote.hidden = false;
        storageNote.textContent = '说明：当前为无桌面服务端，Orca 使用机器密钥在私有凭据目录密封保存登录态（host-key 模式，可正常使用）。';
      } else if (data.storage?.kind === 'refused') {
        storageNote.hidden = false;
        storageNote.textContent = `无法保存登录态：${data.storage.reason || '系统拒绝存储凭据'}`;
      } else {
        storageNote.hidden = true;
        storageNote.textContent = '';
      }
    }
    if (orgRow && orgSel) {
      const orgs = Array.isArray(data.organizations) ? data.organizations : [];
      if (data.signedIn && orgs.length > 1) {
        orgRow.hidden = false;
        orgSel.innerHTML = orgs.map((o) => `<option value="${esc(o.orgId)}"${o.orgId === data.orgId ? ' selected' : ''}>${esc(o.name || o.orgId)}</option>`).join('');
      } else {
        orgRow.hidden = true;
      }
    }
    if (data.signedIn) {
      lastAuthRunning = false;
      orcaPasteHint = null;
      syncCountdown('auth', $('authCountdown'), false, null);
      badge.textContent = '已登录';
      badge.className = 'badge ok';
      const r = data.result || {};
      const acct = r.account || r.user || r.organization || null;
      const detail = data.email || (acct ? (typeof acct === 'string' ? acct : (acct.email || acct.name || acct.login || JSON.stringify(acct).slice(0, 120))) : '');
      const orgSuffix = data.orgName ? ` · ${data.orgName}` : '';
      hint.textContent = `Orca Cloud 已登录${detail ? `（${detail}${orgSuffix}）` : ''}，Bots / GitHub 等连接可以使用。`;
      box.style.display = 'none';
      if (pasteWrap) pasteWrap.hidden = true;
      $('btnAuthLogin').style.display = 'none';
      $('btnAuthCancel').style.display = 'none';
      $('btnAuthLogout').style.display = '';
    } else {
      const isReconnect = data.state === 'reconnect-required';
      badge.textContent = isReconnect ? '需重连' : '未登录';
      badge.className = 'badge' + (isReconnect ? ' warn' : '');
      $('btnAuthLogout').style.display = 'none';
      const lg = data.login || {};
      lastAuthRunning = !!lg.running;
      const isPaste = lg.running && lg.mode === 'paste';
      if (lg.running && lg.url && (lg.code || isPaste)) {
        box.style.display = 'block';
        $('authCode').textContent = isPaste ? '粘贴模式' : lg.code;
        const orcaHosts = AuthUx ? AuthUx.AUTH_LOGIN_HOSTS.orca : ['login.onorca.dev'];
        const allowedOrigins = Array.isArray(lg.allowedOrigins) ? lg.allowedOrigins : lastAuthAllowedOrigins;
        const safeAuthUrl = safeHttpsUrl(lg.url, orcaHosts, allowedOrigins);
        if (safeAuthUrl) {
          $('authLinkBtn').href = safeAuthUrl;
          $('authLinkBtn').removeAttribute?.('aria-disabled');
          $('authLinkBtn').hidden = false;
        } else {
          $('authLinkBtn').removeAttribute('href');
          $('authLinkBtn').setAttribute?.('aria-disabled', 'true');
          $('authLinkBtn').hidden = true;
        }
        $('authUrlText').textContent = safeAuthUrl || '（登录链接不合法，已拦截）';
        if (pasteWrap) pasteWrap.hidden = !isPaste;
        if (pasteMsg && isPaste && orcaPasteHint) {
          pasteMsg.textContent = orcaPasteHint.text;
          pasteMsg.dataset.tone = orcaPasteHint.tone || '';
        }
        syncCountdown('auth', $('authCountdown'), true, lg.expiresAt);
        $('btnAuthLogin').style.display = 'none';
        $('btnAuthCancel').style.display = '';
        hint.textContent = lg.message || '请在浏览器打开链接并确认验证码，批准后自动登录';
      } else if (lg.running) {
        box.style.display = 'none';
        if (pasteWrap) pasteWrap.hidden = true;
        syncCountdown('auth', $('authCountdown'), true, lg.expiresAt);
        $('btnAuthLogin').style.display = 'none';
        $('btnAuthCancel').style.display = '';
        hint.textContent = lg.message || '正在生成登录链接…';
      } else {
        orcaPasteHint = null;
        box.style.display = 'none';
        if (pasteWrap) pasteWrap.hidden = true;
        syncCountdown('auth', $('authCountdown'), false, null);
        $('btnAuthLogin').style.display = '';
        $('btnAuthCancel').style.display = 'none';
        hint.textContent = lg.message && /失败|过期|取消|中断/.test(lg.message)
          ? lg.message
          : (isReconnect ? 'Orca Cloud 登录已过期，请重新登录。' : '尚未登录 Orca Cloud。');
      }
    }
    updateReadinessStrip();
  }
  async function loadAuthStatus(silent = true) {
    try {
      const data = await api('/api/orca/auth/status', { silent });
      renderAuth(data);
      clearTimeout(authPollTimer);
      authPollTimer = null;
      const waiting = Boolean(data.login && data.login.running);
      if (waiting && activeTab === 'workbench' && authState.authed && !document.hidden) {
        authPollTimer = setTimeout(() => loadAuthStatus(true), 2000);
      }
      return data;
    } catch {
      return null;
    }
  }
  async function startAuthLogin() {
    await withBusy($('btnAuthLogin'), async () => {
      try {
        const r = await api('/api/orca/auth/login', { method: 'POST', body: {} });
        const lg = r.login || {};
        renderAuth({ signedIn: false, login: lg });
        if (lg.url && lg.code) toast('已生成登录链接，请在打开的页面批准', 3000);
        else toast('正在生成登录链接…', 2000);
        clearTimeout(authPollTimer);
        authPollTimer = setTimeout(() => loadAuthStatus(true), 1200);
      } catch {}
    }, '启动中…');
  }
  async function cancelAuthLogin() {
    await withBusy($('btnAuthCancel'), async () => {
      try {
        clearTimeout(authPollTimer);
        authPollTimer = null;
        const r = await api('/api/orca/auth/login/cancel', { method: 'POST', body: {} });
        renderAuth({ signedIn: false, login: r.login || {} });
        toast('已取消登录', 2000);
      } catch {}
    }, '取消中…');
  }
  async function doAuthLogout() {
    if (!confirm('确定要退出 Orca Cloud 登录吗？Bots / GitHub 等连接将暂时不可用。')) return;
    await withBusy($('btnAuthLogout'), async () => {
      try {
        const r = await api('/api/orca/auth/logout', { method: 'POST', body: {} });
        toast(r.msg || '已退出登录', 3000);
        await loadAuthStatus(true);
      } catch {}
    }, '退出中…');
  }

  // ---------- GitHub CLI (gh) 账号登录 ----------
  function renderGhAuth(data) {
    ghAuthData = data;
    const badge = $('ghBadge');
    const hint = $('ghHint');
    const box = $('ghLoginBox');
    if (!badge) return;
    if (!data.installed) {
      lastGhRunning = false;
      syncCountdown('gh', $('ghCountdown'), false, null);
      badge.textContent = '未安装';
      badge.className = 'badge warn';
      hint.textContent = '未检测到 GitHub CLI (gh)，请在 NAS 上安装 gh 后刷新（或通过 SSH 安装后重试）。';
      $('btnGhLogin').style.display = 'none';
      $('btnGhCancel').style.display = 'none';
      $('btnGhLogout').style.display = 'none';
      box.style.display = 'none';
      return;
    }
    if (data.signedIn) {
      lastGhRunning = false;
      syncCountdown('gh', $('ghCountdown'), false, null);
      badge.textContent = '已登录';
      badge.className = 'badge ok';
      const scopeText = Array.isArray(data.scopes) && data.scopes.length ? `（${data.scopes.slice(0, 6).join(', ')}${data.scopes.length > 6 ? ' …' : ''}）` : '';
      hint.textContent = `GitHub CLI 已登录${data.login ? `：${data.login}` : ''}${scopeText}`;
      box.style.display = 'none';
      $('btnGhLogin').style.display = 'none';
      $('btnGhCancel').style.display = 'none';
      $('btnGhLogout').style.display = '';
    } else {
      badge.textContent = '未登录';
      badge.className = 'badge';
      $('btnGhLogout').style.display = 'none';
      const lg = data.loginState || (data.login && typeof data.login === 'object' ? data.login : {}) || {};
      lastGhRunning = !!lg.running;
      if (lg.running && lg.code) {
        box.style.display = 'block';
        $('ghCode').textContent = lg.code;
        const ghHosts = AuthUx ? AuthUx.AUTH_LOGIN_HOSTS.gh : ['github.com'];
        const rawGhUrl = String(lg.url || '').trim();
        const safeGhUrl = rawGhUrl ? safeHttpsUrl(rawGhUrl, ghHosts) : 'https://github.com/login/device';
        if (safeGhUrl) {
          $('ghLinkBtn').href = safeGhUrl;
          $('ghLinkBtn').removeAttribute?.('aria-disabled');
          $('ghLinkBtn').hidden = false;
        } else {
          $('ghLinkBtn').removeAttribute('href');
          $('ghLinkBtn').setAttribute?.('aria-disabled', 'true');
          $('ghLinkBtn').hidden = true;
        }
        $('ghUrlText').textContent = safeGhUrl || '（登录链接不合法，已拦截）';
        syncCountdown('gh', $('ghCountdown'), true, lg.expiresAt);
        $('btnGhLogin').style.display = 'none';
        $('btnGhCancel').style.display = '';
        hint.textContent = lg.message || '请在浏览器打开链接并输入一次性验证码，批准后自动登录';
      } else if (lg.running) {
        box.style.display = 'none';
        syncCountdown('gh', $('ghCountdown'), true, lg.expiresAt);
        $('btnGhLogin').style.display = 'none';
        $('btnGhCancel').style.display = '';
        hint.textContent = lg.message || '正在生成一次性验证码…';
      } else {
        box.style.display = 'none';
        syncCountdown('gh', $('ghCountdown'), false, null);
        $('btnGhLogin').style.display = '';
        $('btnGhCancel').style.display = 'none';
        hint.textContent = lg.message && /失败|过期|取消|未安装/.test(lg.message) ? lg.message : '尚未登录 GitHub CLI。';
      }
    }
  }
  async function loadGhStatus(silent = true) {
    try {
      const data = await api('/api/orca/gh/status', { silent });
      renderGhAuth(data);
      clearTimeout(ghPollTimer);
      ghPollTimer = null;
      const waiting = Boolean(data.loginState?.running);
      if (waiting && activeTab === 'workbench' && authState.authed && !document.hidden) {
        ghPollTimer = setTimeout(() => loadGhStatus(true), 2000);
      }
      return data;
    } catch { return null; }
  }
  async function startGhLogin() {
    await withBusy($('btnGhLogin'), async () => {
      try {
        const r = await api('/api/orca/gh/login', { method: 'POST', body: {} });
        const lg = r.login || {};
        renderGhAuth({ installed: true, signedIn: false, login: lg });
        if (lg.code) toast('已生成验证码，请在浏览器打开 github.com/login/device 输入', 3500);
        else toast(lg.message || '正在生成验证码…', 2500);
        clearTimeout(ghPollTimer);
        ghPollTimer = setTimeout(() => loadGhStatus(true), 1200);
      } catch {}
    }, '启动中…');
  }
  async function cancelGhLogin() {
    await withBusy($('btnGhCancel'), async () => {
      try {
        clearTimeout(ghPollTimer);
        ghPollTimer = null;
        const r = await api('/api/orca/gh/login/cancel', { method: 'POST', body: {} });
        renderGhAuth({ installed: true, signedIn: false, login: r.login || {} });
        toast('已取消登录', 2000);
      } catch {}
    }, '取消中…');
  }
  async function doGhLogout() {
    if (!confirm('确定要退出 GitHub CLI 登录吗？')) return;
    await withBusy($('btnGhLogout'), async () => {
      try {
        const r = await api('/api/orca/gh/logout', { method: 'POST', body: {} });
        toast(r.msg || '已退出登录', 3000);
        await loadGhStatus(true);
      } catch {}
    }, '退出中…');
  }

  // ---------- Orca 服务端版本与更新 ----------
  let updatePollFailures = 0;
  function renderUpdateStatus(st) {
    const wrap = $('upProgressWrap');
    const bar = $('upProgressBar');
    const hint = $('upHint');
    if (!wrap || !hint) return;
    if (st.running) {
      wrap.style.display = 'block';
      const pct = st.total ? Math.min(100, Math.round((st.downloaded / st.total) * 100)) : (st.progress || 0);
      bar.style.width = pct + '%';
      const dl = st.downloaded ? `（${(st.downloaded / 1048576).toFixed(1)}${st.total ? ' / ' + (st.total / 1048576).toFixed(1) : ''} MB）` : '';
      hint.textContent = `${st.message || '更新中…'}${st.phase === 'downloading' ? dl : ''}`;
      $('btnUpDo').disabled = true;
      $('btnUpCheck').disabled = true;
      if ($('btnUpCancel')) $('btnUpCancel').style.display = ['installing', 'restarting'].includes(st.phase) ? 'none' : '';
    } else {
      if ($('btnUpDo').dataset.busy !== '1') $('btnUpDo').disabled = false;
      if ($('btnUpCheck').dataset.busy !== '1') $('btnUpCheck').disabled = false;
      if ($('btnUpCancel')) $('btnUpCancel').style.display = 'none';
      if (st.phase === 'done') {
        wrap.style.display = 'none';
        bar.style.width = '100%';
        hint.textContent = st.message || '更新完成';
      } else if (st.phase === 'error') {
        wrap.style.display = 'none';
        hint.textContent = st.message || ('更新失败：' + (st.error || ''));
      }
    }
  }
  async function loadUpdateStatus() {
    try {
      const st = await api('/api/orca/update/status', { silent: true });
      updatePollFailures = 0;
      renderUpdateStatus(st);
      if (st.current && $('upCurVer')) $('upCurVer').textContent = 'v' + st.current;
      clearTimeout(updatePollTimer);
      updatePollTimer = null;
      if (st.running && authState.authed) {
        updatePollTimer = setTimeout(loadUpdateStatus, 1000);
      } else if (st.phase === 'done' && st.finishedAt) {
        loadStatus(true);
      }
    } catch (e) {
      if (e && e.status === 401) return;
      updatePollFailures++;
      if (updatePollFailures <= 5 && authState.authed) {
        clearTimeout(updatePollTimer);
        updatePollTimer = setTimeout(loadUpdateStatus, Math.min(8000, 1000 * updatePollFailures));
      }
    }
  }
  async function checkOrcaUpdate() {
    const ver = ($('upVersion')?.value || '').trim();
    const hint = $('upHint');
    const badge = $('updateBadge');
    hint.textContent = '正在检查更新…';
    $('upProgressWrap').style.display = 'none';
    await withBusy($('btnUpCheck'), async () => {
      try {
        const r = await api('/api/orca/update/check' + (ver ? '?version=' + encodeURIComponent(ver) : ''));
        if (!r.ok) {
          hint.textContent = r.msg || '检查失败';
          badge.textContent = '检查失败';
          badge.className = 'badge err';
          return;
        }
        $('upLatestVer').textContent = 'v' + r.latest;
        if (r.hasUpdate) { badge.textContent = '有更新'; badge.className = 'badge warn'; }
        else { badge.textContent = '已是最新'; badge.className = 'badge ok'; }
        hint.textContent = r.message + (r.size ? ` · 安装包 ${(r.size / 1048576).toFixed(1)} MB` : '');
      } catch (e) {
        hint.textContent = e?.message || '检查更新失败';
        badge.textContent = '检查失败';
        badge.className = 'badge err';
      }
    }, '检查中…');
  }
  async function doOrcaUpdate() {
    const ver = ($('upVersion')?.value || '').trim();
    const label = ver ? `版本 ${ver}` : '最新版本';
    if (!confirm(`确定要更新 Orca 服务端到${label}吗？更新期间会停止并重启服务端，运行中的会话将中断。新版运行时可能暂停网页工作区，直至安装匹配的控制台包。`)) return;
    $('upProgressBar').style.width = '0%';
    await withBusy($('btnUpDo'), async () => {
      try {
        const r = await api('/api/orca/update', { method: 'POST', body: { version: ver } });
        toast(r.msg || '已开始更新', 3000);
        await loadUpdateStatus();
      } catch {}
    }, '启动中…');
  }

  // ---------- Agents 列表与详情 ----------
  function statusOfAgent(a) {
    const c = a.configured;
    const inst = a.installer || {};
    const taskSt = inst.task?.status;
    if (inst.busy || taskSt === 'running' || taskSt === 'queued') return { cls: 'warn', text: '安装中' };
    if (c.enabled && c.path && a.wrapperExists && inst.installSource === 'managed') {
      return { cls: 'ok', text: '托管已接入' };
    }
    if (c.enabled && c.path && !a.wrapperExists && inst.installSource === 'managed') return { cls: 'warn', text: '脚本缺失' };
    if (!c.enabled && c.path) return { cls: '', text: '已停用' };
    if (taskSt === 'failed') return { cls: 'err', text: '安装失败' };
    if (c.legacyExternal && inst.installSource !== 'managed') return { cls: 'warn', text: '待迁托管' };
    if (inst.supported === false) return { cls: '', text: '暂不支持托管' };
    return { cls: '', text: '未安装' };
  }

  const PROTOCOL_LABELS = {
    auto: '自动',
    'openai-responses': 'Responses',
    'openai-chat': 'Chat',
    'anthropic-messages': 'Anthropic',
    gemini: 'Gemini',
  };
  const PROTOCOL_FULL_LABELS = {
    auto: '自动匹配',
    'openai-responses': 'OpenAI Responses (/v1/responses)',
    'openai-chat': 'OpenAI Chat (/v1/chat/completions)',
    'anthropic-messages': 'Anthropic Messages (/v1/messages)',
    gemini: 'Google Gemini (/v1beta/models:generateContent)',
  };

  function isRelayConfigured(a) {
    const envObj = a.configured.env || {};
    const envRelay = !!(
      envObj.ANTHROPIC_BASE_URL ||
      envObj.ANTHROPIC_API_KEY ||
      envObj.ANTHROPIC_AUTH_TOKEN ||
      envObj.OPENAI_BASE_URL ||
      envObj.OPENAI_API_KEY ||
      envObj.GOOGLE_GEMINI_BASE_URL ||
      envObj.GEMINI_API_KEY ||
      envObj.GOOGLE_API_KEY ||
      envObj.CODEBUDDY_BASE_URL ||
      envObj.CODEBUDDY_API_KEY ||
      envObj.ORCA_GATEWAY_API_KEY ||
      Object.keys(envObj).some((k) => /^ORCA_RELAY_KEY_[A-Z0-9_]+$/.test(k) && envObj[k])
    );
    return !!(a.relayApplied || envRelay);
  }

  function hostOfUrl(raw) {
    try { return new URL(String(raw || '')).host + new URL(String(raw || '')).pathname.replace(/\/+$/, ''); }
    catch { return String(raw || ''); }
  }

  function getManagedOrLegacyIds() {
    if (!agentsData) return [];
    return agentsData.order.filter((id) => {
      const a = agentsData.agents[id];
      return !!(a && (a.installer?.installSource === 'managed' || a.configured?.legacyExternal || a.installer?.busy || agentDrafts.has(id)));
    });
  }

  function envToText(env) {
    return Object.entries(env || {}).map(([k, v]) => `${k}=${v}`).join('\n');
  }
  function textToEnv(text) {
    const out = {};
    for (const line of String(text || '').split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith('#')) continue;
      const i = s.indexOf('=');
      if (i <= 0) throw new Error('环境变量格式应为 KEY=VALUE：' + s);
      out[s.slice(0, i).trim()] = s.slice(i + 1).trim();
    }
    return out;
  }
  function hasSuspiciousPartialMask(env, maskedKeys) {
    const set = new Set(Array.isArray(maskedKeys) ? maskedKeys : []);
    for (const [k, v] of Object.entries(env || {})) {
      if (set.has(k) && v.includes('•') && v !== ENV_MASK) return k;
    }
    return null;
  }

  function renderAgents() {
    if (!agentsData) return;
    $('binDirHint').textContent = agentsData.managedDir || agentsData.binDir;
    const rt = agentsData.installerRuntime;
    const npmBanner = $('npmPrereqBanner');
    if (npmBanner) {
      if (rt && !rt.npmAvailable) {
        npmBanner.hidden = false;
        npmBanner.innerHTML = '<strong>提示：未检测到 Node.js / npm 运行时</strong>'
          + '<div>仅 <b>npm 托管类</b> Agent 暂不可安装（<b>官方发行包类</b>不受影响，无需 Node.js）。如需安装 npm 类 Agent，请先前往 <b>飞牛应用中心</b> 安装 <b>Node.js 22</b> 或 <b>Node.js 24</b>，然后点击「刷新状态」。</div>';
      } else {
        npmBanner.hidden = true;
        npmBanner.innerHTML = '';
      }
    }
    const rtHint = $('installerRuntimeHint');
    if (rtHint) {
      const hints = [];
      if (rt && rt.diskOk === false && rt.diskMsg) hints.push(rt.diskMsg);
      if (rt && rt.proxyWarn) hints.push(rt.proxyWarn);
      if (hints.length) {
        rtHint.hidden = false;
        rtHint.textContent = hints.join(' ');
      } else {
        rtHint.hidden = true;
        rtHint.textContent = '';
      }
    }

    const managedIds = getManagedOrLegacyIds();
    const installableCount = agentsData.order.filter((id) => !!agentsData.agents[id]?.installer?.supported).length;
    const unsupportedCount = agentsData.order.filter((id) => agentsData.agents[id]?.installer?.supported === false).length;
    const allCount = agentsData.order.length;
    if (!agentFilterInitialized) {
      agentFilterInitialized = true;
      agentListFilter = managedIds.length > 0 ? 'managed' : 'installable';
    }
    const filterLabels = {
      managed: `已托管 ${managedIds.length}`,
      installable: `可安装 ${installableCount}`,
      unsupported: `不支持 ${unsupportedCount}`,
      all: `全部 ${allCount}`,
    };
    document.querySelectorAll('#agentFilterGroup .seg-btn').forEach((b) => {
      const f = b.dataset.filter;
      if (filterLabels[f]) b.textContent = filterLabels[f];
      const act = f === agentListFilter;
      b.classList.toggle('active', act);
      b.setAttribute('aria-pressed', String(act));
    });

    const filteredIds = getFilteredAgentIds();
    const candidates = filteredIds.length ? filteredIds : agentsData.order.filter((id) => agentDrafts.has(id));
    if (!candidates.includes(activeAgentId)) {
      activeAgentId = candidates[0] || null;
      $('tab-agents').classList.remove('show-detail');
    }
    $('agentDetail').hidden = !activeAgentId;
    $('agentEmpty').hidden = !!activeAgentId;
    $('agentEmpty').textContent = agentListFilter === 'managed'
      ? '尚未安装任何托管 Agent，请切换到「可安装」一键安装。'
      : '没有符合条件的 Agent。';
    renderAgentList();
    updateReadinessStrip();
    syncInstallPoll();
    if (activeAgentId) populateAgentDetail(activeAgentId);
  }

  function getFilteredAgentIds() {
    if (!agentsData) return [];
    const managed = new Set(getManagedOrLegacyIds());
    return agentsData.order.filter((id) => {
      const a = agentsData.agents[id];
      if (!a) return false;
      if (agentListFilter === 'all') return true;
      if (agentListFilter === 'installable') return !!a.installer?.supported;
      if (agentListFilter === 'unsupported') return a.installer?.supported === false;
      return managed.has(id);
    });
  }

  function renderAgentList() {
    if (!agentsData) return;
    const baseIds = getFilteredAgentIds();
    const query = $('agentSearch').value.trim().toLowerCase();
    const ids = baseIds.filter(id => {
      const a = agentsData.agents[id];
      return [a.label, a.cmd, a.relayName, a.relayModel, a.installer?.package]
        .some(value => value?.toLowerCase().includes(query));
    });
    $('agentCount').textContent = query ? `匹配 ${ids.length} 个` : `共 ${ids.length} 个`;
    const list = $('agentsList');
    const focused = document.activeElement?.dataset.agent;
    list.innerHTML = ids.map(id => {
      const a = agentsData.agents[id];
      const st = statusOfAgent(a);
      const inst = a.installer || {};
      let srcTag = '';
      if (inst.busy || inst.task?.status === 'running' || inst.task?.status === 'queued') {
        srcTag = '<span class="agent-badge-mini busy">安装中</span>';
      } else if (inst.installSource === 'managed') {
        srcTag = '<span class="agent-badge-mini managed">托管</span>';
      } else if (a.configured?.legacyExternal) {
        srcTag = '<span class="agent-badge-mini legacy">待迁</span>';
      } else if (inst.task?.status === 'failed') {
        srcTag = '<span class="agent-badge-mini err">失败</span>';
      } else if (inst.supported === false) {
        srcTag = '<span class="agent-badge-mini">不支持</span>';
      }
      const endpoint = a.relayName || (isRelayConfigured(a) ? '自定义端点' : id === 'codebuddy' && inst.installSource === 'managed' ? loginLabel(a) : a.loggedIn ? '已登录' : '');
      const summary = [
        st.cls !== 'ok' ? st.text : '',
        endpoint,
        a.relayModel,
        inst.installSource === 'missing' && inst.supported ? inst.package : '',
      ].filter(Boolean).join(' · ') || st.text;
      return `<button type="button" class="agent-row" data-agent="${esc(id)}" aria-controls="agentDetail" aria-current="${activeAgentId === id}">
        <span class="agent-symbol" aria-hidden="true" data-command="${esc(a.cmd)}"></span>
        <span class="agent-caption">
          <span class="agent-name">${esc(a.label)}${srcTag}</span>
          <span class="agent-summary">${esc(summary)}</span>
          <span class="pending" ${agentDrafts.has(id) ? '' : 'hidden'}>未保存</span>
        </span>
        <span class="agent-indicator ${st.cls}" aria-label="${esc(st.text)}"></span>
      </button>`;
    }).join('');
    if (!ids.length) {
      list.innerHTML = '<div class="empty-state">' + (query ? '没有匹配的 Agent' : (agentListFilter === 'managed' ? '暂无已托管 Agent，请切换到「可安装」一键安装。' : '当前分组暂无 Agent。')) + '</div>';
    }
    if (focused) agentRow(focused)?.focus({ preventScroll: true });
  }

  function agentRow(id) {
    return Array.from($('agentsList').querySelectorAll('[data-agent]')).find(row => row.dataset.agent === id);
  }

  function updateDraftNotice() {
    const draft = agentDrafts.get(activeAgentId);
    $('draftNotice').hidden = !draft;
    if (draft) {
      const groups = [];
      if (bindingFields.some(field => draft.has(field)) || modeFields.some(field => draft.has(field))) groups.push('模型接入');
      if (cliFields.some(field => draft.has(field))) groups.push('运行环境');
      $('draftLabel').textContent = groups.join('、') + '有未保存的修改';
    }
    const pending = agentRow(activeAgentId)?.querySelector('.pending');
    if (pending) pending.hidden = !draft;
  }

  function rememberField(field) {
    const draft = agentDrafts.get(activeAgentId) || new Map();
    // 模型草稿固定到用户看到的站点，防止默认站切换后误用其他端点。
    if ((bindingFields.includes(field) || modeFields.includes(field)) && $('drawerRelaySelect').value) {
      draft.set('drawerRelaySelect', $('drawerRelaySelect').value);
    }
    draft.set(field, $(field).value);
    agentDrafts.set(activeAgentId, draft);
    updateDraftNotice();
  }

  // 保存只清除这次提交的值。请求期间的编辑和其他组的草稿继续保留。
  function finishSave(id, submitted) {
    const draft = agentDrafts.get(id);
    if (!draft) return;
    for (const [field, value] of submitted) {
      if (draft.get(field) === value) draft.delete(field);
    }
    if (!draft.size) agentDrafts.delete(id);
    if (id === activeAgentId) updateDraftNotice();
  }

  $('discardDraft').onclick = () => {
    if (!confirm('放弃当前 Agent 未保存的修改？')) return;
    agentDrafts.delete(activeAgentId);
    populateAgentDetail(activeAgentId);
    $('agentTitle').focus();
  };
  window.addEventListener('beforeunload', e => {
    if (!agentDrafts.size && !dirtySettings.size && !relayDirty) return;
    e.preventDefault();
    e.returnValue = '';
  });

  function loginLabel(a) {
    if (a.id === 'codebuddy') return a.authFile ? '已发现凭据，登录未核实' : '登录未核实';
    return a.loggedIn == null ? '未核实' : a.loggedIn ? '已登录' : '未登录';
  }

  // 筛选只改变可见目录，不写入 Agent 草稿，也不触发站点探测。
  const modelSearch = $('drawerModelSearch');
  function renderSourceModels(agent) {
    const select = $('drawerSourceModel');
    if (!select || !agent) return;
    const query = modelSearch.value.trim().toLowerCase();
    const site = $('drawerRelaySelect').value;
    const model = $('drawerModelOverride').value.trim();
    const groups = [];
    let count = 0;
    const gemini = agent.id === 'gemini';
    if ($('geminiDiscover')) $('geminiDiscover').hidden = !gemini;
    if ($('geminiUnbind')) $('geminiUnbind').hidden = !gemini || !agent.relayId;
    for (const relay of relaysState.relays) {
      if (!relay.configured || !agent.compatibleRelayIds?.includes(relay.id)) continue;
      const models = gemini ? relay.geminiDiscovery?.models || [] : relay.models || [];
      const ids = new Set(models.map(m => m.rawId || m.id).filter(Boolean));
      if (!gemini && relay.model && !models.some(m => m.id === relay.model)) ids.add(relay.model);
      const options = [];
      for (const id of ids) {
        if (query && !id.toLowerCase().includes(query)) continue;
        // 同一原始 ID 可属于多个站，不能用 select.value 单独恢复选项。
        const selected = relay.id === site && id === model ? ' selected' : '';
        options.push(`<option data-relay="${esc(relay.id)}" value="${esc(id)}"${selected}>${esc(relay.name)} · ${esc(id)}</option>`);
      }
      if (!options.length) continue;
      count += options.length;
      groups.push(`<optgroup label="${esc(relay.name)}">${options.join('')}</optgroup>`);
    }
    select.innerHTML = `<option value="">${count ? '选择后点击「应用到此 Agent」' : '暂无可选模型'}</option>` + groups.join('');
    select.disabled = !count;
    $('drawerModelClear').disabled = !modelSearch.value;
    $('drawerModelCount').textContent = count ? `${groups.length} 个站点 · ${count} 项，回车进入列表`
      : query ? '无匹配模型，请修改或清除搜索。当前选择不变。' : '暂无兼容中转模型，可手动填写。';
  }

  function filterModels() {
    renderSourceModels(agentsData?.agents?.[activeAgentId]);
  }
  function clearModelSearch() {
    modelSearch.value = '';
    filterModels();
    modelSearch.focus();
  }
  modelSearch.addEventListener('input', filterModels);
  $('drawerModelClear').addEventListener('click', clearModelSearch);
  modelSearch.addEventListener('keydown', e => {
    if (e.isComposing) return;
    if (e.key === 'Escape' && modelSearch.value) {
      e.preventDefault();
      e.stopPropagation();
      clearModelSearch();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (!$('drawerSourceModel').disabled) $('drawerSourceModel').focus();
    }
  });

  $('geminiUnbind')?.addEventListener('click', () => {
    const agent = agentsData?.agents?.gemini;
    if (activeAgentId !== 'gemini' || !agent?.relayId ||
      !confirm(`解除 Gemini 与「${agent.relayName}」的绑定？将清除托管中转配置，保留站点目录，下次启动保持未绑定。`)) return;
    const submitted = bindingFields.map(field => [field, $(field).value]);
    return withBusy($('geminiUnbind'), async () => {
      try {
        const r = await api('/api/agents/gemini/unbind', { method: 'POST', body: { relayId: agent.relayId } });
        finishSave('gemini', submitted);
        toast(r.msg, 3500);
        await loadRelays();
        await loadAgents(false);
      } catch (err) { setAgentMessage('gemini', 'modelMsg', err.message, 'err'); }
    }, '解除中…');
  });

  $('geminiDiscover')?.addEventListener('click', () => {
    const relayId = $('drawerRelaySelect').value;
    if (!relayId || activeAgentId !== 'gemini') return;
    return withBusy($('geminiDiscover'), async () => {
      try {
        const r = await api(`/api/relays/${encodeURIComponent(relayId)}/models`, { method: 'POST', body: { protocol: 'gemini' } });
        await loadRelays();
        await loadAgents(false);
        setAgentMessage('gemini', 'modelMsg', r.ok
          ? `原生目录返回 ${r.models.length} 项，未验证生成能力。请选择模型再应用。`
          : `原生目录拉取失败，原绑定未变。${r.msg || ''}`, r.ok ? 'ok' : 'err');
      } catch (err) { setAgentMessage('gemini', 'modelMsg', err.message, 'err'); }
    }, '拉取中…');
  });

  $('drawerSourceModel')?.addEventListener('change', () => {
    const opt = $('drawerSourceModel').selectedOptions[0];
    if (!opt?.dataset.relay) return;
    if ($('drawerRelaySelect').value !== opt.dataset.relay) {
      $('drawerRelaySelect').value = opt.dataset.relay;
      $('drawerProtocolSelect').value = savedProtocol(agentsData.agents[activeAgentId], opt.dataset.relay);
    }
    $('drawerModelOverride').value = opt.value;
    for (const field of bindingFields) rememberField(field);
    updateAgentControls();
  });

  function populateAgentDetail(id) {
    const a = agentsData?.agents?.[id];
    if (!a) return;
    const switching = $('agentDetail').dataset.agentId !== id;
    $('agentDetail').dataset.agentId = id;
    activeAgentId = id;
    const draft = agentDrafts.get(id);
    const value = (field, fallback) => draft?.get(field) ?? fallback;
    // 仅在值确有变化时写入文本框，避免后台刷新打断输入法或光标。
    const syncText = (field, fallback) => {
      const next = value(field, fallback);
      if ($(field).value !== next) $(field).value = next;
    };
    const st = statusOfAgent(a);
    const cands = a.candidates || [];
    const hasMaskedEnv = Array.isArray(a.configured.maskedEnvKeys) && a.configured.maskedEnvKeys.length > 0;
    const relayConfigured = isRelayConfigured(a);
    const inst = a.installer || {};

    const version = inst.managedVersion || cands.find(c => c.path === a.configured.path)?.version;
    $('agentTitle').textContent = a.label;
    $('agentCommand').textContent = [a.cmd, version && 'v' + version, inst.installSource === 'managed' && '托管'].filter(Boolean).join(' · ');
    $('agentMark').dataset.command = a.cmd;
    $('agentState').textContent = st.text;
    $('agentState').className = st.cls;
    const legacyBanner = $('legacyExternalBanner');
    if (legacyBanner) {
      if (a.configured.legacyExternal && inst.installSource !== 'managed') {
        legacyBanner.hidden = false;
        const oldPathHtml = a.configured.legacyExternalPath
          ? `（原路径：<span class="mono">${esc(a.configured.legacyExternalPath)}</span>，原配置已备份至 <span class="mono">settings.json.pre-managed.bak</span>）`
          : '';
        legacyBanner.innerHTML = inst.supported
          ? `<strong>旧版外部路径已停用</strong><div>控制台已改为纯托管模式${oldPathHtml}。点击下方「一键安装」切换到 Orca 托管安装，原有的中转站、模型与环境变量配置会自动沿用。</div>`
          : `<strong>旧版外部路径已停用</strong><div>控制台已改为纯托管模式${oldPathHtml}。该 Agent 暂不支持官方 npm 托管安装，原有配置已安全保留备份，未删除任何外部文件。</div>`;
      } else {
        legacyBanner.hidden = true;
        legacyBanner.innerHTML = '';
      }
    }
    const authMode = value('drawerAuthMode', a.authMode === 'native' ? 'native' : 'relay');
    $('drawerAuthMode').value = authMode;
    $('bindingSummary').textContent = authMode === 'native'
      ? ['原生账号（系统默认）', loginLabel(a)].join(' · ')
      : [
          a.relayName || (relayConfigured ? '自定义端点' : a.loggedIn ? '已登录' : '尚未绑定'),
          PROTOCOL_LABELS[a.relayProtocol], a.relayModel,
          a.relayProvidersCount > 1 && `已同步 ${a.relayProvidersCount} 个站`,
        ].filter(Boolean).join(' · ');
    if (switching) {
      modelSearch.value = '';
      clearNativeAuthPoll();
      clearNativeFields();
      $('envDetails').open = !!draft?.has('drawerEnv');
    }
    $('drawerPath').value = a.configured.path || inst.managedPath || '';
    updateHomeHint();

    if (id === 'antigravity' && !relayConfigured) {
      $('drawerAuthGuide').textContent = '请使用「模型接入 → 原生账号」中的完整命令，终端可能找不到短命令 agy。';
    } else if (id === 'codebuddy' && !relayConfigured && inst.installSource === 'managed') {
      $('drawerAuthGuide').textContent = loginLabel(a) + '。' + a.nativeLoginHint;
    } else if (!a.loggedIn && !relayConfigured && inst.installSource === 'managed') {
      $('drawerAuthGuide').innerHTML = `<div class="hint">未检测到登录态：可在 Orca 终端运行 <span class="mono">${esc(a.cmd)}</span> 登录，或在「模型接入」中应用中转站。</div>`;
    } else {
      $('drawerAuthGuide').innerHTML = '';
    }

    // 绑定中转站与协议选择
    const relaySel = $('drawerRelaySelect');
    const protoSel = $('drawerProtocolSelect');
    const mpHint = $('drawerMultiProviderHint');
    if (relaySel) {
      const list = relaysState.relays || [];
      if (list.length) {
        relaySel.innerHTML = list.map((r) => {
          const incompatible = r.protocol !== 'auto' && !a.supportedProtocols?.includes(r.protocol);
          const suffix = incompatible ? ' · 协议不兼容' : '';
          return `<option value="${esc(r.id)}">${esc(r.name)}${r.isDefault ? '（默认）' : ''} · ${esc(PROTOCOL_LABELS[r.protocol] || r.protocol)}${suffix}</option>`;
        }).join('');
        relaySel.disabled = false;
        const targetId = a.relayId && list.some((r) => r.id === a.relayId) ? a.relayId : (relaysState.defaultRelayId || list[0].id);
        relaySel.value = value('drawerRelaySelect', targetId);
      } else {
        relaySel.innerHTML = '<option value="">尚未配置中转站</option>';
        relaySel.disabled = true;
      }
    }
    const missingRelay = draft?.has('drawerRelaySelect') && !relaySel.value;
    if (missingRelay) {
      relaySel.add(new Option('原中转站已移除，请重新选择', '', true, true));
      relaySel.selectedOptions[0].disabled = true;
    }
    if (protoSel) {
      const supported = Array.isArray(a.supportedProtocols) && a.supportedProtocols.length ? a.supportedProtocols : ['openai-chat'];
      const opts = ['<option value="auto">自动（遵守站点限制）</option>'];
      for (const p of supported) {
        let lbl = PROTOCOL_FULL_LABELS[p] || p;
        if (id === 'codex' && p === 'openai-responses') lbl += ' · 推荐';
        opts.push(`<option value="${esc(p)}">${esc(lbl)}</option>`);
      }
      protoSel.innerHTML = opts.join('');
      protoSel.value = value('drawerProtocolSelect', savedProtocol(a, relaySel.value));
    }
    syncText('drawerModelOverride', relaySel.value === a.relayId ? a.relayModelOverride || '' : '');
    renderSourceModels(a);
    if (mpHint) {
      if (a.multiProvider) {
        mpHint.style.display = '';
        mpHint.textContent = id === 'codex'
          ? 'Codex 仅列出当前绑定站的模型。切换站点后请应用并新建会话，旧会话可能沿用原目录。'
          : a.relayProvidersCount > 1
          ? '可在会话内切换已同步的中转站。'
          : '应用时会一并同步所有兼容中转站。';
      } else {
        mpHint.style.display = 'none';
      }
    }
    syncText('drawerEnv', envToText(a.configured.env));
    $('drawerMaskHint').style.display = hasMaskedEnv ? '' : 'none';
    renderAgentInstaller(a);
    syncAuthModeUI();
    updateAgentControls();
    updateDraftNotice();
    if (authMode === 'native' && NATIVE_LOGIN_AGENTS.has(id)) loadNativeAuthStatus(id, false);
    if (MANAGED_ACCOUNT_AGENTS.has(id)) loadManagedAccounts(id, false);
    if (id === 'gemini') loadGeminiAuthStatus();
    for (const field of ['modelMsg', 'drawerMsg']) {
      const message = agentMessages.get(id + field);
      $(field).textContent = message?.text || '';
      $(field).dataset.tone = message?.tone || '';
    }
  }

  function taskOrderTime(t) {
    if (!t) return 0;
    const raw = t.finishedAt || t.startedAt || t.createdAt || '';
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
    const m = /^inst-(\d+)-/.exec(String(t.id || ''));
    return m ? Number(m[1]) : 0;
  }

  function isSameOrNewerTask(existing, incoming) {
    if (!incoming) return false;
    if (!existing) return true;
    if (existing.id && incoming.id && existing.id === incoming.id) {
      const done = (s) => s === 'succeeded' || s === 'failed' || s === 'cancelled';
      if (done(existing.status) && !done(incoming.status)) return false;
      const tIn = taskOrderTime(incoming);
      const tEx = taskOrderTime(existing);
      if (tIn && tEx && tIn < tEx) return false;
      return true;
    }
    const cIn = Date.parse(incoming.createdAt || '') || taskOrderTime(incoming);
    const cEx = Date.parse(existing.createdAt || '') || taskOrderTime(existing);
    if (cIn && cEx) {
      if (cIn < cEx) return false;
      if (cIn > cEx) return true;
    }
    return false;
  }

  // Navigation only: never install, authenticate, apply or run a paid test here.
  function guideAgent(a) {
    const inst = a.installer || {};
    const task = installTaskCache.get(a.id) || inst.task;
    const native = $('drawerAuthMode').value === 'native';
    const draft = agentDrafts.get(a.id);
    const site = relaysState.relays.find(r => r.id === $('drawerRelaySelect').value);
    const manual = $('drawerModelOverride').value.trim();
    let choice = '';
    if (site && !native) {
      const gemini = a.id === 'gemini';
      const models = gemini ? site.geminiDiscovery?.models || [] : site.models || [];
      const hit = models.find(m => m.id === site.model || m.rawId === site.model);
      const fallback = gemini ? models[0]?.rawId || (site.protocol === 'gemini' ? site.model : '') : site.model;
      const model = manual || hit?.rawId || fallback;
      const source = manual ? '此 Agent 指定' : gemini && !hit && models.length ? '原生目录首项' : '站点默认';
      choice = model ? `当前选择：${site.name} / ${model}（${source}）` : `${site.name}：请先选择模型`;
    }
    if ($('agentModelChoice').textContent !== choice) $('agentModelChoice').textContent = choice;
    function show(hint, label, target) {
      if ($('nextHint').textContent !== hint) $('nextHint').textContent = hint;
      $('nextAction').textContent = label;
      $('nextAction').dataset.target = target;
      $('agentNext').hidden = false;
    }
    if (inst.busy || ['queued', 'running'].includes(task?.status)) {
      return show('任务会在后台继续，可以先去配置其他 Agent。', '查看进度', 'installMsg');
    }
    if (task?.status === 'failed') return show('上次操作未完成，请先查看原因。', '定位日志', 'btnAgentInstallLog');
    if (inst.installSource !== 'managed') {
      if (inst.supported === false) { $('agentNext').hidden = true; return; }
      if (!inst.canInstall) return show('安装条件尚未满足，请查看下方说明。', '检查条件', 'btnAgentRecheck');
      return show('先安装，再选择官方账号或中转站。', '前往安装', 'btnAgentInstall');
    }
    if (a.configured.enabled === false && a.configured.path) return show('已停用。启用后才能在工作区使用。', '查看开关', 'drawerToggleBtn');
    if (!native) {
      if (!site && !relaysState.relays.length) return show('先添加中转站，或改用官方账号。', '管理中转站', 'tabbtn-relays');
      if (!site || !a.relayId || bindingFields.some(key => draft?.has(key)) || draft?.has('drawerAuthMode')) {
        return show('确认站点和模型后，点「应用到此 Agent」。保存配置不会应用模型。', '选择模型', 'drawerRelaySelect');
      }
    } else {
      const status = nativeAuthCache.get(a.id);
      if (status?.login?.running) return show('完成官方授权后，请回到这里确认登录结果。', '查看授权', 'nativeAuthStatus');
      if (a.authMode !== 'native') return show('已选择官方账号。请保存配置，切换才会生效。', '定位保存', 'drawerSaveBtn');
      if (NATIVE_LOGIN_AGENTS.has(a.id) && status?.available === false) return show('暂时无法确认账号状态。请检查安装或刷新登录状态。', '定位刷新', 'btnNativeRefresh');
      if (!(status?.loggedIn ?? a.loggedIn)) return show('请先确认官方登录状态，或改用中转站。', '查看接入方式', 'drawerAuthMode');
    }
    if (draft?.size) return show('还有未保存的配置。离开前请核对修改。', '定位保存', 'drawerSaveBtn');
    $('agentNext').hidden = true;
  }

  $('nextAction').onclick = () => {
    const target = $($('nextAction').dataset.target);
    if (target === $('tabbtn-relays')) activateTab('relays');
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'center' });
  };

  function syncInstallerButtons(a) {
    if (!a || a.id !== activeAgentId) return;
    const inst = a?.installer || {};
    const task = installTaskCache.get(a.id) || inst.task || null;
    const isRunning = !!(inst.busy || task?.status === 'running' || task?.status === 'queued');
    const hasTask = !!task;
    const showLog = hasTask && installLogOpenFor === a.id;
    const busyForThis = (btn) => isBtnBusyForAgent(btn, a.id);

    const applyBtn = (id, { hidden, disabled, label }) => {
      const btn = $(id);
      if (!btn) return;
      btn.hidden = !!hidden;
      syncBtnBusyAttrs(btn, a.id);
      if (busyForThis(btn)) {
        const entry = getBusyEntryForAgent(btn, a.id);
        btn.disabled = true;
        if (entry?.busyText) btn.textContent = entry.busyText;
      } else {
        btn.disabled = !!disabled;
        btn.textContent = label;
      }
    };

    applyBtn('btnAgentInstall', {
      hidden: !(inst.supported && inst.installSource === 'missing' && !isRunning),
      disabled: !inst.canInstall,
      label: '一键安装',
    });
    applyBtn('btnAgentUpdate', {
      hidden: !(inst.supported && inst.installSource === 'managed' && !isRunning),
      disabled: !inst.canUpdate,
      label: '更新',
    });
    applyBtn('btnAgentUninstall', {
      hidden: !(inst.managedInstalled && !isRunning),
      disabled: !inst.canUninstall,
      label: '卸载',
    });
    applyBtn('btnGrokCleanup', {
      hidden: a.id !== 'grok' || inst.installSource !== 'missing' || inst.grokNativeBin !== 'present' || isRunning,
      disabled: isRunning,
      label: '清理 Grok 原生程序',
    });
    applyBtn('btnAgentCancelInstall', {
      hidden: !isRunning,
      disabled: !isRunning,
      label: '取消',
    });
    const recheckBtn = $('btnAgentRecheck');
    if (recheckBtn) {
      const hideRecheck = inst.supported === false && inst.installSource === 'missing';
      recheckBtn.hidden = hideRecheck;
      syncBtnBusyAttrs(recheckBtn, a.id);
      if (hideRecheck) {
        recheckBtn.disabled = true;
      } else if (isBtnBusyForAgent(recheckBtn, a.id)) {
        const entry = getBusyEntryForAgent(recheckBtn, a.id);
        recheckBtn.disabled = true;
        if (entry?.busyText) recheckBtn.textContent = entry.busyText;
      } else {
        recheckBtn.disabled = false;
        recheckBtn.textContent = '重新检测';
      }
    }
    guideAgent(a);
    const logBtn = $('btnAgentInstallLog');
    if (logBtn) {
      logBtn.hidden = !hasTask;
      logBtn.disabled = !hasTask;
      logBtn.textContent = showLog ? '收起日志' : '查看日志';
      logBtn.setAttribute('aria-expanded', String(showLog));
    }
  }

  const UNSUPPORTED_REASON_LABELS = {
    no_verified_archive: '未接入校验托管',
    requires_python_env: '需 Python / uv',
    no_official_cli: '无官方 CLI 包',
  };
  const UNSUPPORTED_REASON_SUMMARIES = {
    no_verified_archive: '当前未接入受控校验托管，控制台不自动执行未校验远程脚本。',
    requires_python_env: '依赖 Python / uv 运行时环境，本控制台当前不托管 Python 环境。',
    no_official_cli: '上游官方暂未发布独立 CLI 安装包（拒绝第三方社区包）。',
  };

  function renderAgentInstaller(a) {
    if (!a || a.id !== activeAgentId) return;
    const inst = a?.installer || {};
    const rt = agentsData?.installerRuntime;
    const task = installTaskCache.get(a.id) || inst.task || null;
    const isRunning = !!(inst.busy || task?.status === 'running' || task?.status === 'queued');
    const badge = $('installSourceBadge');
    const summary = $('installSummary');
    const meta = $('installMeta');
    const manualBox = $('installManualBox');
    const msgEl = $('installMsg');
    const logBox = $('installLogBox');

    if (isRunning) {
      badge.textContent = task?.action === 'update' ? '更新中' : (task?.action === 'uninstall' ? '卸载中' : '安装中');
      badge.className = 'badge warn';
      summary.textContent = task?.message || '任务执行中…';
    } else if (inst.installSource === 'managed') {
      badge.textContent = '已安装（托管）';
      badge.className = 'badge ok';
      summary.textContent = '由控制台托管安装，可更新或安全卸载（不删除登录态）。';
    } else if (task?.status === 'failed') {
      badge.textContent = '安装失败';
      badge.className = 'badge err';
      summary.textContent = inst.supported ? '可查看日志后重试。' : '暂不支持托管安装。';
    } else if (inst.supported === false) {
      badge.textContent = '暂不支持托管';
      badge.className = 'badge';
      summary.textContent = UNSUPPORTED_REASON_SUMMARIES[inst.unsupportedReason] || '因安全策略与分发方式限制，暂不支持托管安装。';
    } else {
      badge.textContent = '未安装';
      badge.className = 'badge';
      summary.textContent = (inst.method === 'github-release' || inst.method === 'pinned-tarball')
        ? '可一键下载官方发行包并校验 SHA-256 后安装到托管目录（无需 Node.js）。'
        : '可一键安装到控制台托管目录。';
    }

    const lines = [];
    if (inst.installSource === 'managed') {
      lines.push(`<div>当前版本：<span class="mono">${esc(inst.managedVersion ? 'v' + inst.managedVersion : '未知')}</span></div>`);
      if (inst.managedPath) lines.push(`<div>托管路径：<span class="mono">${esc(inst.managedPath)}</span></div>`);
      if (inst.installedSha256) lines.push(`<div>校验摘要：<span class="mono" title="${esc(inst.installedSha256)}">sha256:${esc(inst.installedSha256.slice(0, 12))}…</span></div>`);
    }
    if (inst.supported && inst.method === 'npm' && inst.package) {
      lines.push(`<div>安装渠道：<span class="agent-badge-mini managed">npm 托管</span> · 官方 npm 包：<span class="mono">${esc(inst.package)}</span></div>`);
      if (inst.ignoreScripts === false) {
        const reason = inst.lifecycleScriptsReason ? `（${inst.lifecycleScriptsReason}）` : '';
        lines.push(`<div class="warn">${esc(`安全提示：该包安装时需执行 lifecycle scripts${reason}，同时会允许传递依赖执行 lifecycle scripts，请仅从可信 HTTPS 源安装。`)}</div>`);
      } else if (inst.ignoreScripts === true) {
        lines.push(`<div>安全策略：默认启用 <span class="mono">--ignore-scripts</span>（跳过 lifecycle scripts）。</div>`);
      }
    } else if (inst.supported && inst.method === 'github-release' && inst.repo) {
      lines.push(`<div>安装渠道：<span class="agent-badge-mini managed">官方发行包 · SHA-256</span> · GitHub 仓库：<span class="mono">${esc(inst.repo)}</span></div>`);
      lines.push(`<div>安全策略：强制 HTTPS 下载并校验 GitHub 官方 SHA-256（不执行远程脚本，无需 Node.js）。</div>`);
    } else if (inst.supported && inst.method === 'pinned-tarball' && inst.source) {
      const verText = inst.pinnedVersion ? ` · 固定版本 v${inst.pinnedVersion}` : '';
      const dateText = inst.verifiedAt ? `（核验于 ${inst.verifiedAt}）` : '';
      lines.push(`<div>安装渠道：<span class="agent-badge-mini managed">官方发行包 · SHA-256</span> · 官方源：<span class="mono">${esc(inst.source)}</span>${esc(verText + dateText)}</div>`);
      lines.push(`<div>安全策略：强制 HTTPS 下载并校验内置固定 SHA-256（禁止重定向，不执行远程脚本，无需 Node.js）。</div>`);
    }
    if (inst.nodeWarn) {
      lines.push(`<div class="warn">${esc(inst.nodeWarn)}</div>`);
    }
    if (inst.supported && inst.method === 'npm' && rt && !rt.npmAvailable) {
      lines.push(`<div class="warn">${esc(rt.npmMsg || '未找到 npm 运行时')}</div>`);
    }
    if (inst.supported && inst.method === 'npm' && rt && rt.proxyWarn) {
      lines.push(`<div class="warn">${esc(rt.proxyWarn)}</div>`);
    }
    if (a.id === 'grok') {
      if (inst.grokNativeBin === 'present') {
        lines.push('<div class="warn">应用 HOME/.grok/bin 中仍有原生程序或链接，Orca 可独立发现。清理前请确认来源并备份。</div>');
      } else if (inst.grokNativeBin === 'blocked') {
        lines.push('<div class="warn">无法安全检查 Grok 原生程序，请核对目录、链接和权限。</div>');
      }
      const evidence = {
        'receipt-and-executable': '发现独立安装记录及可执行文件，尚未核实是否启用',
        partial: '发现部分独立安装文件，状态未核实',
        none: '未发现独立安装记录或可执行文件',
      }[a.grokProfileEvidence] || '无法核实独立安装文件';
      if (!isRunning && inst.installSource === 'missing') badge.textContent = '控制台未安装';
      lines.push(`<div>Orca 默认配置目录：${esc(evidence)}。控制台仅管理自己的副本。如客户端仍列出 Grok，请在相同主机刷新 Agent 列表，核对独立安装和命令覆盖。</div>`);
    }
    if (inst.supported && inst.note) {
      lines.push(`<div>${esc(inst.note)}</div>`);
    }
    meta.innerHTML = lines.join('');

    if (inst.supported === false) {
      manualBox.hidden = false;
      const reasonLabel = UNSUPPORTED_REASON_LABELS[inst.unsupportedReason] || '';
      const reasonTag = reasonLabel ? ` <span class="agent-badge-mini">${esc(reasonLabel)}</span>` : '';
      const docLink = inst.manualUrl
        ? `<p><a class="link-action" href="${esc(safeHttpsUrl(inst.manualUrl))}" target="_blank" rel="noopener noreferrer">查看官方文档 →</a></p>`
        : '';
      const cmdDetails = inst.manualCmd
        ? `<details class="inline-details install-manual-details"><summary>查看官方参考命令（只读，不接管）</summary><p class="hint install-manual-warn">仅供独立终端参考，在宿主机手动安装不会被本控制台识别、扫描或接管；执行远程脚本前请自行核验官方来源。</p><div class="codebox"><code>${esc(inst.manualCmd)}</code><button type="button" class="ghost small copy-btn">复制</button></div></details>`
        : '';
      manualBox.innerHTML = `<strong>暂不支持托管安装</strong>${reasonTag}<p>${esc(inst.note || '该 Agent 暂不支持控制台托管安装。')}</p><p class="hint">纯托管原则：仅将通过官方源及完整性校验的 CLI 安装到应用私有目录，不执行未校验远程脚本，也不扫描或接入宿主机外部路径。</p>${docLink}${cmdDetails}`;
    } else {
      manualBox.hidden = true;
      manualBox.innerHTML = '';
    }

    syncInstallerButtons(a);

    const hasTask = !!task;
    const showLog = hasTask && installLogOpenFor === a.id;
    logBox.hidden = !showLog;
    if (showLog) {
      const txt = task?.logText || (Array.isArray(task?.logs) ? task.logs.join('\n') : '') || '（暂无日志输出）';
      logBox.textContent = (task?.logTruncated ? '…（较早日志已截断）\n' : '') + txt;
      logBox.scrollTop = logBox.scrollHeight;
    }

    if (task && (isRunning || task.status === 'failed' || task.status === 'cancelled' || task.status === 'succeeded')) {
      msgEl.textContent = task.message || task.error || (isRunning ? '正在执行，请稍候…' : '');
      msgEl.dataset.tone = task.status === 'failed' ? 'err' : (task.status === 'succeeded' ? 'ok' : '');
    } else {
      msgEl.textContent = '';
      msgEl.dataset.tone = '';
    }
  }

  function syncAuthModeUI() {
    const a = agentsData?.agents?.[activeAgentId];
    const native = $('drawerAuthMode')?.value === 'native';
    $('relayBindingFields').hidden = native;
    $('nativeAuthPanel').hidden = !native;
    $('authModeHint').textContent = native
      ? '原生账号直接使用 Agent 官方账号，登录与运行会走「设置 → 网络与更新源」中的全局代理；切换后请点击下方「保存配置」。'
      : '通过中转站或自定义 API 端点调用模型；切换到原生账号后不再注入这些环境变量。';
    if (a) {
      $('bindingSummary').textContent = native
        ? ['原生账号（系统默认）', loginLabel(a)].join(' · ')
        : [
            a.relayName || (isRelayConfigured(a) ? '自定义端点' : a.loggedIn ? '已登录' : '尚未绑定'),
            PROTOCOL_LABELS[a.relayProtocol], a.relayModel,
            a.relayProvidersCount > 1 && `已同步 ${a.relayProvidersCount} 个站`,
          ].filter(Boolean).join(' · ');
    }
    updateHomeHint();
    if (native) renderNativeAuthPanel();
    else {
      clearNativeFields();
      stopNativeAuthPollFor(activeAgentId);
    }
    renderGeminiAuthHelper();
    renderManagedAccountsPanel();
  }

  function clearNativeAuthPoll() {
    clearTimeout(nativeAuthPollTimer);
    nativeAuthPollTimer = null;
    nativeAuthPollAgent = null;
    syncCountdown('native', $('nativeCountdown'), false, null);
  }

  function stopNativeAuthPollFor(id) {
    if (nativeAuthPollAgent === id) {
      clearNativeAuthPoll();
    }
  }

  const NATIVE_LOGIN_HOSTS = AuthUx
    ? { codex: AuthUx.AUTH_LOGIN_HOSTS.codex, claude: AuthUx.AUTH_LOGIN_HOSTS.claude }
    : {
        codex: ['auth.openai.com'],
        claude: ['claude.ai', 'claude.com', 'console.anthropic.com', 'platform.claude.com'],
      };
  function safeOfficialLoginUrl(agentId, raw) {
    const allowed = NATIVE_LOGIN_HOSTS[agentId];
    if (!allowed || !raw) return '';
    return safeHttpsUrl(raw, allowed);
  }

  function clearNativeFields() {
    $('nativeLoginBox').hidden = true;
    $('nativeLoginUrl').textContent = '';
    $('nativeLoginLink').removeAttribute('href');
    $('nativeDeviceCode').textContent = '';
    $('nativeClaudeCode').value = '';
  }

  function nativePanelActive(id) {
    return authState.authed && activeTab === 'agents' && id === activeAgentId &&
      NATIVE_LOGIN_AGENTS.has(id) && $('drawerAuthMode').value === 'native';
  }

  function scheduleNativeAuthPoll(id) {
    if (!nativePanelActive(id)) return;
    if (nativeAuthPollAgent && nativeAuthPollAgent !== id) {
      clearTimeout(nativeAuthPollTimer);
      nativeAuthPollTimer = null;
    }
    nativeAuthPollAgent = id;
    if (nativeAuthPollTimer) return;
    nativeAuthPollTimer = setTimeout(() => {
      nativeAuthPollTimer = null;
      const target = nativeAuthPollAgent;
      if (nativePanelActive(target) && !document.hidden) loadNativeAuthStatus(target, true);
    }, 1500);
  }

  async function loadNativeAuthStatus(id, force = false) {
    if (!id || !NATIVE_LOGIN_AGENTS.has(id)) return;
    const token = (nativeAuthSeq.get(id) || 0) + 1;
    nativeAuthSeq.set(id, token);
    try {
      const r = await api(`/api/agents/native-auth/status?agent=${encodeURIComponent(id)}${force ? '&force=1' : ''}`, { silent: true });
      if (nativeAuthSeq.get(id) !== token) return;
      const prev = nativeAuthCache.get(id);
      nativeAuthCache.set(id, r);
      const a = agentsData?.agents?.[id];
      if (a) a.loggedIn = !!r.loggedIn;
      if (activeAgentId === id && agentsData?.agents?.[id]) {
        renderNativeAuthPanel();
        const running = !!r.login?.running;
        if (running) scheduleNativeAuthPoll(id);
        else {
          stopNativeAuthPollFor(id);
          if (prev?.login?.running) {
            if (r.loggedIn) {
              toast(`${a?.label || id} 原生账号登录成功`, 3500);
              await loadAgents(false);
            } else if (!r.login?.error) {
              setAgentMessage(id, 'nativeLoginMsg', r.login?.message || '登录未完成', 'err');
            }
          }
        }
      }
    } catch (err) {
      if (nativeAuthSeq.get(id) !== token) return;
      if (activeAgentId === id) {
        const prev = nativeAuthCache.get(id) || {};
        nativeAuthCache.set(id, { ...prev, ok: false, available: false, loggedIn: !!prev.loggedIn, message: err?.message || '检测登录状态失败' });
        renderNativeAuthPanel();
      }
    }
  }

  function renderNativeAuthPanel() {
    const id = activeAgentId;
    const a = agentsData?.agents?.[id];
    if (!a || $('drawerAuthMode').value !== 'native') return;
    guideAgent(a);
    const supported = NATIVE_LOGIN_AGENTS.has(id);
    const badge = $('nativeAuthBadge');
    const statusEl = $('nativeAuthStatus');
    const loginBox = $('nativeLoginBox');
    const urlBox = $('nativeLoginUrlBox');
    const codeBox = $('nativeDeviceCodeBox');
    const claudeWrap = $('nativeClaudeCodeWrap');
    const loginBtn = $('btnNativeLogin');
    const cancelBtn = $('btnNativeCancelLogin');
    const logoutBtn = $('btnNativeLogout');
    const refreshBtn = $('btnNativeRefresh');
    const genericHint = $('nativeGenericHint');
    const msgEl = $('nativeLoginMsg');
    if (!badge || !statusEl) return;
    if (!supported) {
      badge.textContent = loginLabel(a);
      badge.className = 'badge' + (a.loggedIn ? ' ok' : '');
      statusEl.textContent = a.loggedIn == null
        ? (a.authFile ? '已发现配置文件，无法确认官方账号登录或订阅。' : '无法确认官方账号登录或订阅。')
        : a.loggedIn ? '已检测到原生登录态。' : '尚未检测到原生登录态。';
      genericHint.hidden = false;
      genericHint.textContent = a.nativeLoginHint || '请在 Orca 终端运行其自带的登录命令；登录态文件会由控制台自动检测。';
      if (id === 'antigravity' && a.nativeCommand) {
        for (const [label, flag] of [['复制登录命令', '--no-browser'], ['复制检查命令', '--status']]) {
          const command = a.nativeCommand + ' ' + flag;
          const row = document.createElement('div');
          row.className = 'codebox';
          row.innerHTML = `<button type="button" class="ghost small">${label}</button><code style="overflow-wrap:anywhere;min-width:0">${esc(command)}</code>`;
          const button = row.querySelector('button');
          button.onclick = () => copyText(command, button);
          genericHint.append(row);
        }
      }
      loginBox.hidden = true;
      loginBtn.hidden = true;
      cancelBtn.hidden = true;
      logoutBtn.hidden = true;
      refreshBtn.hidden = true;
      msgEl.textContent = '';
      return;
    }
    genericHint.hidden = true;
    genericHint.textContent = '';
    refreshBtn.hidden = false;
    const st = nativeAuthCache.get(id);
    const login = st?.login || null;
    const running = !!login?.running;
    const unknown = st?.available === false || st?.ok === false;
    const loggedIn = !unknown && !!st?.loggedIn;
    const label = running ? '登录中' : !st ? '检测中' : unknown ? '未核实' : loggedIn ? '已登录' : '未登录';
    badge.textContent = label;
    $('bindingSummary').textContent = '原生账号（系统默认） · ' + label;
    badge.className = 'badge' + (running || unknown ? ' warn' : (loggedIn ? ' ok' : ''));
    statusEl.textContent = running
      ? (login?.message || '登录中…')
      : (st
        ? (st.available === false
          ? (st.message || '未配置 CLI 路径')
          : (loggedIn
            ? `已登录${st.method ? `（${st.method}）` : ''}${st.account ? ` · ${st.account}` : ''}`
            : (st.message || '未登录')))
        : '正在检测官方登录状态…');
    function syncNativeBtn(btn, defaultLabel, defaultDisabled) {
      if (!btn) return;
      syncBtnBusyAttrs(btn, id);
      if (isBtnBusyForAgent(btn, id)) {
        const entry = getBusyEntryForAgent(btn, id);
        btn.disabled = true;
        if (entry?.busyText) btn.textContent = entry.busyText;
      } else {
        btn.disabled = !!defaultDisabled;
        btn.textContent = defaultLabel;
      }
    }
    loginBtn.hidden = running;
    syncNativeBtn(loginBtn, loggedIn ? '重新登录' : '登录原生账号', !st || st.available === false);
    cancelBtn.hidden = !running;
    syncNativeBtn(cancelBtn, NATIVE_STATIC_BTN_LABELS.btnNativeCancelLogin, !running);
    logoutBtn.hidden = !(loggedIn && !running);
    syncNativeBtn(logoutBtn, NATIVE_STATIC_BTN_LABELS.btnNativeLogout, running);
    const submitCodeBtn = $('btnNativeSubmitCode');
    syncNativeBtn(submitCodeBtn, NATIVE_STATIC_BTN_LABELS.btnNativeSubmitCode, false);
    if (!running) stopNativeAuthPollFor(id);
    const safeUrl = running ? safeOfficialLoginUrl(id, login?.url) : '';
    const hasUrl = !!safeUrl;
    loginBox.hidden = !(running && (hasUrl || login?.code || login?.mode === 'paste'));
    urlBox.hidden = !hasUrl;
    const linkEl = $('nativeLoginLink');
    if (hasUrl) {
      $('nativeLoginUrl').textContent = safeUrl;
      linkEl.href = safeUrl;
      linkEl.removeAttribute('aria-disabled');
      linkEl.hidden = false;
    } else {
      $('nativeLoginUrl').textContent = '';
      linkEl.removeAttribute('href');
      linkEl.setAttribute('aria-disabled', 'true');
      linkEl.hidden = true;
    }
    codeBox.hidden = !(running && login?.code);
    $('nativeDeviceCode').textContent = running ? login.code || '' : '';
    syncCountdown('native', $('nativeCountdown'), running, login?.expiresAt);
    const claudeActive = !!(running && login?.mode === 'paste' && safeUrl);
    claudeWrap.hidden = !claudeActive;
    if (!claudeActive) $('nativeClaudeCode').value = '';
    if (running) {
      const pasteHint = nativePasteHints.get(id);
      if (pasteHint && claudeActive) {
        msgEl.textContent = pasteHint.text;
        msgEl.dataset.tone = pasteHint.tone || '';
      } else {
        msgEl.textContent = login?.message || (hasUrl ? '请完成浏览器授权，批准后会自动完成登录' : '正在启动登录流程…');
        msgEl.dataset.tone = '';
      }
    } else if (login?.message) {
      nativePasteHints.delete(id);
      msgEl.textContent = login.error ? `${login.message}${login.error ? `：${login.error}` : ''}` : login.message;
      msgEl.dataset.tone = login.error || /失败/.test(login.message) ? 'err' : (loggedIn && /成功/.test(login.message) ? 'ok' : '');
    } else {
      nativePasteHints.delete(id);
      msgEl.textContent = '';
      msgEl.dataset.tone = '';
    }
  }

  function hasActiveInstallTask() {
    if (!agentsData) return false;
    return agentsData.order.some((id) => {
      const inst = agentsData.agents[id]?.installer;
      const cached = installTaskCache.get(id);
      const st = cached?.status || inst?.task?.status;
      return !!(inst?.busy || st === 'running' || st === 'queued');
    });
  }

  function syncInstallPoll() {
    if (hasActiveInstallTask() && authState.authed && !document.hidden) {
      if (!installPollTimer) {
        installPollTimer = setTimeout(pollInstallTasks, 1200);
      }
    } else {
      clearTimeout(installPollTimer);
      installPollTimer = null;
    }
  }

  async function pollInstallTasks() {
    installPollTimer = null;
    if (!authState.authed || document.hidden) return;
    try {
      const activeIds = (agentsData?.order || []).filter((id) => {
        const inst = agentsData.agents[id]?.installer;
        const cached = installTaskCache.get(id);
        const st = cached?.status || inst?.task?.status;
        return !!(inst?.busy || st === 'running' || st === 'queued');
      });
      if (!activeIds.length) return;
      let anyDone = false;
      await Promise.all(activeIds.map(async (id) => {
        const expectedTaskId = installTaskCache.get(id)?.id || agentsData?.agents?.[id]?.installer?.task?.id || '';
        const r = await api(`/api/agents/install/tasks?agent=${encodeURIComponent(id)}`, { silent: true });
        const latest = r.tasks?.[0];
        if (!latest) return;
        const currentTask = installTaskCache.get(id) || agentsData?.agents?.[id]?.installer?.task || null;
        if (currentTask && expectedTaskId && currentTask.id !== expectedTaskId && latest.id === expectedTaskId) {
          return;
        }
        if (!isSameOrNewerTask(currentTask, latest)) {
          return;
        }
        installTaskCache.set(id, latest);
        if (agentsData?.agents?.[id]?.installer) {
          agentsData.agents[id].installer.task = latest;
          const stillActive = latest.status === 'running' || latest.status === 'queued';
          agentsData.agents[id].installer.busy = stillActive;
          if (!stillActive) anyDone = true;
        }
        if (id === activeAgentId && agentsData?.agents?.[id]) {
          renderAgentInstaller(agentsData.agents[id]);
        }
      }));
      renderAgentList();
      if (anyDone) {
        await loadAgents(false);
      } else {
        syncInstallPoll();
      }
    } catch {
      if (hasActiveInstallTask()) installPollTimer = setTimeout(pollInstallTasks, 2500);
    }
  }

  function applyIncomingInstallTask(id, expectedTaskId, task) {
    if (!id || !task) return false;
    const currentTask = installTaskCache.get(id) || agentsData?.agents?.[id]?.installer?.task || null;
    if (currentTask && expectedTaskId && currentTask.id !== expectedTaskId && task.id === expectedTaskId) {
      return false;
    }
    if (!isSameOrNewerTask(currentTask, task)) {
      return false;
    }
    installTaskCache.set(id, task);
    if (agentsData?.agents?.[id]?.installer) {
      agentsData.agents[id].installer.task = task;
      agentsData.agents[id].installer.busy = task.status === 'running' || task.status === 'queued';
    }
    return true;
  }

  async function triggerInstallAction(action, btn, busyText) {
    const id = activeAgentId;
    const a = agentsData?.agents?.[id];
    if (!id || !a) return;
    const grokScope = '仅清理应用 HOME/.grok/bin 内的 grok、grok-版本号可执行文件和 grok、agent、gork 启动链接。可能影响自行安装的 Grok。保留账号配置、登录态、会话和 Orca 独立副本。请先退出 Grok 并确认已备份。';
    if (action === 'cleanup-grok-bin') {
      if (id !== 'grok' || !confirm(grokScope + '\n\n确定清理吗？')) return;
    } else if (action === 'uninstall' && id === 'grok') {
      if (!confirm('确定卸载控制台托管的 Grok 及包装脚本吗？另会清理原生程序。\n' + grokScope)) return;
    } else if (action === 'uninstall') {
      if (!confirm(`确定要卸载控制台托管安装的 ${a.label} 吗？\n\n仅移除托管目录内的可执行文件与包装脚本，不会删除系统/外部安装，也不会删除该 Agent 的账号配置与登录态。`)) return;
    } else if (action === 'update') {
      if (!confirm(`确定要更新托管安装的 ${a.label}（${a.installer?.package || ''}）吗？\n更新失败时将保留当前可用版本。`)) return;
    }
    const startTaskId = installTaskCache.get(id)?.id || a.installer?.task?.id || '';
    return withBusy(btn, async () => {
      try {
        const r = await api('/api/agents/install', { method: 'POST', body: { agent: id, action } });
        if (r.task && !applyIncomingInstallTask(id, startTaskId, r.task)) {
          return;
        }
        if (action === 'install' || action === 'update') {
          if (!r.task && agentsData?.agents?.[id]?.installer) {
            const currentTask = installTaskCache.get(id) || agentsData.agents[id].installer.task || null;
            if (!currentTask || currentTask.id === startTaskId) {
              agentsData.agents[id].installer.busy = true;
            }
          }
          if (activeAgentId === id) {
            installLogOpenFor = id;
            if (agentsData?.agents?.[id]) renderAgentInstaller(agentsData.agents[id]);
          }
          renderAgentList();
          syncInstallPoll();
        } else {
          await loadAgents(false);
        }
        toast(r.msg || '操作已提交', 3500);
      } catch {}
    }, busyText);
  }

  function updateHomeHint() {
    const a = agentsData?.agents?.[activeAgentId];
    if (!a) return;
    const native = $('drawerAuthMode')?.value === 'native';
    if (native && a.id === 'antigravity') {
      $('drawerHomeHint').textContent = `原生登录优先使用系统密钥环，文件回退目录为 ${a.nativeHome}/.gemini/antigravity-cli/。请以终端检查结果为准。`;
      return;
    }
    $('drawerHomeHint').textContent = native
      ? '原生账号使用 Orca 服务端默认登录目录（home/.claude、home/.codex），与 Orca「设置 → 账户」共享登录态。'
      : `隔离目录：${a.home}`;
  }

  function savedProtocol(agent, relayId) {
    return (agent.relayId === relayId && agent.configured.relayProtocolOverride) || 'auto';
  }

  function updateProtocolHint(agent) {
    const site = relaysState.relays.find(r => r.id === $('drawerRelaySelect').value);
    const select = $('drawerProtocolSelect');
    const hint = $('drawerProtocolHint');
    const fixed = site && site.protocol !== 'auto' ? site.protocol : '';
    const supported = agent.supportedProtocols || [];
    const label = p => PROTOCOL_FULL_LABELS[p] || p;
    const excluded = p => (fixed && p !== fixed) || site?.detectedProtocols?.[p]?.supported === false;
    for (const opt of select.options || []) opt.disabled = opt.value !== 'auto' && !!excluded(opt.value);
    if (agent.id === 'gemini' && !isBtnBusyForAgent($('geminiDiscover'), agent.id)) {
      $('geminiDiscover').disabled = !!fixed && fixed !== 'gemini';
    }
    hint.textContent = '';
    if (!site) return false;
    const choice = select.value || 'auto';
    const protocol = choice === 'auto' ? (fixed || agent.relayAutoProtocols?.[site.id]) : choice;
    let error = '';
    if (fixed && !supported.includes(fixed)) {
      error = `本站仅允许 ${label(fixed)}。此 Agent 支持 ${supported.map(label).join('、')}，请选择兼容的站点。控制台不转换协议。`;
    } else if (fixed && choice !== 'auto' && choice !== fixed) {
      error = `本站限定 ${label(fixed)}，与当前选择冲突。请选择自动跟随站点或换站。`;
    } else if (protocol === null || (protocol && (!supported.includes(protocol) || excluded(protocol)))) {
      error = '已有探测结果排除了所选协议。请核实站点端点或改选兼容站点。';
    } else if (agent.id === 'gemini' && !agent.compatibleRelayIds?.includes(site.id)) {
      error = '请先拉取所选站的 Gemini 原生目录，再选择原生模型。';
    }
    hint.textContent = error || (protocol ? `将使用 ${label(protocol)}。` +
      (site.detectedProtocols?.[protocol]?.supported === true ? '已有成功探测记录。' : '尚未验证此端点，请确认站点和模型支持该协议。') : '');
    return !!error;
  }

  function updateAgentControls() {
    const a = agentsData?.agents?.[activeAgentId];
    if (!a) return;
    const toggle = $('drawerToggleBtn');
    if (toggle) {
      syncBtnBusyAttrs(toggle, a.id);
      if (isBtnBusyForAgent(toggle, a.id)) {
        const entry = getBusyEntryForAgent(toggle, a.id);
        toggle.disabled = true;
        if (entry?.busyText) toggle.textContent = entry.busyText;
      } else {
        toggle.textContent = a.configured.enabled === false ? '启用' : '停用';
        toggle.disabled = !a.configured.path;
      }
    }
    const blocked = updateProtocolHint(a);
    const applyTplBtn = $('drawerApplyTemplateBtn');
    if (applyTplBtn) {
      syncBtnBusyAttrs(applyTplBtn, a.id);
      if (isBtnBusyForAgent(applyTplBtn, a.id)) {
        const entry = getBusyEntryForAgent(applyTplBtn, a.id);
        applyTplBtn.disabled = true;
        if (entry?.busyText) applyTplBtn.textContent = entry.busyText;
      } else {
        applyTplBtn.textContent = '应用到此 Agent';
        applyTplBtn.disabled = blocked || $('drawerAuthMode')?.value === 'native' || !$('drawerRelaySelect').value;
      }
    }
    for (const [btnId, label] of Object.entries(AGENT_STATIC_BTN_LABELS)) {
      const btn = $(btnId);
      if (!btn) continue;
      syncBtnBusyAttrs(btn, a.id);
      if (isBtnBusyForAgent(btn, a.id)) {
        const entry = getBusyEntryForAgent(btn, a.id);
        btn.disabled = true;
        if (entry?.busyText) btn.textContent = entry.busyText;
      } else {
        btn.disabled = btnId === 'drawerTestModelBtn' && blocked;
        btn.textContent = label;
      }
    }
    if ($('drawerAuthMode')?.value === 'native' && NATIVE_LOGIN_AGENTS.has(a.id)) {
      renderNativeAuthPanel();
    } else {
      for (const btnId of ['btnNativeLogin', ...Object.keys(NATIVE_STATIC_BTN_LABELS)]) {
        const btn = $(btnId);
        if (!btn) continue;
        syncBtnBusyAttrs(btn, a.id);
        if (isBtnBusyForAgent(btn, a.id)) {
          const entry = getBusyEntryForAgent(btn, a.id);
          btn.disabled = true;
          if (entry?.busyText) btn.textContent = entry.busyText;
        } else {
          btn.disabled = false;
          if (NATIVE_STATIC_BTN_LABELS[btnId]) btn.textContent = NATIVE_STATIC_BTN_LABELS[btnId];
        }
      }
    }
    syncInstallerButtons(a);
  }

  function setAgentMessage(id, field, text, tone = '') {
    agentMessages.set(id + field, { text, tone });
    if (activeAgentId !== id) return;
    const el = $(field);
    el.textContent = text;
    el.dataset.tone = tone;
    el.scrollTop = 0;
  }

  async function loadAgents(force, triggerBtn = null) {
    const mySeq = ++seq.agents;
    const run = async () => {
      try {
        if (force) {
          const r = await api('/api/agents/rescan', { method: 'POST', body: {} });
          if (mySeq !== seq.agents) return;
          agentsData = {
            ...(agentsData || {}),
            ...r,
            binDir: r.binDir || agentsData?.binDir || '',
            agentsDir: r.agentsDir || agentsData?.agentsDir || '',
            managedDir: r.managedDir || agentsData?.managedDir || '',
            installerRuntime: r.installerRuntime !== undefined ? r.installerRuntime : (agentsData?.installerRuntime || null),
          };
          if (r.changes && r.changes.length) toast(`已接入托管 Agent：${r.changes.map((c) => c.label || c.agent).join('、')}`, 3500);
          else toast('已刷新托管状态');
        } else {
          const r = await api('/api/agents');
          if (mySeq !== seq.agents) return;
          agentsData = r;
        }
        renderAgents();
        refreshRelayImpact();
      } catch {
        if (mySeq === seq.agents && !agentsData) {
          $('agentCount').textContent = '加载失败';
          $('agentEmpty').textContent = '请刷新状态或重新打开页面。';
        }
      }
    };
    if (triggerBtn) return withBusy(triggerBtn, run, '刷新中…');
    return run();
  }

  $('btnRefreshAgents').onclick = () => loadAgents(true, $('btnRefreshAgents'));

  $('agentFilterGroup')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-filter]');
    if (!btn) return;
    agentListFilter = btn.dataset.filter || 'installable';
    document.querySelectorAll('#agentFilterGroup .seg-btn').forEach((b) => {
      const act = b === btn;
      b.classList.toggle('active', act);
      b.setAttribute('aria-pressed', String(act));
    });
    renderAgents();
  });

  $('btnAgentInstall').onclick = () => triggerInstallAction('install', $('btnAgentInstall'), '启动中…');
  $('btnAgentUpdate').onclick = () => triggerInstallAction('update', $('btnAgentUpdate'), '更新中…');
  $('btnGrokCleanup')?.addEventListener('click', () => triggerInstallAction('cleanup-grok-bin', $('btnGrokCleanup'), '清理中…'));
  $('btnAgentUninstall').onclick = () => triggerInstallAction('uninstall', $('btnAgentUninstall'), '卸载中…');
  $('btnAgentRecheck').onclick = () => loadAgents(true, $('btnAgentRecheck'));
  $('btnAgentCancelInstall').onclick = () => {
    const id = activeAgentId;
    if (!id) return;
    const expectedTaskId = installTaskCache.get(id)?.id || agentsData?.agents?.[id]?.installer?.task?.id || '';
    return withBusy($('btnAgentCancelInstall'), async () => {
      try {
        const r = await api('/api/agents/install/cancel', { method: 'POST', body: { agent: id } });
        if (r.task && !applyIncomingInstallTask(id, expectedTaskId, r.task)) {
          return;
        }
        if (activeAgentId === id && agentsData?.agents?.[id]) renderAgentInstaller(agentsData.agents[id]);
        toast(r.msg || '已发送取消信号', 3000);
        syncInstallPoll();
      } catch {}
    }, '取消中…');
  };
  $('btnAgentInstallLog').onclick = async () => {
    const id = activeAgentId;
    if (!id) return;
    if (installLogOpenFor === id) {
      installLogSeq++;
      installLogOpenFor = null;
      if (activeAgentId === id && agentsData?.agents?.[id]) renderAgentInstaller(agentsData.agents[id]);
      return;
    }
    const myLogSeq = ++installLogSeq;
    const startTaskId = installTaskCache.get(id)?.id || agentsData?.agents?.[id]?.installer?.task?.id || '';
    installLogOpenFor = id;
    if (agentsData?.agents?.[id]) renderAgentInstaller(agentsData.agents[id]);
    try {
      const r = await api(`/api/agents/install/tasks?agent=${encodeURIComponent(id)}`, { silent: true });
      const latest = r.tasks?.[0];
      if (!latest || myLogSeq !== installLogSeq) return;
      if (!applyIncomingInstallTask(id, startTaskId, latest)) return;
    } catch {}
    if (myLogSeq === installLogSeq && activeAgentId === id && agentsData?.agents?.[id]) {
      renderAgentInstaller(agentsData.agents[id]);
    }
  };

  $('agentSearch').addEventListener('input', renderAgentList);
  $('agentsList').addEventListener('click', e => {
    const btn = e.target.closest('button[data-agent]');
    if (!btn) return;
    if (btn.dataset.agent !== activeAgentId) installLogSeq++;
    populateAgentDetail(btn.dataset.agent);
    for (const row of $('agentsList').querySelectorAll('button[data-agent]')) {
      row.setAttribute('aria-current', String(row === btn));
    }
    $('tab-agents').classList.add('show-detail');
    if (smallScreen.matches) $('agentBack').focus({ preventScroll: true });
    else if (!e.detail) $('agentTitle').focus({ preventScroll: true });
    window.scrollTo(0, 0);
  });

  function backToAgents() {
    $('tab-agents').classList.remove('show-detail');
    (agentRow(activeAgentId) || $('agentSearch')).focus();
  }
  $('agentBack').onclick = backToAgents;
  $('agentDetail').addEventListener('keydown', e => {
    if (e.key === 'Escape' && !smallScreen.matches) backToAgents();
  });
  for (const id of [...cliFields, ...bindingFields, ...modeFields]) {
    const el = $(id);
    el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', () => {
      rememberField(id);
      if (id === 'drawerModelOverride') $('drawerSourceModel').value = '';
      if (id === 'drawerProtocolSelect') updateAgentControls();
      if (id === 'drawerRelaySelect') {
        $('drawerProtocolSelect').value = savedProtocol(agentsData.agents[activeAgentId], el.value);
        rememberField('drawerProtocolSelect');
        $('drawerModelOverride').value = '';
        rememberField('drawerModelOverride');
        modelSearch.value = '';
        filterModels();
        updateAgentControls();
      }
      if (id === 'drawerAuthMode') {
        syncAuthModeUI();
        updateHomeHint();
        updateAgentControls();
        setAgentMessage(activeAgentId, 'modelMsg', '');
        const agentId = activeAgentId;
        if ($('drawerAuthMode').value === 'native' && NATIVE_LOGIN_AGENTS.has(agentId)) loadNativeAuthStatus(agentId, false);
      }
      if (bindingFields.includes(id) || id === 'drawerEnv') setAgentMessage(activeAgentId, 'modelMsg', '');
      if (activeAgentId) guideAgent(agentsData.agents[activeAgentId]);
    });
  }
  $('drawerApplyTemplateBtn').onclick = () => {
    const id = activeAgentId;
    if (!id) return;
    const relayId = $('drawerRelaySelect').value;
    if (!relayId) return toast('请先新增一个中转站', 3000);
    const protocol = $('drawerProtocolSelect')?.value || 'auto';
    const model = ($('drawerModelOverride')?.value || '').trim();
    const relayObj = (relaysState.relays || []).find((r) => r.id === relayId);
    const label = agentsData?.agents?.[id]?.label || id;
    if (!confirm(`确定将中转站「${relayObj?.name || relayId}」应用到 ${label} 吗？`)) return;
    const submitted = [...bindingFields, 'drawerAuthMode'].map(field => [field, $(field).value]);
    return withBusy($('drawerApplyTemplateBtn'), async () => {
      setAgentMessage(id, 'modelMsg', '');
      try {
        const body = { agent: id, protocol };
        // Clearing an existing override explicitly restores the site default.
        if (model || agentsData.agents[id].relayModelOverride) body.model = model;
        const r = await api(`/api/relays/${encodeURIComponent(relayId)}/apply`, { method: 'POST', body });
        // 接口也会以 HTTP 200 返回跳过的对象，留住尚未生效的选择。
        if (Array.isArray(r.applied) && !r.applied.includes(id)) {
          const reason = r.skipped?.find(item => item.agent === id)?.reason;
          setAgentMessage(id, 'modelMsg', reason || '未应用，请确认已配置并启用此 Agent。', 'err');
          return;
        }
        setAgentMessage(id, 'modelMsg', r.msg || '已应用中转站', 'ok');
        toast(r.msg || '已应用中转站', 3500);
        finishSave(id, submitted);
        await loadRelays();
        await loadAgents(false);
      } catch (err) { setAgentMessage(id, 'modelMsg', err?.message || '应用失败'); }
    }, '应用中…');
  };
  $('drawerTestBtn').onclick = () => {
    const id = activeAgentId;
    if (!id) return;
    return withBusy($('drawerTestBtn'), async () => {
      setAgentMessage(id, 'drawerMsg', '正在测试 CLI 运行…');
      try {
        const r = await api('/api/agents/test', { method: 'POST', body: { agent: id } });
        const msg = r.ok ? `测试通过（${r.ms} ms）：${r.output || '无输出'}` : `测试失败（code ${r.code}）：${r.output || ''}`;
        setAgentMessage(id, 'drawerMsg', msg, r.ok ? 'ok' : 'err');
        toast(r.ok ? '测试通过' : '测试失败', 3000);
      } catch (err) { setAgentMessage(id, 'drawerMsg', err?.message || '测试请求失败', 'err'); }
    }, '测试中…');
  };
  $('drawerTestModelBtn').onclick = () => {
    const id = activeAgentId;
    if (!id) return;
    let env;
    try { env = textToEnv($('drawerEnv').value); } catch (err) {
      setAgentMessage(id, 'modelMsg', err.message, 'err');
      toast(err.message, 3500);
      return;
    }
    const relayId = $('drawerRelaySelect')?.value || '';
    if (!relayId && agentDrafts.get(id)?.has('drawerRelaySelect')) return toast('原中转站已移除，请重新选择');
    const relayProtocol = $('drawerProtocolSelect')?.value || 'auto';
    const relayModel = ($('drawerModelOverride')?.value || '').trim();
    const tested = [...bindingFields, 'drawerEnv'].map(field => [field, $(field).value]);
    const isCurrent = () => id === activeAgentId && tested.every(([field, value]) => $(field).value === value);
    const showResult = (msg, tone) => {
      if (id !== activeAgentId || isCurrent()) setAgentMessage(id, 'modelMsg', msg, tone);
    };
    return withBusy($('drawerTestModelBtn'), async () => {
      setAgentMessage(id, 'modelMsg', '正在测试模型连通性…');
      try {
        const body = { id, env };
        if (relayId) body.relayId = relayId;
        if (relayProtocol) body.relayProtocol = relayProtocol;
        if (relayModel) body.relayModel = relayModel;
        const r = await api('/api/agents/test-model', { method: 'POST', body });
        const protoLabel = PROTOCOL_LABELS[r.protocol] || r.protocol || '—';
        const parts = [
          r.ok ? '模型连通正常' : '模型测试失败',
          r.ms != null ? `${r.ms} ms` : '',
          `协议：${protoLabel}`,
          r.model ? `模型：${r.model}` : '',
        ].filter(Boolean).join(' · ');
        const msg = r.msg ? `${parts}\n${r.msg}` : parts;
        showResult(msg, r.ok ? 'ok' : 'err');
        if (isCurrent() && activeTab === 'agents') toast(r.ok ? `模型连通（${r.ms} ms）` : '模型测试失败', 3500);
      } catch (err) {
        showResult(err?.message || '模型测试请求失败', 'err');
      }
    }, '测试中…');
  };
  $('drawerToggleBtn').onclick = () => {
    const id = activeAgentId;
    if (!id) return;
    const a = agentsData?.agents?.[id];
    if (!a) return;
    const enabling = a.configured.enabled === false;
    if (agentDrafts.has(id)) return toast('请先保存或放弃当前修改');
    return withBusy($('drawerToggleBtn'), async () => {
      setAgentMessage(id, 'drawerMsg', '');
      try {
        const body = enabling
          ? { agent: id, path: a.configured.path, enabled: true, homeMode: 'isolated' }
          : { agent: id, path: a.configured.path, enabled: false };
        const r = await api('/api/agents/save', { method: 'POST', body });
        setAgentMessage(id, 'drawerMsg', r.msg || (enabling ? '已启用' : '已停用'));
        toast(r.msg || (enabling ? '已启用' : '已停用'));
        await loadAgents(false);
      } catch (err) { setAgentMessage(id, 'drawerMsg', err?.message || '操作失败'); }
    }, enabling ? '启用中…' : '停用中…');
  };
  $('drawerSaveBtn').onclick = () => {
    const id = activeAgentId;
    if (!id) return;
    let env;
    try { env = textToEnv($('drawerEnv').value); } catch (err) { toast(err.message, 3500); return; }
    const suspiciousKey = hasSuspiciousPartialMask(env, agentsData?.agents?.[id]?.configured?.maskedEnvKeys);
    if (suspiciousKey && !confirm(`检测到 ${suspiciousKey} 的值似乎是不完整的脱敏占位符（••••••••）。确定将其作为新值保存吗？`)) return;
    const a = agentsData?.agents?.[id];
    const p = (a?.configured?.path || a?.installer?.managedPath || '').trim();
    const authMode = $('drawerAuthMode').value === 'native' ? 'native' : 'relay';
    if (!p) { toast('请先点击「一键安装」完成托管安装', 3000); return; }
    const submitted = [...cliFields, ...modeFields].map(field => [field, $(field).value]);
    return withBusy($('drawerSaveBtn'), async () => {
      setAgentMessage(id, 'drawerMsg', '');
      try {
        const r = await api('/api/agents/save', { method: 'POST', body: { agent: id, path: p, env, enabled: true, homeMode: 'isolated', authMode } });
        const m = r.msg || '已保存';
        setAgentMessage(id, 'drawerMsg', m);
        toast(m, 3500);
        finishSave(id, submitted);
        await loadAgents(false);
      } catch (err) { setAgentMessage(id, 'drawerMsg', err?.message || '保存失败'); }
    }, '保存中…');
  };
  // ---------- 多中转站列表与抽屉 ----------
  function probeBadge(d) {
    if (d.supported === true) return { cls: 'ok', label: '支持', short: '✓' };
    if (d.supported === false) return { cls: 'err', label: '不支持', short: '✕' };
    return { cls: 'warn', label: d.authError ? '未知（认证失败）' : '未知', short: '未知' };
  }

  function renderProbeResults(detected) {
    const box = $('tplProbeResults');
    if (!box) return;
    const order = ['openai-responses', 'openai-chat', 'anthropic-messages', 'gemini'];
    const items = [];
    for (const p of order) {
      const d = detected?.[p];
      if (!d) continue;
      const { cls, label } = probeBadge(d);
      items.push(`<div class="probe-item"><span class="badge ${cls}">${esc(PROTOCOL_LABELS[p])} · ${esc(label)}</span><span class="reason">${esc(d.reason || '')}</span></div>`);
    }
    box.innerHTML = items.join('');
  }

  function renderRelaysList() {
    const list = relaysState.relays || [];
    const badge = $('tplBadge');
    if (badge) {
      badge.textContent = list.length ? `已配置 ${list.length} 个` : '未配置';
      badge.className = 'badge' + (list.length ? ' ok' : '');
    }
    const container = $('relaysList');
    if (!container) return;
    if (!list.length) {
      container.innerHTML = '<div class="empty-state">尚未配置中转站。点击右上角「新增中转站」添加第一个 API 端点（支持 OpenAI Responses、Chat Completions、Anthropic Messages、Google Gemini）。</div>';
      return;
    }
    container.innerHTML = list.map((r) => {
      const protoBadges = [];
      for (const p of ['openai-responses', 'openai-chat', 'anthropic-messages', 'gemini']) {
        const d = r.detectedProtocols?.[p];
        if (!d) continue;
        const { cls, short } = probeBadge(d);
        protoBadges.push(`<span class="badge ${cls}">${esc(PROTOCOL_LABELS[p])} ${short}</span>`);
      }
      const boundCount = Array.isArray(r.boundAgents) ? r.boundAgents.length : 0;
      return `
      <div class="relay-row" data-relay-id="${esc(r.id)}">
        <div class="relay-row-info">
          <div class="relay-row-title">
            <span class="name">${esc(r.name)}</span>
            ${r.isDefault ? '<span class="badge ok">默认</span>' : ''}
            <span class="badge info">${esc(PROTOCOL_LABELS[r.protocol] || r.protocol)}</span>
            ${boundCount ? `<span class="badge">已绑 ${boundCount} 个</span>` : ''}
          </div>
          <div class="relay-row-meta">
            <span class="mono">${esc(hostOfUrl(r.baseUrl))}</span>
            <span>模型：<span class="mono">${esc(r.model || '未选择')}</span></span>
            ${protoBadges.join('')}
          </div>
        </div>
        <div class="relay-row-actions">
          ${r.isDefault ? '' : `<button class="ghost small" type="button" data-relay-act="default" data-relay-id="${esc(r.id)}">设为默认</button>`}
          <button class="ghost small" type="button" data-relay-act="apply" data-relay-id="${esc(r.id)}">应用到全部</button>
          <button class="ghost small" type="button" data-relay-act="edit" data-relay-id="${esc(r.id)}">编辑</button>
          <button class="danger small" type="button" data-relay-act="delete" data-relay-id="${esc(r.id)}">删除</button>
        </div>
      </div>`;
    }).join('');
  }

  // Preview only public fields. Mirror resolveAgentProtocol: unknown is not an explicit rejection.
  function previewBinding(a, site, same) {
    const supported = a.supportedProtocols || [];
    const fixed = site.protocol === 'auto' ? '' : site.protocol;
    const override = same && a.configured.relayProtocolOverride;
    const explicit = override && override !== 'auto' ? override : '';
    const label = p => PROTOCOL_LABELS[p] || p;
    if (fixed && !supported.includes(fixed)) {
      return { reason: `站点限定 ${label(fixed)}，仅支持 ${supported.map(label).join(' / ')}` };
    }
    if (fixed && explicit && fixed !== explicit) return { reason: `已指定 ${label(explicit)}，与站点限制冲突` };
    const order = [...new Set([a.defaultProtocol, ...supported].filter(p => supported.includes(p)))];
    const support = p => {
      const v = site.detectedProtocols?.[p];
      if (!v || v.partial || v.authError) return null;
      const status = Number(v.status);
      if ([401, 403, 408, 429].includes(status) || (status >= 500 && status !== 501)) return null;
      if (v.supported === false && ((status === 0 && v.reason) ||
        ([400, 404, 422].includes(status) && /model|模型/i.test(v.reason)))) return null;
      return v.supported;
    };
    const protocol = explicit || fixed || order.find(p => support(p) === true) || order.find(p => support(p) !== false);
    if (!protocol || !supported.includes(protocol) || support(protocol) === false) return { reason: '没有兼容协议或已有探测明确不支持' };
    const specified = same && a.relayModelOverride;
    const model = specified || site.model;
    let list = site.models || [];
    let selected = model;
    if (a.id === 'gemini') {
      if (site.uncertainDiscovery) return { reason: '连接已修改，原生目录待确认', uncertain: true };
      if (site.geminiDiscovery?.failed) return { reason: 'Gemini 原生目录上次拉取失败' };
      list = site.geminiDiscovery?.models || [];
      if (!list.length && fixed !== 'gemini') return { reason: '缺少 Gemini 原生目录' };
      const hit = list.find(m => m.id === model || m.rawId === model);
      if (specified && list.length && !hit) return { reason: '指定模型不在 Gemini 原生目录' };
      selected = specified || hit?.rawId || list[0]?.rawId || model;
    }
    const raw = list.find(m => m.id === selected)?.rawId || selected;
    if (!raw) return { reason: '尚未选择默认模型' };
    if (a.id === 'gemini') {
      const id = raw.replace(/^models\//, '');
      if (raw.length > 200 || id.startsWith('models/') || id.split('/').some(part => !/^[\w-][\w.~-]*$/.test(part))) {
        return { reason: 'Gemini 模型 ID 无效' };
      }
    }
    return { model: raw, protocol };
  }

  function renderRelayImpact() {
    const saved = relaysState.relays.find(r => r.id === editingRelayId);
    const draft = {
      id: editingRelayId, name: $('tplName').value.trim().slice(0, 80) || '未命名中转站',
      model: $('tplModelManual').value.trim() || $('tplModel').value.trim(), protocol: $('tplProtocol').value,
      models: relayModelsCache, detectedProtocols: relayDetectedCache,
      geminiDiscovery: relayPreviewId ? { models: relayModelsCache } : saved?.geminiDiscovery,
      uncertainDiscovery: relayConnectionEdited && !relayPreviewId && !!saved?.geminiDiscovery,
    };
    const title = s => `${s.name}（${s.id || '新建'}）`;
    const hits = [], skipped = [];
    let blocked = !agentsData?.order?.length ? '等待 Agent 列表加载' : editingRelayId && !saved ? '原站点不存在，请刷新' : '';
    for (const id of agentsData?.order || []) {
      const a = agentsData.agents?.[id];
      if (!a) { blocked = 'Agent 列表不完整，请刷新'; continue; }
      const batch = a.batch;
      const skip = reason => skipped.push(`${a.label}：${reason}`);
      if (!a.configured.path) { skip('尚未接入'); continue; }
      if (a.configured.enabled === false) { skip('已停用'); continue; }
      if (!batch) { blocked = '批量资格信息不完整，请刷新'; skip('待核实'); continue; }
      if (!batch.managed) { skip('非托管安装'); continue; }
      if (batch.native) { skip('使用原生账号'); continue; }
      // Editing updates bindings and refreshes eligible multi-provider catalogs; it never moves their primary site.
      const refresh = editingRelayId && batch.relayId !== editingRelayId;
      if (refresh && !batch.refresh) { skip('未绑定此站'); continue; }
      const primaryId = batch.relayId || relaysState.defaultRelayId || relaysState.relays[0]?.id;
      const target = refresh && primaryId !== editingRelayId ? relaysState.relays.find(r => r.id === primaryId) : draft;
      if (!target || target.configured === false) { skip('主站不存在或未配置'); continue; }
      const result = previewBinding(a, target, !!target.id && batch.relayId === target.id);
      if (result.reason) {
        if (result.uncertain) blocked = '请重新确认 Gemini 原生目录或仅保存';
        skip(result.reason); continue;
      }
      const oldSite = a.relayId ? `${a.relayName || '原站'}（${a.relayId}）` : '未绑定';
      const from = [oldSite, a.relayModel, PROTOCOL_LABELS[a.relayProtocol]].filter(Boolean).join(' · ');
      const to = `${title(target)} · ${result.model} · ${PROTOCOL_LABELS[result.protocol] || result.protocol}`;
      hits.push({ id, label: a.label, text: `${from} → ${to}${refresh ? '（刷新多站目录）' : ''}`,
        target: { agent: id, model: result.model, protocol: result.protocol } });
    }
    const defaultId = draft.models.find(m => m.id === draft.model)?.rawId || draft.model;
    const summary = `${title(draft)} · ${defaultId || '未选模型'} · ${PROTOCOL_LABELS[draft.protocol]} · 预计应用 ${hits.length} 个 Agent，跳过 ${skipped.length} 个`;
    if (!editingRelayId && !agentsData?.batchRevision && !blocked) blocked = '批量预览缺少版本信息，请刷新后再确认';
    if (!draft.model && !blocked) blocked = '请先选择或填写默认模型';
    $('tplImpactCount').textContent = summary + (blocked ? `。${blocked}` : !hits.length ? '。无可应用对象，可仅保存。' : '');
    $('tplImpactTargets').innerHTML = hits.map(h => `<li data-impact-agent="${esc(h.id)}">${esc(h.label)}<span>${esc(h.text)}</span></li>`).join('');
    const details = $('tplImpactSkipped');
    details.hidden = !skipped.length;
    details.querySelector('summary').textContent = `跳过原因（${skipped.length}）`;
    details.querySelector('ul').innerHTML = skipped.map(s => `<li>${esc(s)}</li>`).join('');
    const allowed = !blocked && hits.length > 0;
    $('btnTplSave').disabled = relaySaving || !allowed;
    return allowed && {
      message: `确认保存并${editingRelayId ? '同步绑定' : '应用到全部符合条件的 Agent'}？\n${summary}\n${hits.map(h => `${h.label}：${h.text}`).join('\n')}\n取消不会保存。`,
      batch: { revision: agentsData.batchRevision, targets: hits.map(h => h.target) },
    };
  }

  function showRelayChoice() {
    const manual = $('tplModelManual').value.trim();
    const model = manual || $('tplModel').value;
    $('tplChoice').textContent = model ? `将保存：${model}（${manual ? '手动填写' : '目录选择'}）`
      : '请选择默认模型或直接填写模型 ID。拉不到目录不一定代表模型不可用。';
  }

  function populateRelayModels(models, current) {
    const select = $('tplModel');
    relayModelsCache = models;
    const selected = models.find(m => m.id === current || m.rawId === current);
    select.innerHTML = '<option value="">请选择模型</option>' + models.map(m =>
      `<option value="${esc(m.id)}">${esc(m.name && m.name !== m.id ? m.name + ' — ' + m.id : m.id)}</option>`).join('');
    select.disabled = !models.length;
    select.value = selected?.id || '';
    // Do not silently replace the previous model with the first directory entry.
    $('tplModelManual').value = selected ? '' : current;
    showRelayChoice();
  }

  function invalidateRelayModels(msg) {
    relayModelsCache = [];
    relayPreviewId = null;
    relayDetectedCache = {};
    relayResolvedAuthCache = null;
    const sel = $('tplModel');
    if (sel) {
      sel.innerHTML = '<option value="">请重新点「拉取模型」或手动输入</option>';
      sel.disabled = true;
    }
    renderProbeResults({});
    if (msg && $('tplHint')) $('tplHint').textContent = msg;
  }

  function openRelayDrawer(relay = null, opener = null) {
    relayFetchGeneration++;
    editingRelayId = relay ? relay.id : null;
    $('tplCodexOverrides').value = Object.keys(relay?.codexOverrides || {}).length
      ? JSON.stringify(relay.codexOverrides, null, 2) : '';
    $('btnTplSave').textContent = relay ? '保存并同步绑定' : '保存并应用到全部';
    $('relayDrawerTitle').textContent = relay ? `编辑中转站：${relay.name}` : '新增中转站';
    $('tplName').value = relay?.name || '';
    $('tplUrl').value = relay?.baseUrl || '';
    $('tplProxy').value = relay?.proxy || '';
    $('tplAuth').value = relay?.auth || 'auto';
    $('tplProtocol').value = relay?.protocol || 'auto';
    $('tplKey').placeholder = relay?.hasKey ? '已配置（留空保持不变）' : 'sk-...';
    $('tplKey').value = '';
    relayDetectedCache = relay?.detectedProtocols ? { ...relay.detectedProtocols } : {};
    relayResolvedAuthCache = relay?.resolvedAuth || null;
    renderProbeResults(relayDetectedCache);
    relayPreviewId = null;
    relayConnectionEdited = false;
    populateRelayModels(relay?.models || [], relay?.model || '');
    $('tplImpactSkipped').open = false;
    renderRelayImpact();
    $('tplHint').textContent = relay ? `已缓存 ${relayModelsCache.length} 个模型。仅保存不会同步到 Agent。` : '仅保存可先建站，之后再单独选择要接入的 Agent。';
    relayDirty = false;
    openDrawer($('relayDrawer'), opener || $('btnOpenRelayDrawer'), $('tplName'));
  }

  for (const id of ['tplUrl', 'tplAuth', 'tplProxy', 'tplKey', 'tplProtocol']) {
    const el = $(id);
    el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', () => {
      relayDirty = true;
      relayFetchGeneration++;
      if (id === 'tplProtocol') {
        $('tplModelManual').value ||= $('tplModel').value;
      } else {
        relayConnectionEdited = true;
        $('tplCodexOverrides').value = '';
      }
      invalidateRelayModels('连接参数已修改，请重新拉取目录或手动填写模型 ID。');
      showRelayChoice();
    });
  }
  for (const id of ['tplName', 'tplCodexOverrides', 'tplModel', 'tplModelManual']) {
    const el = $(id);
    el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', () => {
      relayDirty = true;
      if (id !== 'tplModel' && id !== 'tplModelManual') return;
      relayFetchGeneration++;
      if (id === 'tplModel') $('tplModelManual').value = '';
      else if (el.value.trim()) $('tplModel').value = '';
      relayDetectedCache = {};
      renderProbeResults({});
      $('tplHint').textContent = '已更换模型，尚未验证该模型的调用协议。';
      showRelayChoice();
    });
  }

  function refreshRelayImpact() {
    if (!relaySaving && $('relayDrawer').classList.contains('show')) renderRelayImpact();
  }
  $('relayForm').addEventListener('input', e => {
    if (e.target.tagName !== 'SELECT') refreshRelayImpact();
  });
  $('relayForm').addEventListener('change', e => {
    if (e.target.tagName === 'SELECT') refreshRelayImpact();
  });

  async function loadRelays() {
    const mySeq = ++seq.relays;
    try {
      const r = await api('/api/relays');
      if (mySeq !== seq.relays) return;
      relaysState = { defaultRelayId: r.defaultRelayId || '', relays: Array.isArray(r.relays) ? r.relays : [] };
      renderRelaysList();
      refreshRelayImpact();
      if (activeAgentId) {
        populateAgentDetail(activeAgentId);
      }
    } catch {
      if (mySeq !== seq.relays) return;
      toast('中转站列表加载失败，当前显示可能不是最新数据', 3500);
      if (!relaysState.relays.length && $('relaysList')) {
        $('relaysList').innerHTML = '<div class="faint">中转站列表加载失败，请刷新重试（这不代表尚未配置中转站）。</div>';
      }
    }
  }

  $('btnOpenRelayDrawer').onclick = () => openRelayDrawer(null, $('btnOpenRelayDrawer'));
  $('relayDrawerClose').onclick = () => closeDrawer($('relayDrawer'));
  $('relayDrawerCancel').onclick = () => closeDrawer($('relayDrawer'));
  $('relayDrawer').addEventListener('click', (e) => { if (e.target === $('relayDrawer')) closeDrawer($('relayDrawer')); });

  $('relaysList')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-relay-act]');
    if (!btn) return;
    const id = btn.dataset.relayId;
    const act = btn.dataset.relayAct;
    const relay = (relaysState.relays || []).find((r) => r.id === id);
    if (!relay) return;
    if (act === 'edit') {
      openRelayDrawer(relay, btn);
      return;
    }
    if (act === 'default') {
      return withBusy(btn, async () => {
        try {
          const r = await api(`/api/relays/${encodeURIComponent(id)}/default`, { method: 'POST', body: {} });
          toast(r.msg || '已设为默认');
          await loadRelays();
          await loadAgents(false);
        } catch {}
      }, '设置中…');
    }
    if (act === 'apply') {
      if (!confirm(`确定将中转站「${relay.name}」应用到全部已启用 Agent 吗？`)) return;
      return withBusy(btn, async () => {
        try {
          const r = await api(`/api/relays/${encodeURIComponent(id)}/apply`, { method: 'POST', body: {} });
          toast(r.msg || '已应用到全部 Agent', 4000);
          await loadRelays();
          await loadAgents(false);
        } catch {}
      }, '应用中…');
    }
    if (act === 'delete') {
      if (!confirm(`确定删除中转站「${relay.name}」吗？同时会从 dsh / Codex / OpenCode 移除对应 provider 与凭据。`)) return;
      return withBusy(btn, async () => {
        try {
          let resp = await fetch(BASE + `/api/relays/${encodeURIComponent(id)}`, {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json', ...CONSOLE_HEADER },
            credentials: 'same-origin',
            body: JSON.stringify({}),
          });
          let data = await resp.json().catch(() => ({}));
          if (resp.status === 409 && data.code === 'RELAY_IN_USE') {
            if (!confirm(`${data.msg}\n是否仍强制删除并解绑这些 Agent？`)) return;
            data = await api(`/api/relays/${encodeURIComponent(id)}`, { method: 'DELETE', body: { force: true } });
          } else if (!resp.ok) {
            toast(data.msg || '删除失败', 3500);
            return;
          }
          toast(data.msg || '已删除', 3000);
          await loadRelays();
          await loadAgents(false);
        } catch {}
      }, '删除中…');
    }
  });

  async function fetchTemplateModels() {
    const generation = ++relayFetchGeneration;
    const url = $('tplUrl').value.trim();
    const key = $('tplKey').value.trim();
    const auth = $('tplAuth').value;
    const proxy = $('tplProxy').value.trim();
    const protocol = $('tplProtocol').value;
    if (!url) { toast('请填写 API 地址', 3000); return; }
    $('tplHint').textContent = '正在拉取模型…';
    const endpoint = editingRelayId ? `/api/relays/${encodeURIComponent(editingRelayId)}/models` : '/api/relay/models';
    const body = { baseUrl: url, apiKey: key, auth, proxy, protocol, previewOnly: true, ...(editingRelayId ? {} : { draftOnly: true }) };
    await withBusy($('btnTplFetch'), async () => {
      try {
        const r = await api(endpoint, { method: 'POST', body, silent: true });
        if (generation !== relayFetchGeneration) return;
        if (!r.ok || !Array.isArray(r.models) || !r.models.length) throw new Error(r.msg || '目录为空或暂不可用');
        const current = $('tplModelManual').value.trim() || $('tplModel').value;
        populateRelayModels(r.models, current);
        relayPreviewId = r.previewId || null;
        refreshRelayImpact();
        if (r.resolvedAuth) relayResolvedAuthCache = r.resolvedAuth;
        relayDirty = true;
        $('tplHint').textContent = '目录可读不代表模型可调用。';
        $('tplChoice').textContent = `已获取 ${r.models.length} 个模型。` + (current ? $('tplChoice').textContent : '请选择默认模型。');
      } catch (err) {
        if (generation !== relayFetchGeneration) return;
        $('tplHint').textContent = `${err.message || '拉取失败'}。未更改当前选择，可手动填写模型 ID。`;
        $('tplHint').scrollIntoView({ block: 'nearest' });
      }
    }, '拉取中…');
  }

  async function probeTemplateProtocols() {
    const url = $('tplUrl').value.trim();
    const key = $('tplKey').value.trim();
    const auth = $('tplAuth').value;
    const proxy = $('tplProxy').value.trim();
    const model = $('tplModelManual').value.trim() || $('tplModel').value.trim();
    if (!url) return toast('请先填写 API 地址', 3000);
    if (!model) return toast('请先选择或手动填写一个模型 ID 再探测协议', 3500);
    const protocol = $('tplProtocol').value;
    const saved = relaysState.relays.find(r => r.id === editingRelayId);
    if (saved && saved.protocol !== protocol) return toast('请先仅保存站点协议，再探测。');
    $('tplHint').textContent = `正在使用模型 ${model} 探测${protocol === 'auto' ? '四类协议' : PROTOCOL_LABELS[protocol]}端点…`;
    const endpoint = editingRelayId ? `/api/relays/${encodeURIComponent(editingRelayId)}/probe` : '/api/relay/probe';
    const body = { baseUrl: url, apiKey: key, auth, proxy, model, protocol, previewOnly: true, ...(editingRelayId ? {} : { draftOnly: true }) };
    const generation = ++relayFetchGeneration;
    await withBusy($('btnTplProbe'), async () => {
      try {
        const r = await api(endpoint, { method: 'POST', body, silent: true });
        if (generation !== relayFetchGeneration) return;
        if (!r.ok) {
          $('tplHint').textContent = r.msg || '探测失败';
          return;
        }
        relayDetectedCache = r.detectedProtocols || {};
        refreshRelayImpact();
        if (r.resolvedAuth) relayResolvedAuthCache = r.resolvedAuth;
        renderProbeResults(relayDetectedCache);
        relayDirty = true;
        const okList = Object.entries(relayDetectedCache).filter(([, v]) => v?.supported === true).map(([k]) => PROTOCOL_LABELS[k] || k);
        $('tplHint').textContent = okList.length ? `探测完成：支持 ${okList.join(' / ')}。` : '探测完成：未检测到明确支持的协议，请检查地址、Key 或模型 ID。';
        $('tplHint').scrollIntoView({ block: 'nearest' });
        toast('协议探测完成', 2500);
      } catch (err) {
        if (generation !== relayFetchGeneration) return;
        $('tplHint').textContent = err?.message || '探测失败';
      }
    }, '探测中…');
  }

  async function saveRelayForm(syncAfter = false) {
    if (relaySaving || !$('relayDrawer').classList.contains('show')) return;
    const name = $('tplName').value.trim() || '未命名中转站';
    const baseUrl = $('tplUrl').value.trim();
    const auth = $('tplAuth').value;
    const protocol = $('tplProtocol').value;
    const manualModel = $('tplModelManual').value.trim();
    const model = manualModel || $('tplModel').value.trim();
    if (!baseUrl) { toast('请填写 API 地址', 3000); return; }
    if (!model) { toast('请拉取并选择模型，或在下方手动输入模型 ID', 3500); return; }
    let codexOverrides;
    try { codexOverrides = JSON.parse($('tplCodexOverrides').value.trim() || '{}'); }
    catch { toast('Codex 思考档位需要有效的 JSON 对象', 3500); return; }
    const impact = syncAfter && renderRelayImpact();
    if (syncAfter && (!impact || !confirm(impact.message))) return;
    const confirmedBatch = !editingRelayId && impact ? impact.batch : null;
    const apiKey = $('tplKey').value.trim();
    const proxy = $('tplProxy').value.trim();
    const models = [...relayModelsCache];
    if (!models.some((m) => m.id === model || m.rawId === model)) {
      models.unshift({ id: model, rawId: model, name: model, contextWindow: null, maxOutputTokens: null });
    }
    const payload = {
      name,
      baseUrl,
      apiKey,
      auth,
      protocol,
      proxy,
      model,
      models,
      codexOverrides,
      detectedProtocols: relayDetectedCache,
      resolvedAuth: relayResolvedAuthCache,
      previewId: relayPreviewId,
    };
    const btn = syncAfter ? $('btnTplSave') : $('btnTplSaveOnly');
    return withBusy(btn, async () => {
      relayFetchGeneration++;
      relaySaving = true;
      $('relayForm').inert = true;
      $('relayDrawerClose').disabled = true;
      const request = new AbortController();
      const timeout = setTimeout(() => request.abort(), 60000);
      const save = async (path, method, body) => {
        const result = await api(path, { method, body, signal: request.signal, noRedirect: method === 'POST' });
        if (result.ok !== true) throw Error('未确认保存结果，请刷新列表核对后再操作。');
        return result;
      };
      try {
        let r;
        if (editingRelayId) {
          r = await save(`/api/relays/${encodeURIComponent(editingRelayId)}`, 'PUT', { ...payload, reapplyBound: syncAfter });
        } else {
          if (confirmedBatch) Object.assign(payload, { applyOnCreate: true, confirmedBatch });
          r = await save('/api/relays', 'POST', payload);
          if (!r.relay?.id) throw Error('缺少创建回执');
          if (confirmedBatch) {
            const complete = r.syncState === 'applied' && Array.isArray(r.applied) &&
              r.applied.length === confirmedBatch.targets.length && confirmedBatch.targets.every(t => r.applied.includes(t.agent));
            if (!complete && (!['partial', 'failed'].includes(r.syncState) || !r.msg)) {
              // An older server can acknowledge creation without supporting simultaneous apply.
              r.syncState = 'unknown';
              r.msg = '中转站已创建，应用结果未确认。请核对各 Agent 配置，不要重复建站。';
            }
          }
        }
        $('relaySyncResult').textContent = (confirmedBatch && r.syncState !== 'applied') || r.skipped?.length ? r.msg : '';
        toast(r.msg || '已保存中转站', 4000);
        closeDrawer($('relayDrawer'), true);
      } catch (err) {
        const rejected = err.code === 'CREATE_FAILED' || [400, 401, 403, 409, 413, 415].includes(err.status);
        if (!editingRelayId && !rejected) {
          const message = `${request.signal.aborted ? '请求超时，' : ''}创建结果未知。请先核对站点列表和 Agent 绑定，不要重复建站。`;
          $('relaySyncResult').textContent = message;
          toast(message, 6000);
          closeDrawer($('relayDrawer'), true);
        } else {
          $('tplHint').textContent = request.signal.aborted ? '保存超时，请先刷新列表核对结果，避免重复建站。'
            : err.message || '保存或同步失败，请核对当前站点与绑定。';
          $('tplHint').scrollIntoView({ block: 'nearest' });
          if (err.code !== 'STALE_BATCH') return;
          // Refresh the read-only snapshot below; never re-submit the draft.
        }
      } finally {
        clearTimeout(timeout);
        relaySaving = false;
        $('relayForm').inert = false;
        $('relayDrawerClose').disabled = false;
      }
      await loadRelays();
      await loadAgents(false);
    }, '保存中…');
  }

  $('btnTplFetch').onclick = fetchTemplateModels;
  $('btnTplProbe').onclick = probeTemplateProtocols;
  $('btnTplSave').onclick = () => saveRelayForm(true);
  $('relayForm').addEventListener('submit', (e) => {
    e.preventDefault();
    saveRelayForm(false);
  });

  function topDialog() {
    return document.querySelector('.overlay.show') || document.querySelector('.modal.show') || document.querySelector('.drawer.show');
  }

  function syncDialogs() {
    const top = topDialog();
    document.body.classList.toggle('dialog-open', !!top);
    document.querySelectorAll('header, main, [role="dialog"]').forEach(el => {
      el.inert = !!top && top !== el;
    });
  }

  // 全局 Esc 关闭最顶层弹窗或抽屉
  document.addEventListener('keydown', (e) => {
    const top = topDialog();
    if (!top) {
      if (e.key === 'Escape' && activeTab === 'agents' && smallScreen.matches && $('tab-agents').classList.contains('show-detail')) backToAgents();
      return;
    }
    if (e.key === 'Tab') {
      const items = Array.from(top.querySelectorAll('button, input, select, textarea, a[href], summary, [tabindex]'))
        .filter(el => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length);
      const first = items[0], last = items[items.length - 1];
      if (!top.contains(document.activeElement) || document.activeElement === (e.shiftKey ? first : last)) {
        e.preventDefault();
        (e.shiftKey ? last : first)?.focus();
      }
    }
    if (e.key !== 'Escape' || top === $('loginOverlay')) return;
    if ($('relayDrawer').classList.contains('show')) { e.preventDefault(); closeDrawer($('relayDrawer')); return; }
  });

  // ---------- 设置与访问安全 ----------
  function updateTcpUrlHint() {
    const hint = $('tcpUrlHint');
    if (!hint) return;
    const enabled = $('tcpEnabled')?.checked;
    const port = ($('tcpPort')?.value || '').trim();
    const host = statusData?.lanIP || location.hostname || 'NAS地址';
    hint.textContent = enabled && port
      ? `启用后直连地址示例：http://${host}:${port}/（仅建议局域网或 Tailscale 内使用）`
      : '当前未启用直连端口，仅可通过飞牛桌面统一网关访问。';
  }
  $('tcpEnabled')?.addEventListener('change', updateTcpUrlHint);
  $('tcpPort')?.addEventListener('input', updateTcpUrlHint);

  function settingsSnapshot(id) {
    return JSON.stringify(Array.from($(id).elements, el => el.type === 'checkbox' ? el.checked : el.value));
  }
  for (const form of [$('settingsForm'), $('accessForm'), $('networkForm')]) {
    form.addEventListener('input', () => dirtySettings.add(form.id));
  }
  const NPM_REGISTRY_PRESET_URLS = [
    'https://registry.npmmirror.com/',
    'https://mirrors.cloud.tencent.com/npm/',
    'https://mirrors.huaweicloud.com/repository/npm/',
  ];
  function normalizePresetUrl(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    try { return new URL(s).href; } catch { return s; }
  }
  function syncNpmRegistrySummary(url) {
    const el = $('npmRegistrySummary');
    if (!el) return;
    if (!url) {
      el.textContent = '高级设置 · npm 镜像源（官方默认）';
      return;
    }
    if (/^http:\/\//i.test(String(url).trim())) {
      el.textContent = '高级设置 · npm 镜像源（仅支持 https://，已拒绝 http://）';
      return;
    }
    try {
      const host = new URL(url).host;
      el.textContent = `高级设置 · npm 镜像源（${host}）`;
    } catch {
      el.textContent = '高级设置 · npm 镜像源（自定义）';
    }
  }
  function applyNpmRegistryToForm(raw) {
    const preset = $('npmRegistryPreset');
    const customWrap = $('npmRegistryCustomWrap');
    const customInput = $('npmRegistryCustom');
    if (!preset || !customWrap || !customInput) return;
    const norm = normalizePresetUrl(raw);
    if (!norm) {
      preset.value = '';
      customInput.value = '';
      customWrap.hidden = true;
    } else if (NPM_REGISTRY_PRESET_URLS.includes(norm)) {
      preset.value = norm;
      customInput.value = '';
      customWrap.hidden = true;
    } else {
      preset.value = 'custom';
      customInput.value = norm;
      customWrap.hidden = false;
    }
    syncNpmRegistrySummary(norm);
  }
  function selectedNpmRegistry() {
    const preset = $('npmRegistryPreset')?.value || '';
    if (preset === 'custom') return ($('npmRegistryCustom')?.value || '').trim();
    return preset;
  }
  let npmRegistryEditSeq = 0;
  $('npmRegistryPreset')?.addEventListener('change', () => {
    npmRegistryEditSeq++;
    const isCustom = $('npmRegistryPreset').value === 'custom';
    $('npmRegistryCustomWrap').hidden = !isCustom;
    if (isCustom) $('npmRegistryCustom')?.focus();
    syncNpmRegistrySummary(selectedNpmRegistry());
    dirtySettings.add('networkForm');
  });
  $('npmRegistryCustom')?.addEventListener('input', () => {
    npmRegistryEditSeq++;
    syncNpmRegistrySummary(selectedNpmRegistry());
    dirtySettings.add('networkForm');
  });
  $('btnNpmRegistryReset')?.addEventListener('click', () => withBusy($('btnNpmRegistryReset'), async () => {
    const startRegistrySeq = npmRegistryEditSeq;
    const startPreset = $('npmRegistryPreset')?.value || '';
    const startCustom = $('npmRegistryCustom')?.value || '';
    const startProxy = $('ghProxy')?.value || '';
    const startMirror = $('updateMirror')?.value || '';
    try {
      const r = await api('/api/settings', { method: 'POST', body: { npmRegistry: '' } });
      if (!r?.ok) {
        toast(r?.msg || '操作失败', 3000);
        return;
      }
      if (settingsData) settingsData.npmRegistry = '';
      const registryChangedDuringReset = npmRegistryEditSeq !== startRegistrySeq
        || ($('npmRegistryPreset')?.value || '') !== startPreset
        || ($('npmRegistryCustom')?.value || '') !== startCustom;
      if (!registryChangedDuringReset) {
        applyNpmRegistryToForm('');
      }
      // 若网络表单内其它字段（代理 / 更新镜像）无未保存修改且恢复期间未编辑，则清理 dirty 状态
      const proxyChangedDuringReset = ($('ghProxy')?.value || '') !== startProxy;
      const mirrorChangedDuringReset = ($('updateMirror')?.value || '') !== startMirror;
      const proxyClean = !proxyChangedDuringReset && ($('ghProxy')?.value.trim() || '') === (settingsData?.ghProxy || '');
      const mirrorClean = !mirrorChangedDuringReset && ($('updateMirror')?.value.trim() || '') === (settingsData?.updateMirror || '');
      if (!registryChangedDuringReset && proxyClean && mirrorClean) {
        dirtySettings.delete('networkForm');
      } else {
        dirtySettings.add('networkForm');
      }
      toast(registryChangedDuringReset ? '已恢复服务端默认源（已保留你刚修改的输入，请记得保存）' : '已恢复官方默认 npm 镜像源', 3000);
    } catch {}
  }, '恢复中…'));

  async function loadSettings(accessOnly = false) {
    if (settingsLoadFailed || !settingsData) accessOnly = false;
    const mySeq = ++seq.settings;
    try {
      const data = await api('/api/settings');
      if (mySeq !== seq.settings) return;
      settingsData = data;
      settingsLoadFailed = false;
      for (const id of ['btnSaveSettings', 'btnSaveNetwork', 'btnSaveAccess']) {
        const btn = $(id);
        if (btn && btn.dataset.busy !== '1') btn.disabled = false;
      }
      if (!accessOnly && !dirtySettings.has('settingsForm')) {
        $('pairAddr').value = settingsData.pairingAddress || '';
        $('bindAddr').value = settingsData.bindAddress || '';
        $('orcaEnv').value = envToText(settingsData.env);
      }
      if (!accessOnly && !dirtySettings.has('networkForm')) {
        $('ghProxy').value = settingsData.ghProxy || '';
        $('updateMirror').value = settingsData.updateMirror || '';
        applyNpmRegistryToForm(settingsData.npmRegistry || '');
      }
      if (!dirtySettings.has('accessForm')) {
        $('tcpEnabled').checked = !!settingsData.access.tcpEnabled;
        $('tcpPort').value = settingsData.access.tcpPort;
        $('sessionHours').value = settingsData.access.sessionHours;
      }
      const hasPw = !!settingsData.access.hasPassword;
      $('tcpPassBadge').textContent = hasPw ? '已设置密码' : '未设置密码';
      $('tcpPassBadge').className = 'badge ' + (hasPw ? 'ok' : 'warn');
      $('tcpPasswordState').textContent = hasPw
        ? '当前已设置访问密码；留空保存将保持原密码不变。'
        : '当前尚未设置访问密码；开启 TCP 直连前必须先设置密码。';
      updateTcpUrlHint();
      const p = settingsData.paths || {};
      $('pathsGrid').innerHTML = Object.entries({
        '应用数据目录': p.pkgvar, '包装脚本目录': p.binDir, '托管 Agent 目录': p.managedAgentsDir, 'Orca HOME': p.homeDir, 'Orca Profile': p.profileDir, 'Agents 登录态目录': p.agentsDir, '日志文件': p.logFile,
      }).map(([k, v]) => `<div><span class="k">${esc(k)}</span><span class="v mono">${esc(v)}</span></div>`).join('');
    } catch {
      if (mySeq !== seq.settings) return;
      settingsLoadFailed = true;
      toast('设置加载失败：为避免清空原配置，保存已暂时禁用，请刷新重试', 4000);
      for (const id of ['btnSaveSettings', 'btnSaveNetwork', 'btnSaveAccess']) {
        const btn = $(id);
        if (btn) btn.disabled = true;
      }
    }
  }
  function settingsSaveBlocked() {
    if (settingsData && !settingsLoadFailed) return false;
    toast('设置尚未加载成功，已阻止保存以免清空原配置，请刷新重试', 4000);
    loadSettings();
    return true;
  }

  $('settingsForm').addEventListener('submit', (e) => {
    e.preventDefault();
    if (settingsSaveBlocked()) return;
    let env;
    try { env = textToEnv($('orcaEnv').value); } catch (err) { toast(err.message, 3500); return; }
    const snapshot = settingsSnapshot('settingsForm');
    return withBusy($('btnSaveSettings'), async () => {
      try {
        const r = await api('/api/settings', { method: 'POST', body: { pairingAddress: $('pairAddr').value.trim(), bindAddress: $('bindAddr').value.trim(), env } });
        if (snapshot === settingsSnapshot('settingsForm')) dirtySettings.delete('settingsForm');
        toast(r.msg || '已保存', 3000);
      } catch {}
    }, '保存中…');
  });

  $('networkForm').addEventListener('submit', (e) => {
    e.preventDefault();
    if (settingsSaveBlocked()) return;
    const npmRegistry = selectedNpmRegistry();
    if ($('npmRegistryPreset')?.value === 'custom' && !npmRegistry) {
      toast('请填写自定义 npm 镜像源 URL，或切换回官方默认', 3500);
      $('npmRegistryCustom')?.focus();
      return;
    }
    const snapshot = settingsSnapshot('networkForm');
    return withBusy($('btnSaveNetwork'), async () => {
      try {
        const r = await api('/api/settings', {
          method: 'POST',
          body: {
            ghProxy: $('ghProxy').value.trim(),
            updateMirror: $('updateMirror').value.trim(),
            npmRegistry,
          },
        });
        if (snapshot === settingsSnapshot('networkForm')) dirtySettings.delete('networkForm');
        toast(r.msg || '已保存', 3000);
        await loadSettings();
      } catch {}
    }, '保存中…');
  });

  $('accessForm').addEventListener('submit', (e) => {
    e.preventDefault();
    if (settingsSaveBlocked()) return;
    const tcpEnabled = $('tcpEnabled').checked;
    const tcpPort = $('tcpPort').value.trim();
    const sessionHours = $('sessionHours').value.trim();
    const pw = $('tcpPassword').value;
    if (tcpEnabled && !settingsData?.access?.hasPassword && !pw) {
      toast('开启 TCP 直连前必须设置访问密码', 3500);
      $('tcpPassword').focus();
      return;
    }
    const body = { tcpEnabled, tcpPort, sessionHours };
    if (pw) body.password = pw;
    const snapshot = settingsSnapshot('accessForm');
    return withBusy($('btnSaveAccess'), async () => {
      try {
        const r = await api('/api/access', { method: 'POST', body });
        if (snapshot === settingsSnapshot('accessForm')) dirtySettings.delete('accessForm');
        if ($('tcpPassword').value === pw) $('tcpPassword').value = '';
        if (pw && !authState.gateway) {
          toast('密码已更新，请使用新密码重新登录', 3500);
          authState.authed = false;
          updateConsoleAuthButtons();
          showLogin(true, '密码已更新，请重新登录');
          return;
        }
        toast(r.msg || '已保存', 3000);
        await loadSettings(true);
        await loadStatus(true);
      } catch {}
    }, '保存中…');
  });

  // ---------- 控制台登录 / 退出 ----------
  async function consoleLogout(all = false) {
    if (all && !confirm('确定要退出所有已登录的 TCP 控制台会话吗？')) return;
    if ((agentDrafts.size || dirtySettings.size) && !confirm('退出后会丢弃未保存的配置，确定退出吗？')) return;
    const btn = all ? $('btnLogoutAll') : $('btnConsoleLogout');
    await withBusy(btn, async () => {
      try {
        await api('/api/auth/logout', { method: 'POST', body: all ? { all: true } : {} });
        authState.authed = false;
        agentDrafts.clear();
        dirtySettings.clear();
        agentMessages.clear();
        $('tcpPassword').value = '';
        clearTimeout(authPollTimer);
        clearTimeout(ghPollTimer);
        clearTimeout(updatePollTimer);
        clearTimeout(installPollTimer);
        installPollTimer = null;
        lastAuthRunning = false;
        lastGhRunning = false;
        syncCountdown('auth', $('authCountdown'), false, null);
        syncCountdown('gh', $('ghCountdown'), false, null);
        syncCountdown('google', $('googleCountdown'), false, null);
        clearNativeAuthPoll();
        clearInterval(logAutoTimer);
        updateConsoleAuthButtons();
        showLogin(true, all ? '已退出全部设备，请重新登录' : '已退出登录');
        toast(all ? '已退出全部设备' : '已退出登录', 2500);
      } catch {}
    }, '退出中…');
  }
  $('btnConsoleLogout')?.addEventListener('click', () => consoleLogout(false));
  $('btnLogoutAll')?.addEventListener('click', () => consoleLogout(true));

  $('loginForm').addEventListener('submit', (e) => {
    e.preventDefault();
    $('loginError').classList.remove('show');
    return withBusy($('btnLogin'), async () => {
      try {
        const r = await fetch(BASE + '/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...CONSOLE_HEADER },
          credentials: 'same-origin',
          body: JSON.stringify({ password: $('loginPassword').value }),
        });
        const data = await r.json().catch(() => ({}));
        if (r.ok && data.ok) {
          showLogin(false);
          $('loginPassword').value = '';
          await boot();
        } else {
          $('loginError').textContent = data.msg || '登录失败';
          $('loginError').classList.add('show');
        }
      } catch {
        $('loginError').textContent = '网络错误，请重试';
        $('loginError').classList.add('show');
      }
    }, '登录中…');
  });

  // ---------- 运行日志 ----------
  async function loadLogs(silent = false) {
    const mySeq = ++seq.logs;
    const lines = parseInt($('logLines')?.value || '300', 10) || 300;
    const src = logSource === 'console' ? 'console' : 'orca';
    const box = $('logBox');
    const hint = $('logHint');
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    const run = async () => {
      try {
        const r = await api(`/api/logs?source=${src}&lines=${lines}`, { silent });
        if (mySeq !== seq.logs) return;
        box.textContent = r.log || '（暂无日志）';
        if (nearBottom || !silent) box.scrollTop = box.scrollHeight;
        if (hint) hint.textContent = `${src === 'console' ? '控制台日志' : 'Orca 服务日志'} · 最近刷新：${new Date().toLocaleTimeString()}（最多 ${lines} 行）`;
      } catch (err) {
        if (mySeq !== seq.logs) return;
        if (hint) hint.textContent = `日志加载失败：${err?.message || '网络错误'}`;
        if (!silent && box.textContent === '加载中…') box.textContent = '（加载失败，请点击刷新重试）';
      }
    };
    // 切换来源或行数时仍发起新请求，由 seq.logs 丢弃旧响应。
    if (!silent && !$('btnRefreshLog').dataset.busy) return withBusy($('btnRefreshLog'), run, '刷新中…');
    return run();
  }
  $('logSourceGroup')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-source]');
    if (!btn) return;
    logSource = btn.dataset.source === 'console' ? 'console' : 'orca';
    document.querySelectorAll('#logSourceGroup .seg-btn').forEach((b) => {
      const act = b === btn;
      b.classList.toggle('active', act);
      b.setAttribute('aria-pressed', act ? 'true' : 'false');
    });
    loadLogs(false);
  });
  $('btnRefreshLog').onclick = () => loadLogs(false);
  $('logLines')?.addEventListener('change', () => loadLogs(false));
  $('logAuto')?.addEventListener('change', syncLogAutoTimer);
  $('btnCopyLog')?.addEventListener('click', () => copyText($('logBox').textContent || '', $('btnCopyLog')));

  // 全局复制命令按钮
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.copy-btn');
    if (btn) copyText(btn.closest('.codebox').querySelector('code').textContent, btn);
  });

  // ---------- 启动 ----------
  $('btnAuthLogin')?.addEventListener('click', startAuthLogin);
  $('btnAuthCancel')?.addEventListener('click', cancelAuthLogin);
  $('btnAuthLogout')?.addEventListener('click', doAuthLogout);
  $('btnAuthCopyCode')?.addEventListener('click', () => copyText($('authCode').textContent, $('btnAuthCopyCode')));
  $('btnAuthCopyUrl')?.addEventListener('click', () => copyText($('authUrlText').textContent, $('btnAuthCopyUrl')));
  wireAuthLink(
    $('authLinkBtn'),
    () => cloudAuthData?.login?.url || $('authUrlText')?.textContent || '',
    () => ({
      allowedHosts: AuthUx ? AuthUx.AUTH_LOGIN_HOSTS.orca : ['login.onorca.dev'],
      allowedOrigins: Array.isArray(cloudAuthData?.login?.allowedOrigins) ? cloudAuthData.login.allowedOrigins : lastAuthAllowedOrigins,
    }),
    (msg) => toast(msg, 3500),
  );
  $('btnGhLogin')?.addEventListener('click', startGhLogin);
  $('btnGhCancel')?.addEventListener('click', cancelGhLogin);
  $('btnGhLogout')?.addEventListener('click', doGhLogout);
  $('btnGhCopyCode')?.addEventListener('click', () => copyText($('ghCode').textContent, $('btnGhCopyCode')));
  $('btnGhCopyUrl')?.addEventListener('click', () => copyText($('ghUrlText').textContent, $('btnGhCopyUrl')));
  $('btnGhPatSubmit')?.addEventListener('click', () => {
    const input = $('ghPatInput');
    const msgEl = $('ghPatMsg');
    const raw = input?.value || '';
    // 立即清空输入框，绝不留存在页面或 storage 中
    if (input) input.value = '';
    const token = raw.trim();
    if (!token || token.length < 20 || token.length > 255 || /[\s\x00-\x1f\x7f]/.test(token)) {
      if (msgEl) msgEl.textContent = !token ? '请输入 GitHub Fine-grained PAT' : '令牌长度或格式不正确（应在 20～255 字符且不含空格/换行）';
      return;
    }
    return withBusy($('btnGhPatSubmit'), async () => {
      try {
        const r = await api('/api/orca/gh/login/token', { method: 'POST', body: { token } });
        if (msgEl) msgEl.textContent = r.msg || '已登录 GitHub CLI';
        toast(r.msg || '已通过 Fine-grained PAT 登录 GitHub CLI', 3000);
        if ($('ghPatDetails')) $('ghPatDetails').open = false;
        if (r.status) renderGhAuth(r.status);
        else await loadGhStatus(true);
      } catch (err) {
        if (msgEl) msgEl.textContent = err?.message || 'PAT 登录失败';
      }
    }, '登录中…');
  });
  wireAuthLink(
    $('ghLinkBtn'),
    () => {
      const lg = ghAuthData?.loginState || ghAuthData?.login || {};
      return String(lg.url || '').trim() || $('ghUrlText')?.textContent || 'https://github.com/login/device';
    },
    () => ({ allowedHosts: AuthUx ? AuthUx.AUTH_LOGIN_HOSTS.gh : ['github.com'] }),
    (msg) => toast(msg, 3500),
  );
  wireAuthLink(
    $('nativeLoginLink'),
    () => nativeAuthCache.get(activeAgentId)?.login?.url || $('nativeLoginUrl')?.textContent || '',
    () => ({ allowedHosts: NATIVE_LOGIN_HOSTS[activeAgentId] || [] }),
    (msg) => setAgentMessage(activeAgentId, 'nativeLoginMsg', msg, 'err'),
  );

  function updateNativeLoginCache(id, login) {
    if (!id || !login) return;
    const prev = nativeAuthCache.get(id) || {};
    nativeAuthCache.set(id, { ...prev, login });
  }

  $('btnNativeLogin')?.addEventListener('click', () => {
    const id = activeAgentId;
    if (!id || !NATIVE_LOGIN_AGENTS.has(id)) return;
    return withBusy($('btnNativeLogin'), async () => {
      nativePasteHints.delete(id);
      setAgentMessage(id, 'nativeLoginMsg', '');
      try {
        const r = await api('/api/agents/native-auth/login', { method: 'POST', body: { agent: id } });
        const prev = nativeAuthCache.get(id) || {};
        if (r.login) updateNativeLoginCache(id, r.login);
        if (!r.ok) {
          nativeAuthCache.set(id, { ...prev, login: r.login || prev.login || null, message: r.msg || r.login?.message || '启动登录失败' });
        }
        if (activeAgentId === id) renderNativeAuthPanel();
        if (r.ok) {
          toast(r.msg || '登录流程已启动', 3000);
          if (activeAgentId === id) scheduleNativeAuthPoll(id);
        } else {
          toast(r.msg || r.login?.message || '启动登录失败', 3500);
        }
      } catch {}
    }, '启动中…');
  });
  $('btnNativeCancelLogin')?.addEventListener('click', () => {
    const id = activeAgentId;
    if (!id) return;
    return withBusy($('btnNativeCancelLogin'), async () => {
      try {
        const r = await api('/api/agents/native-auth/login/cancel', { method: 'POST', body: { agent: id } });
        nativePasteHints.delete(id);
        if (r.login) updateNativeLoginCache(id, r.login);
        stopNativeAuthPollFor(id);
        if (activeAgentId === id) renderNativeAuthPanel();
        toast('已取消登录', 2500);
      } catch {}
    }, '取消中…');
  });
  $('btnNativePasteCode')?.addEventListener('click', async () => {
    const id = activeAgentId;
    if (id !== 'claude') return;
    if (!AuthUx) {
      toast('请长按或按 Ctrl+V 手动粘贴授权码', 3000);
      $('nativeClaudeCode')?.focus();
      return;
    }
    const read = await AuthUx.readClipboardText();
    if (!read.ok) {
      // 非破坏性提示：不中断当前活跃登录流程，也不被后台轮询立刻覆盖
      nativePasteHints.set(id, { text: read.msg, tone: 'err' });
      setAgentMessage(id, 'nativeLoginMsg', read.msg, 'err');
      toast(read.msg, 3500);
      $('nativeClaudeCode')?.focus();
      return;
    }
    const cleaned = AuthUx.cleanPasteCode(read.value);
    if (!cleaned.ok) {
      nativePasteHints.set(id, { text: cleaned.msg, tone: 'err' });
      setAgentMessage(id, 'nativeLoginMsg', cleaned.msg, 'err');
      toast(cleaned.msg, 3000);
      $('nativeClaudeCode')?.focus();
      return;
    }
    $('nativeClaudeCode').value = cleaned.value;
    const hint = cleaned.extracted ? `已自动提取授权码（${cleaned.param} 参数），请点击提交` : '已从剪贴板粘贴授权码，请点击提交';
    nativePasteHints.set(id, { text: hint, tone: 'ok' });
    setAgentMessage(id, 'nativeLoginMsg', hint, 'ok');
    $('btnNativeSubmitCode')?.focus?.({ preventScroll: true });
  });
  $('btnNativeSubmitCode')?.addEventListener('click', () => {
    const id = activeAgentId;
    if (id !== 'claude') return;
    const rawCode = $('nativeClaudeCode')?.value || '';
    const cleaned = AuthUx
      ? AuthUx.cleanPasteCode(rawCode)
      : { ok: !!String(rawCode).trim(), value: String(rawCode).trim(), msg: '请先粘贴浏览器显示的授权码' };
    if (!cleaned.ok) {
      nativePasteHints.set(id, { text: cleaned.msg || '请先粘贴浏览器显示的授权码', tone: 'err' });
      setAgentMessage(id, 'nativeLoginMsg', cleaned.msg || '请先粘贴浏览器显示的授权码', 'err');
      toast(cleaned.msg || '请先粘贴浏览器显示的授权码', 3000);
      $('nativeClaudeCode')?.focus();
      return;
    }
    const code = cleaned.value;
    $('nativeClaudeCode').value = code;
    nativePasteHints.delete(id);
    return withBusy($('btnNativeSubmitCode'), async () => {
      try {
        const r = await api('/api/agents/native-auth/login/code', { method: 'POST', body: { agent: id, code } });
        if (r.login) updateNativeLoginCache(id, r.login);
        if (r.ok) {
          $('nativeClaudeCode').value = '';
          toast(r.msg || '已提交授权码', 2500);
          if (activeAgentId === id) scheduleNativeAuthPoll(id);
        } else {
          toast(r.msg || '提交授权码失败', 3500);
        }
        if (activeAgentId === id) renderNativeAuthPanel();
      } catch {}
    }, '验证中…');
  });
  $('btnNativeLogout')?.addEventListener('click', () => {
    const id = activeAgentId;
    const a = agentsData?.agents?.[id];
    if (!id || !NATIVE_LOGIN_AGENTS.has(id)) return;
    if (!confirm(`确定退出 ${a?.label || id} 的系统默认原生账号登录吗？\n\n只退出 Orca 服务端的系统默认账号，不会影响中继站配置或其他托管账号。`)) return;
    return withBusy($('btnNativeLogout'), async () => {
      try {
        const r = await api('/api/agents/native-auth/logout', { method: 'POST', body: { agent: id } });
        toast(r.msg || (r.ok ? '已退出登录' : '退出失败'), 3500);
        if (r.ok) {
          const prev = nativeAuthCache.get(id) || {};
          nativeAuthCache.set(id, { ...prev, loggedIn: false, login: null });
          await loadNativeAuthStatus(id, true);
          await loadAgents(false);
        }
      } catch {}
    }, '退出中…');
  });
  $('btnNativeRefresh')?.addEventListener('click', () => {
    const id = activeAgentId;
    if (id && NATIVE_LOGIN_AGENTS.has(id)) loadNativeAuthStatus(id, true);
  });
  $('btnNativeCopyUrl')?.addEventListener('click', () => copyText($('nativeLoginUrl').textContent, $('btnNativeCopyUrl')));
  $('btnNativeCopyCode')?.addEventListener('click', () => copyText($('nativeDeviceCode').textContent, $('btnNativeCopyCode')));
  $('updateCheckForm')?.addEventListener('submit', (e) => { e.preventDefault(); checkOrcaUpdate(); });
  $('btnUpDo')?.addEventListener('click', doOrcaUpdate);
  $('btnUpCancel')?.addEventListener('click', () => withBusy($('btnUpCancel'), async () => {
    try {
      const r = await api('/api/orca/update/cancel', { method: 'POST', body: {} });
      toast(r.msg || '已请求取消更新', 3000);
      await loadUpdateStatus();
    } catch {}
  }, '取消中…'));

  // ---------- Phase 3：Gemini 辅助 + Claude/Codex/OpenCode 多托管账号 ----------
  function parseGeminiHelperInputClient(raw) {
    const cleaned = String(raw ?? '').replace(/[\r\n]+/g, '').trim();
    if (!cleaned) return { ok: false, kind: '', value: '', msg: '请粘贴 Google 授权链接、localhost 回调地址或授权码' };
    if (cleaned.length > 4096 || /[\x00-\x1f\x7f]/.test(cleaned)) return { ok: false, kind: '', value: '', msg: '输入长度超限或包含控制字符' };
    if (/^https?:\/\//i.test(cleaned)) {
      let u;
      try { u = new URL(cleaned); } catch { return { ok: false, kind: '', value: '', msg: '无法解析链接，请重新复制' }; }
      if (u.username || u.password) return { ok: false, kind: '', value: '', msg: '链接包含非法用户信息，已拦截' };
      const host = u.hostname.toLowerCase();
      if (u.protocol === 'https:' && host === 'accounts.google.com') {
        const safe = safeHttpsUrl(cleaned, AuthUx ? AuthUx.AUTH_LOGIN_HOSTS.gemini : ['accounts.google.com']);
        if (!safe) return { ok: false, kind: '', value: '', msg: 'Google 授权链接校验未通过' };
        return { ok: true, kind: 'authUrl', value: safe, msg: '已校验 Google 官方授权链接，可在系统浏览器打开' };
      }
      if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(host)) {
        const err = u.searchParams.get('error');
        if (err) return { ok: false, kind: '', value: '', msg: `Google 授权返回错误：${err.slice(0, 64)}` };
        const codes = u.searchParams.getAll('code');
        if (codes.length !== 1 || !codes[0].trim() || /[\s\x00-\x1f\x7f]/.test(codes[0].trim())) {
          return { ok: false, kind: '', value: '', msg: '回调地址缺少唯一的 code 参数，请粘贴完整地址栏 URL' };
        }
        return { ok: true, kind: 'callbackCode', value: codes[0].trim(), msg: '已提取授权码（未发起任何回调请求），请复制回终端粘贴' };
      }
      return { ok: false, kind: '', value: '', msg: '仅接受 accounts.google.com 授权链接或 localhost/127.0.0.1 回调地址' };
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(cleaned)) return { ok: false, kind: '', value: '', msg: '不支持的链接协议，已拦截' };
    if (/[\s\x00-\x1f\x7f]/.test(cleaned) || cleaned.length < 4) return { ok: false, kind: '', value: '', msg: '授权码格式不正确（不应包含空格或换行）' };
    return { ok: true, kind: 'code', value: cleaned, msg: '已清洗授权码，请复制回终端粘贴' };
  }

  function renderGeminiAuthHelper() {
    const panel = $('geminiAuthHelper');
    if (!panel) return;
    const isGemini = activeAgentId === 'gemini';
    panel.hidden = !isGemini;
    if (!isGemini) return;
    const badge = $('geminiAuthBadge');
    const stEl = $('geminiAuthStatus');
    const st = geminiAuthCache;
    if (badge && stEl) {
      if (!st) {
        badge.textContent = '检测中';
        badge.className = 'badge';
        stEl.textContent = '正在检查 ~/.gemini/oauth_creds.json…';
      } else {
        badge.textContent = st.hasOAuthCreds ? '已检测到凭据' : (st.installed ? '未登录' : '未安装');
        badge.className = 'badge' + (st.hasOAuthCreds ? ' ok' : (st.installed ? '' : ' warn'));
        stEl.textContent = st.message || '';
      }
    }
  }

  async function loadGeminiAuthStatus() {
    try {
      const r = await api('/api/agents/gemini/auth-status', { silent: true });
      geminiAuthCache = r;
      if (activeAgentId === 'gemini') renderGeminiAuthHelper();
    } catch {}
  }

  function clearManagedPoll() {
    clearTimeout(managedPollTimer);
    managedPollTimer = null;
    managedPollAgent = null;
  }

  function scheduleManagedPoll(id) {
    if (managedPollAgent && managedPollAgent !== id) {
      clearTimeout(managedPollTimer);
      managedPollTimer = null;
    }
    managedPollAgent = id;
    if (managedPollTimer) return;
    managedPollTimer = setTimeout(() => {
      managedPollTimer = null;
      const target = managedPollAgent;
      if (target && activeAgentId === target && !document.hidden) loadManagedAccounts(target, true);
    }, 1500);
  }

  function updateOpenCodeHelperCommand() {
    const labelRaw = String($('opencodeLabelInput')?.value || '').trim() || 'opencode';
    const safeLabel = labelRaw.replace(/[^\w.-]/g, '').slice(0, 64) || 'opencode';
    const cmdEl = $('opencodeAddCmd');
    if (cmdEl) cmdEl.textContent = `orca account add --agent opencode --label ${safeLabel}`;
    const mode = $('opencodeProviderMode')?.value || 'auto';
    const guide = $('opencodeModeGuide');
    if (guide) {
      if (mode === 'device') {
        guide.textContent = '设备码模式（OpenAI / Codex / Copilot 等）：执行命令后在系统浏览器打开授权页并输入一次性验证码；OpenCode 隔离使用独立 XDG_DATA_HOME/XDG_CONFIG_HOME。';
      } else if (mode === 'paste-code') {
        guide.textContent = '贴码模式（Anthropic / Google / OpenRouter 等）：执行命令后在系统浏览器完成授权并粘贴授权码；若 App 内打开链接请使用系统浏览器。';
      } else {
        guide.textContent = 'Orca 1.4.327 会自动为每个 OpenCode 账号创建独立 XDG 目录（隔离 OPENCODE_CONFIG_DIR / OPENCODE_DB），避免覆盖系统默认配置。';
      }
    }
  }

  function isManagedSignInActive(signIn) {
    return Boolean(signIn && ['starting', 'waiting', 'verifying'].includes(signIn.phase));
  }

  function renderManagedAccountsPanel() {
    const panel = $('managedAccountsPanel');
    if (!panel) return;
    const id = activeAgentId;
    const show = MANAGED_ACCOUNT_AGENTS.has(id);
    panel.hidden = !show;
    if (!show) {
      clearManagedPoll();
      return;
    }
    const badge = $('managedAccountsBadge');
    const hint = $('managedAccountsHint');
    const listEl = $('managedAccountsList');
    const signInBox = $('managedSignInBox');
    const urlBox = $('managedSignInUrlBox');
    const codeBox = $('managedSignInCodeBox');
    const pasteWrap = $('managedSignInPasteWrap');
    const addBtn = $('btnManagedAdd');
    const cancelBtn = $('btnManagedCancel');
    const ocWrap = $('opencodeHelperWrap');
    const msgEl = $('managedAccountsMsg');
    const data = managedAccountsCache.get(id);
    const titleEl = $('managedAccountsTitle');
    if (titleEl) {
      titleEl.textContent = id === 'opencode'
        ? 'Orca 托管多账号（OpenCode 2）'
        : `Orca 托管多账号（${id === 'claude' ? 'Claude' : 'Codex'}）`;
    }
    if (!data) {
      if (badge) { badge.textContent = '检测中'; badge.className = 'badge'; }
      if (hint) hint.textContent = '正在读取 Orca 服务端托管账号列表…';
      if (listEl) listEl.innerHTML = '';
      if (signInBox) signInBox.hidden = true;
      if (addBtn) addBtn.hidden = true;
      if (cancelBtn) cancelBtn.hidden = true;
      if (ocWrap) ocWrap.hidden = id !== 'opencode';
      updateOpenCodeHelperCommand();
      return;
    }
    const accounts = Array.isArray(data.accounts) ? data.accounts : [];
    const activeId = data.activeAccountId ?? null;
    if (badge) {
      if (!data.rpcAvailable) { badge.textContent = '服务不可用'; badge.className = 'badge warn'; }
      else { badge.textContent = accounts.length ? `${accounts.length} 个账号` : '仅系统默认'; badge.className = 'badge' + (accounts.length ? ' ok' : ''); }
    }
    if (hint) {
      hint.textContent = data.message || (id === 'opencode'
        ? '通过 Orca 服务端管理多套隔离的 OpenCode 账号配置；下方系统默认不受影响。'
        : '通过 Orca 服务端保存多个独立账号，与上方「系统默认」原生登录互不覆盖。');
    }
    if (listEl) {
      if (!data.rpcAvailable) {
        listEl.innerHTML = '';
      } else {
        const defaultActive = activeId === null;
        const rows = [];
        rows.push(`<div class="row" style="justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid var(--line)">
          <div><strong>系统默认</strong> ${defaultActive ? '<span class="badge ok">当前使用</span>' : ''}${id === 'codex' && data.systemDefault?.email ? ` <span class="hint">${esc(data.systemDefault.email)}</span>` : ''}</div>
          <div>${defaultActive ? '' : `<button class="ghost small" type="button" data-managed-select="" data-managed-agent="${esc(id)}">切回默认</button>`}</div>
        </div>`);
        for (const acc of accounts) {
          const isActive = activeId === acc.id;
          const label = id === 'opencode'
            ? (acc.label || 'OpenCode 账号')
            : (acc.displayName || acc.email || acc.id.slice(0, 8));
          const sub = id === 'opencode'
            ? (Array.isArray(acc.integrations) && acc.integrations.length ? acc.integrations.join(', ') : '')
            : [acc.displayName && acc.email ? acc.email : '', acc.organizationName || acc.workspaceLabel || ''].filter(Boolean).join(' · ');
          const tags = [];
          if (isActive) tags.push('<span class="badge ok">当前使用</span>');
          if (acc.needsSignIn) tags.push('<span class="badge warn">需重新登录</span>');
          if (acc.signedOutAt) tags.push('<span class="badge warn">已失效</span>');
          if (acc.mismatchedLogin) tags.push('<span class="badge warn">身份不匹配</span>');
          const actions = [];
          if (!isActive) actions.push(`<button class="ghost small" type="button" data-managed-select="${esc(acc.id)}" data-managed-agent="${esc(id)}">设为当前</button>`);
          if (id === 'claude' || id === 'codex') {
            actions.push(`<button class="ghost small" type="button" data-managed-reauth="${esc(acc.id)}" data-managed-agent="${esc(id)}" ${data.hostSignInSupported ? '' : 'disabled'}>重新登录</button>`);
          }
          actions.push(`<button class="ghost small" type="button" data-managed-remove="${esc(acc.id)}" data-managed-agent="${esc(id)}">移除</button>`);
          rows.push(`<div class="row" style="justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid var(--line);gap:8px;flex-wrap:wrap">
            <div style="min-width:0"><strong>${esc(label)}</strong> ${tags.join(' ')}${sub ? `<div class="hint" style="margin-top:2px">${esc(sub)}</div>` : ''}</div>
            <div class="btn-row" style="margin:0">${actions.join('')}</div>
          </div>`);
        }
        listEl.innerHTML = rows.join('');
      }
    }
    if (ocWrap) {
      ocWrap.hidden = id !== 'opencode';
      if (id === 'opencode') {
        const ocHint = $('opencodeStandaloneHint');
        if (ocHint) {
          ocHint.textContent = data.opencodeStandalone
            ? `已检测到支持 --standalone 的 OpenCode CLI${data.opencodeVersion ? `（${data.opencodeVersion}）` : ''}。可在 Orca 终端运行下方命令添加独立托管账号，完成后点「刷新托管账号」。`
            : `未检测到 OpenCode 2（--standalone）${data.opencodeVersion ? `，当前版本：${data.opencodeVersion}` : ''}。Orca 1.4.327 托管多账号需安装 @opencode/cli；当前仍可直接使用中转站或运行 opencode auth login。`;
        }
        updateOpenCodeHelperCommand();
      }
    }
    const signIn = id === 'opencode' ? null : data.signIn;
    const active = isManagedSignInActive(signIn);
    if (addBtn) addBtn.hidden = id === 'opencode' || !data.hostSignInSupported || active;
    if (cancelBtn) cancelBtn.hidden = id === 'opencode' || !active;
    if (signInBox) signInBox.hidden = !active;
    if (active && signIn) {
      const allowed = id === 'claude'
        ? (AuthUx ? AuthUx.AUTH_LOGIN_HOSTS.claude : ['claude.ai', 'claude.com'])
        : (AuthUx ? AuthUx.AUTH_LOGIN_HOSTS.codex : ['auth.openai.com']);
      const safeUrl = signIn.prompt?.url ? safeHttpsUrl(signIn.prompt.url, allowed) : '';
      if (urlBox) urlBox.hidden = !safeUrl;
      if (safeUrl) {
        if ($('managedSignInUrl')) $('managedSignInUrl').textContent = safeUrl;
        const link = $('managedSignInLink');
        if (link) { link.href = safeUrl; link.hidden = false; }
      }
      const userCode = signIn.prompt?.userCode || '';
      if (codeBox) codeBox.hidden = !userCode;
      if (userCode && $('managedSignInUserCode')) $('managedSignInUserCode').textContent = userCode;
      const needsCode = Boolean(signIn.prompt?.needsCode && safeUrl);
      if (pasteWrap) pasteWrap.hidden = !needsCode;
      const hintObj = managedPasteHints.get(id);
      if (msgEl) {
        if (hintObj && needsCode) {
          msgEl.textContent = hintObj.text;
          msgEl.dataset.tone = hintObj.tone || '';
        } else {
          msgEl.textContent = signIn.phase === 'starting'
            ? '正在启动服务端托管账号登录…'
            : signIn.phase === 'verifying'
              ? '正在验证授权码并保存账号…'
              : needsCode
                ? '请在浏览器打开链接完成授权，再粘贴授权码并提交'
                : (userCode ? '请在浏览器打开链接并输入上方一次性验证码' : '请在浏览器完成授权…');
          msgEl.dataset.tone = '';
        }
      }
      scheduleManagedPoll(id);
    } else {
      managedPasteHints.delete(id);
      if (managedPollAgent === id) clearManagedPoll();
      if (msgEl) {
        if (signIn?.phase === 'signedIn') { msgEl.textContent = '托管账号登录成功'; msgEl.dataset.tone = 'ok'; }
        else if (signIn?.phase === 'failed') { msgEl.textContent = signIn.error || '托管账号登录失败'; msgEl.dataset.tone = 'err'; }
        else if (signIn?.phase === 'cancelled') { msgEl.textContent = '已取消托管账号登录'; msgEl.dataset.tone = ''; }
        else { msgEl.textContent = ''; msgEl.dataset.tone = ''; }
      }
    }
  }

  async function loadManagedAccounts(id, silent = true) {
    if (!id || !MANAGED_ACCOUNT_AGENTS.has(id)) return;
    const token = (managedAccountsSeq.get(id) || 0) + 1;
    managedAccountsSeq.set(id, token);
    try {
      const prev = managedAccountsCache.get(id);
      const r = await api(`/api/agents/managed-accounts?agent=${encodeURIComponent(id)}`, { silent });
      if (managedAccountsSeq.get(id) !== token) return;
      managedAccountsCache.set(id, r);
      if (activeAgentId === id) renderManagedAccountsPanel();
      if (prev && isManagedSignInActive(prev.signIn) && r.signIn?.phase === 'signedIn') {
        toast('托管账号已添加并登录成功', 3000);
      }
    } catch (err) {
      if (managedAccountsSeq.get(id) !== token) return;
      if (!silent) toast(err?.message || '读取托管账号失败', 3000);
    }
  }

  // Gemini 辅助事件绑定
  $('btnGeminiCopyCmd')?.addEventListener('click', () => copyText('NO_BROWSER=true gemini', $('btnGeminiCopyCmd')));
  $('btnGeminiPaste')?.addEventListener('click', async () => {
    if (!AuthUx) { $('geminiHelperInput')?.focus(); return; }
    const read = await AuthUx.readClipboardText();
    const msgEl = $('geminiHelperMsg');
    if (!read.ok) {
      if (msgEl) { msgEl.textContent = read.msg; msgEl.dataset.tone = 'err'; }
      $('geminiHelperInput')?.focus();
      return;
    }
    if ($('geminiHelperInput')) $('geminiHelperInput').value = read.value;
    $('btnGeminiParse')?.click();
  });
  $('btnGeminiParse')?.addEventListener('click', () => {
    const raw = $('geminiHelperInput')?.value || '';
    const res = parseGeminiHelperInputClient(raw);
    const msgEl = $('geminiHelperMsg');
    const resBox = $('geminiResultBox');
    const valEl = $('geminiResultValue');
    const openEl = $('geminiOpenLink');
    if (!res.ok) {
      if (msgEl) { msgEl.textContent = res.msg; msgEl.dataset.tone = 'err'; }
      return;
    }
    geminiHelperLastValue = res.value;
    geminiHelperLastUrl = res.kind === 'authUrl' ? res.value : '';
    if (valEl) valEl.textContent = res.value;
    if (resBox) resBox.hidden = false;
    if (openEl) {
      if (geminiHelperLastUrl) { openEl.href = geminiHelperLastUrl; openEl.hidden = false; }
      else { openEl.removeAttribute('href'); openEl.hidden = true; }
    }
    if (msgEl) { msgEl.textContent = res.msg; msgEl.dataset.tone = 'ok'; }
  });
  $('btnGeminiCopyResult')?.addEventListener('click', () => copyText(geminiHelperLastValue, $('btnGeminiCopyResult')));
  wireAuthLink(
    $('geminiOpenLink'),
    () => geminiHelperLastUrl || $('geminiOpenLink')?.getAttribute('href') || '',
    () => ({ allowedHosts: AuthUx ? AuthUx.AUTH_LOGIN_HOSTS.gemini : ['accounts.google.com'] }),
    (msg) => toast(msg, 3500),
  );

  // 托管多账号事件绑定
  $('opencodeLabelInput')?.addEventListener('input', updateOpenCodeHelperCommand);
  $('opencodeProviderMode')?.addEventListener('change', updateOpenCodeHelperCommand);
  $('btnOpencodeCopyCmd')?.addEventListener('click', () => copyText($('opencodeAddCmd')?.textContent || '', $('btnOpencodeCopyCmd')));
  $('btnManagedRefresh')?.addEventListener('click', () => {
    if (activeAgentId && MANAGED_ACCOUNT_AGENTS.has(activeAgentId)) loadManagedAccounts(activeAgentId, false);
  });
  $('btnManagedAdd')?.addEventListener('click', () => {
    const id = activeAgentId;
    if (id !== 'claude' && id !== 'codex') return;
    return withBusy($('btnManagedAdd'), async () => {
      try {
        managedPasteHints.delete(id);
        const r = await api('/api/agents/managed-accounts/signin/start', { method: 'POST', body: { agent: id } });
        const cur = managedAccountsCache.get(id) || { ok: true, agent: id, rpcAvailable: true, hostSignInSupported: true, accounts: [], activeAccountId: null };
        managedAccountsCache.set(id, { ...cur, signIn: r.signIn });
        renderManagedAccountsPanel();
      } catch (err) {
        toast(err?.message || '发起托管账号登录失败', 3500);
      }
    }, '启动中…');
  });
  $('btnManagedCancel')?.addEventListener('click', () => {
    const id = activeAgentId;
    if (id !== 'claude' && id !== 'codex') return;
    return withBusy($('btnManagedCancel'), async () => {
      try {
        const r = await api('/api/agents/managed-accounts/signin/cancel', { method: 'POST', body: { agent: id } });
        const cur = managedAccountsCache.get(id);
        if (cur) managedAccountsCache.set(id, { ...cur, signIn: r.signIn });
        managedPasteHints.delete(id);
        clearManagedPoll();
        renderManagedAccountsPanel();
      } catch {}
    }, '取消中…');
  });
  $('btnManagedCopyUrl')?.addEventListener('click', () => copyText($('managedSignInUrl')?.textContent || '', $('btnManagedCopyUrl')));
  $('btnManagedCopyCode')?.addEventListener('click', () => copyText($('managedSignInUserCode')?.textContent || '', $('btnManagedCopyCode')));
  wireAuthLink(
    $('managedSignInLink'),
    () => $('managedSignInUrl')?.textContent || '',
    () => ({
      allowedHosts: activeAgentId === 'claude'
        ? (AuthUx ? AuthUx.AUTH_LOGIN_HOSTS.claude : ['claude.ai', 'claude.com'])
        : (AuthUx ? AuthUx.AUTH_LOGIN_HOSTS.codex : ['auth.openai.com']),
    }),
    (msg) => toast(msg, 3500),
  );
  $('btnManagedPasteCode')?.addEventListener('click', async () => {
    const id = activeAgentId;
    if (!AuthUx) { $('managedSignInCodeInput')?.focus(); return; }
    const read = await AuthUx.readClipboardText();
    if (!read.ok) {
      managedPasteHints.set(id, { text: read.msg, tone: 'err' });
      renderManagedAccountsPanel();
      $('managedSignInCodeInput')?.focus();
      return;
    }
    const cleaned = AuthUx.cleanPasteCode(read.value);
    if (!cleaned.ok) {
      managedPasteHints.set(id, { text: cleaned.msg, tone: 'err' });
      renderManagedAccountsPanel();
      $('managedSignInCodeInput')?.focus();
      return;
    }
    if ($('managedSignInCodeInput')) $('managedSignInCodeInput').value = cleaned.value;
    managedPasteHints.set(id, { text: '已粘贴授权码，请点击提交', tone: 'ok' });
    renderManagedAccountsPanel();
  });
  $('btnManagedSubmitCode')?.addEventListener('click', () => {
    const id = activeAgentId;
    if (id !== 'claude' && id !== 'codex') return;
    const raw = $('managedSignInCodeInput')?.value || '';
    const cleaned = AuthUx
      ? AuthUx.cleanPasteCode(raw)
      : { ok: !!String(raw).trim(), value: String(raw).trim(), msg: '请先粘贴浏览器显示的授权码' };
    if (!cleaned.ok) {
      managedPasteHints.set(id, { text: cleaned.msg || '授权码格式不正确', tone: 'err' });
      renderManagedAccountsPanel();
      return;
    }
    if ($('managedSignInCodeInput')) $('managedSignInCodeInput').value = cleaned.value;
    return withBusy($('btnManagedSubmitCode'), async () => {
      try {
        const r = await api('/api/agents/managed-accounts/signin/code', { method: 'POST', body: { agent: id, code: cleaned.value } });
        managedPasteHints.delete(id);
        if ($('managedSignInCodeInput')) $('managedSignInCodeInput').value = '';
        const cur = managedAccountsCache.get(id);
        if (cur) managedAccountsCache.set(id, { ...cur, signIn: r.signIn });
        renderManagedAccountsPanel();
        toast(r.msg || '已提交授权码', 2500);
      } catch (err) {
        managedPasteHints.set(id, { text: err?.message || '授权码提交失败，可重新粘贴', tone: 'err' });
        renderManagedAccountsPanel();
      }
    }, '验证中…');
  });
  $('managedAccountsList')?.addEventListener('click', (e) => {
    const btn = e.target?.closest?.('button');
    if (!btn) return;
    const agent = btn.dataset.managedAgent || activeAgentId;
    if (Object.prototype.hasOwnProperty.call(btn.dataset, 'managedSelect')) {
      const accountId = btn.dataset.managedSelect || null;
      return withBusy(btn, async () => {
        try {
          const r = await api('/api/agents/managed-accounts/select', { method: 'POST', body: { agent, accountId } });
          toast(r.msg || '已切换账号', 2500);
          await loadManagedAccounts(agent, true);
        } catch {}
      }, '切换中…');
    }
    if (btn.dataset.managedReauth) {
      const accountId = btn.dataset.managedReauth;
      return withBusy(btn, async () => {
        try {
          managedPasteHints.delete(agent);
          const r = await api('/api/agents/managed-accounts/signin/start', { method: 'POST', body: { agent, accountId } });
          const cur = managedAccountsCache.get(agent);
          if (cur) managedAccountsCache.set(agent, { ...cur, signIn: r.signIn });
          renderManagedAccountsPanel();
        } catch (err) {
          toast(err?.message || '发起重新登录失败', 3500);
        }
      }, '启动中…');
    }
    if (btn.dataset.managedRemove) {
      const accountId = btn.dataset.managedRemove;
      if (!confirm('确定要从 Orca 托管列表中移除此账号吗？不会影响系统默认原生登录。')) return;
      return withBusy(btn, async () => {
        try {
          const r = await api('/api/agents/managed-accounts/remove', { method: 'POST', body: { agent, accountId } });
          toast(r.msg || '已移除托管账号', 2500);
          await loadManagedAccounts(agent, true);
        } catch {}
      }, '移除中…');
    }
  });

  // ---------- Phase 2 连接器（GitHub / Linear / Slack / Google / MCP） ----------
  let connectorsData = null;
  let googleData = null;
  let mcpData = null;
  const connPasteDrafts = new Map(); // source -> string
  const connPasteHints = new Map();  // source -> { text, tone }
  let googlePasteHint = null;
  const mcpPasteDrafts = new Map();  // serverId -> string
  const mcpPasteHints = new Map();   // serverId -> { text, tone }

  function renderCloudConnectors(data) {
    connectorsData = data;
    const note = $('cloudConnectorsNote');
    const listEl = $('cloudConnectorsList');
    if (!note || !listEl) return;
    if (!data?.rpcAvailable) {
      note.textContent = data?.message || 'Orca 服务端未运行，暂无法读取连接器状态。';
      listEl.innerHTML = '';
      return;
    }
    note.textContent = data.note || '';
    const labels = { github: 'GitHub', linear: 'Linear', slack: 'Slack' };
    listEl.innerHTML = ['github', 'linear', 'slack'].map((src) => {
      const c = data.connectors?.[src] || {};
      const trip = c.trip || {};
      const running = !!trip.running;
      const badgeCls = c.linked ? 'ok' : (running ? 'warn' : '');
      const badgeTxt = c.linked ? '已连接' : (running ? '授权中' : (c.available ? '未连接' : '受限'));
      const accts = Array.isArray(c.accounts) ? c.accounts : [];
      const acctHtml = accts.map((a) =>
        `<span class="badge ok">${esc(a.label)}</span>`
        + (src === 'github' || src === 'linear'
          ? ` <button type="button" class="ghost small" data-conn-unlink="${esc(src)}" data-user-id="${esc(a.userId || '')}" data-ws-id="${esc(a.workspaceId || '')}">解绑</button>`
          : '')
      ).join(' ');
      const safeTripUrl = running && trip.url ? safeHttpsUrl(trip.url) : '';
      const hintObj = connPasteHints.get(src);
      const draftVal = connPasteDrafts.get(src) || '';
      return `<div class="section-block" style="padding:12px 0;border-top:1px solid rgba(255,255,255,0.08)">
        <div class="block-head"><strong>${esc(labels[src])}</strong><span class="badge ${badgeCls}">${esc(badgeTxt)}</span></div>
        <div class="hint">${esc(c.message || (accts.length ? '' : '点击发起连接，在浏览器中授权。'))}</div>
        ${acctHtml ? `<div class="btn-row" style="margin-top:8px">${acctHtml}</div>` : ''}
        <div class="btn-row" style="margin-top:10px">
          ${running
            ? `<button type="button" class="ghost small" data-conn-cancel="${esc(src)}">取消</button>`
            : `<button type="button" class="small" data-conn-start="${esc(src)}">${c.linked ? '切换/重新连接' : '发起连接'}</button>`}
        </div>
        ${running ? `<div style="margin-top:10px">
          <div class="hint">${esc(trip.message || '')}</div>
          <div class="codebox">
            <button type="button" class="ghost small" data-conn-copy="${esc(src)}">复制链接</button>
            ${safeTripUrl ? `<a class="btn small" href="${esc(safeTripUrl)}" target="_blank" rel="noopener noreferrer" data-conn-open="${esc(src)}">打开授权页</a>` : ''}
          </div>
          <div class="row" style="margin-top:8px">
            <input type="text" data-conn-input="${esc(src)}" value="${esc(draftVal)}" autocomplete="off" spellcheck="false" placeholder="${trip.loopback ? '粘贴完整的本机回调地址' : '粘贴 Orca 连接链接或一次性码'}">
            <button type="button" class="ghost small" data-conn-paste="${esc(src)}">粘贴</button>
            <button type="button" class="small" data-conn-redeem="${esc(src)}">完成绑定</button>
          </div>
          <div class="drawer-msg" data-tone="${esc(hintObj?.tone || '')}">${esc(hintObj?.text || '')}</div>
        </div>` : (trip.message ? `<div class="hint">${esc(trip.message)}</div>` : '')}
      </div>`;
    }).join('');
  }

  function renderGoogleConnector(data) {
    googleData = data;
    const badge = $('googleBadge');
    const hint = $('googleHint');
    const box = $('googleLoginBox');
    const msgEl = $('googleMsg');
    const acctEl = $('googleAccountsList');
    if (!badge || !hint) return;
    if (!data?.supported) {
      badge.textContent = data?.rpcAvailable ? '不支持' : '未就绪';
      badge.className = 'badge warn';
      hint.textContent = data?.message || '暂无法读取 Google 连接器状态。';
      if (box) box.hidden = true;
      if (acctEl) acctEl.innerHTML = '';
      return;
    }
    const lg = data.login || {};
    const running = !!lg.running;
    const accounts = Array.isArray(data.accounts) ? data.accounts : [];
    badge.textContent = running ? '授权中' : (accounts.length ? `已连接 ${accounts.length}` : (data.hasClient ? '已配置 Client' : '未导入 Client'));
    badge.className = 'badge ' + (accounts.length ? 'ok' : (running || !data.hasClient ? 'warn' : ''));
    hint.textContent = data.hasClient
      ? `已配置 Desktop App Client（${data.client?.clientId || ''}）。${accounts.length ? '' : '选择所需服务后发起授权。'}`
      : '请先展开下方「导入 Google Cloud Desktop App Client JSON」并导入管理员自有客户端文件。';
    if ($('btnGoogleStart')) $('btnGoogleStart').disabled = !data.hasClient || running;
    if ($('btnGoogleCancel')) $('btnGoogleCancel').hidden = !running;
    if (box) box.hidden = !running;
    if (running) {
      const safeUrl = lg.url ? safeHttpsUrl(lg.url, AuthUx ? AuthUx.AUTH_LOGIN_HOSTS.google : ['accounts.google.com']) : '';
      if ($('googleLinkBtn')) {
        if (safeUrl) {
          $('googleLinkBtn').href = safeUrl;
          $('googleLinkBtn').hidden = false;
        } else {
          $('googleLinkBtn').removeAttribute('href');
          $('googleLinkBtn').hidden = true;
        }
      }
      if ($('googleUrlText')) $('googleUrlText').textContent = safeUrl || (lg.url ? '（授权链接不合法，已拦截）' : '正在生成 Google 授权链接…');
      syncCountdown('google', $('googleCountdown'), true, lg.expiresAt);
    } else {
      syncCountdown('google', $('googleCountdown'), false, null);
    }
    if (msgEl) {
      const showHint = running && googlePasteHint ? googlePasteHint : { text: lg.message || '', tone: lg.error ? 'err' : '' };
      msgEl.textContent = showHint.text || '';
      msgEl.dataset.tone = showHint.tone || '';
    }
    if (acctEl) {
      acctEl.innerHTML = accounts.map((a) => `<div class="row" style="justify-content:space-between;margin-top:6px">
        <span><span class="badge ${a.status === 'connected' ? 'ok' : 'warn'}">${esc(a.status === 'connected' ? '已连接' : a.status)}</span> <span class="mono">${esc(a.email)}</span></span>
        <button type="button" class="ghost small" data-google-disconnect="${esc(a.email)}">断开</button>
      </div>`).join('');
    }
  }

  function renderMcpConnectors(data) {
    mcpData = data;
    const hint = $('mcpHint');
    const listEl = $('mcpServersList');
    if (!hint || !listEl) return;
    if (!data?.supported) {
      hint.textContent = data?.message || '暂无法读取 MCP 服务列表。';
      listEl.innerHTML = '';
      return;
    }
    const servers = Array.isArray(data.servers) ? data.servers : [];
    if (!servers.length) {
      hint.textContent = '当前主机尚未配置 MCP 服务。';
      listEl.innerHTML = '';
      return;
    }
    hint.textContent = `已发现 ${servers.length} 个 MCP 服务。若无桌面系统密钥环（keyring），OAuth 授权会自动降级并提示替代方案。`;
    listEl.innerHTML = servers.map((s) => {
      const lg = s.login || {};
      const running = !!lg.running;
      const st = s.signIn?.state || (running ? 'waiting' : 'unknown');
      const badgeCls = st === 'signed-in' ? 'ok' : (running || lg.degraded ? 'warn' : '');
      const badgeTxt = st === 'signed-in' ? '已授权' : (running ? '授权中' : (lg.degraded ? '无密钥环' : '未授权'));
      const safeUrl = running && lg.url ? safeHttpsUrl(lg.url) : '';
      const ph = mcpPasteHints.get(s.id);
      const draftVal = mcpPasteDrafts.get(s.id) || '';
      return `<div class="section-block" style="padding:12px 0;border-top:1px solid rgba(255,255,255,0.08)">
        <div class="block-head"><strong>${esc(s.name || s.id)}</strong><span class="badge ${badgeCls}">${esc(badgeTxt)}</span></div>
        <div class="hint mono">${esc(s.transport)}${s.endpointOrigin ? ` · ${esc(s.endpointOrigin)}` : ''}</div>
        <div class="btn-row" style="margin-top:8px">
          ${s.hasOAuth ? (running
            ? `<button type="button" class="ghost small" data-mcp-cancel="${esc(s.id)}">取消</button>`
            : `<button type="button" class="small" data-mcp-start="${esc(s.id)}">${st === 'signed-in' ? '重新授权' : '发起 OAuth'}</button>`) : ''}
          ${st === 'signed-in' ? `<button type="button" class="ghost small" data-mcp-signout="${esc(s.id)}">退出</button>` : ''}
        </div>
        ${running ? `<div style="margin-top:10px">
          <div class="hint">${esc(lg.message || '')}${s.endpointOrigin ? `（目标：${esc(s.endpointOrigin)}）` : ''}</div>
          <div class="codebox">
            <button type="button" class="ghost small" data-mcp-copy="${esc(s.id)}">复制链接</button>
            ${safeUrl ? `<a class="btn small" href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer" data-mcp-open="${esc(s.id)}">打开授权页</a>` : ''}
          </div>
          <div class="row" style="margin-top:8px">
            <input type="text" data-mcp-input="${esc(s.id)}" value="${esc(draftVal)}" autocomplete="off" spellcheck="false" placeholder="粘贴回调 URL 或 ?code=...&state=...">
            <button type="button" class="ghost small" data-mcp-paste="${esc(s.id)}">粘贴</button>
            <button type="button" class="small" data-mcp-finish="${esc(s.id)}">完成授权</button>
          </div>
          <div class="drawer-msg" data-tone="${esc(ph?.tone || '')}">${esc(ph?.text || '')}</div>
        </div>` : (lg.message ? `<div class="hint" data-tone="${lg.degraded ? '' : 'err'}">${esc(lg.message)}</div>` : '')}
      </div>`;
    }).join('');
  }

  async function loadAllConnectors(silent = true) {
    if (!authState.authed) return;
    await Promise.all([
      api('/api/orca/connectors/status', { silent }).then(renderCloudConnectors).catch(() => {}),
      api('/api/orca/google/status', { silent }).then(renderGoogleConnector).catch(() => {}),
      api('/api/orca/mcp/status', { silent }).then(renderMcpConnectors).catch(() => {}),
    ]);
  }

  $('btnRefreshConnectors')?.addEventListener('click', () => loadAllConnectors(false));
  $('btnAuthSelectOrg')?.addEventListener('click', () => withBusy($('btnAuthSelectOrg'), async () => {
    const orgId = $('authOrgSelect')?.value || '';
    if (!orgId) return;
    try {
      const r = await api('/api/orca/auth/org', { method: 'POST', body: { orgId } });
      renderAuth(r);
      toast(r.msg || '已切换组织', 2500);
    } catch {}
  }, '切换中…'));
  $('btnAuthPasteCode')?.addEventListener('click', async () => {
    if (!AuthUx) return;
    const read = await AuthUx.readClipboardText();
    if (!read.ok) {
      orcaPasteHint = { text: read.msg, tone: 'err' };
      if ($('authPasteMsg')) $('authPasteMsg').textContent = read.msg;
      return toast(read.msg, 3500);
    }
    const cleaned = AuthUx.cleanPasteCode(read.value);
    if (!cleaned.ok) {
      orcaPasteHint = { text: cleaned.msg, tone: 'err' };
      if ($('authPasteMsg')) $('authPasteMsg').textContent = cleaned.msg;
      return toast(cleaned.msg, 3000);
    }
    $('authPasteCode').value = cleaned.value;
    orcaPasteHint = { text: '已从剪贴板填入授权码，请点击提交', tone: 'ok' };
    if ($('authPasteMsg')) $('authPasteMsg').textContent = orcaPasteHint.text;
  });
  $('btnAuthSubmitCode')?.addEventListener('click', () => {
    const raw = $('authPasteCode')?.value || '';
    const cleaned = AuthUx ? AuthUx.cleanPasteCode(raw) : { ok: !!raw.trim(), value: raw.trim(), msg: '请输入授权码' };
    if (!cleaned.ok) {
      orcaPasteHint = { text: cleaned.msg, tone: 'err' };
      if ($('authPasteMsg')) $('authPasteMsg').textContent = cleaned.msg;
      return toast(cleaned.msg, 3000);
    }
    return withBusy($('btnAuthSubmitCode'), async () => {
      try {
        const r = await api('/api/orca/auth/login/code', { method: 'POST', body: { code: cleaned.value } });
        if (r.ok) {
          orcaPasteHint = null;
          $('authPasteCode').value = '';
          toast('已提交授权码', 2500);
        }
        await loadAuthStatus(true);
      } catch (err) {
        orcaPasteHint = { text: err?.message || '提交失败', tone: 'err' };
        if ($('authPasteMsg')) $('authPasteMsg').textContent = orcaPasteHint.text;
      }
    }, '提交中…');
  });

  // 云端连接器事件委托
  $('cloudConnectorsList')?.addEventListener('input', (e) => {
    const src = e.target?.dataset?.connInput;
    if (src) connPasteDrafts.set(src, e.target.value);
  });
  $('cloudConnectorsList')?.addEventListener('click', async (e) => {
    const t = e.target.closest('button, a');
    if (!t) return;
    if (t.dataset.connOpen) {
      const src = t.dataset.connOpen;
      const url = connectorsData?.connectors?.[src]?.trip?.url || '';
      if (cachedTrimSdk && cachedTrimSdk.isWeb === false && typeof cachedTrimSdk.openURL === 'function' && url) {
        e.preventDefault();
        cachedTrimSdk.openURL(safeHttpsUrl(url)).catch(() => toast('未能打开系统浏览器，请复制链接', 3000));
      }
      return;
    }
    if (t.dataset.connCopy) {
      const src = t.dataset.connCopy;
      return copyText(connectorsData?.connectors?.[src]?.trip?.url || '', t);
    }
    if (t.dataset.connStart) {
      const src = t.dataset.connStart;
      return withBusy(t, async () => {
        try {
          const r = await api('/api/orca/connectors/connect/start', { method: 'POST', body: { source: src, switchAccount: false } });
          if (r.ok) { connPasteDrafts.delete(src); connPasteHints.delete(src); toast(`已发起 ${src} 连接，请打开授权页`, 3000); }
          await loadAllConnectors(true);
        } catch {}
      }, '发起中…');
    }
    if (t.dataset.connCancel) {
      const src = t.dataset.connCancel;
      return withBusy(t, async () => {
        try {
          await api('/api/orca/connectors/connect/cancel', { method: 'POST', body: { source: src } });
          connPasteHints.delete(src);
          connPasteDrafts.delete(src);
          await loadAllConnectors(true);
        } catch {}
      }, '取消中…');
    }
    if (t.dataset.connPaste) {
      const src = t.dataset.connPaste;
      if (!AuthUx) return;
      const read = await AuthUx.readClipboardText();
      if (!read.ok) { connPasteHints.set(src, { text: read.msg, tone: 'err' }); renderCloudConnectors(connectorsData); return toast(read.msg, 3500); }
      connPasteDrafts.set(src, read.value.trim());
      connPasteHints.set(src, { text: '已从剪贴板粘贴，请点击完成绑定', tone: 'ok' });
      renderCloudConnectors(connectorsData);
      return;
    }
    if (t.dataset.connRedeem) {
      const src = t.dataset.connRedeem;
      const input = connPasteDrafts.get(src) || '';
      return withBusy(t, async () => {
        try {
          const r = await api('/api/orca/connectors/connect/redeem', { method: 'POST', body: { source: src, input } });
          connPasteDrafts.delete(src);
          connPasteHints.delete(src);
          toast(r.msg || `${src} 连接成功`, 3000);
          await loadAllConnectors(true);
        } catch (err) {
          connPasteHints.set(src, { text: err?.message || '兑换失败', tone: 'err' });
          renderCloudConnectors(connectorsData);
        }
      }, '绑定中…');
    }
    if (t.dataset.connUnlink) {
      const src = t.dataset.connUnlink;
      if (!confirm(`确定解绑 ${src} 连接器吗？`)) return;
      return withBusy(t, async () => {
        try {
          await api('/api/orca/connectors/unlink', { method: 'POST', body: { source: src, userId: t.dataset.userId || undefined, workspaceId: t.dataset.wsId || undefined } });
          toast(`已解绑 ${src}`, 2500);
          await loadAllConnectors(true);
        } catch {}
      }, '解绑中…');
    }
  });

  // Google 连接器事件
  $('googleClientFile')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try { $('googleClientJson').value = await file.text(); } catch {}
    e.target.value = '';
  });
  $('btnGoogleImportClient')?.addEventListener('click', () => withBusy($('btnGoogleImportClient'), async () => {
    const raw = $('googleClientJson')?.value || '';
    try {
      const r = await api('/api/orca/google/client/import', { method: 'POST', body: { file: raw } });
      $('googleClientJson').value = '';
      if ($('googleClientDetails')) $('googleClientDetails').open = false;
      toast(r.msg || '导入成功', 3000);
      await loadAllConnectors(true);
    } catch (err) {
      if ($('googleMsg')) $('googleMsg').textContent = err?.message || '导入失败';
    }
  }, '导入中…'));
  $('btnGoogleStart')?.addEventListener('click', () => withBusy($('btnGoogleStart'), async () => {
    const services = [];
    if ($('googleSvcGmail')?.checked) services.push('gmail');
    if ($('googleSvcCalendar')?.checked) services.push('calendar');
    if ($('googleSvcFiles')?.checked) services.push('files');
    googlePasteHint = null;
    try {
      const r = await api('/api/orca/google/signin/start', { method: 'POST', body: { services: services.length ? services : undefined } });
      renderGoogleConnector({ ...(googleData || { supported: true, hasClient: true, accounts: [] }), login: r.login });
      toast('已发起 Google 授权，请打开授权页并在完成后粘贴回调地址', 3500);
    } catch {}
  }, '发起中…'));
  $('btnGoogleCancel')?.addEventListener('click', () => withBusy($('btnGoogleCancel'), async () => {
    googlePasteHint = null;
    try {
      const r = await api('/api/orca/google/signin/cancel', { method: 'POST', body: {} });
      renderGoogleConnector({ ...(googleData || { supported: true, hasClient: true, accounts: [] }), login: r.login });
      toast('已取消 Google 授权', 2500);
    } catch {}
  }, '取消中…'));
  $('btnGoogleCopyUrl')?.addEventListener('click', () => copyText($('googleUrlText')?.textContent || '', $('btnGoogleCopyUrl')));
  wireAuthLink(
    $('googleLinkBtn'),
    () => googleData?.login?.url || $('googleUrlText')?.textContent || '',
    () => ({ allowedHosts: AuthUx ? AuthUx.AUTH_LOGIN_HOSTS.google : ['accounts.google.com'] }),
    (msg) => toast(msg, 3500),
  );
  $('btnGooglePasteUrl')?.addEventListener('click', async () => {
    if (!AuthUx) return;
    const read = await AuthUx.readClipboardText();
    if (!read.ok) {
      googlePasteHint = { text: read.msg, tone: 'err' };
      if ($('googleMsg')) $('googleMsg').textContent = read.msg;
      return toast(read.msg, 3500);
    }
    $('googleCallbackUrl').value = read.value.trim();
    googlePasteHint = { text: '已从剪贴板粘贴回调地址，请点击完成绑定', tone: 'ok' };
    if ($('googleMsg')) $('googleMsg').textContent = googlePasteHint.text;
  });
  $('btnGoogleSubmitUrl')?.addEventListener('click', () => {
    const address = ($('googleCallbackUrl')?.value || '').trim();
    if (AuthUx && googleData?.login?.redirectUri) {
      const chk = AuthUx.validatePasteCallbackUrl(address, { expectedRedirectUri: googleData.login.redirectUri, requireState: true });
      if (!chk.ok && chk.nonDestructive) {
        googlePasteHint = { text: chk.msg, tone: 'err' };
        if ($('googleMsg')) $('googleMsg').textContent = chk.msg;
        return toast(chk.msg, 3500);
      }
    }
    return withBusy($('btnGoogleSubmitUrl'), async () => {
      try {
        const r = await api('/api/orca/google/signin/finish', { method: 'POST', body: { address } });
        if (r.ok) {
          googlePasteHint = null;
          $('googleCallbackUrl').value = '';
          toast('Google 账号绑定成功', 3000);
        }
        await loadAllConnectors(true);
      } catch (err) {
        googlePasteHint = { text: err?.message || '回调校验失败，可重新粘贴', tone: 'err' };
        if ($('googleMsg')) $('googleMsg').textContent = googlePasteHint.text;
      }
    }, '校验中…');
  });
  $('googleAccountsList')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-google-disconnect]');
    if (!btn) return;
    const account = btn.dataset.googleDisconnect;
    if (!confirm(`确定断开 Google 账号 ${account} 吗？`)) return;
    return withBusy(btn, async () => {
      try {
        await api('/api/orca/google/disconnect', { method: 'POST', body: { account, revoke: false } });
        toast('已断开 Google 账号', 2500);
        await loadAllConnectors(true);
      } catch {}
    }, '断开中…');
  });

  // MCP OAuth 事件委托
  $('mcpServersList')?.addEventListener('input', (e) => {
    const id = e.target?.dataset?.mcpInput;
    if (id) mcpPasteDrafts.set(id, e.target.value);
  });
  $('mcpServersList')?.addEventListener('click', async (e) => {
    const t = e.target.closest('button, a');
    if (!t) return;
    if (t.dataset.mcpOpen) {
      const id = t.dataset.mcpOpen;
      const srv = (mcpData?.servers || []).find((x) => x.id === id);
      const url = srv?.login?.url || '';
      if (cachedTrimSdk && cachedTrimSdk.isWeb === false && typeof cachedTrimSdk.openURL === 'function' && url) {
        e.preventDefault();
        cachedTrimSdk.openURL(safeHttpsUrl(url)).catch(() => toast('未能打开系统浏览器，请复制链接', 3000));
      }
      return;
    }
    if (t.dataset.mcpCopy) {
      const srv = (mcpData?.servers || []).find((x) => x.id === t.dataset.mcpCopy);
      return copyText(srv?.login?.url || '', t);
    }
    if (t.dataset.mcpStart) {
      const id = t.dataset.mcpStart;
      return withBusy(t, async () => {
        try {
          const r = await api('/api/orca/mcp/signin/start', { method: 'POST', body: { id } });
          if (r.degraded) toast('当前环境无系统密钥环，已展示降级说明', 4000);
          else if (r.ok) { mcpPasteHints.delete(id); toast('已发起 MCP OAuth，请打开授权页', 3000); }
          await loadAllConnectors(true);
        } catch {}
      }, '发起中…');
    }
    if (t.dataset.mcpCancel) {
      const id = t.dataset.mcpCancel;
      return withBusy(t, async () => {
        try {
          await api('/api/orca/mcp/signin/cancel', { method: 'POST', body: { id } });
          mcpPasteHints.delete(id);
          mcpPasteDrafts.delete(id);
          await loadAllConnectors(true);
        } catch {}
      }, '取消中…');
    }
    if (t.dataset.mcpPaste) {
      const id = t.dataset.mcpPaste;
      if (!AuthUx) return;
      const read = await AuthUx.readClipboardText();
      if (!read.ok) { mcpPasteHints.set(id, { text: read.msg, tone: 'err' }); renderMcpConnectors(mcpData); return toast(read.msg, 3500); }
      mcpPasteDrafts.set(id, read.value.trim());
      mcpPasteHints.set(id, { text: '已从剪贴板粘贴回调内容，请点击完成授权', tone: 'ok' });
      renderMcpConnectors(mcpData);
      return;
    }
    if (t.dataset.mcpFinish) {
      const id = t.dataset.mcpFinish;
      const callbackUrl = mcpPasteDrafts.get(id) || '';
      return withBusy(t, async () => {
        try {
          const r = await api('/api/orca/mcp/signin/finish', { method: 'POST', body: { id, callbackUrl } });
          if (r.ok) {
            mcpPasteDrafts.delete(id);
            mcpPasteHints.delete(id);
            toast(r.msg || 'MCP OAuth 授权成功', 3000);
          }
          await loadAllConnectors(true);
        } catch (err) {
          mcpPasteHints.set(id, { text: err?.message || '回调校验失败，可重新粘贴', tone: 'err' });
          renderMcpConnectors(mcpData);
        }
      }, '验证中…');
    }
    if (t.dataset.mcpSignout) {
      const id = t.dataset.mcpSignout;
      if (!confirm('确定退出该 MCP 服务的 OAuth 登录吗？')) return;
      return withBusy(t, async () => {
        try {
          await api('/api/orca/mcp/signout', { method: 'POST', body: { id } });
          toast('已退出 MCP OAuth 登录', 2500);
          await loadAllConnectors(true);
        } catch {}
      }, '退出中…');
    }
  });

  async function boot() {
    let me;
    try {
      const resp = await fetch(BASE + '/api/auth/me', { credentials: 'same-origin', headers: { ...CONSOLE_HEADER } });
      me = await resp.json();
    } catch {
      $('stateText').textContent = '连接失败';
      $('topSub').textContent = '无法连接控制台服务，请稍后刷新';
      toast('无法连接控制台服务，请检查服务是否已启动', 5000);
      return;
    }
    authState = me;
    updateConsoleAuthButtons();
    if (!me.authed) {
      if (me.gateway) {
        $('stateText').textContent = '需要管理员身份';
        $('accessNotice').hidden = false;
        $('accessNotice').textContent = '请以管理员账号从飞牛桌面打开 Orca 控制台。';
        return;
      }
      $('loginForm').hidden = me.needsPassword;
      showLogin(true, me.needsPassword ? '尚未设置访问密码，请先从飞牛桌面入口进入控制台设置' : '请输入访问密码');
      return;
    }
    showLogin(false);
    $('workspacePick').onclick = () => {
      $('workspaceMessage').textContent = '请从飞牛统一网关以管理员身份打开，或手动授权后刷新授权。';
    };
    if (me.gateway && BASE) {
      loadTrimSdk();
      import(BASE + '/shared-picker.js').then(({setupPicker}) => {
        setupPicker($('workspacePick'), $('workspaceMessage'), paths => workspaceRequest('browse', '', paths));
      }).catch(() => { $('workspaceMessage').textContent = '飞牛 SDK 加载失败，请刷新页面。'; });
    }
    const initialTab = location.hash.slice(1) || 'agents';
    activateTab(initialTab, false, true);
    loadStatus(true);
    loadUpdateStatus();
    if (activeTab === 'workbench') {
      loadAuthStatus(true);
      loadGhStatus(true);
      loadAllConnectors(true);
    }
    loadSettings();
    loadAgents(false);
    loadRelays();
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && authState.authed) {
      loadStatus(true);
      if (activeTab === 'workbench' && lastAuthRunning) {
        clearTimeout(authPollTimer);
        authPollTimer = null;
        loadAuthStatus(true);
      }
      if (activeTab === 'workbench' && (lastGhRunning || ghAuthData?.loginState?.running || ghAuthData?.login?.running)) {
        clearTimeout(ghPollTimer);
        ghPollTimer = null;
        loadGhStatus(true);
      }
      if (activeTab === 'workbench' && (googleData?.login?.running || Object.values(connectorsData?.connectors || {}).some((c) => c?.trip?.running))) {
        loadAllConnectors(true);
      }
      if (activeTab === 'logs' && $('logAuto')?.checked) loadLogs(true);
      if (nativePanelActive(activeAgentId) && nativeAuthCache.get(activeAgentId)?.login?.running) {
        clearTimeout(nativeAuthPollTimer);
        nativeAuthPollTimer = null;
        loadNativeAuthStatus(activeAgentId, true);
      }
      if (activeTab === 'agents' && activeAgentId && MANAGED_ACCOUNT_AGENTS.has(activeAgentId) && isManagedSignInActive(managedAccountsCache.get(activeAgentId)?.signIn)) {
        clearManagedPoll();
        loadManagedAccounts(activeAgentId, true);
      }
      syncInstallPoll();
    }
  });

  boot();
  setInterval(() => {
    if (authState.authed && !document.hidden && !statusRequest) loadStatus(true);
  }, 4000);
})();
