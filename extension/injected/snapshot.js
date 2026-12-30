/**
 * Self-contained page-injected snapshot, fast DOM-quiet settle, read, rect, and Set-of-Mark overlay functions.
 * v1.2.2 upgrades:
 * - True viewport-first single-pass scan (never misses visible targets behind 240+ offscreen nav links!)
 * - Real container-level repetitive list folding (ul/ol/tbody/nav/footer, not just direct parentElement)
 * - Includes hidden <input type="file"> controls for AntD/ElementUI/GitHub uploads
 * - Diff detects href changes too; element crop adds window.scrollX/scrollY
 * - Fast 140ms/1400ms MutationObserver settle with safe timer init order
 */

export function injectedWaitDomQuiet(quietMs = 140, maxMs = 1400) {
  return new Promise((resolve) => {
    let settled = false;
    let quietTimer = null;
    let maxTimer = null;
    let observer = null;

    const finish = (reason) => {
      if (settled) return;
      settled = true;
      if (quietTimer) clearTimeout(quietTimer);
      if (maxTimer) clearTimeout(maxTimer);
      if (observer) {
        try {
          observer.disconnect();
        } catch {
          // ignore
        }
      }
      resolve({ ok: true, reason });
    };

    const bump = () => {
      if (quietTimer) clearTimeout(quietTimer);
      quietTimer = setTimeout(() => finish('quiet'), quietMs);
    };

    maxTimer = setTimeout(() => finish('max_timeout'), maxMs);

    try {
      observer = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (m.target && (m.target.id === '__agy_hud_root' || m.target.id === '__agy_som_root' || m.target.id === '__agy_ripple_root')) {
            continue;
          }
          bump();
          return;
        }
      });
      const target = document.body || document.documentElement;
      if (target) {
        observer.observe(target, { childList: true, subtree: true, characterData: true });
      }
    } catch {
      return finish('no_observer');
    }

    bump();
  });
}

export function injectedSnapshot(selector, maxElements, includeText, snapshotId, framePrefix, sinceSnapshotId) {
  const root = selector ? document.querySelector(selector) : document.body || document.documentElement;
  if (!root) {
    return { error: `Selector not found: ${selector}` };
  }

  const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'SUMMARY', 'DETAILS']);
  const INTERACTIVE_ROLES = new Set([
    'button',
    'link',
    'textbox',
    'searchbox',
    'combobox',
    'checkbox',
    'radio',
    'switch',
    'tab',
    'menuitem',
    'option',
    'slider',
    'spinbutton',
  ]);

  const inViewCap = Math.max(maxElements * 2, 160);
  const offscreenCap = Math.max(maxElements, 100);
  const inViewList = [];
  const offscreenList = [];
  const seen = new Set();
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  function isSubtreeHidden(el) {
    if (!el || el.nodeType !== 1) return true;
    if (el.id === '__agy_hud_root' || el.id === '__agy_som_root' || el.id === '__agy_ripple_root') return true;
    if (el.tagName === 'INPUT' && el.type === 'file') return false;
    if (el.hasAttribute('hidden')) return true;
    if (el.getAttribute('aria-hidden') === 'true') return true;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return true;
    return false;
  }

  function isElementVisible(el) {
    if (el.tagName === 'INPUT' && el.type === 'file') {
      const rect = el.getBoundingClientRect();
      return {
        inViewport: rect.bottom >= 0 && rect.right >= 0 && rect.top <= vh && rect.left <= vw,
      };
    }
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    const isToggleInput = el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio');
    if (Number(style.opacity) === 0 && !isToggleInput) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0 && !isToggleInput) return false;
    return {
      inViewport: rect.bottom > 0 && rect.right > 0 && rect.top < vh && rect.left < vw,
    };
  }

  function isInteractive(el) {
    if (INTERACTIVE_TAGS.has(el.tagName)) {
      if (el.tagName === 'INPUT' && el.type === 'hidden') return false;
      if (el.tagName === 'A' && !el.hasAttribute('href') && !el.getAttribute('role') && !el.onclick) return false;
      return true;
    }
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (el.isContentEditable) return true;
    if (el.hasAttribute('tabindex') && el.getAttribute('tabindex') !== '-1') return true;
    return false;
  }

  function getLabel(el) {
    const rootNode = el.getRootNode && el.getRootNode() ? el.getRootNode() : document;
    const aria = el.getAttribute('aria-label');
    if (aria && aria.trim()) return aria.trim().slice(0, 100);

    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const txt = labelledBy
        .split(/\s+/)
        .map((id) => (rootNode.getElementById ? rootNode.getElementById(id) : document.getElementById(id))?.innerText || '')
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (txt) return txt.slice(0, 100);
    }

    if (el.id) {
      try {
        const lbl = rootNode.querySelector
          ? rootNode.querySelector(`label[for="${CSS.escape(el.id)}"]`)
          : document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lbl && lbl.innerText.trim()) return lbl.innerText.replace(/\s+/g, ' ').trim().slice(0, 100);
      } catch {
        // ignore
      }
    }

    const parentLabel = el.closest('label');
    if (parentLabel && parentLabel.innerText.trim()) {
      return parentLabel.innerText.replace(/\s+/g, ' ').trim().slice(0, 100);
    }

    const placeholder = el.getAttribute('placeholder');
    if (placeholder && placeholder.trim()) return placeholder.trim().slice(0, 100);

    const title = el.getAttribute('title');
    if (title && title.trim()) return title.trim().slice(0, 100);

    const alt = el.getAttribute('alt') || el.querySelector?.('img[alt]')?.getAttribute('alt');
    if (alt && alt.trim()) return alt.trim().slice(0, 100);

    const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    if (text) return text.slice(0, 100);

    return el.getAttribute('name') || '';
  }

  let visitedNodes = 0;
  const MAX_VISITED = 8000;

  function walk(node) {
    if (visitedNodes >= MAX_VISITED) return;
    if (inViewList.length >= inViewCap && offscreenList.length >= offscreenCap) return;
    if (!node || node.nodeType !== 1) return;
    visitedNodes++;

    const tag = node.tagName;
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') return;
    if (isSubtreeHidden(node)) return;

    if (!seen.has(node) && isInteractive(node)) {
      const vis = isElementVisible(node);
      if (vis) {
        seen.add(node);
        const roleAttr = (node.getAttribute('role') || '').toLowerCase();
        let role = roleAttr || tag.toLowerCase();
        if (tag === 'A') role = 'link';
        else if (tag === 'BUTTON') role = 'button';
        else if (tag === 'TEXTAREA') role = 'textbox';
        else if (tag === 'SELECT') role = 'combobox';
        else if (tag === 'INPUT') {
          const t = (node.type || 'text').toLowerCase();
          if (t === 'checkbox') role = 'checkbox';
          else if (t === 'radio') role = 'radio';
          else if (t === 'file') role = 'file';
          else if (t === 'submit' || t === 'button') role = 'button';
          else role = 'textbox';
        }
        const rec = { node, tag, role, inViewport: vis.inViewport };
        if (vis.inViewport) {
          if (inViewList.length < inViewCap) inViewList.push(rec);
        } else if (offscreenList.length < offscreenCap) {
          offscreenList.push(rec);
        }
      }
    }

    if (node.shadowRoot) {
      for (const child of node.shadowRoot.children) walk(child);
    }
    for (const child of node.children) walk(child);
  }

  walk(root);

  // True viewport-first ordering: ALL visible in-viewport items come before offscreen items
  const ordered = [...inViewList, ...offscreenList];

  // Container-aware folding (catches <ul><li><a>, <table><tr><td><button>, <nav>, <footer>)
  const containerRoleCounts = new Map();
  const foldedGroups = new Map();
  const selected = [];

  for (const item of ordered) {
    if (selected.length >= maxElements) break;
    const container =
      (item.node.closest &&
        item.node.closest('ul, ol, tbody, [role="list"], [role="listbox"], [role="menu"], nav, footer')) ||
      item.node.parentElement;
    if (container && (item.role === 'button' || item.role === 'link' || item.role === 'option')) {
      let roleMap = containerRoleCounts.get(container);
      if (!roleMap) {
        roleMap = new Map();
        containerRoleCounts.set(container, roleMap);
      }
      const cnt = (roleMap.get(item.role) || 0) + 1;
      roleMap.set(item.role, cnt);
      const limitForGroup = item.inViewport ? 24 : 10;
      if (cnt > limitForGroup) {
        const key = `${item.role}s`;
        foldedGroups.set(key, (foldedGroups.get(key) || 0) + 1);
        continue;
      }
    }
    selected.push(item);
  }

  const refEntries = {};
  const elements = [];
  let nextId = 1;

  for (const { node, tag, role, inViewport } of selected) {
    const localRef = `${snapshotId}:e${nextId++}`;
    const fullRef = framePrefix ? `${framePrefix}${localRef}` : localRef;
    const label = getLabel(node);
    const entry = {
      ref: fullRef,
      localRef,
      tag: tag.toLowerCase(),
      role,
      label,
      inViewport,
    };

    if (tag === 'INPUT') {
      entry.type = (node.type || 'text').toLowerCase();
      if (entry.type === 'checkbox' || entry.type === 'radio') {
        entry.checked = Boolean(node.checked);
      } else if (entry.type !== 'password') {
        entry.value = String(node.value || '').slice(0, 120);
      } else {
        entry.value = node.value ? '***' : '';
      }
    } else if (tag === 'TEXTAREA') {
      entry.value = String(node.value || '').slice(0, 120);
    } else if (tag === 'SELECT') {
      const opt = node.options?.[node.selectedIndex];
      entry.value = opt ? `${opt.text} (${opt.value})` : String(node.value || '');
    } else if (node.isContentEditable) {
      entry.value = (node.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    }

    if (node.disabled || node.getAttribute('aria-disabled') === 'true') {
      entry.disabled = true;
    }
    if (tag === 'A' && node.href) {
      entry.href = node.href.slice(0, 160);
    }

    const fingerprint = {
      tag,
      role,
      label,
      id: node.id || '',
      name: node.getAttribute('name') || '',
      testId: node.getAttribute('data-testid') || node.getAttribute('data-test-id') || '',
      type: entry.type || '',
      href: entry.href || '',
      sig: `${role}|${label}|${node.id || ''}|${node.getAttribute('name') || ''}`,
    };

    refEntries[localRef] = { el: node, fingerprint, summary: entry };
    elements.push(entry);
  }

  if (!window.__agySnapshots) window.__agySnapshots = {};
  if (!window.__agySnapshotOrder) window.__agySnapshotOrder = [];
  window.__agySnapshots[snapshotId] = {
    url: location.href,
    ts: Date.now(),
    refs: refEntries,
    elements,
  };
  window.__agySnapshotOrder.push(snapshotId);
  while (window.__agySnapshotOrder.length > 5) {
    const oldId = window.__agySnapshotOrder.shift();
    delete window.__agySnapshots[oldId];
  }
  window.__agyLatestSnapshotId = snapshotId;

  let diff = null;
  if (sinceSnapshotId && window.__agySnapshots[sinceSnapshotId] && window.__agySnapshots[sinceSnapshotId].url === location.href) {
    const prev = window.__agySnapshots[sinceSnapshotId];
    const prevByEl = new Map();
    const prevBySig = new Map();
    for (const item of Object.values(prev.refs)) {
      prevByEl.set(item.el, item.summary);
      if (!prevBySig.has(item.fingerprint.sig)) {
        prevBySig.set(item.fingerprint.sig, item.summary);
      }
    }

    const added = [];
    const changed = [];
    const matchedPrev = new Set();

    for (const item of Object.values(refEntries)) {
      const oldSummary = prevByEl.get(item.el) || prevBySig.get(item.fingerprint.sig);
      if (!oldSummary) {
        added.push(item.summary);
      } else {
        matchedPrev.add(oldSummary);
        if (
          oldSummary.value !== item.summary.value ||
          oldSummary.checked !== item.summary.checked ||
          oldSummary.disabled !== item.summary.disabled ||
          oldSummary.label !== item.summary.label ||
          oldSummary.href !== item.summary.href
        ) {
          changed.push(item.summary);
        }
      }
    }

    const removed = [];
    for (const oldSummary of prev.elements) {
      if (!matchedPrev.has(oldSummary)) {
        removed.push(`${oldSummary.role} "${oldSummary.label || oldSummary.ref}"`);
      }
    }

    const totalDelta = added.length + changed.length + removed.length;
    if (elements.length > 0 && totalDelta / Math.max(elements.length, prev.elements.length, 1) <= 0.7) {
      diff = { sinceSnapshotId, added, changed, removed: removed.slice(0, 40) };
    }
  }

  let textSummary = '';
  if (includeText && !diff) {
    // Skip invisible 0x0 tracking/beacon iframes (where Chrome's innerText falls back to raw <script> textContent!)
    const isHiddenChildFrame = window !== window.top && (vw < 2 || vh < 2);
    if (!isHiddenChildFrame) {
      const hud = document.getElementById('__agy_hud_root');
      const prevDisplay = hud ? hud.style.display : null;
      if (hud) hud.style.display = 'none';
      const rootRendered = typeof root.getClientRects === 'function' ? root.getClientRects().length > 0 : true;
      const raw = rootRendered ? (root.innerText || '').replace(/\n{3,}/g, '\n\n').trim() : '';
      if (hud) hud.style.display = prevDisplay || '';
      textSummary = raw.length > 2200 ? raw.slice(0, 2200) + '\n... [truncated]' : raw;
    }
  }

  const foldedSummary = [];
  for (const [k, v] of foldedGroups.entries()) {
    foldedSummary.push(`+${v} folded repetitive ${k}`);
  }
  const omittedCount = Math.max(0, ordered.length - selected.length);

  return {
    snapshotId,
    title: document.title,
    url: location.href,
    viewport: {
      width: vw,
      height: vh,
      scrollY: Math.round(window.scrollY),
      scrollHeight: document.documentElement.scrollHeight,
    },
    elements,
    foldedNote: foldedSummary.length ? foldedSummary.join(', ') : omittedCount > 0 ? `+${omittedCount} offscreen elements omitted` : '',
    textSummary,
    diff,
  };
}

export function injectedCheckInteractive() {
  const rs = document.readyState;
  const hasContent = Boolean(
    document.body &&
      (document.body.childElementCount > 0 || (document.body.innerText || '').trim().length > 0)
  );
  return {
    ready: (rs === 'interactive' || rs === 'complete') && hasContent,
    readyState: rs,
  };
}

export function injectedReadPage(selector, maxChars) {
  // Skip invisible 0x0 tracking/beacon child iframes (avoids leaking raw <script> code via innerText fallback!)
  if (window !== window.top && ((window.innerWidth || 0) < 2 || (window.innerHeight || 0) < 2)) {
    return { title: document.title, url: location.href, text: '', truncated: false, skippedHiddenFrame: true };
  }
  const root = selector ? document.querySelector(selector) : document.body || document.documentElement;
  if (!root) return { error: `Selector not found: ${selector}` };
  const hud = document.getElementById('__agy_hud_root');
  const prevDisplay = hud ? hud.style.display : null;
  if (hud) hud.style.display = 'none';

  function isVisNode(el) {
    try {
      if (!el || el.id === '__agy_hud_root') return false;
      const tag = el.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE' || tag === 'SVG') return false;
      const st = window.getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden')) return false;
      return true;
    } catch {
      return true;
    }
  }

  function serializeTable(tableEl) {
    const rows = Array.from(tableEl.querySelectorAll('tr')).filter((tr) => tr.closest('table') === tableEl && isVisNode(tr));
    const lines = [];
    for (const tr of rows) {
      const cells = Array.from(tr.children).filter(
        (c) => (c.tagName === 'TH' || c.tagName === 'TD') && isVisNode(c)
      );
      if (cells.length === 0) continue;
      const cols = cells.map((c) => String(c.innerText || c.textContent || '').replace(/\s+/g, ' ').trim());
      if (cols.some(Boolean)) lines.push(cols.join('\t'));
    }
    return lines.join('\n');
  }

  function walkWithTables(node, out) {
    if (!node) return;
    if (node.nodeType === 3) {
      const t = (node.nodeValue || '').replace(/\s+/g, ' ').trim();
      if (t) out.push(t);
      return;
    }
    if (node.nodeType !== 1 || !isVisNode(node)) return;
    if (node.tagName === 'TABLE') {
      const hasMultiCol = Array.from(node.querySelectorAll('tr')).some(
        (tr) => tr.closest('table') === node && tr.querySelectorAll(':scope > th, :scope > td').length >= 2
      );
      if (hasMultiCol) {
        const tbl = serializeTable(node);
        if (tbl) out.push(tbl);
        return;
      }
    }
    if (typeof node.querySelector === 'function' && !node.querySelector('table')) {
      const t = (node.innerText || '').trim();
      if (t) out.push(t);
      return;
    }
    for (const child of node.childNodes || []) {
      walkWithTables(child, out);
    }
  }

  let raw = '';
  const rootRendered = typeof root.getClientRects === 'function' ? root.getClientRects().length > 0 : true;
  if (rootRendered) {
    const hasTable = typeof root.querySelector === 'function' && Boolean(root.querySelector('table'));
    if (hasTable) {
      const chunks = [];
      walkWithTables(root, chunks);
      raw = chunks.join('\n').replace(/\n{3,}/g, '\n\n').trim();
    } else {
      raw = (root.innerText || '').replace(/\n{3,}/g, '\n\n').trim();
    }
  }
  if (hud) hud.style.display = prevDisplay || '';
  return {
    title: document.title,
    url: location.href,
    text: raw.length > maxChars ? raw.slice(0, maxChars) + '\n... [truncated]' : raw,
    truncated: raw.length > maxChars,
  };
}

export function injectedSomOverlay(show) {
  const existing = document.getElementById('__agy_som_root');
  if (!show) {
    if (existing) existing.remove();
    return { ok: true, count: 0 };
  }
  if (existing) existing.remove();

  const latestId = window.__agyLatestSnapshotId;
  const snap = latestId && window.__agySnapshots ? window.__agySnapshots[latestId] : null;
  if (!snap) return { ok: true, count: 0 };

  const host = document.createElement('div');
  host.id = '__agy_som_root';
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';
  const shadow = host.attachShadow({ mode: 'open' });
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let count = 0;

  for (const item of Object.values(snap.refs)) {
    const el = item.el;
    if (!el || !el.isConnected) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (rect.bottom < 0 || rect.top > vh || rect.right < 0 || rect.left > vw) continue;

    const badge = document.createElement('div');
    badge.textContent = item.summary.ref;
    badge.style.cssText =
      `position:fixed;left:${Math.max(0, Math.round(rect.left))}px;top:${Math.max(0, Math.round(rect.top) - 14)}px;` +
      `background:#dc2626;color:#fff;font:700 10px/14px ui-monospace,monospace;padding:0 4px;` +
      `border-radius:3px;box-shadow:0 1px 3px rgba(0,0,0,.45);white-space:nowrap;`;
    shadow.appendChild(badge);
    count++;
    if (count >= 120) break;
  }

  document.documentElement.appendChild(host);
  return { ok: true, count };
}

export function injectedGetElementRect(localRef, selector) {
  let el = null;
  if (localRef && window.__agySnapshots) {
    const colonIdx = localRef.indexOf(':');
    const snapId = colonIdx > 0 ? localRef.slice(0, colonIdx) : window.__agyLatestSnapshotId;
    const snap = snapId ? window.__agySnapshots[snapId] : null;
    if (snap && snap.refs && snap.refs[localRef] && snap.refs[localRef].el?.isConnected) {
      el = snap.refs[localRef].el;
    }
  }
  if (!el && selector) {
    el = document.querySelector(selector);
  }
  if (!el) return { error: `Element not found for crop (${localRef || selector})` };
  el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
  const r = el.getBoundingClientRect();
  return {
    // CDP Page.captureScreenshot clip uses document coordinates (viewport + scroll offset)
    x: Math.max(0, r.left + (window.scrollX || 0)),
    y: Math.max(0, r.top + (window.scrollY || 0)),
    width: Math.max(1, r.width),
    height: Math.max(1, r.height),
    dpr: window.devicePixelRatio || 1,
  };
}
