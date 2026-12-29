// 原生账号（Claude Code / Codex）CLI 输出解析（纯函数，便于单测）。
import { redactSecrets } from './relay.mjs';

// 剥离 CSI ANSI 与 OSC（如 OSC 8 超链接）控制序列。
export const NATIVE_ANSI_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

export const CODEX_LOGIN_HOSTS = Object.freeze(['auth.openai.com']);
export const CLAUDE_LOGIN_HOSTS = Object.freeze([
  'claude.ai',
  'claude.com',
  'console.anthropic.com',
  'platform.claude.com',
]);

const DEVICE_CODE_BAD_PREFIX_RE = /^(?:ERROR|ERR|FAIL|FAILED|HTTP|STATUS|EXIT|CODE|WARN|INFO)-/i;

export function nativeCleanOutput(raw) {
  return String(raw ?? '').replace(NATIVE_ANSI_RE, '');
}

export function sanitizeOfficialLoginUrl(raw, allowedHosts) {
  const cleaned = String(raw ?? '').trim().replace(/[).,;>"'\]]+$/g, '');
  if (!cleaned) return '';
  try {
    const u = new URL(cleaned);
    if (u.protocol !== 'https:') return '';
    const host = u.hostname.toLowerCase();
    if (!allowedHosts.includes(host)) return '';
    return u.href;
  } catch {
    return '';
  }
}

function extractLastJsonObject(text) {
  let end = text.length;
  while (end > 0) {
    const closeIdx = text.lastIndexOf('}', end - 1);
    if (closeIdx < 0) break;
    // 从后向前配对扫描可能的起始 {
    let startIdx = text.lastIndexOf('{', closeIdx);
    while (startIdx >= 0) {
      let depth = 0;
      let inStr = false;
      let esc = false;
      let matchedClose = -1;
      for (let i = startIdx; i < text.length; i++) {
        const ch = text[i];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') { inStr = true; continue; }
        if (ch === '{') depth++;
        else if (ch === '}') {
          depth--;
          if (depth === 0) { matchedClose = i; break; }
        }
      }
      if (matchedClose === closeIdx) {
        const slice = text.slice(startIdx, closeIdx + 1);
        try {
          const parsed = JSON.parse(slice);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
        } catch {}
      }
      if (startIdx === 0) break;
      startIdx = text.lastIndexOf('{', startIdx - 1);
    }
    end = closeIdx;
  }
  return null;
}

export function parseClaudeAuthStatusOutput(raw) {
  const text = nativeCleanOutput(raw).trim();
  let data = null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed;
  } catch {}
  if (!data) data = extractLastJsonObject(text);
  if (!data) return { loggedIn: false, method: '', account: '', message: redactSecrets(text).slice(0, 240) };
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
  const account = redactSecrets(text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.includes('@')) || '').slice(0, 160);
  return {
    loggedIn,
    method: loggedIn ? 'ChatGPT' : '',
    account,
    message: loggedIn ? '已登录' : '未登录',
  };
}

export function parseCodexDevicePromptOutput(raw) {
  const text = nativeCleanOutput(raw);
  const urls = text.match(/https:\/\/[^\s"'<>]+/g) || [];
  let url = '';
  for (const cand of urls) {
    if (/codex\/device/i.test(cand)) {
      const ok = sanitizeOfficialLoginUrl(cand, CODEX_LOGIN_HOSTS);
      if (ok) { url = ok; break; }
    }
  }
  if (!url) {
    for (const cand of urls) {
      const ok = sanitizeOfficialLoginUrl(cand, CODEX_LOGIN_HOSTS);
      if (ok) { url = ok; break; }
    }
  }
  // 优先从明确的 one-time code / code: 上下文提取，避免误匹配 ERROR-CODE1 或截断长码
  let code = '';
  const ctxMatch = text.match(/(?:one[- ]time(?:\s+user)?\s+code|user\s+code|device\s+code|verification\s+code|\bcode)\s*[:=]\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\b/i);
  if (ctxMatch && !DEVICE_CODE_BAD_PREFIX_RE.test(ctxMatch[1])) {
    code = ctxMatch[1];
  } else {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      const lm = trimmed.match(/^(?:[A-Z0-9]{4,8}-[A-Z0-9]{4,8})$/);
      if (lm && !DEVICE_CODE_BAD_PREFIX_RE.test(lm[0])) {
        code = lm[0];
        break;
      }
    }
  }
  if (!code) {
    const matches = text.matchAll(/(?<![A-Za-z0-9-])([A-Z0-9]{4,8}-[A-Z0-9]{4,8})(?![A-Za-z0-9-])/g);
    for (const m of matches) {
      if (!DEVICE_CODE_BAD_PREFIX_RE.test(m[1])) {
        code = m[1];
        break;
      }
    }
  }
  return { url, code };
}

export function parseClaudeLoginUrlOutput(raw) {
  const text = nativeCleanOutput(raw);
  const urls = text.match(/https:\/\/[^\s"'<>]+/g) || [];
  for (const cand of urls) {
    if (/(?:oauth|authorize|login)/i.test(cand)) {
      const ok = sanitizeOfficialLoginUrl(cand, CLAUDE_LOGIN_HOSTS);
      if (ok) return ok;
    }
  }
  for (const cand of urls) {
    const ok = sanitizeOfficialLoginUrl(cand, CLAUDE_LOGIN_HOSTS);
    if (ok) return ok;
  }
  return '';
}
