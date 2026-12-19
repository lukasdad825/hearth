chrome.storage.local.get(['cfg', 'status', 'email']).then(({ cfg, status, email }) => {
  document.getElementById('school').textContent = cfg?.school || 'Your school';
  const m = cfg?.mode;
  document.getElementById('state').textContent =
    m === 'off' ? `Filtering is paused for ${cfg.offClass}.` :
    m === 'lock' ? 'Your screen is locked by your teacher.' :
    m === 'focus' ? `Class focus is on${cfg.focusClass ? ' for ' + cfg.focusClass : ''}. Only class sites are open.` :
    m === 'filter' ? `Web filter is on${cfg.policyName ? ' (' + cfg.policyName + ' policy)' : ''}.` : '';
  document.getElementById('status').textContent = [email, status].filter(Boolean).join(' · ');
});
