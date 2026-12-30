import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export class WorkspaceError extends Error {}
const denied = '目录不可用。请在飞牛应用中心 → Orca → 设置 → 可访问文件授权读写，再重启飞牛应用刷新授权。';
const conflict = '目录已变更，请刷新后再试。';
const hash = (text) => createHash('sha256').update(text).digest('hex');
const valid = (p) =>
  typeof p === 'string' &&
  p.length < 4096 &&
  p.startsWith('/') &&
  p !== '/' &&
  !/[\x00-\x1f\x7f]/.test(p) &&
  p
    .split('/')
    .slice(1)
    .every(
      (s) => s && !s.startsWith('.') && (!s.startsWith('@') || ['@home', '@share', '@appshare'].includes(s))
    );

// Pin each component while descending. Never follow a user-controlled symlink.
function directory(p, cb, create = false) {
  let fd;
  try {
    for (const component of p.slice(1).split('/')) {
      const child = (fd === undefined ? '' : '/proc/self/fd/' + fd) + '/' + component;
      if (create) {
        try {
          fs.mkdirSync(child, { mode: 0o700 });
        } catch (e) {
          if (e.code !== 'EEXIST') throw e;
        }
      }
      const next = fs.openSync(child, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | 0o10000000); // Linux O_PATH
      if (fd !== undefined) fs.closeSync(fd);
      fd = next;
    }
    const base = '/proc/self/fd/' + fd;
    fs.accessSync(base, fs.constants.R_OK | fs.constants.X_OK);
    return cb(base);
  } catch {
    throw new WorkspaceError(denied);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function folders(action, p, env = process.env) {
  const roots = [
    ...new Set(
      [env.TRIM_DATA_ACCESSIBLE_PATHS, env.TRIM_DATA_SHARE_PATHS]
        .flatMap((v) => (v || '').split(':'))
        .map((v) => v.replace(/\/+$/, ''))
        .filter(valid)
    ),
  ];
  if (action === 'browse' && p === '') {
    if (!roots.length) throw new WorkspaceError(denied);
    return { entries: roots, parent: null };
  }
  const root = valid(p) && roots.find((r) => p === r || p.startsWith(r + '/'));
  if (!root) throw new WorkspaceError(denied);
  return directory(p, (base) => {
    if (action === 'browse') {
      const entries = [];
      const dir = fs.opendirSync(base);
      try {
        for (let item; (item = dir.readSync());) {
          if (item.isDirectory() && valid(p + '/' + item.name)) entries.push(p + '/' + item.name);
          if (entries.length > 200) break;
        }
      } finally {
        dir.closeSync();
      }
      return {
        entries: entries.slice(0, 200).sort(),
        truncated: entries.length > 200,
        parent: p === root ? '' : path.dirname(p),
      };
    }
    return probe(base, p);
  });
}

// Only called with the console's fixed HOME/orca/workspaces path.
export function checkDefault(p) {
  return directory(p, (base) => probe(base, p), true);
}

function probe(base, p) {
  const file = base + '/.orca-check-' + randomUUID();
  const fd = fs.openSync(file, 'wx+', 0o600);
  try {
    fs.unlinkSync(file);
    fs.writeSync(fd, '1');
    const buf = Buffer.alloc(1);
    fs.readSync(fd, buf, 0, 1, 0);
    if (buf[0] !== 49 || fs.realpathSync(base) !== p) throw new Error();
  } finally {
    fs.closeSync(fd);
  }
  return {};
}

export async function liveRoot(profile) {
  const meta = JSON.parse(fs.readFileSync(path.join(profile, 'orca-runtime.json'), 'utf8'));
  const socket = meta.transports.find((t) => t.kind === 'unix').endpoint;
  if (path.dirname(socket) !== profile || !fs.lstatSync(socket).isSocket()) throw new Error();
  return new Promise((resolve, reject) => {
    const conn = net.connect(socket);
    const timer = setTimeout(() => conn.destroy(), 2500);
    conn.on('error', reject).on('close', () => {
      clearTimeout(timer);
      reject(new Error());
    });
    conn.setEncoding('utf8');
    let data = '';
    conn.on('data', (chunk) => {
      data += chunk;
      if (data.length > 4194304) return conn.destroy();
      if (!data.includes('\n')) return;
      try {
        const value = JSON.parse(data.split('\n')[0]).result.settings.workspaceDir;
        if (typeof value === 'string') resolve(value);
      } catch {
      } finally {
        conn.destroy();
      }
    });
    conn.write(
      JSON.stringify({ id: randomUUID(), authToken: meta.authToken, method: 'settings.get', params: null }) +
        '\n'
    );
  });
}

// 1.4.327 refuses workspaceDir writes on the CLI socket. Only touch the
// authoritative, unsplit local settings document after a clean shutdown.
export function changeRoot(profile, expected, next, undo) {
  const file = path.join(profile, 'profiles/local-default/profile-state.db');
  if (
    fs.existsSync(path.join(profile, 'orcad.lock')) ||
    fs.realpathSync(file) !== file ||
    fs.readFileSync(file + '.authority', 'utf8').trim() !== 'sqlite' ||
    JSON.parse(fs.readFileSync(path.join(profile, 'orca-profile-index.json'), 'utf8')).activeProfileId !==
      'local-default'
  )
    throw new Error();
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    const row = db.prepare("SELECT * FROM profile_state_documents WHERE domain='settings'").get();
    if (
      row.domain_version !== 1 ||
      hash(row.payload) !== row.content_hash ||
      db.prepare("SELECT 1 FROM profile_state_document_parts_meta WHERE domain='settings'").get()
    )
      throw new Error();
    const settings = JSON.parse(row.payload);
    if (settings.workspaceDir !== expected) throw new WorkspaceError(conflict);
    const history = settings.workspaceDirHistory ?? [];
    if (!Array.isArray(history) || typeof settings.nestWorkspaces !== 'boolean') throw new Error();
    const previous = { path: expected, nestWorkspaces: settings.nestWorkspaces };
    const appended =
      !undo && !history.some((h) => h.path === expected && h.nestWorkspaces === previous.nestWorkspaces);
    if (appended) settings.workspaceDirHistory = [...history, previous];
    if (undo?.appended && JSON.stringify(history) === undo.history)
      settings.workspaceDirHistory = history.slice(0, -1);
    settings.workspaceDir = next;
    const payload = JSON.stringify(settings);
    const revision = db
      .prepare(
        "UPDATE profile_state_meta SET value=CAST(value AS INTEGER)+1 WHERE key='revision' RETURNING value"
      )
      .get().value;
    if (+revision <= row.revision) throw new Error();
    db.prepare(
      "UPDATE profile_state_documents SET payload=?,revision=?,updated_at=?,content_hash=? WHERE domain='settings'"
    ).run(payload, +revision, Date.now(), hash(payload));
    db.exec('COMMIT');
    return { appended, history: JSON.stringify(settings.workspaceDirHistory) };
  } finally {
    db.close();
  }
}
