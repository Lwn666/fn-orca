// Codex 系统级 config.toml 的受管中转站配置合并/移除。
// 原则：只改动带明确标记的受管区域；保留用户已有 hooks、多行数组/字符串等任意内容。
import { ORCA_RELAY_MARKER } from './relay.mjs';

export const CODEX_TOP_BEGIN = '# orca-console-relay-top-begin';
export const CODEX_TOP_END = '# orca-console-relay-top-end';
export const CODEX_TABLES_BEGIN = '# orca-console-relay-tables-begin';
export const CODEX_TABLES_END = '# orca-console-relay-tables-end';
const PRESERVED_BEGIN = '# orca-console-relay-preserved-begin';
const PRESERVED_END = '# orca-console-relay-preserved-end';

// 标记扫描必须识别 TOML 上下文：多行字符串 / 多行数组·内联表内部出现的标记文本
// 是用户数据而非受管块边界；未闭合或游离的标记一律报错拒写，绝不删到文件尾。
function stripMarkerBlocks(text, pairs) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  const state = { ml: null, depth: 0 };
  let dropping = null;
  for (const line of lines) {
    const s = line.trim();
    const atBoundary = !state.ml && state.depth === 0;
    if (dropping) {
      if (atBoundary && s === dropping) { dropping = null; continue; }
      scanTomlLine(line, state);
      continue;
    }
    if (atBoundary) {
      const hit = pairs.find(([begin]) => s === begin);
      if (hit) { dropping = hit[1]; continue; }
      if (pairs.some(([, end]) => s === end)) {
        throw new Error(`Codex 配置存在游离的受管标记 ${s}，已拒绝修改以免误删用户配置`);
      }
    }
    out.push(line);
    scanTomlLine(line, state);
  }
  if (dropping) {
    throw new Error(`Codex 配置受管标记未闭合（缺少 ${dropping}），已拒绝修改以免误删用户配置`);
  }
  return out;
}

function assertTomlStringsClosed(lines) {
  const state = { ml: null, depth: 0 };
  for (const line of lines) scanTomlLine(line, state);
  if (state.ml) {
    throw new Error('Codex 配置存在未闭合的多行字符串，已拒绝修改以免误删用户配置');
  }
}

function splitManagedBlocks(text) {
  return stripMarkerBlocks(text, [
    [CODEX_TOP_BEGIN, CODEX_TOP_END],
    [CODEX_TABLES_BEGIN, CODEX_TABLES_END],
  ]);
}

function hasManagedMarkers(text) {
  const s = String(text || '');
  return s.includes(CODEX_TOP_BEGIN) || s.includes(CODEX_TABLES_BEGIN);
}

// 支持表头引号内的 ']' 与 '.'，如 [hooks.state."a]b"]、['a]b']、[[arr."x]y"]]
function parseTableHeader(trimmed) {
  if (!trimmed || trimmed[0] !== '[') return '';
  const isArray = trimmed.startsWith('[[');
  const start = isArray ? 2 : 1;
  let quote = null;
  let closeIdx = -1;
  for (let i = start; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === ']') {
      if (isArray) {
        if (trimmed[i + 1] === ']') { closeIdx = i; break; }
        return '';
      }
      closeIdx = i;
      break;
    }
  }
  if (closeIdx < 0) return '';
  const rest = trimmed.slice(closeIdx + (isArray ? 2 : 1)).trim();
  if (rest && !rest.startsWith('#')) return '';
  return trimmed.slice(start, closeIdx).trim();
}

function splitTomlKeyPath(name) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < name.length; i++) {
    const ch = name[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < name.length) {
        cur += name[i + 1];
        i++;
        continue;
      }
      if (ch === quote) { quote = null; continue; }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '.') {
      const seg = cur.trim();
      if (seg) parts.push(seg);
      cur = '';
      continue;
    }
    cur += ch;
  }
  const tail = cur.trim();
  if (tail) parts.push(tail);
  return parts;
}

function canonicalTomlKey(name) {
  return splitTomlKeyPath(name).join('.');
}

function scanTomlLine(line, state) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (state.ml) {
      const qch = state.ml[0];
      if (state.ml === '"""' && ch === '\\') { i++; continue; }
      if (line.startsWith(state.ml, i)) {
        // TOML 允许在多行字符串结尾多出 1–2 个引号（如 """hello"""" 或 """hello"""""）
        let run = 3;
        while (i + run < line.length && line[i + run] === qch) run++;
        if (run <= 5) {
          state.ml = null;
          i += run - 1;
          continue;
        }
        continue;
      }
      continue;
    }
    if (quote) {
      if (ch === '\\' && quote === '"') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '#') break;
    if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
      state.ml = line.slice(i, i + 3);
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '[' || ch === '{') state.depth += 1;
    else if (ch === ']' || ch === '}') state.depth = Math.max(0, state.depth - 1);
  }
}

function analyzeToml(lines, manageCatalog = false) {
  const state = { ml: null, depth: 0 };
  const topSpans = [];
  const sections = [];
  let inTable = false;
  let openTop = null;
  let currentSection = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const atBoundary = !state.ml && state.depth === 0;
    if (atBoundary) {
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('[')) {
        const name = parseTableHeader(trimmed);
        if (name) {
          if (currentSection) { currentSection.end = i - 1; sections.push(currentSection); }
          currentSection = { start: i, end: lines.length - 1, name, canon: canonicalTomlKey(name) };
          inTable = true;
          continue;
        }
      } else {
        // 识别裸键、单/双引号键与点分键：'model' = …、model_providers = {…}（内联表）、
        // model_providers.foo = … 都会与受管块重复定义，必须一并注释保留。
        const km = trimmed.match(/^((?:"[^"]+"|'[^']+'|[A-Za-z0-9_-]+)(?:\s*\.\s*(?:"[^"]+"|'[^']+'|[A-Za-z0-9_-]+))*)\s*=/);
        const keyParts = km ? splitTomlKeyPath(km[1]).map((p) => p.toLowerCase()) : [];
        const key = keyParts.length === 1 ? keyParts[0] : '';
        if (!inTable && (key === 'model' || key === 'model_provider' || (manageCatalog && key === 'model_catalog_json') || keyParts[0] === 'model_providers')) {
          if (openTop) { openTop.end = i - 1; topSpans.push(openTop); }
          openTop = { start: i, end: i, key };
        }
      }
    }
    scanTomlLine(line, state);
    if (openTop && !state.ml && state.depth === 0) {
      openTop.end = i;
      topSpans.push(openTop);
      openTop = null;
    }
  }
  if (openTop) { openTop.end = lines.length - 1; topSpans.push(openTop); }
  if (currentSection) { currentSection.end = lines.length - 1; sections.push(currentSection); }
  return { topSpans, sections };
}

function commentLines(lines) {
  return [PRESERVED_BEGIN, ...lines.map((l) => `# ${l}`), PRESERVED_END];
}

function generatedParts(generatedText) {
  const lines = String(generatedText || '').split(/\r?\n/);
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  const idx = lines.findIndex((l) => /^\s*\[/.test(l));
  if (idx < 0) return { top: lines, tables: [], tableNames: new Set() };
  const top = lines.slice(0, idx);
  const tables = lines.slice(idx);
  const tableNames = new Set();
  for (const l of tables) {
    const name = parseTableHeader(l.trim());
    if (name) tableNames.add(canonicalTomlKey(name));
  }
  return { top, tables, tableNames };
}

function isManagedProviderSection(name) {
  const parts = splitTomlKeyPath(name);
  if (parts.length < 2) return false;
  if (parts[0].toLowerCase() !== 'model_providers') return false;
  return /^orca-(?:gateway|relay-)/i.test(parts[1]);
}

function sectionConflictsWithGenerated(secCanon, genCanonNames) {
  if (genCanonNames.has(secCanon)) return true;
  for (const g of genCanonNames) {
    if (secCanon.startsWith(`${g}.`)) return true;
  }
  return false;
}

const LEGACY_HEADER_RE = /^\s*#\s*orca-console-relay(?::|\s*$)/;

function stripLegacyRelay(lines) {
  const { topSpans, sections } = analyzeToml(lines);
  const remove = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (LEGACY_HEADER_RE.test(String(lines[i]))) remove.add(i);
  }
  for (const sp of topSpans) for (let i = sp.start; i <= sp.end; i++) remove.add(i);
  for (const sec of sections) {
    if (isManagedProviderSection(sec.name)) {
      for (let i = sec.start; i <= sec.end; i++) remove.add(i);
    }
  }
  return lines.filter((_, i) => !remove.has(i));
}

function hasLegacyMarkerOutsidePreserved(lines) {
  let inPreserved = false;
  const state = { ml: null, depth: 0 };
  for (const line of lines) {
    const s = line.trim();
    const atBoundary = !state.ml && state.depth === 0;
    if (atBoundary && s === PRESERVED_BEGIN) { inPreserved = true; continue; }
    if (atBoundary && s === PRESERVED_END) { inPreserved = false; continue; }
    if (!inPreserved && atBoundary && LEGACY_HEADER_RE.test(String(line))) return true;
    scanTomlLine(line, state);
  }
  return false;
}

function trimOuterBlankLines(lines) {
  let a = 0;
  let b = lines.length;
  while (a < b && lines[a].trim() === '') a++;
  while (b > a && lines[b - 1].trim() === '') b--;
  return lines.slice(a, b);
}

export function mergeCodexHomeConfig(existingText, generatedText) {
  let existingLines = splitManagedBlocks(existingText);
  assertTomlStringsClosed(existingLines);
  if (hasLegacyMarkerOutsidePreserved(existingLines)) {
    existingLines = stripLegacyRelay(existingLines);
  }
  const { topSpans, sections } = analyzeToml(existingLines, /^model_catalog_json\s*=/m.test(generatedText));
  const gen = generatedParts(generatedText);
  const edits = [];
  for (const sp of topSpans) edits.push({ start: sp.start, end: sp.end, lines: commentLines(existingLines.slice(sp.start, sp.end + 1)) });
  for (const sec of sections) {
    if (sectionConflictsWithGenerated(sec.canon, gen.tableNames) || isManagedProviderSection(sec.name)) {
      edits.push({ start: sec.start, end: sec.end, lines: commentLines(existingLines.slice(sec.start, sec.end + 1)) });
    }
  }
  edits.sort((a, b) => a.start - b.start);
  const body = [];
  let cursor = 0;
  for (const e of edits) {
    if (e.start < cursor) continue;
    body.push(...existingLines.slice(cursor, e.start), ...e.lines);
    cursor = e.end + 1;
  }
  body.push(...existingLines.slice(cursor));
  const out = [
    CODEX_TOP_BEGIN,
    ...gen.top,
    CODEX_TOP_END,
    ...trimOuterBlankLines(body),
    CODEX_TABLES_BEGIN,
    ...gen.tables,
    CODEX_TABLES_END,
    '',
  ];
  return out.join('\n');
}

export function stripCodexHomeConfig(existingText) {
  const original = String(existingText || '');
  if (!hasManagedMarkers(original) && !original.includes(PRESERVED_BEGIN) && !original.includes(ORCA_RELAY_MARKER)) {
    return { text: original, changed: false };
  }
  const hadManaged = hasManagedMarkers(original) || original.includes(PRESERVED_BEGIN);
  let lines = splitManagedBlocks(original);
  // 仅在存在标记之外的旧版 ORCA_RELAY_MARKER 时才清理旧版受管配置，
  // 必须在恢复 PRESERVED 块之前执行，防止用户注释中包含该字符串时误删恢复的顶层 model / model_provider。
  if (!hadManaged && hasLegacyMarkerOutsidePreserved(lines)) {
    lines = stripLegacyRelay(lines);
  }
  assertTomlStringsClosed(lines);
  const restoredLines = [];
  let restoring = false;
  const state = { ml: null, depth: 0 };
  for (const line of lines) {
    const s = line.trim();
    const atBoundary = !state.ml && state.depth === 0;
    if (!restoring && atBoundary && s === PRESERVED_BEGIN) { restoring = true; continue; }
    if (!restoring && atBoundary && s === PRESERVED_END) {
      throw new Error(`Codex 配置存在游离的受管标记 ${PRESERVED_END}，已拒绝修改以免误删用户配置`);
    }
    if (restoring) {
      if (s === PRESERVED_END) { restoring = false; continue; }
      restoredLines.push(line.startsWith('# ') ? line.slice(2) : (line === '#' ? '' : line.replace(/^#/, '')));
      continue;
    }
    restoredLines.push(line);
    scanTomlLine(line, state);
  }
  if (restoring) {
    throw new Error(`Codex 配置受管标记未闭合（缺少 ${PRESERVED_END}），已拒绝修改以免误删用户配置`);
  }
  lines = trimOuterBlankLines(restoredLines);
  const text = lines.join('\n') + (lines.length ? '\n' : '');
  return { text, changed: text !== original };
}
