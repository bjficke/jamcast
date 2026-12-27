/*
 * Shared browser room connection.
 *
 * One peer sends the offer for each pair: the peer that was already in the
 * room offers to the peer that just joined. Every connection always carries
 * one audio and one video transceiver, so changing a camera or microphone
 * later only needs replaceTrack() and never another negotiation round.
 */

export const ROOM_CODE_RE = /^[A-Z0-9]{6}$/;

const DEFAULT_ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
];

const PEER_FIELDS = [
  'name',
  'instrument',
  'role',
  'color',
  'micMuted',
  'camOff',
];

const PEER_DEFAULTS = {
  name: 'Guest',
  instrument: 'Musician',
  role: 'musician',
  color: '#FF7A4D',
  micMuted: true,
  camOff: true,
};

const TRACK_ROLES = ['mic', 'instrument', 'video'];
const ROLE_MEDIA_KIND = {
  mic: 'audio',
  instrument: 'audio',
  video: 'video',
};

export async function fetchIceConfig() {
  const controller =
    typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), 5000)
    : null;
  try {
    const response = await fetch(
      '/api/config',
      controller ? { signal: controller.signal } : undefined
    );
    if (!response.ok) return null;
    const data = await response.json();
    return {
      iceServers: Array.isArray(data.iceServers) && data.iceServers.length
        ? data.iceServers
        : DEFAULT_ICE_SERVERS,
      turnConfigured: Boolean(data.turnConfigured),
    };
  } catch (error) {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function fetchIceServers() {
  const config = await fetchIceConfig();
  return config ? config.iceServers : undefined;
}

function pickPeerFields(peer) {
  const result = {};
  for (const field of PEER_FIELDS) {
    if (peer && peer[field] !== undefined) result[field] = peer[field];
  }
  return result;
}

export class RoomClient extends EventTarget {
  constructor({
    roomId,
    profile,
    iceServers = DEFAULT_ICE_SERVERS,
    passcode = '',
    hostKey = '',
  }) {
    super();
    this.roomId = String(roomId || '').toUpperCase();
    this.profile = { ...PEER_DEFAULTS, ...pickPeerFields(profile) };
    this.iceServers = iceServers && iceServers.length ? iceServers : DEFAULT_ICE_SERVERS;
    this.passcode = String(passcode || '');
    this.hostKey = String(hostKey || '');
    this.isHost = false;
    this.locked = false;

    /** @type {Map<string, object>} */
    this.peers = new Map();
    this.localStream = null;
    this.socket = null;
    this.joined = false;
    this.manualClose = false;
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  getPeers() {
    return Array.from(this.peers.values()).map((peer) => ({
      id: peer.id,
      name: peer.name,
      instrument: peer.instrument,
      role: peer.role,
      color: peer.color,
      micMuted: peer.micMuted,
      camOff: peer.camOff,
      stream:
        peer.stream && peer.stream.getTracks().length > 0 ? peer.stream : null,
    }));
  }

  start() {
    if (typeof window.io !== 'function') {
      this.emit('room-error', {
        message: 'The real-time client did not load. Reload the page and try again.',
      });
      return;
    }

    const socket = window.io({
      autoConnect: false,
      reconnection: true,
      reconnectionAttempts: Infinity,
      timeout: 8000,
    });
    this.socket = socket;

    socket.on('connect', () => this.handleConnect());

    socket.on('disconnect', (reason) => {
      this.joined = false;
      if (this.manualClose) return;
      this.emit('status', { state: 'reconnecting' });
      if (reason === 'io server disconnect') socket.connect();
    });

    socket.on('connect_error', () => {
      this.joined = false;
      this.emit('status', { state: 'reconnecting' });
    });

    socket.io.on('reconnect_attempt', () => {
      if (!this.manualClose) this.emit('status', { state: 'reconnecting' });
    });

    socket.on('peer-joined', (payload) => this.handlePeerJoined(payload));
    socket.on('peer-updated', (payload) => this.handlePeerUpdated(payload));
    socket.on('peer-left', (payload) => this.handlePeerLeft(payload));
    socket.on('signal', (payload) => {
      this.handleSignal(payload).catch((error) => {
        console.warn('[JamCast] Could not process a signal:', error);
      });
    });
    socket.on('room-access', (payload) => {
      const detail = {
        locked: Boolean(payload && payload.locked),
        passcode: String((payload && payload.passcode) || ''),
      };
      this.locked = detail.locked;
      this.passcode = detail.passcode;
      this.emit('access', detail);
    });
    socket.on('moderated', (payload) => this.emit('moderated', payload || {}));
    socket.on('removed', (payload) => {
      this.manualClose = true;
      this.joined = false;
      this.emit('removed', payload || {});
    });

    this.emit('status', { state: 'connecting' });
    socket.connect();
  }

  leave() {
    this.manualClose = true;
    this.joined = false;
    this.resetPeers();
    if (this.socket) this.socket.disconnect();
  }

  updateProfile(patch) {
    Object.assign(this.profile, pickPeerFields(patch));
    if (this.socket && this.socket.connected) {
      this.socket.emit('profile', pickPeerFields(patch));
    }
  }

  setRoomLock(passcode) {
    return this.hostRequest('lock-room', { passcode });
  }

  moderate(action, targetId) {
    return this.hostRequest('moderate', { action, targetId });
  }

  hostRequest(event, payload) {
    return new Promise((resolve, reject) => {
      if (!this.socket || !this.socket.connected) {
        reject(new Error('Not connected to the room.'));
        return;
      }
      this.socket.timeout(5000).emit(event, payload, (error, response) => {
        if (error) {
          reject(new Error('The server did not answer.'));
          return;
        }
        if (!response || !response.ok) {
          reject(new Error((response && response.error) || 'The server refused that action.'));
          return;
        }
        resolve(response);
      });
    });
  }

  setLocalStream(stream) {
    this.localStream = stream || null;
    for (const peer of this.peers.values()) {
      this.syncSenders(peer);
    }
    this.emit('change');
  }

  handleConnect() {
    // A reconnect gets a new socket id, so every old peer connection is stale.
    this.resetPeers(false);
    this.joined = false;
    this.emit('status', { state: 'connecting' });

    const payload = {
      roomId: this.roomId,
      profile: pickPeerFields(this.profile),
      passcode: this.passcode,
      hostKey: this.hostKey,
    };

    this.socket.timeout(7000).emit('join', payload, (timeoutError, response) => {
      if (timeoutError || !response || !response.ok) {
        this.joined = false;
        const message = timeoutError
          ? 'The server did not answer. Check that it is running and try again.'
          : (response && response.error) || 'Could not join the room.';
        this.emit('status', { state: 'error', message });
        this.emit('room-error', { message });
        return;
      }

      this.joined = true;
      this.isHost = Boolean(response.host);
      this.locked = Boolean(response.locked);
      if (typeof response.passcode === 'string') this.passcode = response.passcode;
      // Existing peers are listed here. The joiner waits for their offers, so
      // these entries only need their names and media state for now.
      for (const peer of response.peers || []) this.addPeerMeta(peer);
      this.emit('status', { state: 'connected' });
      this.emit('joined');
      this.emit('change');
    });
  }

  resetPeers(emitChange = true) {
    for (const peer of this.peers.values()) {
      this.closePeerConnection(peer);
    }
    this.peers.clear();
    if (emitChange) this.emit('change');
  }

  closePeerConnection(peer) {
    if (!peer || !peer.pc) return;
    const pc = peer.pc;
    peer.pc = null;
    try {
      pc.onicecandidate = null;
      pc.ontrack = null;
      pc.close();
    } catch (error) {
      // A closed connection is already fine.
    }
  }

  addPeerMeta(peer) {
    if (!peer || !peer.id) return null;
    let entry = this.peers.get(peer.id);
    if (!entry) {
      entry = {
        id: peer.id,
        ...PEER_DEFAULTS,
        pc: null,
        stream: null,
        senders: {},
        pendingCandidates: [],
      };
      this.peers.set(entry.id, entry);
    }
    Object.assign(entry, pickPeerFields(peer));
    return entry;
  }

  handlePeerJoined(payload) {
    const peer = payload && payload.peer;
    const entry = this.addPeerMeta(peer);
    if (!entry) return;

    this.emit('change');

    // Existing peers offer to the new peer. Viewers and musicians skip pairs
    // where neither side can send media (for example two OBS views).
    const shouldOffer =
      this.profile.role === 'musician' || entry.role === 'musician';
    if (shouldOffer) {
      this.offerTo(entry.id).catch((error) => {
        console.warn('[JamCast] Could not offer to a new peer:', error);
      });
    }
  }

  handlePeerUpdated(payload) {
    const peer = payload && payload.peer;
    if (!peer || !peer.id) return;
    const entry = this.peers.get(peer.id);
    if (!entry) return;
    Object.assign(entry, pickPeerFields(peer));
    this.emit('change');
  }

  handlePeerLeft(payload) {
    const id = payload && payload.id;
    const entry = id ? this.peers.get(id) : null;
    if (!entry) return;
    this.closePeerConnection(entry);
    this.peers.delete(id);
    this.emit('change');
  }

  sendSignal(to, data) {
    if (!this.socket || !this.socket.connected) return;
    this.socket.emit('signal', { to, data });
  }

  sendDescription(peer, description) {
    this.sendSignal(peer.id, {
      description: {
        type: description.type,
        sdp: description.sdp,
      },
    });
  }

  createPeerConnection(entry, withTransceivers = true) {
    if (entry.pc) return entry.pc;

    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    entry.pc = pc;
    entry.stream = new MediaStream();
    entry.senders = {};

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.sendSignal(entry.id, { candidate: event.candidate.toJSON() });
      }
    };

    pc.ontrack = (event) => {
      if (!entry.stream) entry.stream = new MediaStream();
      const known = entry.stream
        .getTracks()
        .some((track) => track.id === event.track.id);
      if (!known) entry.stream.addTrack(event.track);
      this.emit('change');
    };

    // Only the peer that makes the offer creates the m-lines. The answering
    // peer uses the transceivers that setRemoteDescription() creates, then
    // swaps its local tracks into those senders (see syncSenders).
    if (withTransceivers) {
      for (const role of TRACK_ROLES) {
        const track = this.localTrack(role);
        const options = { direction: 'sendrecv' };
        if (track) options.streams = [this.localStream];
        entry.senders[role] = pc.addTransceiver(
          track || ROLE_MEDIA_KIND[role],
          options
        ).sender;
      }
    }

    return pc;
  }

  localTrack(role) {
    if (!this.localStream) return null;
    const mediaKind = ROLE_MEDIA_KIND[role];
    const tracks = this.localStream
      .getTracks()
      .filter((track) => track.kind === mediaKind && track.readyState === 'live');
    if (tracks.length === 0) return null;
    if (role === 'video') {
      return tracks.find((track) => !track.jamcastRole || track.jamcastRole === 'video') || null;
    }
    if (role === 'instrument') {
      return tracks.find((track) => track.jamcastRole === 'instrument') || null;
    }
    return tracks.find((track) => !track.jamcastRole || track.jamcastRole === 'mic') || null;
  }

  syncSenders(entry) {
    if (!entry || !entry.pc) return;
    const transceivers = entry.pc.getTransceivers();
    const assigned = new Set(Object.values(entry.senders).filter(Boolean));

    for (const role of TRACK_ROLES) {
      const mediaKind = ROLE_MEDIA_KIND[role];
      const knownSender = entry.senders[role] || null;
      let transceiver = knownSender
        ? transceivers.find((candidate) => candidate.sender === knownSender) || null
        : null;

      if (!transceiver) {
        transceiver =
          transceivers.find(
            (candidate) =>
              candidate.mid !== null &&
              candidate.receiver &&
              candidate.receiver.track &&
              candidate.receiver.track.kind === mediaKind &&
              !assigned.has(candidate.sender)
          ) || null;
      }

      if (!transceiver) {
        // A sender from an older connection can still be updated.
        if (knownSender) {
          this.replaceSenderTrack(knownSender, role);
        }
        continue;
      }

      // A musician answers with sendrecv on all lines, even when the camera
      // or instrument is off. That lets a later device turn-on use
      // replaceTrack() without another offer/answer round. Viewers stay
      // receive-only.
      if (this.localStream && transceiver.direction !== 'sendrecv') {
        try {
          transceiver.direction = 'sendrecv';
        } catch (error) {
          // Keep the direction negotiated by the browser.
        }
      }

      const sender = transceiver.sender;
      entry.senders[role] = sender;
      assigned.add(sender);
      this.replaceSenderTrack(sender, role);

      if (this.localStream && typeof sender.setStreams === 'function') {
        try {
          sender.setStreams(this.localStream);
        } catch (error) {
          // Track ids are still handled by the remote peer's MediaStream.
        }
      }
    }
  }

  replaceSenderTrack(sender, role) {
    const nextTrack = this.localTrack(role);
    let currentTrack = null;
    try {
      currentTrack = sender.track;
    } catch (error) {
      currentTrack = null;
    }
    if (currentTrack === nextTrack) return;

    sender.replaceTrack(nextTrack).catch((error) => {
      console.warn(`[JamCast] Could not replace the ${role} track:`, error);
      this.emit('change');
    });
  }

  async offerTo(peerId) {
    const entry = this.peers.get(peerId);
    if (!entry || entry.pc) return;

    const pc = this.createPeerConnection(entry, true);
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.sendDescription(entry, pc.localDescription);
  }

  async handleSignal(payload) {
    if (!payload || !payload.from || !payload.data) return;
    const { from, data } = payload;

    let entry = this.peers.get(from);
    if (!entry) {
      entry = this.addPeerMeta({ id: from });
      this.emit('change');
    }

    if (data.description) {
      const description = data.description;

      if (description.type === 'offer') {
        if (!entry.pc) this.createPeerConnection(entry, false);
        const pc = entry.pc;

        // The joining peer only answers. This rollback covers a peer that has
        // not yet processed a previous close and reconnect.
        if (pc.signalingState !== 'stable') {
          await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
        }

        await pc.setRemoteDescription(description);
        this.syncSenders(entry);

        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.sendDescription(entry, pc.localDescription);
        await this.flushCandidates(entry);
        return;
      }

      if (description.type === 'answer' && entry.pc) {
        if (entry.pc.signalingState === 'have-local-offer') {
          await entry.pc.setRemoteDescription(description);
          await this.flushCandidates(entry);
        }
        return;
      }
    }

    if (data.candidate) {
      if (entry.pc && entry.pc.remoteDescription) {
        await entry.pc.addIceCandidate(data.candidate).catch(() => {});
      } else {
        entry.pendingCandidates.push(data.candidate);
      }
    }
  }

  async flushCandidates(entry) {
    if (!entry.pc || !entry.pc.remoteDescription) return;
    const queued = entry.pendingCandidates;
    entry.pendingCandidates = [];
    for (const candidate of queued) {
      await entry.pc.addIceCandidate(candidate).catch(() => {});
    }
  }
}
