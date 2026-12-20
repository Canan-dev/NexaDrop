import type { FileMeta } from '../types';

const BASE_CHUNK_SIZE = 64 * 1024; // 64 KB initial chunk size (cellular friendly)
const FAST_CHUNK_SIZE = 128 * 1024; // 128 KB adaptive chunk size once pipe warms up
const RELAY_CHUNK_SIZE = 64 * 1024; // 64 KB WebSocket relay fallback chunks
const MAX_BUFFERED_AMOUNT = 4 * 1024 * 1024; // 4 MB high-water mark for backpressure
const WEBRTC_CONNECT_TIMEOUT_MS = 3000; // Fall back to WS relay after 3s on strict NATs

const RTC_CONFIG: RTCConfiguration = {
  iceCandidatePoolSize: 4,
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

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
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

export interface WebRtcProgress {
  offerId: string;
  direction: 'send' | 'receive';
  percent: number;
  speedBps: number;
  transferredBytes: number;
  totalBytes: number;
  currentFile: string;
}

interface ActiveSession {
  pc: RTCPeerConnection | null;
  dc: RTCDataChannel | null;
  cancelled: boolean;
  usingRelay: boolean;
  fallbackTimer: number | null;
}

interface RelayReceiveState {
  currentMeta: { name: string; size: number; mime: string } | null;
  chunks: ArrayBuffer[];
  totalBytes: number;
  transferredBytes: number;
  startedAt: number;
  lastReport: number;
  savedFiles: { name: string; size: number }[];
}

/**
 * Browser/PWA high-speed P2P transfer engine using WebRTC DataChannels
 * (STUN + TURN + adaptive 64–128 KB pipelined chunking) with automatic
 * 3-second WebSocket relay fallback for restrictive mobile carrier NATs.
 */
export class WebRtcTransferManager {
  private sessions = new Map<string, ActiveSession>();
  private relayReceivers = new Map<string, RelayReceiveState>();
  private sendSignal: (msg: any) => void;
  private onProgress: (p: WebRtcProgress) => void;
  private onComplete: (info: { offerId: string; direction: 'send' | 'receive'; totalBytes: number; durationMs: number; savedFiles?: { name: string; size: number }[] }) => void;
  private onError: (info: { offerId: string; error: string }) => void;

  constructor(opts: {
    sendSignal: (msg: any) => void;
    onProgress: (p: WebRtcProgress) => void;
    onComplete: (info: { offerId: string; direction: 'send' | 'receive'; totalBytes: number; durationMs: number; savedFiles?: { name: string; size: number }[] }) => void;
    onError: (info: { offerId: string; error: string }) => void;
  }) {
    this.sendSignal = opts.sendSignal;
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
    }, 2500);
  }

  cancel(offerId: string) {
    const s = this.sessions.get(offerId);
    if (s) {
      s.cancelled = true;
      if (s.fallbackTimer) window.clearTimeout(s.fallbackTimer);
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

  /**
   * Automatic WebSocket relay fallback if direct WebRTC ICE does not connect within 3s.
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
    let transferredBytes = 0;
    const startedAt = Date.now();
    let lastReport = 0;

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
        while (offset < file.size) {
          if (session.cancelled) throw new Error('Cancelled');
          const end = Math.min(offset + RELAY_CHUNK_SIZE, file.size);
          const slice = await file.slice(offset, end).arrayBuffer();
          this.sendSignal({
            type: 'relay:chunk',
            offerId,
            targetId,
            data: arrayBufferToBase64(slice)
          });
          offset = end;
          transferredBytes += slice.byteLength;

          const now = Date.now();
          if (now - lastReport >= 100 || transferredBytes === totalBytes) {
            lastReport = now;
            const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
            this.onProgress({
              offerId,
              direction: 'send',
              percent: totalBytes > 0 ? Math.min(100, (transferredBytes / totalBytes) * 100) : 100,
              speedBps: transferredBytes / elapsedSec,
              transferredBytes,
              totalBytes,
              currentFile: file.name
            });
          }

          // Yield briefly so the browser stays responsive and WS buffer flushes smoothly
          if (offset < file.size) {
            await new Promise((r) => setTimeout(r, 4));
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

      this.sendSignal({
        type: 'relay:done',
        offerId,
        targetId,
        totalBytes
      });
      this.onComplete({
        offerId,
        direction: 'send',
        totalBytes,
        durationMs: Date.now() - startedAt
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
   * Automatically falls back to WebSocket relay if ICE takes > 3s.
   */
  async startSend(offerId: string, targetId: string, files: File[]) {
    const pc = new RTCPeerConnection(RTC_CONFIG);
    const dc = pc.createDataChannel('nexadrop-stream', { ordered: true });
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = 512 * 1024;

    const session: ActiveSession = {
      pc,
      dc,
      cancelled: false,
      usingRelay: false,
      fallbackTimer: null
    };
    this.sessions.set(offerId, session);

    // 3-second timeout: switch cleanly to WS relay on strict cellular/carrier NATs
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

    dc.onopen = async () => {
      if (session.usingRelay || session.cancelled) return;
      if (session.fallbackTimer) {
        window.clearTimeout(session.fallbackTimer);
        session.fallbackTimer = null;
      }

      const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
      let transferredBytes = 0;
      const startedAt = Date.now();
      let lastReport = 0;
      let chunkSize = BASE_CHUNK_SIZE;

      const waitForBuffer = () =>
        new Promise<void>((resolve) => {
          if (dc.bufferedAmount <= MAX_BUFFERED_AMOUNT || dc.readyState !== 'open') {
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

          // Pipeline next chunk read while sending current chunk for max cellular/Wi-Fi throughput
          let offset = 0;
          let nextSlicePromise: Promise<ArrayBuffer> | null =
            file.size > 0 ? file.slice(0, Math.min(chunkSize, file.size)).arrayBuffer() : null;

          while (nextSlicePromise) {
            if (session.cancelled || dc.readyState !== 'open') throw new Error('Cancelled');
            await waitForBuffer();
            const slice = await nextSlicePromise;
            offset += slice.byteLength;

            // Adapt chunk size upward to 128 KB once buffer drains quickly
            chunkSize = dc.bufferedAmount < 1024 * 1024 ? FAST_CHUNK_SIZE : BASE_CHUNK_SIZE;

            if (offset < file.size) {
              nextSlicePromise = file
                .slice(offset, Math.min(offset + chunkSize, file.size))
                .arrayBuffer();
            } else {
              nextSlicePromise = null;
            }

            dc.send(slice);
            transferredBytes += slice.byteLength;

            const now = Date.now();
            if (now - lastReport >= 100 || transferredBytes === totalBytes) {
              lastReport = now;
              const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
              this.onProgress({
                offerId,
                direction: 'send',
                percent: totalBytes > 0 ? Math.min(100, (transferredBytes / totalBytes) * 100) : 100,
                speedBps: transferredBytes / elapsedSec,
                transferredBytes,
                totalBytes,
                currentFile: file.name
              });
            }
          }

          dc.send(JSON.stringify({ type: 'file-end', index: i, name: file.name }));
        }

        dc.send(JSON.stringify({ type: 'all-done', totalBytes }));
        this.onComplete({
          offerId,
          direction: 'send',
          totalBytes,
          durationMs: Date.now() - startedAt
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
      fallbackTimer: null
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
    let lastReport = 0;
    const savedFiles: { name: string; size: number }[] = [];

    pc.ondatachannel = (event) => {
      const dc = event.channel;
      dc.binaryType = 'arraybuffer';
      session.dc = dc;
      startedAt = Date.now();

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
          } else if (ctrl.type === 'file-end' && currentMeta) {
            const blob = new Blob(chunks, { type: currentMeta.mime });
            this.triggerDownload(blob, currentMeta.name);
            savedFiles.push({ name: currentMeta.name, size: currentMeta.size });
            chunks = [];
            currentMeta = null;
          } else if (ctrl.type === 'all-done') {
            this.onComplete({
              offerId,
              direction: 'receive',
              totalBytes: transferredBytes,
              durationMs: Date.now() - startedAt,
              savedFiles
            });
            setTimeout(() => this.cancel(offerId), 1500);
          }
          return;
        }

        if (msg.data instanceof ArrayBuffer) {
          chunks.push(msg.data);
          transferredBytes += msg.data.byteLength;
          const now = Date.now();
          if (now - lastReport >= 100 || transferredBytes >= totalBytes) {
            lastReport = now;
            const elapsedSec = Math.max(0.05, (now - startedAt) / 1000);
            this.onProgress({
              offerId,
              direction: 'receive',
              percent: totalBytes > 0 ? Math.min(100, (transferredBytes / totalBytes) * 100) : 100,
              speedBps: transferredBytes / elapsedSec,
              transferredBytes,
              totalBytes,
              currentFile: currentMeta?.name || ''
            });
          }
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
      // Tear down stalled WebRTC session if one exists
      const s = this.sessions.get(offerId);
      if (s && !s.usingRelay) {
        s.usingRelay = true;
        try { s.dc?.close(); } catch {}
        try { s.pc?.close(); } catch {}
      }
      state = {
        currentMeta: null,
        chunks: [],
        totalBytes: Number(msg.totalBytes) || 0,
        transferredBytes: 0,
        startedAt: Date.now(),
        lastReport: 0,
        savedFiles: []
      };
      this.relayReceivers.set(offerId, state);
    }
    state.currentMeta = {
      name: msg.name || 'nexadrop-file',
      size: Number(msg.size) || 0,
      mime: msg.mime || 'application/octet-stream'
    };
    state.chunks = [];
    if (msg.totalBytes) state.totalBytes = Number(msg.totalBytes);
  }

  handleRelayChunk(msg: any) {
    const state = this.relayReceivers.get(msg.offerId);
    if (!state || typeof msg.data !== 'string') return;
    const buf = base64ToArrayBuffer(msg.data);
    state.chunks.push(buf);
    state.transferredBytes += buf.byteLength;
    const now = Date.now();
    if (now - state.lastReport >= 100 || state.transferredBytes >= state.totalBytes) {
      state.lastReport = now;
      const elapsedSec = Math.max(0.05, (now - state.startedAt) / 1000);
      this.onProgress({
        offerId: msg.offerId,
        direction: 'receive',
        percent: state.totalBytes > 0 ? Math.min(100, (state.transferredBytes / state.totalBytes) * 100) : 100,
        speedBps: state.transferredBytes / elapsedSec,
        transferredBytes: state.transferredBytes,
        totalBytes: state.totalBytes,
        currentFile: state.currentMeta?.name || ''
      });
    }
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
    this.onComplete({
      offerId: msg.offerId,
      direction: 'receive',
      totalBytes: state.transferredBytes,
      durationMs: Date.now() - state.startedAt,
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
