const url = decodeURIComponent(location.hash.slice(1));
let host = ''; try { host = new URL(url).hostname.replace(/^www\./, ''); } catch {}
document.getElementById('site').textContent = host || url;
chrome.runtime.sendMessage({ type: 'blockedHit', url }, r => {
  if (!r) return;
  const why = r.reason === 'Class focus'
    ? `Your class${r.focusClass ? ' (' + r.focusClass + ')' : ''} is in focus mode, so only class sites are open right now.`
    : `Category: ${r.reason}.${r.policy ? ' Blocked by your school’s ' + r.policy + ' policy.' : ''}`;
  document.getElementById('why').textContent = why;
  if (['Adult', 'Gambling', 'Proxy'].includes(r.reason)) document.getElementById('ask').innerHTML = '<button class="btn" id="back">Go back</button>';
  bindBack();
});
function bindBack() { document.getElementById('back').onclick = () => history.length > 2 ? history.go(-2) : location.replace('about:blank'); }
bindBack();
document.getElementById('req').onclick = () => {
  chrome.runtime.sendMessage({ type: 'request', url, reason: document.getElementById('reason').value }, r => {
    document.getElementById('ask').hidden = true;
    const d = document.getElementById('done'); d.hidden = false;
    if (!r?.ok) d.textContent = 'Couldn’t reach the school server. Try again in a minute.';
  });
};
