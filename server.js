'use strict';

const crypto = require('crypto');
const http = require('http');
const path = require('path');
const express = require('express');
const { Server } = require('socket.io');

function readArgument(flag) {
  const index = process.argv.indexOf(flag);
  if (index !== -1 && process.argv[index + 1] !== undefined) {
    return process.argv[index + 1];
  }
  const prefix = `${flag}=`;
  const inline = process.argv.find((value) => value.startsWith(prefix));
  return inline ? inline.slice(prefix.length) : undefined;
}

function readPort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 0;
}

// --port wins so `npm start` stays on 3000 even when a shell exports PORT.
// Deployments can run `node server.js` and use the PORT environment variable.
const PORT = readPort(readArgument('--port')) || readPort(process.env.PORT) || 3000;
const HOST = readArgument('--host') || process.env.HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ROOM_CODE_RE = /^[A-Z0-9]{6}$/;
const MAX_MUSICIANS = 8;
const MAX_PEERS = 16;
const EMPTY_ROOM_TTL_MS = 2 * 60 * 60 * 1000;
const ROOM_GC_INTERVAL_MS = 10 * 60 * 1000;

/** @type {Map<string, {peers: Map<string, object>, createdAt: number, hostKey: string, hostId: string | null, passcode: string}>} */
const rooms = new Map();

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 500_000,
  pingInterval: 20_000,
  pingTimeout: 20_000,
});

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

/* -------------------------------------------------------------------------- */
/* Room helpers                                                               */
/* -------------------------------------------------------------------------- */

function newRoomCode() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    let code = '';
    for (let i = 0; i < 6; i += 1) {
      code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    }
    if (!rooms.has(code)) return code;
  }
  throw new Error('Could not allocate a room code.');
}

function createRoom() {
  const code = newRoomCode();
  const hostKey = crypto.randomBytes(18).toString('base64url');
  rooms.set(code, {
    peers: new Map(),
    createdAt: Date.now(),
    hostKey,
    hostId: null,
    passcode: '',
  });
  return { code, hostKey };
}

function cleanText(value, fallback, maxLength = 24) {
  if (typeof value !== 'string') return fallback;
  const text = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
  return text || fallback;
}

function sanitizeProfile(input, base = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const role =
    source.role === 'viewer' || source.role === 'musician'
      ? source.role
      : base.role || 'musician';
  const color =
    typeof source.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(source.color)
      ? source.color.toUpperCase()
      : base.color || '#FF7A4D';

  return {
    name: cleanText(source.name, base.name || 'Guest', 24),
    instrument: cleanText(
      source.instrument,
      base.instrument || (role === 'viewer' ? 'Stage view' : 'Musician'),
      24
    ),
    role,
    color,
    micMuted:
      typeof source.micMuted === 'boolean'
        ? source.micMuted
        : Boolean(base.micMuted),
    camOff:
      typeof source.camOff === 'boolean' ? source.camOff : Boolean(base.camOff),
  };
}

function getIceConfig() {
  const servers = [
    {
      urls: [
        'stun:stun.l.google.com:19302',
        'stun:stun1.l.google.com:19302',
      ],
    },
  ];

  const turnUrls = String(process.env.TURN_URL || '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);

  if (turnUrls.length > 0) {
    let username = process.env.TURN_USERNAME || '';
    let credential = process.env.TURN_CREDENTIAL || '';

    // With a shared secret, issue short-lived credentials (coturn REST API).
    if (process.env.TURN_SECRET) {
      const requestedTtl = Math.floor(Number(process.env.TURN_TTL_SECONDS));
      const ttl = requestedTtl > 0 ? Math.min(requestedTtl, 24 * 60 * 60) : 60 * 60;
      username = `${Math.floor(Date.now() / 1000) + ttl}:jamcast`;
      credential = crypto
        .createHmac('sha1', process.env.TURN_SECRET)
        .update(username)
        .digest('base64');
    }

    servers.push({ urls: turnUrls, username, credential });
  }

  return { iceServers: servers, turnConfigured: turnUrls.length > 0 };
}

function leaveCurrentRoom(socket) {
  const code = socket.data.roomId;
  if (!code) return;

  socket.data.roomId = null;
  const room = rooms.get(code);
  if (room) {
    room.peers.delete(socket.id);
    if (room.hostId === socket.id) room.hostId = null;
    socket.to(code).emit('peer-left', { id: socket.id });
  }
  socket.leave(code);
}

/* -------------------------------------------------------------------------- */
/* HTTP API                                                                   */
/* -------------------------------------------------------------------------- */

app.get('/api/health', (req, res) => {
  res.json({ ok: true });
});

app.get('/api/config', (req, res) => {
  res.json(getIceConfig());
});

app.post('/api/rooms', (req, res) => {
  try {
    const { code, hostKey } = createRoom();
    res.status(201).json({ code, hostKey });
  } catch (error) {
    res.status(500).json({ error: 'Could not create a room.' });
  }
});

app.get('/api/rooms/:code', (req, res) => {
  const code = String(req.params.code || '').toUpperCase();
  const exists = ROOM_CODE_RE.test(code) && rooms.has(code);
  res.json({ exists });
});

app.use(
  express.static(PUBLIC_DIR, {
    extensions: ['html'],
    setHeaders(res) {
      res.setHeader('Cache-Control', 'no-cache');
    },
  })
);

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Not found.' });
});

app.use((req, res) => {
  res.status(404).sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

/* -------------------------------------------------------------------------- */
/* Socket.IO signaling                                                        */
/* -------------------------------------------------------------------------- */

io.on('connection', (socket) => {
  socket.data.roomId = null;

  socket.on('join', (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const code = String(payload && payload.roomId ? payload.roomId : '')
      .trim()
      .toUpperCase();
    const room = ROOM_CODE_RE.test(code) ? rooms.get(code) : null;

    if (!room) {
      reply({ ok: false, error: 'Room not found. Check the code and try again.' });
      return;
    }

    const suppliedPasscode =
      payload && typeof payload.passcode === 'string' ? payload.passcode.trim() : '';
    const suppliedHostKey =
      payload && typeof payload.hostKey === 'string' ? payload.hostKey : '';
    const isHost = Boolean(suppliedHostKey && suppliedHostKey === room.hostKey);

    if (room.passcode && !isHost && suppliedPasscode !== room.passcode) {
      reply({
        ok: false,
        error: 'This room is locked. Enter the room passcode.',
      });
      return;
    }

    const profile = sanitizeProfile(payload && payload.profile);
    const existingPeers = Array.from(room.peers.values()).filter(
      (peer) => peer.id !== socket.id
    );
    const musicians = existingPeers.filter((peer) => peer.role === 'musician').length;

    if (profile.role === 'musician' && musicians >= MAX_MUSICIANS) {
      reply({
        ok: false,
        error: `This room is full. It allows ${MAX_MUSICIANS} musicians at a time.`,
      });
      return;
    }

    if (profile.role === 'viewer' && existingPeers.length >= MAX_PEERS) {
      reply({
        ok: false,
        error: 'This room has too many stage views open. Close an old OBS preview and try again.',
      });
      return;
    }

    if (existingPeers.length >= MAX_PEERS) {
      reply({
        ok: false,
        error: `This room is full. It allows ${MAX_PEERS} connected people and stage views at a time.`,
      });
      return;
    }

    leaveCurrentRoom(socket);

    const peer = { id: socket.id, ...profile };
    room.peers.set(peer.id, peer);
    if (isHost) room.hostId = socket.id;
    socket.data.roomId = code;
    socket.join(code);

    reply({
      ok: true,
      peers: existingPeers,
      host: isHost,
      locked: Boolean(room.passcode),
      passcode: room.passcode,
    });
    socket.to(code).emit('peer-joined', { peer });
  });

  socket.on('lock-room', (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const code = socket.data.roomId;
    const room = code ? rooms.get(code) : null;
    if (!room || room.hostId !== socket.id) {
      reply({ ok: false, error: 'Only the room host can change the lock.' });
      return;
    }

    const passcode =
      payload && typeof payload.passcode === 'string' ? payload.passcode.trim() : '';
    if (passcode && (passcode.length < 4 || passcode.length > 32)) {
      reply({ ok: false, error: 'Use a passcode with 4 to 32 characters.' });
      return;
    }

    room.passcode = passcode;
    io.to(code).emit('room-access', { locked: Boolean(passcode), passcode });
    reply({ ok: true, locked: Boolean(passcode) });
  });

  socket.on('moderate', (payload, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const code = socket.data.roomId;
    const room = code ? rooms.get(code) : null;
    const current = room ? room.peers.get(socket.id) : null;
    if (!room || !current || room.hostId !== socket.id) {
      reply({ ok: false, error: 'Only the room host can do that.' });
      return;
    }

    const action = payload && payload.action;
    const targetId = String((payload && payload.targetId) || '');
    if (!targetId || targetId === socket.id) {
      reply({ ok: false, error: 'Choose another person in the room.' });
      return;
    }
    const target = room.peers.get(targetId);
    if (!target) {
      reply({ ok: false, error: 'That person is no longer in the room.' });
      return;
    }

    if (action === 'mute') {
      target.micMuted = true;
      io.to(code).emit('peer-updated', { peer: { id: targetId, ...target } });
      io.to(targetId).emit('moderated', { action: 'mute' });
      reply({ ok: true });
      return;
    }

    if (action === 'remove') {
      reply({ ok: true });
      io.to(targetId).emit('removed', {
        message: 'The host removed this connection from the room.',
      });
      const targetSocket = io.sockets.sockets.get(targetId);
      if (targetSocket) {
        leaveCurrentRoom(targetSocket);
        targetSocket.disconnect(true);
      } else {
        room.peers.delete(targetId);
        socket.to(code).emit('peer-left', { id: targetId });
      }
      return;
    }

    reply({ ok: false, error: 'Unknown host action.' });
  });

  socket.on('profile', (patch) => {
    const code = socket.data.roomId;
    const room = code ? rooms.get(code) : null;
    const current = room ? room.peers.get(socket.id) : null;
    if (!room || !current) return;

    const next = sanitizeProfile(patch, current);
    next.role = current.role; // A viewer cannot become a performer by updating a profile.
    room.peers.set(socket.id, { id: socket.id, ...next });
    socket.to(code).emit('peer-updated', { peer: { id: socket.id, ...next } });
  });

  socket.on('signal', (payload) => {
    const code = socket.data.roomId;
    const room = code ? rooms.get(code) : null;
    if (!room || !payload || typeof payload !== 'object') return;

    const to = String(payload.to || '');
    if (!to || to === socket.id || !room.peers.has(to)) return;

    const data = payload.data;
    if (!data || typeof data !== 'object') return;

    const outgoing = {};
    const description = data.description;
    if (
      description &&
      (description.type === 'offer' || description.type === 'answer') &&
      typeof description.sdp === 'string'
    ) {
      outgoing.description = { type: description.type, sdp: description.sdp };
    }
    if (data.candidate && typeof data.candidate === 'object') {
      outgoing.candidate = data.candidate;
    }

    if (!outgoing.description && !outgoing.candidate) return;
    io.to(to).emit('signal', { from: socket.id, data: outgoing });
  });

  socket.on('disconnect', () => {
    leaveCurrentRoom(socket);
  });
});

/* -------------------------------------------------------------------------- */
/* Start                                                                      */
/* -------------------------------------------------------------------------- */

const gcTimer = setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.peers.size === 0 && now - room.createdAt > EMPTY_ROOM_TTL_MS) {
      rooms.delete(code);
    }
  }
}, ROOM_GC_INTERVAL_MS);
gcTimer.unref();

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(
      `Port ${PORT} is already in use. Try another port: node server.js --port ${PORT + 1}`
    );
    process.exit(1);
  }
  throw error;
});

server.listen(PORT, HOST, () => {
  console.log(`JamCast is running at http://${HOST}:${PORT}`);
  console.log(
    getIceConfig().turnConfigured
      ? 'TURN relay: configured.'
      : 'TURN relay: not configured. Direct connections only.'
  );
});
