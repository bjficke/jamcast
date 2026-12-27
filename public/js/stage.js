import { hydrateIcons, icon } from './icons.js';
import { RoomClient, ROOM_CODE_RE, fetchIceServers } from './rtc.js';
import { initialsFor, hexToRgba } from './ui.js';

const EMPTY_TITLE = 'Waiting for the band…';
const EMPTY_TEXT =
  'Musicians appear here as soon as they join the room. Keep this browser source open in OBS.';

const $ = (id) => document.getElementById(id);

const els = {
  roomCode: $('stage-room-code'),
  live: $('stage-live'),
  liveLabel: $('stage-live-label'),
  timer: $('stage-timer'),
  grid: $('stage-grid'),
  empty: $('stage-empty'),
  emptyTitle: $('stage-empty-title'),
  emptyText: $('stage-empty-text'),
  emptyCode: $('stage-empty-code'),
  soundHint: $('stage-sound-hint'),
};

const params = new URLSearchParams(window.location.search);
const roomId = (params.get('room') || '').trim().toUpperCase();
const passcode = params.get('pass') || '';

const state = {
  client: null,
  tiles: new Map(),
  startedAt: null,
  timerId: null,
  fatal: false,
  soundBlocked: false,
};

/* -------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* -------------------------------------------------------------------------- */

function gridShape(count) {
  if (count <= 1) return [1, 1];
  if (count === 2) return [2, 1];
  if (count <= 4) return [2, 2];
  if (count <= 6) return [3, 2];
  if (count <= 8) return [4, 2];
  if (count === 9) return [3, 3];
  return [4, Math.ceil(count / 4)];
}

function formatDuration(totalSeconds) {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  if (hours > 0) return `${hours}:${mm}:${ss}`;
  return `${mm}:${ss}`;
}

function updateTimer() {
  if (state.startedAt === null) {
    els.timer.textContent = '00:00';
    return;
  }
  els.timer.textContent = formatDuration((Date.now() - state.startedAt) / 1000);
}

function startTimer() {
  if (state.timerId) window.clearInterval(state.timerId);
  state.startedAt = Date.now();
  updateTimer();
  state.timerId = window.setInterval(updateTimer, 1000);
}

function stopTimer() {
  if (state.timerId) window.clearInterval(state.timerId);
  state.timerId = null;
  state.startedAt = null;
  els.timer.textContent = '00:00';
}

function updateLiveBadge(count) {
  const live = count > 0 && !state.fatal;
  els.live.classList.toggle('is-live', live);
  els.liveLabel.textContent = live ? 'LIVE' : state.fatal ? 'OFFLINE' : 'STANDBY';
}

/* -------------------------------------------------------------------------- */
/* Tile DOM                                                                   */
/* -------------------------------------------------------------------------- */

function createTile(key) {
  const root = document.createElement('article');
  root.className = 'stage-tile';
  root.dataset.key = key;

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.setAttribute('aria-label', 'Performer video and audio');

  const fallback = document.createElement('div');
  fallback.className = 'stage-tile-fallback';
  fallback.setAttribute('aria-hidden', 'true');

  const avatar = document.createElement('div');
  avatar.className = 'stage-avatar';

  const eq = document.createElement('div');
  eq.className = 'stage-eq';
  eq.innerHTML = '<i></i><i></i><i></i><i></i>';

  fallback.append(avatar, eq);

  const caption = document.createElement('div');
  caption.className = 'stage-tile-caption';

  const person = document.createElement('div');
  person.className = 'stage-tile-person';

  const name = document.createElement('div');
  name.className = 'stage-tile-name';

  const instrument = document.createElement('div');
  instrument.className = 'stage-tile-instrument';

  person.append(name, instrument);

  const muted = document.createElement('span');
  muted.className = 'stage-tile-muted';
  muted.innerHTML = icon('micOff');
  muted.hidden = true;

  caption.append(person, muted);
  root.append(video, fallback, caption);

  return { key, root, video, avatar, name, instrument, muted };
}

function updateTile(tile, peer) {
  const liveTracks = peer.stream
    ? peer.stream.getTracks().filter((track) => track.readyState === 'live')
    : [];
  const hasStream = liveTracks.length > 0;
  const hasVideoTrack = liveTracks.some((track) => track.kind === 'video');
  const showVideo = !peer.camOff && hasVideoTrack;
  const micLive = Boolean(!peer.micMuted && hasStream);

  tile.root.style.setProperty('--tile-color', peer.color);
  tile.root.style.setProperty('--tile-glow', hexToRgba(peer.color, 0.26));
  tile.root.style.setProperty('--tile-glow-strong', hexToRgba(peer.color, 0.55));
  tile.root.classList.toggle('no-video', !showVideo);
  tile.root.classList.toggle('mic-on', micLive);

  const nextStream = hasStream ? peer.stream : null;
  if (tile.video.srcObject !== nextStream) {
    tile.video.srcObject = nextStream;
    if (nextStream) {
      const playPromise = tile.video.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {
          state.soundBlocked = true;
          els.soundHint.hidden = false;
        });
      }
    }
  }

  tile.avatar.textContent = initialsFor(peer.name);
  tile.name.textContent = peer.name;
  tile.instrument.textContent = peer.instrument;
  tile.muted.hidden = !peer.micMuted;
  tile.root.setAttribute(
    'aria-label',
    `${peer.name}, ${peer.instrument}${peer.micMuted ? ', mic muted' : ''}`
  );
}

async function playAllTiles() {
  let allPlaying = true;
  for (const tile of state.tiles.values()) {
    if (!tile.video.srcObject) continue;
    try {
      await tile.video.play();
    } catch (error) {
      allPlaying = false;
    }
  }
  if (allPlaying) {
    state.soundBlocked = false;
    els.soundHint.hidden = true;
  }
}

/* -------------------------------------------------------------------------- */
/* Rendering                                                                  */
/* -------------------------------------------------------------------------- */

function showFatal(title, text) {
  state.fatal = true;

  for (const tile of state.tiles.values()) {
    tile.video.srcObject = null;
  }
  state.tiles.clear();
  els.grid.replaceChildren();
  els.grid.hidden = true;

  stopTimer();
  els.empty.hidden = false;
  els.empty.classList.add('is-error');
  els.emptyTitle.textContent = title;
  els.emptyText.textContent = text;
  els.emptyCode.hidden = true;
  els.soundHint.hidden = true;
  updateLiveBadge(0);
}

function render() {
  if (state.fatal || !state.client) return;

  const performers = state.client
    .getPeers()
    .filter((peer) => peer.role === 'musician');
  const count = performers.length;
  const desired = new Set(performers.map((peer) => peer.id));

  for (const [id, tile] of Array.from(state.tiles.entries())) {
    if (desired.has(id)) continue;
    tile.video.srcObject = null;
    tile.root.remove();
    state.tiles.delete(id);
  }

  const tiles = performers.map((peer) => {
    let tile = state.tiles.get(peer.id);
    if (!tile) {
      tile = createTile(peer.id);
      state.tiles.set(peer.id, tile);
    }
    updateTile(tile, peer);
    return tile;
  });

  tiles.forEach((tile, index) => {
    const current = els.grid.children[index] || null;
    if (current !== tile.root) els.grid.insertBefore(tile.root, current);
  });

  els.grid.hidden = count === 0;
  els.empty.hidden = count > 0;

  if (count > 0) {
    els.empty.classList.remove('is-error');
    els.emptyTitle.textContent = EMPTY_TITLE;
    els.emptyText.textContent = EMPTY_TEXT;
    els.emptyCode.hidden = false;
    els.grid.dataset.count = String(count);
    const [cols, rows] = gridShape(count);
    els.grid.style.setProperty('--cols', String(cols));
    els.grid.style.setProperty('--rows', String(rows));
    if (state.startedAt === null) startTimer();
  } else {
    els.grid.dataset.count = '0';
    if (state.startedAt !== null) stopTimer();
  }

  updateLiveBadge(count);
}

/* -------------------------------------------------------------------------- */
/* Boot                                                                       */
/* -------------------------------------------------------------------------- */

async function boot() {
  hydrateIcons();

  if (params.get('bg') === 'transparent') {
    document.body.classList.add('bg-transparent');
  }

  if (!ROOM_CODE_RE.test(roomId)) {
    showFatal(
      'That stage link is not valid.',
      'The link needs a six-character room code. Copy the stage link again from the JamCast room.'
    );
    return;
  }

  els.roomCode.textContent = roomId;
  els.emptyCode.textContent = `ROOM ${roomId}`;
  document.title = `JamCast stage · ${roomId}`;

  const iceServers = await fetchIceServers();

  const client = new RoomClient({
    roomId,
    profile: {
      name: 'Stage view',
      instrument: 'OBS view',
      role: 'viewer',
      color: '#C8FF5A',
      micMuted: true,
      camOff: true,
    },
    iceServers,
    passcode,
  });
  state.client = client;

  client.addEventListener('change', render);

  client.addEventListener('status', (event) => {
    const next = event.detail && event.detail.state;
    if (next === 'error') {
      updateLiveBadge(0);
    }
  });

  client.addEventListener('joined', () => {
    render();
  });

  client.addEventListener('removed', (event) => {
    const detail = event.detail || {};
    const message = detail.message || 'The host removed this stage view.';
    showFatal('Stage view removed.', `${message} Copy a fresh stage link from the room.`);
  });

  client.addEventListener('room-error', (event) => {
    const message =
      (event.detail && event.detail.message) || 'Could not open the stage.';
    const notFound = /not found/i.test(message);
    showFatal(
      notFound ? 'Room not found.' : 'Could not open the stage.',
      notFound ? `${message} Copy a fresh stage link from the room.` : message
    );
  });

  client.start();
}

els.soundHint.addEventListener('click', playAllTiles);
document.addEventListener('pointerdown', () => {
  if (state.soundBlocked) playAllTiles();
});

boot();
