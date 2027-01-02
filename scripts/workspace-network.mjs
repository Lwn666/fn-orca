import { setTimeout as wait } from 'node:timers/promises';

// Navigation can throw before the normal network drain. Always detach just this
// observation's listeners, even if the page or its CDP session has gone away.
export async function observeNavigation(cdp, prefix, navigate) {
  const stop = observeResources(cdp, prefix);
  let result;
  try {
    result = await navigate();
  } catch (error) {
    await stop(0);
    throw error;
  }
  return { result, resources: await stop() };
}

// One CDP observation per navigation. Enable Network and Runtime before calling.
// Keep only request IDs and static filenames in memory. Do not store exception
// messages, stack traces, response objects or headers.
export function observeResources(cdp, prefix) {
  const pending = new Map();
  const failed = new Set();
  const counts = {
    started: 0, ok: 0, failed: 0, canceled: 0, reset: 0, otherNetworkError: 0,
    scriptFailed: 0, packFailed: 0, documentFailed: 0, refetched: 0, recovered: 0,
    http403: 0, other4xx: 0, http500: 0, http502: 0, http503: 0, other5xx: 0,
    markedOk: 0, marked403: 0, marked5xx: 0, redirected: 0, exceptions: 0,
  };
  function response(row, { status, headers = {} }) {
    row.status = status;
    row.marked = Object.entries(headers).some(([k, v]) => k.toLowerCase() === 'x-orca-workspace' && v === 'console');
    if ([403, 500, 502, 503].includes(status)) counts['http' + status]++;
    else if (status >= 500) counts.other5xx++;
    else if (status >= 400) counts.other4xx++;
    if (row.marked && status === 403) counts.marked403++;
    if (row.marked && status >= 500) counts.marked5xx++;
  }
  function finish(id, failure) {
    const row = pending.get(id);
    if (!row) return;
    pending.delete(id);
    if (!failure && row.status >= 200 && row.status < 300) {
      counts.ok++;
      if (row.marked) counts.markedOk++;
      if (row.retry && failed.delete(row.name)) counts.recovered++;
      return;
    }
    counts.failed++; // Count only once even if HTTP 403 also causes ERR_ABORTED.
    if (failure) counts[failure]++;
    if (row.name.endsWith('.js') || row.name.endsWith('.mjs')) counts.scriptFailed++;
    if (row.name === 'startup.json') counts.packFailed++;
    if (row.name === 'web-index.html') counts.documentFailed++;
    failed.add(row.name);
  }
  const handlers = {
    requestWillBeSent({ requestId, request, redirectResponse }) {
      if (redirectResponse && pending.has(requestId)) finish(requestId, 'redirected');
      if (!request.url.startsWith(prefix)) return;
      const match = request.url.slice(prefix.length).match(/^[^/?#]+\/(assets\/[\w.-]+|startup\.json|web-index\.html)(?:[?#]|$)/);
      if (!match) return;
      const name = match[1];
      const retry = failed.has(name);
      if (retry) counts.refetched++;
      counts.started++;
      pending.set(requestId, { name, retry });
    },
    responseReceived({ requestId, response: data }) {
      const row = pending.get(requestId);
      if (row) response(row, data);
    },
    loadingFailed({ requestId, canceled, errorText }) {
      finish(requestId, canceled ? 'canceled' : errorText === 'net::ERR_CONNECTION_RESET' ? 'reset' : 'otherNetworkError');
    },
    loadingFinished({ requestId }) { finish(requestId); },
  };
  const onException = () => { counts.exceptions++; };
  cdp.on('Runtime.exceptionThrown', onException);
  for (const [event, fn] of Object.entries(handlers)) cdp.on('Network.' + event, fn);
  return async (drainMs = 1500) => {
    // DOM readiness and Playwright's load states may precede the final CDP
    // notifications. Do not retry requests or discard any that remain pending.
    const deadline = performance.now() + drainMs;
    while (pending.size && performance.now() < deadline) await wait(25);
    cdp.off('Runtime.exceptionThrown', onException);
    for (const [event, fn] of Object.entries(handlers)) cdp.off('Network.' + event, fn);
    return { ...counts, pending: pending.size, unresolvedAssets: failed.size };
  };
}
