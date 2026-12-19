(async () => {
  const m = await chrome.storage.managed.get(['serverUrl']).catch(() => ({}));
  const l = await chrome.storage.local.get(['serverUrl', 'enrollCode', 'status']);
  const f = document.getElementById('f');
  if (m.serverUrl) { document.getElementById('managed').hidden = false; f.hidden = true; }
  f.serverUrl.value = l.serverUrl || ''; f.enrollCode.value = l.enrollCode || '';
  document.getElementById('status').textContent = l.status || '';
  f.onsubmit = async e => {
    e.preventDefault();
    await chrome.storage.local.set({ serverUrl: f.serverUrl.value.trim().replace(/\/+$/, ''), enrollCode: f.enrollCode.value.trim().toUpperCase() });
    chrome.runtime.sendMessage({ type: 'reconnect' });
    document.getElementById('status').textContent = 'Connecting…';
    setTimeout(async () => { document.getElementById('status').textContent = (await chrome.storage.local.get('status')).status || ''; }, 2500);
  };
})();
