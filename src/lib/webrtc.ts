import type { FileMeta } from '../types';

const CHUNK_SIZE = 64 * 1024; // 64 KB WebRTC DataChannel chunks
const MAX_BUFFERED_AMOUNT = 4 * 1024 * 1024; // 4 MB high-water mark for backpressure

const RTC_CONFIG: RTCConfiguration = {
  iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' }
  ]
};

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
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  cancelled: boolean;
}

/**
 * Browser/PWA high-speed P2P transfer engine using WebRTC DataChannels (64 KB chunked streaming).
 */
export class WebRtcTransferManager {
  private sessions = new Map<string, ActiveSession>();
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

  cancel(offerId: string) {
    const s = this.sessions.get(offerId);
    if (!s) return;
    s.cancelled = true;
    try {
      s.dc?.close();
    } catch {}
    try {
      s.pc.close();
    } catch {}
    this.sessions.delete(offerId);
  }

  /**
   * Sender starts WebRTC connection AFTER the receiver explicitly clicks Accept.
   */
  async startSend(offerId: string, targetId: string, files: File[]) {
    const pc = new RTCPeerConnection(RTC_CONFIG);
    const dc = pc.createDataChannel('nexadrop-stream', { ordered: true });
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = 512 * 1024;

    const session: ActiveSession = { pc, dc, cancelled: false };
    this.sessions.set(offerId, session);

    pc.onicecandidate = (e) => {
      if (e.candidate) {
        this.sendSignal({
          type: 'webrtc:ice',
          offerId,
          targetId,
          candidate: e.candidate
        });
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed') {
        this.onError({ offerId, error: 'Peer-to-peer connection failed.' });
        this.cancel(offerId);
      }
    };

    dc.onopen = async () => {
      const totalBytes = files.reduce((sum, f) => sum + f.size, 0);
      let transferredBytes = 0;
      const startedAt = Date.now();
      let lastReport = 0;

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

          let offset = 0;
          while (offset < file.size) {
            if (session.cancelled || dc.readyState !== 'open') throw new Error('Cancelled');
            await waitForBuffer();
            const end = Math.min(offset + CHUNK_SIZE, file.size);
            const slice = await file.slice(offset, end).arrayBuffer();
            dc.send(slice);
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
    const session: ActiveSession = { pc, dc: null, cancelled: false };
    this.sessions.set(offerId, session);

    pc.onicecandidate = (e) => {
      if (e.candidate) {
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

    const triggerDownload = (blob: Blob, name: string) => {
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
    };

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
            triggerDownload(blob, currentMeta.name);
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

  async handleAnswer(offerId: string, sdp: RTCSessionDescriptionInit) {
    const s = this.sessions.get(offerId);
    if (!s) return;
    await s.pc.setRemoteDescription(new RTCSessionDescription(sdp));
  }

  async handleIce(offerId: string, candidate: RTCIceCandidateInit) {
    const s = this.sessions.get(offerId);
    if (!s) return;
    try {
      await s.pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch {}
  }
}
