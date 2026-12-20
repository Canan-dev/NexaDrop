import React, { useEffect, useRef, useState } from 'react';
import { Camera, QrCode, X, Check, Trash2 } from 'lucide-react';
import type { UserProfile } from '../types';
import { compressProfilePhoto } from '../lib/image';
import { Avatar } from './Avatar';

interface ProfileEditorModalProps {
  profile: UserProfile;
  onSave: (updated: UserProfile) => void;
  onClose: () => void;
  onOpenSync: () => void;
}

export const ProfileEditorModal: React.FC<ProfileEditorModalProps> = ({
  profile,
  onSave,
  onClose,
  onOpenSync
}) => {
  const [name, setName] = useState(profile.name);
  const [phone, setPhone] = useState(profile.phone);
  const [photo, setPhoto] = useState(profile.photo);

  // Cropper state when uploading a new image
  const [rawImgSrc, setRawImgSrc] = useState<string | null>(null);
  const [imgDims, setImgDims] = useState<{ w: number; h: number }>({ w: 1, h: 1 });
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragging = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const src = String(reader.result || '');
      const probe = new Image();
      probe.onload = () => {
        setImgDims({ w: probe.naturalWidth || 1, h: probe.naturalHeight || 1 });
        setZoom(1);
        setOffset({ x: 0, y: 0 });
        setRawImgSrc(src);
      };
      probe.src = src;
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const applyCrop = () => {
    if (!imgRef.current) return;
    const previewSize = 148;
    const scaleTo256 = 256 / previewSize;
    const { dataUrl } = compressProfilePhoto(
      imgRef.current,
      {
        zoom,
        offsetX: offset.x * scaleTo256,
        offsetY: offset.y * scaleTo256
      },
      256
    );
    if (dataUrl) {
      setPhoto(dataUrl);
    }
    setRawImgSrc(null);
  };

  const handleSave = () => {
    let finalPhoto = photo;
    if (rawImgSrc && imgRef.current) {
      const previewSize = 148;
      const scaleTo256 = 256 / previewSize;
      const { dataUrl } = compressProfilePhoto(
        imgRef.current,
        {
          zoom,
          offsetX: offset.x * scaleTo256,
          offsetY: offset.y * scaleTo256
        },
        256
      );
      if (dataUrl) finalPhoto = dataUrl;
    }

    onSave({
      ...profile,
      name: name.trim() || 'NexaDrop User',
      phone: phone.trim(),
      photo: finalPhoto
    });
    onClose();
  };

  // Compute preview transform inside 148px circle
  const previewSize = 148;
  const baseScale = Math.max(previewSize / imgDims.w, previewSize / imgDims.h);
  const drawW = imgDims.w * baseScale * zoom;
  const drawH = imgDims.h * baseScale * zoom;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="glass-modal modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="modal-header">
          <div>
            <h3>Your NexaDrop Profile</h3>
            <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
              Saved locally — no login required
            </p>
          </div>
          <button className="close-circle" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <div className="cropper-stage">
          {rawImgSrc ? (
            <>
              <div
                className="cropper-circle"
                onPointerDown={(e) => {
                  dragging.current = { startX: e.clientX, startY: e.clientY, origX: offset.x, origY: offset.y };
                  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                }}
                onPointerMove={(e) => {
                  if (!dragging.current) return;
                  setOffset({
                    x: dragging.current.origX + (e.clientX - dragging.current.startX),
                    y: dragging.current.origY + (e.clientY - dragging.current.startY)
                  });
                }}
                onPointerUp={() => {
                  dragging.current = null;
                }}
              >
                <img
                  ref={imgRef}
                  src={rawImgSrc}
                  alt="Crop preview"
                  style={{
                    width: drawW,
                    height: drawH,
                    transform: `translate(${offset.x}px, ${offset.y}px)`
                  }}
                />
              </div>
              <div className="zoom-row">
                <span>Zoom</span>
                <input
                  type="range"
                  min={1}
                  max={3}
                  step={0.05}
                  value={zoom}
                  onChange={(e) => setZoom(Number(e.target.value))}
                />
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="glass-btn" onClick={() => setRawImgSrc(null)} style={{ padding: '7px 14px', fontSize: 12.5 }}>
                  Cancel Crop
                </button>
                <button className="glass-btn primary" onClick={applyCrop} style={{ padding: '7px 14px', fontSize: 12.5 }}>
                  <Check size={14} /> Apply 256×256 Photo
                </button>
              </div>
            </>
          ) : (
            <>
              <div style={{ position: 'relative', cursor: 'pointer' }} onClick={() => fileInputRef.current?.click()}>
                <Avatar name={name || 'NexaDrop User'} photo={photo} seed={profile.id} size={116} />
                <div
                  style={{
                    position: 'absolute',
                    bottom: 2,
                    right: 2,
                    width: 34,
                    height: 34,
                    borderRadius: '50%',
                    background: 'linear-gradient(135deg, #0a84ff, #5e5ce6)',
                    border: '2px solid rgba(255,255,255,0.6)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center'
                  }}
                >
                  <Camera size={16} color="#fff" />
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="glass-pill icon-btn" onClick={() => fileInputRef.current?.click()}>
                  <Camera size={14} /> {photo ? 'Change Photo' : 'Upload Photo'}
                </button>
                {photo && (
                  <button
                    className="glass-pill icon-btn"
                    style={{ color: '#ff9c96' }}
                    onClick={() => setPhoto('')}
                    title="Remove photo"
                  >
                    <Trash2 size={14} />
                  </button>
                )}
              </div>
            </>
          )}
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            style={{ display: 'none' }}
            onChange={handleFileChange}
          />
        </div>

        <div className="field-group">
          <label htmlFor="nd-name">Display Name</label>
          <input
            id="nd-name"
            className="glass-input"
            value={name}
            maxLength={48}
            placeholder="e.g., Canan"
            onChange={(e) => setName(e.target.value)}
          />
        </div>

        <div className="field-group">
          <label htmlFor="nd-phone">Phone Number (optional, shown on radar)</label>
          <input
            id="nd-phone"
            className="glass-input"
            type="tel"
            value={phone}
            maxLength={28}
            placeholder="e.g., +256 7XX XXX XXX"
            onChange={(e) => setPhone(e.target.value)}
          />
        </div>

        <button
          className="glass-btn"
          style={{ width: '100%', justifyContent: 'space-between' }}
          onClick={() => {
            handleSave();
            onOpenSync();
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <QrCode size={16} color="#64d2ff" />
            Sync Profile to Another Device
          </span>
          <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>QR / PIN →</span>
        </button>

        <div className="btn-row">
          <button className="glass-btn" onClick={onClose}>
            Cancel
          </button>
          <button className="glass-btn primary" onClick={handleSave}>
            <Check size={16} /> Save Profile
          </button>
        </div>
      </div>
    </div>
  );
};
