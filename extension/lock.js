function show(cfg) {
  const l = cfg && cfg.lock;
  document.getElementById('msg').textContent = (l && l.msg) || 'Screen locked';
  document.getElementById('by').textContent = l ? `Locked by ${l.by || 'your teacher'}${l.cls ? ' · ' + l.cls : ''}` : '';

}
chrome.storage.local.get('cfg').then(r => show(r.cfg));
chrome.storage.onChanged.addListener(ch => { if (ch.cfg) show(ch.cfg.newValue); });
