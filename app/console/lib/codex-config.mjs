// Codex 系统级 config.toml 的受管中转站配置合并/移除。
// 原则：只改动带明确标记的受管区域；保留用户已有 hooks、多行数组/字符串等任意内容。
import { ORCA_RELAY_MARKER } from './relay.mjs';

export const CODEX_TOP_BEGIN = '# orca-console-relay-top-begin';
export const CODEX_TOP_END = '# orca-console-relay-top-end';
export const CODEX_TABLES_BEGIN = '# orca-console-relay-tables-begin';
export const CODEX_TABLES_END = '# orca-console-relay-tables-end';
const PRESERVED_BEGIN = '# orca-console-relay-preserved-begin';
const PRESERVED_END = '# orca-console-relay-preserved-end';

function stripMarkerBlocks(text, pairs) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  let dropping = null;
  for (const line of lines) {
    const s = line.trim();
    if (dropping) {
      if (s === dropping) dropping = null;
      continue;
    }
    const hit = pairs.find(([begin]) => s === begin);
    if (hit) { dropping = hit[1]; continue; }
    out.push(line);
  }
  return out;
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

function parseTableHeader(trimmed) {
  const m = trimmed.match(/^\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$/);
  if (!m) return '';
  return m[1].replace(/\s+/g, ' ').trim();
}

function scanTomlLine(line, state) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (state.ml) {
      if (line.startsWith(state.ml, i)) { state.ml = null; i += 2; continue; }
      if (state.ml === '"""' && ch === '\\') { i++; continue; }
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

function analyzeToml(lines) {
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
          currentSection = { start: i, end: lines.length - 1, name };
          inTable = true;
          continue;
        }
      } else {
        const km = trimmed.match(/^("?[A-Za-z0-9_.-]+"?)\s*=/);
        const key = km ? km[1].replace(/^"|"$/g, '').toLowerCase() : '';
        if (!inTable && (key === 'model' || key === 'model_provider')) {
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
    if (name) tableNames.add(name);
  }
  return { top, tables, tableNames };
}

function isManagedProviderSection(name) {
  return /^model_providers\.orca-(?:gateway|relay-)/i.test(name);
}

function stripLegacyRelay(lines) {
  const { topSpans, sections } = analyzeToml(lines);
  const remove = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (String(lines[i]).includes(ORCA_RELAY_MARKER)) remove.add(i);
  }
  for (const sp of topSpans) for (let i = sp.start; i <= sp.end; i++) remove.add(i);
  for (const sec of sections) {
    if (isManagedProviderSection(sec.name)) {
      for (let i = sec.start; i <= sec.end; i++) remove.add(i);
    }
  }
  return lines.filter((_, i) => !remove.has(i));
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
  if (existingLines.join('\n').includes(ORCA_RELAY_MARKER)) {
    existingLines = stripLegacyRelay(existingLines);
  }
  // 若仍残留旧的显式标记块（无自定义 preserved 块），交由分析器处理
  const { topSpans, sections } = analyzeToml(existingLines);
  const gen = generatedParts(generatedText);
  const edits = [];
  for (const sp of topSpans) edits.push({ start: sp.start, end: sp.end, lines: commentLines(existingLines.slice(sp.start, sp.end + 1)) });
  for (const sec of sections) {
    if (gen.tableNames.has(sec.name)) {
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
  let lines = splitManagedBlocks(original);
  // 恢复用户原顶层配置（解除 preserved 块注释）
  const restoredLines = [];
  let restoring = false;
  for (const line of lines) {
    const s = line.trim();
    if (s === PRESERVED_BEGIN) { restoring = true; continue; }
    if (restoring) {
      if (s === PRESERVED_END) { restoring = false; continue; }
      restoredLines.push(line.startsWith('# ') ? line.slice(2) : (line === '#' ? '' : line.replace(/^#/, '')));
      continue;
    }
    restoredLines.push(line);
  }
  lines = restoredLines;
  if (lines.join('\n').includes(ORCA_RELAY_MARKER)) lines = stripLegacyRelay(lines);
  lines = trimOuterBlankLines(lines);
  const text = lines.join('\n') + (lines.length ? '\n' : '');
  return { text, changed: text !== original };
}
