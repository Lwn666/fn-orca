import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readServerVersion } from './runtime.mjs';
import { indexDigest, packDigest, startupPage } from './workspace-startup.mjs';

export const mount = '/app/orca-console/work/ws';
// Limit automatic transmission to this app. Path cannot isolate same-origin scripts.
const cookie = '__Secure-orca-workspace';
const attributes = '; Path=/app/orca-console; Secure; HttpOnly; SameSite=Strict; Max-Age=';
export const expireWorkspaceCookie = cookie + '=' + attributes + '0';
const digest = data => crypto.createHash('sha256').update(data).digest('hex');
const indexHash = '9cf9f1ed8debcb39c8eb0ae82d341b7ed6f43155ee363f722f0e1de985c303d6';
const cliHash = 'aed868b35c3e378e5000393d178b91418b37ab4da01688a303f545414064b14e';
const types = {
  html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css',
  json: 'application/json', svg: 'image/svg+xml', webp: 'image/webp', png: 'image/png',
  woff2: 'font/woff2', ttf: 'font/ttf', wasm: 'application/wasm',
};

// A blank setting delegates binding to Orca. Never make a network offer
// if that might promote an implicit loopback listener to a LAN listener.
export function existingWildcard(port, table) {
  try {
    const address = '00000000:' + port.toString(16).toUpperCase().padStart(4, '0');
    return (table ?? fs.readFileSync('/proc/net/tcp', 'utf8')).split('\n').some(line => {
      const fields = line.trim().split(/\s+/);
      return fields[1] === address && fields[3] === '0A' && fields[7] === String(process.getuid());
    });
  } catch { return false; }
}

export function supportsWorkspaceBind(bind, lanOptIn) {
  return bind === '127.0.0.1' || (lanOptIn === true && bind === '0.0.0.0');
}

// Only the immutable bundle carries a reviewed renderer. A newer writable
// runtime must never inherit these assets, even when its layout looks similar.
export function loadRenderer(dir) {
  try {
    if (readServerVersion(dir) !== '1.4.327') return null;
    // Never put this in a location the upstream CLI auto-serves on the native port.
    for (const parent of [path.join(dir, 'out'), path.dirname(dir)]) {
      for (const name of ['renderer', 'web']) {
        if (fs.existsSync(path.join(parent, name, 'web-index.html'))) return null;
      }
    }
    const root = path.join(dir, 'fn-web', 'renderer');
    const index = fs.readFileSync(path.join(root, '.fn-integrity.json'));
    if (digest(index) !== indexHash) return null;
    if (digest(fs.readFileSync(path.join(dir, 'orcad/out/cli/index.js'))) !== cliHash) return null;
    const hashes = JSON.parse(index);
    for (const name of Object.keys(hashes)) {
      const file = path.join(root, name);
      if (!fs.lstatSync(file).isFile() || digest(fs.readFileSync(file)) !== hashes[name]) return null;
    }
    const pack = path.join(dir, 'fn-web', 'startup.json');
    if (!fs.existsSync(pack)) return { root, hashes };
    if (!fs.lstatSync(pack).isFile() || digest(fs.readFileSync(pack)) !== packDigest) return null;
    return { root, hashes, pack };
  } catch { return null; }
}

export function parseOffer(result, endpoint) {
  const prefix = 'https:' + endpoint.slice(4) + '/web-index.html#pairing=';
  // v1.4.327 runtime-rpc-pairing-types.ts createWebClientUrl. Server-only
  // intentionally returns null webClientUrl; keep its official offer intact.
  if (result?.endpoint !== endpoint || result?.available !== true || result.scope !== 'runtime'
      || result.webClientUrl !== null || typeof result.pairingUrl !== 'string'
      || !/^orca:\/\/pair\?code=[A-Za-z0-9_-]+$/.test(result.pairingUrl)) {
    throw new Error('Invalid workspace offer');
  }
  return prefix + encodeURIComponent(result.pairingUrl);
}

export async function issueOffer(bin, env, endpoint) {
  const { stdout } = await promisify(execFile)(bin,
    ['pair', '--address', endpoint, '--rotate', '--environment', 'local', '--json'],
    { env, timeout: 12000, maxBuffer: 256 * 1024 });
  return parseOffer(JSON.parse(stdout).result, endpoint);
}

// Call only on the private gateway socket. The TCP listener has no upgrade handler.
export function createWorkspace({ origin, owner, port, renderer, available, offer, ttl = 8 * 3600000, idle = 30 * 60000 }) {
  try {
    const u = new URL(origin);
    if (u.protocol !== 'https:' || u.origin !== origin || !/^[1-9]\d*$/.test(owner)) return null;
  } catch { return null; }
  const { host, hostname } = new URL(origin);
  // fnOS nginx uses $host on the private Unix gateway. Never infer the
  // public port from forwarding headers or relax the Origin comparison.
  function matchesHost(req) {
    return req.headers.host === host || (req.socket instanceof net.Socket && !req.socket.remoteFamily
      && typeof req.socket.server?.address() === 'string'
      && req.headers.host === hostname);
  }
  const base = 'wss:' + origin.slice(6) + mount;
  const tunnels = new Set();
  const connected = new Set();
  let idleTimer;
  let revision, route, token, timer, pending = false, generation = 0;
  function startGrace() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(reset, idle);
    idleTimer.unref();
  }
  function reset() {
    generation++;
    revision = undefined;
    route = token = null;
    clearTimeout(timer);
    clearTimeout(idleTimer);
    for (const close of tunnels) close();
  }
  function hasToken(req) {
    const values = req.headers.cookie?.split(/;\s*/).filter(v => v.startsWith(cookie + '='));
    return !!token && values?.length === 1 && values[0] === cookie + '=' + token;
  }
  function trusted(req) {
    const h = req.headers;
    return matchesHost(req) && h['x-trim-isadmin'] === 'true' && h['x-trim-userid'] === owner
      && !!h['x-trim-username']?.trim() && (!h.origin || h.origin === origin)
      && (!h['sec-fetch-site'] || ['same-origin', 'none'].includes(h['sec-fetch-site']));
  }
  // The gateway may drop a logout request before it reaches us. If it
  // forwards a changed identity with the current cookie, close live tunnels.
  function observeIdentity(req) {
    const h = req.headers;
    if (token && matchesHost(req) && h.cookie?.split(/;\s*/).includes(cookie + '=' + token)
        && (h['x-trim-userid'] !== owner || h['x-trim-isadmin'] !== 'true' || !h['x-trim-username']?.trim())) {
      reset();
    }
  }
  function authorized(req) {
    return hasToken(req) && trusted(req) && available();
  }
  function ownerAction(req) {
    return trusted(req) && req.headers.origin === origin && req.headers['x-orca-console'] === '1';
  }
  async function launch(req) {
    if (!ownerAction(req)) return { code: 403 };
    // A public revision fences stale confirmations. It never grants access.
    if (req.headers['x-orca-replace-workspace'] !== revision) return { code: 409, stale: true };
    if (!renderer || !available() || pending) return { code: 409 };
    pending = true;
    const before = generation;
    try {
      // A route is public, never a credential. A stale tab knows its old route
      // and inherits new cookies, so require both the current route and cookie.
      const suffix = '/' + crypto.randomUUID();
      const url = await offer(base + suffix);
      if (before !== generation || !available()) return { code: 409 };
      reset();
      revision = crypto.randomUUID();
      route = mount + suffix;
      token = crypto.randomBytes(32).toString('hex');
      timer = setTimeout(reset, ttl);
      timer.unref();
      startGrace();
      return { code: 200, url, revision, cookie: cookie + '=' + token + attributes + Math.ceil(ttl / 1000) };
    } catch { return { code: 502 }; }
    finally { pending = false; }
  }
  function resume(req) {
    if (!ownerAction(req) || !authorized(req)) return null;
    return route + '/web-index.html';
  }
  async function asset(req, res) {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    if (!authorized(req) || !renderer || req.method !== 'GET' || !req.url.startsWith(route + '/')) {
      return res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('会话无效，请从控制台重新打开工作区。');
    }
    const name = req.url.slice(route.length + 1).split('?')[0];
    const pack = name === 'startup.json' && renderer.pack;
    if (!pack && (!Object.hasOwn(renderer.hashes, name) || name.startsWith('.'))) return res.writeHead(404).end();
    try {
      const bytes = await fs.promises.readFile(pack || path.join(renderer.root, name));
      const expected = pack ? packDigest : renderer.hashes[name];
      if (!authorized(req) || digest(bytes) !== expected) throw new Error();
      const type = types[path.extname(name).slice(1)] || 'application/octet-stream';
      const payload = name === 'web-index.html' && expected === indexDigest
        ? startupPage(bytes.toString('utf8'), !!renderer.pack) : bytes;
      res.writeHead(200, { 'Content-Type': type }).end(payload);
    } catch { res.writeHead(503).end('工作区资源不可用，请检查应用版本。'); }
  }
  function upgrade(req, client, head) {
    observeIdentity(req);
    client.on('error', () => client.destroy());
    const h = req.headers;
    const validPath = req.url === route || req.url === route + '?orca-client=web';
    if (!renderer || !authorized(req) || h.origin !== origin || req.method !== 'GET' || !validPath
        || h.upgrade?.toLowerCase() !== 'websocket' || h['sec-websocket-version'] !== '13'
        || !/^[A-Za-z0-9+/]{22}==$/.test(h['sec-websocket-key'] || '') || tunnels.size >= 32) {
      return client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    }
    // Never tunnel arbitrary addresses or forward gateway credentials.
    const headers = { host, origin, connection: 'Upgrade', upgrade: 'websocket' };
    for (const k of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions']) {
      if (h[k]) headers[k] = h[k];
    }
    const request = http.request({ host: '127.0.0.1', port, path: '/', headers, agent: false });
    let upstream;
    const close = () => {
      tunnels.delete(close);
      if (connected.delete(close) && !connected.size && token) startGrace();
      client.destroy();
      upstream?.destroy();
      request.destroy();
    };
    tunnels.add(close);
    client.on('close', close);
    request.on('error', close).on('response', close).setTimeout(10000, close);
    request.on('upgrade', (res, socket, extra) => {
      upstream = socket;
      socket.on('error', close).on('close', close);
      socket.setTimeout(0);
      if (!tunnels.has(close) || res.statusCode !== 101 || !authorized(req)) return close();
      connected.add(close);
      clearTimeout(idleTimer);
      const lines = ['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: websocket'];
      for (const k of ['sec-websocket-accept', 'sec-websocket-protocol', 'sec-websocket-extensions']) {
        if (res.headers[k]) lines.push(k + ': ' + res.headers[k]);
      }
      client.write(lines.join('\r\n') + '\r\n\r\n');
      if (extra.length) client.write(extra);
      if (head.length) socket.write(head);
      socket.pipe(client).pipe(socket);
    });
    request.end();
  }
  return { trusted, observeIdentity, ownerAction, launch, resume, asset, upgrade, reset, revision: () => revision, active: () => !!token };
}
