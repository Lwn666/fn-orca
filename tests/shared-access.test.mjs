import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { queryShared, authorizedFolders } from '../app/console/lib/shared-access.mjs';

test('shared grants are queried over the scope socket and revoked without a restart', async (t) => {
  const dir = fs.mkdtempSync(os.tmpdir() + '/orca-grants-');
  const target = dir + '/中文 空格';
  fs.mkdirSync(target);
  let mode = 'ok',
    count = 0;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { reqId, ...body } = JSON.parse(raw);
    assert.deepEqual(body, {
      req: 'trim.file.getSharedAccessibleFolders',
      appName: 'orca-console',
      data: {},
    });
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/api/v1/trimapp');
    assert.equal(req.headers.authorization, 'Bearer private-test');
    count++;
    res.end(
      JSON.stringify({
        reqId: mode === 'wrong' ? 'wrong' : reqId,
        code: mode === 'error' ? 1 : 0,
        msg: 'private-test',
        data: { paths: mode === 'revoked' ? [] : [target] },
      })
    );
  });
  await new Promise((resolve) => server.listen(dir + '/api.sock', resolve));
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const query = () =>
    queryShared('private-test', (opts, cb) => {
      assert.equal(opts.socketPath, '/var/run/trim_open_gateway_apiscope.socket');
      return http.request({ ...opts, socketPath: dir + '/api.sock' }, cb);
    });
  process.env.TRIM_DATA_ACCESSIBLE_PATHS = dir;
  t.after(() => {
    delete process.env.TRIM_DATA_ACCESSIBLE_PATHS;
  });
  assert.deepEqual((await authorizedFolders('browse', '', query, '')).entries, [target]);
  await authorizedFolders('check', target, query, '');
  for (mode of ['revoked', 'error', 'wrong']) {
    await assert.rejects(
      authorizedFolders('check', target, query, ''),
      (e) => !e.message.includes('private-test') && e.message.includes('授权')
    );
  }
  assert.equal(count, 5);
  const own = await authorizedFolders('browse', '', query, dir);
  assert.deepEqual(own.entries, [dir]);
  assert.match(own.warning, /无法查询/);
});

test('scope credential is deleted before launching child processes', () => {
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import './app/console/lib/shared-access.mjs';
    import {isForbiddenEnvKey} from './app/console/lib/settings.mjs';
    if ('TRIM_API_TOKEN' in process.env || !isForbiddenEnvKey('TRIM_API_TOKEN')) process.exit(1);
  `,
    ],
    { env: { ...process.env, TRIM_API_TOKEN: 'private-test' } }
  );
  assert.equal(result.status, 0);
});

test('standalone callbacks enforce same origin and one-time state, including mobile without opener', async () => {
  const { runInNewContext } = await import('node:vm');
  const src = fs
    .readFileSync(new URL('../app/console/public/shared-picker.js', import.meta.url), 'utf8')
    .replace("import TrimApp from './trim-sdk.js';", '')
    .replace('export function setupPicker', 'function setupPicker');
  const listeners = {},
    memory = new Map(),
    origin = 'https://nas.example';
  const events = [];
  let params;
  class TrimApp {
    isStandaloneWeb = true;
    async ready() {}
    async getAppAuthBaseUrl() {
      return origin;
    }
    async openAppAuth(method, args) {
      assert.equal(method, 'pickSharedFile');
      params = args;
    }
    parseAppAuthCallback() {
      return this.result;
    }
  }
  const context = {
    TrimApp,
    crypto,
    URL,
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
    location: { origin },
    history: { replaceState() {} },
    window: {
      addEventListener: (name, fn) => {
        listeners[name] = fn;
      },
    },
    document: { getElementById: () => null, addEventListener() {} },
    localStorage: {
      getItem: (k) => memory.get(k),
      removeItem: (k) => memory.delete(k),
      setItem(k, v) {
        memory.set(k, v);
        listeners.storage?.({ key: k, newValue: v });
      },
    },
  };
  runInNewContext(src, context);
  const button = {},
    message = {};
  context.setupPicker(button, message, (paths) => events.push(paths));
  await button.onclick();
  assert.equal(params.redirectUri, '/app/orca-console/shared-callback.html');
  const result = {
    state: params.state,
    method: 'pickSharedFile',
    appName: 'orca-console',
    status: 'success',
    path: ['/vol1/中文 空格'],
  };
  const data = { type: 'orca-console:shared-auth', result };
  listeners.message({ origin: 'https://other.example', data });
  listeners.message({ origin, data: { ...data, result: { ...result, state: 'stale' } } });
  assert.deepEqual(events, []);
  const output = {};
  context.document.getElementById = () => output;
  TrimApp.prototype.result = { ...result, method: 'pickUserFile' };
  context.callback();
  assert.match(output.textContent, /过期/);
  assert.deepEqual(events, []);
  TrimApp.prototype.result = result;
  context.callback();
  assert.deepEqual(events, [undefined]);
  assert.equal(memory.size, 0);
  listeners.message({ origin, data });
  assert.equal(events.length, 1);
});
