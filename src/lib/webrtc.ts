import type { FileMeta } from '../types';

const BASE_CHUNK_SIZE = 64 * 1024; // 64 KB safe baseline (iOS Safari / Firefox / Chrome)
const FAST_CHUNK_SIZE = 128 * 1024; // 128 KB when SCTP maxMessageSize supports >= 256 KB
const RELAY_CHUNK_SIZE = 256 * 1024; // 256 KB binary WebSocket relay chunks (no base64 overhead!)
const MAX_DC_BUFFERED_AMOUNT = 8 * 1024 * 1024; // 8 MB high-water mark keeps WebRTC pipe saturated
const DC_BUFFERED_LOW_THRESHOLD = 4 * 1024 * 1024; // 4 MB refill threshold (no drain stall)
const MAX_WS_BUFFERED_AMOUNT = 4 * 1024 * 1024; // 4 MB WS send buffer cap
const WS_BUFFERED_RESUME_AMOUNT = 1.5 * 1024 * 1024; // Resume pushing WS chunks below 1.5 MB
const WEBRTC_CONNECT_TIMEOUT_MS = 4500; // Allow LAN/Wi-Fi P2P enough time before WS binary relay
const PROGRESS_INTERVAL_MS = 100;
const ACK_INTERVAL_MS = 250;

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

/** Smooth speed & ETA tracker using exponential moving average. */
class SpeedTracker {
  private lastSampleAt: number;
  private lastSampleBytes = 0;
  private smoothedBps = 0;

  constructor(startedAt = Date.now()) {
    this.lastSampleAt = startedAt;
  }

  sample(transferredBytes: number, totalBytes: number, startedAt: number, now = Date.now()) {
    const dt = (now - this.lastSampleAt) / 1000;
    if (dt >= 0.15) {
      const db = Math.max(0, transferredBytes - this.lastSampleBytes);
      const instantBps = db / dt;
      if (instantBps > 0) {
        this.smoothedBps = this.smoothedBps === 0 ? instantBps : this.smoothedBps * 0.65 + instantBps * 0.35;
      }
      this.lastSampleAt = now;
      this.lastSampleBytes = transferredBytes;
    }

    const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
    const avgBps = transferredBytes / elapsedSec;
    const speedBps = this.smoothedBps > 0 ? this.smoothedBps : avgBps;

    const remainingBytes = Math.max(0, totalBytes - transferredBytes);
    const etaSeconds =
      totalBytes > 0 && speedBps > 0 && remainingBytes > 0
        ? remainingBytes / speedBps
        : remainingBytes === 0 && totalBytes > 0
        ? 0
        : null;

    return { speedBps, etaSeconds };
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
 * Browser/PWA high-speed P2P transfer engine using WebRTC DataChannels
 * (STUN + TURN + pipelined 64–128 KB chunking + 8 MB buffer saturation) with
 * automatic binary WebSocket relay fallback (256 KB raw binary frames, zero base64).
 */
export class WebRtcTransferManager {
  private sessions = new Map<string, ActiveSession>();
  private relayReceivers = new Map<string, RelayReceiveState>();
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
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 3000);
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
      try {
        s.dc?.close();
      } catch {}
      try {
        s.pc?.close();
      } catch {}
      this.sessions.delete(offerId);
    }
    this.relayReceivers.delete(offerId);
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

  /** Wait until WebSocket send buffer drops below threshold so sender stays responsive and honest. */
  private waitForWsBuffer(ws: WebSocket, maxBytes: number, resumeBytes: number): Promise<void> {
    if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount <= maxBytes) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const check = () => {
        if (ws.readyState !== WebSocket.OPEN || ws.bufferedAmount <= resumeBytes) {
          return resolve();
        }
        window.setTimeout(check, 8);
      };
      window.setTimeout(check, 8);
    });
  }

  /**
   * Automatic binary WebSocket relay fallback if direct WebRTC ICE does not connect within timeout.
   * Uses 256 KB raw binary frames (zero base64 overhead, zero JSON stringify/parse on server).
   */
  private async startWsRelaySend(offerId: string, targetId: string, files: File[], session: ActiveSession) {
    if (session.cancelled || session.usingRelay) return;
    session.usingRelay = true;
    if (session.fallbackTimer) {
      window.clearTimeout(session.fallbackTimer);
      session.fallbackTimer = null;
    }
    try {
      session.dc?.close();
    } catch {}
    try {
      session.pc?.close();
    } catch {}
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

        this.onProgress({
          offerId,
          direction: 'send',
          percent: totalBytes > 0 ? Math.min(100, (maxReportedBytes / totalBytes) * 100) : 0,
          speedBps: 0,
          etaSeconds: null,
          transferredBytes: maxReportedBytes,
          totalBytes,
          currentFile: file.name,
          mode: 'relay'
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
            // Subtract bytes still sitting in local WS send buffer so progress matches reality
            const flushedBytes = Math.max(0, pushedBytes - ws.bufferedAmount);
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

          // Yield to UI loop only occasionally (~every 20ms) instead of every single chunk
          if (now - lastYield >= 20) {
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

      // Wait for local WS buffer to finish flushing before reporting 100% sent
      const wsFinal = this.getWs();
      if (wsFinal && wsFinal.readyState === WebSocket.OPEN) {
        const drainStart = Date.now();
        while (wsFinal.readyState === WebSocket.OPEN && wsFinal.bufferedAmount > 0 && !session.cancelled) {
          const flushed = Math.max(0, pushedBytes - wsFinal.bufferedAmount);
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
          await new Promise((r) => setTimeout(r, 50));
        }
      }

      this.sendSignal({
        type: 'relay:done',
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
      if (!session.cancelled) {
        this.onError({ offerId, error: err?.message || 'Relay transfer interrupted' });
      }
      this.cancel(offerId);
    }
  }

  /**
   * Sender starts WebRTC connection AFTER the receiver explicitly clicks Accept.
   * Automatically falls back to fast binary WS relay if ICE takes > 4.5s.
   */
  async startSend(offerId: string, targetId: string, files: File[]) {
    const pc = new RTCPeerConnection(RTC_CONFIG);
    const dc = pc.createDataChannel('nexadrop-stream', { ordered: true });
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = DC_BUFFERED_LOW_THRESHOLD;

    const session: ActiveSession = {
      pc,
      dc,
      cancelled: false,
      usingRelay: false,
      fallbackTimer: null,
      rxSyncedBytes: 0,
      remoteDoneResolver: null
    };
    this.sessions.set(offerId, session);

    session.fallbackTimer = window.setTimeout(() => {
      if (!session.cancelled && !session.usingRelay && dc.readyState !== 'open') {
        this.startWsRelaySend(offerId, targetId, files, session);
      }
    }, WEBRTC_CONNECT_TIMEOUT_MS);

    pc.onicecandidate = (e) => {
      if (e.candidate && !session.usingRelay) {
        this.sendSignal({
          type: 'webrtc:ice',
          offerId,
          targetId,
          candidate: e.candidate
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (session.usingRelay || session.cancelled) return;
      if (pc.connectionState === 'failed') {
        this.startWsRelaySend(offerId, targetId, files, session);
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

      // Pick largest safe chunk size supported by the negotiated SCTP channel
      const sctpMax = pc.sctp?.maxMessageSize || BASE_CHUNK_SIZE;
      const maxChunkSize = sctpMax >= 256 * 1024 ? FAST_CHUNK_SIZE : BASE_CHUNK_SIZE;
      let chunkSize = BASE_CHUNK_SIZE;

      const waitForBuffer = () =>
        new Promise<void>((resolve) => {
          if (dc.bufferedAmount <= MAX_DC_BUFFERED_AMOUNT || dc.readyState !== 'open') {
            return resolve();
          }
          const handler = () => {
            dc.removeEventListener('bufferedamountlow', handler);
            resolve();
          };
          dc.addEventListener('bufferedamountlow', handler);
        });

      try {
        for (let i = 0; i < files.length; i++) {
          if (session.cancelled) throw new Error('Cancelled');
          const file = files[i];
          const relPath = (file as any).webkitRelativePath || '';
          dc.send(
            JSON.stringify({
              type: 'file-start',
              index: i,
              totalFiles: files.length,
              name: file.name,
              size: file.size,
              mime: file.type || 'application/octet-stream',
              relativePath: relPath,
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

          // Double-buffered pipelined read for max Wi-Fi / LAN throughput
          let offset = 0;
          let nextSlicePromise: Promise<ArrayBuffer> | null =
            file.size > 0 ? file.slice(0, Math.min(chunkSize, file.size)).arrayBuffer() : null;

          while (nextSlicePromise) {
            if (session.cancelled || dc.readyState !== 'open') throw new Error('Cancelled');
            await waitForBuffer();
            const slice = await nextSlicePromise;
            offset += slice.byteLength;

            // Scale up chunk size once buffer is healthy
            chunkSize = dc.bufferedAmount < 2 * 1024 * 1024 ? maxChunkSize : BASE_CHUNK_SIZE;

            if (offset < file.size) {
              nextSlicePromise = file
                .slice(offset, Math.min(offset + chunkSize, file.size))
                .arrayBuffer();
            } else {
              nextSlicePromise = null;
            }

            dc.send(slice);
            pushedBytes += slice.byteLength;

            const now = Date.now();
            if (now - lastReport >= PROGRESS_INTERVAL_MS || pushedBytes === totalBytes) {
              lastReport = now;
              const flushedBytes = Math.max(0, pushedBytes - dc.bufferedAmount);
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

        // Wait briefly for DC buffer to drain and receiver to confirm receipt
        const doneAckPromise = new Promise<void>((resolve) => {
          session.remoteDoneResolver = resolve;
          window.setTimeout(resolve, 4000);
        });
        dc.send(JSON.stringify({ type: 'all-done', totalBytes }));

        while (dc.readyState === 'open' && dc.bufferedAmount > 0 && !session.cancelled) {
          const flushed = Math.max(0, pushedBytes - dc.bufferedAmount);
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
        if (!session.cancelled) {
          this.onError({ offerId, error: err?.message || 'Transfer interrupted' });
        }
        this.cancel(offerId);
      }
    };

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.sendSignal({
      type: 'webrtc:offer',
      offerId,
      targetId,
      sdp: pc.localDescription
    });
  }

  /**
   * Receiver handles incoming WebRTC offer AFTER clicking Accept.
   */
  async handleOffer(offerId: string, fromId: string, sdp: RTCSessionDescriptionInit, expectedFiles: FileMeta[]) {
    const pc = new RTCPeerConnection(RTC_CONFIG);
    const session: ActiveSession = {
      pc,
      dc: null,
      cancelled: false,
      usingRelay: false,
      fallbackTimer: null,
      rxSyncedBytes: 0,
      remoteDoneResolver: null
    };
    this.sessions.set(offerId, session);

    pc.onicecandidate = (e) => {
      if (e.candidate && !session.usingRelay) {
        this.sendSignal({
          type: 'webrtc:ice',
          offerId,
          targetId: fromId,
          candidate: e.candidate
        });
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
            dc.send(
              JSON.stringify({
                type: 'rx-progress',
                percent,
                speedBps,
                etaSeconds,
                transferredBytes,
                totalBytes,
                currentFile
              })
            );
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
          try {
            ctrl = JSON.parse(msg.data);
          } catch {
            return;
          }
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
              try {
                dc.send(JSON.stringify({ type: 'rx-done', transferredBytes }));
              } catch {}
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
    this.sendSignal({
      type: 'webrtc:answer',
      offerId,
      targetId: fromId,
      sdp: pc.localDescription
    });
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

  // Backward-compatible base64 relay chunk handler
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
    try {
      await s.pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch {}
  }
}
