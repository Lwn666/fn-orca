// Isolated HTTP handler, no listening socket. Import a disposable, instrumented server in a clean process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const src = new URL('../app/console/', import.meta.url);
const scenarios = [
  ['legacy', 201, 1, 0, []], ['save-only', 201, 1, 0, []], ['one', 201, 1, 1, ['aider']],
  ['multiple', 201, 1, 1, ['aider', 'amp']], ['partial', 201, 1, 1, ['aider']],
  ['apply-error', 201, 1, 1, []], ['create-error', 500, 1, 0, []],
  ['empty', 409, 0, 0, []], ['omitted', 409, 0, 0, []], ['duplicate', 409, 0, 0, []],
  ['extra', 409, 0, 0, []], ['changed-model', 409, 0, 0, []], ['changed-protocol', 409, 0, 0, []],
  ['stale', 409, 0, 0, []], ['missing-proof', 409, 0, 0, []], ['invalid', 400, 0, 0, []],
  ['non-admin', 403, 0, 0, []], ['cross-site', 403, 0, 0, []], ['concurrent', 201, 1, 1, ['aider']],
  ['not-explicit', 201, 1, 0, []], ['failed', 201, 1, 1, []],
  ['edit-bound', 200, 0, 1, ['aider']], ['single-agent', 200, 0, 1, ['goose']],
];

const harness = `
import { Readable as FixtureRequest } from 'node:stream';
const scenario = process.argv[2];
const counts = { locks: 0, create: 0, apply: 0, applied: [], shims: [] };
const fixtureEntry = id => ({ path: path.join(MANAGED_AGENTS_DIR, id, 'bin'), enabled: true, authMode: 'relay' });
for (const dir of [MANAGED_AGENTS_DIR, BIN_DIR, AGENTS_DIR]) fs.mkdirSync(dir, {recursive: true});
cfg.relays = []; cfg.defaultRelayId = '';
cfg.agents = { aider: fixtureEntry('aider'), amp: fixtureEntry('amp'),
  goose: { ...fixtureEntry('goose'), authMode: 'native' }, cline: { ...fixtureEntry('cline'), enabled: false },
  claude: fixtureEntry('claude'), qwen: { ...fixtureEntry('qwen'), path: path.join(PKGVAR,'external') } };
if (!['multiple','partial','omitted'].includes(scenario)) delete cfg.agents.amp;
if (scenario === 'empty') delete cfg.agents.aider;
const revision = typeof batchRevision === 'function' ? batchRevision() : 'no-revision';
const targets = ['aider','amp'].filter(id => cfg.agents[id]).map(agent => ({agent, model:'group/raw',protocol:'openai-chat'}));
const payload = { name: 'Test', baseUrl: 'https://fixture.invalid', apiKey:'dummy', model:'alias',
  models:[{id:'alias',rawId:'group/raw'}], protocol:'openai-chat' };
if (scenario === 'legacy') payload.applyAll = true;
else if (scenario === 'save-only') payload.applyOnCreate = false;
else Object.assign(payload, {applyOnCreate:true, confirmedBatch:{revision,targets}});
if (scenario === 'omitted') targets.pop();
if (scenario === 'extra') targets.push({...targets[0],agent:'goose'});
if (scenario === 'duplicate') targets.push(targets[0]);
if (scenario === 'changed-model') targets[0].model='not-confirmed';
if (scenario === 'changed-protocol') targets[0].protocol='openai-responses';
if (scenario === 'stale') cfg.agents.aider.relayModel='changed-since-preview';
if (scenario === 'missing-proof') delete payload.confirmedBatch;
if (scenario === 'invalid') payload.baseUrl='not a URL';
if (scenario === 'not-explicit') delete payload.applyOnCreate;
const edit = scenario === 'edit-bound', single = scenario === 'single-agent';
if (edit || single) {
  delete payload.applyOnCreate; delete payload.confirmedBatch;
  cfg.relays=[normalizeRelayEntry({...payload, id:'saved'},'saved','Test')]; cfg.defaultRelayId='saved';
  if (edit) { cfg.agents.aider.relayId='saved'; payload.reapplyBound=true; }
}
async function issue() {
  const body = single ? {agent:'goose',model:'group/raw',protocol:'openai-chat'} : payload;
  const req=FixtureRequest.from([Buffer.from(JSON.stringify(body))]);
  const url = edit ? '/api/relays/saved' : single ? '/api/relays/saved/apply' : '/api/relays';
  Object.assign(req,{method:edit?'PUT':'POST',url,headers:{'content-type':'application/json',
    'x-trim-isadmin':scenario === 'non-admin'?'false':'true','x-orca-console':scenario === 'cross-site'?'':'1',
    'sec-fetch-site':scenario === 'cross-site'?'cross-site':'same-origin'}});
  const res={writeHead(code){this.status=code},end(v){this.data=JSON.parse(v)}};
  await handle(req,res,{gateway:true});
  return {status: res.status, state:res.data.syncState, code:res.data.code};
}
const result = await Promise.all(scenario==='concurrent' ? [issue(),issue()] : [issue()]);
const bound = Object.keys(cfg.agents).filter(id=>cfg.agents[id].relayId);
const persisted = fs.existsSync(CFG_FILE) ? JSON.parse(fs.readFileSync(CFG_FILE,'utf8')) : {};
const saved = Object.keys(persisted.agents || {}).filter(id=>persisted.agents[id].relayId);
console.log(JSON.stringify({scenario, ...counts,result, bound, saved, sites:cfg.relays.length,
  valid:bound.every(id=>cfg.agents[id].relayId===cfg.relays[0].id && cfg.agents[id].relayModel==='group/raw')}));
`;

// Counters live only in the disposable copy. Do not replace validation, lock, storage or selection.
function instrument() {
  const original = readFileSync(new URL('server.mjs', src), 'utf8');
  const start = original.lastIndexOf('main().catch(');
  assert.ok(start > 0);
  let code = original.slice(0, start);
  function inject(pattern, body) {
    assert.match(code, pattern);
    code = code.replace(pattern, match => `${match}\n${body}`);
  }
  inject(/function withRelayApplyLock\(fn\) \{/, 'counts.locks++;');
  inject(/const saveRelay = \(relay, setDefault = false\) => \{/, "if (!cfg.relays.some(r => r.id === relay.id)) counts.create++; if (scenario === 'create-error') throw Error('fixture');");
  inject(/async function applyRelaysToAgentsInner\([^\n]*\) \{/, "counts.apply++; if (scenario === 'apply-error') throw Error('fixture');");
  inject(/function writeAgentShim\(agent, entry, opts = \{\}\) \{/, "counts.shims.push(agent.id); if (scenario === 'failed' || (scenario === 'partial' && agent.id === 'amp')) throw Error('fixture');");
  inject(/pending\[agent.id\] = entry;\s*applied.push\(agent.id\);/, 'counts.applied.push(agent.id);');
  inject(/function collectRuntimeNodeDirs\(opts = \{\}\) \{/, 'return [];');
  inject(/function ensureGhShim\(\) \{/, "return '';");
  return code + harness;
}

for (const [name, status, create, apply, applied] of scenarios) {
  test(`create relay: ${name}`, t => {
    const root = mkdtempSync(join(tmpdir(), 'relay-create-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    cpSync(new URL('lib/', src), join(root, 'lib'), { recursive: true });
    writeFileSync(join(root, 'fixture.mjs'), instrument());
    const child = spawnSync(process.execPath, ['fixture.mjs', name], { cwd:root, timeout:10000, encoding:'utf8',
      env:{ HOME:root, TMPDIR:root, TRIM_PKGVAR:join(root,'var'), TRIM_APPDEST:join(root,'app'), ORCA_NO_AUTOSTART:'1', PATH:'/usr/bin:/bin' } });
    assert.equal(child.status, 0, child.stderr.split('\n').find(l => /^\w*Error:/.test(l)) || 'fixture exit');
    const observed = JSON.parse(child.stdout.trim().split('\n').at(-1));
    t.diagnostic(JSON.stringify(observed));
    assert.equal(observed.result[0].status, status);
    if (name === 'concurrent') assert.equal(observed.result[1].status, 409);
    assert.equal(observed.locks, status === 403 ? 0 : observed.result.length);
    assert.equal(observed.create, create);
    assert.equal(observed.sites, status < 300 ? 1 : 0);
    assert.equal(observed.apply, apply);
    assert.deepEqual(observed.applied, applied);
    assert.deepEqual(observed.bound, applied);
    assert.deepEqual(observed.saved, applied);
    assert.ok(observed.valid);
    if (status === 201) {
      const allowed = name === 'failed' ? ['aider'] : name === 'partial' ? ['aider', 'amp'] : applied;
      assert.deepEqual([...new Set(observed.shims)], allowed);
      const expected = { partial: 'partial', failed: 'failed', 'apply-error': 'unknown' }[name];
      if (apply) assert.equal(observed.result[0].state, expected || 'applied');
    }
    if (status === 409) assert.equal(observed.result[0].code, 'STALE_BATCH');
    if (name === 'create-error') assert.equal(observed.result[0].code, 'CREATE_FAILED');
  });
}
