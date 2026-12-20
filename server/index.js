import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function getLocalAddresses() {
  const interfaces = os.networkInterfaces();
  const ips = [];
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      if (addr.family === 'IPv4' && !addr.internal) {
        ips.push({ name, address: addr.address });
      }
    }
  }
  return ips;
}

function generatePin() {
  const num = crypto.randomInt(0, 1000000);
  return String(num).padStart(6, '0');
}

function sanitizeProfile(profile = {}) {
  return {
    id: typeof profile.id === 'string' && profile.id.length <= 128 ? profile.id : crypto.randomUUID(),
    name: typeof profile.name === 'string' ? profile.name.trim().slice(0, 48) || 'NexaDrop User' : 'NexaDrop User',
    phone: typeof profile.phone === 'string' ? profile.phone.trim().slice(0, 28) : '',
    photo: typeof profile.photo === 'string' && profile.photo.length <= 450000 ? profile.photo : '',
    deviceName: typeof profile.deviceName === 'string' ? profile.deviceName.trim().slice(0, 48) : os.hostname(),
    deviceType: profile.deviceType === 'desktop' ? 'desktop' : 'web',
    platform: typeof profile.platform === 'string' ? profile.platform.slice(0, 32) : 'Web',
    tcpPort: typeof profile.tcpPort === 'number' ? profile.tcpPort : null,
    localIps: Array.isArray(profile.localIps) ? profile.localIps.slice(0, 8) : [],
    syncedDeviceIds: Array.isArray(profile.syncedDeviceIds) ? profile.syncedDeviceIds.slice(0, 50) : []
  };
}

export function startServer(options = {}) {
  const preferredPort = Number(options.port || process.env.PORT || 3000);
  const host = options.host || '0.0.0.0';
  const distDir = options.distDir || path.resolve(__dirname, '../dist');
  const publicDir = options.publicDir || path.resolve(__dirname, '../public');
  const tcpPort = Number(options.tcpPort || process.env.NEXADROP_TCP_PORT || 55443);

  const app = express();
  app.use(express.json({ limit: '2mb' }));

  // Basic CORS for local dev and cross-origin LAN sync
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  // In-memory state
  const peers = new Map(); // peerId -> { ws, profile, remoteIp, connectedAt }
  const syncTokens = new Map(); // pin -> { profile, sourcePeerId, createdAt, expiresAt }
  const activeOffers = new Map(); // offerId -> { senderId, receiverId, status, createdAt }

  // Prune expired sync PINs every 30s
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [pin, entry] of syncTokens.entries()) {
      if (entry.expiresAt <= now) syncTokens.delete(pin);
    }
    for (const [offerId, offer] of activeOffers.entries()) {
      if (now - offer.createdAt > 10 * 60 * 1000) activeOffers.delete(offerId);
    }
  }, 30000);
  cleanupTimer.unref?.();

  let actualPort = preferredPort;

  app.get('/api/info', (req, res) => {
    const addresses = getLocalAddresses();
    const urls = addresses.map((a) => `http://${a.address}:${actualPort}`);
    res.json({
      app: 'NexaDrop',
      vendor: 'Nexa Tech',
      port: actualPort,
      tcpPort,
      hostname: os.hostname(),
      addresses,
      urls,
      primaryUrl: urls[0] || `http://localhost:${actualPort}`,
      peerCount: peers.size
    });
  });

  // Create a 6-digit PIN + QR token for "Sync Profile to Another Device"
  app.post('/api/sync/create', (req, res) => {
    const profile = sanitizeProfile(req.body?.profile || {});
    let pin = generatePin();
    let tries = 0;
    while (syncTokens.has(pin) && tries < 10) {
      pin = generatePin();
      tries++;
    }
    const expiresAt = Date.now() + 5 * 60 * 1000; // 5 minutes
    syncTokens.set(pin, {
      profile: {
        id: profile.id,
        name: profile.name,
        phone: profile.phone,
        photo: profile.photo
      },
      sourcePeerId: profile.id,
      createdAt: Date.now(),
      expiresAt
    });
    const addresses = getLocalAddresses();
    const primaryBase = addresses[0]
      ? `http://${addresses[0].address}:${actualPort}`
      : `http://localhost:${actualPort}`;
    res.json({
      pin,
      expiresAt,
      syncUrl: `${primaryBase}/?sync=${pin}`
    });
  });

  // Claim a 6-digit PIN to mirror Name, Phone, and Photo to a guest device
  app.post('/api/sync/claim', (req, res) => {
    const pin = String(req.body?.pin || '').replace(/\D/g, '');
    if (pin.length !== 6) {
      return res.status(400).json({ error: 'Please enter a valid 6-digit PIN.' });
    }
    const entry = syncTokens.get(pin);
    if (!entry || entry.expiresAt <= Date.now()) {
      syncTokens.delete(pin);
      return res.status(404).json({ error: 'PIN expired or not found. Generate a new code.' });
    }
    const claimerId = typeof req.body?.claimerId === 'string' ? req.body.claimerId : null;
    // Notify the source device that a new device synced with it
    if (entry.sourcePeerId && claimerId && peers.has(entry.sourcePeerId)) {
      const sourcePeer = peers.get(entry.sourcePeerId);
      sendJson(sourcePeer.ws, {
        type: 'sync:linked',
        linkedPeerId: claimerId
      });
    }
    res.json({
      profile: entry.profile,
      sourcePeerId: entry.sourcePeerId
    });
  });

  app.get('/api/health', (req, res) => {
    res.json({ ok: true, uptime: process.uptime(), peers: peers.size });
  });

  // Static files (dist takes priority, fallback to public)
  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir));
  }
  if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir));
  }

  // SPA fallback
  app.use((req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws')) return next();
    const indexPath = path.join(distDir, 'index.html');
    if (fs.existsSync(indexPath)) {
      return res.sendFile(indexPath);
    }
    res.status(200).send('NexaDrop server is running. Run "npm run build" to serve the web UI.');
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 2 * 1024 * 1024 });

  function sendJson(ws, payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(payload));
      } catch {
        // ignore send errors on closed socket
      }
    }
  }

  function buildPeerList(excludeId) {
    const list = [];
    for (const [id, peer] of peers.entries()) {
      if (id === excludeId) continue;
      list.push({
        ...peer.profile,
        remoteIp: peer.remoteIp,
        connectedAt: peer.connectedAt
      });
    }
    return list;
  }

  function broadcastPeers() {
    for (const [id, peer] of peers.entries()) {
      sendJson(peer.ws, {
        type: 'peers:update',
        peers: buildPeerList(id)
      });
    }
  }

  wss.on('connection', (ws, req) => {
    const remoteIpRaw = req.socket.remoteAddress || '';
    const remoteIp = remoteIpRaw.replace(/^::ffff:/, '');
    let currentPeerId = null;

    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      switch (msg.type) {
        case 'peer:announce': {
          const profile = sanitizeProfile(msg.profile || {});
          currentPeerId = profile.id;
          // If reconnecting with same peer id, clean old socket quietly
          const existing = peers.get(currentPeerId);
          if (existing && existing.ws !== ws && existing.ws.readyState === WebSocket.OPEN) {
            try {
              existing.ws.close(1000, 'Replaced by new connection');
            } catch {}
          }
          peers.set(currentPeerId, {
            ws,
            profile,
            remoteIp,
            connectedAt: existing?.connectedAt || Date.now()
          });
          sendJson(ws, {
            type: 'peer:registered',
            peerId: currentPeerId,
            peers: buildPeerList(currentPeerId),
            serverInfo: {
              port: actualPort,
              tcpPort,
              addresses: getLocalAddresses()
            }
          });
          broadcastPeers();
          break;
        }

        case 'peer:update': {
          if (!currentPeerId || !peers.has(currentPeerId)) return;
          const entry = peers.get(currentPeerId);
          entry.profile = sanitizeProfile({ ...entry.profile, ...(msg.profile || {}), id: currentPeerId });
          broadcastPeers();
          break;
        }

        // STRICT CONSENT GATE: Metadata-only offer. Zero file bytes ever pass through this event.
        case 'transfer:offer': {
          if (!currentPeerId || !peers.has(currentPeerId)) return;
          const targetId = msg.targetId;
          const target = peers.get(targetId);
          if (!target) {
            sendJson(ws, {
              type: 'transfer:error',
              offerId: msg.offerId,
              error: 'Recipient is no longer nearby.'
            });
            return;
          }
          const sender = peers.get(currentPeerId);
          const offerId = typeof msg.offerId === 'string' ? msg.offerId : crypto.randomUUID();
          const files = Array.isArray(msg.files)
            ? msg.files.slice(0, 5000).map((f) => ({
                id: String(f.id || crypto.randomUUID()),
                name: String(f.name || 'file').slice(0, 255),
                size: Math.max(0, Number(f.size) || 0),
                type: String(f.type || 'application/octet-stream').slice(0, 128),
                relativePath: f.relativePath ? String(f.relativePath).slice(0, 512) : ''
              }))
            : [];
          const totalSize = files.reduce((sum, f) => sum + f.size, 0);

          activeOffers.set(offerId, {
            senderId: currentPeerId,
            receiverId: targetId,
            status: 'pending',
            createdAt: Date.now()
          });

          sendJson(target.ws, {
            type: 'transfer:offer',
            offerId,
            senderId: currentPeerId,
            senderName: sender.profile.name,
            senderPhone: sender.profile.phone,
            senderPhoto: sender.profile.photo,
            senderDeviceName: sender.profile.deviceName,
            senderDeviceType: sender.profile.deviceType,
            senderIp: sender.remoteIp,
            files,
            totalSize,
            thumbnail: typeof msg.thumbnail === 'string' && msg.thumbnail.length <= 200000 ? msg.thumbnail : ''
          });
          break;
        }

        case 'transfer:accept': {
          if (!currentPeerId) return;
          const offer = activeOffers.get(msg.offerId);
          if (!offer || offer.receiverId !== currentPeerId) return;
          offer.status = 'accepted';
          const sender = peers.get(offer.senderId);
          const receiver = peers.get(currentPeerId);
          if (sender) {
            sendJson(sender.ws, {
              type: 'transfer:accept',
              offerId: msg.offerId,
              receiverId: currentPeerId,
              mode: msg.mode === 'tcp' ? 'tcp' : 'webrtc',
              tcpHost: msg.tcpHost || receiver?.remoteIp || '',
              tcpPort: typeof msg.tcpPort === 'number' ? msg.tcpPort : null,
              autoAccepted: Boolean(msg.autoAccepted)
            });
          }
          break;
        }

        case 'transfer:decline': {
          if (!currentPeerId) return;
          const offer = activeOffers.get(msg.offerId);
          if (!offer || offer.receiverId !== currentPeerId) return;
          offer.status = 'declined';
          const sender = peers.get(offer.senderId);
          if (sender) {
            sendJson(sender.ws, {
              type: 'transfer:decline',
              offerId: msg.offerId,
              receiverId: currentPeerId,
              reason: msg.reason || 'Declined'
            });
          }
          activeOffers.delete(msg.offerId);
          break;
        }

        case 'transfer:cancel': {
          if (!currentPeerId) return;
          const targetId = msg.targetId;
          const target = peers.get(targetId);
          if (target) {
            sendJson(target.ws, {
              type: 'transfer:cancel',
              offerId: msg.offerId,
              fromId: currentPeerId
            });
          }
          activeOffers.delete(msg.offerId);
          break;
        }

        case 'transfer:complete': {
          if (!currentPeerId) return;
          const targetId = msg.targetId;
          const target = peers.get(targetId);
          if (target) {
            sendJson(target.ws, {
              type: 'transfer:complete',
              offerId: msg.offerId,
              fromId: currentPeerId,
              totalBytes: Number(msg.totalBytes) || 0,
              durationMs: Number(msg.durationMs) || 0
            });
          }
          activeOffers.delete(msg.offerId);
          break;
        }

        case 'transfer:progress': {
          if (!currentPeerId) return;
          const target = peers.get(msg.targetId);
          if (target) {
            sendJson(target.ws, {
              type: 'transfer:progress',
              offerId: msg.offerId,
              fromId: currentPeerId,
              percent: Number(msg.percent) || 0,
              speedBps: Number(msg.speedBps) || 0,
              transferredBytes: Number(msg.transferredBytes) || 0,
              totalBytes: Number(msg.totalBytes) || 0,
              currentFile: String(msg.currentFile || '')
            });
          }
          break;
        }

        // WebRTC signaling relay (SDP offer/answer & ICE candidates)
        case 'webrtc:offer':
        case 'webrtc:answer':
        case 'webrtc:ice': {
          if (!currentPeerId) return;
          const target = peers.get(msg.targetId);
          if (target) {
            sendJson(target.ws, {
              ...msg,
              fromId: currentPeerId
            });
          }
          break;
        }

        case 'ping': {
          sendJson(ws, { type: 'pong', ts: Date.now() });
          break;
        }
      }
    });

    ws.on('close', () => {
      if (currentPeerId) {
        const entry = peers.get(currentPeerId);
        if (entry && entry.ws === ws) {
          peers.delete(currentPeerId);
          broadcastPeers();
        }
      }
    });
  });

  // Heartbeat to prune dead sockets
  const heartbeat = setInterval(() => {
    for (const [id, peer] of peers.entries()) {
      if (!peer.ws.isAlive) {
        try {
          peer.ws.terminate();
        } catch {}
        peers.delete(id);
        continue;
      }
      peer.ws.isAlive = false;
      try {
        peer.ws.ping();
      } catch {}
    }
  }, 25000);
  heartbeat.unref?.();

  return new Promise((resolve, reject) => {
    const tryListen = (portToTry) => {
      server.once('error', (err) => {
        if (err.code === 'EADDRINUSE' && portToTry === preferredPort && options.allowPortFallback !== false) {
          tryListen(0);
        } else {
          reject(err);
        }
      });

      server.listen(portToTry, host, () => {
        const addr = server.address();
        actualPort = typeof addr === 'object' && addr ? addr.port : portToTry;
        resolve({
          server,
          wss,
          port: actualPort,
          close: () =>
            new Promise((resClose) => {
              clearInterval(heartbeat);
              clearInterval(cleanupTimer);
              wss.close(() => {
                server.close(() => resClose());
              });
            })
        });
      });
    };

    tryListen(preferredPort);
  });
}

// Run directly when executed via `node server/index.js`
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  startServer()
    .then(({ port }) => {
      const ips = getLocalAddresses();
      console.log(`\n  NexaDrop by Nexa Tech — Signaling & PWA Server running`);
      console.log(`  Local:   http://localhost:${port}`);
      for (const ip of ips) {
        console.log(`  Network: http://${ip.address}:${port} (${ip.name})`);
      }
      console.log('');
    })
    .catch((err) => {
      console.error('Failed to start NexaDrop server:', err);
      process.exit(1);
    });
}
