import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Settings,
  Download,
  Check,
  X,
  Share,
  PlusSquare,
  Search
} from 'lucide-react';
import type {
  AppSettings,
  FileMeta,
  PeerInfo,
  PeerTransferState,
  TransferHistoryItem,
  TransferOffer,
  UserProfile
} from './types';
import {
  loadHistory,
  loadPersistedProfile,
  loadProfileSyncFromLocalStorage,
  loadSettings,
  persistProfile,
  saveHistory,
  saveProfileSyncToLocalStorage,
  saveSettings
} from './lib/storage';
import { formatBytes, formatEta, formatSpeed, generateThumbnailFromFile, playChime } from './lib/format';
import { recompressDataUrlToJpeg } from './lib/image';
import { compressVideoSmart, isVideoFile } from './lib/videoCompress';
import { getNexaTcp, isNativeAndroid } from './lib/nativeAndroid';
import { WebRtcTransferManager } from './lib/webrtc';
import { Avatar } from './components/Avatar';
import { ProfileEditorModal } from './components/ProfileEditorModal';
import { IncomingOfferModal } from './components/IncomingOfferModal';
import { SettingsDrawer } from './components/SettingsDrawer';

const RING_RADIUS = 46;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

// Immediate top-level WebSocket initialization (<200ms discovery on page open)
const getWsUrl = () => {
  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${wsProto}//${window.location.host}/ws`;
};

let initialProfile: UserProfile | null = null;
let bootstrapWs: WebSocket | null = null;
let bootstrapPeers: PeerInfo[] | null = null;
let bootstrapVersion: string | null = null;

try {
  if (typeof window !== 'undefined') {
    // Purge any stale Service Worker caches immediately on load
    if ('caches' in window) {
      caches.keys().then((keys) => keys.forEach((k) => caches.delete(k))).catch(() => {});
    }

    initialProfile = loadProfileSyncFromLocalStorage();
    const isElectronBoot = Boolean(window.nexaElectron?.isElectron);
    bootstrapWs = new WebSocket(getWsUrl());
    bootstrapWs.binaryType = 'arraybuffer';
    bootstrapWs.onopen = () => {
      const savedProfile = loadProfileSyncFromLocalStorage();
      const safePhoto =
        savedProfile.photo && savedProfile.photo.length <= 25000 ? savedProfile.photo : '';
      try {
        bootstrapWs?.send(
          JSON.stringify({
            type: 'join',
            info: {
              ...savedProfile,
              photo: safePhoto,
              tcpPort: isElectronBoot ? 55443 : null,
              localIps: []
            }
          })
        );
      } catch {}
    };
    bootstrapWs.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.type === 'welcome' && typeof msg.version === 'string') {
          bootstrapVersion = msg.version;
        } else if ((msg.type === 'peers' || msg.type === 'peers:update' || msg.type === 'peer:registered') && Array.isArray(msg.peers)) {
          bootstrapPeers = msg.peers;
        }
      } catch {}
    };
  }
} catch {}

const checkIsStandalone = (): boolean => {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (window.navigator as Navigator & { standalone?: boolean }).standalone === true
  );
};

const checkIsIosSafari = (): boolean => {
  if (typeof window === 'undefined') return false;
  const ua = window.navigator.userAgent;
  const isIos =
    /iPhone|iPad|iPod/i.test(ua) ||
    (window.navigator.platform === 'MacIntel' && window.navigator.maxTouchPoints > 1);
  const isOtherBrowser = /CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo/i.test(ua);
  return isIos && !isOtherBrowser && !checkIsStandalone();
};

export const App: React.FC = () => {
  const isElectron = Boolean(window.nexaElectron?.isElectron);
  const isAndroidApp = isNativeAndroid();
  const hasNativeTcp = isElectron || isAndroidApp;

  const [profile, setProfile] = useState<UserProfile>(() => initialProfile || loadProfileSyncFromLocalStorage());
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  const [, setHistory] = useState<TransferHistoryItem[]>(() => loadHistory());
  const [peers, setPeers] = useState<PeerInfo[]>(() => bootstrapPeers || []);
  const [downloadDir, setDownloadDir] = useState('Downloads folder');
  const [localIps, setLocalIps] = useState<string[]>([]);
  const [tcpPort, setTcpPort] = useState<number>(55443);

  // UI modals & drawers
  const [showProfileEditor, setShowProfileEditor] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [dragTargetPeerId, setDragTargetPeerId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [updateNotice, setUpdateNotice] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');

  // Consent Gate & Transfer State
  const [incomingOffer, setIncomingOffer] = useState<TransferOffer | null>(null);
  const [peerTransfers, setPeerTransfers] = useState<Record<string, PeerTransferState>>({});
  const [activeBanner, setActiveBanner] = useState<{
    offerId: string;
    peerName: string;
    direction: 'send' | 'receive';
    percent: number;
    speedBps: number;
    etaSeconds: number | null;
    transferredBytes: number;
    totalBytes: number;
    currentFile: string;
    mode: 'tcp' | 'webrtc' | 'relay';
    peerId: string;
  } | null>(null);
  const [compressionBanner, setCompressionBanner] = useState<{
    fileName: string;
    percent: number;
    originalSize: number;
    fileIndex: number;
    totalFiles: number;
  } | null>(null);

  // PWA install prompt & smart detection
  const [deferredInstallPrompt, setDeferredInstallPrompt] = useState<any>(null);
  const [isInstalled, setIsInstalled] = useState<boolean>(() => checkIsStandalone());
  const [isIosSafari] = useState<boolean>(() => checkIsIosSafari());
  const [showIosInstallModal, setShowIosInstallModal] = useState(false);

  // Mutable refs for event callbacks
  const wsRef = useRef<WebSocket | null>(null);
  const profileRef = useRef<UserProfile>(profile);
  const settingsRef = useRef<AppSettings>(settings);
  const peersRef = useRef<PeerInfo[]>(peers);
  const tcpPortRef = useRef<number>(tcpPort);
  const localIpsRef = useRef<string[]>(localIps);
  const pendingOutgoingFilesRef = useRef<Map<string, { targetId: string; webFiles?: File[]; electronFiles?: FileMeta[] }>>(new Map());
  const offerToPeerRef = useRef<Map<string, { peerId: string; direction: 'send' | 'receive'; meta?: TransferOffer }>>(new Map());
  const acceptedOfferMetaRef = useRef<Map<string, TransferOffer>>(new Map());
  const filePickerTargetRef = useRef<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const currentVersionRef = useRef<string | null>(bootstrapVersion);
  const activeBannerRef = useRef<typeof activeBanner>(activeBanner);
  const compressionAbortRef = useRef<AbortController | null>(null);
  const lastPongRef = useRef<number>(Date.now());
  const pongTimeoutRef = useRef<number | null>(null);

  profileRef.current = profile;
  settingsRef.current = settings;
  peersRef.current = peers;
  tcpPortRef.current = tcpPort;
  localIpsRef.current = localIps;
  activeBannerRef.current = activeBanner;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
  }, []);

  // Lightweight version check strictly inside WebSocket 'welcome' — no polling or DOM hot-swapping
  const handleServerVersion = useCallback((newVersion: string) => {
    if (!newVersion) return;
    if (!currentVersionRef.current) {
      currentVersionRef.current = newVersion;
      return;
    }
    if (newVersion === currentVersionRef.current) return;
    currentVersionRef.current = newVersion;
    if (!activeBannerRef.current) {
      setUpdateNotice(true);
    }
  }, []);

  const appendHistory = useCallback((entry: TransferHistoryItem) => {
    setHistory((prev) => {
      const next = [entry, ...prev].slice(0, 40);
      saveHistory(next);
      return next;
    });
  }, []);

  const updatePeerTransfer = useCallback((peerId: string, patch: Partial<PeerTransferState>) => {
    setPeerTransfers((prev) => {
      const existing: PeerTransferState = prev[peerId] || {
        status: 'idle',
        percent: 0,
        speedBps: 0,
        transferredBytes: 0,
        totalBytes: 0
      };
      return {
        ...prev,
        [peerId]: {
          ...existing,
          ...patch
        }
      };
    });
  }, []);

  const sendWs = useCallback((payload: any) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(payload));
    }
  }, []);

  const notifySystem = useCallback((title: string, body: string) => {
    if (window.nexaElectron?.showNotification) {
      window.nexaElectron.showNotification({ title, body }).catch(() => {});
      return;
    }
    if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try {
        new Notification(title, { body, icon: './icon-192.png' });
      } catch {}
    }
  }, []);

  const handleTransferComplete = useCallback(
    (info: {
      offerId: string;
      direction: 'send' | 'receive';
      totalBytes: number;
      durationMs: number;
      savedFiles?: { name: string; path?: string; size: number }[];
      mode: 'tcp' | 'webrtc';
    }) => {
      const mapping = offerToPeerRef.current.get(info.offerId);
      const peerId = mapping?.peerId;
      if (peerId) {
        updatePeerTransfer(peerId, {
          status: info.direction === 'send' ? 'sent' : 'received',
          percent: 100,
          speedBps: 0,
          savedFiles: info.savedFiles
        });
        setTimeout(() => {
          setPeerTransfers((prev) => {
            if (prev[peerId]?.offerId === info.offerId) {
              const copy = { ...prev };
              delete copy[peerId];
              return copy;
            }
            return prev;
          });
        }, 4200);
      }

      setActiveBanner((b) => (b && b.offerId === info.offerId ? null : b));
      if (settingsRef.current.soundEnabled) playChime('complete');

      const peerName = peersRef.current.find((p) => p.id === peerId)?.name || mapping?.meta?.senderName || 'Device';
      const peerPhone = peersRef.current.find((p) => p.id === peerId)?.phone || mapping?.meta?.senderPhone || '';
      const firstFile =
        info.savedFiles?.[0]?.name ||
        mapping?.meta?.files?.[0]?.name ||
        pendingOutgoingFilesRef.current.get(info.offerId)?.electronFiles?.[0]?.name ||
        pendingOutgoingFilesRef.current.get(info.offerId)?.webFiles?.[0]?.name ||
        'File';
      const fileCount =
        info.savedFiles?.length ||
        mapping?.meta?.files?.length ||
        pendingOutgoingFilesRef.current.get(info.offerId)?.electronFiles?.length ||
        pendingOutgoingFilesRef.current.get(info.offerId)?.webFiles?.length ||
        1;

      appendHistory({
        id: info.offerId,
        direction: info.direction,
        peerName,
        peerPhone,
        fileCount,
        firstFileName: firstFile,
        totalSize: info.totalBytes,
        status: 'completed',
        mode: info.mode,
        timestamp: Date.now(),
        savedPath: info.savedFiles?.[0]?.path
      });

      showToast(
        info.direction === 'send'
          ? `Sent ${fileCount} ${fileCount === 1 ? 'file' : 'files'} to ${peerName}`
          : `Saved ${fileCount} ${fileCount === 1 ? 'file' : 'files'} to Downloads`
      );

      pendingOutgoingFilesRef.current.delete(info.offerId);
      acceptedOfferMetaRef.current.delete(info.offerId);
    },
    [appendHistory, showToast, updatePeerTransfer]
  );

  // WebRTC DataChannel Manager
  const webrtcRef = useRef<WebRtcTransferManager | null>(null);
  if (!webrtcRef.current) {
    webrtcRef.current = new WebRtcTransferManager({
      sendSignal: sendWs,
      getWs: () => wsRef.current,
      onProgress: (p) => {
        const mapping = offerToPeerRef.current.get(p.offerId);
        const peerId = mapping?.peerId;
        if (peerId) {
          const txMode = p.mode === 'relay' ? 'relay' : 'webrtc';
          updatePeerTransfer(peerId, {
            offerId: p.offerId,
            status: p.direction === 'send' ? 'sending' : 'receiving',
            percent: p.percent,
            speedBps: p.speedBps,
            etaSeconds: p.etaSeconds,
            transferredBytes: p.transferredBytes,
            totalBytes: p.totalBytes,
            currentFile: p.currentFile,
            mode: txMode
          });
          const peerName = peersRef.current.find((x) => x.id === peerId)?.name || 'Peer';
          setActiveBanner({
            offerId: p.offerId,
            peerName,
            direction: p.direction,
            percent: p.percent,
            speedBps: p.speedBps,
            etaSeconds: p.etaSeconds,
            transferredBytes: p.transferredBytes,
            totalBytes: p.totalBytes,
            currentFile: p.currentFile,
            mode: txMode,
            peerId
          });
        }
      },
      onComplete: (info) => handleTransferComplete({ ...info, mode: 'webrtc' }),
      onError: ({ offerId, error }) => {
        const mapping = offerToPeerRef.current.get(offerId);
        if (mapping?.peerId) {
          updatePeerTransfer(mapping.peerId, { status: 'error', message: error });
        }
        setActiveBanner((b) => (b && b.offerId === offerId ? null : b));
        showToast(error || 'Transfer failed');
      }
    });
  }

  // Subscribe to native TCP progress events (Electron desktop & Capacitor Android APK)
  useEffect(() => {
    const handleProg = (p: any) => {
      const mapping = offerToPeerRef.current.get(p.offerId);
      const peerId = mapping?.peerId;
      if (peerId) {
        const etaSeconds =
          typeof p.etaSeconds === 'number'
            ? p.etaSeconds
            : p.speedBps > 0 && p.totalBytes > p.transferredBytes
            ? (p.totalBytes - p.transferredBytes) / p.speedBps
            : p.totalBytes > 0 && p.transferredBytes >= p.totalBytes
            ? 0
            : null;
        updatePeerTransfer(peerId, {
          offerId: p.offerId,
          status: p.direction === 'send' ? 'sending' : 'receiving',
          percent: p.percent,
          speedBps: p.speedBps,
          etaSeconds,
          transferredBytes: p.transferredBytes,
          totalBytes: p.totalBytes,
          currentFile: p.currentFile,
          mode: 'tcp'
        });
        const peerName = peersRef.current.find((x) => x.id === peerId)?.name || 'Peer';
        setActiveBanner({
          offerId: p.offerId,
          peerName,
          direction: p.direction,
          percent: p.percent,
          speedBps: p.speedBps,
          etaSeconds,
          transferredBytes: p.transferredBytes,
          totalBytes: p.totalBytes,
          currentFile: p.currentFile,
          mode: 'tcp',
          peerId
        });
      }
    };
    const handleDone = (info: any) => {
      handleTransferComplete({ ...info, mode: 'tcp' });
    };
    const handleErr = ({ offerId, error }: any) => {
      const mapping = offerToPeerRef.current.get(offerId);
      if (mapping?.peerId) {
        updatePeerTransfer(mapping.peerId, { status: 'error', message: error });
      }
      setActiveBanner((b) => (b && b.offerId === offerId ? null : b));
      showToast(`TCP Transfer Error: ${error}`);
    };

    if (window.nexaElectron) {
      const unsubProg = window.nexaElectron.onTcpProgress(handleProg);
      const unsubDone = window.nexaElectron.onTcpComplete(handleDone);
      const unsubErr = window.nexaElectron.onTcpError(handleErr);
      return () => {
        unsubProg();
        unsubDone();
        unsubErr();
      };
    }

    const nexaTcp = getNexaTcp();
    if (!nexaTcp) return;
    const handles: { remove: () => void }[] = [];
    let cancelled = false;
    Promise.all([
      nexaTcp.addListener('tcpProgress', handleProg),
      nexaTcp.addListener('tcpComplete', handleDone),
      nexaTcp.addListener('tcpError', handleErr)
    ])
      .then((list) => {
        if (cancelled) {
          list.forEach((h) => h.remove());
        } else {
          handles.push(...list);
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      handles.forEach((h) => h.remove());
    };
  }, [handleTransferComplete, showToast, updatePeerTransfer]);

  // Accept incoming offer helper (used by both manual Accept button & synced-device auto-accept)
  const acceptOffer = useCallback(
    async (offer: TransferOffer, autoAccepted = false) => {
      setIncomingOffer(null);
      acceptedOfferMetaRef.current.set(offer.offerId, offer);
      offerToPeerRef.current.set(offer.offerId, {
        peerId: offer.senderId,
        direction: 'receive',
        meta: offer
      });

      const senderPeer = peersRef.current.find((p) => p.id === offer.senderId);
      const senderHasTcp = Boolean(
        offer.senderDeviceType === 'desktop' || (senderPeer?.tcpPort && senderPeer?.localIps?.length)
      );
      const nexaTcp = getNexaTcp();
      const canUseTcp = Boolean((window.nexaElectron || nexaTcp) && senderHasTcp);
      let mode: 'tcp' | 'webrtc' = 'webrtc';
      let tcpHost = '';
      let chosenTcpPort: number | null = null;

      if (canUseTcp) {
        if (window.nexaElectron) {
          await window.nexaElectron.tcpAuthorizeOffer({
            offerId: offer.offerId,
            files: offer.files,
            totalBytes: offer.totalSize
          });
        } else if (nexaTcp) {
          await nexaTcp.authorizeOffer({
            offerId: offer.offerId,
            totalBytes: offer.totalSize
          });
        }
        mode = 'tcp';
        tcpHost = localIps[0] || '';
        chosenTcpPort = tcpPort;
      }

      updatePeerTransfer(offer.senderId, {
        offerId: offer.offerId,
        status: 'receiving',
        percent: 0,
        speedBps: 0,
        etaSeconds: null,
        transferredBytes: 0,
        totalBytes: offer.totalSize,
        currentFile: offer.files[0]?.name || '',
        mode
      });

      setActiveBanner({
        offerId: offer.offerId,
        peerName: offer.senderName,
        direction: 'receive',
        percent: 0,
        speedBps: 0,
        etaSeconds: null,
        transferredBytes: 0,
        totalBytes: offer.totalSize,
        currentFile: offer.files[0]?.name || 'Connecting…',
        mode,
        peerId: offer.senderId
      });

      sendWs({
        type: 'transfer:accept',
        offerId: offer.offerId,
        mode,
        tcpHost,
        tcpPort: chosenTcpPort,
        autoAccepted
      });

      if (autoAccepted) {
        showToast(`Auto-accepted drop from synced device ${offer.senderName}`);
      }
    },
    [localIps, sendWs, showToast, tcpPort, updatePeerTransfer]
  );

  const declineOffer = useCallback(
    (offer: TransferOffer) => {
      setIncomingOffer(null);
      sendWs({
        type: 'transfer:decline',
        offerId: offer.offerId,
        reason: 'Declined'
      });
      if (settingsRef.current.soundEnabled) playChime('decline');
      appendHistory({
        id: offer.offerId,
        direction: 'receive',
        peerName: offer.senderName,
        peerPhone: offer.senderPhone,
        fileCount: offer.files.length,
        firstFileName: offer.files[0]?.name || 'File',
        totalSize: offer.totalSize,
        status: 'declined',
        mode: offer.senderDeviceType === 'desktop' && isElectron ? 'tcp' : 'webrtc',
        timestamp: Date.now()
      });
    },
    [appendHistory, isElectron, sendWs]
  );

  // Hydrate full profile (IndexedDB / Electron userData) & system info in background
  // without blocking initial WebSocket discovery
  useEffect(() => {
    (async () => {
      const loaded = await loadPersistedProfile();
      const prev = profileRef.current;
      const changed =
        loaded.id !== prev.id ||
        loaded.name !== prev.name ||
        loaded.phone !== prev.phone ||
        loaded.photo !== prev.photo;

      profileRef.current = loaded;
      setProfile(loaded);

      let nextTcpPort = tcpPortRef.current;
      let nextLocalIps = localIpsRef.current;

      if (window.nexaElectron) {
        try {
          const sys = await window.nexaElectron.getSystemInfo();
          setDownloadDir(sys.downloadDir);
          nextLocalIps = sys.localIps || [];
          nextTcpPort = sys.tcpPort || 55443;
          setLocalIps(nextLocalIps);
          setTcpPort(nextTcpPort);
        } catch {}
      } else {
        const nexaTcp = getNexaTcp();
        if (nexaTcp) {
          try {
            const sys = await nexaTcp.getLocalInfo();
            setDownloadDir(sys.downloadDir || 'Downloads/NexaDrop');
            nextLocalIps = sys.localIps || [];
            nextTcpPort = sys.tcpPort || 55443;
            setLocalIps(nextLocalIps);
            setTcpPort(nextTcpPort);
          } catch {}
        }
      }

      if (changed || (hasNativeTcp && nextLocalIps.length > 0)) {
        sendWs({
          type: 'peer:update',
          profile: {
            ...loaded,
            tcpPort: hasNativeTcp ? nextTcpPort : null,
            localIps: hasNativeTcp ? nextLocalIps : []
          }
        });
      }
    })();
  }, [hasNativeTcp, isElectron, sendWs]);

  // PWA install prompt & installed state listeners
  useEffect(() => {
    const standaloneQuery = window.matchMedia('(display-mode: standalone)');
    const handleStandaloneChange = () => {
      if (checkIsStandalone()) {
        setIsInstalled(true);
        setDeferredInstallPrompt(null);
        setShowIosInstallModal(false);
      }
    };
    const handleBeforeInstall = (e: any) => {
      e.preventDefault();
      if (!checkIsStandalone()) {
        setDeferredInstallPrompt(e);
      }
    };
    const handleAppInstalled = () => {
      setIsInstalled(true);
      setDeferredInstallPrompt(null);
      setShowIosInstallModal(false);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstall);
    window.addEventListener('appinstalled', handleAppInstalled);
    standaloneQuery.addEventListener?.('change', handleStandaloneChange);
    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstall);
      window.removeEventListener('appinstalled', handleAppInstalled);
      standaloneQuery.removeEventListener?.('change', handleStandaloneChange);
    };
  }, []);

  // Attach handlers to bootstrap WebSocket immediately (or open a new one) for <200ms discovery
  useEffect(() => {
    let closedByUs = false;
    let reconnectTimer: number | null = null;

    const sendJoin = (ws: WebSocket) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const savedProfile = loadProfileSyncFromLocalStorage();
      const merged = {
        ...savedProfile,
        ...profileRef.current,
        tcpPort: hasNativeTcp ? tcpPortRef.current : null,
        localIps: hasNativeTcp ? localIpsRef.current : []
      };
      const isPhotoOversized = Boolean(merged.photo && merged.photo.length > 25000);
      const safeInfo = {
        ...merged,
        photo: isPhotoOversized ? '' : merged.photo
      };

      try {
        ws.send(JSON.stringify({ type: 'join', info: safeInfo }));
      } catch {}

      if (isPhotoOversized && merged.photo) {
        recompressDataUrlToJpeg(merged.photo, 110, 0.7)
          .then((compactPhoto) => {
            const updated: UserProfile = { ...merged, photo: compactPhoto };
            profileRef.current = updated;
            setProfile(updated);
            saveProfileSyncToLocalStorage(updated);
            persistProfile(updated).catch(() => {});
            if (ws.readyState === WebSocket.OPEN) {
              try {
                ws.send(JSON.stringify({ type: 'peer:update', profile: updated }));
              } catch {}
            }
          })
          .catch(() => {});
      }
    };

    const bindSocket = (ws: WebSocket) => {
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      if (ws.readyState === WebSocket.OPEN) {
        lastPongRef.current = Date.now();
        if (bootstrapPeers) {
          const myId = profileRef.current?.id;
          const others = bootstrapPeers.filter((p) => p.id && p.id !== myId);
          setPeers(others);
        }
      }

      ws.onopen = () => {
        lastPongRef.current = Date.now();
        sendJoin(ws);
      };

      ws.onmessage = async (event) => {
        // Fast-path: raw binary WebSocket relay chunks
        if (event.data instanceof ArrayBuffer) {
          webrtcRef.current?.handleRelayBinary(event.data);
          return;
        }
        if (typeof Blob !== 'undefined' && event.data instanceof Blob) {
          const buf = await event.data.arrayBuffer();
          webrtcRef.current?.handleRelayBinary(buf);
          return;
        }

        let msg: any;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        switch (msg.type) {
          case 'pong': {
            lastPongRef.current = Date.now();
            if (pongTimeoutRef.current) {
              window.clearTimeout(pongTimeoutRef.current);
              pongTimeoutRef.current = null;
            }
            break;
          }
          case 'welcome': {
            lastPongRef.current = Date.now();
            const myId = msg.id || profileRef.current?.id;
            console.log(`[NexaDrop] Connected as ${myId} | Online peers: ${peersRef.current.length}`);
            if (typeof msg.version === 'string') {
              handleServerVersion(msg.version);
            }
            break;
          }
          case 'peers':
          case 'peer:registered':
          case 'peers:update': {
            if (Array.isArray(msg.peers)) {
              const myId = profileRef.current?.id;
              const others = msg.peers.filter((p: PeerInfo) => p.id && p.id !== myId);
              setPeers(others);
              console.log(`[NexaDrop] Connected as ${myId} | Online peers: ${others.length}`);
            }
            break;
          }

          // Receiver side: metadata-only offer arrives (zero bytes sent yet!)
          case 'transfer:offer': {
            const offer = msg as TransferOffer;
            const curProfile = profileRef.current;
            const curSettings = settingsRef.current;
            const isSyncedSender = Boolean(
              curProfile?.syncedDeviceIds?.includes(offer.senderId)
            );

            if (!curSettings.alwaysAsk && isSyncedSender) {
              acceptOffer(offer, true);
              return;
            }

            setIncomingOffer(offer);
            if (curSettings.soundEnabled) playChime('offer');
            notifySystem(
              `NexaDrop from ${offer.senderName}`,
              `${offer.files.length} ${offer.files.length === 1 ? 'file' : 'files'} (${formatBytes(offer.totalSize)}) — Tap to Accept or Decline`
            );
            break;
          }

          // Sender side: receiver clicked Accept! Unlock high-speed stream.
          case 'transfer:accept': {
            const pending = pendingOutgoingFilesRef.current.get(msg.offerId);
            if (!pending) return;

            offerToPeerRef.current.set(msg.offerId, {
              peerId: pending.targetId,
              direction: 'send'
            });

            if (msg.mode === 'tcp' && pending.electronFiles?.length && (window.nexaElectron || getNexaTcp())) {
              const targetPeer = peersRef.current.find((p) => p.id === pending.targetId);
              const host = msg.tcpHost || targetPeer?.localIps?.[0] || targetPeer?.remoteIp || '127.0.0.1';
              const port = msg.tcpPort || targetPeer?.tcpPort || 55443;
              updatePeerTransfer(pending.targetId, {
                offerId: msg.offerId,
                status: 'sending',
                percent: 0,
                mode: 'tcp'
              });
              const nexaTcp = getNexaTcp();
              const sendPromise = window.nexaElectron
                ? window.nexaElectron.tcpSendFiles({
                    offerId: msg.offerId,
                    host,
                    port,
                    files: pending.electronFiles
                  })
                : nexaTcp!.sendFiles({
                    offerId: msg.offerId,
                    host,
                    port,
                    files: pending.electronFiles
                  });
              sendPromise.catch((err) => {
                updatePeerTransfer(pending.targetId, {
                  status: 'error',
                  message: err?.message || 'TCP send failed'
                });
              });
            } else if (pending.webFiles?.length) {
              updatePeerTransfer(pending.targetId, {
                offerId: msg.offerId,
                status: 'sending',
                percent: 0,
                mode: 'webrtc'
              });
              webrtcRef.current?.startSend(msg.offerId, pending.targetId, pending.webFiles);
            }
            break;
          }

          // Sender side: receiver clicked Decline!
          case 'transfer:decline': {
            const mapping = offerToPeerRef.current.get(msg.offerId);
            const peerId = mapping?.peerId || msg.receiverId;
            if (peerId) {
              updatePeerTransfer(peerId, {
                offerId: msg.offerId,
                status: 'declined',
                percent: 0,
                message: 'Declined'
              });
              setTimeout(() => {
                setPeerTransfers((prev) => {
                  if (prev[peerId]?.offerId === msg.offerId) {
                    const copy = { ...prev };
                    delete copy[peerId];
                    return copy;
                  }
                  return prev;
                });
              }, 3800);
            }
            if (settingsRef.current.soundEnabled) playChime('decline');
            pendingOutgoingFilesRef.current.delete(msg.offerId);
            showToast('Declined by recipient');
            break;
          }

          case 'transfer:cancel': {
            webrtcRef.current?.cancel(msg.offerId);
            window.nexaElectron?.tcpRevokeOffer(msg.offerId).catch(() => {});
            getNexaTcp()?.revokeOffer({ offerId: msg.offerId }).catch(() => {});
            setActiveBanner((b) => (b && b.offerId === msg.offerId ? null : b));
            setIncomingOffer((cur) => (cur && cur.offerId === msg.offerId ? null : cur));
            if (msg.fromId) {
              updatePeerTransfer(msg.fromId, { status: 'cancelled', percent: 0 });
            }
            break;
          }

          case 'webrtc:offer': {
            const meta = acceptedOfferMetaRef.current.get(msg.offerId);
            if (!meta) return;
            await webrtcRef.current?.handleOffer(msg.offerId, msg.fromId, msg.sdp, meta.files);
            break;
          }
          case 'webrtc:answer': {
            await webrtcRef.current?.handleAnswer(msg.offerId, msg.sdp);
            break;
          }
          case 'webrtc:ice': {
            await webrtcRef.current?.handleIce(msg.offerId, msg.candidate);
            break;
          }
          case 'transfer:progress': {
            webrtcRef.current?.handleRemoteProgress(msg);
            break;
          }
          case 'relay:start': {
            webrtcRef.current?.handleRelayStart(msg);
            break;
          }
          case 'relay:chunk': {
            webrtcRef.current?.handleRelayChunk(msg);
            break;
          }
          case 'relay:file-end': {
            webrtcRef.current?.handleRelayFileEnd(msg);
            break;
          }
          case 'relay:done': {
            webrtcRef.current?.handleRelayDone(msg);
            break;
          }
          case 'relay:http-ready': {
            webrtcRef.current?.handleRelayHttpReady(msg);
            break;
          }
          case 'relay:http-done': {
            webrtcRef.current?.handleRelayHttpDone(msg);
            break;
          }
        }
      };

      ws.onclose = () => {
        if (!closedByUs) {
          reconnectTimer = window.setTimeout(connect, 1800);
        }
      };
    };

    const connect = () => {
      const ws = new WebSocket(getWsUrl());
      ws.binaryType = 'arraybuffer';
      bindSocket(ws);
    };

    if (bootstrapWs && (bootstrapWs.readyState === WebSocket.OPEN || bootstrapWs.readyState === WebSocket.CONNECTING)) {
      const reused = bootstrapWs;
      bootstrapWs = null;
      bindSocket(reused);
    } else {
      bootstrapWs = null;
      connect();
    }

    const clearPongTimeout = () => {
      if (pongTimeoutRef.current) {
        window.clearTimeout(pongTimeoutRef.current);
        pongTimeoutRef.current = null;
      }
    };

    const sendPingWithZombieCheck = (ws: WebSocket) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      // Don't aggressively tear down the socket while the tab is backgrounded (OS throttles timers)
      if (document.visibilityState === 'hidden') return;
      const sentAt = Date.now();
      try {
        ws.send('{"type":"ping"}');
      } catch {
        try { ws.close(); } catch {}
        return;
      }
      clearPongTimeout();
      // Zombie socket check: if no pong within 3s while visible, force close & open a fresh connection
      pongTimeoutRef.current = window.setTimeout(() => {
        if (closedByUs || document.visibilityState === 'hidden') return;
        if (lastPongRef.current < sentAt && wsRef.current === ws) {
          try { ws.close(); } catch {}
          if (reconnectTimer) window.clearTimeout(reconnectTimer);
          connect();
        }
      }, 3000);
    };

    const handleResume = () => {
      if (document.visibilityState && document.visibilityState !== 'visible') return;
      const ws = wsRef.current;
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        if (reconnectTimer) window.clearTimeout(reconnectTimer);
        connect();
      } else if (ws.readyState === WebSocket.OPEN) {
        sendPingWithZombieCheck(ws);
        sendJoin(ws);
      }
    };

    if (bootstrapVersion) {
      handleServerVersion(bootstrapVersion);
      bootstrapVersion = null;
    }

    // Lightweight 15-byte keep-alive ping every 10 seconds with 3-second zombie recovery
    const pingTimer = window.setInterval(() => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        sendPingWithZombieCheck(ws);
      } else if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        if (reconnectTimer) window.clearTimeout(reconnectTimer);
        connect();
      }
    }, 10000);

    window.addEventListener('pageshow', handleResume);
    window.addEventListener('focus', handleResume);
    window.addEventListener('online', handleResume);
    document.addEventListener('visibilitychange', handleResume);
    return () => {
      closedByUs = true;
      clearPongTimeout();
      window.clearInterval(pingTimer);
      window.removeEventListener('pageshow', handleResume);
      window.removeEventListener('focus', handleResume);
      window.removeEventListener('online', handleResume);
      document.removeEventListener('visibilitychange', handleResume);
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep screen awake & warn before closing tab while a transfer or compression is active
  const isTransferBusy = Boolean(activeBanner || compressionBanner);
  useEffect(() => {
    if (!isTransferBusy) return;

    let wakeLock: any = null;
    let released = false;

    const requestWakeLock = async () => {
      if (released || document.visibilityState !== 'visible') return;
      try {
        const nav = navigator as Navigator & { wakeLock?: { request: (type: string) => Promise<any> } };
        if (nav.wakeLock) {
          wakeLock = await nav.wakeLock.request('screen');
          wakeLock?.addEventListener?.('release', () => {
            wakeLock = null;
          });
        }
      } catch {}
    };

    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && !wakeLock) {
        requestWakeLock();
      }
    };

    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };

    requestWakeLock();
    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      released = true;
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('beforeunload', handleBeforeUnload);
      try {
        wakeLock?.release?.();
      } catch {}
    };
  }, [isTransferBusy]);

  // Save profile edits synchronously to localStorage + UI, broadcast immediately, then persist to IndexedDB/Electron
  const handleSaveProfile = (updated: UserProfile) => {
    profileRef.current = updated;
    setProfile(updated);
    saveProfileSyncToLocalStorage(updated);
    sendWs({
      type: 'peer:update',
      profile: {
        ...updated,
        tcpPort: isElectron ? tcpPort : null,
        localIps: isElectron ? localIps : []
      }
    });
    persistProfile(updated).catch(() => {});
    showToast('Profile saved');
  };

  // Send metadata-only offer to a target peer (zero bytes transmitted until accepted!)
  const sendOfferToPeer = async (
    targetPeerId: string,
    opts: { webFiles?: File[]; electronFiles?: FileMeta[] }
  ) => {
    const curProfile = profileRef.current;
    if (!curProfile) return;

    const offerId =
      typeof crypto !== 'undefined' && crypto.randomUUID
        ? crypto.randomUUID()
        : `offer-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    let filesMeta: FileMeta[] = [];
    let thumbnail = '';
    let finalWebFiles = opts.webFiles;

    if (opts.electronFiles && opts.electronFiles.length > 0) {
      filesMeta = opts.electronFiles.map(({ id, name, size, type, relativePath }) => ({
        id,
        name,
        size,
        type,
        relativePath
      }));
    } else if (finalWebFiles && finalWebFiles.length > 0) {
      // Smart HD video compression (when enabled in Settings) so videos send super fast while keeping crisp quality
      const hasCandidateVideo =
        settingsRef.current.compressVideos &&
        finalWebFiles.some((f) => isVideoFile(f) && f.size >= 4 * 1024 * 1024);

      if (hasCandidateVideo) {
        const abortCtrl = new AbortController();
        compressionAbortRef.current = abortCtrl;
        const optimizedFiles: File[] = [];
        let compressedCount = 0;
        let savedBytesTotal = 0;
        let origBytesTotal = 0;

        for (let i = 0; i < finalWebFiles.length; i++) {
          const f = finalWebFiles[i];
          if (!abortCtrl.signal.aborted && isVideoFile(f) && f.size >= 4 * 1024 * 1024) {
            const res = await compressVideoSmart(f, {
              fileIndex: i,
              totalFiles: finalWebFiles.length,
              signal: abortCtrl.signal,
              onProgress: (p) => setCompressionBanner(p)
            });
            optimizedFiles.push(res.file);
            if (res.compressed) {
              compressedCount++;
              savedBytesTotal += res.originalSize - res.finalSize;
              origBytesTotal += res.originalSize;
            }
          } else {
            optimizedFiles.push(f);
          }
        }

        compressionAbortRef.current = null;
        setCompressionBanner(null);
        finalWebFiles = optimizedFiles;

        if (compressedCount > 0 && origBytesTotal > 0) {
          const pctSaved = Math.round((savedBytesTotal / origBytesTotal) * 100);
          showToast(
            `Video optimized: ${formatBytes(origBytesTotal)} → ${formatBytes(origBytesTotal - savedBytesTotal)} (${pctSaved}% smaller)`
          );
        }
      }

      filesMeta = finalWebFiles.map((f, idx) => ({
        id: `${idx}-${f.name}-${f.size}`,
        name: f.name,
        size: f.size,
        type: f.type || 'application/octet-stream',
        relativePath: (f as any).webkitRelativePath || ''
      }));
      const firstImage = finalWebFiles.find((f) => f.type.startsWith('image/'));
      if (firstImage) {
        thumbnail = await generateThumbnailFromFile(firstImage);
      }
    }

    if (filesMeta.length === 0) return;

    pendingOutgoingFilesRef.current.set(offerId, {
      targetId: targetPeerId,
      webFiles: finalWebFiles,
      electronFiles: opts.electronFiles
    });
    offerToPeerRef.current.set(offerId, { peerId: targetPeerId, direction: 'send' });

    updatePeerTransfer(targetPeerId, {
      offerId,
      status: 'waiting',
      percent: 0,
      speedBps: 0,
      message: 'Waiting...'
    });

    sendWs({
      type: 'transfer:offer',
      offerId,
      targetId: targetPeerId,
      files: filesMeta,
      thumbnail
    });
  };

  const handlePeerClick = async (peer: PeerInfo) => {
    // Request browser notification permission gently on first interaction
    if (!isElectron && typeof Notification !== 'undefined' && Notification.permission === 'default') {
      Notification.requestPermission().catch(() => {});
    }

    const peerSupportsTcp = Boolean(peer.deviceType === 'desktop' || (peer.tcpPort && peer.localIps?.length));
    if (window.nexaElectron && peerSupportsTcp) {
      const picked = await window.nexaElectron.pickFiles();
      if (picked.length > 0) {
        await sendOfferToPeer(peer.id, { electronFiles: picked });
      }
      return;
    }

    const nexaTcp = getNexaTcp();
    if (nexaTcp && peerSupportsTcp) {
      try {
        const picked = await nexaTcp.pickFiles();
        if (picked?.files?.length > 0) {
          await sendOfferToPeer(peer.id, { electronFiles: picked.files });
        }
        return;
      } catch {}
    }

    filePickerTargetRef.current = peer.id;
    fileInputRef.current?.click();
  };

  const handleCancelActive = () => {
    if (!activeBanner) return;
    webrtcRef.current?.cancel(activeBanner.offerId);
    window.nexaElectron?.tcpRevokeOffer(activeBanner.offerId).catch(() => {});
    getNexaTcp()?.revokeOffer({ offerId: activeBanner.offerId }).catch(() => {});
    sendWs({ type: 'transfer:cancel', offerId: activeBanner.offerId, targetId: activeBanner.peerId });
    updatePeerTransfer(activeBanner.peerId, { status: 'cancelled', percent: 0 });
    setActiveBanner(null);
  };

  const handleInstallPwa = async () => {
    if (isInstalled) return;
    if (deferredInstallPrompt) {
      deferredInstallPrompt.prompt();
      const choice = await deferredInstallPrompt.userChoice;
      if (choice?.outcome === 'accepted') {
        setIsInstalled(true);
      }
      setDeferredInstallPrompt(null);
      return;
    }
    if (isIosSafari) {
      setShowIosInstallModal(true);
    }
  };

  const canShowInstallBtn = !isInstalled && !isElectron && (Boolean(deferredInstallPrompt) || isIosSafari);

  const handleChangeSettings = (next: AppSettings) => {
    setSettings(next);
    saveSettings(next);
  };

  const handleChooseDownloadDir = async () => {
    if (!window.nexaElectron) return;
    const chosen = await window.nexaElectron.chooseDownloadDir();
    setDownloadDir(chosen);
    showToast(`Save folder set to ${chosen}`);
  };

  const showPeerSearch = peers.length >= 6;
  const filteredPeers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q || !showPeerSearch) return peers;
    return peers.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (p.phone || '').toLowerCase().includes(q) ||
        (p.deviceName || '').toLowerCase().includes(q)
    );
  }, [peers, searchQuery, showPeerSearch]);

  const peerListLabel = useMemo(() => {
    if (peers.length === 0) return 'Looking for nearby devices…';
    return `${peers.length} nearby ${peers.length === 1 ? 'device' : 'devices'} · Tap an avatar to send`;
  }, [peers.length]);

  return (
    <div className="nexa-shell">
      {/* Soft ambient gradient orbs */}
      <div className="ambient-orb orb-1" />
      <div className="ambient-orb orb-2" />
      <div className="ambient-orb orb-3" />

      {/* Top Glass Header */}
      <header className="nexa-header">
        <div className="brand-cluster">
          <img src="./icon.svg" alt="NexaDrop" className="brand-icon" />
          <div className="brand-text">
            <h1>NexaDrop</h1>
          </div>
        </div>

        <div className="header-actions">
          <button
            className="glass-pill icon-btn primary"
            onClick={handleInstallPwa}
            style={{ display: canShowInstallBtn ? 'inline-flex' : 'none' }}
            aria-label="Install NexaDrop"
          >
            <Download size={15} />
            <span>Install</span>
          </button>

          <button className="glass-pill icon-btn" onClick={() => setShowSettings(true)}>
            <Settings size={15} />
            <span className="btn-label">Settings</span>
          </button>
        </div>
      </header>

      {/* Main Radar Stage */}
      <main className="radar-stage">
        {/* SVG gradient definition for circular progress rings */}
        <svg width="0" height="0" style={{ position: 'absolute' }}>
          <defs>
            <linearGradient id="nexaProgressGrad" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#0A84FF" />
              <stop offset="50%" stopColor="#5E5CE6" />
              <stop offset="100%" stopColor="#30D158" />
            </linearGradient>
          </defs>
        </svg>

        {/* Animated Concentric Sonar Rings */}
        <div className="sonar-origin" aria-hidden="true">
          <div className="sonar-ring r1" />
          <div className="sonar-ring r2" />
          <div className="sonar-ring r3" />
          <div className="sonar-ring r4" />
          <div className="sonar-ring r5" />
          <div className="sonar-pulse" />
          <div className="sonar-pulse delay-1" />
          <div className="sonar-pulse delay-2" />
        </div>

        {/* Floating Nearby Avatars */}
        <section className="peers-zone">
          <div className="glass-panel radar-hint">{peerListLabel}</div>

          {showPeerSearch && (
            <div className="peer-search-wrap">
              <Search size={15} className="peer-search-icon" />
              <input
                type="search"
                className="peer-search-input"
                placeholder="Search name or phone..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
              {searchQuery && (
                <button
                  type="button"
                  className="peer-search-clear"
                  onClick={() => setSearchQuery('')}
                  aria-label="Clear search"
                >
                  <X size={13} />
                </button>
              )}
            </div>
          )}

          {peers.length > 0 && (
            <div className={`peers-grid ${showPeerSearch ? 'scrollable' : ''}`}>
              {filteredPeers.map((peer) => {
                const tx = peerTransfers[peer.id];
                const isProgressActive =
                  tx && (tx.status === 'sending' || tx.status === 'receiving');
                const pct = isProgressActive ? Math.max(0, Math.min(100, tx.percent)) : 0;
                const strokeDashoffset = RING_CIRCUMFERENCE * (1 - pct / 100);
                const isSynced = Boolean(profile?.syncedDeviceIds?.includes(peer.id));

                let pillLabel = '';
                if (tx?.status === 'waiting') pillLabel = 'Waiting...';
                else if (tx?.status === 'sending' || tx?.status === 'receiving') {
                  pillLabel =
                    tx.etaSeconds != null && tx.etaSeconds > 0
                      ? `${Math.round(pct)}% · ${formatEta(tx.etaSeconds)}`
                      : `${Math.round(pct)}% · ${formatSpeed(tx.speedBps)}`;
                } else if (tx?.status === 'sent') pillLabel = 'Sent ✓';
                else if (tx?.status === 'received') pillLabel = 'Received ✓';
                else if (tx?.status === 'declined') pillLabel = 'Declined';
                else if (tx?.status === 'cancelled') pillLabel = 'Cancelled';
                else if (tx?.status === 'error') pillLabel = 'Error';

                return (
                  <div
                    key={peer.id}
                    className={`peer-node ${dragTargetPeerId === peer.id ? 'drag-over' : ''}`}
                    onClick={() => handlePeerClick(peer)}
                    onDragOver={(e) => {
                      e.preventDefault();
                      setDragTargetPeerId(peer.id);
                    }}
                    onDragLeave={() => setDragTargetPeerId(null)}
                    onDrop={async (e) => {
                      e.preventDefault();
                      setDragTargetPeerId(null);
                      const files = Array.from(e.dataTransfer.files || []);
                      if (files.length === 0) return;

                      // In Electron desktop-to-desktop, File objects carry a native `.path` for zero-RAM TCP streaming
                      const allHavePaths = isElectron && peer.deviceType === 'desktop' && files.every((f: any) => Boolean(f.path));
                      if (allHavePaths) {
                        const electronFiles: FileMeta[] = files.map((f: any, idx) => ({
                          id: `${idx}-${f.name}-${f.size}`,
                          name: f.name,
                          size: f.size,
                          type: f.type || 'application/octet-stream',
                          path: f.path
                        }));
                        await sendOfferToPeer(peer.id, { electronFiles });
                      } else {
                        await sendOfferToPeer(peer.id, { webFiles: files });
                      }
                    }}
                  >
                    <div className="peer-avatar-wrap">
                      {isProgressActive && (
                        <svg className="progress-ring-svg" viewBox="0 0 98 98">
                          <circle className="progress-ring-track" cx="49" cy="49" r={RING_RADIUS} />
                          <circle
                            className="progress-ring-bar"
                            cx="49"
                            cy="49"
                            r={RING_RADIUS}
                            strokeDasharray={RING_CIRCUMFERENCE}
                            strokeDashoffset={strokeDashoffset}
                          />
                        </svg>
                      )}
                      <Avatar
                        name={peer.name}
                        photo={peer.photo}
                        seed={peer.id}
                        size={80}
                        deviceType={peer.deviceType}
                        showDeviceBadge
                      />
                      {isSynced && (
                        <div className="peer-synced-dot" title="Synced Device">
                          <Check size={11} strokeWidth={3} />
                        </div>
                      )}
                    </div>

                    <div className="peer-label-name">{peer.name}</div>
                    <div className="peer-label-phone">
                      {peer.phone || peer.deviceName}
                    </div>
                    {pillLabel && (
                      <div className={`peer-status-pill ${tx?.status || ''}`}>{pillLabel}</div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Bottom Center "My Device" Profile Pill + Docked Progress Card above it (never overlaps!) */}
        <footer className="self-badge-dock">
          {compressionBanner && !activeBanner && (
            <div className="glass-panel transfer-banner" role="status" aria-live="polite">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    Optimizing video for fast send…
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {compressionBanner.fileName} · Keeping HD quality
                  </div>
                </div>
                <button
                  type="button"
                  className="glass-pill"
                  style={{ padding: '4px 10px', fontSize: 11.5, fontWeight: 600, flexShrink: 0 }}
                  onClick={() => compressionAbortRef.current?.abort()}
                >
                  Skip
                </button>
              </div>
              <div className="transfer-bar-track">
                <div
                  className="transfer-bar-fill"
                  style={{ width: `${Math.max(4, Math.min(100, compressionBanner.percent))}%` }}
                />
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 11.5, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                <span>
                  <strong style={{ color: 'var(--text-primary)' }}>{Math.round(compressionBanner.percent)}%</strong>
                  {` · ${formatBytes(compressionBanner.originalSize)}`}
                </span>
                <span>Tap Skip to send original</span>
              </div>
            </div>
          )}

          {activeBanner && (
            <div className="glass-panel transfer-banner" role="status" aria-live="polite">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {activeBanner.direction === 'send' ? 'Sending to' : 'Receiving from'} {activeBanner.peerName}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {activeBanner.currentFile || 'Streaming…'}
                  </div>
                </div>
                <button className="close-circle" style={{ width: 26, height: 26, flexShrink: 0 }} onClick={handleCancelActive} title="Cancel transfer" aria-label="Cancel transfer">
                  <X size={13} />
                </button>
              </div>
              <div className="transfer-bar-track">
                <div
                  className="transfer-bar-fill"
                  style={{ width: `${Math.max(2, Math.min(100, activeBanner.percent))}%` }}
                />
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 11.5, color: 'var(--text-secondary)', fontVariantNumeric: 'tabular-nums' }}>
                <span style={{ whiteSpace: 'nowrap' }}>
                  <strong style={{ color: 'var(--text-primary)' }}>{Math.round(activeBanner.percent)}%</strong>
                  {activeBanner.totalBytes > 0
                    ? ` · ${formatBytes(activeBanner.transferredBytes)} / ${formatBytes(activeBanner.totalBytes)}`
                    : ''}
                  {` · ${activeBanner.mode === 'webrtc' ? 'P2P' : activeBanner.mode.toUpperCase()}`}
                </span>
                <span style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
                  {activeBanner.speedBps > 0 ? `${formatSpeed(activeBanner.speedBps)} · ` : ''}
                  {formatEta(activeBanner.etaSeconds)}
                </span>
              </div>
            </div>
          )}

          <button
            className="glass-panel self-badge"
            onClick={() => setShowProfileEditor(true)}
            title="Tap to edit your Name, Phone Number & Profile Photo"
          >
            <Avatar
              name={profile.name}
              photo={profile.photo}
              seed={profile.id}
              size={52}
              deviceType={profile.deviceType}
            />
            <div className="self-meta">
              <strong>{profile.name}</strong>
              <span>{profile.phone || 'Tap to add phone & photo'}</span>
            </div>
            <span className="self-edit-chip">Edit</span>
          </button>
        </footer>
      </main>

      {/* Hidden File & Folder Pickers */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: 'none' }}
        onChange={async (e) => {
          const files = Array.from(e.target.files || []);
          const targetId = filePickerTargetRef.current;
          e.target.value = '';
          if (targetId && files.length > 0) {
            await sendOfferToPeer(targetId, { webFiles: files });
          }
        }}
      />
      <input
        ref={folderInputRef}
        type="file"
        multiple
        webkitdirectory=""
        style={{ display: 'none' }}
        onChange={async (e) => {
          const files = Array.from(e.target.files || []);
          const targetId = filePickerTargetRef.current;
          e.target.value = '';
          if (targetId && files.length > 0) {
            await sendOfferToPeer(targetId, { webFiles: files });
          }
        }}
      />

      {/* Non-intrusive update pill shown only on WebSocket welcome version mismatch when idle */}
      {updateNotice && (
        <button
          type="button"
          className="update-pill update-pill-btn"
          onClick={() => window.location.reload()}
          role="status"
          aria-live="polite"
        >
          <span className="update-pill-dot" />
          Update available — Tap to refresh
        </button>
      )}

      {/* Toast */}
      {toast && <div className="glass-panel nexa-toast">{toast}</div>}

      {/* Mandatory Accept / Decline Consent Modal */}
      {incomingOffer && (
        <IncomingOfferModal
          offer={incomingOffer}
          downloadDir={isElectron ? downloadDir : 'Browser Downloads'}
          onAccept={() => acceptOffer(incomingOffer, false)}
          onDecline={() => declineOffer(incomingOffer)}
        />
      )}

      {/* Profile Editor Modal */}
      {showProfileEditor && profile && (
        <ProfileEditorModal
          profile={profile}
          onSave={handleSaveProfile}
          onClose={() => setShowProfileEditor(false)}
        />
      )}

      {/* Settings Drawer */}
      {showSettings && (
        <SettingsDrawer
          settings={settings}
          onChangeSettings={handleChangeSettings}
          downloadDir={downloadDir}
          onChooseDownloadDir={handleChooseDownloadDir}
          onClose={() => setShowSettings(false)}
          canInstallPwa={canShowInstallBtn}
          onInstallPwa={handleInstallPwa}
        />
      )}

      {/* iOS Safari Add to Home Screen Modal */}
      {showIosInstallModal && (
        <div className="modal-backdrop" onClick={() => setShowIosInstallModal(false)}>
          <div
            className="glass-modal modal-card"
            onClick={(e) => e.stopPropagation()}
            style={{ maxWidth: 360 }}
          >
            <div className="modal-header">
              <div>
                <h3>Install NexaDrop</h3>
                <p style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                  Add NexaDrop to your iPhone Home Screen
                </p>
              </div>
              <button
                className="close-circle"
                onClick={() => setShowIosInstallModal(false)}
                aria-label="Close"
              >
                <X size={16} />
              </button>
            </div>

            <div className="ios-install-steps">
              <div className="ios-install-step">
                <span className="ios-step-num">1</span>
                <span className="ios-step-icon">
                  <Share size={17} />
                </span>
                <div className="ios-step-text">
                  Tap the <strong>Share</strong> icon at the bottom of Safari
                </div>
              </div>
              <div className="ios-install-step">
                <span className="ios-step-num">2</span>
                <span className="ios-step-icon">
                  <PlusSquare size={17} />
                </span>
                <div className="ios-step-text">
                  Tap <strong>&apos;Add to Home Screen&apos;</strong>
                </div>
              </div>
            </div>

            <button
              className="glass-btn primary"
              style={{ width: '100%', marginTop: 14 }}
              onClick={() => setShowIosInstallModal(false)}
            >
              Got it
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export default App;
