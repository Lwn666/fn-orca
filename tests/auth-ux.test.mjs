import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  ORCA_CLOUD_LOGIN_HOSTS,
  GH_LOGIN_HOSTS,
  sanitizeHttpsOrigin,
  configuredOrcaCloudLoginOrigins,
  sanitizeOfficialLoginUrl,
  parseOrcaCloudLoginPromptOutput,
  parseGhDevicePromptOutput,
} from '../app/console/lib/native-auth.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const authUxSource = fs.readFileSync(path.resolve(__dirname, '..', 'app', 'console', 'public', 'auth-ux.js'), 'utf8');

function loadAuthUx(overrides = {}) {
  const storageCalls = [];
  const forbiddenStorage = {
    getItem: (k) => { storageCalls.push(['get', k]); return null; },
    setItem: (k, v) => { storageCalls.push(['set', k, v]); },
    removeItem: (k) => { storageCalls.push(['remove', k]); },
  };
  const ctx = vm.createContext({
    URL,
    Date,
    Math,
    String,
    Number,
    Boolean,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    Promise,
    Error,
    setInterval,
    clearInterval,
    localStorage: forbiddenStorage,
    sessionStorage: forbiddenStorage,
    ...overrides,
  });
  ctx.globalThis = ctx;
  ctx.window = overrides.window || ctx;
  vm.runInContext(authUxSource, ctx);
  return { ux: ctx.OrcaAuthUx, ctx, storageCalls };
}

test('backend native-auth sanitizers enforce HTTPS, no userinfo, port 443, and strict Orca Cloud/gh whitelists', () => {
  assert.deepEqual(ORCA_CLOUD_LOGIN_HOSTS, ['login.onorca.dev']);
  assert.deepEqual(GH_LOGIN_HOSTS, ['github.com']);

  assert.equal(sanitizeHttpsOrigin('https://auth.example.com/v1/authorize?x=1).'), 'https://auth.example.com');
  assert.equal(sanitizeHttpsOrigin('https://auth.example.com:443/path'), 'https://auth.example.com');
  assert.equal(sanitizeHttpsOrigin('http://auth.example.com'), '');
  assert.equal(sanitizeHttpsOrigin('https://user:pass@auth.example.com'), '');
  assert.equal(sanitizeHttpsOrigin('https://auth.example.com:8443'), '');
  assert.equal(sanitizeHttpsOrigin('javascript:alert(1)'), '');

  assert.deepEqual(
    configuredOrcaCloudLoginOrigins({
      ORCA_CLOUD_AUTHORIZE_URL: 'https://sso.internal.example/v1/authorize',
      ORCA_CLOUD_AUTH_URL: 'https://sso.internal.example/',
      ORCA_CLOUD_API_URL: 'http://insecure.example/',
    }),
    ['https://sso.internal.example'],
  );

  // Strip trailing punctuation and allow backend-configured exact origin only
  assert.equal(
    sanitizeOfficialLoginUrl('https://login.onorca.dev/device/verify).', ORCA_CLOUD_LOGIN_HOSTS),
    'https://login.onorca.dev/device/verify',
  );
  assert.equal(
    sanitizeOfficialLoginUrl('https://sso.internal.example/approve?x=1', ORCA_CLOUD_LOGIN_HOSTS, ['https://sso.internal.example']),
    'https://sso.internal.example/approve?x=1',
  );
  assert.equal(
    sanitizeOfficialLoginUrl('https://evil.example/approve', ORCA_CLOUD_LOGIN_HOSTS, ['https://sso.internal.example']),
    '',
  );
  assert.equal(
    sanitizeOfficialLoginUrl('https://login.onorca.dev.evil.example/approve', ORCA_CLOUD_LOGIN_HOSTS),
    '',
  );

  const orcaPrompt = parseOrcaCloudLoginPromptOutput(
    '\x1b[32mOpen https://login.onorca.dev/device?a=1).\x1b[0m\nCheck code: ABCD-EF12\n',
  );
  assert.equal(orcaPrompt.url, 'https://login.onorca.dev/device?a=1');
  assert.equal(orcaPrompt.code, 'ABCD-EF12');

  const orcaEvil = parseOrcaCloudLoginPromptOutput('Open https://evil.example/device\ncode: ERROR-1234');
  assert.equal(orcaEvil.url, '');
  assert.equal(orcaEvil.code, '');

  const ghPrompt = parseGhDevicePromptOutput(
    'First copy your one-time code: 1234-ABCD\nPress Enter to open https://github.com/login/device).',
  );
  assert.equal(ghPrompt.url, 'https://github.com/login/device');
  assert.equal(ghPrompt.code, '1234-ABCD');
});

test('OrcaAuthUx sanitizeAuthUrl blocks unsafe protocols, userinfo, non-443 ports, and lookalike hosts', () => {
  const { ux } = loadAuthUx();
  assert.equal(ux.sanitizeAuthUrl('https://login.onorca.dev/x?y=1).', { allowedHosts: ux.AUTH_LOGIN_HOSTS.orca }), 'https://login.onorca.dev/x?y=1');
  assert.equal(ux.sanitizeAuthUrl('https://custom.orca.example/login', { allowedHosts: ux.AUTH_LOGIN_HOSTS.orca, allowedOrigins: ['https://custom.orca.example'] }), 'https://custom.orca.example/login');
  assert.equal(ux.sanitizeAuthUrl('https://evil.example/login', { allowedHosts: ux.AUTH_LOGIN_HOSTS.orca, allowedOrigins: ['https://custom.orca.example'] }), '');
  assert.equal(ux.sanitizeAuthUrl('https://github.com.evil.example/login/device', { allowedHosts: ux.AUTH_LOGIN_HOSTS.gh }), '');
  assert.equal(ux.sanitizeAuthUrl('https://user@github.com/login/device', { allowedHosts: ux.AUTH_LOGIN_HOSTS.gh }), '');
  assert.equal(ux.sanitizeAuthUrl('https://github.com:8443/login/device', { allowedHosts: ux.AUTH_LOGIN_HOSTS.gh }), '');
  assert.equal(ux.sanitizeAuthUrl('http://github.com/login/device', { allowedHosts: ux.AUTH_LOGIN_HOSTS.gh }), '');
  assert.equal(ux.sanitizeAuthUrl('javascript:alert(1)', { allowedHosts: ux.AUTH_LOGIN_HOSTS.gh }), '');
  assert.equal(ux.sanitizeAuthUrl('data:text/html,<script>alert(1)</script>'), '');
  // Subdomain wildcard syntax with leading dot enforces label boundary
  assert.equal(ux.sanitizeAuthUrl('https://auth.example.com/a', { allowedHosts: ['.example.com'] }), 'https://auth.example.com/a');
  assert.equal(ux.sanitizeAuthUrl('https://notexample.com/a', { allowedHosts: ['.example.com'] }), '');
});

test('OrcaAuthUx openAuthUrl prefers TrimApp openURL in fnOS WebView and falls back safely on desktop', async () => {
  const { ux } = loadAuthUx();
  const opened = [];
  const winOpened = [];
  const appRes = await ux.openAuthUrl('https://accounts.google.com/o/oauth2/v2/auth?state=s', {
    provider: 'google',
    getSdk: async () => ({ isWeb: false, openURL: async (u) => { opened.push(u); } }),
    win: { open: (u, t, f) => { winOpened.push([u, t, f]); return {}; } },
  });
  assert.equal(appRes.ok, true);
  assert.equal(appRes.method, 'system-browser');
  assert.deepEqual(opened, ['https://accounts.google.com/o/oauth2/v2/auth?state=s']);
  assert.deepEqual(winOpened, []);

  // Desktop/standalone web uses window.open with noopener,noreferrer
  const webRes = await ux.openAuthUrl('https://github.com/login/device', {
    provider: 'gh',
    getSdk: async () => ({ isWeb: true, openURL: async () => { throw new Error('must not be called'); } }),
    win: { open: (u, t, f) => { winOpened.push([u, t, f]); return {}; } },
  });
  assert.equal(webRes.ok, true);
  assert.equal(webRes.method, 'window-open');
  assert.deepEqual(winOpened, [['https://github.com/login/device', '_blank', 'noopener,noreferrer']]);

  // Popup blocked returns friendly copy hint
  const blockedPopup = await ux.openAuthUrl('https://github.com/login/device', {
    provider: 'gh',
    win: { open: () => null },
  });
  assert.equal(blockedPopup.ok, false);
  assert.equal(blockedPopup.method, 'popup-blocked');
  assert.match(blockedPopup.msg, /复制链接/);

  // Malicious URL never reaches sdk.openURL or window.open
  let touched = false;
  const evil = await ux.openAuthUrl('https://evil.example/phish', {
    provider: 'orca',
    getSdk: async () => ({ isWeb: false, openURL: async () => { touched = true; } }),
    win: { open: () => { touched = true; return {}; } },
  });
  assert.equal(evil.ok, false);
  assert.equal(evil.method, 'blocked');
  assert.equal(touched, false);
});

test('OrcaAuthUx copyAuthText and readClipboardText handle HTTP non-secure context fallbacks', async () => {
  const { ux } = loadAuthUx();

  // 1) Modern Clipboard API succeeds
  let wrote = '';
  const okClip = await ux.copyAuthText('CODE-1234', {
    nav: { clipboard: { writeText: async (v) => { wrote = v; } } },
  });
  assert.deepEqual({ ...okClip }, { ok: true, method: 'clipboard' });
  assert.equal(wrote, 'CODE-1234');

  // 2) Non-HTTPS context (no navigator.clipboard) falls back to execCommand('copy')
  let copiedVal = '';
  let removed = false;
  const okFallback = await ux.copyAuthText('HTTP-FALLBACK', {
    nav: {},
    doc: {
      body: { appendChild: (el) => { copiedVal = el.value; } },
      createElement: () => ({ style: {}, setAttribute() {}, select() {}, setSelectionRange() {}, remove() { removed = true; } }),
      execCommand: (cmd) => cmd === 'copy',
    },
  });
  assert.deepEqual({ ...okFallback }, { ok: true, method: 'execCommand' });
  assert.equal(copiedVal, 'HTTP-FALLBACK');
  assert.equal(removed, true);

  // 3) Clipboard readText unsupported on HTTP returns friendly hint
  const readUnsupported = await ux.readClipboardText({ nav: {} });
  assert.equal(readUnsupported.ok, false);
  assert.equal(readUnsupported.method, 'unsupported');
  assert.match(readUnsupported.msg, /HTTP/);

  const readDenied = await ux.readClipboardText({
    nav: { clipboard: { readText: async () => { throw new Error('denied'); } } },
  });
  assert.equal(readDenied.ok, false);
  assert.equal(readDenied.method, 'denied');
});

test('OrcaAuthUx cleanPasteCode trims, extracts code/t params, preserves # in Claude codes, and stays non-destructive', () => {
  const { ux } = loadAuthUx();
  assert.deepEqual(
    { ...ux.cleanPasteCode('  abc123#state456\r\n ') },
    { ok: true, value: 'abc123#state456', extracted: false, param: '', nonDestructive: false, msg: '' },
  );
  assert.deepEqual(
    { ...ux.cleanPasteCode('https://claude.ai/oauth/callback?code=AUTH_CODE_99&state=s1') },
    { ok: true, value: 'AUTH_CODE_99', extracted: true, param: 'code', nonDestructive: false, msg: '' },
  );
  assert.deepEqual(
    { ...ux.cleanPasteCode('orca://linear/link?t=CONNECT_RESULT_77') },
    { ok: true, value: 'CONNECT_RESULT_77', extracted: true, param: 't', nonDestructive: false, msg: '' },
  );

  const empty = ux.cleanPasteCode('   \n  ');
  assert.equal(empty.ok, false);
  assert.equal(empty.nonDestructive, true);

  const dup = ux.cleanPasteCode('https://example.com/?code=a&code=b');
  assert.equal(dup.ok, false);
  assert.equal(dup.nonDestructive, true);

  const ctrl = ux.cleanPasteCode('abc\x00def');
  assert.equal(ctrl.ok, false);
  assert.equal(ctrl.nonDestructive, true);

  const huge = ux.cleanPasteCode('a'.repeat(5000));
  assert.equal(huge.ok, false);
  assert.equal(huge.nonDestructive, true);
});

test('OrcaAuthUx validatePasteCallbackUrl validates locally without fetching and rejects bad callbacks non-destructively', () => {
  let fetchCalled = false;
  const { ux } = loadAuthUx({
    fetch: () => { fetchCalled = true; throw new Error('must never fetch pasted url'); },
  });
  const expected = { expectedRedirectUri: 'http://127.0.0.1:45678/google/callback', expectedState: 'state-xyz' };

  const valid = ux.validatePasteCallbackUrl('  http://127.0.0.1:45678/google/callback?code=G_CODE&state=state-xyz\n', expected);
  assert.equal(valid.ok, true);
  assert.equal(valid.code, 'G_CODE');
  assert.equal(valid.query, '?code=G_CODE&state=state-xyz');

  // Wrong host/port/path/state/duplicate/hash all return nonDestructive: true
  for (const bad of [
    'http://127.0.0.1:99999/google/callback?code=G_CODE&state=state-xyz',
    'http://evil.example:45678/google/callback?code=G_CODE&state=state-xyz',
    'http://127.0.0.1:45678/other?code=G_CODE&state=state-xyz',
    'http://127.0.0.1:45678/google/callback?code=G_CODE&state=wrong',
    'http://127.0.0.1:45678/google/callback?code=a&code=b&state=state-xyz',
    'http://127.0.0.1:45678/google/callback?code=G_CODE&state=state-xyz#frag',
    'http://127.0.0.1:45678/google/callback?error=access_denied&code=G_CODE&state=state-xyz',
    'not a url',
  ]) {
    const res = ux.validatePasteCallbackUrl(bad, expected);
    assert.equal(res.ok, false, `expected reject for ${bad}`);
    assert.equal(res.nonDestructive, true, `expected nonDestructive for ${bad}`);
  }

  const denied = ux.validatePasteCallbackUrl('http://127.0.0.1:45678/google/callback?error=access_denied&state=state-xyz', expected);
  assert.equal(denied.ok, false);
  assert.equal(denied.kind, 'oauth-error');
  assert.equal(denied.nonDestructive, false);

  assert.equal(fetchCalled, false);
});

test('OrcaAuthUx createAuthPanelController handles countdown, non-destructive paste errors, visibilitychange refresh, and never uses browser storage', async () => {
  const listeners = new Map();
  let refreshed = 0;
  let submitted = [];
  let nowMs = 1_000_000;
  const timers = new Map();
  let nextTimerId = 1;
  const doc = {
    hidden: false,
    addEventListener: (ev, fn) => listeners.set(ev, fn),
    removeEventListener: (ev) => listeners.delete(ev),
  };
  const { ux, storageCalls } = loadAuthUx({
    document: doc,
    setInterval: (fn) => { const id = nextTimerId++; timers.set(id, fn); return id; },
    clearInterval: (id) => { timers.delete(id); },
  });

  const link = { href: '', hidden: true, attrs: new Map(), setAttribute(k, v) { this.attrs.set(k, v); }, removeAttribute(k) { this.attrs.delete(k); if (k === 'href') this.href = ''; } };
  const urlText = { textContent: '' };
  const countdown = { textContent: '', hidden: true };
  const message = { textContent: '', dataset: {} };

  const ctrl = ux.createAuthPanelController({
    mode: 'paste-url',
    doc,
    now: () => nowMs,
    setInterval: (fn) => { const id = nextTimerId++; timers.set(id, fn); return id; },
    clearInterval: (id) => { timers.delete(id); },
    allowedHosts: ux.AUTH_LOGIN_HOSTS.google,
    elements: { link, urlText, countdown, message },
    onSubmitUrl: async (res) => { submitted.push(res.code); },
    onRefresh: () => { refreshed++; },
  });

  ctrl.sync({
    running: true,
    url: 'https://accounts.google.com/o/oauth2/v2/auth?state=s1',
    expectedRedirectUri: 'http://127.0.0.1:45678/google/callback',
    expectedState: 's1',
    expiresAt: nowMs + 65_000,
  });
  assert.equal(link.hidden, false);
  assert.equal(link.attrs.get('rel'), 'noopener noreferrer');
  assert.match(countdown.textContent, /1 分 05 秒/);

  // Bad paste leaves active flow intact
  const bad = await ctrl.submitPaste('http://127.0.0.1:45678/google/callback?code=x&state=wrong');
  assert.equal(bad.ok, false);
  assert.equal(bad.nonDestructive, true);
  assert.equal(ctrl.getState().running, true);
  assert.deepEqual(submitted, []);

  // Good paste succeeds
  const good = await ctrl.submitPaste('http://127.0.0.1:45678/google/callback?code=GOOD&state=s1');
  assert.equal(good.ok, true);
  assert.deepEqual(submitted, ['GOOD']);

  // Returning to foreground triggers refresh while active
  doc.hidden = false;
  listeners.get('visibilitychange')();
  assert.equal(refreshed, 1);

  // Countdown transitions to expired and clears timer
  nowMs += 70_000;
  for (const fn of [...timers.values()]) fn();
  assert.match(countdown.textContent, /已过期/);
  assert.equal(timers.size, 0);

  ctrl.dispose();
  assert.equal(listeners.size, 0);
  assert.deepEqual(storageCalls, []);
});
