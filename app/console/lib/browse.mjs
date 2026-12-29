import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// Keep the startup token out of every CLI and runtime spawned by the console.
const token = process.env.TRIM_API_TOKEN;
delete process.env.TRIM_API_TOKEN;

function call(req, data) {
  return new Promise((resolve, reject) => {
    if (!token) return reject(new Error('缺少飞牛授权令牌'));
    const reqId = randomUUID();
    const request = http.request({
      socketPath: '/var/run/trim_open_gateway_apiscope.socket',
      path: '/api/v1/trimapp', method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('error', reject);
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 1024 * 1024) request.destroy(new Error('授权响应过大'));
      });
      res.on('end', () => {
        try {
          const result = JSON.parse(body);
          if (res.statusCode !== 200 || result.code !== 0 || result.reqId !== reqId) throw new Error('授权查询失败');
          resolve(result.data);
        } catch (e) { reject(e); }
      });
    });
    request.on('error', reject);
    request.setTimeout(5000, () => request.destroy(new Error('授权查询超时')));
    request.end(JSON.stringify({ reqId, req: 'trim.file.' + req, appName: 'orca-console', data }));
  });
}

export async function browse(input, id, query = call, disk = fs) {
  if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error('需要网关 UID');
  const uid = Number(id);
  const grants = await Promise.all([
    query('getSharedAccessibleFolders', {}), query('getUserAccessibleFolders', { uid }),
  ]);
  // Reject aliases rather than turning a symlink into a new authorization root.
  function canonical(p) {
    try {
      return /^\/vol[1-9]\d*(\/|$)/.test(p) && disk.realpathSync(p) === p;
    } catch { return false; }
  }
  const roots = [...new Set(grants.flatMap(g => g.paths.map(p => path.normalize(p).replace(/\/$/, ''))))]
    .filter(p => canonical(p) && disk.statSync(p).isDirectory());
  const inside = p => roots.some(root => p === root || p.startsWith(root + '/'));
  async function readable(paths) {
    if (!paths.length) return new Set();
    const checks = await query('checkUserACL', { uid, path: paths });
    return new Set(checks.filter(c => c.readable === true).map(c => c.path));
  }
  if (!input || input === '/') {
    const allowed = await readable(roots);
    return { path: '/', entries: roots.filter(p => allowed.has(p)).map(p => ({ path: p, name: p, dir: true })) };
  }
  let p = path.resolve(input);
  if (!inside(p) || !canonical(p)) throw new Error('目录未授权');
  if (!disk.statSync(p).isDirectory()) p = path.dirname(p);
  if (!inside(p) || !(await readable([p])).has(p) || !canonical(p)) throw new Error('不可读');
  const entries = [];
  const children = disk.readdirSync(p, { withFileTypes: true })
    .filter(e => e.isDirectory() || e.isFile())
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  for (let i = 0; i < children.length && entries.length < 500; i += 50) {
    const batch = children.slice(i, i + 50).map(e => ({
      name: e.name, dir: e.isDirectory(), path: path.join(p, e.name),
    })).filter(e => canonical(e.path));
    const allowed = await readable(batch.map(e => e.path));
    entries.push(...batch.filter(e => allowed.has(e.path) && canonical(e.path)));
  }
  if (!canonical(p)) throw new Error('目录已变更');
  return { path: p, parent: inside(path.dirname(p)) ? path.dirname(p) : '/', entries: entries.slice(0, 500) };
}
