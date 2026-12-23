export interface VideoCompressionResult {
  file: File;
  compressed: boolean;
  originalSize: number;
  finalSize: number;
  savedPercent: number;
  reason?: string;
}

export interface VideoCompressionProgress {
  fileName: string;
  percent: number;
  originalSize: number;
  fileIndex: number;
  totalFiles: number;
}

const MIN_COMPRESS_SIZE_BYTES = 4 * 1024 * 1024; // Skip videos under 4 MB (already super fast)
const MAX_REALTIME_DURATION_SEC = 180; // Skip videos > 3 min (1x MediaRecorder would be too slow)
const EFFICIENT_BITRATE_BPS = 4.5 * 1000 * 1000; // Already efficient under 4.5 Mbps
const MIN_SAVINGS_RATIO = 0.85; // Keep compressed file only if at least 15% smaller

const VIDEO_EXT_RE = /\.(mp4|mov|webm|mkv|m4v|avi|3gp|mts|m2ts)$/i;

export function isVideoFile(file: File): boolean {
  if (file.type && file.type.startsWith('video/')) return true;
  return VIDEO_EXT_RE.test(file.name || '');
}

function pickBestMimeType(): { mimeType: string; ext: string } | null {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return null;
  }
  const candidates = [
    { mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', ext: 'mp4' },
    { mimeType: 'video/mp4;codecs=avc1,mp4a.40.2', ext: 'mp4' },
    { mimeType: 'video/mp4', ext: 'mp4' },
    { mimeType: 'video/webm;codecs=vp9,opus', ext: 'webm' },
    { mimeType: 'video/webm;codecs=vp8,opus', ext: 'webm' },
    { mimeType: 'video/webm', ext: 'webm' }
  ];
  for (const c of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(c.mimeType)) return c;
    } catch {}
  }
  return null;
}

function replaceExtension(fileName: string, newExt: string): string {
  const base = fileName.replace(/\.[^/.]+$/, '');
  return `${base}.${newExt}`;
}

function loadVideoMetadata(file: File): Promise<{ width: number; height: number; duration: number; url: string }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.preload = 'metadata';
    video.muted = true;
    video.playsInline = true;

    const cleanup = () => {
      video.onloadedmetadata = null;
      video.onerror = null;
    };

    const timer = window.setTimeout(() => {
      cleanup();
      URL.revokeObjectURL(url);
      reject(new Error('Metadata timeout'));
    }, 8000);

    video.onloadedmetadata = () => {
      window.clearTimeout(timer);
      cleanup();
      resolve({
        width: video.videoWidth || 0,
        height: video.videoHeight || 0,
        duration: Number.isFinite(video.duration) ? video.duration : 0,
        url
      });
    };

    video.onerror = () => {
      window.clearTimeout(timer);
      cleanup();
      URL.revokeObjectURL(url);
      reject(new Error('Unsupported video format'));
    };

    video.src = url;
  });
}

function computeTargetDimensions(width: number, height: number): { targetW: number; targetH: number; videoBitsPerSecond: number } {
  const maxDim = Math.max(width, height);
  // Keep 1080p for 4K sources, 720p HD for 1080p sources — sharp on phones & laptops, huge size drop
  const cap = maxDim >= 2160 ? 1920 : 1280;
  const scale = maxDim > cap ? cap / maxDim : 1;
  // Ensure even dimensions (required by H.264 encoders)
  const targetW = Math.max(2, Math.round((width * scale) / 2) * 2);
  const targetH = Math.max(2, Math.round((height * scale) / 2) * 2);
  const outMax = Math.max(targetW, targetH);

  let videoBitsPerSecond = 3_000_000; // 3 Mbps crisp 720p HD
  if (outMax >= 1600) videoBitsPerSecond = 5_000_000; // 5 Mbps crisp 1080p Full HD
  else if (outMax <= 854) videoBitsPerSecond = 1_800_000; // 1.8 Mbps crisp 480p

  return { targetW, targetH, videoBitsPerSecond };
}

/**
 * Compresses a single video in-browser while preserving crisp HD quality & audio.
 * Safely returns the original file if already efficient, too long, unsupported, cancelled,
 * or if the compressed output doesn't save at least 15%.
 */
export async function compressVideoSmart(
  file: File,
  opts: {
    fileIndex?: number;
    totalFiles?: number;
    signal?: AbortSignal;
    onProgress?: (p: VideoCompressionProgress) => void;
  } = {}
): Promise<VideoCompressionResult> {
  const originalSize = file.size;
  const fileIndex = opts.fileIndex ?? 0;
  const totalFiles = opts.totalFiles ?? 1;

  if (!isVideoFile(file)) {
    return { file, compressed: false, originalSize, finalSize: originalSize, savedPercent: 0, reason: 'not-video' };
  }
  if (originalSize < MIN_COMPRESS_SIZE_BYTES) {
    return { file, compressed: false, originalSize, finalSize: originalSize, savedPercent: 0, reason: 'already-small' };
  }
  if (opts.signal?.aborted) {
    return { file, compressed: false, originalSize, finalSize: originalSize, savedPercent: 0, reason: 'aborted' };
  }

  const chosenCodec = pickBestMimeType();
  if (!chosenCodec) {
    return { file, compressed: false, originalSize, finalSize: originalSize, savedPercent: 0, reason: 'unsupported' };
  }

  let meta: { width: number; height: number; duration: number; url: string };
  try {
    meta = await loadVideoMetadata(file);
  } catch {
    return { file, compressed: false, originalSize, finalSize: originalSize, savedPercent: 0, reason: 'metadata-error' };
  }

  const { width, height, duration, url } = meta;
  if (!width || !height || duration <= 0.5) {
    URL.revokeObjectURL(url);
    return { file, compressed: false, originalSize, finalSize: originalSize, savedPercent: 0, reason: 'invalid-meta' };
  }
  if (duration > MAX_REALTIME_DURATION_SEC) {
    URL.revokeObjectURL(url);
    return { file, compressed: false, originalSize, finalSize: originalSize, savedPercent: 0, reason: 'too-long' };
  }

  const estimatedBps = (originalSize * 8) / duration;
  const maxDim = Math.max(width, height);
  if (estimatedBps < EFFICIENT_BITRATE_BPS && maxDim <= 1280) {
    URL.revokeObjectURL(url);
    return { file, compressed: false, originalSize, finalSize: originalSize, savedPercent: 0, reason: 'already-efficient' };
  }

  const { targetW, targetH, videoBitsPerSecond } = computeTargetDimensions(width, height);

  return new Promise<VideoCompressionResult>((resolve) => {
    const video = document.createElement('video');
    video.src = url;
    video.muted = true; // Required for autoplay in mobile browsers while still capturing audio via captureStream when supported
    video.playsInline = true;
    video.crossOrigin = 'anonymous';
    video.preload = 'auto';

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');

    let recorder: MediaRecorder | null = null;
    let rafId = 0;
    let settled = false;
    const chunks: Blob[] = [];

    const finish = (result: VideoCompressionResult) => {
      if (settled) return;
      settled = true;
      if (rafId) cancelAnimationFrame(rafId);
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {}
      try {
        if (recorder && recorder.state !== 'inactive') recorder.stop();
      } catch {}
      URL.revokeObjectURL(url);
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
      resolve(result);
    };

    const onAbort = () => {
      finish({ file, compressed: false, originalSize, finalSize: originalSize, savedPercent: 0, reason: 'aborted' });
    };

    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (!ctx || typeof canvas.captureStream !== 'function') {
      return finish({ file, compressed: false, originalSize, finalSize: originalSize, savedPercent: 0, reason: 'no-canvas-stream' });
    }

    video.onerror = () => {
      finish({ file, compressed: false, originalSize, finalSize: originalSize, savedPercent: 0, reason: 'decode-error' });
    };

    video.oncanplay = async () => {
      if (settled) return;
      video.oncanplay = null;

      try {
        const canvasStream = canvas.captureStream(30);
        const tracks: MediaStreamTrack[] = [...canvasStream.getVideoTracks()];

        // Preserve original audio track when the browser supports capturing it
        try {
          const capFn = (video as any).captureStream || (video as any).mozCaptureStream;
          if (typeof capFn === 'function') {
            const srcStream: MediaStream = capFn.call(video);
            const audioTracks = srcStream.getAudioTracks();
            if (audioTracks.length > 0) {
              tracks.push(audioTracks[0]);
            }
          }
        } catch {}

        const combined = new MediaStream(tracks);
        recorder = new MediaRecorder(combined, {
          mimeType: chosenCodec.mimeType,
          videoBitsPerSecond,
          audioBitsPerSecond: 128_000
        });

        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) {
            chunks.push(ev.data);
          }
        };

        recorder.onerror = () => {
          finish({ file, compressed: false, originalSize, finalSize: originalSize, savedPercent: 0, reason: 'recorder-error' });
        };

        recorder.onstop = () => {
          if (settled) return;
          const outBlob = new Blob(chunks, { type: chosenCodec.mimeType.split(';')[0] });
          if (outBlob.size === 0 || outBlob.size >= originalSize * MIN_SAVINGS_RATIO) {
            return finish({
              file,
              compressed: false,
              originalSize,
              finalSize: originalSize,
              savedPercent: 0,
              reason: 'no-savings'
            });
          }
          const outName = replaceExtension(file.name, chosenCodec.ext);
          const outFile = new File([outBlob], outName, {
            type: outBlob.type || `video/${chosenCodec.ext}`,
            lastModified: file.lastModified
          });
          const savedPercent = Math.round(((originalSize - outFile.size) / originalSize) * 100);
          opts.onProgress?.({
            fileName: file.name,
            percent: 100,
            originalSize,
            fileIndex,
            totalFiles
          });
          finish({
            file: outFile,
            compressed: true,
            originalSize,
            finalSize: outFile.size,
            savedPercent
          });
        };

        const drawFrame = () => {
          if (settled) return;
          if (video.ended) {
            try {
              if (recorder && recorder.state !== 'inactive') recorder.stop();
            } catch {}
            return;
          }
          ctx.drawImage(video, 0, 0, targetW, targetH);
          const pct = Math.min(99, Math.max(0, (video.currentTime / duration) * 100));
          opts.onProgress?.({
            fileName: file.name,
            percent: pct,
            originalSize,
            fileIndex,
            totalFiles
          });
          rafId = requestAnimationFrame(drawFrame);
        };

        video.onended = () => {
          if (settled) return;
          try {
            if (recorder && recorder.state !== 'inactive') recorder.stop();
          } catch {}
        };

        recorder.start(250);
        await video.play();
        drawFrame();
      } catch {
        finish({ file, compressed: false, originalSize, finalSize: originalSize, savedPercent: 0, reason: 'play-error' });
      }
    };

    video.load();
  });
}
