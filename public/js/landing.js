import { hydrateIcons } from './icons.js';

hydrateIcons();

const startButtons = document.querySelectorAll('.js-start-room');
const joinForm = document.getElementById('join-form');
const codeInput = document.getElementById('room-code');
const joinError = document.getElementById('join-error');

function roomUrl(code) {
  const url = new URL('room.html', window.location.href);
  url.searchParams.set('room', code);
  return url.href;
}

function setJoinError(message) {
  joinError.textContent = message;
  if (message) {
    codeInput.setAttribute('aria-invalid', 'true');
    codeInput.classList.add('is-invalid');
  } else {
    codeInput.removeAttribute('aria-invalid');
    codeInput.classList.remove('is-invalid');
  }
}

function setButtonLoading(button, loading, loadingLabel) {
  if (loading) {
    if (button.dataset.loading === 'true') return;
    button.dataset.loading = 'true';
    button.dataset.originalHtml = button.innerHTML;
    button.disabled = true;
    button.innerHTML = `<span class="spinner" aria-hidden="true"></span><span class="btn-label">${loadingLabel}</span>`;
  } else {
    button.dataset.loading = 'false';
    button.disabled = false;
    if (button.dataset.originalHtml) {
      button.innerHTML = button.dataset.originalHtml;
      delete button.dataset.originalHtml;
    }
  }
}

async function startRoom(button) {
  if (button.dataset.loading === 'true') return;
  setButtonLoading(button, true, 'Opening room…');

  try {
    const response = await fetch('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    });
    if (!response.ok) throw new Error('Room request failed.');
    const data = await response.json();
    if (!data.code) throw new Error('No room code in the response.');
    try {
      window.sessionStorage.setItem(
        `jamcast.host.${data.code}`,
        String(data.hostKey || '')
      );
    } catch (error) {
      // Private browsing can block storage. The room still works without host controls.
    }
    window.location.href = roomUrl(data.code);
  } catch (error) {
    setButtonLoading(button, false);
    setJoinError('Could not open a room. The free server may be waking up. Wait about a minute and try again.');
  }
}

startButtons.forEach((button) => {
  button.addEventListener('click', () => startRoom(button));
});

codeInput.addEventListener('input', () => {
  codeInput.value = codeInput.value
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6);
  setJoinError('');
});

joinForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const code = codeInput.value.trim().toUpperCase();
  const submitButton = joinForm.querySelector('button[type="submit"]');

  if (code.length !== 6) {
    setJoinError('Enter the six-character room code.');
    codeInput.focus();
    return;
  }

  setJoinError('');
  setButtonLoading(submitButton, true, 'Checking…');

  try {
    const response = await fetch(`/api/rooms/${encodeURIComponent(code)}`);
    if (!response.ok) throw new Error('Room check failed.');
    const data = await response.json();
    if (!data.exists) {
      setJoinError('No room uses that code. Check it with your bandmate.');
      codeInput.focus();
      codeInput.select();
      return;
    }
    window.location.href = roomUrl(code);
  } catch (error) {
    setJoinError('Could not check the room right now. The free server may be waking up. Wait about a minute and try again.');
  } finally {
    setButtonLoading(submitButton, false);
  }
});

