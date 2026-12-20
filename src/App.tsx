import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Settings,
  Download,
  QrCode,
  Upload,
  FolderUp,
  Check,
  X,
  Radar,
  Wifi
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
  loadSettings,
  persistProfile,
  saveHistory,
  saveSettings
} from './lib/storage';
import { formatBytes, formatSpeed, generateThumbnailFromFile, playChime } from './lib/format';
import { WebRtcTransferManager } from './lib/webrtc';
import { Avatar } from './components/Avatar';
import { ProfileEditorModal } from './components/ProfileEditorModal';
import { SyncProfileModal } from './components/SyncProfileModal';
import { IncomingOfferModal } from './components/IncomingOfferModal';
import { SettingsDrawer } from './components/SettingsDrawer';

const RING_RADIUS = 46;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export const App: React.FC = () => {
  const isElectron = Boolean(window.nexaElectron?.isElectron);

  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());
  const [history, setHistory] = useState<TransferHistoryItem[]>(() => loadHistory());
  const [peers, setPeers] = useState<PeerInfo[]>([]);
  const [connected, setConnected] = useState(false);
  const [serverUrl, setServerUrl] = useState(window.location.origin);
  const [downloadDir, setDownloadDir] = useState('Downloads folder');
  const [localIps, setLocalIps] = useState<string[]>([]);
  const [tcpPort, setTcpPort] = useState<number>(55443);

  // UI modals & drawers
  const [showProfileEditor, setShowProfileEditor] = useState(false);
  const [showSyncModal, setShowSyncModal] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [dragTargetPeerId, setDragTargetPeerId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  // Consent Gate & Transfer State
  const [incomingOffer, setIncomingOffer] = useState<TransferOffer | null>(null);
  const [peerTransfers, setPeerTransfers] = useState<Record<string, PeerTransferState>>({});
  const [activeBanner, setActiveBanner] = useState<{
    offerId: string;
    peerName: string;
    direction: 'send' | 'receive';
    percent: number;
    speedBps: number;
    currentFile: string;
    mode: 'tcp' | 'webrtc';
    peerId: string;
  } | null>(null);

  // PWA install prompt
  const [deferredInstallPrompt, setDeferredInstallPrompt] = useState<any>(null);

  // Mutable refs for event callbacks
  const wsRef = useRef<WebSocket | null>(null);
  const profileRef = useRef<UserProfile | null>(null);
  const settingsRef = useRef<AppSettings>(settings);
  const peersRef = useRef<PeerInfo[]>([]);
  const pendingOutgoingFilesRef = useRef<Map<string, { targetId: string; webFiles?: File[]; electronFiles?: FileMeta[] }>>(new Map());
  const offerToPeerRef = useRef<Map<string, { peerId: string; direction: 'send' | 'receive'; meta?: TransferOffer }>>(new Map());
  const acceptedOfferMetaRef = useRef<Map<string, TransferOffer>>(new Map());
  const filePickerTargetRef = useRef<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  profileRef.current = profile;
  settingsRef.current = settings;
  peersRef.current = peers;

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 3200);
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
      onProgress: (p) => {
        const mapping = offerToPeerRef.current.get(p.offerId);
        const peerId = mapping?.peerId;
        if (peerId) {
          updatePeerTransfer(peerId, {
            offerId: p.offerId,
            status: p.direction === 'send' ? 'sending' : 'receiving',
            percent: p.percent,
            speedBps: p.speedBps,
            transferredBytes: p.transferredBytes,
            totalBytes: p.totalBytes,
            currentFile: p.currentFile,
            mode: 'webrtc'
          });
          const peerName = peersRef.current.find((x) => x.id === peerId)?.name || 'Peer';
          setActiveBanner({
            offerId: p.offerId,
            peerName,
            direction: p.direction,
            percent: p.percent,
            speedBps: p.speedBps,
            currentFile: p.currentFile,
            mode: 'webrtc',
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

  // Subscribe to Electron native TCP progress events
  useEffect(() => {
    if (!window.nexaElectron) return;
    const unsubProg = window.nexaElectron.onTcpProgress((p) => {
      const mapping = offerToPeerRef.current.get(p.offerId);
      const peerId = mapping?.peerId;
      if (peerId) {
        updatePeerTransfer(peerId, {
          offerId: p.offerId,
          status: p.direction === 'send' ? 'sending' : 'receiving',
          percent: p.percent,
          speedBps: p.speedBps,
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
          currentFile: p.currentFile,
          mode: 'tcp',
          peerId
        });
      }
    });
    const unsubDone = window.nexaElectron.onTcpComplete((info) => {
      handleTransferComplete({ ...info, mode: 'tcp' });
    });
    const unsubErr = window.nexaElectron.onTcpError(({ offerId, error }) => {
      const mapping = offerToPeerRef.current.get(offerId);
      if (mapping?.peerId) {
        updatePeerTransfer(mapping.peerId, { status: 'error', message: error });
      }
      setActiveBanner((b) => (b && b.offerId === offerId ? null : b));
      showToast(`TCP Transfer Error: ${error}`);
    });
    return () => {
      unsubProg();
      unsubDone();
      unsubErr();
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

      const canUseTcp = Boolean(window.nexaElectron && offer.senderDeviceType === 'desktop');
      let mode: 'tcp' | 'webrtc' = 'webrtc';
      let tcpHost = '';
      let chosenTcpPort: number | null = null;

      if (canUseTcp) {
        await window.nexaElectron!.tcpAuthorizeOffer({
          offerId: offer.offerId,
          files: offer.files,
          totalBytes: offer.totalSize
        });
        mode = 'tcp';
        tcpHost = localIps[0] || '';
        chosenTcpPort = tcpPort;
      }

      updatePeerTransfer(offer.senderId, {
        offerId: offer.offerId,
        status: 'receiving',
        percent: 0,
        mode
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

  // Load persisted profile & system info on startup
  useEffect(() => {
    (async () => {
      const loaded = await loadPersistedProfile();
      setProfile(loaded);

      // Check for QR profile sync parameter ?sync=XXXXXX
      const params = new URLSearchParams(window.location.search);
      const syncPin = params.get('sync');
      if (syncPin && /^\d{6}$/.test(syncPin)) {
        try {
          const res = await fetch('/api/sync/claim', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pin: syncPin, claimerId: loaded.id })
          });
          if (res.ok) {
            const data = await res.json();
            const syncedIds = data.sourcePeerId
              ? Array.from(new Set([...loaded.syncedDeviceIds, data.sourcePeerId]))
              : loaded.syncedDeviceIds;
            const merged: UserProfile = {
              ...loaded,
              name: data.profile.name || loaded.name,
              phone: data.profile.phone || '',
              photo: data.profile.photo || loaded.photo,
              syncedDeviceIds: syncedIds
            };
            setProfile(merged);
            await persistProfile(merged);
            showToast(`Profile synced from ${merged.name}!`);
          }
        } catch {}
        window.history.replaceState({}, document.title, window.location.pathname);
      }

      if (window.nexaElectron) {
        try {
          const sys = await window.nexaElectron.getSystemInfo();
          setServerUrl(sys.primaryUrl);
          setDownloadDir(sys.downloadDir);
          setLocalIps(sys.localIps || []);
          setTcpPort(sys.tcpPort || 55443);
        } catch {}
      } else {
        try {
          const res = await fetch('/api/info');
          if (res.ok) {
            const info = await res.json();
            setServerUrl(info.primaryUrl || window.location.origin);
            setTcpPort(info.tcpPort || 55443);
          }
        } catch {}
      }
    })();
  }, [showToast]);

  // PWA install prompt listener
  useEffect(() => {
    const handler = (e: any) => {
      e.preventDefault();
      setDeferredInstallPrompt(e);
    };
    window.addEventListener('beforeinstallprompt', handler);
    return () => window.removeEventListener('beforeinstallprompt', handler);
  }, []);

  // Connect WebSocket signaling radar once profile is ready
  useEffect(() => {
    if (!profile) return;

    let closedByUs = false;
    let reconnectTimer: number | null = null;

    const connect = () => {
      const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const wsUrl = `${wsProto}//${window.location.host}/ws`;
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onopen = () => {
        setConnected(true);
        const cur = profileRef.current!;
        ws.send(
          JSON.stringify({
            type: 'peer:announce',
            profile: {
              ...cur,
              tcpPort: isElectron ? tcpPort : null,
              localIps: isElectron ? localIps : []
            }
          })
        );
      };

      ws.onmessage = async (event) => {
        let msg: any;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        switch (msg.type) {
          case 'peer:registered':
          case 'peers:update': {
            if (Array.isArray(msg.peers)) setPeers(msg.peers);
            break;
          }

          case 'sync:linked': {
            if (msg.linkedPeerId && profileRef.current) {
              const updated: UserProfile = {
                ...profileRef.current,
                syncedDeviceIds: Array.from(
                  new Set([...profileRef.current.syncedDeviceIds, msg.linkedPeerId])
                )
              };
              setProfile(updated);
              await persistProfile(updated);
              showToast('Device linked for profile sync!');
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

            if (msg.mode === 'tcp' && window.nexaElectron && pending.electronFiles?.length) {
              const host = msg.tcpHost || peersRef.current.find((p) => p.id === pending.targetId)?.remoteIp || '127.0.0.1';
              const port = msg.tcpPort || 55443;
              updatePeerTransfer(pending.targetId, {
                offerId: msg.offerId,
                status: 'sending',
                percent: 0,
                mode: 'tcp'
              });
              window.nexaElectron
                .tcpSendFiles({
                  offerId: msg.offerId,
                  host,
                  port,
                  files: pending.electronFiles
                })
                .catch((err) => {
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
        }
      };

      ws.onclose = () => {
        setConnected(false);
        if (!closedByUs) {
          reconnectTimer = window.setTimeout(connect, 2200);
        }
      };
    };

    connect();
    return () => {
      closedByUs = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [Boolean(profile), isElectron, tcpPort, localIps.join(',')]);

  // Save profile edits & broadcast immediately to nearby peers
  const handleSaveProfile = async (updated: UserProfile) => {
    setProfile(updated);
    await persistProfile(updated);
    sendWs({
      type: 'peer:update',
      profile: {
        ...updated,
        tcpPort: isElectron ? tcpPort : null,
        localIps: isElectron ? localIps : []
      }
    });
    showToast('Profile saved & broadcast to radar');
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

    if (opts.electronFiles && opts.electronFiles.length > 0) {
      filesMeta = opts.electronFiles.map(({ id, name, size, type, relativePath }) => ({
        id,
        name,
        size,
        type,
        relativePath
      }));
    } else if (opts.webFiles && opts.webFiles.length > 0) {
      filesMeta = opts.webFiles.map((f, idx) => ({
        id: `${idx}-${f.name}-${f.size}`,
        name: f.name,
        size: f.size,
        type: f.type || 'application/octet-stream',
        relativePath: (f as any).webkitRelativePath || ''
      }));
      const firstImage = opts.webFiles.find((f) => f.type.startsWith('image/'));
      if (firstImage) {
        thumbnail = await generateThumbnailFromFile(firstImage);
      }
    }

    if (filesMeta.length === 0) return;

    pendingOutgoingFilesRef.current.set(offerId, {
      targetId: targetPeerId,
      webFiles: opts.webFiles,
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

    if (window.nexaElectron && peer.deviceType === 'desktop') {
      const picked = await window.nexaElectron.pickFiles();
      if (picked.length > 0) {
        await sendOfferToPeer(peer.id, { electronFiles: picked });
      }
      return;
    }

    filePickerTargetRef.current = peer.id;
    fileInputRef.current?.click();
  };

  const handleQuickSendFiles = async () => {
    if (peers.length === 0) {
      showToast('Open NexaDrop on another device first to send');
      return;
    }
    const target = peers[0];
    await handlePeerClick(target);
  };

  const handleQuickSendFolder = async () => {
    if (peers.length === 0) {
      showToast('Open NexaDrop on another device first to send');
      return;
    }
    const target = peers[0];
    if (window.nexaElectron && target.deviceType === 'desktop') {
      const picked = await window.nexaElectron.pickFolder();
      if (picked.length > 0) {
        await sendOfferToPeer(target.id, { electronFiles: picked });
      }
      return;
    }
    filePickerTargetRef.current = target.id;
    folderInputRef.current?.click();
  };

  const handleCancelActive = () => {
    if (!activeBanner) return;
    webrtcRef.current?.cancel(activeBanner.offerId);
    window.nexaElectron?.tcpRevokeOffer(activeBanner.offerId).catch(() => {});
    sendWs({ type: 'transfer:cancel', offerId: activeBanner.offerId, targetId: activeBanner.peerId });
    updatePeerTransfer(activeBanner.peerId, { status: 'cancelled', percent: 0 });
    setActiveBanner(null);
  };

  const handleInstallPwa = async () => {
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    setDeferredInstallPrompt(null);
  };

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

  const peerListLabel = useMemo(() => {
    if (peers.length === 0) return 'Searching for nearby NexaDrop devices…';
    return `${peers.length} nearby ${peers.length === 1 ? 'device' : 'devices'} · Tap or drag files onto an avatar`;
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
            <span>by Nexa Tech · {isElectron ? 'Desktop TCP Engine' : 'Chrome Web / PWA'}</span>
          </div>
        </div>

        <div className="header-actions">
          <span className={`mode-badge ${connected ? '' : 'offline'}`}>
            <span className="status-dot" />
            {connected ? (isElectron ? `Radar · TCP ${tcpPort}` : 'Radar Live') : 'Reconnecting'}
          </span>

          {deferredInstallPrompt && (
            <button className="glass-pill icon-btn primary" onClick={handleInstallPwa}>
              <Download size={15} />
              <span className="btn-label">Install App</span>
            </button>
          )}

          <button className="glass-pill icon-btn" onClick={() => setShowSyncModal(true)}>
            <QrCode size={15} />
            <span className="btn-label">Sync Profile</span>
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

          {peers.length === 0 ? (
            <div className="glass-panel empty-radar">
              <div
                style={{
                  width: 56,
                  height: 56,
                  borderRadius: '50%',
                  background: 'linear-gradient(135deg, rgba(10,132,255,0.28), rgba(94,92,230,0.28))',
                  border: '1px solid rgba(255,255,255,0.22)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center'
                }}
              >
                <Radar size={28} color="#8cc5ff" />
              </div>
              <h2>Ready to Drop</h2>
              <p>
                Open <strong>NexaDrop</strong> on another PC or scan the QR code in{' '}
                <strong>Settings</strong> from your phone in Google Chrome. Devices appear here
                instantly with their photo, name & phone number.
              </p>
              <button className="glass-btn primary" onClick={() => setShowSettings(true)}>
                <Wifi size={15} /> Show QR & Network Link
              </button>
            </div>
          ) : (
            <div className="peers-grid">
              {peers.map((peer) => {
                const tx = peerTransfers[peer.id];
                const isProgressActive =
                  tx && (tx.status === 'sending' || tx.status === 'receiving');
                const pct = isProgressActive ? Math.max(0, Math.min(100, tx.percent)) : 0;
                const strokeDashoffset = RING_CIRCUMFERENCE * (1 - pct / 100);
                const isSynced = Boolean(profile?.syncedDeviceIds?.includes(peer.id));

                let pillLabel = '';
                if (tx?.status === 'waiting') pillLabel = 'Waiting...';
                else if (tx?.status === 'sending' || tx?.status === 'receiving') {
                  pillLabel = `${Math.round(pct)}% · ${formatSpeed(tx.speedBps)}`;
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

        {/* Bottom Center User Badge & Quick Drop Buttons */}
        <footer className="self-badge-dock">
          {peers.length > 0 && (
            <div className="quick-drop-bar">
              <button className="glass-pill icon-btn" onClick={handleQuickSendFiles}>
                <Upload size={14} /> Send Files
              </button>
              <button className="glass-pill icon-btn" onClick={handleQuickSendFolder}>
                <FolderUp size={14} /> Send Folder
              </button>
            </div>
          )}

          {profile && (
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
          )}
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

      {/* Active Transfer Floating Progress Card */}
      {activeBanner && (
        <div className="glass-panel transfer-banner">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 12.5, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {activeBanner.direction === 'send' ? 'Sending to' : 'Receiving from'} {activeBanner.peerName}
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {activeBanner.currentFile || 'Streaming…'}
              </div>
            </div>
            <button className="close-circle" style={{ width: 26, height: 26 }} onClick={handleCancelActive} title="Cancel transfer">
              <X size={13} />
            </button>
          </div>
          <div className="transfer-bar-track">
            <div className="transfer-bar-fill" style={{ width: `${activeBanner.percent}%` }} />
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, color: 'var(--text-secondary)' }}>
            <span>{Math.round(activeBanner.percent)}% · {activeBanner.mode.toUpperCase()}</span>
            <span>{formatSpeed(activeBanner.speedBps)}</span>
          </div>
        </div>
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
          onOpenSync={() => setShowSyncModal(true)}
        />
      )}

      {/* Sync Profile QR / PIN Modal */}
      {showSyncModal && profile && (
        <SyncProfileModal
          profile={profile}
          onClose={() => setShowSyncModal(false)}
          onApplySyncedProfile={(incoming, sourcePeerId) => {
            const updated: UserProfile = {
              ...profile,
              name: incoming.name || profile.name,
              phone: incoming.phone || '',
              photo: incoming.photo || profile.photo,
              syncedDeviceIds: sourcePeerId
                ? Array.from(new Set([...profile.syncedDeviceIds, sourcePeerId]))
                : profile.syncedDeviceIds
            };
            handleSaveProfile(updated);
          }}
        />
      )}

      {/* Settings Drawer */}
      {showSettings && (
        <SettingsDrawer
          settings={settings}
          onChangeSettings={handleChangeSettings}
          downloadDir={downloadDir}
          onChooseDownloadDir={handleChooseDownloadDir}
          primaryUrl={serverUrl}
          history={history}
          onClose={() => setShowSettings(false)}
          canInstallPwa={Boolean(deferredInstallPrompt)}
          onInstallPwa={handleInstallPwa}
        />
      )}
    </div>
  );
};

export default App;
