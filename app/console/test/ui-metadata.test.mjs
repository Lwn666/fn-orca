import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..', '..', '..');

test('wizard install/upgrade/config have valid port regex, trailing newline, and updated copy', () => {
  for (const name of ['install', 'upgrade', 'config']) {
    const raw = fs.readFileSync(path.join(rootDir, 'wizard', name), 'utf8');
    assert.ok(raw.endsWith('\n'), `wizard/${name} should end with newline`);
    assert.ok(!raw.includes('在 Claude 卡片'), `wizard/${name} has stale copy`);
    const data = JSON.parse(raw);
    const items = data[0].items;
    for (const field of ['port', 'console_port']) {
      const item = items.find((i) => i.field === field);
      assert.ok(item, `wizard/${name} missing ${field}`);
      const rule = item.rules.find((r) => r.pattern);
      assert.ok(rule, `wizard/${name} ${field} missing pattern rule`);
      const re = new RegExp(rule.pattern);
      for (const good of ['1025', '6768', '6769', '8080', '65535']) {
        assert.equal(re.test(good), true, `${field} should accept ${good}`);
      }
      for (const bad of ['0', '80', '1024', '65536', '99999', 'abc', '6768a', '']) {
        assert.equal(re.test(bad), false, `${field} should reject ${bad}`);
      }
    }
  }
});

test('index.html enforces key UI and accessibility contracts', () => {
  const html = fs.readFileSync(path.join(rootDir, 'app/console/public/index.html'), 'utf8');
  assert.ok(html.includes('data-base="__BASE__"'));
  assert.ok(html.includes('id="tabbtn-workbench"'));
  assert.ok(html.includes('id="tabbtn-agents"'));
  assert.ok(html.includes('id="tabbtn-system"'));
  assert.ok(html.includes('id="stepOrcaBadge"'));
  assert.ok(html.includes('id="stepCloudBadge"'));
  assert.ok(html.includes('id="stepAgentsBadge"'));
  assert.ok(html.includes('id="logSourceGroup"'));
  assert.ok(html.includes('id="btnConsoleLogout"'));
  assert.ok(html.includes('id="btnAuthCancel"'));
  assert.ok(html.includes('id="btnAuthCopyUrl"'));
  assert.ok(html.includes('id="btnLogoutAll"'));
  assert.ok(!html.includes('id="browseUse"'));
  assert.ok(!/<a\b[^>]*>(?:(?!<\/a>)[\s\S])*?<button\b/i.test(html), 'anchor must not contain nested button');
  assert.ok(html.includes('role="tablist"'));
  assert.ok(html.includes('id="agentDrawer" role="dialog" aria-modal="true"'));
  assert.ok(html.includes('id="relayDrawer" role="dialog" aria-modal="true"'));
  assert.ok(html.includes('id="manualDrawer" role="dialog" aria-modal="true"'));
  assert.ok(html.includes('id="browseModal" role="dialog" aria-modal="true"'));
  assert.ok(html.includes('id="loginOverlay" role="dialog" aria-modal="true"'));
  assert.ok(html.includes('id="toast" role="status" aria-live="polite"'));
  assert.ok(/id="btnAuthLogout"[^>]*display:none/.test(html));
});

test('manifest attributes thirdparty package to Lwn666 with distributor fields', () => {
  const manifest = fs.readFileSync(path.join(rootDir, 'manifest'), 'utf8');
  assert.match(manifest, /^source\s*=\s*thirdparty$/m);
  assert.match(manifest, /^maintainer\s*=\s*Lwn666$/m);
  assert.match(manifest, /^maintainer_url\s*=\s*https:\/\/github\.com\/Lwn666\/fn-orca$/m);
  assert.match(manifest, /^distributor\s*=\s*Lwn666$/m);
  assert.match(manifest, /^distributor_url\s*=\s*https:\/\/github\.com\/Lwn666\/fn-orca$/m);
  assert.ok(!manifest.includes('概览'), 'manifest should reference 工作台 instead of 概览');
});

test('store readiness docs and trailing newlines are present', () => {
  const lic = fs.readFileSync(path.join(rootDir, 'THIRD_PARTY_LICENSES.md'), 'utf8');
  assert.ok(lic.includes('stablyai/orca'));
  assert.ok(lic.includes('MIT License'));
  assert.ok(lic.includes('Lovecast Inc.'));
  const sub = fs.readFileSync(path.join(rootDir, 'docs/STORE_SUBMISSION.md'), 'utf8');
  assert.ok(sub.includes('TRIM_PKGVAR'));
  assert.ok(sub.includes('run-as: package'));
  for (const rel of ['config/resource', 'app/ui/config', 'wizard/install', 'wizard/upgrade', 'wizard/config']) {
    const raw = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    assert.ok(raw.endsWith('\n'), `${rel} should end with newline`);
    if (rel.startsWith('wizard/')) assert.ok(!raw.includes('「概览」'), `${rel} has stale tab name`);
  }
});

test('app.js checks both relayApplied and envRelay for custom endpoint badge', () => {
  const js = fs.readFileSync(path.join(rootDir, 'app/console/public/app.js'), 'utf8');
  assert.ok(js.includes('a.relayApplied || envRelay'));
  assert.ok(js.includes('ORCA_GATEWAY_API_KEY'));
  assert.ok(js.includes('ORCA_RELAY_KEY_'));
});

test('index.html exposes multi-relay and protocol probe controls', () => {
  const html = fs.readFileSync(path.join(rootDir, 'app/console/public/index.html'), 'utf8');
  for (const id of ['relaysList', 'tplName', 'tplProtocol', 'tplModelManual', 'btnTplProbe', 'tplProbeResults', 'drawerRelaySelect', 'drawerProtocolSelect', 'drawerModelOverride', 'drawerTestModelBtn']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id} in index.html`);
  }
});

test('app.js wires drawerTestModelBtn to /api/agents/test-model with withBusy without closing drawer', () => {
  const js = fs.readFileSync(path.join(rootDir, 'app/console/public/app.js'), 'utf8');
  const start = js.indexOf("$('drawerTestModelBtn').onclick");
  assert.ok(start > 0, 'missing drawerTestModelBtn handler');
  const block = js.slice(start, js.indexOf("$('drawerToggleBtn').onclick", start));
  assert.ok(block.includes('withBusy'));
  assert.ok(block.includes('/api/agents/test-model'));
  assert.ok(block.includes('relayId'));
  assert.ok(block.includes('relayProtocol'));
  assert.ok(block.includes('relayModel'));
  assert.ok(block.includes('env'));
  assert.ok(!block.includes('closeDrawer'));
});
