// One 128-stream browser burst plus overlap, with room for control and
// upgraded connections. Admission at accept time cannot distinguish routes.
export const connectionLimit = 256;
export const assetLimit = 192;

export const transferLimit = 16;

export function monitorGateway(server, isAsset, report) {
  server.maxConnections = connectionLimit;
  let sockets = 0, active = 0, timer;
  const stats = { peak: 0, drop: 0, entered: 0, finished: 0, failed5xx: 0, earlyClose: 0, busy: 0,
    forbidden: 0, other4xx: 0, peakActive: 0, peakQueued: 0 };
  function signal() {
    if (!report || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      report({ ...stats });
    }, 10000);
    timer.unref();
  }
  server.on('connection', socket => {
    stats.peak = Math.max(stats.peak, ++sockets);
    socket.once('close', () => sockets--);
  });
  server.on('drop', () => { stats.drop++; signal(); });
  // Hold a slot through response close to bound buffers for slow clients.
  const queue = new Set();
  let transfers = 0;
  function dispatch(req, res, serve) {
    if (!isAsset(req)) return serve();
    // Presence is positive evidence only: a proxy can strip this header.
    res.setHeader('X-Orca-Workspace', 'console');
    res.setHeader('Cache-Control', 'private, no-store');
    stats.entered++;
    const allowed = active < assetLimit;
    function start() {
      transfers++;
      serve();
    }
    function finished() {
      stats.finished++;
      if (res.statusCode >= 500) stats.failed5xx++;
      else if (res.statusCode === 403) stats.forbidden++;
      else if (res.statusCode >= 400) stats.other4xx++;
      if (res.statusCode >= 400) signal();
    }
    res.once('finish', finished);
    res.once('close', () => {
      // A cancelled transfer or queued request may never emit finish.
      res.off('finish', finished);
      if (allowed) {
        active--;
        if (!queue.delete(start)) {
          transfers--;
          const next = queue.values().next().value;
          if (next) {
            queue.delete(next);
            next();
          }
        }
      }
      if (!res.writableFinished) { stats.earlyClose++; signal(); }
    });
    if (!allowed) {
      stats.busy++;
      return res.writeHead(503, { Connection: 'close', 'Cache-Control': 'no-store' }).end();
    }
    stats.peakActive = Math.max(stats.peakActive, ++active);
    if (transfers < transferLimit) start();
    else {
      queue.add(start);
      stats.peakQueued = Math.max(stats.peakQueued, queue.size);
    }
  }
  // Only returned in the trusted owner's workspace status. No per-URL state.
  function snapshot() {
    const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
    return { ...stats, active, queued: queue.size, transfers, sockets,
      uptimeSeconds: Math.floor(process.uptime()), rss, heapUsed, external, arrayBuffers };
  }
  return { dispatch, stats, snapshot };
}
