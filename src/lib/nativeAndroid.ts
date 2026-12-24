import type { FileMeta } from '../types';

export interface NativeLocalInfo {
  tcpPort: number;
  listening: boolean;
  localIps: string[];
  downloadDir: string;
}

interface NexaTcpNative {
  getLocalInfo: () => Promise<NativeLocalInfo>;
  authorizeOffer: (payload: { offerId: string; totalBytes: number }) => Promise<{ ok: boolean }>;
  revokeOffer: (payload: { offerId: string }) => Promise<{ ok: boolean }>;
  pickFiles: () => Promise<{ files: FileMeta[] }>;
  sendFiles: (payload: {
    offerId: string;
    host: string;
    port: number;
    files: FileMeta[];
  }) => Promise<{ offerId: string; direction: 'send'; totalBytes: number; durationMs: number }>;
  addListener: (eventName: string, cb: (data: any) => void) => Promise<{ remove: () => void }>;
}

function getCapacitor(): any {
  return typeof window !== 'undefined' ? (window as any).Capacitor : null;
}

export function isNativeAndroid(): boolean {
  const cap = getCapacitor();
  return Boolean(cap?.isNativePlatform?.() && cap?.getPlatform?.() === 'android');
}

export function getNexaTcp(): NexaTcpNative | null {
  if (!isNativeAndroid()) return null;
  const plugin = getCapacitor()?.Plugins?.NexaTcp;
  return plugin || null;
}
