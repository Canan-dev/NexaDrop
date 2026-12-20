import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { X, RefreshCw, Link2, CheckCircle2 } from 'lucide-react';
import type { UserProfile } from '../types';

interface SyncProfileModalProps {
  profile: UserProfile;
  onClose: () => void;
  onApplySyncedProfile: (incoming: { name: string; phone: string; photo: string }, sourcePeerId?: string) => void;
}

export const SyncProfileModal: React.FC<SyncProfileModalProps> = ({
  profile,
  onClose,
  onApplySyncedProfile
}) => {
  const [tab, setTab] = useState<'share' | 'link'>('share');
  const [pin, setPin] = useState<string>('');
  const [syncUrl, setSyncUrl] = useState<string>('');
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // Link via PIN tab
  const [enteredPin, setEnteredPin] = useState('');
  const [claiming, setClaiming] = useState(false);
  const [claimSuccess, setClaimSuccess] = useState(false);

  const generateSyncCode = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await fetch('/api/sync/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile })
      });
      if (!res.ok) throw new Error('Unable to create sync code');
      const data = await res.json();
      setPin(data.pin);
      setSyncUrl(data.syncUrl);
      const qr = await QRCode.toDataURL(data.syncUrl, {
        width: 210,
        margin: 1,
        color: { dark: '#05070d', light: '#ffffff' }
      });
      setQrDataUrl(qr);
    } catch (err: any) {
      setError(err?.message || 'Could not reach NexaDrop server.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (tab === 'share' && !pin) {
      generateSyncCode();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  const handleClaimPin = async () => {
    const clean = enteredPin.replace(/\D/g, '');
    if (clean.length !== 6) {
      setError('Enter the 6-digit PIN shown on your other device.');
      return;
    }
    setClaiming(true);
    setError('');
    try {
      const res = await fetch('/api/sync/claim', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: clean, claimerId: profile.id })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Invalid PIN');
      onApplySyncedProfile(data.profile, data.sourcePeerId);
      setClaimSuccess(true);
      setTimeout(() => onClose(), 1100);
    } catch (err: any) {
      setError(err?.message || 'Sync failed');
    } finally {
      setClaiming(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="glass-modal modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h3>Sync Profile</h3>
            <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
              Mirror your Name, Phone & Photo in one tap
            </p>
          </div>
          <button className="close-circle" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <div className="tab-switch">
          <button className={tab === 'share' ? 'active' : ''} onClick={() => { setError(''); setTab('share'); }}>
            Share My Profile
          </button>
          <button className={tab === 'link' ? 'active' : ''} onClick={() => { setError(''); setTab('link'); }}>
            Enter 6-Digit PIN
          </button>
        </div>

        {tab === 'share' ? (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14 }}>
            {qrDataUrl ? (
              <div className="qr-frame">
                <img src={qrDataUrl} alt="Profile Sync QR" width={196} height={196} />
              </div>
            ) : (
              <div className="qr-frame" style={{ width: 220, height: 220, color: '#333', fontSize: 13 }}>
                {loading ? 'Generating QR…' : 'QR unavailable'}
              </div>
            )}

            <div style={{ width: '100%' }}>
              <p style={{ fontSize: 11.5, color: 'var(--text-secondary)', textAlign: 'center', marginBottom: 6 }}>
                Or enter this 6-digit PIN on the guest browser
              </p>
              <div className="pin-display">{pin || '------'}</div>
            </div>

            {syncUrl && (
              <p style={{ fontSize: 11.5, color: 'var(--text-tertiary)', textAlign: 'center', wordBreak: 'break-all' }}>
                {syncUrl}
              </p>
            )}

            {error && <p style={{ color: '#ff9c96', fontSize: 12.5 }}>{error}</p>}

            <button className="glass-btn" style={{ width: '100%' }} onClick={generateSyncCode} disabled={loading}>
              <RefreshCw size={15} /> Regenerate Code
            </button>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <p style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
              Open NexaDrop on your main device, tap your badge → <strong>Sync Profile to Another Device</strong>, then enter the 6-digit PIN below.
            </p>

            <input
              className="glass-input"
              style={{
                textAlign: 'center',
                fontSize: 28,
                fontWeight: 800,
                letterSpacing: '0.26em',
                padding: '14px'
              }}
              inputMode="numeric"
              maxLength={6}
              placeholder="000000"
              value={enteredPin}
              onChange={(e) => setEnteredPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
            />

            {error && <p style={{ color: '#ff9c96', fontSize: 12.5, textAlign: 'center' }}>{error}</p>}

            {claimSuccess ? (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, color: '#70f092', fontWeight: 600 }}>
                <CheckCircle2 size={18} /> Profile synced!
              </div>
            ) : (
              <button className="glass-btn primary" onClick={handleClaimPin} disabled={claiming || enteredPin.length !== 6}>
                <Link2 size={16} /> {claiming ? 'Syncing…' : 'Sync Profile Now'}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
