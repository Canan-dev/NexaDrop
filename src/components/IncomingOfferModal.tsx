import React from 'react';
import { ShieldCheck, FileText, FolderOpen, X, Check } from 'lucide-react';
import type { TransferOffer } from '../types';
import { formatBytes } from '../lib/format';
import { Avatar } from './Avatar';

interface IncomingOfferModalProps {
  offer: TransferOffer;
  downloadDir?: string;
  onAccept: () => void;
  onDecline: () => void;
}

export const IncomingOfferModal: React.FC<IncomingOfferModalProps> = ({
  offer,
  downloadDir,
  onAccept,
  onDecline
}) => {
  const fileCount = offer.files.length;

  return (
    <div className="modal-backdrop">
      <div className="glass-modal modal-card" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, fontSize: 12, color: '#8cc5ff', fontWeight: 600 }}>
          <ShieldCheck size={15} />
          NexaDrop Incoming Request
        </div>

        <div className="offer-sender-hero">
          <Avatar
            name={offer.senderName}
            photo={offer.senderPhoto}
            seed={offer.senderId}
            size={92}
            deviceType={offer.senderDeviceType}
            showDeviceBadge
          />
          <div>
            <h3 style={{ fontSize: 20, fontWeight: 700 }}>{offer.senderName}</h3>
            {offer.senderPhone && (
              <p style={{ fontSize: 13, color: 'var(--text-secondary)', marginTop: 2 }}>
                {offer.senderPhone}
              </p>
            )}
            <p style={{ fontSize: 12.5, color: 'var(--text-tertiary)', marginTop: 4 }}>
              wants to send {fileCount} {fileCount === 1 ? 'file' : 'files'} ({formatBytes(offer.totalSize)})
            </p>
          </div>
        </div>

        {offer.thumbnail && (
          <img src={offer.thumbnail} alt="Preview" className="offer-thumb" />
        )}

        <div className="file-list-box">
          {offer.files.slice(0, 12).map((f) => (
            <div key={f.id} className="file-list-row">
              <span className="fname" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <FileText size={13} color="#64d2ff" />
                {f.relativePath || f.name}
              </span>
              <span className="fsize">{formatBytes(f.size)}</span>
            </div>
          ))}
          {offer.files.length > 12 && (
            <div style={{ fontSize: 11.5, color: 'var(--text-tertiary)', textAlign: 'center', paddingTop: 4 }}>
              + {offer.files.length - 12} more files
            </div>
          )}
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            fontSize: 11.5,
            color: 'var(--text-secondary)',
            background: 'rgba(255,255,255,0.05)',
            borderRadius: 12,
            padding: '8px 12px'
          }}
        >
          <FolderOpen size={14} color="#30d158" />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            No bytes downloaded yet. Saves to: {downloadDir || 'Downloads folder'}
          </span>
        </div>

        <div className="btn-row">
          <button className="glass-btn decline" onClick={onDecline}>
            <X size={16} /> Decline
          </button>
          <button className="glass-btn accept" onClick={onAccept}>
            <Check size={16} /> Accept
          </button>
        </div>
      </div>
    </div>
  );
};
