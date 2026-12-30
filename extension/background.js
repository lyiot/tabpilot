import {
  acquireDebugger,
  detachAllWarmDebuggers,
  getRecentDialogs,
  initDebuggerListeners,
  onDebuggerEvent,
  releaseDebugger,
  sendCdp,
} from './core/debugger-manager.js';
import {
  AGY_GROUP_COLOR,
  AGY_GROUP_TITLE,
  assertNotPaused,
  assertTabAccessAllowed,
  assertUrlAllowed,
  clearSessionGroup,
  forgetTab,
  formatGroupTitle,
  getActiveSessionGroupTabIds,
  getAgyGroupIds,
  getSessionGroup,
  getSessionLastTabId,
  getSessionTabIds,
  getState,
  isAgyGroupTitle,
  isBridgeOwnedTab,
  isPaused,
  loadSettings,
  normalizeGroupKey,
  pickNextGroupColor,
  recordSessionTab,
  releaseGroupById,
  setSessionGroup,
  updateSettings,
} from './core/permissions.js';
import {
  clearMonitor,
  getMonitorData,
  getRequestBody,
  initNetworkListeners,
  pauseAllMonitors,
  startMonitor,
  stopMonitor,
} from './core/network-manager.js';
import {
  injectedCheckInteractive,
  injectedGetElementRect,
  injectedReadPage,
  injectedSnapshot,
  injectedSomOverlay,
  injectedWaitDomQuiet,
} from './injected/snapshot.js';
import {
  injectedCheckWait,
  injectedCleanupUploadAttr,
  injectedDialogGuard,
  injectedMainWorldClipboard,
  injectedMainWorldDropHelper,
  injectedSingleAction,
} from './injected/actions.js';
import { injectedGetUserSelection, injectedUpdateHud } from './injected/hud.js';

const VERSION = '1.5.1';
const PONG_TIMEOUT_MS = 10000;

let ws = null;
let wsConnected = false;
let currentEpoch = 0;
let reconnectTimer = null;
let reconnectDelayMs = 1000;
let lastPongAt = 0;
let waitingPongSince = 0;
let inFlightCount = 0;

// Per-tab serial queue so concurrent MCP sessions never interleave actions on the same tab
const tabQueues = new Map();
// Per-session lock for atomic Tab Group creation during parallel urls[] batch opens
const sessionGroupLocks = new Map();
// Per-tab monotonic snapshot counter
const tabSnapshotSeq = new Map();
// Active cancellation ids
const cancelledIds = new Set();
// Tabs actively connected/touched by AGY (keep subtle connected indicator across navigations)
const connectedTabs = new Set();
const dismissedHudTabs = new Set();
// Last element picked by the human using the in-page HUD "指点元素" button
let lastUserPickedElement = null;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function enqueueTab(tabId, fn) {
  const prev = tabQueues.get(tabId) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const cleanup = next.catch(() => {}).finally(() => {
    if (tabQueues.get(tabId) === cleanup) {
      tabQueues.delete(tabId);
    }
  });
  tabQueues.set(tabId, cleanup);
  return next;
}

function nextSnapshotId(tabId) {
  const n = (tabSnapshotSeq.get(tabId) || 0) + 1;
  tabSnapshotSeq.set(tabId, n);
  return `s${n}`;
}

function parseFrameRef(ref) {
  if (!ref || typeof ref !== 'string') return { frameId: 0, localRef: null };
  const m = ref.match(/^f(\d+):(.+)$/);
  if (m) {
    return { frameId: Number(m[1]), localRef: m[2] };
  }
  return { frameId: 0, localRef: ref };
}

async function updateBadge() {
  try {
    if (inFlightCount > 0) {
      await chrome.action.setBadgeText({ text: '...' });
      await chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
      return;
    }
    if (isPaused()) {
      await chrome.action.setBadgeText({ text: 'HOLD' });
      await chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' });
      return;
    }
    if (wsConnected) {
      // Keep toolbar icon clean and unobstructed during normal idle connection!
      await chrome.action.setBadgeText({ text: '' });
    } else {
      await chrome.action.setBadgeText({ text: '!' });
      await chrome.action.setBadgeBackgroundColor({ color: '#64748b' });
    }
  } catch {
    // ignore
  }
}

function sendWs(obj, expectedSocket = ws) {
  if (expectedSocket && expectedSocket === ws && expectedSocket.readyState === WebSocket.OPEN) {
    expectedSocket.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket();
  }, reconnectDelayMs);
  reconnectDelayMs = Math.min(reconnectDelayMs * 1.5, 5000);
}

async function connectWebSocket() {
  const st = await loadSettings();
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  try {
    const socket = new WebSocket(`ws://127.0.0.1:${st.port}/ws`);
    ws = socket;

    socket.addEventListener('open', () => {
      if (ws !== socket) return;
      wsConnected = true;
      reconnectDelayMs = 1000;
      lastPongAt = Date.now();
      waitingPongSince = 0;
      updateBadge();
      const cur = getState();
      const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
      const brand = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Brave/i.test(ua) ? 'Brave' : 'Chrome';
      const shortId = String(cur.browserId || '').slice(0, 6);
      sendWs(
        {
          type: 'hello',
          extensionId: chrome.runtime.id,
          browserId: cur.browserId,
          browserLabel: shortId ? `${brand}-${shortId}` : brand,
          version: VERSION,
          paused: cur.paused,
          scopeMode: cur.scopeMode,
        },
        socket
      );
    });

    socket.addEventListener('message', async (ev) => {
      if (ws !== socket) return;
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }

      if (msg.type === 'welcome') {
        if (typeof msg.epoch === 'number') currentEpoch = msg.epoch;
        return;
      }
      if (msg.type === 'ping') {
        sendWs({ type: 'pong', ts: Date.now() }, socket);
        return;
      }
      if (msg.type === 'pong') {
        lastPongAt = Date.now();
        waitingPongSince = 0;
        return;
      }
      if (msg.type === 'cancel' && msg.id) {
        cancelledIds.add(msg.id);
        setTimeout(() => cancelledIds.delete(msg.id), 60000);
        return;
      }

      if (msg.type === 'cmd' && msg.id && msg.method) {
        const cmdSocket = socket;
        const cmdEpoch = typeof msg.epoch === 'number' ? msg.epoch : currentEpoch;
        inFlightCount += 1;
        await updateBadge();
        try {
          const result = await dispatchCommand(msg.method, msg.params || {}, {
            cmdId: msg.id,
            sessionId: msg.sessionId || 'default',
            deadline: msg.deadline || Date.now() + 35000,
          });
          // Never send stale responses over a newer reconnected socket
          sendWs({ type: 'resp', id: msg.id, epoch: cmdEpoch, ok: true, result }, cmdSocket);
        } catch (err) {
          sendWs(
            {
              type: 'resp',
              id: msg.id,
              epoch: cmdEpoch,
              ok: false,
              error: err && err.message ? err.message : String(err),
            },
            cmdSocket
          );
        } finally {
          inFlightCount = Math.max(0, inFlightCount - 1);
          cancelledIds.delete(msg.id);
          await updateBadge();
        }
      }
    });

    socket.addEventListener('close', () => {
      if (ws === socket) {
        ws = null;
        wsConnected = false;
        waitingPongSince = 0;
        updateBadge();
        scheduleReconnect();
      }
    });

    socket.addEventListener('error', () => {
      if (ws === socket) {
        try {
          socket.close();
        } catch {
          // ignore
        }
      }
    });
  } catch {
    wsConnected = false;
    updateBadge();
    scheduleReconnect();
  }
}

// Keep MV3 Service Worker alive & detect dead half-open sockets after OS sleep/wake
chrome.alarms.create('bridge-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'bridge-keepalive') {
    if (!wsConnected) {
      connectWebSocket();
    } else {
      const now = Date.now();
      if (waitingPongSince > 0 && now - waitingPongSince > PONG_TIMEOUT_MS) {
        try {
          ws?.close();
        } catch {
          // ignore
        }
        ws = null;
        wsConnected = false;
        waitingPongSince = 0;
        connectWebSocket();
        return;
      }
      waitingPongSince = now;
      sendWs({ type: 'ping', ts: now });
    }
  }
});

chrome.runtime.onStartup.addListener(() => connectWebSocket());
chrome.runtime.onInstalled.addListener(() => connectWebSocket());

chrome.tabs.onRemoved.addListener((tabId) => {
  forgetTab(tabId);
  tabSnapshotSeq.delete(tabId);
  tabQueues.delete(tabId);
  connectedTabs.delete(tabId);
  dismissedHudTabs.delete(tabId);
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await loadSettings();
  if (changeInfo.groupId === -1) {
    forgetTab(tabId);
  }
  if (changeInfo.status !== 'complete') return;
  if (dismissedHudTabs.has(tabId)) return;
  const agyGroups = await getAgyGroupIds();
  const isConnected = connectedTabs.has(tabId) || isBridgeOwnedTab(tabId) || (tab && agyGroups.has(tab.groupId));
  if (!isConnected) return;
  connectedTabs.add(tabId);
  setHud(tabId, {
    paused: isPaused(),
    state: isPaused() ? 'paused' : 'done',
    text: isPaused() ? '已暂停' : 'TabPilot 已连接',
  }).catch(() => {});
});

if (chrome.tabGroups && chrome.tabGroups.onRemoved) {
  chrome.tabGroups.onRemoved.addListener((group) => {
    if (group && typeof group.id === 'number') {
      releaseGroupById(group.id);
    }
  });
}

initDebuggerListeners();
initNetworkListeners();

const screenshotHidingTabs = new Set();

async function setHud(tabId, cfg) {
  const st = getState();
  if (!cfg.remove && screenshotHidingTabs.has(tabId)) return;
  if (!st.hudEnabled && !cfg.forceShow && !cfg.remove) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: injectedUpdateHud,
      args: [cfg],
    });
  } catch {
    // ignore HUD errors on restricted/transitioning pages
  }
}

// Popup & In-Page HUD Messages
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg.type === 'popup_status') {
      const st = await loadSettings();
      const tabs = await listTabsImpl({ onlyAgyGroup: true });
      sendResponse({
        connected: wsConnected,
        paused: st.paused,
        port: st.port,
        scopeMode: st.scopeMode,
        blockedDomains: st.blockedDomains,
        hudEnabled: st.hudEnabled,
        collapseGroup: st.collapseGroup,
        version: VERSION,
        agyTabCount: tabs.tabs.length,
        hasPickedElement: Boolean(lastUserPickedElement),
      });
      return;
    }

    if (msg.type === 'toggle_pause' || msg.type === 'set_pause') {
      const nextPaused = msg.type === 'set_pause' ? Boolean(msg.paused) : !isPaused();
      const st = await updateSettings({ paused: nextPaused });
      if (st.paused) {
        await pauseAllMonitors();
        await detachAllWarmDebuggers();
      }
      sendWs({ type: 'state', paused: st.paused, scopeMode: st.scopeMode });
      await updateBadge();
      const targets = new Set(connectedTabs);
      if (sender && sender.tab && sender.tab.id) targets.add(sender.tab.id);
      for (const tid of targets) {
        if (!dismissedHudTabs.has(tid)) {
          setHud(tid, {
            paused: st.paused,
            state: st.paused ? 'paused' : 'done',
            text: st.paused ? '已暂停' : 'TabPilot 已连接',
          }).catch(() => {});
        }
      }
      sendResponse({ paused: st.paused });
      return;
    }

    if (msg.type === 'hud_dismissed') {
      if (sender && sender.tab && sender.tab.id) {
        dismissedHudTabs.add(sender.tab.id);
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'update_settings') {
      const prevPort = getState().port;
      const st = await updateSettings(msg.patch || {});
      sendWs({ type: 'state', paused: st.paused, scopeMode: st.scopeMode });
      if (st.port !== prevPort) {
        if (ws) {
          try {
            ws.close();
          } catch {
            // ignore
          }
        }
        ws = null;
        wsConnected = false;
        reconnectDelayMs = 500;
        connectWebSocket();
      }
      await updateBadge();
      sendResponse(st);
      return;
    }

    if (msg.type === 'reconnect') {
      reconnectDelayMs = 500;
      if (ws) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      ws = null;
      wsConnected = false;
      await connectWebSocket();
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'close_agy_tabs') {
      const res = await listTabsImpl({ onlyAgyGroup: true });
      const ids = res.tabs.filter((t) => t.ownedByBridge || t.inAgyGroup).map((t) => t.id);
      if (ids.length) {
        await chrome.tabs.remove(ids);
      }
      sendResponse({ closed: ids.length });
      return;
    }

    if (msg.type === 'show_hud_active') {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (active && active.id) {
        await setHud(active.id, {
          forceShow: true,
          pickMode: true,
        });
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === 'user_picked_element' && msg.picked) {
      lastUserPickedElement = {
        ...msg.picked,
        tabId: sender?.tab?.id ?? null,
      };
      sendResponse({ ok: true });
      return;
    }
  })().catch((err) => sendResponse({ error: err.message }));
  return true;
});

// ============================================================
// Tab & Navigation Helpers
// ============================================================

async function addTabToSessionGroup(tabId, windowId, sessionId, options = {}) {
  const lockKey = `${sessionId || 'default'}:${windowId}`;
  const prev = sessionGroupLocks.get(lockKey) || Promise.resolve();
  const run = prev.catch(() => {}).then(() => addTabToSessionGroupUnlocked(tabId, windowId, sessionId, options));
  const cleanup = run.catch(() => {}).finally(() => {
    if (sessionGroupLocks.get(lockKey) === cleanup) sessionGroupLocks.delete(lockKey);
  });
  sessionGroupLocks.set(lockKey, cleanup);
  return run;
}

const groupRecollapseTimers = new Map();

function scheduleGroupRecollapse(groupId, delayMs = 5000) {
  if (typeof groupId !== 'number' || groupId < 0) return;
  const prev = groupRecollapseTimers.get(groupId);
  if (prev) clearTimeout(prev);
  const t = setTimeout(async () => {
    groupRecollapseTimers.delete(groupId);
    if (!getState().collapseGroup) return;
    try {
      const grp = await chrome.tabGroups.get(groupId);
      if (!grp || grp.collapsed || !isAgyGroupTitle(grp.title)) return;
      const tabsInGrp = await chrome.tabs.query({ groupId });
      if (tabsInGrp.some((x) => x.active)) return;
      await chrome.tabGroups.update(groupId, { collapsed: true });
    } catch {
      // group closed or gone
    }
  }, delayMs);
  groupRecollapseTimers.set(groupId, t);
}

async function ensureTabUnfrozen(tab) {
  if (!tab || typeof tab.groupId !== 'number' || tab.groupId < 0) return;
  try {
    const grp = await chrome.tabGroups.get(tab.groupId);
    if (!grp) return;
    if (grp.collapsed) {
      // Chrome 130+ freezes renderer main threads inside collapsed tab groups, hanging executeScript!
      // Expanding the group wakes the renderer WITHOUT activating the tab or stealing focus.
      await chrome.tabGroups.update(grp.id, { collapsed: false });
      await sleep(50);
      if (getState().collapseGroup && isAgyGroupTitle(grp.title)) {
        scheduleGroupRecollapse(grp.id);
      }
    } else if (groupRecollapseTimers.has(grp.id)) {
      scheduleGroupRecollapse(grp.id);
    }
  } catch {
    // ignore
  }
}

async function addTabToSessionGroupUnlocked(tabId, windowId, sessionId, options = {}) {
  const focus = Boolean(options.focus);
  const requestedName = options.groupName ? String(options.groupName).trim() : '';
  const shouldCollapse = !focus && getState().collapseGroup;

  try {
    const allGroups = await chrome.tabGroups.query({ windowId });
    const agyGroups = allGroups.filter((g) => isAgyGroupTitle(g.title));
    const sessGroup = getSessionGroup(sessionId, requestedName);
    const desiredTitle = requestedName ? formatGroupTitle(requestedName, []) : '';

    // 1. Reuse THIS (session, groupName) group in the same window (never hijack a differently named group!)
    if (sessGroup && typeof sessGroup.groupId === 'number') {
      const liveGroup = allGroups.find((g) => g.id === sessGroup.groupId);
      if (liveGroup) {
        await chrome.tabs.group({ groupId: liveGroup.id, tabIds: [tabId] });
        const patch = {};
        if (desiredTitle && liveGroup.title === AGY_GROUP_TITLE && desiredTitle !== liveGroup.title) {
          patch.title = desiredTitle;
        }
        // Keep uncollapsed while opening/operating so Chrome doesn't freeze the tab mid-task; auto-collapse after idle!
        if (liveGroup.collapsed) {
          patch.collapsed = false;
        }
        if (Object.keys(patch).length > 0) {
          await chrome.tabGroups.update(liveGroup.id, patch).catch(() => {});
        }
        if (shouldCollapse) scheduleGroupRecollapse(liveGroup.id);
        setSessionGroup(
          sessionId,
          {
            groupId: liveGroup.id,
            title: patch.title || liveGroup.title,
            color: liveGroup.color,
            tabIds: [tabId],
          },
          requestedName
        );
        return { inAgyGroup: true, groupTitle: patch.title || liveGroup.title, groupColor: liveGroup.color };
      }
    }

    // 2. If an explicit groupName was requested and a live group with that exact title exists (e.g. after SW reload), reuse it
    if (desiredTitle) {
      const exactLive = agyGroups.find((g) => g.title === desiredTitle);
      if (exactLive) {
        await chrome.tabs.group({ groupId: exactLive.id, tabIds: [tabId] });
        if (exactLive.collapsed) {
          await chrome.tabGroups.update(exactLive.id, { collapsed: false }).catch(() => {});
        }
        if (shouldCollapse) scheduleGroupRecollapse(exactLive.id);
        setSessionGroup(
          sessionId,
          {
            groupId: exactLive.id,
            title: exactLive.title,
            color: exactLive.color,
            tabIds: [tabId],
          },
          requestedName
        );
        return { inAgyGroup: true, groupTitle: exactLive.title, groupColor: exactLive.color };
      }
    }

    // 3. Create a dedicated, named & uniquely colored Tab Group for this task
    const existingTitles = agyGroups.map((g) => g.title || '');
    const usedColors = agyGroups.map((g) => g.color || '');
    const title = formatGroupTitle(requestedName, existingTitles);
    const color = pickNextGroupColor(usedColors);

    const groupId = await chrome.tabs.group({ tabIds: [tabId] });
    await chrome.tabGroups.update(groupId, {
      title,
      color,
      collapsed: false,
    });
    if (shouldCollapse) scheduleGroupRecollapse(groupId);
    setSessionGroup(sessionId, { groupId, title, color, tabIds: [tabId] }, requestedName);
    return { inAgyGroup: true, groupTitle: title, groupColor: color };
  } catch {
    return { inAgyGroup: false, groupTitle: '', groupColor: '' };
  }
}

async function resolveTab(tabId, sessionId = 'default', requireExplicit = false) {
  if (tabId !== undefined && tabId !== null) {
    if (typeof tabId !== 'number' || !Number.isInteger(tabId)) {
      throw new Error(`Invalid tabId: expected integer number, got ${typeof tabId}`);
    }
    const tab = await chrome.tabs.get(tabId);
    if (!tab) throw new Error(`Tab #${tabId} not found.`);
    return tab;
  }
  if (requireExplicit) {
    throw new Error('Explicit numeric tabId is required for this operation.');
  }

  const sessTabId = getSessionLastTabId(sessionId);
  if (sessTabId !== null) {
    try {
      const tab = await chrome.tabs.get(sessTabId);
      if (tab) return tab;
    } catch {
      // fall through
    }
  }

  const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (activeTabs.length > 0) return activeTabs[0];
  const anyTabs = await chrome.tabs.query({});
  if (anyTabs.length > 0) return anyTabs[0];
  throw new Error('No open Chrome tabs found.');
}

/**
 * Fast, reliable navigation waiter:
 * - waitUntil='interactive' (default): resolves as soon as DOM is interactive + has content (or tab status='complete'),
 *   saving 1.5-6s per page by not waiting on third-party ads, analytics pixels, or slow hero images!
 * - waitUntil='load': waits for full Chrome status='complete'.
 * - When navigating an EXISTING tab, waits to see status='loading' (or URL change) first so we never snapshot the OLD page!
 */
function waitForTabLoad(tabId, options = {}) {
  const timeoutMs = Number(options.timeoutMs || 20000);
  const expectNavigationStart = Boolean(options.expectNavigationStart);
  const previousUrl = options.previousUrl || '';
  const waitUntil = options.waitUntil === 'load' ? 'load' : 'interactive';

  return new Promise((resolve) => {
    let done = false;
    let sawLoading = !expectNavigationStart;
    let spaSettleTimer = null;
    let interactivePoll = null;
    let probing = false;

    const finish = (timedOut) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (sameDocGrace) clearTimeout(sameDocGrace);
      if (spaSettleTimer) clearTimeout(spaSettleTimer);
      if (interactivePoll) clearInterval(interactivePoll);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve({ timedOut });
    };

    const probeInteractive = async () => {
      if (done || probing || !sawLoading) return;
      probing = true;
      try {
        const t = await chrome.tabs.get(tabId);
        if (!t || done) return;
        if (t.status === 'complete') {
          finish(false);
          return;
        }
        if (t.url && /^https?:\/\//i.test(t.url) && (!expectNavigationStart || t.url !== previousUrl)) {
          const [{ result }] = await chrome.scripting.executeScript({
            target: { tabId },
            func: injectedCheckInteractive,
          });
          if (result && result.ready) {
            finish(false);
          }
        }
      } catch {
        // Tab still committing navigation — retry on next tick
      } finally {
        probing = false;
      }
    };

    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId !== tabId) return;
      if (changeInfo.status === 'loading') {
        sawLoading = true;
        if (spaSettleTimer) {
          clearTimeout(spaSettleTimer);
          spaSettleTimer = null;
        }
      } else if (changeInfo.url && changeInfo.url !== previousUrl) {
        sawLoading = true;
        if (spaSettleTimer) clearTimeout(spaSettleTimer);
        spaSettleTimer = setTimeout(() => {
          chrome.tabs
            .get(tabId)
            .then((t) => {
              if (t && t.status === 'complete') finish(false);
            })
            .catch(() => finish(false));
        }, 300);
      }
      if (changeInfo.status === 'complete' && sawLoading) {
        finish(false);
      }
    };

    const timer = setTimeout(() => finish(true), timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);

    if (waitUntil === 'interactive') {
      interactivePoll = setInterval(probeInteractive, 90);
    }

    let sameDocGrace = null;
    if (expectNavigationStart) {
      sameDocGrace = setTimeout(() => {
        if (!sawLoading) {
          chrome.tabs
            .get(tabId)
            .then((t) => {
              if (t && t.status === 'complete') finish(false);
            })
            .catch(() => finish(false));
        }
      }, 450);
    } else {
      chrome.tabs
        .get(tabId)
        .then((t) => {
          if (t && t.status === 'complete') finish(false);
        })
        .catch(() => finish(false));
    }
  });
}

// ============================================================
// CDP Key / Text / Drag / Upload Helpers
// ============================================================

const KEY_DEFS = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  f1: { key: 'F1', code: 'F1', keyCode: 112 },
  f2: { key: 'F2', code: 'F2', keyCode: 113 },
  f3: { key: 'F3', code: 'F3', keyCode: 114 },
  f4: { key: 'F4', code: 'F4', keyCode: 115 },
  f5: { key: 'F5', code: 'F5', keyCode: 116 },
  f6: { key: 'F6', code: 'F6', keyCode: 117 },
  f7: { key: 'F7', code: 'F7', keyCode: 118 },
  f8: { key: 'F8', code: 'F8', keyCode: 119 },
  f9: { key: 'F9', code: 'F9', keyCode: 120 },
  f10: { key: 'F10', code: 'F10', keyCode: 121 },
  f11: { key: 'F11', code: 'F11', keyCode: 122 },
  f12: { key: 'F12', code: 'F12', keyCode: 123 },
};

async function dispatchCdpKeyCombo(tabId, keySpec) {
  const parts = String(keySpec)
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  let modifiers = 0;
  let mainPart = parts[parts.length - 1] || 'Enter';

  for (let i = 0; i < parts.length - 1; i++) {
    const m = parts[i].toLowerCase();
    if (m === 'alt' || m === 'option') modifiers |= 1;
    else if (m === 'control' || m === 'ctrl') modifiers |= 2;
    else if (m === 'meta' || m === 'cmd' || m === 'command') modifiers |= 4;
    else if (m === 'shift') modifiers |= 8;
  }

  const lower = mainPart.toLowerCase();
  let def = KEY_DEFS[lower];
  if (!def) {
    const ch = mainPart.length === 1 ? mainPart : mainPart[0];
    const upper = ch.toUpperCase();
    const code = /^[A-Z]$/.test(upper) ? `Key${upper}` : /^[0-9]$/.test(upper) ? `Digit${upper}` : '';
    def = {
      key: ch,
      code,
      keyCode: upper.charCodeAt(0),
      text: modifiers === 0 || modifiers === 8 ? ch : undefined,
    };
  }

  await acquireDebugger(tabId);
  try {
    await sendCdp(tabId, 'Input.dispatchKeyEvent', {
      type: def.text && !(modifiers & 2) && !(modifiers & 4) ? 'keyDown' : 'rawKeyDown',
      modifiers,
      key: def.key,
      code: def.code || undefined,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
      text: !(modifiers & 2) && !(modifiers & 4) ? def.text : undefined,
    });
    await sendCdp(tabId, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      modifiers,
      key: def.key,
      code: def.code || undefined,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
    });
  } finally {
    await releaseDebugger(tabId);
  }
}

async function dispatchCdpInsertText(tabId, text) {
  await acquireDebugger(tabId);
  try {
    await sendCdp(tabId, 'Input.insertText', { text: String(text) });
  } finally {
    await releaseDebugger(tabId);
  }
}

async function dispatchCdpClick(tabId, cx, cy, doubleClick = false, button = 'left') {
  const cdpBtn = button === 'right' || button === 'middle' ? button : 'left';
  await acquireDebugger(tabId);
  try {
    await sendCdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy });
    const count = doubleClick && cdpBtn === 'left' ? 2 : 1;
    for (let c = 1; c <= count; c++) {
      await sendCdp(tabId, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: cx,
        y: cy,
        button: cdpBtn,
        clickCount: c,
      });
      await sendCdp(tabId, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: cx,
        y: cy,
        button: cdpBtn,
        clickCount: c,
      });
    }
  } finally {
    await releaseDebugger(tabId);
  }
}

async function dispatchCdpDrag(tabId, from, to) {
  await acquireDebugger(tabId);
  try {
    await sendCdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y });
    await sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: from.x,
      y: from.y,
      button: 'left',
      clickCount: 1,
    });
    const steps = 8;
    for (let i = 1; i <= steps; i++) {
      const x = from.x + ((to.x - from.x) * i) / steps;
      const y = from.y + ((to.y - from.y) * i) / steps;
      await sendCdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 1 });
      await sleep(20);
    }
    await sendCdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: to.x,
      y: to.y,
      button: 'left',
      clickCount: 1,
    });
  } finally {
    await releaseDebugger(tabId);
  }
}

async function dispatchCdpUpload(tabId, uploadAttrSelector, files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('upload action requires non-empty "files" array of absolute paths.');
  }
  await acquireDebugger(tabId);
  try {
    await sendCdp(tabId, 'DOM.enable');
    const doc = await sendCdp(tabId, 'DOM.getDocument', { depth: -1, pierce: true });
    const q = await sendCdp(tabId, 'DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector: uploadAttrSelector,
    });
    if (!q || !q.nodeId) {
      throw new Error('Could not locate file input node in CDP DOM.');
    }
    await sendCdp(tabId, 'DOM.setFileInputFiles', { nodeId: q.nodeId, files });
  } finally {
    await releaseDebugger(tabId);
  }
}

async function dispatchCdpFileChooserUpload(tabId, uploadAttrSelector, files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('upload action requires non-empty "files" array of absolute paths.');
  }
  await acquireDebugger(tabId);
  let unsub = null;
  let timer = null;
  try {
    await sendCdp(tabId, 'DOM.enable', {}, 5000);
    await sendCdp(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true }, 5000);
    let resolveChooser;
    let rejectChooser;
    const chooserPromise = new Promise((res, rej) => {
      resolveChooser = res;
      rejectChooser = rej;
    });
    timer = setTimeout(() => {
      rejectChooser(new Error('Timed out waiting for Chrome file chooser dialog after clicking upload target.'));
    }, 6000);
    unsub = onDebuggerEvent((source, method, params) => {
      if (source && source.tabId === tabId && method === 'Page.fileChooserOpened') {
        clearTimeout(timer);
        resolveChooser(params);
      }
    });

    // Trigger click via Runtime.evaluate({ userGesture: true }) so it works reliably on BOTH active
    // and non-active background tabs without hanging Input.dispatchMouseEvent!
    const clickExpr = `(() => { const el = document.querySelector(${JSON.stringify(uploadAttrSelector)}); if (!el) throw new Error('Upload button missing'); el.click(); return true; })()`;
    const evalPromise = sendCdp(
      tabId,
      'Runtime.evaluate',
      { expression: clickExpr, userGesture: true, awaitPromise: false, returnByValue: true },
      6000
    ).catch(() => {});

    const chooser = await chooserPromise;
    if (!chooser || typeof chooser.backendNodeId !== 'number') {
      throw new Error('File chooser opened without backendNodeId (unsupported native picker).');
    }
    await sendCdp(
      tabId,
      'DOM.setFileInputFiles',
      { backendNodeId: chooser.backendNodeId, files },
      8000
    );
    await evalPromise;
  } finally {
    if (timer) clearTimeout(timer);
    if (unsub) unsub();
    await sendCdp(tabId, 'Page.setInterceptFileChooserDialog', { enabled: false }, 3000).catch(() => {});
    await releaseDebugger(tabId);
  }
}

async function dispatchCdpDropUpload(tabId, frameId, uploadAttrSelector, files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('upload (drop) action requires non-empty "files" array of absolute paths.');
  }
  const tmpId = `drop-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const [{ result: prep }] = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    world: 'MAIN',
    func: injectedMainWorldDropHelper,
    args: ['prep', uploadAttrSelector, tmpId],
  });
  if (!prep || !prep.ok || !prep.tmpSelector) {
    throw new Error('Failed to prepare hidden file input for dropzone upload.');
  }
  try {
    await dispatchCdpUpload(tabId, prep.tmpSelector, files);
    const [{ result: disp }] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      world: 'MAIN',
      func: injectedMainWorldDropHelper,
      args: ['dispatch', uploadAttrSelector, tmpId],
    });
    if (!disp || !disp.ok) {
      throw new Error((disp && disp.error) || 'Failed to dispatch drop event onto dropzone.');
    }
  } catch (err) {
    await chrome.scripting
      .executeScript({
        target: { tabId, frameIds: [frameId] },
        world: 'MAIN',
        func: (id) => {
          const el = document.querySelector(`[data-agy-drop-tmp="${id}"]`);
          if (el) el.remove();
        },
        args: [tmpId],
      })
      .catch(() => {});
    throw err;
  }
}

// ============================================================
// Command Implementations
// ============================================================

async function listTabsImpl(params = {}, ctx = {}) {
  const agyGroups = await getAgyGroupIds();
  const groupTitleMap = new Map();
  try {
    const groups = await chrome.tabGroups.query({});
    for (const g of groups) groupTitleMap.set(g.id, g.title || '');
  } catch {
    // ignore
  }

  const st = getState();
  const sessTabIds = new Set(getSessionTabIds(ctx.sessionId));
  const allTabs = await chrome.tabs.query({});
  const mapped = allTabs
    .map((t) => ({
      id: t.id,
      windowId: t.windowId,
      title: st.paused ? '(hidden while paused)' : t.title || '',
      url: st.paused ? '(hidden while paused)' : t.url || '',
      active: Boolean(t.active),
      status: t.status,
      inPilotGroup: agyGroups.has(t.groupId),
      inAgyGroup: agyGroups.has(t.groupId),
      ownedByBridge: isBridgeOwnedTab(t.id),
      ownedBySession: sessTabIds.has(t.id),
      groupTitle: t.groupId >= 0 ? groupTitleMap.get(t.groupId) || '' : '',
    }))
    .filter((t) => (!params.onlyAgyGroup ? true : t.inAgyGroup || t.ownedByBridge));

  return { paused: st.paused, scopeMode: st.scopeMode, total: mapped.length, tabs: mapped };
}

async function snapshotImpl(params = {}, ctx = {}) {
  const tab = await resolveTab(params.tabId, ctx.sessionId);
  await assertTabAccessAllowed(tab, 'snapshot');

  const snapshotId = nextSnapshotId(tab.id);
  const includeIframes = params.includeIframes !== false;
  const maxElements = Number(params.maxElements || 80);
  const includeText = params.includeText !== false;
  const sinceSnapshot = params.sinceSnapshot || null;

  const execResults = await chrome.scripting.executeScript({
    target: { tabId: tab.id, allFrames: includeIframes },
    func: injectedSnapshot,
    args: [params.selector || null, maxElements, includeText, snapshotId, '', sinceSnapshot],
  });

  const frames = [];
  let mainFrame = null;

  for (const frameRes of execResults) {
    if (!frameRes || !frameRes.result || frameRes.result.error) continue;
    const fId = frameRes.frameId || 0;
    const data = frameRes.result;

    // Prefix child frame element refs with f<frameId>: so chrome_act routes directly to that iframe!
    if (fId !== 0) {
      for (const el of data.elements || []) {
        el.ref = `f${fId}:${el.localRef}`;
      }
      if (data.diff) {
        for (const el of data.diff.added || []) el.ref = `f${fId}:${el.localRef}`;
        for (const el of data.diff.changed || []) el.ref = `f${fId}:${el.localRef}`;
      }
    }

    const frameObj = {
      frameId: fId,
      url: data.url,
      title: data.title,
      elements: data.elements || [],
      diff: data.diff || null,
      foldedNote: data.foldedNote || '',
      textSummary: fId === 0 ? data.textSummary : (data.textSummary || '').slice(0, 1200),
    };
    if (fId === 0) {
      mainFrame = data;
      frames.unshift(frameObj);
    } else if (frameObj.elements.length > 0 || frameObj.textSummary) {
      frames.push(frameObj);
    }
  }

  if (!mainFrame) {
    const firstErr = execResults.find((r) => r?.result?.error)?.result?.error;
    throw new Error(firstErr || 'Failed to capture page snapshot.');
  }

  return {
    tabId: tab.id,
    snapshotId,
    title: mainFrame.title,
    url: mainFrame.url,
    viewport: mainFrame.viewport,
    elements: mainFrame.elements,
    textSummary: mainFrame.textSummary,
    diff: mainFrame.diff || null,
    frames,
  };
}

function normalizeUrlForReuse(u) {
  try {
    const p = new URL(u);
    const pathClean = p.pathname.replace(/\/+$/, '') || '/';
    return `${p.origin.toLowerCase()}${pathClean}${p.search}${p.hash}`;
  } catch {
    return String(u || '').trim().toLowerCase();
  }
}

async function openSingleUrl(params = {}, ctx = {}) {
  assertNotPaused('open');
  const url = String(params.url || '').trim();
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('Only http:// and https:// URLs are supported.');
  }
  assertUrlAllowed(url, 'open');

  let tab;
  let inAgyGroup = false;
  let groupTitle = '';
  let groupColor = '';
  let isExistingTab = false;
  let reused = false;
  let prevUrl = '';

  if (params.tabId !== undefined && params.tabId !== null) {
    const existing = await resolveTab(params.tabId, ctx.sessionId, true);
    await assertTabAccessAllowed(existing, 'open');
    isExistingTab = true;
    prevUrl = existing.url || '';
    tab = await chrome.tabs.update(existing.id, {
      url,
      active: Boolean(params.focus),
    });
    recordSessionTab(ctx.sessionId, tab.id, isBridgeOwnedTab(tab.id));
  } else {
    // Prefer reusing an existing tab owned by THIS (session, groupName) if the exact same URL (including hash) is already open
    if (params.reuseIfOpen !== false) {
      const targetNorm = normalizeUrlForReuse(url);
      const sessTabIds = new Set(getSessionTabIds(ctx.sessionId, params.groupName || ''));
      if (sessTabIds.size > 0) {
        const agyList = await listTabsImpl({ onlyAgyGroup: true }, ctx);
        const match = (agyList.tabs || []).find(
          (t) => sessTabIds.has(t.id) && normalizeUrlForReuse(t.url) === targetNorm
        );
        if (match) {
          tab = await chrome.tabs.get(match.id);
          reused = true;
          inAgyGroup = Boolean(match.inAgyGroup);
          groupTitle = match.groupTitle || '';
          await ensureTabUnfrozen(tab);
          if (params.focus) {
            await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
            await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
          }
          recordSessionTab(ctx.sessionId, tab.id, true);
        }
      }
    }

    if (!tab) {
      let win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
      if (!win || typeof win.id !== 'number') {
        const allWins = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => []);
        win = allWins[0] || null;
      }
      if (win && typeof win.id === 'number') {
        tab = await chrome.tabs.create({
          url,
          windowId: win.id,
          active: Boolean(params.focus),
        });
      } else {
        const createdWin = await chrome.windows.create({ url, focused: Boolean(params.focus) });
        tab = createdWin && createdWin.tabs && createdWin.tabs[0];
      }
      const grpRes = await addTabToSessionGroup(tab.id, tab.windowId, ctx.sessionId, {
        focus: Boolean(params.focus),
        groupName: params.groupName,
      });
      inAgyGroup = grpRes.inAgyGroup;
      groupTitle = grpRes.groupTitle;
      groupColor = grpRes.groupColor;
      recordSessionTab(ctx.sessionId, tab.id, true);
    }
  }

  let timedOut = false;
  const waitUntil = params.waitUntil === 'load' ? 'load' : 'interactive';
  if (!reused) {
    const loadRes = await waitForTabLoad(tab.id, {
      timeoutMs: 20000,
      expectNavigationStart: isExistingTab,
      previousUrl: prevUrl,
      waitUntil,
    });
    timedOut = loadRes.timedOut;

    // Fast smart DOM quiet settle (100ms quiet window, 1.1s cap in interactive mode)
    if (params.waitMs !== 0) {
      const defaultCap = waitUntil === 'load' ? 1400 : 1100;
      const quietWin = waitUntil === 'load' ? 140 : 100;
      const maxSettle = Number(params.waitMs > 0 ? Math.min(Math.max(params.waitMs, defaultCap), 5000) : defaultCap);
      await chrome.scripting
        .executeScript({
          target: { tabId: tab.id },
          func: injectedWaitDomQuiet,
          args: [quietWin, maxSettle],
        })
        .catch(() => {});
    }
  }

  const refreshed = await chrome.tabs.get(tab.id);
  // Re-check domain permissions after any cross-origin redirect!
  assertUrlAllowed(refreshed.url, 'open_redirect');

  connectedTabs.add(refreshed.id);
  dismissedHudTabs.delete(refreshed.id);
  setHud(refreshed.id, { state: 'done', text: 'TabPilot 已连接' }).catch(() => {});

  // One-shot chained actions inside open (open -> fill/click/verify -> read/snapshot in ONE turn!)
  if (Array.isArray(params.actions) && params.actions.length > 0) {
    const actRes = await actImpl(
      {
        tabId: refreshed.id,
        actions: params.actions,
        stopOnError: params.stopOnError,
        settleMs: params.settleMs,
        returnMode: params.returnMode,
        readAfter: params.readAfter,
        maxChars: params.maxChars,
        maxElements: params.maxElements || 45,
        snapshotAfter: params.snapshot !== false,
      },
      ctx
    );
    const postTab = await chrome.tabs.get(refreshed.id).catch(() => refreshed);
    return {
      ok: actRes.ok,
      tabId: refreshed.id,
      url: postTab.url || refreshed.url || url,
      title: postTab.title || refreshed.title || '',
      inAgyGroup,
      groupTitle,
      groupColor,
      reused,
      loadTimedOut: timedOut,
      actionResult: actRes,
      snapshot: actRes.snapshot || null,
      pageText: actRes.pageText || null,
    };
  }

  const mode =
    params.returnMode ||
    (params.readAfter ? 'read' : params.snapshot === false ? 'none' : 'snapshot');
  const maxElements = Number(params.maxElements || 45);
  const maxChars = Number(params.maxChars || 6000);

  let snapshot = null;
  let pageText = null;
  let readError = null;
  let snapshotError = null;
  if (mode === 'both') {
    const [sRes, rRes] = await Promise.all([
      snapshotImpl({ tabId: refreshed.id, maxElements }, ctx).catch((err) => {
        snapshotError = err && err.message ? err.message : String(err);
        return null;
      }),
      readPageImpl({ tabId: refreshed.id, maxChars }, ctx).catch((err) => {
        readError = err && err.message ? err.message : String(err);
        return null;
      }),
    ]);
    snapshot = sRes;
    pageText = rRes ? rRes.text : null;
  } else if (mode === 'snapshot') {
    snapshot = await snapshotImpl({ tabId: refreshed.id, maxElements }, ctx).catch((err) => {
      snapshotError = err && err.message ? err.message : String(err);
      return null;
    });
  } else if (mode === 'read') {
    const rRes = await readPageImpl({ tabId: refreshed.id, maxChars }, ctx).catch((err) => {
      readError = err && err.message ? err.message : String(err);
      return null;
    });
    pageText = rRes ? rRes.text : null;
  }

  const finalUrl = refreshed.url || url;
  const pageError = Boolean(
    /^chrome-error:\/\//i.test(finalUrl) ||
      /showing error page/i.test(readError || '') ||
      /showing error page/i.test(snapshotError || '')
  );

  return {
    ok: true,
    tabId: refreshed.id,
    url: finalUrl,
    title: refreshed.title || '',
    inAgyGroup,
    groupTitle,
    groupColor,
    reused,
    loadTimedOut: timedOut,
    pageError,
    readError,
    snapshotError,
    snapshot,
    pageText,
  };
}

async function openImpl(params = {}, ctx = {}) {
  assertNotPaused('open');
  if (Array.isArray(params.urls) && params.urls.length > 0) {
    const cleanUrls = params.urls
      .map((u) => String(u || '').trim())
      .filter(Boolean)
      .slice(0, 10);
    if (cleanUrls.length === 0) throw new Error('urls array contains no valid URLs.');
    for (const u of cleanUrls) {
      if (!/^https?:\/\//i.test(u)) throw new Error(`Only http:// and https:// URLs are supported: ${u}`);
      assertUrlAllowed(u, 'open');
    }
    const perPageChars = Number(params.maxChars || Math.max(1000, Math.floor(9000 / cleanUrls.length)));
    const perPageEls = Number(params.maxElements || Math.max(15, Math.floor(140 / cleanUrls.length)));
    const items = await Promise.all(
      cleanUrls.map((u, idx) =>
        openSingleUrl(
          {
            ...params,
            url: u,
            urls: undefined,
            tabId: undefined,
            actions: undefined,
            focus: idx === 0 && Boolean(params.focus),
            maxChars: perPageChars,
            maxElements: perPageEls,
          },
          ctx
        ).catch((err) => ({ ok: false, url: u, error: err && err.message ? err.message : String(err) }))
      )
    );
    const pageErrors = items.filter((i) => i.pageError).length;
    return {
      batch: true,
      count: items.length,
      opened: items.filter((i) => i.ok).length,
      succeeded: items.filter((i) => i.ok && !i.pageError).length,
      pageErrors,
      items,
    };
  }
  return openSingleUrl(params, ctx);
}

function matchUrlPattern(url, pat) {
  const s = String(pat || '');
  if (s.startsWith('/') && s.lastIndexOf('/') > 0) {
    const last = s.lastIndexOf('/');
    try {
      return new RegExp(s.slice(1, last), s.slice(last + 1) || 'i').test(url);
    } catch {
      return false;
    }
  }
  return url.toLowerCase().includes(s.toLowerCase());
}

async function waitForCondition(tabId, frameId, cond, maxMs, ctx) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (isPaused()) return { matched: false, abortedCode: 'PAUSED' };
    if (cancelledIds.has(ctx.cmdId) || (ctx.deadline && Date.now() > ctx.deadline)) {
      return { matched: false, abortedCode: 'CANCELLED' };
    }
    if (cond.waitUrl) {
      const tNow = await chrome.tabs.get(tabId);
      if (!matchUrlPattern(tNow.url || '', cond.waitUrl)) {
        await sleep(80);
        continue;
      }
      if (!cond.waitText && !cond.waitSelector && !cond.waitVisible && !cond.waitGoneText && !cond.waitGoneSelector) {
        return { matched: true, abortedCode: null };
      }
    }
    try {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        func: injectedCheckWait,
        args: [cond],
      });
      if (result) {
        return { matched: true, abortedCode: null };
      }
    } catch {
      // Navigation in progress — retry gracefully instead of crashing!
    }
    await sleep(80);
  }
  return { matched: false, abortedCode: null };
}

async function actImpl(params = {}, ctx = {}) {
  const tab = await resolveTab(params.tabId, ctx.sessionId);
  await assertTabAccessAllowed(tab, 'act');
  await ensureTabUnfrozen(tab);
  const actions = Array.isArray(params.actions) ? params.actions : [];
  if (actions.length === 0) throw new Error('actions array is empty.');

  const stopOnError = params.stopOnError !== false;
  const results = [];
  let failedAt = null;
  let prevSnapshotId = tabSnapshotSeq.get(tab.id) ? `s${tabSnapshotSeq.get(tab.id)}` : null;

  // Track any new tabs spawned during actions (e.g. clicking "Edit" / target=_blank links)
  const spawnedTabIds = new Set();
  const onTabCreated = (createdTab) => {
    if (createdTab && typeof createdTab.id === 'number' && createdTab.id !== tab.id) {
      if (createdTab.openerTabId === tab.id || createdTab.windowId === tab.windowId) {
        spawnedTabIds.add(createdTab.id);
      }
    }
  };
  chrome.tabs.onCreated.addListener(onTabCreated);

  // Optional action-level JS dialog guard (works on BOTH active AND background tabs without deadlocking!)
  const hasDialogGuard = params.dialogPolicy === 'dismiss' || params.dialogPolicy === 'accept';
  const dialogsBeforeCount = hasDialogGuard ? getRecentDialogs(tab.id).length : 0;
  let dialogGuardAcquired = false;
  let mainDialogGuardInstalled = false;
  let mainWorldHandledDialogs = [];
  if (hasDialogGuard) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'MAIN',
        func: injectedDialogGuard,
        args: ['install', params.dialogPolicy],
      });
      mainDialogGuardInstalled = true;
    } catch {
      mainDialogGuardInstalled = false;
    }
    try {
      await acquireDebugger(tab.id, { dialogPolicy: params.dialogPolicy });
      dialogGuardAcquired = true;
    } catch {
      dialogGuardAcquired = false;
    }
  }

  // Non-blocking HUD updates eliminate 25-60ms of serial IPC overhead per step
  setHud(tab.id, { state: 'running', text: `TabPilot 执行中 (${actions.length} 步)...` }).catch(() => {});
  let lastHudUpdateAt = Date.now();

  try {
    for (let idx = 0; idx < actions.length; idx++) {
      // Check Pause, Cancellation, and Domain Guard BEFORE EVERY STEP!
      assertNotPaused(`act[${idx}]`);
      if (cancelledIds.has(ctx.cmdId) || (ctx.deadline && Date.now() > ctx.deadline)) {
        results.push({ type: actions[idx].type, ok: false, code: 'CANCELLED', error: 'Execution cancelled or timed out.' });
        failedAt = idx;
        break;
      }

      const freshTab = await chrome.tabs.get(tab.id);
      assertUrlAllowed(freshTab.url, `act[${idx}]`);

      const action = actions[idx];
      const { frameId, localRef } = parseFrameRef(action.ref);
      const toParsed = parseFrameRef(action.toRef);
      const semanticTarget = action.byText || action.byLabel || action.byPlaceholder || action.byRole || '';
      const target =
        action.ref ||
        action.selector ||
        semanticTarget ||
        action.waitSelector ||
        action.waitVisible ||
        action.waitText ||
        action.waitUrl ||
        '';

      if (actions.length > 1 && action.type !== 'wait') {
        const now = Date.now();
        if (now - lastHudUpdateAt >= 250) {
          lastHudUpdateAt = now;
          setHud(tab.id, {
            state: 'running',
            text: `TabPilot (${idx + 1}/${actions.length}): ${action.type} ${String(target).slice(0, 22)}`,
          }).catch(() => {});
        }
      }

      if (action.type === 'navigate') {
        const navOp = String(action.value || 'reload').toLowerCase();
        const prevUrl = freshTab.url || '';
        try {
          if (navOp === 'back') {
            try {
              await chrome.tabs.goBack(tab.id);
            } catch (backErr) {
              // Chrome's History Manipulation Intervention skips programmatic entries in chrome.tabs.goBack();
              // fall back to page history.back() when history.length > 1!
              const [{ result: went }] = await chrome.scripting.executeScript({
                target: { tabId: tab.id },
                func: () => {
                  if (history.length > 1) {
                    history.back();
                    return true;
                  }
                  return false;
                },
              });
              if (!went) throw backErr;
            }
          } else if (navOp === 'forward') {
            try {
              await chrome.tabs.goForward(tab.id);
            } catch (fwdErr) {
              await chrome.scripting.executeScript({
                target: { tabId: tab.id },
                func: () => history.forward(),
              });
              void fwdErr;
            }
          } else if (navOp === 'reload' || navOp === 'hard_reload') {
            await chrome.tabs.reload(tab.id, { bypassCache: navOp === 'hard_reload' });
          } else {
            throw new Error(`Unsupported navigate value "${navOp}" (use back, forward, reload, hard_reload).`);
          }
          await waitForTabLoad(tab.id, {
            timeoutMs: Number(action.ms || 15000),
            expectNavigationStart: true,
            previousUrl: prevUrl,
            waitUntil: 'interactive',
          });
          await chrome.scripting
            .executeScript({
              target: { tabId: tab.id },
              func: injectedWaitDomQuiet,
              args: [100, 900],
            })
            .catch(() => {});
          const navTab = await chrome.tabs.get(tab.id).catch(() => freshTab);
          assertUrlAllowed(navTab.url, `navigate[${idx}]`);
          results.push({ type: 'navigate', target: navOp, ok: true, note: navTab.url || navOp });
        } catch (navErr) {
          results.push({
            type: 'navigate',
            target: navOp,
            ok: false,
            code: 'NAVIGATE_ERROR',
            error: navErr && navErr.message ? navErr.message : String(navErr),
          });
          if (stopOnError) {
            failedAt = idx;
            break;
          }
        }
        continue;
      }

      if (action.type === 'wait') {
        const hasCond = Boolean(
          action.waitText ||
            action.waitSelector ||
            action.waitVisible ||
            action.waitGoneText ||
            action.waitGoneSelector ||
            action.waitUrl
        );
        const maxMs = Number(action.ms || (hasCond ? 10000 : 350));

        if (!hasCond) {
          const endAt = Date.now() + maxMs;
          let aborted = false;
          while (Date.now() < endAt) {
            if (isPaused() || cancelledIds.has(ctx.cmdId)) {
              aborted = true;
              break;
            }
            await sleep(Math.min(80, endAt - Date.now()));
          }
          if (aborted) {
            results.push({ type: 'wait', ok: false, code: isPaused() ? 'PAUSED' : 'CANCELLED', error: 'Wait interrupted.' });
            failedAt = idx;
            break;
          }
          results.push({ type: 'wait', ok: true, note: `waited ${maxMs}ms` });
          continue;
        }

        const waitRes = await waitForCondition(tab.id, frameId, action, maxMs, ctx);
        if (waitRes.abortedCode) {
          results.push({
            type: 'wait',
            target,
            ok: false,
            code: waitRes.abortedCode,
            error: `Wait aborted (${waitRes.abortedCode}).`,
          });
          failedAt = idx;
          break;
        }
        if (!waitRes.matched) {
          results.push({ type: 'wait', target, ok: false, code: 'WAIT_TIMEOUT', error: `Timed out after ${maxMs}ms` });
          if (stopOnError) {
            failedAt = idx;
            break;
          }
        } else {
          results.push({ type: 'wait', target, ok: true });
        }
        continue;
      }

      // Execute DOM / preparation step inside the target frame
      let stepRes;
      try {
        const [{ result }] = await chrome.scripting.executeScript({
          target: { tabId: tab.id, frameIds: [frameId] },
          func: injectedSingleAction,
          args: [{ ...action, localRef, toLocalRef: toParsed.localRef, tabActive: Boolean(freshTab.active) }],
        });
        stepRes = result;
      } catch (err) {
        stepRes = { ok: false, code: 'SCRIPT_ERROR', error: err.message };
      }

      let stepOutcome = null;
      if (stepRes && stepRes.ok) {
        try {
          if (stepRes.needTrustedClick && stepRes.rect) {
            if (frameId !== 0) {
              stepOutcome = {
                type: action.type,
                target,
                ok: false,
                code: 'IFRAME_COORD_UNSUPPORTED',
                error: 'CDP trusted click is only supported in the main frame; omit trusted:true for iframe elements.',
              };
            } else {
              await dispatchCdpClick(tab.id, stepRes.rect.cx, stepRes.rect.cy, stepRes.doubleClick, stepRes.button || 'left');
              const btnNote = stepRes.button && stepRes.button !== 'left' ? ` (${stepRes.button})` : '';
              stepOutcome = {
                type: action.type,
                target,
                ok: true,
                note: stepRes.autoTrusted ? 'auto-trusted CDP click (autofill form)' : `trusted CDP click${btnNote}`,
              };
            }
          } else if (stepRes.needCdpKey) {
            await dispatchCdpKeyCombo(tab.id, stepRes.keySpec);
            stepOutcome = { type: action.type, target, ok: true, note: `CDP key ${stepRes.keySpec}` };
          } else if (stepRes.needCdpType) {
            await dispatchCdpInsertText(tab.id, stepRes.value);
            stepOutcome = { type: action.type, target, ok: true, note: `CDP insertText (${stepRes.value.length} chars)` };
          } else if (stepRes.needMainWorldPaste) {
            let mainHandled = false;
            try {
              const [{ result: clipRes }] = await chrome.scripting.executeScript({
                target: { tabId: tab.id, frameIds: [frameId] },
                world: 'MAIN',
                func: injectedMainWorldClipboard,
                args: ['paste', stepRes.value, stepRes.html || ''],
              });
              mainHandled = Boolean(clipRes && clipRes.handled);
            } catch {
              mainHandled = false;
            }
            if (mainHandled) {
              stepOutcome = {
                type: 'paste',
                target,
                ok: true,
                note: `pasted via MAIN-world ClipboardEvent (${stepRes.value.length} chars)`,
              };
            } else {
              await dispatchCdpInsertText(tab.id, stepRes.value);
              stepOutcome = {
                type: 'paste',
                target,
                ok: true,
                note: `CDP insertText fallback (${stepRes.value.length} chars)`,
              };
            }
          } else if (stepRes.needMainWorldCopy) {
            const [{ result: copyRes }] = await chrome.scripting.executeScript({
              target: { tabId: tab.id, frameIds: [frameId] },
              world: 'MAIN',
              func: injectedMainWorldClipboard,
              args: ['copy', '', ''],
            });
            const copiedText = copyRes && copyRes.copiedText ? copyRes.copiedText : '';
            stepOutcome = {
              type: 'copy',
              target,
              ok: true,
              copiedText,
              note: copiedText ? `copied ${copyRes.length || copiedText.length} chars` : 'copied (empty)',
            };
          } else if (stepRes.needCdpDrag && stepRes.from && stepRes.to) {
            if (frameId !== 0 || toParsed.frameId !== 0) {
              stepOutcome = {
                type: 'drag',
                target,
                ok: false,
                code: 'IFRAME_COORD_UNSUPPORTED',
                error: 'CDP drag is only supported within the main frame.',
              };
            } else {
              await dispatchCdpDrag(tab.id, stepRes.from, stepRes.to);
              stepOutcome = { type: 'drag', target, ok: true, note: 'CDP drag completed' };
            }
          } else if (stepRes.needCdpUpload && stepRes.uploadAttrSelector) {
            try {
              await dispatchCdpUpload(tab.id, stepRes.uploadAttrSelector, action.files);
              const extraNote = stepRes.note ? ` (${stepRes.note})` : '';
              stepOutcome = { type: 'upload', target, ok: true, note: `uploaded ${action.files.length} file(s)${extraNote}` };
            } finally {
              chrome.scripting
                .executeScript({
                  target: { tabId: tab.id, frameIds: [frameId] },
                  func: injectedCleanupUploadAttr,
                  args: [stepRes.uploadAttrSelector],
                })
                .catch(() => {});
            }
          } else if (stepRes.needCdpFileChooserUpload && stepRes.uploadAttrSelector) {
            if (frameId !== 0) {
              stepOutcome = {
                type: 'upload',
                target,
                ok: false,
                code: 'IFRAME_COORD_UNSUPPORTED',
                error: 'File chooser button upload currently requires a main-frame target (or target the <input type="file"> directly).',
              };
            } else {
              try {
                await dispatchCdpFileChooserUpload(tab.id, stepRes.uploadAttrSelector, action.files);
                stepOutcome = {
                  type: 'upload',
                  target,
                  ok: true,
                  note: `uploaded ${action.files.length} file(s) via silent FileChooser intercept`,
                };
              } finally {
                chrome.scripting
                  .executeScript({
                    target: { tabId: tab.id, frameIds: [frameId] },
                    func: injectedCleanupUploadAttr,
                    args: [stepRes.uploadAttrSelector],
                  })
                  .catch(() => {});
              }
            }
          } else if (stepRes.needCdpDropUpload && stepRes.uploadAttrSelector) {
            try {
              await dispatchCdpDropUpload(tab.id, frameId, stepRes.uploadAttrSelector, action.files);
              stepOutcome = {
                type: 'upload',
                target,
                ok: true,
                note: `dropped ${action.files.length} local file(s) onto dropzone`,
              };
            } finally {
              chrome.scripting
                .executeScript({
                  target: { tabId: tab.id, frameIds: [frameId] },
                  func: injectedCleanupUploadAttr,
                  args: [stepRes.uploadAttrSelector],
                })
                .catch(() => {});
            }
          } else {
            stepOutcome = {
              type: action.type,
              target,
              ok: true,
              note: stepRes.note,
              ...(stepRes.copiedText !== undefined ? { copiedText: stepRes.copiedText } : {}),
            };
          }
        } catch (cdpErr) {
          stepOutcome = {
            type: action.type,
            target,
            ok: false,
            code: 'CDP_ERROR',
            error: cdpErr && cdpErr.message ? cdpErr.message : String(cdpErr),
          };
        }
      } else {
        stepOutcome = {
          type: action.type,
          target,
          ok: false,
          code: stepRes?.code || 'ACTION_FAILED',
          error: stepRes?.error || 'Action failed',
        };
      }

      // Inline fast expectation check (eliminates extra LLM round-trips & waits!)
      const hasExpect = Boolean(action.expectText || action.expectGoneText || action.expectSelector || action.expectUrl);
      if (stepOutcome.ok && hasExpect) {
        const expectMs = Number(action.expectMs || 5000);
        const expRes = await waitForCondition(
          tab.id,
          frameId,
          {
            waitText: action.expectText,
            waitGoneText: action.expectGoneText,
            waitSelector: action.expectSelector,
            waitUrl: action.expectUrl,
          },
          expectMs,
          ctx
        );
        if (expRes.abortedCode) {
          stepOutcome = {
            ...stepOutcome,
            ok: false,
            code: expRes.abortedCode,
            error: `Post-action expect aborted (${expRes.abortedCode}).`,
          };
        } else if (!expRes.matched) {
          stepOutcome = {
            ...stepOutcome,
            ok: false,
            code: 'EXPECT_TIMEOUT',
            error: `Action ran, but expected state was not observed within ${expectMs}ms.`,
          };
        } else {
          stepOutcome.verified = true;
          stepOutcome.note = stepOutcome.note ? `${stepOutcome.note} [verified]` : 'verified';
        }
      }

      results.push(stepOutcome);
      if (!stepOutcome.ok) {
        if (stopOnError) {
          failedAt = idx;
          break;
        }
      }

      if (idx < actions.length - 1 && actions[idx + 1].type !== 'wait') {
        await sleep(45);
      }
    }
  } finally {
    chrome.tabs.onCreated.removeListener(onTabCreated);
    if (mainDialogGuardInstalled) {
      try {
        const [{ result: dgRes }] = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: 'MAIN',
          func: injectedDialogGuard,
          args: ['restore'],
        });
        if (dgRes && Array.isArray(dgRes.dialogs)) {
          mainWorldHandledDialogs = dgRes.dialogs;
        }
      } catch {
        // ignore if tab navigated away
      }
    }
    if (dialogGuardAcquired) {
      await releaseDebugger(tab.id).catch(() => {});
    }
    setHud(tab.id, {
      paused: isPaused(),
      state: isPaused() ? 'paused' : 'done',
      text: isPaused() ? '已暂停 · 人工接管中' : failedAt !== null ? `TabPilot 在第 ${failedAt + 1} 步停止` : 'TabPilot 已连接',
    }).catch(() => {});
  }

  const settleMs = Number(params.settleMs ?? 120);
  if (settleMs > 0 && !isPaused()) await sleep(settleMs);

  // Collect metadata of any new tabs spawned by these actions (e.g. "Edit" button opening a new tab)
  const openedTabs = [];
  if (spawnedTabIds.size > 0) {
    for (const newId of spawnedTabIds) {
      const nt = await chrome.tabs.get(newId).catch(() => null);
      if (nt) {
        openedTabs.push({
          id: nt.id,
          title: nt.title || '',
          url: nt.url || nt.pendingUrl || '',
          active: Boolean(nt.active),
        });
      }
    }
  }

  // If the last action triggered a full-page navigation (e.g. submit/link click or expectUrl),
  // wait until the destination document is interactive before extracting readAfter/snapshot!
  if (!isPaused()) {
    const postTab = await chrome.tabs.get(tab.id).catch(() => null);
    if (postTab && postTab.status === 'loading') {
      await waitForTabLoad(tab.id, { timeoutMs: 10000, waitUntil: 'interactive' });
      await chrome.scripting
        .executeScript({
          target: { tabId: tab.id },
          func: injectedWaitDomQuiet,
          args: [100, 900],
        })
        .catch(() => {});
    }
  }

  // Smart returnMode: defaults to 'diff' when a prior snapshot exists (saves 60-80% tokens & speeds up LLM turns!)
  const returnMode =
    params.returnMode ||
    (params.readAfter
      ? 'read'
      : params.snapshotAfter === false
        ? 'none'
        : params.diffSnapshot === false
          ? 'snapshot'
          : prevSnapshotId
            ? 'diff'
            : 'snapshot');

  let snapshot = null;
  let pageText = null;
  let readError = null;
  let snapshotError = null;
  if (!isPaused()) {
    const maxElements = Number(params.maxElements || 50);
    const maxChars = Number(params.maxChars || 8000);
    if (returnMode === 'both') {
      const [sRes, rRes] = await Promise.all([
        snapshotImpl({ tabId: tab.id, maxElements, sinceSnapshot: params.diffSnapshot ? prevSnapshotId : null }, ctx).catch((err) => {
          snapshotError = err && err.message ? err.message : String(err);
          return null;
        }),
        readPageImpl({ tabId: tab.id, maxChars }, ctx).catch((err) => {
          readError = err && err.message ? err.message : String(err);
          return null;
        }),
      ]);
      snapshot = sRes;
      pageText = rRes ? rRes.text : null;
    } else if (returnMode === 'read') {
      const rRes = await readPageImpl({ tabId: tab.id, maxChars }, ctx).catch((err) => {
        readError = err && err.message ? err.message : String(err);
        return null;
      });
      pageText = rRes ? rRes.text : null;
    } else if (returnMode === 'diff' || returnMode === 'snapshot') {
      snapshot = await snapshotImpl(
        {
          tabId: tab.id,
          maxElements,
          sinceSnapshot: returnMode === 'diff' ? prevSnapshotId : null,
        },
        ctx
      ).catch((err) => {
        snapshotError = err && err.message ? err.message : String(err);
        return null;
      });
    }
  }

  const completed = results.filter((r) => r.ok).length;
  const skipped = failedAt !== null ? actions.length - (failedAt + 1) : 0;
  const cdpDialogs = hasDialogGuard ? getRecentDialogs(tab.id).slice(dialogsBeforeCount) : [];
  const handledDialogs = [...mainWorldHandledDialogs, ...cdpDialogs];

  return {
    ok: failedAt === null && results.every((r) => r.ok),
    tabId: tab.id,
    total: actions.length,
    completed,
    failedAt,
    skipped,
    results,
    openedTabs,
    handledDialogs,
    readError,
    snapshotError,
    snapshot,
    pageText,
  };
}

async function readPageImpl(params = {}, ctx = {}) {
  if (Array.isArray(params.tabIds) && params.tabIds.length > 0) {
    assertNotPaused('read_page');
    const ids = params.tabIds.slice(0, 10);
    const perTabChars = Number(params.maxChars || Math.max(1200, Math.floor(10000 / ids.length)));
    const pages = await Promise.all(
      ids.map((tid) =>
        readPageImpl({ ...params, tabId: tid, tabIds: undefined, maxChars: perTabChars }, ctx).catch((err) => ({
          tabId: tid,
          error: err && err.message ? err.message : String(err),
        }))
      )
    );
    return { batch: true, count: pages.length, pages };
  }

  const tab = await resolveTab(params.tabId, ctx.sessionId);
  await assertTabAccessAllowed(tab, 'read_page');
  await ensureTabUnfrozen(tab);

  const maxChars = Number(params.maxChars || 15000);
  const includeIframes = params.includeIframes !== false;

  const execResults = await chrome.scripting.executeScript({
    target: { tabId: tab.id, allFrames: includeIframes },
    func: injectedReadPage,
    args: [params.selector || null, maxChars],
  });

  const parts = [];
  let title = tab.title || '';
  let url = tab.url || '';

  for (const r of execResults) {
    if (!r || !r.result || r.result.error) continue;
    if (r.frameId === 0) {
      title = r.result.title || title;
      url = r.result.url || url;
      if (r.result.text) parts.unshift(r.result.text);
    } else if (r.result.text) {
      parts.push(`\n--- [Iframe f${r.frameId}: ${r.result.url}] ---\n${r.result.text}`);
    }
  }

  const combined = parts.join('\n').slice(0, maxChars);
  return { tabId: tab.id, title, url, text: combined };
}

async function screenshotImpl(params = {}, ctx = {}) {
  const tab = await resolveTab(params.tabId, ctx.sessionId);
  await assertTabAccessAllowed(tab, 'screenshot');

  if (params.format === 'pdf') {
    await acquireDebugger(tab.id);
    try {
      const pdfRes = await sendCdp(tab.id, 'Page.printToPDF', {
        printBackground: params.printBackground !== false,
        preferCSSPageSize: true,
        landscape: Boolean(params.landscape),
      });
      return {
        tabId: tab.id,
        url: tab.url,
        method: 'cdp_pdf',
        mimeType: 'application/pdf',
        annotated: false,
        base64: pdfRes.data,
      };
    } finally {
      await releaseDebugger(tab.id);
    }
  }

  const format = params.format === 'png' ? 'png' : 'jpeg';
  const quality = Math.min(100, Math.max(10, Number(params.quality || 80)));
  const fullPage = Boolean(params.fullPage);
  const annotate = Boolean(params.annotate);
  const hasCrop = Boolean(params.ref || params.selector);

  // Temporarily show Set-of-Mark badges if annotate=true
  if (annotate) {
    await chrome.scripting
      .executeScript({
        target: { tabId: tab.id },
        func: injectedSomOverlay,
        args: [true],
      })
      .catch(() => {});
  }

  try {
    let clip = null;
    if (hasCrop) {
      const { frameId, localRef } = parseFrameRef(params.ref);
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [frameId] },
        func: injectedGetElementRect,
        args: [localRef, params.selector || null],
      });
      if (result && result.error) throw new Error(result.error);
      clip = { x: result.x, y: result.y, width: result.width, height: result.height, scale: 1 };
    }

    // Fast silent path for active tab when no fullPage & no crop, with active-tab race guard!
    if (!fullPage && !clip && tab.active) {
      try {
        const [beforeActive] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
        if (beforeActive && beforeActive.id === tab.id) {
          const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
            format,
            quality: format === 'jpeg' ? quality : undefined,
          });
          const [afterActive] = await chrome.tabs.query({ active: true, windowId: tab.windowId });
          if (afterActive && afterActive.id === tab.id) {
            return {
              tabId: tab.id,
              url: tab.url,
              mimeType: format === 'png' ? 'image/png' : 'image/jpeg',
              base64: dataUrl.split(',')[1],
              annotated: annotate,
              method: 'captureVisibleTab',
            };
          }
        }
      } catch {
        // fall through to exact-tab CDP screenshot
      }
    }

    // Exact-tab CDP screenshot (works on background tabs without stealing focus, supports clip & fullPage)
    await acquireDebugger(tab.id);
    try {
      const cdpParams = {
        format,
        ...(format === 'jpeg' ? { quality } : {}),
        ...(fullPage ? { captureBeyondViewport: true } : {}),
        ...(clip ? { clip } : {}),
      };
      const res = await sendCdp(tab.id, 'Page.captureScreenshot', cdpParams);
      return {
        tabId: tab.id,
        url: tab.url,
        mimeType: format === 'png' ? 'image/png' : 'image/jpeg',
        base64: res.data,
        annotated: annotate,
        method: 'cdp',
      };
    } finally {
      await releaseDebugger(tab.id);
    }
  } finally {
    if (annotate) {
      await chrome.scripting
        .executeScript({
          target: { tabId: tab.id },
          func: injectedSomOverlay,
          args: [false],
        })
        .catch(() => {});
    }
  }
}

async function evalImpl(params = {}, ctx = {}) {
  const tab = await resolveTab(params.tabId, ctx.sessionId);
  await assertTabAccessAllowed(tab, 'eval');
  const expression = String(params.expression || '');
  if (!expression) throw new Error('expression is required.');

  // Strictly separate PRE_EXEC_CSP_BLOCK (safe to fallback to CDP) from RUNTIME_ERROR (NEVER replay!)
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: 'MAIN',
    func: async (code) => {
      let fn;
      try {
        fn = new Function(`return (async () => {\nreturn (\n${code}\n);\n})();`);
      } catch (compileErr) {
        const msg = String(compileErr && compileErr.message ? compileErr.message : compileErr);
        const isCsp = compileErr?.name === 'EvalError' || /Content Security Policy|unsafe-eval/i.test(msg);
        return { stage: isCsp ? 'PRE_EXEC_CSP_BLOCK' : 'PRE_EXEC_SYNTAX', error: msg };
      }

      let rawVal;
      try {
        rawVal = await fn();
      } catch (runErr) {
        return {
          stage: 'RUNTIME_ERROR',
          error: String(runErr && runErr.stack ? runErr.stack : runErr),
        };
      }

      try {
        return { stage: 'OK', value: rawVal === undefined ? null : JSON.parse(JSON.stringify(rawVal)) };
      } catch (serErr) {
        return { stage: 'SERIALIZE_ERROR', error: `Expression executed, but result is not JSON-serializable: ${serErr.message}` };
      }
    },
    args: [expression],
  });

  if (result && result.stage === 'OK') {
    return { tabId: tab.id, value: result.value, method: 'scripting' };
  }
  if (result && (result.stage === 'RUNTIME_ERROR' || result.stage === 'SERIALIZE_ERROR')) {
    // NEVER replay over CDP after user code has already started executing!
    throw new Error(`${result.stage}: ${result.error}`);
  }

  // Only reaches here when code NEVER executed (CSP blocked new Function, or multi-statement block syntax)
  await acquireDebugger(tab.id);
  try {
    const evalRes = await sendCdp(tab.id, 'Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (evalRes.exceptionDetails) {
      throw new Error(
        evalRes.exceptionDetails.exception?.description ||
          evalRes.exceptionDetails.text ||
          'Evaluation threw an exception'
      );
    }
    return {
      tabId: tab.id,
      value: evalRes.result ? evalRes.result.value : null,
      method: 'cdp',
    };
  } finally {
    await releaseDebugger(tab.id);
  }
}

async function consoleNetworkImpl(params = {}, ctx = {}) {
  const tab = await resolveTab(params.tabId, ctx.sessionId);
  const action = params.action || 'get';

  if (action === 'stop') {
    return stopMonitor(tab.id);
  }

  await assertTabAccessAllowed(tab, 'console_network');

  if (action === 'clear') {
    return clearMonitor(tab.id);
  }
  if (action === 'start') {
    return startMonitor(tab.id, params.dialogPolicy || 'dismiss');
  }
  if (action === 'get_body') {
    return getRequestBody(tab.id, params.requestId);
  }

  const data = await getMonitorData(tab.id, params);
  return {
    ...data,
    url: tab.url,
    recentDialogs: getRecentDialogs(tab.id),
  };
}

async function downloadsImpl(params = {}, ctx = {}) {
  assertNotPaused('downloads');
  const action = params.action || 'list';
  const limit = Number(params.limit || 10);
  const filterStr = params.filenameContains ? String(params.filenameContains).toLowerCase() : null;
  const startedAfter =
    action === 'wait'
      ? Number(params.sinceMs || Date.now() - 3000)
      : params.sinceMs
        ? Number(params.sinceMs)
        : 0;

  const queryRecent = async () => {
    const items = await chrome.downloads.search({ orderBy: ['-startTime'], limit: Math.max(limit, 30) });
    return items
      .filter((d) => (!filterStr ? true : String(d.filename || '').toLowerCase().includes(filterStr)))
      .filter((d) => {
        if (!startedAfter) return true;
        const ts = Date.parse(d.startTime || '');
        return Number.isFinite(ts) ? ts >= startedAfter : true;
      })
      .slice(0, limit)
      .map((d) => ({
        id: d.id,
        filename: d.filename,
        url: d.url,
        state: d.state,
        mime: d.mime,
        fileSize: d.fileSize,
        bytesReceived: d.bytesReceived,
        startTime: d.startTime,
        endTime: d.endTime,
        error: d.error || undefined,
      }));
  };

  if (action === 'wait') {
    const timeoutMs = Number(params.timeoutMs || 20000);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      assertNotPaused('downloads');
      if (cancelledIds.has(ctx.cmdId) || (ctx.deadline && Date.now() > ctx.deadline)) {
        return { completed: false, cancelled: true, downloads: await queryRecent() };
      }
      const items = await queryRecent();
      const inProg = items.find((d) => d.state === 'in_progress');
      if (!inProg && items.length > 0 && items[0].state === 'complete') {
        return { completed: true, downloads: items };
      }
      await sleep(200);
    }
    return { completed: false, timedOut: true, downloads: await queryRecent() };
  }

  return { downloads: await queryRecent() };
}

async function userContextImpl(params = {}, ctx = {}) {
  assertNotPaused('user_context');
  const tab = await resolveTab(params.tabId, ctx.sessionId);
  await assertTabAccessAllowed(tab, 'user_context');

  let selection = null;
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: injectedGetUserSelection,
    });
    selection = result;
  } catch {
    selection = null;
  }

  const picked = lastUserPickedElement;
  if (params.clearPicked) {
    lastUserPickedElement = null;
  }

  return {
    tabId: tab.id,
    activeSelection: selection,
    lastPickedElement: picked,
  };
}

async function focusTabImpl(params = {}, ctx = {}) {
  const tab = await resolveTab(params.tabId, ctx.sessionId, true);
  await assertTabAccessAllowed(tab, 'focus_tab');
  await chrome.windows.update(tab.windowId, { focused: true });
  await chrome.tabs.update(tab.id, { active: true });
  return { tabId: tab.id, focused: true, url: tab.url };
}

async function closeTabImpl(params = {}, ctx = {}) {
  assertNotPaused('close_tab');
  // Require explicit numeric tabId — never implicitly close user's active tab!
  const tab = await resolveTab(params.tabId, ctx.sessionId, true);
  await assertTabAccessAllowed(tab, 'close_tab');
  await chrome.tabs.remove(tab.id);
  return { tabId: tab.id, closed: true };
}

async function dispatchCommand(method, params, ctx) {
  await loadSettings();
  if (cancelledIds.has(ctx.cmdId) || (ctx.deadline && Date.now() > ctx.deadline)) {
    throw new Error('CANCELLED: Command cancelled or deadline exceeded before start.');
  }

  if (method === 'read_page' && Array.isArray(params.tabIds) && params.tabIds.length > 0) {
    return readPageImpl(params, ctx);
  }

  switch (method) {
    case 'status': {
      const st = getState();
      const list = await listTabsImpl({ onlyAgyGroup: true }, ctx);
      const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return {
        extensionId: chrome.runtime.id,
        version: VERSION,
        paused: st.paused,
        scopeMode: st.scopeMode,
        blockedDomains: st.blockedDomains,
        hudEnabled: st.hudEnabled,
        collapseGroup: st.collapseGroup,
        lastPickedElement: lastUserPickedElement,
        agyTabs: list.tabs,
        activeTab: activeTabs[0]
          ? {
              id: activeTabs[0].id,
              title: st.paused ? '(hidden while paused)' : activeTabs[0].title,
              url: st.paused ? '(hidden while paused)' : activeTabs[0].url,
            }
          : null,
      };
    }
    case 'list_tabs':
      return listTabsImpl(params, ctx);
    case 'open':
      return openImpl(params, ctx);
    case 'downloads':
      return downloadsImpl(params, ctx);
    case 'focus_tab':
      return focusTabImpl(params, ctx);
    case 'close_tab':
      return closeTabImpl(params, ctx);
    case 'close_agy_tabs': {
      assertNotPaused('close_agy_tabs');
      let ids = [];
      const reqGroupName = params.groupName ? String(params.groupName).trim() : '';
      if (params.allSessions) {
        const res = await listTabsImpl({ onlyAgyGroup: true }, ctx);
        ids = res.tabs.filter((t) => t.ownedByBridge || t.inAgyGroup).map((t) => t.id);
      } else {
        const sessIds = getActiveSessionGroupTabIds(ctx.sessionId, reqGroupName);
        if (sessIds.length > 0) {
          const allTabs = await chrome.tabs.query({});
          const aliveSet = new Set(allTabs.map((t) => t.id));
          ids = sessIds.filter((id) => aliveSet.has(id));
          clearSessionGroup(ctx.sessionId, reqGroupName);
        }
      }
      if (ids.length) {
        await chrome.tabs.remove(ids);
      }
      return {
        closed: ids.length,
        tabIds: ids,
        scope: params.allSessions ? 'all_sessions' : reqGroupName ? `group:${normalizeGroupKey(reqGroupName)}` : 'current_group',
      };
    }
    case 'reload_extension': {
      assertNotPaused('reload_extension');
      setTimeout(() => {
        try {
          chrome.runtime.reload();
        } catch {
          // ignore
        }
      }, 120);
      return { reloading: true, previousVersion: VERSION };
    }
    default: {
      // Serialize all per-tab operations through FIFO queue to prevent concurrent interleaving
      const tab = await resolveTab(params.tabId, ctx.sessionId);
      const boundParams = { ...params, tabId: tab.id };
      return enqueueTab(tab.id, async () => {
        if (cancelledIds.has(ctx.cmdId) || (ctx.deadline && Date.now() > ctx.deadline)) {
          throw new Error('CANCELLED: Command cancelled or timed out while queued.');
        }
        await ensureTabUnfrozen(tab);
        connectedTabs.add(tab.id);
        dismissedHudTabs.delete(tab.id);

        if (method === 'screenshot') {
          // Hide HUD + wait paint frames so captured screenshots are 100% clean webpage pixels
          screenshotHidingTabs.add(tab.id);
          try {
            await setHud(tab.id, { remove: true });
            await sleep(45);
            return await screenshotImpl(boundParams, ctx);
          } finally {
            screenshotHidingTabs.delete(tab.id);
            setHud(tab.id, {
              paused: isPaused(),
              state: isPaused() ? 'paused' : 'done',
              text: isPaused() ? '已暂停' : 'TabPilot 已连接',
            }).catch(() => {});
          }
        }

        if (method === 'act') {
          return actImpl(boundParams, ctx);
        }

        const runningLabels = {
          snapshot: 'TabPilot 正在读取页面',
          read_page: 'TabPilot 正在阅读内容',
          eval: 'TabPilot 正在执行脚本',
          console_network: 'TabPilot 正在检查网络',
          user_context: 'TabPilot 正在读取指点',
        };
        setHud(tab.id, { state: 'running', text: runningLabels[method] || 'TabPilot 操作中' }).catch(() => {});
        try {
          switch (method) {
            case 'snapshot':
              return await snapshotImpl(boundParams, ctx);
            case 'read_page':
              return await readPageImpl(boundParams, ctx);
            case 'eval':
              return await evalImpl(boundParams, ctx);
            case 'console_network':
              return await consoleNetworkImpl(boundParams, ctx);
            case 'user_context':
              return await userContextImpl(boundParams, ctx);
            default:
              throw new Error(`Unknown bridge command: ${method}`);
          }
        } finally {
          setHud(tab.id, {
            paused: isPaused(),
            state: isPaused() ? 'paused' : 'done',
            text: isPaused() ? '已暂停' : 'TabPilot 已连接',
          }).catch(() => {});
        }
      });
    }
  }
}

connectWebSocket();
