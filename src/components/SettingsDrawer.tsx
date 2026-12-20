import React, { useEffect, useState } from 'react';
import {
  X,
  Shield,
  FolderOpen,
  Bluetooth,
  Download,
  Flame
} from 'lucide-react';
import type { AppSettings } from '../types';

interface SettingsDrawerProps {
  settings: AppSettings;
  onChangeSettings: (next: AppSettings) => void;
  downloadDir: string;
  onChooseDownloadDir: () => void;
  onClose: () => void;
  canInstallPwa: boolean;
  onInstallPwa: () => void;
}

export const SettingsDrawer: React.FC<SettingsDrawerProps> = ({
  settings,
  onChangeSettings,
  downloadDir,
  onChooseDownloadDir,
  onClose,
  canInstallPwa,
  onInstallPwa
}) => {
  const isElectron = Boolean(window.nexaElectron?.isElectron);

  // Native Electron statuses
  const [fwStatus, setFwStatus] = useState<any>(null);
  const [hotspotStatus, setHotspotStatus] = useState<any>(null);
  const [bleStatus, setBleStatus] = useState<any>(null);
  const [tcpStatus, setTcpStatus] = useState<any>(null);
  const [busyAction, setBusyAction] = useState('');

  useEffect(() => {
    if (!isElectron) return;
    window.nexaElectron?.checkFirewall().then(setFwStatus).catch(() => {});
    window.nexaElectron?.getHotspotStatus().then(setHotspotStatus).catch(() => {});
    window.nexaElectron?.getBleStatus().then(setBleStatus).catch(() => {});
    window.nexaElectron?.getTcpStatus().then(setTcpStatus).catch(() => {});
  }, [isElectron]);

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
                  : 'Auto-accept ON for trusted devices. New senders still require manual Accept.'}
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
      </aside>
    </div>
  );
};
