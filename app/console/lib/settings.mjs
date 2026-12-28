// 设置与访问控制持久化（零依赖）。
// settings.json / access_sessions.json 均为 0600，写入采用 临时文件 + fsync + rename。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const PKGVAR = process.env.TRIM_PKGVAR || path.resolve(process.env.TRIM_APPDEST || '.', '..', 'var');
export const CFG_FILE = path.join(PKGVAR, 'settings.json');
export const SESS_FILE = path.join(PKGVAR, 'access_sessions.json');

const DEFAULT_CONSOLE_PORT = parseInt(process.env.console_port || process.env.CONSOLE_PORT || '6769', 10);
const DEFAULT_ORCA_PORT = parseInt(process.env.port || process.env.ORCA_PORT || '6768', 10);

export function defaults() {
  return {
    pairingAddress: '',
    bindAddress: '',
    env: {},
    agents: {},
    access: {
      tcpEnabled: false,
      tcpPort: DEFAULT_CONSOLE_PORT,
      passwordHash: null,
      sessionHours: 24,
    },
    orcaPort: DEFAULT_ORCA_PORT,
  };
}

export function atomicWrite(file, data, mode = 0o600) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const fd = fs.openSync(tmp, 'w', mode);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, mode); } catch {}
}

function mergeDefaults(raw) {
  const d = defaults();
  const out = { ...d, ...(raw || {}) };
  out.env = (raw && typeof raw.env === 'object' && raw.env) || {};
  out.agents = (raw && typeof raw.agents === 'object' && raw.agents) || {};
  out.access = { ...d.access, ...((raw && raw.access) || {}) };
  if (!Number.isInteger(out.access.tcpPort) || out.access.tcpPort < 1025 || out.access.tcpPort > 65535) {
    out.access.tcpPort = d.access.tcpPort;
  }
  if (!Number.isFinite(out.access.sessionHours) || out.access.sessionHours < 1 || out.access.sessionHours > 168) {
    out.access.sessionHours = d.access.sessionHours;
  }
  if (!Number.isInteger(out.orcaPort) || out.orcaPort < 1025 || out.orcaPort > 65535) out.orcaPort = d.orcaPort;
  return out;
}

export function loadSettings() {
  try {
    return mergeDefaults(JSON.parse(fs.readFileSync(CFG_FILE, 'utf8')));
  } catch {
    return defaults();
  }
}

export function saveSettings(s) {
  fs.mkdirSync(PKGVAR, { recursive: true });
  atomicWrite(CFG_FILE, JSON.stringify(s, null, 2));
}

// ---------- 访问密码与登录会话（学 ccweb：PBKDF2-SHA256 摘要 + 令牌只存 SHA-256） ----------
export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(String(password), salt, 120000, 32, 'sha256');
  return `pbkdf2$120000$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  try {
    const [algo, iterS, saltHex, hashHex] = String(stored || '').split('$');
    if (algo !== 'pbkdf2' || !saltHex || !hashHex) return false;
    const iter = parseInt(iterS, 10);
    const salt = Buffer.from(saltHex, 'hex');
    const expect = Buffer.from(hashHex, 'hex');
    const got = crypto.pbkdf2Sync(String(password), salt, iter, expect.length, 'sha256');
    return got.length === expect.length && crypto.timingSafeEqual(got, expect);
  } catch {
    return false;
  }
}

export function validatePassword(password) {
  const p = String(password || '');
  if (p.length < 8) return '密码至少 8 位';
  if (p.length > 128) return '密码太长';
  if (/[\x00-\x1f\x7f]/.test(p)) return '密码不能包含控制字符';
  if (!/[A-Za-z]/.test(p) || !/[0-9]/.test(p)) return '密码必须同时包含字母和数字';
  return null;
}

export function loadSessions() {
  try {
    const raw = JSON.parse(fs.readFileSync(SESS_FILE, 'utf8'));
    return (raw && typeof raw === 'object') ? raw : {};
  } catch {
    return {};
  }
}

function saveSessions(s) {
  fs.mkdirSync(PKGVAR, { recursive: true });
  atomicWrite(SESS_FILE, JSON.stringify(s, null, 2));
}

function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

export function createSession(hours) {
  const token = crypto.randomBytes(32).toString('hex');
  const sessions = loadSessions();
  const now = Date.now();
  // 清理过期会话
  for (const [k, v] of Object.entries(sessions)) {
    if (!v || !v.expiresAt || v.expiresAt <= now) delete sessions[k];
  }
  sessions[sha256(token)] = { createdAt: now, expiresAt: now + hours * 3600 * 1000 };
  saveSessions(sessions);
  return token;
}

export function verifySession(token) {
  if (!token) return false;
  const sessions = loadSessions();
  const rec = sessions[sha256(token)];
  if (!rec || !rec.expiresAt || rec.expiresAt <= Date.now()) return false;
  return true;
}

export function revokeSessions() {
  saveSessions({});
}
