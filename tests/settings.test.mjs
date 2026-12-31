import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-settings-test-'));
process.env.TRIM_PKGVAR = tmpDir;

const {
  atomicWrite,
  hashPassword,
  verifyPassword,
  verifyPasswordAsync,
  validatePassword,
  createSession,
  verifySession,
  revokeSession,
  revokeSessions,
  loadSessions,
  normalizeProxyUrl,
  normalizeUpdateMirror,
  normalizeNpmRegistry,
  validateNpmRegistryUrl,
  sanitizeRegistryForLog,
  createByteCap,
  loadSettings,
  CFG_FILE,
} = await import('../app/console/lib/settings.mjs');

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('atomicWrite enforces mode 0600 even when overwriting looser file', () => {
  const file = path.join(tmpDir, 'secret.json');
  fs.writeFileSync(file, 'old', { mode: 0o644 });
  fs.chmodSync(file, 0o644);
  atomicWrite(file, '{"ok":true}', 0o600);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"ok":true}');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('hashPassword, verifyPassword, and verifyPasswordAsync handle valid and invalid inputs', async () => {
  const hash = hashPassword('OrcaTest123');
  assert.equal(verifyPassword('OrcaTest123', hash), true);
  assert.equal(verifyPassword('wrongpass1', hash), false);
  assert.equal(verifyPassword(null, hash), false);
  assert.equal(verifyPassword('OrcaTest123', 'pbkdf2$0$aa$bb'), false);

  assert.equal(await verifyPasswordAsync('OrcaTest123', hash), true);
  assert.equal(await verifyPasswordAsync('wrongpass1', hash), false);
  assert.equal(await verifyPasswordAsync({}, hash), false);
  assert.equal(await verifyPasswordAsync('OrcaTest123', 'pbkdf2$99999999$aa$bb'), false);
});

test('validatePassword enforces length, characters, and control-char rules', () => {
  assert.ok(validatePassword('short1'));
  assert.ok(validatePassword('onlyletters'));
  assert.ok(validatePassword('12345678'));
  assert.ok(validatePassword('abc1234\n'));
  assert.equal(validatePassword('GoodPass1'), null);
});

test('revokeSession removes only the target session and createSession caps active count', () => {
  revokeSessions();
  const s1 = createSession(1);
  const s2 = createSession(1);
  assert.equal(verifySession(s1), true);
  assert.equal(verifySession(s2), true);

  assert.equal(revokeSession(s1), true);
  assert.equal(verifySession(s1), false);
  assert.equal(verifySession(s2), true);
  assert.equal(revokeSession('nonexistent'), false);

  for (let i = 0; i < 60; i++) createSession(1);
  assert.ok(Object.keys(loadSessions()).length <= 50);
  revokeSessions();
  assert.equal(Object.keys(loadSessions()).length, 0);
});

test('normalizeProxyUrl accepts http/https/socks and rejects invalid values', () => {
  assert.equal(normalizeProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(normalizeProxyUrl(null), '');
  assert.equal(normalizeProxyUrl(123), '');
  assert.equal(normalizeProxyUrl({}), '');
  assert.equal(normalizeProxyUrl('socks5://127.0.0.1:1080'), 'socks5://127.0.0.1:1080');
  assert.equal(normalizeProxyUrl('socks5h://user:pass@proxy.local:1080'), 'socks5h://user:pass@proxy.local:1080');
  assert.equal(normalizeProxyUrl(''), '');
  assert.equal(normalizeProxyUrl('ftp://127.0.0.1:21'), '');
  assert.equal(normalizeProxyUrl('not a url'), '');
  assert.equal(normalizeProxyUrl('http://127.0.0.1:7890\n'), 'http://127.0.0.1:7890');
  assert.equal(normalizeProxyUrl('http://127.0.0.1:7890/x\ny'), '');
  // Reject internal whitespace & control chars; normalize bare @, quotes, and backticks
  assert.equal(normalizeProxyUrl('http://alice:pa ss@proxy.local:8080'), '');
  assert.equal(normalizeProxyUrl('http://alice:pa\tss@proxy.local:8080'), '');
  assert.equal(normalizeProxyUrl('http://alice:pa\x00ss@proxy.local:8080'), '');
  assert.equal(normalizeProxyUrl('http://alice:pa\x1bss@proxy.local:8080'), '');
  assert.equal(normalizeProxyUrl('http://alice:pa\x7fss@proxy.local:8080'), '');
  assert.equal(normalizeProxyUrl('http://alice:pass@word@proxy.local:8080'), 'http://alice:pass%40word@proxy.local:8080');
  assert.equal(normalizeProxyUrl('http://alice:pa"ss@proxy.local:8080'), 'http://alice:pa%22ss@proxy.local:8080');
  assert.equal(normalizeProxyUrl('http://alice:pa`ss@proxy.local:8080'), 'http://alice:pa%60ss@proxy.local:8080');
  assert.equal(normalizeProxyUrl(`http://alice:${'"'.repeat(150)}@proxy.local:8080`), '');
});

test('normalizeUpdateMirror keeps only valid http/https prefixes', () => {
  assert.equal(normalizeUpdateMirror(''), '');
  assert.equal(normalizeUpdateMirror('https://gh-proxy.org'), 'https://gh-proxy.org/');
  assert.equal(normalizeUpdateMirror('https://a.example/, http://b.example/'), 'https://a.example/, http://b.example/');
  assert.equal(normalizeUpdateMirror('ftp://bad.example'), '');
});

test('normalizeNpmRegistry and validateNpmRegistryUrl enforce https-only rules and boundary checks', () => {
  assert.equal(normalizeNpmRegistry(''), '');
  assert.equal(normalizeNpmRegistry('https://registry.npmmirror.com'), 'https://registry.npmmirror.com/');
  assert.equal(normalizeNpmRegistry('https://mirrors.cloud.tencent.com/npm/'), 'https://mirrors.cloud.tencent.com/npm/');
  assert.equal(normalizeNpmRegistry('https://mirrors.huaweicloud.com/repository/npm/'), 'https://mirrors.huaweicloud.com/repository/npm/');
  assert.equal(normalizeNpmRegistry('https://private.example.com:8443/npm/'), 'https://private.example.com:8443/npm/');
  assert.equal(normalizeNpmRegistry('http://127.0.0.1:4873/'), '');
  assert.equal(normalizeNpmRegistry('http://registry.example.com/'), '');
  assert.equal(normalizeNpmRegistry('https://user:pass@registry.example.com/'), '');
  assert.equal(normalizeNpmRegistry('https://:@registry.example.com/'), '');
  assert.equal(normalizeNpmRegistry('https://@registry.example.com/'), '');
  assert.equal(normalizeNpmRegistry('https://registry.example.com/?token=abc'), '');
  assert.equal(normalizeNpmRegistry('https://registry.example.com/?'), '');
  assert.equal(normalizeNpmRegistry('https://registry.example.com/#frag'), '');
  assert.equal(normalizeNpmRegistry('https://registry.example.com/#'), '');
  assert.equal(normalizeNpmRegistry('ftp://registry.example.com/'), '');
  assert.equal(normalizeNpmRegistry('https://registry.example.com/ --evil'), '');
  assert.equal(normalizeNpmRegistry('https://registry.example.com/\x00'), '');
  assert.equal(normalizeNpmRegistry('https://registry.example.com/\x1f'), '');
  assert.equal(normalizeNpmRegistry('https://registry.example.com/\x7f'), '');

  // Leading/trailing control characters must be rejected before trim()
  for (const ctrlUrl of [
    '\nhttps://registry.npmmirror.com/',
    'https://registry.npmmirror.com/\n',
    'https://registry.npmmirror.com/\r\n',
    '\thttps://registry.npmmirror.com/',
    'https://registry.npmmirror.com/\t',
    '   \n   ',
  ]) {
    const res = validateNpmRegistryUrl(ctrlUrl);
    assert.equal(res.ok, false, `expected control char rejection for ${JSON.stringify(ctrlUrl)}`);
  }

  // sanitizeRegistryForLog handles malformed URLs with bare '@', '/', query/hash, and non-URL credentials without leaking secrets
  const sanitizedMalformed = sanitizeRegistryForLog('https://user:p@ss@bad host/npm/?token=secret123#frag');
  assert.ok(!sanitizedMalformed.includes('p@ss'));
  assert.ok(!sanitizedMalformed.includes('ss@'));
  assert.ok(!sanitizedMalformed.includes('secret123'));
  assert.ok(!sanitizedMalformed.includes('#frag'));
  assert.equal(sanitizedMalformed, 'https://[已脱敏]');

  const sanitizedSlashPw = sanitizeRegistryForLog('https://user:sec/pw@bad host/x');
  assert.ok(!sanitizedSlashPw.includes('sec'));
  assert.ok(!sanitizedSlashPw.includes('pw'));
  assert.equal(sanitizedSlashPw, 'https://[已脱敏]');

  const sanitizedMultiAtSlash = sanitizeRegistryForLog('https://user:userpass@ss/slash@bad host/npm/?token=abc');
  assert.ok(!sanitizedMultiAtSlash.includes('userpass'));
  assert.ok(!sanitizedMultiAtSlash.includes('slash'));
  assert.ok(!sanitizedMultiAtSlash.includes('abc'));
  assert.equal(sanitizedMultiAtSlash, 'https://[已脱敏]');

  const sanitizedQueryRet = sanitizeRegistryForLog('https://user:pass@ret?q=1');
  assert.ok(!sanitizedQueryRet.includes('pass'));
  assert.ok(!sanitizedQueryRet.includes('ret'));
  assert.equal(sanitizedQueryRet, 'https://[已脱敏]');

  const sanitizedHashRet = sanitizeRegistryForLog('https://user:pass@ret#h');
  assert.ok(!sanitizedHashRet.includes('pass'));
  assert.ok(!sanitizedHashRet.includes('ret'));
  assert.equal(sanitizedHashRet, 'https://[已脱敏]');

  const sanitizedNoScheme = sanitizeRegistryForLog('not a url user:pass@host');
  assert.ok(!sanitizedNoScheme.includes('pass'));
  assert.ok(!sanitizedNoScheme.includes('user'));
  assert.equal(sanitizedNoScheme, '[已脱敏]');

  const sanitizedQueryAt = sanitizeRegistryForLog('https://user:secretpw@badhost:99999?a=b@c#hash');
  assert.ok(!sanitizedQueryAt.includes('secretpw'));
  assert.ok(!sanitizedQueryAt.includes('a=b@c'));
  assert.equal(sanitizedQueryAt, 'https://[已脱敏]');

  const sanitizedBackslash = sanitizeRegistryForLog('https://user:sec\\pw@registry.example.com/');
  assert.ok(!sanitizedBackslash.includes('sec'));
  assert.ok(!sanitizedBackslash.includes('pw'));
  assert.equal(sanitizedBackslash, 'https://[已脱敏]');

  // Additional PR review samples: slash in password, @scope/pkg, missing //, no scheme, non-http(s)
  for (const [input, expected, forbidden] of [
    ['https://user:pa/ss@registry.example.com/', 'https://[已脱敏]', ['pa/ss', 'ss@']],
    ['https://user:pa/ss@word@badhost:99999/npm', 'https://[已脱敏]', ['pa/ss', 'word']],
    ['https://user:p/w@badhost/@scope/pkg', 'https://[已脱敏]', ['p/w', 'badhost']],
    ['https:user:secretpw@badhost:99999', '[已脱敏]', ['secretpw', 'badhost']],
    ['user:pass@bad host/npm', '[已脱敏]', ['pass', 'bad host']],
    ['ftp://example.com/npm/', '[已脱敏]', ['example.com']],
  ]) {
    const out = sanitizeRegistryForLog(input);
    assert.equal(out, expected, `unexpected sanitized output for ${input}: ${out}`);
    for (const f of forbidden) {
      assert.ok(!out.includes(f), `must not leak ${JSON.stringify(f)} for ${input}: ${out}`);
    }
  }

  // createByteCap: byte-exact cap, cross-chunk UTF-8 decoding, and over-limit drain
  const cap = createByteCap(10);
  const full = Buffer.from('ab中cd', 'utf8'); // 2 + 3 + 2 = 7 bytes
  cap.push(full.subarray(0, 3)); // splits '中' (E4 B8 AD) after E4
  cap.push(full.subarray(3));
  assert.equal(cap.text(), 'ab中cd');
  assert.equal(cap.bytes, 7);
  assert.equal(cap.truncated, false);
  cap.push(Buffer.from('1234567890', 'utf8'));
  assert.equal(cap.bytes, 10);
  assert.equal(cap.truncated, true);
  assert.equal(cap.text(), 'ab中cd123');

  // mergeDefaults cleans invalid proxy keys and non-object/array env from legacy settings.json
  fs.writeFileSync(CFG_FILE, JSON.stringify({
    env: {
      HTTPS_PROXY: 'ftp://invalid:21',
      http_proxy: 'http://alice:pa@ss@127.0.0.1:8080',
      CUSTOM_OK: '1',
    },
  }));
  try {
    const loaded = loadSettings();
    assert.equal(loaded.env.HTTPS_PROXY, undefined);
    assert.equal(loaded.env.http_proxy, 'http://alice:pa%40ss@127.0.0.1:8080');
    assert.equal(loaded.env.CUSTOM_OK, '1');
  } finally {
    fs.rmSync(CFG_FILE, { force: true });
  }
  fs.writeFileSync(CFG_FILE, JSON.stringify({ env: ['bad'] }));
  try {
    assert.deepEqual(loadSettings().env, {});
  } finally {
    fs.rmSync(CFG_FILE, { force: true });
  }

  // Length boundary: 300 ok, 301 rejected with accurate length message
  const prefix = 'https://r.example.com/';
  const len300 = prefix + 'a'.repeat(300 - prefix.length);
  const len301 = prefix + 'a'.repeat(301 - prefix.length);
  assert.equal(len300.length, 300);
  assert.equal(len301.length, 301);
  assert.equal(validateNpmRegistryUrl(len300).ok, true);
  const tooLong = validateNpmRegistryUrl(len301);
  assert.equal(tooLong.ok, false);
  assert.ok(tooLong.msg.includes('300'));

  // Non-string rejected accurately
  for (const bad of [123, {}, [], null, undefined]) {
    const res = validateNpmRegistryUrl(bad);
    assert.equal(res.ok, false);
    assert.ok(res.msg.includes('字符串'));
  }

  // Empty credentials and bare ?/# return specific errors
  assert.equal(validateNpmRegistryUrl('https://:@registry.example.com/').msg.includes('凭据'), true);
  assert.equal(validateNpmRegistryUrl('https://@registry.example.com/').msg.includes('凭据'), true);
  assert.equal(validateNpmRegistryUrl('https://registry.example.com/?').msg.includes('查询参数'), true);
  assert.equal(validateNpmRegistryUrl('https://registry.example.com/#').msg.includes('锚点'), true);

  // Legacy settings.json: keep valid https, clear plaintext http/invalid with warning (redacting credentials)
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    fs.writeFileSync(CFG_FILE, JSON.stringify({ npmRegistry: 'https://registry.npmmirror.com/' }));
    assert.equal(loadSettings().npmRegistry, 'https://registry.npmmirror.com/');
    assert.equal(warnings.length, 0);

    fs.writeFileSync(CFG_FILE, JSON.stringify({ npmRegistry: 'http://127.0.0.1:4873/' }));
    assert.equal(loadSettings().npmRegistry, '');
    assert.equal(warnings.length, 1);
    assert.ok(warnings[0].includes('http://127.0.0.1:4873/'));
    assert.ok(warnings[0].includes('官方默认源'));

    fs.writeFileSync(CFG_FILE, JSON.stringify({ npmRegistry: 'https://user:secretpw@registry.example.com/' }));
    assert.equal(loadSettings().npmRegistry, '');
    assert.equal(warnings.length, 2);
    assert.ok(!warnings[1].includes('secretpw'));
    assert.ok(warnings[1].includes('registry.example.com'));
  } finally {
    console.warn = origWarn;
    fs.rmSync(CFG_FILE, { force: true });
  }
});

test('atomicWrite completes byte-wise short writes and preserves snapshots on failure', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-short-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config');
  const snapshot = Buffer.from([255, 0, 128, 10]);
  const write = fs.writeSync;
  let failure = '';
  t.mock.method(fs, 'writeSync', (fd, buf, offset) => {
    if (failure && offset > 0) {
      if (failure === 'zero') return 0;
      throw new Error('disk full');
    }
    return write(fd, buf, offset, 1);
  });
  atomicWrite(file, '中🌊文');
  assert.equal(fs.readFileSync(file, 'utf8'), '中🌊文');
  atomicWrite(file, snapshot, 0o640);
  for (failure of ['zero', 'error']) {
    assert.throws(() => atomicWrite(file, 'next'), /进展|disk full/);
    assert.deepEqual(fs.readFileSync(file), snapshot);
    assert.equal(fs.statSync(file).mode & 0o777, 0o640);
    assert.deepEqual(fs.readdirSync(dir), ['config']);
  }
});
