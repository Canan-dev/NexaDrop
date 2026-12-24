import type { FileMeta } from '../types';

const isLikelySafari =
  typeof navigator !== 'undefined' &&
  /Safari/i.test(navigator.userAgent) &&
  !/Chrome|Chromium|Edg|OPR|Android/i.test(navigator.userAgent);
const isMobileDevice =
  typeof navigator !== 'undefined' &&
  /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);

const SAFE_CHUNK_SIZE = !isLikelySafari && !isMobileDevice ? 256 * 1024 : 64 * 1024; // 256 KB on desktop Chromium, 64 KB safe on Safari/mobile
const MIN_CHUNK_SIZE = 16 * 1024; // 16 KB ultra-safe fallback if a browser rejects larger chunks
const RELAY_CHUNK_SIZE = 128 * 1024; // 128 KB binary WebSocket relay chunks
const MAX_DC_BUFFERED_AMOUNT = !isLikelySafari && !isMobileDevice ? 8 * 1024 * 1024 : 4 * 1024 * 1024;
const DC_BUFFERED_LOW_THRESHOLD = !isLikelySafari && !isMobileDevice ? 2 * 1024 * 1024 : 1 * 1024 * 1024;
const MAX_WS_BUFFERED_AMOUNT = 3 * 1024 * 1024; // 3 MB WS send buffer cap
const WS_BUFFERED_RESUME_AMOUNT = 1 * 1024 * 1024; // Resume pushing WS chunks below 1 MB
const WEBRTC_CONNECT_TIMEOUT_MS = 3500; // Fall back quickly to zero-RAM HTTP streaming pipe if P2P doesn't open
const LARGE_FILE_HTTP_THRESHOLD = 50 * 1024 * 1024; // >= 50 MB: skip in-RAM WebRTC chunks[] & use resumable chunked relay
const RESUME_CHUNK_SIZE = 3 * 1024 * 1024; // 3 MB resumable HTTP chunks
const MAX_CHUNK_RETRIES = 15; // Survives extended app switching & flaky cellular drops
const MAX_HTTP_RETRIES = 3;
const PROGRESS_INTERVAL_MS = 120;
const ACK_INTERVAL_MS = 300;
const BLOB_REVOKE_DELAY_MS = 60_000; // 60s so mobile browsers never abort large video downloads

const RTC_CONFIG: RTCConfiguration = {
  iceCandidatePoolSize: 6,
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    {
      urls: 'turn:openrelay.metered.ca:80',
      username: 'openrelayproject',
      credential: 'openrelayproject'
    },
    {
      urls: 'turn:openrelay.metered.ca:443',
      username: 'openrelayproject',
      credential: 'openrelayproject'
    },
    {
      urls: 'turn:openrelay.metered.ca:443?transport=tcp',
      username: 'openrelayproject',
      credential: 'openrelayproject'
    }
  ]
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeBinaryRelayFrame(offerId: string, chunk: ArrayBuffer): ArrayBuffer {
  const idBytes = textEncoder.encode(offerId);
  const out = new Uint8Array(1 + idBytes.length + chunk.byteLength);
  out[0] = idBytes.length;
  out.set(idBytes, 1);
  out.set(new Uint8Array(chunk), 1 + idBytes.length);
  return out.buffer;
}

function decodeBinaryRelayFrame(buffer: ArrayBuffer): { offerId: string; payload: ArrayBuffer } | null {
  const view = new Uint8Array(buffer);
  if (view.length < 2) return null;
  const idLen = view[0];
  if (idLen === 0 || view.length < 1 + idLen) return null;
  const offerId = textDecoder.decode(view.subarray(1, 1 + idLen));
  const payload = buffer.slice(1 + idLen);
  return { offerId, payload };
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

/** Smooth, honest speed & ETA tracker using exponential moving average. */
class SpeedTracker {
  private lastSampleAt: number;
  private lastSampleBytes = 0;
  private smoothedBps = 0;

  constructor(startedAt = Date.now()) {
    this.lastSampleAt = startedAt;
  }

  sample(transferredBytes: number, totalBytes: number, startedAt: number, now = Date.now()) {
    const dt = (now - this.lastSampleAt) / 1000;
    if (dt >= 0.2 && transferredBytes > this.lastSampleBytes) {
      const db = transferredBytes - this.lastSampleBytes;
      const instantBps = db / dt;
      if (instantBps > 0 && Number.isFinite(instantBps)) {
        this.smoothedBps = this.smoothedBps === 0 ? instantBps : this.smoothedBps * 0.6 + instantBps * 0.4;
      }
      this.lastSampleAt = now;
      this.lastSampleBytes = transferredBytes;
    }

    const elapsedSec = Math.max(0.25, (now - startedAt) / 1000);
    const avgBps = transferredBytes / elapsedSec;
    const speedBps = this.smoothedBps > 0 ? this.smoothedBps : avgBps;

    const remainingBytes = Math.max(0, totalBytes - transferredBytes);
    // Wait until at least 0.4s elapsed & 64 KB moved before estimating ETA to prevent wild "100h left" spikes
    const hasWarmup = elapsedSec >= 0.4 && transferredBytes >= 64 * 1024;
    const etaSeconds =
      remainingBytes === 0 && totalBytes > 0
        ? 0
        : hasWarmup && totalBytes > 0 && speedBps > 1024
        ? remainingBytes / speedBps
        : null;

    return { speedBps: Number.isFinite(speedBps) ? speedBps : 0, etaSeconds };
  }
}

export interface WebRtcProgress {
  offerId: string;
  direction: 'send' | 'receive';
  percent: number;
  speedBps: number;
  etaSeconds: number | null;
  transferredBytes: number;
  totalBytes: number;
  currentFile: string;
  mode?: 'webrtc' | 'relay';
}

interface ActiveSession {
  pc: RTCPeerConnection | null;
  dc: RTCDataChannel | null;
  xhr: XMLHttpRequest | null;
  cancelled: boolean;
  usingRelay: boolean;
  fallbackTimer: number | null;
  rxSyncedBytes: number;
  remoteDoneResolver?: (() => void) | null;
}

interface RelayReceiveState {
  fromId: string;
  currentMeta: { name: string; size: number; mime: string } | null;
  chunks: ArrayBuffer[];
  totalBytes: number;
  transferredBytes: number;
  startedAt: number;
  lastReport: number;
  lastAck: number;
  tracker: SpeedTracker;
  savedFiles: { name: string; size: number }[];
}

/**
 * High-speed hybrid browser transfer engine:
 * 1. Direct WebRTC DataChannel P2P (STUN + TURN + safe 64 KB pipelined chunking)
 * 2. Automatic Zero-RAM HTTP Streaming Pipe (/api/relay/:offerId/:index) — handles multi-GB videos!
 * 3. Secondary Binary WebSocket Relay fallback if HTTP endpoint is unavailable.
 */
export class WebRtcTransferManager {
  private sessions = new Map<string, ActiveSession>();
  private relayReceivers = new Map<string, RelayReceiveState>();
  private httpReceivers = new Map<string, { savedFiles: { name: string; size: number }[]; totalBytes: number; startedAt: number }>();
  private sendSignal: (msg: any) => void;
  private getWs: () => WebSocket | null;
  private onProgress: (p: WebRtcProgress) => void;
  private onComplete: (info: {
    offerId: string;
    direction: 'send' | 'receive';
    totalBytes: number;
    durationMs: number;
    mode?: 'webrtc' | 'relay';
    savedFiles?: { name: string; size: number }[];
  }) => void;
  private onError: (info: { offerId: string; error: string }) => void;

  constructor(opts: {
    sendSignal: (msg: any) => void;
    getWs: () => WebSocket | null;
    onProgress: (p: WebRtcProgress) => void;
    onComplete: (info: {
      offerId: string;
      direction: 'send' | 'receive';
      totalBytes: number;
      durationMs: number;
      mode?: 'webrtc' | 'relay';
      savedFiles?: { name: string; size: number }[];
    }) => void;
    onError: (info: { offerId: string; error: string }) => void;
  }) {
    this.sendSignal = opts.sendSignal;
    this.getWs = opts.getWs;
    this.onProgress = opts.onProgress;
    this.onComplete = opts.onComplete;
    this.onError = opts.onError;
  }

  private triggerDownload(blob: Blob, name: string) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      try { document.body.removeChild(a); } catch {}
      try { URL.revokeObjectURL(url); } catch {}
    }, BLOB_REVOKE_DELAY_MS);
  }

  private triggerUrlDownload(url: string, name: string) {
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      try { document.body.removeChild(a); } catch {}
    }, 5000);
  }

  cancel(offerId: string) {
    const s = this.sessions.get(offerId);
    if (s) {
      s.cancelled = true;
      if (s.fallbackTimer) window.clearTimeout(s.fallbackTimer);
      if (s.remoteDoneResolver) {
        s.remoteDoneResolver();
        s.remoteDoneResolver = null;
      }
      if (s.xhr) {
        try { s.xhr.abort(); } catch {}
        s.xhr = null;
      }
      try { s.dc?.close(); } catch {}
      try { s.pc?.close(); } catch {}
      this.sessions.delete(offerId);
    }
    this.relayReceivers.delete(offerId);
    this.httpReceivers.delete(offerId);
  }

  /** Called on sender when receiver confirms bytes received via WebSocket progress ack. */
  handleRemoteProgress(msg: {
    offerId: string;
    percent: number;
    speedBps: number;
    etaSeconds?: number | null;
    transferredBytes: number;
    totalBytes: number;
    currentFile: string;
  }) {
    const s = this.sessions.get(msg.offerId);
    if (!s || s.cancelled) return;
    s.rxSyncedBytes = Math.max(s.rxSyncedBytes, Number(msg.transferredBytes) || 0);
    this.onProgress({
      offerId: msg.offerId,
      direction: 'send',
      percent: Math.max(0, Math.min(100, Number(msg.percent) || 0)),
      speedBps: Number(msg.speedBps) || 0,
      etaSeconds: typeof msg.etaSeconds === 'number' ? msg.etaSeconds : null,
      transferredBytes: s.rxSyncedBytes,
      totalBytes: Number(msg.totalBytes) || 0,
      currentFile: msg.currentFile || '',
      mode: s.usingRelay ? 'relay' : 'webrtc'
    });
  }

  /** Wait until WebSocket send buffer drops below threshold. */
  private waitForWsBuffer(ws: WebSocket, maxBytes: number, resumeBytes: number): Promise<void> {
    if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount <= maxBytes) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const check = () => {
        if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount <= resumeBytes) {
          return resolve();
        }
        window.setTimeout(check, 10);
      };
      window.setTimeout(check, 10);
    });
  }

  /**
   * Wait briefly before retrying a dropped chunk, waking up immediately when
   * the user returns to the app (visibilitychange) or comes back online.
   */
  private waitForRetry(delayMs: number, session: ActiveSession): Promise<void> {
    if (session.cancelled) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        window.clearTimeout(t);
        window.removeEventListener('online', finish);
        document.removeEventListener('visibilitychange', onVis);
        resolve();
      };
      const onVis = () => {
        if (document.visibilityState === 'visible') finish();
      };
      const t = window.setTimeout(finish, delayMs);
      window.addEventListener('online', finish, { once: true });
      document.addEventListener('visibilitychange', onVis);
    });
  }

  private async fetchChunkedStatus(offerId: string, index: number): Promise<number | null> {
    try {
      const res = await fetch(`/api/relay-chunk/${encodeURIComponent(offerId)}/${index}/status`, {
        cache: 'no-store'
      });
      if (!res.ok) return null;
      const data = await res.json();
      return typeof data?.receivedBytes === 'number' ? data.receivedBytes : 0;
    } catch {
      return null;
    }
  }

  /**
   * Primary high-speed resumable fallback: Chunked HTTP Relay (/api/relay-chunk/:offerId/:index).
   * Uploads in 3 MB chunks with exact byte-offset resume, so switching apps or losing Wi-Fi
   * resumes right where it left off instead of restarting from 0%.
   */
  private async startHttpStreamSend(offerId: string, targetId: string, files: File[], session: ActiveSession) {
    if (session.cancelled || session.usingRelay) return;
    session.usingRelay = true;
    if (session.fallbackTimer) {
      window.clearTimeout(session.fallbackTimer);
      session.fallbackTimer = null;
    }
    try { session.dc?.close(); } catch {}
    try { session.pc?.close(); } catch {}
    session.pc = null;
    session.dc = null;

    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    let completedBytes = 0;
    const startedAt = Date.now();
    const tracker = new SpeedTracker(startedAt);
    let lastReport = 0;
    let lastAck = 0;

    try {
      for (let i = 0; i < files.length; i++) {
        if (session.cancelled) throw new Error('Cancelled');
        const file = files[i];
        const mime = file.type || 'application/octet-stream';

        // Tell receiver to open its native resumable download stream once
        this.sendSignal({
          type: 'relay:http-ready',
          offerId,
          targetId,
          index: i,
          totalFiles: files.length,
          name: file.name,
          size: file.size,
          mime,
          totalBytes,
          chunked: true
        });

        let offset = 0;
        // Check if server already has part of this file from before a reconnect
        const existingOffset = await this.fetchChunkedStatus(offerId, i);
        if (typeof existingOffset === 'number' && existingOffset > 0 && existingOffset <= file.size) {
          offset = existingOffset;
        }

        const reportProgress = (loadedBytes: number, force = false) => {
          const now = Date.now();
          const currentTotal = completedBytes + Math.min(file.size, loadedBytes);
          if (!force && now - lastReport < PROGRESS_INTERVAL_MS && currentTotal < totalBytes) return;
          lastReport = now;
          const { speedBps, etaSeconds } = tracker.sample(currentTotal, totalBytes, startedAt, now);
          const percent = totalBytes > 0 ? Math.min(99.9, (currentTotal / totalBytes) * 100) : 100;
          this.onProgress({
            offerId,
            direction: 'send',
            percent,
            speedBps,
            etaSeconds,
            transferredBytes: currentTotal,
            totalBytes,
            currentFile: file.name,
            mode: 'relay'
          });
          if (force || now - lastAck >= ACK_INTERVAL_MS) {
            lastAck = now;
            this.sendSignal({
              type: 'transfer:progress',
              offerId,
              targetId,
              percent,
              speedBps,
              etaSeconds,
              transferredBytes: currentTotal,
              totalBytes,
              currentFile: file.name
            });
          }
        };

        let consecutiveFailures = 0;
        // Handle 0-byte files cleanly with one empty chunk
        while (offset < file.size || (file.size === 0 && offset === 0)) {
          if (session.cancelled) throw new Error('Cancelled');
          const chunkEnd = Math.min(offset + RESUME_CHUNK_SIZE, file.size);
          const blob = file.size > 0 ? file.slice(offset, chunkEnd) : new Blob([]);
          const params = new URLSearchParams({
            offset: String(offset),
            size: String(file.size),
            name: file.name,
            mime
          });
          const chunkUrl = `/api/relay-chunk/${encodeURIComponent(offerId)}/${i}?${params.toString()}`;

          try {
            const result = await new Promise<{ receivedBytes: number }>((resolve, reject) => {
              const xhr = new XMLHttpRequest();
              session.xhr = xhr;
              xhr.open('POST', chunkUrl, true);
              xhr.setRequestHeader('Content-Type', 'application/octet-stream');
              xhr.setRequestHeader('X-Chunk-Offset', String(offset));
              xhr.setRequestHeader('X-File-Size', String(file.size));
              xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
              xhr.setRequestHeader('X-File-Mime', mime);

              xhr.upload.onprogress = (ev) => {
                if (session.cancelled) return;
                reportProgress(offset + (ev.loaded || 0));
              };

              xhr.onload = () => {
                session.xhr = null;
                let json: any = null;
                try { json = JSON.parse(xhr.responseText || '{}'); } catch {}
                if (xhr.status >= 200 && xhr.status < 300) {
                  resolve({ receivedBytes: typeof json?.receivedBytes === 'number' ? json.receivedBytes : chunkEnd });
                } else if (xhr.status === 409 && typeof json?.receivedBytes === 'number') {
                  // Server tells us exact byte offset to resume from
                  resolve({ receivedBytes: json.receivedBytes });
                } else {
                  const err: any = new Error(`Chunk relay failed (${xhr.status})`);
                  err.status = xhr.status;
                  reject(err);
                }
              };

              xhr.onerror = () => {
                session.xhr = null;
                reject(new Error('Network error while uploading chunk'));
              };

              xhr.onabort = () => {
                session.xhr = null;
                reject(new Error('Cancelled'));
              };

              xhr.send(blob);
            });

            offset = result.receivedBytes;
            consecutiveFailures = 0;
            reportProgress(offset, offset >= file.size);
            if (file.size === 0) break;
          } catch (err: any) {
            if (session.cancelled) throw err;
            // If server doesn't have /api/relay-chunk yet, fall back to live PUT streaming pipe
            if (err?.status && [404, 405, 501].includes(err.status)) {
              session.usingRelay = false;
              await this.startLegacyPutStreamSend(offerId, targetId, files, session);
              return;
            }
            if (err?.status === 403 || err?.status === 413) {
              throw err;
            }

            consecutiveFailures++;
            if (consecutiveFailures > MAX_CHUNK_RETRIES) {
              throw new Error('Transfer paused too long — please try again');
            }
            const delayMs = Math.min(5000, 1000 * Math.pow(1.5, consecutiveFailures - 1));
            await this.waitForRetry(delayMs, session);
            if (session.cancelled) throw new Error('Cancelled');
            const synced = await this.fetchChunkedStatus(offerId, i);
            if (typeof synced === 'number' && synced >= 0 && synced <= file.size) {
              offset = synced;
            }
          }
        }

        completedBytes += file.size;
      }

      this.sendSignal({
        type: 'relay:http-done',
        offerId,
        targetId,
        totalBytes
      });

      this.onProgress({
        offerId,
        direction: 'send',
        percent: 100,
        speedBps: tracker.sample(totalBytes, totalBytes, startedAt).speedBps,
        etaSeconds: 0,
        transferredBytes: totalBytes,
        totalBytes,
        currentFile: files[files.length - 1]?.name || '',
        mode: 'relay'
      });

      this.onComplete({
        offerId,
        direction: 'send',
        totalBytes,
        durationMs: Date.now() - startedAt,
        mode: 'relay'
      });
      setTimeout(() => this.cancel(offerId), 1500);
    } catch (err: any) {
      if (session.cancelled) return;
      this.onError({ offerId, error: String(err?.message || 'Transfer interrupted') });
      this.cancel(offerId);
    }
  }

  /**
   * Legacy zero-RAM HTTP streaming pipe through server/index.js (used if /api/relay-chunk is unavailable).
   */
  private async startLegacyPutStreamSend(offerId: string, targetId: string, files: File[], session: ActiveSession) {
    if (session.cancelled || session.usingRelay) return;
    session.usingRelay = true;
    if (session.fallbackTimer) {
      window.clearTimeout(session.fallbackTimer);
      session.fallbackTimer = null;
    }
    try { session.dc?.close(); } catch {}
    try { session.pc?.close(); } catch {}
    session.pc = null;
    session.dc = null;

    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    let completedBytes = 0;
    const startedAt = Date.now();
    const tracker = new SpeedTracker(startedAt);
    let lastReport = 0;
    let lastAck = 0;

    try {
      for (let i = 0; i < files.length; i++) {
        if (session.cancelled) throw new Error('Cancelled');
        const file = files[i];
        const mime = file.type || 'application/octet-stream';

        // Tell receiver to open its native download stream right away
        this.sendSignal({
          type: 'relay:http-ready',
          offerId,
          targetId,
          index: i,
          totalFiles: files.length,
          name: file.name,
          size: file.size,
          mime,
          totalBytes
        });

        const params = new URLSearchParams({
          name: file.name,
          size: String(file.size),
          mime
        });
        const uploadUrl = `/api/relay/${encodeURIComponent(offerId)}/${i}?${params.toString()}`;

        const uploadOnce = () =>
          new Promise<void>((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            session.xhr = xhr;
            xhr.open('PUT', uploadUrl, true);
            xhr.setRequestHeader('Content-Type', mime);
            xhr.setRequestHeader('X-File-Name', encodeURIComponent(file.name));
            xhr.setRequestHeader('X-File-Size', String(file.size));
            xhr.setRequestHeader('X-File-Mime', mime);

            xhr.upload.onprogress = (ev) => {
              if (session.cancelled) return;
              const now = Date.now();
              const currentTotal = completedBytes + (ev.loaded || 0);
              if (now - lastReport >= PROGRESS_INTERVAL_MS || currentTotal >= totalBytes) {
                lastReport = now;
                const { speedBps, etaSeconds } = tracker.sample(currentTotal, totalBytes, startedAt, now);
                const percent = totalBytes > 0 ? Math.min(99.9, (currentTotal / totalBytes) * 100) : 100;
                this.onProgress({
                  offerId,
                  direction: 'send',
                  percent,
                  speedBps,
                  etaSeconds,
                  transferredBytes: currentTotal,
                  totalBytes,
                  currentFile: file.name,
                  mode: 'relay'
                });

                if (now - lastAck >= ACK_INTERVAL_MS) {
                  lastAck = now;
                  this.sendSignal({
                    type: 'transfer:progress',
                    offerId,
                    targetId,
                    percent,
                    speedBps,
                    etaSeconds,
                    transferredBytes: currentTotal,
                    totalBytes,
                    currentFile: file.name
                  });
                }
              }
            };

            xhr.onload = () => {
              session.xhr = null;
              if (xhr.status >= 200 && xhr.status < 300) {
                resolve();
              } else {
                const err: any = new Error(`HTTP relay failed (${xhr.status})`);
                err.status = xhr.status;
                reject(err);
              }
            };

            xhr.onerror = () => {
              session.xhr = null;
              const err: any = new Error('HTTP relay network error');
              err.transient = true;
              reject(err);
            };

            xhr.onabort = () => {
              session.xhr = null;
              reject(new Error('Cancelled'));
            };

            xhr.send(file);
          });

        let lastErr: any = null;
        for (let attempt = 0; attempt <= MAX_HTTP_RETRIES; attempt++) {
          if (session.cancelled) throw new Error('Cancelled');
          try {
            if (attempt > 0) {
              // Wait until back online or short backoff before retrying
              await new Promise<void>((r) => {
                const t = window.setTimeout(r, 1200 * attempt);
                const onOnline = () => {
                  window.clearTimeout(t);
                  window.removeEventListener('online', onOnline);
                  r();
                };
                window.addEventListener('online', onOnline, { once: true });
              });
              if (session.cancelled) throw new Error('Cancelled');
              this.sendSignal({
                type: 'relay:http-ready',
                offerId,
                targetId,
                index: i,
                totalFiles: files.length,
                name: file.name,
                size: file.size,
                mime,
                totalBytes
              });
            }
            await uploadOnce();
            lastErr = null;
            break;
          } catch (err: any) {
            lastErr = err;
            if (session.cancelled) throw err;
            // Permanent HTTP error (e.g. proxy blocks PUT) — stop retrying so caller can fallback
            if (err?.status && [403, 404, 405, 501].includes(err.status)) {
              throw err;
            }
          }
        }
        if (lastErr) throw lastErr;

        completedBytes += file.size;
      }

      this.sendSignal({
        type: 'relay:http-done',
        offerId,
        targetId,
        totalBytes
      });

      this.onProgress({
        offerId,
        direction: 'send',
        percent: 100,
        speedBps: tracker.sample(totalBytes, totalBytes, startedAt).speedBps,
        etaSeconds: 0,
        transferredBytes: totalBytes,
        totalBytes,
        currentFile: files[files.length - 1]?.name || '',
        mode: 'relay'
      });

      this.onComplete({
        offerId,
        direction: 'send',
        totalBytes,
        durationMs: Date.now() - startedAt,
        mode: 'relay'
      });
      setTimeout(() => this.cancel(offerId), 1500);
    } catch (err: any) {
      if (session.cancelled) return;
      const msg = String(err?.message || '');
      const status = Number(err?.status || 0);
      // Only fall back to in-RAM WS relay if the server genuinely doesn't support HTTP PUT
      // AND the payload is small enough not to crash mobile browser memory.
      const canUseWsFallback =
        totalBytes < LARGE_FILE_HTTP_THRESHOLD &&
        [403, 404, 405, 501].includes(status);
      if (canUseWsFallback) {
        session.usingRelay = false;
        this.startWsRelaySend(offerId, targetId, files, session);
        return;
      }
      this.onError({ offerId, error: msg || 'Transfer interrupted' });
      this.cancel(offerId);
    }
  }

  /** Receiver handles HTTP streaming file ready notification. Zero JS RAM! */
  handleRelayHttpReady(msg: any) {
    const offerId = msg.offerId;
    if (!offerId) return;

    const s = this.sessions.get(offerId);
    if (s && !s.usingRelay) {
      s.usingRelay = true;
      if (s.fallbackTimer) {
        window.clearTimeout(s.fallbackTimer);
        s.fallbackTimer = null;
      }
      try { s.dc?.close(); } catch {}
      try { s.pc?.close(); } catch {}
    }

    let state = this.httpReceivers.get(offerId);
    if (!state) {
      state = {
        savedFiles: [],
        totalBytes: Number(msg.totalBytes) || 0,
        startedAt: Date.now()
      };
      this.httpReceivers.set(offerId, state);
    }
    const name = msg.name || 'nexadrop-file';
    const size = Number(msg.size) || 0;
    const mime = msg.mime || 'application/octet-stream';
    const index = Number(msg.index) || 0;
    const isAlreadyQueued = state.savedFiles.some((f) => f.name === name && f.size === size);
    if (!isAlreadyQueued) {
      state.savedFiles.push({ name, size });
      const params = new URLSearchParams({ name, size: String(size), mime });
      const endpoint = msg.chunked ? '/api/relay-chunk' : '/api/relay';
      const downloadUrl = `${endpoint}/${encodeURIComponent(offerId)}/${index}?${params.toString()}`;
      this.triggerUrlDownload(downloadUrl, name);
    }

    this.onProgress({
      offerId,
      direction: 'receive',
      percent: 1,
      speedBps: 0,
      etaSeconds: null,
      transferredBytes: 0,
      totalBytes: state.totalBytes,
      currentFile: name,
      mode: 'relay'
    });
  }

  handleRelayHttpDone(msg: any) {
    const offerId = msg.offerId;
    const state = this.httpReceivers.get(offerId);
    const total = Number(msg.totalBytes) || state?.totalBytes || 0;
    const savedFiles = state?.savedFiles || [];
    const durationMs = state ? Date.now() - state.startedAt : 0;

    this.onProgress({
      offerId,
      direction: 'receive',
      percent: 100,
      speedBps: durationMs > 0 ? total / (durationMs / 1000) : 0,
      etaSeconds: 0,
      transferredBytes: total,
      totalBytes: total,
      currentFile: savedFiles[savedFiles.length - 1]?.name || '',
      mode: 'relay'
    });

    this.onComplete({
      offerId,
      direction: 'receive',
      totalBytes: total,
      durationMs,
      mode: 'relay',
      savedFiles
    });
    this.httpReceivers.delete(offerId);
    this.cancel(offerId);
  }

  /**
   * Secondary fallback: binary WebSocket relay (128 KB raw binary frames).
   */
  private async startWsRelaySend(offerId: string, targetId: string, files: File[], session: ActiveSession) {
    if (session.cancelled || session.usingRelay) return;
    session.usingRelay = true;
    if (session.fallbackTimer) {
      window.clearTimeout(session.fallbackTimer);
      session.fallbackTimer = null;
    }
    try { session.dc?.close(); } catch {}
    try { session.pc?.close(); } catch {}
    session.pc = null;
    session.dc = null;

    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
    let pushedBytes = 0;
    const startedAt = Date.now();
    const tracker = new SpeedTracker(startedAt);
    let lastReport = 0;
    let lastYield = Date.now();
    let maxReportedBytes = 0;

    try {
      for (let i = 0; i < files.length; i++) {
        if (session.cancelled) throw new Error('Cancelled');
        const file = files[i];
        this.sendSignal({
          type: 'relay:start',
          offerId,
          targetId,
          index: i,
          totalFiles: files.length,
          name: file.name,
          size: file.size,
          mime: file.type || 'application/octet-stream',
          totalBytes
        });

        let offset = 0;
        let nextSlicePromise: Promise<ArrayBuffer> | null =
          file.size > 0 ? file.slice(0, Math.min(RELAY_CHUNK_SIZE, file.size)).arrayBuffer() : null;

        while (nextSlicePromise) {
          if (session.cancelled) throw new Error('Cancelled');
          const ws = this.getWs();
          if (!ws || ws.readyState !== WebSocket.OPEN) {
            throw new Error('Connection lost during relay transfer');
          }

          await this.waitForWsBuffer(ws, MAX_WS_BUFFERED_AMOUNT, WS_BUFFERED_RESUME_AMOUNT);
          if (session.cancelled) throw new Error('Cancelled');

          const slice = await nextSlicePromise;
          offset += slice.byteLength;
          if (offset < file.size) {
            nextSlicePromise = file
              .slice(offset, Math.min(offset + RELAY_CHUNK_SIZE, file.size))
              .arrayBuffer();
          } else {
            nextSlicePromise = null;
          }

          ws.send(encodeBinaryRelayFrame(offerId, slice));
          pushedBytes += slice.byteLength;

          const now = Date.now();
          if (now - lastReport >= PROGRESS_INTERVAL_MS || pushedBytes === totalBytes) {
            lastReport = now;
            const flushedBytes = Math.max(0, pushedBytes - Math.min(ws.bufferedAmount, pushedBytes));
            maxReportedBytes = Math.max(maxReportedBytes, session.rxSyncedBytes, flushedBytes);
            const { speedBps, etaSeconds } = tracker.sample(maxReportedBytes, totalBytes, startedAt, now);
            this.onProgress({
              offerId,
              direction: 'send',
              percent: totalBytes > 0 ? Math.min(99.9, (maxReportedBytes / totalBytes) * 100) : 100,
              speedBps,
              etaSeconds,
              transferredBytes: maxReportedBytes,
              totalBytes,
              currentFile: file.name,
              mode: 'relay'
            });
          }

          if (now - lastYield >= 25) {
            lastYield = now;
            await new Promise((r) => setTimeout(r, 0));
          }
        }

        this.sendSignal({
          type: 'relay:file-end',
          offerId,
          targetId,
          index: i,
          name: file.name
        });
      }

      const wsFinal = this.getWs();
      if (wsFinal && wsFinal.readyState === WebSocket.OPEN) {
        const drainStart = Date.now();
        while (wsFinal.readyState === WebSocket.OPEN && wsFinal.bufferedAmount > 0 && !session.cancelled) {
          const flushed = Math.max(0, pushedBytes - Math.min(wsFinal.bufferedAmount, pushedBytes));
          maxReportedBytes = Math.max(maxReportedBytes, session.rxSyncedBytes, flushed);
          const { speedBps, etaSeconds } = tracker.sample(maxReportedBytes, totalBytes, startedAt);
          this.onProgress({
            offerId,
            direction: 'send',
            percent: totalBytes > 0 ? Math.min(99.9, (maxReportedBytes / totalBytes) * 100) : 100,
            speedBps,
            etaSeconds,
            transferredBytes: maxReportedBytes,
            totalBytes,
            currentFile: files[files.length - 1]?.name || '',
            mode: 'relay'
          });
          if (Date.now() - drainStart > 30000) break;
          await new Promise((r) => setTimeout(r, 60));
        }
      }

      this.sendSignal({ type: 'relay:done', offerId, targetId, totalBytes });

      this.onProgress({
        offerId,
        direction: 'send',
        percent: 100,
        speedBps: tracker.sample(totalBytes, totalBytes, startedAt).speedBps,
        etaSeconds: 0,
        transferredBytes: totalBytes,
        totalBytes,
        currentFile: files[files.length - 1]?.name || '',
        mode: 'relay'
      });

      this.onComplete({
        offerId,
        direction: 'send',
        totalBytes,
        durationMs: Date.now() - startedAt,
        mode: 'relay'
      });
      setTimeout(() => this.cancel(offerId), 1500);
    } catch (err: any) {
      if (!session.cancelled) {
        this.onError({ offerId, error: err?.message || 'Relay transfer interrupted' });
      }
      this.cancel(offerId);
    }
  }

  /**
   * Sender starts WebRTC connection AFTER the receiver explicitly clicks Accept.
   * Falls back quickly (3.5s) to Zero-RAM HTTP streaming pipe if direct P2P doesn't open.
   */
  async startSend(offerId: string, targetId: string, files: File[]) {
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0);

    // For large videos/documents (>= 100 MB), bypass WebRTC in-RAM chunks[] accumulation
    // and go straight to the zero-RAM HTTP streaming pipe so mobile browsers never crash or reset.
    if (totalBytes >= LARGE_FILE_HTTP_THRESHOLD) {
      const session: ActiveSession = {
        pc: null,
        dc: null,
        xhr: null,
        cancelled: false,
        usingRelay: false,
        fallbackTimer: null,
        rxSyncedBytes: 0,
        remoteDoneResolver: null
      };
      this.sessions.set(offerId, session);
      this.startHttpStreamSend(offerId, targetId, files, session);
      return;
    }

    const pc = new RTCPeerConnection(RTC_CONFIG);
    const dc = pc.createDataChannel('nexadrop-stream', { ordered: true });
    dc.binaryType = 'arraybuffer';
    try { dc.bufferedAmountLowThreshold = DC_BUFFERED_LOW_THRESHOLD; } catch {}

    const session: ActiveSession = {
      pc,
      dc,
      xhr: null,
      cancelled: false,
      usingRelay: false,
      fallbackTimer: null,
      rxSyncedBytes: 0,
      remoteDoneResolver: null
    };
    this.sessions.set(offerId, session);

    const triggerFallback = () => {
      if (!session.cancelled && !session.usingRelay) {
        this.startHttpStreamSend(offerId, targetId, files, session);
      }
    };

    session.fallbackTimer = window.setTimeout(() => {
      if (dc.readyState !== 'open') triggerFallback();
    }, WEBRTC_CONNECT_TIMEOUT_MS);

    pc.onicecandidate = (e) => {
      if (e.candidate && !session.usingRelay) {
        this.sendSignal({ type: 'webrtc:ice', offerId, targetId, candidate: e.candidate });
      }
    };

    pc.onconnectionstatechange = () => {
      if (session.usingRelay || session.cancelled) return;
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        triggerFallback();
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (session.usingRelay || session.cancelled) return;
      if (pc.iceConnectionState === 'failed') {
        triggerFallback();
      }
    };

    dc.onerror = () => {
      if (!session.usingRelay && !session.cancelled) {
        triggerFallback();
      }
    };

    dc.onmessage = (msg) => {
      if (session.cancelled || typeof msg.data !== 'string') return;
      try {
        const ctrl = JSON.parse(msg.data);
        if (ctrl.type === 'rx-progress') {
          this.handleRemoteProgress({
            offerId,
            percent: ctrl.percent,
            speedBps: ctrl.speedBps,
            etaSeconds: ctrl.etaSeconds,
            transferredBytes: ctrl.transferredBytes,
            totalBytes: ctrl.totalBytes,
            currentFile: ctrl.currentFile
          });
        } else if (ctrl.type === 'rx-done') {
          if (session.remoteDoneResolver) {
            session.remoteDoneResolver();
            session.remoteDoneResolver = null;
          }
        }
      } catch {}
    };

    dc.onopen = async () => {
      if (session.usingRelay || session.cancelled) return;
      if (session.fallbackTimer) {
        window.clearTimeout(session.fallbackTimer);
        session.fallbackTimer = null;
      }

      const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
      let pushedBytes = 0;
      let maxReportedBytes = 0;
      const startedAt = Date.now();
      const tracker = new SpeedTracker(startedAt);
      let lastReport = 0;
      let chunkSize = SAFE_CHUNK_SIZE;

      const waitForBuffer = () =>
        new Promise<void>((resolve) => {
          if (dc.bufferedAmount <= MAX_DC_BUFFERED_AMOUNT || dc.readyState !== 'open') {
            return resolve();
          }
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            window.clearTimeout(t);
            dc.removeEventListener('bufferedamountlow', finish);
            resolve();
          };
          // Fallback timer prevents Safari/iOS hang if bufferedamountlow doesn't fire
          const t = window.setTimeout(finish, 200);
          dc.addEventListener('bufferedamountlow', finish);
        });

      const sendChunkSafe = (buf: ArrayBuffer) => {
        if (buf.byteLength <= chunkSize) {
          try {
            dc.send(buf);
            return;
          } catch {
            // Drop to ultra-safe 16 KB if SCTP rejects 64 KB
            chunkSize = MIN_CHUNK_SIZE;
          }
        }
        for (let off = 0; off < buf.byteLength; off += chunkSize) {
          dc.send(buf.slice(off, Math.min(off + chunkSize, buf.byteLength)));
        }
      };

      try {
        for (let i = 0; i < files.length; i++) {
          if (session.cancelled) throw new Error('Cancelled');
          const file = files[i];
          dc.send(
            JSON.stringify({
              type: 'file-start',
              index: i,
              totalFiles: files.length,
              name: file.name,
              size: file.size,
              mime: file.type || 'application/octet-stream',
              relativePath: (file as any).webkitRelativePath || '',
              totalBytes
            })
          );

          this.onProgress({
            offerId,
            direction: 'send',
            percent: totalBytes > 0 ? Math.min(100, (maxReportedBytes / totalBytes) * 100) : 0,
            speedBps: 0,
            etaSeconds: null,
            transferredBytes: maxReportedBytes,
            totalBytes,
            currentFile: file.name,
            mode: 'webrtc'
          });

          let offset = 0;
          let nextSlicePromise: Promise<ArrayBuffer> | null =
            file.size > 0 ? file.slice(0, Math.min(chunkSize, file.size)).arrayBuffer() : null;

          while (nextSlicePromise) {
            if (session.cancelled || dc.readyState !== 'open') throw new Error('DataChannel closed');
            await waitForBuffer();
            const slice = await nextSlicePromise;
            offset += slice.byteLength;

            if (offset < file.size) {
              nextSlicePromise = file
                .slice(offset, Math.min(offset + chunkSize, file.size))
                .arrayBuffer();
            } else {
              nextSlicePromise = null;
            }

            sendChunkSafe(slice);
            pushedBytes += slice.byteLength;

            const now = Date.now();
            if (now - lastReport >= PROGRESS_INTERVAL_MS || pushedBytes === totalBytes) {
              lastReport = now;
              const flushedBytes = Math.max(0, pushedBytes - Math.min(dc.bufferedAmount, pushedBytes));
              maxReportedBytes = Math.max(maxReportedBytes, session.rxSyncedBytes, flushedBytes);
              const { speedBps, etaSeconds } = tracker.sample(maxReportedBytes, totalBytes, startedAt, now);
              this.onProgress({
                offerId,
                direction: 'send',
                percent: totalBytes > 0 ? Math.min(99.9, (maxReportedBytes / totalBytes) * 100) : 100,
                speedBps,
                etaSeconds,
                transferredBytes: maxReportedBytes,
                totalBytes,
                currentFile: file.name,
                mode: 'webrtc'
              });
            }
          }

          dc.send(JSON.stringify({ type: 'file-end', index: i, name: file.name }));
        }

        const doneAckPromise = new Promise<void>((resolve) => {
          session.remoteDoneResolver = resolve;
          window.setTimeout(resolve, 4000);
        });
        dc.send(JSON.stringify({ type: 'all-done', totalBytes }));

        while (dc.readyState === 'open' && dc.bufferedAmount > 0 && !session.cancelled) {
          const flushed = Math.max(0, pushedBytes - Math.min(dc.bufferedAmount, pushedBytes));
          maxReportedBytes = Math.max(maxReportedBytes, session.rxSyncedBytes, flushed);
          const { speedBps, etaSeconds } = tracker.sample(maxReportedBytes, totalBytes, startedAt);
          this.onProgress({
            offerId,
            direction: 'send',
            percent: totalBytes > 0 ? Math.min(99.9, (maxReportedBytes / totalBytes) * 100) : 100,
            speedBps,
            etaSeconds,
            transferredBytes: maxReportedBytes,
            totalBytes,
            currentFile: files[files.length - 1]?.name || '',
            mode: 'webrtc'
          });
          await new Promise((r) => setTimeout(r, 60));
        }

        if (!session.cancelled && dc.readyState === 'open') {
          await doneAckPromise;
        }

        this.onProgress({
          offerId,
          direction: 'send',
          percent: 100,
          speedBps: tracker.sample(totalBytes, totalBytes, startedAt).speedBps,
          etaSeconds: 0,
          transferredBytes: totalBytes,
          totalBytes,
          currentFile: files[files.length - 1]?.name || '',
          mode: 'webrtc'
        });

        this.onComplete({
          offerId,
          direction: 'send',
          totalBytes,
          durationMs: Date.now() - startedAt,
          mode: 'webrtc'
        });
        setTimeout(() => this.cancel(offerId), 1500);
      } catch (err: any) {
        if (session.cancelled) return;
        // Seamless automatic fallback to Zero-RAM HTTP streaming pipe if DataChannel drops mid-send
        triggerFallback();
      }
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      this.sendSignal({ type: 'webrtc:offer', offerId, targetId, sdp: pc.localDescription });
    } catch {
      triggerFallback();
    }
  }

  /** Receiver handles incoming WebRTC offer AFTER clicking Accept. */
  async handleOffer(offerId: string, fromId: string, sdp: RTCSessionDescriptionInit, expectedFiles: FileMeta[]) {
    const pc = new RTCPeerConnection(RTC_CONFIG);
    const session: ActiveSession = {
      pc,
      dc: null,
      xhr: null,
      cancelled: false,
      usingRelay: false,
      fallbackTimer: null,
      rxSyncedBytes: 0,
      remoteDoneResolver: null
    };
    this.sessions.set(offerId, session);

    pc.onicecandidate = (e) => {
      if (e.candidate && !session.usingRelay) {
        this.sendSignal({ type: 'webrtc:ice', offerId, targetId: fromId, candidate: e.candidate });
      }
    };

    let currentMeta: { name: string; size: number; mime: string } | null = null;
    let chunks: ArrayBuffer[] = [];
    let totalBytes = expectedFiles.reduce((s, f) => s + f.size, 0);
    let transferredBytes = 0;
    let startedAt = Date.now();
    let tracker = new SpeedTracker(startedAt);
    let lastReport = 0;
    let lastAck = 0;
    const savedFiles: { name: string; size: number }[] = [];

    const handleBinaryChunk = (dc: RTCDataChannel, buf: ArrayBuffer) => {
      chunks.push(buf);
      transferredBytes += buf.byteLength;
      const now = Date.now();
      if (now - lastReport >= PROGRESS_INTERVAL_MS || (totalBytes > 0 && transferredBytes >= totalBytes)) {
        lastReport = now;
        const { speedBps, etaSeconds } = tracker.sample(transferredBytes, totalBytes, startedAt, now);
        const percent = totalBytes > 0 ? Math.min(100, (transferredBytes / totalBytes) * 100) : 100;
        const currentFile = currentMeta?.name || '';
        this.onProgress({
          offerId,
          direction: 'receive',
          percent,
          speedBps,
          etaSeconds,
          transferredBytes,
          totalBytes,
          currentFile,
          mode: 'webrtc'
        });

        if (now - lastAck >= ACK_INTERVAL_MS && dc.readyState === 'open') {
          lastAck = now;
          try {
            dc.send(JSON.stringify({ type: 'rx-progress', percent, speedBps, etaSeconds, transferredBytes, totalBytes, currentFile }));
          } catch {}
        }
      }
    };

    pc.ondatachannel = (event) => {
      const dc = event.channel;
      dc.binaryType = 'arraybuffer';
      session.dc = dc;
      startedAt = Date.now();
      tracker = new SpeedTracker(startedAt);

      dc.onmessage = (msg) => {
        if (session.cancelled) return;
        if (typeof msg.data === 'string') {
          let ctrl: any;
          try { ctrl = JSON.parse(msg.data); } catch { return; }
          if (ctrl.type === 'file-start') {
            currentMeta = {
              name: ctrl.name || 'nexadrop-file',
              size: Number(ctrl.size) || 0,
              mime: ctrl.mime || 'application/octet-stream'
            };
            chunks = [];
            if (ctrl.totalBytes) totalBytes = Number(ctrl.totalBytes);
            this.onProgress({
              offerId,
              direction: 'receive',
              percent: totalBytes > 0 ? Math.min(100, (transferredBytes / totalBytes) * 100) : 0,
              speedBps: 0,
              etaSeconds: null,
              transferredBytes,
              totalBytes,
              currentFile: currentMeta.name,
              mode: 'webrtc'
            });
          } else if (ctrl.type === 'file-end' && currentMeta) {
            const blob = new Blob(chunks, { type: currentMeta.mime });
            this.triggerDownload(blob, currentMeta.name);
            savedFiles.push({ name: currentMeta.name, size: currentMeta.size });
            chunks = [];
            currentMeta = null;
          } else if (ctrl.type === 'all-done') {
            if (dc.readyState === 'open') {
              try { dc.send(JSON.stringify({ type: 'rx-done', transferredBytes })); } catch {}
            }
            this.onProgress({
              offerId,
              direction: 'receive',
              percent: 100,
              speedBps: tracker.sample(transferredBytes, totalBytes || transferredBytes, startedAt).speedBps,
              etaSeconds: 0,
              transferredBytes,
              totalBytes: totalBytes || transferredBytes,
              currentFile: savedFiles[savedFiles.length - 1]?.name || '',
              mode: 'webrtc'
            });
            this.onComplete({
              offerId,
              direction: 'receive',
              totalBytes: transferredBytes,
              durationMs: Date.now() - startedAt,
              mode: 'webrtc',
              savedFiles
            });
            setTimeout(() => this.cancel(offerId), 1500);
          }
          return;
        }

        if (msg.data instanceof ArrayBuffer) {
          handleBinaryChunk(dc, msg.data);
        } else if (typeof Blob !== 'undefined' && msg.data instanceof Blob) {
          msg.data.arrayBuffer().then((buf) => {
            if (!session.cancelled) handleBinaryChunk(dc, buf);
          });
        }
      };
    };

    await pc.setRemoteDescription(new RTCSessionDescription(sdp));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    this.sendSignal({ type: 'webrtc:answer', offerId, targetId: fromId, sdp: pc.localDescription });
  }

  handleRelayStart(msg: any) {
    const offerId = msg.offerId;
    let state = this.relayReceivers.get(offerId);
    if (!state) {
      const s = this.sessions.get(offerId);
      if (s && !s.usingRelay) {
        s.usingRelay = true;
        if (s.fallbackTimer) {
          window.clearTimeout(s.fallbackTimer);
          s.fallbackTimer = null;
        }
        try { s.dc?.close(); } catch {}
        try { s.pc?.close(); } catch {}
      }
      const startedAt = Date.now();
      state = {
        fromId: msg.fromId || '',
        currentMeta: null,
        chunks: [],
        totalBytes: Number(msg.totalBytes) || 0,
        transferredBytes: 0,
        startedAt,
        lastReport: 0,
        lastAck: 0,
        tracker: new SpeedTracker(startedAt),
        savedFiles: []
      };
      this.relayReceivers.set(offerId, state);
    }
    if (msg.fromId) state.fromId = msg.fromId;
    state.currentMeta = {
      name: msg.name || 'nexadrop-file',
      size: Number(msg.size) || 0,
      mime: msg.mime || 'application/octet-stream'
    };
    state.chunks = [];
    if (msg.totalBytes) state.totalBytes = Number(msg.totalBytes);

    this.onProgress({
      offerId,
      direction: 'receive',
      percent: state.totalBytes > 0 ? Math.min(100, (state.transferredBytes / state.totalBytes) * 100) : 0,
      speedBps: 0,
      etaSeconds: null,
      transferredBytes: state.transferredBytes,
      totalBytes: state.totalBytes,
      currentFile: state.currentMeta.name,
      mode: 'relay'
    });
  }

  private pushRelayBytes(offerId: string, buf: ArrayBuffer) {
    const state = this.relayReceivers.get(offerId);
    if (!state) return;
    state.chunks.push(buf);
    state.transferredBytes += buf.byteLength;
    const now = Date.now();
    if (now - state.lastReport >= PROGRESS_INTERVAL_MS || (state.totalBytes > 0 && state.transferredBytes >= state.totalBytes)) {
      state.lastReport = now;
      const { speedBps, etaSeconds } = state.tracker.sample(state.transferredBytes, state.totalBytes, state.startedAt, now);
      const percent = state.totalBytes > 0 ? Math.min(100, (state.transferredBytes / state.totalBytes) * 100) : 100;
      const currentFile = state.currentMeta?.name || '';
      this.onProgress({
        offerId,
        direction: 'receive',
        percent,
        speedBps,
        etaSeconds,
        transferredBytes: state.transferredBytes,
        totalBytes: state.totalBytes,
        currentFile,
        mode: 'relay'
      });

      if (state.fromId && now - state.lastAck >= ACK_INTERVAL_MS) {
        state.lastAck = now;
        this.sendSignal({
          type: 'transfer:progress',
          offerId,
          targetId: state.fromId,
          percent,
          speedBps,
          etaSeconds,
          transferredBytes: state.transferredBytes,
          totalBytes: state.totalBytes,
          currentFile
        });
      }
    }
  }

  handleRelayBinary(buffer: ArrayBuffer) {
    const decoded = decodeBinaryRelayFrame(buffer);
    if (!decoded) return;
    this.pushRelayBytes(decoded.offerId, decoded.payload);
  }

  handleRelayChunk(msg: any) {
    if (typeof msg.data !== 'string' || !msg.offerId) return;
    this.pushRelayBytes(msg.offerId, base64ToArrayBuffer(msg.data));
  }

  handleRelayFileEnd(msg: any) {
    const state = this.relayReceivers.get(msg.offerId);
    if (!state || !state.currentMeta) return;
    const blob = new Blob(state.chunks, { type: state.currentMeta.mime });
    this.triggerDownload(blob, state.currentMeta.name);
    state.savedFiles.push({ name: state.currentMeta.name, size: state.currentMeta.size });
    state.chunks = [];
    state.currentMeta = null;
  }

  handleRelayDone(msg: any) {
    const state = this.relayReceivers.get(msg.offerId);
    if (!state) return;
    const total = state.totalBytes || state.transferredBytes;
    this.onProgress({
      offerId: msg.offerId,
      direction: 'receive',
      percent: 100,
      speedBps: state.tracker.sample(state.transferredBytes, total, state.startedAt).speedBps,
      etaSeconds: 0,
      transferredBytes: state.transferredBytes,
      totalBytes: total,
      currentFile: state.savedFiles[state.savedFiles.length - 1]?.name || '',
      mode: 'relay'
    });
    this.onComplete({
      offerId: msg.offerId,
      direction: 'receive',
      totalBytes: state.transferredBytes,
      durationMs: Date.now() - state.startedAt,
      mode: 'relay',
      savedFiles: state.savedFiles
    });
    this.relayReceivers.delete(msg.offerId);
    this.cancel(msg.offerId);
  }

  async handleAnswer(offerId: string, sdp: RTCSessionDescriptionInit) {
    const s = this.sessions.get(offerId);
    if (!s || !s.pc || s.usingRelay) return;
    await s.pc.setRemoteDescription(new RTCSessionDescription(sdp));
  }

  async handleIce(offerId: string, candidate: RTCIceCandidateInit) {
    const s = this.sessions.get(offerId);
    if (!s || !s.pc || s.usingRelay) return;
    try { await s.pc.addIceCandidate(new RTCIceCandidate(candidate)); } catch {}
  }
}
