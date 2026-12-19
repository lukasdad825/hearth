const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mmss = ms => { const s = Math.max(0, Math.round(Math.abs(ms) / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
let pick = null;
async function render() {
  const { cfg, status, email, pass, passError } = await chrome.storage.local.get(['cfg', 'status', 'email', 'pass', 'passError']);
  document.getElementById('school').textContent = cfg?.school || 'Your school';
  const m = cfg?.mode;
  document.getElementById('state').textContent =
    m === 'off' ? `Hearth is off for ${cfg.offClass}.` :
    m === 'lock' ? 'Your screen is locked by your teacher.' :
    m === 'focus' ? `Class focus is on${cfg.focusClass ? ' for ' + cfg.focusClass : ''}. Only class sites are open.` :
    m === 'allowonly' ? 'Only approved sites are open.' :
    m === 'filter' ? `Web filter is on${cfg.policyName ? ' (' + cfg.policyName + ' policy)' : ''}${cfg.afterHours ? ', after-hours rules' : ''}.` : '';
  document.getElementById('status').textContent = [email, status].filter(Boolean).join(' · ');
  const el = document.getElementById('pass'), info = cfg?.passInfo;
  if (pass && pass.status === 'active') {
    const left = pass.startedAt + pass.minutes * 60e3 - Date.now();
    el.innerHTML = `<p style="margin:6px 0 0">${esc(pass.dest)}</p><div class="big ${left < 0 ? 'over' : ''}">${left < 0 ? '+' : ''}${mmss(left)}</div><button class="btn pri" id="back">I’m back</button>`;
    document.getElementById('back').onclick = () => chrome.runtime.sendMessage({ type: 'passBack' });
  } else if (pass && pass.status === 'pending') {
    el.innerHTML = `<p>Waiting: <b>${esc(pass.dest)}</b>. ${esc(pass.note || 'Your teacher needs to approve it.')}</p><button class="btn" id="back">Cancel request</button>`;
    document.getElementById('back').onclick = () => chrome.runtime.sendMessage({ type: 'passBack' });
  } else if (info && info.destinations?.length) {
    const denied = pass && pass.status === 'denied' && Date.now() - pass.requestedAt < 10 * 60e3;
    el.innerHTML = `${denied ? `<p class="err">Last request not approved${pass.note ? ': ' + esc(pass.note) : ''}.</p>` : ''}${passError ? `<p class="err">${esc(passError)}</p>` : ''}
      <div class="dests">${info.destinations.map(d => `<button class="dest ${pick === d.name ? 'sel' : ''}" data-d="${esc(d.name)}">${esc(d.name)}<small>${d.minutes} min</small></button>`).join('')}</div>
      ${info.classes.length > 1 ? `<select id="cls">${info.classes.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select>` : ''}
      <button class="btn pri" id="go" ${pick ? '' : 'disabled'}>Ask for a pass</button>`;
    el.querySelectorAll('[data-d]').forEach(b => b.onclick = () => { pick = b.dataset.d; render(); });
    document.getElementById('go').onclick = () => chrome.runtime.sendMessage({ type: 'passRequest', dest: pick, classId: document.getElementById('cls')?.value || info.classes[0]?.id });
  } else el.innerHTML = '<p class="muted">Not available yet.</p>';
}
render();
chrome.storage.onChanged.addListener(render);
setInterval(render, 1000);
