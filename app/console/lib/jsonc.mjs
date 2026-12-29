// 轻量 JSONC 解析（去除 // 与 /* */ 注释、尾随逗号），用于兼容 OpenCode 等允许注释的配置文件。
function stripJsonComments(src) {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      out += ch;
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

function stripTrailingCommas(src) {
  let out = '';
  let inStr = false;
  let esc = false;
  const n = src.length;
  for (let i = 0; i < n; i++) {
    const ch = src[i];
    if (inStr) {
      out += ch;
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === ',') {
      let j = i + 1;
      while (j < n && /\s/.test(src[j])) j++;
      if (src[j] === '}' || src[j] === ']') {
        // 去掉尾随逗号，但保留其后的空白
        continue;
      }
    }
    out += ch;
  }
  return out;
}

export function parseJsonc(text) {
  const stripped = stripTrailingCommas(stripJsonComments(String(text ?? '')));
  return JSON.parse(stripped);
}
