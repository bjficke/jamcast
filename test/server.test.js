'use strict';

const assert = require('node:assert');
const crypto = require('node:crypto');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { test } = require('node:test');

if (typeof globalThis.WebSocket !== 'function') {
  globalThis.WebSocket = require('ws');
}

const io = require(path.join(__dirname, '..', 'node_modules', 'socket.io', 'client-dist', 'socket.io.js'));
const PROJECT_ROOT = path.join(__dirname, '..');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

async function startServer(envOverrides = {}) {
  const port = await getFreePort();
  const child = spawn(process.execPath, ['server.js', '--port', String(port)], {
    cwd: PROJECT_ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      TURN_URL: '',
      TURN_USERNAME: '',
      TURN_CREDENTIAL: '',
      TURN_SECRET: '',
      TURN_TTL_SECONDS: '',
      ...envOverrides,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  let exited = false;
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  child.once('exit', () => {
    exited = true;
  });

  const stop = async () => {
    if (exited) return;
    const exitPromise = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    await Promise.race([exitPromise, sleep(2000)]);
  };

  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (exited) {
      throw new Error(`Server exited before it was ready:\n${output}`);
    }
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) {
        return { base, stop };
      }
    } catch (error) {
      // Server is still starting.
    }
    await sleep(50);
  }

  await stop();
  throw new Error(`Server did not start:\n${output}`);
}

async function withServer(envOverrides, run) {
  const server = await startServer(envOverrides);
  try {
    return await run(server);
  } finally {
    await server.stop();
  }
}

function connect(base) {
  return new Promise((resolve, reject) => {
    const socket = io(base, {
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
      timeout: 5000,
    });
    const timer = setTimeout(() => {
      socket.disconnect();
      reject(new Error('Socket.IO connect timed out.'));
    }, 6000);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('connect_error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function request(socket, event, payload) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${event} acknowledgement timed out.`)), 5000);
    socket.emit(event, payload, (response) => {
      clearTimeout(timer);
      resolve(response);
    });
  });
}

function join(socket, roomId, profile, options = {}) {
  return request(socket, 'join', { roomId, profile, ...options });
}

function waitForEvent(socket, event, predicate) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for ${event}.`));
    }, 5000);
    function handler(payload) {
      if (!predicate(payload)) return;
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(payload);
    }
    socket.on(event, handler);
  });
}

function disconnectAll(sockets) {
  for (const socket of sockets) {
    try {
      socket.disconnect();
    } catch (error) {
      // A socket that already closed is fine.
    }
  }
}

async function createRoomData(base) {
  const response = await fetch(`${base}/api/rooms`, { method: 'POST' });
  assert.strictEqual(response.status, 201);
  const data = await response.json();
  assert.match(data.code, /^[A-Z0-9]{6}$/);
  assert.strictEqual(typeof data.hostKey, 'string');
  assert.ok(data.hostKey.length >= 16);
  return data;
}

async function createRoom(base) {
  return (await createRoomData(base)).code;
}

async function getJson(url) {
  const response = await fetch(url);
  assert.strictEqual(response.ok, true);
  return response.json();
}

const musician = (name) => ({
  name,
  instrument: 'Guitar',
  role: 'musician',
  micMuted: true,
  camOff: true,
});

const viewerProfile = (name) => ({
  name,
  instrument: 'Stage view',
  role: 'viewer',
  micMuted: true,
  camOff: true,
});

const viewer = viewerProfile;

test('same-socket rejoin works in a full room and does not return the caller', async () => {
  await withServer({}, async ({ base }) => {
    const sockets = [];
    try {
      const roomId = await createRoom(base);
      const first = await connect(base);
      const second = await connect(base);
      sockets.push(first, second);

      const firstJoin = await join(first, roomId, musician('First'));
      assert.strictEqual(firstJoin.ok, true);
      assert.strictEqual(firstJoin.peers.length, 0);

      const secondJoin = await join(second, roomId, musician('Second'));
      assert.strictEqual(secondJoin.ok, true);
      assert.deepStrictEqual(secondJoin.peers.map((peer) => peer.id), [first.id]);

      const rejoin = await join(first, roomId, musician('First again'));
      assert.strictEqual(rejoin.ok, true);
      assert.deepStrictEqual(rejoin.peers.map((peer) => peer.id), [second.id]);
      assert.strictEqual(rejoin.peers.some((peer) => peer.id === first.id), false);

      for (let index = 3; index <= 8; index += 1) {
        const socket = await connect(base);
        sockets.push(socket);
        const response = await join(socket, roomId, musician(`Player ${index}`));
        assert.strictEqual(response.ok, true, `musician ${index} should join`);
      }

      const fullRejoin = await join(first, roomId, musician('First again'));
      assert.strictEqual(fullRejoin.ok, true);
      assert.strictEqual(fullRejoin.peers.length, 7);
      assert.strictEqual(fullRejoin.peers.some((peer) => peer.id === first.id), false);
    } finally {
      disconnectAll(sockets);
    }
  });
});

test('room limits: 8 musicians allowed, 9th rejected', async () => {
  await withServer({}, async ({ base }) => {
    const sockets = [];
    try {
      const roomId = await createRoom(base);
      for (let index = 1; index <= 8; index += 1) {
        const socket = await connect(base);
        sockets.push(socket);
        const response = await join(socket, roomId, musician(`Player ${index}`));
        assert.strictEqual(response.ok, true, `musician ${index} should join`);
        assert.strictEqual(response.peers.length, index - 1);
      }

      const extra = await connect(base);
      sockets.push(extra);
      const rejected = await join(extra, roomId, musician('Player 9'));
      assert.strictEqual(rejected.ok, false);
      assert.match(rejected.error, /8 musicians/);
    } finally {
      disconnectAll(sockets);
    }
  });
});

test('room limits: 16 peers allowed, extra viewers and musicians rejected', async () => {
  await withServer({}, async ({ base }) => {
    const sockets = [];
    try {
      const roomId = await createRoom(base);
      const viewers = [];
      for (let index = 1; index <= 16; index += 1) {
        const socket = await connect(base);
        sockets.push(socket);
        viewers.push(socket);
        const response = await join(socket, roomId, viewer(`Viewer ${index}`));
        assert.strictEqual(response.ok, true, `viewer ${index} should join`);
      }

      const viewerRejoin = await join(viewers[0], roomId, viewer('Viewer 1 again'));
      assert.strictEqual(viewerRejoin.ok, true);
      assert.strictEqual(viewerRejoin.peers.length, 15);
      assert.strictEqual(viewerRejoin.peers.some((peer) => peer.id === viewers[0].id), false);

      const extraViewer = await connect(base);
      sockets.push(extraViewer);
      const viewerRejected = await join(extraViewer, roomId, viewer('Viewer 17'));
      assert.strictEqual(viewerRejected.ok, false);
      assert.match(viewerRejected.error, /stage views/);

      const blockedMusician = await connect(base);
      sockets.push(blockedMusician);
      const musicianRejected = await join(blockedMusician, roomId, musician('Blocked'));
      assert.strictEqual(musicianRejected.ok, false);
      assert.match(musicianRejected.error, /connected people and stage views/);

      const removed = viewers.pop();
      const removedId = removed.id;
      const left = waitForEvent(viewers[0], 'peer-left', (payload) => payload.id === removedId);
      removed.disconnect();
      await left;

      const allowed = await join(blockedMusician, roomId, musician('Fits'));
      assert.strictEqual(allowed.ok, true);
      assert.strictEqual(allowed.peers.length, 15);
    } finally {
      disconnectAll(sockets);
    }
  });
});

test('room lock and host controls work for the host only', async () => {
  await withServer({}, async ({ base }) => {
    const sockets = [];
    try {
      const { code: roomId, hostKey } = await createRoomData(base);
      const host = await connect(base);
      const guest = await connect(base);
      sockets.push(host, guest);

      const hostJoin = await join(host, roomId, musician('Host'), { hostKey });
      assert.strictEqual(hostJoin.ok, true);
      assert.strictEqual(hostJoin.host, true);
      assert.strictEqual(hostJoin.locked, false);

      const guestJoin = await join(guest, roomId, musician('Guest'));
      assert.strictEqual(guestJoin.ok, true);
      assert.strictEqual(guestJoin.host, false);
      const guestId = guest.id;

      const guestLock = await request(guest, 'lock-room', { passcode: '1234' });
      assert.strictEqual(guestLock.ok, false);
      assert.match(guestLock.error, /Only the room host/);

      const shortLock = await request(host, 'lock-room', { passcode: '123' });
      assert.strictEqual(shortLock.ok, false);
      assert.match(shortLock.error, /4 to 32/);

      const access = waitForEvent(guest, 'room-access', (payload) => payload.locked === true);
      const locked = await request(host, 'lock-room', { passcode: '1234' });
      assert.strictEqual(locked.ok, true);
      assert.strictEqual(locked.locked, true);
      assert.deepStrictEqual(await access, { locked: true, passcode: '1234' });

      const newcomer = await connect(base);
      sockets.push(newcomer);
      const noPass = await join(newcomer, roomId, musician('No pass'));
      assert.strictEqual(noPass.ok, false);
      assert.match(noPass.error, /locked/);

      const wrongPass = await join(newcomer, roomId, musician('Wrong pass'), { passcode: '0000' });
      assert.strictEqual(wrongPass.ok, false);

      const withPass = await join(newcomer, roomId, musician('With pass'), { passcode: '1234' });
      assert.strictEqual(withPass.ok, true);
      assert.strictEqual(withPass.host, false);

      const viewer = await connect(base);
      sockets.push(viewer);
      const viewerNoPass = await join(viewer, roomId, viewerProfile('OBS'));
      assert.strictEqual(viewerNoPass.ok, false);
      const viewerWithPass = await join(viewer, roomId, viewerProfile('OBS'), { passcode: '1234' });
      assert.strictEqual(viewerWithPass.ok, true);

      const guestMute = await request(guest, 'moderate', { action: 'mute', targetId: newcomer.id });
      assert.strictEqual(guestMute.ok, false);
      assert.match(guestMute.error, /Only the room host/);

      const moderated = waitForEvent(guest, 'moderated', (payload) => payload.action === 'mute');
      const updated = waitForEvent(newcomer, 'peer-updated', (payload) =>
        payload.peer.id === guestId && payload.peer.micMuted === true
      );
      const muted = await request(host, 'moderate', { action: 'mute', targetId: guestId });
      assert.strictEqual(muted.ok, true);
      const moderatedEvent = await moderated;
      assert.strictEqual(moderatedEvent.action, 'mute');
      assert.strictEqual((await updated).peer.micMuted, true);

      const removed = waitForEvent(guest, 'removed', () => true);
      const left = waitForEvent(newcomer, 'peer-left', (payload) => payload.id === guestId);
      const removeResult = await request(host, 'moderate', { action: 'remove', targetId: guestId });
      assert.strictEqual(removeResult.ok, true);
      await removed;
      await left;

      const unlock = await request(host, 'lock-room', { passcode: '' });
      assert.strictEqual(unlock.ok, true);
      assert.strictEqual(unlock.locked, false);

      const afterUnlock = await connect(base);
      sockets.push(afterUnlock);
      const openJoin = await join(afterUnlock, roomId, musician('Open'));
      assert.strictEqual(openJoin.ok, true);
      assert.strictEqual(openJoin.locked, false);
    } finally {
      disconnectAll(sockets);
    }
  });
});

test('TURN config supports no relay, fixed credentials, and shared-secret credentials', async () => {
  await withServer({}, async ({ base }) => {
    const config = await getJson(`${base}/api/config`);
    assert.strictEqual(config.turnConfigured, false);
    assert.strictEqual(config.iceServers.length, 1);
    assert.ok(config.iceServers[0].urls.every((url) => url.startsWith('stun:')));
  });

  const turnUrls = [
    'turn:turn.example.com:3478?transport=udp',
    'turns:turn.example.com:443?transport=tcp',
  ];
  await withServer(
    {
      TURN_URL: turnUrls.join(','),
      TURN_USERNAME: 'fixed-user',
      TURN_CREDENTIAL: 'fixed-pass',
    },
    async ({ base }) => {
      const config = await getJson(`${base}/api/config`);
      assert.strictEqual(config.turnConfigured, true);
      assert.strictEqual(config.iceServers.length, 2);
      const turn = config.iceServers.find((server) => server.username === 'fixed-user');
      assert.ok(turn);
      assert.strictEqual(turn.credential, 'fixed-pass');
      assert.deepStrictEqual(turn.urls, turnUrls);
    }
  );

  await withServer(
    {
      TURN_URL: turnUrls.join(','),
      TURN_USERNAME: 'ignored-user',
      TURN_CREDENTIAL: 'ignored-pass',
      TURN_SECRET: 'secret123',
      TURN_TTL_SECONDS: '120',
    },
    async ({ base }) => {
      const config = await getJson(`${base}/api/config`);
      assert.strictEqual(config.turnConfigured, true);
      const turn = config.iceServers.find((server) => server.username);
      assert.ok(turn);
      assert.match(turn.username, /^\d+:jamcast$/);
      const expiresAt = Number(turn.username.split(':')[0]);
      const expectedExpiry = Math.floor(Date.now() / 1000) + 120;
      assert.ok(Math.abs(expiresAt - expectedExpiry) <= 5, 'credential should expire in about 120 seconds');
      const expected = crypto
        .createHmac('sha1', 'secret123')
        .update(turn.username)
        .digest('base64');
      assert.strictEqual(turn.credential, expected);
      assert.deepStrictEqual(turn.urls, turnUrls);
    }
  );
});
