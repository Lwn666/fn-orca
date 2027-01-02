// Run explicitly on Linux, outside node --test. The whole measurement uses one
// process with no browser, credentials, installed runtime or production socket.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createWorkspace } from '../app/console/lib/web-workspace.mjs';
import { monitorGateway } from '../app/console/lib/gateway.mjs';

const mode = process.argv[2];
if (process.argv.length !== 3 || !['--quick', '--hour'].includes(mode)) throw Error('Choose --quick or --hour');
const checkpoints = mode === '--hour' ? [1000, 600000, 1800000, 3600000] : [100, 500, 1000];
const started = performance.now();
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-idle-'));
const socketPath = path.join(profile, 'gateway');
const identity = { host: 'test.invalid', origin: 'https://test.invalid', 'x-trim-isadmin': 'true',
  'x-trim-userid': '1', 'x-trim-username': 'fixture', 'x-orca-console': '1' };
let issued = 0, echoes = 0, reports = 0, staleFinish = 0, peers = 0;
let web, phase = 'setup', idleStart;
const backend = http.createServer();
backend.on('upgrade', (_req, socket) => {
  peers++;
  socket.once('close', () => peers--);
  socket.on('error', () => socket.destroy());
  socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  socket.pipe(socket); // Byte echo on the upgraded stream, not an Orca protocol emulator.
});
const gateway = http.createServer((req, res) => {
  const initial = res.listenerCount('finish');
  monitor.dispatch(req, res, () => web.asset(req, res));
  res.once('close', () => { staleFinish += Math.max(0, res.listenerCount('finish') - initial); });
});
const monitor = monitorGateway(gateway, () => true, () => reports++);
gateway.on('upgrade', (req, socket, head) => web.upgrade(req, socket, head));
function listeners(emitter) {
  return emitter.eventNames().reduce((n, event) => n + emitter.listenerCount(event), 0);
}
function descriptors() {
  const counts = { fd: 0, socketFd: 0, pipeFd: 0, anonFd: 0, otherFd: 0 };
  for (const name of fs.readdirSync('/proc/self/fd')) {
    let value;
    try { value = fs.readlinkSync('/proc/self/fd/' + name); }
    catch (error) {
      if (error.code === 'ENOENT') continue; // readdir's own closed descriptor
      throw error;
    }
    counts.fd++;
    const type = value.startsWith('socket:') ? 'socketFd' : value.startsWith('pipe:') ? 'pipeFd'
      : value.startsWith('anon_inode:') ? 'anonFd' : 'otherFd';
    counts[type]++;
  }
  return counts;
}
function sample(stage, targetMs = 0) {
  phase = stage;
  const now = performance.now();
  const row = { stage, elapsedMs: Math.floor(now - started), targetMs,
    idleMs: idleStart === undefined ? 0 : Math.floor(now - idleStart),
    ...descriptors(), gatewayListeners: listeners(gateway),
    backendListeners: listeners(backend), activeSession: !!web?.active(), peers, issued, echoes, reports,
    staleFinish, ...monitor.snapshot() };
  console.log(JSON.stringify(row));
  return row;
}
function request(route, headers, upgrade = false) {
  return new Promise((resolve, reject) => {
    const req = http.get({ socketPath, path: route, agent: false, headers });
    req.setTimeout(5000, () => req.destroy(Error('fixture timeout')));
    req.once('error', reject);
    req.once('response', res => {
      res.once('error', reject);
      res.once('end', () => resolve(res.statusCode));
      res.resume();
    });
    if (upgrade) req.once('upgrade', (_res, socket) => { socket.setTimeout(0); resolve(socket); });
  });
}
async function drain() {
  for (let n = 0; n < 50; n++) {
    const { sockets, active, queued, transfers } = monitor.snapshot();
    if (!peers && !sockets && !active && !queued && !transfers) return;
    await wait(20);
  }
  throw Error('not drained');
}
function assertIdle(row, base) {
  for (const key of ['peers', 'sockets', 'active', 'queued', 'transfers', 'staleFinish', 'drop', 'busy', 'earlyClose', 'failed5xx', 'other4xx']) {
    assert.equal(row[key], 0, key);
  }
  assert.equal(row.activeSession, false);
  assert.equal(row.entered, row.finished);
  assert.equal(row.issued, 1);
  assert.equal(row.echoes, 4);
  assert.equal(row.forbidden, 1);
  assert.equal(row.gatewayListeners, base.gatewayListeners);
  assert.equal(row.backendListeners, base.backendListeners);
  if (row.targetMs) {
    assert.equal(row.socketFd, base.socketFd);
    assert.ok(row.fd <= base.fd, 'residual descriptors');
  }
}
async function exercise() {
  const hashes = {};
  fs.mkdirSync(path.join(profile, 'assets'));
  for (const [name, data] of [['web-index.html', '<html>fixture</html>'], ['assets/chunk.js', Buffer.alloc(256 * 1024, 32)]]) {
    hashes[name] = createHash('sha256').update(data).digest('hex');
    fs.writeFileSync(path.join(profile, name), data, { mode: 0o600 });
  }
  gateway.listen(socketPath);
  await once(gateway, 'listening');
  // Initialize stdout before taking a descriptor baseline. Only the private UDS
  // listener exists both before load and throughout the idle observation.
  console.log(JSON.stringify({ stage: 'begin', node: process.version, mode }));
  const base = sample('baseline');
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  web = createWorkspace({ origin: identity.origin, owner: '1', port: backend.address().port,
    renderer: { root: profile, hashes }, available: () => true, offer: async url => { issued++; return url; } });
  const offer = await web.launch({ headers: identity });
  assert.equal(offer.code, 200);
  const headers = { ...identity, cookie: offer.cookie.split(';')[0] };
  const route = new URL(offer.url).pathname;
  const page = route + '/web-index.html';
  for (let i = 1; i <= 4; i++) {
    phase = `navigation-${i}`;
    assert.ok(web.resume({ headers }) === page);
    assert.equal(await request(page, headers), 200);
    const socket = await request(route, { ...headers, connection: 'Upgrade', upgrade: 'websocket',
      'sec-websocket-version': '13', 'sec-websocket-key': randomBytes(16).toString('base64') }, true);
    const reply = once(socket, 'data');
    socket.write('fixture');
    assert.ok((await reply)[0].toString() === 'fixture');
    echoes++;
    const chunk = () => request(route + '/assets/chunk.js', headers);
    for (let j = 0; j < 3; j++) assert.deepEqual(await Promise.all([chunk(), chunk()]), [200, 200]);
    const row = sample(`connected-${i}`);
    assert.equal(row.peers, 1);
    assert.equal(row.gatewayListeners, base.gatewayListeners);
    const closed = once(socket, 'close');
    if (i === 4) web.reset();
    else socket.destroy();
    await closed;
    await drain();
    if (i < 4) {
      assert.ok(web.active() && web.resume({ headers }) === page);
      sample(`away-${i}`);
    }
  }
  assert.equal(web.resume({ headers }), null);
  assert.equal(await request(page, headers), 403);
  await drain();
  await new Promise(resolve => backend.close(resolve));
  idleStart = performance.now();
  assertIdle(sample('disconnected'), base);
  return base;
}
const watchdog = setTimeout(() => {
  console.error(JSON.stringify({ stage: phase, timeout: true }));
  web?.reset();
  fs.rmSync(profile, { recursive: true, force: true });
  process.exit(2);
}, 45000);
try {
  const base = await exercise();
  clearTimeout(watchdog);
  for (const target of checkpoints) {
    const remaining = idleStart + target - performance.now();
    if (remaining > 0) await wait(Math.ceil(remaining) + 1);
    const row = sample('idle', target);
    assert.ok(row.idleMs >= target - 2 && row.idleMs < target + 30000);
    assertIdle(row, base);
    if (target >= 10000) assert.equal(row.reports, 1);
  }
  console.log(JSON.stringify({ stage: 'complete', passed: true, samples: checkpoints.length }));
} catch (error) {
  // Do not print messages, assertions containing request data, or stack traces.
  console.error(JSON.stringify({ stage: phase, passed: false, error: error.name }));
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  web?.reset();
  if (backend.listening) backend.close();
  gateway.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
