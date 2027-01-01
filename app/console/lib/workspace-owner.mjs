import fs from 'node:fs';
import net from 'node:net';
import { atomicWrite } from './settings.mjs';

function validOrigin(origin) {
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && url.origin === origin;
  } catch { return false; }
}

function validOwner(owner) {
  return typeof owner === 'string' && /^[1-9]\d*$/.test(owner);
}

// Only the fnOS gateway's Unix listener may enroll an administrator.
// Never accept a UID from the form or infer HTTPS from forwarding headers.
export function gatewayAdmin(req) {
  const h = req.headers;
  return req.socket instanceof net.Socket && typeof req.socket.server?.address() === 'string'
    && h['x-trim-isadmin'] === 'true' && validOwner(h['x-trim-userid'])
    && !!h['x-trim-username']?.trim();
}

export function workspaceOwner(file) {
  let state = null;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o077) || st.size > 4096) throw Error();
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!validOwner(data.owner) || !validOrigin(data.origin) || typeof data.enabled !== 'boolean') throw Error();
    state = { owner: data.owner, origin: data.origin, enabled: data.enabled };
  } catch (error) {
    // Invalid settings cannot become a fresh claim by another administrator.
    if (error.code !== 'ENOENT') state = { invalid: true };
  }
  function allowed(req) {
    return gatewayAdmin(req) && (!state || state.owner === req.headers['x-trim-userid']);
  }
  function save(req, { enabled, origin }) {
    const h = req.headers;
    if (!allowed(req) || req.method !== 'POST' || h['x-orca-console'] !== '1'
      || h['sec-fetch-site'] !== 'same-origin' || !validOrigin(origin) || h.origin !== origin
      || typeof enabled !== 'boolean' || (state && state.origin !== origin)) return false;
    const url = new URL(origin);
    if (h.host !== url.host && h.host !== url.hostname) return false;
    if (enabled === !!state?.enabled) return false;
    const next = { owner: h['x-trim-userid'], origin, enabled };
    atomicWrite(file, JSON.stringify(next), 0o600);
    state = next;
    return true;
  }
  return { allowed, save, get: () => state };
}
