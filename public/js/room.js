import { hydrateIcons, icon } from './icons.js';
import { RoomClient, ROOM_CODE_RE, fetchIceConfig, fetchIceServers } from './rtc.js';
import { colorForName, initialsFor, hexToRgba } from './ui.js';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

// Music-first audio: keep the browser's speech filters out of the signal.
const AUDIO_CONSTRAINTS = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
  channelCount: { ideal: 2 },
  sampleRate: { ideal: 48000 },
};

const VIDEO_CONSTRAINTS = {
  width: { ideal: 1280 },
  height: { ideal: 720 },
  frameRate: { ideal: 30, max: 30 },
  facingMode: { ideal: 'user' },
};

const STORAGE_NAME = 'jamcast.name';
const STORAGE_INSTRUMENT = 'jamcast.instrument';

const $ = (id) => document.getElementById(id);

const els = {
  headerCode: $('header-code'),
  headerCodeText: $('header-code-text'),
  statusPill: $('status-pill'),
  statusText: $('status-text'),
  copyInviteBtn: $('copy-invite-btn'),
  leaveBtn: $('leave-btn'),

  grid: $('room-grid'),
  performerCount: $('performer-count'),
  performerBadge: $('performer-badge'),
  performerList: $('performer-list'),
  viewerCount: $('viewer-count'),

  micBtn: $('mic-btn'),
  micLabel: $('mic-label'),
  camBtn: $('cam-btn'),
  camLabel: $('cam-label'),
  settingsBtn: $('settings-btn'),
  settingsPopover: $('settings-popover'),
  settingsClose: $('settings-close'),
  cameraSelect: $('camera-select'),
  micSelect: $('mic-select'),
  instrumentSelect: $('instrument-select'),
  micGainInput: $('mic-gain-input'),
  micGainValue: $('mic-gain-value'),

  checkModeBadge: $('check-mode-badge'),
  checkPreview: $('check-preview'),
  checkPreviewWrap: $('check-preview-wrap'),
  checkPlaceholderIcon: $('check-placeholder-icon'),
  checkPlaceholderText: $('check-placeholder-text'),
  checkPreviewTag: $('check-preview-tag'),
  checkDeviceStatus: $('check-device-status'),
  checkStartBtn: $('check-start-btn'),
  micMeter: $('mic-meter'),
  micMeterFill: $('mic-meter-fill'),
  checkMicStatus: $('check-mic-status'),
  speakerTestBtn: $('speaker-test-btn'),
  checkSpeakerNote: $('check-speaker-note'),
  checkConnectionBtn: $('check-connection-btn'),
  checkServerRow: $('check-server-row'),
  checkServerStatus: $('check-server-status'),
  checkRelayRow: $('check-relay-row'),
  checkRelayStatus: $('check-relay-status'),
  checkConnectionNote: $('check-connection-note'),

  stageUrl: $('stage-url'),
  copyStageBtn: $('copy-stage-btn'),
  previewStageBtn: $('preview-stage-btn'),
  localWarning: $('local-warning'),

  lobby: $('lobby'),
  lobbyCard: $('lobby-card'),
  lobbyCode: $('lobby-code'),
  lobbyContent: $('lobby-content'),
  joinForm: $('join-room-form'),
  nameInput: $('name-input'),
  instrumentInput: $('instrument-input'),
  modeInput: $('mode-input'),
  joinBtn: $('join-btn'),
  lobbyError: $('lobby-error'),
  passcodeInput: $('passcode-input'),

  hostCard: $('host-card'),
  hostLockState: $('host-lock-state'),
  hostPasscode: $('host-passcode'),
  hostLockBtn: $('host-lock-btn'),
  hostUnlockBtn: $('host-unlock-btn'),

  toast: $('toast'),
};

const roomId = (new URLSearchParams(window.location.search).get('room') || '')
  .trim()
  .toUpperCase();

const state = {
  roomId,
  roomReady: false,
  client: null,
  localStream: null,
  joined: false,
  joining: false,
  leaving: false,
  pendingJoin: null,
  tileEls: new Map(),
  toastTimer: null,
  settingsOpen: false,
  switchingDevice: false,
  inviteUrl: '',
  stageUrl: '',
  hostKey: '',
  roomPasscode: '',
  peerVolumes: new Map(),
  micAudio: null,
  micGain: 1,
  preview: {
    runId: 0,
    active: false,
    starting: false,
    stream: null,
    cameraFallback: false,
    audioContext: null,
    analyser: null,
    meterFrame: null,
  },
  connectionRunId: 0,
};

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

function toast(message, tone = 'info') {
  els.toast.textContent = message;
  els.toast.dataset.tone = tone;
  els.toast.classList.add('is-visible');
  window.clearTimeout(state.toastTimer);
  state.toastTimer = window.setTimeout(
    () => els.toast.classList.remove('is-visible'),
    tone === 'error' ? 4200 : 3000
  );
}

async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (error) {
    // Fall back to the selection method below.
  }

  try {
    const helper = document.createElement('textarea');
    helper.value = text;
    helper.setAttribute('readonly', '');
    helper.style.position = 'fixed';
    helper.style.top = '-1000px';
    helper.style.opacity = '0';
    document.body.appendChild(helper);
    helper.select();
    const ok = document.execCommand('copy');
    helper.remove();
    return ok;
  } catch (error) {
    return false;
  }
}

function flashCopied(button) {
  if (!button || button.dataset.originalHtml) return;
  button.dataset.originalHtml = button.innerHTML;
  if (button === els.headerCode) {
    button.innerHTML = `${icon('check')}<span>Copied</span>`;
  } else {
    button.innerHTML = `${icon('check')}<span class="btn-label">Copied</span>`;
  }
  window.setTimeout(() => {
    if (button.dataset.originalHtml) {
      button.innerHTML = button.dataset.originalHtml;
      delete button.dataset.originalHtml;
    }
  }, 1600);
}

async function copyWithFeedback(button, text, message) {
  const ok = await copyText(text);
  if (!ok) {
    toast('Could not copy. Select the link and copy it by hand.', 'error');
    return;
  }
  toast(message);
  flashCopied(button);
}

function currentProfile() {
  return state.client ? state.client.profile : null;
}

function setStatus(nextState) {
  const labels = {
    connecting: 'Connecting…',
    connected: 'In room',
    reconnecting: 'Reconnecting…',
    error: 'Offline',
  };
  els.statusPill.dataset.state = nextState;
  els.statusText.textContent = labels[nextState] || 'Not joined';
}

function updateEnvironmentNotice() {
  if (LOCAL_HOSTS.has(window.location.hostname) && window.isSecureContext) {
    els.localWarning.hidden = false;
  } else {
    els.localWarning.hidden = true;
  }
}

function readHostKey(roomCode) {
  try {
    return window.sessionStorage.getItem(`jamcast.host.${roomCode}`) || '';
  } catch (error) {
    return '';
  }
}

function updateStageUrl() {
  const url = new URL('stage.html', window.location.href);
  url.searchParams.set('room', state.roomId);
  if (state.roomPasscode) url.searchParams.set('pass', state.roomPasscode);
  state.stageUrl = url.href;
  els.stageUrl.value = state.stageUrl;
}

/* -------------------------------------------------------------------------- */
/* Lobby                                                                      */
/* -------------------------------------------------------------------------- */

function setLobbyError(message) {
  els.lobbyError.textContent = message || '';
}

function setJoinBusy(busy, mode = els.modeInput.value) {
  state.joining = busy;
  els.joinBtn.disabled = busy;
  els.nameInput.disabled = busy;
  els.passcodeInput.disabled = busy;
  els.instrumentInput.disabled = busy;
  els.modeInput.disabled = busy;
  els.checkStartBtn.disabled =
    busy || !state.roomReady || state.preview.starting;

  const iconSlot = els.joinBtn.querySelector('.btn-icon');
  const label = els.joinBtn.querySelector('.btn-label');

  if (busy) {
    iconSlot.innerHTML = '<span class="spinner" aria-hidden="true"></span>';
    label.textContent =
      mode === 'audio' ? 'Opening your mic…' : 'Opening camera & mic…';
  } else {
    iconSlot.innerHTML = icon(mode === 'audio' ? 'mic' : 'video');
    label.textContent =
      mode === 'audio' ? 'Join audio only' : 'Join with camera & mic';
  }
}

function showLobbyMessage(title, text, { retry = false } = {}) {
  if (els.lobbyContent) els.lobbyContent.remove();
  els.lobbyCard.classList.add('is-message');

  const wrap = document.createElement('div');
  wrap.className = 'lobby-message';

  const iconWrap = document.createElement('div');
  iconWrap.className = 'lobby-message-icon';
  iconWrap.innerHTML = icon('info');

  const heading = document.createElement('h1');
  heading.textContent = title;

  const paragraph = document.createElement('p');
  paragraph.className = 'lobby-lead';
  paragraph.textContent = text;

  const actions = document.createElement('div');
  actions.className = 'lobby-message-actions';
  if (retry) {
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'btn btn-outline';
    retryBtn.textContent = 'Try again';
    retryBtn.addEventListener('click', () => window.location.reload());
    actions.append(retryBtn);
  }

  const link = document.createElement('a');
  link.className = 'btn btn-primary';
  link.href = './';
  link.innerHTML = `${icon('arrowRight')}<span>Back to home</span>`;
  actions.append(link);

  wrap.append(iconWrap, heading, paragraph, actions);
  els.lobbyCard.append(wrap);
}

function hideLobby() {
  els.lobby.hidden = true;
}

function loadStoredPreferences() {
  let name = '';
  let instrument = 'Vocals';
  try {
    name = window.localStorage.getItem(STORAGE_NAME) || '';
    const storedInstrument = window.localStorage.getItem(STORAGE_INSTRUMENT);
    if (
      storedInstrument &&
      Array.from(els.instrumentInput.options).some(
        (option) => option.value === storedInstrument
      )
    ) {
      instrument = storedInstrument;
    }
  } catch (error) {
    // Private browsing can block localStorage. Defaults are fine.
  }
  els.nameInput.value = name.slice(0, 24);
  els.instrumentInput.value = instrument;
}

function saveStoredPreferences(name, instrument) {
  try {
    window.localStorage.setItem(STORAGE_NAME, name);
    window.localStorage.setItem(STORAGE_INSTRUMENT, instrument);
  } catch (error) {
    // Ignore storage failures.
  }
}

function mediaErrorMessage(error, mode) {
  const name = error && error.name;
  const audioOnly = mode === 'audio';

  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return audioOnly
      ? 'Microphone access was blocked. Allow it in your browser settings, then try again.'
      : 'Camera or mic access was blocked. Allow it in your browser settings, then try again.';
  }
  if (name === 'NotFoundError') {
    return audioOnly
      ? 'No microphone was found. Plug one in and try again.'
      : 'No camera or microphone was found. Plug one in, or choose “Audio only”.';
  }
  if (name === 'NotReadableError' || name === 'AbortError') {
    return 'Your mic or camera is busy in another app. Close that app and try again.';
  }
  if (name === 'OverconstrainedError') {
    return 'This device does not support the requested settings. Try “Audio only” or choose another device.';
  }
  return 'Could not start your mic and camera. Check your browser settings and try again.';
}

function instrumentErrorMessage(error) {
  const name = error && error.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Instrument input access was blocked. Allow audio input in your browser settings, then try again.';
  }
  if (name === 'NotFoundError') {
    return 'No instrument input was found. Plug it in and try again.';
  }
  if (name === 'NotReadableError' || name === 'AbortError') {
    return 'Your instrument input is busy in another app. Close that app and try again.';
  }
  if (name === 'OverconstrainedError') {
    return 'This instrument input does not support the requested settings. Choose another input.';
  }
  return 'Could not start your instrument input. Choose another input and try again.';
}

function audioConstraints(deviceId) {
  return {
    ...AUDIO_CONSTRAINTS,
    ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
  };
}

function videoConstraints(deviceId) {
  if (deviceId) {
    return {
      width: VIDEO_CONSTRAINTS.width,
      height: VIDEO_CONSTRAINTS.height,
      frameRate: VIDEO_CONSTRAINTS.frameRate,
      deviceId: { exact: deviceId },
    };
  }
  return { ...VIDEO_CONSTRAINTS };
}

async function acquireMedia(mode) {
  if (mode === 'audio') {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints(),
      video: false,
    });
    return { stream, cameraFallback: false };
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints(),
      video: videoConstraints(),
    });
    return { stream, cameraFallback: false };
  } catch (error) {
    // A missing or busy camera should not stop a musician from joining.
    const cameraProblem = [
      'NotFoundError',
      'NotReadableError',
      'OverconstrainedError',
      'AbortError',
    ].includes(error && error.name);

    if (!cameraProblem) throw error;

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: audioConstraints(),
      video: false,
    });
    return { stream, cameraFallback: true };
  }
}

function stopLocalStream() {
  teardownMicGain();
  if (!state.localStream) return;
  state.localStream.getTracks().forEach((track) => track.stop());
  state.localStream = null;
}

function cleanupClientAndMedia() {
  if (state.client) {
    try {
      state.client.leave();
    } catch (error) {
      // Nothing to clean up.
    }
    state.client = null;
  }
  stopLocalStream();
  state.tileEls.forEach((tile) => {
    tile.video.srcObject = null;
  });
  state.tileEls.clear();
  state.peerVolumes.clear();
  els.grid.replaceChildren();
  els.hostCard.hidden = true;
  state.joined = false;
}

function watchTrack(track) {
  if (!track) return;
  track.addEventListener('ended', () => handleTrackEnded(track));
}

function watchTracks(stream) {
  if (!stream) return;
  stream.getTracks().forEach(watchTrack);
}

async function handleJoinSubmit(event) {
  event.preventDefault();
  if (state.joining || state.joined) return;

  if (!state.roomReady) {
    setLobbyError('This room is not ready yet. Go back home and try again.');
    return;
  }

  const name = els.nameInput.value.replace(/\s+/g, ' ').trim().slice(0, 24);
  const instrument = els.instrumentInput.value;
  const mode = els.modeInput.value;
  const passcode = els.passcodeInput.value.trim();

  if (!name) {
    setLobbyError('Add your name so your band knows who is playing.');
    els.nameInput.focus();
    return;
  }

  setLobbyError('');
  const reusedPreview = takeCheckPreviewForJoin(mode);
  if (!reusedPreview) stopCheckPreview();
  setJoinBusy(true, mode);

  let stream;
  let cameraFallback = false;
  if (reusedPreview) {
    stream = reusedPreview.stream;
    cameraFallback = reusedPreview.cameraFallback;
  } else {
    try {
      ({ stream, cameraFallback } = await acquireMedia(mode));
    } catch (error) {
      setJoinBusy(false);
      setLobbyError(mediaErrorMessage(error, mode));
      return;
    }
  }

  saveStoredPreferences(name, instrument);
  state.localStream = stream;
  for (const track of stream.getTracks()) {
    track.jamcastRole = track.kind === 'video' ? 'video' : 'mic';
  }
  watchTracks(stream);

  const audioTrack = liveTrack('mic');
  const videoTrack = liveTrack('video');

  const profile = {
    name,
    instrument,
    role: 'musician',
    color: colorForName(name),
    micMuted: !audioTrack || !audioTrack.enabled,
    camOff: !videoTrack || !videoTrack.enabled,
  };

  const client = new RoomClient({
    roomId: state.roomId,
    profile,
    iceServers: await fetchIceServers(),
    passcode,
    hostKey: state.hostKey,
  });
  state.roomPasscode = passcode;
  state.client = client;
  client.setLocalStream(stream);
  attachClientEvents(client);

  try {
    await new Promise((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        if (state.pendingJoin) {
          state.pendingJoin = null;
          reject(new Error('The room did not answer. Check the server and try again.'));
        }
      }, 10000);

      state.pendingJoin = {
        resolve: () => {
          window.clearTimeout(timeout);
          resolve();
        },
        reject: (error) => {
          window.clearTimeout(timeout);
          reject(error);
        },
      };
      client.start();
    });
  } catch (error) {
    cleanupClientAndMedia();
    stopCheckPreview();
    setJoinBusy(false);
    const message = error.message || 'Could not join the room. Try again.';
    setLobbyError(message);
    if (/passcode/i.test(message)) els.passcodeInput.focus();
    return;
  }

  state.joining = false;
  setJoinBusy(false);
  hideLobby();

  if (cameraFallback) {
    toast('Camera not available. You joined with audio only.');
  } else {
    toast('You are in. Copy the invite link for your band.');
  }
}

/* -------------------------------------------------------------------------- */
/* Join check                                                                 */
/* -------------------------------------------------------------------------- */

function setCheckPlaceholder(iconName, text) {
  els.checkPlaceholderIcon.innerHTML = icon(iconName);
  els.checkPlaceholderText.textContent = text;
}

function setCheckDeviceStatus(message, tone = '') {
  els.checkDeviceStatus.textContent = message;
  els.checkDeviceStatus.dataset.tone = tone;
}

function setCheckStartState(kind) {
  const busy = kind === 'busy';
  const mode = els.modeInput.value;
  els.checkStartBtn.disabled =
    busy || !state.roomReady || state.joining || state.preview.starting;

  const iconSlot = els.checkStartBtn.querySelector('.btn-icon');
  const label = els.checkStartBtn.querySelector('.btn-label');
  if (busy) {
    iconSlot.innerHTML = '<span class="spinner" aria-hidden="true"></span>';
  } else {
    iconSlot.innerHTML = icon(mode === 'audio' ? 'mic' : 'video');
  }

  if (kind === 'busy') label.textContent = 'Starting…';
  else if (kind === 'active') label.textContent = 'Restart check';
  else if (kind === 'error') label.textContent = 'Try again';
  else {
    label.textContent =
      mode === 'audio' ? 'Start audio check' : 'Start camera & mic check';
  }
}

function updateCheckModeUi() {
  const audioOnly = els.modeInput.value === 'audio';
  els.checkModeBadge.textContent = audioOnly ? 'Audio only' : 'Camera + mic';
  if (state.preview.active || state.preview.starting) return;

  setCheckStartState('idle');
  setCheckPlaceholder(
    audioOnly ? 'mic' : 'video',
    audioOnly ? 'Audio check is off' : 'Camera preview is off'
  );
  els.checkPreviewWrap.dataset.state = 'idle';
  els.checkPreviewTag.hidden = true;
  els.checkMicStatus.textContent = 'Not started';
  els.checkMicStatus.dataset.tone = '';
  setCheckDeviceStatus(
    audioOnly
      ? 'Start the check to test your microphone and speakers.'
      : 'Start the check to test your camera, mic, and speakers.'
  );
}

function stopMicMeter() {
  const preview = state.preview;
  if (preview.meterFrame) window.cancelAnimationFrame(preview.meterFrame);
  preview.meterFrame = null;
  preview.analyser = null;
  if (preview.audioContext) {
    const context = preview.audioContext;
    preview.audioContext = null;
    context.close().catch(() => {});
  }
  els.micMeterFill.style.transform = 'scaleX(0)';
  els.micMeter.setAttribute('aria-valuenow', '0');
}

function startMicMeter(stream) {
  stopMicMeter();
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass || !stream.getAudioTracks().length) {
    els.checkMicStatus.textContent = 'Mic level not available';
    els.checkMicStatus.dataset.tone = '';
    return;
  }

  const runId = state.preview.runId;
  let context;
  let analyser;
  try {
    context = new AudioContextClass();
    const source = context.createMediaStreamSource(stream);
    analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.75;
    const silent = context.createGain();
    silent.gain.value = 0;
    source.connect(analyser);
    analyser.connect(silent);
    silent.connect(context.destination);
    context.resume().catch(() => {});
  } catch (error) {
    if (context) context.close().catch(() => {});
    els.checkMicStatus.textContent = 'Mic level not available';
    els.checkMicStatus.dataset.tone = '';
    return;
  }

  state.preview.audioContext = context;
  state.preview.analyser = analyser;
  els.checkMicStatus.textContent = 'Listening…';
  els.checkMicStatus.dataset.tone = 'ok';

  const samples = new Float32Array(analyser.fftSize);
  let lastPercent = -1;
  let heardSound = false;

  const draw = () => {
    if (state.preview.runId !== runId || !state.preview.active) return;
    if (context.state === 'suspended') context.resume().catch(() => {});
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
    const rms = Math.sqrt(sum / samples.length);
    const db = rms > 0.00001 ? 20 * Math.log10(rms) : -100;
    const percent = Math.round(Math.min(100, Math.max(0, ((db + 60) / 50) * 100)));
    els.micMeterFill.style.transform = `scaleX(${percent / 100})`;
    if (percent !== lastPercent) {
      lastPercent = percent;
      els.micMeter.setAttribute('aria-valuenow', String(percent));
    }
    if (!heardSound && percent >= 35) {
      heardSound = true;
      els.checkMicStatus.textContent = 'Mic is picking up sound.';
    }
    state.preview.meterFrame = window.requestAnimationFrame(draw);
  };
  draw();
}

function stopCheckPreview({ resetUi = true } = {}) {
  const preview = state.preview;
  preview.runId += 1;
  preview.active = false;
  preview.starting = false;
  preview.cameraFallback = false;
  stopMicMeter();
  if (preview.stream) {
    preview.stream.getTracks().forEach((track) => track.stop());
    preview.stream = null;
  }
  els.checkPreview.srcObject = null;
  els.checkPreviewTag.hidden = true;
  if (resetUi) updateCheckModeUi();
}

function takeCheckPreviewForJoin(mode) {
  const preview = state.preview;
  if (!preview.active || !preview.stream) return null;

  const stream = preview.stream;
  const cameraFallback = preview.cameraFallback;
  const hasLiveAudio = stream
    .getAudioTracks()
    .some((track) => track.readyState === 'live');
  if (!hasLiveAudio) {
    stopCheckPreview();
    return null;
  }

  if (mode === 'audio') {
    for (const track of stream.getVideoTracks()) {
      stream.removeTrack(track);
      track.stop();
    }
  } else {
    const hasLiveVideo = stream
      .getVideoTracks()
      .some((track) => track.readyState === 'live');
    if (!hasLiveVideo && !cameraFallback) {
      stopCheckPreview();
      return null;
    }
  }

  preview.runId += 1;
  preview.active = false;
  preview.starting = false;
  preview.stream = null;
  preview.cameraFallback = false;
  stopMicMeter();
  els.checkPreview.srcObject = null;
  els.checkPreviewTag.hidden = true;
  return { stream, cameraFallback };
}

async function startCheckPreview({ restart = false } = {}) {
  if (!state.roomReady || state.joining) return;
  if (state.preview.starting && !restart) return;

  const mode = els.modeInput.value;
  stopCheckPreview({ resetUi: false });
  const preview = state.preview;
  const runId = preview.runId;
  preview.starting = true;
  preview.active = false;
  els.checkPreviewWrap.dataset.state = 'starting';
  setCheckPlaceholder(
    mode === 'audio' ? 'mic' : 'video',
    mode === 'audio' ? 'Starting audio check…' : 'Starting camera…'
  );
  setCheckDeviceStatus(
    mode === 'audio' ? 'Opening your mic…' : 'Opening your camera and mic…'
  );
  setCheckStartState('busy');

  let stream;
  let cameraFallback = false;
  try {
    ({ stream, cameraFallback } = await acquireMedia(mode));
  } catch (error) {
    if (preview.runId !== runId) return;
    preview.starting = false;
    preview.active = false;
    els.checkPreviewWrap.dataset.state = 'idle';
    setCheckStartState('error');
    setCheckDeviceStatus(mediaErrorMessage(error, mode), 'error');
    setCheckPlaceholder(
      mode === 'audio' ? 'micOff' : 'videoOff',
      mode === 'audio' ? 'Microphone check could not start' : 'Camera check could not start'
    );
    els.checkMicStatus.textContent = 'Not available';
    els.checkMicStatus.dataset.tone = 'error';
    return;
  }

  if (preview.runId !== runId) {
    stream.getTracks().forEach((track) => track.stop());
    return;
  }

  preview.starting = false;
  preview.active = true;
  preview.stream = stream;
  preview.cameraFallback = cameraFallback;

  const hasVideo = stream
    .getVideoTracks()
    .some((track) => track.readyState === 'live');
  if (hasVideo) {
    els.checkPreview.srcObject = stream;
    const playPromise = els.checkPreview.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch(() => {});
    }
    els.checkPreviewWrap.dataset.state = 'live';
    els.checkPreviewTag.hidden = false;
    setCheckDeviceStatus('Camera and mic are on. This preview stays on this computer.');
  } else {
    els.checkPreview.srcObject = null;
    els.checkPreviewWrap.dataset.state = 'audio';
    els.checkPreviewTag.hidden = true;
    if (mode === 'full' && cameraFallback) {
      setCheckPlaceholder('videoOff', 'Camera not available — audio only');
      setCheckDeviceStatus('Camera not available. The check uses audio only.', 'warn');
    } else {
      setCheckPlaceholder('mic', 'Audio-only check');
      setCheckDeviceStatus('Audio-only check. Your microphone is on for this test.');
    }
  }

  setCheckStartState('active');
  startMicMeter(stream);
}

function playTestTone() {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) {
    els.checkSpeakerNote.textContent = 'This browser cannot play the test sound.';
    els.checkSpeakerNote.dataset.tone = 'error';
    return;
  }

  let context = state.preview.audioContext;
  let mine = false;
  try {
    if (!context) {
      context = new AudioContextClass();
      mine = true;
    }
    context.resume().catch(() => {});
    const start = context.currentTime + 0.03;
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(523.25, start);
    oscillator.frequency.setValueAtTime(783.99, start + 0.2);
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.linearRampToValueAtTime(0.16, start + 0.03);
    gain.gain.setValueAtTime(0.16, start + 0.2);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.55);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start(start);
    oscillator.stop(start + 0.58);
    oscillator.onended = () => {
      oscillator.disconnect();
      gain.disconnect();
      if (mine) context.close().catch(() => {});
    };
    els.checkSpeakerNote.textContent =
      'Test sound played. Turn up your volume if you did not hear it.';
    els.checkSpeakerNote.dataset.tone = 'ok';
  } catch (error) {
    if (mine && context) context.close().catch(() => {});
    els.checkSpeakerNote.textContent =
      'Could not play the test sound. Check your browser audio settings.';
    els.checkSpeakerNote.dataset.tone = 'error';
  }
}

function setConnectionRow(row, statusEl, tone, text) {
  row.dataset.tone = tone;
  statusEl.textContent = text;
}

function checkSignalingServer(timeoutMs = 5000) {
  return new Promise((resolve) => {
    if (typeof window.io !== 'function') {
      resolve(false);
      return;
    }
    let socket = null;
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      try {
        if (socket) socket.disconnect();
      } catch (error) {
        // Nothing to clean up.
      }
      resolve(ok);
    };
    const timer = window.setTimeout(() => finish(false), timeoutMs + 500);
    try {
      socket = window.io({
        autoConnect: false,
        reconnection: false,
        timeout: timeoutMs,
        transports: ['websocket'],
      });
    } catch (error) {
      finish(false);
      return;
    }
    socket.on('connect', () => finish(true));
    socket.on('connect_error', () => finish(false));
    socket.connect();
  });
}

function checkIcePath(iceServers, relayOnly) {
  return new Promise((resolve) => {
    if (typeof window.RTCPeerConnection !== 'function') {
      resolve({ supported: false, relay: false, direct: false });
      return;
    }
    let pc = null;
    let settled = false;
    const candidates = [];
    const finish = (result) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      try {
        if (pc) pc.close();
      } catch (error) {
        // The connection may already be closed.
      }
      resolve(result);
    };
    const timer = window.setTimeout(() => {
      finish({
        supported: true,
        timedOut: true,
        relay: candidates.some((candidate) => candidate.type === 'relay'),
        direct: candidates.length > 0,
      });
    }, 7000);

    try {
      pc = new RTCPeerConnection({
        iceServers,
        iceTransportPolicy: relayOnly ? 'relay' : 'all',
      });
    } catch (error) {
      finish({ supported: true, failed: true, relay: false, direct: false });
      return;
    }

    pc.createDataChannel('jamcast-check');
    pc.onicecandidate = (event) => {
      const candidate = event.candidate;
      if (!candidate) {
        finish({
          supported: true,
          complete: true,
          relay: candidates.some((item) => item.type === 'relay'),
          direct: candidates.length > 0,
        });
        return;
      }
      candidates.push(candidate);
      if (relayOnly) {
        if (candidate.type === 'relay') {
          finish({ supported: true, relay: true, direct: true });
        }
      } else {
        finish({ supported: true, relay: candidate.type === 'relay', direct: true });
      }
    };
    pc.createOffer()
      .then((offer) => pc.setLocalDescription(offer))
      .catch(() => finish({ supported: true, failed: true, relay: false, direct: false }));
  });
}

async function runConnectionCheck() {
  const runId = ++state.connectionRunId;
  els.checkConnectionBtn.disabled = true;
  setConnectionRow(els.checkServerRow, els.checkServerStatus, 'pending', 'Checking…');
  setConnectionRow(els.checkRelayRow, els.checkRelayStatus, 'pending', 'Checking…');
  els.checkConnectionNote.textContent = 'Checking the server and media path…';
  els.checkConnectionNote.dataset.tone = '';

  const [serverOk, iceConfig] = await Promise.all([
    checkSignalingServer(),
    fetchIceConfig(),
  ]);
  if (runId !== state.connectionRunId) return;

  if (serverOk) {
    setConnectionRow(els.checkServerRow, els.checkServerStatus, 'ok', 'Reachable');
  } else {
    setConnectionRow(els.checkServerRow, els.checkServerStatus, 'error', 'Not reachable');
  }

  let checkOk = false;
  if (!iceConfig) {
    setConnectionRow(els.checkRelayRow, els.checkRelayStatus, 'error', 'Not checked');
    els.checkConnectionNote.textContent = serverOk
      ? 'Could not read the relay settings from the server. Try the check again.'
      : 'Could not reach the server. Check your internet connection and the JamCast address.';
    els.checkConnectionNote.dataset.tone = 'error';
  } else if (iceConfig.turnConfigured) {
    const result = await checkIcePath(iceConfig.iceServers, true);
    if (runId !== state.connectionRunId) return;
    if (!result.supported) {
      setConnectionRow(els.checkRelayRow, els.checkRelayStatus, 'error', 'Not available');
      els.checkConnectionNote.textContent =
        'This browser cannot make WebRTC connections. Use a current browser.';
      els.checkConnectionNote.dataset.tone = 'error';
    } else if (result.relay) {
      setConnectionRow(els.checkRelayRow, els.checkRelayStatus, 'ok', 'Relay ready');
      els.checkConnectionNote.textContent =
        'The relay can carry audio and video through strict networks.';
      els.checkConnectionNote.dataset.tone = 'ok';
      checkOk = true;
    } else {
      setConnectionRow(els.checkRelayRow, els.checkRelayStatus, 'error', 'Relay not answering');
      els.checkConnectionNote.textContent =
        'TURN is set up, but no relay answered. Check the TURN address, username, and password on the server.';
      els.checkConnectionNote.dataset.tone = 'error';
    }
  } else {
    const result = await checkIcePath(iceConfig.iceServers, false);
    if (runId !== state.connectionRunId) return;
    if (!result.supported) {
      setConnectionRow(els.checkRelayRow, els.checkRelayStatus, 'error', 'Not available');
      els.checkConnectionNote.textContent =
        'This browser cannot make WebRTC connections. Use a current browser.';
      els.checkConnectionNote.dataset.tone = 'error';
    } else if (result.direct) {
      setConnectionRow(els.checkRelayRow, els.checkRelayStatus, 'warn', 'Direct only');
      els.checkConnectionNote.textContent =
        'No relay is set up. Most home networks work, but strict networks may block audio and video.';
      els.checkConnectionNote.dataset.tone = 'warn';
      checkOk = true;
    } else {
      setConnectionRow(els.checkRelayRow, els.checkRelayStatus, 'error', 'Could not connect');
      els.checkConnectionNote.textContent =
        'The browser could not open a media path. Reload the page and try the check again.';
      els.checkConnectionNote.dataset.tone = 'error';
    }
  }

  if (!serverOk || !checkOk) els.checkConnectionNote.dataset.tone = 'error';
  els.checkConnectionBtn.disabled = false;
}

/* -------------------------------------------------------------------------- */
/* Client events                                                              */
/* -------------------------------------------------------------------------- */

function attachClientEvents(client) {
  client.addEventListener('joined', () => {
    const pending = state.pendingJoin;
    state.pendingJoin = null;
    const firstJoin = !state.joined;
    state.joined = true;
    state.roomPasscode = client.passcode || '';
    updateStageUrl();
    renderHostUi();

    setControlsEnabled(true);
    renderAll();

    if (pending) {
      pending.resolve();
    } else if (!firstJoin) {
      toast('Reconnected to the room.');
    }
  });

  client.addEventListener('change', () => {
    if (state.joined) renderAll();
  });

  client.addEventListener('status', (event) => {
    const detail = event.detail || {};
    if (detail.state) setStatus(detail.state);
  });

  client.addEventListener('access', (event) => {
    const detail = event.detail || {};
    state.roomPasscode = detail.passcode || '';
    updateStageUrl();
    renderHostUi();
  });

  client.addEventListener('moderated', (event) => {
    if (!state.joined || !event.detail || event.detail.action !== 'mute') return;
    for (const role of ['mic', 'instrument']) {
      const track = liveTrack(role);
      if (track) track.enabled = false;
    }
    syncProfileFromStream();
    toast('The host muted your microphone and instrument input.', 'error');
  });

  client.addEventListener('removed', (event) => {
    const detail = event.detail || {};
    endRoom(
      'You were removed from the room.',
      detail.message || 'The host removed this connection. Ask the host for a new invite if needed.'
    );
  });

  client.addEventListener('room-error', (event) => {
    const message = (event.detail && event.detail.message) || 'Room error.';
    if (state.pendingJoin) {
      const pending = state.pendingJoin;
      state.pendingJoin = null;
      pending.reject(new Error(message));
      return;
    }
    if (state.joined && /not found|closed/i.test(message)) {
      endRoom(
        'This room has ended.',
        'The server restarted or went to sleep, so this room closed. Go back home and start a new room, then share the new link.'
      );
      return;
    }
    toast(message, 'error');
  });
}

function endRoom(title, text) {
  cleanupClientAndMedia();
  setControlsEnabled(false);
  els.lobby.hidden = false;
  showLobbyMessage(title, text);
}

function setControlsEnabled(enabled) {
  els.micBtn.disabled = !enabled;
  els.camBtn.disabled = !enabled;
  els.settingsBtn.disabled = !enabled;
  if (!enabled) closeSettings();
}

/* -------------------------------------------------------------------------- */
/* Rendering                                                                  */
/* -------------------------------------------------------------------------- */

function collectMusicians() {
  const list = [];
  const profile = currentProfile();
  if (profile) {
    list.push({
      key: 'local',
      name: profile.name,
      instrument: profile.instrument,
      color: profile.color,
      micMuted: profile.micMuted,
      camOff: profile.camOff,
      stream: state.localStream,
      isLocal: true,
    });
  }

  if (state.client) {
    for (const peer of state.client.getPeers()) {
      if (peer.role !== 'musician') continue;
      list.push({
        key: peer.id,
        name: peer.name,
        instrument: peer.instrument,
        color: peer.color,
        micMuted: peer.micMuted,
        camOff: peer.camOff,
        stream: peer.stream,
        isLocal: false,
      });
    }
  }
  return list;
}

function createTile(key) {
  const root = document.createElement('article');
  root.className = 'tile';
  root.dataset.key = key;

  const video = document.createElement('video');
  video.className = 'tile-video';
  video.autoplay = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  if (key === 'local') video.muted = true;

  const fallback = document.createElement('div');
  fallback.className = 'tile-fallback';
  fallback.setAttribute('aria-hidden', 'true');

  const avatar = document.createElement('div');
  avatar.className = 'tile-avatar';

  const note = document.createElement('div');
  note.className = 'tile-placeholder-note';
  note.hidden = true;

  fallback.append(avatar, note);

  const caption = document.createElement('div');
  caption.className = 'tile-caption';

  const person = document.createElement('div');
  person.className = 'tile-person';

  const nameRow = document.createElement('div');
  nameRow.className = 'tile-name';

  const nameText = document.createElement('span');
  nameText.className = 'tile-name-text';

  const youTag = document.createElement('span');
  youTag.className = 'you-tag';
  youTag.textContent = 'You';
  youTag.hidden = true;

  nameRow.append(nameText, youTag);

  const instrument = document.createElement('div');
  instrument.className = 'tile-instrument';

  person.append(nameRow, instrument);

  const meta = document.createElement('div');
  meta.className = 'tile-meta';

  const eq = document.createElement('span');
  eq.className = 'tile-eq';
  eq.setAttribute('aria-hidden', 'true');
  eq.innerHTML = '<i></i><i></i><i></i>';

  const badge = document.createElement('span');
  badge.className = 'tile-muted-badge';
  badge.innerHTML = icon('micOff');
  badge.hidden = true;

  meta.append(eq, badge);
  caption.append(person, meta);
  root.append(video, fallback, caption);

  return {
    root,
    video,
    avatar,
    note,
    nameText,
    youTag,
    instrument,
    badge,
  };
}

function updateTile(tile, entry) {
  const liveTracks = entry.stream
    ? entry.stream.getTracks().filter((track) => track.readyState === 'live')
    : [];
  const hasStream = liveTracks.length > 0;
  const hasVideoTrack = liveTracks.some((track) => track.kind === 'video');
  const showVideo = !entry.camOff && hasVideoTrack;
  const micLive = Boolean(!entry.micMuted && hasStream);

  tile.root.classList.toggle('tile--local', entry.isLocal);
  tile.root.classList.toggle('tile--no-video', !showVideo);
  tile.root.classList.toggle('tile--mic-on', micLive);
  tile.root.style.setProperty('--tile-color', entry.color);
  tile.root.style.setProperty('--tile-glow', hexToRgba(entry.color, 0.28));
  tile.root.setAttribute(
    'aria-label',
    `${entry.name}, ${entry.instrument}${entry.isLocal ? ', you' : ''}`
  );

  const nextStream = hasStream ? entry.stream : null;
  if (tile.video.srcObject !== nextStream) {
    tile.video.srcObject = nextStream;
    if (nextStream) {
      const playPromise = tile.video.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {});
      }
    }
  }

  if (!entry.isLocal) tile.video.volume = peerVolume(entry.key);

  tile.avatar.textContent = initialsFor(entry.name);
  tile.nameText.textContent = entry.name;
  tile.youTag.hidden = !entry.isLocal;
  tile.instrument.textContent = entry.instrument;
  tile.badge.hidden = !entry.micMuted;

  const waitingForVideo = !entry.camOff && !showVideo;
  tile.note.hidden = !(waitingForVideo || (entry.isLocal && entry.camOff));
  if (waitingForVideo) {
    tile.note.textContent = 'Connecting video…';
  } else if (entry.isLocal && entry.camOff) {
    tile.note.textContent = 'Camera off';
  }
}

function peerVolume(peerId) {
  const value = state.peerVolumes.get(peerId);
  return typeof value === 'number' ? value : 1;
}

function applyPeerVolumes() {
  for (const [key, tile] of state.tileEls.entries()) {
    if (key === 'local') continue;
    tile.video.volume = peerVolume(key);
  }
}

function setPeerVolume(peerId, volume) {
  const next = Math.min(1, Math.max(0, Number(volume) || 0));
  state.peerVolumes.set(peerId, next);
  applyPeerVolumes();
}

function renderGrid() {
  const entries = collectMusicians();
  const desired = new Set(entries.map((entry) => entry.key));

  for (const [key, tile] of Array.from(state.tileEls.entries())) {
    if (desired.has(key)) continue;
    tile.video.srcObject = null;
    tile.root.remove();
    state.tileEls.delete(key);
  }

  const tiles = entries.map((entry) => {
    let tile = state.tileEls.get(entry.key);
    if (!tile) {
      tile = createTile(entry.key);
      state.tileEls.set(entry.key, tile);
    }
    updateTile(tile, entry);
    return tile;
  });

  tiles.forEach((tile, index) => {
    const current = els.grid.children[index] || null;
    if (current !== tile.root) els.grid.insertBefore(tile.root, current);
  });

  const count = entries.length;
  const columns = count <= 1 ? 1 : count <= 4 ? 2 : 3;
  els.grid.style.setProperty('--tile-cols', String(columns));
}

function renderCast(entries) {
  els.performerList.replaceChildren();
  const isHost = Boolean(state.client && state.client.isHost);

  for (const entry of entries) {
    const row = document.createElement('div');
    row.className = 'performer-row';

    const avatar = document.createElement('div');
    avatar.className = 'performer-avatar';
    avatar.style.setProperty('--tile-color', entry.color);
    avatar.textContent = initialsFor(entry.name);

    const info = document.createElement('div');
    info.className = 'performer-info';

    const name = document.createElement('div');
    name.className = 'performer-name';
    const nameText = document.createElement('span');
    nameText.textContent = entry.name;
    name.append(nameText);
    if (entry.isLocal) {
      const tag = document.createElement('span');
      tag.className = 'you-tag';
      tag.textContent = 'You';
      name.append(tag);
    }

    const instrument = document.createElement('div');
    instrument.className = 'performer-instrument';
    instrument.textContent = entry.instrument;
    info.append(name, instrument);

    if (!entry.isLocal) {
      const tools = document.createElement('div');
      tools.className = 'performer-tools';

      const volume = document.createElement('input');
      volume.type = 'range';
      volume.className = 'peer-volume';
      volume.min = '0';
      volume.max = '100';
      volume.step = '5';
      volume.value = String(Math.round(peerVolume(entry.key) * 100));
      volume.setAttribute('aria-label', `Volume for ${entry.name}`);
      volume.title = `Volume for ${entry.name}`;
      volume.addEventListener('input', () => {
        setPeerVolume(entry.key, Number(volume.value) / 100);
      });
      tools.append(volume);

      if (isHost) {
        const mute = document.createElement('button');
        mute.type = 'button';
        mute.className = 'host-action';
        mute.dataset.hostAction = 'mute';
        mute.dataset.peerId = entry.key;
        mute.textContent = entry.micMuted ? 'Muted' : 'Mute';
        mute.disabled = Boolean(entry.micMuted);
        mute.title = entry.micMuted
          ? `${entry.name} is already muted`
          : `Mute ${entry.name}`;

        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'host-action';
        remove.dataset.hostAction = 'remove';
        remove.dataset.peerId = entry.key;
        remove.textContent = 'Remove';
        remove.title = `Remove ${entry.name} from the room`;
        tools.append(mute, remove);
      }

      info.append(tools);
    }

    const mic = document.createElement('span');
    mic.className = `performer-mic ${entry.micMuted ? 'is-off' : 'is-on'}`;
    mic.title = entry.micMuted ? 'Mic muted' : 'Mic on';
    mic.setAttribute('aria-label', mic.title);
    mic.innerHTML = icon(entry.micMuted ? 'micOff' : 'mic');

    row.append(avatar, info, mic);
    els.performerList.append(row);
  }

  const allPeers = state.client ? state.client.getPeers() : [];
  const viewers = allPeers.filter((peer) => peer.role === 'viewer');
  els.viewerCount.replaceChildren();
  els.viewerCount.hidden = viewers.length === 0;
  if (viewers.length > 0) {
    const eye = document.createElement('span');
    eye.innerHTML = icon('eye');
    const label = document.createElement('span');
    label.textContent = `${viewers.length} ${
      viewers.length === 1 ? 'viewer is' : 'viewers are'
    } watching the stage`;
    els.viewerCount.append(eye, label);
    if (isHost) {
      const actions = document.createElement('span');
      actions.className = 'viewer-actions';
      for (const viewer of viewers) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'host-action';
        button.dataset.hostAction = 'remove';
        button.dataset.peerId = viewer.id;
        button.textContent = `Remove ${viewer.name}`;
        button.title = `Remove ${viewer.name} from the stage views`;
        actions.append(button);
      }
      els.viewerCount.append(actions);
    }
  }

  els.performerBadge.textContent = String(entries.length);
  els.performerCount.textContent =
    entries.length === 0
      ? 'No performers yet'
      : `${entries.length} ${entries.length === 1 ? 'performer' : 'performers'} connected`;
}

function renderHostUi() {
  const host = Boolean(state.client && state.client.isHost);
  els.hostCard.hidden = !host;
  if (!host) return;

  const locked = Boolean(state.client.locked || state.roomPasscode);
  els.hostLockState.textContent = locked ? 'Locked' : 'Open';
  els.hostLockBtn.textContent = locked ? 'Change passcode' : 'Lock room';
  els.hostUnlockBtn.hidden = !locked;
  els.hostPasscode.placeholder = locked
    ? 'New passcode (4+ characters)'
    : 'Room passcode (4+ characters)';
}

async function saveRoomLock() {
  if (!state.client || !state.client.isHost) return;
  const passcode = els.hostPasscode.value.trim();
  if (passcode && passcode.length < 4) {
    toast('Use a passcode with at least 4 characters.', 'error');
    els.hostPasscode.focus();
    return;
  }
  try {
    await state.client.setRoomLock(passcode);
    state.roomPasscode = passcode;
    els.hostPasscode.value = '';
    updateStageUrl();
    renderHostUi();
    toast(passcode ? 'Room locked. Share the passcode with your band.' : 'Room unlocked.');
  } catch (error) {
    toast(error.message || 'Could not change the room lock.', 'error');
  }
}

async function unlockRoom() {
  if (!state.client || !state.client.isHost) return;
  try {
    await state.client.setRoomLock('');
    state.roomPasscode = '';
    els.hostPasscode.value = '';
    updateStageUrl();
    renderHostUi();
    toast('Room unlocked.');
  } catch (error) {
    toast(error.message || 'Could not unlock the room.', 'error');
  }
}

async function handleHostAction(action, peerId, name) {
  if (!state.client || !state.client.isHost || !peerId) return;
  try {
    await state.client.moderate(action, peerId);
    if (action === 'mute') toast(`Muted ${name}.`);
    if (action === 'remove') toast(`Removed ${name}.`);
  } catch (error) {
    toast(error.message || 'Could not do that.', 'error');
  }
}

function handleHostActionClick(event) {
  const button = event.target.closest('button[data-host-action]');
  if (!button || !state.client || !state.client.isHost) return;
  const action = button.dataset.hostAction;
  const peerId = button.dataset.peerId;
  if (!action || !peerId) return;
  const peer = state.client.getPeers().find((candidate) => candidate.id === peerId);
  handleHostAction(action, peerId, peer ? peer.name : 'that person');
}

function updateDock() {
  const profile = currentProfile();
  if (!state.joined || !profile) {
    els.micBtn.disabled = true;
    els.camBtn.disabled = true;
    els.settingsBtn.disabled = true;
    return;
  }

  const micOff = Boolean(profile.micMuted);
  els.micBtn.classList.toggle('is-off', micOff);
  els.micBtn.setAttribute('aria-pressed', String(micOff));
  els.micBtn.querySelector('.control-icon').innerHTML = icon(
    micOff ? 'micOff' : 'mic'
  );
  els.micLabel.textContent = micOff ? 'Unmute' : 'Mute';
  els.micBtn.title = `${micOff ? 'Unmute microphone' : 'Mute microphone'} (M)`;

  const camOff = Boolean(profile.camOff);
  els.camBtn.classList.toggle('is-off', camOff);
  els.camBtn.setAttribute('aria-pressed', String(camOff));
  els.camBtn.querySelector('.control-icon').innerHTML = icon(
    camOff ? 'videoOff' : 'video'
  );
  els.camLabel.textContent = camOff ? 'Start camera' : 'Stop camera';
  els.camBtn.title = `${camOff ? 'Start camera' : 'Stop camera'} (V)`;
}

function renderAll() {
  const entries = collectMusicians();
  renderGrid();
  renderCast(entries);
  updateDock();
}

/* -------------------------------------------------------------------------- */
/* Controls                                                                   */
/* -------------------------------------------------------------------------- */

function trackRole(track) {
  if (!track) return '';
  return track.jamcastRole || (track.kind === 'video' ? 'video' : 'mic');
}

function liveTrack(role) {
  if (!state.localStream) return null;
  return (
    state.localStream
      .getTracks()
      .find((track) => track.readyState === 'live' && trackRole(track) === role) || null
  );
}

function setMicGainValue(percent) {
  const safe = Number.isFinite(percent) ? Math.min(200, Math.max(0, percent)) : 100;
  state.micGain = safe / 100;
  if (els.micGainInput) els.micGainInput.value = String(safe);
  if (els.micGainValue) els.micGainValue.textContent = `${Math.round(safe)}%`;
  if (state.micAudio) state.micAudio.gain.gain.value = state.micGain;
}

function teardownMicGain({ stopRaw = true } = {}) {
  if (!state.micAudio) return;
  const { context, raw } = state.micAudio;
  state.micAudio = null;
  if (stopRaw && raw) raw.stop();
  try {
    context.close().catch(() => {});
  } catch (error) {
    // The audio context may already be closed.
  }
}

function buildMicGain(rawTrack) {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return rawTrack;
  let context;
  try {
    context = new AudioContextClass();
    const source = context.createMediaStreamSource(new MediaStream([rawTrack]));
    const gain = context.createGain();
    gain.gain.value = state.micGain;
    const destination = context.createMediaStreamDestination();
    source.connect(gain);
    gain.connect(destination);
    context.resume().catch(() => {});
    const processed = destination.stream.getAudioTracks()[0];
    processed.jamcastRole = 'mic';
    processed.enabled = rawTrack.enabled;
    state.micAudio = { context, source, gain, raw: rawTrack, track: processed };
    return processed;
  } catch (error) {
    if (context) context.close().catch(() => {});
    return rawTrack;
  }
}

function handleMicInputEnded(rawTrack) {
  if (!state.micAudio || state.micAudio.raw !== rawTrack) return;
  teardownMicGain({ stopRaw: false });
  if (state.localStream) {
    for (const track of state.localStream
      .getTracks()
      .filter((candidate) => trackRole(candidate) === 'mic')) {
      state.localStream.removeTrack(track);
      track.stop();
    }
  }
  if (state.client) state.client.setLocalStream(state.localStream);
  syncProfileFromStream();
  refreshDevices().catch(() => {});
  toast('Microphone disconnected. Reconnect it or choose another mic.', 'error');
}

function enableMicGainIfNeeded() {
  if (state.micAudio || state.micGain === 1 || !state.localStream) return;
  const raw = liveTrack('mic');
  if (!raw) return;
  const processed = buildMicGain(raw);
  if (processed === raw) return;
  state.localStream.removeTrack(raw);
  state.localStream.addTrack(processed);
  raw.addEventListener('ended', () => handleMicInputEnded(raw), { once: true });
  if (state.client) state.client.setLocalStream(state.localStream);
  syncProfileFromStream();
}

function syncProfileFromStream() {
  if (!state.client) return;
  const audio = liveTrack('mic');
  const video = liveTrack('video');
  state.client.updateProfile({
    micMuted: !audio || !audio.enabled,
    camOff: !video || !video.enabled,
  });
  renderAll();
}

function handleTrackEnded(track) {
  if (!state.localStream || !state.localStream.getTracks().includes(track)) {
    return;
  }

  const role = trackRole(track);
  if (role === 'mic') teardownMicGain();
  state.localStream.removeTrack(track);
  if (state.client) state.client.setLocalStream(state.localStream);
  syncProfileFromStream();
  refreshDevices().catch(() => {});

  if (role === 'instrument') {
    toast(
      'Instrument input disconnected. Choose another input or select No instrument input.',
      'error'
    );
  } else if (role === 'mic') {
    toast('Microphone disconnected. Reconnect it or choose another mic.', 'error');
  } else {
    toast('Camera disconnected. You can reconnect it or keep going with audio.', 'error');
  }
}

async function acquireTrack(role, deviceId) {
  const mediaKind = role === 'video' ? 'video' : 'audio';
  const constraints =
    mediaKind === 'audio'
      ? { audio: audioConstraints(deviceId), video: false }
      : { audio: false, video: videoConstraints(deviceId) };
  const stream = await navigator.mediaDevices.getUserMedia(constraints);
  const track = stream.getTracks().find((candidate) => candidate.kind === mediaKind);
  if (!track) {
    stream.getTracks().forEach((candidate) => candidate.stop());
    throw new Error(`No ${mediaKind} track.`);
  }
  // End any extra tracks so a device is never held open twice.
  stream.getTracks().forEach((candidate) => {
    if (candidate !== track) candidate.stop();
  });
  track.jamcastRole = role;
  return track;
}

function installLocalTrack(role, newTrack) {
  newTrack.jamcastRole = role;
  const oldTrack = liveTrack(role);
  if (oldTrack) newTrack.enabled = oldTrack.enabled;
  if (!state.localStream) state.localStream = new MediaStream();

  for (const track of state.localStream
    .getTracks()
    .filter((candidate) => trackRole(candidate) === role)) {
    state.localStream.removeTrack(track);
    track.stop();
  }

  if (role === 'mic' && state.micAudio) {
    teardownMicGain();
    const processed = buildMicGain(newTrack);
    if (processed !== newTrack) {
      newTrack.addEventListener('ended', () => handleMicInputEnded(newTrack), { once: true });
      state.localStream.addTrack(processed);
    } else {
      state.localStream.addTrack(newTrack);
      watchTrack(newTrack);
    }
  } else {
    state.localStream.addTrack(newTrack);
    watchTrack(newTrack);
  }
  state.client.setLocalStream(state.localStream);
  syncProfileFromStream();
}

function removeRoleTrack(role) {
  const track = liveTrack(role);
  if (track && state.localStream) {
    state.localStream.removeTrack(track);
    track.stop();
  }
  if (state.client) state.client.setLocalStream(state.localStream);
  syncProfileFromStream();
}

async function toggleTrack(role) {
  if (!state.joined || !state.client) return;

  const track = liveTrack(role);
  if (track) {
    track.enabled = !track.enabled;
    syncProfileFromStream();
    return;
  }

  try {
    installLocalTrack(role, await acquireTrack(role));
    refreshDevices().catch(() => {});
  } catch (error) {
    toast(mediaErrorMessage(error, role === 'video' ? 'video' : 'audio'), 'error');
  }
}

function toggleMic() {
  return toggleTrack('mic');
}

function toggleCam() {
  return toggleTrack('video');
}

/* -------------------------------------------------------------------------- */
/* Device picker                                                              */
/* -------------------------------------------------------------------------- */

function applySelectOptions(select, options) {
  const signature = JSON.stringify(options);
  if (select.dataset.signature === signature) return;
  select.replaceChildren();
  for (const item of options) {
    const option = document.createElement('option');
    option.value = item.value;
    option.textContent = item.label;
    select.append(option);
  }
  select.dataset.signature = signature;
}

function fillDeviceSelect(select, devices, label, emptyLabel) {
  const options = devices.map((device, index) => ({
    value: device.deviceId,
    label: device.label || `${label} ${index + 1}`,
  }));
  if (options.length === 0) options.push({ value: '', label: emptyLabel });
  applySelectOptions(select, options);
}

function fillInstrumentSelect(select, devices) {
  const options = [
    { value: '', label: 'No instrument input' },
    ...devices.map((device, index) => ({
      value: device.deviceId,
      label: device.label || `Instrument input ${index + 1}`,
    })),
  ];
  applySelectOptions(select, options);
}

function updateDeviceSelectsDisabled() {
  const busy = state.switchingDevice;
  for (const select of [els.cameraSelect, els.micSelect]) {
    select.disabled = busy || !select.value;
  }
  els.instrumentSelect.disabled = busy || els.instrumentSelect.options.length <= 1;
}

async function refreshDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;

  const devices = await navigator.mediaDevices.enumerateDevices();
  fillDeviceSelect(
    els.cameraSelect,
    devices.filter((device) => device.kind === 'videoinput'),
    'Webcam',
    'No webcam found'
  );
  const audioInputs = devices.filter((device) => device.kind === 'audioinput');
  fillDeviceSelect(els.micSelect, audioInputs, 'Microphone', 'No microphone found');
  fillInstrumentSelect(els.instrumentSelect, audioInputs);

  if (state.localStream) {
    const micId = liveTrack('mic')?.getSettings().deviceId || '';
    const instrumentId = liveTrack('instrument')?.getSettings().deviceId || '';
    const videoId = liveTrack('video')?.getSettings().deviceId || '';
    for (const [select, deviceId] of [
      [els.micSelect, micId],
      [els.instrumentSelect, instrumentId],
      [els.cameraSelect, videoId],
    ]) {
      if (Array.from(select.options).some((option) => option.value === deviceId)) {
        select.value = deviceId;
      }
    }
  }

  updateDeviceSelectsDisabled();
}

async function openSettings() {
  if (!state.joined) return;
  state.settingsOpen = true;
  els.settingsPopover.hidden = false;
  els.settingsBtn.setAttribute('aria-expanded', 'true');
  try {
    await refreshDevices();
  } catch (error) {
    toast('Could not read your webcam, mic, and instrument list.', 'error');
  }
}

function closeSettings() {
  if (!state.settingsOpen) return;
  state.settingsOpen = false;
  els.settingsPopover.hidden = true;
  els.settingsBtn.setAttribute('aria-expanded', 'false');
}

async function switchDevice(role, deviceId) {
  if (!state.joined || !state.client || state.switchingDevice) return;

  if (role === 'instrument' && !deviceId) {
    removeRoleTrack('instrument');
    refreshDevices().catch(() => {});
    toast('Instrument input off.');
    return;
  }
  if (!deviceId) return;

  state.switchingDevice = true;
  updateDeviceSelectsDisabled();

  try {
    const newTrack = await acquireTrack(role, deviceId);
    installLocalTrack(role, newTrack);
    await refreshDevices();
    toast(
      role === 'mic'
        ? 'Microphone changed.'
        : role === 'instrument'
          ? 'Instrument input changed.'
          : 'Webcam changed.'
    );
  } catch (error) {
    toast(
      role === 'instrument'
        ? instrumentErrorMessage(error)
        : mediaErrorMessage(error, role === 'video' ? 'video' : 'audio'),
      'error'
    );
    try {
      await refreshDevices();
    } catch (refreshError) {
      // Keep the old track and UI state.
    }
  } finally {
    state.switchingDevice = false;
    updateDeviceSelectsDisabled();
  }
}

/* -------------------------------------------------------------------------- */
/* Links, keys, leaving                                                       */
/* -------------------------------------------------------------------------- */

function leaveRoom() {
  if (state.leaving) return;
  state.leaving = true;

  if (state.client) {
    try {
      state.client.leave();
    } catch (error) {
      // Continue leaving anyway.
    }
  }
  state.client = null;
  stopLocalStream();
  state.joined = false;
  window.location.assign('./');
}

function handleKeydown(event) {
  if (event.key === 'Escape' && state.settingsOpen) {
    closeSettings();
    return;
  }

  if (
    !state.joined ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.repeat
  ) {
    return;
  }

  const target = event.target;
  const tag = target && target.tagName;
  if (
    tag === 'INPUT' ||
    tag === 'SELECT' ||
    tag === 'TEXTAREA' ||
    (target && target.isContentEditable)
  ) {
    return;
  }

  const key = event.key.toLowerCase();
  if (key === 'm') {
    event.preventDefault();
    toggleMic();
  } else if (key === 'v') {
    event.preventDefault();
    toggleCam();
  }
}

/* -------------------------------------------------------------------------- */
/* Start                                                                      */
/* -------------------------------------------------------------------------- */

function bindEvents() {
  els.joinForm.addEventListener('submit', handleJoinSubmit);

  els.checkStartBtn.addEventListener('click', () => {
    startCheckPreview();
  });
  els.speakerTestBtn.addEventListener('click', playTestTone);
  els.checkConnectionBtn.addEventListener('click', () => {
    runConnectionCheck();
  });

  els.modeInput.addEventListener('change', () => {
    if (!state.joining) setJoinBusy(false, els.modeInput.value);
    updateCheckModeUi();
    if (state.preview.active || state.preview.starting) {
      startCheckPreview({ restart: true });
    }
  });

  els.nameInput.addEventListener('input', () => setLobbyError(''));
  els.passcodeInput.addEventListener('input', () => setLobbyError(''));

  els.micGainInput.addEventListener('input', () => {
    setMicGainValue(Number(els.micGainInput.value));
    enableMicGainIfNeeded();
  });

  els.hostLockBtn.addEventListener('click', saveRoomLock);
  els.hostUnlockBtn.addEventListener('click', unlockRoom);
  els.hostPasscode.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      saveRoomLock();
    }
  });
  els.performerList.addEventListener('click', handleHostActionClick);
  els.viewerCount.addEventListener('click', handleHostActionClick);

  els.micBtn.addEventListener('click', toggleMic);
  els.camBtn.addEventListener('click', toggleCam);
  els.settingsBtn.addEventListener('click', () => {
    if (state.settingsOpen) closeSettings();
    else openSettings();
  });
  els.settingsClose.addEventListener('click', closeSettings);

  els.cameraSelect.addEventListener('change', () => {
    switchDevice('video', els.cameraSelect.value);
  });
  els.micSelect.addEventListener('change', () => {
    switchDevice('mic', els.micSelect.value);
  });
  els.instrumentSelect.addEventListener('change', () => {
    switchDevice('instrument', els.instrumentSelect.value);
  });

  document.addEventListener('pointerdown', (event) => {
    if (!state.settingsOpen) return;
    const target = event.target;
    if (
      target instanceof Element &&
      (target.closest('#settings-popover') || target.closest('#settings-btn'))
    ) {
      return;
    }
    closeSettings();
  });

  els.leaveBtn.addEventListener('click', leaveRoom);

  els.headerCode.addEventListener('click', () => {
    if (!state.roomReady) return;
    copyWithFeedback(els.headerCode, state.roomId, 'Room code copied.');
  });
  els.copyInviteBtn.addEventListener('click', () => {
    if (!state.roomReady) return;
    copyWithFeedback(els.copyInviteBtn, state.inviteUrl, 'Invite link copied.');
  });

  els.copyStageBtn.addEventListener('click', () => {
    if (!state.roomReady) return;
    copyWithFeedback(els.copyStageBtn, state.stageUrl, 'OBS stage link copied.');
  });

  els.previewStageBtn.addEventListener('click', () => {
    if (!state.roomReady) return;
    window.open(state.stageUrl, '_blank', 'noopener');
  });

  els.stageUrl.addEventListener('focus', () => els.stageUrl.select());
  els.stageUrl.addEventListener('click', () => els.stageUrl.select());

  document.addEventListener('keydown', handleKeydown);

  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
    navigator.mediaDevices.addEventListener('devicechange', () => {
      if (state.joined) refreshDevices().catch(() => {});
    });
  }
}

async function init() {
  hydrateIcons();
  bindEvents();
  setMicGainValue(Number(els.micGainInput.value));
  updateEnvironmentNotice();

  if (!ROOM_CODE_RE.test(roomId)) {
    showLobbyMessage(
      'That room code is not valid.',
      'A room code has six letters or numbers. Go back home to start a room or enter the code again.'
    );
    return;
  }

  els.headerCodeText.textContent = roomId;
  els.lobbyCode.textContent = roomId;
  state.hostKey = readHostKey(roomId);

  state.inviteUrl = new URL('room.html', window.location.href);
  state.inviteUrl.searchParams.set('room', roomId);
  state.inviteUrl = state.inviteUrl.href;

  updateStageUrl();

  if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showLobbyMessage(
      'Camera and mic are not available here.',
      'Open JamCast on localhost or HTTPS in a modern browser. You can still open the room stage link on this computer.'
    );
    return;
  }

  els.checkDeviceStatus.textContent =
    'Checking the room. The free server may take up to a minute to wake.';
  const wakeTimer = window.setTimeout(() => {
    els.checkDeviceStatus.textContent =
      'Waking the server. The free Render plan can take up to a minute.';
  }, 4000);

  try {
    const response = await fetch(`/api/rooms/${encodeURIComponent(roomId)}`);
    if (!response.ok) throw new Error('Room check failed.');
    const data = await response.json();
    if (!data.exists) {
      showLobbyMessage(
        'We could not find that room.',
        'The code may be wrong, or the room closed after a server restart or sleep. Go back home to start a new room.'
      );
      return;
    }
  } catch (error) {
    showLobbyMessage(
      'Could not reach the room.',
      'The free Render server may be waking up. Wait about a minute, then try again. If the server restarted, the old room is gone, so start a new room.',
      { retry: true }
    );
    return;
  } finally {
    window.clearTimeout(wakeTimer);
  }

  state.roomReady = true;
  els.copyInviteBtn.disabled = false;
  els.copyStageBtn.disabled = false;
  els.previewStageBtn.disabled = false;

  loadStoredPreferences();
  setJoinBusy(false, els.modeInput.value);
  updateCheckModeUi();
  els.nameInput.focus();
  runConnectionCheck();
}

init();
