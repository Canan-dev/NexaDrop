export interface UserProfile {
  id: string;
  name: string;
  phone: string;
  photo: string; // data URL (256x256 WebP/JPEG)
  deviceName: string;
  deviceType: 'desktop' | 'web';
  platform: string;
  syncedDeviceIds: string[];
}

export interface PeerInfo extends UserProfile {
  tcpPort?: number | null;
  localIps?: string[];
  remoteIp?: string;
  connectedAt?: number;
}

export interface FileMeta {
  id: string;
  name: string;
  size: number;
  type: string;
  relativePath?: string;
  path?: string; // Electron disk path for zero-RAM TCP streaming
  uri?: string; // Android content:// URI for native TCP streaming
}

export interface TransferOffer {
  offerId: string;
  senderId: string;
  senderName: string;
  senderPhone: string;
  senderPhoto: string;
  senderDeviceName?: string;
  senderDeviceType?: 'desktop' | 'web';
  senderIp?: string;
  files: FileMeta[];
  totalSize: number;
  thumbnail?: string;
}

export type PeerTransferStatus =
  | 'idle'
  | 'waiting'
  | 'sending'
  | 'receiving'
  | 'sent'
  | 'received'
  | 'declined'
  | 'cancelled'
  | 'error';

export interface PeerTransferState {
  offerId?: string;
  status: PeerTransferStatus;
  percent: number;
  speedBps: number;
  etaSeconds?: number | null;
  transferredBytes: number;
  totalBytes: number;
  currentFile?: string;
  message?: string;
  mode?: 'tcp' | 'webrtc' | 'relay';
  savedFiles?: { name: string; path?: string; size: number }[];
}

export interface AppSettings {
  alwaysAsk: boolean; // ON by default!
  soundEnabled: boolean;
  notificationsEnabled: boolean;
  compressVideos: boolean; // Smart HD video compression ON by default
}

export interface TransferHistoryItem {
  id: string;
  direction: 'send' | 'receive';
  peerName: string;
  peerPhone: string;
  fileCount: number;
  firstFileName: string;
  totalSize: number;
  status: 'completed' | 'declined' | 'cancelled' | 'error';
  mode: 'tcp' | 'webrtc';
  timestamp: number;
  savedPath?: string;
}

export interface ElectronBridge {
  isElectron: boolean;
  platform: string;
  getSystemInfo: () => Promise<any>;
  loadProfile: () => Promise<UserProfile | null>;
  saveProfile: (profile: UserProfile) => Promise<boolean>;
  clearProfile: () => Promise<boolean>;
  getDownloadDir: () => Promise<string>;
  chooseDownloadDir: () => Promise<string>;
  openPath: (targetPath: string) => Promise<string>;
  showItemInFolder: (targetPath: string) => Promise<void>;
  pickFiles: () => Promise<FileMeta[]>;
  pickFolder: () => Promise<FileMeta[]>;
  tcpAuthorizeOffer: (payload: { offerId: string; files: FileMeta[]; totalBytes: number }) => Promise<any>;
  tcpRevokeOffer: (offerId: string) => Promise<any>;
  tcpSendFiles: (payload: { offerId: string; host: string; port: number; files: FileMeta[] }) => Promise<any>;
  getTcpStatus: () => Promise<any>;
  showNotification: (payload: { title: string; body: string }) => Promise<boolean>;
  checkFirewall: () => Promise<any>;
  addFirewallRule: () => Promise<any>;
  getHotspotStatus: () => Promise<any>;
  setHotspotEnabled: (enable: boolean) => Promise<any>;
  getBleStatus: () => Promise<any>;
  onTcpProgress: (cb: (data: any) => void) => () => void;
  onTcpComplete: (cb: (data: any) => void) => () => void;
  onTcpError: (cb: (data: any) => void) => () => void;
  onTcpStatus: (cb: (data: any) => void) => () => void;
}

declare global {
  interface Window {
    nexaElectron?: ElectronBridge;
  }
}
