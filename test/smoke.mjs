import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readLocalToken } from '../mcp/auth.mjs';
import { injectedMainWorldClipboard, injectedSingleAction } from '../extension/injected/actions.js';
import { injectedReadPage } from '../extension/injected/snapshot.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const TEST_PORT = 19298;
const TEST_AUTH_DIR = path.join(os.tmpdir(), `tabpilot-test-${process.pid}`);
const CHECK_INSTALLED = process.argv.includes('--check-installed');

function parseJsonFile(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function rawHttp(port, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function wsUpgradeStatus(port, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: '/ws',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': Buffer.from('0123456789abcdef').toString('base64'),
        ...headers,
      },
    });
    req.on('response', (res) => resolve(res.statusCode));
    req.on('upgrade', (_res, sock) => {
      sock.destroy();
      resolve(101);
    });
    req.on('error', reject);
    req.end();
  });
}

async function testUnitInMemory() {
  console.log('1. Running unit tests for versioned refs, DOM reuse guard, autofill opt-out & CDP lease manager...');

  const btnA = {
    tagName: 'BUTTON',
    id: 'btn-edit',
    isConnected: true,
    disabled: false,
    clicked: 0,
    innerText: 'Edit Item',
    form: null,
    getAttribute: () => null,
    scrollIntoView: () => {},
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 80, height: 30 }),
    focus: () => {},
    dispatchEvent: () => true,
    click() {
      this.clicked += 1;
    },
    contains: () => false,
  };
  const btnB = {
    ...btnA,
    id: 'btn-delete',
    innerText: 'Delete Forever',
    clicked: 0,
    click() {
      this.clicked += 1;
    },
  };
  const fakePasswordForm = {
    querySelectorAll: (sel) => (sel.includes('password') ? [{ matches: (q) => q === ':-webkit-autofill' }] : []),
  };
  const btnLogin = {
    ...btnA,
    id: 'btn-login',
    innerText: 'Sign In',
    form: fakePasswordForm,
    clicked: 0,
    click() {
      this.clicked += 1;
    },
  };

  globalThis.window = {
    __agySnapshots: {
      s1: {
        refs: {
          's1:e1': { el: btnA, fingerprint: { tag: 'BUTTON', role: 'button', label: 'Edit Item', id: 'btn-edit' } },
          's1:e2': { el: btnLogin, fingerprint: { tag: 'BUTTON', role: 'button', label: 'Sign In', id: 'btn-login' } },
        },
      },
      s2: {
        refs: {
          's2:e1': { el: btnB, fingerprint: { tag: 'BUTTON', role: 'button', label: 'Delete Forever', id: 'btn-delete' } },
        },
      },
    },
    getComputedStyle: () => ({ pointerEvents: 'auto' }),
  };
  globalThis.document = {
    elementFromPoint: (x, y) => (x === 50 && y === 25 ? btnA : btnLogin),
    documentElement: { appendChild: () => {} },
    createElement: () => ({ style: {}, remove: () => {} }),
    getElementById: (id) => (id === 'btn-edit' ? btnA : id === 'btn-login' ? btnLogin : null),
    querySelector: (sel) => (sel === '#btn-edit' ? btnA : null),
    querySelectorAll: () => [btnA, btnLogin],
  };
  globalThis.PointerEvent = class { constructor(t) { this.type = t; } };
  globalThis.MouseEvent = class { constructor(t) { this.type = t; } };

  // Old ref s1:e1 MUST still click btnA even after s2 assigned s2:e1 to btnB!
  const r1 = injectedSingleAction({ type: 'click', localRef: 's1:e1' });
  assert.equal(r1.ok, true);
  assert.equal(btnA.clicked, 1);
  assert.equal(btnB.clicked, 0);

  // Unversioned ref 'e1' MUST be rejected with STALE_REF
  const r2 = injectedSingleAction({ type: 'click', localRef: 'e1' });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'STALE_REF');

  // Expired snapshot ref MUST be rejected with STALE_REF EVEN WHEN fallback selector is provided!
  const r3 = injectedSingleAction({ type: 'click', localRef: 's99:e1', selector: '#btn-edit' });
  assert.equal(r3.ok, false);
  assert.equal(r3.code, 'STALE_REF');
  assert.equal(btnA.clicked, 1, 'Stale ref must NEVER silently fall back to selector');

  // Connected DOM node whose semantic label mutated (React/virtual-table reuse) MUST fail with STALE_REF!
  btnA.innerText = 'Confirm Payment';
  const rReused = injectedSingleAction({ type: 'click', localRef: 's1:e1' });
  assert.equal(rReused.ok, false);
  assert.equal(rReused.code, 'STALE_REF');
  btnA.innerText = 'Edit Item';

  // Autofill form click auto-upgrades to trusted CDP unless caller explicitly sets trusted: false
  globalThis.document.elementFromPoint = () => btnLogin;
  const rAutoTrust = injectedSingleAction({ type: 'click', localRef: 's1:e2' });
  assert.equal(rAutoTrust.ok, true);
  assert.equal(rAutoTrust.needTrustedClick, true);
  assert.equal(rAutoTrust.autoTrusted, true);

  const rOptOutTrust = injectedSingleAction({ type: 'click', localRef: 's1:e2', trusted: false });
  assert.equal(rOptOutTrust.ok, true);
  assert.equal(Boolean(rOptOutTrust.needTrustedClick), false);
  assert.equal(btnLogin.clicked, 1, 'Explicit trusted:false must bypass autoTrusted CDP click');

  // Semantic locator (byText + byRole) clicks btnA directly without needing snapshot ref!
  globalThis.document.elementFromPoint = () => btnA;
  const rSem = injectedSingleAction({ type: 'click', byText: 'Edit Item', byRole: 'button' });
  assert.equal(rSem.ok, true);
  assert.equal(btnA.clicked, 2, 'Semantic locator byText+byRole must locate and click btnA');

  // v1.4.0: Right-click (button:"right") dispatches contextmenu, and trusted right-click passes button:"right"
  const dispatchedEvents = [];
  const menuTarget = {
    ...btnA,
    id: 'sheet-tab-1',
    innerText: '说明页',
    dispatchEvent(ev) {
      dispatchedEvents.push(ev.type);
      return true;
    },
  };
  const customMenuDiv = {
    tagName: 'DIV',
    isConnected: true,
    childElementCount: 0,
    innerText: '复制',
    getAttribute: () => null,
    closest: (sel) => (sel.includes('menu') ? {} : null),
    scrollIntoView: () => {},
    getBoundingClientRect: () => ({ left: 100, top: 100, width: 80, height: 24, right: 180, bottom: 124 }),
    focus: () => {},
    dispatchEvent: () => true,
    clicked: 0,
    click() {
      this.clicked += 1;
    },
    contains: () => false,
  };
  globalThis.document.querySelector = (sel) =>
    sel === '#btn-edit' ? btnA : sel === '#sheet-tab-1' ? menuTarget : null;
  globalThis.document.querySelectorAll = (sel) =>
    sel.startsWith('div, li') ? [customMenuDiv] : [btnA, btnLogin];
  globalThis.document.elementFromPoint = (x, y) =>
    x === 140 && y === 112 ? customMenuDiv : menuTarget;

  const rRight = injectedSingleAction({ type: 'click', selector: '#sheet-tab-1', button: 'right' });
  assert.equal(rRight.ok, true);
  assert.ok(dispatchedEvents.includes('contextmenu'), 'button:"right" must dispatch contextmenu event');

  const rRightTrusted = injectedSingleAction({ type: 'click', selector: '#sheet-tab-1', button: 'right', trusted: true });
  assert.equal(rRightTrusted.ok, true);
  assert.equal(rRightTrusted.needTrustedClick, true);
  assert.equal(rRightTrusted.button, 'right');

  // v1.4.0: Custom non-ARIA <div> menu item matched by byText fallback
  const rCustomMenu = injectedSingleAction({ type: 'click', byText: '复制' });
  assert.equal(rCustomMenu.ok, true);
  assert.equal(customMenuDiv.clicked, 1, 'byText fallback must match visible non-ARIA menu <div>');

  // v1.4.0: Targetless type works directly on focused element (Canvas spreadsheets/editors)
  const rTypeFocused = injectedSingleAction({ type: 'type', value: '测试输入' });
  assert.equal(rTypeFocused.ok, true);
  assert.equal(rTypeFocused.needCdpType, true);
  assert.equal(rTypeFocused.value, '测试输入');

  // v1.4.1 / v1.5.1: Delete auto-upgrades to CDP on active tabs, falls back to full keyCode synthetic on background tabs
  const rDelAuto = injectedSingleAction({ type: 'press', value: 'Delete', tabActive: true });
  assert.equal(rDelAuto.ok, true);
  assert.equal(rDelAuto.needCdpKey, true, 'Delete must auto-upgrade to CDP key on active tabs');
  const synthKeys = [];
  globalThis.KeyboardEvent = class {
    constructor(t, opts = {}) {
      this.type = t;
      Object.assign(this, opts);
    }
  };
  globalThis.document.body = { dispatchEvent: (e) => { synthKeys.push(e); return true; } };
  globalThis.document.activeElement = globalThis.document.body;
  const rDelBg = injectedSingleAction({ type: 'press', value: 'Delete', tabActive: false });
  assert.equal(rDelBg.ok, true);
  assert.equal(Boolean(rDelBg.needCdpKey), false, 'Background tab Delete must fall back to synthetic KeyboardEvent');
  assert.equal(synthKeys[0].keyCode, 46, 'Synthetic Delete must include keyCode 46');
  const rDelOptOut = injectedSingleAction({ type: 'press', value: 'Delete', trusted: false, tabActive: true });
  assert.equal(rDelOptOut.ok, true);
  assert.equal(Boolean(rDelOptOut.needCdpKey), false, 'Explicit trusted:false must bypass auto CDP key');
  delete globalThis.KeyboardEvent;

  // v1.5.1: Background tab `:focus` selector falls back cleanly to document.activeElement
  const focusedInput = {
    tagName: 'INPUT',
    type: 'text',
    value: '',
    disabled: false,
    readOnly: false,
    isConnected: true,
    getAttribute: () => null,
    matches: (s) => s === 'input',
    scrollIntoView: () => {},
    getBoundingClientRect: () => ({ left: 10, top: 10, width: 80, height: 24 }),
    focus: () => {},
    dispatchEvent: () => true,
  };
  globalThis.window.HTMLInputElement = { prototype: {} };
  const origEvent = globalThis.Event;
  if (!globalThis.Event) globalThis.Event = class { constructor(t) { this.type = t; } };
  globalThis.document.activeElement = focusedInput;
  globalThis.document.querySelector = () => null;
  const rBgFocusFill = injectedSingleAction({ type: 'fill', selector: 'input:focus', value: 'H3' });
  assert.equal(rBgFocusFill.ok, true, 'input:focus must fall back to document.activeElement on background tabs');
  assert.equal(focusedInput.value, 'H3');
  if (origEvent) globalThis.Event = origEvent;
  else delete globalThis.Event;

  // v1.4.0: paste & copy actions via ClipboardEvent without touching OS clipboard
  globalThis.DataTransfer = class {
    constructor() {
      this.map = new Map();
    }
    setData(k, v) {
      this.map.set(k, v);
    }
    getData(k) {
      return this.map.get(k) || '';
    }
  };
  globalThis.ClipboardEvent = class {
    constructor(type, init = {}) {
      this.type = type;
      this.clipboardData = init.clipboardData;
      this.defaultPrevented = false;
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
  };
  let pastedPayload = '';
  globalThis.document.activeElement = {
    tagName: 'TEXTAREA',
    dispatchEvent(ev) {
      if (ev.type === 'paste') {
        pastedPayload = ev.clipboardData.getData('text/plain');
        ev.preventDefault();
      } else if (ev.type === 'copy') {
        ev.clipboardData.setData('text/plain', 'A\t1\nB\t2');
        ev.preventDefault();
      }
      return !ev.defaultPrevented;
    },
  };
  const rPastePrep = injectedSingleAction({ type: 'paste', value: '任务A\t1.5' });
  assert.equal(rPastePrep.ok, true);
  assert.equal(rPastePrep.needMainWorldPaste, true);
  const rPasteMain = injectedMainWorldClipboard('paste', rPastePrep.value, '');
  assert.equal(rPasteMain.handled, true);
  assert.equal(pastedPayload, '任务A\t1.5');
  const rCopyPrep = injectedSingleAction({ type: 'copy' });
  assert.equal(rCopyPrep.ok, true);
  assert.equal(rCopyPrep.needMainWorldCopy, true);
  const rCopyMain = injectedMainWorldClipboard('copy');
  assert.equal(rCopyMain.copiedText, 'A\t1\nB\t2');
  delete globalThis.DataTransfer;
  delete globalThis.ClipboardEvent;

  // v1.4.0: injectedReadPage skips invisible 0x0 child tracking iframes
  globalThis.location = { href: 'https://trace.example/index.html' };
  globalThis.window.top = {};
  globalThis.window.innerWidth = 0;
  globalThis.window.innerHeight = 0;
  globalThis.document.title = 'trace';
  const rHiddenFrame = injectedReadPage(null, 5000);
  assert.equal(rHiddenFrame.skippedHiddenFrame, true);
  assert.equal(rHiddenFrame.text, '');
  globalThis.window.top = globalThis.window;
  globalThis.window.innerWidth = 1280;
  globalThis.window.innerHeight = 800;
  delete globalThis.location;

  // v1.5.0: Smart upload (nested hidden file input, button FileChooser intercept, and Dropzone drop:true)
  const hiddenFileInput = {
    tagName: 'INPUT',
    type: 'file',
    attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; },
  };
  const uploadWrapper = {
    ...btnA,
    tagName: 'DIV',
    querySelectorAll: (s) => (s === 'input[type="file"]' ? [hiddenFileInput] : []),
  };
  const uploadBtn = {
    ...btnA,
    tagName: 'BUTTON',
    setAttribute: () => {},
    querySelectorAll: () => [],
  };
  globalThis.document.querySelector = (sel) =>
    sel === '#up-wrap' ? uploadWrapper : sel === '#up-btn' ? uploadBtn : sel === '#btn-edit' ? btnA : null;

  const rUpNested = injectedSingleAction({ type: 'upload', selector: '#up-wrap' });
  assert.equal(rUpNested.ok, true);
  assert.equal(rUpNested.needCdpUpload, true, 'Wrapper with single hidden <input type="file"> must resolve automatically');
  assert.ok(hiddenFileInput.attrs['data-agy-upload-id']);

  const rUpChooser = injectedSingleAction({ type: 'upload', selector: '#up-btn' });
  assert.equal(rUpChooser.ok, true);
  assert.equal(rUpChooser.needCdpFileChooserUpload, true, 'Regular button upload must use silent CDP FileChooser intercept');

  const rUpDrop = injectedSingleAction({ type: 'upload', selector: '#up-btn', drop: true });
  assert.equal(rUpDrop.ok, true);
  assert.equal(rUpDrop.needCdpDropUpload, true, 'drop:true upload must use CDP Input.dispatchDragEvent');

  // v1.5.0: Inner scrollable container & horizontal scroll
  const scrollBox = {
    ...btnA,
    tagName: 'DIV',
    scrollHeight: 1200,
    clientHeight: 300,
    scrollWidth: 1500,
    clientWidth: 400,
    scrollTop: 0,
    scrollLeft: 0,
    scrollBy({ left = 0, top = 0 }) {
      this.scrollLeft += left;
      this.scrollTop += top;
    },
  };
  const prevCompStyle = globalThis.window.getComputedStyle;
  globalThis.window.getComputedStyle = () => ({ pointerEvents: 'auto', overflowY: 'auto', overflowX: 'auto', display: 'block', visibility: 'visible' });
  globalThis.document.querySelector = (sel) => (sel === '#scroll-box' ? scrollBox : sel === '#btn-edit' ? btnA : null);
  const rInnerScroll = injectedSingleAction({ type: 'scroll', selector: '#scroll-box', deltaX: 120, deltaY: 300 });
  assert.equal(rInnerScroll.ok, true);
  assert.equal(scrollBox.scrollLeft, 120);
  assert.equal(scrollBox.scrollTop, 300);
  globalThis.window.getComputedStyle = prevCompStyle;

  // v1.5.0: Table-aware injectedReadPage preserves tab-separated columns
  const makeCell = (tag, text) => ({ nodeType: 1, tagName: tag, innerText: text, children: [] });
  const tr1 = {
    nodeType: 1,
    tagName: 'TR',
    children: [makeCell('TH', 'Name'), makeCell('TH', 'Cost')],
    closest: () => mockTable,
    querySelectorAll: () => [makeCell('TH', 'Name'), makeCell('TH', 'Cost')],
  };
  const tr2 = {
    nodeType: 1,
    tagName: 'TR',
    children: [makeCell('TD', 'LY-Link'), makeCell('TD', '99')],
    closest: () => mockTable,
    querySelectorAll: () => [makeCell('TD', 'LY-Link'), makeCell('TD', '99')],
  };
  const mockTable = {
    nodeType: 1,
    tagName: 'TABLE',
    querySelectorAll: (s) => (s === 'tr' ? [tr1, tr2] : []),
  };
  const mockBody = {
    nodeType: 1,
    tagName: 'BODY',
    getClientRects: () => [{ width: 800, height: 600 }],
    querySelector: (s) => (s === 'table' ? mockTable : null),
    childNodes: [mockTable],
  };
  globalThis.location = { href: 'https://table.example/' };
  globalThis.document.body = mockBody;
  globalThis.document.title = 'Table Page';
  const rTableRead = injectedReadPage(null, 5000);
  assert.equal(rTableRead.text, 'Name\tCost\nLY-Link\t99');
  delete globalThis.location;

  // Unmatched semantic locator returns SEMANTIC_NOT_FOUND
  globalThis.document.querySelectorAll = () => [btnA, btnLogin];
  globalThis.document.elementFromPoint = () => btnA;
  const rSemMiss = injectedSingleAction({ type: 'click', byText: 'Nonexistent Button' });
  assert.equal(rSemMiss.ok, false);
  assert.equal(rSemMiss.code, 'SEMANTIC_NOT_FOUND');

  // Detached destructive element MUST NOT heal
  btnB.isConnected = false;
  const r4 = injectedSingleAction({ type: 'click', localRef: 's2:e1' });
  assert.equal(r4.ok, false);
  assert.equal(r4.code, 'STALE_REF');

  // Mock chrome.debugger to verify ref-counted lease manager, warm burst reuse & dialogPolicy reset!
  let detachCount = 0;
  let attachCount = 0;
  globalThis.chrome = {
    debugger: {
      getTargets: async () => [],
      attach: async () => {
        attachCount += 1;
      },
      detach: async () => {
        detachCount += 1;
      },
      sendCommand: async () => ({}),
      onEvent: { addListener: () => {} },
      onDetach: { addListener: () => {} },
    },
    tabs: {
      onRemoved: { addListener: () => {} },
    },
  };
  const { acquireDebugger, releaseDebugger, setWarmDetachGraceMs } = await import('../extension/core/debugger-manager.js');
  setWarmDetachGraceMs(40);
  const leaseEntry = await acquireDebugger(7, { persistent: true, dialogPolicy: 'accept' }); // network monitor
  assert.equal(leaseEntry.dialogPolicy, 'accept');
  await acquireDebugger(7); // concurrent screenshot
  await releaseDebugger(7); // screenshot finishes
  assert.equal(attachCount, 1, 'Should reuse single CDP attach');
  assert.equal(detachCount, 0, 'Transient release MUST NOT detach persistent monitor');
  assert.equal(leaseEntry.dialogPolicy, 'accept', 'Persistent dialogPolicy remains active while monitor runs');
  await releaseDebugger(7, { persistent: true }); // monitor stops (persistent always detaches immediately)
  assert.equal(detachCount, 1, 'Detaches cleanly when persistent lease ends');
  assert.equal(leaseEntry.dialogPolicy, 'dismiss', 'dialogPolicy MUST reset to dismiss after persistent lease ends');

  // Verify warm burst grace pool: transient acquire -> release -> fast re-acquire reuses attach, then detaches after grace!
  await acquireDebugger(8);
  await releaseDebugger(8);
  assert.equal(detachCount, 1, 'Warm grace window keeps CDP attached briefly for burst actions');
  await acquireDebugger(8);
  assert.equal(attachCount, 2, 'Burst re-acquire on tab 8 reuses warm attach without extra attach()');
  await releaseDebugger(8);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(detachCount, 2, 'Warm CDP detaches cleanly after grace window expires');
  setWarmDetachGraceMs(2000);

  // Verify permissions.js: loadSettings() must NOT clobber in-memory session state & per-groupName isolation works!
  let staleSessionStorage = {
    sessionTabMap: { sA: 10 },
    sessionGroups: {
      'sA::bitwarden': { sessionId: 'sA', groupKey: 'bitwarden', groupId: 101, title: 'Pilot·Bitwarden', color: 'blue', tabIds: [10] },
    },
    sessionActiveGroupKey: { sA: 'bitwarden' },
    sessionOwnedTabs: { sA: [10] },
    bridgeOwnedTabs: [10],
  };
  globalThis.chrome.storage = {
    local: {
      get: async () => ({ paused: false, port: 19222, scopeMode: 'all_tabs', browserId: 'test-br' }),
      set: async () => {},
    },
    session: {
      get: async () => structuredClone(staleSessionStorage),
      set: async (next) => {
        // Deliberately simulate slow async write by NOT mutating staleSessionStorage immediately
        void next;
      },
    },
  };
  const perms = await import('../extension/core/permissions.js');
  perms.resetSessionStateForTests();
  await perms.loadSettings();
  assert.equal(perms.normalizeGroupKey('Pilot·官网实测'), '官网实测');
  assert.deepEqual(perms.getSessionTabIds('sA'), [10]);

  // Create a second named group in the SAME persistent sessionId without hijacking Bitwarden!
  perms.setSessionGroup('sA', { groupId: 202, title: 'Pilot·官网实测', color: 'cyan', tabIds: [21, 22] }, '官网实测');
  perms.recordSessionTab('sA', 23, true);

  // Subsequent loadSettings() MUST NOT clobber in-memory tabIds with staleSessionStorage!
  await perms.loadSettings();
  assert.equal(perms.getSessionGroup('sA', 'Bitwarden').groupId, 101, 'Bitwarden group must remain intact');
  assert.equal(perms.getSessionGroup('sA', '官网实测').groupId, 202, 'New named group must be isolated');
  assert.equal(perms.getSessionGroup('sA').groupId, 202, 'Default active group follows latest named group');
  assert.deepEqual(perms.getSessionTabIds('sA').sort((a, b) => a - b), [10, 21, 22, 23], 'All owned tabs must stay tracked');
  assert.deepEqual(perms.getActiveSessionGroupTabIds('sA'), [21, 22], 'Closing active group must only target active group tabs');
  perms.clearSessionGroup('sA', '官网实测');
  assert.equal(perms.getSessionGroup('sA', 'Bitwarden').groupId, 101, 'Clearing one named group must not touch another');
  perms.resetSessionStateForTests();

  // Clean mocks
  delete globalThis.window;
  delete globalThis.document;
  delete globalThis.chrome;
  console.log('   OK: Versioned refs, DOM reuse guard, trusted opt-out, CDP DebuggerManager & session group isolation passed.');
}

async function run() {
  await testUnitInMemory();

  console.log('2. Validating repo manifests and plugin metadata...');
  const pkg = parseJsonFile(path.join(ROOT, 'package.json'));
  const manifest = parseJsonFile(path.join(ROOT, 'extension', 'manifest.json'));
  const repoPluginJson = parseJsonFile(path.join(ROOT, 'plugin', 'plugin.json'));

  assert.equal(pkg.version, '1.5.1');
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, '1.5.1');
  assert.equal(repoPluginJson.name, 'tabpilot');
  assert.equal(repoPluginJson.version, '1.5.1');
  assert.ok(manifest.permissions.includes('downloads'));
  assert.ok(manifest.permissions.includes('tabGroups'));
  assert.equal(manifest.minimum_chrome_version, '120');

  if (CHECK_INSTALLED) {
    const pluginDir = path.join(process.env.USERPROFILE || os.homedir(), '.gemini', 'config', 'plugins', 'tabpilot');
    const pluginJson = parseJsonFile(path.join(pluginDir, 'plugin.json'));
    assert.equal(pluginJson.name, 'tabpilot');
    assert.equal(pluginJson.version, '1.5.1');
    const mcpConfig = parseJsonFile(path.join(pluginDir, 'mcp_config.json'));
    assert.ok(fs.existsSync(mcpConfig.mcpServers.tabpilot.command), 'mcp_config command must point to existing Node binary');
    assert.ok(fs.existsSync(mcpConfig.mcpServers.tabpilot.args[0]));
    console.log('   OK: Repo + installed Antigravity plugin files valid.');
  } else {
    console.log('   OK: Repo manifests & plugin metadata valid (CI-safe).');
  }

  console.log('3. Starting hardened bridge daemon on port', TEST_PORT, '...');
  const env = {
    ...process.env,
    TABPILOT_PORT: String(TEST_PORT),
    TABPILOT_AUTH_DIR: TEST_AUTH_DIR,
    TABPILOT_TEST_MODE: '1',
  };
  const daemon = spawn(process.execPath, [path.join(ROOT, 'mcp', 'bridge-daemon.mjs')], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let mcp = null;
  let ws = null;
  let ws2 = null;
  try {
    let health = null;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        const res = await rawHttp(TEST_PORT, 'GET', '/health', { Host: `127.0.0.1:${TEST_PORT}` });
        if (res.status === 200) {
          health = JSON.parse(res.body);
          break;
        }
      } catch {
        // retry
      }
    }
    assert.ok(health && health.ok && health.service === 'tabpilot-daemon' && health.buildHash);
    process.env.TABPILOT_AUTH_DIR = TEST_AUTH_DIR;
    const tokenInfo = readLocalToken(TEST_PORT);
    assert.ok(tokenInfo && tokenInfo.token.length >= 32, 'Local token file must be created');
    assert.equal(tokenInfo.pid, health.pid, 'Token file PID must match live daemon PID');
    console.log('   OK: Daemon healthy with buildHash', health.buildHash);

    console.log('4. Running security regression checks (CSWSH, Origin:null, CSRF, Host, Token, Content-Type)...');
    assert.equal(await wsUpgradeStatus(TEST_PORT, { Host: `127.0.0.1:${TEST_PORT}`, Origin: 'https://evil.com' }), 403);
    assert.equal(await wsUpgradeStatus(TEST_PORT, { Host: `127.0.0.1:${TEST_PORT}`, Origin: 'null' }), 403);
    assert.equal(await wsUpgradeStatus(TEST_PORT, { Host: `127.0.0.1:${TEST_PORT}` }), 403);
    assert.equal(
      await wsUpgradeStatus(TEST_PORT, {
        Host: `evil.local:${TEST_PORT}`,
        Origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }),
      403
    );

    const rNullOrigin = await rawHttp(
      TEST_PORT,
      'POST',
      '/rpc',
      { Host: `127.0.0.1:${TEST_PORT}`, Origin: 'null', 'Content-Type': 'text/plain', 'X-Bridge-Token': tokenInfo.token },
      '{}'
    );
    assert.equal(rNullOrigin.status, 403, 'Origin: null sandboxed iframe POST must be 403');

    const rSecFetch = await rawHttp(
      TEST_PORT,
      'POST',
      '/rpc',
      {
        Host: `127.0.0.1:${TEST_PORT}`,
        'Sec-Fetch-Mode': 'no-cors',
        'Content-Type': 'application/json',
        'X-Bridge-Token': tokenInfo.token,
      },
      '{}'
    );
    assert.equal(rSecFetch.status, 403, 'Sec-Fetch-* header must be 403');

    const rNoToken = await rawHttp(
      TEST_PORT,
      'POST',
      '/rpc',
      { Host: `127.0.0.1:${TEST_PORT}`, 'Content-Type': 'application/json' },
      '{}'
    );
    assert.equal(rNoToken.status, 401, 'Missing X-Bridge-Token must be 401');

    const rBadCt = await rawHttp(
      TEST_PORT,
      'POST',
      '/rpc',
      { Host: `127.0.0.1:${TEST_PORT}`, 'Content-Type': 'text/plain', 'X-Bridge-Token': tokenInfo.token },
      '{}'
    );
    assert.equal(rBadCt.status, 415, 'Non-JSON Content-Type must be 415');
    console.log('   OK: All 8 security checks enforced strictly.');

    console.log('5. Testing multi-profile WS federation & full MCP v1.2.2 protocol...');
    ws = new WebSocket(`ws://127.0.0.1:${TEST_PORT}/ws`, {
      headers: { Origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    });
    ws2 = new WebSocket(`ws://127.0.0.1:${TEST_PORT}/ws`, {
      headers: { Origin: 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    });

    let currentEpoch = 0;
    let ws1Closed = false;
    ws.addEventListener('close', () => {
      ws1Closed = true;
    });

    ws2.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'welcome') {
        ws2.send(JSON.stringify({ type: 'hello', browserId: 'profile-B', version: '1.2.2', paused: false, scopeMode: 'all_tabs' }));
      }
    });

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'welcome') {
        currentEpoch = msg.epoch;
        ws.send(JSON.stringify({ type: 'hello', browserId: 'profile-A', version: '1.2.2', paused: false, scopeMode: 'all_tabs' }));
        return;
      }
      if (msg.type === 'cmd') {
        if (msg.method === 'status') {
          ws.send(JSON.stringify({ type: 'resp', id: msg.id, epoch: currentEpoch, ok: true, result: { version: '1.2.2', paused: false } }));
        } else if (msg.method === 'open') {
          if (Array.isArray(msg.params.urls)) {
            ws.send(
              JSON.stringify({
                type: 'resp',
                id: msg.id,
                epoch: currentEpoch,
                ok: true,
                result: {
                  batch: true,
                  count: msg.params.urls.length,
                  succeeded: msg.params.urls.length,
                  items: msg.params.urls.map((u, idx) => ({
                    ok: true,
                    tabId: 100 + idx,
                    url: u,
                    title: `Site ${idx + 1}`,
                    inAgyGroup: true,
                    groupTitle: 'Pilot·巡检',
                    pageText: `Content of ${u}`,
                  })),
                },
              })
            );
          } else {
            ws.send(
              JSON.stringify({
                type: 'resp',
                id: msg.id,
                epoch: currentEpoch,
                ok: true,
                result: {
                  ok: true,
                  tabId: 42,
                  url: msg.params.url,
                  inAgyGroup: true,
                  snapshot: {
                    tabId: 42,
                    snapshotId: 's1',
                    title: 'Test Page',
                    url: msg.params.url,
                    frames: [
                      { frameId: 0, url: msg.params.url, elements: [{ ref: 's1:e1', role: 'button', label: 'Save' }] },
                      { frameId: 7, url: 'https://iframe.example.com', elements: [{ ref: 'f7:s1:e1', role: 'textbox', label: 'Code' }] },
                    ],
                  },
                },
              })
            );
          }
        } else if (msg.method === 'read_page') {
          ws.send(
            JSON.stringify({
              type: 'resp',
              id: msg.id,
              epoch: currentEpoch,
              ok: true,
              result: {
                batch: true,
                count: 2,
                pages: [
                  { tabId: 100, title: 'A', url: 'https://a.example', text: 'Body A' },
                  { tabId: 101, title: 'B', url: 'https://b.example', text: 'Body B' },
                ],
              },
            })
          );
        } else if (msg.method === 'snapshot') {
          // Verify multi-frame diff rendering (main frame + iframe f7 diff!)
          ws.send(
            JSON.stringify({
              type: 'resp',
              id: msg.id,
              epoch: currentEpoch,
              ok: true,
              result: {
                tabId: 42,
                snapshotId: 's2',
                title: 'Test Page',
                url: 'https://example.com',
                diff: { sinceSnapshotId: 's1', added: [{ ref: 's2:e2', role: 'button', label: 'Next' }], changed: [], removed: [] },
                frames: [
                  {
                    frameId: 0,
                    url: 'https://example.com',
                    elements: [],
                    diff: { sinceSnapshotId: 's1', added: [{ ref: 's2:e2', role: 'button', label: 'Next' }], changed: [], removed: [] },
                  },
                  {
                    frameId: 7,
                    url: 'https://iframe.example.com',
                    elements: [],
                    diff: { sinceSnapshotId: 's1', added: [{ ref: 'f7:s2:e9', role: 'button', label: 'Verify OTP' }], changed: [], removed: [] },
                  },
                ],
              },
            })
          );
        } else if (msg.method === 'act') {
          ws.send(
            JSON.stringify({
              type: 'resp',
              id: msg.id,
              epoch: currentEpoch,
              ok: false,
              error: 'Should not reach extension for blocked upload',
            })
          );
        } else if (msg.method === 'user_context') {
          ws.send(
            JSON.stringify({
              type: 'resp',
              id: msg.id,
              epoch: currentEpoch,
              ok: true,
              result: {
                tabId: 42,
                activeSelection: { selectedText: 'important clause' },
                lastPickedElement: { tag: 'button', selector: '#approve', label: 'Approve' },
              },
            })
          );
        }
      }
    });

    await Promise.all([
      new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve, { once: true });
        ws.addEventListener('error', reject, { once: true });
      }),
      new Promise((resolve, reject) => {
        ws2.addEventListener('open', resolve, { once: true });
        ws2.addEventListener('error', reject, { once: true });
      }),
    ]);

    await new Promise((r) => setTimeout(r, 200));
    assert.equal(ws1Closed, false, 'Two profiles (profile-A & profile-B) MUST coexist without kicking each other');
    const healthMulti = JSON.parse((await rawHttp(TEST_PORT, 'GET', '/health', { Host: `127.0.0.1:${TEST_PORT}` })).body);
    assert.equal(healthMulti.browsers.length, 2, 'Daemon should report 2 connected browser profiles');
    // Close profile-B so profile-A handles our MCP RPCs deterministically
    ws2.close();
    await new Promise((r) => setTimeout(r, 120));

    mcp = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.mjs')], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let buf = '';
    const waiters = new Map();
    mcp.stdout.setEncoding('utf8');
    mcp.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const w = waiters.get(msg.id);
        if (w) {
          waiters.delete(msg.id);
          w(msg);
        }
      }
    });

    function rpc(id, method, params = {}) {
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`MCP RPC timeout: ${method}`)), 8000);
        waiters.set(id, (msg) => {
          clearTimeout(t);
          resolve(msg);
        });
        mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    }

    const initResp = await rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {} });
    assert.equal(initResp.result.protocolVersion, '2025-03-26');
    assert.equal(initResp.result.serverInfo.name, 'tabpilot');
    assert.equal(initResp.result.serverInfo.version, '1.5.1');

    const listResp = await rpc(2, 'tools/list');
    assert.equal(listResp.result.tools.length, 15);
    const actTool = listResp.result.tools.find((t) => t.name === 'tabpilot_act');
    assert.equal(actTool.annotations.destructiveHint, true, 'tabpilot_act must declare destructiveHint: true');
    assert.ok(actTool.inputSchema.properties.actions.items.properties.button, 'tabpilot_act must expose click button option');
    assert.ok(actTool.inputSchema.properties.actions.items.properties.type.enum.includes('paste'), 'tabpilot_act must support paste');
    assert.ok(actTool.inputSchema.properties.actions.items.properties.type.enum.includes('copy'), 'tabpilot_act must support copy');
    assert.ok(actTool.inputSchema.properties.actions.items.properties.type.enum.includes('navigate'), 'tabpilot_act must support navigate');
    assert.ok(actTool.inputSchema.properties.dialogPolicy, 'tabpilot_act must expose dialogPolicy');
    assert.ok(actTool.inputSchema.properties.actions.items.properties.drop, 'tabpilot_act upload must expose drop option');
    assert.ok(actTool.inputSchema.properties.actions.items.properties.deltaX, 'tabpilot_act scroll must expose deltaX');
    const screenshotTool = listResp.result.tools.find((t) => t.name === 'tabpilot_screenshot');
    assert.equal(screenshotTool.annotations.readOnlyHint, false, 'tabpilot_screenshot must declare readOnlyHint: false');
    assert.ok(screenshotTool.inputSchema.properties.format.enum.includes('pdf'), 'tabpilot_screenshot must support format="pdf"');
    const listTabsTool = listResp.result.tools.find((t) => t.name === 'tabpilot_list_tabs');
    assert.ok(listTabsTool.inputSchema.properties.browserId, 'tabpilot_list_tabs must expose browserId');
    const closeGrpTool = listResp.result.tools.find((t) => t.name === 'tabpilot_close_group');
    assert.ok(closeGrpTool.inputSchema.properties.groupName, 'tabpilot_close_group must expose optional groupName');

    const openResp = await rpc(3, 'tools/call', { name: 'tabpilot_open', arguments: { url: 'https://example.com', groupName: '测试' } });
    assert.ok(!openResp.result.isError);
    assert.match(openResp.result.content[0].text, /\bin \d+(?:\.\d)?(?:ms|s)\b/, 'tabpilot_open must include elapsed time');
    assert.ok(openResp.result.content[0].text.includes('[s1:e1] button "Save"'));
    assert.ok(openResp.result.content[0].text.includes('Iframe f7'));
    assert.ok(openResp.result.content[0].text.includes('[f7:s1:e1] textbox "Code"'));

    // Multi-frame diff must include BOTH main frame and iframe f7 diffs!
    const diffResp = await rpc(4, 'tools/call', { name: 'tabpilot_snapshot', arguments: { tabId: 42, sinceSnapshot: 's1' } });
    assert.ok(!diffResp.result.isError);
    assert.ok(diffResp.result.content[0].text.includes('[s2:e2] button "Next"'));
    assert.ok(diffResp.result.content[0].text.includes('[f7:s2:e9] button "Verify OTP"'), 'Iframe diff MUST be rendered!');

    // Upload path guard MUST block sensitive paths BEFORE reaching extension!
    const badUpload = await rpc(5, 'tools/call', {
      name: 'tabpilot_act',
      arguments: {
        tabId: 42,
        actions: [{ type: 'upload', ref: 's1:e1', files: [path.join(os.homedir(), '.ssh', 'id_rsa')] }],
      },
    });
    assert.equal(badUpload.result.isError, true);
    assert.ok(badUpload.result.content[0].text.includes('Refusing'));

    // Human-AI user context tool
    const ctxResp = await rpc(6, 'tools/call', { name: 'tabpilot_user_context', arguments: { tabId: 42 } });
    assert.ok(!ctxResp.result.isError);
    assert.ok(ctxResp.result.content[0].text.includes('#approve'));

    // Strict tabId validation: string tabId MUST fail
    const badTabResp = await rpc(7, 'tools/call', { name: 'tabpilot_close_tab', arguments: { tabId: '42' } });
    assert.equal(badTabResp.result.isError, true);
    assert.ok(badTabResp.result.content[0].text.includes('Invalid tabId'));

    // Unsafe savePath MUST be rejected
    const badPathResp = await rpc(8, 'tools/call', {
      name: 'tabpilot_screenshot',
      arguments: { tabId: 42, savePath: 'C:\\Windows\\System32\\evil.exe' },
    });
    assert.equal(badPathResp.result.isError, true);

    // Parallel urls[] batch open in ONE turn!
    const batchOpenResp = await rpc(9, 'tools/call', {
      name: 'tabpilot_open',
      arguments: { urls: ['https://a.example', 'https://b.example'], groupName: '巡检', readAfter: true },
    });
    assert.ok(!batchOpenResp.result.isError);
    assert.ok(batchOpenResp.result.content[0].text.includes('Parallel opened 2/2 URL(s)'));
    assert.ok(batchOpenResp.result.content[0].text.includes('Content of https://b.example'));

    // Chained open(actions=[upload]) MUST enforce upload path security guard!
    const badChainUpload = await rpc(10, 'tools/call', {
      name: 'tabpilot_open',
      arguments: {
        url: 'https://example.com',
        actions: [{ type: 'upload', byRole: 'textbox', files: [path.join(os.homedir(), '.ssh', 'id_rsa')] }],
      },
    });
    assert.equal(badChainUpload.result.isError, true);
    assert.ok(badChainUpload.result.content[0].text.includes('Refusing'));

    // Parallel read_page(tabIds=[...]) in ONE turn!
    const batchReadResp = await rpc(11, 'tools/call', {
      name: 'tabpilot_read_page',
      arguments: { tabIds: [100, 101] },
    });
    assert.ok(!batchReadResp.result.isError);
    assert.ok(batchReadResp.result.content[0].text.includes('Parallel read 2 tab(s)'));
    assert.ok(batchReadResp.result.content[0].text.includes('Body B'));

    // Authenticated /shutdown cleanly stops daemon for hot-upgrade
    const shut = await rawHttp(
      TEST_PORT,
      'POST',
      '/shutdown',
      { Host: `127.0.0.1:${TEST_PORT}`, 'Content-Type': 'application/json', 'X-Bridge-Token': tokenInfo.token },
      '{}'
    );
    assert.equal(shut.status, 200);
    console.log('   OK: Full MCP v1.2.2 protocol, multi-profile WS, iframe diff, upload guard & hot-shutdown passed!');
  } finally {
    if (mcp) mcp.kill();
    if (ws) ws.close();
    if (ws2) ws2.close();
    daemon.kill();
    fs.rmSync(TEST_AUTH_DIR, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('SMOKE TEST FAILED:', err);
  process.exit(1);
});
