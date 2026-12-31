import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createWorkspace, mount, loadRenderer, parseOffer } from '../app/console/lib/web-workspace.mjs';
import { redactSecrets } from '../app/console/lib/settings.mjs';

const origin = 'https://owner.example';
const endpoint = 'wss://owner.example' + mount;
const headers = {
  host: 'owner.example', origin, 'x-trim-isadmin': 'true', 'x-trim-userid': '42',
  'x-trim-username': 'owner', 'x-orca-console': '1',
};
const fixture = { origin, owner: '42', renderer: {}, available: () => true, offer: async () => 'test' };

test('workspace stays closed without explicit HTTPS owner, matching resources and service', async t => {
  for (const settings of [{ origin: undefined }, { origin: 'http://example.org' }, { owner: '' },
    { origin: origin + '/sub' }, { owner: '0' }]) {
    assert.equal(createWorkspace({ ...fixture, ...settings }), null);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-res-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'VERSION'), 'orca 1.4.327');
  assert.equal(loadRenderer(dir), null);
  fs.mkdirSync(path.join(dir, 'out/renderer'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'out/renderer/.fn-integrity.json'), '{}');
  assert.equal(loadRenderer(dir), null);
  fs.writeFileSync(path.join(dir, 'VERSION'), 'orca 1.4.328');
  assert.equal(loadRenderer(dir), null);
  for (const settings of [{ renderer: null }, { available: () => false }]) {
    assert.equal((await createWorkspace({ ...fixture, ...settings }).launch({ headers })).code, 409);
  }
});

test('reject mismatched offer destinations, redact encoded and raw pairing URLs', () => {
  const secret = 'never-copy-this';
  const webClientUrl = origin + mount + '/web-index.html#pairing=' + encodeURIComponent('orca://pair?code=' + secret);
  assert.equal(parseOffer({ endpoint, webClientUrl }, endpoint), webClientUrl);
  assert.throws(() => parseOffer({ endpoint: 'ws://localhost', webClientUrl }, endpoint));
  assert.throws(() => parseOffer({ endpoint, webClientUrl: webClientUrl.replace('owner', 'other') }, endpoint));
  for (const line of ['Web client URL: ' + webClientUrl, webClientUrl, 'Pairing URL: orca://pair?code=' + secret]) {
    assert.ok(!redactSecrets(line).includes(secret));
  }
});

test('session replacement and shutdown invalidate cookies, including an in-flight offer', async () => {
  let finish;
  const web = createWorkspace({ ...fixture, offer: () => new Promise(resolve => { finish = resolve; }) });
  const result = web.launch({ headers });
  assert.equal((await web.launch({ headers })).code, 409);
  web.reset();
  finish('stale');
  assert.equal((await result).code, 409);
});

test('gate assets and WS upgrades, proxy only the pinned endpoint, reconnect and close tunnels', { timeout: 8000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-assets-'));
  const name = 'web-index.html';
  fs.writeFileSync(path.join(dir, name), 'hello');
  const renderer = { root: dir, hashes: { [name]: crypto.createHash('sha256').update('hello').digest('hex') } };
  const seen = [];
  const backend = http.createServer();
  backend.on('upgrade', (req, socket) => {
    seen.push([req.url, req.headers.cookie, req.headers['x-trim-isadmin'], req.headers.authorization]);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    socket.on('error', () => {}).pipe(socket);
  });
  backend.listen(0, '127.0.0.1');
  await once(backend, 'listening');
  const web = createWorkspace({ ...fixture, renderer, port: backend.address().port });
  const front = http.createServer(web.asset).on('upgrade', web.upgrade);
  front.listen(0, '127.0.0.1');
  await once(front, 'listening');
  t.after(() => {
    web.reset();
    front.close();
    backend.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const request = (url, h) => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: front.address().port, path: url, headers: h }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject).on('upgrade', (_res, sock) => resolve(sock));
  });
  for (const key of ['origin', 'host', 'x-trim-userid', 'x-trim-isadmin', 'x-trim-username', 'x-orca-console']) {
    assert.equal((await web.launch({ headers: { ...headers, [key]: '' } })).code, 403);
  }
  const launch = await web.launch({ headers });
  assert.match(launch.cookie, /Secure; HttpOnly; SameSite=Strict/);
  const auth = { ...headers, cookie: launch.cookie.split(';')[0] };
  const page = mount + '/' + name;
  assert.equal(await request(page, headers), 403);
  assert.equal(await request(page, auth), 200);
  assert.equal(await request(mount + '/../settings.json', auth), 404);
  assert.equal(await request(page, { ...auth, 'x-trim-userid': '43' }), 403);
  fs.writeFileSync(path.join(dir, name), 'changed');
  assert.equal(await request(page, auth), 503);

  const ws = { ...auth, connection: 'Upgrade', upgrade: 'websocket', authorization: 'private',
    'sec-websocket-version': '13', 'sec-websocket-key': crypto.randomBytes(16).toString('base64') };
  for (const change of [{ cookie: '' }, { origin: 'https://evil.example' }, { 'x-trim-userid': '7' },
    { 'x-trim-isadmin': 'false' }, { host: 'evil.example' }]) {
    assert.equal(await request(mount, { ...ws, ...change }), 403);
  }
  assert.equal(await request(mount + '?target=other', ws), 403);
  assert.deepEqual(seen, []);
  const first = await request(mount + '?orca-client=web', ws);
  first.write('ping');
  assert.equal(String((await once(first, 'data'))[0]), 'ping');
  first.destroy();
  const next = await request(mount, ws);
  const closed = once(next, 'close');
  next.resume();
  await web.launch({ headers });
  await closed;
  assert.equal(await request(mount, ws), 403);
  assert.deepEqual(seen, Array(2).fill(['/', undefined, undefined, undefined]));
});

test('owner session expires and failed pairing never exposes stderr', async t => {
  const failed = createWorkspace({ ...fixture, offer: async () => { throw new Error('offer secret'); } });
  assert.deepEqual(await failed.launch({ headers }), { code: 502 });
  const web = createWorkspace({ ...fixture, ttl: 30 });
  t.after(() => web.reset());
  assert.equal((await web.launch({ headers })).code, 200);
  assert.equal(web.active(), true);
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(web.active(), false);
});
