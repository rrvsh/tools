'use strict';
const form = document.querySelector('form');
const field = document.querySelector('#key');
const button = document.querySelector('button');
const statusLine = document.querySelector('[role=status]');
window.addEventListener('pagehide', () => { field.value = ''; });
form.onsubmit = async event => {
  event.preventDefault();
  if (button.disabled) return;
  button.disabled = true;
  const body = JSON.stringify({key:field.value.trim()});
  field.value = '';
  statusLine.textContent = 'Saving…';
  try {
    const response = await fetch('/setup', {
      method:'POST', headers:{'Content-Type':'application/json'}, body,
      redirect:'error', signal:AbortSignal.timeout(10000),
    });
    if (response.status === 201 || response.status === 409) {
      form.hidden = true;
      statusLine.textContent = (response.ok ? 'Key saved.' : 'A key is already configured. Nothing changed.') +
        ' Return to Wetware and tap the phone icon.';
      return;
    }
    statusLine.textContent = response.status === 400 ? 'Check the project key and try again.' : 'Could not save. Check your Tailscale connection.';
  } catch { statusLine.textContent = 'Could not confirm setup. Return to Wetware and check before retrying.'; }
  button.disabled = false;
};
button.disabled = false;
