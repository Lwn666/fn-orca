import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createWorkspace, expireWorkspaceCookie, mount, loadRenderer, supportsWorkspaceBind, parseOffer } from '../app/console/lib/web-workspace.mjs';
import { redactSecrets } from '../app/console/lib/settings.mjs';

const origin = 'https://owner.example';
const endpoint = 'wss://owner.example' + mount;
const headers = {
  host: 'owner.example', origin, 'x-trim-isadmin': 'true', 'x-trim-userid': '42',
  'x-trim-username': 'owner', 'x-orca-console': '1',
};
const fixture = { origin, owner: '42', renderer: {}, available: () => true, offer: async url => url };

test('workspace stays closed without explicit HTTPS owner, matching resources and service', async t => {
  for (const settings of [{ origin: undefined }, { origin: 'http://example.org' }, { owner: '' },
    { origin: origin + '/sub' }, { owner: '0' }]) {
    assert.equal(createWorkspace({ ...fixture, ...settings }), null);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-res-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'VERSION'), 'orca 1.4.327');
  assert.equal(loadRenderer(dir), null);
  fs.mkdirSync(path.join(dir, 'fn-web/renderer'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'fn-web/renderer/.fn-integrity.json'), '{}');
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
  const result = { available: true, scope: 'runtime', endpoint, webClientUrl: null, pairingUrl: 'orca://pair?code=' + secret };
  assert.equal(parseOffer(result, endpoint), webClientUrl);
  for (const patch of [{ endpoint: 'ws://localhost' }, { webClientUrl }, { scope: 'mobile' },
    { available: false }, { pairingUrl: 'other' }]) {
    assert.throws(() => parseOffer({ ...result, ...patch }, endpoint));
  }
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

test('Unix gateway strips Host port: gate assets and WS upgrades, proxy only the pinned endpoint, reconnect and close tunnels', { timeout: 8000 }, async t => {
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
  const gatewayHeaders = { ...headers, origin: origin + ':5667' };
  const web = createWorkspace({ ...fixture, origin: gatewayHeaders.origin, renderer, port: backend.address().port });
  const socketPath = path.join(dir, 'gateway.sock');
  const front = http.createServer(async (req, res) => {
    if (req.url !== '/launch') return web.asset(req, res);
    const result = await web.launch(req);
    res.end(JSON.stringify(result));
  }).on('upgrade', web.upgrade);
  front.listen(socketPath);
  await once(front, 'listening');
  t.after(() => {
    web.reset();
    front.close();
    backend.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const request = (url, h) => new Promise((resolve, reject) => {
    const req = http.get({ socketPath, path: url, headers: h }, res => {
      if (url === '/launch') {
        let data = '';
        res.on('data', chunk => { data += chunk; });
        res.on('end', () => resolve(JSON.parse(data)));
        return;
      }
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', reject).on('upgrade', (_res, sock) => resolve(sock));
  });
  for (const key of ['origin', 'host', 'x-trim-userid', 'x-trim-isadmin', 'x-trim-username', 'x-orca-console']) {
    assert.equal((await request('/launch', { ...gatewayHeaders, [key]: '' })).code, 403);
  }
  assert.equal(web.trusted({ headers: gatewayHeaders }), false);
  const launch = await request('/launch', gatewayHeaders);
  assert.equal(new URL(launch.url).origin, 'wss://owner.example:5667');
  assert.match(launch.cookie, /Secure; HttpOnly; SameSite=Strict/);
  const auth = { ...gatewayHeaders, cookie: launch.cookie.split(';')[0] };
  assert.match(launch.cookie, /^__Secure-orca-workspace=[a-f0-9]{64}; Path=\/app\/orca-console; Secure; HttpOnly; SameSite=Strict; Max-Age=28800$/);
  assert.equal(launch.cookie.replace(/[a-f0-9]{64};/, ';').replace(/28800$/, '0'), expireWorkspaceCookie);
  assert.equal(web.ownerAction({ headers: { ...auth, 'x-trim-userid': '43' } }), false);
  const route = new URL(launch.url).pathname;
  assert.ok(route.startsWith(mount + '/'));
  const page = route + '/' + name;
  assert.equal(await request(page, gatewayHeaders), 403);
  assert.equal(await request(page, auth), 200);
  const pack = route + '/startup.json';
  assert.equal(await request(pack, auth), 404);
  renderer.pack = path.join(dir, 'startup.json');
  fs.writeFileSync(renderer.pack, 'corrupt');
  assert.equal(await request(pack, gatewayHeaders), 403);
  assert.equal(await request(pack, auth), 503);
  assert.equal(await request(page, { ...auth, cookie: auth.cookie + '; ' + auth.cookie }), 403);
  assert.equal(await request(route + '/../settings.json', auth), 404);
  assert.equal(await request(page, { ...auth, 'x-trim-userid': '43' }), 403);
  fs.writeFileSync(path.join(dir, name), 'changed');
  assert.equal(await request(page, auth), 503);

  const ws = { ...auth, connection: 'Upgrade', upgrade: 'websocket', authorization: 'private',
    'sec-websocket-version': '13', 'sec-websocket-key': crypto.randomBytes(16).toString('base64') };
  for (const change of [{ cookie: '' }, { origin: 'https://evil.example' }, { 'x-trim-userid': '7', cookie: 'other' },
    { 'x-trim-isadmin': 'false', cookie: 'other' }, { host: 'evil.example' }]) {
    assert.equal(await request(route, { ...ws, ...change }), 403);
  }
  const noOrigin = { ...ws };
  delete noOrigin.origin;
  assert.equal(await request(route, noOrigin), 403);
  for (const patch of [{ origin: '' }, { origin: 'https://owner.example' },
    { origin: 'https://owner.example:5668' }, { origin: 'http://owner.example:5667' },
    { host: 'owner.example:5668' }, { host: 'other.example' }]) {
    const bad = { ...patch, forwarded: 'host=owner.example:5667', 'x-forwarded-host': 'owner.example:5667' };
    assert.equal((await request('/launch', { ...gatewayHeaders, ...bad })).code, 403);
    assert.equal(await request(route, { ...ws, ...bad }), 403);
  }
  assert.equal(await request(route + '?target=other', ws), 403);
  assert.deepEqual(seen, []);
  const first = await request(route + '?orca-client=web', ws);
  first.write('ping');
  assert.equal(String((await once(first, 'data'))[0]), 'ping');
  first.destroy();
  const next = await request(route, ws);
  const closed = once(next, 'close');
  next.resume();
  const replacement = await request('/launch', { ...gatewayHeaders, 'x-orca-replace-workspace': launch.revision });
  const fresh = replacement.cookie.split(';')[0];
  assert.notEqual(new URL(replacement.url).pathname, route);
  assert.equal(await request(route, { ...ws, cookie: fresh }), 403);
  assert.equal(await request(page, { ...auth, cookie: fresh }), 403);
  assert.equal(await request(pack, { ...auth, cookie: fresh }), 403);
  await closed;
  assert.equal(await request(route, ws), 403);
  const current = new URL(replacement.url).pathname;
  const live = await request(current, { ...ws, cookie: fresh });
  const disconnected = once(live, 'close');
  live.resume();
  web.observeIdentity({ headers: { ...auth, host: 'owner.example:5667', cookie: fresh, 'x-trim-userid': '43' } });
  await disconnected;
  assert.equal(web.active(), false);
  // Neither traffic nor a reconnect extends the owner session.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const timed = await request('/launch', gatewayHeaders);
  const timedRoute = new URL(timed.url).pathname;
  const timedHeaders = { ...ws, cookie: timed.cookie.split(';')[0] };
  const minute = 60000;
  t.mock.timers.tick(29 * minute);
  const resumed = await request(timedRoute, timedHeaders);
  resumed.resume();
  t.mock.timers.tick(60 * minute);
  assert.equal(web.active(), true);
  const lost = once(resumed, 'close');
  resumed.destroy();
  await lost;
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(29 * minute);
  const last = await request(timedRoute, timedHeaders);
  t.mock.timers.tick((480 - 29 - 60 - 29) * minute - 1);
  const expired = once(last, 'close');
  last.resume();
  t.mock.timers.tick(1);
  await expired;
  t.mock.timers.reset();
  assert.equal(await request(timedRoute, timedHeaders), 403);
  assert.deepEqual(seen, Array(5).fill(['/', undefined, undefined, undefined]));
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

test('LAN coexistence requires explicit opt-in and an existing IPv4 wildcard listener', () => {
  assert.equal(supportsWorkspaceBind('127.0.0.1', false), true);
  assert.equal(supportsWorkspaceBind('0.0.0.0', false), false);
  assert.equal(supportsWorkspaceBind('0.0.0.0', true), true);
  for (const bind of ['', '::', '192.168.1.1']) assert.equal(supportsWorkspaceBind(bind, true), false);
});

test('only initial launch and a current explicit replacement issue invitations', async t => {
  const calls = [];
  const web = createWorkspace({ ...fixture, offer: async endpoint => {
    calls.push(endpoint);
    return endpoint;
  } });
  t.after(() => web.reset());
  const replace = revision => web.launch({ headers: { ...headers, 'x-orca-replace-workspace': revision } });
  const [first, concurrent] = await Promise.all([web.launch({ headers }), web.launch({ headers })]);
  assert.equal(first.code, 200);
  assert.equal(concurrent.code, 409);
  assert.equal((await web.launch({ headers })).code, 409);
  assert.equal((await replace('true')).code, 409);
  assert.equal(web.revision(), first.revision);
  assert.equal(calls.length, 1);
  const [second, race] = await Promise.all([replace(first.revision), replace(first.revision)]);
  assert.equal(second.code, 200);
  assert.equal(race.code, 409);
  assert.notEqual(first.revision, second.revision);
  assert.notEqual(calls[0], calls[1]);
  assert.equal((await replace(first.revision)).code, 409);
  web.reset();
  assert.equal((await replace(second.revision)).code, 409);
  assert.equal(calls.length, 2);
});

test('preview folder checks handle denial and stale replies without changing the configured root', async () => {
  const src = fs.readFileSync(new URL('../app/console/public/app.js', import.meta.url), 'utf8');
  const handlers = src.slice(src.indexOf('  let folderSeq'), src.indexOf('  let workspaceTab'));
  const options = [];
  const controls = { previewFolder: {
    replaceChildren() { options.length = 0; },
    add(option) { options.push(option.value); this.value ||= option.value; },
  } };
  const $ = id => controls[id] ??= {};
  const actions = [];
  let finish;
  const api = async (url, { body }) => {
    assert.equal(url, '/api/workspace');
    actions.push(body.action);
    if (body.action === 'read') return { current: '/revoked', defaultRoot: '/default' };
    if (body.action === 'browse') return { entries: ['/vol1', '/allowed'] };
    if (body.path === '/revoked') throw Error('拒绝');
    return new Promise(resolve => { finish = resolve; });
  };
  new Function('$', 'api', 'Option', handlers)($, api, class {
    constructor(label, value) { this.value = value; }
  });
  await $('previewRefresh').onclick();
  assert.deepEqual(options, ['/revoked', '/default', '/allowed']);
  await $('previewCheck').onclick();
  assert.match($('previewResult').textContent, /拒绝/);
  $('previewFolder').value = '/allowed';
  $('previewFolder').onchange();
  const pending = $('previewCheck').onclick();
  $('previewFolder').value = '/default';
  $('previewFolder').onchange();
  finish({ ok: true });
  await pending;
  assert.doesNotMatch($('previewResult').textContent, /可读写/);
  assert.match($('previewRoot').textContent, /revoked/);
  assert.deepEqual(actions, ['read', 'browse', 'check', 'check']);
});

test('resume requires owner and matching browser, does not reissue or renew a disconnected session', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const web = createWorkspace({ ...fixture, offer: async endpoint => { calls++; return endpoint; } });
  return web.launch({ headers }).then(first => {
    const auth = { ...headers, cookie: first.cookie.split(';')[0] };
    assert.equal(web.resume({ headers }), null);
    assert.equal(web.resume({ headers: { ...auth, 'x-trim-userid': '73' } }), null);
    t.mock.timers.tick(1799999);
    assert.equal(web.resume({ headers: auth }), new URL(first.url).pathname + '/web-index.html');
    t.mock.timers.tick(1);
    assert.equal(web.resume({ headers: auth }), null);
    assert.equal(calls, 1);
  });
});
