/**
 * Self-contained page-injected actuation & smart-wait functions.
 * Features:
 * - Versioned ref lookup (sN:eM) preventing silent stale-ref misclicks
 * - Safe, unambiguous semantic self-healing for non-destructive React/SPA re-renders
 * - Actionability & obstruction check (elementFromPoint)
 * - React/Vue native setter + contenteditable execCommand('insertText') + checkbox/radio handling
 * - Upload file input tagging & drag coordinate extraction
 */

export function injectedSingleAction(action) {
  const DESTRUCTIVE_LABEL_RE = /(delete|remove|pay|purchase|buy|submit|confirm|send|publish|transfer|删除|移除|注销|支付|付款|下单|转账|发布|发送)/i;

  function resolveRef(localRef, allowHeal) {
    if (!localRef) return { el: null, error: null };
    const snaps = window.__agySnapshots || {};
    const colonIdx = localRef.indexOf(':');
    if (colonIdx <= 0) {
      return {
        el: null,
        code: 'STALE_REF',
        error: `Ref "${localRef}" is missing snapshot version prefix (expected "sN:eM"). Run tabpilot_snapshot first.`,
      };
    }
    const snapId = localRef.slice(0, colonIdx);
    const snap = snaps[snapId];
    if (!snap || !snap.refs || !snap.refs[localRef]) {
      return {
        el: null,
        code: 'STALE_REF',
        error: `Snapshot ref "${localRef}" expired or belongs to another page. Run tabpilot_snapshot to refresh refs.`,
      };
    }

    const entry = snap.refs[localRef];
    const fp = entry.fingerprint || {};
    if (entry.el && entry.el.isConnected) {
      // Guard against React / virtual-table DOM node reuse where the same node now represents a different item!
      if (fp.label) {
        const curLabel = (
          entry.el.getAttribute('aria-label') ||
          entry.el.getAttribute('placeholder') ||
          entry.el.innerText ||
          entry.el.textContent ||
          ''
        )
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 100);
        if (curLabel && curLabel !== fp.label && !curLabel.includes(fp.label) && !fp.label.includes(curLabel)) {
          return {
            el: null,
            code: 'STALE_REF',
            error: `Element "${localRef}" changed semantic label ("${fp.label}" -> "${curLabel}"). Run tabpilot_snapshot to verify target.`,
          };
        }
      }
      return { el: entry.el, healed: false };
    }

    if (!allowHeal || DESTRUCTIVE_LABEL_RE.test(fp.label || '')) {
      return {
        el: null,
        code: 'STALE_REF',
        error: `Element "${localRef}" (${fp.role || ''} "${fp.label || ''}") detached after DOM update. Run tabpilot_snapshot before acting.`,
      };
    }

    if (fp.id) {
      const byId = document.getElementById(fp.id);
      if (byId && byId.isConnected) return { el: byId, healed: true, healBy: 'id' };
    }
    if (fp.testId) {
      const matches = document.querySelectorAll(`[data-testid="${CSS.escape(fp.testId)}"],[data-test-id="${CSS.escape(fp.testId)}"]`);
      if (matches.length === 1) return { el: matches[0], healed: true, healBy: 'data-testid' };
    }
    if (fp.tag && fp.label) {
      const candidates = Array.from(document.querySelectorAll(fp.tag)).filter((n) => {
        const lbl = (n.getAttribute('aria-label') || n.getAttribute('placeholder') || n.innerText || '').replace(/\s+/g, ' ').trim();
        return lbl === fp.label;
      });
      if (candidates.length === 1) return { el: candidates[0], healed: true, healBy: 'tag+label' };
    }

    return {
      el: null,
      code: 'STALE_REF',
      error: `Element "${localRef}" detached and could not be uniquely recovered. Run tabpilot_snapshot to refresh.`,
    };
  }

  function inferRole(el) {
    const explicit = (el.getAttribute && el.getAttribute('role')) || '';
    if (explicit) return explicit.toLowerCase();
    const tag = (el.tagName || '').toUpperCase();
    if (tag === 'A') return 'link';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'SELECT') return 'combobox';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'INPUT') {
      const t = String(el.type || 'text').toLowerCase();
      if (t === 'button' || t === 'submit' || t === 'reset') return 'button';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'search') return 'searchbox';
      return 'textbox';
    }
    return tag.toLowerCase();
  }

  function getAccessibleLabel(el) {
    const aria = el.getAttribute && el.getAttribute('aria-label');
    if (aria && aria.trim()) return aria.replace(/\s+/g, ' ').trim();
    if (el.id && typeof document.querySelector === 'function') {
      try {
        const lbl = document.querySelector(`label[for="${el.id.replace(/"/g, '\\"')}"]`);
        if (lbl && lbl.innerText) return lbl.innerText.replace(/\s+/g, ' ').trim();
      } catch {
        // ignore
      }
    }
    const ph = el.getAttribute && el.getAttribute('placeholder');
    if (ph && ph.trim()) return ph.replace(/\s+/g, ' ').trim();
    const title = el.getAttribute && el.getAttribute('title');
    if (title && title.trim()) return title.replace(/\s+/g, ' ').trim();
    if (el.tagName === 'INPUT' && (el.type === 'submit' || el.type === 'button') && el.value) {
      return String(el.value).trim();
    }
    return String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  }

  function isElementVisible(el) {
    try {
      if (!el || !el.isConnected) return false;
      if (el.tagName === 'INPUT' && el.type === 'file') return true;
      const st = window.getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0')) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    } catch {
      return true;
    }
  }

  function resolveSemantic(spec) {
    const wantText = spec.byText ? String(spec.byText).trim().toLowerCase() : '';
    const wantLabel = spec.byLabel ? String(spec.byLabel).trim().toLowerCase() : '';
    const wantRole = spec.byRole ? String(spec.byRole).trim().toLowerCase() : '';
    const wantPh = spec.byPlaceholder ? String(spec.byPlaceholder).trim().toLowerCase() : '';
    const pickIdx = Number.isInteger(spec.index) && spec.index >= 0 ? spec.index : 0;

    const selector =
      'button, a[href], input, textarea, select, summary, [role="button"], [role="link"], [role="textbox"], [role="searchbox"], [role="combobox"], [role="tab"], [role="menuitem"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"], [contenteditable="true"], [onclick], [tabindex]';
    const rawNodes =
      typeof document.querySelectorAll === 'function' ? Array.from(document.querySelectorAll(selector)) : [];

    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    const scored = [];
    const seen = new Set();

    function scoreCandidate(el, bonus = 0) {
      if (!el || seen.has(el)) return;
      seen.add(el);
      if (el.closest && el.closest('#__agy_hud_root')) return;
      if (!isElementVisible(el)) return;

      const role = inferRole(el);
      if (wantRole && role !== wantRole && !(wantRole === 'textbox' && role === 'searchbox')) {
        return;
      }

      const ph = String((el.getAttribute && el.getAttribute('placeholder')) || '').trim().toLowerCase();
      const label = getAccessibleLabel(el).toLowerCase();
      const text = String(el.innerText || el.textContent || el.value || '').replace(/\s+/g, ' ').trim().toLowerCase();

      let score = bonus;
      if (wantPh) {
        if (!ph) return;
        if (ph === wantPh) score += 100;
        else if (ph.startsWith(wantPh)) score += 70;
        else if (ph.includes(wantPh)) score += 45;
        else return;
      }
      if (wantLabel) {
        if (!label) return;
        if (label === wantLabel) score += 100;
        else if (label.startsWith(wantLabel)) score += 70;
        else if (label.includes(wantLabel)) score += 45;
        else return;
      }
      if (wantText) {
        const hay = text || label;
        if (!hay) return;
        if (hay === wantText) score += 100;
        else if (hay.startsWith(wantText)) score += 70;
        else if (hay.includes(wantText)) score += 45;
        else return;
      }
      if (wantRole && !wantText && !wantLabel && !wantPh) {
        score += 50;
      }

      if (score <= bonus) return;
      const r = el.getBoundingClientRect();
      const inView = r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw;
      if (inView) score += 20;
      // Prefer tighter/more specific labels over huge container text
      score -= Math.min(25, Math.floor((text.length || label.length) / 20));
      scored.push({ el, score, role, label: getAccessibleLabel(el).slice(0, 40) });
    }

    for (const el of rawNodes) {
      scoreCandidate(el, 0);
    }

    // Fallback for custom UI frameworks (DingTalk, Feishu, Ant Design, Radix, etc.) that render
    // dropdown/context-menu items as plain <div>/<li>/<span> without ARIA role="menuitem"!
    if (wantText && !wantRole && !wantLabel && !wantPh && typeof document.querySelectorAll === 'function') {
      const hasHighConfidenceExact = scored.some((s) => s.score >= 115);
      if (!hasHighConfidenceExact) {
        const extraNodes = Array.from(document.querySelectorAll('div, li, span, p, td, label'));
        for (const el of extraNodes) {
          if (!el || seen.has(el)) continue;
          if ((el.childElementCount || 0) > 2) continue;
          if (el.closest && el.closest('#__agy_hud_root')) continue;
          const rawTxt = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
          if (!rawTxt || rawTxt.length > 80) continue;
          const low = rawTxt.toLowerCase();
          if (low !== wantText && !low.startsWith(wantText) && !low.includes(wantText)) continue;
          if (!isElementVisible(el)) continue;

          // Verify it is actually clickable/topmost (not hidden behind a backdrop or inside a collapsed panel)
          let bonus = -5;
          try {
            const st = window.getComputedStyle(el);
            if (st && st.cursor === 'pointer') bonus += 12;
            const r = el.getBoundingClientRect();
            const cx = r.left + r.width / 2;
            const cy = r.top + r.height / 2;
            if (cx >= 0 && cy >= 0 && cx <= vw && cy <= vh && typeof document.elementFromPoint === 'function') {
              const top = document.elementFromPoint(cx, cy);
              if (top && top !== el && !el.contains(top) && !top.contains(el)) {
                continue;
              }
            }
            if (el.closest && el.closest('[role="menu"], [class*="menu" i], [class*="Menu" i], [class*="popover" i], [class*="dropdown" i], [class*="popup" i]')) {
              bonus += 15;
            }
          } catch {
            // ignore
          }
          scoreCandidate(el, bonus);
        }
      }
    }

    scored.sort((a, b) => b.score - a.score);
    if (scored.length > pickIdx) {
      return { el: scored[pickIdx].el, healed: false, matchedBy: 'semantic' };
    }

    const desc = [
      wantRole ? `role=${wantRole}` : '',
      wantText ? `text="${spec.byText}"` : '',
      wantLabel ? `label="${spec.byLabel}"` : '',
      wantPh ? `placeholder="${spec.byPlaceholder}"` : '',
    ]
      .filter(Boolean)
      .join(' ');
    return {
      el: null,
      code: 'SEMANTIC_NOT_FOUND',
      error: `No visible element matched (${desc}${pickIdx > 0 ? ` index=${pickIdx}` : ''}). Run tabpilot_snapshot to inspect available elements.`,
    };
  }

  function hasSemanticSpec(spec) {
    return Boolean(spec && (spec.byText || spec.byLabel || spec.byRole || spec.byPlaceholder));
  }

  function findTarget(localRef, selector, allowHeal = true, semanticSpec = null) {
    // When localRef is explicitly provided, NEVER silently fall back to selector/semantic if ref is stale!
    if (localRef) {
      return resolveRef(localRef, allowHeal);
    }
    if (selector) {
      let el = document.querySelector(selector);
      // Chrome returns null for CSS `:focus` on inactive background tabs (document.hasFocus() === false),
      // even when document.activeElement IS that element — fall back cleanly to document.activeElement!
      if (!el && /:focus\s*$/i.test(selector)) {
        const ae = document.activeElement;
        const baseSel = selector.trim().replace(/:focus\s*$/i, '').trim();
        if (
          ae &&
          ae !== document.body &&
          ae !== document.documentElement &&
          (!baseSel || (typeof ae.matches === 'function' && ae.matches(baseSel)))
        ) {
          el = ae;
        }
      }
      if (el) return { el, healed: false };
      return { el: null, code: 'NOT_FOUND', error: `Selector not found: ${selector}` };
    }
    if (hasSemanticSpec(semanticSpec)) {
      return resolveSemantic(semanticSpec);
    }
    return { el: null, code: 'MISSING_TARGET', error: 'No ref, selector, or semantic locator (byText/byLabel/byRole/byPlaceholder) provided.' };
  }

  function flashHighlight(el, actionTag = '') {
    try {
      const rect = el.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const wrap = document.createElement('div');
      wrap.id = '__agy_ripple_root';
      wrap.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;';

      // Soft focus box
      const box = document.createElement('div');
      box.style.cssText =
        `position:fixed;left:${rect.left - 3}px;top:${rect.top - 3}px;` +
        `width:${Math.max(10, rect.width + 6)}px;height:${Math.max(10, rect.height + 6)}px;` +
        `border:2px solid rgba(56,189,248,0.92);border-radius:8px;background:rgba(56,189,248,0.12);` +
        `box-shadow:0 0 14px rgba(56,189,248,0.35);transition:opacity 0.45s ease;`;
      wrap.appendChild(box);

      // Expanding water-ripple wave from action center
      const ripple = document.createElement('div');
      ripple.style.cssText =
        `position:fixed;left:${cx - 12}px;top:${cy - 12}px;width:24px;height:24px;border-radius:50%;` +
        `border:2px solid rgba(37,99,235,0.8);background:rgba(56,189,248,0.22);` +
        `transform:scale(0.6);opacity:0.95;transition:transform 0.55s cubic-bezier(.16,1,.3,1),opacity 0.55s ease;`;
      wrap.appendChild(ripple);

      // Subtle floating action micro-label
      if (actionTag) {
        const lbl = document.createElement('div');
        lbl.textContent = actionTag;
        const topPos = Math.max(8, rect.top - 26);
        const leftPos = Math.min(window.innerWidth - 160, Math.max(8, rect.left));
        lbl.style.cssText =
          `position:fixed;left:${leftPos}px;top:${topPos}px;padding:3px 8px;border-radius:999px;` +
          `background:rgba(15,23,42,0.82);backdrop-filter:blur(6px);color:#f8fafc;` +
          `font:500 11px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;` +
          `box-shadow:0 3px 10px rgba(0,0,0,0.22);white-space:nowrap;transition:opacity 0.45s ease,transform 0.45s ease;`;
        wrap.appendChild(lbl);
        requestAnimationFrame(() => {
          lbl.style.transform = 'translateY(-4px)';
        });
      }

      document.documentElement.appendChild(wrap);
      requestAnimationFrame(() => {
        ripple.style.transform = 'scale(2.8)';
        ripple.style.opacity = '0';
      });
      setTimeout(() => {
        box.style.opacity = '0';
        wrap.style.opacity = '0';
        setTimeout(() => wrap.remove(), 480);
      }, 420);
    } catch {
      // ignore
    }
  }

  function hasAutofilledPassword(el) {
    try {
      // Strictly scope to el.form (never scan unrelated hidden login modals elsewhere on the page!)
      if (!el || !el.form) return false;
      const pwds = el.form.querySelectorAll('input[type="password"]');
      for (const p of pwds) {
        if (typeof p.matches === 'function' && p.matches(':-webkit-autofill')) return true;
      }
    } catch {
      // ignore
    }
    return false;
  }

  function setNativeValue(el, value) {
    const proto =
      el.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement.prototype
        : el.tagName === 'SELECT'
        ? window.HTMLSelectElement.prototype
        : window.HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && typeof desc.set === 'function') {
      desc.set.call(el, value);
    } else {
      el.value = value;
    }
  }

  function isScrollableEl(el, wantX, wantY) {
    if (!el || el === document.body || el === document.documentElement) return false;
    try {
      const st = window.getComputedStyle(el);
      if (!st || st.display === 'none' || st.visibility === 'hidden') return false;
      const canY = wantY && /(auto|scroll|overlay)/.test(st.overflowY || '') && el.scrollHeight > el.clientHeight + 4;
      const canX = wantX && /(auto|scroll|overlay)/.test(st.overflowX || '') && el.scrollWidth > el.clientWidth + 4;
      return Boolean(canY || canX);
    } catch {
      return false;
    }
  }

  function findScrollableContainer(startEl, wantX, wantY) {
    if (startEl) {
      let cur = startEl;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (isScrollableEl(cur, wantX, wantY)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 800;
    let best = null;
    let bestArea = 0;
    const candidates = typeof document.querySelectorAll === 'function' ? document.querySelectorAll('*') : [];
    for (const el of candidates) {
      if (!isScrollableEl(el, wantX, wantY)) continue;
      if (el.closest && el.closest('#__agy_hud_root')) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 120 || r.height < 80) continue;
      if (r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
      const area = r.width * r.height;
      if (area > bestArea) {
        bestArea = area;
        best = el;
      }
    }
    return best;
  }

  if (action.type === 'scroll') {
    const hasDelta = action.deltaY !== undefined || action.deltaX !== undefined;
    const dx = Number(action.deltaX ?? 0);
    const dy = Number(action.deltaY ?? (action.deltaX !== undefined ? 0 : 600));
    const wantX = dx !== 0;
    const wantY = dy !== 0;

    if (action.localRef || action.selector || hasSemanticSpec(action)) {
      const t = findTarget(action.localRef, action.selector, true, action);
      if (!t.el) return { ok: false, code: t.code, error: t.error };
      if (hasDelta) {
        const scroller = findScrollableContainer(t.el, wantX, wantY) || t.el;
        const beforeTop = scroller.scrollTop || 0;
        const beforeLeft = scroller.scrollLeft || 0;
        if (typeof scroller.scrollBy === 'function') {
          scroller.scrollBy({ left: dx, top: dy, behavior: 'instant' });
        } else {
          if (wantY) scroller.scrollTop = beforeTop + dy;
          if (wantX) scroller.scrollLeft = beforeLeft + dx;
        }
        return {
          ok: true,
          note: `scrolled container (${scroller.tagName.toLowerCase()}) by dx=${dx}, dy=${dy}`,
        };
      }
      t.el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
      return { ok: true, note: 'scrolled element into view' };
    }

    const beforeX = window.scrollX || 0;
    const beforeY = window.scrollY || 0;
    window.scrollBy({ left: dx, top: dy, behavior: 'instant' });
    const movedWin = (window.scrollX || 0) !== beforeX || (window.scrollY || 0) !== beforeY;
    if (!movedWin) {
      const inner = findScrollableContainer(null, wantX, wantY);
      if (inner) {
        if (typeof inner.scrollBy === 'function') {
          inner.scrollBy({ left: dx, top: dy, behavior: 'instant' });
        } else {
          if (wantY) inner.scrollTop = (inner.scrollTop || 0) + dy;
          if (wantX) inner.scrollLeft = (inner.scrollLeft || 0) + dx;
        }
        return {
          ok: true,
          note: `scrolled inner container (${inner.tagName.toLowerCase()}) by dx=${dx}, dy=${dy}`,
        };
      }
    }
    return { ok: true, note: `scrolled window by dx=${dx}, dy=${dy}` };
  }

  if (action.type === 'press') {
    const keySpec = String(action.value || 'Enter');
    if (action.localRef || action.selector || hasSemanticSpec(action)) {
      const t = findTarget(action.localRef, action.selector, true, action);
      if (!t.el) return { ok: false, code: t.code, error: t.error };
      t.el.scrollIntoView({ behavior: 'instant', block: 'center' });
      t.el.focus?.();
    }
    // Modifier combos (e.g. Control+A) or explicit trusted: true always use CDP Input.dispatchKeyEvent.
    // Edit/nav keys (Delete/Backspace/Tab/Arrows/F-keys) auto-upgrade to CDP on active tabs (where Blink
    // routes CDP keys natively), and fall back to full keyCode synthetic KeyboardEvents on inactive
    // background tabs (where Chrome drops CDP Input.dispatchKeyEvent)!
    const isEditOrNavKey =
      /^(delete|backspace|tab|f[1-9]|f1[0-2]|arrow(up|down|left|right)|home|end|pageup|pagedown)$/i.test(keySpec);
    const shouldAutoCdp = action.trusted !== false && isEditOrNavKey && action.tabActive !== false;
    if (action.trusted === true || keySpec.includes('+') || shouldAutoCdp) {
      return { ok: true, needCdpKey: true, keySpec };
    }
    const target = document.activeElement || document.body;
    const SYNTH_KEYS = {
      enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
      tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
      escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
      esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
      backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
      delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
      space: { key: ' ', code: 'Space', keyCode: 32 },
      arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
      arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
      arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
      arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
      home: { key: 'Home', code: 'Home', keyCode: 36 },
      end: { key: 'End', code: 'End', keyCode: 35 },
      pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
      pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
    };
    const meta = SYNTH_KEYS[keySpec.toLowerCase()] || { key: keySpec, code: keySpec.length === 1 ? `Key${keySpec.toUpperCase()}` : keySpec, keyCode: keySpec.length === 1 ? keySpec.toUpperCase().charCodeAt(0) : 0 };
    const opts = { key: meta.key, code: meta.code, keyCode: meta.keyCode, which: meta.keyCode, bubbles: true, cancelable: true };
    const downNotCancelled = target.dispatchEvent(new KeyboardEvent('keydown', opts));
    target.dispatchEvent(new KeyboardEvent('keypress', opts));
    target.dispatchEvent(new KeyboardEvent('keyup', opts));
    if (downNotCancelled && meta.key === 'Enter' && target.form && typeof target.form.requestSubmit === 'function') {
      try {
        target.form.requestSubmit();
      } catch {
        // ignore
      }
    }
    return { ok: true, note: `pressed ${meta.key}` };
  }

  if (action.type === 'type') {
    if (action.localRef || action.selector || hasSemanticSpec(action)) {
      const t = findTarget(action.localRef, action.selector, true, action);
      if (!t.el) return { ok: false, code: t.code, error: t.error };
      t.el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
      flashHighlight(t.el);
      t.el.focus?.();
    }
    return { ok: true, needCdpType: true, value: String(action.value ?? '') };
  }

  if (action.type === 'paste') {
    if (action.localRef || action.selector || hasSemanticSpec(action)) {
      const t = findTarget(action.localRef, action.selector, true, action);
      if (!t.el) return { ok: false, code: t.code, error: t.error };
      t.el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
      flashHighlight(t.el, '粘贴');
      t.el.focus?.();
    }
    return {
      ok: true,
      needMainWorldPaste: true,
      value: String(action.value ?? ''),
      html: action.html ? String(action.html) : '',
    };
  }

  if (action.type === 'copy') {
    if (action.localRef || action.selector || hasSemanticSpec(action)) {
      const t = findTarget(action.localRef, action.selector, true, action);
      if (!t.el) return { ok: false, code: t.code, error: t.error };
      t.el.focus?.();
    }
    return { ok: true, needMainWorldCopy: true };
  }

  if (action.type === 'drag') {
    const src = findTarget(action.localRef, action.selector, true, action);
    if (!src.el) return { ok: false, code: src.code, error: `Drag source: ${src.error}` };
    const dst = findTarget(action.toLocalRef, action.toSelector, true);
    if (!dst.el) return { ok: false, code: dst.code, error: `Drag target: ${dst.error}` };
    src.el.scrollIntoView({ behavior: 'instant', block: 'center' });
    const sr = src.el.getBoundingClientRect();
    const dr = dst.el.getBoundingClientRect();
    flashHighlight(src.el);
    flashHighlight(dst.el);
    return {
      ok: true,
      needCdpDrag: true,
      from: { x: sr.left + sr.width / 2, y: sr.top + sr.height / 2 },
      to: { x: dr.left + dr.width / 2, y: dr.top + dr.height / 2 },
    };
  }

  const targetRes = findTarget(action.localRef, action.selector, action.type !== 'click', action);
  if (!targetRes.el) {
    return { ok: false, code: targetRes.code || 'NOT_FOUND', error: targetRes.error };
  }
  const el = targetRes.el;

  if (action.type === 'upload') {
    let fileInput = el.tagName === 'INPUT' && el.type === 'file' ? el : null;
    let resolvedNested = false;
    // Automatically locate a unique hidden <input type="file"> inside wrapper components (AntD Upload, Element, labels)
    if (!fileInput && !action.drop && !action.forceFileChooser && typeof el.querySelectorAll === 'function') {
      const nested = el.querySelectorAll('input[type="file"]');
      if (nested.length === 1) {
        fileInput = nested[0];
        resolvedNested = true;
      } else if (el.tagName === 'LABEL' && el.htmlFor) {
        const linked = document.getElementById(el.htmlFor);
        if (linked && linked.tagName === 'INPUT' && linked.type === 'file') {
          fileInput = linked;
          resolvedNested = true;
        }
      }
    }
    if (fileInput && !action.drop && !action.forceFileChooser) {
      const token = `agy-up-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      fileInput.setAttribute('data-agy-upload-id', token);
      return {
        ok: true,
        needCdpUpload: true,
        uploadAttrSelector: `[data-agy-upload-id="${token}"]`,
        note: resolvedNested ? 'resolved hidden nested file input' : undefined,
      };
    }

    el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
    const upRect = el.getBoundingClientRect();
    const ucx = upRect.left + upRect.width / 2;
    const ucy = upRect.top + upRect.height / 2;
    const tagToken = `agy-up-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    el.setAttribute('data-agy-upload-id', tagToken);
    const uploadAttrSelector = `[data-agy-upload-id="${tagToken}"]`;
    if (action.drop) {
      flashHighlight(el, '拖拽上传');
      return { ok: true, needCdpDropUpload: true, uploadAttrSelector, rect: { cx: ucx, cy: ucy } };
    }
    flashHighlight(el, '上传文件');
    return { ok: true, needCdpFileChooserUpload: true, uploadAttrSelector, rect: { cx: ucx, cy: ucy } };
  }

  el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
  const rect = el.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;

  if (action.type === 'hover') {
    flashHighlight(el);
    el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, clientX: cx, clientY: cy }));
    el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: cx, clientY: cy }));
    el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false, clientX: cx, clientY: cy }));
    return { ok: true, rect: { cx, cy }, note: targetRes.healed ? `healed via ${targetRes.healBy}` : undefined };
  }

  if (action.type === 'click') {
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
      return { ok: false, code: 'DISABLED', error: 'Target element is disabled.' };
    }
    // Check if an overlay/modal is obscuring the click center (ignoring sr-only checkboxes)
    const isToggle = el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio');
    if (!isToggle && rect.width > 0 && rect.height > 0) {
      const topEl = document.elementFromPoint(cx, cy);
      if (topEl && topEl !== el && !el.contains(topEl) && !topEl.contains(el) && topEl.id !== '__agy_hud_root') {
        const topStyle = window.getComputedStyle(topEl);
        if (topStyle.pointerEvents !== 'none') {
          return {
            ok: false,
            code: 'OBSCURED',
            error: `Target element is obscured at click point by <${topEl.tagName.toLowerCase()}> (${(topEl.innerText || '').slice(0, 40)}). Dismiss blocking overlay/modal first.`,
          };
        }
      }
    }

    const btn = action.button === 'right' || action.button === 'middle' ? action.button : 'left';
    const btnCode = btn === 'right' ? 2 : btn === 'middle' ? 1 : 0;
    const shortName = (el.getAttribute('aria-label') || el.innerText || el.value || '').replace(/\s+/g, ' ').trim().slice(0, 14);
    const clickVerb = btn === 'right' ? '右键' : btn === 'middle' ? '中键' : '点击';
    flashHighlight(el, shortName ? `${clickVerb}「${shortName}」` : clickVerb);
    // Honor explicit trusted: false — never auto-upgrade when caller explicitly forbade CDP trusted click!
    const autoTrusted = btn === 'left' && action.trusted !== false && !action.trusted && hasAutofilledPassword(el);
    if (action.trusted === true || autoTrusted) {
      return {
        ok: true,
        needTrustedClick: true,
        autoTrusted,
        button: btn,
        doubleClick: Boolean(action.doubleClick),
        rect: { cx, cy },
      };
    }
    el.focus?.();
    const mOpts = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: btnCode, buttons: btn === 'right' ? 2 : btn === 'middle' ? 4 : 1 };
    el.dispatchEvent(new PointerEvent('pointerdown', mOpts));
    el.dispatchEvent(new MouseEvent('mousedown', mOpts));
    el.dispatchEvent(new PointerEvent('pointerup', { ...mOpts, buttons: 0 }));
    el.dispatchEvent(new MouseEvent('mouseup', { ...mOpts, buttons: 0 }));
    if (btn === 'right') {
      el.dispatchEvent(new MouseEvent('contextmenu', { ...mOpts, buttons: 0 }));
      return { ok: true, rect: { cx, cy }, note: 'right-click contextmenu' };
    }
    if (btn === 'middle') {
      el.dispatchEvent(new MouseEvent('auxclick', { ...mOpts, buttons: 0 }));
      return { ok: true, rect: { cx, cy }, note: 'middle-click' };
    }
    el.click();
    if (action.doubleClick) {
      el.dispatchEvent(new MouseEvent('dblclick', { ...mOpts, buttons: 0 }));
    }
    return { ok: true, rect: { cx, cy } };
  }

  if (action.type === 'fill') {
    if (el.disabled || el.readOnly) {
      return { ok: false, code: 'DISABLED', error: 'Target input is disabled or readOnly.' };
    }
    const fillLabel = (el.getAttribute('placeholder') || el.getAttribute('aria-label') || '').trim().slice(0, 12);
    flashHighlight(el, fillLabel ? `填写「${fillLabel}」` : '填写');
    const val = String(action.value ?? '');
    el.focus?.();

    if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
      const wantChecked = val === '' ? true : /^(true|1|yes|on|checked)$/i.test(val);
      if (el.checked !== wantChecked) {
        el.click();
      }
      return { ok: true, note: `set checked=${Boolean(el.checked)}` };
    }

    if (el.isContentEditable) {
      if (action.trusted) {
        document.execCommand('selectAll', false);
        return { ok: true, needCdpType: true, value: val };
      }
      try {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        if (!document.execCommand('insertText', false, val)) {
          el.textContent = val;
          el.dispatchEvent(new InputEvent('input', { bubbles: true, data: val, inputType: 'insertText' }));
        }
      } catch {
        el.textContent = val;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: val, inputType: 'insertText' }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, note: `filled contenteditable (${val.length} chars)` };
    }

    setNativeValue(el, val);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, note: `filled (${val.length} chars)${targetRes.healed ? ` [healed via ${targetRes.healBy}]` : ''}` };
  }

  if (action.type === 'select') {
    flashHighlight(el);
    const want = String(action.value ?? '');
    if (el.tagName !== 'SELECT') {
      return { ok: false, code: 'INVALID_TARGET', error: `Target is <${el.tagName.toLowerCase()}>, not <select>` };
    }
    let matched = false;
    for (const opt of el.options) {
      if (opt.value === want || opt.text.trim() === want) {
        setNativeValue(el, opt.value);
        matched = true;
        break;
      }
    }
    if (!matched) {
      return { ok: false, code: 'OPTION_NOT_FOUND', error: `Option "${want}" not found in <select>` };
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, note: `selected "${want}"` };
  }

  return { ok: false, code: 'UNSUPPORTED', error: `Unsupported action type: ${action.type}` };
}

export function injectedCheckWait(cond) {
  function isVis(el) {
    if (!el) return false;
    const s = window.getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  const text = document.body ? document.body.innerText || '' : '';

  if (cond.waitSelector && !document.querySelector(cond.waitSelector)) return false;
  if (cond.waitVisible && !isVis(document.querySelector(cond.waitVisible))) return false;
  if (cond.waitText && !text.includes(cond.waitText)) return false;
  if (cond.waitGoneSelector && document.querySelector(cond.waitGoneSelector)) return false;
  if (cond.waitGoneText && text.includes(cond.waitGoneText)) return false;
  return true;
}

export function injectedCleanupUploadAttr(attrSelector) {
  const el = document.querySelector(attrSelector);
  if (el) el.removeAttribute('data-agy-upload-id');
}

/**
 * Executed in Chrome MAIN world: temporary JS dialog interceptor so window.alert/confirm/prompt
 * never freeze background tabs during tabpilot_act(dialogPolicy="accept"|"dismiss").
 */
export function injectedDialogGuard(mode, policy = 'dismiss') {
  if (mode === 'install') {
    if (!window.__tpOrigDialogs) {
      window.__tpOrigDialogs = {
        alert: window.alert,
        confirm: window.confirm,
        prompt: window.prompt,
      };
    }
    window.__tpHandledDialogs = [];
    window.alert = (msg) => {
      window.__tpHandledDialogs.push({ ts: Date.now(), type: 'alert', message: String(msg ?? ''), handledAs: policy });
    };
    window.confirm = (msg) => {
      const ok = policy === 'accept';
      window.__tpHandledDialogs.push({ ts: Date.now(), type: 'confirm', message: String(msg ?? ''), handledAs: policy });
      return ok;
    };
    window.prompt = (msg, def = '') => {
      const ok = policy === 'accept';
      window.__tpHandledDialogs.push({ ts: Date.now(), type: 'prompt', message: String(msg ?? ''), handledAs: policy });
      return ok ? String(def ?? '') : null;
    };
    return { installed: true };
  }
  const dialogs = Array.isArray(window.__tpHandledDialogs) ? window.__tpHandledDialogs.slice(-20) : [];
  if (window.__tpOrigDialogs) {
    window.alert = window.__tpOrigDialogs.alert;
    window.confirm = window.__tpOrigDialogs.confirm;
    window.prompt = window.__tpOrigDialogs.prompt;
    delete window.__tpOrigDialogs;
  }
  delete window.__tpHandledDialogs;
  return { dialogs };
}

/**
 * Executed in Chrome MAIN world: background-tab-safe Dropzone file delivery.
 * Phase 'prep' creates a hidden <input type="file" multiple> for CDP DOM.setFileInputFiles;
 * Phase 'dispatch' moves those real Chrome File objects into DataTransfer and fires dragenter/dragover/drop.
 */
export function injectedMainWorldDropHelper(phase, dropTargetSelector, tmpAttrId) {
  if (phase === 'prep') {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.multiple = true;
    inp.setAttribute('data-agy-drop-tmp', tmpAttrId);
    inp.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;pointer-events:none;';
    (document.body || document.documentElement).appendChild(inp);
    return { ok: true, tmpSelector: `[data-agy-drop-tmp="${tmpAttrId}"]` };
  }
  const inp = document.querySelector(`[data-agy-drop-tmp="${tmpAttrId}"]`);
  const target = document.querySelector(dropTargetSelector);
  try {
    if (!inp || !target) return { ok: false, error: 'Drop helper target or temp input missing.' };
    const dt = new DataTransfer();
    for (const f of Array.from(inp.files || [])) {
      dt.items.add(f);
    }
    const r = target.getBoundingClientRect();
    const evOpts = {
      bubbles: true,
      cancelable: true,
      clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2,
      dataTransfer: dt,
    };
    target.dispatchEvent(new DragEvent('dragenter', evOpts));
    target.dispatchEvent(new DragEvent('dragover', evOpts));
    target.dispatchEvent(new DragEvent('drop', evOpts));
    return { ok: true, count: dt.files.length };
  } finally {
    if (inp) inp.remove();
  }
}

/**
 * Executed in Chrome MAIN world so ClipboardEvent.clipboardData (DataTransfer) is NOT
 * stripped across the ISOLATED -> MAIN world boundary (crucial for DingTalk/Feishu/Google Sheets).
 */
export function injectedMainWorldClipboard(mode, textVal = '', htmlVal = '') {
  const target = document.activeElement || document.body;
  if (mode === 'paste') {
    let handled = false;
    try {
      if (typeof DataTransfer === 'function' && typeof ClipboardEvent === 'function') {
        const dt = new DataTransfer();
        dt.setData('text/plain', String(textVal));
        if (htmlVal) dt.setData('text/html', String(htmlVal));
        const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt });
        target.dispatchEvent(ev);
        handled = Boolean(ev.defaultPrevented);
      }
    } catch {
      handled = false;
    }
    return { ok: true, handled };
  }

  let copied = '';
  try {
    if (typeof DataTransfer === 'function' && typeof ClipboardEvent === 'function') {
      const dt = new DataTransfer();
      const ev = new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData: dt });
      target.dispatchEvent(ev);
      copied = dt.getData('text/plain') || '';
    }
  } catch {
    copied = '';
  }
  if (!copied && typeof window.getSelection === 'function') {
    copied = String(window.getSelection() || '');
  }
  const maxLen = 12000;
  const truncated = copied.length > maxLen;
  return {
    ok: true,
    copiedText: truncated ? copied.slice(0, maxLen) + '\n... [truncated]' : copied,
    length: copied.length,
  };
}
