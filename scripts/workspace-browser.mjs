#!/usr/bin/env node
// Run from a private temporary directory with app/server, playwright and key/cert.
import http2 from 'node:http2';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { createWorkspace, mount, loadRenderer, issueOffer } from '../app/console/lib/web-workspace.mjs';
import { monitorGateway } from '../app/console/lib/gateway.mjs';
import { observeNavigation } from './workspace-network.mjs';
const pairs = Number(process.argv[3] || 1);
if (!Number.isSafeInteger(pairs) || pairs < 1 || pairs > 100) throw Error('Expected 1–100 cold/reload pairs');
const dir = process.cwd();
const { chromium } = createRequire(dir + '/run.js')('playwright');
const renderer = loadRenderer(dir + '/app/server');
if (!renderer) throw Error('renderer unavailable');
const bin = dir + '/app/server/bin/orca-ide';
const home = fs.mkdtempSync(dir + '/home-');
const env = { HOME: home, ORCA_USER_DATA_PATH: home + '/profile', PATH: '/usr/bin:/bin' };
const socketPath = home + '/gw';
const tmp = net.createServer().listen(0, '127.0.0.1');
await once(tmp, 'listening');
const port = tmp.address().port;
tmp.close();
const identity = { 'x-trim-isadmin': 'true', 'x-trim-userid': '1', 'x-trim-username': 'test' };
let live = 0,
  errors = 0,
  ok = 0,
  resets = 0;
const proxy = http2.createSecureServer(
  {
    key: fs.readFileSync('key'),
    cert: fs.readFileSync('cert'),
    allowHTTP1: true,
  },
  (req, res) => {
    const up = http.get(
      {
        socketPath,
        path: req.url,
        agent: false,
        headers: {
          ...identity,
          host,
          cookie: req.headers.cookie || '',
          'sec-fetch-site': req.headers['sec-fetch-site'] || '',
        },
      },
      (r) => {
        const { connection, 'transfer-encoding': encoding, ...headers } = r.headers;
        if (r.statusCode >= 500) errors++;
        if (r.statusCode === 200) ok++;
        res.writeHead(r.statusCode, headers);
        r.on('error', () => res.destroy()).pipe(res);
      },
    );
    up.on('error', () => {
      errors++;
      resets++;
      if (!res.headersSent) res.writeHead(502).end();
    });
  },
);
proxy.on('upgrade', (req, s, head) => {
  const up = net.connect(socketPath);
  live++;
  up.once('close', () => live--);
  up.on('error', () => s.destroy());
  s.on('error', () => up.destroy());
  s.on('close', () => up.destroy());
  up.write(
    'GET ' +
      req.url +
      ' HTTP/1.1\r\n' +
      Object.entries({ ...req.headers, ...identity })
        .map(([k, v]) => k + ': ' + v + '\r\n')
        .join('') +
      '\r\n',
  );
  up.write(head);
  up.pipe(s).pipe(up);
});
proxy.listen(0, '127.0.0.1');
await once(proxy, 'listening');
const host = '127.0.0.1:' + proxy.address().port;
const origin = 'https://' + host;
const child = spawn(
  bin,
  ['serve', '--bind', '127.0.0.1', '--port', String(port), '--pairing-address', 'wss://' + host + mount],
  { env, cwd: home, stdio: 'ignore', detached: true },
);
const web = createWorkspace({
  origin,
  port,
  owner: '1',
  renderer,
  available: () => true,
  offer: (url) => issueOffer(bin, env, url),
});
const baseline = process.argv[2] === 'baseline';
const gw = http.createServer((req, res) => {
  setTimeout(() => {
    if (res.destroyed) return;
    if (baseline) {
      monitor.stats.entered++;
      res.once('finish', () => monitor.stats.finished++);
      web.asset(req, res);
    } else monitor.dispatch(req, res, () => web.asset(req, res));
  }, 12);
});
const monitor = monitorGateway(gw, () => true);
if (baseline) gw.maxConnections = 64;
gw.on('upgrade', web.upgrade).listen(socketPath);
let browser;
let stage = 'browser';
try {
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium', env });
  console.log(browser.version(), baseline);
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  // The official first-run shortcut tip covers the project button.
  const tip = page.getByRole('dialog').filter({ has: page.getByText('Tip', { exact: true }) });
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Network.enable');
  await cdp.send('Runtime.enable');

  let ws = 0,
    rx = 0,
    tx = 0,
    h2 = 0;
  // Do not mix frames from an old tab or from different sockets. No payloads.
  const openSockets = new Map();
  let frameErrors = 0;
  cdp.on('Network.webSocketHandshakeResponseReceived', ({ requestId, response }) => {
    if (response.status !== 101) return;
    ws++;
    openSockets.set(requestId, { sent: false, received: false });
  });
  cdp.on('Network.webSocketClosed', ({ requestId }) => openSockets.delete(requestId));
  cdp.on('Network.webSocketFrameError', () => frameErrors++);
  cdp.on('Network.webSocketFrameReceived', ({ requestId }) => {
    const socket = openSockets.get(requestId);
    if (socket) { rx++; socket.received = true; }
  });
  cdp.on('Network.webSocketFrameSent', ({ requestId }) => {
    const socket = openSockets.get(requestId);
    if (socket) { tx++; socket.sent = true; }
  });
  cdp.on('Network.responseReceived', (e) => {
    if (e.response.protocol === 'h2') h2++;
  });
  const req = { headers: { ...identity, host, origin, 'x-orca-console': '1' } };
  stage = 'launch';
  let offer;
  for (let i = 0; i < 10; i++) {
    offer = await web.launch(req);
    if (offer.code === 200) break;
    await wait(500);
  }
  if (offer.code !== 200) {
    console.error('Launch status', offer.code, 'server exit', child.exitCode);
    throw Error('launch');
  }
  stage = 'session';
  req.headers.cookie = offer.cookie.split(';')[0];
  await ctx.addCookies([
    {
      name: req.headers.cookie.split('=')[0],
      value: req.headers.cookie.split('=')[1],
      url: origin,
      secure: true,
      httpOnly: true,
    },
  ]);
  async function navigate(i) {
    if (i === 0) await page.goto(offer.url);
    else await page.reload({ waitUntil: 'domcontentloaded' });
    let ui = false;
    const deadline = Date.now() + 12000;
    while (!ui && Date.now() < deadline) {
      if (await tip.isVisible()) {
        await page.keyboard.press('Escape');
        console.log('dismissed onboarding tip');
      }
      ui = await page.getByText('Add project', { exact: true }).first()
        .click({ trial: true, timeout: 750 }).then(() => true, () => false);
    }
    await wait(700);
    const { blank, startupFailed } = await page.evaluate(() => ({
      blank: !document.querySelector('#root')?.innerText.trim(),
      startupFailed: !!document.getElementById('fn-start')?.dataset.failure || !!document.querySelector('#fn-late:not([hidden])'),
    }));
    const read = await page.evaluate(async () => {
      const response = await fetch(location.pathname, { cache: 'no-store' });
      await response.arrayBuffer();
      return response.status;
    });
    return { ui, blank, startupFailed, read };
  }
  const passed = { cold: 0, reload: 0 };
  for (let i = 0; i < pairs * 2; i++) {
    stage = `navigation ${i}`;
    const kind = i % 2 === 0 ? 'cold' : 'reload';
    if (kind === 'cold') await cdp.send('Network.clearBrowserCache');
    openSockets.clear();
    ws = rx = tx = h2 = errors = ok = resets = frameErrors = 0;
    const start = performance.now();
    const { result, resources } = await observeNavigation(cdp, origin + mount + '/', () => navigate(i));
    const { ui, blank, startupFailed, read } = result;
    const duplex = [...openSockets.values()].filter(s => s.sent && s.received).length;
    const elapsedMs = Math.round(performance.now() - start);
    const snapshot = monitor.snapshot();
    const fd = fs.readdirSync('/proc/self/fd').length;
    const strict = !!(ui && !blank && !startupFailed && duplex && !frameErrors && h2 && !errors &&
      read === 200 && web.resume(req) && resources.started && !resources.failed && !resources.pending &&
      !resources.exceptions && resources.markedOk === resources.started &&
      !snapshot.active && !snapshot.queued && !snapshot.transfers);
    console.log(JSON.stringify({ i, kind, strict, elapsedMs, fd, ui, blank, startupFailed, ws, duplex, frameErrors,
      rx, tx, h2, errors, resets, ok, read, resources, ...snapshot }));
    if (baseline && !ui) break;
    if (strict) passed[kind]++;
    else if (!baseline) process.exitCode = 1;
  }
  if (!baseline) {
    const { drop, earlyClose, failed5xx, forbidden, other4xx } = monitor.stats;
    if (drop || earlyClose || failed5xx || forbidden || other4xx) process.exitCode = 1;
    console.log('Strict navigations', JSON.stringify({ pairs, ...passed }));
  }
  stage = 'disconnect';
  web.reset();
  for (let n = 0; live && n < 50; n++) await wait(100);
  const revoked = await page.evaluate(async () => (await fetch(location.pathname)).status);
  console.log('revoked', revoked, 'live', live);
  if (revoked !== 403 || live || web.resume(req)) process.exitCode = 1;
} catch (e) {
  // Error messages may contain the navigation URL, including the pairing fragment.
  console.error('browser test failed', stage, e.name);
  process.exitCode = 1;
} finally {
  web.reset();
  await browser?.close();
  gw.close();
  proxy.close();
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {}
}
