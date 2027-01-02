import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cmdMainPath = path.resolve(__dirname, '..', 'cmd', 'main');

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !isPidAlive(pid);
}

function makeFakeInstall(root, serverScript) {
  // Include regex metacharacters (+ and .) to ensure escape_ere works properly
  const pkgvar = path.join(root, 'var+1.0');
  const appdest = path.join(root, 'app+1.0');
  const srvDir = path.join(appdest, 'server');
  fs.mkdirSync(path.join(srvDir, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(srvDir, 'orcad', 'out', 'cli'), { recursive: true });
  fs.mkdirSync(path.join(srvDir, 'runtimes', 'node', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(appdest, 'console'), { recursive: true });
  fs.mkdirSync(pkgvar, { recursive: true });

  fs.writeFileSync(path.join(srvDir, 'bin', 'orca-ide'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(srvDir, 'orcad', 'out', 'cli', 'index.js'), 'setInterval(() => {}, 10000);\n');
  fs.symlinkSync(process.execPath, path.join(srvDir, 'runtimes', 'node', 'bin', 'node'));
  fs.writeFileSync(path.join(srvDir, 'VERSION'), '1.4.343\n');
  fs.writeFileSync(path.join(appdest, 'console', 'server.mjs'), serverScript);

  return { pkgvar, appdest, srvDir };
}

function loadCmdMainFunctionsScript() {
  const src = fs.readFileSync(cmdMainPath, 'utf8');
  const marker = 'case "${1:-}" in';
  const idx = src.indexOf(marker);
  assert.ok(idx > 0, 'expected case dispatch in cmd/main');
  return src.slice(0, idx);
}

test('cmd/main check_process handles empty cmdline, zombies, and set -euo pipefail safely', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-cmdmain-proc-'));
  try {
    const pkgvar = path.join(root, 'var');
    const appdest = path.join(root, 'app');
    const procRoot = path.join(root, 'proc');
    fs.mkdirSync(pkgvar, { recursive: true });
    fs.mkdirSync(appdest, { recursive: true });
    const pid = String(process.pid);
    const pdir = path.join(procRoot, pid);
    fs.mkdirSync(pdir, { recursive: true });

    const fnScript = loadCmdMainFunctionsScript();
    const runCheck = (allowEmpty) => spawnSync('bash', [
      '-c',
      `set -euo pipefail\n${fnScript}\ncheck_process "${pid}" "${allowEmpty}"`,
    ], {
      env: { ...process.env, TRIM_PKGVAR: pkgvar, TRIM_APPDEST: appdest, ORCA_PROC_ROOT: procRoot },
      encoding: 'utf8',
    });

    // Empty cmdline, non-zombie process: allow_empty=1 passes, default(0) fails
    fs.writeFileSync(path.join(pdir, 'stat'), `${pid} (node) S 1 1 1\n`);
    fs.writeFileSync(path.join(pdir, 'cmdline'), '');
    assert.equal(runCheck('1').status, 0);
    assert.equal(runCheck('0').status, 1);

    // Empty cmdline, zombie process (including ')' in comm): fails even with allow_empty=1
    fs.writeFileSync(path.join(pdir, 'stat'), `${pid} (node (dead)) Z 1 1 1\n`);
    assert.equal(runCheck('1').status, 1);

    // Non-empty cmdline matching unrelated command: fails even with allow_empty=1
    fs.writeFileSync(path.join(pdir, 'stat'), `${pid} (node) S 1 1 1\n`);
    fs.writeFileSync(path.join(pdir, 'cmdline'), '/usr/bin/python3\0unrelated.py\0');
    assert.equal(runCheck('1').status, 1);

    // Non-empty cmdline containing console/server.mjs: passes
    fs.writeFileSync(path.join(pdir, 'cmdline'), '/app/node\0/app/console/server.mjs\0');
    assert.equal(runCheck('0').status, 0);
    assert.equal(runCheck('1').status, 0);

    // Dead / nonexistent PID fails cleanly under set -euo pipefail
    const deadRes = spawnSync('bash', [
      '-c',
      `set -euo pipefail\n${fnScript}\ncheck_process "99999999" "1"`,
    ], {
      env: { ...process.env, TRIM_PKGVAR: pkgvar, TRIM_APPDEST: appdest, ORCA_PROC_ROOT: procRoot },
      encoding: 'utf8',
    });
    assert.equal(deadRes.status, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cmd/main check_process silences stderr when /proc stat or cmdline vanishes mid-check', () => {
  const src = fs.readFileSync(cmdMainPath, 'utf8');
  assert.match(src, /\{\s*IFS= read -r stat_line < "\$\{proc_dir\}\/stat";\s*\}\s*2>\/dev\/null\s*\|\|\s*true/);
  assert.match(src, /\{\s*tr '\\0' ' ' < "\$\{proc_dir\}\/cmdline";\s*\}\s*2>\/dev\/null\s*\|\|\s*true/);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-cmdmain-vanish-'));
  try {
    const pkgvar = path.join(root, 'var');
    const appdest = path.join(root, 'app');
    const procRoot = path.join(root, 'proc');
    const pid = String(process.pid);
    const pdir = path.join(procRoot, pid);
    fs.mkdirSync(pkgvar, { recursive: true });
    fs.mkdirSync(appdest, { recursive: true });
    fs.mkdirSync(pdir, { recursive: true });
    // Create unreadable/vanishing simulation: point cmdline/stat to files that disappear on open by making a directory?
    // Even simpler: execute the exact grouped redirection lines against nonexistent paths and verify empty stderr.
    const statCmd = spawnSync('bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c', `{ IFS= read -r stat_line < "${pdir}/missing_stat"; } 2>/dev/null || true`], { encoding: 'utf8' });
    assert.equal(statCmd.status, 0);
    assert.equal(statCmd.stderr, '');
    const cmdlineCmd = spawnSync('bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c', `cmdline="$({ tr '\\0' ' ' < "${pdir}/missing_cmdline"; } 2>/dev/null || true)"`], { encoding: 'utf8' });
    assert.equal(cmdlineCmd.status, 0);
    assert.equal(cmdlineCmd.stderr, '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cmd/main start_process tolerates empty cmdline during fork/exec window', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-cmdmain-race-'));
  let startedPid = 0;
  try {
    const serverScript = `
      import fs from 'node:fs';
      import net from 'node:net';
      const sock = process.env.TRIM_APPDEST + '/app.sock';
      try { fs.unlinkSync(sock); } catch {}
      const srv = net.createServer();
      setTimeout(() => srv.listen(sock), 450);
      process.on('SIGTERM', () => { srv.close(); process.exit(0); });
    `;
    const { pkgvar, appdest } = makeFakeInstall(root, serverScript);
    const counterFile = path.join(root, 'tr-count');
    fs.writeFileSync(counterFile, '0');
    const fnScript = loadCmdMainFunctionsScript();

    // Override tr only for cmdline reads: return empty string on the first 2 reads to simulate fork-before-exec
    const harness = `
set -euo pipefail
REAL_TR="$(command -v tr)"
${fnScript}
tr() {
  if [ "$1" = "\\0" ] && [ "$2" = " " ]; then
    local n
    n="$(cat "${counterFile}")"
    echo "$((n + 1))" > "${counterFile}"
    if [ "$n" -lt 2 ]; then
      cat >/dev/null
      return 0
    fi
  fi
  "\${REAL_TR}" "$@"
}
start_process
`;
    const res = spawnSync('bash', ['-c', harness], {
      env: {
        ...process.env,
        TRIM_PKGVAR: pkgvar,
        TRIM_APPDEST: appdest,
        ORCA_STARTUP_WAIT_ROUNDS: '25',
      },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, `expected start_process success, stderr=${res.stderr}`);
    assert.ok(Number(fs.readFileSync(counterFile, 'utf8').trim()) >= 2);
    startedPid = Number(fs.readFileSync(path.join(pkgvar, 'app.pid'), 'utf8').trim());
    assert.ok(startedPid > 0 && isPidAlive(startedPid));
  } finally {
    if (startedPid > 0) {
      try { process.kill(startedPid, 'SIGKILL'); } catch {}
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cmd/main start_process cleans up child and orcad on timeout and crash failure paths', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-cmdmain-fail-'));
  const pidsToReap = [];
  try {
    const serverScript = `
      import fs from 'node:fs';
      import path from 'node:path';
      import { spawn } from 'node:child_process';
      const orcadEntry = path.join(process.env.TRIM_APPDEST, 'server', 'orcad', 'out', 'cli', 'index.js');
      const child = spawn(process.execPath, [orcadEntry], { detached: true, stdio: 'ignore' });
      child.unref();
      fs.writeFileSync(path.join(process.env.TRIM_PKGVAR, 'orcad.pid'), String(child.pid));
      fs.writeFileSync(path.join(process.env.TRIM_PKGVAR, 'console.pid'), String(process.pid));
      if (process.env.FAKE_MODE === 'crash') {
        setTimeout(() => process.exit(1), 50);
      } else {
        // Ignore SIGTERM so test verifies SIGKILL escalation as well
        process.on('SIGTERM', () => {});
        setInterval(() => {}, 10000);
      }
    `;
    const { pkgvar, appdest } = makeFakeInstall(root, serverScript);
    const pidFile = path.join(pkgvar, 'app.pid');
    const sockFile = path.join(appdest, 'app.sock');

    // 1) Timeout path: child ignores SIGTERM, still killed along with orcad before app.pid removal
    const timeoutRes = spawnSync('bash', [cmdMainPath, 'start'], {
      env: {
        ...process.env,
        TRIM_PKGVAR: pkgvar,
        TRIM_APPDEST: appdest,
        ORCA_STARTUP_WAIT_ROUNDS: '5',
      },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.notEqual(timeoutRes.status, 0);
    assert.match(timeoutRes.stderr, /Socket 没有就绪/);
    assert.equal(fs.existsSync(pidFile), false);
    assert.equal(fs.existsSync(sockFile), false);
    const cPid1 = Number(fs.readFileSync(path.join(pkgvar, 'console.pid'), 'utf8').trim());
    const oPid1 = Number(fs.readFileSync(path.join(pkgvar, 'orcad.pid'), 'utf8').trim());
    pidsToReap.push(cPid1, oPid1);
    assert.equal(await waitForExit(cPid1), true, 'hung console process must be killed on timeout');
    assert.equal(await waitForExit(oPid1), true, 'associated orcad process must be killed on timeout');

    // 2) Immediate crash path: orcad spawned before crash must also be cleaned up
    const crashRes = spawnSync('bash', [cmdMainPath, 'start'], {
      env: {
        ...process.env,
        TRIM_PKGVAR: pkgvar,
        TRIM_APPDEST: appdest,
        FAKE_MODE: 'crash',
        ORCA_STARTUP_WAIT_ROUNDS: '25',
      },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.notEqual(crashRes.status, 0);
    assert.match(crashRes.stderr, /启动失败/);
    assert.equal(fs.existsSync(pidFile), false);
    const oPid2 = Number(fs.readFileSync(path.join(pkgvar, 'orcad.pid'), 'utf8').trim());
    pidsToReap.push(oPid2);
    assert.equal(await waitForExit(oPid2), true, 'orphaned orcad must be killed on crash failure');
  } finally {
    for (const p of pidsToReap) {
      if (p > 0) {
        try { process.kill(p, 'SIGKILL'); } catch {}
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cmd/main start_process cleans up pre-existing orphans before launching new instance', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-cmdmain-orphan-'));
  const pidsToReap = [];
  try {
    const serverScript = `
      import fs from 'node:fs';
      import net from 'node:net';
      if (process.env.FAKE_MODE === 'orphan') {
        setInterval(() => {}, 10000);
      } else {
        const sock = process.env.TRIM_APPDEST + '/app.sock';
        try { fs.unlinkSync(sock); } catch {}
        const srv = net.createServer();
        srv.listen(sock);
        process.on('SIGTERM', () => { srv.close(); process.exit(0); });
      }
    `;
    const { pkgvar, appdest } = makeFakeInstall(root, serverScript);
    const orcadEntry = path.join(pkgvar, 'server', 'orcad', 'out', 'cli', 'index.js');
    fs.mkdirSync(path.dirname(orcadEntry), { recursive: true });
    fs.writeFileSync(orcadEntry, 'setInterval(() => {}, 10000);\n');

    // Spawn lingering orphan console/server.mjs and pkgvar orcad with NO app.pid
    const orphanConsole = spawn(process.execPath, [path.join(appdest, 'console', 'server.mjs')], {
      env: { ...process.env, TRIM_PKGVAR: pkgvar, TRIM_APPDEST: appdest, FAKE_MODE: 'orphan' },
      detached: true,
      stdio: 'ignore',
    });
    orphanConsole.unref();
    const orphanOrcad = spawn(process.execPath, [orcadEntry], {
      detached: true,
      stdio: 'ignore',
    });
    orphanOrcad.unref();
    pidsToReap.push(orphanConsole.pid, orphanOrcad.pid);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(isPidAlive(orphanConsole.pid), true);
    assert.equal(isPidAlive(orphanOrcad.pid), true);

    const startRes = spawnSync('bash', [cmdMainPath, 'start'], {
      env: {
        ...process.env,
        TRIM_PKGVAR: pkgvar,
        TRIM_APPDEST: appdest,
        FAKE_MODE: 'serve',
        ORCA_STARTUP_WAIT_ROUNDS: '25',
      },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(startRes.status, 0, `expected start success, stderr=${startRes.stderr}`);
    assert.equal(await waitForExit(orphanConsole.pid), true, 'orphan console/server.mjs should be cleaned up');
    assert.equal(await waitForExit(orphanOrcad.pid), true, 'orphan orcad should be cleaned up');

    const newPid = Number(fs.readFileSync(path.join(pkgvar, 'app.pid'), 'utf8').trim());
    pidsToReap.push(newPid);
    assert.notEqual(newPid, orphanConsole.pid);
    assert.equal(isPidAlive(newPid), true);

    const statusRes = spawnSync('bash', [cmdMainPath, 'status'], {
      env: { ...process.env, TRIM_PKGVAR: pkgvar, TRIM_APPDEST: appdest },
      encoding: 'utf8',
    });
    assert.equal(statusRes.status, 0);

    execFileSync('bash', [cmdMainPath, 'stop'], {
      env: { ...process.env, TRIM_PKGVAR: pkgvar, TRIM_APPDEST: appdest },
      stdio: 'pipe',
    });
    assert.equal(await waitForExit(newPid), true);
  } finally {
    for (const p of pidsToReap) {
      if (p > 0) {
        try { process.kill(p, 'SIGKILL'); } catch {}
      }
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cmd/main concurrent start is serialized by flock (both succeed, one daemon)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-cmdmain-conc-'));
  try {
    const serverScript = `
      import fs from 'node:fs';
      import net from 'node:net';
      const sock = process.env.TRIM_APPDEST + '/app.sock';
      try { fs.unlinkSync(sock); } catch {}
      const srv = net.createServer();
      setTimeout(() => srv.listen(sock), 600);
      process.on('SIGTERM', () => { srv.close(); process.exit(0); });
    `;
    const { pkgvar, appdest } = makeFakeInstall(root, serverScript);
    const env = { ...process.env, TRIM_PKGVAR: pkgvar, TRIM_APPDEST: appdest, port: '26768', console_port: '26769' };
    const run = (arg) => new Promise((resolve) => {
      const p = spawn('bash', [cmdMainPath, arg], { env });
      let out = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { out += d; });
      p.on('close', (code) => resolve({ code, out }));
    });
    const [a, b] = await Promise.all([run('start'), run('start')]);
    assert.equal(a.code, 0, a.out);
    assert.equal(b.code, 0, b.out);
    const pid = Number(fs.readFileSync(path.join(pkgvar, 'app.pid'), 'utf8').trim());
    assert.ok(pid > 0 && isPidAlive(pid));
    const stop = await run('stop');
    assert.equal(stop.code, 0, stop.out);
    assert.ok(await waitForExit(pid));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('upgrade only removes a strictly older copy for a complete bundle', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'upgrade-copy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const app = path.join(root, 'app');
  const old = path.join(root, 'server');
  const next = path.join(app, 'server');
  fs.mkdirSync(old);
  fs.mkdirSync(next, { recursive: true });
  const run = (keep = true) => {
    execFileSync(path.join(__dirname, '../cmd/upgrade_callback'), {
      env: { ...process.env, TRIM_PKGVAR: root, TRIM_APPDEST: app },
    });
    assert.equal(fs.existsSync(old), keep);
  };
  fs.writeFileSync(path.join(old, 'VERSION'), '1.2.9');
  fs.writeFileSync(path.join(next, 'VERSION'), 'Orca v1.2.10\n');
  for (const item of ['bin/orca-ide', 'orcad/out/cli/index.js', 'runtimes/node/bin/node']) {
    run();
    const file = path.join(next, item);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '#!/bin/sh\n', { mode: 0o755 });
  }
  fs.unlinkSync(path.join(old, 'VERSION'));
  run();
  for (const version of ['bad', '1.2.9-beta', '1.2.10', '1.3.0']) {
    fs.writeFileSync(path.join(old, 'VERSION'), version);
    run();
  }
  fs.writeFileSync(path.join(old, 'VERSION'), '1.2.9');
  run(false);
});
