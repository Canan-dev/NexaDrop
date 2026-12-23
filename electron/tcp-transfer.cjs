const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_TCP_PORT = 55443;
const HIGH_WATER_MARK = 4 * 1024 * 1024; // 4 MB streaming buffer for fast disk-to-disk throughput

function sanitizeFileName(name) {
  const base = path.basename(String(name || 'file')).replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim();
  return base || 'nexadrop-file';
}

function resolveSafeTargetPath(baseDir, relativePath, fallbackName) {
  const safeBase = path.resolve(baseDir);
  let targetRel = '';
  if (relativePath && typeof relativePath === 'string') {
    const parts = relativePath
      .split(/[\\/]+/)
      .filter((p) => p && p !== '.' && p !== '..')
      .map((p) => p.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim())
      .filter(Boolean);
    if (parts.length > 0) {
      targetRel = path.join(...parts);
    }
  }
  if (!targetRel) {
    targetRel = sanitizeFileName(fallbackName);
  }
  let resolved = path.resolve(safeBase, targetRel);
  if (!resolved.startsWith(safeBase + path.sep) && resolved !== safeBase) {
    resolved = path.join(safeBase, sanitizeFileName(fallbackName));
  }
  // Ensure parent dir exists
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  // Avoid overwriting existing files
  if (fs.existsSync(resolved)) {
    const ext = path.extname(resolved);
    const stem = path.basename(resolved, ext);
    const dir = path.dirname(resolved);
    let idx = 1;
    while (fs.existsSync(resolved) && idx < 10000) {
      resolved = path.join(dir, `${stem} (${idx})${ext}`);
      idx++;
    }
  }
  return resolved;
}

class TcpTransferEngine {
  constructor({ port = DEFAULT_TCP_PORT, getDownloadDir, onEvent } = {}) {
    this.port = port;
    this.getDownloadDir = getDownloadDir;
    this.onEvent = onEvent || (() => {});
    this.server = null;
    this.listening = false;
    this.lastError = null;
    this.authorizedOffers = new Map(); // offerId -> { totalBytes, files, expiresAt, saveDir }
    this.activeSockets = new Map(); // offerId -> net.Socket
  }

  authorizeOffer(offerId, { files = [], totalBytes = 0, saveDir } = {}) {
    this.authorizedOffers.set(offerId, {
      files,
      totalBytes,
      saveDir: saveDir || this.getDownloadDir(),
      expiresAt: Date.now() + 10 * 60 * 1000
    });
  }

  revokeOffer(offerId) {
    this.authorizedOffers.delete(offerId);
    const sock = this.activeSockets.get(offerId);
    if (sock) {
      try {
        sock.destroy();
      } catch {}
      this.activeSockets.delete(offerId);
    }
  }

  start() {
    if (this.server) return Promise.resolve({ ok: true, port: this.port });

    return new Promise((resolve) => {
      const server = net.createServer((socket) => {
        socket.setNoDelay(true);
        this._handleIncomingSocket(socket);
      });

      server.on('error', (err) => {
        this.lastError = err.message;
        this.listening = false;
        this.onEvent('tcp:status', { listening: false, port: this.port, error: err.message });
        resolve({ ok: false, port: this.port, error: err.message });
      });

      server.listen(this.port, '0.0.0.0', () => {
        this.server = server;
        this.listening = true;
        this.lastError = null;
        this.onEvent('tcp:status', { listening: true, port: this.port, error: null });
        resolve({ ok: true, port: this.port });
      });
    });
  }

  stop() {
    for (const sock of this.activeSockets.values()) {
      try {
        sock.destroy();
      } catch {}
    }
    this.activeSockets.clear();
    if (this.server) {
      this.server.close();
      this.server = null;
      this.listening = false;
    }
  }

  getStatus() {
    return {
      listening: this.listening,
      port: this.port,
      error: this.lastError
    };
  }

  /**
   * Protocol framing (supports arbitrary file sizes with zero RAM accumulation):
   * Each file frame:
   *   [4 bytes UInt32BE headerLength][headerLength bytes JSON UTF-8][file.size raw bytes]
   * Header JSON: { type: 'file', offerId, index, totalFiles, name, size, relativePath, totalSize }
   * End frame:
   *   [4 bytes UInt32BE headerLength][JSON: { type: 'done', offerId }]
   */
  _handleIncomingSocket(socket) {
    let state = 'header_len'; // 'header_len' | 'header' | 'body'
    let buffer = Buffer.alloc(0);
    let expectedHeaderLen = 0;
    let remainingFileBytes = 0;
    let currentWriteStream = null;
    let currentOfferId = null;
    let currentFilePath = null;
    let totalBytesReceived = 0;
    let offerTotalBytes = 0;
    let startedAt = Date.now();
    let lastProgressAt = 0;
    let savedFiles = [];
    const pendingWrites = [];
    let authorized = null;

    const failAndClose = (reason) => {
      if (currentWriteStream) {
        currentWriteStream.destroy();
        currentWriteStream = null;
      }
      if (currentOfferId) {
        this.onEvent('tcp:error', { offerId: currentOfferId, error: reason });
        this.activeSockets.delete(currentOfferId);
      }
      try {
        socket.destroy();
      } catch {}
    };

    const emitProgress = (currentFile, force = false) => {
      const now = Date.now();
      if (!force && now - lastProgressAt < 100) return;
      lastProgressAt = now;
      const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
      const speedBps = totalBytesReceived / elapsedSec;
      const percent = offerTotalBytes > 0 ? Math.min(100, (totalBytesReceived / offerTotalBytes) * 100) : 100;
      const remainingBytes = Math.max(0, offerTotalBytes - totalBytesReceived);
      const etaSeconds =
        offerTotalBytes > 0 && speedBps > 0 && remainingBytes > 0
          ? remainingBytes / speedBps
          : remainingBytes === 0 && offerTotalBytes > 0
          ? 0
          : null;
      this.onEvent('tcp:progress', {
        offerId: currentOfferId,
        direction: 'receive',
        transferredBytes: totalBytesReceived,
        totalBytes: offerTotalBytes,
        percent,
        speedBps,
        etaSeconds,
        currentFile
      });
    };

    const processBuffer = () => {
      while (true) {
        if (state === 'header_len') {
          if (buffer.length < 4) return;
          expectedHeaderLen = buffer.readUInt32BE(0);
          buffer = buffer.subarray(4);
          if (expectedHeaderLen === 0 || expectedHeaderLen > 1024 * 1024) {
            return failAndClose('Invalid frame header length');
          }
          state = 'header';
        }

        if (state === 'header') {
          if (buffer.length < expectedHeaderLen) return;
          const headerBuf = buffer.subarray(0, expectedHeaderLen);
          buffer = buffer.subarray(expectedHeaderLen);
          let header;
          try {
            header = JSON.parse(headerBuf.toString('utf8'));
          } catch {
            return failAndClose('Invalid JSON header');
          }

          if (!header.offerId) {
            return failAndClose('Missing offerId');
          }

          // Strict consent gate check on raw TCP port too!
          if (!authorized) {
            const auth = this.authorizedOffers.get(header.offerId);
            if (!auth || auth.expiresAt <= Date.now()) {
              return failAndClose('Transfer rejected: offer was not accepted by receiver.');
            }
            authorized = auth;
            currentOfferId = header.offerId;
            this.activeSockets.set(currentOfferId, socket);
            offerTotalBytes = Number(header.totalSize) || auth.totalBytes || 0;
            startedAt = Date.now();
          }

          if (header.type === 'done') {
            Promise.all(pendingWrites).then(() => {
              this.authorizedOffers.delete(currentOfferId);
              this.activeSockets.delete(currentOfferId);
              this.onEvent('tcp:complete', {
                offerId: currentOfferId,
                direction: 'receive',
                totalBytes: totalBytesReceived,
                durationMs: Date.now() - startedAt,
                savedFiles
              });
              if (!socket.destroyed) {
                socket.write(JSON.stringify({ ok: true, receivedBytes: totalBytesReceived }) + '\n');
                socket.end();
              }
            });
            return;
          }

          if (header.type === 'file') {
            const targetPath = resolveSafeTargetPath(
              authorized.saveDir,
              header.relativePath,
              header.name
            );
            currentFilePath = targetPath;
            savedFiles.push({
              name: header.name,
              path: targetPath,
              size: Number(header.size) || 0
            });
            remainingFileBytes = Math.max(0, Number(header.size) || 0);
            currentWriteStream = fs.createWriteStream(targetPath, { highWaterMark: HIGH_WATER_MARK });
            currentWriteStream.on('error', (err) => failAndClose(err.message));

            if (remainingFileBytes === 0) {
              currentWriteStream.end();
              currentWriteStream = null;
              emitProgress(header.name, true);
              state = 'header_len';
            } else {
              state = 'body';
            }
            continue;
          }

          return failAndClose('Unknown frame type');
        }

        if (state === 'body') {
          if (buffer.length === 0) return;
          const chunkSize = Math.min(remainingFileBytes, buffer.length);
          const chunk = buffer.subarray(0, chunkSize);
          buffer = buffer.subarray(chunkSize);
          remainingFileBytes -= chunkSize;
          totalBytesReceived += chunkSize;

          if (currentWriteStream) {
            const canContinue = currentWriteStream.write(chunk);
            if (!canContinue && remainingFileBytes > 0) {
              socket.pause();
              currentWriteStream.once('drain', () => {
                if (!socket.destroyed) socket.resume();
              });
            }
          }

          emitProgress(path.basename(currentFilePath || ''), remainingFileBytes === 0);

          if (remainingFileBytes === 0) {
            if (currentWriteStream) {
              const streamToClose = currentWriteStream;
              currentWriteStream = null;
              pendingWrites.push(
                new Promise((resClose) => {
                  streamToClose.once('finish', resClose);
                  streamToClose.once('error', resClose);
                  streamToClose.end();
                })
              );
            }
            state = 'header_len';
            continue;
          }
          return;
        }
      }
    };

    socket.on('data', (chunk) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      processBuffer();
    });

    socket.on('error', (err) => {
      failAndClose(err.message);
    });

    socket.on('close', () => {
      if (currentWriteStream) {
        currentWriteStream.destroy();
        currentWriteStream = null;
      }
      if (currentOfferId) {
        this.activeSockets.delete(currentOfferId);
      }
    });
  }

  /**
   * Sender: streams local files straight from disk over raw TCP port 55443 using fs.createReadStream.
   */
  sendFiles({ offerId, host, port = DEFAULT_TCP_PORT, files = [] }) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host, port });
      socket.setNoDelay(true);
      this.activeSockets.set(offerId, socket);

      const totalSize = files.reduce((sum, f) => sum + (Number(f.size) || 0), 0);
      let transferredBytes = 0;
      const startedAt = Date.now();
      let lastProgressAt = 0;
      let aborted = false;

      const writeFrameHeader = (obj) => {
        const jsonBuf = Buffer.from(JSON.stringify(obj), 'utf8');
        const lenBuf = Buffer.allocUnsafe(4);
        lenBuf.writeUInt32BE(jsonBuf.length, 0);
        socket.write(lenBuf);
        socket.write(jsonBuf);
      };

      const emitProgress = (currentFile, force = false) => {
        const now = Date.now();
        if (!force && now - lastProgressAt < 100) return;
        lastProgressAt = now;
        const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
        const speedBps = transferredBytes / elapsedSec;
        const percent = totalSize > 0 ? Math.min(100, (transferredBytes / totalSize) * 100) : 100;
        const remainingBytes = Math.max(0, totalSize - transferredBytes);
        const etaSeconds =
          totalSize > 0 && speedBps > 0 && remainingBytes > 0
            ? remainingBytes / speedBps
            : remainingBytes === 0 && totalSize > 0
            ? 0
            : null;
        this.onEvent('tcp:progress', {
          offerId,
          direction: 'send',
          transferredBytes,
          totalBytes: totalSize,
          percent,
          speedBps,
          etaSeconds,
          currentFile
        });
      };

      socket.once('error', (err) => {
        aborted = true;
        this.activeSockets.delete(offerId);
        this.onEvent('tcp:error', { offerId, error: err.message });
        reject(err);
      });

      socket.once('connect', async () => {
        try {
          for (let i = 0; i < files.length; i++) {
            if (aborted || socket.destroyed) throw new Error('Transfer cancelled');
            const f = files[i];
            const stat = fs.statSync(f.path);
            writeFrameHeader({
              type: 'file',
              offerId,
              index: i,
              totalFiles: files.length,
              name: f.name || path.basename(f.path),
              size: stat.size,
              relativePath: f.relativePath || '',
              totalSize
            });

            await new Promise((resFile, rejFile) => {
              const rs = fs.createReadStream(f.path, { highWaterMark: HIGH_WATER_MARK });
              rs.on('data', (chunk) => {
                if (aborted || socket.destroyed) {
                  rs.destroy();
                  return rejFile(new Error('Transfer cancelled'));
                }
                transferredBytes += chunk.length;
                const ok = socket.write(chunk);
                if (!ok) {
                  rs.pause();
                  socket.once('drain', () => rs.resume());
                }
                emitProgress(f.name || path.basename(f.path));
              });
              rs.on('end', () => {
                emitProgress(f.name || path.basename(f.path), true);
                resFile();
              });
              rs.on('error', rejFile);
            });
          }

          writeFrameHeader({ type: 'done', offerId });
          socket.end();
          this.activeSockets.delete(offerId);
          const result = {
            offerId,
            direction: 'send',
            totalBytes: transferredBytes,
            durationMs: Date.now() - startedAt
          };
          this.onEvent('tcp:complete', result);
          resolve(result);
        } catch (err) {
          aborted = true;
          this.activeSockets.delete(offerId);
          try {
            socket.destroy();
          } catch {}
          this.onEvent('tcp:error', { offerId, error: err.message });
          reject(err);
        }
      });
    });
  }
}

module.exports = { TcpTransferEngine, DEFAULT_TCP_PORT };
