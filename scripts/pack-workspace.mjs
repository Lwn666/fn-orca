// Build only. Node parses the pinned modules; nothing here links or executes them.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SourceTextModule } from 'node:vm';
import { loadRenderer } from '../app/console/lib/web-workspace.mjs';
import { packDigest } from '../app/console/lib/workspace-startup.mjs';
import { views } from './workspace-entries.mjs';

const roots = ['web-4c8BIWkR', ...views];
const renderer = loadRenderer('app/server');
assert(renderer, 'Expected the intact official web renderer');
const pending = new Set(roots.map(name => name + '.js'));
const modules = {};
const parse = source => new SourceTextModule(source).moduleRequests.map(item => item.specifier);
for (const name of pending) {
  const key = 'assets/' + name;
  assert(Object.hasOwn(renderer.hashes, key));
  const source = fs.readFileSync(path.join(renderer.root, key), 'utf8');
  const deps = parse(source);
  for (const dep of deps) {
    assert.match(dep, /^\.\/[\w.-]+\.js$/);
    pending.add(dep.slice(2));
  }
  // Blob URLs have no relative base. Only relocate the compiler's simple,
  // leading static import declarations. Keep URL-sensitive modules on HTTPS.
  if (source.length > 65536 || /\bimport\s*[.(]/.test(source)) continue;
  const declarations = /import(?:\{[^{};]*\}from)?"\.\/([\w.-]+\.js)";/y;
  let offset = 0, prefix = '', match;
  while ((match = declarations.exec(source))) {
    prefix += match[0].replace('"./', '"fn-web/');
    offset = declarations.lastIndex;
  }
  const moved = prefix + source.slice(offset);
  if (offset === 0 && deps.length) continue;
  const relocated = parse(moved);
  if (relocated.some(dep => !dep.startsWith('fn-web/'))) continue;
  assert.deepEqual(relocated, deps.map(dep => 'fn-web/' + dep.slice(2)));
  modules[name] = moved;
}
const bytes = Buffer.from(JSON.stringify(Object.fromEntries(Object.keys(modules).sort().map(k => [k, modules[k]]))));
const digest = crypto.createHash('sha256').update(bytes).digest('hex');
console.log('Workspace modules:', Object.keys(modules).length, 'bytes:', bytes.length, 'sha256:', digest);
assert.equal(digest, packDigest, 'Unexpected startup pack; review before updating the pin');
if (!renderer.pack) fs.writeFileSync('app/server/fn-web/startup.json', bytes, { flag: 'wx' });
