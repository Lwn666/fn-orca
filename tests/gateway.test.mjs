import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { monitorGateway, assetLimit, transferLimit } from '../app/console/lib/gateway.mjs';

test('gateway bounds transfers, skips cancelled waiters and leaves control outside queue', () => {
  const server = new EventEmitter();
  const { dispatch, stats } = monitorGateway(server, r => r.asset);
  assert.ok(server.maxConnections >= assetLimit + 64);
  const started = [];
  const responses = Array.from({ length: assetLimit + 1 }, (_, i) => {
    const res = new EventEmitter();
    res.writeHead = code => { res.statusCode = code; return res; };
    res.end = () => {
      res.writableFinished = true;
      res.emit('finish');
      res.emit('close');
    };
    dispatch({ asset: true }, res, () => started.push(i));
    return res;
  });
  assert.equal(started.length, transferLimit);
  assert.equal(responses.at(-1).statusCode, 503);
  assert.equal(stats.busy, 1);
  assert.equal(stats.failed5xx, 1);
  dispatch({}, {}, () => started.push('control'));
  assert.equal(started.at(-1), 'control');
  responses[transferLimit].emit('close');
  responses[0].emit('close');
  assert.equal(started.at(-1), transferLimit + 1);
  assert.equal(stats.earlyClose, 2);
  responses[1].writeHead(503).end();
  assert.equal(stats.finished, 2);
  assert.equal(stats.failed5xx, 2);
});

test('UDS burst above old limit reaches handlers, drops counted separately', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-'));
  const socketPath = path.join(dir, 's');
  const server = http.createServer((req, res) => dispatch(req, res, () => {
    setTimeout(() => res.end('ok'), 10);
  }));
  const { dispatch, stats } = monitorGateway(server, () => true);
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  await Promise.all(Array.from({ length: 96 }, () => new Promise((resolve, reject) => {
    http.get({ socketPath, agent: false }, res => {
      res.on('error', reject).on('end', () => resolve()).resume();
    }).on('error', reject);
  })));
  assert.equal(stats.entered, 96);
  assert.equal(stats.finished, 96);
  assert.equal(stats.drop, 0);
  server.emit('drop', { address: 'sensitive' });
  assert.equal(stats.drop, 1);
  assert.equal(stats.entered, 96);
  assert.ok(!JSON.stringify(stats).includes('sensitive'));
});
