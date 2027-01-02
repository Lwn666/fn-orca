import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { startupPage, packDigest } from '../app/console/lib/workspace-startup.mjs';
import { observeNavigation, observeResources } from '../scripts/workspace-network.mjs';

const html = `<html><head><title>Orca</title><script type="module" src="old"></script>
<link rel="modulepreload" href="old"></head><body><div id="root"></div></body></html>`;
test('startup guard is self-contained and does not touch credentials or issue invitations', () => {
  const page = startupPage(html, true);
  assert.equal((page.match(/<script>/g) || []).length, 1);
  assert.match(page, /<title>Orca<\/title>/);
  assert.match(page, /<div id="root"><\/div>/);
  assert.match(page, /重新加载/);
  assert.match(page, /location\.reload\(\)/);
  assert.match(page, /返回控制台/);
  assert.doesNotMatch(page, /modulepreload|<script[^>]+src|localStorage|sessionStorage|location\.hash|\/api\/|cookie|pairing/);
  const integrity = 'sha256-' + Buffer.from(packDigest, 'hex').toString('base64');
  assert.ok(page.includes(integrity));
  assert.ok(!startupPage(html, false).includes(integrity));
});

test('page exceptions count separately per navigation without storing their details', async () => {
  const cdp = new EventEmitter();
  const stop = observeResources(cdp, 'https://example.org/work/');
  const event = { exceptionDetails: { text: 'private error text', url: 'private URL' } };
  cdp.emit('Runtime.exceptionThrown', event);
  cdp.emit('Runtime.exceptionThrown', event);
  const result = await stop(0);
  assert.equal(result.exceptions, 2);
  assert.equal(result.failed, 0);
  assert.ok(Object.values(result).every(Number.isFinite));
  assert.deepEqual(cdp.eventNames(), []);
  const next = observeResources(cdp, 'https://example.org/work/');
  assert.equal((await next(0)).exceptions, 0);
});

test('interrupted navigation detaches only its own listeners and leaves the next sample clean', async () => {
  const cdp = new EventEmitter();
  const prefix = 'https://test.invalid/work/';
  const keep = () => {};
  cdp.on('Network.responseReceived', keep);
  const aborted = Error('test navigation interrupted');
  for (let i = 0; i < 12; i++) {
    await assert.rejects(observeNavigation(cdp, prefix, async () => {
      cdp.emit('Network.requestWillBeSent', { requestId: i, request: { url: prefix + 'fixture/web-index.html' } });
      cdp.emit('Runtime.exceptionThrown');
      throw aborted;
    }), error => error === aborted);
    assert.deepEqual(cdp.eventNames(), ['Network.responseReceived']);
    assert.deepEqual(cdp.listeners('Network.responseReceived'), [keep]);
  }
  const { resources, result } = await observeNavigation(cdp, prefix, () => 200);
  assert.equal(result, 200);
  assert.equal(resources.pending, 0);
  assert.equal(resources.exceptions, 0);
  assert.deepEqual(cdp.eventNames(), ['Network.responseReceived']);
  assert.deepEqual(cdp.listeners('Network.responseReceived'), [keep]);
});

test('network totals preserve the first failure across cancellation, refetch and late success', async () => {
  const cdp = new EventEmitter();
  const prefix = 'https://example.org/work/';
  const stop = observeResources(cdp, prefix);
  const fire = (name, requestId, data = {}) => cdp.emit('Network.' + name, { requestId, ...data });
  const start = (id, name) => fire('requestWillBeSent', id, { request: { url: prefix + 'private/' + name } });
  const receive = (id, status, marked) => fire('responseReceived', id, { response: {
    status, headers: marked ? { 'X-Orca-Workspace': 'console' } : {},
  } });
  start(1, 'assets/first.js');
  receive(1, 403, true);
  fire('loadingFailed', 1, { canceled: true });
  fire('loadingFinished', 1);
  start(2, 'assets/first.js');
  receive(2, 200, true);
  fire('loadingFinished', 2);
  start(3, 'startup.json');
  receive(3, 500, false);
  fire('loadingFinished', 3);
  start(4, 'assets/chunk.js');
  fire('loadingFailed', 4, { errorText: 'net::ERR_FAILED' });
  start(5, 'assets/chunk.js');
  start(6, 'web-index.html');
  fire('loadingFailed', 6, { errorText: 'net::ERR_CONNECTION_RESET' });
  start(7, 'not-a-resource');
  const stats = await stop(0);
  assert.equal(stats.started, 6);
  assert.equal(stats.ok, 1);
  assert.equal(stats.failed, 4);
  assert.equal(stats.pending, 1);
  assert.equal(stats.canceled, 1);
  assert.equal(stats.reset, 1);
  assert.equal(stats.otherNetworkError, 1);
  assert.equal(stats.scriptFailed, 2);
  assert.equal(stats.http403, 1);
  assert.equal(stats.http500, 1);
  assert.equal(stats.marked403, 1);
  assert.equal(stats.marked5xx, 0);
  assert.equal(stats.markedOk, 1);
  assert.equal(stats.packFailed, 1);
  assert.equal(stats.documentFailed, 1);
  assert.equal(stats.refetched, 2);
  assert.equal(stats.recovered, 1);
  assert.equal(stats.unresolvedAssets, 3);
  assert.ok(Object.values(stats).every(Number.isFinite));
  assert.deepEqual(cdp.eventNames(), []);
});
