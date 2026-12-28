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
