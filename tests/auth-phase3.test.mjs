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
  sanitizeGeminiLoginUrl,
  parseGeminiOAuthInput,
  validateGhPatInput,
  classifyOpenCodeProviderMode,
} from '../app/console/lib/native-auth.mjs';
import {
  isManagedAccountAgent,
  isValidManagedAccountId,
  validateHostAccountSignInCode,
  sanitizeManagedAccountsSnapshot,
  sanitizeHostSignInStatus,
  mapHostSignInError,
} from '../app/console/lib/orca-rpc.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverScript = path.resolve(__dirname, '..', 'app', 'console', 'server.mjs');
const SAMPLE_UUID = '11111111-2222-4333-8444-555555555555';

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
  const authToken = opts.authToken || 'mock-runtime-secret-token-p3';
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

test('Phase 3 pure helpers: Gemini OAuth input, gh PAT, OpenCode provider mode, managed account sanitizers', () => {
  // Gemini
  assert.equal(sanitizeGeminiLoginUrl('https://accounts.google.com/o/oauth2/v2/auth?client_id=x).'), 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x');
  assert.equal(sanitizeGeminiLoginUrl('https://evil.example/o/oauth2/v2/auth'), '');
  assert.equal(sanitizeGeminiLoginUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeGeminiLoginUrl('https://user:pass@accounts.google.com/'), '');

  const gAuth = parseGeminiOAuthInput('https://accounts.google.com/o/oauth2/v2/auth?scope=openid\n');
  assert.equal(gAuth.ok, true);
  assert.equal(gAuth.kind, 'authUrl');

  const gCb = parseGeminiOAuthInput('http://localhost:45123/oauth2callback?code=4%2F0AbCdEfGh&state=xyz');
  assert.equal(gCb.ok, true);
  assert.equal(gCb.kind, 'callbackCode');
  assert.equal(gCb.value, '4/0AbCdEfGh');

  const gLoopback = parseGeminiOAuthInput('http://127.0.0.1:8080/cb?code=rawcode123');
  assert.equal(gLoopback.ok, true);
  assert.equal(gLoopback.kind, 'callbackCode');
  assert.equal(gLoopback.value, 'rawcode123');

  const gErr = parseGeminiOAuthInput('http://localhost:45123/oauth2callback?error=access_denied');
  assert.equal(gErr.ok, false);
  assert.equal(gErr.kind, 'callbackError');
  assert.equal(gErr.nonDestructive, true);

  const gBadHost = parseGeminiOAuthInput('https://evil.example/callback?code=abc');
  assert.equal(gBadHost.ok, false);
  assert.equal(gBadHost.nonDestructive, true);

  const gBadScheme = parseGeminiOAuthInput('javascript:alert(1)');
  assert.equal(gBadScheme.ok, false);
  assert.equal(gBadScheme.nonDestructive, true);

  const gRawCode = parseGeminiOAuthInput('  4/0TestCode_999 \r\n');
  assert.equal(gRawCode.ok, true);
  assert.equal(gRawCode.kind, 'code');
  assert.equal(gRawCode.value, '4/0TestCode_999');

  const gSpace = parseGeminiOAuthInput('bad code with space');
  assert.equal(gSpace.ok, false);
  assert.equal(gSpace.nonDestructive, true);

  // gh PAT
  assert.equal(validateGhPatInput('').ok, false);
  assert.equal(validateGhPatInput('too-short').ok, false);
  assert.equal(validateGhPatInput('a'.repeat(256)).ok, false);
  assert.equal(validateGhPatInput('github_pat_1234567890 bad').ok, false);
  assert.equal(validateGhPatInput('github_pat_1234567890\n').ok, true);
  assert.equal(validateGhPatInput('github_pat_1234567890\ninjected').ok, false);

  // OpenCode provider classification
  assert.equal(classifyOpenCodeProviderMode('openai'), 'device');
  assert.equal(classifyOpenCodeProviderMode('github-copilot'), 'device');
  assert.equal(classifyOpenCodeProviderMode('anthropic'), 'paste-code');
  assert.equal(classifyOpenCodeProviderMode('google'), 'paste-code');
  assert.equal(classifyOpenCodeProviderMode('openrouter'), 'paste-code');
  assert.equal(classifyOpenCodeProviderMode('custom'), 'auto');

  // Managed accounts helpers
  assert.equal(isManagedAccountAgent('claude'), true);
  assert.equal(isManagedAccountAgent('codex'), true);
  assert.equal(isManagedAccountAgent('opencode'), true);
  assert.equal(isManagedAccountAgent('gemini'), false);

  assert.equal(isValidManagedAccountId('opencode', 'not-a-uuid'), false);
  assert.equal(isValidManagedAccountId('opencode', SAMPLE_UUID), true);
  assert.equal(isValidManagedAccountId('claude', 'acc-1'), true);
  assert.equal(isValidManagedAccountId('claude', 'bad\nid'), false);

  assert.equal(validateHostAccountSignInCode('').nonDestructive, true);
  assert.equal(validateHostAccountSignInCode('abc def').ok, false);
  assert.equal(validateHostAccountSignInCode('  valid-code-123\n').code, 'valid-code-123');

  const claudeSnap = sanitizeManagedAccountsSnapshot('claude', {
    activeAccountId: 'c1',
    accounts: [{
      id: 'c1',
      email: 'alice@example.com',
      displayName: 'Alice Work',
      authMethod: 'subscription-oauth',
      organizationName: 'Acme',
      managedAuthPath: '/secret/path/.claude',
      home: '/secret/home',
      claudeUser: { id: 'u-secret', organizationUuid: 'o-secret' },
      needsSignIn: true,
    }],
  });
  assert.equal(claudeSnap.activeAccountId, 'c1');
  assert.equal(claudeSnap.accounts[0].email, 'alice@example.com');
  assert.equal('managedAuthPath' in claudeSnap.accounts[0], false);
  assert.equal('home' in claudeSnap.accounts[0], false);
  assert.equal('claudeUser' in claudeSnap.accounts[0], false);

  const codexSnap = sanitizeManagedAccountsSnapshot('codex', {
    activeAccountId: null,
    systemDefault: { hasAuth: true, authKind: 'oauth', email: 'def@example.com', providerAccountId: 'secret-pid', workspaceLabel: 'Personal' },
    accounts: [{
      id: 'x1',
      email: 'bob@example.com',
      managedHomePath: '/secret/codex',
      chatgptUser: { id: 'secret' },
    }],
  });
  assert.equal('managedHomePath' in codexSnap.accounts[0], false);
  assert.equal('chatgptUser' in codexSnap.accounts[0], false);
  assert.equal(codexSnap.systemDefault.authKind, 'oauth');
  assert.equal('providerAccountId' in codexSnap.systemDefault, false);

  const badPrompt = sanitizeHostSignInStatus({
    flowId: 'f1',
    provider: 'claude',
    revision: 2,
    phase: 'waiting',
    prompt: { url: 'https://evil.example/oauth', userCode: null, needsCode: true },
  });
  assert.equal(badPrompt.prompt.url, '');
  const okPrompt = sanitizeHostSignInStatus({
    flowId: 'f1',
    provider: 'claude',
    revision: 2,
    phase: 'waiting',
    prompt: { url: 'https://claude.ai/oauth/authorize?code=1', userCode: null, needsCode: true },
  });
  assert.equal(okPrompt.prompt.url, 'https://claude.ai/oauth/authorize?code=1');
  assert.match(mapHostSignInError('ownerSilent', ''), /会话已断开/);
  assert.match(mapHostSignInError('', 'Another account sign-in is already running'), /另一个账号登录/);
});

test('Phase 3 E2E: gh PAT stdin/redaction, Gemini helper status, OpenCode standalone probe, Claude/Codex managed RPC lifecycle & security', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fn-orca-p3-'));
  const sock = path.join(root, 'console.sock');
  const appdest = path.join(root, 'appdest');
  const pkgvar = path.join(root, 'pkgvar');
  const profileDir = path.join(pkgvar, 'orca-profile');
  const homeDir = path.join(pkgvar, 'home');
  const managedDir = path.join(pkgvar, 'managed-agents');
  const binDir = path.join(pkgvar, 'bin');
  const ghLog = path.join(root, 'gh.jsonl');
  fs.mkdirSync(appdest, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(managedDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  // Fake gh binary that logs argv + stdin to gh.jsonl and tests token redaction on failure.
  const fakeGh = path.join(binDir, 'gh');
  fs.writeFileSync(fakeGh, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdin += c; });
process.stdin.on('end', () => {
  fs.appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify({ args, stdin }) + '\\n');
  if (args[0] === 'auth' && args[1] === 'login' && args.includes('--with-token')) {
    const tok = stdin.trim();
    if (tok.includes('fail_echo')) {
      process.stderr.write('error authenticating with token ' + tok + '\\n');
      process.exit(1);
    }
    fs.writeFileSync(${JSON.stringify(path.join(root, 'gh-authed'))}, '1');
    process.exit(0);
  }
  if (args[0] === 'auth' && args[1] === 'status') {
    const authed = fs.existsSync(${JSON.stringify(path.join(root, 'gh-authed'))});
    if (authed) {
      process.stdout.write(JSON.stringify({ hosts: { 'github.com': [{ active: true, state: 'success', login: 'octocat', scopes: 'repo' }] } }));
      process.exit(0);
    }
    process.stdout.write(JSON.stringify({ hosts: { 'github.com': [] } }));
    process.exit(1);
  }
  process.exit(0);
});
`, { mode: 0o755 });

  // Fake managed opencode binary (toggled via flag file between v1 and v2 --standalone).
  const ocDir = path.join(managedDir, 'opencode', 'bin');
  fs.mkdirSync(ocDir, { recursive: true });
  const fakeOc = path.join(ocDir, 'opencode');
  const ocV2Flag = path.join(root, 'oc-v2');
  fs.writeFileSync(fakeOc, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const v2 = fs.existsSync(${JSON.stringify(ocV2Flag)});
if (args[0] === '--version') {
  console.log(v2 ? '2.0.1' : '1.19.6');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'login' && args[2] === '--help') {
  console.log(v2 ? 'Options:\\n  --standalone  Run standalone login' : 'Options:\\n  -p, --provider  provider');
  process.exit(0);
}
process.exit(0);
`, { mode: 0o755 });

  let capabilities = ['accounts.host-sign-in.v1', 'accounts.usage-credentials.v1'];
  const rpcCalls = [];
  let waitCount = 0;
  let hostPhase = 'waiting';
  let claudeAccounts = [{
    id: 'claude-1',
    email: 'alice@example.com',
    displayName: 'Alice',
    authMethod: 'subscription-oauth',
    organizationName: 'Acme',
    managedAuthPath: '/never/expose/this',
    home: '/never/expose/home',
    claudeUser: { id: 'secret-uid', organizationUuid: 'secret-org' },
  }];
  let codexAccounts = [{
    id: 'codex-1',
    email: 'bob@example.com',
    managedHomePath: '/never/expose/codex',
  }];
  let ocAccounts = [{ id: SAMPLE_UUID, label: 'work', integrations: ['openai'], createdAt: 1700000000000 }];
  let activeClaude = 'claude-1';
  let activeCodex = null;
  let activeOc = SAMPLE_UUID;

  const mock = await createMockOrcadSocket(profileDir, async (method, params, { connId }) => {
    rpcCalls.push({ method, params, connId });
    if (method === 'status.get') return { appVersion: '1.4.327', capabilities };
    if (method === 'accounts.list') {
      return {
        claude: { activeAccountId: activeClaude, accounts: claudeAccounts },
        codex: {
          activeAccountId: activeCodex,
          accounts: codexAccounts,
          systemDefault: { hasAuth: true, authKind: 'oauth', email: 'sys@example.com', providerAccountId: 'secret-pid' },
        },
      };
    }
    if (method === 'accounts.listData') {
      return { opencode: { activeAccountId: activeOc, accounts: ocAccounts } };
    }
    if (method === 'accounts.selectClaude') { activeClaude = params.accountId; return {}; }
    if (method === 'accounts.selectCodex') { activeCodex = params.accountId; return {}; }
    if (method === 'accounts.selectData') { activeOc = params.accountId; return {}; }
    if (method === 'accounts.removeClaude') { claudeAccounts = claudeAccounts.filter((a) => a.id !== params.accountId); return {}; }
    if (method === 'accounts.removeCodex') { codexAccounts = codexAccounts.filter((a) => a.id !== params.accountId); return {}; }
    if (method === 'accounts.removeData') { ocAccounts = ocAccounts.filter((a) => a.id !== params.accountId); return {}; }
    if (method === 'accounts.hostSignInStart') {
      hostPhase = 'waiting';
      waitCount = 0;
      const isCodex = params.provider === 'codex';
      return {
        flowId: `flow-${params.provider}-1`,
        provider: params.provider,
        revision: 1,
        phase: 'waiting',
        prompt: {
          url: isCodex ? 'https://auth.openai.com/codex/device' : 'https://claude.ai/oauth/authorize?s=1',
          userCode: isCodex ? 'ABCD-1234' : null,
          needsCode: !isCodex,
        },
      };
    }
    if (method === 'accounts.hostSignInWait') {
      waitCount += 1;
      if (waitCount === 1 && hostPhase === 'verifying') {
        hostPhase = 'signedIn';
        return { flowId: params.flowId, provider: params.flowId.includes('codex') ? 'codex' : 'claude', revision: 4, phase: 'signedIn' };
      }
      await new Promise((r) => setTimeout(r, 80));
      return { flowId: params.flowId, provider: params.flowId.includes('codex') ? 'codex' : 'claude', revision: hostPhase === 'signedIn' ? 4 : 2, phase: hostPhase };
    }
    if (method === 'accounts.hostSignInSubmitCode') {
      hostPhase = 'signedIn';
      return { flowId: params.flowId, provider: 'claude', revision: 3, phase: 'verifying' };
    }
    if (method === 'accounts.hostSignInCancel') {
      hostPhase = 'cancelled';
      return { flowId: params.flowId, provider: params.flowId.includes('codex') ? 'codex' : 'claude', revision: 9, phase: 'cancelled' };
    }
    throw Object.assign(new Error(`unknown ${method}`), { code: 'not_found' });
  });

  const child = spawn(process.execPath, [serverScript], {
    env: {
      PATH: `${binDir}:${process.env.PATH || ''}`,
      TRIM_PKGVAR: pkgvar,
      TRIM_APPDEST: appdest,
      CONSOLE_SOCK: sock,
      CONSOLE_PORT: '19861',
      ORCA_PORT: '19862',
      ORCA_NO_AUTOSTART: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const admin = { 'X-Trim-IsAdmin': 'true', 'X-Orca-Console': '1' };
  try {
    await waitForSocket(sock);

    // 1. Auth & CSRF checks
    const unauth = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/managed-accounts?agent=claude');
    assert.equal(unauth.status, 403);
    const badCsrf = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/gh/login/token', {
      headers: { 'X-Trim-IsAdmin': 'true', 'Sec-Fetch-Site': 'cross-site' },
      body: { token: 'github_pat_1234567890abcdef' },
    });
    assert.equal(badCsrf.status, 403);

    // 2. gh PAT validation, stdin-only passing, stderr token redaction
    const patEmpty = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/gh/login/token', { headers: admin, body: { token: '' } });
    assert.equal(patEmpty.status, 400);
    const patBad = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/gh/login/token', { headers: admin, body: { token: 'short' } });
    assert.equal(patBad.status, 400);

    const leakTok = 'github_pat_fail_echo_SECRET_XYZ_987654';
    const patFail = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/gh/login/token', { headers: admin, body: { token: leakTok } });
    assert.equal(patFail.status, 400);
    assert.equal(patFail.text.includes(leakTok), false, 'PAT must be scrubbed from error response');
    assert.match(patFail.json.msg, /REDACTED_PAT|REDACTED/);

    const goodTok = 'github_pat_valid_TOKEN_ABC_1234567890';
    const patOk = await reqUnix(sock, 'POST', '/app/orca-console/api/orca/gh/login/token', { headers: admin, body: { token: goodTok } });
    assert.equal(patOk.status, 200);
    assert.equal(patOk.json.ok, true);
    assert.equal(patOk.json.status.signedIn, true);
    assert.equal(patOk.json.status.login, 'octocat');
    const ghEntries = fs.readFileSync(ghLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const loginCall = ghEntries.find((e) => e.args.includes('--with-token') && e.stdin.includes(goodTok));
    assert.ok(loginCall, 'gh login must pass PAT via stdin');
    assert.equal(loginCall.args.some((a) => a.includes(goodTok)), false, 'PAT must never appear in argv');

    // 3. Gemini auth status (never reads secret contents)
    const gem0 = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/gemini/auth-status', { headers: admin });
    assert.equal(gem0.status, 200);
    assert.equal(gem0.json.hasOAuthCreds, false);
    assert.equal(gem0.json.headlessSupported, false);
    const gemDir = path.join(homeDir, '.gemini');
    fs.mkdirSync(gemDir, { recursive: true });
    fs.writeFileSync(path.join(gemDir, 'oauth_creds.json'), JSON.stringify({ access_token: 'SUPER_SECRET_GEMINI' }));
    const gem1 = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/gemini/auth-status', { headers: admin });
    assert.equal(gem1.status, 200);
    assert.equal(gem1.json.hasOAuthCreds, true);
    assert.equal(gem1.text.includes('SUPER_SECRET_GEMINI'), false);

    // 4. OpenCode managed accounts + standalone detection
    const ocRes1 = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/managed-accounts?agent=opencode', { headers: admin });
    assert.equal(ocRes1.status, 200);
    assert.equal(ocRes1.json.rpcAvailable, true);
    assert.equal(ocRes1.json.accounts.length, 1);
    assert.equal(ocRes1.json.accounts[0].label, 'work');
    assert.equal(ocRes1.json.opencodeStandalone, false);
    const ocSelBad = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/managed-accounts/select', { headers: admin, body: { agent: 'opencode', accountId: 'not-uuid' } });
    assert.equal(ocSelBad.status, 400);
    const ocSelOk = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/managed-accounts/select', { headers: admin, body: { agent: 'opencode', accountId: null } });
    assert.equal(ocSelOk.status, 200);
    assert.equal(activeOc, null);
    const ocRm = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/managed-accounts/remove', { headers: admin, body: { agent: 'opencode', accountId: SAMPLE_UUID } });
    assert.equal(ocRm.status, 200);
    assert.equal(ocAccounts.length, 0);

    // 5. Claude & Codex managed accounts (sanitized + full hostSignIn lifecycle)
    const cList = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/managed-accounts?agent=claude', { headers: admin });
    assert.equal(cList.status, 200);
    assert.equal(cList.json.hostSignInSupported, true);
    assert.equal(cList.json.accounts[0].email, 'alice@example.com');
    assert.equal(cList.text.includes('/never/expose/this'), false);
    assert.equal(cList.text.includes('secret-uid'), false);

    const xList = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/managed-accounts?agent=codex', { headers: admin });
    assert.equal(xList.status, 200);
    assert.equal(xList.json.systemDefault.email, 'sys@example.com');
    assert.equal(xList.text.includes('secret-pid'), false);
    assert.equal(xList.text.includes('/never/expose/codex'), false);

    // Start Claude host sign-in
    const cStart = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/managed-accounts/signin/start', { headers: admin, body: { agent: 'claude' } });
    assert.equal(cStart.status, 200);
    assert.equal(cStart.json.signIn.prompt.needsCode, true);
    assert.equal(cStart.json.signIn.prompt.url, 'https://claude.ai/oauth/authorize?s=1');

    // Wrong code is non-destructive and does not kill active flow
    const badCode = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/managed-accounts/signin/code', { headers: admin, body: { agent: 'claude', code: 'bad code\nwith space' } });
    assert.equal(badCode.status, 400);
    assert.equal(badCode.json.nonDestructive, true);
    assert.equal(badCode.json.signIn.flowId, 'flow-claude-1');

    // Valid code submits and settles
    const okCode = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/managed-accounts/signin/code', { headers: admin, body: { agent: 'claude', code: 'good-auth-code-123' } });
    assert.equal(okCode.status, 200);
    assert.equal(okCode.json.ok, true);

    // Start Codex device sign-in and cancel
    const xStart = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/managed-accounts/signin/start', { headers: admin, body: { agent: 'codex' } });
    assert.equal(xStart.status, 200);
    assert.equal(xStart.json.signIn.prompt.userCode, 'ABCD-1234');
    const xCancel = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/managed-accounts/signin/cancel', { headers: admin, body: { agent: 'codex' } });
    assert.equal(xCancel.status, 200);
    assert.equal(xCancel.json.signIn.phase, 'cancelled');

    // Select & remove Claude
    const cSel = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/managed-accounts/select', { headers: admin, body: { agent: 'claude', accountId: null } });
    assert.equal(cSel.status, 200);
    assert.equal(activeClaude, null);
    const cRm = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/managed-accounts/remove', { headers: admin, body: { agent: 'claude', accountId: 'claude-1' } });
    assert.equal(cRm.status, 200);
    assert.equal(claudeAccounts.length, 0);

    // Verify single persistent Unix socket connection identity across all RPC calls
    assert.equal(mock.getConnectionCount(), 1, 'all RPC calls must reuse one persistent Unix socket connection');

    // 6. Graceful degradation when capability absent
    capabilities = [];
    await new Promise((r) => setTimeout(r, 20));
    const capFail = await reqUnix(sock, 'POST', '/app/orca-console/api/agents/managed-accounts/signin/start', { headers: admin, body: { agent: 'claude' } });
    assert.equal(capFail.status, 400);
    assert.match(capFail.json.msg, /accounts\.host-sign-in\.v1/);

    // 7. Graceful degradation when orca-runtime.json is removed
    fs.unlinkSync(path.join(profileDir, 'orca-runtime.json'));
    const noRpc = await reqUnix(sock, 'GET', '/app/orca-console/api/agents/managed-accounts?agent=claude', { headers: admin });
    assert.equal(noRpc.status, 200);
    assert.equal(noRpc.json.rpcAvailable, false);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
    await mock.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
