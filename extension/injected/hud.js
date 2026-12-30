/**
 * Self-contained Shadow DOM in-page HUD:
 * - Full-screen rounded (14px) blue outer frame with soft inward-fading glow while AI runs
 *   (warm amber when paused, emerald when picking, smoothly fades out when idle).
 * - Whisper-thin top-center docked mini bar (merged cleanly at the top edge, never blocks corners)
 *   keeping one-click in-page "指点" (Pick Element) and "暂停/恢复" (Pause/Takeover) always handy.
 */

export function injectedUpdateHud(cfg) {
  if (cfg && cfg.remove) {
    if (typeof window.__tabpilotHudDispose === 'function') {
      try {
        window.__tabpilotHudDispose();
      } catch {
        // ignore
      }
    }
    const old = document.getElementById('__agy_hud_root');
    if (old) old.remove();
    const rip = document.getElementById('__agy_ripple_root');
    if (rip) rip.remove();
    return { ok: true };
  }

  const HUD_VER = '1.4.0';
  let host = document.getElementById('__agy_hud_root');
  if (host && host.dataset.hudVer !== HUD_VER) {
    if (typeof window.__tabpilotHudDispose === 'function') {
      try {
        window.__tabpilotHudDispose();
      } catch {
        // ignore
      }
    }
    host.remove();
    host = null;
  }
  if (!host) {
    host = document.createElement('div');
    host.id = '__agy_hud_root';
    host.dataset.hudVer = HUD_VER;
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <style>
        @keyframes agyFlowX {
          0% { background-position: 0% 50%; }
          100% { background-position: 200% 50%; }
        }
        @keyframes agyFlowY {
          0% { background-position: 50% 0%; }
          100% { background-position: 50% 200%; }
        }
        @keyframes agyBreatheAura {
          0%, 100% {
            opacity: 0.78;
            box-shadow:
              inset 0 0 36px 8px rgba(56, 189, 248, 0.34),
              inset 0 0 88px 18px rgba(59, 130, 246, 0.18);
          }
          50% {
            opacity: 1;
            box-shadow:
              inset 0 0 56px 14px rgba(56, 189, 248, 0.54),
              inset 0 0 128px 28px rgba(37, 99, 235, 0.28);
          }
        }
        @keyframes agyPulseEdge {
          0%, 100% { opacity: 0.72; }
          50% { opacity: 1; }
        }
        .frame {
          position: fixed;
          inset: 0;
          pointer-events: none;
          border-radius: 0;
          opacity: 0;
          transition: opacity 0.35s ease;
          --edge-size: 38px;
          --grad-h: linear-gradient(90deg, #38bdf8, #3b82f6, #6366f1, #0ea5e9, #38bdf8);
          --grad-v: linear-gradient(180deg, #38bdf8, #3b82f6, #6366f1, #0ea5e9, #38bdf8);
        }
        .edge {
          position: fixed;
          pointer-events: none;
          transition: width 0.35s ease, height 0.35s ease, opacity 0.35s ease;
        }
        .edge.top {
          top: 0; left: 0; right: 0;
          height: var(--edge-size);
          background: var(--grad-h);
          background-size: 200% 100%;
          -webkit-mask-image: linear-gradient(to bottom, rgba(0,0,0,0.92) 0%, rgba(0,0,0,0.45) 26%, rgba(0,0,0,0.12) 62%, transparent 100%);
          mask-image: linear-gradient(to bottom, rgba(0,0,0,0.92) 0%, rgba(0,0,0,0.45) 26%, rgba(0,0,0,0.12) 62%, transparent 100%);
        }
        .edge.bottom {
          bottom: 0; left: 0; right: 0;
          height: var(--edge-size);
          background: var(--grad-h);
          background-size: 200% 100%;
          -webkit-mask-image: linear-gradient(to top, rgba(0,0,0,0.92) 0%, rgba(0,0,0,0.45) 26%, rgba(0,0,0,0.12) 62%, transparent 100%);
          mask-image: linear-gradient(to top, rgba(0,0,0,0.92) 0%, rgba(0,0,0,0.45) 26%, rgba(0,0,0,0.12) 62%, transparent 100%);
        }
        .edge.left {
          top: 0; bottom: 0; left: 0;
          width: var(--edge-size);
          background: var(--grad-v);
          background-size: 100% 200%;
          -webkit-mask-image: linear-gradient(to right, rgba(0,0,0,0.94) 0%, rgba(0,0,0,0.48) 28%, rgba(0,0,0,0.14) 64%, transparent 100%);
          mask-image: linear-gradient(to right, rgba(0,0,0,0.94) 0%, rgba(0,0,0,0.48) 28%, rgba(0,0,0,0.14) 64%, transparent 100%);
        }
        .edge.right {
          top: 0; bottom: 0; right: 0;
          width: var(--edge-size);
          background: var(--grad-v);
          background-size: 100% 200%;
          -webkit-mask-image: linear-gradient(to left, rgba(0,0,0,0.94) 0%, rgba(0,0,0,0.48) 28%, rgba(0,0,0,0.14) 64%, transparent 100%);
          mask-image: linear-gradient(to left, rgba(0,0,0,0.94) 0%, rgba(0,0,0,0.48) 28%, rgba(0,0,0,0.14) 64%, transparent 100%);
        }
        .frame.running {
          opacity: 1;
          --edge-size: 54px;
          animation: agyBreatheAura 2.1s ease-in-out infinite;
        }
        .frame.running .edge.top {
          animation: agyFlowX 3.4s linear infinite, agyPulseEdge 2.1s ease-in-out infinite;
        }
        .frame.running .edge.bottom {
          animation: agyFlowX 3.4s linear infinite reverse, agyPulseEdge 2.1s ease-in-out infinite;
        }
        .frame.running .edge.left {
          animation: agyFlowY 3.4s linear infinite reverse, agyPulseEdge 2.1s ease-in-out infinite;
        }
        .frame.running .edge.right {
          animation: agyFlowY 3.4s linear infinite, agyPulseEdge 2.1s ease-in-out infinite;
        }
        .frame.paused {
          opacity: 0.9;
          --edge-size: 40px;
          --grad-h: linear-gradient(90deg, #fbbf24, #f59e0b, #fb923c, #fbbf24);
          --grad-v: linear-gradient(180deg, #fbbf24, #f59e0b, #fb923c, #fbbf24);
          box-shadow: inset 0 0 42px 8px rgba(245, 158, 11, 0.24);
        }
        .frame.picking {
          opacity: 0.95;
          --edge-size: 44px;
          --grad-h: linear-gradient(90deg, #34d399, #10b981, #2dd4bf, #34d399);
          --grad-v: linear-gradient(180deg, #34d399, #10b981, #2dd4bf, #34d399);
          box-shadow: inset 0 0 44px 8px rgba(16, 185, 129, 0.26);
        }
        .frame.picking .edge.top,
        .frame.picking .edge.bottom {
          animation: agyFlowX 4.5s linear infinite;
        }
        .frame.picking .edge.left,
        .frame.picking .edge.right {
          animation: agyFlowY 4.5s linear infinite;
        }
        .frame.done {
          opacity: 0.78;
          --edge-size: 34px;
          box-shadow:
            inset 0 0 28px 5px rgba(56, 189, 248, 0.2),
            inset 0 0 72px 12px rgba(59, 130, 246, 0.08);
        }
        .frame.done .edge.top {
          animation: agyFlowX 9s linear infinite;
        }
        .frame.done .edge.bottom {
          animation: agyFlowX 9s linear infinite reverse;
        }
        .frame.done .edge.left {
          animation: agyFlowY 9s linear infinite reverse;
        }
        .frame.done .edge.right {
          animation: agyFlowY 9s linear infinite;
        }
        @media (prefers-reduced-motion: reduce) {
          .frame, .edge { animation: none !important; }
        }
        .dock {
          position: fixed;
          top: 6px;
          left: 50%;
          transform: translateX(-50%);
          pointer-events: auto;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          height: 28px;
          padding: 0 8px 0 10px;
          border-radius: 999px;
          background: rgba(255, 255, 255, 0.86);
          backdrop-filter: blur(12px);
          color: #1f2937;
          font: 500 11.5px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
          box-shadow: 0 4px 16px rgba(15, 23, 42, 0.14), 0 0 0 1px rgba(15, 23, 42, 0.1);
          user-select: none;
          transition: opacity 0.25s ease, background 0.2s ease;
        }
        .dock.idle {
          opacity: 0.45;
        }
        .dock.idle:hover {
          opacity: 0.98;
        }
        .dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          background: #3b82f6;
          flex-shrink: 0;
        }
        .dot.paused { background: #f59e0b; }
        .dot.picking { background: #10b981; }
        .dot.done { background: #22c55e; }
        .status {
          max-width: 190px;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          color: #374151;
        }
        .sep {
          width: 1px;
          height: 12px;
          background: rgba(15, 23, 42, 0.14);
        }
        button {
          border: 0;
          border-radius: 999px;
          padding: 4px 8px;
          background: transparent;
          color: #1f2937;
          font: 500 11.5px/1 inherit;
          cursor: pointer;
          transition: background 0.15s ease, color 0.15s ease;
        }
        button:hover {
          background: rgba(15, 23, 42, 0.08);
        }
        .btn-pick.active {
          background: rgba(16, 185, 129, 0.18);
          color: #047857;
        }
        .btn-pause {
          color: #b45309;
        }
        .btn-pause.resume {
          background: rgba(37, 99, 235, 0.14);
          color: #1d4ed8;
        }
        .btn-close {
          padding: 3px 6px;
          color: #6b7280;
          font-size: 13px;
        }
        @media (prefers-color-scheme: dark) {
          .dock {
            background: rgba(15, 20, 30, 0.8);
            color: #e5e7eb;
            box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3), 0 0 0 1px rgba(148, 163, 184, 0.22);
          }
          .status { color: #d1d5db; }
          .sep { background: rgba(255, 255, 255, 0.14); }
          button { color: #e5e7eb; }
          button:hover { background: rgba(255, 255, 255, 0.12); }
          .btn-pick.active { background: rgba(16, 185, 129, 0.24); color: #6ee7b7; }
          .btn-pause { color: #fcd34d; }
          .btn-pause.resume { background: rgba(59, 130, 246, 0.24); color: #93c5fd; }
          .btn-close { color: #94a3b8; }
        }
      </style>
      <div class="frame" id="frame">
        <div class="edge top"></div>
        <div class="edge right"></div>
        <div class="edge bottom"></div>
        <div class="edge left"></div>
      </div>
      <div class="dock" id="dock">
        <span class="dot" id="dot"></span>
        <span class="status" id="status">TabPilot</span>
        <span class="sep"></span>
        <button class="btn-pick" id="pickBtn" title="点击网页上的元素指点给 AI">指点</button>
        <button class="btn-pause" id="pauseBtn" title="暂停或恢复 AI 操控">暂停</button>
        <button class="btn-close" id="closeBtn" title="隐藏">×</button>
      </div>
    `;

    const frame = shadow.getElementById('frame');
    const dock = shadow.getElementById('dock');
    const dot = shadow.getElementById('dot');
    const statusEl = shadow.getElementById('status');
    const pickBtn = shadow.getElementById('pickBtn');
    const pauseBtn = shadow.getElementById('pauseBtn');
    const closeBtn = shadow.getElementById('closeBtn');

    let picking = false;
    let hoverBox = null;
    let lastState = { paused: false, state: 'done', text: 'TabPilot' };

    function renderDockState(next) {
      lastState = { ...lastState, ...next };
      frame.className = 'frame';
      dock.className = 'dock';
      dot.className = 'dot';
      pickBtn.classList.toggle('active', picking);
      pickBtn.textContent = picking ? '取消' : '指点';

      if (picking) {
        frame.classList.add('picking');
        dot.classList.add('picking');
        statusEl.textContent = '请点击元素 (ESC取消)';
        return;
      }

      if (lastState.paused) {
        frame.classList.add('paused');
        dot.classList.add('paused');
        statusEl.textContent = '已暂停';
        pauseBtn.textContent = '恢复';
        pauseBtn.className = 'btn-pause resume';
      } else if (lastState.state === 'running') {
        frame.classList.add('running');
        statusEl.textContent = lastState.text || 'TabPilot 操作中';
        pauseBtn.textContent = '暂停';
        pauseBtn.className = 'btn-pause';
      } else {
        frame.classList.add('done');
        dock.classList.add('idle');
        dot.classList.add('done');
        statusEl.textContent = lastState.text || 'TabPilot';
        pauseBtn.textContent = '暂停';
        pauseBtn.className = 'btn-pause';
      }
    }

    function buildUniqueSelector(el) {
      if (el.id) return `#${CSS.escape(el.id)}`;
      const dtid = el.getAttribute('data-testid');
      if (dtid) return `[data-testid="${CSS.escape(dtid)}"]`;
      const dtest = el.getAttribute('data-test-id');
      if (dtest) return `[data-test-id="${CSS.escape(dtest)}"]`;
      const parts = [];
      let cur = el;
      for (let depth = 0; cur && cur.nodeType === 1 && depth < 5; depth++) {
        let seg = cur.tagName.toLowerCase();
        if (cur.id) {
          parts.unshift(`#${CSS.escape(cur.id)}`);
          break;
        }
        const parent = cur.parentElement;
        if (parent) {
          const siblings = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
          if (siblings.length > 1) {
            seg += `:nth-of-type(${siblings.indexOf(cur) + 1})`;
          }
        }
        parts.unshift(seg);
        cur = parent;
      }
      return parts.join(' > ');
    }

    const hudAbort = new AbortController();

    function startPicking() {
      if (picking) return;
      picking = true;
      renderDockState({});
      document.addEventListener('mousemove', onPickMove, true);
      document.addEventListener('click', onPickClick, true);
      document.addEventListener('keydown', onPickKey, true);
    }

    function stopPicking(statusText = null) {
      picking = false;
      if (hoverBox) {
        hoverBox.remove();
        hoverBox = null;
      }
      document.removeEventListener('mousemove', onPickMove, true);
      document.removeEventListener('click', onPickClick, true);
      document.removeEventListener('keydown', onPickKey, true);
      renderDockState(statusText ? { state: 'done', text: statusText } : {});
    }

    function getRealEventTarget(ev) {
      const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [];
      for (const n of path) {
        if (n && n.nodeType === 1) return n;
      }
      return ev.target;
    }

    function onPickMove(ev) {
      if (!picking) return;
      const t = getRealEventTarget(ev);
      if (!t || t === host || host.contains(t)) return;
      const r = t.getBoundingClientRect();
      if (!hoverBox) {
        hoverBox = document.createElement('div');
        hoverBox.style.cssText =
          'position:fixed;border:2px solid #10b981;background:rgba(16,185,129,0.16);border-radius:6px;pointer-events:none;z-index:2147483646;';
        document.documentElement.appendChild(hoverBox);
      }
      hoverBox.style.left = `${r.left}px`;
      hoverBox.style.top = `${r.top}px`;
      hoverBox.style.width = `${r.width}px`;
      hoverBox.style.height = `${r.height}px`;
    }

    function onPickClick(ev) {
      if (!picking) return;
      const t = getRealEventTarget(ev);
      if (!t || t === host || host.contains(t)) return;
      ev.preventDefault();
      ev.stopPropagation();
      ev.stopImmediatePropagation();
      const interactive = t.closest ? t.closest('button, a, input, textarea, select, [role="button"], [role="link"]') || t : t;
      const picked = {
        tag: interactive.tagName.toLowerCase(),
        role: interactive.getAttribute('role') || interactive.tagName.toLowerCase(),
        label: (interactive.getAttribute('aria-label') || interactive.getAttribute('placeholder') || interactive.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 120),
        selector: buildUniqueSelector(interactive),
        text: (interactive.innerText || interactive.value || '').replace(/\s+/g, ' ').trim().slice(0, 300),
        url: location.href,
        title: document.title,
        pickedAt: new Date().toISOString(),
      };
      stopPicking(`已指点 <${picked.tag}>`);
      try {
        chrome.runtime.sendMessage({ type: 'user_picked_element', picked });
      } catch {
        // ignore
      }
    }

    function onPickKey(ev) {
      if (ev.key === 'Escape') {
        stopPicking('已取消指点');
      }
    }

    pickBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      if (picking) stopPicking();
      else startPicking();
    });

    pauseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      try {
        chrome.runtime.sendMessage({ type: 'toggle_pause' }, (resp) => {
          if (resp && typeof resp.paused === 'boolean') {
            renderDockState({ paused: resp.paused, state: resp.paused ? 'paused' : 'done' });
          }
        });
      } catch {
        // ignore
      }
    });

    // Idempotent emergency pause on Escape — rapid double-Esc ALWAYS keeps paused, never accidentally resumes!
    document.addEventListener(
      'keydown',
      (ev) => {
        if (ev.key === 'Escape' && !picking && lastState.state === 'running' && !lastState.paused) {
          ev.preventDefault();
          renderDockState({ paused: true, state: 'paused' });
          try {
            chrome.runtime.sendMessage({ type: 'set_pause', paused: true });
          } catch {
            // ignore
          }
        }
      },
      { capture: true, signal: hudAbort.signal }
    );

    window.__tabpilotHudDispose = () => {
      if (picking) stopPicking();
      hudAbort.abort();
      delete window.__tabpilotHudDispose;
      delete window.__agyUpdateHudLocal;
    };

    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      e.preventDefault();
      window.__tabpilotHudDispose?.();
      try {
        chrome.runtime.sendMessage({ type: 'hud_dismissed' });
      } catch {
        // ignore
      }
      host.remove();
    });

    window.__agyUpdateHudLocal = (next) => {
      if (next.pickMode) {
        startPicking();
        return;
      }
      if (picking && next.state === 'running') {
        stopPicking();
      }
      renderDockState(next);
    };

    document.documentElement.appendChild(host);
  }

  window.__agyUpdateHudLocal?.(cfg || {});
  return { ok: true };
}

export function injectedGetUserSelection() {
  const sel = window.getSelection ? window.getSelection().toString().trim() : '';
  const ae = document.activeElement;
  let activeElement = null;
  if (ae && ae !== document.body && ae !== document.documentElement) {
    activeElement = {
      tag: ae.tagName.toLowerCase(),
      id: ae.id || '',
      name: ae.getAttribute('name') || '',
      label: (ae.getAttribute('aria-label') || ae.getAttribute('placeholder') || ae.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 100),
    };
  }
  return {
    url: location.href,
    title: document.title,
    selectedText: sel.slice(0, 4000),
    activeElement,
  };
}
