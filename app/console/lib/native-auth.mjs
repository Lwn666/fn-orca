// 原生账号（Claude Code / Codex）CLI 输出解析（纯函数，便于单测）。
export const NATIVE_ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export function nativeCleanOutput(raw) {
  return String(raw ?? '').replace(NATIVE_ANSI_RE, '');
}

export function parseClaudeAuthStatusOutput(raw) {
  const text = nativeCleanOutput(raw).trim();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  if (!data || typeof data !== 'object') {
    // 某些版本可能在其他文本中输出 JSON 对象，取最后一个 {…} 片段尝试解析。
    const m = text.match(/\{[\s\S]*\}/);
    if (m) { try { data = JSON.parse(m[0]); } catch {} }
  }
  if (!data || typeof data !== 'object') return { loggedIn: false, method: '', account: '', message: text.slice(0, 240) };
  const loggedIn = !!data.loggedIn;
  return {
    loggedIn,
    method: String(data.authMethod || ''),
    account: String(data.email || data.account || ''),
    message: loggedIn ? '已登录' : '未登录',
  };
}

export function parseCodexLoginStatusOutput(raw) {
  const text = nativeCleanOutput(raw).trim();
  const loggedIn = /logged in/i.test(text) && !/not logged in/i.test(text);
  const account = (text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.includes('@')) || '').slice(0, 160);
  return {
    loggedIn,
    method: loggedIn ? 'ChatGPT' : '',
    account,
    message: loggedIn ? '已登录' : '未登录',
  };
}

export function parseCodexDevicePromptOutput(raw) {
  const text = nativeCleanOutput(raw);
  const url = (text.match(/https:\/\/[^\s"']*codex\/device[^\s"']*/) || text.match(/https:\/\/auth\.openai\.com[^\s"']*/) || [])[0] || '';
  const code = (text.match(/\b[A-Z0-9]{4,6}-[A-Z0-9]{4,6}\b/) || [])[0] || '';
  return { url, code };
}

export function parseClaudeLoginUrlOutput(raw) {
  const text = nativeCleanOutput(raw);
  return (text.match(/https:\/\/[^\s"']*(?:oauth|authorize|login)[^\s"']*/i) || text.match(/https:\/\/claude\.(?:ai|com)\/[^\s"']*/i) || [])[0] || '';
}
