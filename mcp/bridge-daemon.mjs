import http from 'node:http';
import crypto from 'node:crypto';
import { acceptWebSocketUpgrade } from './ws-mini.mjs';
import { computeBuildHash, ensureLocalToken, timingSafeEqualStr } from './auth.mjs';

const HOST = '127.0.0.1';
const PORT = Number(process.env.TABPILOT_PORT || process.env.CHROME_BRIDGE_PORT || 19222);
const VERSION = '1.5.1';
const BUILD_HASH = computeBuildHash();
const KEEPALIVE_MS = 10000;
const PONG_TIMEOUT_MS = 8000;
const DEFAULT_CMD_TIMEOUT_MS = 35000;
const MAX_PENDING_REQUESTS = 64;
const ALLOW_TEST_CLIENT = process.env.TABPILOT_TEST_MODE === '1' || process.env.CHROME_BRIDGE_TEST_MODE === '1';

// Generate token BEFORE server.listen so clients never race on /health vs token file
const authData = ensureLocalToken(PORT);

// Multi-browser / multi-profile registry (prevents infinite kick storms across Chrome Profiles / Edge!)
// browserKey -> { key, ws, epoch, info, waitingPongSince }
const browsers = new Map();
const tabToBrowser = new Map(); // tabId -> browserKey for automatic multi-profile routing
let defaultBrowserKey = null;
let epochSeq = 0;

// requestId -> { resolve, reject, timer, epoch, browserKey, sessionId, method }
const pendingRequests = new Map();

function getConnectedBrowsers() {
  const list = [];
  for (const b of browsers.values()) {
    if (b.ws.readyState === 1) list.push(b);
  }
  return list;
}

function getActiveBrowser(preferredKey = null, fallbackTabId = null) {
  if (preferredKey) {
    if (browsers.has(preferredKey)) {
      const b = browsers.get(preferredKey);
      if (b.ws.readyState === 1) return b;
    }
    // Also allow matching by suffix (raw browserId or browserLabel)
    for (const b of browsers.values()) {
      if (
        b.ws.readyState === 1 &&
        (b.key.endsWith(`:${preferredKey}`) ||
          b.info.browserId === preferredKey ||
          b.info.browserLabel === preferredKey)
      ) {
        return b;
      }
    }
  }
  if (typeof fallbackTabId === 'number' && tabToBrowser.has(fallbackTabId)) {
    const mappedKey = tabToBrowser.get(fallbackTabId);
    const b = browsers.get(mappedKey);
    if (b && b.ws.readyState === 1) return b;
  }
  if (defaultBrowserKey && browsers.has(defaultBrowserKey)) {
    const b = browsers.get(defaultBrowserKey);
    if (b.ws.readyState === 1) return b;
  }
  for (const b of browsers.values()) {
    if (b.ws.readyState === 1) {
      defaultBrowserKey = b.key;
      return b;
    }
  }
  return null;
}

function rejectPendingByFilter(predicate, reason) {
  for (const [id, entry] of pendingRequests.entries()) {
    if (predicate(entry)) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pendingRequests.delete(id);
    }
  }
}

function sendCancelToBrowser(browserKey, id, reason = 'cancelled') {
  const b = browsers.get(browserKey);
  if (b && b.ws.readyState === 1) {
    b.ws.sendJSON({ type: 'cancel', id, reason });
  }
}

function sendCommandToExtension(method, params = {}, options = {}) {
  const timeoutMs = Number(options.timeoutMs) || DEFAULT_CMD_TIMEOUT_MS;
  const requestId = options.requestId || crypto.randomUUID();
  const sessionId = options.sessionId || 'default';
  const hintTabId =
    typeof params.tabId === 'number'
      ? params.tabId
      : Array.isArray(params.tabIds) && typeof params.tabIds[0] === 'number'
        ? params.tabIds[0]
        : null;
  const target = getActiveBrowser(options.browserId || params.browserId || null, hintTabId);

  if (!target) {
    return Promise.reject(
      new Error(
        'TabPilot extension is not connected. Open Chrome/Chromium and make sure the "TabPilot" extension is loaded from the extension/ directory.'
      )
    );
  }

  if (pendingRequests.size >= MAX_PENDING_REQUESTS) {
    return Promise.reject(new Error('Too many concurrent TabPilot requests in flight.'));
  }

  const epoch = target.epoch;
  const browserKey = target.key;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingRequests.delete(requestId);
      sendCancelToBrowser(browserKey, requestId, 'timeout');
      reject(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for TabPilot extension response to "${method}" (cancel signal sent).`
        )
      );
    }, timeoutMs);

    pendingRequests.set(requestId, { resolve, reject, timer, epoch, browserKey, sessionId, method });
    const sent = target.ws.sendJSON({
      type: 'cmd',
      id: requestId,
      epoch,
      sessionId,
      method,
      params,
      deadline: Date.now() + timeoutMs,
    });
    if (!sent) {
      clearTimeout(timer);
      pendingRequests.delete(requestId);
      reject(new Error('Failed to write command to TabPilot extension WebSocket.'));
    }
  });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 20 * 1024 * 1024) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function isBrowserOriginRequest(req) {
  return Boolean(
    req.headers.origin !== undefined ||
      req.headers['sec-fetch-mode'] !== undefined ||
      req.headers['sec-fetch-site'] !== undefined ||
      req.headers['sec-fetch-dest'] !== undefined
  );
}

function isValidLocalHost(req) {
  const host = String(req.headers.host || '').trim().toLowerCase();
  return host === `127.0.0.1:${PORT}` || host === `localhost:${PORT}`;
}

function isAuthorized(req) {
  const token = String(req.headers['x-bridge-token'] || '');
  return Boolean(authData && timingSafeEqualStr(token, authData.token));
}

function summarizeBrowsers() {
  const list = [];
  for (const b of browsers.values()) {
    list.push({
      browserId: b.key,
      isDefault: b.key === defaultBrowserKey,
      connected: b.ws.readyState === 1,
      ...b.info,
    });
  }
  return list;
}

const server = http.createServer(async (req, res) => {
  if (!isValidLocalHost(req) || isBrowserOriginRequest(req)) {
    return sendJson(res, 403, { ok: false, error: 'Forbidden host or browser-origin request' });
  }

  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    const active = getActiveBrowser();
    return sendJson(res, 200, {
      ok: true,
      service: 'tabpilot-daemon',
      version: VERSION,
      buildHash: BUILD_HASH,
      port: PORT,
      pid: process.pid,
      extension: active
        ? { ...active.info, browserId: active.key, connected: true }
        : { connected: false, extensionId: null, version: null, paused: false },
      browsers: summarizeBrowsers(),
    });
  }

  if (!isAuthorized(req)) {
    return sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid or missing X-Bridge-Token' });
  }

  if (req.method === 'POST') {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.startsWith('application/json')) {
      return sendJson(res, 415, { ok: false, error: 'Content-Type must be application/json' });
    }
  }

  if (req.method === 'POST' && url.pathname === '/shutdown') {
    sendJson(res, 200, { ok: true, shuttingDown: true, pid: process.pid });
    setTimeout(() => {
      rejectPendingByFilter(() => true, 'Daemon shutting down for upgrade');
      for (const b of browsers.values()) {
        try {
          b.ws.close(1001, 'Daemon restarting');
        } catch {
          // ignore
        }
      }
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 500).unref();
    }, 30);
    return;
  }

  if (req.method === 'POST' && url.pathname === '/cancel') {
    try {
      const { requestId, sessionId } = await readJsonBody(req);
      let cancelled = 0;
      for (const [id, entry] of pendingRequests.entries()) {
        if ((requestId && id === requestId) || (sessionId && !requestId && entry.sessionId === sessionId)) {
          clearTimeout(entry.timer);
          pendingRequests.delete(id);
          sendCancelToBrowser(entry.browserKey, id, 'client_cancelled');
          entry.reject(new Error('Request cancelled by client'));
          cancelled++;
        }
      }
      return sendJson(res, 200, { ok: true, cancelled });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message });
    }
  }

  if (req.method === 'POST' && url.pathname === '/rpc') {
    try {
      const { method, params = {}, timeoutMs, requestId, sessionId, browserId } = await readJsonBody(req);
      if (!method || typeof method !== 'string') {
        return sendJson(res, 400, { ok: false, error: 'Missing "method"' });
      }
      if (method === 'bridge_status') {
        const active = getActiveBrowser(browserId || params.browserId || null);
        let liveStatus = null;
        if (active) {
          try {
            liveStatus = await sendCommandToExtension('status', {}, { timeoutMs: 5000, sessionId, browserId: active.key });
          } catch {
            liveStatus = null;
          }
        }
        return sendJson(res, 200, {
          ok: true,
          result: {
            daemonPid: process.pid,
            daemonVersion: VERSION,
            buildHash: BUILD_HASH,
            port: PORT,
            connected: Boolean(active),
            extension: active ? { ...active.info, browserId: active.key, connected: true } : { connected: false },
            browsers: summarizeBrowsers(),
            live: liveStatus,
          },
        });
      }

      const reqBrowserId = browserId || params.browserId || null;

      // Multi-profile list_tabs aggregation: when multiple Chrome profiles are connected and no browserId
      // is specified, query ALL profiles in parallel so the user sees every profile's tabs cleanly!
      if (method === 'list_tabs' && !reqBrowserId) {
        const liveBrowsers = getConnectedBrowsers();
        if (liveBrowsers.length > 1) {
          const perBrowser = await Promise.all(
            liveBrowsers.map(async (b) => {
              try {
                const r = await sendCommandToExtension(method, params, {
                  timeoutMs: Number(timeoutMs) || 15000,
                  sessionId,
                  browserId: b.key,
                });
                const label = b.info.browserLabel || b.key.slice(-6);
                const tagged = (r.tabs || []).map((t) => {
                  tabToBrowser.set(t.id, b.key);
                  return { ...t, browserId: b.key, browserLabel: label };
                });
                return { ok: true, paused: r.paused, scopeMode: r.scopeMode, tabs: tagged };
              } catch {
                return { ok: false, tabs: [] };
              }
            })
          );
          const allTabs = perBrowser.flatMap((x) => x.tabs);
          const firstOk = perBrowser.find((x) => x.ok) || { paused: false, scopeMode: 'all_tabs' };
          return sendJson(res, 200, {
            ok: true,
            result: {
              paused: firstOk.paused,
              scopeMode: firstOk.scopeMode,
              total: allTabs.length,
              profileCount: liveBrowsers.length,
              tabs: allTabs,
            },
          });
        }
      }

      const result = await sendCommandToExtension(method, params, {
        timeoutMs: Number(timeoutMs) || DEFAULT_CMD_TIMEOUT_MS,
        requestId,
        sessionId,
        browserId: reqBrowserId,
      });

      // Keep tabToBrowser mapping fresh for automatic multi-profile routing
      const routedBrowser = getActiveBrowser(reqBrowserId, typeof params.tabId === 'number' ? params.tabId : null);
      if (routedBrowser && result && typeof result === 'object') {
        if (typeof result.tabId === 'number') tabToBrowser.set(result.tabId, routedBrowser.key);
        if (Array.isArray(result.tabs)) {
          for (const t of result.tabs) {
            if (t && typeof t.id === 'number') tabToBrowser.set(t.id, routedBrowser.key);
          }
        }
        if (Array.isArray(result.items)) {
          for (const it of result.items) {
            if (it && typeof it.tabId === 'number') tabToBrowser.set(it.tabId, routedBrowser.key);
          }
        }
      }

      return sendJson(res, 200, { ok: true, result });
    } catch (err) {
      return sendJson(res, 200, { ok: false, error: err.message });
    }
  }

  return sendJson(res, 404, { ok: false, error: 'Not found' });
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url || '/', `http://${HOST}:${PORT}`);
  if (url.pathname !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const ws = acceptWebSocketUpgrade(req, socket, head, {
    port: PORT,
    allowedExtensionId: process.env.TABPILOT_EXTENSION_ID || process.env.CHROME_BRIDGE_EXTENSION_ID || null,
    allowTestClient: ALLOW_TEST_CLIENT,
    testToken: authData ? authData.token : null,
  });
  if (!ws) return;

  epochSeq += 1;
  const myEpoch = epochSeq;
  // Temporary unique key until extension identifies its persistent browserId in hello
  let myKey = `${ws.verifiedExtensionId}-${myEpoch}`;

  const conn = {
    key: myKey,
    ws,
    epoch: myEpoch,
    waitingPongSince: 0,
    info: {
      extensionId: ws.verifiedExtensionId,
      version: null,
      paused: false,
      scopeMode: 'all_tabs',
      connectedAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    },
  };
  browsers.set(myKey, conn);
  defaultBrowserKey = myKey;

  ws.sendJSON({ type: 'welcome', version: VERSION, buildHash: BUILD_HASH, epoch: myEpoch, pid: process.pid });

  ws.on('message', (raw) => {
    if (browsers.get(myKey) !== conn) return;
    conn.info.lastSeenAt = new Date().toISOString();
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === 'hello') {
      conn.info.version = msg.version || conn.info.version;
      conn.info.paused = Boolean(msg.paused);
      if (msg.scopeMode) conn.info.scopeMode = msg.scopeMode;
      if (msg.browserId) conn.info.browserId = msg.browserId;
      if (msg.browserLabel) conn.info.browserLabel = msg.browserLabel;

      // Re-key by persistent browserId so the SAME profile reconnects cleanly without kicking OTHER profiles!
      if (msg.browserId && typeof msg.browserId === 'string') {
        const stableKey = `${ws.verifiedExtensionId}:${msg.browserId.slice(0, 48)}`;
        if (stableKey !== myKey) {
          const prev = browsers.get(stableKey);
          if (prev && prev !== conn) {
            rejectPendingByFilter(
              (e) => e.browserKey === stableKey && e.epoch === prev.epoch,
              'Browser profile reconnected; previous in-flight command aborted.'
            );
            try {
              prev.ws.close(1000, 'Replaced by newer connection from same profile');
            } catch {
              // ignore
            }
          }
          browsers.delete(myKey);
          myKey = stableKey;
          conn.key = stableKey;
          browsers.set(stableKey, conn);
          defaultBrowserKey = stableKey;
        }
      }
      return;
    }

    if (msg.type === 'state') {
      if (typeof msg.paused === 'boolean') conn.info.paused = msg.paused;
      if (typeof msg.scopeMode === 'string') conn.info.scopeMode = msg.scopeMode;
      return;
    }

    if (msg.type === 'pong') {
      conn.waitingPongSince = 0;
      return;
    }

    if (msg.type === 'ping') {
      ws.sendJSON({ type: 'pong', ts: Date.now() });
      return;
    }

    if (msg.type === 'resp' && msg.id) {
      if (msg.epoch !== undefined && msg.epoch !== myEpoch) {
        return;
      }
      const entry = pendingRequests.get(msg.id);
      if (!entry || entry.epoch !== myEpoch || entry.browserKey !== myKey) return;
      clearTimeout(entry.timer);
      pendingRequests.delete(msg.id);
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        entry.reject(new Error(msg.error || 'Extension command failed'));
      }
    }
  });

  ws.on('close', () => {
    if (browsers.get(myKey) === conn) {
      browsers.delete(myKey);
      if (defaultBrowserKey === myKey) {
        defaultBrowserKey = browsers.size > 0 ? Array.from(browsers.keys()).at(-1) : null;
      }
      rejectPendingByFilter(
        (e) => e.browserKey === myKey && e.epoch === myEpoch,
        'TabPilot extension disconnected while command was in flight.'
      );
    }
  });

  ws.on('error', () => {
    // handled by close
  });
});

// Fast 10s keepalive + 8s pong watchdog across all connected browser profiles
const keepaliveTimer = setInterval(() => {
  const now = Date.now();
  for (const conn of browsers.values()) {
    if (conn.ws.readyState !== 1) continue;
    if (conn.waitingPongSince > 0 && now - conn.waitingPongSince > PONG_TIMEOUT_MS) {
      process.stderr.write(`[tabpilot-daemon] Pong timeout on ${conn.key}; closing dead socket.\n`);
      conn.waitingPongSince = 0;
      conn.ws.destroy();
      continue;
    }
    conn.waitingPongSince = now;
    conn.ws.sendJSON({ type: 'ping', ts: now });
  }
}, KEEPALIVE_MS);
keepaliveTimer.unref();

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    process.stderr.write(`[tabpilot-daemon] Port ${PORT} already in use; exiting.\n`);
    process.exit(0);
  }
  process.stderr.write(`[tabpilot-daemon] Fatal error: ${err.message}\n`);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  process.stderr.write(
    `[tabpilot-daemon] v${VERSION} (${BUILD_HASH}) listening on http://${HOST}:${PORT} (ws://${HOST}:${PORT}/ws)\n`
  );
});
