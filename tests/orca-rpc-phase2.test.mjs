import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  createOrcaRpcClient,
  hasCapability,
  redactRpcText,
  parseConnectorRedeemInput,
  validateGoogleDesktopClientJson,
  extractMcpCallbackQuery,
  sanitizeMcpServerPublicView,
  mapMcpSignInError,
  mapConnectorErrorMessage,
} from '../app/console/lib/orca-rpc.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverScript = path.resolve(__dirname, '..', 'app', 'console', 'server.mjs');
const CODE_43 = 'A'.repeat(43);
const CODE_43_B = 'B'.repeat(43);

function reqUnix(sock, method, urlPath, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : JSON.stringify(body);
    const req = http.request({
      socketPath: sock,
      method,
      path: urlPath,
      headers: {
        ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function waitForSocket(sock, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(sock)) {
      try {
        const r = await reqUnix(sock, 'GET', '/app/orca-console/api/auth/me');
        if (r.status === 200) return;
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('console socket did not become ready');
}

function createMockOrcadSocket(profileDir, handler, opts = {}) {
  const sockPath = path.join(profileDir, 'mock-orcad.sock');
  const authToken = opts.authToken || 'mock-runtime-secret-token-999';
  let connectionCount = 0;
  const server = net.createServer((socket) => {
    const connId = ++connectionCount;
    socket.setEncoding('utf8');
    let buf = '';
    socket.on('data', async (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        let req;
        try { req = JSON.parse(line); } catch { continue; }
        if (req.authToken !== authToken) {
          socket.write(JSON.stringify({ id: req.id, error: { code: 'unauthorized', message: 'bad token' } }) + '\n');
          continue;
        }
        try {
          const result = await handler(req.method, req.params, { connId });
          if (result !== '__HANG__') {
            socket.write(JSON.stringify({ id: req.id, result }) + '\n');
          }
        } catch (err) {
          socket.write(JSON.stringify({ id: req.id, error: { code: err.code || 'rpc_error', message: err.message } }) + '\n');
        }
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(sockPath, () => {
      fs.writeFileSync(path.join(profileDir, 'orca-runtime.json'), JSON.stringify({
        authToken,
        transports: [{ kind: 'unix', endpoint: sockPath }],
      }), { mode: 0o600 });
      resolve({
        sockPath,
        authToken,
        getConnectionCount: () => connectionCount,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('orca-rpc pure helpers validate connector codes, Google Desktop JSON, MCP callback queries, and redact secrets', () => {
  // Secret redaction
  const redacted = redactRpcText('err mock-tok {"client_secret":"s3cr3t","code_verifier":"ver123"}', 'mock-tok');
  assert.ok(!redacted.includes('mock-tok'));
  assert.ok(!redacted.includes('s3cr3t'));
  assert.ok(!redacted.includes('ver123'));

  // parseConnectorRedeemInput
  assert.deepEqual(parseConnectorRedeemInput(`  ${CODE_43}\n `, 'github'), { ok: true, result: CODE_43, fromDeepLink: false, msg: '' });
  assert.deepEqual(parseConnectorRedeemInput(`orca://linear/link?t=${CODE_43_B}`, 'linear'), { ok: true, result: CODE_43_B, fromDeepLink: true, msg: '' });
  assert.equal(parseConnectorRedeemInput(`orca://github/link?t=${CODE_43}`, 'linear').nonDestructive, true);
  assert.equal(parseConnectorRedeemInput(`orca://github/link?t=${CODE_43}`, 'linear').ok, false);
  assert.equal(parseConnectorRedeemInput('too-short', 'github').ok, false);
  assert.equal(parseConnectorRedeemInput('https://evil.example/link?t=' + CODE_43, 'github').ok, false);

  // validateGoogleDesktopClientJson
  const validGoogle = JSON.stringify({
    installed: {
      client_id: '12345-abc.apps.googleusercontent.com',
      client_secret: 'GOCSPX-super-secret',
      project_id: 'demo-proj',
      redirect_uris: ['http://localhost'],
    },
  });
  const okG = validateGoogleDesktopClientJson(validGoogle);
  assert.equal(okG.ok, true);
  assert.equal(okG.clientId, '12345-abc.apps.googleusercontent.com');
  const webG = validateGoogleDesktopClientJson(JSON.stringify({ web: { client_id: 'x.apps.googleusercontent.com', client_secret: 'secret-never-echo' } }));
  assert.equal(webG.ok, false);
  assert.match(webG.msg, /Desktop app/);
  assert.ok(!webG.msg.includes('secret-never-echo'));
  assert.equal(validateGoogleDesktopClientJson('not-json').ok, false);

  // extractMcpCallbackQuery
  const mcpOk = extractMcpCallbackQuery('http://127.0.0.1:41234/callback?code=c1&state=s1', 'http://127.0.0.1:41234/callback');
  assert.equal(mcpOk.ok, true);
  assert.equal(mcpOk.query, 'code=c1&state=s1');
  const mcpBare = extractMcpCallbackQuery('?code=c2&state=s2', 'http://127.0.0.1:41234/callback');
  assert.equal(mcpBare.ok, true);
  assert.equal(extractMcpCallbackQuery('http://127.0.0.1:99999/callback?code=c1&state=s1', 'http://127.0.0.1:41234/callback').nonDestructive, true);
  assert.equal(extractMcpCallbackQuery('http://127.0.0.1:41234/callback?code=a&code=b&state=s1', 'http://127.0.0.1:41234/callback').ok, false);
  assert.equal(extractMcpCallbackQuery('http://127.0.0.1:41234/callback?code=c1', 'http://127.0.0.1:41234/callback').ok, false);

  // sanitizeMcpServerPublicView strips headers/env/command/tokens
  const safeMcp = sanitizeMcpServerPublicView({
    id: 'srv_12345678',
    name: 'github',
    transport: 'http',
    url: 'https://api.githubcopilot.com/mcp?api_key=leak',
    headers: { Authorization: 'Bearer secret-leak' },
    env: { TOKEN: 'env-leak' },
    command: 'secret-cmd',
    signIn: { state: 'signed-out', problem: 'unsupported' },
  });
  assert.equal(safeMcp.endpointOrigin, 'https://api.githubcopilot.com');
  assert.equal(safeMcp.headers, undefined);
  assert.equal(safeMcp.env, undefined);
  assert.equal(safeMcp.command, undefined);
  assert.ok(!JSON.stringify(safeMcp).includes('leak'));

  // Degradation mappings
  assert.equal(mapMcpSignInError('no-keyring').degraded, true);
  assert.match(mapMcpSignInError('no-keyring').msg, /密钥环|keyring/);
  assert.match(mapConnectorErrorMessage('slack', '', 'Sharing with teammates is not on for this Orca account.'), /团队共享/);
  assert.match(mapConnectorErrorMessage('bots', '', "Run this from a bot's chat."), /Bot 对话/);
});

test('orca-rpc client reuses one connection, enforces timeouts, probes capabilities, and redacts authToken on error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-rpc-unit-'));
  const mock = await createMockOrcadSocket(dir, async (method) => {
    if (method === 'status.get') {
      return { appVersion: '1.4.327', capabilities: ['orca-account.server-sign-in.v1', 'google.connect.v1'] };
    }
    if (method === 'echo.secret') {
      throw new Error('boom mock-runtime-secret-token-999');
    }
    if (method === 'slow.op') return '__HANG__';
    return { ok: true, method };
  });
  const client = createOrcaRpcClient(dir, { defaultTimeoutMs: 200 });
  try {
    const p = await client.probe(true);
    assert.equal(p.available, true);
    assert.equal(p.version, '1.4.327');
    assert.equal(hasCapability(p.capabilities, 'orca-account.server-sign-in.v1'), true);
    assert.equal(hasCapability(p.capabilities, 'missing.cap'), false);

    // Same connection reused across calls
    await client.call('ping.1');
    await client.call('ping.2');
    assert.equal(mock.getConnectionCount(), 1);

    // authToken redacted from errors
    await assert.rejects(() => client.call('echo.secret'), (e) => !e.message.includes(mock.authToken) && e.message.includes('[REDACTED_TOKEN]'));

    // Timeout
    await assert.rejects(() => client.call('slow.op', null, { timeoutMs: 80 }), (e) => e.code === 'timeout');
  } finally {
    client.dispose();
    await mock.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('real server.mjs integrates Orca Cloud RPC (host-key/selectOrg/paste/CLI fallback), bots.connect, Google, MCP OAuth (no-keyring), and enforces auth/CSRF', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-phase2-e2e-'));
  const pkgvar = path.join(root, 'var');
  const appdest = path.join(root, 'app');
  const profileDir = path.join(pkgvar, 'orca-profile');
  const sock = path.join(appdest, 'app.sock');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(appdest, { recursive: true });

  // Fake orca-ide CLI for fallback verification
  const fakeServerDir = path.join(pkgvar, 'server');
  fs.mkdirSync(path.join(fakeServerDir, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(fakeServerDir, 'orcad', 'out', 'cli'), { recursive: true });
  fs.writeFileSync(path.join(fakeServerDir, 'VERSION'), 'orca 1.4.327\n');
  fs.writeFileSync(path.join(fakeServerDir, 'orcad', 'out', 'cli', 'index.js'), '');
  fs.writeFileSync(path.join(fakeServerDir, 'bin', 'node'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  fs.writeFileSync(path.join(fakeServerDir, 'bin', 'orca-ide'), `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  echo '{"result":{"state":"signed-out"}}'
  exit 0
fi
exit 1
`, { mode: 0o700 });

  let orcaSignedIn = false;
  let orcaOrgId = 'org-1';
  let caps = [
    'orca-account.server-sign-in.v1',
    'orca-account.server-sign-in.approve-in-browser.v1',
    'google.connect.v1',
    'mcp-servers.v1',
  ];
  let googleClientImported = false;
  let googleFinishedCount = 0;
  let mcpMode = 'ok';
  let callback;
  const calledMethods = [];
  const connIdSeen = new Set();

  const mock = await createMockOrcadSocket(profileDir, async (method, params, { connId }) => {
    calledMethods.push(method);
    connIdSeen.add(connId);
    if (method === 'status.get') return { appVersion: '1.4.327', capabilities: caps };
    if (method === 'orcaAccount.status') {
      return {
        state: orcaSignedIn ? 'signed-in' : 'signed-out',
        email: orcaSignedIn ? 'owner@example.com' : undefined,
        orgId: orcaOrgId,
        orgName: orcaOrgId === 'org-2' ? 'Team B' : 'Team A',
        organizations: [{ orgId: 'org-1', name: 'Team A' }, { orgId: 'org-2', name: 'Team B' }],
        storage: { kind: 'host-key', warning: 'Using host key' },
      };
    }
    if (method === 'orcaAccount.signIn.start') {
      if (params.approveInBrowser) {
        return {
          flowId: 'oa-flow-1', revision: 1, phase: 'waiting',
          prompt: { kind: 'approve-in-browser', verificationUrl: 'https://login.onorca.dev/approve?id=1', userCode: 'ABCD-1234', expiresAt: Date.now() + 300000 },
        };
      }
      return {
        flowId: 'oa-flow-2', revision: 1, phase: 'waiting',
        prompt: { authorizeEndpoint: 'https://login.onorca.dev/authorize', hostedCodePageUrl: 'https://login.onorca.dev/v1/desktop/auth/server-sign-in/code', state: 'st-orca' },
      };
    }
    if (method === 'orcaAccount.signIn.wait') {
      await new Promise((r) => setTimeout(r, 80));
      return { flowId: params.flowId, revision: params.afterRevision + 1, phase: 'waiting' };
    }
    if (method === 'orcaAccount.signIn.complete') {
      orcaSignedIn = true;
      return { flowId: params.flowId, revision: 3, phase: 'signedIn' };
    }
    if (method === 'orcaAccount.selectOrg') {
      orcaOrgId = params.orgId;
      return { state: 'signed-in', email: 'owner@example.com', orgId: orcaOrgId, orgName: 'Team B', organizations: [{ orgId: 'org-1', name: 'Team A' }, { orgId: 'org-2', name: 'Team B' }], storage: { kind: 'host-key' } };
    }
    if (method === 'orcaAccount.signIn.cancel') return { flowId: params.flowId, revision: 9, phase: 'cancelled' };
    if (method === 'orcaAccount.signOut') { orcaSignedIn = false; return { state: 'signed-out', storage: { kind: 'host-key' } }; }

    if (method === 'bots.connectors') throw new Error("Run this from a bot's chat.");
    if (method === 'bots.github.state') return { ok: true, value: { users: [{ userId: '42', handle: 'octocat' }] } };
    if (method === 'bots.linear.state') return { ok: true, value: { workspaces: [{ id: 'ws-1', name: 'Acme' }] } };
    if (method === 'bots.connect.start') {
      if (params.source === 'slack') {
        throw new Error('Sharing with teammates is not on for this Orca account.');
      }
      assert.equal(params.returnTo, 'client');
      callback = params.clientLoopback;
      assert.match(callback.nonce, /^[A-Za-z0-9_-]{43}$/);
      return { ok: true, value: { clientLoopback: true, tripId: `trip-${params.source}`, authorizeUrl: `https://login.onorca.dev/connect/${params.source}` } };
    }
    if (method === 'bots.connect.redeem') {
      assert.deepEqual(params, { source: 'github', result: CODE_43 });
      return { ok: true, value: { identity: { name: 'Ada', handle: 'ada' }, install: 'installed' } };
    }
    if (method === 'bots.connect.cancel') return { cancelled: true };

    if (method === 'google.status') {
      return {
        client: googleClientImported ? { clientId: '123.apps.googleusercontent.com', projectId: 'p1', source: 'imported' } : null,
        accounts: googleFinishedCount ? [{ email: 'g@example.com', status: 'connected', services: ['gmail'] }] : [],
      };
    }
    if (method === 'google.client.import') {
      googleClientImported = true;
      return { client: { clientId: '123.apps.googleusercontent.com', projectId: 'p1' } };
    }
    if (method === 'google.signIn.start') {
      return {
        flowId: 'g-flow-1', revision: 1, phase: 'waiting',
        prompt: { authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=gs1', redirectUri: 'http://127.0.0.1:45555/google/callback', expiresAt: Date.now() + 300000 },
      };
    }
    if (method === 'google.signIn.wait') {
      await new Promise((r) => setTimeout(r, 80));
      return { flowId: params.flowId, revision: params.afterRevision + 1, phase: 'waiting' };
    }
    if (method === 'google.finishSignIn') {
      googleFinishedCount++;
      return { flowId: params.flowId, revision: 5, phase: 'signedIn' };
    }
    if (method === 'google.signIn.cancel') return { flowId: params.flowId, revision: 9, phase: 'cancelled' };
    if (method === 'google.disconnect') return { removed: params.account };

    if (method === 'mcpServers.list') {
      return {
        servers: [{
          id: 'github_srv_1234', name: 'github', transport: 'http',
          url: 'https://api.githubcopilot.com/mcp?secret=drop',
          headers: { Authorization: 'Bearer super-secret' },
          signIn: { state: 'signed-out' },
        }],
      };
    }
    if (method === 'mcpServers.signIn.start') {
      assert.equal(params.mode, 'paste');
      if (mcpMode === 'no-keyring') {
        return { flowId: 'm-nk', revision: 1, expiresAt: Date.now(), state: 'failed', code: 'no-keyring' };
      }
      return {
        flowId: 'm-flow-1', revision: 1, expiresAt: Date.now() + 300000, state: 'waiting',
        authorizationUrl: 'https://github.com/login/oauth/authorize?state=ms1',
        redirectUri: 'http://127.0.0.1:46666/callback',
      };
    }
    if (method === 'mcpServers.signIn.finish') {
      return { flowId: params.flowId, revision: 2, expiresAt: Date.now() + 300000, state: 'done' };
    }
    if (method === 'mcpServers.signIn.cancel') return { flowId: params.flowId, revision: 3, expiresAt: Date.now(), state: 'failed', code: 'cancelled' };
    if (method === 'mcpServers.signOut') return { server: { id: params.id } };
    throw new Error(`unexpected method: ${method}`);
  });

  const tcpPort = 47000 + Math.floor(Math.random() * 4000);
  const child = spawn(process.execPath, [serverScript], {
    env: {
      PATH: '/usr/bin:/bin',
      TRIM_PKGVAR: pkgvar,
      TRIM_APPDEST: appdest,
      CONSOLE_SOCK: sock,
      CONSOLE_PORT: String(tcpPort),
      ORCA_PORT: String(tcpPort + 1),
      ORCA_NO_AUTOSTART: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const admin = { 'X-Trim-IsAdmin': 'true', 'X-Orca-Console': '1' };
  const noCsrf = { 'X-Trim-IsAdmin': 'true', 'Sec-Fetch-Site': 'cross-site' };
  try {
    await waitForSocket(sock);

    // Auth & CSRF guards
    assert.equal((await reqUnix(sock, 'GET', '/app/orca-console/api/orca/connectors/status')).status, 403);
    assert.equal((await reqUnix(sock, 'POST', '/app/orca-console/api/orca/connectors/connect/start', { headers: noCsrf, body: { source: 'github' } })).status, 403);
    assert.equal((await reqUnix(sock, 'POST', '/app/orca-console/api/orca/google/client/import', { headers: noCsrf, body: { file: '{}' } })).status, 403);
    assert.equal((await reqUnix(sock, 'POST', '/app/orca-console/api/orca/mcp/signin/start', { headers: noCsrf, body: { id: 'github_srv_1234' } })).status, 403);

    // 1) Orca Cloud RPC: status (host-key), approveInBrowser, paste-code, selectOrg, signOut
    const oSt = await reqUnix(sock, 'GET', '/app/orca-console/api/orca/auth/status', { headers: admin });
    assert.equal(oSt.json.mode, 'rpc');
    assert.equal(oSt.json.storage.kind, 'host-key');

    const oStartApprove = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/auth/login', { headers: admin, body: {} });
    assert.equal(oStartApprove.json.mode, 'rpc');
    assert.equal(oStartApprove.json.login.code, 'ABCD-1234');
    await reqUnix(sock, 'POST', '/app/orca-console/api/orca/auth/login/cancel', { headers: admin, body: {} });

    const oStartPaste = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/auth/login', { headers: admin, body: { approveInBrowser: false } });
    assert.equal(oStartPaste.json.login.mode, 'paste');
    const badOrcaCode = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/auth/login/code', { headers: admin, body: { code: 'bad code' } });
    assert.equal(badOrcaCode.status, 400);
    assert.equal(badOrcaCode.json.nonDestructive, true);
    const okOrcaCode = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/auth/login/code', { headers: admin, body: { code: 'VALID_ORCA_CODE' } });
    assert.equal(okOrcaCode.status, 200);
    const orgSw = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/auth/org', { headers: admin, body: { orgId: 'org-2' } });
    assert.equal(orgSw.json.orgId, 'org-2');
    assert.equal((await reqUnix(sock, 'POST', '/app/orca-console/api/orca/auth/logout', { headers: admin, body: {} })).status, 200);

    // 2) Connectors: must NOT call bots.connectors; GitHub client loopback; wrong code non-destructive; slack team sharing message
    const cSt = await reqUnix(sock, 'GET', '/app/orca-console/api/orca/connectors/status', { headers: admin });
    assert.equal(cSt.json.rpcAvailable, true);
    assert.equal(cSt.json.connectors.github.linked, true);
    assert.equal(cSt.json.connectors.linear.linked, true);
    assert.ok(!calledMethods.includes('bots.connectors'), 'must not call bots.connectors without bot chat context');

    const gStart = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/connectors/connect/start', { headers: admin, body: { source: 'github' } });
    assert.equal(gStart.status, 200);
    assert.equal(gStart.json.trip.loopback, true);
    assert.ok(!JSON.stringify(gStart.json).includes(callback.nonce));
    const url = `http://127.0.0.1:${callback.port}/connector/done?n=${callback.nonce}&r=${CODE_43}`;
    for (const input of [url.replace(callback.nonce, 'bad'), url.replace('127.0.0.1', 'example.com'),
      url.replace('done', 'other'), url.replace(String(callback.port), '1025'), url + '&r=' + CODE_43,
      url + '&n=' + callback.nonce, CODE_43, 'wrong']) {
      const gBad = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/connectors/connect/redeem', { headers: admin, body: { source: 'github', input } });
      assert.equal(gBad.status, 400);
      assert.equal(gBad.json.nonDestructive, true);
    }
    assert.ok(!calledMethods.includes('bots.connect.redeem'));
    const gRedeem = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/connectors/connect/redeem', { headers: admin, body: { source: 'github', input: url } });
    assert.equal(gRedeem.status, 200);

    const sStart = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/connectors/connect/start', { headers: admin, body: { source: 'slack' } });
    assert.equal(sStart.status, 400);
    assert.match(sStart.json.msg, /团队共享/);

    // 3) Google: import Desktop JSON, start, wrong callback URL does NOT destroy flow, valid finish succeeds, disconnect
    const gBadJson = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/google/client/import', { headers: admin, body: { file: '{"web":{"client_id":"a"}}' } });
    assert.equal(gBadJson.status, 400);
    const gImp = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/google/client/import', {
      headers: admin,
      body: { file: JSON.stringify({ installed: { client_id: '123.apps.googleusercontent.com', client_secret: 'GOCSPX-secret-not-logged' } }) },
    });
    assert.equal(gImp.status, 200);
    assert.ok(!gImp.text.includes('GOCSPX-secret-not-logged'));

    assert.equal((await reqUnix(sock, 'POST', '/app/orca-console/api/orca/google/signin/start', { headers: admin, body: { services: ['gmail'] } })).status, 200);
    const gWrongCb = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/google/signin/finish', { headers: admin, body: { address: 'http://127.0.0.1:11111/wrong?code=x&state=y' } });
    assert.equal(gWrongCb.status, 400);
    assert.equal(gWrongCb.json.nonDestructive, true);
    const gOkCb = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/google/signin/finish', { headers: admin, body: { address: 'http://127.0.0.1:45555/google/callback?code=gcode&state=gs1' } });
    assert.equal(gOkCb.status, 200);
    assert.equal((await reqUnix(sock, 'GET', '/app/orca-console/api/orca/google/status', { headers: admin })).json.accounts.length, 1);
    assert.equal((await reqUnix(sock, 'POST', '/app/orca-console/api/orca/google/disconnect', { headers: admin, body: { account: 'g@example.com' } })).status, 200);

    // 4) MCP OAuth: sanitized list, paste flow, no-keyring graceful degradation
    const mList = await reqUnix(sock, 'GET', '/app/orca-console/api/orca/mcp/status', { headers: admin });
    assert.equal(mList.json.servers.length, 1);
    assert.ok(!mList.text.includes('super-secret'));
    assert.equal((await reqUnix(sock, 'POST', '/app/orca-console/api/orca/mcp/signin/start', { headers: admin, body: { id: 'github_srv_1234' } })).status, 200);
    const mBad = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/mcp/signin/finish', { headers: admin, body: { id: 'github_srv_1234', callbackUrl: 'bad' } });
    assert.equal(mBad.status, 400);
    assert.equal(mBad.json.nonDestructive, true);
    const mOk = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/mcp/signin/finish', { headers: admin, body: { id: 'github_srv_1234', callbackUrl: 'http://127.0.0.1:46666/callback?code=mc&state=ms1' } });
    assert.equal(mOk.status, 200);
    assert.equal((await reqUnix(sock, 'POST', '/app/orca-console/api/orca/mcp/signout', { headers: admin, body: { id: 'github_srv_1234' } })).status, 200);

    mcpMode = 'no-keyring';
    const mDegraded = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/mcp/signin/start', { headers: admin, body: { id: 'github_srv_1234' } });
    assert.equal(mDegraded.status, 200);
    assert.equal(mDegraded.json.ok, false);
    assert.equal(mDegraded.json.degraded, true);
    assert.match(mDegraded.json.msg, /密钥环|keyring/);

    // Verify all RPC calls shared the single persistent connection
    assert.equal(connIdSeen.size, 1);

    // 5) Fallback to CLI when orca-runtime.json is removed
    fs.unlinkSync(path.join(profileDir, 'orca-runtime.json'));
    const fallbackSt = await reqUnix(sock, 'GET', '/app/orca-console/api/orca/auth/status', { headers: admin });
    assert.equal(fallbackSt.json.mode, 'cli');
    assert.equal(fallbackSt.json.signedIn, false);
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await new Promise((r) => { if (child.exitCode !== null) return r(); child.once('exit', r); setTimeout(r, 3000); });
    await mock.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
