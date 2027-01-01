import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { workspaceOwner } from '../app/console/lib/workspace-owner.mjs';
import { existingWildcard } from '../app/console/lib/web-workspace.mjs';

test('workspace ownership persists across restart and cannot be claimed over TCP or reassigned', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'daily-'));
  const socketPath = path.join(dir, 'gateway.sock');
  const file = path.join(dir, 'owner.json');
  const origin = 'https://owner.example:5667';
  const headers = { host: 'owner.example', origin, 'sec-fetch-site': 'same-origin', 'x-orca-console': '1',
    'x-trim-username': 'private-name', 'x-trim-userid': '42', 'x-trim-isadmin': 'true', cookie: 'private' };
  let owner = workspaceOwner(file);
  assert.equal(owner.get(), null);
  const handler = (req, res) => {
    res.end(String(owner.save(req, { origin, enabled: req.url === '/on', owner: '666' })));
  };
  const unix = http.createServer(handler).listen(socketPath);
  const tcp = http.createServer(handler).listen(0, '127.0.0.1');
  t.after(() => { unix.close(); tcp.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  await Promise.all([once(unix, 'listening'), once(tcp, 'listening')]);
  const save = (patch = {}, path = '/on', local = true) => new Promise((resolve, reject) => {
    http.request({ ...(local ? { socketPath } : { host: '127.0.0.1', port: tcp.address().port }),
      method: 'POST', path, headers: { ...headers, ...patch } }, res => {
      res.setEncoding('utf8');
      res.on('data', data => resolve(data === 'true'));
    }).on('error', reject).end();
  });
  assert.equal(await save({}, '/on', false), false);
  for (const patch of [{ origin: '' }, { host: 'other', 'x-forwarded-host': headers.host },
    { origin: 'https://owner.example:444' }, { origin: 'http://owner.example:5667' },
    { 'x-trim-userid': '0' }, { 'x-trim-isadmin': 'false' }, { 'x-trim-username': '' },
    { 'sec-fetch-site': 'cross-site' }, { 'x-orca-console': '' }]) assert.equal(await save(patch), false);
  assert.equal(fs.existsSync(file), false);
  assert.equal(await save(), true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  owner = workspaceOwner(file);
  assert.deepEqual(owner.get(), { origin, owner: '42', enabled: true });
  assert.equal(await save({ 'x-trim-userid': '41' }, '/off'), false);
  assert.equal(await save({}, '/off'), true);
  owner = workspaceOwner(file);
  assert.equal(owner.get().enabled, false);
  assert.equal(await save({ 'x-trim-userid': '41' }), false);
  assert.equal(await save(), true);
  fs.chmodSync(file, 0o644);
  owner = workspaceOwner(file);
  assert.equal(owner.get().invalid, true);
  assert.equal(await save(), false);
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, '{');
  assert.equal(workspaceOwner(file).get().invalid, true);
});

test('blank bind can reuse only an existing same-user IPv4 wildcard listener on the runtime port', () => {
  const row = '0: 00000000:1A70 00000000:0000 0A 0 0 0 ' + process.getuid();
  assert.equal(existingWildcard(6768, row), true);
  assert.equal(existingWildcard(6769, row), false);
  for (const bad of ['', row.replace('00000000', '0100007F'), row.replace('0A', '01'), row + '9']) {
    assert.equal(existingWildcard(6768, bad), false);
  }
});
