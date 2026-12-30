const dot = document.getElementById('dot');
const statusSummary = document.getElementById('statusSummary');
const retryBtn = document.getElementById('retryBtn');
const pauseBtn = document.getElementById('pauseBtn');
const pickBtn = document.getElementById('pickBtn');
const closeTabsBtn = document.getElementById('closeTabsBtn');
const settingsBtn = document.getElementById('settingsBtn');
const verText = document.getElementById('verText');

async function refresh() {
  const res = await chrome.runtime.sendMessage({ type: 'popup_status' });
  if (!res || res.error) return;

  const count = Number(res.agyTabCount || 0);
  closeTabsBtn.textContent = `关闭 Pilot 标签页 (${count})`;
  closeTabsBtn.disabled = count === 0;
  verText.textContent = `v${chrome.runtime.getManifest().version}`;

  dot.className = 'dot';
  retryBtn.style.display = 'none';

  if (res.paused) {
    dot.classList.add('paused');
    statusSummary.textContent = '已暂停 · 人工接管中';
    pauseBtn.textContent = '恢复 AI 操控';
    pauseBtn.className = 'btn btn-pause-active';
  } else if (res.connected) {
    dot.classList.add('on');
    statusSummary.textContent = count > 0 ? `已连接 · ${count} 个托管标签` : '已连接 · 随时就绪';
    pauseBtn.textContent = '暂停 AI 操控';
    pauseBtn.className = 'btn btn-ghost';
  } else {
    statusSummary.textContent = '未连接到本地 MCP 服务';
    retryBtn.style.display = 'inline';
    pauseBtn.textContent = '暂停 AI 操控';
    pauseBtn.className = 'btn btn-ghost';
  }
}

pauseBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'toggle_pause' });
  await refresh();
});

pickBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'show_hud_active' });
  window.close();
});

retryBtn.addEventListener('click', async () => {
  statusSummary.textContent = '正在重连...';
  retryBtn.style.display = 'none';
  await chrome.runtime.sendMessage({ type: 'reconnect' });
  setTimeout(refresh, 450);
});

closeTabsBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'close_agy_tabs' });
  await refresh();
});

settingsBtn.addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

refresh();
setInterval(refresh, 2500);
