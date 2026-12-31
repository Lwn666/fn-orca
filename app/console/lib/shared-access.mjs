import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { WorkspaceError, folders } from './workspace.mjs';

// Capture once before server startup. No spawned runtime or agent inherits this credential.
const credential = process.env.TRIM_API_TOKEN;
delete process.env.TRIM_API_TOKEN;

export function queryShared(token = credential, request = http.request) {
  const unavailable = new WorkspaceError(
    '无法查询飞牛共享授权。请确认系统版本、应用授权和网关状态，再刷新授权。'
  );
  if (!token) return Promise.reject(unavailable);
  const reqId = randomUUID();
  return new Promise((resolve, reject) => {
    const fail = () => reject(unavailable);
    const req = request(
      {
        socketPath: '/var/run/trim_open_gateway_apiscope.socket',
        path: '/api/v1/trimapp',
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('error', fail);
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length > 1024 * 1024) {
            fail();
            req.destroy();
          }
        });
        res.on('end', () => {
          try {
            const result = JSON.parse(body);
            const paths = result.data?.paths;
            if (
              res.statusCode !== 200 ||
              result.reqId !== reqId ||
              result.code !== 0 ||
              !Array.isArray(paths) ||
              !paths.every((p) => typeof p === 'string')
            )
              return fail();
            resolve(paths);
          } catch {
            fail();
          }
        });
      }
    );
    const timer = setTimeout(() => {
      fail();
      req.destroy();
    }, 4000);
    req.once('close', () => {
      clearTimeout(timer);
      fail();
    });
    req.on('error', fail);
    req.end(
      JSON.stringify({
        reqId,
        req: 'trim.file.getSharedAccessibleFolders',
        appName: 'orca-console',
        data: {},
      })
    );
  }).catch(() => {
    throw unavailable;
  });
}

// Configured app shares are independent of administrator grants. Never reuse
// TRIM_DATA_ACCESSIBLE_PATHS after revocation, including during gateway outages.
export async function authorizedFolders(
  action,
  path,
  query = queryShared,
  shares = process.env.TRIM_DATA_SHARE_PATHS
) {
  const appRoots = (shares || '').split(':');
  let grants, warning;
  try {
    grants = await query();
  } catch (err) {
    grants = [];
    warning = err.message;
  }
  try {
    const result = folders(action, path, [...appRoots, ...grants]);
    return { ...result, warning };
  } catch (err) {
    if (warning) throw new WorkspaceError(warning);
    throw err;
  }
}
