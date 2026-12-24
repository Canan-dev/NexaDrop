import React, { useCallback, useEffect, useState } from 'react';
import {
  X,
  Shield,
  Volume2,
  Bluetooth,
  Flame,
  Zap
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
  onClose
}) => {
  const isElectron = Boolean(window.nexaElectron?.isElectron);
  const [closing, setClosing] = useState(false);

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

  const handleClose = useCallback(() => {
    if (closing) return;
    setClosing(true);
    window.setTimeout(() => {
      onClose();
    }, 220);
  }, [closing, onClose]);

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
    <div
      className={`drawer-backdrop ${closing ? 'closing' : ''}`}
      onClick={handleClose}
    >
      <aside
        className={`settings-drawer ${closing ? 'closing' : ''}`}
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
      >
        <div className="sheet-grabber" aria-hidden="true" />

        <div className="modal-header sheet-header">
          <h3>Settings</h3>
          <button
            className="close-circle sheet-close-btn"
            onClick={handleClose}
            aria-label="Close"
          >
            <X size={16} />
          </button>
        </div>

        {/* Grouped iOS Liquid Glass Settings Rows */}
        <div className="ios-settings-group">
          <div className="ios-settings-row">
            <div className="ios-settings-row-left">
              <div className="ios-row-icon blue">
                <Shield size={17} />
              </div>
              <div className="ios-row-copy">
                <h4>Always Ask Before Receiving</h4>
                <p>Require Accept before saving files</p>
              </div>
            </div>
            <button
              type="button"
              className={`ios-switch ${settings.alwaysAsk ? 'on' : ''}`}
              role="switch"
              aria-checked={settings.alwaysAsk}
              aria-label="Always Ask Before Receiving"
              onClick={() => onChangeSettings({ ...settings, alwaysAsk: !settings.alwaysAsk })}
            />
          </div>

          <div className="ios-settings-divider" />

          <div className="ios-settings-row">
            <div className="ios-settings-row-left">
              <div className="ios-row-icon indigo">
                <Volume2 size={17} />
              </div>
              <div className="ios-row-copy">
                <h4>Sound Effects</h4>
                <p>Play chime on incoming drops</p>
              </div>
            </div>
            <button
              type="button"
              className={`ios-switch ${settings.soundEnabled ? 'on' : ''}`}
              role="switch"
              aria-checked={settings.soundEnabled}
              aria-label="Sound Effects"
              onClick={() => onChangeSettings({ ...settings, soundEnabled: !settings.soundEnabled })}
            />
          </div>

          <div className="ios-settings-divider" />

          <div className="ios-settings-row">
            <div className="ios-settings-row-left">
              <div className="ios-row-icon blue">
                <Zap size={17} />
              </div>
              <div className="ios-row-copy">
                <h4>Compress Videos Before Sending</h4>
                <p>Off sends original instantly; On shrinks size first</p>
              </div>
            </div>
            <button
              type="button"
              className={`ios-switch ${settings.compressVideos ? 'on' : ''}`}
              role="switch"
              aria-checked={settings.compressVideos}
              aria-label="Fast Video Compression"
              onClick={() => onChangeSettings({ ...settings, compressVideos: !settings.compressVideos })}
            />
          </div>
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
