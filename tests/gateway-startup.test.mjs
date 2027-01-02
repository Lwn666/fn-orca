import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';

const entry = new URL('../app/console/server.mjs', import.meta.url).href;

// The mask belongs to a process, not a thread. Instrument only the throwaway
// console process; the CLI below is a real exec, not a mocked spawn result.
async function exercise(mask, fault = '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-init-'));
  const app = path.join(root, 'app');
  const sock = path.join(app, 'app.sock');
  const bin = path.join(app, 'server/bin/orca-ide');
  const home = path.join(root, 'var/home');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, `#!/bin/sh
set -eu
umask > "$HOME/mask.tmp"
mkdir "$HOME/probe"
mv "$HOME/mask.tmp" "$HOME/first-mask"
${fault ? 'exit 0' : 'exec sleep 15'}
`, { mode: 0o700 });
  const script = `
    import net from 'node:net';
    import fs from 'node:fs';
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const sock = process.env.CONSOLE_SOCK;
    const fault = ${JSON.stringify(fault)};
    process.umask(${mask});
    const report = { spawns: 0 };
    process.on('exit', () => {
      report.exitMask = process.umask();
      fs.writeFileSync('result.json', JSON.stringify(report));
    });
    const spawn = child.spawn;
    child.spawn = function(file, ...args) {
      if (file === ${JSON.stringify(bin)}) {
        report.spawns++;
        report.launchMode = fs.existsSync(sock) ? fs.statSync(sock).mode & 0o777 : null;
      }
      return spawn(file, ...args);
    };
    const listen = net.Server.prototype.listen;
    net.Server.prototype.listen = function (address, ...args) {
      if (address === sock) {
        if (fault === 'throw') throw Error('fixture: synchronous bind error');
        if (fault === 'error') {
          setImmediate(() => this.emit('error', Error('fixture: asynchronous bind error')));
          return this;
        }
        this.prependOnceListener('listening', () => { report.initialMode = fs.statSync(sock).mode & 0o777; });
      }
      return listen.call(this, address, ...args);
    };
    const chmod = fs.chmodSync;
    fs.chmodSync = (file, mode) => {
      if (file === sock) {
        if (fault === 'chmod') throw Error('fixture: chmod error');
        if (fault === 'mode') return chmod(file, 0o600);
      }
      return chmod(file, mode);
    };
    syncBuiltinESMExports();
    await import(${JSON.stringify(entry)});
  `;
  const proc = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: root, stdio: 'ignore', env: {
      PATH: process.env.PATH, HOME: root, TRIM_APPDEST: app, TRIM_PKGVAR: path.join(root, 'var'), CONSOLE_SOCK: sock,
    },
  });
  const exit = once(proc, 'exit');
  const timer = setTimeout(() => proc.kill('SIGKILL'), 12000);
  try {
    const marker = path.join(home, 'first-mask');
    while (proc.exitCode === null && !proc.signalCode && !fs.existsSync(marker)) await wait(20);
    const childStarted = fs.existsSync(marker);
    if (childStarted) proc.kill('SIGTERM');
    const [code] = await exit;
    const report = JSON.parse(fs.readFileSync(path.join(root, 'result.json'), 'utf8'));
    assert.equal(report.exitMask, mask, 'restore the original mask even on bind failure');
    assert.equal(fs.existsSync(sock), false, 'socket left after exit');
    if (fault) {
      assert.equal(code, 1);
      assert.equal(report.spawns, 0, 'must not launch Orca on a failed gateway');
      return;
    }
    assert.equal(code, 0);
    assert.equal(report.spawns, 1);
    assert.equal(report.launchMode, 0o660);
    assert.equal(parseInt(fs.readFileSync(marker, 'utf8').trim(), 8), mask, 'first real CLI inherited the wrong mask');
    assert.equal(fs.statSync(path.join(home, 'probe')).mode & 0o777, 0o777 & ~mask);
    assert.equal(report.initialMode & ~0o660, 0, 'socket was exposed before chmod');
  } finally {
    clearTimeout(timer);
    if (proc.exitCode === null && !proc.signalCode) { proc.kill('SIGTERM'); await exit; }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

for (const mask of [0o077, 0o022]) {
  test(`gateway restores parent umask ${mask.toString(8)} before first CLI and stops cleanly`, () => exercise(mask));
}
for (const fault of ['throw', 'error', 'chmod', 'mode']) {
  test(`gateway startup fails closed on ${fault} without starting Orca`, () => exercise(0o077, fault));
}
