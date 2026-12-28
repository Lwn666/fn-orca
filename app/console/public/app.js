/* Orca 控制台前端（零构建，原生 JS） */
(() => {
  const BASE = location.pathname.startsWith('/app/Orca') ? '/app/Orca' : '';
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let toastTimer = null;
  function toast(msg, ms = 2600) {
    const t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), ms);
  }

  let authState = { authed: false, gateway: false, needsPassword: false };
  let statusData = null;
  let agentsData = null;
  let settingsData = null;
  let browseTargetAgent = null;
  let browseCur = '/vol1';
  const relayModelsCache = {};

  function showLogin(show, hint) {
    $('loginOverlay').classList.toggle('show', show);
    if (hint) $('loginHint').textContent = hint;
  }

  async function api(path, opts = {}) {
    const init = { method: opts.method || 'GET', headers: {}, credentials: 'same-origin' };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    const r = await fetch(BASE + path, init);
    let data = {};
    try { data = await r.json(); } catch {}
    if (r.status === 401) {
      showLogin(true, data.msg || '请先登录');
      throw Object.assign(new Error(data.msg || '未登录'), { status: 401 });
    }
    if (r.status === 403) {
      toast(data.msg || '需要管理员身份', 3500);
      throw Object.assign(new Error(data.msg || 'forbidden'), { status: 403 });
    }
    if (!r.ok) {
      toast(data.msg || `请求失败（${r.status}）`, 3500);
      throw Object.assign(new Error(data.msg || `HTTP ${r.status}`), { status: r.status });
    }
    return data;
  }

  // ---------- Tabs ----------
  $('tabs').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-tab]');
    if (!btn) return;
    document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b === btn));
    document.querySelectorAll('.tab').forEach((s) => s.classList.toggle('active', s.id === 'tab-' + btn.dataset.tab));
    if (btn.dataset.tab === 'logs') loadLogs();
    if (btn.dataset.tab === 'agents') { loadAgents(false); loadRelayTemplate(); }
    if (btn.dataset.tab === 'settings') loadSettings();
    if (btn.dataset.tab === 'access') loadSettings();
  });

  function fmtUptime(sec) {
    if (sec == null) return '—';
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return h ? `${h} 小时 ${m} 分` : m ? `${m} 分 ${s} 秒` : `${s} 秒`;
  }

  // ---------- 概览 ----------
  function renderStatus(s) {
    statusData = s;
    const pill = $('statePill');
    pill.classList.toggle('on', !!s.running);
    pill.classList.toggle('off', !s.running);
    $('stateText').textContent = s.running ? '运行中' : '已停止';
    $('verBadge').textContent = 'Orca v' + s.version;
    $('ovState').textContent = s.running ? `运行中（PID ${s.pid}）` : '已停止';
    $('ovUptime').textContent = s.running ? fmtUptime(s.uptimeSec) : '—';
    $('ovConsoleVer').textContent = 'v' + (s.consoleVersion || '—');
    $('ovOrcaVer').textContent = 'v' + s.version;
    if ($('upConsoleVer')) $('upConsoleVer').textContent = 'v' + (s.consoleVersion || '—');
    if ($('upCurVer')) $('upCurVer').textContent = 'v' + s.version;
    $('ovPort').textContent = s.orcaPort;
    $('ovAddr').textContent = s.pairingAddress;
    $('lanHint').textContent = `本机局域网 IP：${s.lanIP}`;
    const errBox = $('ovError');
    if (s.lastError) { errBox.textContent = s.lastError; errBox.classList.add('show'); }
    else errBox.classList.remove('show');

    const pairBox = $('pairBox');
    if (s.running && s.pairingUrl) {
      pairBox.innerHTML = `<div class="codebox"><code id="pairUrlText">${esc(s.pairingUrl)}</code></div>`;
    } else if (s.running) {
      pairBox.innerHTML = '<div class="faint">服务端正在启动，配对链接稍后出现…</div>';
    } else {
      pairBox.innerHTML = '<div class="faint">服务端未运行，启动后会在这里显示配对链接</div>';
    }
    $('topSub').textContent = `远程服务端 · ${s.running ? '已就绪' : '已停止'} · 端口 ${s.orcaPort}`;
  }

  async function loadStatus() {
    try {
      const s = await api('/api/status');
      renderStatus(s);
    } catch {}
  }

  $('btnStart').onclick = async () => { try { const r = await api('/api/orca/start', { method: 'POST' }); toast(r.msg || '已发送启动'); setTimeout(loadStatus, 800); } catch {} };
  $('btnStop').onclick = async () => { try { const r = await api('/api/orca/stop', { method: 'POST' }); toast(r.msg || '已发送停止'); setTimeout(loadStatus, 800); } catch {} };
  $('btnRestart').onclick = async () => { try { const r = await api('/api/orca/restart', { method: 'POST' }); toast(r.msg || '重启中'); setTimeout(loadStatus, 1800); } catch {} };

  async function copyText(text, btn) {
    try {
      await navigator.clipboard.writeText(text);
      if (btn) { const old = btn.textContent; btn.textContent = '已复制'; setTimeout(() => { btn.textContent = old; }, 1200); }
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); toast('已复制'); } catch { toast('复制失败，请手动选择文本复制'); }
      ta.remove();
    }
  }
  $('btnCopyPair').onclick = () => {
    const el = document.querySelector('#pairBox code');
    if (!el) return toast('暂无配对链接');
    copyText(el.textContent, $('btnCopyPair'));
  };
  $('btnRefreshPair').onclick = async () => {
    try {
      const r = await api('/api/pairing/refresh', { method: 'POST', body: {} });
      if (r.ok && r.pairingUrl) { toast('已生成新链接'); loadStatus(); }
      else toast(r.msg || '生成失败', 3500);
    } catch {}
  };
  $('btnMobilePair').onclick = async () => {
    try {
      const r = await api('/api/pairing/refresh', { method: 'POST', body: { mobile: true } });
      if (r.ok && r.pairingUrl) {
        $('qrBox').innerHTML = `<div class="codebox"><code>${esc(r.pairingUrl)}</code><button class="ghost small" id="btnCopyMob">复制</button></div><div class="hint">在手机 Orca App 中选择 Pair，粘贴此链接（或在服务端终端扫描二维码）。</div>`;
        $('btnCopyMob').onclick = () => copyText(r.pairingUrl, $('btnCopyMob'));
        toast('已生成手机配对链接');
      } else toast(r.msg || '生成失败', 3500);
    } catch {}
  };

  // ---------- Orca Cloud 账号登录 ----------
  let authPollTimer = null;
  function renderAuth(data) {
    const badge = $('authBadge');
    const hint = $('authHint');
    const box = $('authLoginBox');
    if (!badge) return;
    if (data.signedIn) {
      badge.textContent = '已登录';
      badge.className = 'badge ok';
      const r = data.result || {};
      const acct = r.account || r.user || r.organization || null;
      const detail = acct ? (typeof acct === 'string' ? acct : (acct.email || acct.name || acct.login || JSON.stringify(acct).slice(0, 120))) : '';
      hint.textContent = 'Orca Cloud 已登录' + (detail ? `（${detail}）` : '') + '，Bots / GitHub 等连接可以使用。';
      box.style.display = 'none';
      $('btnAuthLogin').style.display = 'none';
      $('btnAuthLogout').style.display = '';
    } else {
      badge.textContent = '未登录';
      badge.className = 'badge';
      $('btnAuthLogin').style.display = '';
      $('btnAuthLogout').style.display = 'none';
      const lg = data.login || {};
      if (lg.running && lg.url && lg.code) {
        box.style.display = 'block';
        $('authCode').textContent = lg.code;
        $('authLinkBtn').href = lg.url;
        $('authUrlText').textContent = lg.url;
        hint.textContent = lg.message || '等待批准…';
      } else if (lg.running) {
        box.style.display = 'none';
        hint.textContent = lg.message || '正在生成登录链接…';
      } else {
        box.style.display = 'none';
        hint.textContent = lg.message && /失败|过期|取消/.test(lg.message) ? lg.message : '尚未登录 Orca Cloud。';
      }
    }
  }
  async function loadAuthStatus() {
    try {
      const data = await api('/api/orca/auth/status');
      renderAuth(data);
      clearTimeout(authPollTimer);
      authPollTimer = null;
      const waiting = (data.login && data.login.running) || !data.signedIn && data.login && data.login.running;
      if (waiting) {
        authPollTimer = setTimeout(loadAuthStatus, 2000);
      } else if (data.signedIn) {
        authPollTimer = null;
      }
      return data;
    } catch { return null; }
  }
  async function startAuthLogin() {
    try {
      const r = await api('/api/orca/auth/login', { method: 'POST', body: {} });
      renderAuth({ signedIn: false, login: r.login || {} });
      toast('已生成登录链接，请在打开的页面批准', 3000);
      clearTimeout(authPollTimer);
      authPollTimer = setTimeout(loadAuthStatus, 1500);
    } catch {}
  }
  async function doAuthLogout() {
    try {
      const r = await api('/api/orca/auth/logout', { method: 'POST', body: {} });
      toast(r.msg || '已退出登录', 3000);
      loadAuthStatus();
    } catch {}
  }

  // ---------- Orca 版本与更新 ----------
  let updatePollTimer = null;
  let lastUpdateInfo = null;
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
    } else {
      $('btnUpDo').disabled = false;
      $('btnUpCheck').disabled = false;
      if (st.phase === 'done') {
        wrap.style.display = 'block';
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
      const st = await api('/api/orca/update/status');
      renderUpdateStatus(st);
      if (st.current && $('upCurVer')) $('upCurVer').textContent = 'v' + st.current;
      if (st.running) {
        clearTimeout(updatePollTimer);
        updatePollTimer = setTimeout(async () => {
          await loadUpdateStatus();
          if (!updatePollTimer) return;
          loadStatus();
        }, 1000);
      } else {
        clearTimeout(updatePollTimer);
        updatePollTimer = null;
        if (st.phase === 'done' && st.finishedAt) loadStatus();
      }
    } catch {}
  }
  async function checkOrcaUpdate() {
    const ver = ($('upVersion')?.value || '').trim();
    const hint = $('upHint');
    hint.textContent = '正在检查更新…';
    try {
      const r = await api('/api/orca/update/check' + (ver ? '?version=' + encodeURIComponent(ver) : ''));
      if (!r.ok) { hint.textContent = r.msg || '检查失败'; return; }
      lastUpdateInfo = r;
      $('upLatestVer').textContent = 'v' + r.latest;
      const badge = $('updateBadge');
      if (r.hasUpdate) { badge.textContent = '有更新'; badge.className = 'badge warn'; }
      else { badge.textContent = '已是最新'; badge.className = 'badge ok'; }
      hint.textContent = r.message + (r.size ? ` · 安装包 ${(r.size / 1048576).toFixed(1)} MB` : '');
    } catch (e) { hint.textContent = '检查更新失败'; }
  }
  async function doOrcaUpdate() {
    const ver = ($('upVersion')?.value || '').trim();
    try {
      const r = await api('/api/orca/update', { method: 'POST', body: { version: ver } });
      toast(r.msg || '已开始更新', 3000);
      await loadUpdateStatus();
    } catch {}
  }

  // ---------- Agents ----------
  function statusOfAgent(a) {
    const c = a.configured;
    if (c.enabled && c.path && a.wrapperExists) return { cls: 'ok', text: '已接入' };
    if (c.enabled && c.path && !a.wrapperExists) return { cls: 'warn', text: '配置已保存，包装脚本缺失' };
    if (!c.enabled) return { cls: '', text: '已停用' };
    const runnable = a.candidates.some((x) => x.runnable);
    if (runnable) return { cls: 'warn', text: '可接入' };
    if (a.unreadable.length || a.candidates.some((x) => x.error && /permission/i.test(x.error))) return { cls: 'warn', text: '需授权' };
    return { cls: '', text: '未安装' };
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

  function renderAgents() {
    if (!agentsData) return;
    $('binDirHint').textContent = agentsData.binDir;
    const list = $('agentsList');
    const isDetected = (a) => !!(a && ((a.candidates && a.candidates.length) || a.configured.path || a.wrapperExists));
    const visibleIds = agentsData.order.filter((id) => isDetected(agentsData.agents[id]));
    const hiddenIds = agentsData.order.filter((id) => !visibleIds.includes(id));
    const sel = $('manualAgent');
    if (sel) {
      const opts = (hiddenIds.length ? hiddenIds : agentsData.order).map((id) => {
        const a = agentsData.agents[id];
        return `<option value="${esc(id)}">${esc(a.label)} (${esc(a.cmd)})</option>`;
      });
      const prev = sel.value;
      sel.innerHTML = opts.join('');
      if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
    }
    const html = visibleIds.map((id) => {
      const a = agentsData.agents[id];
      if (!a) return '';
      const st = statusOfAgent(a);
      const cands = a.candidates || [];
      const hasRunnable = cands.some((c) => c.runnable);
      const envRelay = !!(a.configured.env && (a.configured.env.ANTHROPIC_BASE_URL || a.configured.env.ANTHROPIC_API_KEY || a.configured.env.ANTHROPIC_AUTH_TOKEN || a.configured.env.OPENAI_BASE_URL || a.configured.env.OPENAI_API_KEY || a.configured.env.ORCA_GATEWAY_API_KEY));
      const relayConfigured = !!(a.relayApplied || envRelay);
      const candHtml = cands.length ? cands.map((c) => `
        <div class="cand">
          <div class="p mono">${esc(c.path)}</div>
          <div class="meta">${c.runnable ? `v${esc(c.version || '?')}` : esc(c.error || '不可用')} · ${esc(c.source)}${c.auth ? ' · 已检测到登录态' : ''}</div>
          <button class="ghost small" data-act="pick" data-agent="${id}" data-path="${esc(c.path)}" ${c.runnable ? '' : 'disabled'}>选用</button>
        </div>`).join('') : '<div class="faint">未在应用目录或 PATH 中发现可执行文件</div>';
      const unreadPaths = (a.unreadable || []).map((u) => u.path);
      const aclCmd = unreadPaths.length ? `sudo setfacl -R -m u:Orca:rX ${unreadPaths[0]}` : '';
      const unreadHtml = unreadPaths.length && !hasRunnable
        ? `<div class="guide-box">
            <div><b>需要授权才能接入</b>：目录 <span class="mono">${unreadPaths.map(esc).join('、')}</span> 当前应用用户（Orca）无权读取。</div>
            <div class="hint">飞牛的「可访问文件」只能选择用户 / 共享目录，选不了 <span class="mono">@appdata</span> 系统目录。请管理员在 NAS 终端执行只读 ACL 授权：</div>
            <div class="codebox"><code>${esc(aclCmd)}</code><button class="ghost small" data-act="copy-cmd" data-cmd="${esc(aclCmd)}">复制</button></div>
            <div class="hint">授权后点「重新扫描」。撤销授权：<span class="mono">sudo setfacl -R -x u:Orca ${esc(unreadPaths[0])}</span></div>
          </div>`
        : (unreadPaths.length ? `<div class="hint">注：<span class="mono">${unreadPaths.map(esc).join('、')}</span> 目录不可列举（无读取权限），但已通过已知路径探测到 CLI，不影响使用。</div>` : '');
      const envCfg = a.configured.env || {};
      const relayUrl = envCfg.ANTHROPIC_BASE_URL || '';
      const relayHasKey = !!(envCfg.ANTHROPIC_API_KEY || envCfg.ANTHROPIC_AUTH_TOKEN);
      const relayProxy = envCfg.HTTP_PROXY || envCfg.HTTPS_PROXY || envCfg.ALL_PROXY || envCfg.https_proxy || '';
      const relayAuth = (envCfg.ANTHROPIC_AUTH_TOKEN && !envCfg.ANTHROPIC_API_KEY) ? 'bearer' : (envCfg.ANTHROPIC_API_KEY ? 'x-api-key' : 'auto');
      const relayModel = envCfg.ANTHROPIC_MODEL || '';
      const body = `
        <div class="agent-body">
          <div class="row" style="margin-top:8px">
            <input type="text" id="path-${id}" value="${esc(a.configured.path)}" placeholder="可执行文件绝对路径，例如 /vol1/@appdata/.../claude">
            <button class="ghost small" data-act="browse" data-agent="${id}">浏览</button>
          </div>
          <div style="margin-top:8px">${candHtml}</div>
          ${unreadHtml}
          <div class="agent-cols">
            <div>
              <label class="flabel" for="env-${id}">环境变量（每行 KEY=VALUE，可选）</label>
              <textarea id="env-${id}" rows="2" placeholder="例如 HTTPS_PROXY=http://127.0.0.1:7890">${esc(envToText(a.configured.env))}</textarea>
            </div>
            <div>
              <label class="flabel" for="home-${id}">登录态目录</label>
              <select id="home-${id}">
                <option value="isolated" ${a.configured.homeMode !== 'reuse' ? 'selected' : ''}>隔离（推荐，独立登录）</option>
                <option value="reuse" ${a.configured.homeMode === 'reuse' ? 'selected' : ''}>复用本机 app 登录目录${a.configured.reuseHome ? `（${esc(a.configured.reuseHome)}）` : ''}</option>
              </select>
              <div class="hint">隔离目录：<span class="mono">${esc(a.home)}</span></div>
            </div>
          </div>
          <div class="btn-row" style="margin-top:12px">
            <button class="small" data-act="save" data-agent="${id}">保存并接入</button>
            <button class="ghost small" data-act="test" data-agent="${id}">测试</button>
            <button class="ghost small" data-act="disable" data-agent="${id}">停用</button>
            ${id === 'claude' ? `<button class="ghost small" data-act="import" data-agent="${id}">导入本机登录态</button>` : ''}
          </div>
          <div class="hint" id="msg-${id}"></div>
          ${!a.loggedIn && !relayConfigured && st.text !== '未安装' ? `<div class="hint">未检测到登录态：可在 Orca 终端里运行 <span class="mono">${esc(a.cmd)}</span> 完成登录${id === 'claude' ? '；如果你用的是中转站 / 自定义端点，展开下面的「中转站配置」填写即可' : ''}。</div>` : ''}
          <div class="btn-row" style="margin-top:8px"><button class="ghost small" data-act="apply-template" data-agent="${id}">应用中转站模板</button><span class="hint" style="margin:0">由页面顶部「中转站模板」统一配置</span></div>
        </div>`;
      const collapsed = st.text === '未安装';
      return `
      <div class="agent-card${collapsed ? ' mini' : ''}" data-agent="${id}">
        <div class="agent-head">
          <span class="name">${esc(a.label)}</span>
          <span class="cmd mono">${esc(a.cmd)}</span>
          <span class="spacer"></span>
          <span class="badge ${st.cls}">${esc(st.text)}</span>
          ${relayConfigured ? '<span class="badge ok">已配置自定义端点</span>' : (a.loggedIn ? '<span class="badge ok">已登录</span>' : '')}
        </div>
        ${collapsed ? `<details class="agent-details"><summary class="faint">手动配置</summary>${body}</details>` : body}
      </div>`;
    }).join('');
    list.innerHTML = html;
  }

  async function loadAgents(force) {
    try {
      if (force) {
        const r = await api('/api/agents/rescan', { method: 'POST', body: {} });
        agentsData = { agents: r.agents, order: r.order, binDir: agentsData?.binDir || '' };
        // rescan 返回里没有 binDir，补一次 GET
        const g = await api('/api/agents');
        agentsData = g;
        if (r.changes && r.changes.length) toast(`已自动接入：${r.changes.map((c) => c.label || c.agent).join('、')}`, 3500);
        else toast('扫描完成，未发现新的可接入 agent');
      } else {
        agentsData = await api('/api/agents');
      }
      renderAgents();
    } catch {}
  }

  $('btnRescan').onclick = () => loadAgents(true);

  $('agentsList').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-act]');
    if (!btn) return;
    const id = btn.dataset.agent;
    const act = btn.dataset.act;
    const msgEl = () => $(`msg-${id}`);
    if (act === 'pick') {
      $(`path-${id}`).value = btn.dataset.path;
      toast('已填入路径，点击「保存并接入」生效');
      return;
    }
    if (act === 'copy-cmd') {
      copyText(btn.dataset.cmd || '', btn);
      return;
    }
    if (act === 'browse') {
      browseTargetAgent = id;
      openBrowse($(`path-${id}`).value || '/vol1');
      return;
    }
    if (act === 'apply-template') {
      try {
        const r = await api('/api/relay/template/apply', { method: 'POST', body: {} });
        toast(r.msg || '已应用中转站模板', 3000);
        loadAgents(false);
        loadRelayTemplate();
      } catch {}
      return;
    }
    if (act === 'test') {
      try {
        const r = await api('/api/agents/test', { method: 'POST', body: { agent: id } });
        if (msgEl()) msgEl().textContent = r.ok ? `测试通过（${r.ms} ms）：${r.output || '无输出'}` : `测试失败（code ${r.code}）：${r.output || ''}`;
        toast(r.ok ? '测试通过' : '测试失败', 3000);
      } catch {}
      return;
    }
    if (act === 'import') {
      try {
        const r = await api('/api/agents/import-login', { method: 'POST', body: { agent: id } });
        toast(r.msg || (r.ok ? '已导入' : '导入失败'), 3500);
        loadAgents(false);
      } catch {}
      return;
    }
    if (act === 'disable') {
      try {
        const r = await api('/api/agents/save', { method: 'POST', body: { agent: id, path: $(`path-${id}`).value.trim(), env: {}, enabled: false, homeMode: 'isolated' } });
        toast(r.msg || '已停用');
        loadAgents(false);
      } catch {}
      return;
    }
    if (act === 'save') {
      let env;
      try { env = textToEnv($(`env-${id}`).value); } catch (err) { toast(err.message, 3500); return; }
      const path = $(`path-${id}`).value.trim();
      const homeMode = $(`home-${id}`).value;
      if (!path) { toast('请先填写或选择 CLI 路径', 3000); return; }
      try {
        const r = await api('/api/agents/save', { method: 'POST', body: { agent: id, path, env, enabled: true, homeMode, source: 'manual' } });
        let m = r.msg || '已保存';
        if (r.imported && r.imported.ok) m += '；' + r.imported.msg;
        toast(m, 3500);
        loadAgents(false);
      } catch {}
      return;
    }
  });

  // ---------- 中转站模板 ----------
  let tplModelsCache = [];
  async function loadRelayTemplate() {
    try {
      const t = await api('/api/relay/template');
      $('tplUrl').value = t.baseUrl || '';
      $('tplProxy').value = t.proxy || '';
      $('tplAuth').value = t.auth || 'auto';
      $('tplKey').placeholder = t.hasKey ? '已配置（留空保持不变）' : 'sk-...';
      $('tplKey').value = '';
      const badge = $('tplBadge');
      badge.textContent = t.configured ? '已配置' : '未配置';
      badge.className = 'badge' + (t.configured ? ' ok' : '');
      if (Array.isArray(t.models) && t.models.length) {
        tplModelsCache = t.models;
        const sel = $('tplModel');
        sel.innerHTML = t.models.map((m) => `<option value="${esc(m.id)}">${esc(m.name)} — ${esc(m.id)}</option>`).join('');
        if (t.model && t.models.some((m) => m.id === t.model)) sel.value = t.model;
        sel.disabled = false;
        $('tplHint').textContent = `当前模板模型：${t.model || '未选择'} · 已缓存 ${t.models.length} 个模型`;
      } else {
        $('tplHint').textContent = t.configured ? `当前模板模型：${t.model || '未选择'}（点「拉取模型」刷新模型列表）` : '';
      }
    } catch {}
  }
  async function fetchTemplateModels() {
    const url = $('tplUrl').value.trim();
    const key = $('tplKey').value.trim();
    const auth = $('tplAuth').value;
    const proxy = $('tplProxy').value.trim();
    if (!url) { toast('请填写 API 地址', 3000); return; }
    $('tplHint').textContent = '正在拉取模型…';
    try {
      const r = await api('/api/relay/models', { method: 'POST', body: { baseUrl: url, apiKey: key, auth, proxy } });
      if (!r.ok) { $('tplHint').textContent = r.msg || '拉取失败'; toast(r.msg || '拉取模型失败', 3500); return; }
      tplModelsCache = r.models;
      const sel = $('tplModel');
      const prev = sel.value;
      sel.innerHTML = r.models.map((m) => `<option value="${esc(m.id)}">${esc(m.name)} — ${esc(m.id)}</option>`).join('');
      if (prev && r.models.some((m) => m.id === prev)) sel.value = prev;
      sel.disabled = false;
      $('tplHint').textContent = `已从 ${r.baseUrl} 拉取 ${r.models.length} 个模型，请选择模型后保存模板。`;
      toast(`已获取 ${r.models.length} 个模型`, 2500);
    } catch {}
  }
  async function saveRelayTemplate() {
    const baseUrl = $('tplUrl').value.trim();
    const apiKey = $('tplKey').value.trim();
    const auth = $('tplAuth').value;
    const proxy = $('tplProxy').value.trim();
    const model = $('tplModel').value.trim();
    if (!baseUrl) { toast('请填写 API 地址', 3000); return; }
    if (!model) { toast('请先点「拉取模型」并选择模型', 3000); return; }
    try {
      const r = await api('/api/relay/template', { method: 'POST', body: { baseUrl, apiKey, auth, proxy, model, models: tplModelsCache } });
      toast(r.msg || '模板已保存并应用', 3500);
      $('tplKey').value = '';
      await loadRelayTemplate();
      await loadAgents(false);
    } catch {}
  }

  // ---------- 文件浏览 ----------
  async function openBrowse(p) {
    $('browseModal').classList.add('show');
    await browseTo(p);
  }
  async function browseTo(p) {
    try {
      const r = await api('/api/browse?path=' + encodeURIComponent(p));
      browseCur = r.path;
      $('browsePath').textContent = r.path;
      if (r.error) { $('browseList').innerHTML = `<div class="item" style="cursor:default">${esc(r.error)}</div>`; return; }
      const items = [];
      if (r.parent && r.parent !== r.path) items.push(`<div class="item" data-dir="${esc(r.parent)}">⬆ ..</div>`);
      for (const ent of r.entries || []) {
        items.push(`<div class="item" data-${ent.dir ? 'dir' : 'file'}="${esc(ent.path)}">${ent.dir ? '📁' : '📄'} ${esc(ent.name)}</div>`);
      }
      $('browseList').innerHTML = items.join('') || '<div class="item" style="cursor:default">空目录</div>';
    } catch {}
  }
  $('browseList').addEventListener('click', (e) => {
    const it = e.target.closest('.item');
    if (!it) return;
    if (it.dataset.dir) return browseTo(it.dataset.dir);
    if (it.dataset.file && browseTargetAgent) {
      if (browseTargetAgent === 'manual') $('manualPath').value = it.dataset.file;
      else $(`path-${browseTargetAgent}`).value = it.dataset.file;
      $('browseModal').classList.remove('show');
      toast('已填入路径，点击「保存并接入」生效');
    }
  });
  $('browseClose').onclick = () => $('browseModal').classList.remove('show');
  $('browseUse').onclick = () => {
    if (browseTargetAgent === 'manual') $('manualPath').value = browseCur;
    else if (browseTargetAgent) $(`path-${browseTargetAgent}`).value = browseCur;
    $('browseModal').classList.remove('show');
  };

  // ---------- 设置 ----------
  async function loadSettings() {
    try {
      settingsData = await api('/api/settings');
      $('pairAddr').value = settingsData.pairingAddress || '';
      $('bindAddr').value = settingsData.bindAddress || '';
      $('orcaEnv').value = envToText(settingsData.env);
      $('tcpEnabled').checked = !!settingsData.access.tcpEnabled;
      $('tcpPort').value = settingsData.access.tcpPort;
      $('sessionHours').value = settingsData.access.sessionHours;
      const p = settingsData.paths || {};
      $('pathsGrid').innerHTML = Object.entries({
        '应用数据目录': p.pkgvar, '包装脚本目录': p.binDir, 'Orca HOME': p.homeDir, 'Orca Profile': p.profileDir, 'Agents 登录态目录': p.agentsDir, '日志文件': p.logFile,
      }).map(([k, v]) => `<div><span class="k">${esc(k)}</span><span class="v mono">${esc(v)}</span></div>`).join('');
    } catch {}
  }
  $('btnSaveSettings').onclick = async () => {
    let env;
    try { env = textToEnv($('orcaEnv').value); } catch (err) { toast(err.message, 3500); return; }
    try {
      const r = await api('/api/settings', { method: 'POST', body: { pairingAddress: $('pairAddr').value.trim(), bindAddress: $('bindAddr').value.trim(), env } });
      toast(r.msg || '已保存', 3000);
    } catch {}
  };
  $('btnSaveAccess').onclick = async () => {
    const body = {
      tcpEnabled: $('tcpEnabled').checked,
      tcpPort: $('tcpPort').value.trim(),
      sessionHours: $('sessionHours').value.trim(),
    };
    const pw = $('tcpPassword').value;
    if (pw) body.password = pw;
    try {
      const r = await api('/api/access', { method: 'POST', body });
      $('tcpPassword').value = '';
      toast(r.msg || '已保存', 3000);
      loadSettings();
      loadStatus();
    } catch {}
  };

  // ---------- 日志 ----------
  async function loadLogs() {
    try {
      const r = await api('/api/logs?lines=300');
      const box = $('logBox');
      box.textContent = r.log || '（暂无日志）';
      box.scrollTop = box.scrollHeight;
    } catch {}
  }
  $('btnRefreshLog').onclick = loadLogs;

  // ---------- 登录 ----------
  $('btnLogin').onclick = async () => {
    $('loginError').classList.remove('show');
    try {
      const r = await fetch(BASE + '/api/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify({ password: $('loginPassword').value }),
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok && data.ok) { showLogin(false); $('loginPassword').value = ''; boot(); }
      else { $('loginError').textContent = data.msg || '登录失败'; $('loginError').classList.add('show'); }
    } catch (e) {
      $('loginError').textContent = '网络错误'; $('loginError').classList.add('show');
    }
  };
  $('loginPassword').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btnLogin').click(); });

  // ---------- 手动添加 / 说明页 ----------
  const manualBrowse = $('btnManualBrowse');
  if (manualBrowse) manualBrowse.onclick = () => { browseTargetAgent = 'manual'; openBrowse($('manualPath').value.trim() || '/vol1'); };
  const manualSave = $('btnManualSave');
  if (manualSave) manualSave.onclick = async () => {
    const agent = $('manualAgent').value;
    const path = $('manualPath').value.trim();
    if (!agent) return toast('请选择 Agent 类型', 3000);
    if (!path) return toast('请填写或浏览选择可执行文件路径', 3000);
    let env;
    try { env = textToEnv($('manualEnv').value); } catch (err) { toast(err.message, 3500); return; }
    try {
      const r = await api('/api/agents/save', { method: 'POST', body: { agent, path, env, enabled: true, homeMode: 'isolated', source: 'manual' } });
      $('manualMsg').textContent = r.msg || '已保存';
      toast(r.msg || '已保存并接入', 3000);
      $('manualPath').value = '';
      $('manualEnv').value = '';
      loadAgents(false);
    } catch {}
  };
  const manualRescan = $('btnManualRescan');
  if (manualRescan) manualRescan.onclick = () => loadAgents(true);
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.copy-btn');
    if (btn) { copyText(btn.dataset.cmd || '', btn); return; }
    const link = e.target.closest('#linkHelpTab');
    if (link) {
      e.preventDefault();
      const tabBtn = document.querySelector('#tabs button[data-tab="help"]');
      if (tabBtn) tabBtn.click();
    }
  });

  // ---------- 启动 ----------
  const authLoginBtn = $('btnAuthLogin');
  if (authLoginBtn) authLoginBtn.onclick = startAuthLogin;
  const authLogoutBtn = $('btnAuthLogout');
  if (authLogoutBtn) authLogoutBtn.onclick = doAuthLogout;
  const authCopyBtn = $('btnAuthCopyCode');
  if (authCopyBtn) authCopyBtn.onclick = () => copyText($('authCode').textContent, authCopyBtn);
  const upCheckBtn = $('btnUpCheck');
  if (upCheckBtn) upCheckBtn.onclick = checkOrcaUpdate;
  const upDoBtn = $('btnUpDo');
  if (upDoBtn) upDoBtn.onclick = doOrcaUpdate;
  const tplFetchBtn = $('btnTplFetch');
  if (tplFetchBtn) tplFetchBtn.onclick = fetchTemplateModels;
  const tplSaveBtn = $('btnTplSave');
  if (tplSaveBtn) tplSaveBtn.onclick = saveRelayTemplate;
  const tplApplyBtn = $('btnTplApply');
  if (tplApplyBtn) tplApplyBtn.onclick = async () => {
    try {
      const r = await api('/api/relay/template/apply', { method: 'POST', body: {} });
      toast(r.msg || '已应用到 Agent', 3000);
      loadAgents(false);
    } catch {}
  };
  async function boot() {
    let me;
    try {
      me = await (await fetch(BASE + '/api/auth/me', { credentials: 'same-origin' })).json();
    } catch { me = { authed: false, gateway: false }; }
    authState = me;
    if (!me.authed) {
      if (me.gateway) {
        $('stateText').textContent = '需要管理员身份';
        toast('请以管理员账号从飞牛桌面打开 Orca 控制台', 5000);
        return;
      }
      showLogin(true, me.needsPassword ? '请输入访问密码' : '尚未设置访问密码，请先从飞牛桌面入口进入控制台设置');
      return;
    }
    showLogin(false);
    await loadStatus();
    loadUpdateStatus();
    loadAuthStatus();
    loadSettings();
    loadAgents(false);
    loadRelayTemplate();
  }
  boot();
  setInterval(() => { if (authState.authed) loadStatus(); }, 4000);
})();
