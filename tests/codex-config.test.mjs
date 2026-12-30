import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeCodexHomeConfig, stripCodexHomeConfig } from '../app/console/lib/codex-config.mjs';
import { parseJsonc } from '../app/console/lib/jsonc.mjs';

test('Codex home config merge preserves multiline arrays/strings, hooks, original model and duplicate provider table', () => {
  const existing = `model = "user-model"
model_provider = "openai"
notes = """
multi
line
"""
matrix = [
  [1, 2],
  [3, 4],
]

[hooks.state."/x/hooks.json:stop:0:0"]
enabled = true

[model_providers.orca-gateway]
name = "old-user-provider"
base_url = "http://old.example/v1"
`;
  const generated = `# orca-console-relay: 由 Orca 控制台生成
model = "group/m1"
model_provider = "orca-gateway"

[model_providers.orca-gateway]
name = "Magpie"
base_url = "http://relay.local/v1"
env_key = "OPENAI_API_KEY"
wire_api = "responses"
`;
  const merged = mergeCodexHomeConfig(existing, generated);
  // 生成的活动顶层配置在最前，用户原 model 被保留为注释块
  assert.match(merged, /^# orca-console-relay-top-begin\n/);
  assert.ok(merged.includes('# model = "user-model"'));
  assert.ok(merged.includes('# model_provider = "openai"'));
  // 多行字符串与数组完整保留且未被拆分
  assert.ok(merged.includes('notes = """\nmulti\nline\n"""'));
  assert.ok(merged.includes('matrix = [\n  [1, 2],\n  [3, 4],\n]'));
  assert.ok(merged.includes('[hooks.state."/x/hooks.json:stop:0:0"]\nenabled = true'));
  // 重复的 provider 表被注释保留，活动表只出现一次
  assert.ok(merged.includes('# [model_providers.orca-gateway]'));
  const activeTableCount = merged.split('\n').filter((l) => l.trim() === '[model_providers.orca-gateway]').length;
  assert.equal(activeTableCount, 1);

  // 再次合并（更新）不应产生重复活动配置
  const merged2 = mergeCodexHomeConfig(merged, generated.replace('group/m1', 'group/m2'));
  assert.equal(merged2.split('\n').filter((l) => l.trim() === '[model_providers.orca-gateway]').length, 1);
  assert.ok(merged2.includes('model = "group/m2"'));

  const stripped = stripCodexHomeConfig(merged2);
  assert.equal(stripped.changed, true);
  assert.ok(stripped.text.includes('model = "user-model"'));
  assert.ok(stripped.text.includes('model_provider = "openai"'));
  assert.ok(stripped.text.includes('notes = """\nmulti\nline\n"""'));
  assert.ok(stripped.text.includes('name = "old-user-provider"'));
  assert.ok(stripped.text.includes('[hooks.state."/x/hooks.json:stop:0:0"]'));
  assert.ok(!stripped.text.includes('orca-console-relay'));
});

test('Codex legacy relay config stripping keeps appended user hooks and removes only relay parts', () => {
  const legacy = `# orca-console-relay: managed
model = "gpt-5"
model_provider = "orca-gateway"

[model_providers.orca-gateway]
name = "Magpie"
base_url = "http://relay/v1"
env_key = "OPENAI_API_KEY"
wire_api = "responses"

[hooks.state."/x/hooks.json:stop:0:0"]
enabled = true
`;
  const res = stripCodexHomeConfig(legacy);
  assert.equal(res.changed, true);
  assert.ok(res.text.includes('[hooks.state."/x/hooks.json:stop:0:0"]'));
  assert.ok(res.text.includes('enabled = true'));
  assert.ok(!res.text.includes('model_provider'));
  assert.ok(!res.text.includes('model_providers.orca-gateway'));
  assert.ok(!res.text.includes('# orca-console-relay:'));
});

test('parseJsonc supports comments and trailing commas without corrupting strings', () => {
  const src = `{
    // line comment
    "model": "orca-gateway/group/m1", /* block */
    "url": "http://example.com/a//b",
    "list": [1, 2, 3,],
  }`;
  assert.deepEqual(parseJsonc(src), {
    model: 'orca-gateway/group/m1',
    url: 'http://example.com/a//b',
    list: [1, 2, 3],
  });
});

test('Codex config handles quoted bracket headers, provider subtables, multiline extra quotes, and marker in user comments', () => {
  const existing = `# user note mentioning orca-console-relay in a comment
model = "user-top-model"
model_provider = "openai"
extra = """hello""""
arr = [
  "keep",
]

[hooks.state."a]b"]
enabled = true

['c]d']
flag = 1

[model_providers."orca-gateway"]
name = "quoted-old"

[model_providers.orca-gateway.headers]
X-Test = "1"
`;
  const generated = `# orca-console-relay: managed
model = "relay-model"
model_provider = "orca-gateway"

[model_providers.orca-gateway]
name = "Relay"
base_url = "http://relay.local/v1"
env_key = "OPENAI_API_KEY"
wire_api = "responses"
`;
  const merged = mergeCodexHomeConfig(existing, generated);
  assert.ok(merged.includes('# model = "user-top-model"'));
  assert.ok(merged.includes('extra = """hello""""'));
  assert.ok(merged.includes('[hooks.state."a]b"]\nenabled = true'));
  assert.ok(merged.includes("['c]d']\nflag = 1"));
  // Quoted provider table and subtable must be commented out
  assert.ok(merged.includes('# [model_providers."orca-gateway"]'));
  assert.ok(merged.includes('# [model_providers.orca-gateway.headers]'));
  assert.equal(merged.split('\n').filter((l) => l.trim() === '[model_providers.orca-gateway]').length, 1);

  // Stripping must restore user-top-model WITHOUT deleting it due to orca-console-relay in user comment!
  const stripped = stripCodexHomeConfig(merged);
  assert.equal(stripped.changed, true);
  assert.ok(stripped.text.includes('model = "user-top-model"'));
  assert.ok(stripped.text.includes('model_provider = "openai"'));
  assert.ok(stripped.text.includes('[hooks.state."a]b"]'));
  assert.ok(stripped.text.includes("['c]d']"));
  assert.ok(stripped.text.includes('[model_providers.orca-gateway.headers]'));
  assert.ok(stripped.text.includes('# user note mentioning orca-console-relay in a comment'));
});

test('Codex marker inside multiline string is user data, unclosed/stray markers refuse to write', () => {
  const generated = 'model = "relay-model"\nmodel_provider = "orca-gateway"\n\n[model_providers.orca-gateway]\nname = "Relay"\n';
  const existing = 'prompt = """\n# orca-console-relay-top-begin\nkeep me\n"""\nmodel = "user-model"\n[keep]\nflag = 1\n';
  const merged = mergeCodexHomeConfig(existing, generated);
  assert.ok(merged.includes('keep me'));
  assert.ok(merged.includes('[keep]\nflag = 1'));
  assert.ok(merged.includes('# model = "user-model"'));
  const stripped = stripCodexHomeConfig(merged);
  assert.ok(stripped.text.includes('# orca-console-relay-top-begin\nkeep me'));
  assert.ok(stripped.text.includes('[keep]'));

  assert.throws(
    () => mergeCodexHomeConfig('# orca-console-relay-top-begin\nmodel = "x"\n[keep]\nflag = 1\n', generated),
    /未闭合/,
  );
  assert.throws(
    () => stripCodexHomeConfig('model = "x"\n# orca-console-relay-top-end\n[keep]\n'),
    /游离/,
  );
  assert.throws(
    () => mergeCodexHomeConfig('prompt = """\nnever closed\n', generated),
    /未闭合的多行字符串/,
  );
});

test('Codex merge preserves single-quoted keys and inline model_providers table', () => {
  const generated = 'model = "relay-model"\nmodel_provider = "orca-gateway"\n\n[model_providers.orca-gateway]\nname = "Relay"\n';
  const existing = "'model' = \"old\"\n'model_provider' = \"openai\"\nmodel_providers = { mine = { name = \"Mine\" } }\n";
  const merged = mergeCodexHomeConfig(existing, generated);
  assert.ok(merged.includes("# 'model' = \"old\""));
  assert.ok(merged.includes('# model_providers = { mine = { name = "Mine" } }'));
  const active = merged.split('\n').filter((l) => !l.trim().startsWith('#'));
  assert.equal(active.filter((l) => /^\s*'?model'?\s*=/.test(l)).length, 1);
  assert.ok(!active.some((l) => l.startsWith('model_providers =')));
  const stripped = stripCodexHomeConfig(merged);
  assert.ok(stripped.text.includes("'model' = \"old\""));
  assert.ok(stripped.text.includes('model_providers = { mine'));
});
