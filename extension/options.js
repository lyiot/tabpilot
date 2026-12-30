const dot = document.getElementById('dot');
const connText = document.getElementById('connText');
const scopeAllBtn = document.getElementById('scopeAllBtn');
const scopeAgyBtn = document.getElementById('scopeAgyBtn');
const hudToggle = document.getElementById('hudToggle');
const collapseToggle = document.getElementById('collapseToggle');
const blockedInput = document.getElementById('blockedInput');
const saveDomainsBtn = document.getElementById('saveDomainsBtn');
const domainsSaved = document.getElementById('domainsSaved');
const portInput = document.getElementById('portInput');
const savePortBtn = document.getElementById('savePortBtn');
const reconnectBtn = document.getElementById('reconnectBtn');
const portSaved = document.getElementById('portSaved');

function flashSaved(el) {
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 1400);
}

let domainsDirty = false;
blockedInput.addEventListener('input', () => {
  domainsDirty = true;
});

async function refresh() {
  const res = await chrome.runtime.sendMessage({ type: 'popup_status' });
  if (!res || res.error) return;

  scopeAllBtn.classList.toggle('active', res.scopeMode !== 'agy_only');
  scopeAgyBtn.classList.toggle('active', res.scopeMode === 'agy_only');
  hudToggle.checked = res.hudEnabled !== false;
  collapseToggle.checked = res.collapseGroup !== false;
  if (!domainsDirty) {
    blockedInput.value = (res.blockedDomains || []).join('\n');
  }
  portInput.value = String(res.port || 19222);

  dot.className = 'dot';
  if (res.paused) {
    dot.classList.add('paused');
    connText.textContent = `已暂停 · 127.0.0.1:${res.port}`;
  } else if (res.connected) {
    dot.classList.add('on');
    connText.textContent = `已连接 · 127.0.0.1:${res.port}`;
  } else {
    connText.textContent = `未连接 · 127.0.0.1:${res.port}`;
  }
}

scopeAllBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'update_settings', patch: { scopeMode: 'all_tabs' } });
  await refresh();
});

scopeAgyBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'update_settings', patch: { scopeMode: 'agy_only' } });
  await refresh();
});

hudToggle.addEventListener('change', async () => {
  await chrome.runtime.sendMessage({ type: 'update_settings', patch: { hudEnabled: hudToggle.checked } });
});

collapseToggle.addEventListener('change', async () => {
  await chrome.runtime.sendMessage({ type: 'update_settings', patch: { collapseGroup: collapseToggle.checked } });
});

saveDomainsBtn.addEventListener('click', async () => {
  const domains = blockedInput.value
    .split(/\r?\n|,/)
    .map((s) => s.trim())
    .filter(Boolean);
  await chrome.runtime.sendMessage({ type: 'update_settings', patch: { blockedDomains: domains } });
  domainsDirty = false;
  flashSaved(domainsSaved);
});

savePortBtn.addEventListener('click', async () => {
  const port = Number(portInput.value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    portSaved.textContent = '端口需在 1024–65535 之间';
    flashSaved(portSaved);
    return;
  }
  portSaved.textContent = '已更新';
  await chrome.runtime.sendMessage({ type: 'update_settings', patch: { port } });
  flashSaved(portSaved);
  setTimeout(refresh, 450);
});

reconnectBtn.addEventListener('click', async () => {
  connText.textContent = '连接中...';
  await chrome.runtime.sendMessage({ type: 'reconnect' });
  setTimeout(refresh, 450);
});

refresh();
