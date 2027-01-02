// Only the verified 1.4.327 index is adapted. Do not interpolate request data,
// the current route, or the pairing fragment into this document.
export const indexDigest = '7070a4f7144c3d5822f675335038e21257e90c0e484ecf46a2ba091ade374333';
export const packDigest = 'd19fd438fec45cf88bb3fea59a712cf0a4e12441726ecbf16084a55abfb27373';

// Inlined in the response so the failure UI needs no extra gateway request.
async function start(integrity) {
  const panel = document.getElementById('fn-start');
  const root = document.getElementById('root');
  const retry = panel.querySelector('button');
  retry.onclick = () => location.reload();
  function failed(stage) {
    if (panel.dataset.failure) return;
    panel.dataset.failure = stage;
    panel.querySelector('strong').textContent = '工作区暂时没能打开';
    panel.querySelector('p').textContent = '页面资源未加载完成。请重新加载；如果仍然失败，返回控制台确认飞牛登录状态。';
    retry.hidden = false;
  }
  const timer = setTimeout(() => failed('timeout'), 25000);
  // The first interactive element can precede most of the lazy graph. Keep
  // listening without suppressing the original rejection or taking focus.
  const notice = document.getElementById('fn-late');
  notice.querySelector('button').onclick = () => {
    if (confirm('重新加载会丢失未保存的修改。已保存工作，继续重新加载？')) location.reload();
  };
  notice.querySelector('[data-close]').onclick = () => { notice.hidden = true; };
  let preloadFailed = false;
  window.addEventListener('vite:preloadError', () => {
    preloadFailed = true;
    if (panel.isConnected) failed('preload');
    else notice.hidden = false;
  });
  const observer = new MutationObserver(() => {
    if (!root.querySelector('button, input, a[href], [role="button"], [role="alert"]')) return;
    observer.disconnect();
    clearTimeout(timer);
    panel.remove();
    if (preloadFailed) notice.hidden = false;
  });
  observer.observe(root, { childList: true, subtree: true });

  async function mapModules() {
    if (!integrity || !HTMLScriptElement.supports?.('importmap') || !URL.createObjectURL) return;
    const response = await fetch('./startup.json', { cache: 'no-store', redirect: 'error', integrity });
    if (!response.ok) throw new Error();
    const modules = await response.json();
    // Use one native module identity for both relocated and normal imports.
    // The URLs are document-scoped; lazy imports need them until unload.
    const imports = { 'fn-web/': './assets/' };
    for (const [name, source] of Object.entries(modules)) {
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      imports['./assets/' + name] = imports['fn-web/' + name] = url;
    }
    const map = document.createElement('script');
    map.type = 'importmap';
    map.textContent = JSON.stringify({ imports });
    document.head.append(map);
  }
  try {
    const style = document.createElement('link');
    style.rel = 'stylesheet';
    style.crossOrigin = '';
    style.href = './assets/I18nProvider-BaKH3EL9.css';
    const styled = new Promise((resolve, reject) => {
      style.onload = resolve;
      style.onerror = () => { failed('style'); reject(); };
    });
    document.head.append(style);
    const mapped = mapModules().catch(error => { failed('pack'); throw error; });
    await Promise.all([styled, mapped]);
    await import('./assets/web-4c8BIWkR.js');
  } catch { failed('module'); }
}

export function startupPage(html, packed) {
  const integrity = packed ? 'sha256-' + Buffer.from(packDigest, 'hex').toString('base64') : '';
  // Install the import map before any modulepreload. Keep the original root,
  // document URL, favicon, viewport, title and the official module entry.
  return html.replace(/<script type="module"[\s\S]*?<\/head>/, '</head>')
    .replace('</body>', () => `<section id="fn-start" lang="zh-CN">
      <style>
        #fn-start{position:fixed;inset:0;z-index:10000;display:grid;overflow:auto;padding:24px;background:#0b1322;color:#f5f8ff;font:16px/1.65 system-ui,sans-serif}
        #fn-start div{margin:auto;width:min(100%,25em)} #fn-start strong{font-size:1.4em}
        #fn-start p{margin:10px 0 20px;color:#d0def0} #fn-start p:empty{margin:0 0 12px}
        #fn-start button,#fn-start a{display:inline-block;font:inherit;padding:10px 0;color:#d0def0;text-decoration:underline;cursor:pointer}
        #fn-start button{padding:10px 20px;border:none;border-radius:8px;margin-right:20px;color:#060a13;background:#e4b863;text-decoration:none;font-weight:600}
        #fn-start button[hidden]{display:none} #fn-start :focus-visible{outline:2px solid #f5f8ff;outline-offset:4px}
      </style>
      <div><div role="status"><strong>正在打开 Orca 工作区…</strong><p></p></div>
        <button hidden type="button">重新加载</button><a href="/app/orca-console/">返回控制台</a></div>
    </section>
    <aside id="fn-late" lang="zh-CN" hidden>
      <style>
        #fn-late{position:fixed;z-index:10000;right:12px;bottom:calc(12px + env(safe-area-inset-bottom,0px));box-sizing:border-box;width:min(24em,calc(100% - 24px));padding:14px 16px 6px;border:1px solid #7c9cc4;border-radius:10px;color:#f5f8ff;background:#101c30;font:15px/1.6 system-ui,sans-serif}
        #fn-late[hidden]{display:none} #fn-late button{padding:0 8px;min-height:44px;font:inherit;color:#e4b863;cursor:pointer;border:0;background:none}
        #fn-late button:focus-visible{outline:2px solid currentColor} #fn-late button[data-close]{color:#d0def0}
      </style>
      <div role="alert">部分功能未能加载。请先保存工作，再重新加载。如果仍然失败，请返回控制台检查登录状态。</div>
      <button type="button">重新加载</button><button type="button" data-close>关闭提示</button>
    </aside><script>(${start})(${JSON.stringify(integrity)})</script></body>`);
}
