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
  const { dispatch, stats, snapshot } = monitorGateway(server, r => r.asset);
  assert.ok(server.maxConnections >= assetLimit + 64);
  const started = [];
  const responses = Array.from({ length: assetLimit + 1 }, (_, i) => {
    const res = new EventEmitter();
    res.headers = {};
    res.setHeader = (key, value) => { res.headers[key] = value; };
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
  assert.ok(responses.every(res => res.headers['X-Orca-Workspace'] === 'console'));
  assert.ok(responses.every(res => res.headers['Cache-Control'] === 'private, no-store'));
  const full = snapshot();
  assert.equal(full.peakActive, assetLimit);
  assert.equal(full.peakQueued, assetLimit - transferLimit);
  assert.equal(full.queued, full.peakQueued);
  assert.equal(full.transfers, transferLimit);
  assert.ok(full.rss > 0 && full.heapUsed > 0 && full.external >= full.arrayBuffers);
  assert.ok(Object.values(full).every(Number.isFinite));
  assert.equal(stats.busy, 1);
  assert.equal(stats.failed5xx, 1);
  dispatch({}, {}, () => started.push('control'));
  assert.equal(started.at(-1), 'control');
  responses[transferLimit].emit('close');
  responses[0].emit('close');
  assert.equal(started.at(-1), transferLimit + 1);
  assert.equal(stats.earlyClose, 2);
  for (const cancelled of [responses[0], responses[transferLimit]]) {
    assert.equal(cancelled.listenerCount('finish'), 0, 'cancelled response retained its finish listener');
    cancelled.emit('finish');
  }
  assert.equal(stats.finished, 1, 'a closed request cannot complete a second time');
  responses[1].writeHead(503).end();
  assert.equal(stats.finished, 2);
  assert.equal(stats.failed5xx, 2);
  responses[2].writeHead(403).end();
  responses[3].writeHead(404).end();
  assert.equal(snapshot().forbidden, 1);
  assert.equal(snapshot().other4xx, 1);
  assert.equal(full.forbidden, 0); // prior snapshot is not live
  assert.equal(snapshot().active, assetLimit - 5);
});

test('cancelled real response releases the gateway slot without dropping unrelated listeners', { timeout: 5000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-cancel-'));
  const socketPath = path.join(dir, 's');
  const served = Promise.withResolvers();
  const unrelated = () => {};
  const server = http.createServer((req, res) => {
    res.once('finish', unrelated);
    const original = res.listeners('finish');
    monitor.dispatch(req, res, () => {
      res.writeHead(200);
      res.write('first');
      res.once('close', () => served.resolve({ remaining: res.listeners('finish'), original }));
    });
  });
  const monitor = monitorGateway(server, () => true);
  t.after(() => {
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  const request = http.get({ socketPath, agent: false });
  const [response] = await once(request, 'response');
  await once(response, 'data');
  response.destroy();
  const { remaining, original } = await served.promise;
  assert.ok(remaining.includes(unrelated));
  assert.ok(remaining.every(fn => original.includes(fn)));
  const { active, queued, transfers, earlyClose, finished } = monitor.snapshot();
  assert.deepEqual({ active, queued, transfers, earlyClose, finished },
    { active: 0, queued: 0, transfers: 0, earlyClose: 1, finished: 0 });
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
