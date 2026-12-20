import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  X,
  Shield,
  FolderOpen,
  Wifi,
  Bluetooth,
  Download,
  Copy,
  Check,
  History,
  Flame,
  ExternalLink
} from 'lucide-react';
import type { AppSettings, TransferHistoryItem } from '../types';
import { formatBytes } from '../lib/format';

interface SettingsDrawerProps {
  settings: AppSettings;
  onChangeSettings: (next: AppSettings) => void;
  downloadDir: string;
  onChooseDownloadDir: () => void;
  primaryUrl: string;
  history: TransferHistoryItem[];
  onClose: () => void;
  canInstallPwa: boolean;
  onInstallPwa: () => void;
}

export const SettingsDrawer: React.FC<SettingsDrawerProps> = ({
  settings,
  onChangeSettings,
  downloadDir,
  onChooseDownloadDir,
  primaryUrl,
  history,
  onClose,
  canInstallPwa,
  onInstallPwa
}) => {
  const isElectron = Boolean(window.nexaElectron?.isElectron);
  const [qrUrl, setQrUrl] = useState('');
  const [copied, setCopied] = useState(false);

  // Native Electron statuses
  const [fwStatus, setFwStatus] = useState<any>(null);
  const [hotspotStatus, setHotspotStatus] = useState<any>(null);
  const [bleStatus, setBleStatus] = useState<any>(null);
  const [tcpStatus, setTcpStatus] = useState<any>(null);
  const [busyAction, setBusyAction] = useState('');

  useEffect(() => {
    if (primaryUrl) {
      QRCode.toDataURL(primaryUrl, { width: 164, margin: 1 })
        .then(setQrUrl)
        .catch(() => {});
    }
  }, [primaryUrl]);

  useEffect(() => {
    if (!isElectron) return;
    window.nexaElectron?.checkFirewall().then(setFwStatus).catch(() => {});
    window.nexaElectron?.getHotspotStatus().then(setHotspotStatus).catch(() => {});
    window.nexaElectron?.getBleStatus().then(setBleStatus).catch(() => {});
    window.nexaElectron?.getTcpStatus().then(setTcpStatus).catch(() => {});
  }, [isElectron]);

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(primaryUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {}
  };

  const handleAddFirewall = async () => {
    if (!window.nexaElectron) return;
    setBusyAction('fw');
    const res = await window.nexaElectron.addFirewallRule();
    setFwStatus(res);
    setBusyAction('');
  };

  const handleToggleHotspot = async () => {
    if (!window.nexaElectron) return;
    setBusyAction('hotspot');
    const next = !hotspotStatus?.active;
    const res = await window.nexaElectron.setHotspotEnabled(next);
    setHotspotStatus({ ...hotspotStatus, ...res });
    setBusyAction('');
  };

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside className="settings-drawer" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h3>Settings & Network</h3>
            <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
              NexaDrop by Nexa Tech
            </p>
          </div>
          <button className="close-circle" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        {/* Receiver Consent Gate */}
        <div className="setting-card">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, fontWeight: 700, color: '#8cc5ff' }}>
            <Shield size={14} /> RECEIVER CONSENT GATE
          </div>
          <div className="setting-row">
            <div>
              <h4>Always ask before receiving</h4>
              <p>
                {settings.alwaysAsk
                  ? 'Strict mode ON — every sender must be manually Accepted before any bytes transfer.'
                  : 'Auto-accept ON for your QR/PIN synced devices. Strangers still require manual Accept.'}
              </p>
            </div>
            <button
              className={`ios-switch ${settings.alwaysAsk ? 'on' : ''}`}
              aria-label="Always ask before receiving"
              onClick={() => onChangeSettings({ ...settings, alwaysAsk: !settings.alwaysAsk })}
            />
          </div>
          <div className="setting-row" style={{ paddingTop: 4 }}>
            <div>
              <h4>Chime sound effects</h4>
              <p>Play subtle tones on offer, decline & complete</p>
            </div>
            <button
              className={`ios-switch ${settings.soundEnabled ? 'on' : ''}`}
              aria-label="Sound effects"
              onClick={() => onChangeSettings({ ...settings, soundEnabled: !settings.soundEnabled })}
            />
          </div>
        </div>

        {/* Save Folder */}
        <div className="setting-card">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, fontWeight: 700, color: '#70f092' }}>
            <FolderOpen size={14} /> DOWNLOADS FOLDER
          </div>
          <p style={{ fontSize: 12, color: 'var(--text-secondary)', wordBreak: 'break-all' }}>
            {isElectron ? downloadDir || 'System Downloads folder' : 'Browser default Downloads folder'}
          </p>
          {isElectron && (
            <button className="glass-btn" style={{ padding: '8px 12px', fontSize: 12.5 }} onClick={onChooseDownloadDir}>
              Choose Custom Folder…
            </button>
          )}
        </div>

        {/* Share NexaDrop Web App / QR Pairing */}
        <div className="setting-card">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, fontWeight: 700, color: '#c7c6ff' }}>
            <Wifi size={14} /> OPEN IN CHROME / PHONE PAIRING
          </div>
          <p style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            Scan this QR code or open the link in Google Chrome on any phone or PC on the same network — zero install required.
          </p>
          {qrUrl && (
            <div style={{ display: 'flex', justifyContent: 'center', padding: '4px 0' }}>
              <div className="qr-frame" style={{ padding: 8 }}>
                <img src={qrUrl} alt="Open NexaDrop QR" width={148} height={148} />
              </div>
            </div>
          )}
          <div style={{ display: 'flex', gap: 8 }}>
            <input className="glass-input" value={primaryUrl} readOnly style={{ fontSize: 12, padding: '8px 10px' }} />
            <button className="glass-btn" onClick={handleCopyUrl} style={{ padding: '8px 12px' }} title="Copy URL">
              {copied ? <Check size={15} color="#70f092" /> : <Copy size={15} />}
            </button>
          </div>
          {canInstallPwa && (
            <button className="glass-btn primary" onClick={onInstallPwa}>
              <Download size={15} /> Install NexaDrop PWA
            </button>
          )}
        </div>

        {/* Electron Native High-Speed Engine Controls */}
        {isElectron && (
          <div className="setting-card">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, fontWeight: 700, color: '#ffd080' }}>
              <Flame size={14} /> DESKTOP HIGH-SPEED ENGINE
            </div>

            <div className="setting-row">
              <div>
                <h4>Raw TCP Disk Stream (Port 55443)</h4>
                <p>{tcpStatus?.listening ? 'Listening for direct 100+ GB streams' : tcpStatus?.error || 'Initializing…'}</p>
              </div>
              <span className={`mode-badge ${tcpStatus?.listening ? '' : 'offline'}`}>
                {tcpStatus?.listening ? 'ON' : 'OFF'}
              </span>
            </div>

            <div className="setting-row">
              <div>
                <h4>Windows Firewall Rule</h4>
                <p>{fwStatus?.message || 'Checking port 55443 rule…'}</p>
              </div>
              {!fwStatus?.enabled && fwStatus?.supported !== false && (
                <button
                  className="glass-btn"
                  style={{ padding: '6px 10px', fontSize: 11.5 }}
                  disabled={busyAction === 'fw'}
                  onClick={handleAddFirewall}
                >
                  Allow
                </button>
              )}
            </div>

            <div className="setting-row">
              <div>
                <h4>Wi-Fi Direct / Mobile Hotspot</h4>
                <p>{hotspotStatus?.message || 'Checking Windows adapter…'}</p>
              </div>
              {hotspotStatus?.supported && (
                <button
                  className="glass-btn"
                  style={{ padding: '6px 10px', fontSize: 11.5 }}
                  disabled={busyAction === 'hotspot'}
                  onClick={handleToggleHotspot}
                >
                  {hotspotStatus.active ? 'Stop' : 'Start'}
                </button>
              )}
            </div>

            <div className="setting-row">
              <div>
                <h4 style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <Bluetooth size={13} /> BLE Proximity Radar
                </h4>
                <p>{bleStatus?.message || 'LAN/WebSocket discovery active'}</p>
              </div>
            </div>
          </div>
        )}

        {/* History */}
        <div className="setting-card">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)' }}>
            <History size={14} /> RECENT DROPS
          </div>
          {history.length === 0 ? (
            <p style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>No transfers yet this session.</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              {history.slice(0, 8).map((item) => (
                <div
                  key={item.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    fontSize: 12,
                    padding: '6px 0',
                    borderBottom: '1px solid rgba(255,255,255,0.06)'
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {item.direction === 'send' ? '↑' : '↓'} {item.firstFileName}
                      {item.fileCount > 1 ? ` +${item.fileCount - 1}` : ''}
                    </div>
                    <div style={{ color: 'var(--text-tertiary)', fontSize: 11 }}>
                      {item.peerName} · {formatBytes(item.totalSize)} · {item.status} ({item.mode.toUpperCase()})
                    </div>
                  </div>
                  {item.savedPath && isElectron && (
                    <button
                      className="close-circle"
                      style={{ width: 28, height: 28 }}
                      title="Show in Folder"
                      onClick={() => window.nexaElectron?.showItemInFolder(item.savedPath!)}
                    >
                      <ExternalLink size={12} />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      </aside>
    </div>
  );
};
