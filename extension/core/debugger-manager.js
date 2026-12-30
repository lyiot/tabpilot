/**
 * Ref-counted, mutex-serialized per-tab CDP DebuggerManager with warm burst reuse.
 * v1.3.0:
 * - Serializes BOTH attachPromise and detachPromise (zero concurrent attach/detach races)
 * - 2s warm burst grace pool: avoids repeated attach/detach jitter across chained CDP clicks/keys/screenshots
 * - Reconciles live attachment state via chrome.debugger.getTargets() on SW wake
 * - Resets dialogPolicy to 'dismiss' cleanly when persistent lease ends (no policy bleed)
 */

const leases = new Map();
const eventListeners = new Set();
let warmDetachGraceMs = 2000;

export function setWarmDetachGraceMs(ms) {
  warmDetachGraceMs = Math.max(0, Number(ms) || 0);
}

export function onDebuggerEvent(fn) {
  eventListeners.add(fn);
  return () => eventListeners.delete(fn);
}

function getEntry(tabId) {
  let entry = leases.get(tabId);
  if (!entry) {
    entry = {
      count: 0,
      persistent: false,
      attachPromise: null,
      detachPromise: null,
      detachTimer: null,
      attached: false,
      dialogPolicy: 'dismiss',
      dialogs: [],
    };
    leases.set(tabId, entry);
  }
  return entry;
}

function clearDetachTimer(entry) {
  if (entry && entry.detachTimer) {
    clearTimeout(entry.detachTimer);
    entry.detachTimer = null;
  }
}

async function isActuallyAttached(tabId) {
  try {
    const targets = await chrome.debugger.getTargets();
    return targets.some((t) => t.tabId === tabId && t.attached);
  } catch {
    return false;
  }
}

async function performDetach(tabId, entry) {
  clearDetachTimer(entry);
  if (!entry.attached || entry.persistent || entry.count > 0) return;
  entry.attached = false;
  entry.dialogPolicy = 'dismiss';
  const p = (async () => {
    try {
      await chrome.debugger.detach({ tabId });
    } catch {
      // already detached
    }
  })();
  entry.detachPromise = p;
  try {
    await p;
  } finally {
    if (entry.detachPromise === p) entry.detachPromise = null;
  }
}

export async function acquireDebugger(tabId, options = {}) {
  const entry = getEntry(tabId);
  clearDetachTimer(entry);

  // Wait for any in-flight detach or attach to settle first
  while (entry.detachPromise || entry.attachPromise) {
    if (entry.detachPromise) await entry.detachPromise.catch(() => {});
    if (entry.attachPromise) await entry.attachPromise.catch(() => {});
  }

  if (options.dialogPolicy) {
    entry.dialogPolicy = options.dialogPolicy;
  } else if (!entry.persistent && entry.count === 0) {
    entry.dialogPolicy = 'dismiss';
  }

  if (!entry.attached) {
    entry.attachPromise = (async () => {
      try {
        await chrome.debugger.attach({ tabId }, '1.3');
      } catch (err) {
        const msg = String(err && err.message ? err.message : err);
        const alreadyOurs = /already attached to (this|the) tab/i.test(msg) && (await isActuallyAttached(tabId));
        if (!alreadyOurs) {
          throw err;
        }
      }
      entry.attached = true;
      try {
        await chrome.debugger.sendCommand({ tabId }, 'Page.enable');
      } catch {
        // ignore if Page.enable unsupported on target
      }
    })();
    try {
      await entry.attachPromise;
    } finally {
      entry.attachPromise = null;
    }
  }

  if (options.persistent) {
    entry.persistent = true;
  } else {
    entry.count += 1;
  }

  return entry;
}

export async function releaseDebugger(tabId, options = {}) {
  const entry = leases.get(tabId);
  if (!entry) return;

  if (options.persistent) {
    entry.persistent = false;
    entry.dialogPolicy = 'dismiss';
  } else {
    entry.count = Math.max(0, entry.count - 1);
  }

  if (!entry.persistent && entry.count === 0 && entry.attached) {
    entry.dialogPolicy = 'dismiss';
    const immediate = Boolean(options.immediate || options.persistent || warmDetachGraceMs <= 0);
    if (immediate) {
      await performDetach(tabId, entry);
    } else {
      clearDetachTimer(entry);
      entry.detachTimer = setTimeout(() => {
        entry.detachTimer = null;
        performDetach(tabId, entry).catch(() => {});
      }, warmDetachGraceMs);
    }
  }
}

export async function forceDetachDebugger(tabId) {
  const entry = leases.get(tabId);
  if (entry) {
    clearDetachTimer(entry);
    entry.count = 0;
    entry.persistent = false;
    entry.attached = false;
    entry.dialogPolicy = 'dismiss';
  }
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // ignore
  }
}

export async function detachAllWarmDebuggers() {
  const tasks = [];
  for (const [tabId, entry] of leases.entries()) {
    if (entry.detachTimer || (entry.attached && !entry.persistent && entry.count === 0)) {
      tasks.push(performDetach(tabId, entry));
    }
  }
  await Promise.allSettled(tasks);
}

export async function sendCdp(tabId, method, params = {}, timeoutMs = 15000) {
  const ms = Number(timeoutMs) > 0 ? Number(timeoutMs) : 15000;
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`CDP command "${method}" timed out after ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([chrome.debugger.sendCommand({ tabId }, method, params), timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function getRecentDialogs(tabId) {
  const entry = leases.get(tabId);
  return entry ? entry.dialogs.slice(-20) : [];
}

export function isDebuggerPersistent(tabId) {
  const entry = leases.get(tabId);
  return Boolean(entry && entry.persistent && entry.attached);
}

export function initDebuggerListeners() {
  chrome.debugger.onEvent.addListener((source, method, params) => {
    const tabId = source.tabId;
    if (tabId && method === 'Page.javascriptDialogOpening') {
      const entry = getEntry(tabId);
      entry.dialogs.push({
        ts: Date.now(),
        type: params.type,
        message: params.message,
        url: params.url,
        handledAs: entry.dialogPolicy,
      });
      if (entry.dialogs.length > 50) entry.dialogs.shift();
      if (entry.dialogPolicy !== 'none') {
        chrome.debugger
          .sendCommand({ tabId }, 'Page.handleJavaScriptDialog', {
            accept: entry.dialogPolicy === 'accept',
            promptText: '',
          })
          .catch(() => {});
      }
    }
    for (const fn of eventListeners) {
      try {
        fn(source, method, params);
      } catch {
        // ignore listener errors
      }
    }
  });

  chrome.debugger.onDetach.addListener((source) => {
    const entry = leases.get(source.tabId);
    if (entry) {
      clearDetachTimer(entry);
      entry.attached = false;
      entry.count = 0;
      entry.persistent = false;
      entry.dialogPolicy = 'dismiss';
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    const entry = leases.get(tabId);
    if (entry) clearDetachTimer(entry);
    leases.delete(tabId);
  });
}
