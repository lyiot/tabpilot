/**
 * Permission, scope, pause (fail-closed), and session tab ownership guard.
 */

export const DEFAULT_PORT = 19222;
export const AGY_GROUP_TITLE = 'Pilot';
export const AGY_GROUP_COLOR = 'blue';
export const AGY_GROUP_COLORS = ['blue', 'cyan', 'purple', 'green', 'pink', 'orange', 'yellow', 'red'];

const RESTRICTED_SCHEMES = ['chrome:', 'chrome-extension:', 'edge:', 'about:', 'devtools:', 'view-source:'];
const RESTRICTED_HOSTS = ['chromewebstore.google.com', 'chrome.google.com'];

let state = {
  loaded: false,
  paused: false,
  port: DEFAULT_PORT,
  scopeMode: 'all_tabs', // 'all_tabs' | 'agy_only'
  blockedDomains: [],
  hudEnabled: true,
  collapseGroup: true,
  browserId: '',
};

// Persisted in chrome.storage.session across MV3 SW restarts
// Map<sessionId, number> and Set<tabId> created by bridge, plus per-(session, groupName) tab group info
let sessionTabMap = {}; // sessionId -> lastTabId
let sessionGroups = {}; // `${sessionId}::${groupKey}` -> { sessionId, groupKey, groupId, title, color, tabIds: [] }
let sessionActiveGroupKey = {}; // sessionId -> active groupKey
let sessionOwnedTabs = {}; // sessionId -> number[]
let bridgeOwnedTabs = new Set();
let sessionHydrated = false;
let sessionHydratePromise = null;
let persistChain = Promise.resolve();
let persistDirty = false;

export function normalizeGroupKey(groupName) {
  let raw = String(groupName || '').trim().replace(/\s+/g, ' ');
  if (!raw) return '';
  raw = raw.replace(/^(?:Pilot|AGY)[·-]\s*/i, '').trim();
  if (/^(?:Pilot|AGY)$/i.test(raw)) return '';
  return raw.slice(0, 14).toLowerCase();
}

function groupStorageKey(sessionId, groupKey) {
  return `${sessionId}::${groupKey || '__default__'}`;
}

async function hydrateSessionStateOnce() {
  if (sessionHydrated) return;
  if (sessionHydratePromise) return sessionHydratePromise;
  sessionHydratePromise = (async () => {
    try {
      if (chrome.storage.session) {
        const s = await chrome.storage.session.get([
          'sessionTabMap',
          'sessionGroups',
          'sessionActiveGroupKey',
          'sessionOwnedTabs',
          'bridgeOwnedTabs',
        ]);
        if (s.sessionTabMap && typeof s.sessionTabMap === 'object') {
          sessionTabMap = { ...s.sessionTabMap, ...sessionTabMap };
        }
        if (s.sessionGroups && typeof s.sessionGroups === 'object') {
          // Merge persisted groups without overwriting any freshly mutated in-memory entries
          const normalized = {};
          for (const [k, v] of Object.entries(s.sessionGroups)) {
            if (!v || typeof v !== 'object') continue;
            if (k.includes('::')) {
              normalized[k] = v;
            } else {
              const gKey = normalizeGroupKey(v.title) || '__default__';
              normalized[groupStorageKey(k, gKey)] = {
                sessionId: k,
                groupKey: gKey,
                ...v,
              };
            }
          }
          sessionGroups = { ...normalized, ...sessionGroups };
        }
        if (s.sessionActiveGroupKey && typeof s.sessionActiveGroupKey === 'object') {
          sessionActiveGroupKey = { ...s.sessionActiveGroupKey, ...sessionActiveGroupKey };
        }
        if (s.sessionOwnedTabs && typeof s.sessionOwnedTabs === 'object') {
          for (const [sid, ids] of Object.entries(s.sessionOwnedTabs)) {
            if (!Array.isArray(ids)) continue;
            sessionOwnedTabs[sid] = Array.from(new Set([...ids, ...(sessionOwnedTabs[sid] || [])]));
          }
        }
        if (Array.isArray(s.bridgeOwnedTabs)) {
          for (const tid of s.bridgeOwnedTabs) bridgeOwnedTabs.add(tid);
        }
      }
    } catch {
      // session storage optional fallback
    } finally {
      sessionHydrated = true;
      sessionHydratePromise = null;
    }
  })();
  return sessionHydratePromise;
}

export function getState() {
  return { ...state, blockedDomains: [...state.blockedDomains] };
}

export async function loadSettings() {
  try {
    const data = await chrome.storage.local.get([
      'paused',
      'port',
      'scopeMode',
      'blockedDomains',
      'hudEnabled',
      'collapseGroup',
      'browserId',
    ]);
    state.paused = Boolean(data.paused);
    state.port = Number(data.port) || DEFAULT_PORT;
    state.scopeMode = data.scopeMode === 'agy_only' ? 'agy_only' : 'all_tabs';
    state.blockedDomains = Array.isArray(data.blockedDomains)
      ? data.blockedDomains.map((d) => String(d).trim().toLowerCase()).filter(Boolean)
      : [];
    state.hudEnabled = data.hudEnabled !== false;
    state.collapseGroup = data.collapseGroup !== false;
    if (data.browserId && typeof data.browserId === 'string') {
      state.browserId = data.browserId;
    } else {
      state.browserId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `br-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      chrome.storage.local.set({ browserId: state.browserId }).catch(() => {});
    }
    state.loaded = true;
  } catch {
    // Fail-closed: if storage read fails, pause actuation instead of allowing unrestricted access
    state.paused = true;
  }

  await hydrateSessionStateOnce();
  return getState();
}

function persistSessionState() {
  persistDirty = true;
  persistChain = persistChain
    .catch(() => {})
    .then(async () => {
      if (!persistDirty) return;
      persistDirty = false;
      try {
        if (chrome.storage.session) {
          await chrome.storage.session.set({
            sessionTabMap,
            sessionGroups,
            sessionActiveGroupKey,
            sessionOwnedTabs,
            bridgeOwnedTabs: Array.from(bridgeOwnedTabs),
          });
        }
      } catch {
        // ignore
      }
    });
  return persistChain;
}

export function resetSessionStateForTests() {
  sessionTabMap = {};
  sessionGroups = {};
  sessionActiveGroupKey = {};
  sessionOwnedTabs = {};
  bridgeOwnedTabs = new Set();
  sessionHydrated = false;
  sessionHydratePromise = null;
  persistChain = Promise.resolve();
  persistDirty = false;
}

export async function updateSettings(patch) {
  if (typeof patch.paused === 'boolean') state.paused = patch.paused;
  if (typeof patch.port === 'number' && patch.port >= 1024 && patch.port <= 65535) state.port = patch.port;
  if (patch.scopeMode === 'agy_only' || patch.scopeMode === 'all_tabs') state.scopeMode = patch.scopeMode;
  if (Array.isArray(patch.blockedDomains)) {
    state.blockedDomains = patch.blockedDomains
      .map((d) => String(d).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
      .filter(Boolean);
  }
  if (typeof patch.hudEnabled === 'boolean') state.hudEnabled = patch.hudEnabled;
  if (typeof patch.collapseGroup === 'boolean') state.collapseGroup = patch.collapseGroup;

  await chrome.storage.local.set({
    paused: state.paused,
    port: state.port,
    scopeMode: state.scopeMode,
    blockedDomains: state.blockedDomains,
    hudEnabled: state.hudEnabled,
    collapseGroup: state.collapseGroup,
  });
  return getState();
}

export function isPaused() {
  return state.paused;
}

export function assertNotPaused(method) {
  if (state.paused) {
    throw new Error(
      `PAUSED: Human takeover is active in TabPilot (blocked "${method}"). Wait for the user to resume AI control.`
    );
  }
}

export function recordSessionTab(sessionId, tabId, ownedByBridge = false) {
  if (sessionId && typeof tabId === 'number') {
    sessionTabMap[sessionId] = tabId;
    if (ownedByBridge) {
      const cur = sessionOwnedTabs[sessionId] || [];
      if (!cur.includes(tabId)) {
        sessionOwnedTabs[sessionId] = [...cur, tabId];
      }
    }
  }
  if (ownedByBridge && typeof tabId === 'number') {
    bridgeOwnedTabs.add(tabId);
  }
  persistSessionState();
}

export function forgetTab(tabId) {
  bridgeOwnedTabs.delete(tabId);
  for (const [sid, tid] of Object.entries(sessionTabMap)) {
    if (tid === tabId) delete sessionTabMap[sid];
  }
  for (const [sid, ids] of Object.entries(sessionOwnedTabs)) {
    if (Array.isArray(ids)) {
      const next = ids.filter((id) => id !== tabId);
      if (next.length === 0) delete sessionOwnedTabs[sid];
      else sessionOwnedTabs[sid] = next;
    }
  }
  for (const [gKey, grp] of Object.entries(sessionGroups)) {
    if (Array.isArray(grp.tabIds)) {
      grp.tabIds = grp.tabIds.filter((id) => id !== tabId);
      if (grp.tabIds.length === 0) {
        if (grp.sessionId && sessionActiveGroupKey[grp.sessionId] === grp.groupKey) {
          delete sessionActiveGroupKey[grp.sessionId];
        }
        delete sessionGroups[gKey];
      }
    }
  }
  persistSessionState();
}

export function getSessionGroup(sessionId, groupName = '') {
  if (!sessionId) return null;
  const reqKey = normalizeGroupKey(groupName);
  if (reqKey) {
    return sessionGroups[groupStorageKey(sessionId, reqKey)] || null;
  }
  const activeKey = sessionActiveGroupKey[sessionId];
  if (activeKey && sessionGroups[groupStorageKey(sessionId, activeKey)]) {
    return sessionGroups[groupStorageKey(sessionId, activeKey)];
  }
  return sessionGroups[groupStorageKey(sessionId, '__default__')] || sessionGroups[sessionId] || null;
}

export function setSessionGroup(sessionId, info, groupName = '') {
  if (!sessionId) return null;
  const reqKey = normalizeGroupKey(groupName);
  const gKey = reqKey || sessionActiveGroupKey[sessionId] || '__default__';
  const sKey = groupStorageKey(sessionId, gKey);
  const prev = sessionGroups[sKey] || { tabIds: [] };
  const mergedTabIds = Array.from(new Set([...(prev.tabIds || []), ...(info.tabIds || [])]));
  sessionGroups[sKey] = {
    sessionId,
    groupKey: gKey,
    groupId: info.groupId ?? prev.groupId ?? null,
    title: info.title ?? prev.title ?? AGY_GROUP_TITLE,
    color: info.color ?? prev.color ?? AGY_GROUP_COLOR,
    tabIds: mergedTabIds,
  };
  sessionActiveGroupKey[sessionId] = gKey;
  if (Array.isArray(info.tabIds) && info.tabIds.length > 0) {
    sessionOwnedTabs[sessionId] = Array.from(new Set([...(sessionOwnedTabs[sessionId] || []), ...info.tabIds]));
  }
  persistSessionState();
  return sessionGroups[sKey];
}

export function clearSessionGroup(sessionId, groupName = '') {
  if (!sessionId) return;
  const reqKey = normalizeGroupKey(groupName);
  const targetKey = reqKey || sessionActiveGroupKey[sessionId] || '__default__';
  const sKey = groupStorageKey(sessionId, targetKey);
  const removed = sessionGroups[sKey];
  if (removed) {
    const removedSet = new Set(removed.tabIds || []);
    if (Array.isArray(sessionOwnedTabs[sessionId])) {
      const remaining = sessionOwnedTabs[sessionId].filter((id) => !removedSet.has(id));
      if (remaining.length === 0) delete sessionOwnedTabs[sessionId];
      else sessionOwnedTabs[sessionId] = remaining;
    }
    delete sessionGroups[sKey];
  }
  if (sessionActiveGroupKey[sessionId] === targetKey) {
    delete sessionActiveGroupKey[sessionId];
  }
  persistSessionState();
}

export function getSessionTabIds(sessionId, groupName = '') {
  if (!sessionId) return [];
  const reqKey = normalizeGroupKey(groupName);
  if (reqKey) {
    const g = sessionGroups[groupStorageKey(sessionId, reqKey)];
    return g && Array.isArray(g.tabIds) ? [...g.tabIds] : [];
  }
  const all = new Set(sessionOwnedTabs[sessionId] || []);
  for (const [k, grp] of Object.entries(sessionGroups)) {
    if (grp && (grp.sessionId === sessionId || k === sessionId || k.startsWith(`${sessionId}::`))) {
      for (const id of grp.tabIds || []) all.add(id);
    }
  }
  return Array.from(all);
}

export function getActiveSessionGroupTabIds(sessionId, groupName = '') {
  if (!sessionId) return [];
  const g = getSessionGroup(sessionId, groupName);
  if (g && Array.isArray(g.tabIds)) return [...g.tabIds];
  return [];
}

export function isAgyGroupTitle(title) {
  const t = String(title || '').trim();
  return (
    t === AGY_GROUP_TITLE ||
    t.startsWith(`${AGY_GROUP_TITLE}·`) ||
    t.startsWith(`${AGY_GROUP_TITLE}-`) ||
    t === 'AGY' ||
    t.startsWith('AGY·') ||
    t.startsWith('AGY-')
  );
}

export function formatGroupTitle(requestedName, existingTitles = []) {
  const raw = String(requestedName || '').trim().replace(/\s+/g, ' ').slice(0, 14);
  const base = raw ? (isAgyGroupTitle(raw) ? raw : `${AGY_GROUP_TITLE}·${raw}`) : AGY_GROUP_TITLE;
  if (!existingTitles.includes(base)) {
    return base;
  }
  for (let i = 2; i < 50; i++) {
    const candidate = `${base}-${i}`;
    if (!existingTitles.includes(candidate)) return candidate;
  }
  return base;
}

export function releaseGroupById(groupId) {
  let changed = false;
  for (const [gKey, grp] of Object.entries(sessionGroups)) {
    if (grp && grp.groupId === groupId) {
      if (grp.sessionId && sessionActiveGroupKey[grp.sessionId] === grp.groupKey) {
        delete sessionActiveGroupKey[grp.sessionId];
      }
      delete sessionGroups[gKey];
      changed = true;
    }
  }
  if (changed) persistSessionState();
}

export function pickNextGroupColor(usedColors = []) {
  for (const c of AGY_GROUP_COLORS) {
    if (!usedColors.includes(c)) return c;
  }
  return AGY_GROUP_COLORS[usedColors.length % AGY_GROUP_COLORS.length];
}

export function getSessionLastTabId(sessionId) {
  return sessionId && typeof sessionTabMap[sessionId] === 'number' ? sessionTabMap[sessionId] : null;
}

export function isBridgeOwnedTab(tabId) {
  return bridgeOwnedTabs.has(tabId);
}

export function assertUrlAllowed(urlStr, method = 'access') {
  if (!urlStr) return;
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return;
  }

  if (RESTRICTED_SCHEMES.includes(parsed.protocol)) {
    throw new Error(`RESTRICTED_URL: Chrome blocks extension scripting on "${parsed.protocol}" (${method}).`);
  }

  const host = parsed.hostname.toLowerCase();
  if (RESTRICTED_HOSTS.includes(host)) {
    throw new Error(`RESTRICTED_URL: Chrome Web Store pages cannot be scripted (${host}).`);
  }

  for (const blocked of state.blockedDomains) {
    if (host === blocked || host.endsWith('.' + blocked)) {
      throw new Error(
        `BLOCKED_DOMAIN: Domain "${host}" matches your TabPilot blocked domains list ("${blocked}").`
      );
    }
  }
}

export async function getAgyGroupIds() {
  const ids = new Set();
  for (const grp of Object.values(sessionGroups)) {
    if (typeof grp.groupId === 'number') ids.add(grp.groupId);
  }
  try {
    const groups = await chrome.tabGroups.query({});
    for (const g of groups) {
      if (isAgyGroupTitle(g.title)) ids.add(g.id);
    }
  } catch {
    // ignore
  }
  return ids;
}

export async function assertTabAccessAllowed(tab, method) {
  assertNotPaused(method);
  if (!tab) throw new Error('Target tab does not exist.');
  assertUrlAllowed(tab.url, method);

  if (state.scopeMode === 'agy_only') {
    const agyGroups = await getAgyGroupIds();
    const inGroup = agyGroups.has(tab.groupId);
    if (!inGroup && !bridgeOwnedTabs.has(tab.id)) {
      throw new Error(
        `SCOPE_BLOCKED: TabPilot is in "仅 TabPilot 分组" mode. Tab #${tab.id} (${tab.url}) is outside TabPilot groups. Switch to "全部标签页" in TabPilot Settings or open a tab with tabpilot_open.`
      );
    }
  }
}
