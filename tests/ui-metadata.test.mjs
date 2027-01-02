import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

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
  assert.ok(!html.includes('id="manualDrawer"'));
  assert.ok(!html.includes('id="browseModal"'));
  assert.ok(!html.includes('id="btnRescan"'));
  assert.ok(!html.includes('id="btnOpenManualDrawer"'));
  assert.ok(!html.includes('id="drawerBrowseBtn"'));
  assert.ok(!html.includes('id="drawerHomeMode"'));
  assert.ok(!html.includes('id="drawerImportBtn"'));
  assert.ok(!html.includes('setfacl'));
  assert.ok(!/<a\b[^>]*>(?:(?!<\/a>)[\s\S])*?<button\b/i.test(html), 'anchor must not contain nested button');
  assert.ok(html.includes('role="tablist"'));
  assert.ok(html.includes('id="agentDetail" role="region" aria-labelledby="agentTitle"'));
  assert.ok(html.includes('id="npmPrereqBanner"'));
  assert.ok(html.includes('id="legacyExternalBanner"'));
  assert.ok(html.includes('id="relayDrawer" role="dialog" aria-modal="true"'));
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
  assert.match(manifest, /^appname\s*=\s*orca-console$/m);
  assert.match(manifest, /^desktop_applaunchname\s*=\s*orca-console\.Application$/m);
  const uiCfg = JSON.parse(fs.readFileSync(path.join(rootDir, 'app/ui/config'), 'utf8'));
  const entry = uiCfg['.url']['orca-console.Application'];
  assert.ok(entry);
  assert.equal(entry.gatewayPrefix, '/app/orca-console');
  assert.equal(entry.url, '/app/orca-console');
  assert.ok(!manifest.includes('概览'), 'manifest should reference 工作台 instead of 概览');
});

test('packaged third-party notices match the source and identify the actual SDK and startup pack', () => {
  const source = fs.readFileSync(path.join(rootDir, 'THIRD_PARTY_LICENSES.md'), 'utf8');
  const bundled = fs.readFileSync(path.join(rootDir, 'app/THIRD_PARTY_LICENSES.md'), 'utf8');
  assert.ok(bundled === source, 'sync app/THIRD_PARTY_LICENSES.md from the repository notice');
  assert.ok(bundled.includes('fn-web/startup.json'));
  const sdk = fs.readFileSync(path.join(rootDir, 'app/console/public/trim-sdk.js'));
  assert.ok(bundled.includes('@trimjs/web-app') && bundled.includes(createHash('sha256').update(sdk).digest('hex')));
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

test('console navigation links each task to its own panel and controls', () => {
  const html = fs.readFileSync(path.join(rootDir, 'app/console/public/index.html'), 'utf8');
  assert.match(html, /id="tabbtn-agents"[^>]+aria-selected="true"/);
  assert.match(html, /id="tab-agents" class="tab active"/);
  assert.ok(!html.includes('id="agentDrawer"'));
  const controls = {
    agents: ['agentSearch', 'agentsList', 'btnRefreshAgents', 'npmPrereqBanner', 'legacyExternalBanner', 'agentDetail', 'agentBack', 'discardDraft', 'drawerSaveBtn', 'drawerTestModelBtn'],
    relays: ['relaysList', 'btnOpenRelayDrawer'],
    pair: ['btnCopyPair', 'btnMobilePair'],
    workbench: ['authCard', 'ghCard', 'btnRestart', 'updateCheckForm'],
    logs: ['logSourceGroup', 'logBox'],
    system: ['settingsForm', 'accessForm', 'networkForm', 'ghProxy', 'updateMirror', 'pathsGrid'],
  };
  assert.deepEqual([...html.matchAll(/data-tab="([^"]+)"/g)].map(m => m[1]), Object.keys(controls));
  for (const [tab, ids] of Object.entries(controls)) {
    assert.match(html, new RegExp('id="tabbtn-' + tab + '"[^>]*aria-controls="tab-' + tab + '"'));
    const panel = html.split('<section id="tab-' + tab + '"')[1].split('</section>')[0];
    assert.ok(panel.includes('aria-labelledby="tabbtn-' + tab + '"'));
    for (const id of ids) assert.ok(panel.includes('id="' + id + '"'), tab + ' missing ' + id);
  }
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length);
});

test('managed-only UI removes external CLI ACL examples and highlights managed filters', () => {
  const html = fs.readFileSync(path.join(rootDir, 'app/console/public/index.html'), 'utf8');
  assert.ok(!html.includes('外部 CLI 权限'));
  assert.ok(!html.includes('sudo setfacl'));
  assert.ok(!html.includes('@appdata'));
  for (const filter of ['managed', 'installable', 'unsupported', 'all']) {
    assert.ok(html.includes(`data-filter="${filter}"`), `missing filter ${filter}`);
  }
});

test('desktop and mobile pairing links start hidden with independent copy and disclosure controls', () => {
  const html = fs.readFileSync(path.join(rootDir, 'app/console/public/index.html'), 'utf8');
  for (const [suffix, field] of [['Pair', 'pairUrlText'], ['Mob', 'mobileUrlText']]) {
    assert.ok(html.includes('id="btnCopy' + suffix + '"'));
    assert.match(html, new RegExp('id="btnShow' + suffix + '"[^>]*aria-expanded="false" aria-controls="' + field + '"'));
    assert.match(html, new RegExp('<textarea[^>]*id="' + field + '"[^>]*readonly hidden></textarea>'));
  }
});

test('each registered Agent has a distinct sprite cell shared by its command aliases', async () => {
  const { REGISTRY } = await import('../app/console/lib/agents.mjs');
  const css = fs.readFileSync(path.join(rootDir, 'app/console/public/style.css'), 'utf8');
  const cells = new Map([...css.matchAll(/data-command="([^"]+)"\]::before \{--sprite:([^}]+)\}/g)]
    .map(([, name, cell]) => [name, cell]));
  for (const { id, cmd, aliases } of REGISTRY) {
    assert.ok(cells.has(id), id);
    for (const alias of [cmd, ...aliases]) assert.equal(cells.get(alias), cells.get(id), alias);
  }
  assert.equal(new Set(cells.values()).size, REGISTRY.length);
});

test('gh status keeps account login string separate from device-login state', () => {
  const server = fs.readFileSync(path.join(rootDir, 'app/console/server.mjs'), 'utf8');
  const app = fs.readFileSync(path.join(rootDir, 'app/console/public/app.js'), 'utf8');
  assert.match(server, /loginState: ghLoginState/);
  assert.match(app, /data\.loginState/);
  assert.match(app, /data\.loginState\?\.running/);
});

test('index.html and app.js expose agent installer controls and preserve uninstall confirmation', () => {
  const html = fs.readFileSync(path.join(rootDir, 'app/console/public/index.html'), 'utf8');
  for (const id of [
    'agentFilterGroup', 'installerRuntimeHint', 'installGroup', 'installSourceBadge',
    'btnAgentInstall', 'btnAgentUpdate', 'btnAgentUninstall', 'btnGrokCleanup', 'btnAgentCancelInstall',
    'btnAgentRecheck', 'btnAgentInstallLog', 'installManualBox', 'installLogBox',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id} in index.html`);
  }
  const app = fs.readFileSync(path.join(rootDir, 'app/console/public/app.js'), 'utf8');
  assert.ok(app.includes('/api/agents/install'));
  assert.ok(app.includes('/api/agents/install/cancel'));
  assert.ok(app.includes('不会删除该 Agent 的账号配置与登录态'));
  assert.ok(app.includes("inst.grokNativeBin !== 'present'"));
  assert.ok(app.includes("id !== 'grok' || !confirm(grokScope"));
});

test('settings network form hides npm registry presets and custom input inside collapsed advanced details', () => {
  const html = fs.readFileSync(path.join(rootDir, 'app/console/public/index.html'), 'utf8');
  assert.match(html, /<details class="inline-details npm-registry-details" id="npmRegistryDetails">/);
  for (const id of ['npmRegistryPreset', 'npmRegistryCustomWrap', 'npmRegistryCustom', 'btnNpmRegistryReset']) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id} in index.html`);
  }
  for (const preset of [
    'https://registry.npmmirror.com/',
    'https://mirrors.cloud.tencent.com/npm/',
    'https://mirrors.huaweicloud.com/repository/npm/',
  ]) {
    assert.ok(html.includes(preset), `missing preset ${preset}`);
  }
  assert.ok(html.includes('镜像源仅加速 npm 包元数据与下载'));
  assert.ok(html.includes('仅允许 https://'));
  assert.ok(html.includes('已拒绝明文 http://'));
  const app = fs.readFileSync(path.join(rootDir, 'app/console/public/app.js'), 'utf8');
  assert.ok(app.includes('npmRegistry'));
  assert.ok(app.includes('btnNpmRegistryReset'));
  assert.ok(app.includes('该包安装时需执行 lifecycle scripts'));
  assert.ok(app.includes('同时会允许传递依赖执行 lifecycle scripts'));
  assert.ok(app.includes('已拒绝 http://'));
  assert.ok(app.includes('inst.ignoreScripts === false'));
  assert.ok(app.includes('inst.ignoreScripts === true'));

  const doc = fs.readFileSync(path.join(rootDir, 'docs/AGENT_INSTALLER.md'), 'utf8');
  assert.ok(!doc.includes('仅允许 `http://`'));
  assert.ok(!doc.includes('仅 `http://`'));
  assert.ok(doc.includes('仅允许 `https://`'));
  assert.ok(doc.includes('默认对 17 个官方 npm 包启用 `--ignore-scripts`'));
  assert.ok(doc.includes('`claude`、`opencode`、`amp`'));
  assert.ok(doc.includes('二次调用 `npm`'));
  assert.ok(app.includes('纯托管原则：仅将通过官方源及完整性校验的 CLI 安装到应用私有目录'));
  assert.ok(app.includes('install-manual-details'));
  assert.ok(app.includes('查看官方参考命令（只读，不接管）'));
  assert.ok(app.includes('copy-btn'));
  assert.ok(app.includes('inst.supported === false && inst.installSource === \'missing\''));
  assert.ok(app.includes('官方发行包 · SHA-256'));
  assert.ok(app.includes('官方发行包类'));
});

test('index.html and app.js expose agent native account mode and login controls', () => {
  const html = fs.readFileSync(path.join(rootDir, 'app/console/public/index.html'), 'utf8');
  for (const id of [
    'drawerAuthMode', 'relayBindingFields', 'nativeAuthPanel', 'nativeAuthBadge',
    'nativeAuthStatus', 'nativeLoginBox', 'nativeLoginUrl', 'nativeDeviceCodeBox',
    'nativeClaudeCode', 'btnNativePasteCode', 'btnNativeLogin', 'btnNativeCancelLogin', 'btnNativeSubmitCode',
    'btnNativeLogout', 'btnNativeRefresh', 'nativeLoginMsg',
    'authCountdown', 'ghCountdown', 'nativeCountdown',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id} in index.html`);
  }
  assert.ok(html.indexOf('auth-ux.js') > -1 && html.indexOf('auth-ux.js') < html.indexOf('app.js'), 'auth-ux.js must load before app.js');
  assert.ok(html.includes('原生账号（官方登录）'));
  const app = fs.readFileSync(path.join(rootDir, 'app/console/public/app.js'), 'utf8');
  for (const ep of [
    '/api/agents/native-auth/status',
    '/api/agents/native-auth/login',
    '/api/agents/native-auth/login/code',
    '/api/agents/native-auth/login/cancel',
    '/api/agents/native-auth/logout',
  ]) {
    assert.ok(app.includes(ep), `missing endpoint ${ep} in app.js`);
  }
  assert.ok(app.includes('authMode'));
});

test('wizard install/upgrade/config document managed-only mode and Node.js 22/24 prerequisite', () => {
  for (const name of ['config', 'install', 'upgrade']) {
    const raw = fs.readFileSync(path.join(rootDir, 'wizard', name), 'utf8');
    assert.ok(!raw.includes('setfacl'), `wizard/${name} must not mention setfacl`);
    assert.ok(!raw.includes('@appdata'), `wizard/${name} must not mention @appdata`);
    assert.ok(!raw.includes('自动探测'), `wizard/${name} must not mention auto-detection`);
    const data = JSON.parse(raw);
    const tips = data[0].items.find((i) => i.field === 'wizard_default');
    assert.ok(tips && typeof tips.helpText === 'string', `wizard/${name} missing wizard_default helpText`);
    assert.ok(tips.helpText.includes('纯托管'), `wizard/${name} should describe managed-only mode`);
    assert.ok(tips.helpText.includes('Node.js 22 或 24'), `wizard/${name} should mention Node.js 22/24 prerequisite`);
  }
});

test('index.html and app.js expose native Gemini relay protocol and x-goog-api-key auth option', () => {
  const html = fs.readFileSync(path.join(rootDir, 'app/console/public/index.html'), 'utf8');
  assert.ok(html.includes('<option value="x-goog-api-key">x-goog-api-key</option>'));
  assert.ok(html.includes('<option value="gemini">Google Gemini (/v1beta/models)</option>'));

  const app = fs.readFileSync(path.join(rootDir, 'app/console/public/app.js'), 'utf8');
  assert.ok(app.includes("gemini: 'Gemini'"));
  assert.ok(app.includes("gemini: 'Google Gemini (/v1beta/models:generateContent)'"));
  assert.ok(app.includes('envObj.GOOGLE_GEMINI_BASE_URL'));
  assert.ok(app.includes('envObj.GEMINI_API_KEY'));
  assert.ok(app.includes("['openai-responses', 'openai-chat', 'anthropic-messages', 'gemini']"));
  assert.ok(app.includes('Google Gemini'));
});
