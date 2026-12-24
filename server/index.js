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

export const UNIFIED_ROOM = 'nexadrop-live';

export function normalizeRoom() {
  // Unified room so devices on Wi-Fi and mobile data see each other immediately
  return UNIFIED_ROOM;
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

function computeAppVersion(distDir, publicDir) {
  const hash = crypto.createHash('sha256');
  hash.update(String(Date.now()));
  for (const dir of [distDir, publicDir]) {
    if (!fs.existsSync(dir)) continue;
    try {
      const files = ['index.html', 'style.css', 'app.js', 'sw.js'];
      for (const file of files) {
        const full = path.join(dir, file);
        if (fs.existsSync(full)) hash.update(fs.readFileSync(full));
      }
    } catch {}
  }
  return hash.digest('hex').slice(0, 12);
}

export function startServer(options = {}) {
  const preferredPort = Number(options.port || process.env.PORT || 3000);
  const host = options.host || '0.0.0.0';
  const distDir = options.distDir || path.resolve(__dirname, '../dist');
  const publicDir = options.publicDir || path.resolve(__dirname, '../public');
  const tcpPort = Number(options.tcpPort || process.env.NEXADROP_TCP_PORT || 55443);
  const APP_VERSION = computeAppVersion(distDir, publicDir);

  const app = express();
  app.use(express.json({ limit: '2mb' }));

  // Basic CORS for local dev and cross-origin LAN sync
  app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,X-File-Name,X-File-Size,X-File-Mime');
    if (req.method === 'OPTIONS') return res.sendStatus(204);
    next();
  });

  // In-memory state
  const peers = new Map(); // peerId -> { ws, profile, remoteIp, connectedAt }
  const activeOffers = new Map(); // offerId -> { senderId, receiverId, status, createdAt }
  const httpRelayStreams = new Map(); // `${offerId}:${fileIndex}` -> { uploadReq, uploadRes, downloadRes, timer, meta, done }

  const cleanupRelayKey = (key) => {
    const entry = httpRelayStreams.get(key);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    httpRelayStreams.delete(key);
  };

  // Prune stale offers every 30s (keep accepted offers alive up to 30 min for large videos / backgrounding)
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [offerId, offer] of activeOffers.entries()) {
      const ttl = offer.status === 'accepted' ? 30 * 60 * 1000 : 10 * 60 * 1000;
      if (now - offer.createdAt > ttl) activeOffers.delete(offerId);
    }
  }, 30000);
  cleanupTimer.unref?.();

  const hasActiveOffer = (peerId) => {
    for (const offer of activeOffers.values()) {
      if (offer.status === 'accepted' && (offer.senderId === peerId || offer.receiverId === peerId)) {
        return true;
      }
    }
    return false;
  };

  let actualPort = preferredPort;

  app.get('/api/info', (req, res) => {
    const addresses = getLocalAddresses();
    const urls = addresses.map((a) => `http://${a.address}:${actualPort}`);
    res.json({
      app: 'NexaDrop',
      port: actualPort,
      tcpPort,
      hostname: os.hostname(),
      addresses,
      urls,
      primaryUrl: urls[0] || `http://localhost:${actualPort}`,
      peerCount: peers.size
    });
  });

  app.get('/health', (req, res) => {
    res.status(200).json({ status: 'ok', uptime: process.uptime() });
  });

  app.get('/version', (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.json({ version: APP_VERSION });
  });

  app.get('/api/health', (req, res) => {
    res.json({ ok: true, uptime: process.uptime(), peers: peers.size });
  });

  // Zero-RAM HTTP streaming pipe for large videos & files (consent-gated via activeOffers)
  const startPipeIfReady = (key) => {
    const entry = httpRelayStreams.get(key);
    if (!entry || entry.piping || !entry.uploadReq || !entry.downloadRes) return;
    entry.piping = true;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }

    const { uploadReq, uploadRes, downloadRes, meta } = entry;
    const safeName = path.basename(String(meta.name || 'nexadrop-file')).replace(/[\r\n"]/g, '_');
    const encodedName = encodeURIComponent(safeName);

    downloadRes.status(200);
    downloadRes.setHeader('Content-Type', meta.mime || 'application/octet-stream');
    downloadRes.setHeader('Content-Disposition', `attachment; filename="${safeName}"; filename*=UTF-8''${encodedName}`);
    downloadRes.setHeader('Cache-Control', 'no-store');
    downloadRes.setHeader('X-Accel-Buffering', 'no');
    if (meta.size > 0) {
      downloadRes.setHeader('Content-Length', String(meta.size));
    }

    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      cleanupRelayKey(key);
      if (err) {
        if (!uploadRes.headersSent) uploadRes.status(502).json({ ok: false, error: err.message });
        else try { uploadRes.end(); } catch {}
        if (!downloadRes.writableEnded) try { downloadRes.destroy(err); } catch {}
        return;
      }
      if (!uploadRes.headersSent) uploadRes.json({ ok: true });
    };

    uploadReq.on('error', finish);
    uploadReq.on('aborted', () => finish(new Error('Sender cancelled upload')));
    downloadRes.on('error', finish);
    downloadRes.on('close', () => {
      if (!downloadRes.writableEnded) finish(new Error('Receiver closed download'));
    });
    downloadRes.on('finish', () => finish(null));

    uploadReq.pipe(downloadRes);
  };

  app.put('/api/relay/:offerId/:fileIndex', (req, res) => {
    const { offerId, fileIndex } = req.params;
    const offer = activeOffers.get(offerId);
    if (!offer || offer.status !== 'accepted') {
      req.resume();
      return res.status(403).json({ ok: false, error: 'Offer not accepted' });
    }

    const key = `${offerId}:${fileIndex}`;
    const name = String(req.query.name || req.headers['x-file-name'] || 'nexadrop-file');
    const size = Math.max(0, Number(req.query.size || req.headers['x-file-size'] || 0));
    const mime = String(req.query.mime || req.headers['x-file-mime'] || 'application/octet-stream');

    let entry = httpRelayStreams.get(key);
    if (!entry) {
      entry = { uploadReq: null, uploadRes: null, downloadRes: null, timer: null, meta: { name, size, mime }, piping: false };
      httpRelayStreams.set(key, entry);
      entry.timer = setTimeout(() => {
        if (!entry.piping) {
          cleanupRelayKey(key);
          if (!res.headersSent) res.status(504).json({ ok: false, error: 'Receiver timed out' });
        }
      }, 120000);
    } else {
      entry.meta = { name, size, mime };
    }

    entry.uploadReq = req;
    entry.uploadRes = res;
    req.setTimeout(0);
    res.setTimeout(0);
    startPipeIfReady(key);
  });

  app.get('/api/relay/:offerId/:fileIndex', (req, res) => {
    const { offerId, fileIndex } = req.params;
    const offer = activeOffers.get(offerId);
    if (!offer || offer.status !== 'accepted') {
      return res.status(403).send('Offer not accepted');
    }

    const key = `${offerId}:${fileIndex}`;
    const name = String(req.query.name || 'nexadrop-file');
    const size = Math.max(0, Number(req.query.size || 0));
    const mime = String(req.query.mime || 'application/octet-stream');

    let entry = httpRelayStreams.get(key);
    if (!entry) {
      entry = { uploadReq: null, uploadRes: null, downloadRes: null, timer: null, meta: { name, size, mime }, piping: false };
      httpRelayStreams.set(key, entry);
      entry.timer = setTimeout(() => {
        if (!entry.piping) {
          cleanupRelayKey(key);
          if (!res.headersSent) res.status(504).send('Sender timed out');
        }
      }, 120000);
    } else if (!entry.meta.name && name) {
      entry.meta = { name, size, mime };
    }

    entry.downloadRes = res;
    req.setTimeout(0);
    res.setTimeout(0);
    startPipeIfReady(key);
  });

  // Explicit image/png routes for social link previews & PWA icons
  const servePng = (filename) => (req, res, next) => {
    const distFile = path.join(distDir, filename);
    const pubFile = path.join(publicDir, filename);
    const target = fs.existsSync(distFile) ? distFile : fs.existsSync(pubFile) ? pubFile : null;
    if (!target) return next();
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(target);
  };
  app.get('/og-image.png', servePng('og-image.png'));
  app.get('/icon-512.png', servePng('icon-512.png'));

  const sendIndexHtml = (req, res) => {
    const indexPath = path.join(distDir, 'index.html');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    if (!fs.existsSync(indexPath)) {
      return res.status(200).send('NexaDrop server is running. Run "npm run build" to serve the web UI.');
    }
    const rawProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
    const hostHeader = String(req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim();
    let html = fs.readFileSync(indexPath, 'utf8');
    if (hostHeader) {
      const ogUrl = `${rawProto}://${hostHeader}/og-image.png`;
      html = html.replace(/content="\.?\/og-image\.png"/g, `content="${ogUrl}"`);
    }
    res.type('html').send(html);
  };

  app.get('/', sendIndexHtml);
  app.get('/index.html', sendIndexHtml);

  // Static files (dist takes priority, fallback to public) with no-store on HTML, CSS, JS
  const staticOpts = {
    index: false,
    setHeaders: (res, filePath) => {
      if (/\.(html|css|js|mjs)$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
      } else if (/\.png$/i.test(filePath)) {
        res.setHeader('Content-Type', 'image/png');
      }
    }
  };
  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir, staticOpts));
  }
  if (fs.existsSync(publicDir)) {
    app.use(express.static(publicDir, staticOpts));
  }

  // SPA fallback
  app.use((req, res, next) => {
    if (req.path.startsWith('/api') || req.path.startsWith('/ws') || req.path === '/version' || req.path === '/health') {
      return next();
    }
    return sendIndexHtml(req, res);
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4 * 1024 * 1024 });

  function sendJson(ws, payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify(payload));
      } catch {
        // ignore send errors on closed socket
      }
    }
  }

  function buildPeerList() {
    const list = [];
    for (const [id, peer] of peers.entries()) {
      list.push({
        ...peer.profile,
        id,
        name: peer.profile.name || 'Device',
        phone: peer.profile.phone || '',
        photo: peer.profile.photo || '',
        deviceType: peer.profile.deviceType || 'phone',
        remoteIp: peer.remoteIp,
        connectedAt: peer.connectedAt
      });
    }
    return list;
  }

  function broadcastPeers() {
    const list = buildPeerList();
    const payload = JSON.stringify({ type: 'peers', peers: list });
    for (const peer of peers.values()) {
      if (peer.ws && peer.ws.readyState === WebSocket.OPEN) {
        try {
          peer.ws.send(payload);
        } catch {}
      }
    }
  }

  wss.on('connection', (ws, req) => {
    const remoteIpRaw = req.socket.remoteAddress || '';
    const remoteIp = remoteIpRaw.replace(/^::ffff:/, '');
    const room = normalizeRoom(remoteIp);
    let currentPeerId = null;

    ws.isAlive = true;
    ws.lastPongAt = Date.now();
    ws.on('pong', () => {
      ws.isAlive = true;
      ws.lastPongAt = Date.now();
    });

    // Send server APP_VERSION on every connection / reconnection for zero-reload live updates
    sendJson(ws, { type: 'welcome', version: APP_VERSION });

    ws.on('message', (raw, isBinary) => {
      // Fast-path: raw binary WebSocket relay frames ([1B idLen][offerId][raw file bytes])
      if (isBinary) {
        if (!currentPeerId) return;
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        if (buf.length < 2) return;
        const idLen = buf[0];
        if (idLen === 0 || buf.length < 1 + idLen) return;
        const offerId = buf.subarray(1, 1 + idLen).toString('utf8');
        const offer = activeOffers.get(offerId);
        if (!offer) return;
        const targetId = offer.senderId === currentPeerId ? offer.receiverId : offer.senderId;
        const target = peers.get(targetId);
        if (target && target.ws && target.ws.readyState === WebSocket.OPEN) {
          try {
            target.ws.send(buf, { binary: true });
          } catch {}
        }
        return;
      }

      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg.type !== 'string') return;

      switch (msg.type) {
        case 'join':
        case 'peer:announce': {
          const profile = sanitizeProfile(msg.info || msg.profile || {});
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
          // Reply immediately with welcome + id and broadcast full peer list to everyone
          sendJson(ws, {
            type: 'welcome',
            id: currentPeerId,
            version: APP_VERSION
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

        case 'peer:refresh': {
          if (!currentPeerId || !peers.has(currentPeerId)) return;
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
              etaSeconds: typeof msg.etaSeconds === 'number' ? msg.etaSeconds : null,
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

        // Seamless WebSocket relay fallback for restrictive mobile carrier NATs
        case 'relay:start':
        case 'relay:chunk':
        case 'relay:file-end':
        case 'relay:done':
        case 'relay:http-ready':
        case 'relay:http-done': {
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
          ws.isAlive = true;
          ws.lastPongAt = Date.now();
          sendJson(ws, { type: 'pong', ts: Date.now() });
          break;
        }
      }
    });

    const removeCurrentPeer = () => {
      if (currentPeerId) {
        const entry = peers.get(currentPeerId);
        if (entry && entry.ws === ws) {
          peers.delete(currentPeerId);
          broadcastPeers();
        }
      }
    };

    ws.on('close', removeCurrentPeer);
    ws.on('error', removeCurrentPeer);
  });

  // Heartbeat: 8s for idle peers, 2-minute grace period for peers with an active transfer
  // so switching apps on mobile doesn't kill an in-progress session.
  const heartbeat = setInterval(() => {
    const now = Date.now();
    let pruned = false;
    for (const [id, peer] of peers.entries()) {
      if (!peer.ws.isAlive) {
        const lastSeen = peer.ws.lastPongAt || peer.connectedAt || now;
        if (hasActiveOffer(id) && now - lastSeen < 120000) {
          try {
            peer.ws.ping();
          } catch {}
          continue;
        }
        try {
          peer.ws.terminate();
        } catch {}
        peers.delete(id);
        pruned = true;
        continue;
      }
      peer.ws.isAlive = false;
      try {
        peer.ws.ping();
      } catch {}
    }
    if (pruned) broadcastPeers();
  }, 8000);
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
      console.log(`\n  NexaDrop Server running`);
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
