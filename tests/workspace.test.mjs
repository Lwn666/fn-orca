import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { folders, changeRoot, checkDefault } from '../app/console/lib/workspace.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(os.tmpdir() + '/orca-root-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('authorized folders only, including Chinese, spaces and an unreadable folder', (t) => {
  const dir = fixture(t),
    root = dir + '/授权',
    target = root + '/中文 空格';
  fs.mkdirSync(target, { recursive: true });
  fs.symlinkSync(dir, root + '/escape');
  fs.mkdirSync(root + '2');
  fs.writeFileSync(root + '/private.txt', '');
  const env = { TRIM_DATA_ACCESSIBLE_PATHS: root + '/:/' };
  assert.deepEqual(folders('browse', '', env).entries, [root]);
  assert.deepEqual(folders('browse', root, env).entries, [target]);
  assert.equal(folders('browse', target, env).parent, root);
  folders('check', target, env);
  assert.deepEqual(fs.readdirSync(target), []);
  for (const p of [
    root + '2',
    root + '/../授权',
    root + '/escape',
    root + '/escape/授权',
    root + '/.hidden',
    '/etc',
    'relative',
    root + '/private.txt',
  ]) {
    for (const action of ['browse', 'check']) assert.throws(() => folders(action, p, env), /授权/);
  }
  assert.throws(() => folders('browse', '', {}), /授权/);
  checkDefault(dir + '/home/orca/workspaces');
  assert.throws(() => checkDefault(root + '/escape/workspaces'), /授权/);
  if (process.getuid() !== 0) {
    fs.chmodSync(target, 0o500);
    assert.throws(() => folders('check', target, env), /授权/);
  }
});

test('settings transaction checks owner, hash and stale edits, keeps history and permits guarded rollback', (t) => {
  const dir = fixture(t),
    file = dir + '/profiles/local-default/profile-state.db';
  fs.mkdirSync(dir + '/profiles/local-default', { recursive: true });
  fs.writeFileSync(file + '.authority', 'sqlite');
  fs.writeFileSync(dir + '/orca-profile-index.json', JSON.stringify({ activeProfileId: 'local-default' }));
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  db.exec(`CREATE TABLE profile_state_documents(domain,payload,domain_version,revision,updated_at,content_hash);
    CREATE TABLE profile_state_meta(key,value);
    INSERT INTO profile_state_meta VALUES ('revision',4);
    CREATE TABLE profile_state_document_parts_meta(domain);`);
  const settings = { workspaceDir: '/old', nestWorkspaces: true, workspaceDirHistory: [], other: 12 };
  const hash = (s) => createHash('sha256').update(s).digest('hex');
  const payload = JSON.stringify(settings);
  db.prepare("INSERT INTO profile_state_documents VALUES('settings',?,1,3,1,?)").run(payload, hash(payload));
  const read = () => JSON.parse(db.prepare('SELECT payload FROM profile_state_documents').get().payload);
  fs.writeFileSync(dir + '/orcad.lock', '');
  assert.throws(() => changeRoot(dir, '/old', '/new'));
  fs.unlinkSync(dir + '/orcad.lock');
  assert.throws(() => changeRoot(dir, '/stale', '/new'), /刷新/);
  const undo = changeRoot(dir, '/old', '/new');
  assert.deepEqual(read().workspaceDirHistory, [{ path: '/old', nestWorkspaces: true }]);
  changeRoot(dir, '/new', '/old', undo);
  assert.deepEqual(read(), settings);
  db.exec("UPDATE profile_state_documents SET content_hash='invalid'");
  assert.throws(() => changeRoot(dir, '/old', '/new'));
  assert.deepEqual(read(), settings);
});
