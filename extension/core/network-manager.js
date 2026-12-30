/**
 * Full Console & Network diagnostic manager over CDP.
 * v1.2.2 hardening:
 * - Explicit state machine ('starting' | 'active' | 'stopped') so pause during startup never leaks a persistent CDP lease!
 * - Preserves redirect chains and redacts CSRF/XSRF/access/bridge headers + URL query tokens.
 */

import { acquireDebugger, onDebuggerEvent, releaseDebugger, sendCdp } from './debugger-manager.js';

const MAX_CONSOLE = 250;
const MAX_NETWORK = 250;
const MAX_BODY_CHARS = 30000;
const SENSITIVE_HEADER_RE =
  /^(authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token|x-access-token|x-bridge-token|proxy-authorization|api-key)$/i;
const SENSITIVE_QUERY_RE = /^(token|access_token|id_token|api_key|apikey|key|secret|sig|signature|auth|password|passwd)$/i;

const monitors = new Map(); // tabId -> { state, console: [], network: [], reqIndex: Map<requestId, obj> }

function redactHeaders(headers) {
  if (!headers || typeof headers !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = SENSITIVE_HEADER_RE.test(k) ? '[REDACTED]' : String(v).slice(0, 300);
  }
  return out;
}

function redactUrl(rawUrl) {
  if (!rawUrl || !String(rawUrl).includes('?')) return rawUrl;
  try {
    const u = new URL(rawUrl);
    let mutated = false;
    for (const [k] of u.searchParams.entries()) {
      if (SENSITIVE_QUERY_RE.test(k)) {
        u.searchParams.set(k, '[REDACTED]');
        mutated = true;
      }
    }
    return mutated ? u.toString() : rawUrl;
  } catch {
    return rawUrl;
  }
}

function getOrCreateMonitor(tabId) {
  let mon = monitors.get(tabId);
  if (!mon) {
    mon = { state: 'stopped', console: [], network: [], reqIndex: new Map() };
    monitors.set(tabId, mon);
  }
  return mon;
}

function pushNetwork(mon, entry) {
  mon.network.push(entry);
  mon.reqIndex.set(entry.requestId, entry);
  while (mon.network.length > MAX_NETWORK) {
    const oldest = mon.network.shift();
    if (oldest) mon.reqIndex.delete(oldest.requestId);
  }
}

export function initNetworkListeners() {
  onDebuggerEvent((source, method, params) => {
    const tabId = source.tabId;
    if (!tabId) return;
    const mon = monitors.get(tabId);
    if (!mon || mon.state !== 'active') return;

    if (method === 'Runtime.consoleAPICalled') {
      const text = (params.args || [])
        .map((a) => (a.value !== undefined ? String(a.value) : a.description || a.type))
        .join(' ');
      mon.console.push({ ts: Date.now(), level: params.type || 'log', text: text.slice(0, 1200) });
      if (mon.console.length > MAX_CONSOLE) mon.console.shift();
    } else if (method === 'Runtime.exceptionThrown') {
      const details = params.exceptionDetails || {};
      const text = (details.exception && details.exception.description) || details.text || 'Uncaught exception';
      mon.console.push({ ts: Date.now(), level: 'error', text: String(text).slice(0, 1200) });
      if (mon.console.length > MAX_CONSOLE) mon.console.shift();
    } else if (method === 'Log.entryAdded' && params.entry) {
      mon.console.push({
        ts: Date.now(),
        level: params.entry.level || 'info',
        text: `${params.entry.source || ''}: ${params.entry.text || ''}`.slice(0, 1200),
      });
      if (mon.console.length > MAX_CONSOLE) mon.console.shift();
    } else if (method === 'Network.requestWillBeSent' && params.request) {
      const cleanUrl = redactUrl(params.request.url);
      const existing = mon.reqIndex.get(params.requestId);
      if (existing) {
        if (!existing.redirects) existing.redirects = [];
        existing.redirects.push({
          from: existing.url,
          status: params.redirectResponse ? params.redirectResponse.status : 302,
        });
        existing.url = cleanUrl;
        existing.method = params.request.method || existing.method;
      } else {
        pushNetwork(mon, {
          requestId: params.requestId,
          startedAt: Date.now(),
          method: params.request.method || 'GET',
          url: cleanUrl,
          type: params.type || '',
          requestHeaders: redactHeaders(params.request.headers),
          hasPostData: Boolean(params.request.hasPostData || params.request.postData),
          status: null,
          statusText: '',
          mimeType: '',
          failed: false,
          errorText: '',
          durationMs: null,
        });
      }
    } else if (method === 'Network.responseReceived' && params.response) {
      const r = params.response;
      const cleanUrl = redactUrl(r.url);
      let entry = mon.reqIndex.get(params.requestId);
      if (!entry) {
        entry = {
          requestId: params.requestId,
          startedAt: Date.now(),
          method: 'GET',
          url: cleanUrl,
          type: params.type || '',
          requestHeaders: {},
          hasPostData: false,
        };
        pushNetwork(mon, entry);
      }
      entry.url = cleanUrl || entry.url;
      entry.status = r.status;
      entry.statusText = r.statusText || '';
      entry.mimeType = r.mimeType || '';
      entry.responseHeaders = redactHeaders(r.headers);
      entry.failed = r.status >= 400;
    } else if (method === 'Network.loadingFinished') {
      const entry = mon.reqIndex.get(params.requestId);
      if (entry) {
        entry.durationMs = Date.now() - (entry.startedAt || Date.now());
        entry.encodedDataLength = params.encodedDataLength;
      }
    } else if (method === 'Network.loadingFailed') {
      let entry = mon.reqIndex.get(params.requestId);
      if (!entry) {
        entry = {
          requestId: params.requestId,
          startedAt: Date.now(),
          method: 'UNKNOWN',
          url: '(unknown)',
          type: params.type || '',
        };
        pushNetwork(mon, entry);
      }
      entry.failed = true;
      entry.errorText = params.errorText || 'Network loading failed';
      entry.durationMs = Date.now() - (entry.startedAt || Date.now());
    }
  });

  chrome.debugger.onDetach.addListener((source) => {
    if (source.tabId && monitors.has(source.tabId)) {
      monitors.get(source.tabId).state = 'stopped';
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    monitors.delete(tabId);
  });
}

export async function startMonitor(tabId, dialogPolicy = 'dismiss') {
  const mon = getOrCreateMonitor(tabId);
  if (mon.state === 'active') return { tabId, attached: true };
  mon.state = 'starting';

  await acquireDebugger(tabId, { persistent: true, dialogPolicy });
  try {
    await sendCdp(tabId, 'Runtime.enable');
    await sendCdp(tabId, 'Log.enable');
    await sendCdp(tabId, 'Network.enable');
    // If paused/stopped while async CDP enable was in flight, immediately release!
    if (mon.state !== 'starting') {
      await releaseDebugger(tabId, { persistent: true });
      return { tabId, attached: false, message: 'Monitor cancelled during startup (paused).' };
    }
    mon.state = 'active';
    return { tabId, attached: true, message: 'Console & network monitor attached.' };
  } catch (err) {
    mon.state = 'stopped';
    await releaseDebugger(tabId, { persistent: true });
    throw err;
  }
}

export async function stopMonitor(tabId) {
  const mon = monitors.get(tabId);
  if (mon) mon.state = 'stopped';
  monitors.delete(tabId);
  await releaseDebugger(tabId, { persistent: true });
  return { tabId, attached: false, message: 'Detached console/network monitor.' };
}

export function clearMonitor(tabId) {
  const mon = monitors.get(tabId);
  if (mon) {
    mon.console = [];
    mon.network = [];
    mon.reqIndex.clear();
  }
  return { tabId, cleared: true };
}

export async function pauseAllMonitors() {
  for (const [tabId, mon] of monitors.entries()) {
    if (mon.state === 'active' || mon.state === 'starting') {
      mon.state = 'stopped';
      await releaseDebugger(tabId, { persistent: true });
    }
  }
}

export async function getMonitorData(tabId, params = {}) {
  const mon = getOrCreateMonitor(tabId);
  if (mon.state !== 'active') {
    await startMonitor(tabId, params.dialogPolicy || 'dismiss');
  }

  const limit = Number(params.limit || 50);
  let consoleList = mon.console;
  let networkList = mon.network;

  if (params.urlPattern) {
    let re = null;
    const pat = String(params.urlPattern);
    if (pat.startsWith('/') && pat.lastIndexOf('/') > 0) {
      const last = pat.lastIndexOf('/');
      try {
        re = new RegExp(pat.slice(1, last), pat.slice(last + 1) || 'i');
      } catch {
        re = null;
      }
    }
    networkList = networkList.filter((n) => {
      const u = String(n.url || '');
      return re ? re.test(u) : u.toLowerCase().includes(pat.toLowerCase());
    });
  }

  if (params.onlyErrors) {
    consoleList = consoleList.filter((c) => c.level === 'error' || c.level === 'warning');
    networkList = networkList.filter((n) => n.failed);
  }

  return {
    tabId,
    attached: mon.state === 'active',
    console: consoleList.slice(-limit),
    network: networkList.slice(-limit).map((n) => ({
      requestId: n.requestId,
      method: n.method,
      url: n.url,
      status: n.status,
      statusText: n.statusText,
      mimeType: n.mimeType,
      type: n.type,
      failed: n.failed,
      errorText: n.errorText || undefined,
      durationMs: n.durationMs,
      hasPostData: n.hasPostData,
      redirects: n.redirects || undefined,
    })),
  };
}

export async function getRequestBody(tabId, requestId) {
  if (!requestId) throw new Error('requestId is required for action="get_body".');
  const mon = monitors.get(tabId);
  if (!mon || mon.state !== 'active') {
    throw new Error('Network monitor is not attached on this tab. Call action="start" first.');
  }

  const entry = mon.reqIndex.get(requestId) || { requestId };
  let responseBody = null;
  let originalLength = 0;
  let truncated = false;
  let base64Encoded = false;
  let responseError = null;
  try {
    const res = await sendCdp(tabId, 'Network.getResponseBody', { requestId });
    base64Encoded = Boolean(res.base64Encoded);
    const full = res.body ? String(res.body) : '';
    originalLength = full.length;
    truncated = full.length > MAX_BODY_CHARS;
    responseBody = truncated ? full.slice(0, MAX_BODY_CHARS) : full;
  } catch (err) {
    responseError = err.message;
  }

  let postData = null;
  if (entry.hasPostData) {
    try {
      const pd = await sendCdp(tabId, 'Network.getRequestPostData', { requestId });
      postData = pd.postData ? String(pd.postData).slice(0, MAX_BODY_CHARS) : null;
    } catch {
      postData = null;
    }
  }

  return {
    tabId,
    requestId,
    method: entry.method,
    url: entry.url,
    status: entry.status,
    requestHeaders: entry.requestHeaders,
    responseHeaders: entry.responseHeaders,
    postData,
    responseBody,
    originalLength,
    truncated,
    base64Encoded,
    responseError,
  };
}
