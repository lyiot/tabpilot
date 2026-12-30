import http from 'node:http';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { computeBuildHash, getAuthDir, readLocalToken } from './auth.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_PATH = path.join(__dirname, 'bridge-daemon.mjs');
const HOST = '127.0.0.1';
const PORT = Number(process.env.TABPILOT_PORT || process.env.CHROME_BRIDGE_PORT || 19222);
const VERSION = '1.5.1';
const EXPECTED_BUILD_HASH = computeBuildHash();
const SESSION_ID = `tp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-03-26', '2024-11-05']);

let daemonStartPromise = null;

// Map JSON-RPC id -> bridge requestId for real MCP notifications/cancelled support
const inflightRpcToBridgeId = new Map();

process.stdout.on('error', (err) => {
  if (err && err.code === 'EPIPE') process.exit(0);
});

function httpRequest(method, reqPath, bodyObj = null, timeoutMs = 40000, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const payload = bodyObj ? JSON.stringify(bodyObj) : null;
    const tokenInfo = readLocalToken(PORT);
    const headers = {
      Host: `${HOST}:${PORT}`,
      ...extraHeaders,
    };
    if (tokenInfo && tokenInfo.token) {
      headers['X-Bridge-Token'] = tokenInfo.token;
    }
    if (payload) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: HOST,
        port: PORT,
        path: reqPath,
        method,
        timeout: timeoutMs,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const raw = Buffer.concat(chunks).toString('utf8');
            resolve({ status: res.statusCode, data: raw ? JSON.parse(raw) : {} });
          } catch (err) {
            reject(new Error(`Invalid response from bridge daemon: ${err.message}`));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Bridge HTTP request timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function getDaemonHealth() {
  try {
    const { status, data } = await httpRequest('GET', '/health', null, 1500);
    if (status === 200 && data && data.ok && data.service === 'tabpilot-daemon') {
      return data;
    }
    return null;
  } catch {
    return null;
  }
}

async function ensureDaemonRunning() {
  if (daemonStartPromise) return daemonStartPromise;
  daemonStartPromise = (async () => {
    const health = await getDaemonHealth();
    if (health) {
      const tokenInfo = readLocalToken(PORT);
      if (health.buildHash === EXPECTED_BUILD_HASH && tokenInfo && tokenInfo.token && tokenInfo.pid === health.pid) {
        return;
      }
      process.stderr.write(
        `[tabpilot-mcp] Stale daemon detected (${health.buildHash || 'legacy'} != ${EXPECTED_BUILD_HASH}); requesting hot restart.\n`
      );
      try {
        await httpRequest('POST', '/shutdown', {}, 2000);
        for (let i = 0; i < 15; i++) {
          await new Promise((r) => setTimeout(r, 100));
          if (!(await getDaemonHealth())) break;
        }
      } catch {
        // ignore
      }
    }

    const child = spawn(process.execPath, [DAEMON_PATH], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, TABPILOT_PORT: String(PORT) },
    });
    child.unref();

    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 125));
      const h = await getDaemonHealth();
      const t = readLocalToken(PORT);
      if (h && t && t.pid === h.pid) return;
    }
    throw new Error(`Failed to start tabpilot daemon on ${HOST}:${PORT}`);
  })();
  try {
    await daemonStartPromise;
  } finally {
    daemonStartPromise = null;
  }
}

async function callDaemon(method, params = {}, timeoutMs = 35000, bridgeRequestId = null) {
  await ensureDaemonRunning();
  const reqId = bridgeRequestId || crypto.randomUUID();
  const { status, data } = await httpRequest(
    'POST',
    '/rpc',
    { method, params, timeoutMs, requestId: reqId, sessionId: SESSION_ID },
    timeoutMs + 5000
  );
  if (status === 401) {
    throw new Error('Bridge daemon rejected X-Bridge-Token (401). Try restarting Antigravity or daemon.');
  }
  if (!data || !data.ok) {
    throw new Error((data && data.error) || `Bridge RPC "${method}" failed (HTTP ${status})`);
  }
  return data.result;
}

function normalizePosixLower(p) {
  return path.resolve(p).replace(/\\/g, '/').toLowerCase();
}

function resolveRealCanonical(targetPath) {
  const resolved = path.resolve(targetPath);
  if (fsSync.existsSync(resolved)) {
    return fsSync.realpathSync(resolved);
  }
  let cur = path.dirname(resolved);
  const tail = [path.basename(resolved)];
  while (cur && cur !== path.dirname(cur) && !fsSync.existsSync(cur)) {
    tail.unshift(path.basename(cur));
    cur = path.dirname(cur);
  }
  const realBase = fsSync.existsSync(cur) ? fsSync.realpathSync(cur) : cur;
  return path.join(realBase, ...tail);
}

function validateLocalFilePath(rawPath, { mode = 'write', allowedExts = null } = {}) {
  if (!rawPath || typeof rawPath !== 'string') {
    throw new Error('File path must be a non-empty string.');
  }
  const realPath = resolveRealCanonical(rawPath);
  const posix = normalizePosixLower(realPath);
  const authDirPosix = normalizePosixLower(getAuthDir());
  const forbiddenSegments = [
    '/windows/',
    '/program files/',
    '/program files (x86)/',
    '/etc/',
    '/private/etc/',
    '/.ssh/',
    '/.gnupg/',
    '/.aws/',
    '/.kube/',
    '/.gemini/config/',
    '/.codex/',
    '/.claude/',
  ];
  if (posix === authDirPosix || posix.startsWith(authDirPosix + '/')) {
    throw new Error(`Refusing to ${mode} TabPilot internal auth directory: ${realPath}`);
  }
  for (const seg of forbiddenSegments) {
    if (posix.includes(seg)) {
      throw new Error(`Refusing to ${mode} restricted path: ${realPath}`);
    }
  }

  const allowedRoots = [os.homedir(), os.tmpdir(), process.cwd()].map((r) => normalizePosixLower(resolveRealCanonical(r)));
  const inAllowed = allowedRoots.some((root) => posix === root || posix.startsWith(root + '/'));
  if (!inAllowed) {
    throw new Error(`Path must reside under user home, temp, or current workspace directory: ${realPath}`);
  }

  if (allowedExts) {
    const ext = path.extname(realPath).toLowerCase();
    if (!allowedExts.includes(ext)) {
      throw new Error(`File path must end with ${allowedExts.join(', ')} (got "${ext || 'none'}")`);
    }
  }
  if (mode === 'read' && !fsSync.existsSync(realPath)) {
    throw new Error(`Upload file does not exist: ${realPath}`);
  }
  return realPath;
}

function validateSafeSavePath(savePath, format = 'jpeg') {
  const allowedExts = format === 'pdf' ? ['.pdf'] : ['.png', '.jpg', '.jpeg'];
  return validateLocalFilePath(savePath, { mode: 'write', allowedExts });
}

const ACTION_ITEM_SCHEMA = {
  type: 'object',
  properties: {
    type: {
      type: 'string',
      enum: ['click', 'fill', 'type', 'paste', 'copy', 'select', 'press', 'hover', 'scroll', 'drag', 'upload', 'navigate', 'wait'],
    },
    ref: { type: 'string', description: 'Versioned element ref from snapshot (e.g. "s2:e5" or "f7:s2:e3").' },
    selector: { type: 'string', description: 'CSS selector target.' },
    byText: { type: 'string', description: 'Semantic locator: visible button/link/tab/menu-item text (skip snapshot turn!).' },
    byLabel: { type: 'string', description: 'Semantic locator: aria-label or <label> text.' },
    byPlaceholder: { type: 'string', description: 'Semantic locator: input placeholder text.' },
    byRole: { type: 'string', description: 'Semantic locator: ARIA/HTML role filter (button, link, textbox, searchbox, combobox, tab, checkbox).' },
    index: { type: 'number', description: '0-based match index when multiple elements match a semantic locator.' },
    toRef: { type: 'string', description: 'Target ref for drag action.' },
    toSelector: { type: 'string', description: 'Target CSS selector for drag action.' },
    value: { type: 'string', description: 'Text to fill/type/paste (TSV supported), option to select, key/combo to press, or navigate op ("back"|"forward"|"reload"|"hard_reload").' },
    html: { type: 'string', description: 'Optional HTML clipboard payload for paste action.' },
    files: {
      type: 'array',
      items: { type: 'string' },
      description: 'Absolute local file paths for upload action (supports <input type="file">, wrapper buttons via silent FileChooser intercept, or drop:true Dropzones).',
    },
    drop: { type: 'boolean', description: 'For upload action: drop local files directly onto a Dropzone via CDP Input.dispatchDragEvent.' },
    forceFileChooser: { type: 'boolean', description: 'For upload action: force silent CDP FileChooser interception on button click.' },
    deltaX: { type: 'number', description: 'Horizontal scroll deltaX in px (for wide tables / horizontal containers).' },
    deltaY: { type: 'number', description: 'Vertical scroll deltaY in px (default 600; scrolls inner container when target or non-scrollable window).' },
    ms: { type: 'number', description: 'Wait duration or max timeout in ms.' },
    waitText: { type: 'string', description: 'Wait until text appears.' },
    waitSelector: { type: 'string', description: 'Wait until CSS selector exists.' },
    waitVisible: { type: 'string', description: 'Wait until CSS selector becomes visible.' },
    waitGoneText: { type: 'string', description: 'Wait until text disappears (e.g. Loading spinner).' },
    waitGoneSelector: { type: 'string', description: 'Wait until CSS selector disappears.' },
    waitUrl: { type: 'string', description: 'Wait until tab URL matches substring or /regex/.' },
    trusted: { type: 'boolean', description: 'Use real CDP Input dispatch (isTrusted=true). Pass false to forbid auto-trusted upgrade.' },
    button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button for click action (default "left"; use "right" for context menus).' },
    doubleClick: { type: 'boolean', description: 'Double-click for click action.' },
    expectText: { type: 'string', description: 'Inline verify: wait until this text appears after the action.' },
    expectGoneText: { type: 'string', description: 'Inline verify: wait until this text disappears after the action.' },
    expectSelector: { type: 'string', description: 'Inline verify: wait until CSS selector appears after the action.' },
    expectUrl: { type: 'string', description: 'Inline verify: wait until URL matches substring or /regex/.' },
    expectMs: { type: 'number', description: 'Timeout in ms for inline expect verification (default 5000).' },
  },
  required: ['type'],
};

const TOOLS = [
  {
    name: 'tabpilot_status',
    description:
      'Check TabPilot daemon & browser MV3 extension connection status, pause state, active scopeMode (all_tabs vs pilot_only), blocked domains, and Pilot Tab Groups summary.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'tabpilot_list_tabs',
    description:
      'List open tabs in the user\'s real Chrome/Chromium browser (id, title, url, active, windowId, inPilotGroup, groupTitle, ownedBySession). Use to discover logged-in tabs.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        onlyPilotGroups: { type: 'boolean', description: 'Only list tabs in TabPilot-managed tab groups.' },
        browserId: { type: 'string', description: 'Optional browser profile ID/label when multiple Chrome profiles are connected.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'tabpilot_open',
    description:
      'Open one URL (or multiple urls[] in parallel in ONE turn!) inside this conversation\'s color-coded Tab Group. Defaults to fast waitUntil="interactive" (1.5-5s faster than full load). Supports chained actions[] + readAfter=true to finish open+act+read workflows in a single tool call!',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Single URL to open (http:// or https://).' },
        urls: {
          type: 'array',
          items: { type: 'string' },
          description: 'Up to 10 URLs to open & inspect IN PARALLEL in one call (much faster than sequential opens!).',
        },
        tabId: { type: 'number', description: 'Optional existing tabId to navigate (single url mode).' },
        browserId: { type: 'string', description: 'Optional target browser profile ID/label when multiple Chrome profiles are connected.' },
        groupName: {
          type: 'string',
          description: 'Short 2-6 char label for this conversation\'s dedicated Tab Group (e.g. "官网巡检", "易名", "腾讯云").',
        },
        focus: { type: 'boolean', description: 'Bring tab to foreground (default false).' },
        reuseIfOpen: { type: 'boolean', description: 'Reuse existing tab in this session if exact URL is open (default true).' },
        waitUntil: {
          type: 'string',
          enum: ['interactive', 'load'],
          description: '"interactive" (default, fast DOM-ready without waiting on ads/trackers) or "load" (full resource load).',
        },
        actions: {
          type: 'array',
          items: ACTION_ITEM_SCHEMA,
          description: 'Optional immediate actions to run right after single URL opens (e.g. fill search + press Enter + expectText) in ONE turn!',
        },
        readAfter: { type: 'boolean', description: 'Return clean readable page text instead of only element snapshot (great for reading/auditing pages in 1 turn).' },
        returnMode: {
          type: 'string',
          enum: ['snapshot', 'read', 'both', 'none'],
          description: 'Control returned payload: "snapshot" (default), "read" (clean text), "both", or "none" (fastest).',
        },
        snapshot: { type: 'boolean', description: 'Legacy alias: set false for returnMode="none" (default true).' },
        maxElements: { type: 'number', description: 'Max interactive elements per page (default 45).' },
        maxChars: { type: 'number', description: 'Max readable text chars when readAfter/returnMode="read" (default 6000).' },
        waitMs: { type: 'number', description: 'Optional extra settle budget in ms (0 disables DOM-quiet settle).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'tabpilot_snapshot',
    description:
      'Capture a fast, versioned DOM/ARIA snapshot across main frame AND iframes ([sN:eM] or [fFrame:sN:eM]). Supports incremental diff mode (sinceSnapshot="sN") to save 60%+ tokens on multi-step SPA workflows.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'Target Chrome tabId.' },
        selector: { type: 'string', description: 'Optional CSS selector to scope snapshot.' },
        maxElements: { type: 'number', description: 'Max interactive elements per frame, viewport-first with repetitive list folding (default 80).' },
        includeText: { type: 'boolean', description: 'Include concise visible text excerpt (default true).' },
        includeIframes: { type: 'boolean', description: 'Include child iframes with f<frameId>: prefix (default true).' },
        sinceSnapshot: { type: 'string', description: 'Previous snapshotId (e.g. "s3") to return compact Added/Changed/Removed diff.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'tabpilot_act',
    description:
      'Execute batched actions sequentially in one call (stopOnError=true). Supports versioned refs (sN:eM), semantic locators (byText/byLabel/byPlaceholder/byRole to skip snapshot turns), inline expect* verification, and returnMode="diff"|"read"|"snapshot"|"both"|"none".',
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'Target Chrome tabId.' },
        stopOnError: { type: 'boolean', description: 'Stop immediately when any step fails (default true).' },
        actions: {
          type: 'array',
          description: 'Ordered actions to execute.',
          items: ACTION_ITEM_SCHEMA,
        },
        readAfter: { type: 'boolean', description: 'Return clean readable page text after actions finish (skips extra tabpilot_read_page turn).' },
        returnMode: {
          type: 'string',
          enum: ['diff', 'snapshot', 'read', 'both', 'none'],
          description: 'Post-action payload: "diff" (default when prior snapshot exists), "snapshot", "read", "both", or "none".',
        },
        snapshotAfter: { type: 'boolean', description: 'Set false for returnMode="none" (default true).' },
        diffSnapshot: { type: 'boolean', description: 'Explicitly control incremental diff (auto-enabled by default when prior snapshot exists).' },
        maxElements: { type: 'number', description: 'Max elements in post-action snapshot (default 50).' },
        maxChars: { type: 'number', description: 'Max chars when readAfter/returnMode="read" (default 8000).' },
        settleMs: { type: 'number', description: 'Fast settle delay in ms before post-action capture (default 120).' },
        dialogPolicy: {
          type: 'string',
          enum: ['dismiss', 'accept', 'none'],
          description: 'Optional JS alert/confirm/prompt guard during actions (prevents legacy admin/router dialog deadlocks).',
        },
      },
      required: ['actions'],
      additionalProperties: false,
    },
  },
  {
    name: 'tabpilot_read_page',
    description:
      'Extract clean readable text from main frame and iframes of one tabId (or multiple tabIds[] in parallel in one call!).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'Target Chrome tabId.' },
        tabIds: {
          type: 'array',
          items: { type: 'number' },
          description: 'Up to 10 tabIds to read IN PARALLEL in one call.',
        },
        selector: { type: 'string', description: 'Optional CSS selector.' },
        maxChars: { type: 'number', description: 'Max characters per page (default 15000 single / auto-budgeted batch).' },
        includeIframes: { type: 'boolean', description: 'Include readable text from child iframes (default true).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'tabpilot_screenshot',
    description:
      'Capture a screenshot (PNG/JPEG) or export a vector PDF (format="pdf" via CDP Page.printToPDF) of a Chrome tab without stealing focus. Supports ref/selector element cropping and annotate=true Set-of-Mark [sN:eM] badges.',
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'Target Chrome tabId.' },
        ref: { type: 'string', description: 'Optional element ref to crop screenshot to that element.' },
        selector: { type: 'string', description: 'Optional CSS selector to crop screenshot.' },
        annotate: { type: 'boolean', description: 'Overlay Set-of-Mark [sN:eM] badges on interactive elements during capture (default false).' },
        fullPage: { type: 'boolean', description: 'Capture full scrollable page via CDP (default false).' },
        format: { type: 'string', enum: ['png', 'jpeg', 'pdf'], description: 'Output format: "jpeg" (default), "png", or "pdf" (vector PDF via printToPDF).' },
        quality: { type: 'number', description: 'JPEG quality 10-100 (default 80).' },
        landscape: { type: 'boolean', description: 'For format="pdf": landscape orientation (default false).' },
        savePath: { type: 'string', description: 'Optional safe local path (.png/.jpg/.jpeg, or .pdf when format="pdf") under home/temp/workspace.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'tabpilot_eval',
    description:
      'Evaluate a JavaScript expression in the tab\'s MAIN world and return the JSON-serializable result. Never replays code that already started executing and threw a runtime error.',
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'Target Chrome tabId.' },
        expression: { type: 'string', description: 'JavaScript expression or IIFE to evaluate.' },
      },
      required: ['expression'],
      additionalProperties: false,
    },
  },
  {
    name: 'tabpilot_console_network',
    description:
      'Inspect console errors/logs, full network requests (method, URL, status, duration, redacted headers), and response/request bodies via CDP. Also guards against JS alert/confirm deadlocks.',
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'Target Chrome tabId.' },
        action: {
          type: 'string',
          enum: ['start', 'get', 'get_body', 'clear', 'stop'],
          description: 'start (attach), get (read logs/requests), get_body (fetch response/post body for requestId), clear, stop (detach CDP). Default: "get".',
        },
        requestId: { type: 'string', description: 'Network requestId (required when action="get_body").' },
        urlPattern: { type: 'string', description: 'Filter network entries by URL substring or regex.' },
        onlyErrors: { type: 'boolean', description: 'Return only console errors/warnings and failed (>=400) network requests.' },
        dialogPolicy: {
          type: 'string',
          enum: ['dismiss', 'accept', 'none'],
          description: 'Auto-handle JS alert/confirm dialogs while attached to prevent deadlocks (default "dismiss").',
        },
        limit: { type: 'number', description: 'Max items per category (default 50).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'tabpilot_downloads',
    description:
      'List recent browser downloads (filename, local path, state, size, URL) or wait for a NEW download started after sinceMs to complete.',
    annotations: { readOnlyHint: true, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'wait'], description: 'list recent downloads or wait for new download completion (default "list").' },
        limit: { type: 'number', description: 'Max downloads to return (default 10).' },
        timeoutMs: { type: 'number', description: 'Max wait time in ms when action="wait" (default 20000).' },
        sinceMs: { type: 'number', description: 'Unix timestamp ms cutoff for action="wait" (defaults to 3 seconds before call).' },
        filenameContains: { type: 'string', description: 'Optional substring filter on filename.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'tabpilot_user_context',
    description:
      'Read human-AI collaborative context from Chrome: the last element the user explicitly pointed to via the in-page HUD "指点" button (selector, role, label, text, tabId), plus any text currently highlighted by the user on the active tab.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'Optional target Chrome tabId for reading active text selection.' },
        clearPicked: { type: 'boolean', description: 'Clear stored picked element after reading (default false).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'tabpilot_focus_tab',
    description:
      'Bring a Chrome tab and its window to the foreground (e.g. for user login, 2FA, or CAPTCHA handoff).',
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'Target Chrome tabId.' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
  },
  {
    name: 'tabpilot_close_tab',
    description:
      'Close a specific Chrome tab by explicit numeric tabId (refuses implicit fallback to avoid closing user tabs by mistake).',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number', description: 'Explicit Chrome tabId to close.' },
      },
      required: ['tabId'],
      additionalProperties: false,
    },
  },
  {
    name: 'tabpilot_close_group',
    description:
      'Close temporary tabs in THIS task\'s TabPilot Tab Group (or specify groupName, or pass allSessions=true to close all TabPilot groups across all conversations).',
    annotations: { readOnlyHint: false, destructiveHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        groupName: { type: 'string', description: 'Optional specific group name to close (e.g. "官网实测"). Defaults to the active group.' },
        allSessions: { type: 'boolean', description: 'Close TabPilot tabs across all conversations (default false: current task group only).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'tabpilot_reload_extension',
    description:
      'Hot-reload the TabPilot MV3 extension in the browser (via chrome.runtime.reload) so local code updates take effect in ~0.3s without clicking Reload.',
    annotations: { readOnlyHint: false, destructiveHint: false },
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

function formatElementLine(el) {
  const parts = [`[${el.ref}]`, el.role || el.tag];
  if (el.label) parts.push(JSON.stringify(el.label));
  if (el.type && el.type !== el.role) parts.push(`type=${el.type}`);
  if (el.value !== undefined && el.value !== '') parts.push(`value=${JSON.stringify(el.value)}`);
  if (el.checked !== undefined) parts.push(`checked=${el.checked}`);
  if (el.disabled) parts.push('disabled');
  if (el.inViewport === false) parts.push('[offscreen]');
  if (el.href) parts.push(`-> ${el.href}`);
  return '  ' + parts.join(' ');
}

function cleanDisplayTitle(title) {
  return String(title || '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatSnapshot(snap) {
  if (!snap) return '(no snapshot)';
  const lines = [];
  lines.push(`Tab #${snap.tabId} [${snap.snapshotId || 's?'}]: ${cleanDisplayTitle(snap.title) || '(untitled)'}`);
  lines.push(`URL: ${snap.url || ''}`);
  if (snap.viewport) {
    lines.push(
      `Viewport: ${snap.viewport.width}x${snap.viewport.height} (scrollY=${snap.viewport.scrollY}/${snap.viewport.scrollHeight})`
    );
  }

  const frames =
    Array.isArray(snap.frames) && snap.frames.length > 0
      ? snap.frames
      : [{ frameId: 0, url: snap.url, elements: snap.elements || [], textSummary: snap.textSummary, diff: snap.diff || null }];

  const hasAnyDiff = Boolean(snap.diff || frames.some((f) => f.diff));
  if (hasAnyDiff) {
    for (const frame of frames) {
      const d = frame.diff || (frame.frameId === 0 ? snap.diff : null);
      if (!d) continue;
      lines.push('');
      lines.push(
        frame.frameId === 0
          ? `Main Frame Diff (since ${d.sinceSnapshotId}):`
          : `Iframe f${frame.frameId} (${frame.url || ''}) Diff (since ${d.sinceSnapshotId}):`
      );
      const added = Array.isArray(d.added) ? d.added : [];
      const changed = Array.isArray(d.changed) ? d.changed : [];
      const removed = Array.isArray(d.removed) ? d.removed : [];
      lines.push(`  Added (${added.length}):`);
      for (const el of added) lines.push('  +' + formatElementLine(el).slice(1));
      lines.push(`  Changed (${changed.length}):`);
      for (const el of changed) lines.push('  ~' + formatElementLine(el).slice(1));
      if (removed.length) {
        lines.push(`  Removed (${removed.length}): ${removed.join(', ')}`);
      }
    }
    return lines.join('\n');
  }

  for (const frame of frames) {
    lines.push('');
    if (frame.frameId === 0) {
      lines.push(`Main Frame — Interactive elements (${(frame.elements || []).length}):`);
    } else {
      lines.push(`Iframe f${frame.frameId} (${frame.url || ''}) — Interactive elements (${(frame.elements || []).length}):`);
    }
    for (const el of frame.elements || []) {
      lines.push(formatElementLine(el));
    }
    if (frame.foldedNote) {
      lines.push(`  (${frame.foldedNote})`);
    }
    if (frame.textSummary) {
      lines.push('');
      lines.push(frame.frameId === 0 ? 'Visible text excerpt:' : `Iframe f${frame.frameId} text excerpt:`);
      lines.push(frame.textSummary);
    }
  }
  return lines.join('\n');
}

function sanitizeActions(actions) {
  if (!Array.isArray(actions)) return actions;
  return actions.map((a) => {
    if (a && a.type === 'upload' && Array.isArray(a.files)) {
      return {
        ...a,
        files: a.files.map((f) => validateLocalFilePath(f, { mode: 'read' })),
      };
    }
    return a;
  });
}

function formatElapsed(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

function formatActionLines(res, elapsedMs = null) {
  const timeSuffix = elapsedMs !== null ? ` in ${formatElapsed(elapsedMs)}` : '';
  const lines = [
    `Tab #${res.tabId}: completed ${res.completed}/${res.total} action(s)${timeSuffix}${res.failedAt !== null && res.failedAt !== undefined ? ` (stopped at step ${res.failedAt + 1}, skipped ${res.skipped})` : ''}:`,
  ];
  for (const r of res.results || []) {
    lines.push(
      `- ${r.type}${r.target ? ` (${r.target})` : ''}: ${r.ok ? 'OK' : `FAILED [${r.code || 'ERROR'}] (${r.error})`}${r.note ? ` — ${r.note}` : ''}`
    );
    if (r.copiedText !== undefined && r.copiedText !== '') {
      lines.push('  Copied Text:');
      lines.push(r.copiedText);
    }
  }
  if (Array.isArray(res.openedTabs) && res.openedTabs.length > 0) {
    lines.push('');
    lines.push('New tab(s) opened during actions:');
    for (const nt of res.openedTabs) {
      lines.push(`- #${nt.id}${nt.active ? ' [ACTIVE]' : ''} ${JSON.stringify(cleanDisplayTitle(nt.title))} ${nt.url || ''}`);
    }
  }
  if (Array.isArray(res.handledDialogs) && res.handledDialogs.length > 0) {
    lines.push('');
    lines.push('JS dialog(s) handled during actions:');
    for (const d of res.handledDialogs) {
      lines.push(`- [${d.type}] (${d.handledAs}): ${JSON.stringify(d.message || '')}`);
    }
  }
  if (res.readError) {
    lines.push('');
    lines.push(`Read error: ${res.readError}`);
  }
  if (res.pageText) {
    lines.push('');
    lines.push('Page Text:');
    lines.push(res.pageText);
  }
  if (res.snapshotError) {
    lines.push('');
    lines.push(`Snapshot error: ${res.snapshotError}`);
  }
  if (res.snapshot) {
    lines.push('');
    lines.push(formatSnapshot(res.snapshot));
  }
  return lines.join('\n');
}

function formatSingleOpenResult(res, elapsedMs = null) {
  if (res.ok === false && res.error && !res.tabId) {
    return `FAILED (${res.url}): ${res.error}`;
  }
  const grpTag = res.inAgyGroup ? ` [${res.groupTitle || 'Pilot'} Tab Group]` : '';
  const timeSuffix = elapsedMs !== null ? ` in ${formatElapsed(elapsedMs)}` : '';
  const errBadge = res.pageError ? ' [PAGE ERROR]' : '';
  const header = `Opened tab #${res.tabId} (${res.url})${res.reused ? ' [Reused Tab]' : ''}${grpTag}${errBadge}${res.loadTimedOut ? ' [WARNING: load timed out]' : ''}${timeSuffix}`;
  const parts = [header];
  if (res.actionResult) {
    parts.push(formatActionLines(res.actionResult));
  } else {
    if (res.readError) {
      parts.push(`Read error: ${res.readError}`);
    }
    if (res.pageText) {
      parts.push(`Title: ${cleanDisplayTitle(res.title)}\n\n${res.pageText}`);
    }
    if (res.snapshotError) {
      parts.push(`Snapshot error: ${res.snapshotError}`);
    }
    if (res.snapshot) {
      parts.push(formatSnapshot(res.snapshot));
    }
  }
  return parts.join('\n\n');
}

async function handleToolCall(name, args = {}, bridgeReqId = null) {
  if (args.tabId !== undefined && (typeof args.tabId !== 'number' || !Number.isInteger(args.tabId))) {
    throw new Error(`Invalid tabId: expected integer number, got ${typeof args.tabId} (${JSON.stringify(args.tabId)})`);
  }
  if (Array.isArray(args.tabIds)) {
    for (const id of args.tabIds) {
      if (typeof id !== 'number' || !Number.isInteger(id)) {
        throw new Error(`Invalid tabIds entry: expected integer number, got ${typeof id} (${JSON.stringify(id)})`);
      }
    }
  }

  switch (name) {
    case 'tabpilot_status': {
      const res = await callDaemon('bridge_status', {}, 8000, bridgeReqId);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'tabpilot_list_tabs': {
      const res = await callDaemon(
        'list_tabs',
        { onlyAgyGroup: Boolean(args.onlyPilotGroups), ...(args.browserId ? { browserId: args.browserId } : {}) },
        15000,
        bridgeReqId
      );
      const profNote = res.profileCount > 1 ? `, profiles=${res.profileCount}` : '';
      const lines = [`Tabs (${res.total}, paused=${res.paused}, scope=${res.scopeMode}${profNote}):`];
      for (const t of res.tabs || []) {
        const flags = [
          t.active ? 'ACTIVE' : '',
          t.browserLabel ? `profile:${t.browserLabel}` : '',
          t.groupTitle ? `group:${t.groupTitle}` : t.inAgyGroup ? 'group:Pilot' : '',
          t.ownedBySession ? 'mine' : '',
        ]
          .filter(Boolean)
          .join(',');
        lines.push(`- #${t.id}${flags ? ` [${flags}]` : ''} ${JSON.stringify(cleanDisplayTitle(t.title))} ${t.url || ''}`);
      }
      return { content: [{ type: 'text', text: lines.join('\n') }] };
    }
    case 'tabpilot_open': {
      if (!args.url && !(Array.isArray(args.urls) && args.urls.length > 0)) {
        throw new Error('tabpilot_open requires either "url" or non-empty "urls" array.');
      }
      const safeArgs = args.actions ? { ...args, actions: sanitizeActions(args.actions) } : args;
      const timeoutMs = Array.isArray(args.urls) || Array.isArray(args.actions) ? 60000 : 45000;
      const t0 = Date.now();
      const res = await callDaemon('open', safeArgs, timeoutMs, bridgeReqId);
      const elapsedMs = Date.now() - t0;
      if (res.batch && Array.isArray(res.items)) {
        const errNote = res.pageErrors ? ` (${res.pageErrors} error page${res.pageErrors > 1 ? 's' : ''})` : '';
        const blocks = [`Parallel opened ${res.succeeded}/${res.count} URL(s)${errNote} in ${formatElapsed(elapsedMs)}:`];
        for (const item of res.items) {
          blocks.push('========================================\n' + formatSingleOpenResult(item));
        }
        return { isError: (res.opened ?? res.succeeded) === 0, content: [{ type: 'text', text: blocks.join('\n\n') }] };
      }
      const isErr = Boolean(res.actionResult && !res.actionResult.ok);
      return { isError: isErr, content: [{ type: 'text', text: formatSingleOpenResult(res, elapsedMs) }] };
    }
    case 'tabpilot_snapshot': {
      const res = await callDaemon('snapshot', args, 25000, bridgeReqId);
      return { content: [{ type: 'text', text: formatSnapshot(res) }] };
    }
    case 'tabpilot_act': {
      const safeActions = sanitizeActions(args.actions);
      const t0 = Date.now();
      const res = await callDaemon('act', { ...args, actions: safeActions }, 60000, bridgeReqId);
      return { isError: !res.ok, content: [{ type: 'text', text: formatActionLines(res, Date.now() - t0) }] };
    }
    case 'tabpilot_read_page': {
      const t0 = Date.now();
      const res = await callDaemon('read_page', args, 30000, bridgeReqId);
      const elapsedMs = Date.now() - t0;
      if (res.batch && Array.isArray(res.pages)) {
        const blocks = [`Parallel read ${res.count} tab(s) in ${formatElapsed(elapsedMs)}:`];
        for (const p of res.pages) {
          if (p.error) {
            blocks.push(`=== Tab #${p.tabId} ERROR: ${p.error} ===`);
          } else {
            blocks.push(`=== Tab #${p.tabId}: ${cleanDisplayTitle(p.title)} (${p.url}) ===\n${p.text}`);
          }
        }
        return { content: [{ type: 'text', text: blocks.join('\n\n') }] };
      }
      const text = `Tab #${res.tabId}: ${cleanDisplayTitle(res.title)} (${formatElapsed(elapsedMs)})\nURL: ${res.url}\n\n${res.text}`;
      return { content: [{ type: 'text', text }] };
    }
    case 'tabpilot_screenshot': {
      const fmt = args.format === 'pdf' ? 'pdf' : args.format === 'png' ? 'png' : 'jpeg';
      let safePath = null;
      if (args.savePath) {
        safePath = validateSafeSavePath(args.savePath, fmt);
      }
      const res = await callDaemon('screenshot', args, fmt === 'pdf' ? 45000 : 30000, bridgeReqId);
      if (fmt === 'pdf') {
        const outPath = safePath || path.join(os.tmpdir(), `tabpilot-${res.tabId}-${Date.now()}.pdf`);
        const buf = Buffer.from(res.base64 || '', 'base64');
        await fs.mkdir(path.dirname(outPath), { recursive: true });
        await fs.writeFile(outPath, buf);
        return {
          content: [
            {
              type: 'text',
              text: `Exported vector PDF of tab #${res.tabId} (${res.url}) via ${res.method} (${buf.length} bytes) saved to ${outPath}`,
            },
          ],
        };
      }
      if (safePath && res.base64) {
        await fs.mkdir(path.dirname(safePath), { recursive: true });
        await fs.writeFile(safePath, Buffer.from(res.base64, 'base64'));
      }
      const content = [];
      if (res.base64) {
        content.push({
          type: 'image',
          data: res.base64,
          mimeType: res.mimeType || 'image/jpeg',
        });
      }
      content.push({
        type: 'text',
        text: `Captured screenshot of tab #${res.tabId} (${res.url}) via ${res.method}${res.annotated ? ' [SoM annotated]' : ''}${safePath ? ` saved to ${safePath}` : ''}`,
      });
      return { content };
    }
    case 'tabpilot_eval': {
      const res = await callDaemon('eval', args, 30000, bridgeReqId);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'tabpilot_console_network': {
      const res = await callDaemon('console_network', args, 25000, bridgeReqId);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'tabpilot_downloads': {
      const timeoutMs = Number(args.timeoutMs || 20000) + 5000;
      const res = await callDaemon('downloads', args, timeoutMs, bridgeReqId);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'tabpilot_user_context': {
      const res = await callDaemon('user_context', args, 10000, bridgeReqId);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'tabpilot_focus_tab': {
      if (typeof args.tabId !== 'number') throw new Error('tabpilot_focus_tab requires explicit numeric tabId.');
      const res = await callDaemon('focus_tab', args, 10000, bridgeReqId);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'tabpilot_close_tab': {
      if (typeof args.tabId !== 'number') throw new Error('tabpilot_close_tab requires explicit numeric tabId.');
      const res = await callDaemon('close_tab', args, 10000, bridgeReqId);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'tabpilot_close_group': {
      const res = await callDaemon('close_agy_tabs', args, 10000, bridgeReqId);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    case 'tabpilot_reload_extension': {
      const res = await callDaemon('reload_extension', {}, 5000, bridgeReqId);
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function sendRpc(obj) {
  try {
    process.stdout.write(JSON.stringify(obj) + '\n');
  } catch {
    // ignore EPIPE
  }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // Handle MCP notifications (no id)
  if (id === undefined || id === null) {
    if (method === 'notifications/cancelled' && params && params.requestId !== undefined) {
      const bridgeReqId = inflightRpcToBridgeId.get(params.requestId);
      if (bridgeReqId) {
        httpRequest('POST', '/cancel', { requestId: bridgeReqId, sessionId: SESSION_ID }, 3000).catch(() => {});
      }
    }
    return;
  }

  try {
    if (method === 'initialize') {
      const clientVer = params && params.protocolVersion;
      const negotiated = SUPPORTED_PROTOCOL_VERSIONS.has(clientVer) ? clientVer : '2024-11-05';
      return sendRpc({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: negotiated,
          capabilities: { tools: {} },
          serverInfo: { name: 'tabpilot', version: VERSION },
        },
      });
    }

    if (method === 'ping') {
      return sendRpc({ jsonrpc: '2.0', id, result: {} });
    }

    if (method === 'tools/list') {
      return sendRpc({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    }

    if (method === 'resources/list') {
      return sendRpc({ jsonrpc: '2.0', id, result: { resources: [] } });
    }

    if (method === 'prompts/list') {
      return sendRpc({ jsonrpc: '2.0', id, result: { prompts: [] } });
    }

    if (method === 'tools/call') {
      const toolName = params && params.name;
      const toolArgs = (params && params.arguments) || {};
      const bridgeReqId = crypto.randomUUID();
      inflightRpcToBridgeId.set(id, bridgeReqId);
      try {
        const result = await handleToolCall(toolName, toolArgs, bridgeReqId);
        return sendRpc({ jsonrpc: '2.0', id, result });
      } catch (err) {
        return sendRpc({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Error in ${toolName}: ${err.message}` }],
          },
        });
      } finally {
        inflightRpcToBridgeId.delete(id);
      }
    }

    return sendRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    return sendRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err.message },
    });
  }
}

// Pre-warm daemon in background
ensureDaemonRunning().catch((err) => {
  process.stderr.write(`[tabpilot-mcp] Daemon startup warning: ${err.message}\n`);
});

let lineBuffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  lineBuffer += chunk;
  let newlineIdx;
  while ((newlineIdx = lineBuffer.indexOf('\n')) !== -1) {
    const line = lineBuffer.slice(0, newlineIdx).trim();
    lineBuffer = lineBuffer.slice(newlineIdx + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      handleMessage(msg);
    } catch (err) {
      process.stderr.write(`[tabpilot-mcp] Failed to parse JSON line: ${err.message}\n`);
    }
  }
});

process.stdin.on('end', () => {
  process.exit(0);
});
