// Only the verified 1.4.327 index is adapted. Do not interpolate request data,
// the current route, or the pairing fragment into this document.
export const indexDigest = '7070a4f7144c3d5822f675335038e21257e90c0e484ecf46a2ba091ade374333';
export const packDigest = '8cdbcaccaa6d5cc27098115dda1ca7f587a638b35f7266c1639e4cdbba08f384';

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
  const preloadError = () => failed('preload');
  // A slow load may still recover. Never reload automatically or cover an
  // already interactive workspace on a later lazy-module failure.
  const observer = new MutationObserver(() => {
    if (!root.querySelector('button, input, a[href], [role="button"], [role="alert"]')) return;
    observer.disconnect();
    clearTimeout(timer);
    window.removeEventListener('vite:preloadError', preloadError);
    panel.remove();
  });
  observer.observe(root, { childList: true, subtree: true });
  window.addEventListener('vite:preloadError', preloadError);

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
    </section><script>(${start})(${JSON.stringify(integrity)})</script></body>`);
}
