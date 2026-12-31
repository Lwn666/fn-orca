import TrimApp from './trim-sdk.js';

const appName = 'orca-console';
const method = 'pickSharedFile';
const type = 'orca-console:shared-auth';
const key = type + ':pending';
const sdk = new TrimApp();
const unsupported =
  '当前环境无法打开飞牛选择器。请使用管理员账号、fnOS 1.2.0401 及以上和飞牛 App 1.34.0 及以上，或手动授权后刷新。';
const labels = {
  success: '已完成授权，请返回控制台刷新授权。',
  cancel: '已取消选择，原目录未变。',
  error: '共享授权被拒绝或失败，请使用飞牛管理员账号。',
};

function valid(result, state) {
  return (
    result?.appName === appName &&
    result.method === method &&
    Object.prototype.hasOwnProperty.call(labels, result.status) &&
    state &&
    result.state === state
  );
}

function callback() {
  const output = document.getElementById('authResult');
  try {
    const result = sdk.parseAppAuthCallback(location.href);
    history.replaceState(null, '', location.pathname);
    const pending = JSON.parse(localStorage.getItem(key));
    if (!valid(result, pending?.state) || pending.expires <= Date.now()) throw new Error();
    localStorage.removeItem(key);
    output.textContent = labels[result.status];
    if (window.opener && !window.opener.closed) {
      window.opener.postMessage({ type, result }, location.origin);
      window.close();
    } else {
      // Only a refresh notification. Never persist selected paths.
      localStorage.setItem(type, JSON.stringify({ ...result, path: undefined }));
      localStorage.removeItem(type);
    }
  } catch {
    output.textContent = '授权请求已过期或无法核对，请返回控制台刷新授权或重新选择。';
  }
}
if (document.getElementById('authResult')) callback();

export function setupPicker(button, message, refresh) {
  let pending;
  let incompatible = false;
  function receive(result) {
    if (!valid(result, pending?.state) || pending.expires <= Date.now()) return;
    pending = null;
    if (result.status === 'success') refresh(result.path);
    else message.textContent = labels[result.status];
  }
  window.addEventListener('message', (event) => {
    if (event.origin === location.origin && event.data?.type === type) receive(event.data.result);
  });
  window.addEventListener('storage', (event) => {
    if (event.key === type && event.newValue) {
      try {
        receive(JSON.parse(event.newValue));
      } catch {}
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (pending && !document.hidden && pending.expires > Date.now()) refresh();
  });
  button.onclick = async () => {
    button.disabled = true;
    message.textContent = '正在打开飞牛共享目录授权…';
    try {
      if (incompatible) throw new Error();
      await Promise.race([sdk.ready(), new Promise((_, reject) => setTimeout(reject, 5000))]);
      const sidebarGroup = ['myFiles', 'otherShare', 'favorites'];
      if (sdk.isStandaloneWeb) {
        if (new URL(await sdk.getAppAuthBaseUrl()).origin !== location.origin) throw new Error();
        const state = Array.from(crypto.getRandomValues(new Uint8Array(24)), (n) =>
          n.toString(16).padStart(2, '0')
        ).join('');
        pending = { state, expires: Date.now() + 600000 };
        localStorage.setItem(key, JSON.stringify(pending));
        await sdk.openAppAuth(
          method,
          { appName, sidebarGroup, state, redirectUri: '/app/orca-console/shared-callback.html' },
          { target: '_blank' }
        );
        message.textContent = '请在新页面授权，返回后可点「刷新授权」。若页面未打开，请允许弹窗。';
      } else {
        const response = await sdk.pickSharedFile({
          title: '选择 Orca 共享工作区目录',
          okText: '确认授权',
          sidebarGroup,
          creatable: true,
        });
        if (!response) message.textContent = '选择已取消或当前版本不支持，请检查飞牛 App 版本。';
        else if (response.code !== 0)
          message.textContent = /取消|cancel/i.test(response.msg) ? labels.cancel : labels.error;
        else if (!response.data?.length) message.textContent = labels.cancel;
        else refresh(response.data);
      }
    } catch {
      message.textContent = unsupported;
    } finally {
      button.disabled = false;
    }
  };
  sdk
    .ready()
    .then(async () => {
      if (sdk.isStandaloneWeb) return;
      const cfg = await sdk.getPlatformConfig();
      function tooOld(version, minimum) {
        const match = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(version || '');
        if (!match) return false;
        for (let i = 0; i < 3; i++) {
          const part = Number(match[i + 1]);
          if (part !== minimum[i]) return part < minimum[i];
        }
        return false;
      }
      incompatible =
        tooOld(cfg.systemVersion, [1, 2, 401]) || (!sdk.isWeb && tooOld(cfg.appVersion, [1, 34, 0]));
      document.getElementById('workspacePlatform').textContent = [
        cfg.systemVersion && 'fnOS ' + cfg.systemVersion,
        cfg.appVersion && 'App ' + cfg.appVersion,
      ]
        .filter(Boolean)
        .join(' · ');
    })
    .catch(() => {});
}
